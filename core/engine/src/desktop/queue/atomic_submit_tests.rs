use super::*;
use axum::{Json, Router, routing::post};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
};

async fn fixture(root: &Path, endpoint: &str) -> (Arc<Engine>, String) {
    let (client, peer) = tokio::io::duplex(65536);
    let (read, write) = tokio::io::split(client);
    let (reader, mut writer) = tokio::io::split(peer);
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let result = match req["method"].as_str().unwrap() {
                "connection.open" => {
                    json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":"fixture","connectionId":"fixture","rootScopeId":"root","capabilities":{"methods":["fs.execute"],"restrictedScopeIsolation":true,"fullAccess":false}})
                }
                "connection.close" => json!({"closed":true}),
                method => panic!("unexpected Runtime method {method}"),
            };
            writer
                .write_all(format!("{}\n", json!({"id":req["id"],"result":result})).as_bytes())
                .await
                .unwrap();
        }
    });
    std::fs::create_dir(root.join("workspace")).unwrap();
    let runtime = crate::tools::RuntimeConfig {
        client: areal_runtime_client::Client::connect(read, write)
            .await
            .unwrap(),
        workspace: root.join("workspace"),
        writable: true,
        command_scope: None,
        command_scratch: None,
    };
    let model = model::ChatModel::new(endpoint.into(), "old".into(), None).unwrap();
    let engine = Engine::open_with_runtime(
        &root.join("data"),
        Arc::new(model),
        Limits::default(),
        runtime,
    )
    .unwrap();
    engine.install_configured_models(ConfiguredModels {
        providers: vec![serde_json::from_value(json!({"id":"local","revision":1,"endpoint":endpoint,"protocol":"responses","models":["one","two","plain"],"modelCapabilities":{
            "one":{"tools":true,"vision":false,"reasoning":true,"reasoningEffortOptions":["high"]},
            "plain":{"tools":true,"vision":false,"reasoning":false}
        }})).unwrap(),serde_json::from_value(json!({"id":"offline","revision":1,"endpoint":endpoint,"protocol":"responses","models":["one"],"credentialRef":"missing"})).unwrap()],
        provider_ids: ["local".into(),"offline".into()].into(), ..Default::default()
    }).unwrap();
    let mut data = DesktopState::default();
    data.configuration.revision = 1;
    data.configuration.options.automatic_session_name = Some(false);
    data.configuration.options.append_instructions = "keep".into();
    let (thread, _) = engine
        .create_inner(engine.default_cwd(), None, None, vec![], None, Some(data))
        .await
        .unwrap();
    (engine, thread.id)
}

fn message(thread: &str, key: &str, revision: u64) -> Value {
    json!({"requestId":key,"threadId":thread,"expectedConfigRevision":revision,
        "intent":{"type":"message","input":[Input::text(key)]},
        "model":{"providerId":"local","modelId":"one"},
        "parameters":{"reasoningEffort":"high","serviceTier":"fast"},
        "options":{"permissionPreset":"ask"}})
}

async fn submit(engine: &Arc<Engine>, params: &Value) -> Result<Value> {
    engine
        .submit_turn_with_config(
            "owner".into(),
            serde_json::from_value(params.clone()).unwrap(),
        )
        .await
}

fn update_local_provider(engine: &Arc<Engine>, update: impl FnOnce(&mut Provider)) {
    let mut configured = engine.desktop.configured_models.read().unwrap().clone();
    let provider = configured
        .providers
        .iter_mut()
        .find(|provider| provider.id == "local")
        .unwrap();
    update(provider);
    engine.install_configured_models(configured).unwrap();
}

#[tokio::test]
async fn atomic_submit_clears_provider_reasoning_default_on_plain_model_switch() {
    let root = tempfile::tempdir().unwrap();
    let (engine, thread) = fixture(root.path(), "http://127.0.0.1:9/").await;
    update_local_provider(&engine, |provider| {
        provider.parameters.reasoning_effort = Some("high".into());
    });

    let mut params = message(&thread, "plain-switch", 1);
    params["model"]["modelId"] = json!("plain");
    params["parameters"] = Value::Null;
    let result = submit(&engine, &params).await.unwrap();
    assert_eq!(result["configRevision"], 2);
    let configuration = desktop(&engine.read(&thread, true).await.unwrap()).configuration;
    assert_eq!(configuration.model.as_ref().unwrap().model_id, "plain");
    assert_eq!(configuration.parameters.reasoning_effort, None);
    engine.shutdown().await;
}

