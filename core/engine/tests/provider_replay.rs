#[path = "support/http_replay.rs"]
mod http_replay;
#[path = "support/solve_only_http.rs"]
mod solve_only_http;

use areal_engine::{
    Engine, Limits,
    model::{HttpModel, ModelOptions},
};
use areal_protocol::{Input, Item, TurnStatus};
use http_replay::HttpReplay;
use solve_only_http::SolveOnlyHttpModel;
use std::{sync::Arc, time::Duration};

fn model(replay: &HttpReplay) -> Arc<SolveOnlyHttpModel> {
    Arc::new(SolveOnlyHttpModel(
        HttpModel::new(replay.endpoint.clone(), "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                max_retries: 0,
                ..Default::default()
            })
            .unwrap(),
    ))
}

fn limits() -> Limits {
    Limits {
        watchdog_disable: true,
        max_completion_retries: 0,
        max_empty_completion_retries: 0,
        ..Default::default()
    }
}

async fn wait(engine: &Engine, id: &str) -> areal_protocol::Thread {
    tokio::time::timeout(Duration::from_secs(10), engine.wait(id))
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn text_before_an_error_is_preserved_when_events_share_one_http_chunk() {
    let mut replay = HttpReplay::start(include_str!(
        "fixtures/provider-replay/text-before-error.json"
    ))
    .await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(data.path(), model(&replay), limits()).unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("test")])
        .await
        .unwrap();
    replay.request(0).await;
    let done = wait(&engine, &thread.id).await;
    assert_eq!(done.turns[0].status, TurnStatus::Failed);
    let outcome = done.turns[0]
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap();
    assert_eq!(outcome.code, "LLM_RESPONSE_FAILED");
    assert_eq!(outcome.source, "provider_stream");
    assert!(
        done.turns[0].items.iter().any(
            |item| matches!(item, Item::AgentMessage { text, .. } if text == "accepted-prefix")
        )
    );
    engine.shutdown().await;
    replay.finish().await;
}

#[tokio::test]
async fn transport_failure_after_finish_reason_does_not_release_tool_calls() {
    use areal_engine::model::{Message, Model, ModelEvent};
    use futures_util::StreamExt;
    let mut replay = HttpReplay::start(include_str!(
        "fixtures/provider-replay/finish-before-disconnect.json"
    ))
    .await;
    let events = tokio::time::timeout(Duration::from_secs(10), async {
        model(&replay)
            .stream(vec![Message::text("user", "fixture")])
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await
    })
    .await
    .unwrap();
    replay.request(0).await;
    replay.finish().await;
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Ok(ModelEvent::TextDelta(text)) if text == "prefix"))
    );
    assert!(
        events
            .iter()
            .all(|event| !matches!(event, Ok(ModelEvent::ToolCall(_))))
    );
    assert!(
        events
            .last()
            .unwrap()
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("transport failed")
    );
}

#[tokio::test]
async fn cancelled_request_cannot_publish_a_late_answer() {
    let mut replay = HttpReplay::start(include_str!(
        "fixtures/provider-replay/cancel-before-headers.json"
    ))
    .await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(data.path(), model(&replay), limits()).unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    let turn = engine
        .start(&thread.id, vec![Input::text("cancel at request arrival")])
        .await
        .unwrap();
    replay.request(0).await;
    engine.interrupt(&thread.id, &turn.id).await.unwrap();
    assert_eq!(
        wait(&engine, &thread.id).await.turns[0].status,
        TurnStatus::Interrupted
    );
    replay.release(0);
    replay.finish().await;
    engine.shutdown().await;
    drop(engine);
    let reopened = Engine::open(data.path(), model(&replay), limits()).unwrap();
    let saved = reopened.read(&thread.id, true).await.unwrap();
    assert_eq!(saved.turns[0].status, TurnStatus::Interrupted);
    assert!(!saved.turns[0].items.iter().any(
        |item| matches!(item, Item::AgentMessage { text, .. } if text.contains("late answer"))
    ));
    reopened.shutdown().await;
}

