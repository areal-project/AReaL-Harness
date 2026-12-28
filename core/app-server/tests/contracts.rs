use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelCapabilities, ModelEvent, ModelStream, ReasoningKind},
};
use areal_protocol::Modality;
use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message as Wire};
use tokio_util::sync::CancellationToken;

struct TextModel;
#[async_trait]
impl Model for TextModel {
    fn name(&self) -> &str {
        "test"
    }
    fn capabilities(&self) -> ModelCapabilities {
        ModelCapabilities {
            declared: None,
            context_window: None,
            context_window_tokens: None,
            max_output_tokens: None,
            summary_output_tokens: None,
            input: vec![Modality::Text, Modality::File],
            output: vec![Modality::Text, Modality::Image],
        }
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        Ok(Box::pin(futures_util::stream::iter([
            Ok(ModelEvent::reasoning("inspect first")),
            Ok(ModelEvent::ReasoningDelta {
                item_id: "response".into(),
                kind: ReasoningKind::Summary,
                index: 1,
                delta: "summary".into(),
            }),
            Ok("hello".into()),
            Ok(" world".into()),
        ])))
    }
}
type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test]
async fn host_update_status_fences_authenticated_socket_disconnect_and_replacement() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    async fn connect(addr: std::net::SocketAddr, token: &str) -> Socket {
        let mut request = format!("ws://{addr}").into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Authorization", format!("Bearer {token}").parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert!(
            call(
                &mut socket,
                1,
                "initialize",
                json!({"clientInfo":{"name":"host-status-fixture","version":"1"}})
            )
            .await
            .0["error"]
                .is_null()
        );
        socket
            .send(Wire::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .unwrap();
        socket
    }
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let token = "a".repeat(64);
    let foreign_token = "b".repeat(64);
    let authentication = serde_json::from_value(json!({"version":1,"principals":[
        {"id":"owner","token":token,"permissions":["observe","interact","manage","tools"]},
        {"id":"foreign","token":foreign_token,"permissions":["observe","interact","manage","tools"]}
    ]}))
    .unwrap();
    let server = tokio::spawn(areal_app_server::serve_authenticated(
        listener,
        engine.clone(),
        stop.clone(),
        Some(authentication),
    ));
    let mut reader = connect(addr, &token).await;
    let (capabilities, _) = call(&mut reader, 2, "areal/capabilities", json!({})).await;
    assert_eq!(capabilities["result"]["features"]["hostUpdateStatus"], true);
    assert!(
        capabilities["result"]["methods"]
            .as_array()
            .unwrap()
            .contains(&json!("areal/host/status"))
    );
    assert_eq!(
        call(&mut reader, 3, "areal/host/status", json!({})).await.0["result"],
        Value::Null
    );
    let mut original = connect(addr, &token).await;
    assert_eq!(
        call(&mut original, 2, "areal/task/host/ready", json!({}))
            .await
            .0["result"]["ready"],
        true
    );
    let mut successor = connect(addr, &token).await;
    assert!(
        call(&mut successor, 2, "areal/task/host/ready", json!({}))
            .await
            .0["error"]
            .is_object()
    );
    let reading = tokio::spawn(async move {
        let response = call(&mut reader, 4, "areal/host/status", json!({})).await.0;
        (reader, response)
    });
    let request = receive(&mut original).await;
    assert_eq!(request["method"], "areal/host/status");
    assert_eq!(request["params"], json!({}));
    original.close(None).await.unwrap();
    let (mut reader, response) = reading.await.unwrap();
    assert_eq!(
        response["result"],
        Value::Null,
        "a disconnected original read cannot adopt its successor"
    );
    assert_eq!(
        call(&mut successor, 3, "areal/task/host/ready", json!({}))
            .await
            .0["result"]["ready"],
        true
    );
    let expected = json!({"hostId":"host","generation":"new-generation","executableVersion":"0.1.9","capabilities":["updates"],"restartPending":true,"targetVersion":"0.2.0"});
    let reading = tokio::spawn(async move {
        let response = call(&mut reader, 5, "areal/host/status", json!({})).await.0;
        (reader, response)
    });
    let request = receive(&mut successor).await;
    assert_eq!(request["method"], "areal/host/status");
    successor
        .send(Wire::Text(
            json!({"id":request["id"],"result":expected})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let (mut reader, response) = reading.await.unwrap();
    assert_eq!(response["result"], expected);
    assert!(
        call(
            &mut reader,
            6,
            "areal/host/status",
            json!({"hostId":"forged","executableVersion":"forged"})
        )
        .await
        .0["error"]
            .is_object()
    );
    let mut foreign = connect(addr, &foreign_token).await;
    assert_eq!(
        call(&mut foreign, 2, "areal/host/status", json!({}))
            .await
            .0["result"],
        Value::Null
    );
    foreign.close(None).await.unwrap();
    reader.close(None).await.unwrap();
    successor.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}
fn validate(name: &str, value: &Value) {
    let schemas: Value = serde_json::from_str(include_str!(
        "../../../schemas/app-server/codex-0.145.0.json"
    ))
    .unwrap();
    let mut schema = schemas["schemas"][name].clone();
    schema["definitions"] = schemas["definitions"].clone();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let errors: Vec<_> = validator
        .iter_errors(value)
        .map(|e| e.to_string())
        .collect();
    assert!(errors.is_empty(), "{name}: {errors:?}\n{value}");
}

#[test]
fn tool_journal_projection_preserves_pinned_upstream_item_schemas() {
    use areal_protocol::{Item, ToolExecution, ToolOutcome, ToolStatus};
    for (status, outcome, success) in [
        (ToolStatus::InProgress, ToolOutcome::Running, None),
        (ToolStatus::Completed, ToolOutcome::Succeeded, Some(true)),
        (ToolStatus::Failed, ToolOutcome::Unknown, Some(false)),
    ] {
        let item = Item::DynamicToolCall {
            id: "item".into(),
            tool: "fs_read".into(),
            arguments: json!({"path":"workspace://repo/code"}),
            status,
            success,
            content_items: Some(vec![json!({"type":"inputText","text":"tool result"})]),
            call_id: "call".into(),
            execution: Box::new(ToolExecution {
                parent_call_id: None,
                started_at_ms: None,
                completed_at_ms: None,
                permission_review: None,
                permission_scopes: Vec::new(),
                page: None,
                interactive_result: None,
                result_snapshot: None,
                file_before: None,
                output_projection: None,
                plugin: None,
                backend: None,
                hooks: Vec::new(),
                effective_arguments: None,
                model_arguments: Some(json!({"path":"code"})),
                original_arguments: None,
                runtime_epoch: "epoch".into(),
                scope_id: "scope".into(),
                operation_id: "operation".into(),
                outcome,
                inspection: None,
                duration_ms: Some(12),
            }),
        };
        validate(
            "ItemStartedNotification",
            &json!({"threadId":"thread","turnId":"turn","item":item,"startedAtMs":0}),
        );
        validate(
            "ItemCompletedNotification",
            &json!({"threadId":"thread","turnId":"turn","item":item,"completedAtMs":1}),
        );
    }
}
async fn receive(socket: &mut Socket) -> Value {
    let wire = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(wire.to_text().unwrap()).unwrap()
}
async fn call(socket: &mut Socket, id: u64, method: &str, params: Value) -> (Value, Vec<Value>) {
    socket
        .send(Wire::Text(
            json!({"id":id,"method":method,"params":params})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let mut events = Vec::new();
    loop {
        let value = receive(socket).await;
        if value["id"] == id {
            return (value, events);
        }
        events.push(value);
    }
}

#[tokio::test]
async fn initialized_observer_receives_model_catalog_changes() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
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
    let _ = call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"catalog-observer","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let _ = call(&mut socket, 2, "areal/model/list", json!({})).await;
    let provider = serde_json::from_value(json!({"id":"other-client","revision":0,"endpoint":"http://127.0.0.1:1/","protocol":"responses","models":["fixture"]})).unwrap();
    engine.upsert_provider(provider, 0).await.unwrap();
    let event = receive(&mut socket).await;
    assert_eq!(event["method"], "areal/model/catalogChanged");
    assert_eq!(event["params"]["revision"], 1);
    let (models, _) = call(&mut socket, 3, "areal/model/list", json!({})).await;
    assert!(
        models["result"]["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|model| model["providerId"] == "other-client")
    );
    stop.cancel();
    server.await.unwrap().unwrap();
}

#[tokio::test]
async fn websocket_lifecycle_matches_pinned_upstream_schemas() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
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
    let (early, _) = call(&mut socket, 1, "thread/start", json!({})).await;
    assert_eq!(early["error"]["message"], "Not initialized");
    let params = json!({"clientInfo":{"name":"test","version":"1"}});
    validate("InitializeParams", &params);
    let (init, _) = call(&mut socket, 2, "initialize", params.clone()).await;
    validate("InitializeResponse", &init["result"]);
    let (repeat, _) = call(&mut socket, 3, "initialize", params).await;
    assert!(repeat.get("error").is_some());
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (models, _) = call(&mut socket, 4, "model/list", json!({})).await;
    validate("ModelListResponse", &models["result"]);
    assert_eq!(
        models["result"]["data"][0]["inputModalities"],
        json!(["text"])
    );
    assert_eq!(
        models["result"]["data"][0]["arealCapabilities"],
        json!({"inputModalities":["text","file"],"outputModalities":["text","image"]})
    );
    let (unsupported, _) = call(
        &mut socket,
        5,
        "thread/start",
        json!({"sandbox":"danger-full-access"}),
    )
    .await;
    assert_eq!(unsupported["error"]["code"], -32602);
    let (start, events) = call(&mut socket, 6, "thread/start", json!({"cwd":"/workspace"})).await;
    validate("ThreadStartResponse", &start["result"]);
    for e in events {
        validate("ThreadStartedNotification", &e["params"]);
    }
    let id = start["result"]["thread"]["id"].as_str().unwrap();
    let params = json!({"threadId":id,"input":[{"type":"text","text":"hi","text_elements":[]}]});
    validate("TurnStartParams", &params);
    let (turn, mut events) = call(&mut socket, 7, "turn/start", params).await;
    validate("TurnStartResponse", &turn["result"]);
    while !events.iter().any(|e| e["method"] == "turn/completed") {
        events.push(receive(&mut socket).await);
    }
    for event in &events {
        let name = match event["method"].as_str().unwrap() {
            "turn/started" => "TurnStartedNotification",
            "turn/completed" => "TurnCompletedNotification",
            "item/started" => "ItemStartedNotification",
            "item/completed" => "ItemCompletedNotification",
            "item/agentMessage/delta" => "AgentMessageDeltaNotification",
            "item/reasoning/textDelta" => "ReasoningTextDeltaNotification",
            "item/reasoning/summaryTextDelta" => "ReasoningSummaryTextDeltaNotification",
            "areal/turn/traceActivity" => {
                let schemas: Value =
                    serde_json::from_str(include_str!("../../../schemas/areal-core-v1.json"))
                        .unwrap();
                let validator = jsonschema::validator_for(
                    &schemas["notifications"]["areal/turn/traceActivity"],
                )
                .unwrap();
                assert!(validator.is_valid(&event["params"]), "{event}");
                continue;
            }
            other => panic!("unexpected {other}"),
        };
        validate(name, &event["params"]);
    }
    assert_eq!(
        events
            .iter()
            .filter(|e| e["method"] == "turn/completed")
            .count(),
        1
    );
    let text = events
        .iter()
        .filter(|e| e["method"] == "item/agentMessage/delta")
        .map(|e| e["params"]["delta"].as_str().unwrap())
        .collect::<String>();
    assert_eq!(text, "hello world");
    let (read, _) = call(
        &mut socket,
        8,
        "thread/read",
        json!({"threadId":id,"includeTurns":true}),
    )
    .await;
    validate("ThreadReadResponse", &read["result"]);
    let (resume, _) = call(&mut socket, 9, "thread/resume", json!({"threadId":id})).await;
    validate("ThreadResumeResponse", &resume["result"]);
    let (list, _) = call(&mut socket, 10, "thread/list", json!({"limit":1})).await;
    validate("ThreadListResponse", &list["result"]);
    let (unknown, _) = call(&mut socket, 11, "command/exec", json!({})).await;
    assert_eq!(unknown["error"]["code"], -32601);
    socket.close(None).await.unwrap();
    drop(socket);
    engine.shutdown().await;
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn core_serves_no_browser_ui_and_rejects_every_origin() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));
    let http = reqwest::Client::new();
    for path in ["ui", "ui/app.js", "areal/auth/bootstrap"] {
        let response = http
            .get(format!("http://{addr}/{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND, "{path}");
    }
    for origin in [
        "null".to_owned(),
        format!("http://{addr}"),
        "https://example.com".to_owned(),
    ] {
        let mut request = format!("ws://{addr}").into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        assert!(
            tokio_tungstenite::connect_async(request)
                .await
                .unwrap_err()
                .to_string()
                .contains("403")
        );
    }
    let (mut local, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
        .await
        .unwrap();
    let (response, _) = call(
        &mut local,
        1,
        "initialize",
        json!({"clientInfo":{"name":"local","version":"1"}}),
    )
    .await;
    assert!(response.get("result").is_some());
    local.close(None).await.unwrap();
    engine.shutdown().await;
    stop.cancel();
    server.await.unwrap().unwrap();
}

struct StreamingModel(tokio::sync::Mutex<Option<tokio::sync::mpsc::Receiver<ModelEvent>>>);
#[async_trait]
impl Model for StreamingModel {
    fn name(&self) -> &str {
        "controlled-stream"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        let receiver = self.0.lock().await.take().unwrap();
        Ok(Box::pin(futures_util::stream::unfold(
            receiver,
            |mut receiver| async { receiver.recv().await.map(|event| (Ok(event), receiver)) },
        )))
    }
}

#[tokio::test]
async fn resume_during_stream_replaces_baseline_without_duplicate_deltas() {
    let dir = tempfile::tempdir().unwrap();
    let (sender, receiver) = tokio::sync::mpsc::channel(8);
    let model = StreamingModel(tokio::sync::Mutex::new(Some(receiver)));
    let engine = Engine::open(dir.path(), Arc::new(model), Limits::default()).unwrap();
    let thread = engine.create("/stream".into()).await.unwrap();
    engine
        .start(&thread.id, vec![areal_protocol::Input::text("stream")])
        .await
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
        json!({"clientInfo":{"name":"resume-test","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let mut expected = String::new();
    let mut projection = String::new();
    let mut reasoning = String::new();
    let mut summary = String::new();
    for index in 0..32 {
        let text = format!("{index}|");
        expected.push_str(&text);
        sender
            .send(ModelEvent::reasoning(text.clone()))
            .await
            .unwrap();
        sender
            .send(ModelEvent::ReasoningDelta {
                item_id: "response".into(),
                kind: ReasoningKind::Summary,
                index: 1,
                delta: text.clone(),
            })
            .await
            .unwrap();
        sender.send(ModelEvent::TextDelta(text)).await.unwrap();
        let (response, _) = call(
            &mut socket,
            index + 2,
            "thread/resume",
            json!({"threadId":thread.id}),
        )
        .await;
        assert!(response.get("error").is_none(), "{response}");
        reasoning = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .flat_map(|item| item["content"].as_array().unwrap())
            .map(|text| text.as_str().unwrap())
            .collect();
        summary = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .flat_map(|item| item["summary"].as_array().unwrap())
            .map(|text| text.as_str().unwrap())
            .collect();
        projection = response["result"]["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect();
    }
    drop(sender);
    loop {
        let event = receive(&mut socket).await;
        if event["method"] == "item/reasoning/summaryTextDelta" {
            summary.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "item/reasoning/textDelta" {
            reasoning.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "item/agentMessage/delta" {
            projection.push_str(event["params"]["delta"].as_str().unwrap());
        }
        if event["method"] == "turn/completed" {
            break;
        }
    }
    assert_eq!(projection, expected);
    assert_eq!(reasoning, expected);
    assert_eq!(summary, expected);
    socket.close(None).await.unwrap();
    drop(socket);
    engine.shutdown().await;
    stop.cancel();
    server.await.unwrap().unwrap();
}

// RC-03 公开边界：先按 principal 过滤，Observer 可读且不暴露执行配置或历史正文。
#[tokio::test]
async fn work_overview_observer_is_scoped_before_paging() {
    use areal_app_server::auth::{Authentication, Permission, Principal};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let mut threads = Vec::new();
    for _ in 0..4 {
        threads.push(engine.create(engine.default_cwd()).await.unwrap().id);
    }
    threads.sort();
    let allowed = threads[3].clone();
    let token = "overview-observer-token-000000000000";
    let auth = Authentication {
        version: 1,
        principals: vec![Principal {
            id: "observer".into(),
            token: token.into(),
            permissions: [Permission::Observe].into(),
            thread_ids: Some([allowed.clone()].into()),
        }],
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve_authenticated(
        listener,
        engine.clone(),
        stop.clone(),
        Some(auth),
    ));
    let mut request = format!("ws://{addr}").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"overview","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (page, _) = call(&mut socket, 2, "areal/work/overview", json!({"limit":1})).await;
    assert!(page.get("error").is_none(), "{page}");
    assert_eq!(page["result"]["data"][0]["threadId"], allowed);
    assert_eq!(page["result"]["data"].as_array().unwrap().len(), 1);
    assert_eq!(page["result"]["complete"], true);
    assert_eq!(page["result"]["nextCursor"], Value::Null);
    let row = &page["result"]["data"][0];
    for key in ["cwd", "turns", "configuration", "receipts"] {
        assert!(row.get(key).is_none());
    }
    assert_eq!(row["execution"]["state"], "idle");
    assert_eq!(row["resultAvailable"], false);
    let (bad, _) = call(&mut socket, 3, "areal/work/overview", json!({"limit":101})).await;
    assert_eq!(bad["error"]["code"], -32602);
    let (caps, _) = call(&mut socket, 4, "areal/capabilities", json!({})).await;
    assert!(
        caps["result"]["methods"]
            .as_array()
            .unwrap()
            .contains(&json!("areal/work/overview"))
    );
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn ordinary_admission_capabilities_and_rpc_errors_are_explicit() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let deferred = engine.defer_goal_scheduler().unwrap();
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
        json!({"clientInfo":{"name":"guard-contract","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (caps, _) = call(&mut socket, 2, "areal/capabilities", json!({})).await;
    for feature in [
        "ordinaryTurnSubmit",
        "atomicTurnSubmitConfig",
        "idleQueueSteer",
        "turnStartAdmissionGuard",
        "turnInterruptAdmissionGuard",
        "threadStartAdmissionGuard",
        "taskPauseRunGuard",
        "atomicObserveOwnership",
        "operationOutcomes",
        "taskRequestReceipts",
        "atomicConfigureReceipt",
        "automaticSessionName",
        "connectionProcesses",
    ] {
        assert_eq!(caps["result"]["features"][feature], true, "{caps}");
    }
    let semantics = caps["result"]["methodSemantics"].as_object().unwrap();
    for method in caps["result"]["methods"].as_array().unwrap() {
        assert!(
            semantics.contains_key(method.as_str().unwrap()),
            "missing semantics: {method}"
        );
    }
    assert_eq!(semantics["areal/plugin/read"]["effect"], "read");
    assert_eq!(semantics["areal/task/subscribe"]["effect"], "subscription");
    assert_eq!(semantics["areal/thread/configure"]["receipt"], "thread");
    let (owner_override, _) = call(
        &mut socket,
        199,
        "areal/process/start",
        json!({
            "requestId":"client-owner-override", "threadId":"not-created", "lifetime":"connection",
            "connectionId":"client-selected-owner", "argv":["shell"]
        }),
    )
    .await;
    assert_eq!(owner_override["error"]["code"], -32602, "{owner_override}");
    assert!(
        owner_override["error"]["message"]
            .as_str()
            .unwrap()
            .contains("connectionId")
    );

    for (request_id, configuration, expected_code) in [
        (
            "missing-profile",
            json!({"agentProfile":{"id":"missing","revision":"1"}}),
            -32004,
        ),
        (
            "missing-provider",
            json!({"model":{"providerId":"missing","modelId":"test"}}),
            -32602,
        ),
        (
            "missing-profile-and-provider",
            json!({"agentProfile":{"id":"missing","revision":"1"},"model":{"providerId":"missing","modelId":"test"}}),
            -32004,
        ),
    ] {
        let mut request = configuration;
        request["requestId"] = json!(request_id);
        request["admissionGuard"] = json!({"ordinarySession":true});
        let (invalid, events) = call(&mut socket, 200, "areal/thread/start", request).await;
        assert_eq!(invalid["error"]["code"], expected_code, "{invalid}");
        if request_id == "missing-provider" {
            assert!(
                invalid["error"]["message"]
                    .as_str()
                    .unwrap()
                    .starts_with("MODEL_NOT_CONFIGURED: provider 'missing'"),
                "{invalid}"
            );
        }
        assert_eq!(
            invalid["error"]["data"]["outcome"]["kind"], "rejected",
            "{invalid}"
        );
        assert_eq!(
            invalid["error"]["data"]["recovery"]["kind"], "none",
            "{invalid}"
        );
        assert!(
            events
                .iter()
                .all(|event| event["method"] != "thread/started")
        );
        let (threads, _) = call(&mut socket, 201, "thread/list", json!({})).await;
        assert_eq!(threads["result"]["data"], json!([]), "{threads}");
        let (receipt, _) = call(
            &mut socket,
            202,
            "areal/request/read",
            json!({"requestId":request_id}),
        )
        .await;
        assert_eq!(receipt["result"]["data"], json!([]), "{receipt}");
    }
    let (invalid, _) = call(
        &mut socket,
        3,
        "areal/thread/start",
        json!({"requestId":"false-create","admissionGuard":{"ordinarySession":false}}),
    )
    .await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    let (created, _) = call(
        &mut socket,
        4,
        "areal/thread/start",
        json!({"requestId":"create","admissionGuard":{"ordinarySession":true}}),
    )
    .await;
    let id = created["result"]["thread"]["id"].as_str().unwrap();
    let (malformed, _) = call(
        &mut socket,
        100,
        "areal/thread/configure",
        json!({"threadId":id,"requestId":"bad","unexpected":true}),
    )
    .await;
    assert_eq!(malformed["error"]["data"]["outcome"]["kind"], "rejected");
    let (stale_config, _) = call(
        &mut socket,
        103,
        "areal/thread/configure",
        json!({"threadId":id,"requestId":"stale-config","expectedRevision":999,"options":{}}),
    )
    .await;
    assert_eq!(stale_config["error"]["code"], -32009);
    assert_eq!(stale_config["error"]["data"]["outcome"]["kind"], "rejected");
    let (failed, _) = call(
        &mut socket,
        101,
        "areal/plan/update",
        json!({"threadId":id,"requestId":"failed-plan","expectedRevision":999,"steps":[]}),
    )
    .await;
    assert_eq!(
        failed["error"]["data"]["outcome"]["kind"], "admitted",
        "{failed}"
    );
    assert_eq!(
        failed["error"]["data"]["outcome"]["operation"]["requestId"],
        "failed-plan"
    );
    let (receipt, _) = call(
        &mut socket,
        102,
        "areal/request/read",
        json!({"threadId":id,"requestId":"failed-plan"}),
    )
    .await;
    assert_eq!(
        receipt["result"]["data"][0]["status"], "failed",
        "{receipt}"
    );
    let (observed, _) = call(
        &mut socket,
        8,
        "areal/thread/observe",
        json!({"threadId":id}),
    )
    .await;
    assert_eq!(observed["result"]["ownership"], json!({"kind":"ordinary"}));
    let req = json!({"requestId":"stale","threadId":id,"input":[{"type":"text","text":"hello"}],"admissionGuard":{"configRevision":2,"ordinarySession":true}});
    let (stale, _) = call(&mut socket, 5, "areal/turn/start", req.clone()).await;
    assert_eq!(stale["error"]["code"], -32009, "{stale}");
    assert_eq!(
        stale["error"]["data"]["outcome"]["kind"], "rejected",
        "{stale}"
    );
    // 队列编辑的版本冲突在持久化前判定，同样是保证没有变更的明确拒绝。
    let (stale, _) = call(
        &mut socket,
        105,
        "areal/queue/reorder",
        json!({"threadId":id,"expectedRevision":99,"queueItemIds":[]}),
    )
    .await;
    assert_eq!(stale["error"]["code"], -32009, "{stale}");
    assert_eq!(
        stale["error"]["data"]["outcome"]["kind"], "rejected",
        "{stale}"
    );
    let (stale_steer, _) = call(
        &mut socket,
        108,
        "areal/queue/steer",
        json!({
            "requestId": "stale-steer",
            "threadId": id,
            "expectedRevision": 99,
            "queueItemId": "missing-item",
            "expectedTurnId": "missing-turn"
        }),
    )
    .await;
    assert_eq!(stale_steer["error"]["code"], -32009, "{stale_steer}");
    assert_eq!(
        stale_steer["error"]["data"]["outcome"]["kind"], "rejected",
        "{stale_steer}"
    );
    let (receipt, _) = call(
        &mut socket,
        109,
        "areal/request/read",
        json!({"threadId":id,"requestId":"stale-steer"}),
    )
    .await;
    let records = receipt["result"]["data"].as_array().unwrap();
    assert_eq!(records.len(), 1, "{receipt}");
    assert_eq!(records[0]["error"], stale_steer["error"], "{receipt}");
    // 暂停和继续不覆盖任何内容，版本过期也照常执行，空队列不保留暂停状态。
    for (request, method) in [(106, "areal/queue/pause"), (107, "areal/queue/resume")] {
        let (done, _) = call(
            &mut socket,
            request,
            method,
            json!({"threadId":id,"expectedRevision":99}),
        )
        .await;
        assert_eq!(done["result"]["paused"], false, "{done}");
    }
    let mut req = req;
    req["admissionGuard"]["configRevision"] = json!(1);
    req["requestId"] = json!("false-send");
    req["admissionGuard"]["ordinarySession"] = json!(false);
    let (invalid, _) = call(&mut socket, 6, "areal/turn/start", req.clone()).await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    assert_eq!(
        invalid["error"]["data"]["outcome"]["kind"], "rejected",
        "{invalid}"
    );
    req["admissionGuard"]["ordinarySession"] = json!(true);
    req["requestId"] = json!("not-enqueue");
    let (invalid, _) = call(&mut socket, 7, "areal/turn/enqueue", req).await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    assert_eq!(
        invalid["error"]["data"]["outcome"]["kind"], "rejected",
        "{invalid}"
    );
    let (invalid, _) = call(
        &mut socket,
        104,
        "areal/turn/submit",
        json!({
            "threadId": id, "requestId": "invalid-input", "expectedConfigRevision": 1,
            "intent": {"type": "message", "input": []}
        }),
    )
    .await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    assert_eq!(
        invalid["error"]["data"]["outcome"]["kind"], "rejected",
        "{invalid}"
    );
    let (receipt, _) = call(
        &mut socket,
        105,
        "areal/request/read",
        json!({
            "threadId": id, "requestId": "invalid-input"
        }),
    )
    .await;
    assert_eq!(
        receipt["result"]["data"],
        json!([]),
        "rejection must not create an admission receipt: {receipt}"
    );
    assert!(engine.read(id, true).await.unwrap().turns.is_empty());
    let turn = engine
        .start(
            id,
            vec![serde_json::from_value(json!({"type":"text","text":"finish"})).unwrap()],
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), engine.wait(id))
        .await
        .unwrap()
        .unwrap();
    let before = serde_json::to_value(engine.queue(id).await.unwrap()).unwrap();
    let (stale, _) = call(
        &mut socket,
        9,
        "turn/interrupt",
        json!({"threadId":id,"turnId":turn.id,"admissionGuard":{"ordinarySession":true}}),
    )
    .await;
    assert_eq!(stale["error"]["code"], -32009, "{stale}");
    let (invalid, _) = call(
        &mut socket,
        10,
        "turn/interrupt",
        json!({"threadId":id,"turnId":turn.id,"admissionGuard":{"ordinarySession":false}}),
    )
    .await;
    assert_eq!(invalid["error"]["code"], -32602, "{invalid}");
    assert_eq!(
        serde_json::to_value(engine.queue(id).await.unwrap()).unwrap(),
        before
    );
    let (legacy, _) = call(
        &mut socket,
        11,
        "turn/interrupt",
        json!({"threadId":id,"turnId":turn.id}),
    )
    .await;
    assert_eq!(legacy["result"], json!({}), "{legacy}");
    assert_eq!(
        serde_json::to_value(engine.queue(id).await.unwrap()).unwrap(),
        before
    );
    let history = engine.read(id, true).await.unwrap();
    let original = history.turns.last().unwrap();
    assert_eq!(original.id, turn.id);
    assert_eq!(original.status, areal_protocol::TurnStatus::Completed);
    assert!(original.interruption.is_none());

    let queued = engine
        .start_durable(
            "owner".into(),
            serde_json::from_value(json!({
                "requestId":"queued", "threadId":id, "input":[{"type":"text","text":"pending"}]
            }))
            .unwrap(),
            true,
        )
        .await
        .unwrap();
    let mut revision = queued["queueRevision"].as_u64().unwrap();
    for (request, method, paused) in [
        (110, "areal/queue/pause", true),
        (111, "areal/queue/resume", false),
    ] {
        assert_eq!(engine.queue(id).await.unwrap().paused, !paused);
        let (done, _) = call(
            &mut socket,
            request,
            method,
            json!({"threadId":id,"expectedRevision":99}),
        )
        .await;
        revision += 1;
        assert_eq!(done["result"]["revision"], revision, "{done}");
        assert_eq!(done["result"]["paused"], paused, "{done}");
        assert_eq!(engine.queue(id).await.unwrap().paused, paused);
    }
    let (jump, _) = call(
        &mut socket,
        112,
        "areal/queue/steer",
        json!({
            "threadId":id,"requestId":"jump","expectedRevision":revision,
            "queueItemId":queued["queueItemId"],"expectedTurnId":"idle"
        }),
    )
    .await;
    assert_eq!(jump["result"]["queueRevision"], revision + 1, "{jump}");
    assert_eq!(jump["result"]["queueItemId"], queued["queueItemId"]);
    drop(deferred);
    let history = engine.wait(id).await.unwrap();
    assert_eq!(history.turns.len(), 2);
    assert_eq!(jump["result"]["turnId"], history.turns[1].id);

    socket.close(None).await.unwrap();
    drop(socket);
    engine.shutdown().await;
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn atomic_submit_rpc_admits_once_and_recovers_the_queue_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let _deferred = engine.defer_goal_scheduler().unwrap();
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
        json!({"clientInfo":{"name":"submit-contract","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let provider = serde_json::from_value(json!({"id":"local","revision":0,"endpoint":"http://127.0.0.1:1/","protocol":"responses","models":["fixture"]})).unwrap();
    engine.upsert_provider(provider, 0).await.unwrap();
    let (created, _) = call(
        &mut socket,
        2,
        "areal/thread/start",
        json!({"requestId":"create"}),
    )
    .await;
    let id = &created["result"]["thread"]["id"];
    let (queued, _) = call(
        &mut socket,
        3,
        "areal/turn/enqueue",
        json!({"threadId":id,"requestId":"first","input":[{"type":"text","text":"first"}]}),
    )
    .await;
    assert!(queued["result"]["queueItemId"].is_string(), "{queued}");
    let mut params = json!({"threadId":id,"requestId":"second","expectedConfigRevision":0,
        "intent":{"type":"message","input":[{"type":"text","text":"second"}]},
        "model":{"providerId":"local","modelId":"fixture"},"parameters":{"reasoningEffort":"high"}});
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-core-v1.json")).unwrap();
    let request = jsonschema::validator_for(&schema["requests"]["areal/turn/submit"]).unwrap();
    assert!(request.is_valid(&params));
    let (stale, _) = call(&mut socket, 4, "areal/turn/submit", params.clone()).await;
    assert_eq!(stale["error"]["code"], -32009, "{stale}");
    assert_eq!(stale["error"]["data"]["outcome"]["kind"], "rejected");
    params["expectedConfigRevision"] = json!(1);
    let (accepted, _) = call(&mut socket, 5, "areal/turn/submit", params.clone()).await;
    let result = &accepted["result"];
    assert_eq!(result["configRevision"], 2, "{accepted}");
    assert!(result["queueItemId"].is_string() && result.get("turnId").is_none());
    assert_ne!(result["queueItemId"], queued["result"]["queueItemId"]);
    let (retry, _) = call(&mut socket, 6, "areal/turn/submit", params.clone()).await;
    assert_eq!(retry["result"], *result);
    let (read,_) = call(&mut socket,7,"areal/request/read",json!({"threadId":id,"requestId":"second","expectedSubmission":{"method":"areal/turn/submit","params":params,"strict":true}})).await;
    assert_eq!(
        read["result"]["matchedReceipt"]["result"], *result,
        "{read}"
    );
    let queue = engine.queue(id.as_str().unwrap()).await.unwrap();
    assert_eq!(queue.items.len(), 2);
    assert_eq!(queue.items[0].configuration.revision, 1);
    assert_eq!(queue.items[1].configuration.revision, 2);
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[test]
fn interrupt_schema_keeps_guard_optional_and_strict() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-core-v1.json")).unwrap();
    let validator = jsonschema::validator_for(&schema["requests"]["turn/interrupt"]).unwrap();
    assert!(validator.is_valid(&json!({"threadId":"thread","turnId":"original"})));
    assert!(validator.is_valid(
        &json!({"threadId":"thread","turnId":"original","admissionGuard":{"ordinarySession":true}})
    ));
    assert!(
        !validator.is_valid(&json!({"threadId":"thread","turnId":"original","admissionGuard":{}}))
    );
    assert!(!validator.is_valid(&json!({"threadId":"thread","turnId":"original","admissionGuard":{"ordinarySession":true,"configRevision":1}})));
    assert!(
        !validator.is_valid(&json!({"threadId":"thread","turnId":"original","requestId":"new"}))
    );
}

#[tokio::test]
async fn task_request_lookup_filters_shared_principal_identity_by_thread_visibility() {
    use areal_app_server::auth::{Authentication, Permission, Principal};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let visible = engine.create("/fixture".into()).await.unwrap();
    let hidden = engine.create("/fixture".into()).await.unwrap();
    let mut tasks = Vec::new();
    for thread in [&visible, &hidden] {
        tasks.push(engine.task_create("shared-owner".into(), serde_json::from_value(json!({
            "requestId":"same-request","mode":"foreground","threadId":thread.id,"objective":"lookup fixture","tokenBudget":100,"maxTurns":1,"maxActiveSeconds":60
        })).unwrap()).await);
    }
    assert!(tasks[0].is_ok());
    assert!(
        tasks[1].is_err(),
        "same task request ID must reject a changed payload"
    );
    engine.task_create("shared-owner".into(), serde_json::from_value(json!({
        "requestId":"hidden-request","mode":"foreground","threadId":hidden.id,"objective":"hidden fixture","tokenBudget":100,"maxTurns":1,"maxActiveSeconds":60
    })).unwrap()).await.unwrap();
    engine
        .management_submission(
            "shared-owner".into(),
            "project-request".into(),
            "areal/provider/upsert".into(),
            json!({}),
            |_| async { json!({"result":{"secret":"project-only"}}) },
        )
        .await
        .unwrap();
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let token = "receipt-observer-0000000000000000000000000";
    let other_token = "receipt-other-0000000000000000000000000000";
    let auth = Authentication {
        version: 1,
        principals: vec![
            Principal {
                id: "shared-owner".into(),
                token: token.into(),
                permissions: [Permission::Observe].into(),
                thread_ids: Some([visible.id.clone()].into()),
            },
            Principal {
                id: "other-owner".into(),
                token: other_token.into(),
                permissions: [Permission::Observe].into(),
                thread_ids: Some([visible.id.clone()].into()),
            },
        ],
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve_authenticated(
        listener,
        engine.clone(),
        stop.clone(),
        Some(auth),
    ));
    let mut request = format!("ws://{addr}").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    call(
        &mut socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"receipts","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (found, _) = call(
        &mut socket,
        2,
        "areal/request/read",
        json!({"requestId":"same-request"}),
    )
    .await;
    assert_eq!(
        found["result"]["data"][0]["operation"]["method"], "areal/task/create",
        "{found}"
    );
    assert_eq!(found["result"]["data"].as_array().unwrap().len(), 1);
    let receipt = &found["result"]["data"][0];
    assert_eq!(receipt["identity"], "shared-owner");
    assert_eq!(receipt["status"], "completed");
    assert_eq!(receipt["result"], *tasks[0].as_ref().unwrap());
    assert_eq!(
        receipt["operation"]["target"],
        json!({"kind":"task","taskId":tasks[0].as_ref().unwrap()["id"]})
    );
    let (bound_visible, _) = call(
        &mut socket,
        6,
        "areal/request/read",
        json!({"threadId":visible.id,"requestId":"same-request"}),
    )
    .await;
    assert_eq!(bound_visible["result"]["data"], found["result"]["data"]);
    let (hidden, _) = call(
        &mut socket,
        3,
        "areal/request/read",
        json!({"requestId":"hidden-request"}),
    )
    .await;
    assert_eq!(hidden["result"]["data"], json!([]), "{hidden}");
    let (bound, _) = call(
        &mut socket,
        4,
        "areal/request/read",
        json!({"threadId":visible.id,"requestId":"hidden-request"}),
    )
    .await;
    assert_eq!(bound["result"]["data"], json!([]), "{bound}");
    let (project, _) = call(
        &mut socket,
        5,
        "areal/request/read",
        json!({"threadId":visible.id,"requestId":"project-request"}),
    )
    .await;
    assert_eq!(project["result"]["data"], json!([]), "{project}");
    let (proof, _) = call(&mut socket, 7, "areal/request/read", json!({
        "requestId":"missing-creation", "creationAdmission":engine.creation_admission("shared-owner").await
    })).await;
    assert_eq!(proof["result"]["data"], json!([]));
    assert!(
        proof["result"].get("creationAdmission").is_none(),
        "Thread-scoped observers cannot obtain project admission evidence"
    );
    let mut other_request = format!("ws://{addr}").into_client_request().unwrap();
    other_request.headers_mut().insert(
        "Authorization",
        format!("Bearer {other_token}").parse().unwrap(),
    );
    let (mut other_socket, _) = tokio_tungstenite::connect_async(other_request)
        .await
        .unwrap();
    call(
        &mut other_socket,
        1,
        "initialize",
        json!({"clientInfo":{"name":"other-receipts","version":"1"}}),
    )
    .await;
    other_socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (other_owner, _) = call(
        &mut other_socket,
        2,
        "areal/request/read",
        json!({"requestId":"same-request"}),
    )
    .await;
    assert_eq!(other_owner["result"]["data"], json!([]), "{other_owner}");
    other_socket.close(None).await.unwrap();
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn configure_preserves_legacy_management_receipts_after_reopen() {
    use sha2::{Digest, Sha256};
    let hash = |value: &Value| format!("{:x}", Sha256::digest(serde_json::to_vec(value).unwrap()));
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
    let completed_thread = engine.create("/fixture".into()).await.unwrap();
    let unknown_thread = engine.create("/fixture".into()).await.unwrap();
    let fresh_thread = engine.create("/fixture".into()).await.unwrap();
    let completed_params = json!({"threadId":completed_thread.id,"expectedRevision":1,"options":{"appendInstructions":"legacy-config"}});
    let unknown_params = json!({"threadId":unknown_thread.id,"expectedRevision":1,"options":{"appendInstructions":"must-not-replay"}});
    let fresh_params = json!({"threadId":fresh_thread.id,"expectedRevision":1,"options":{"appendInstructions":"fresh-config"}});
    let original = engine
        .configure_thread(serde_json::from_value(completed_params.clone()).unwrap())
        .await
        .unwrap();
    let mut journal = serde_json::Map::new();
    for (identity, method, request_id, params, state, response) in [
        (
            "trusted-embedded-host",
            "areal/thread/configure",
            "legacy-completed",
            &completed_params,
            "completed",
            json!({"result":original}),
        ),
        (
            "trusted-embedded-host",
            "areal/thread/configure",
            "legacy-unknown",
            &unknown_params,
            "accepted",
            Value::Null,
        ),
        (
            "other-owner",
            "areal/thread/configure",
            "fresh-configure",
            &fresh_params,
            "completed",
            json!({"result":"wrong-owner"}),
        ),
        (
            "trusted-embedded-host",
            "areal/plan/update",
            "fresh-configure",
            &fresh_params,
            "completed",
            json!({"result":"wrong-method"}),
        ),
    ] {
        journal.insert(hash(&json!([identity, method, request_id])), json!({
            "identity":identity,"requestId":request_id,"method":method,"digest":hash(params),"state":state,"response":response
        }));
    }
    engine.shutdown().await;
    drop(engine);
    let journal_path = dir.path().join("desktop/submissions.json");
    std::fs::create_dir_all(journal_path.parent().unwrap()).unwrap();
    std::fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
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
        json!({"clientInfo":{"name":"legacy-configure","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let mut completed_request = completed_params.clone();
    completed_request["requestId"] = json!("legacy-completed");
    let (completed, _) = call(
        &mut socket,
        2,
        "areal/thread/configure",
        completed_request.clone(),
    )
    .await;
    completed_request["options"]["appendInstructions"] = json!("changed");
    let (conflict, _) = call(&mut socket, 3, "areal/thread/configure", completed_request).await;
    let mut unknown_request = unknown_params;
    unknown_request["requestId"] = json!("legacy-unknown");
    let (unknown, _) = call(
        &mut socket,
        4,
        "areal/thread/configure",
        unknown_request.clone(),
    )
    .await;
    let (unknown_repeat, _) = call(&mut socket, 5, "areal/thread/configure", unknown_request).await;
    let (unknown_config, _) = call(
        &mut socket,
        6,
        "areal/thread/inspect",
        json!({"threadId":unknown_thread.id}),
    )
    .await;
    let mut fresh_request = fresh_params;
    fresh_request["requestId"] = json!("fresh-configure");
    let (fresh, _) = call(&mut socket, 7, "areal/thread/configure", fresh_request).await;
    let (archived, _) = call(
        &mut socket,
        8,
        "areal/thread/archive",
        json!({"threadId":fresh_thread.id,"requestId":"archive-fresh"}),
    )
    .await;
    let (archive_receipt, _) = call(
        &mut socket,
        9,
        "areal/request/read",
        json!({"threadId":fresh_thread.id,"requestId":"archive-fresh"}),
    )
    .await;
    let (malformed, _) = call(
        &mut socket,
        10,
        "areal/thread/configure",
        json!({"threadId":unknown_thread.id,"expectedRevision":1,"requestId":7}),
    )
    .await;
    socket.close(None).await.unwrap();
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
    assert_eq!(
        completed["result"],
        json!(original),
        "completed={completed}; unknown={unknown}; state={unknown_config}"
    );
    assert_eq!(conflict["error"]["code"], -32009, "{conflict}");
    assert_eq!(conflict["error"]["data"]["outcome"]["kind"], "rejected");
    assert_eq!(
        malformed["error"]["data"]["outcome"]["kind"], "rejected",
        "{malformed}"
    );
    assert_eq!(
        unknown["error"]["data"]["outcome"]["kind"], "admitted",
        "{unknown}"
    );
    assert_eq!(
        unknown["error"]["data"]["outcome"]["operation"]["target"]["threadId"],
        unknown_thread.id
    );
    assert_eq!(
        unknown["error"]["data"]["outcome"]["operation"]["requestId"],
        "legacy-unknown"
    );
    assert_eq!(unknown_repeat["error"], unknown["error"]);
    assert_eq!(
        unknown_config["result"]["configuration"]["revision"], 1,
        "{unknown_config}"
    );
    assert_eq!(fresh["result"]["revision"], 2, "{fresh}");
    assert_eq!(archived["result"]["archived"], true, "{archived}");
    assert_eq!(
        archive_receipt["result"]["data"][0]["result"], archived["result"],
        "{archive_receipt}"
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(journal_path).unwrap()).unwrap();
    assert_eq!(
        saved["entries"].as_object().unwrap().len(),
        journal.len() + 1,
        "new configure must use the Thread receipt store; only archive adds a management record"
    );
}

#[tokio::test]
async fn creation_journal_protocol_distinguishes_retired_absence_from_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let mut original_binding = Value::Null;
    let mut original_thread = Value::Null;
    for generation in 0..2 {
        let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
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
            json!({"clientInfo":{"name":"creation-journal","version":"1"}}),
        )
        .await;
        socket
            .send(Wire::Text(
                json!({"method":"initialized"}).to_string().into(),
            ))
            .await
            .unwrap();
        let (cap, _) = call(&mut socket, 2, "areal/capabilities", json!({})).await;
        let journal = &cap["result"]["features"]["threadCreationJournal"];
        assert_eq!(journal["version"], 1);
        let binding = journal["binding"].clone();
        if generation == 0 {
            original_binding = binding.clone();
        } else {
            assert_eq!(binding["journalEpoch"], original_binding["journalEpoch"]);
            assert_ne!(
                binding["coreInstanceId"],
                original_binding["coreInstanceId"]
            );
        }
        let (missing, _) = call(
            &mut socket,
            3,
            "areal/request/read",
            json!({"requestId":"not-dispatched","creationAdmission":original_binding}),
        )
        .await;
        assert_eq!(
            missing["result"]["creationAdmission"]["status"],
            if generation == 0 {
                "unconfirmed"
            } else {
                "notAdmitted"
            }
        );
        assert!(missing["result"]["data"].as_array().unwrap().is_empty());
        if generation == 0 {
            let parameters = json!({"requestId":"created-once","creationAdmission":binding});
            let (created, _) = call(&mut socket, 4, "areal/thread/start", parameters.clone()).await;
            original_thread = created["result"]["thread"]["id"].clone();
            assert!(original_thread.is_string(), "{created}");
            let (duplicate, _) = call(&mut socket, 5, "areal/thread/start", parameters).await;
            assert_eq!(duplicate["result"]["thread"]["id"], original_thread);
        } else {
            let (late, _) = call(
                &mut socket,
                4,
                "areal/thread/start",
                json!({"requestId":"not-dispatched","creationAdmission":original_binding}),
            )
            .await;
            assert_eq!(late["error"]["data"]["outcome"]["kind"], "rejected");
            let (found, _) = call(
                &mut socket,
                5,
                "areal/request/read",
                json!({"requestId":"created-once","creationAdmission":original_binding}),
            )
            .await;
            assert_eq!(found["result"]["data"].as_array().unwrap().len(), 1);
            assert_eq!(found["result"]["data"][0]["threadId"], original_thread);
            assert_eq!(found["result"]["data"][0]["status"], "completed");
            let (legacy, _) = call(
                &mut socket,
                6,
                "areal/request/read",
                json!({"requestId":"not-dispatched"}),
            )
            .await;
            assert!(legacy["result"].get("creationAdmission").is_none());
            assert!(legacy["result"]["data"].as_array().unwrap().is_empty());
        }
        assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 1);
        drop(socket);
        stop.cancel();
        server.await.unwrap().unwrap();
        engine.shutdown().await;
        drop(engine);
    }
}

#[tokio::test]
async fn goal_control_conflict_returns_rejected_outcome() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(TextModel), Limits::default()).unwrap();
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
        json!({"clientInfo":{"name":"goal-rejection","version":"1"}}),
    )
    .await;
    socket
        .send(Wire::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await
        .unwrap();
    let (started, _) = call(
        &mut socket,
        2,
        "areal/thread/start",
        json!({"requestId": "goal-rejection-thread-1"}),
    )
    .await;
    let thread_id = started["result"]["thread"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("unexpected thread/start response: {started}"));
    // 过期的 expectedRevision / 不存在的 goalId 必须在提交前返回明确 rejected，避免 Host 落成 SUBMISSION_UNKNOWN。
    let (resumed, _) = call(
        &mut socket,
        3,
        "areal/goal/resume",
        json!({
            "requestId": "goal-resume-conflict-1",
            "threadId": thread_id,
            "goalId": "missing-goal",
            "expectedRevision": 99
        }),
    )
    .await;
    assert_eq!(resumed["error"]["code"], -32009, "{resumed}");
    assert_eq!(
        resumed["error"]["data"]["outcome"]["kind"], "rejected",
        "{resumed}"
    );
    assert_eq!(
        resumed["error"]["data"]["recovery"]["kind"], "none",
        "{resumed}"
    );
    let (created, _) = call(
        &mut socket,
        4,
        "areal/goal/create",
        json!({
            "requestId": "goal-create-conflict-1",
            "threadId": thread_id,
            "expectedRevision": 99,
            "objective": "test objective"
        }),
    )
    .await;
    assert_eq!(created["error"]["code"], -32009, "{created}");
    assert_eq!(
        created["error"]["data"]["outcome"]["kind"], "rejected",
        "{created}"
    );
    drop(socket);
    stop.cancel();
    server.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn high_frequency_chat_sse_reasoning_burst_survives_slow_and_headless_websocket_observers() {
    use axum::{Router, routing::post};
    let mut expected_reasoning = String::new();
    let mut sse_payload = String::new();
    for idx in 1..=3000usize {
        let token = format!("k{idx} ");
        expected_reasoning.push_str(&token);
        sse_payload.push_str(&format!(
            "data: {}\n\n",
            json!({
                "id": "chatcmpl-stream-interval-1",
                "choices": [{"index": 0, "delta": {"reasoning_content": token}}]
            })
        ));
    }
    let expected_answer = "final answer after 3000 reasoning tokens";
    sse_payload.push_str(&format!(
        "data: {}\n\ndata: [DONE]\n\n",
        json!({
            "id": "chatcmpl-stream-interval-1",
            "choices": [{
                "index": 0,
                "delta": {"content": expected_answer},
                "finish_reason": "stop"
            }],
            "usage": {"prompt_tokens": 120, "completion_tokens": 3010}
        })
    ));

    let sse_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sse_addr = sse_listener.local_addr().unwrap();
    let sse_stop = CancellationToken::new();
    let sse_signal = sse_stop.clone();
    let body = Arc::new(sse_payload);
    let mock_sglang = tokio::spawn(async move {
        let app = Router::new().route(
            "/v1/chat/completions",
            post({
                let body = body.clone();
                move |_: axum::body::Bytes| {
                    let body = body.clone();
                    async move {
                        let chunks: Vec<_> = body
                            .as_bytes()
                            .chunks(4096)
                            .map(|c| {
                                Ok::<_, std::convert::Infallible>(
                                    axum::body::Bytes::copy_from_slice(c),
                                )
                            })
                            .collect();
                        axum::http::Response::builder()
                            .header(axum::http::header::CONTENT_TYPE, "text/event-stream")
                            .body(axum::body::Body::from_stream(futures_util::stream::iter(
                                chunks,
                            )))
                            .unwrap()
                    }
                }
            }),
        );
        axum::serve(sse_listener, app)
            .with_graceful_shutdown(sse_signal.cancelled_owned())
            .await
            .unwrap();
    });

    let dir = tempfile::tempdir().unwrap();
    let model = areal_engine::model::ChatModel::new(
        format!("http://{sse_addr}/v1/chat/completions"),
        "qwen38-mtp-fixture".into(),
        None,
    )
    .unwrap();
    let engine = Engine::open(dir.path(), Arc::new(model), Limits::default()).unwrap();
    let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = ws_listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        ws_listener,
        engine.clone(),
        stop.clone(),
    ));

    let (mut headless_ws, _) = tokio_tungstenite::connect_async(format!("ws://{ws_addr}"))
        .await
        .unwrap();
    let (init_reply, _) = call(
        &mut headless_ws,
        1,
        "initialize",
        json!({
            "clientInfo": {"name": "areal_tui", "version": "0.1.28"},
            "capabilities": {
                "optOutNotificationMethods": [
                    "item/reasoning/textDelta",
                    "item/reasoning/summaryTextDelta"
                ]
            }
        }),
    )
    .await;
    assert!(init_reply["error"].is_null(), "{init_reply}");
    headless_ws
        .send(Wire::Text(
            json!({"method": "initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    let (mut slow_ui_ws, _) = tokio_tungstenite::connect_async(format!("ws://{ws_addr}"))
        .await
        .unwrap();
    let (ui_init, _) = call(
        &mut slow_ui_ws,
        1,
        "initialize",
        json!({"clientInfo": {"name": "areal_tui_interactive", "version": "0.1.28"}}),
    )
    .await;
    assert!(ui_init["error"].is_null(), "{ui_init}");
    slow_ui_ws
        .send(Wire::Text(
            json!({"method": "initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    let (started_thread, _) = call(&mut headless_ws, 2, "thread/start", json!({})).await;
    let thread_id = started_thread["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (observed, _) = call(
        &mut slow_ui_ws,
        2,
        "areal/thread/observe",
        json!({"threadId": thread_id, "mode": "bounded"}),
    )
    .await;
    assert!(observed["error"].is_null(), "{observed}");

    let (turn_started, pre_events) = call(
        &mut headless_ws,
        3,
        "areal/turn/start",
        json!({
            "requestId": "burst-turn-1",
            "threadId": thread_id,
            "input": [{"type": "text", "text": "solve hard problem"}],
            "interactionMode": "headless"
        }),
    )
    .await;
    assert!(turn_started["error"].is_null(), "{turn_started}");

    // 模拟高并发沙箱 CPU 抖动导致客户端延迟消费，验证两端均不会因 3000 帧思考洪峰被踢断连。
    tokio::time::sleep(Duration::from_millis(80)).await;

    let mut headless_reasoning_frames = 0usize;
    let mut headless_text = String::new();
    let mut headless_done = false;
    for ev in pre_events {
        if matches!(
            ev["method"].as_str(),
            Some("item/reasoning/textDelta" | "item/reasoning/summaryTextDelta")
        ) {
            headless_reasoning_frames += 1;
        }
        if ev["method"] == "item/agentMessage/delta" {
            headless_text.push_str(ev["params"]["delta"].as_str().unwrap_or(""));
        }
        if ev["method"] == "turn/completed" {
            assert_eq!(ev["params"]["turn"]["status"], "completed", "{ev}");
            headless_done = true;
        }
    }
    while !headless_done {
        let frame = tokio::time::timeout(Duration::from_secs(5), headless_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Wire::Text(text) = frame else {
            panic!("unexpected frame on headless_ws: {frame:?}");
        };
        let ev: Value = serde_json::from_str(&text).unwrap();
        if matches!(
            ev["method"].as_str(),
            Some("item/reasoning/textDelta" | "item/reasoning/summaryTextDelta")
        ) {
            headless_reasoning_frames += 1;
        }
        if ev["method"] == "item/agentMessage/delta" {
            headless_text.push_str(ev["params"]["delta"].as_str().unwrap_or(""));
        }
        if ev["method"] == "turn/completed" {
            assert_eq!(ev["params"]["turn"]["status"], "completed", "{ev}");
            headless_done = true;
        }
    }
    assert_eq!(
        headless_reasoning_frames, 0,
        "headless opt-out must suppress all reasoning deltas"
    );
    assert_eq!(headless_text, expected_answer);

    let mut ui_reasoning = String::new();
    let mut ui_reasoning_frames = 0usize;
    let mut ui_text = String::new();
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), slow_ui_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Wire::Text(text) = frame else {
            panic!("slow interactive observer disconnected or got non-text frame: {frame:?}");
        };
        let ev: Value = serde_json::from_str(&text).unwrap();
        match ev["method"].as_str() {
            Some("item/reasoning/textDelta") => {
                ui_reasoning_frames += 1;
                ui_reasoning.push_str(ev["params"]["delta"].as_str().unwrap());
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            Some("item/agentMessage/delta") => {
                ui_text.push_str(ev["params"]["delta"].as_str().unwrap());
            }
            Some("turn/completed") => {
                assert_eq!(ev["params"]["turn"]["status"], "completed", "{ev}");
                break;
            }
            _ => {}
        }
    }
    assert_eq!(ui_reasoning, expected_reasoning);
    assert_eq!(ui_text, expected_answer);
    assert!(
        ui_reasoning_frames < 256,
        "3000 single-token deltas must coalesce well below queue limits, got {ui_reasoning_frames} frames"
    );

    drop(headless_ws);
    drop(slow_ui_ws);
    stop.cancel();
    sse_stop.cancel();
    server.await.unwrap().unwrap();
    mock_sglang.await.unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn seventy_thousand_token_chat_sse_stream_preserves_exact_output_usage_and_latency() {
    use axum::{
        Router,
        body::Body,
        http::{Response, header::CONTENT_TYPE},
        routing::post,
    };

    // 真实复刻反馈场景规模：单条轨迹 70,000 个单 token SSE 帧（65,000 thinking + 5,000 content，stream_interval=1），
    // 包含多字节 UTF-8、转义字符与逐帧累计 usage，验证：
    // 1) 最终模型返回与持久化的 reasoning + content 逐字符 100% 一致，无乱序、无截断、无重印；
    // 2) ModelUsage 累计精确等于 (2048, 70000)，无重复计费或漏记；
    // 3) Headless 与慢速交互双观察者全程零断连，且 70k 帧全链路流式处理耗时保持亚秒到数秒级高性能。
    let reasoning_tokens = 65_000u64;
    let answer_tokens = 5_000u64;
    let total_tokens = reasoning_tokens + answer_tokens;

    let mut expected_reasoning = String::with_capacity(220_000);
    for step in 1..=reasoning_tokens {
        let tok = match step % 7 {
            0 => "思",
            1 => "🦀",
            2 => "\"",
            3 => "\\",
            4 => "\n",
            5 => "a",
            _ => " ",
        };
        expected_reasoning.push_str(tok);
    }
    let mut expected_answer = String::with_capacity(20_000);
    for step in 1..=answer_tokens {
        let tok = match step % 5 {
            0 => "答",
            1 => "✅",
            2 => "\n",
            3 => "ok",
            _ => " ",
        };
        expected_answer.push_str(tok);
    }

    let sse_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sse_addr = sse_listener.local_addr().unwrap();
    let sse_stop = CancellationToken::new();
    let sse_stop_server = sse_stop.clone();
    let mock_sglang = tokio::spawn(async move {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |_: axum::body::Bytes| async move {
                // 模拟真实 SGLang 高频分批网络块（每 64 个单 token SSE 帧组成一个 TCP 块流式刷出）。
                let stream = futures_util::stream::unfold(1u64, move |cursor| async move {
                    if cursor > total_tokens + 1 {
                        return None;
                    }
                    if cursor == total_tokens + 1 {
                        return Some((
                            Ok::<_, std::convert::Infallible>(axum::body::Bytes::from_static(
                                b"data: [DONE]\n\n",
                            )),
                            cursor + 1,
                        ));
                    }
                    let mut chunk = String::with_capacity(12 * 1024);
                    let end = if cursor <= reasoning_tokens {
                        (cursor + 63).min(reasoning_tokens)
                    } else {
                        (cursor + 63).min(total_tokens)
                    };
                    for step in cursor..=end {
                        if step <= reasoning_tokens {
                            let tok = match step % 7 {
                                0 => "思",
                                1 => "🦀",
                                2 => "\"",
                                3 => "\\",
                                4 => "\n",
                                5 => "a",
                                _ => " ",
                            };
                            chunk.push_str(&format!(
                                "data: {}\n\n",
                                json!({
                                    "id": "chatcmpl-70k",
                                    "choices": [{"index": 0, "delta": {"reasoning_content": tok}, "finish_reason": Value::Null}],
                                    "usage": {"prompt_tokens": 2048, "completion_tokens": step}
                                })
                            ));
                        } else {
                            let a_step = step - reasoning_tokens;
                            let tok = match a_step % 5 {
                                0 => "答",
                                1 => "✅",
                                2 => "\n",
                                3 => "ok",
                                _ => " ",
                            };
                            let finish = if a_step == answer_tokens {
                                json!("stop")
                            } else {
                                Value::Null
                            };
                            chunk.push_str(&format!(
                                "data: {}\n\n",
                                json!({
                                    "id": "chatcmpl-70k",
                                    "choices": [{"index": 0, "delta": {"content": tok}, "finish_reason": finish}],
                                    "usage": {"prompt_tokens": 2048, "completion_tokens": step}
                                })
                            ));
                        }
                    }
                    Some((
                        Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(chunk)),
                        end + 1,
                    ))
                });
                Response::builder()
                    .header(CONTENT_TYPE, "text/event-stream")
                    .body(Body::from_stream(stream))
                    .unwrap()
            }),
        );
        axum::serve(sse_listener, app)
            .with_graceful_shutdown(sse_stop_server.cancelled_owned())
            .await
            .unwrap();
    });

    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(
        areal_engine::model::ChatModel::new(
            format!("http://{sse_addr}/v1/chat/completions"),
            "qwen-3.8-27b-mtp".into(),
            None,
        )
        .unwrap(),
    );
    let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let server = tokio::spawn(areal_app_server::serve(
        listener,
        engine.clone(),
        stop.clone(),
    ));

    let ws_cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
        .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));

    let (mut headless_ws, _) = tokio_tungstenite::connect_async_with_config(
        format!("ws://{ws_addr}"),
        Some(ws_cfg),
        false,
    )
    .await
    .unwrap();
    let (init_reply, _) = call(
        &mut headless_ws,
        1,
        "initialize",
        json!({
            "clientInfo": {"name": "areal_tui", "version": "0.1.28"},
            "capabilities": {
                "optOutNotificationMethods": [
                    "item/reasoning/textDelta",
                    "item/reasoning/summaryTextDelta"
                ]
            }
        }),
    )
    .await;
    assert!(init_reply["error"].is_null(), "{init_reply}");
    headless_ws
        .send(Wire::Text(
            json!({"method": "initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    let (mut ui_ws, _) = tokio_tungstenite::connect_async_with_config(
        format!("ws://{ws_addr}"),
        Some(ws_cfg),
        false,
    )
    .await
    .unwrap();
    let (ui_init, _) = call(
        &mut ui_ws,
        1,
        "initialize",
        json!({"clientInfo": {"name": "areal_tui_interactive", "version": "0.1.28"}}),
    )
    .await;
    assert!(ui_init["error"].is_null(), "{ui_init}");
    ui_ws
        .send(Wire::Text(
            json!({"method": "initialized"}).to_string().into(),
        ))
        .await
        .unwrap();

    let (started_thread, _) = call(&mut headless_ws, 2, "thread/start", json!({})).await;
    let thread_id = started_thread["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (observed, _) = call(
        &mut ui_ws,
        2,
        "areal/thread/observe",
        json!({"threadId": thread_id}),
    )
    .await;
    assert!(observed["error"].is_null(), "{observed}");

    let started_at = std::time::Instant::now();
    let (turn_started, pre_events) = call(
        &mut headless_ws,
        3,
        "areal/turn/start",
        json!({
            "requestId": "burst-70k-1",
            "threadId": thread_id,
            "input": [{"type": "text", "text": "70k token deep reasoning benchmark"}],
            "interactionMode": "headless"
        }),
    )
    .await;
    assert!(turn_started["error"].is_null(), "{turn_started}");

    // 并发在两侧消费（模拟 UI 端偶发重绘停顿，同时验证两端拼接结果 100% 精确一致）。
    let headless_task = tokio::spawn(async move {
        let mut reasoning_frames = 0usize;
        let mut answer = String::new();
        let mut terminal_turn = Value::Null;
        for ev in pre_events {
            if matches!(
                ev["method"].as_str(),
                Some("item/reasoning/textDelta" | "item/reasoning/summaryTextDelta")
            ) {
                reasoning_frames += 1;
            }
            if ev["method"] == "item/agentMessage/delta" {
                answer.push_str(ev["params"]["delta"].as_str().unwrap_or(""));
            }
            if ev["method"] == "turn/completed" {
                terminal_turn = ev["params"]["turn"].clone();
            }
        }
        while terminal_turn.is_null() {
            let frame = tokio::time::timeout(Duration::from_secs(30), headless_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let Wire::Text(text) = frame else {
                panic!("unexpected frame on headless_ws: {frame:?}");
            };
            let ev: Value = serde_json::from_str(&text).unwrap();
            if matches!(
                ev["method"].as_str(),
                Some("item/reasoning/textDelta" | "item/reasoning/summaryTextDelta")
            ) {
                reasoning_frames += 1;
            }
            if ev["method"] == "item/agentMessage/delta" {
                answer.push_str(ev["params"]["delta"].as_str().unwrap_or(""));
            }
            if ev["method"] == "turn/completed" {
                terminal_turn = ev["params"]["turn"].clone();
            }
        }
        (reasoning_frames, answer, terminal_turn, headless_ws)
    });

    let ui_task = tokio::spawn(async move {
        let mut reasoning = String::new();
        let mut answer = String::new();
        let mut phase = 0u8; // 0: start/reasoning, 1: answer
        let mut count = 0usize;
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(30), ui_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let Wire::Text(text) = frame else {
                panic!("unexpected frame on ui_ws: {frame:?}");
            };
            let ev: Value = serde_json::from_str(&text).unwrap();
            match ev["method"].as_str() {
                Some("item/reasoning/textDelta") => {
                    assert_eq!(
                        phase, 0,
                        "reasoning delta must never arrive after text delta"
                    );
                    reasoning.push_str(ev["params"]["delta"].as_str().unwrap());
                    count += 1;
                    if count.is_multiple_of(32) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
                Some("item/agentMessage/delta") => {
                    phase = 1;
                    answer.push_str(ev["params"]["delta"].as_str().unwrap());
                }
                Some("turn/completed") => {
                    assert_eq!(ev["params"]["turn"]["status"], "completed", "{ev}");
                    break;
                }
                _ => {}
            }
        }
        (reasoning, answer, ui_ws)
    });

    let (headless_res, ui_res) = tokio::join!(headless_task, ui_task);
    let elapsed = started_at.elapsed();
    let (headless_reasoning_frames, headless_answer, terminal_turn, headless_ws) =
        headless_res.unwrap();
    let (ui_reasoning, ui_answer, ui_ws) = ui_res.unwrap();

    assert_eq!(headless_reasoning_frames, 0);
    assert_eq!(headless_answer, expected_answer);
    assert_eq!(ui_reasoning, expected_reasoning);
    assert_eq!(ui_answer, expected_answer);
    assert_eq!(terminal_turn["status"], "completed");
    assert_eq!(terminal_turn["usage"]["inputTokens"], 2048);
    assert_eq!(terminal_turn["usage"]["outputTokens"], total_tokens);

    // 核对 Engine 权威落盘快照与流式拼接结果逐字完全一致。
    let persisted = engine.read(&thread_id, true).await.unwrap();
    assert_eq!(persisted.turns.len(), 1);
    let turn = &persisted.turns[0];
    let persisted_usage = turn.usage.as_ref().unwrap();
    assert_eq!(persisted_usage.input_tokens, 2048);
    assert_eq!(persisted_usage.output_tokens, total_tokens);
    let trace_usage = turn.trace.activities[0].usage.as_ref().unwrap();
    assert_eq!(trace_usage.input_tokens, 2048);
    assert_eq!(trace_usage.output_tokens, total_tokens);

    let persisted_reasoning = turn
        .items
        .iter()
        .find_map(|item| match item {
            areal_protocol::Item::Reasoning { content, .. } => Some(content.join("")),
            _ => None,
        })
        .unwrap();
    let persisted_answer = turn
        .items
        .iter()
        .find_map(|item| match item {
            areal_protocol::Item::AgentMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(persisted_reasoning, expected_reasoning);
    assert_eq!(persisted_answer, expected_answer);
    assert!(
        elapsed < Duration::from_secs(15),
        "70k token SSE stream took unexpectedly long: {elapsed:?}"
    );

    drop(headless_ws);
    drop(ui_ws);
    stop.cancel();
    sse_stop.cancel();
    server.await.unwrap().unwrap();
    mock_sglang.await.unwrap();
    engine.shutdown().await;
}