#[tokio::test]
async fn atomic_submit_clears_inherited_plain_reasoning_for_options_only_delta() {
    let root = tempfile::tempdir().unwrap();
    let (engine, thread) = fixture(root.path(), "http://127.0.0.1:9/").await;
    engine
        .configure_thread(ConfigureThread {
            request_id: Some("configure-plain".into()),
            options: None,
            thread_id: thread.clone(),
            expected_revision: 1,
            agent_profile: None,
            model: Some(ModelRef {
                provider_id: "local".into(),
                model_id: "plain".into(),
            }),
            reset_model: false,
            parameters: Some(ModelParameters {
                reasoning_effort: Some("high".into()),
                ..Default::default()
            }),
            selected_skills: None,
        })
        .await
        .unwrap();
    let before = desktop(&engine.read(&thread, true).await.unwrap()).configuration;
    assert_eq!(before.revision, 2);
    assert_eq!(before.model.as_ref().unwrap().model_id, "plain");
    assert_eq!(before.parameters.reasoning_effort.as_deref(), Some("high"));

    let mut options_only = message(&thread, "plain-options", 2);
    options_only["model"] = Value::Null;
    options_only["parameters"] = Value::Null;
    let result = submit(&engine, &options_only).await.unwrap();
    assert_eq!(result["configRevision"], 3);
    let configuration = desktop(&engine.read(&thread, true).await.unwrap()).configuration;
    assert_eq!(configuration.parameters.reasoning_effort, None);

    let mut explicit = message(&thread, "plain-explicit", 3);
    explicit["model"] = Value::Null;
    explicit["parameters"] = json!({"reasoningEffort": "high"});
    let error = submit(&engine, &explicit).await.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("MODEL_REASONING_EFFORT_UNSUPPORTED")
    );
    assert_eq!(
        desktop(&engine.read(&thread, true).await.unwrap())
            .configuration
            .revision,
        3
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn atomic_submit_refreshes_provider_before_merging_model_parameters() {
    let root = tempfile::tempdir().unwrap();
    let (engine, thread) = fixture(root.path(), "http://127.0.0.1:9/").await;
    update_local_provider(&engine, |provider| {
        provider.protocol = "chatCompletions".into();
        provider.parameters.reasoning_effort = Some("high".into());
    });
    engine
        .configure_thread(ConfigureThread {
            request_id: Some("configure-chat".into()),
            options: None,
            thread_id: thread.clone(),
            expected_revision: 1,
            agent_profile: None,
            model: Some(ModelRef {
                provider_id: "local".into(),
                model_id: "plain".into(),
            }),
            reset_model: false,
            parameters: Some(ModelParameters {
                reasoning_effort: Some("high".into()),
                ..Default::default()
            }),
            selected_skills: None,
        })
        .await
        .unwrap();
    let previous = desktop(&engine.read(&thread, true).await.unwrap()).configuration;
    assert_eq!(
        previous.provider.as_ref().unwrap().protocol,
        "chatCompletions"
    );
    assert_eq!(
        previous.parameters.reasoning_effort.as_deref(),
        Some("high")
    );

    update_local_provider(&engine, |provider| {
        provider.protocol = "responses".into();
        provider.parameters = ModelParameters::default();
    });
    let mut params = message(&thread, "provider-refresh", previous.revision);
    params["model"] = Value::Null;
    params["parameters"] = json!({"serviceTier": "default"});
    let result = submit(&engine, &params).await.unwrap();
    assert_eq!(result["configRevision"], previous.revision + 1);
    let updated = desktop(&engine.read(&thread, true).await.unwrap()).configuration;
    assert_eq!(updated.provider.as_ref().unwrap().protocol, "responses");
    assert_eq!(updated.parameters.reasoning_effort, None);
    engine.shutdown().await;
}

#[tokio::test]
async fn atomic_submit_rejections_leave_snapshot_and_ledger_untouched() {
    let root = tempfile::tempdir().unwrap();
    let (engine, thread) = fixture(root.path(), "http://127.0.0.1:9/").await;
    let original = engine.read(&thread, true).await.unwrap();
    for (field, value, reason) in [
        ("expectedConfigRevision", json!(0), "conflict"),
        (
            "model",
            json!({"providerId":"local","modelId":"missing"}),
            "unknown model",
        ),
        (
            "model",
            json!({"providerId":"offline","modelId":"one"}),
            "CREDENTIAL_UNAVAILABLE",
        ),
        (
            "model",
            json!({"providerId":"local","modelId":"plain"}),
            "MODEL_REASONING_EFFORT_UNSUPPORTED",
        ),
        (
            "parameters",
            json!({"reasoningEffort":"low"}),
            "MODEL_REASONING_EFFORT_UNSUPPORTED",
        ),
        (
            "parameters",
            json!({"serviceTier":"invalid"}),
            "invalid service tier",
        ),
        (
            "options",
            json!({"permissionPreset":"fullAccess"}),
            "FULL_ACCESS_UNAVAILABLE",
        ),
        (
            "intent",
            json!({"type":"message","input":[]}),
            "input must contain nonempty content",
        ),
        (
            "intent",
            json!({"type":"continue","expectedTurnId":"other"}),
            "message",
        ),
    ] {
        let mut params = message(&thread, "rejected", 1);
        params[field] = value;
        let error = submit(&engine, &params).await.unwrap_err();
        if reason == "conflict" {
            assert!(matches!(error, Error::Conflict));
        } else {
            assert!(error.to_string().contains(reason), "{params}: {error}");
        }
        assert_eq!(
            json!(engine.read(&thread, true).await.unwrap()),
            json!(original)
        );
        assert_eq!(
            engine
                .request_status("owner", &thread, "rejected")
                .await
                .unwrap()["data"],
            json!([])
        );
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn atomic_submit_executes_frozen_idle_and_busy_deltas_once() {
    let root = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let app = Router::new().route("/",post(move |Json(body): Json<Value>| {
        let tx = tx.clone();
        async move {
            let (release,wait) = oneshot::channel::<()>();
            tx.send((body,release)).unwrap();
            wait.await.unwrap();
            let item = json!({"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
            let frame = json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[item],"usage":{"input_tokens":5,"output_tokens":1}}});
            ([("content-type","text/event-stream")],format!("data: {frame}\n\n"))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (engine, thread) = fixture(root.path(), &endpoint).await;
    let idle = message(&thread, "idle", 1);
    let first = submit(&engine, &idle).await.unwrap();
    assert!(first["turnId"].is_string());
    assert_eq!(first["turnId"], first["turn"]["id"]);
    assert!(first.get("queueItemId").is_none());
    assert_eq!(first["configRevision"], 2);
    let (body, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(body["model"], "one");
    assert_eq!(body["reasoning"]["effort"], "high");
    assert_eq!(body["service_tier"], "fast");
    let mut busy = message(&thread, "busy", 2);
    busy["model"]["modelId"] = json!("two");
    busy["parameters"] = json!({"reasoningEffort":"medium","serviceTier":"default"});
    busy["options"]["permissionPreset"] = json!("autoReview");
    let mut invalid = busy.clone();
    invalid["intent"]["input"] = json!([]);
    assert!(matches!(
        submit(&engine, &invalid).await,
        Err(Error::Invalid(_))
    ));
    let before = desktop(&engine.read(&thread, true).await.unwrap());
    assert_eq!(before.configuration.revision, 2);
    assert_eq!(before.configuration.model.as_ref().unwrap().model_id, "one");
    assert!(before.queue.items.is_empty());
    let (second, retry) = tokio::join!(submit(&engine, &busy), submit(&engine, &busy));
    let second = second.unwrap();
    assert_eq!(retry.unwrap(), second);
    assert!(second["queueItemId"].is_string());
    assert!(second.get("turnId").is_none() && second.get("turn").is_none());
    assert_eq!(second["configRevision"], 3);
    let snapshot = engine.read(&thread, true).await.unwrap();
    let data = desktop(&snapshot);
    assert_eq!(data.configuration.revision, 3);
    assert_eq!(data.configuration.options.append_instructions, "keep");
    assert_eq!(data.queue.items.len(), 1);
    assert_eq!(data.queue.items[0].id, second["queueItemId"]);
    assert_eq!(
        data.queue.items[0].configuration.options.permission_preset,
        Some(PermissionPreset::AutoReview)
    );
    assert_eq!(
        snapshot.turns[0]
            .configuration
            .as_ref()
            .unwrap()
            .options
            .permission_preset,
        Some(PermissionPreset::Ask)
    );
    release.send(()).unwrap();
    let (body, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(body["model"], "two");
    assert_eq!(body["reasoning"]["effort"], "medium");
    assert_eq!(body["service_tier"], "default");
    release.send(()).unwrap();
    let done = engine.wait(&thread).await.unwrap();
    assert_eq!(done.turns.len(), 2);
    assert_eq!(done.turns[1].status, TurnStatus::Completed);
    assert_ne!(done.turns[1].id, second["queueItemId"]);
    assert_eq!(
        done.turns[1].configuration.as_ref().unwrap(),
        &data.queue.items[0].configuration
    );
    assert_eq!(submit(&engine, &idle).await.unwrap(), first);
    engine.shutdown().await;
    drop(engine);
    server.abort();
    // 重启后不再提供原模型和 Runtime，恢复只能依赖提交时持久化的回执。
    let engine = Engine::open(
        &root.path().join("data"),
        Arc::new(model::UnconfiguredModel),
        Limits::default(),
    )
    .unwrap();
    let restored = engine.read(&thread, true).await.unwrap();
    assert_eq!(restored.turns.len(), 2);
    assert_eq!(desktop(&restored).configuration.revision, 3);
    for (params, expected) in [(&idle, first), (&busy, second)] {
        assert_eq!(submit(&engine, params).await.unwrap(), expected);
        let records = engine
            .request_status("owner", &thread, params["requestId"].as_str().unwrap())
            .await
            .unwrap();
        assert_eq!(records["data"].as_array().unwrap().len(), 1);
        assert_eq!(records["data"][0]["result"], expected);
    }
    busy["parameters"]["serviceTier"] = json!("fast");
    assert!(matches!(submit(&engine, &busy).await, Err(Error::Conflict)));
    assert_eq!(
        json!(engine.read(&thread, true).await.unwrap()),
        json!(restored)
    );
    engine.shutdown().await;
}