#[tokio::test]
async fn confirmed_stop_does_not_start_a_new_http_request_or_websocket_inference() {
    use areal_engine::model::{Message, Model, ModelProtocol, ModelStream};
    use axum::{
        Router,
        extract::ws::{Message as WsMessage, WebSocketUpgrade},
        routing::post,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;
    use tracing_subscriber::prelude::*;

    #[derive(Clone, Default)]
    struct WireRecords(Arc<AtomicUsize>);
    impl tracing::field::Visit for WireRecords {
        fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
            if field.name() == "areal.model.request.wire" {
                let frame: serde_json::Value = serde_json::from_str(value).unwrap();
                assert_eq!(frame["type"], "response.create");
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
    }
    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for WireRecords {
        fn on_record(
            &self,
            _: &tracing::span::Id,
            values: &tracing::span::Record<'_>,
            _: tracing_subscriber::layer::Context<'_, S>,
        ) {
            values.record(&mut self.clone());
        }
    }
    struct DelayedModel {
        model: HttpModel,
        before_transport: bool,
        entered: Arc<Notify>,
        release: Arc<Notify>,
    }
    #[async_trait::async_trait]
    impl Model for DelayedModel {
        fn name(&self) -> &str {
            "dispatch-fixture"
        }
        async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
            if self.before_transport {
                // 模拟异步读取本地附件；已开始准备逻辑请求，尚未发起物理传输。
                self.entered.notify_one();
                self.release.notified().await;
            }
            self.model.stream(messages).await
        }
    }

    for (websocket, hold_handshake, stopped_before) in [
        (false, false, Some("httpRequest")),
        (true, false, Some("websocketHandshake")),
        (true, true, Some("websocketResponseCreate")),
        (false, false, None),
        (true, true, None),
    ] {
        let wires = WireRecords::default();
        let _background = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let _capture =
            tracing::subscriber::set_default(tracing_subscriber::registry().with(wires.clone()));
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let peer_closed = Arc::new(Notify::new());
        let requests = Arc::new(AtomicUsize::new(0));
        let handshakes = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/",
            post({
                let requests = requests.clone();
                move || {
                    requests.fetch_add(1, Ordering::SeqCst);
                    async { axum::http::StatusCode::BAD_REQUEST }
                }
            })
            .get({
                let (entered, release, peer_closed, requests, handshakes) = (
                    entered.clone(),
                    release.clone(),
                    peer_closed.clone(),
                    requests.clone(),
                    handshakes.clone(),
                );
                move |upgrade: WebSocketUpgrade| {
                    let (entered, release, peer_closed, requests) = (
                        entered.clone(),
                        release.clone(),
                        peer_closed.clone(),
                        requests.clone(),
                    );
                    handshakes.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if hold_handshake {
                            entered.notify_one();
                            release.notified().await;
                        }
                        upgrade.on_upgrade(move |mut socket| async move {
                            if let Some(Ok(WsMessage::Text(data))) = socket.recv().await {
                                let frame: serde_json::Value = serde_json::from_str(&data).unwrap();
                                assert_eq!(frame["type"], "response.create");
                                requests.fetch_add(1, Ordering::SeqCst);
                                let _ = socket.send(WsMessage::Close(None)).await;
                            }
                            peer_closed.notify_one();
                        })
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let audit_dir = tempfile::tempdir().unwrap();
        let http = HttpModel::with_protocol(
            format!("http://{addr}/"),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            max_retries: 0,
            responses_websocket: websocket,
            ..Default::default()
        })
        .unwrap()
        .with_audit_directory(audit_dir.path().into());
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(DelayedModel {
                model: http,
                before_transport: !hold_handshake,
                entered: entered.clone(),
                release: release.clone(),
            }),
            limits(),
        )
        .unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("stop during preparation")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), entered.notified())
            .await
            .unwrap();
        if hold_handshake {
            // 握手已到达对端，而磁盘仍只有初始快照；此时不能自报零次发送。
            let path = std::fs::read_dir(audit_dir.path())
                .unwrap()
                .filter_map(|e| e.ok().map(|e| e.path()))
                .find(|p| p.extension().is_some_and(|e| e == "json"))
                .unwrap();
            let pending: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(pending["outcome"], "pending");
            assert!(pending.get("dispatch").is_none());
        }
        if stopped_before.is_some() {
            engine.interrupt(&thread.id, &turn.id).await.unwrap();
        }
        release.notify_one();
        let status = wait(&engine, &thread.id).await.turns.remove(0).status;
        engine.shutdown().await;
        let connections = handshakes.load(Ordering::SeqCst);
        if connections > 0 {
            tokio::time::timeout(Duration::from_secs(5), peer_closed.notified())
                .await
                .unwrap();
        }
        let did_send = requests.load(Ordering::SeqCst);
        assert_eq!(
            wires.0.load(Ordering::SeqCst),
            if websocket { did_send } else { 0 },
            "WS wire must describe a locally attempted model request: {stopped_before:?}"
        );
        assert_eq!(did_send, usize::from(stopped_before.is_none()));
        assert_eq!(
            connections,
            usize::from(websocket && (hold_handshake || stopped_before.is_none()))
        );
        assert_eq!(
            status,
            if stopped_before.is_some() {
                TurnStatus::Interrupted
            } else {
                TurnStatus::Failed
            }
        );
        let journal = std::fs::read_to_string(audit_dir.path().join("requests.jsonl")).unwrap();
        let row: serde_json::Value = serde_json::from_str(journal.trim()).unwrap();
        let path = audit_dir
            .path()
            .join(format!("{}.json", row["requestId"].as_str().unwrap()));
        let snapshot: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(snapshot, row);
        assert_eq!(row["turnId"], turn.id);
        assert_eq!(row["dispatch"]["inferenceSendAttempts"], did_send);
        assert_eq!(row["dispatch"]["websocketHandshakeAttempts"], connections);
        assert_eq!(row["dispatch"]["stoppedBefore"].as_str(), stopped_before);
        if stopped_before.is_some() {
            assert_eq!(row["outcome"], "interrupted_or_unfinished");
        }
        server.abort();
        let _ = server.await;
    }
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn persisted_runtime_write_survives_disconnect_and_reopen_without_replay() {
    use areal_engine::tools::RuntimeConfig;
    use areal_runtime_client::Client;
    use std::path::PathBuf;
    let bin = PathBuf::from(
        std::env::var_os("AREAL_TEST_BIN_DIR")
            .expect("set AREAL_TEST_BIN_DIR to a verified fixed Runtime bundle"),
    );
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let workspace_path = workspace.path().canonicalize().unwrap();
    let runtime = Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace_path,
        true,
    )
    .await
    .unwrap();
    // 原始调用 ID 必须跨 Runtime 写入、断流、落盘与重开保持一致，不能重新执行已确认的写入。
    let provider_id = format!("call_opaque_{}", "a".repeat(8192));
    let fixture = include_str!("fixtures/provider-replay/persisted-write.json")
        .replace("write-once", &provider_id);
    let mut replay = HttpReplay::start(&fixture).await;
    let config = || RuntimeConfig {
        client: runtime.clone(),
        workspace: workspace_path.clone(),
        writable: true,
        command_scope: None,
        command_scratch: None,
    };
    let engine =
        Engine::open_with_runtime(data.path(), model(&replay), limits(), config()).unwrap();
    let thread = engine
        .create(workspace_path.to_str().unwrap().into())
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("write proof.txt once")])
        .await
        .unwrap();
    replay.request(0).await;
    let followup = replay.request(1).await;
    assert!(
        followup["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["role"] == "tool" && m["tool_call_id"] == provider_id)
    );
    // 下一轮请求已携带工具结果；再独立检查持久记录，不能用网络里程碑冒充落盘。
    let saved: serde_json::Value = serde_json::from_slice(
        &std::fs::read(data.path().join(format!("{}.json", thread.id))).unwrap(),
    )
    .unwrap();
    assert!(
        saved["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["callId"] == provider_id && i["success"] == true)
    );
    assert_eq!(
        std::fs::read_to_string(workspace_path.join("proof.txt")).unwrap(),
        "written once"
    );
    replay.release(1);
    assert_eq!(
        wait(&engine, &thread.id).await.turns[0].status,
        TurnStatus::Failed
    );
    engine.shutdown().await;
    drop(engine);
    // 若重开时错误重放写调用，哨兵内容会被覆盖或出现额外工具结果。
    std::fs::write(
        workspace_path.join("proof.txt"),
        "sentinel after completed write",
    )
    .unwrap();
    let reopened =
        Engine::open_with_runtime(data.path(), model(&replay), limits(), config()).unwrap();
    reopened
        .start(
            &thread.id,
            vec![Input::text("report the saved outcome without writing")],
        )
        .await
        .unwrap();
    let request = replay.request(2).await;
    assert!(
        request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["role"] == "tool" && m["tool_call_id"] == provider_id)
    );
    let done = wait(&reopened, &thread.id).await;
    assert_eq!(done.turns.last().unwrap().status, TurnStatus::Completed);
    assert_eq!(done.turns.iter().flat_map(|t| &t.items).filter(|i| matches!(i, Item::DynamicToolCall { call_id, success: Some(true), .. } if call_id == &provider_id)).count(), 1);
    assert_eq!(
        std::fs::read_to_string(workspace_path.join("proof.txt")).unwrap(),
        "sentinel after completed write"
    );
    reopened.shutdown().await;
    runtime.shutdown().await.unwrap();
    replay.finish().await;
}
