use super::*;
use axum::{Json, Router, routing::post};

#[test]
fn prompt_cache_requires_responses_and_a_valid_owner() {
    assert!(
        HttpModel::new("http://127.0.0.1:1/".into(), "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                responses_prompt_cache: true,
                ..Default::default()
            })
            .is_err()
    );
    for owner in [
        None,
        Some(("thread\r\ninjection".into(), "turn".into())),
        Some(("thread".into(), "".into())),
        Some(("x".repeat(129), "turn".into())),
    ] {
        assert!(
            affinity::prompt_cache_key(
                ModelProtocol::Responses,
                "fixture",
                None,
                owner,
                false,
                None,
                RequestPurpose::Solve
            )
            .is_none()
        );
    }
}

#[tokio::test]
async fn prompt_cache_is_opt_in_scoped_and_keeps_the_complete_request() {
    let responses = exercise_cache_scope(ModelProtocol::Responses).await;
    let chat = exercise_cache_scope(ModelProtocol::ChatCompletions).await;
    assert_ne!(responses, chat);
}

async fn exercise_cache_scope(protocol: ModelProtocol) -> String {
    let audit_directory = tempfile::tempdir().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |headers: axum::http::HeaderMap, Json(body): Json<Value>| {
        let tx = tx.clone();
        async move {
            let events = match protocol {
                ModelProtocol::Responses => "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
                ModelProtocol::ChatCompletions => {
                    assert_eq!(
                        headers.contains_key("session-id"),
                        headers.contains_key("x-session-id")
                    );
                    assert!(!headers.contains_key("x-codex-turn-state"));
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                }
            };
            tx.send(body).unwrap();
            ([("content-type", "text/event-stream")], events)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let make = |enabled, name: &str, credential: &str| {
        HttpModel::with_protocol(
            endpoint.clone(),
            name.into(),
            Some(credential.into()),
            protocol,
        )
        .unwrap()
        .with_options(ModelOptions {
            responses_prompt_cache: enabled && protocol == ModelProtocol::Responses,
            chat_prompt_cache: enabled && protocol == ModelProtocol::ChatCompletions,
            ..Default::default()
        })
        .unwrap()
        .with_audit_directory(audit_directory.path().into())
    };
    let cases = [
        (
            false,
            "fixture",
            "fixture-account-a",
            Some(("thread-a", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("thread-a", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("thread-a", "turn-2")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("thread-b", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-b",
            Some(("thread-a", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "other-model",
            "fixture-account-a",
            Some(("thread-a", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("thread-a", "turn-1")),
            RequestPurpose::Summary,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            None,
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("", "turn-1")),
            RequestPurpose::Solve,
        ),
        (
            true,
            "fixture",
            "fixture-account-a",
            Some(("thread-a", "turn-1")),
            RequestPurpose::PermissionReview,
        ),
    ];
    let mut bodies = Vec::new();
    for (enabled, name, credential, owner, purpose) in cases {
        let model = make(enabled, name, credential);
        let request = async {
            let mut stream = model
                .chat_for(vec![Message::text("user", "原始输入不变")], vec![], purpose)
                .await
                .unwrap();
            while let Some(event) = stream.next().await {
                event.unwrap();
            }
        };
        if let Some((thread, turn)) = owner {
            REQUEST_OWNER
                .scope((thread.into(), turn.into()), request)
                .await;
        } else {
            request.await;
        }
        bodies.push(rx.recv().await.unwrap());
    }
    let key = bodies[1]["prompt_cache_key"]
        .as_str()
        .expect("显式开启的 Core 请求必须携带稳定正文键");
    assert_eq!(key.len(), 64);
    assert!(key.bytes().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(
        bodies[2]["prompt_cache_key"], key,
        "重建模型和新 Turn 保持同线程键"
    );
    for body in &bodies[3..6] {
        assert_ne!(body["prompt_cache_key"], key);
    }
    assert_eq!(
        bodies[6]["prompt_cache_key"], key,
        "摘要复用求解缓存路由；不复用 continuation 状态"
    );
    assert_ne!(bodies[9]["prompt_cache_key"].as_str().unwrap(), key);
    for i in [0, 7, 8] {
        assert!(bodies[i].get("prompt_cache_key").is_none());
    }
    let mut enabled = bodies[1].clone();
    enabled.as_object_mut().unwrap().remove("prompt_cache_key");
    assert_eq!(enabled, bodies[0], "只增加传输字段，不能改输入、工具或预算");
    assert!(!key.contains("fixture-account"));
    let journal = std::fs::read_to_string(audit_directory.path().join("requests.jsonl")).unwrap();
    let audits = journal
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(audits.len(), bodies.len());
    for (body, audit) in bodies.iter().zip(audits) {
        if let Some(key) = body.get("prompt_cache_key").and_then(Value::as_str) {
            use sha2::{Digest, Sha256};
            assert_eq!(
                audit["promptCacheKeySha256"],
                format!("{:x}", Sha256::digest(key.as_bytes()))
            );
            assert!(!journal.contains(key), "审计不能保存正文键原文");
        } else {
            assert_eq!(audit.get("promptCacheKeySha256"), Some(&Value::Null));
        }
    }
    assert!(!journal.contains("fixture-account"));
    server.abort();
    let _ = server.await;
    key.to_string()
}

#[tokio::test]
async fn chat_cache_key_survives_transport_retry_and_field_rejections_are_permanent() {
    use axum::http::StatusCode;
    for error in [
        None,
        Some(json!({"param":"prompt_cache_key"})),
        Some(json!({"message":"Unknown parameter: 'prompt_cache_key'"})),
    ] {
        let accepted = error.is_none();
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = requests.clone();
        let handler = move |Json(body): Json<Value>| {
            let error = error.clone();
            let seen = seen.clone();
            async move {
                let mut seen = seen.lock().unwrap();
                seen.push(body["prompt_cache_key"].as_str().unwrap().to_owned());
                if let Some(error) = error {
                    let body = json!({"error": error}).to_string();
                    return (
                        StatusCode::BAD_REQUEST,
                        [("content-type", "application/json")],
                        body,
                    );
                }
                if seen.len() == 1 {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        [("content-type", "application/json")],
                        String::new(),
                    );
                }
                (StatusCode::OK,[("content-type","text/event-stream")],"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".into())
            }
        };
        let app = Router::new().route("/", post(handler));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = HttpModel::new(endpoint, "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                chat_prompt_cache: true,
                max_retries: 2,
                ..Default::default()
            })
            .unwrap();
        let result = REQUEST_OWNER
            .scope(
                ("thread".into(), "turn".into()),
                model.chat(vec![Message::text("user", "hello")], vec![]),
            )
            .await;
        if accepted {
            let mut stream = result.unwrap();
            while let Some(event) = stream.next().await {
                event.unwrap();
            }
            let seen = requests.lock().unwrap();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[0], seen[1]);
        } else {
            let err = result.err().expect("unsupported field must fail");
            assert!(err.to_string().contains("disable model.chat_prompt_cache"));
            assert_eq!(
                terminal_outcome(&err).unwrap().code,
                "MODEL_PARAMETER_UNSUPPORTED"
            );
            assert!(!is_network_error(&err));
            assert_eq!(requests.lock().unwrap().len(), 1);
        }
        server.abort();
    }
}
