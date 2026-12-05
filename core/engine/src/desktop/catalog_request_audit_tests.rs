use super::*;
use futures_util::StreamExt;

#[tokio::test]
async fn read_only_startup_preserves_history_and_rejects_execution() {
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(model::UnconfiguredModel),
        Limits::default(),
    )
    .unwrap();
    let thread = engine.create("/tmp".into()).await.unwrap();
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(
        data.path(),
        Arc::new(model::UnconfiguredModel),
        Limits {
            execution_enabled: false,
            ..Limits::default()
        },
    )
    .unwrap();
    assert_eq!(engine.read(&thread.id, true).await.unwrap().id, thread.id);
    assert!(!engine.accepting_work());
    assert!(!engine.is_closed());
    assert!(engine.start(&thread.id, vec![]).await.is_err());
    assert!(
        engine
            .read(&thread.id, true)
            .await
            .unwrap()
            .turns
            .is_empty()
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn unavailable_default_provider_reports_model_configuration_error() {
    let data = tempfile::tempdir().unwrap();
    let model = Arc::new(
        model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None).unwrap(),
    );
    let engine = Engine::open(data.path(), model, Limits::default()).unwrap();
    engine
        .install_configured_models(ConfiguredModels {
            providers: vec![
                serde_json::from_value(json!({
                    "id":"arena","revision":0,"endpoint":"http://127.0.0.1:9",
                    "protocol":"responses","models":["terra"]
                }))
                .unwrap(),
            ],
            provider_ids: BTreeSet::from(["arena".into()]),
            default_model: Some(ModelRef {
                provider_id: "areal_openai".into(),
                model_id: "terra".into(),
            }),
            ..Default::default()
        })
        .unwrap();
    let error = engine
        .resolve_config(None, None, Default::default(), 1)
        .unwrap_err();
    assert!(matches!(error, Error::Invalid(_)), "{error}");
    assert!(
        error
            .to_string()
            .contains("MODEL_NOT_CONFIGURED: provider 'areal_openai'")
    );
    assert!(!error.to_string().contains("thread not found"));
    let selected = engine
        .resolve_config(
            None,
            Some(ModelRef {
                provider_id: "arena".into(),
                model_id: "terra".into(),
            }),
            Default::default(),
            1,
        )
        .unwrap();
    assert_eq!(selected.provider.unwrap().id, "arena");
    engine.shutdown().await;
}

