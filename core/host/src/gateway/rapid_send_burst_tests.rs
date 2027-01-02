//! Real Host writer, SQLite journal, App Server and Engine. Only Responses is held.
use super::*;
use crate::server::{loopback, schedule_connection::SubmitFault};
use tokio::sync::oneshot;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::client::IntoClientRequest};
use tokio_util::task::AbortOnDropHandle;

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

#[path = "unified_fifo_tests.rs"]
mod unified_fifo_tests;

async fn connect(f: &Fixture) -> Socket {
    connect_with(f, false).await
}

async fn connect_with(f: &Fixture, deferred: bool) -> Socket {
    let mut capabilities = vec!["gui-read-v1", "gui-write-v1"];
    if deferred {
        capabilities.push("deferredSendV1");
    }
    let ticket = f
        .host
        .loopback
        .ticket(areal_protocol::host::LocalWebTicketParams {
            client_instance_id: None,
            window_epoch: None,
            expected_generation: f.host.identity.generation.clone(),
            origin: "areal-ui://app".into(),
        })
        .unwrap();
    let mut ws = ticket.websocket_url.into_client_request().unwrap();
    ws.headers_mut()
        .insert("origin", "areal-ui://app".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(ws).await.unwrap();
    let hello = exchange(
        &mut socket,
        &json!({"version":1,"id":"hello","method":"hello","params":{
            "protocolVersions":[1],"capabilities":capabilities,
            "ticket":ticket.ticket,"expectedGeneration":ticket.generation
        }}),
    )
    .await;
    assert_eq!(hello["result"]["hostId"], f.host.identity.host_id);
    assert_eq!(
        hello["result"]["negotiatedCapabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("deferredSendV1")),
        deferred
    );
    assert_eq!(
        hello["result"]["gatewayGeneration"],
        f.host.identity.generation
    );
    socket
}

async fn write(socket: &mut Socket, request: &Value) {
    socket
        .send(Message::Text(request.to_string().into()))
        .await
        .unwrap();
}

async fn read(socket: &mut Socket, request: &Value) -> Value {
    loop {
        let msg = socket.next().await.unwrap().unwrap();
        let frame: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        if frame.get("id").is_some() {
            assert_eq!(frame["id"], request["id"], "{frame}");
            return frame;
        }
    }
}

async fn exchange(socket: &mut Socket, request: &Value) -> Value {
    write(socket, request).await;
    read(socket, request).await
}

fn command(f: &Fixture, method: &str, params: Value) -> Value {
    let mut request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
    request["version"] = json!(1);
    request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,
        "grantRevision":0,"serviceGeneration":"core-generation"});
    request
}

fn send(f: &Fixture, created: &Value, text: &str) -> Value {
    command(
        f,
        "session.send",
        json!({"threadId":created["threadId"],
        "expectedConfigRevision":created["configRevision"],"text":text,
        "enqueue":true,"expectedTurnId":created["turnId"]}),
    )
}

fn command_identity(reply: &Value, request: &Value, unknown: bool) {
    assert_eq!(reply["commandId"], request["commandId"], "{reply}");
    assert_eq!(reply["submissionUnknown"], unknown, "{reply}");
    assert_eq!(reply["method"], request["method"], "{reply}");
}

fn loopback_error(error: &Value, request: &Value, unknown: bool) {
    serde_json::from_value::<areal_protocol::host::LoopbackError>(error.clone()).unwrap();
    command_identity(error, request, unknown);
}

fn identity(reply: &Value, request: &Value, unknown: bool) {
    command_identity(reply, request, unknown);
    assert_eq!(
        reply["target"]["projectId"], request["context"]["projectId"],
        "{reply}"
    );
    if request["method"] == "session.create" {
        assert_eq!(reply["target"]["requestId"], request["commandId"]);
    }
    for key in [
        "threadId",
        "expectedConfigRevision",
        "operation",
        "expectedRevision",
    ] {
        if let Some(expected) = request["params"].get(key) {
            assert_eq!(&reply["target"][key], expected, "{reply}");
        }
    }
}

