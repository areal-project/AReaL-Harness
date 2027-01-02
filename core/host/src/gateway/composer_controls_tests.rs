//! Run the actual Core WebSocket dispatcher and management journal. Only the model
//! endpoint is held locally so queue transitions don't depend on scheduler timing.
use super::*;
use areal_engine::{
    Engine, Limits,
    model::{HttpModel, ModelProtocol},
};
use std::sync::Arc;

fn command(f: &Fixture, method: &str, params: Value) -> Value {
    let mut request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
    request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,
        "grantRevision":0,"serviceGeneration":"core-generation"});
    request
}

async fn settled(session: &mut Session, request: Value, state: &str) -> Value {
    let result = Box::pin(session.request(&request))
        .await
        .unwrap_or_else(|error| panic!("{request}: {error:#}"));
    assert_eq!(result["commandId"], request["commandId"]);
    assert_eq!(result["submissionUnknown"], false, "{result}");
    assert_eq!(result["admissionState"], state, "{result}");
    result
}

#[tokio::test(flavor = "current_thread")]
async fn composer_controls_real_core() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        tokio::time::timeout(Duration::from_secs(30), Box::pin(exercise_controls()))
            .await
            .unwrap();
    }))
    .await;
}

type ModelCalls = mpsc::UnboundedReceiver<(Value, tokio::sync::oneshot::Sender<()>)>;

pub(super) async fn held_model() -> (HttpModel, ModelCalls, tokio::task::JoinHandle<()>) {
    let (tx, calls) = mpsc::unbounded_channel();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/responses", listener.local_addr().unwrap());
    let router = axum::Router::new().route("/v1/responses", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
        let (release, wait) = tokio::sync::oneshot::channel::<()>();
        tx.send((body, release)).unwrap();
        async move {
            let _ = wait.await;
            ([("content-type", "text/event-stream")], "data: {\"type\":\"response.output_text.delta\",\"item_id\":\"m\",\"output_index\":0,\"content_index\":0,\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n")
        }
    }));
    let model_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let model =
        HttpModel::with_protocol(endpoint, "composer".into(), None, ModelProtocol::Responses)
            .unwrap();
    (model, calls, model_server)
}