#[tokio::test]
async fn selected_provider_requests_keep_private_errors_and_owner_correlation() {
    use axum::{Router, routing::post};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let app = Router::new().route("/", post(|| async {
        ([("content-type", "text/event-stream")], "data: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"private-provider-explanation\"}}\n\n")
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let default = Arc::new(
        model::HttpModel::with_protocol(
            endpoint.clone(),
            "fixture".into(),
            None,
            model::ModelProtocol::Responses,
        )
        .unwrap(),
    );
    let engine = Engine::open(data.path(), default, Limits::default()).unwrap();
    engine
        .register_credential(
            "credential-fixture".into(),
            "private-credential-fixture".into(),
        )
        .unwrap();
    let provider: Provider = serde_json::from_value(json!({
        "id":"selected-provider","revision":1,"endpoint":endpoint,"protocol":"responses",
        "models":["fixture"],"credentialRef":"credential-fixture"
    }))
    .unwrap();
    let selected = engine
        .provider_model(&provider, "fixture", &ModelParameters::default(), None)
        .unwrap();
    for purpose in [model::RequestPurpose::Solve, model::RequestPurpose::Summary] {
        let events = model::REQUEST_OWNER
            .scope(("thread-fixture".into(), "turn-fixture".into()), async {
                selected
                    .chat_for(
                        vec![model::Message::text("user", "private-task-fixture")],
                        vec![],
                        purpose,
                    )
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(events.iter().any(|event| event.is_err()));
    }
    let root = data.path().join("model-requests");
    let journal = std::fs::read_to_string(root.join("requests.jsonl")).unwrap();
    let audits: Vec<Value> = journal
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(audits.len(), 2);
    for (audit, purpose) in audits.iter().zip(["Solve", "Summary"]) {
        assert_eq!(audit["purpose"], purpose);
        assert_eq!(audit["threadId"], "thread-fixture");
        assert_eq!(audit["turnId"], "turn-fixture");
        assert_eq!(audit["outcome"], "failed");
        let path = std::path::PathBuf::from(audit["errorDetailFile"].as_str().unwrap());
        assert!(path.starts_with(root.canonicalize().unwrap().join("errors")));
        assert!(
            std::fs::read_to_string(&path)
                .unwrap()
                .contains("private-provider-explanation")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    for private in [
        "private-task-fixture",
        "private-credential-fixture",
        "private-provider-explanation",
    ] {
        assert!(!journal.contains(private));
    }
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn mixed_responses_providers_do_not_force_websocket_on_http_only_endpoints() {
    use axum::{Router, http::StatusCode, routing::get};
    let http_only_app = Router::new().route(
        "/responses",
        get(|| async { StatusCode::METHOD_NOT_ALLOWED }).post(|| async {
            let item = json!({"type":"message","id":"msg_http","status":"completed","role":"assistant","content":[{"type":"output_text","text":"http-ok","annotations":[]}]});
            let frame = json!({"type":"response.completed","response":{"id":"resp_http","status":"completed","output":[item],"usage":{"input_tokens":4,"output_tokens":1}}});
            ([("content-type", "text/event-stream")], format!("data: {frame}\n\n"))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_endpoint = format!("http://{}/responses", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, http_only_app).await.unwrap() });

    let data = tempfile::tempdir().unwrap();
    let default = Arc::new(
        model::HttpModel::with_protocol(
            "http://127.0.0.1:9/v1/responses".into(),
            "ws-default".into(),
            None,
            model::ModelProtocol::Responses,
        )
        .unwrap(),
    );
    let engine = Engine::open(data.path(), default, Limits::default()).unwrap();
    let ws_provider: Provider = serde_json::from_value(json!({
        "id":"primary-ws","revision":1,"endpoint":"http://127.0.0.1:9/v1/responses","protocol":"responses","models":["ws-default"]
    }))
    .unwrap();
    let http_provider: Provider = serde_json::from_value(json!({
        "id":"secondary-http","revision":1,"endpoint":http_endpoint,"protocol":"responses","models":["http-model"]
    }))
    .unwrap();
    let mut configured = ConfiguredModels {
        responses_websocket: true,
        providers: vec![ws_provider, http_provider.clone()],
        provider_ids: BTreeSet::from(["primary-ws".into(), "secondary-http".into()]),
        default_model: Some(ModelRef {
            provider_id: "primary-ws".into(),
            model_id: "ws-default".into(),
        }),
        ..Default::default()
    };
    engine
        .install_configured_models(configured.clone())
        .unwrap();
    let _ = &mut configured;

    let selected = engine
        .provider_model(
            &http_provider,
            "http-model",
            &ModelParameters::default(),
            None,
        )
        .unwrap();
    let events = selected
        .chat(vec![model::Message::text("user", "ping")], vec![])
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(
        events.iter().all(std::result::Result::is_ok),
        "HTTP-only Responses provider failed (likely forced onto WS): {events:?}"
    );
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn busy_thread_state_does_not_block_unrelated_turn_admission_during_hot_reload_check() {
    struct FastModel;
    #[async_trait::async_trait]
    impl model::Model for FastModel {
        fn name(&self) -> &str {
            "fast-fixture"
        }
        async fn stream(&self, _: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
            Ok(Box::pin(futures_util::stream::iter([Ok(
                model::ModelEvent::text("ok"),
            )])))
        }
    }
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(data.path(), Arc::new(FastModel), Limits::default()).unwrap();
    let thread_a = engine.create("/a".into()).await.unwrap();
    let thread_b = engine.create("/b".into()).await.unwrap();
    let cell_a = engine.raw_cell(&thread_a.id).await.unwrap();

    // 线程 A 长时间持有自身 state 锁（模拟大历史持久化或慢临界区）。
    let hold_a = cell_a.state.lock().await;
    let reload_engine = engine.clone();
    let reload_task = tokio::spawn(async move {
        let expected = areal_protocol::desktop::AppliedModelConfiguration {
            revision: "rev-1".into(),
            sequence: 1,
        };
        let prepared = crate::desktop::model_configuration::PreparedModelConfiguration {
            catalog: ConfiguredModels::default(),
            credentials: BTreeMap::new(),
            default_revision: "rev-2".into(),
            default_model: Arc::new(FastModel),
            default_name: "fast-fixture".into(),
            default_parameters: ModelParameters::default(),
            archive: BTreeMap::new(),
            status: reload_engine.model_configuration_status(),
        };
        reload_engine
            .apply_configured_models(expected, prepared)
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;

    let started = std::time::Instant::now();
    let start_b = tokio::time::timeout(
        std::time::Duration::from_millis(150),
        engine.start(&thread_b.id, vec![areal_protocol::Input::text("unblocked")]),
    )
    .await;
    drop(hold_a);
    let reload_res = reload_task.await.unwrap();
    assert!(reload_res.is_err());
    start_b
        .expect("unrelated Turn admission timed out behind hot-reload lifecycle.gate")
        .expect("unrelated thread B start must succeed");
    assert!(started.elapsed() < std::time::Duration::from_millis(150));
    engine.wait(&thread_b.id).await.unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn selected_provider_reuses_http_affinity_and_inherits_deployment_options() {
    use axum::{Router, extract::Json, http::HeaderMap, routing::post};
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let tx = tx.clone();
            async move {
                tx.send(json!({
                    "turnState": headers.get("x-codex-turn-state").and_then(|v| v.to_str().ok()),
                    "body": body,
                }))
                .unwrap();
                let item = json!({"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
                let frame = json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[item],"usage":{"input_tokens":5,"output_tokens":1}}});
                (
                    [
                        ("content-type", "text/event-stream"),
                        ("x-codex-turn-state", "sticky-route-1"),
                    ],
                    format!("data: {frame}\n\n"),
                )
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let default = Arc::new(
        model::HttpModel::with_protocol(
            endpoint.clone(),
            "fixture".into(),
            None,
            model::ModelProtocol::Responses,
        )
        .unwrap(),
    );
    let engine = Engine::open(data.path(), default, Limits::default()).unwrap();
    let provider: Provider = serde_json::from_value(json!({
        "id":"arena","revision":1,"endpoint":endpoint,"protocol":"responses","models":["terra"]
    }))
    .unwrap();
    engine
        .install_configured_models(ConfiguredModels {
            responses_prompt_cache: true,
            summary_reasoning_effort: Some("low".into()),
            summary_max_output_tokens: Some(1024),
            providers: vec![provider.clone()],
            provider_ids: BTreeSet::from(["arena".into()]),
            ..Default::default()
        })
        .unwrap();
    let params = ModelParameters {
        reasoning_effort: Some("high".into()),
        ..Default::default()
    };
    for round in 0..2 {
        let model = engine
            .provider_model(&provider, "terra", &params, None)
            .unwrap();
        let events = model::REQUEST_OWNER
            .scope(("thread-sticky".into(), "turn-sticky".into()), async {
                model
                    .chat(vec![model::Message::text("user", "solve")], vec![])
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(
            events.iter().all(std::result::Result::is_ok),
            "round={round}"
        );
    }
    let summary_model = engine
        .provider_model(&provider, "terra", &params, None)
        .unwrap();
    let summary_events = summary_model
        .chat_for(
            vec![model::Message::text("user", "summarize")],
            vec![],
            model::RequestPurpose::Summary,
        )
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(summary_events.iter().all(std::result::Result::is_ok));

    let first = rx.recv().await.unwrap();
    let second = rx.recv().await.unwrap();
    let summary = rx.recv().await.unwrap();
    assert!(first["turnState"].is_null());
    assert_eq!(second["turnState"], "sticky-route-1");
    assert!(first["body"]["prompt_cache_key"].is_string());
    assert_eq!(first["body"]["reasoning"]["effort"], "high");
    assert_eq!(summary["body"]["reasoning"]["effort"], "low");
    assert_eq!(summary["body"]["max_output_tokens"], 1024);

    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}
