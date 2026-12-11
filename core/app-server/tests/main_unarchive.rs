use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelCapabilities, ModelStream},
};
use areal_protocol::Modality;
use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message as Wire};
use tokio_util::sync::CancellationToken;

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(Clone, Default)]
struct SequenceModel(Arc<AtomicUsize>);

#[async_trait]
impl Model for SequenceModel {
    fn name(&self) -> &str {
        "main-unarchive-fixture"
    }
    fn configure(
        &self,
        _: &areal_protocol::desktop::ModelParameters,
    ) -> anyhow::Result<Arc<dyn Model>> {
        Ok(Arc::new(self.clone()))
    }
    fn capabilities(&self) -> ModelCapabilities {
        ModelCapabilities {
            declared: None,
            context_window: None,
            context_window_tokens: None,
            max_output_tokens: None,
            summary_output_tokens: None,
            input: vec![Modality::Text],
            output: vec![Modality::Text],
        }
    }
    async fn stream(&self, _messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        let index = self.0.fetch_add(1, Ordering::SeqCst) + 1;
        let reply = format!("reply-{index}");
        Ok(Box::pin(futures_util::stream::iter([Ok(reply.into())])))
    }
}

struct CoreFixture {
    engine: Arc<Engine>,
    stop: CancellationToken,
    server: tokio::task::JoinHandle<anyhow::Result<()>>,
    addr: std::net::SocketAddr,
}