async fn run(case: impl AsyncFnOnce(&Fixture, &areal_engine::Engine, &mut Socket, &Value)) {
    run_held(async |f, engine, socket, created, _, _| case(f, engine, socket, created).await).await;
}

async fn run_held(
    case: impl AsyncFnOnce(
        &mut Fixture,
        &std::sync::Arc<areal_engine::Engine>,
        &mut Socket,
        &Value,
        &mut mpsc::UnboundedReceiver<(Value, oneshot::Sender<()>)>,
        &AbortOnDropHandle<Result<()>>,
    ),
) {
    tokio::task::LocalSet::new()
        .run_until(Box::pin(async {
            tokio::time::timeout(
                Duration::from_secs(12),
                Box::pin(async {
                    let (model, mut calls, model_server) =
                        composer_controls_tests::held_model().await;
                    let root = tempfile::tempdir().unwrap();
                    let workspace = root.path().join("workspace");
                    storage::private_dir(&workspace).unwrap();
                    // Engine checks Runtime capability negotiation for the default "ask" preset.
                    // These text-only turns never request tools or launch a process.
                    let runtime = areal_engine::tools::RuntimeConfig {
                        client: areal_runtime_client::Client::deferred(
                            tokio::process::Command::new(root.path().join("unused-runtime")),
                            json!({"methods":["fs.execute"],"restrictedScopeIsolation":true,"fullAccess":false}),
                        ),
                        workspace,
                        writable: true,
                        command_scope: None,
                        command_scratch: None,
                    };
                    let engine = areal_engine::Engine::open_with_runtime(
                        &root.path().join("engine"),
                        std::sync::Arc::new(model),
                        areal_engine::Limits::default(),
                        runtime,
                    )
                    .unwrap();
                    let mut f = Fixture::with_server_in(root, None, None, Some(engine.clone())).await;
                    let _model = AbortOnDropHandle::new(model_server);
                    let mut listener = loopback::bind(f.host.clone(), true).await.unwrap();
                    let listener = AbortOnDropHandle::new(tokio::task::spawn_local(async move {
                        listener.run().await
                    }));
                    let mut socket = connect(&f).await;
                    let create =
                        command(&f, "session.create", json!({"firstMessage":{"text":"1"}}));
                    let frame = exchange(&mut socket, &create).await;
                    let created = &frame["result"];
                    assert_eq!(created["admissionState"], "accepted", "{frame}");
                    identity(created, &create, false);
                    assert!(created["turnId"].is_string() && created["configRevision"].is_u64());
                    assert!(f.host.home.join("host/host.db").is_file());
                    let (_, hold) = calls.recv().await.unwrap();
                    case(&mut f, &engine, &mut socket, created, &mut calls, &listener).await;
                    assert!(calls.is_empty());
                    drop(socket);
                    drop(f);
                    engine.shutdown().await;
                    drop(hold);
                }),
            )
            .await
            .unwrap()
        }))
        .await
}

async fn burst(
    f: &Fixture,
    engine: &areal_engine::Engine,
    socket: &mut Socket,
    created: &Value,
    delay: Duration,
) {
    let mut requests = Vec::new();
    for n in 2..=11 {
        let request = send(f, created, &n.to_string());
        write(socket, &request).await;
        requests.push(request);
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
    }
    let thread = created["threadId"].as_str().unwrap();
    let mut ids = std::collections::HashSet::new();
    let mut ordered = Vec::new();
    for request in requests {
        let frame = read(socket, &request).await;
        let reply = &frame["result"];
        assert_eq!(reply["admissionState"], "accepted", "{frame}");
        identity(reply, &request, false);
        let id = reply["receipt"]["queueItemId"].as_str().unwrap().to_owned();
        assert!(ids.insert(id.clone()));
        ordered.push(id);
    }
    let state = engine.read(thread, true).await.unwrap();
    assert_eq!(state.turns.len(), 1);
    assert_eq!(
        state.turns[0].status,
        areal_protocol::TurnStatus::InProgress
    );
    assert_eq!(state.turns[0].id, created["turnId"]);
    let queue = engine.queue(thread).await.unwrap();
    assert_eq!(queue.items.len(), 10);
    for (i, item) in queue.items.iter().enumerate() {
        assert_eq!(item.status, "pending");
        assert_eq!(item.id, ordered[i]);
        assert_eq!(json!(item.input)[0]["text"], (i + 2).to_string());
    }
}

