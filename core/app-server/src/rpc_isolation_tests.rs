//! 用真实 WebSocket 和确定性屏障验证接收循环，不依赖磁盘速度猜延迟。
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::sync::{LazyLock, RwLock};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message as Wire;

type Barriers = HashMap<String, (Arc<Notify>, Arc<Notify>)>;
static BARRIERS: LazyLock<RwLock<Barriers>> = LazyLock::new(Default::default);
pub(super) async fn pause(params: &mut Value) {
    let Some(token) = params
        .as_object_mut()
        .and_then(|p| p.remove("_testBarrier"))
    else {
        return;
    };
    let selected = token
        .as_str()
        .and_then(|key| BARRIERS.read().unwrap().get(key).cloned());
    if let Some((entered, release)) = selected {
        entered.notify_one();
        release.notified().await;
    }
}

#[tokio::test]
async fn stopping_service_bounds_a_stuck_accepted_websocket_request() {
    let directory = tempfile::tempdir().unwrap();
    let model =
        areal_engine::model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None)
            .unwrap();
    let engine = Engine::open(
        directory.path(),
        Arc::new(model),
        areal_engine::Limits::default(),
    )
    .unwrap();
    let source = engine
        .create(directory.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(serve(listener, engine.clone(), stop.clone()));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    socket.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"closing","version":"1"}}}).to_string().into())).await.unwrap();
    assert!(socket.next().await.unwrap().unwrap().is_text());
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    BARRIERS.write().unwrap().insert(
        "pending-at-shutdown".into(),
        (entered.clone(), release.clone()),
    );
    socket.send(Wire::Text(json!({"id":2,"method":"areal/thread/fork","params":{
        "_testBarrier":"pending-at-shutdown","requestId":"original","sourceThreadId":source.id,
        "anchor":{"turnId":"absent","boundary":"before"},"workspaceMode":"sharedCurrent"
    }}).to_string().into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .unwrap();
    stop.cancel();
    let response = tokio::time::timeout(Duration::from_secs(5), server).await;
    release.notify_one();
    BARRIERS.write().unwrap().remove("pending-at-shutdown");
    let error = response
        .expect("service did not bound pending RPC")
        .unwrap()
        .expect_err("accepted RPC had no cleanup receipt");
    assert!(error.to_string().contains("WebSocket cleanup unconfirmed"));
    engine.shutdown().await;
    let owner = Arc::downgrade(&engine);
    drop(engine);
    // 错误不强行释放目录；原受理任务退出后旧 Core 才真正消失。
    tokio::time::timeout(Duration::from_secs(2), async {
        while owner.strong_count() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn slow_derivation_does_not_starve_same_connection_control() {
    let root = tempfile::tempdir().unwrap();
    let model =
        areal_engine::model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None)
            .unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(model),
        areal_engine::Limits::default(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(serve(listener, engine.clone(), stop.clone()));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    socket.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"barrier-fixture","version":"1"}}}).to_string().into())).await.unwrap();
    while let Some(Ok(frame)) = socket.next().await {
        if frame.is_text()
            && serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap()["id"] == 1
        {
            break;
        }
    }
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let source = engine
        .create(root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    for (index, method) in [
        "areal/thread/fork",
        "areal/side/start",
        "areal/conversation/history",
        "areal/side/context/read",
    ]
    .into_iter()
    .enumerate()
    {
        let token = format!("slow-{index}");
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        BARRIERS
            .write()
            .unwrap()
            .insert(token.clone(), (entered.clone(), release.clone()));
        let params = match method {
            "areal/thread/fork" => {
                json!({"_testBarrier":token,"requestId":"barrier-fork","sourceThreadId":source.id,"anchor":{"turnId":"missing-anchor","boundary":"before"},"workspaceMode":"sharedCurrent"})
            }
            "areal/side/start" => {
                json!({"_testBarrier":token,"requestId":"barrier-side","sourceThreadId":source.id,"workspaceAccess":"none","input":[{"type":"text","text":"fixture"}]})
            }
            _ => json!({"_testBarrier":token,"threadId":source.id,"view":"inherited"}),
        };
        socket
            .send(Wire::Text(
                json!({"id":10,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        socket.send(Wire::Text(json!({"id":20,"method":"turn/interrupt","params":{"threadId":source.id,"turnId":"not-running"}}).to_string().into())).await.unwrap();
        let control = tokio::time::timeout(std::time::Duration::from_millis(300), async {
            while let Some(Ok(frame)) = socket.next().await {
                if frame.is_text()
                    && serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap()["id"] == 20
                {
                    return true;
                }
            }
            false
        })
        .await;
        release.notify_one();
        BARRIERS.write().unwrap().remove(&token);
        // 先释放本测试的屏障，再断言；失败不遗留卡住的任务。
        assert!(
            control.unwrap_or(false),
            "{method} blocked same-connection interrupt behind slow dispatch"
        );
        while let Some(Ok(frame)) = socket.next().await {
            if frame.is_text()
                && serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap()["id"] == 10
            {
                break;
            }
        }
    }
    // 占满 12 个非控制名额；第 13 个必须拒绝，保留的控制名额仍可读取 MCP。
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    BARRIERS
        .write()
        .unwrap()
        .insert("saturation".into(), (entered.clone(), release.clone()));
    for id in 100..112 {
        socket.send(Wire::Text(json!({"id":id,"method":"areal/conversation/history","params":{"_testBarrier":"saturation","threadId":source.id,"view":"inherited"}}).to_string().into())).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
    }
    socket.send(Wire::Text(json!({"id":200,"method":"areal/conversation/history","params":{"threadId":source.id,"view":"inherited"}}).to_string().into())).await.unwrap();
    socket
        .send(Wire::Text(
            json!({"id":201,"method":"areal/host/status","params":{}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    for (id, method, params) in [
        (202, "areal/mcp/forms/list", json!({"threadId":source.id})),
        (
            203,
            "areal/mcp/form/respond",
            json!({"threadId":source.id,"requestId":"missing","response":{"action":"cancel"}}),
        ),
        (
            204,
            "areal/mcp/form/resource/release",
            json!({"threadId":source.id,"requestId":"missing","fieldName":"missing","uri":"missing"}),
        ),
    ] {
        socket
            .send(Wire::Text(
                json!({"id":id,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
    }
    let replies = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let mut replies = std::collections::BTreeMap::new();
        while replies.len() < 5 {
            let frame = socket.next().await.unwrap().unwrap();
            if frame.is_text() {
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if let Some(id @ 200..=204) = value["id"].as_u64() {
                    replies.insert(id, value);
                }
            }
        }
        replies
    })
    .await;
    release.notify_waiters();
    let replies = replies.expect("reserved MCP control was starved by derivation saturation");
    assert!(replies[&200]["error"].is_object());
    assert!(replies[&201].get("result").is_some(), "{}", replies[&201]);
    for id in 202..=204 {
        assert!(
            !replies[&id]["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .contains("capacity")
                && !replies[&id]["error"]["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("in-flight"),
            "MCP form control was rejected by ordinary saturation: {}",
            replies[&id]
        );
    }
    assert!(replies[&202].get("result").is_some(), "{}", replies[&202]);
    BARRIERS.write().unwrap().remove("saturation");
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

struct CompletedModel;
#[async_trait::async_trait]
impl areal_engine::model::Model for CompletedModel {
    fn name(&self) -> &str {
        "fixture"
    }
    async fn stream(
        &self,
        _: Vec<areal_engine::model::Message>,
    ) -> anyhow::Result<areal_engine::model::ModelStream> {
        Ok(Box::pin(futures_util::stream::iter([Ok(
            "fixture answer".into()
        )])))
    }
}

struct DraftModel;
#[async_trait::async_trait]
impl areal_engine::model::Model for DraftModel {
    fn name(&self) -> &str {
        "draft-fixture"
    }
    async fn stream(
        &self,
        _: Vec<areal_engine::model::Message>,
    ) -> anyhow::Result<areal_engine::model::ModelStream> {
        Ok(Box::pin(futures_util::stream::iter([Ok(areal_engine::model::ModelEvent::TextDelta(json!({"kind":"proposal","objective":"fixture","schedule":{"at":"2099-01-01T09:00:00+08:00"}}).to_string()))])))
    }
}

#[tokio::test]
async fn draft_confirm_callback_allows_same_socket_reads() {
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(DraftModel),
        areal_engine::Limits::default(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(serve(listener, engine.clone(), stop.clone()));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    socket.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"draft-isolation","version":"1"}}}).to_string().into())).await.unwrap();
    socket.next().await.unwrap().unwrap();
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    socket
        .send(Wire::Text(
            json!({"id":2,"method":"areal/task/host/ready","params":{"prepareCreate":true}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let ready: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["result"]["ready"], true);
    let owner = "trusted-embedded-host".to_string();
    let draft=engine.task_draft(owner.clone(),serde_json::from_value(json!({"operation":"taskDraftStart","draftId":uuid::Uuid::new_v4().to_string(),"timeZone":"Asia/Shanghai","cwd":root.path()})).unwrap()).await.unwrap();
    let thread = draft["threadId"].as_str().unwrap();
    engine.task_draft(owner.clone(),serde_json::from_value(json!({"operation":"taskDraftSend","requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"timeZone":"Asia/Shanghai","text":"schedule fixture"})).unwrap()).await.unwrap();
    engine.wait(thread).await.unwrap();
    let view = engine
        .task_draft(
            owner.clone(),
            serde_json::from_value(json!({"operation":"taskDraftRead","threadId":thread})).unwrap(),
        )
        .await
        .unwrap();
    assert!(view["proposal"].is_object(), "{view}");
    assert_eq!(view["running"], false);
    assert_eq!(view["preview"]["timeZone"], "Asia/Shanghai");
    assert_eq!(view["preview"]["occurrences"][0]["at"], 4070912400_i64);
    assert_eq!(
        view["preview"]["occurrences"][0]["localTime"],
        "2099-01-01T09:00:00+08:00"
    );
    let params = json!({"operation":"taskDraftConfirm","threadId":thread,"turnId":view["turnId"],"digest":view["digest"]});
    socket
        .send(Wire::Text(
            json!({"id":10,"method":"areal/task/draft","params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let callback: Value = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if value["method"] == "areal/task/prepare" {
                break value;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(callback["params"]["intent"], "create");
    socket
        .send(Wire::Text(
            json!({"id":20,"method":"areal/task/list","params":{}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let read = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if value["id"] == 20 {
                break value;
            }
        }
    })
    .await;
    socket
        .send(Wire::Text(
            json!({"id":callback["id"],"result":{}}).to_string().into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        read.expect("draft callback blocked same socket read")["result"]["data"],
        json!([])
    );
    let result: Value = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if value["id"] == 10 {
                break value;
            }
        }
    })
    .await
    .unwrap();
    assert!(result["result"]["id"].is_string(), "{result}");
    socket
        .send(Wire::Text(
            json!({"id":11,"method":"areal/task/draft","params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let repeated: Value = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_ne!(value["method"], "areal/task/prepare");
            if value["id"] == 11 {
                break value;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(repeated["result"], result["result"]);
    let created_view = engine
        .task_draft(
            owner,
            serde_json::from_value(json!({"operation":"taskDraftRead","threadId":thread})).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(created_view["task"]["id"], result["result"]["id"]);
    assert!(
        created_view["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| message["text"] == "已创建任务。")
    );
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn schedule_create_callback_allows_same_socket_reads_and_original_receipt() {
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(CompletedModel),
        areal_engine::Limits::default(),
    )
    .unwrap();
    let anchor = engine
        .create(root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(serve(listener, engine.clone(), stop.clone()));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    socket.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"schedule-isolation","version":"1"}}}).to_string().into())).await.unwrap();
    socket.next().await.unwrap().unwrap();
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    socket
        .send(Wire::Text(
            json!({"id":2,"method":"areal/task/host/ready","params":{"prepareCreate":true}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let ready: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["result"]["ready"], true);
    for (index, reject) in [true, false].into_iter().enumerate() {
        let request_id = format!("schedule-isolation-{index}");
        let params = json!({"requestId":request_id,"mode":"scheduled","objective":"fixture","threadId":anchor.id,"schedule":{"at":4102444800u64}});
        socket
            .send(Wire::Text(
                json!({"id":10,"method":"areal/task/create","params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let callback: Value = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if value["method"] == "areal/task/prepare" {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(callback["params"]["intent"], "create");
        assert_eq!(callback["params"]["requestId"], request_id);
        assert_eq!(callback["params"]["threadId"], anchor.id);
        socket
            .send(Wire::Text(
                json!({"id":20,"method":"areal/task/list","params":{}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        socket
            .send(Wire::Text(
                json!({"id":21,"method":"thread/read","params":{"threadId":anchor.id}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let reads = tokio::time::timeout(Duration::from_secs(2), async {
            let mut values = std::collections::BTreeMap::new();
            while values.len() < 2 {
                let frame = socket.next().await.unwrap().unwrap();
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if let Some(id @ 20..=21) = value["id"].as_u64() {
                    values.insert(id, value);
                }
            }
            values
        })
        .await;
        let reply = if reject {
            json!({"id":callback["id"],"error":{"code":-32000,"message":"refused"}})
        } else {
            json!({"id":callback["id"],"result":{}})
        };
        socket
            .send(Wire::Text(reply.to_string().into()))
            .await
            .unwrap();
        let reads = reads.expect("same socket reads blocked by create callback");
        assert_eq!(reads[&20]["result"]["data"], json!([]));
        assert!(reads[&21]["result"].is_object());
        let result: Value = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if value["id"] == 10 {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        if reject {
            assert!(result["error"].is_object());
            assert!(engine.task_list().await.is_empty());
        } else {
            assert!(result["result"]["id"].is_string(), "{result}");
            socket
                .send(Wire::Text(
                    json!({"id":11,"method":"areal/task/create","params":params})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            let repeated: Value = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let frame = socket.next().await.unwrap().unwrap();
                    let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    assert_ne!(value["method"], "areal/task/prepare");
                    if value["id"] == 11 {
                        break value;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(repeated["result"], result["result"]);
        }
    }
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}
#[tokio::test]
async fn real_fork_commit_lock_does_not_stop_socket_control() {
    check_real_lock("fork").await;
}
#[tokio::test]
async fn real_thread_state_lock_does_not_stop_socket_control() {
    check_real_lock("state").await;
}
async fn check_real_lock(stage: &str) {
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(CompletedModel),
        areal_engine::Limits {
            max_threads: 2,
            ..Default::default()
        },
    )
    .unwrap();
    let source = engine
        .create(root.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    let anchor = engine
        .start(&source.id, vec![Input::text("owned fixture")])
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), engine.wait(&source.id))
        .await
        .unwrap()
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(serve(listener, engine.clone(), stop.clone()));
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    socket.send(Wire::Text(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"real-lock-fixture","version":"1"}}}).to_string().into())).await.unwrap();
    socket.next().await.unwrap().unwrap();
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    for stage in [stage] {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let holder = if stage == "fork" {
            engine.test_pause_fork_commit(entered.clone(), release.clone());
            socket.send(Wire::Text(json!({"id":10,"method":"areal/thread/fork","params":{"requestId":"real-lock","sourceThreadId":source.id,"anchor":{"turnId":anchor.id,"boundary":"before"},"workspaceMode":"sharedCurrent"}}).to_string().into())).await.unwrap();
            None
        } else {
            let owner = engine.clone();
            let id = source.id.clone();
            let entered = entered.clone();
            let release = release.clone();
            Some(tokio::spawn(async move {
                owner.test_hold_thread_state(&id, entered, release).await
            }))
        };
        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        let pending_create = if stage == "fork" {
            // Fork 未发布时，普通创建不能越过同一容量准入；现有会话读取仍须成功。
            assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 1);
            let owner = engine.clone();
            let cwd = root.path().to_string_lossy().into_owned();
            Some(tokio::spawn(async move { owner.create(cwd).await }))
        } else {
            None
        };
        // history/interrupt 都带 threadId；后接无 threadId 的管理读取必须被接收。
        socket.send(Wire::Text(json!({"id":20,"method":"areal/conversation/history","params":{"threadId":source.id,"view":"inherited"}}).to_string().into())).await.unwrap();
        socket.send(Wire::Text(json!({"id":21,"method":"turn/interrupt","params":{"threadId":source.id,"turnId":"not-running"}}).to_string().into())).await.unwrap();
        socket
            .send(Wire::Text(
                json!({"id":22,"method":"areal/host/status","params":{}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let observed = tokio::time::timeout(Duration::from_millis(300), async {
            let mut ids = std::collections::BTreeSet::new();
            while let Some(Ok(frame)) = socket.next().await {
                if frame.is_text() {
                    let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if let Some(id) = value["id"].as_u64() {
                        ids.insert(id);
                    }
                    if ids.contains(&22) && (stage != "fork" || ids.contains(&21)) {
                        return true;
                    }
                }
            }
            false
        })
        .await;
        release.notify_one();
        if let Some(holder) = holder {
            holder.await.unwrap();
        }
        if let Some(pending) = pending_create {
            let result = tokio::time::timeout(Duration::from_secs(2), pending)
                .await
                .unwrap()
                .unwrap();
            assert!(
                matches!(result, Err(Error::Exhausted(_))),
                "pending Fork must reserve the final thread slot"
            );
        }
        assert!(
            observed.unwrap_or(false),
            "{stage} Core lock blocked independent same-socket control"
        );
        if stage == "fork" {
            while let Some(Ok(frame)) = socket.next().await {
                if frame.is_text()
                    && serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap()["id"] == 10
                {
                    break;
                }
            }
        }
    }
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}