async fn exercise_controls() {
    let (model, mut calls, model_server) = held_model().await;
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(root.path(), Arc::new(model), Limits::default()).unwrap();
    let f = Fixture::with_server(None, None, Some(engine.clone())).await;
    let workspace = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let thread = engine
        .create(workspace.to_string_lossy().into_owned())
        .await
        .unwrap()
        .id;
    let mut session = Session::local(f.host.clone(), "nsh".into()).unwrap();
    let configure = |revision, parameters| {
        command(
            &f,
            "session.control",
            json!({"threadId":thread,"operation":"configure","expectedRevision":revision,"values":{"parameters":parameters}}),
        )
    };
    // A plain engine.create has no desktop projection until it is configured.
    let mut revision = engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId":thread, "expectedRevision":1, "options":{"automaticSessionName":false}
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .revision;
    for invalid in [
        json!({}),
        json!({"unknown":true,"serviceTier":"fast"}),
        json!({"serviceTier":"faster"}),
        json!({"reasoningEffort":"bogus"}),
        json!({"reasoningEffort":null}),
    ] {
        assert_eq!(
            Box::pin(session.request(&configure(revision, invalid)))
                .await
                .unwrap_err()
                .to_string(),
            "INVALID_PARAMS"
        );
    }
    let efforts = [
        "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "default",
    ];
    for effort in efforts {
        for tier in ["default", "fast"] {
            let params = json!({"reasoningEffort":effort, "serviceTier":tier});
            settled(&mut session, configure(revision, params), "accepted").await;
            revision += 1;
            let config = engine
                .read(&thread, false)
                .await
                .unwrap()
                .desktop
                .unwrap()
                .configuration;
            assert_eq!(config.revision, revision);
            assert_eq!(config.parameters.reasoning_effort.as_deref(), Some(effort));
            assert_eq!(config.parameters.service_tier.as_deref(), Some(tier));
        }
    }
    settled(
        &mut session,
        configure(revision, json!({"serviceTier":"default"})),
        "accepted",
    )
    .await;
    revision += 1;
    let send = |text: &str| {
        command(
            &f,
            "session.send",
            json!({"threadId":thread,"expectedConfigRevision":revision,"text":text}),
        )
    };
    settled(&mut session, send("first"), "accepted").await;
    let (body, release) = calls.recv().await.unwrap();
    assert!(body.pointer("/reasoning/effort").is_none());
    assert_eq!(body["service_tier"], "default");
    for effort in efforts {
        for tier in ["default", "fast"] {
            let params = json!({"reasoningEffort":effort,"serviceTier":tier});
            let request = configure(revision, params);
            let error = Box::pin(session.request(&request)).await.unwrap_err();
            let reply = crate::server::loopback::loopback_error(&request, &error);
            assert_eq!(reply["code"], "TARGET_CHANGED");
            assert_eq!(reply["commandId"], request["commandId"]);
            assert_eq!(reply["submissionUnknown"], false);
        }
    }
    let remove = |item: &Value| {
        command(
            &f,
            "session.control",
            json!({"threadId":thread,"operation":"queueRemove","expectedRevision":0,"values":{"queueItemId":item}}),
        )
    };
    let pending = settled(&mut session, send("pending"), "accepted").await;
    let item = &pending["receipt"]["queueItemId"];
    assert!(item.is_string());
    let mut second = Session::local(f.host.clone(), "second".into()).unwrap();
    let (left, right) = (remove(item), remove(item));
    let (a, b) = tokio::join!(
        Box::pin(session.request(&left)),
        Box::pin(second.request(&right))
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    for (reply, request) in [(&a, &left), (&b, &right)] {
        assert_eq!(reply["commandId"], request["commandId"]);
        assert_eq!(reply["submissionUnknown"], false, "{reply}");
    }
    assert!(
        matches!(
            (a["admissionState"].as_str(), b["admissionState"].as_str()),
            (Some("accepted"), Some("rejected")) | (Some("rejected"), Some("accepted"))
        ),
        "{a} {b}"
    );
    drop(second);
    let next = settled(&mut session, send("next"), "accepted").await;
    let retry = remove(item);
    let rejected = settled(&mut session, retry.clone(), "rejected").await;
    assert_eq!(Box::pin(session.request(&retry)).await.unwrap(), rejected);
    settled(&mut session, send("after removal"), "accepted").await;
    release.send(()).unwrap();
    let (_, running) = calls.recv().await.unwrap();
    let id = &next["receipt"]["queueItemId"];
    let queue = engine.queue(&thread).await.unwrap();
    assert!(
        queue
            .items
            .iter()
            .any(|item| item.id == *id && item.status == "running")
    );
    settled(&mut session, remove(id), "rejected").await;
    settled(&mut session, send("after start"), "accepted").await;
    settled(&mut session, remove(&json!("missing")), "rejected").await;
    settled(&mut session, send("after missing"), "accepted").await;
    drop(running);
    drop(session);
    drop(f);
    engine.shutdown().await;
    model_server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn lost_queue_remove_reply_reconciles_rejection_and_unblocks_thread() {
    tokio::task::LocalSet::new()
        .run_until(Box::pin(async {
            let root = tempfile::tempdir().unwrap();
            let engine = Engine::open(
                root.path(),
                Arc::new(areal_engine::model::UnconfiguredModel),
                Limits::default(),
            )
            .unwrap();
            let f = Fixture::with_server(None, None, Some(engine.clone())).await;
            let workspace = f.host.slots.borrow()["project"].registration.workspace.clone();
            let thread = engine.create(workspace.to_string_lossy().into_owned()).await.unwrap().id;
            let mut session = Session::local(f.host.clone(), "nsh".into()).unwrap();
            let scope = f.host.schedules.connections.shared_identity(&f.host, "project").unwrap();
            let caps = session.rpc("project", &scope.1, "areal/capabilities", json!({})).await.unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let operation = uuid::Uuid::new_v4().to_string();
            let method = "areal/queue/remove";
            let params = json!({"requestId":operation,"threadId":thread,"expectedRevision":0,"queueItemId":"missing"});
            let pending = json!({
                "method":method,"operationId":operation,"params":params,"threadId":thread,
                "nativeDigest":controls::native_digest(method, &params).unwrap().unwrap(),
                "coreScope":{"serviceId":scope.0,"generation":scope.1,"connectionId":scope.2,
                    "storeBinding":caps["features"]["threadCreationJournal"]["binding"]},
                "remote":{"hostId":session.host_peer,"devicePeerId":session.peer,"projectId":"project",
                    "commandId":id,"method":"session.control","capability":"submit","admittedGrantRevision":0,
                    "target":{"threadId":thread,"operation":"queueRemove","expectedRevision":0}}
            });
            f.host.journal.native_admit("project", pending, true).await.unwrap();
            // Drop the RPC error before Host settlement. Only the persisted Core receipt can resolve it.
            session.rpc("project", &scope.1, method, params).await.unwrap_err();
            let receipts = engine.management_receipts(
                caps["features"]["threadCreationJournal"]["binding"]["identity"].as_str().unwrap(),
                &operation,
            ).await;
            let receipt = &receipts["data"][0];
            assert_eq!(receipt["status"], "failed", "{receipts}");
            assert!(matches!(receipt["error"]["data"]["outcome"]["kind"].as_str(), Some("rejected" | "noMutation")));
            let pause = command(&f, "session.control", json!({"threadId":thread,"operation":"queuePause","expectedRevision":0,"values":{}}));
            let blocked = Box::pin(session.request(&pause)).await.unwrap_err();
            assert!(blocked.is::<crate::journal::PendingTarget>(), "{blocked:#}");

            let read = f.native_read_request("command.read", json!({"commandId":id}));
            let recovered = Box::pin(session.request(&read)).await.unwrap();
            assert_eq!(recovered["commandId"], id);
            assert_eq!(recovered["admissionState"], "rejected", "{recovered}");
            assert_eq!(recovered["submissionUnknown"], false);
            let record = session.command_record("project", &id).await.unwrap().unwrap();
            assert_eq!(record["error"], receipt["error"]);
            // An empty queue clears the pause flag, but the accepted edit still advances its revision.
            let revision = engine.queue(&thread).await.unwrap().revision;
            settled(&mut session, pause, "accepted").await;
            assert_eq!(engine.queue(&thread).await.unwrap().revision, revision + 1);
            engine.shutdown().await;
        }))
        .await;
}