#[tokio::test]
async fn brand_new_thread_back_to_back_fifo() {
    run(async |f, engine, socket, created| {
        burst(f, engine, socket, created, Duration::ZERO).await;
    })
    .await;
}

#[tokio::test]
async fn busy_thread_ten_ms_fifo() {
    run(async |f, engine, _, created| {
        let mut other = connect(f).await;
        burst(f, engine, &mut other, created, Duration::from_millis(10)).await;
    })
    .await;
}

#[tokio::test]
async fn resync_rejection_has_original_target() {
    run(async |f, _, socket, created| {
        let mut req = send(f, created, "2");
        req["context"]["serviceGeneration"] = json!("stale");
        let frame = exchange(socket, &req).await;
        let reply = &frame["result"];
        assert_eq!(reply["error"]["code"], "RESYNC_REQUIRED", "{frame}");
        assert_eq!(reply["admissionState"], "rejected");
        serde_json::from_value::<areal_protocol::host::RemoteCommandResult>(reply.clone()).unwrap();
        identity(reply, &req, false);
        assert_eq!(reply["target"]["projectId"], "project");
    })
    .await;
}

async fn hold_submit(f: &Fixture, socket: &mut Socket, request: &Value) -> oneshot::Sender<()> {
    let (entered, wait) = oneshot::channel();
    f.host
        .schedules
        .connections
        .submit_fault
        .set(Some(SubmitFault::Hold(entered)));
    write(socket, request).await;
    wait.await.unwrap()
}

#[tokio::test]
async fn seventeenth_write_rejected_before_admission() {
    run(async |f, _, socket, created| {
        let first = send(f, created, "2");
        let release = hold_submit(f, socket, &first).await;
        let mut queued = Vec::new();
        for n in 3..=17 {
            let req = send(f, created, &n.to_string());
            write(socket, &req).await;
            queued.push(req);
        }
        let overflow = send(f, created, "18");
        for (req, unknown) in [(&overflow, false), (&queued[0], true), (&first, true)] {
            let mut duplicate = req.clone();
            duplicate["id"] = json!(uuid::Uuid::new_v4());
            let frame = exchange(socket, &duplicate).await;
            assert_eq!(frame["error"]["reason"], "commandQueueFull", "{frame}");
            loopback_error(&frame["error"], req, unknown);
        }
        release.send(()).unwrap();
        for req in std::iter::once(first).chain(queued) {
            assert_eq!(
                read(socket, &req).await["result"]["admissionState"],
                "accepted"
            );
        }
    })
    .await;
}

fn lookup(req: &Value) -> Value {
    json!({"version":1,"id":uuid::Uuid::new_v4().to_string(),"method":"command.read",
        "params":{"commandId":req["commandId"]},"context":{"projectId":req["context"]["projectId"]}})
}

#[tokio::test]
async fn pending_target_and_undispatched_rejection_release_the_thread() {
    run(async |f, engine, socket, created| {
        let first = send(f, created, "2");
        let release = hold_submit(f, socket, &first).await;
        let mut other = connect(f).await;
        let next = send(f, created, "3");
        let frame = exchange(&mut other, &next).await;
        assert_eq!(frame["error"]["code"], "SUBMISSION_PENDING", "{frame}");
        loopback_error(&frame["error"], &next, false);
        assert_eq!(
            exchange(&mut other, &lookup(&next)).await["result"]["admissionState"],
            "notFound"
        );
        // An admitted command without a Core receipt still cannot be retried.
        let pending = exchange(&mut other, &lookup(&first)).await;
        identity(&pending["result"], &first, true);
        let mut conflict = first.clone();
        conflict["params"]["text"] = json!("different");
        let refused = exchange(&mut other, &conflict).await;
        assert_eq!(refused["error"]["code"], "COMMAND_CONFLICT");
        loopback_error(&refused["error"], &conflict, true);
        drop(release);
        let frame = read(socket, &first).await;
        assert_eq!(frame["result"]["error"]["stage"], "pre_dispatch");
        assert_eq!(frame["result"]["admissionState"], "rejected", "{frame}");
        identity(&frame["result"], &first, false);
        assert_eq!(
            exchange(socket, &lookup(&first)).await["result"],
            frame["result"]
        );
        assert!(
            engine
                .queue(created["threadId"].as_str().unwrap())
                .await
                .unwrap()
                .items
                .is_empty()
        );
        assert_eq!(
            exchange(socket, &next).await["result"]["admissionState"],
            "accepted"
        );
    })
    .await;
}