impl CoreFixture {
    async fn open(root: &Path) -> Self {
        let model = SequenceModel::default();
        let engine = Engine::open(root, Arc::new(model), Limits::default()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = CancellationToken::new();
        let server = tokio::spawn(areal_app_server::serve(
            listener,
            engine.clone(),
            stop.clone(),
        ));
        Self {
            engine,
            stop,
            server,
            addr,
        }
    }

    async fn socket(&self) -> Socket {
        let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{}", self.addr))
            .await
            .unwrap();
        let response = call(
            &mut socket,
            1,
            "initialize",
            json!({"clientInfo":{"name":"main-unarchive-test","version":"1"}}),
        )
        .await;
        assert!(response.get("result").is_some(), "{response}");
        socket
            .send(Wire::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .unwrap();
        socket
    }

    async fn close(self, socket: Socket) {
        drop(socket);
        self.stop.cancel();
        self.server.await.unwrap().unwrap();
        self.engine.shutdown().await;
    }
}

async fn call(socket: &mut Socket, id: u64, method: &str, params: Value) -> Value {
    socket
        .send(Wire::Text(
            json!({"id": id, "method": method, "params": params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("response timeout")
            .unwrap()
            .unwrap();
        let Wire::Text(text) = message else {
            continue;
        };
        let value: Value = serde_json::from_str(&text).unwrap();
        if value.get("id") == Some(&json!(id)) {
            return value;
        }
    }
}

async fn wait_turn_completed(socket: &mut Socket, thread_id: &str) {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("turn completion timeout")
            .unwrap()
            .unwrap();
        let Wire::Text(text) = message else {
            continue;
        };
        let value: Value = serde_json::from_str(&text).unwrap();
        if value["method"] == "turn/completed" && value["params"]["threadId"] == thread_id {
            return;
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

#[tokio::test]
async fn main_thread_unarchive_survives_restart_keeps_paused_tasks_and_rejects_workers() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = CoreFixture::open(dir.path()).await;
    let mut socket = fixture.socket().await;

    let started = call(
        &mut socket,
        10,
        "thread/start",
        json!({"cwd": "/workspace"}),
    )
    .await;
    let thread_id = started["result"]["thread"]["id"]
        .as_str()
        .expect("thread id")
        .to_owned();

    let turn1 = call(
        &mut socket,
        11,
        "turn/start",
        json!({"threadId": thread_id, "input": [{"type": "text", "text": "original question"}]}),
    )
    .await;
    assert!(turn1["result"]["turn"].is_object(), "{turn1}");
    wait_turn_completed(&mut socket, &thread_id).await;

    // 绑定一条定时任务到该主会话，验证归档会暂停它且取消归档不会自动恢复运行。
    let bound_task = fixture
        .engine
        .task_create(
            "main-unarchive-owner".into(),
            serde_json::from_value(json!({
                "requestId": "bound-schedule-1",
                "mode": "scheduled",
                "objective": "check workspace",
                "threadId": thread_id,
                "delivery": "thread",
                "schedule": {"at": unix_now() + 3600, "intervalSeconds": 3600}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let bound_task_id = bound_task["id"].as_str().unwrap().to_owned();
    assert!(
        !fixture
            .engine
            .task_read(&bound_task_id)
            .await
            .unwrap()
            .paused
    );

    let archived = call(
        &mut socket,
        12,
        "areal/thread/archive",
        json!({"threadId": thread_id}),
    )
    .await;
    assert_eq!(archived["result"]["archived"], true, "{archived}");
    assert_eq!(archived["result"]["history"], "cold", "{archived}");
    assert_eq!(archived["result"]["receiptsRetained"], true, "{archived}");
    assert!(
        fixture
            .engine
            .task_read(&bound_task_id)
            .await
            .unwrap()
            .paused,
        "archiving a bound main thread must pause its scheduled task"
    );

    let active_list = call(
        &mut socket,
        13,
        "areal/conversation/list",
        json!({"view": "main"}),
    )
    .await;
    assert!(
        active_list["result"]["data"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry["id"] != thread_id),
        "archived main thread must be omitted from active list: {active_list}"
    );

    let with_archived = call(
        &mut socket,
        14,
        "areal/conversation/list",
        json!({"view": "main", "includeArchived": true}),
    )
    .await;
    let archived_entry = with_archived["result"]["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == thread_id)
        .expect("includeArchived=true must surface archived main thread");
    assert_eq!(
        archived_entry["desktop"]["archived"], true,
        "{archived_entry}"
    );

    let restored = call(
        &mut socket,
        15,
        "areal/conversation/unarchive",
        json!({"requestId": "restore-main-1", "threadId": thread_id}),
    )
    .await;
    assert_eq!(restored["result"]["threadId"], thread_id, "{restored}");
    assert_eq!(restored["result"]["archived"], false, "{restored}");

    // 同 requestId 重放与对已恢复会话再次取消归档都保持幂等。
    let replayed = call(
        &mut socket,
        16,
        "areal/conversation/unarchive",
        json!({"requestId": "restore-main-1", "threadId": thread_id}),
    )
    .await;
    assert_eq!(replayed["result"], restored["result"]);

    let already_active = call(
        &mut socket,
        17,
        "areal/conversation/unarchive",
        json!({"requestId": "restore-main-2", "threadId": thread_id}),
    )
    .await;
    assert_eq!(
        already_active["result"]["archived"], false,
        "{already_active}"
    );

    assert!(
        fixture
            .engine
            .task_read(&bound_task_id)
            .await
            .unwrap()
            .paused,
        "unarchiving must keep previously paused bound scheduled tasks paused"
    );

    // 验证取消归档后收据保留。
    let receipt = call(
        &mut socket,
        18,
        "areal/request/read",
        json!({"requestId": "restore-main-1"}),
    )
    .await;
    assert!(
        !receipt["result"]["data"].as_array().unwrap().is_empty(),
        "unarchive receipt must be retained: {receipt}"
    );

    // 真实重启 Core 后，历史完整保留且可继续对话。
    fixture.close(socket).await;

    let restarted = CoreFixture::open(dir.path()).await;
    let mut socket = restarted.socket().await;

    let list_after = call(
        &mut socket,
        20,
        "areal/conversation/list",
        json!({"view": "main"}),
    )
    .await;
    let entry_after = list_after["result"]["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == thread_id)
        .expect("unarchived main thread must appear in active list after Core restart");
    assert_eq!(entry_after["desktop"]["archived"], false, "{entry_after}");

    let history = call(
        &mut socket,
        21,
        "thread/read",
        json!({"threadId": thread_id, "includeTurns": true}),
    )
    .await;
    let history_json = history.to_string();
    assert!(
        history_json.contains("original question") && history_json.contains("reply-1"),
        "original history must survive archive -> unarchive -> restart: {history}"
    );

    let turn2 = call(
        &mut socket,
        22,
        "turn/start",
        json!({"threadId": thread_id, "input": [{"type": "text", "text": "follow up after restore"}]}),
    )
    .await;
    assert!(turn2["result"]["turn"].is_object(), "{turn2}");
    wait_turn_completed(&mut socket, &thread_id).await;

    let after_turn2 = call(
        &mut socket,
        23,
        "thread/read",
        json!({"threadId": thread_id, "includeTurns": true}),
    )
    .await;
    let turns = after_turn2["result"]["thread"]["turns"]
        .as_array()
        .expect("turns array");
    assert_eq!(turns.len(), 2, "{after_turn2}");
    assert!(
        after_turn2.to_string().contains("follow up after restore"),
        "{after_turn2}"
    );
    assert!(
        restarted
            .engine
            .task_read(&bound_task_id)
            .await
            .unwrap()
            .paused,
        "bound scheduled task must remain paused after Core restart"
    );
    let receipt_after = call(
        &mut socket,
        24,
        "areal/request/read",
        json!({"requestId": "restore-main-1"}),
    )
    .await;
    assert!(
        !receipt_after["result"]["data"]
            .as_array()
            .unwrap()
            .is_empty(),
        "unarchive receipt must remain after restart: {receipt_after}"
    );

    restarted.close(socket).await;
}

#[tokio::test]
async fn delegated_child_thread_is_rejected_by_unarchive() {
    struct HoldModel(CancellationToken);
    #[async_trait]
    impl Model for HoldModel {
        fn name(&self) -> &str {
            "hold-fixture"
        }
        fn configure(
            &self,
            _: &areal_protocol::desktop::ModelParameters,
        ) -> anyhow::Result<Arc<dyn Model>> {
            Ok(Arc::new(Self(self.0.clone())))
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            let stop = self.0.clone();
            Ok(Box::pin(futures_util::stream::once(async move {
                stop.cancelled().await;
                Ok("done".into())
            })))
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let hold = CancellationToken::new();
    let engine = Engine::open(
        dir.path(),
        Arc::new(HoldModel(hold.clone())),
        Limits::default(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
        .await
        .unwrap();
    call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"child-unarchive-test","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    let parent = call(&mut socket, 2, "thread/start", json!({"cwd": "/workspace"})).await;
    let parent_id = parent["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _turn = call(
        &mut socket,
        3,
        "turn/start",
        json!({"threadId": parent_id, "input": [{"type": "text", "text": "hold"}]}),
    )
    .await;
    let delegated = call(
        &mut socket,
        4,
        "areal/agent/delegate",
        json!({
            "requestId": "delegate-child-reject",
            "parentThreadId": parent_id,
            "input": [{"type": "text", "text": "inspect"}],
            "intent": "inspect",
            "delivery": "report"
        }),
    )
    .await;
    assert!(delegated.get("error").is_none(), "{delegated}");
    let child_id = delegated["result"]["childThreadId"]
        .as_str()
        .or_else(|| delegated["result"]["threadId"].as_str())
        .or_else(|| delegated["result"]["executionId"].as_str())
        .expect("child thread id")
        .to_owned();

    hold.cancel();
    let _ = engine.wait(&child_id).await;
    let _ = engine.wait(&parent_id).await;

    let rejected = call(
        &mut socket,
        5,
        "areal/conversation/unarchive",
        json!({"requestId": "restore-child-reject", "threadId": child_id}),
    )
    .await;
    assert!(
        rejected.get("error").is_some(),
        "delegated child thread must be rejected by unarchive: {rejected}"
    );

    drop(socket);
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}