#[tokio::test]
async fn dropped_core_reply_requires_original_receipt() {
    run(async |f, engine, socket, created| {
        f.host
            .schedules
            .connections
            .submit_fault
            .set(Some(SubmitFault::DropReply));
        let req = send(f, created, "2");
        let frame = exchange(socket, &req).await;
        identity(&frame["result"], &req, true);
        let recovered = exchange(socket, &lookup(&req)).await;
        assert_eq!(
            recovered["result"]["admissionState"], "accepted",
            "{recovered}"
        );
        identity(&recovered["result"], &req, false);
        let queue = engine
            .queue(created["threadId"].as_str().unwrap())
            .await
            .unwrap();
        assert_eq!(queue.items.len(), 1);
        assert_eq!(
            recovered["result"]["receipt"]["queueItemId"],
            queue.items[0].id
        );
    })
    .await;
}

#[tokio::test]
async fn adapter_commands_remote_rejections_resolve_alias_and_sanitize_diagnostics() {
    tokio::task::LocalSet::new().run_until(Box::pin(async {
        let f = Fixture::new().await;
        let mut session = f.session("a");
        session.gui_write = true;
        let id = uuid::Uuid::new_v4().to_string();
        let mut request = f.request("session.control",
            json!({"threadId":"private-thread-text","operation":"queuePause","expectedRevision":3,
                "values":{"unexpected":"private-message"}}),Some(&id));
        request["context"]["projectId"] = json!("project");
        let error = session.request(&request).await.unwrap_err();
        let assert_rpc_error = |response: Value, code: &str, unknown: bool| {
            assert_eq!(response["id"], request["id"]);
            assert!(response.get("result").is_none(), "{response}");
            let details = serde_json::from_value::<areal_protocol::host::RemoteError>(
                response["error"].clone(),
            ).unwrap();
            assert_eq!(details.code, code);
            assert_eq!(details.command_id.as_deref(), Some(id.as_str()));
            assert_eq!(details.submission_unknown, Some(unknown));
            assert!(details.diagnostic_id.is_some());
            details
        };
        assert_rpc_error(session.remote_error(&request, &error).await, "INVALID_PARAMS", false);
        let changed = crate::wire::staged_error("GRANT_CHANGED", "authorize", "grant changed", None, false);
        let details = assert_rpc_error(session.remote_error(&request, &changed).await, "GRANT_CHANGED", false);
        assert_eq!(details.message, "grant changed");
        assert_eq!(details.stage.as_deref(), Some("authorize"));
        assert_eq!(details.retryable, Some(false));
        let diagnostic = Composer::parse(&request).unwrap().diagnostic(&session,
            &json!({"code":"private-code","message":"private-message","detail":"private-auth",
                    "submissionUnknown":false}), "pre_admit");
        assert_eq!(diagnostic["command_id"],id);
        assert_eq!(diagnostic["thread_id"],Value::Null);
        assert!(!diagnostic.to_string().contains("private"));
        f.host.journal.native_admit("project",json!({
            "method":"areal/queue/pause","operationId":id,"params":{"requestId":id,"threadId":"thread"},
            "remote":{"hostId":session.host_peer,"devicePeerId":session.peer,"projectId":f.alias,
                "commandId":id,"method":"session.control","target":{"threadId":"thread"}}
        }),true).await.unwrap();
        assert_rpc_error(session.remote_error(&request, &error).await, "INVALID_PARAMS", true);
    })).await;
}
