use crate::solve_only_http;
use solve_only_http::SolveOnlyHttpModel;

use areal_engine::{
    Engine, Limits,
    model::{ChatModel, HttpModel, ModelProtocol},
};
use areal_protocol::{Input, Item, Modality, TurnStatus};
use axum::{
    Json, Router,
    response::sse::{Event, Sse},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

#[tokio::test]
async fn thinking_modes_reach_http_across_turns_and_engine_restart() {
    use areal_engine::model::{HistoryThinking, ModelOptions};
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        for policy in [HistoryThinking::Preserve, HistoryThinking::Omit] {
            for inline in [false, true] {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                let calls = Arc::new(AtomicUsize::new(0));
                let count = calls.clone();
                let app = Router::new().route("/", post(move |Json(body): Json<Value>| {
                let n = count.fetch_add(1,Ordering::SeqCst)+1;
                let tx=tx.clone();
                async move {
                    tx.send(body).unwrap();
                    let visible = if inline { format!("<think>THOUGHT-{n}🙂</think>answer-{n}") } else { format!("answer-{n}") };
                    let wire=match protocol {
                        ModelProtocol::ChatCompletions if inline => format!("data: {}\n\ndata: [DONE]\n\n",json!({"choices":[{"index":0,"delta":{"content":visible},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":5}})),
                        ModelProtocol::ChatCompletions => format!("data: {}\n\ndata: [DONE]\n\n",json!({"choices":[{"index":0,"delta":{"reasoning_content":format!("THOUGHT-{n}🙂"),"content":format!("answer-{n}")},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":5}})),
                        ModelProtocol::Responses => {
                            let mut output=json!([
                                {"type":"reasoning","id":format!("rs{n}"),"summary":[],"content":[{"type":"reasoning_text","text":format!("THOUGHT-{n}🙂")}],"encrypted_content":format!("opaque-{n}")},
                                {"type":"message","id":format!("msg{n}"),"role":"assistant","status":"completed","content":[{"type":"output_text","text":visible}]}
                            ]);
                            if inline { output.as_array_mut().unwrap().remove(0); }
                            format!("data: {}\n\n",json!({"type":"response.completed","response":{"id":format!("resp{n}"),"status":"completed","output":output,"usage":{"input_tokens":30,"output_tokens":5}}}))
                        }
                    };
                    ([("content-type","text/event-stream")],wire)
                }
            }));
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let endpoint = format!("http://{}/", listener.local_addr().unwrap());
                let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let dir = tempfile::tempdir().unwrap();
                let model = HttpModel::with_protocol(endpoint, "fixture".into(), None, protocol)
                    .unwrap()
                    .with_options(ModelOptions {
                        history_thinking: policy,
                        ..Default::default()
                    })
                    .unwrap();
                let engine = Engine::open(
                    dir.path(),
                    Arc::new(SolveOnlyHttpModel(model.clone())),
                    Limits::default(),
                )
                .unwrap();
                let thread = engine
                    .create(dir.path().to_string_lossy().into())
                    .await
                    .unwrap();
                let wire_key = if protocol == ModelProtocol::Responses {
                    "input"
                } else {
                    "messages"
                };
                let mut previous = Vec::new();
                for n in 1..=2 {
                    engine
                        .start(&thread.id, vec![Input::text("continue")])
                        .await
                        .unwrap();
                    let done = engine.wait(&thread.id).await.unwrap();
                    let turn = done.turns.last().unwrap();
                    assert_eq!(turn.status, TurnStatus::Completed);
                    if inline {
                        assert!(turn.items.iter().any(|item| matches!(item, Item::AgentMessage{text,..} if text == &format!("<think>THOUGHT-{n}🙂</think>answer-{n}"))));
                    } else {
                        assert!(turn.items.iter().any(|item|matches!(item, Item::Reasoning{content,..} if content.concat()==format!("THOUGHT-{n}🙂"))));
                    }
                    let wire = rx.recv().await.unwrap();
                    let input = wire[wire_key].as_array().unwrap();
                    assert!(input.starts_with(&previous));
                    previous = input.clone();
                    let request = wire.to_string();
                    assert_eq!(
                        request.matches("Latest Core status").count(),
                        usize::from(protocol == ModelProtocol::ChatCompletions)
                    );
                    assert_eq!(
                        request.contains("THOUGHT-1🙂"),
                        n > 1 && policy == HistoryThinking::Preserve
                    );
                    assert!(!request.contains(&format!("THOUGHT-{n}🙂")));
                    if n > 1 {
                        assert!(request.contains("answer-1"));
                    }
                }
                engine.shutdown().await;
                drop(engine);
                let restored = Engine::open(
                    dir.path(),
                    Arc::new(SolveOnlyHttpModel(model)),
                    Limits::default(),
                )
                .unwrap();
                restored
                    .start(&thread.id, vec![Input::text("after restart")])
                    .await
                    .unwrap();
                let done = restored.wait(&thread.id).await.unwrap();
                assert_eq!(done.turns.last().unwrap().status, TurnStatus::Completed);
                let wire = rx.recv().await.unwrap();
                assert!(wire[wire_key].as_array().unwrap().starts_with(&previous));
                let request = wire.to_string();
                for n in 1..=2 {
                    assert_eq!(
                        request.contains(&format!("THOUGHT-{n}🙂")),
                        policy == HistoryThinking::Preserve
                    );
                }
                assert!(request.contains("answer-1") && request.contains("answer-2"));
                assert_eq!(calls.load(Ordering::SeqCst), 3);
                restored.shutdown().await;
                server.abort();
                let _ = server.await;
            }
        }
    }
}

#[tokio::test]
async fn responses_argument_chunks_signal_activity_before_completion() {
    use areal_engine::model::{Message, Model, ModelEvent};
    use futures_util::{StreamExt, stream};
    use std::time::Duration;
    let release = Arc::new(tokio::sync::Notify::new());
    let gate = release.clone();
    let app = Router::new().route("/", post(move || {
        let gate = gate.clone();
        async move {
            let argument = json!({"type":"response.function_call_arguments.delta","delta":" ","item_id":"fc_test","output_index":0});
            let first = stream::once(async move {
                Ok::<_, Infallible>(Event::default().data(argument.to_string()))
            });
            let terminal = stream::once(async move {
                // 客户端观察到 Activity 才允许终态到达，避免靠 sleep 猜测 HTTP 分包。
                gate.notified().await;
                Ok::<_, Infallible>(Event::default().data(json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2}}}).to_string()))
            });
            Sse::new(first.chain(terminal))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let model = HttpModel::with_protocol(
        format!("http://{address}/"),
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    let mut response = model
        .stream(vec![Message::text("user", "write")])
        .await
        .unwrap();
    let first = tokio::time::timeout(Duration::from_secs(5), response.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(first, ModelEvent::Activity));
    release.notify_one();
    let rest = tokio::time::timeout(Duration::from_secs(5), response.collect::<Vec<_>>())
        .await
        .unwrap();
    assert!(rest.iter().all(Result::is_ok));
    assert!(rest.iter().any(|event| matches!(event, Ok(ModelEvent::Usage(usage)) if usage.input_tokens == 5 && usage.output_tokens == 2)));
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn sampling_parameters_reach_solve_and_summary_http_requests_without_dropping_zero() {
    use areal_engine::model::{Message, Model, ModelOptions, RequestPurpose};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request).unwrap();
            ([("content-type", "text/event-stream")], "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let configured = ModelOptions {
        reasoning_effort: Some("xhigh".into()),
        temperature: Some(1.0),
        top_p: Some(0.95),
        top_k: Some(20),
        min_p: Some(0.0),
        presence_penalty: Some(0.0),
        repetition_penalty: Some(1.0),
        max_output_tokens: Some(32000),
        ..Default::default()
    };
    let expected = json!({"reasoning_effort":"xhigh", "temperature":1.0,
        "top_p":0.95, "top_k":20, "min_p":0.0, "presence_penalty":0.0, "repetition_penalty":1.0});
    for (options, purpose, limit, has_sampling) in [
        (configured.clone(), RequestPurpose::Solve, 32000, true),
        (configured, RequestPurpose::Summary, 16384, true),
        (ModelOptions::default(), RequestPurpose::Solve, 16384, false),
        (
            ModelOptions {
                max_output_tokens: None,
                ..Default::default()
            },
            RequestPurpose::Solve,
            16384,
            false,
        ),
    ] {
        let audit_dir = tempfile::tempdir().unwrap();
        let model = HttpModel::new(
            format!("http://{address}/"),
            "fixture".into(),
            Some("fixture-secret".into()),
        )
        .unwrap()
        .with_options(options)
        .unwrap()
        .with_audit_directory(audit_dir.path().to_path_buf());
        let events = model
            .chat_for(vec![Message::text("user", "hello")], vec![], purpose)
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().all(Result::is_ok));
        let request = rx.recv().await.unwrap();
        for (field, value) in expected.as_object().unwrap() {
            if has_sampling {
                assert_eq!(&request[field], value, "{field}");
            } else {
                assert!(request.get(field).is_none(), "{field}");
            }
        }
        assert_eq!(request["max_completion_tokens"], limit);
        let path = std::fs::read_dir(audit_dir.path())
            .unwrap()
            .find(|entry| {
                entry
                    .as_ref()
                    .unwrap()
                    .path()
                    .extension()
                    .is_some_and(|e| e == "json")
            })
            .unwrap()
            .unwrap()
            .path();
        let audit_text = std::fs::read_to_string(path).unwrap();
        let audit: Value = serde_json::from_str(&audit_text).unwrap();
        let collected = std::fs::read_to_string(audit_dir.path().join("requests.jsonl")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(collected.trim()).unwrap(),
            audit
        );
        for (key, value) in audit["parameters"].as_object().unwrap() {
            assert_eq!(&request[key], value);
        }
        assert_eq!(audit["outcome"], "completed");
        assert_eq!(audit["stopReason"], "stop");
        assert_eq!(audit["httpAttempts"], 1);
        assert_eq!(audit["bodySha256"].as_str().unwrap().len(), 64);
        assert!(
            audit["endpoint"]["origin"]
                .as_str()
                .unwrap()
                .starts_with("http://127.0.0.1:")
        );
        assert_eq!(audit["endpoint"]["route"], "[redacted]");
        for private in ["hello", "fixture-secret"] {
            assert!(!audit_text.contains(private));
        }
    }
    server.abort();
    let _ = server.await;
}

#[test]
fn direct_model_options_reject_invalid_or_unsupported_sampling() {
    use areal_engine::model::ModelOptions;
    for options in [
        ModelOptions {
            top_p: Some(f64::NAN),
            ..Default::default()
        },
        ModelOptions {
            top_k: Some(0),
            ..Default::default()
        },
        ModelOptions {
            min_p: Some(-0.1),
            ..Default::default()
        },
        ModelOptions {
            presence_penalty: Some(2.1),
            ..Default::default()
        },
        ModelOptions {
            repetition_penalty: Some(0.0),
            ..Default::default()
        },
    ] {
        assert!(
            HttpModel::new("http://127.0.0.1:9/".into(), "fixture".into(), None)
                .unwrap()
                .with_options(options)
                .is_err()
        );
    }
    for options in [
        ModelOptions {
            top_k: Some(20),
            ..Default::default()
        },
        ModelOptions {
            min_p: Some(0.0),
            ..Default::default()
        },
        ModelOptions {
            presence_penalty: Some(0.0),
            ..Default::default()
        },
        ModelOptions {
            repetition_penalty: Some(1.0),
            ..Default::default()
        },
    ] {
        assert!(
            HttpModel::with_protocol(
                "http://127.0.0.1:9/".into(),
                "fixture".into(),
                None,
                ModelProtocol::Responses
            )
            .unwrap()
            .with_options(options)
            .is_err()
        );
    }
}

#[tokio::test]
async fn request_retries_transient_status_but_not_authentication_errors() {
    use areal_engine::model::{Message, Model, ModelEvent, ModelOptions};
    use axum::response::IntoResponse;
    use futures_util::StreamExt;
    for status in [408, 429, 501, 503, 599, 401, 403, 400] {
        let requests = Arc::new(AtomicUsize::new(0));
        let recorded = requests.clone();
        let app = Router::new().route("/", post(move || {
            let recorded = recorded.clone();
            async move {
                if recorded.fetch_add(1, Ordering::SeqCst) == 0 {
                    return axum::http::StatusCode::from_u16(status).unwrap().into_response();
                }
                ([("content-type", "text/event-stream")], "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n").into_response()
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = HttpModel::new(format!("http://{address}/"), "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                max_retries: 1,
                ..ModelOptions::default()
            })
            .unwrap();
        let stream = model.stream(vec![Message::text("user", "hello")]).await;
        if status != 400 && status != 401 && status != 403 {
            let events = stream.unwrap().collect::<Vec<_>>().await;
            assert!(
                events
                    .iter()
                    .any(|e| matches!(e, Ok(ModelEvent::TextDelta(text)) if text == "ok"))
            );
            assert_eq!(requests.load(Ordering::SeqCst), 2);
        } else {
            assert!(stream.is_err());
            assert_eq!(requests.load(Ordering::SeqCst), 1);
        }
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn real_http_adapter_streams_and_detects_clean_truncation() {
    let app=Router::new().route("/v1/chat/completions",post(|Json(request):Json<Value>|async move {
        assert_eq!(request["stream"],true);assert_eq!(request["model"],"test-model");
        assert_eq!(request["stream_options"]["include_usage"],true);
        let prompt=request["messages"].as_array().unwrap().iter().find(|message| message["role"] == "user").unwrap()["content"].as_str().unwrap();
        let mut events=vec![Event::default().data(json!({"choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}).to_string())];
        if prompt!="truncate" {
            events.push(Event::default().data(json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}).to_string()));
            events.push(Event::default().data(json!({"choices":[],"usage":{"input_tokens":5,"input_tokens_details":{"cached_tokens":2},"output_tokens":1}}).to_string()));
            if prompt != "no-done" { events.push(Event::default().data("[DONE]")); }
        }
        Sse::new(futures_util::stream::iter(events.into_iter().map(Ok::<_,Infallible>)))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let model = ChatModel::new(
        format!("http://{address}/v1/chat/completions"),
        "test-model".into(),
        None,
    )
    .unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(model),
        Limits {
            watchdog_disable: true,
            ..Limits::default()
        },
    )
    .unwrap();
    for (prompt, status) in [
        ("hello", TurnStatus::Completed),
        ("no-done", TurnStatus::Completed),
        ("truncate", TurnStatus::Failed),
    ] {
        let thread = engine.create("/a".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text(prompt)])
            .await
            .unwrap();
        let done = engine.wait(&thread.id).await.unwrap();
        assert_eq!(done.turns[0].status, status);
        assert!(
            done.turns[0]
                .items
                .iter()
                .any(|i| matches!(i,Item::AgentMessage{text,..} if text=="你好"))
        );
        if status == TurnStatus::Completed {
            assert_eq!(done.turns[0].usage.as_ref().unwrap().input_tokens, 5);
            assert_eq!(done.turns[0].usage.as_ref().unwrap().cached_input_tokens, 2);
        }
    }
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn responses_adapter_preserves_multimodal_input_and_persists_output() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let image = STANDARD.encode(b"generated-image");
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(request): Json<Value>| {
            let image = image.clone();
            let calls = calls.clone();
            async move {
                let call = calls.fetch_add(1, Ordering::SeqCst);
                assert_eq!(request["stream"], true);
                assert_eq!(request["store"], false);
                assert_eq!(request["max_output_tokens"], 16384);
                let input = request["input"].as_array().unwrap();
                let first_user = input.iter().position(|message| message["role"] == "user").unwrap();
                let content = input[first_user]["content"].as_array().unwrap();
                assert_eq!(
                    content
                        .iter()
                        .map(|part| part["type"].as_str().unwrap())
                        .collect::<Vec<_>>(),
                    ["input_text", "input_image"]
                );
                assert_eq!(content[1]["detail"], "high");
                assert_eq!(input[first_user + 1]["type"], "input_audio");
                assert_eq!(input[first_user + 1]["input_audio"]["format"], "mp3");
                assert_eq!(input[first_user + 2]["content"][0]["type"], "input_file");
                if call > 0 {
                    assert!(input.iter().any(|item| {
                        item["role"] == "assistant"
                            && item["content"].as_array().is_some_and(|content| {
                                content.iter().any(|part| {
                                    part["type"] == "input_image"
                                        && part["image_url"]
                                            .as_str()
                                            .is_some_and(|url| url.starts_with("data:image/png;base64,"))
                                })
                            })
                    }));
                }
                let events = [
                    json!({"type":"response.output_text.delta","delta":"answer"}),
                    json!({"type":"response.output_item.done","item":{"type":"image_generation_call","result":image}}),
                    json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":11,"input_tokens_details":{"cached_tokens":4},"output_tokens":7}}}),
                ]
                .into_iter()
                .map(|value| Ok::<_, Infallible>(Event::default().data(value.to_string())));
                Sse::new(futures_util::stream::iter(events))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let audio_path = dir.path().join("input.mp3");
    std::fs::write(&audio_path, b"audio").unwrap();
    let model = HttpModel::with_protocol(
        format!("http://{address}/v1/responses"),
        "test-model".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(SolveOnlyHttpModel(model)),
        Limits::default(),
    )
    .unwrap();
    let thread = engine.create("/a".into()).await.unwrap();
    engine
        .start(
            &thread.id,
            vec![
                Input::text("describe"),
                Input::Image {
                    url: "https://example.test/input.png".into(),
                    detail: Some(areal_protocol::ImageDetail::High),
                },
                Input::LocalAudio {
                    path: audio_path.to_string_lossy().into_owned(),
                },
                Input::File {
                    url: "https://example.test/input.pdf".into(),
                    name: Some("input.pdf".into()),
                    mime_type: Some("application/pdf".into()),
                },
            ],
        )
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    let turn = &done.turns[0];
    assert_eq!(turn.status, TurnStatus::Completed);
    assert_eq!(turn.usage.as_ref().unwrap().input_tokens, 11);
    assert_eq!(turn.usage.as_ref().unwrap().cached_input_tokens, 4);
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, Item::AgentMessage { text, .. } if text == "answer"))
    );
    let media = turn
        .items
        .iter()
        .find_map(|item| match item {
            Item::AgentMedia {
                modality: Modality::Image,
                media,
                ..
            } => Some(media),
            _ => None,
        })
        .unwrap();
    let blob_id = media.uri.strip_prefix("areal://blob/").unwrap();
    assert_eq!(engine.read_blob(blob_id).await.unwrap(), b"generated-image");
    engine
        .start(&thread.id, vec![Input::text("refine the generated image")])
        .await
        .unwrap();
    let continued = engine.wait(&thread.id).await.unwrap();
    assert_eq!(continued.turns.len(), 2);
    assert_eq!(continued.turns[1].status, TurnStatus::Completed);
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn retryable_http_failures_are_typed_without_reclassifying_auth_or_bad_requests() {
    use areal_engine::model::{Model, ModelFailure};
    use axum::http::StatusCode;
    for (status, expected) in [
        (408, Some(ModelFailure::ResponseTimeout)),
        (429, Some(ModelFailure::RateLimited)),
        (501, Some(ModelFailure::Unavailable)),
        (599, Some(ModelFailure::Unavailable)),
        (503, Some(ModelFailure::Unavailable)),
        (400, None),
        (401, None),
    ] {
        let app = Router::new().route(
            "/",
            post(move || async move { StatusCode::from_u16(status).unwrap() }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let audit_dir = tempfile::tempdir().unwrap();
        let model = ChatModel::new(format!("http://{address}/"), "fixture".into(), None)
            .unwrap()
            .with_audit_directory(audit_dir.path().into());
        let error = match model.chat(vec![], vec![]).await {
            Err(error) => error,
            Ok(_) => panic!("HTTP error accepted"),
        };
        assert_eq!(error.downcast_ref::<ModelFailure>().copied(), expected);
        let audit_text = std::fs::read_to_string(audit_dir.path().join("requests.jsonl")).unwrap();
        let audit: Value = serde_json::from_str(audit_text.trim()).unwrap();
        assert_eq!(audit["outcome"], "failed");
        assert_eq!(audit["httpStatus"], status);
        if status == 408 {
            assert_eq!(audit["terminalOutcome"]["code"], "LLM_RESPONSE_TIMEOUT");
            assert_eq!(audit["terminalOutcome"]["class"], "timeout");
        }
        assert_eq!(audit["error"], error.to_string());
        assert_eq!(audit["usageObserved"], false);
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn adjacent_system_hints_and_null_error_preserve_valid_response_and_safe_diagnostics() {
    use areal_engine::model::{Message, Model};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx=tx.clone();
        async move {
            tx.send(request.clone()).unwrap();
            let body = if request["model"] == "valid" {
                "data: {\"error\":null,\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
            } else {
                "data: {\"error\":{\"code\":\"invalid_messages\",\"type\":\"validation_error\",\"message\":\"fixture-secret and private input\"}}\n\n"
            };
            ([("content-type","text/event-stream"), ("x-cpa-trace-id","trace-fixture-123"), ("x-request-id","request-fixture-456")], body)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for name in ["valid", "invalid"] {
        let dir = tempfile::tempdir().unwrap();
        let model = HttpModel::new(format!("http://{addr}/"), name.into(), None)
            .unwrap()
            .with_audit_directory(dir.path().into());
        let mut stream = model
            .chat(
                vec![
                    Message::text("system", "budget: 8 requests remain"),
                    Message::text("system", "task instructions"),
                    Message::text("user", "work"),
                    Message::text("system", "current goal: continue"),
                    Message::text("assistant", "working"),
                    Message::text("system", "budget: 7 requests remain"),
                ],
                vec![],
            )
            .await
            .unwrap();
        let mut text = String::new();
        let mut failure = None;
        while let Some(event) = stream.next().await {
            match event {
                Ok(areal_engine::model::ModelEvent::TextDelta(v)) => text.push_str(&v),
                Err(e) => failure = Some(e.to_string()),
                _ => {}
            }
        }
        drop(stream);
        let request = rx.recv().await.unwrap();
        assert_eq!(request["messages"].as_array().unwrap().len(), 3);
        let system = request["messages"][0]["content"].as_str().unwrap();
        let (original, status) = system.rsplit_once("\n\n").unwrap();
        assert_eq!(
            original,
            "budget: 8 requests remain\n\ntask instructions\n\ncurrent goal: continue\n\nbudget: 7 requests remain"
        );
        assert!(status.starts_with("Latest Core status"));
        assert_eq!(
            request["messages"][1],
            json!({"role":"user","content":"work"})
        );
        assert_eq!(
            request["messages"][2],
            json!({"role":"assistant","content":"working"})
        );
        let audit = std::fs::read_to_string(dir.path().join("requests.jsonl")).unwrap();
        assert!(!audit.contains("fixture-secret") && !audit.contains("private input"));
        let audit: Value = serde_json::from_str(audit.trim()).unwrap();
        assert_eq!(audit["systemMessageCount"], 1);
        assert_eq!(audit["gatewayTraceId"], "trace-fixture-123");
        assert_eq!(audit["httpRequestId"], "request-fixture-456");
        assert!(
            audit["timeToFirstResponseBytesMs"].as_u64().unwrap()
                <= audit["durationMs"].as_u64().unwrap()
        );
        if name == "valid" {
            assert!(
                audit["timeToFirstTextDeltaMs"].as_u64().unwrap()
                    <= audit["durationMs"].as_u64().unwrap()
            );
            assert!(failure.is_none());
            assert_eq!(text, "ok");
            assert_eq!(audit["responseShape"]["contentFieldBytes"], 2);
        } else {
            assert!(failure.unwrap().contains("invalid_messages"));
            assert_eq!(audit["streamError"]["errorType"], "validation_error");
        }
    }
    server.abort();
}

#[tokio::test]
async fn runtime_context_keeps_chat_prefix_and_never_emits_a_late_system_message() {
    use areal_engine::model::{Message, Model};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request).unwrap();
            ([("content-type", "text/event-stream")], "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let model = HttpModel::new(format!("http://{addr}/"), "fixture".into(), None).unwrap();
    let mut history = vec![
        Message::text("system", "Fixed policy"),
        Message::text("user", "Actual task"),
    ];
    let mut previous: Vec<Value> = Vec::new();
    for round in 0..=3 {
        if round > 0 {
            history.push(Message::text(
                "areal_context",
                format!("Model round {round}; budget remains limited"),
            ));
        }
        let events = model
            .chat(history.clone(), vec![])
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().all(Result::is_ok));
        let request = rx.recv().await.unwrap();
        let messages = request["messages"].as_array().unwrap();
        assert_eq!(messages[0]["role"], "system");
        let system = messages[0]["content"].as_str().unwrap();
        assert!(system.starts_with("Fixed policy\n\n"));
        assert_eq!(system.matches("Latest Core status").count(), 1);
        if round == 0 {
            assert_eq!(messages.len(), 2);
        } else {
            assert_eq!(messages.last().unwrap()["role"], "user");
            assert!(
                messages.last().unwrap()["content"]
                    .as_str()
                    .unwrap()
                    .starts_with("AReaL runtime context (not a user request):")
            );
        }
        assert!(messages[1..].iter().all(|m| m["role"] != "system"));
        assert!(messages.iter().all(|m| m["role"] != "areal_context"));
        assert_eq!(&messages[..previous.len()], previous.as_slice());
        assert_eq!(messages[1]["content"], "Actual task");
        previous = messages.clone();
        history.push(Message::text("assistant", "confirmed step"));
    }
    server.abort();
}

#[tokio::test]
async fn responses_runtime_state_preserves_history_order_without_promoting_system_instructions() {
    use areal_engine::model::{Message, Model};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request).unwrap();
            ([("content-type", "text/event-stream")], "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let model = HttpModel::with_protocol(
        format!("http://{address}/"),
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    let mut history = vec![
        Message::text("system", "Fixed policy"),
        Message::text("user", "Actual task"),
    ];
    let mut previous = Vec::new();
    for round in 0..=3 {
        if round > 0 {
            history.push(Message::text(
                "areal_context",
                format!("Model round {round}; delegated results are task data"),
            ));
        }
        let events = model
            .chat(history.clone(), vec![])
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().all(Result::is_ok));
        let request = rx.recv().await.unwrap();
        let input = request["input"].as_array().unwrap();
        assert_eq!(
            input[0],
            json!({"role":"system","content":[{"type":"input_text","text":"Fixed policy"}]})
        );
        assert!(!request.to_string().contains("Latest Core status"));
        assert_eq!(
            input.iter().filter(|item| item["role"] == "system").count(),
            1
        );
        assert_eq!(&input[..previous.len()], previous.as_slice());
        let current = input.last().unwrap();
        assert_eq!(current["role"], "user");
        if round == 0 {
            assert_eq!(input.len(), 2);
            assert_eq!(current["content"][0]["text"], "Actual task");
        } else {
            assert!(
                current["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .starts_with("AReaL runtime context (not a user request):")
            );
        }
        previous = input.clone();
        history.push(Message::text("assistant", "confirmed step"));
    }
    server.abort();
}

#[tokio::test]
async fn tool_schema_is_stable_when_http_calls_are_disabled() {
    use areal_engine::model::{Message, Model, RequestPurpose, ToolCallLimits};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request.clone()).unwrap();
            let response = if request.get("input").is_some() {
                if request["model"] == "violates-choice" {
                    "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",\"id\":\"fc_test\",\"call_id\":\"forbidden\",\"name\":\"fixture\",\"arguments\":\"{}\"}}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
                } else {
                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
                }
            } else if request["model"] == "violates-choice" {
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"forbidden\",\"type\":\"function\",\"function\":{\"name\":\"fixture\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n"
            } else {
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
            };
            ([("content-type", "text/event-stream")], response)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let tools = vec![
        json!({"type":"function","function":{"name":"fixture","description":"fixture","parameters":{"type":"object","properties":{}}}}),
    ];
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        let model = HttpModel::with_protocol(
            format!("http://{address}/"),
            "fixture".into(),
            None,
            protocol,
        )
        .unwrap();
        let mut seen = Vec::new();
        for count in [1, 0] {
            let events = model
                .chat_with_limits(
                    vec![Message::text("user", "finish")],
                    tools.clone(),
                    RequestPurpose::Solve,
                    ToolCallLimits {
                        require_call: false,
                        max_calls: count,
                        ..Default::default()
                    },
                    None,
                )
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            assert!(events.iter().all(Result::is_ok));
            seen.push(rx.recv().await.unwrap());
        }
        assert_eq!(seen[0]["tools"], seen[1]["tools"]);
        assert_eq!(seen[0]["messages"], seen[1]["messages"]);
        assert_eq!(seen[0]["input"], seen[1]["input"]);
        assert_eq!(seen[1]["tool_choice"], "none");
        let events = model
            .chat_with_limits(
                vec![Message::text("user", "report")],
                tools.clone(),
                RequestPurpose::Solve,
                ToolCallLimits {
                    require_call: true,
                    max_calls: 1,
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().all(Result::is_ok));
        let required = rx.recv().await.unwrap();
        assert_eq!(required["tool_choice"], "required");
        assert_eq!(required["parallel_tool_calls"], false);
        assert_eq!(required["tools"], seen[0]["tools"]);
        assert!(
            model
                .chat_with_limits(
                    vec![Message::text("user", "contradictory budget")],
                    tools.clone(),
                    RequestPurpose::Solve,
                    ToolCallLimits {
                        require_call: true,
                        max_calls: 0,
                        ..Default::default()
                    },
                    None,
                )
                .await
                .is_err()
        );
        let model = HttpModel::with_protocol(
            format!("http://{address}/"),
            "violates-choice".into(),
            None,
            protocol,
        )
        .unwrap();
        let events = model
            .chat_with_limits(
                vec![Message::text("user", "finish")],
                tools.clone(),
                RequestPurpose::Solve,
                ToolCallLimits {
                    require_call: false,
                    max_calls: 0,
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().any(Result::is_err));
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, Ok(areal_engine::model::ModelEvent::ToolCall(_))))
        );
        // 消费违规请求，避免下一协议读取上一轮的观测。
        rx.recv().await.unwrap();
    }
    server.abort();
}

#[tokio::test]
async fn summary_overrides_are_isolated_and_never_raise_the_goal_output_cap() {
    use areal_engine::model::{Message, Model, ModelOptions, RequestPurpose};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request.clone()).unwrap();
            let response = if request.get("input").is_some() {
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
            } else { "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n" };
            ([("content-type", "text/event-stream")], response)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        let model = HttpModel::with_protocol(
            format!("http://{address}/"),
            "fixture".into(),
            None,
            protocol,
        )
        .unwrap()
        .with_options(ModelOptions {
            reasoning_effort: Some("high".into()),
            summary_reasoning_effort: Some("low".into()),
            summary_max_output_tokens: Some(4096),
            max_output_tokens: Some(32000),
            ..Default::default()
        })
        .unwrap();
        for (purpose, cap, effort, output) in [
            (RequestPurpose::Solve, None, "high", 32000),
            (RequestPurpose::Summary, None, "low", 4096),
            (RequestPurpose::Summary, Some(512), "low", 512),
            (RequestPurpose::PermissionReview, Some(2048), "low", 2048),
            (RequestPurpose::PermissionReview, Some(97), "low", 97),
            (RequestPurpose::PromptPrediction, Some(63), "low", 63),
            (RequestPurpose::Solve, None, "high", 32000),
        ] {
            let events = model
                .chat_limited(vec![Message::text("user", "work")], vec![], purpose, cap)
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            assert!(events.iter().all(Result::is_ok));
            let request = rx.recv().await.unwrap();
            let (actual_effort, actual_output) = match protocol {
                ModelProtocol::ChatCompletions => (
                    &request["reasoning_effort"],
                    &request["max_completion_tokens"],
                ),
                ModelProtocol::Responses => (
                    &request["reasoning"]["effort"],
                    &request["max_output_tokens"],
                ),
            };
            assert_eq!(actual_effort, effort);
            assert_eq!(actual_output, output);
        }
        // 未显式配置摘要上限时首次沿用 min(max_output_tokens, 16384) 保护摘要输入空间；显式配置 >16k 时直接突破 16384，且始终受 Goal cap 约束。
        for (max_out, summary_out, expected_cap, expected_wire, goal_cap) in [
            (Some(32768), None, 16384, 16384, None),
            (Some(16384), Some(32768), 32768, 32768, None),
            (Some(32768), Some(49152), 49152, 1024, Some(1024)),
        ] {
            let large_summary = HttpModel::with_protocol(
                format!("http://{address}/"),
                "fixture".into(),
                None,
                protocol,
            )
            .unwrap()
            .with_options(ModelOptions {
                max_output_tokens: max_out,
                summary_max_output_tokens: summary_out,
                ..Default::default()
            })
            .unwrap();
            assert_eq!(
                large_summary.capabilities().summary_output_tokens,
                Some(expected_cap)
            );
            let events = large_summary
                .chat_limited(
                    vec![Message::text("user", "work")],
                    vec![],
                    RequestPurpose::Summary,
                    goal_cap,
                )
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            assert!(events.iter().all(Result::is_ok));
            let request = rx.recv().await.unwrap();
            let actual_output = match protocol {
                ModelProtocol::ChatCompletions => &request["max_completion_tokens"],
                ModelProtocol::Responses => &request["max_output_tokens"],
            };
            assert_eq!(actual_output, expected_wire);
        }
    }
    server.abort();
}

#[tokio::test]
async fn rejected_review_tools_never_dispatch_and_only_terminal_usage_settles() {
    use areal_engine::model::{Message, Model, ModelEvent, RequestPurpose};
    use futures_util::StreamExt;
    for (protocol, variant) in [
        (ModelProtocol::ChatCompletions, "tool_calls"),
        (ModelProtocol::ChatCompletions, "function_call"),
        (ModelProtocol::ChatCompletions, "content_filter"),
        (ModelProtocol::ChatCompletions, "intermediate_usage"),
        (ModelProtocol::Responses, "item"),
        (ModelProtocol::Responses, "partial_image"),
    ] {
        for complete in [true, false] {
            let call = json!({"type":"function_call","id":"item","call_id":"unused","name":"unused","arguments":"{}"});
            let (first, terminal) = match protocol {
                ModelProtocol::ChatCompletions if variant == "intermediate_usage" => (
                    json!({"choices":[{"index":0,"delta":{"content":"x".repeat(4097)}}],
                        "usage":{"prompt_tokens":7,"completion_tokens":3}}),
                    vec![json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})],
                ),
                ModelProtocol::ChatCompletions if variant == "content_filter" => (
                    json!({"choices":[{"index":0,"delta":{"content":"review text"}}]}),
                    vec![
                        json!({"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}),
                        json!({"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}),
                    ],
                ),
                ModelProtocol::ChatCompletions if variant == "function_call" => (
                    json!({"choices":[{"index":0,"delta":{"function_call":{"name":"unused","arguments":"{}"}}}]}),
                    vec![
                        json!({"choices":[{"index":0,"delta":{},"finish_reason":"function_call"}],
                        "usage":{"prompt_tokens":7,"completion_tokens":3}}),
                    ],
                ),
                ModelProtocol::ChatCompletions => (
                    json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"unused","type":"function","function":{"name":"unused","arguments":"{}"}}]}}]}),
                    vec![
                        json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                        json!({"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}),
                    ],
                ),
                ModelProtocol::Responses if variant == "partial_image" => (
                    json!({"type":"response.image_generation_call.partial_image","partial_image_b64":"AA=="}),
                    vec![
                        json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3}}}),
                    ],
                ),
                ModelProtocol::Responses => (
                    json!({"type":"response.output_item.done","output_index":0,"item":call}),
                    vec![
                        json!({"type":"response.completed","response":{"status":"completed","output":[call],"usage":{"input_tokens":7,"output_tokens":3}}}),
                    ],
                ),
            };
            let mut wire = format!("data: {first}\n\n");
            if complete {
                for event in terminal {
                    wire.push_str(&format!("data: {event}\n\n"));
                }
                wire.push_str("data: [DONE]\n\n");
            }
            let app = Router::new().route(
                "/",
                post(move |Json(request): Json<Value>| {
                    let wire = wire.clone();
                    async move {
                        assert!(request.get("tools").is_none());
                        ([("content-type", "text/event-stream")], wire)
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let dir = tempfile::tempdir().unwrap();
            let model = HttpModel::with_protocol(
                format!("http://{address}/"),
                "fixture".into(),
                None,
                protocol,
            )
            .unwrap()
            .with_audit_directory(dir.path().into());
            let events = model
                .chat_for(
                    vec![Message::text("user", "review")],
                    vec![],
                    RequestPurpose::PermissionReview,
                )
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
            let complete_text = variant == "intermediate_usage" && complete;
            assert_eq!(events.iter().all(Result::is_ok), complete_text);
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, Ok(ModelEvent::ToolCall(_))))
            );
            assert_eq!(events.iter().filter(|e| matches!(e, Ok(ModelEvent::Usage(u)) if (u.input_tokens,u.output_tokens)==(7,3))).count(), usize::from(complete || variant == "intermediate_usage"), "{protocol:?}, {variant}, complete={complete}");
            let audit: Value = serde_json::from_str(
                std::fs::read_to_string(dir.path().join("requests.jsonl"))
                    .unwrap()
                    .trim(),
            )
            .unwrap();
            assert_eq!(
                audit["outcome"],
                if complete_text { "completed" } else { "failed" }
            );
            assert_eq!(
                audit["finalUsageConfirmed"],
                complete && variant != "intermediate_usage"
            );
            server.abort();
            let _ = server.await;
        }
    }
}

#[tokio::test]
async fn prefix_summary_preserves_http_input_and_schema_but_rejects_tool_emissions() {
    use areal_engine::model::{Message, Model, ModelEvent, RequestPurpose};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request.clone()).unwrap();
            let output = if request["model"] == "bad" {
                json!({"type":"function_call","id":"fc_one","call_id":"forbidden","name":"inspect","arguments":"{}"})
            } else {
                json!({"type":"message","id":"msg_one","role":"assistant","status":"completed","content":[{"type":"output_text","text":"checkpoint"}]})
            };
            let event = json!({"type":"response.completed","response":{"status":"completed","output":[output]}});
            ([("content-type", "text/event-stream")], format!("data: {event}\n\n"))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let tools = vec![
        json!({"type":"function","function":{"name":"inspect","parameters":{"type":"object","properties":{}}}}),
    ];
    let history = vec![
        Message::text("system", "stable instructions"),
        Message::text("user", "binding original contract"),
        Message::text("assistant", "completed observation"),
    ];
    let mut summary = history.clone();
    summary.push(Message::text(
        "developer",
        "Summarize preceding history only. Do not call tools.",
    ));
    let model = HttpModel::with_protocol(
        format!("http://{address}/"),
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    assert!(model.supports_prefix_summary());
    assert!(!model.supports_quoted_summary_retry());
    let solve = model
        .chat(history.clone(), tools.clone())
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(solve.iter().all(Result::is_ok));
    let original = rx.recv().await.unwrap();
    let result = model
        .chat_for(summary.clone(), tools.clone(), RequestPurpose::Summary)
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(result.iter().all(Result::is_ok));
    let compact = rx.recv().await.unwrap();
    assert_eq!(compact["tools"], original["tools"]);
    let before = original["input"].as_array().unwrap();
    let after = compact["input"].as_array().unwrap();
    assert_eq!(&after[..before.len()], before);
    assert_eq!(after.last().unwrap()["role"], "developer");
    assert_eq!(compact["tool_choice"], "none");
    // 协议桥可能重写 system 顺序；关闭前缀复用只影响摘要，不改变求解工具。
    let quoted = HttpModel::with_protocol(
        format!("http://{address}/"),
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap()
    .with_options(areal_engine::model::ModelOptions {
        summary_preserve_prefix: Some(false),
        summary_quoted_retry: Some(true),
        ..Default::default()
    })
    .unwrap();
    assert!(!quoted.supports_prefix_summary());
    assert!(quoted.supports_quoted_summary_retry());
    let _ = quoted
        .chat(history, tools.clone())
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert_eq!(rx.recv().await.unwrap()["tools"], original["tools"]);
    let evidence = vec![
        Message::text("system", "Write a checkpoint"),
        Message::text("user", "Quoted historical evidence"),
    ];
    let events = quoted
        .chat_for(evidence, tools.clone(), RequestPurpose::Summary)
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(events.iter().all(Result::is_ok));
    let request = rx.recv().await.unwrap();
    assert!(request.get("tools").is_none());
    assert_eq!(request["input"].as_array().unwrap().len(), 2);
    let bad = HttpModel::with_protocol(
        format!("http://{address}/"),
        "bad".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    let events = bad
        .chat_for(summary.clone(), tools.clone(), RequestPurpose::Summary)
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(events.iter().any(Result::is_err));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, Ok(ModelEvent::ToolCall(_))))
    );
    rx.recv().await.unwrap();
    let _ = model
        .chat_for(summary, tools, RequestPurpose::PermissionReview)
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(rx.recv().await.unwrap().get("tools").is_none());
    let chat = HttpModel::new(format!("http://{address}/"), "fixture".into(), None).unwrap();
    assert!(!chat.supports_prefix_summary());
    let chat = chat
        .with_options(areal_engine::model::ModelOptions {
            summary_preserve_prefix: Some(true),
            ..Default::default()
        })
        .unwrap();
    assert!(!chat.supports_prefix_summary());
    server.abort();
}

#[test]
fn known_context_capacities_preserve_explicit_overrides_and_unknown_models() {
    use areal_engine::model::{Model, ModelOptions};
    for (name, expected) in [
        ("gpt-6.3-astra", Some(272_000)),
        ("gpt-6.2-sol", Some(1_050_000)),
        ("gpt-6.2-terra", Some(1_050_000)),
        ("gpt-6.2-astra", Some(450_000)),
        ("gpt-6.1-sol", Some(1_050_000)),
        ("gpt-6.1-terra", Some(1_050_000)),
        ("gpt-6-sol", Some(1_050_000)),
        ("gpt-6-astra", Some(1_050_000)),
        ("gpt-6-luna", Some(1_050_000)),
        ("gpt-5.6-sol", Some(1_050_000)),
        ("gpt-5.6", Some(1_050_000)),
        ("gpt-5.6-terra", Some(1_050_000)),
        ("gpt-5.6-luna", Some(1_050_000)),
        ("gpt-5.4", Some(1_050_000)),
        ("gpt-5.4-mini", Some(400_000)),
        ("gpt-5.4-nano", Some(400_000)),
        ("gpt-5.3-codex", Some(400_000)),
        ("deepseek-flash", Some(1_000_000)),
        ("deepseek-v4-pro", Some(1_000_000)),
        ("glm-5", Some(200_000)),
        ("glm-5.1", Some(200_000)),
        ("qwen3.8-max", Some(1_000_000)),
        ("qwen3.8-flash", Some(1_000_000)),
        ("qwen38-27b-flywheel", Some(262_144)),
        ("qwen-3.8-27b-flywheel", Some(262_144)),
        ("qwen3.7-plus", Some(1_000_000)),
        ("qwen-plus", Some(1_000_000)),
        ("qwen3.6-plus", Some(1_000_000)),
        ("qwen3.6-plus-2026-04-02", Some(1_000_000)),
        ("kimi-k3.1-pro", Some(1_048_576)),
        ("kimi-k2.5", Some(262_144)),
        ("claude-opus-5-5", Some(1_000_000)),
        ("claude-sonnet-5-5", Some(1_000_000)),
        ("claude-haiku-5-5", Some(1_000_000)),
        ("claude-sonnet-4-6", Some(1_000_000)),
        ("custom-gpt-6.1-sol", None),
        ("gpt-6.1-sol-unverified", None),
        ("kimi-k3-future", None),
        ("qwen-unverified", None),
        ("fixture", None),
    ] {
        for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
            let model =
                HttpModel::with_protocol("http://127.0.0.1:9/".into(), name.into(), None, protocol)
                    .unwrap();
            assert_eq!(
                model.capabilities().context_window_tokens,
                expected,
                "{name}"
            );
            let configured = model
                .with_options(ModelOptions {
                    context_window_tokens: Some(64000),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(configured.capabilities().context_window_tokens, Some(64000));
            assert_eq!(configured.capabilities().max_output_tokens, Some(16384));
        }
    }
}

#[tokio::test]
async fn model_catalog_preserves_per_model_validation_without_upstream_requests() {
    use areal_engine::desktop::ConfiguredModels;
    use areal_protocol::desktop::Provider;
    let requests = Arc::new(AtomicUsize::new(0));
    let recorded = requests.clone();
    let app = Router::new().route(
        "/",
        post(move || {
            recorded.fetch_add(1, Ordering::SeqCst);
            async { axum::http::StatusCode::INTERNAL_SERVER_ERROR }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in ["chatCompletions", "responses"] {
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(HttpModel::new(endpoint.clone(), "default".into(), None).unwrap()),
            Limits {
                watchdog_disable: true,
                ..Limits::default()
            },
        )
        .unwrap();
        let declared = json!({"tools":true,"vision":false,"reasoning":true,"reasoningEffortOptions":["low","high"]});
        let mut provider = json!({
            "id":"valid", "revision":0, "endpoint":endpoint, "protocol":protocol,
            "models":["primary","sibling","temperature","effort","output","summary","capabilities","context"],
            "parameters":{"temperature":0.0,"maxOutputTokens":512,"reasoningEffort":"low"},
            "modelCapabilities":{"primary":declared},
            "modelParameters":{
                "temperature":{"temperature":3.0},
                "effort":{"reasoningEffort":"invalid"},
                "output":{"maxOutputTokens":0},
                "summary":{"reasoningSummary":"invalid"}
            }
        });
        provider["modelCapabilities"]["capabilities"] = json!({"tools":true,"vision":true,"reasoning":true,"reasoningEffortOptions":["low","low"]});
        let providers: Vec<Provider> = [
            provider,
            json!({"id":"z-missing", "revision":0, "endpoint":endpoint, "protocol":protocol,"models":["primary"],"credentialRef":"absent"}),
            json!({"id":"z-endpoint", "revision":0, "endpoint":"file:///tmp/model", "protocol":protocol,"models":["primary"]}),
            json!({"id":"z-empty", "revision":0, "endpoint":endpoint, "protocol":protocol,"models":[""]}),
            json!({"id":"summary", "revision":0, "endpoint":endpoint, "protocol":protocol,"models":["primary"],"parameters":{"reasoningSummary":"concise"}}),
        ].into_iter().map(|provider| serde_json::from_value(provider).unwrap()).collect();
        let mut configured = ConfiguredModels {
            provider_ids: providers
                .iter()
                .map(|provider| provider.id.clone())
                .collect(),
            providers,
            ..Default::default()
        };
        configured.parameters.insert(
            ("valid".into(), "context".into()),
            serde_json::from_value(json!({"contextWindowTokens":0})).unwrap(),
        );
        engine.install_configured_models(configured).unwrap();
        let catalog = engine.model_catalog().await;
        let rows = catalog["data"].as_array().unwrap();
        let row = |provider: &str, model: &str| {
            rows.iter()
                .find(|row| row["providerId"] == provider && row["modelId"] == model)
                .unwrap()
        };
        assert_eq!(rows.len(), 13);
        for model in ["primary", "sibling"] {
            let row = row("valid", model);
            assert_eq!(row["available"], true, "{protocol}/{model}");
            assert_eq!(row["credentialState"], "notRequired");
            assert_eq!(row["providerRevision"], 1);
            assert_eq!(row["transport"], protocol);
            assert_eq!(row["connectionState"], "unchecked");
            assert_eq!(
                row["parameters"],
                json!({"temperature":0.0,"maxOutputTokens":512,"reasoningEffort":"low"})
            );
        }
        assert_eq!(row("valid", "primary")["capabilities"], declared);
        assert_eq!(
            row("valid", "primary")["reasoningEffortOptions"],
            json!(["low", "high"])
        );
        assert_eq!(
            row("valid", "primary")["input"],
            if protocol == "responses" {
                json!(["text", "audio", "file"])
            } else {
                json!(["text", "audio"])
            }
        );
        assert_eq!(
            row("valid", "primary")["output"],
            if protocol == "responses" {
                json!(["text", "image", "audio"])
            } else {
                json!(["text"])
            }
        );
        assert_eq!(
            row("valid", "primary")["parameterCapabilities"],
            if protocol == "responses" {
                json!([
                    "temperature",
                    "maxOutputTokens",
                    "contextWindowTokens",
                    "serviceTier",
                    "reasoningEffort",
                    "reasoningSummary"
                ])
            } else {
                json!([
                    "temperature",
                    "maxOutputTokens",
                    "contextWindowTokens",
                    "serviceTier",
                    "reasoningEffort"
                ])
            }
        );
        for model in [
            "temperature",
            "effort",
            "output",
            "summary",
            "capabilities",
            "context",
        ] {
            assert_eq!(
                row("valid", model)["available"],
                false,
                "{protocol}/{model}"
            );
        }
        assert_eq!(row("z-missing", "primary")["available"], false);
        assert_eq!(
            row("z-missing", "primary")["credentialState"],
            "unavailable"
        );
        assert_eq!(row("z-endpoint", "primary")["available"], false);
        assert_eq!(row("z-empty", "")["available"], false);
        assert_eq!(
            row("summary", "primary")["available"],
            protocol == "responses"
        );
        assert_eq!(requests.load(Ordering::SeqCst), 0);
        engine.shutdown().await;
    }
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn model_catalog_refreshes_credentials_and_provider_revisions_before_local_turns() {
    use areal_engine::desktop::ConfiguredModels;
    use areal_protocol::desktop::Provider;
    use axum::http::HeaderMap;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |headers: HeaderMap, Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send((headers,request.clone())).unwrap();
            let response = if request.get("input").is_some() {
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
            } else {
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
            };
            ([("content-type","text/event-stream")],response)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in ["chatCompletions", "responses"] {
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(HttpModel::new(endpoint.clone(), "default".into(), None).unwrap()),
            Limits {
                watchdog_disable: true,
                ..Limits::default()
            },
        )
        .unwrap();
        for revision in 1..=2 {
            let reference = format!("credential-{revision}");
            let provider: Provider = serde_json::from_value(json!({"id":"local","revision":0,"endpoint":endpoint,"protocol":protocol,"models":["primary","sibling"],"credentialRef":reference,"parameters":{"temperature":0.0,"maxOutputTokens":512,"reasoningEffort":if revision == 1 {"low"} else {"high"}}})).unwrap();
            engine
                .install_configured_models(ConfiguredModels {
                    providers: vec![provider],
                    provider_ids: ["local".into()].into_iter().collect(),
                    responses_prompt_cache: true,
                    ..Default::default()
                })
                .unwrap();
            let missing = engine.model_catalog().await;
            for row in missing["data"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| row["providerId"] == "local")
            {
                assert_eq!(row["providerRevision"], revision);
                assert_eq!(row["available"], false);
                assert_eq!(row["credentialState"], "unavailable");
            }
            let secret = format!("fixture-secret-{revision}");
            engine
                .register_credential(reference, secret.clone())
                .unwrap();
            let catalog = engine.model_catalog().await;
            for row in catalog["data"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| row["providerId"] == "local")
            {
                assert_eq!(row["providerRevision"], revision);
                assert_eq!(row["available"], true);
                assert_eq!(row["credentialState"], "available");
                assert_eq!(
                    row["parameters"]["reasoningEffort"],
                    if revision == 1 { "low" } else { "high" }
                );
            }
            let thread = engine
                .create(data.path().to_string_lossy().into_owned())
                .await
                .unwrap();
            engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"model":{"providerId":"local","modelId":"primary"}})).unwrap()).await.unwrap();
            let prompt = format!("fixture {protocol} revision {revision}");
            engine
                .start(&thread.id, vec![Input::text(&prompt)])
                .await
                .unwrap();
            let done = engine.wait(&thread.id).await.unwrap();
            assert_eq!(done.turns[0].status, TurnStatus::Completed);
            let (headers, request) =
                tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    loop {
                        let (headers, request) = rx.recv().await.unwrap();
                        let messages = request
                            .get("messages")
                            .or_else(|| request.get("input"))
                            .and_then(Value::as_array)
                            .unwrap();
                        if messages.iter().any(|message| {
                            message["role"] == "user"
                                && (message["content"] == prompt
                                    || message["content"].as_array().is_some_and(|parts| {
                                        parts.iter().any(|part| part["text"] == prompt)
                                    }))
                        }) {
                            break (headers, request);
                        }
                    }
                })
                .await
                .unwrap();
            assert_eq!(
                headers["authorization"].to_str().unwrap(),
                format!("Bearer {secret}")
            );
            assert_eq!(request["model"], "primary");
            if protocol == "responses" {
                assert_eq!(request["prompt_cache_key"].as_str().unwrap().len(), 64);
            } else {
                assert!(request.get("prompt_cache_key").is_none());
            }
            assert_eq!(request["temperature"], 0.0);
            assert_eq!(
                if protocol == "responses" {
                    &request["reasoning"]["effort"]
                } else {
                    &request["reasoning_effort"]
                },
                if revision == 1 { "low" } else { "high" }
            );
            assert_eq!(
                if protocol == "responses" {
                    &request["max_output_tokens"]
                } else {
                    &request["max_completion_tokens"]
                },
                512
            );
        }
        engine.shutdown().await;
    }
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn explicit_model_capabilities_control_catalog_admission_and_wire() {
    async fn request_for(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<Value>,
        prompt: &str,
    ) -> Value {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let body = rx.recv().await.unwrap();
                if body["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .rev()
                    .find(|message| message["role"] == "user")
                    .is_some_and(|message| message["content"] == prompt)
                {
                    return body;
                }
            }
        })
        .await
        .unwrap()
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app=Router::new().route("/",post(move |Json(request):Json<Value>| { let tx=tx.clone(); async move {let tool_disabled=request.get("tools").is_none();tx.send(request).unwrap(); ([("content-type","text/event-stream")],if tool_disabled {"data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"forbidden\",\"type\":\"function\",\"function\":{\"name\":\"shell\",\"arguments\":\"{}\"}}]},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n"} else {"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"})}}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(HttpModel::new(format!("http://{address}/"), "default".into(), None).unwrap()),
        Limits {
            watchdog_disable: true,
            ..Limits::default()
        },
    )
    .unwrap();
    let mut provider = json!({"id":"custom","revision":0,"endpoint":format!("http://{address}/"),"protocol":"chatCompletions","models":["opaque"],"parameters":{"reasoningEffort":"max"},"modelCapabilities":{"opaque":{"tools":false,"vision":false,"reasoning":false}}});
    engine
        .upsert_provider(serde_json::from_value(provider.clone()).unwrap(), 0)
        .await
        .unwrap();
    let catalog = engine.model_catalog().await;
    let item = catalog["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["providerId"] == "custom")
        .unwrap();
    assert_eq!(item["input"], json!(["text", "audio"]));
    assert_eq!(item["reasoningEffortOptions"], json!([]));
    assert_eq!(item["capabilities"]["tools"], false);
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"model":{"providerId":"custom","modelId":"opaque"}})).unwrap()).await.unwrap();
    let image: Vec<Input> =
        serde_json::from_value(json!([{"type":"image","url":"https://example.invalid/image.png"}]))
            .unwrap();
    assert!(engine.start(&thread.id, image).await.is_err());
    engine
        .start(&thread.id, vec![Input::text("plain")])
        .await
        .unwrap();
    engine.wait(&thread.id).await.unwrap();
    let failed = engine.read(&thread.id, true).await.unwrap();
    assert_eq!(failed.turns[0].status, TurnStatus::Failed);
    assert!(
        !failed.turns[0]
            .items
            .iter()
            .any(|item| matches!(item, Item::DynamicToolCall { .. }))
    );
    let body = request_for(&mut rx, "plain").await;
    assert_eq!(body["model"], "opaque");
    assert!(body.get("tools").is_none());
    assert!(body.get("reasoning_effort").is_none());
    assert!(body.get("reasoning").is_none());
    provider["modelCapabilities"]["opaque"] =
        json!({"tools":true,"vision":true,"reasoning":true,"reasoningEffortOptions":["low","max"]});
    engine
        .upsert_provider(serde_json::from_value(provider.clone()).unwrap(), 1)
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("reason")])
        .await
        .unwrap();
    engine.wait(&thread.id).await.unwrap();
    let body = request_for(&mut rx, "reason").await;
    assert_eq!(body["reasoning_effort"], "max");
    assert!(
        body["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
    );
    let catalog = engine.model_catalog().await;
    let item = catalog["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["providerId"] == "custom")
        .unwrap();
    assert_eq!(item["reasoningEffortOptions"], json!(["low", "max"]));
    assert!(item["input"].as_array().unwrap().contains(&json!("image")));
    let fallback = json!([]);
    assert_eq!(catalog["data"][0]["reasoningEffortOptions"], fallback);
    for (revision, options) in [(2, None), (3, Some(json!([])))] {
        let capabilities = provider["modelCapabilities"]["opaque"]
            .as_object_mut()
            .unwrap();
        capabilities.remove("reasoningEffortOptions");
        if let Some(options) = options {
            capabilities.insert("reasoningEffortOptions".into(), options);
        }
        engine
            .upsert_provider(serde_json::from_value(provider.clone()).unwrap(), revision)
            .await
            .unwrap();
        let catalog = engine.model_catalog().await;
        let item = catalog["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["providerId"] == "custom")
            .unwrap();
        assert_eq!(item["reasoningEffortOptions"], fallback);
        assert_eq!(item["available"], true);
        let prompt = format!("default efforts {revision}");
        if revision == 2 {
            engine
                .start(&thread.id, vec![Input::text(&prompt)])
                .await
                .unwrap();
            engine.wait(&thread.id).await.unwrap();
            assert_eq!(
                request_for(&mut rx, &prompt).await["reasoning_effort"],
                "max"
            );
        } else {
            let error = engine
                .start(&thread.id, vec![Input::text(&prompt)])
                .await
                .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("MODEL_REASONING_EFFORT_UNSUPPORTED")
            );
            assert_eq!(error.to_string(), "MODEL_REASONING_EFFORT_UNSUPPORTED");
            let configuration = engine
                .read(&thread.id, false)
                .await
                .unwrap()
                .desktop
                .unwrap()
                .configuration;
            engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":configuration.revision,"parameters":{"reasoningEffort":"default"}})).unwrap()).await.unwrap();
            let mut catalog_events = engine.subscribe_model_catalog();
            engine.start_durable("fixture".into(), serde_json::from_value(json!({"threadId":thread.id,"requestId":"service-default","input":[{"type":"text","text":prompt}]})).unwrap(), false).await.unwrap();
            assert_eq!(
                catalog_events.try_recv().unwrap()["method"],
                "areal/model/catalogChanged"
            );
            engine.wait(&thread.id).await.unwrap();
            assert!(
                request_for(&mut rx, &prompt)
                    .await
                    .get("reasoning_effort")
                    .is_none()
            );
            assert_eq!(
                engine.model_catalog().await["lastAcceptedModel"]["reasoningEffort"],
                "default"
            );
        }
    }
    provider["parameters"]["reasoningEffort"] = json!("high");
    provider["modelParameters"] = json!({"opaque":{"reasoningEffort":"low"}});
    provider["modelCapabilities"]["opaque"]["reasoningEffortOptions"] = json!(["low"]);
    engine
        .upsert_provider(serde_json::from_value(provider.clone()).unwrap(), 4)
        .await
        .unwrap();
    let selected = engine.create("/workspace".into()).await.unwrap();
    let configuration = engine.configure_thread(serde_json::from_value(json!({"threadId":selected.id,"expectedRevision":1,"model":{"providerId":"custom","modelId":"opaque"},"parameters":{}})).unwrap()).await.unwrap();
    assert_eq!(
        configuration.parameters.reasoning_effort.as_deref(),
        Some("low")
    );
    engine
        .start(&selected.id, vec![Input::text("model default wins")])
        .await
        .unwrap();
    engine.wait(&selected.id).await.unwrap();
    assert_eq!(
        request_for(&mut rx, "model default wins").await["reasoning_effort"],
        "low"
    );
    for (key, invalid) in [
        ("contextWindowTokens", json!(0)),
        ("temperature", json!(3.0)),
        ("reasoningEffort", json!("invalid")),
        ("serviceTier", json!("priority")),
    ] {
        for model_override in [false, true] {
            let mut invalid_provider = provider.clone();
            if model_override {
                invalid_provider["modelParameters"]["opaque"][key] = invalid.clone();
            } else {
                invalid_provider["parameters"][key] = invalid.clone();
            }
            assert!(
                engine
                    .upsert_provider(serde_json::from_value(invalid_provider).unwrap(), 5)
                    .await
                    .is_err()
            );
        }
    }
    for mapping in ["modelParameters", "modelCapabilities"] {
        let mut invalid_provider = provider.clone();
        invalid_provider[mapping]["unknown"] = provider[mapping]["opaque"].clone();
        assert!(
            engine
                .upsert_provider(serde_json::from_value(invalid_provider).unwrap(), 5)
                .await
                .is_err()
        );
    }
    engine.shutdown().await;
    server.abort();
}

#[test]
fn official_reasoning_constraints_are_scoped_to_the_connection_and_final_options() {
    use areal_engine::model::{Model, ModelOptions};
    for (endpoint, protocol, effort, accepted) in [
        (
            "https://api.openai.com/v1/responses",
            ModelProtocol::Responses,
            "minimal",
            false,
        ),
        (
            "https://api.openai.com/v1/responses",
            ModelProtocol::Responses,
            "none",
            false,
        ),
        (
            "https://api.openai.com/v1/responses",
            ModelProtocol::Responses,
            "max",
            true,
        ),
        (
            "https://api.openai.com/v1/responses",
            ModelProtocol::Responses,
            "default",
            true,
        ),
        (
            "https://api.openai.com/v1/chat/completions",
            ModelProtocol::ChatCompletions,
            "low",
            false,
        ),
        (
            "https://custom.invalid/v1/chat/completions",
            ModelProtocol::ChatCompletions,
            "minimal",
            true,
        ),
        (
            "http://api.openai.com/v1/responses",
            ModelProtocol::Responses,
            "minimal",
            true,
        ),
        (
            "https://api.openai.com:8443/v1/responses",
            ModelProtocol::Responses,
            "minimal",
            true,
        ),
    ] {
        let model = HttpModel::with_protocol(endpoint.into(), "gpt-6.1-sol".into(), None, protocol)
            .unwrap()
            .with_options(ModelOptions {
                reasoning_effort: Some(effort.into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(model.check_work().is_ok(), accepted, "{endpoint} {effort}");
    }
    let model = HttpModel::with_protocol(
        "https://api.openai.com/v1/responses".into(),
        "gpt-6.1-sol".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    assert_eq!(
        model
            .capabilities()
            .declared
            .unwrap()
            .reasoning_effort_options
            .unwrap(),
        ["low", "medium", "high", "xhigh", "max"]
    );
    let invalid = model
        .with_options(ModelOptions {
            summary_reasoning_effort: Some("minimal".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(
        invalid
            .check_work()
            .unwrap_err()
            .to_string()
            .contains("minimal")
    );
}

#[tokio::test]
async fn service_default_is_omitted_for_every_http_protocol_and_request_purpose() {
    use areal_engine::model::{Message, Model, ModelOptions, RequestPurpose};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(body): Json<Value>| {
        let tx = tx.clone();
        async move {
            let responses = body.get("input").is_some();
            tx.send(body).unwrap();
            ([("content-type", "text/event-stream")], if responses {
                "data: {\"type\":\"response.output_text.delta\",\"item_id\":\"message\",\"output_index\":0,\"content_index\":0,\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
            } else { "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n" })
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        for effort in [None, Some("default"), Some("none"), Some("minimal")] {
            let model = HttpModel::with_protocol(endpoint.clone(), "custom".into(), None, protocol)
                .unwrap()
                .with_options(ModelOptions {
                    reasoning_effort: effort.map(String::from),
                    ..Default::default()
                })
                .unwrap();
            for purpose in [
                RequestPurpose::Solve,
                RequestPurpose::Summary,
                RequestPurpose::PromptPrediction,
                RequestPurpose::PermissionReview,
            ] {
                let events = model
                    .chat_for(vec![Message::text("user", "hello")], vec![], purpose)
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await;
                assert!(events.iter().all(Result::is_ok));
                let body = rx.recv().await.unwrap();
                let actual = match protocol {
                    ModelProtocol::ChatCompletions => &body["reasoning_effort"],
                    ModelProtocol::Responses => &body["reasoning"]["effort"],
                };
                assert_eq!(
                    *actual,
                    effort
                        .filter(|value| *value != "default")
                        .map_or(Value::Null, |value| json!(value))
                );
            }
        }
    }
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn service_tier_reaches_both_http_protocols_and_configure_overrides_inheritance() {
    use areal_engine::model::{Message, Model, ModelOptions, RequestPurpose};
    use areal_protocol::desktop::ModelParameters;
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(body): Json<Value>| {
        let tx = tx.clone();
        async move {
            let responses = body.get("input").is_some();
            tx.send(body).unwrap();
            ([("content-type", "text/event-stream")], if responses {
                "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
            } else { "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n" })
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        for (base, selected, expected) in [
            (None, None, None),
            (Some("fast"), None, Some("fast")),
            (Some("fast"), Some("default"), Some("default")),
            (Some("default"), Some("fast"), Some("fast")),
        ] {
            let model = HttpModel::with_protocol(endpoint.clone(), "custom".into(), None, protocol)
                .unwrap()
                .with_options(ModelOptions {
                    service_tier: base.map(String::from),
                    reasoning_effort: Some("low".into()),
                    ..Default::default()
                })
                .unwrap()
                .configure(&ModelParameters {
                    service_tier: selected.map(String::from),
                    ..Default::default()
                })
                .unwrap();
            for purpose in [RequestPurpose::Solve, RequestPurpose::Summary] {
                let events = model
                    .chat_for(vec![Message::text("user", "hello")], vec![], purpose)
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await;
                assert!(events.iter().all(Result::is_ok));
                let body = rx.recv().await.unwrap();
                assert_eq!(
                    body.get("service_tier"),
                    expected.map(|tier| json!(tier)).as_ref()
                );
                let effort = match protocol {
                    ModelProtocol::ChatCompletions => &body["reasoning_effort"],
                    ModelProtocol::Responses => &body["reasoning"]["effort"],
                };
                assert_eq!(effort, "low");
            }
        }
    }
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn service_tier_audit_keeps_fast_request_separate_from_actual_default() {
    use areal_engine::model::{Message, Model, ModelOptions};
    use futures_util::StreamExt;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let tx = tx.clone();
        async move {
            tx.send(request).unwrap();
            ([("content-type", "text/event-stream")], "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"service_tier\":\"default\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let audit_dir = tempfile::tempdir().unwrap();
    let model = HttpModel::with_protocol(
        endpoint,
        "gpt-6.1-terra".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap()
    .with_options(ModelOptions {
        service_tier: Some("fast".into()),
        ..Default::default()
    })
    .unwrap()
    .with_audit_directory(audit_dir.path().into());
    let events = model
        .stream(vec![Message::text("user", "hello")])
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(events.iter().all(Result::is_ok));
    let request = rx.recv().await.unwrap();
    server.abort();
    let _ = server.await;
    let audit_text = std::fs::read_to_string(audit_dir.path().join("requests.jsonl")).unwrap();
    let audit: Value = serde_json::from_str(audit_text.trim()).unwrap();
    assert_eq!(audit["usageDetails"]["serviceTier"], "default");
    assert_eq!(request["service_tier"], "fast");
    assert_eq!(audit["parameters"]["service_tier"], request["service_tier"]);
    assert_eq!(audit["outcome"], "completed");
}

#[tokio::test]
async fn service_tier_thread_configuration_merges_and_survives_reopen() {
    use areal_protocol::desktop::ModelParameters;
    let legacy: ModelParameters =
        serde_json::from_value(json!({"reasoningEffort":"high"})).unwrap();
    assert!(legacy.service_tier.is_none());
    assert!(
        serde_json::to_value(&legacy)
            .unwrap()
            .get("serviceTier")
            .is_none()
    );
    let data = tempfile::tempdir().unwrap();
    let default =
        Arc::new(HttpModel::new("http://127.0.0.1:9/".into(), "default".into(), None).unwrap());
    let engine = Engine::open(data.path(), default.clone(), Limits::default()).unwrap();
    let provider = json!({"id":"custom","revision":0,"endpoint":"http://127.0.0.1:9/","protocol":"chatCompletions","models":["opaque"],"parameters":{"serviceTier":"fast","reasoningEffort":"low"},"modelParameters":{"opaque":{"serviceTier":"default"}}});
    engine
        .upsert_provider(serde_json::from_value(provider).unwrap(), 0)
        .await
        .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    let inherited = engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"model":{"providerId":"custom","modelId":"opaque"},"parameters":{}})).unwrap()).await.unwrap();
    assert_eq!(
        inherited.parameters.service_tier.as_deref(),
        Some("default")
    );
    assert_eq!(
        inherited.parameters.reasoning_effort.as_deref(),
        Some("low")
    );
    let selected = engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":inherited.revision,"parameters":{"serviceTier":"fast","reasoningEffort":"high"}})).unwrap()).await.unwrap();
    assert_eq!(selected.parameters.service_tier.as_deref(), Some("fast"));
    assert_eq!(
        selected.parameters.reasoning_effort.as_deref(),
        Some("high")
    );
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(data.path(), default, Limits::default()).unwrap();
    let saved = engine
        .read(&thread.id, false)
        .await
        .unwrap()
        .desktop
        .unwrap()
        .configuration;
    assert_eq!(saved.parameters.service_tier.as_deref(), Some("fast"));
    assert_eq!(saved.parameters.reasoning_effort.as_deref(), Some("high"));
    engine.shutdown().await;
}

#[tokio::test]
async fn partial_responses_tool_recovery_keeps_usage_and_never_executes_partial_calls() {
    let requests = Arc::new(AtomicUsize::new(0));
    let count = requests.clone();
    let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
        let n = count.fetch_add(1, Ordering::SeqCst);
        async move {
            let frames = if n == 0 {
                let call = json!({"type":"function_call","id":"partial-item","call_id":"partial-call",
                    "name":"fs_write","arguments":"{\"path\":\"unwritten.txt\"","status":"incomplete"});
                vec![json!({"type":"response.output_item.done","item":call.clone()}),
                    json!({"type":"response.incomplete","response":{"status":"incomplete","output":[call],
                        "incomplete_details":{"reason":"max_output_tokens"},
                        "usage":{"input_tokens":10,"output_tokens":32000}}})]
            } else {
                assert_eq!(n, 1, "recovery must remain bounded");
                assert!(request.to_string().contains("smaller, complete tool calls"));
                vec![json!({"type":"response.output_text.delta","delta":"Verified completion"}),
                    json!({"type":"response.completed","response":{"status":"completed","output":[],
                        "usage":{"input_tokens":12,"output_tokens":4}}})]
            };
            ([("content-type","text/event-stream")], frames.into_iter().map(|f|format!("data: {f}\n\n")).collect::<String>())
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let directory = tempfile::tempdir().unwrap();
    let model = HttpModel::with_protocol(
        format!("http://{address}/"),
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap();
    let engine = Engine::open(
        directory.path(),
        Arc::new(SolveOnlyHttpModel(model)),
        Limits {
            max_completion_retries: 1,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine
        .create(directory.path().to_string_lossy().into())
        .await
        .unwrap();
    engine
        .start(
            &thread.id,
            vec![Input::text("Complete the requested operation")],
        )
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    let turn = done.turns.last().unwrap();
    assert_eq!(turn.status, TurnStatus::Completed);
    assert_eq!(requests.load(Ordering::SeqCst), 2);
    assert_eq!(turn.usage.as_ref().unwrap().input_tokens, 22);
    assert_eq!(turn.usage.as_ref().unwrap().output_tokens, 32004);
    assert!(
        !turn
            .items
            .iter()
            .any(|item| matches!(item, Item::DynamicToolCall { .. }))
    );
    assert!(!directory.path().join("unwritten.txt").exists());
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn unified_error_taxonomy_prioritizes_permanent_codes_recovers_bad_gateway_and_classifies_bad_sse_json()
 {
    use areal_config::NetworkRetryMode;
    use areal_engine::model::ModelOptions;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    async fn run_http_solve(
        retry_mode: NetworkRetryMode,
        handler: impl Fn(usize) -> (u16, &'static str, String) + Send + Sync + 'static,
    ) -> (usize, areal_protocol::Turn) {
        let count = Arc::new(AtomicUsize::new(0));
        let seen = count.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let seen = seen.clone();
                let mut io = BufReader::new(socket);
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    let n = io.read_line(&mut line).await.unwrap();
                    if n == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        len = v.trim().parse().unwrap();
                    }
                }
                let mut req_body = vec![0u8; len];
                io.read_exact(&mut req_body).await.unwrap();
                let attempt = seen.fetch_add(1, Ordering::SeqCst);
                let (status, content_type, body) = handler(attempt);
                let wire = format!(
                    "HTTP/1.1 {status} FIXTURE\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = io.get_mut().write_all(wire.as_bytes()).await;
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let model = HttpModel::with_protocol(
            endpoint,
            "fixture".into(),
            None,
            ModelProtocol::ChatCompletions,
        )
        .unwrap();
        let engine = Engine::open(
            dir.path(),
            Arc::new(SolveOnlyHttpModel(model)),
            Limits {
                network_retry_mode: retry_mode,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine
            .create(dir.path().to_string_lossy().into())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("probe")])
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(12), engine.wait(&thread.id))
            .await
            .expect("solve probe timed out")
            .unwrap();
        let turn = done.turns.last().unwrap().clone();
        engine.shutdown().await;
        server.abort();
        (count.load(Ordering::SeqCst), turn)
    }

    let ok_sse = || {
        "data: {\"id\":\"ok\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"recovered\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":6,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n".to_owned()
    };

    // 工具候选直到整次推理成功结束才可派发；网关拒绝和用量可落在同一事件。
    for envelope in [
        json!({"type":"error","code":"invalid_api_key"}),
        json!({"error":{"code":"invalid_api_key"}}),
    ] {
        let (requests, turn) = run_http_solve(NetworkRetryMode::Persistent, move |attempt| {
            if attempt != 0 {
                return (200, "text/event-stream", ok_sse());
            }
            let mut error = envelope.clone();
            error["usage"] = json!({"prompt_tokens":8,"completion_tokens":3});
            let tool = json!({"choices":[{"index":0,"finish_reason":"tool_calls","delta":{
                "tool_calls":[{"index":0,"id":"fc1","type":"function","function":{"name":"fs_stat","arguments":"{}"}}]}}]});
            (200, "text/event-stream", format!("data: {tool}\n\nevent: error\ndata: {error}\n\ndata: [DONE]\n\n"))
        }).await;
        assert_eq!(requests, 1);
        assert_eq!(turn.status, TurnStatus::Failed);
        let usage = turn.usage.as_ref().unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (8, 3));
        assert!(
            !turn
                .items
                .iter()
                .any(|i| matches!(i, Item::DynamicToolCall { .. }))
        );
        assert_eq!(
            turn.error.unwrap().outcome.unwrap().source,
            "provider_stream"
        );
    }

    let (requests, turn) = run_http_solve(NetworkRetryMode::Bounded, move |n| {
        if n == 0 {
            (
                503,
                "application/json",
                json!({"error":{"code":"provider_new_rejection","type":"server_error"}})
                    .to_string(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(requests, 1);
    assert_eq!(turn.status, TurnStatus::Failed);

    // 1. 正对照：HTTP 429 + insufficient_quota 保持 1 次即停。
    let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
        if attempt < 2 {
            (
                429,
                "application/json",
                json!({"error":{"code":"insufficient_quota","type":"insufficient_quota","message":"quota exhausted"}}).to_string(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 1,
        "HTTP 429 + insufficient_quota must stop at 1 request"
    );
    assert_eq!(turn.status, TurnStatus::Failed);

    // 2. 反例修复：HTTP 503 + insufficient_quota 永久错误优先于 503 状态，必须 1 次即停。
    let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
        if attempt < 2 {
            (
                503,
                "application/json",
                json!({"error":{"code":"insufficient_quota","type":"server_error","message":"hard quota exhausted behind 503"}}).to_string(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 1,
        "HTTP 503 + insufficient_quota retried ({reqs} requests) instead of stopping immediately"
    );
    assert_eq!(turn.status, TurnStatus::Failed);
    assert_eq!(
        turn.error
            .as_ref()
            .unwrap()
            .outcome
            .as_ref()
            .unwrap()
            .source,
        "provider_http"
    );

    // 3. 反例修复：HTTP 429 + invalid_api_key 必须 1 次即停。
    let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
        if attempt < 2 {
            (
                429,
                "application/json",
                json!({"error":{"code":"invalid_api_key","type":"invalid_request_error","message":"bad key"}}).to_string(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 1,
        "HTTP 429 + invalid_api_key retried ({reqs} requests) instead of stopping immediately"
    );
    assert_eq!(turn.status, TurnStatus::Failed);

    // 4. 正对照：普通 HTTP 503 仍保持暂态重试恢复。
    let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
        if attempt == 0 {
            (
                503,
                "application/json",
                json!({"error":{"type":"server_error","message":"upstream overloaded"}})
                    .to_string(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(reqs, 2, "ordinary 503 must recover on second request");
    assert_eq!(turn.status, TurnStatus::Completed);
    assert_eq!(turn.usage.as_ref().unwrap().input_tokens, 6);
    assert_eq!(turn.usage.as_ref().unwrap().output_tokens, 3);

    // 5. 反例修复：WebSocket 握手拒绝 503 + invalid_api_key（分两次写出响应头和响应体）必须 1 次即停。
    let ws_reqs = Arc::new(AtomicUsize::new(0));
    let ws_seen = ws_reqs.clone();
    let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_endpoint = format!("http://{}/", ws_listener.local_addr().unwrap());
    let ws_server = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = ws_listener.accept().await else {
                break;
            };
            let mut reader = BufReader::new(&mut socket);
            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 || line == "\r\n" {
                    break;
                }
            }
            ws_seen.fetch_add(1, Ordering::SeqCst);
            let body =
                json!({"error":{"code":"invalid_api_key","type":"server_error"}}).to_string();
            let head = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(15)).await;
            socket.write_all(body.as_bytes()).await.unwrap();
        }
    });
    let ws_dir = tempfile::tempdir().unwrap();
    let ws_model = HttpModel::with_protocol(
        ws_endpoint,
        "fixture".into(),
        None,
        ModelProtocol::Responses,
    )
    .unwrap()
    .with_options(ModelOptions {
        responses_websocket: true,
        ..Default::default()
    })
    .unwrap();
    let ws_engine = Engine::open(
        ws_dir.path(),
        Arc::new(SolveOnlyHttpModel(ws_model)),
        Limits {
            network_retry_mode: NetworkRetryMode::Bounded,
            ..Limits::default()
        },
    )
    .unwrap();
    let ws_thread = ws_engine
        .create(ws_dir.path().to_string_lossy().into())
        .await
        .unwrap();
    ws_engine
        .start(&ws_thread.id, vec![Input::text("ws-probe")])
        .await
        .unwrap();
    let ws_done = tokio::time::timeout(Duration::from_secs(10), ws_engine.wait(&ws_thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ws_done.turns.last().unwrap().status, TurnStatus::Failed);
    assert_eq!(
        ws_reqs.load(Ordering::SeqCst),
        1,
        "WebSocket 503 + invalid_api_key retried instead of stopping immediately"
    );
    ws_engine.shutdown().await;
    ws_server.abort();

    // 6. 反例修复：SSE 同时含 server_error 与 unauthorized（嵌套对象、顶层/event 头，或携带 choices:[] / usage:null 的统一块格式）均必须 1 次即停。
    for mixed_sse in [
        "data: {\"error\":{\"type\":\"server_error\",\"code\":\"unauthorized\",\"message\":\"token rejected\"}}\n\n".to_owned(),
        "event: server_error\ndata: {\"code\":\"unauthorized\",\"message\":\"token rejected\"}\n\n".to_owned(),
        "data: {\"type\":\"server_error\",\"code\":\"unauthorized\",\"message\":\"token rejected\"}\n\n".to_owned(),
        "event: error\ndata: {\"type\":\"invalid_request_error\",\"code\":\"invalid_api_key\",\"choices\":[],\"usage\":null}\n\n".to_owned(),
    ] {
        let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
            if attempt < 2 {
                (200, "text/event-stream", mixed_sse.clone())
            } else {
                (200, "text/event-stream", ok_sse())
            }
        })
        .await;
        assert_eq!(
            reqs, 1,
            "mixed server_error + unauthorized SSE retried ({reqs} requests)"
        );
        assert_eq!(turn.status, TurnStatus::Failed);
        assert_eq!(
            turn.error.as_ref().unwrap().outcome.as_ref().unwrap().source,
            "provider_stream"
        );
    }

    // 7. 反例修复：结构化暂态码 bad_gateway（含标准 W3C `event: message` 帧头）应重试并在第 2 次恢复，且累计保留已观测用量。
    let (reqs, turn) = run_http_solve(NetworkRetryMode::Bounded, move |attempt| {
        if attempt == 0 {
            (
                200,
                "text/event-stream",
                "data: {\"id\":\"u1\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":1}}\n\nevent: message\ndata: {\"error\":{\"code\":\"bad_gateway\",\"message\":\"upstream gateway reset\"}}\n\n".into(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 2,
        "structured transient bad_gateway stopped at {reqs} request instead of recovering"
    );
    assert_eq!(turn.status, TurnStatus::Completed);
    assert_eq!(turn.usage.as_ref().unwrap().input_tokens, 10);
    assert_eq!(turn.usage.as_ref().unwrap().output_tokens, 4);

    // 8. 区分完整 SSE 帧中的非法 JSON、含误导短语的自由文本错误与真正的半截断流。
    let (reqs, bad_json_turn) = run_http_solve(NetworkRetryMode::Persistent, move |attempt| {
        if attempt < 4 {
            (
                200,
                "text/event-stream",
                "data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\ndata: {malformed_json\n\n".into(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 1,
        "complete SSE frame with invalid JSON must not loop under Persistent retry"
    );
    assert_eq!(bad_json_turn.status, TurnStatus::Failed);
    assert_eq!(bad_json_turn.usage.as_ref().unwrap().input_tokens, 5);
    assert_eq!(bad_json_turn.usage.as_ref().unwrap().output_tokens, 2);
    let bad_json_outcome = bad_json_turn
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap();
    assert_eq!(
        bad_json_outcome.code, "LLM_RESPONSE_FAILED",
        "invalid SSE JSON misattributed as Core internal error: {bad_json_outcome:?}"
    );
    assert_eq!(bad_json_outcome.source, "provider_stream");

    let (reqs, phrase_turn) = run_http_solve(NetworkRetryMode::Persistent, move |attempt| {
        if attempt < 4 {
            (
                200,
                "text/event-stream",
                "data: {\"error\":{\"code\":\"permission_error\",\"message\":\"upstream stream request failed: account disabled permanently\"}}\n\n".into(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 1,
        "free-text phrase must never trigger persistent retry"
    );
    assert_eq!(phrase_turn.status, TurnStatus::Failed);

    let (reqs, cut_turn) = run_http_solve(NetworkRetryMode::Persistent, move |attempt| {
        if attempt == 0 {
            // 真正的半截断流：没有帧尾 \n\n，连接提前关闭。
            (
                200,
                "text/event-stream",
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"par".into(),
            )
        } else {
            (200, "text/event-stream", ok_sse())
        }
    })
    .await;
    assert_eq!(
        reqs, 2,
        "genuine mid-frame stream cut must recover on retry"
    );
    assert_eq!(cut_turn.status, TurnStatus::Completed);

    // 9. 摘要入口（context_compact）同样验证：bad_gateway 暂态可恢复并累计用量，503 + invalid_api_key 立即停止。
    for permanent in [false, true] {
        let summary_reqs = Arc::new(AtomicUsize::new(0));
        let seen_summary = summary_reqs.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| {
                let seen_summary = seen_summary.clone();
                async move {
                    let is_compaction_summary = body["messages"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|m| {
                            m["role"] == "system"
                                && m["content"]
                                    .to_string()
                                    .contains("dedicated checkpoint writer")
                        });
                    if !is_compaction_summary {
                        let pad = "observed result ".repeat(200);
                        let wire = format!(
                            "data: {{\"id\":\"s\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{:?}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":10,\"completion_tokens\":20}}}}\n\ndata: [DONE]\n\n",
                            pad
                        );
                        return (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            wire,
                        );
                    }
                    let attempt = seen_summary.fetch_add(1, Ordering::SeqCst);
                    if permanent {
                        return (
                            axum::http::StatusCode::SERVICE_UNAVAILABLE,
                            [("content-type", "application/json")],
                            json!({"error":{"code":"invalid_api_key","type":"server_error"}}).to_string(),
                        );
                    }
                    if attempt == 0 {
                        return (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            "data: {\"id\":\"c0\",\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":2}}\n\ndata: {\"error\":{\"code\":\"bad_gateway\"}}\n\n".into(),
                        );
                    }
                    let summary_text = "Checkpoint: preserved verified state and remaining checks.";
                    let body = format!(
                        "data: {{\"id\":\"c1\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{:?}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":9,\"completion_tokens\":5}}}}\n\ndata: [DONE]\n\n",
                        summary_text
                    );
                    (axum::http::StatusCode::OK, [("content-type", "text/event-stream")], body)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(
            HttpModel::with_protocol(
                endpoint,
                "fixture".into(),
                None,
                ModelProtocol::ChatCompletions,
            )
            .unwrap(),
        );
        let engine = Engine::open(
            dir.path(),
            model,
            Limits {
                context_compaction_enabled: true,
                context_auto_compaction: false,
                context_recent_bytes: 256,
                network_retry_mode: NetworkRetryMode::Bounded,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine
            .create(dir.path().to_string_lossy().into())
            .await
            .unwrap();
        for r in 0..2 {
            engine
                .start(
                    &thread.id,
                    vec![Input::text(format!(
                        "round-{r} {}",
                        "user context payload ".repeat(30)
                    ))],
                )
                .await
                .unwrap();
            let settled = engine.wait(&thread.id).await.unwrap();
            assert_eq!(settled.turns.last().unwrap().status, TurnStatus::Completed);
        }
        let compact_res = engine.context_compact(thread.id.clone()).await;
        if permanent {
            assert!(compact_res.is_err());
            assert_eq!(
                summary_reqs.load(Ordering::SeqCst),
                1,
                "summary 503 + invalid_api_key must stop after 1 request"
            );
        } else {
            compact_res.expect("summary bad_gateway should recover on second request");
            assert_eq!(summary_reqs.load(Ordering::SeqCst), 2);
            let after = engine.read(&thread.id, true).await.unwrap();
            let cp = after.context_checkpoint.expect("checkpoint committed");
            assert_eq!(cp.usage.input_tokens, 16);
            assert_eq!(cp.usage.output_tokens, 7);
        }
        engine.shutdown().await;
        server.abort();
    }
}

#[tokio::test]
async fn watchdog_disabled_finite_recovery_retries_transient_sse_stream_errors_without_prefix_hint()
{
    for (max_retries, permanent, expected_reqs, expected_status) in [
        (2usize, false, 3usize, TurnStatus::Completed),
        (1usize, false, 2usize, TurnStatus::Failed),
        (2usize, true, 1usize, TurnStatus::Failed),
    ] {
        let requests = Arc::new(AtomicUsize::new(0));
        let seen_inputs = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let reqs_clone = requests.clone();
        let inputs_clone = seen_inputs.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| {
                let reqs_clone = reqs_clone.clone();
                let inputs_clone = inputs_clone.clone();
                async move {
                    inputs_clone.lock().unwrap().push(body["input"].clone());
                    let attempt = reqs_clone.fetch_add(1, Ordering::SeqCst);
                    if permanent {
                        return (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"permission_error\",\"message\":\"upstream stream request failed\"}}\n\n".to_owned(),
                        );
                    }
                    if attempt == 0 {
                        return (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"code\":null,\"message\":\"upstream stream request failed\"}}\n\n".to_owned(),
                        );
                    }
                    if attempt == 1 {
                        return (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"code\":\"upstream_error\",\"message\":\"upstream stream request failed\"}}\n\n".to_owned(),
                        );
                    }
                    (
                        axum::http::StatusCode::OK,
                        [("content-type", "text/event-stream")],
                        format!(
                            "data: {}\n\ndata: {}\n\n",
                            json!({"type":"response.output_text.delta","delta":"recovered"}),
                            json!({"type":"response.completed","response":{"id":"resp_ok","status":"completed","usage":{"input_tokens":12,"output_tokens":3}}}),
                        ),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(
            HttpModel::with_protocol(endpoint, "fixture".into(), None, ModelProtocol::Responses)
                .unwrap(),
        );
        let engine = Engine::open(
            dir.path(),
            model,
            Limits {
                watchdog_disable: true,
                max_completion_retries: max_retries,
                max_empty_completion_retries: 0,
                network_retry_mode: areal_config::NetworkRetryMode::Bounded,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("Verify stream recovery")])
            .await
            .unwrap();
        let settled = engine.wait(&thread.id).await.unwrap();
        assert_eq!(settled.turns[0].status, expected_status);
        assert_eq!(requests.load(Ordering::SeqCst), expected_reqs);
        let captured = seen_inputs.lock().unwrap().clone();
        for input in &captured[1..] {
            assert_eq!(input, &captured[0]);
            assert!(!input.to_string().contains("split large writes"));
        }
        engine.shutdown().await;
        server.abort();
    }
}

#[tokio::test]
async fn chat_and_responses_propagate_hierarchical_session_affinity_and_custom_headers_safely() {
    use areal_config::NetworkRetryMode;
    use areal_engine::model::{Message, Model, ModelOptions, RequestPurpose, scope_request_owner};
    use axum::http::HeaderMap;
    use futures_util::StreamExt;

    #[derive(Clone, Debug)]
    struct Captured {
        headers: HeaderMap,
        body: Value,
    }

    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        let records: Arc<std::sync::Mutex<Vec<Captured>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = records.clone();
        let fail_first_solve = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let fail_flag = fail_first_solve.clone();
        let parent_step = Arc::new(AtomicUsize::new(0));
        let step_counter = parent_step.clone();

        let app = Router::new().route(
            "/",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let seen = seen.clone();
                let fail_flag = fail_flag.clone();
                let step_counter = step_counter.clone();
                async move {
                    seen.lock().unwrap().push(Captured {
                        headers: headers.clone(),
                        body: body.clone(),
                    });
                    let items = body[if protocol == ModelProtocol::Responses {
                        "input"
                    } else {
                        "messages"
                    }]
                    .as_array()
                    .unwrap();
                    let text_of = |v: &Value| -> String {
                        v.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| v.to_string())
                    };
                    let is_naming = items.iter().any(|m| {
                        m["role"] == "system"
                            && text_of(&m["content"])
                                .contains("Generate a concise semantic session title")
                    });
                    let is_compaction = items.iter().any(|m| {
                        m["role"] == "system"
                            && text_of(&m["content"]).contains("dedicated checkpoint writer")
                    });
                    let is_child = items.iter().any(|m| {
                        m["role"] == "user" && text_of(&m["content"]).contains("subagent-probe")
                    });

                    if !is_naming
                        && !is_compaction
                        && !is_child
                        && fail_flag.swap(false, Ordering::SeqCst)
                    {
                        return (
                            axum::http::StatusCode::SERVICE_UNAVAILABLE,
                            [
                                ("content-type", "application/json"),
                                ("x-codex-turn-state", "ignored-on-error"),
                            ],
                            json!({"error":{"code":"service_unavailable","type":"server_error"}})
                                .to_string(),
                        );
                    }

                    let mut tool: Option<(&str, Value)> = None;
                    let reply: &str;
                    if is_naming {
                        reply = "Session affinity verification";
                    } else if is_compaction {
                        reply = "Checkpoint: retained verified context and tool state.";
                    } else if is_child {
                        reply = "child completed independently";
                    } else {
                        match step_counter.fetch_add(1, Ordering::SeqCst) {
                            0 => {
                                tool = Some(("agent_spawn", json!({"prompt":"subagent-probe"})));
                                reply = "";
                            }
                            1 => {
                                let spawned = items
                                    .iter()
                                    .rev()
                                    .find(|m| {
                                        m["role"] == "tool" || m["type"] == "function_call_output"
                                    })
                                    .unwrap();
                                let raw = if protocol == ModelProtocol::Responses {
                                    spawned["output"].as_str().unwrap()
                                } else {
                                    spawned["content"].as_str().unwrap()
                                };
                                let parsed: Value = serde_json::from_str(raw).unwrap();
                                tool = Some((
                                    "agent_wait",
                                    json!({"threadId": parsed["threadId"], "timeoutMs": 5000}),
                                ));
                                reply = "";
                            }
                            _ => {
                                reply = "parent completed round";
                            }
                        }
                    }

                    let sse = if protocol == ModelProtocol::Responses {
                        if let Some((name, args)) = tool {
                            format!(
                                "data: {{\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{{\"type\":\"function_call\",\"id\":\"fc_{name}\",\"call_id\":\"call_{name}\",\"name\":{name:?},\"arguments\":{:?}}}}}\n\ndata: {{\"type\":\"response.completed\",\"response\":{{\"id\":\"resp_1\",\"status\":\"completed\",\"usage\":{{\"input_tokens\":12,\"output_tokens\":6,\"total_tokens\":18}}}}}}\n\n",
                                args.to_string()
                            )
                        } else {
                            format!(
                                "data: {{\"type\":\"response.output_text.delta\",\"delta\":{reply:?}}}\n\ndata: {{\"type\":\"response.completed\",\"response\":{{\"id\":\"resp_2\",\"status\":\"completed\",\"usage\":{{\"input_tokens\":12,\"output_tokens\":6,\"total_tokens\":18}}}}}}\n\n"
                            )
                        }
                    } else if let Some((name, args)) = tool {
                        format!(
                            "data: {{\"id\":\"c1\",\"choices\":[{{\"index\":0,\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":\"call_{name}\",\"type\":\"function\",\"function\":{{\"name\":{name:?},\"arguments\":{:?}}}}}]}},\"finish_reason\":\"tool_calls\"}}],\"usage\":{{\"prompt_tokens\":12,\"completion_tokens\":6,\"total_tokens\":18}}}}\n\ndata: [DONE]\n\n",
                            args.to_string()
                        )
                    } else {
                        format!(
                            "data: {{\"id\":\"c2\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{reply:?}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":12,\"completion_tokens\":6,\"total_tokens\":18}}}}\n\ndata: [DONE]\n\n"
                        )
                    };

                    (
                        axum::http::StatusCode::OK,
                        [
                            ("content-type", "text/event-stream"),
                            ("x-codex-turn-state", "turn-state-token"),
                        ],
                        sse,
                    )
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let audit_dir = dir.path().join("model-requests");

        // 同时注入受保护头覆盖企图与非法控制字符头，验证模型层自动清洗兜底且不破坏鉴权。
        let http_model = HttpModel::with_protocol(
            endpoint,
            "fixture".into(),
            Some("trusted-secret-key".into()),
            protocol,
        )
        .unwrap()
        .with_audit_directory(audit_dir.clone())
        .with_options(ModelOptions {
            session_id: Some("bench-task-99:a1".into()),
            session_id_header: Some("X-Custom-Affinity".into()),
            extra_headers: vec![
                ("X-Cluster".into(), "router-dp8".into()),
                ("X-Dynamic-Route".into(), "{session_id}|{purpose}".into()),
                ("Authorization".into(), "Bearer hijack-attempt".into()),
                ("Content-Type".into(), "text/plain".into()),
                ("Host".into(), "hijack.invalid".into()),
                ("Sec-WebSocket-Key".into(), "hijack".into()),
                ("X-Bad-Control".into(), "line1\r\nline2".into()),
            ],
            max_retries: 2,
            ..ModelOptions::default()
        })
        .unwrap();

        // 非法 REQUEST_OWNER 兜底验证：直接调用不会触发 reqwest builder 错误，且无会话头泄漏。
        let degraded_events: Vec<_> = scope_request_owner(
            "bad\r\nthread".into(),
            "turn-invalid".into(),
            false,
            async {
                http_model
                    .chat_for(
                        vec![Message::text("user", "direct-invalid-owner")],
                        vec![],
                        RequestPurpose::Solve,
                    )
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            },
        )
        .await;
        assert!(degraded_events.into_iter().all(|e| e.is_ok()));
        {
            let first_capture = records.lock().unwrap().remove(0);
            assert!(!first_capture.headers.contains_key("x-session-id"));
            assert!(!first_capture.headers.contains_key("session-id"));
            assert!(!first_capture.headers.contains_key("session_id"));
            assert!(!first_capture.headers.contains_key("x-dynamic-route"));
            assert_eq!(first_capture.headers["x-cluster"], "router-dp8");
            assert_eq!(
                first_capture.headers["authorization"],
                "Bearer trusted-secret-key"
            );
            assert_eq!(first_capture.headers["content-type"], "application/json");
        }
        fail_first_solve.store(true, Ordering::SeqCst);
        parent_step.store(0, Ordering::SeqCst);

        let engine = Engine::open(
            dir.path(),
            Arc::new(http_model),
            Limits {
                context_compaction_enabled: true,
                context_auto_compaction: false,
                context_recent_bytes: 128,
                network_retry_mode: NetworkRetryMode::Bounded,
                ..Limits::default()
            },
        )
        .unwrap();

        let thread = engine
            .create(dir.path().to_string_lossy().into())
            .await
            .unwrap();
        // Turn 1: 含一次 503 重试、派生子 Agent、等待子 Agent 并完成。
        engine
            .start(
                &thread.id,
                vec![Input::text(format!(
                    "turn-1 {}",
                    "context payload ".repeat(20)
                ))],
            )
            .await
            .unwrap();
        let settled_t1 = engine.wait(&thread.id).await.unwrap();
        assert_eq!(
            settled_t1.turns.last().unwrap().status,
            TurnStatus::Completed,
            "turn 1 failed: {:?}",
            settled_t1.turns.last().unwrap().error
        );

        // Resume Turn 2 并触发手动 Compact，验证跨 Turn 与压缩阶段会话标识均保持稳定。
        engine
            .start(
                &thread.id,
                vec![Input::text(format!(
                    "turn-2 {}",
                    "more context payload ".repeat(20)
                ))],
            )
            .await
            .unwrap();
        let settled_t2 = engine.wait(&thread.id).await.unwrap();
        assert_eq!(
            settled_t2.turns.last().unwrap().status,
            TurnStatus::Completed
        );
        engine.context_compact(thread.id.clone()).await.unwrap();
        engine.shutdown().await;
        server.abort();

        let captured = records.lock().unwrap().clone();
        let mut saw_parent_solve = 0usize;
        let mut saw_child_solve = 0usize;
        let mut saw_summary = 0usize;
        let mut child_thread_id: Option<String> = None;

        for entry in &captured {
            // 任何请求上鉴权与帧类型均不可被自定义头篡改，控制字符头均被剔除。
            assert_eq!(entry.headers["authorization"], "Bearer trusted-secret-key");
            assert_eq!(entry.headers["content-type"], "application/json");
            assert_eq!(entry.headers["x-cluster"], "router-dp8");
            assert!(!entry.headers.contains_key("x-bad-control"));
            assert!(!entry.headers.contains_key("sec-websocket-key"));

            if protocol == ModelProtocol::ChatCompletions {
                let obj = entry.body.as_object().unwrap();
                assert!(!obj.contains_key("session_id"));
                assert!(!obj.contains_key("thread_id"));
                assert!(!obj.contains_key("prompt_cache_key"));
                assert!(!entry.headers.contains_key("x-codex-turn-state"));
            }

            let Some(purpose) = entry
                .headers
                .get("x-areal-model-purpose")
                .and_then(|v| v.to_str().ok())
            else {
                // 无 REQUEST_OWNER 的后台会话标题请求：不带会话亲和头与依赖会话的动态模板头。
                assert!(!entry.headers.contains_key("x-session-id"));
                assert!(!entry.headers.contains_key("session-id"));
                assert!(!entry.headers.contains_key("session_id"));
                assert!(!entry.headers.contains_key("x-custom-affinity"));
                assert!(!entry.headers.contains_key("x-dynamic-route"));
                continue;
            };

            let wire_thread = entry.headers["x-areal-thread-id"].to_str().unwrap();
            assert_eq!(entry.headers["thread-id"], wire_thread);
            if wire_thread == thread.id {
                assert_eq!(entry.headers["x-session-id"], "bench-task-99:a1");
                assert_eq!(entry.headers["session-id"], "bench-task-99:a1");
                assert_eq!(entry.headers["session_id"], "bench-task-99:a1");
                assert_eq!(entry.headers["x-custom-affinity"], "bench-task-99:a1");
                assert_eq!(
                    entry.headers["x-dynamic-route"],
                    format!("bench-task-99:a1|{purpose}")
                );
                if purpose == "summary" {
                    saw_summary += 1;
                } else if purpose == "solve" {
                    saw_parent_solve += 1;
                }
            } else {
                child_thread_id = Some(wire_thread.to_owned());
                let expected = format!("bench-task-99:a1:{wire_thread}");
                assert_eq!(entry.headers["x-session-id"], expected);
                assert_eq!(entry.headers["session-id"], expected);
                assert_eq!(entry.headers["session_id"], expected);
                assert_eq!(entry.headers["x-custom-affinity"], expected);
                assert_eq!(
                    entry.headers["x-dynamic-route"],
                    format!("{expected}|{purpose}")
                );
                saw_child_solve += 1;
            }
        }

        assert!(
            saw_parent_solve >= 5,
            "expected retry + multi-step + resumed turns on parent ({saw_parent_solve})"
        );
        assert_eq!(saw_child_solve, 1);
        assert_eq!(saw_summary, 1);
        assert_ne!(child_thread_id.as_deref(), Some(thread.id.as_str()));

        // 审计日志不得泄露自定义头部明文值。
        for item in std::fs::read_dir(&audit_dir).unwrap() {
            let path = item.unwrap().path();
            if path.extension().and_then(|s| s.to_str()) == Some("json")
                || path.extension().and_then(|s| s.to_str()) == Some("jsonl")
            {
                let content = std::fs::read_to_string(&path).unwrap();
                assert!(!content.contains("router-dp8"));
                assert!(!content.contains("trusted-secret-key"));
            }
        }
    }
}

#[tokio::test]
async fn tool_images_keep_stable_http_prefix_within_epoch_dehydrate_at_compaction_and_survive_restart()
 {
    use areal_engine::{
        model::{HistoryThinking, ModelOptions},
        tools::DynamicToolHost,
    };
    use areal_protocol::{DynamicToolResponse, ToolContent, ToolDefinition};
    use async_trait::async_trait;
    use base64::Engine as _;
    use tokio_util::sync::CancellationToken;

    fn valid_png_with_tag(tag: u8, payload_len: usize) -> Vec<u8> {
        // 构造合法的 1x1 RGB PNG，并在尾部附带可识别的辅助字节供体积与存在性核验。
        let mut png = vec![
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
            0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00,
            0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
            0x0c, b'I', b'D', b'A', b'T', 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03,
            0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N',
            b'D', 0xae, 0x42, 0x60, 0x82,
        ];
        png.extend(vec![tag; payload_len]);
        png
    }

    struct PictureBookToolHost {
        stale_b64: String,
        recent_b64: String,
    }
    #[async_trait]
    impl DynamicToolHost for PictureBookToolHost {
        fn id(&self) -> &str {
            "picture-book-tools"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn call(
            &self,
            request: Value,
            _: CancellationToken,
        ) -> anyhow::Result<DynamicToolResponse> {
            let page = request["arguments"]["page"].as_str().unwrap_or("unknown");
            if page == "text-note" {
                return Ok(DynamicToolResponse {
                    raw_mcp_result: None,
                    success: true,
                    content_items: vec![ToolContent::InputText {
                        text: json!({"note": "layout margin verified ".repeat(12)}).to_string(),
                    }],
                    structured_content: None,
                });
            }
            let b64 = if page == "page-1.png" {
                self.stale_b64.clone()
            } else {
                self.recent_b64.clone()
            };
            Ok(DynamicToolResponse {
                raw_mcp_result: None,
                success: true,
                content_items: vec![
                    ToolContent::InputText {
                        text: json!({"path": format!("workspace://repo/{page}"), "dimensions": [627, 627]}).to_string(),
                    },
                    ToolContent::InlineMedia {
                        modality: Modality::Image,
                        mime_type: "image/png".into(),
                        data_base64: b64,
                    },
                ],
                structured_content: None,
            })
        }
    }

    struct SolveAndSummaryHttpModel(HttpModel);
    #[async_trait]
    impl areal_engine::model::Model for SolveAndSummaryHttpModel {
        fn name(&self) -> &str {
            self.0.name()
        }
        fn capabilities(&self) -> areal_engine::model::ModelCapabilities {
            self.0.capabilities()
        }
        fn max_request_bytes(&self) -> Option<usize> {
            self.0.max_request_bytes()
        }
        fn replay_protocol(&self) -> Option<ModelProtocol> {
            self.0.replay_protocol()
        }
        fn history_thinking(&self) -> HistoryThinking {
            self.0.history_thinking()
        }
        async fn stream(
            &self,
            messages: Vec<areal_engine::model::Message>,
        ) -> anyhow::Result<areal_engine::model::ModelStream> {
            self.0.stream(messages).await
        }
        async fn chat_with_limits(
            &self,
            messages: Vec<areal_engine::model::Message>,
            tools: Vec<Value>,
            purpose: areal_engine::model::RequestPurpose,
            limits: areal_engine::model::ToolCallLimits,
            cap: Option<u64>,
        ) -> anyhow::Result<areal_engine::model::ModelStream> {
            anyhow::ensure!(
                matches!(
                    purpose,
                    areal_engine::model::RequestPurpose::Solve
                        | areal_engine::model::RequestPurpose::Summary
                ) && !messages.first().is_some_and(|m| {
                    m.text_content()
                        .contains("Generate a concise semantic session title")
                }),
                "solve-and-summary fixture rejects auxiliary purpose {purpose:?}"
            );
            self.0
                .chat_with_limits(messages, tools, purpose, limits, cap)
                .await
        }
    }

    let stale_png = valid_png_with_tag(0x41, 1800);
    let recent_png = valid_png_with_tag(0x5a, 1200);
    let user_png = valid_png_with_tag(0x77, 512);
    let stale_b64 = base64::engine::general_purpose::STANDARD.encode(&stale_png);
    let recent_b64 = base64::engine::general_purpose::STANDARD.encode(&recent_png);
    let user_data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&user_png)
    );

    for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
        let captured = Arc::new(std::sync::Mutex::new(Vec::<(usize, String, Value)>::new()));
        let captured_clone = captured.clone();
        let step = Arc::new(AtomicUsize::new(0));
        let step_clone = step.clone();
        let app = Router::new().route(
            "/",
            post(move |bytes: axum::body::Bytes| {
                let captured_clone = captured_clone.clone();
                let step_clone = step_clone.clone();
                async move {
                    let raw = String::from_utf8(bytes.to_vec()).unwrap();
                    let body: Value = serde_json::from_str(&raw).unwrap();
                    let wire_key = if protocol == ModelProtocol::Responses {
                        "input"
                    } else {
                        "messages"
                    };
                    let items = body[wire_key].as_array().unwrap();
                    let is_summary = items.iter().any(|m| {
                        (m["role"] == "system" || m["role"] == "developer")
                            && m["content"]
                                .to_string()
                                .contains("dedicated checkpoint writer")
                    });
                    if !is_summary {
                        captured_clone
                            .lock()
                            .unwrap()
                            .push((bytes.len(), raw.clone(), body.clone()));
                    }
                    let wire = if is_summary {
                        let summary_text = "Earlier setup summarized.";
                        match protocol {
                            ModelProtocol::ChatCompletions => format!(
                                "data: {}\n\ndata: [DONE]\n\n",
                                json!({"choices":[{"index":0,"delta":{"content":summary_text},"finish_reason":"stop"}],"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}})
                            ),
                            ModelProtocol::Responses => format!(
                                "data: {}\n\ndata: {}\n\n",
                                json!({"type":"response.output_text.delta","delta":summary_text}),
                                json!({"type":"response.completed","response":{"id":"resp-summary","status":"completed","usage":{"input_tokens":40,"output_tokens":12,"total_tokens":52}}})
                            ),
                        }
                    } else {
                        let n = step_clone.fetch_add(1, Ordering::SeqCst) + 1;
                        let call_arg = match n {
                            1 => Some("text-note"),
                            3 => Some("page-1.png"),
                            4 | 5 => Some("text-note"),
                            6 => Some("page-4.png"),
                            _ => None,
                        };
                        match (protocol, call_arg) {
                            (ModelProtocol::ChatCompletions, Some(page)) => format!(
                                "data: {}\n\ndata: [DONE]\n\n",
                                json!({"id":format!("c-{n}"),"choices":[{"index":0,"delta":{"reasoning_content":format!("think-{n}"),"tool_calls":[{"index":0,"id":format!("call-{n}"),"type":"function","function":{"name":"inspect_book","arguments":json!({"page":page}).to_string()}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":50,"completion_tokens":10,"total_tokens":60}})
                            ),
                            (ModelProtocol::ChatCompletions, None) => format!(
                                "data: {}\n\ndata: [DONE]\n\n",
                                json!({"id":format!("c-{n}"),"choices":[{"index":0,"delta":{"reasoning_content":format!("think-{n}"),"content":format!("done-{n}-{}", "detail ".repeat(16))},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":10,"total_tokens":60}})
                            ),
                            (ModelProtocol::Responses, Some(page)) => {
                                let reasoning = json!({"type":"reasoning","id":format!("rs-{n}"),"summary":[],"content":[{"type":"reasoning_text","text":format!("think-{n}")}],"encrypted_content":format!("opaque-sig-{n}")});
                                let fc = json!({"type":"function_call","id":format!("fc-{n}"),"call_id":format!("call-{n}"),"name":"inspect_book","arguments":json!({"page":page}).to_string()});
                                format!(
                                    "data: {}\n\ndata: {}\n\ndata: {}\n\n",
                                    json!({"type":"response.output_item.done","output_index":0,"item":reasoning}),
                                    json!({"type":"response.output_item.done","output_index":1,"item":fc}),
                                    json!({"type":"response.completed","response":{"id":format!("resp-{n}"),"status":"completed","output":[reasoning,fc],"usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60}}})
                                )
                            }
                            (ModelProtocol::Responses, None) => {
                                let reply = format!("done-{n}-{}", "detail ".repeat(16));
                                let reasoning = json!({"type":"reasoning","id":format!("rs-{n}"),"summary":[],"content":[{"type":"reasoning_text","text":format!("think-{n}")}],"encrypted_content":format!("opaque-sig-{n}")});
                                let msg = json!({"type":"message","id":format!("msg-{n}"),"role":"assistant","status":"completed","content":[{"type":"output_text","text":reply}]});
                                format!(
                                    "data: {}\n\ndata: {}\n\ndata: {}\n\n",
                                    json!({"type":"response.output_item.done","output_index":0,"item":reasoning}),
                                    json!({"type":"response.output_text.delta","delta":reply}),
                                    json!({"type":"response.completed","response":{"id":format!("resp-{n}"),"status":"completed","output":[reasoning,msg],"usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60}}})
                                )
                            }
                        }
                    };
                    ([("content-type", "text/event-stream")], wire)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let make_model = || {
            SolveAndSummaryHttpModel(
                HttpModel::with_protocol(endpoint.clone(), "vision-fixture".into(), None, protocol)
                    .unwrap()
                    .with_options(ModelOptions {
                        context_window_tokens: Some(40_000),
                        max_output_tokens: Some(8_192),
                        history_thinking: HistoryThinking::Preserve,
                        summary_preserve_prefix: Some(false),
                        max_retries: 0,
                        ..Default::default()
                    })
                    .unwrap(),
            )
        };
        let limits = Limits {
            watchdog_disable: true,
            context_auto_compaction: false,
            ..Limits::default()
        };
        let host = Arc::new(PictureBookToolHost {
            stale_b64: stale_b64.clone(),
            recent_b64: recent_b64.clone(),
        });
        let tool_defs = vec![ToolDefinition {
            name: "inspect_book".into(),
            description: "Read picture book asset".into(),
            input_schema: json!({"type":"object","properties":{"page":{"type":"string"}},"required":["page"]}),
            output_schema: None,
        }];

        let engine = Engine::open(dir.path(), Arc::new(make_model()), limits.clone()).unwrap();
        let thread = engine
            .create_with_tools(
                dir.path().to_string_lossy().into(),
                tool_defs.clone(),
                host.clone(),
            )
            .await
            .unwrap();

        let wait_ok = |engine: &Arc<Engine>, id: &str, stage: &str| {
            let engine = engine.clone();
            let id = id.to_owned();
            let stage = stage.to_owned();
            async move {
                let done =
                    tokio::time::timeout(std::time::Duration::from_secs(5), engine.wait(&id))
                        .await
                        .unwrap_or_else(|_| panic!("timed out waiting at stage {stage}"))
                        .unwrap();
                assert_eq!(
                    done.turns.last().unwrap().status,
                    TurnStatus::Completed,
                    "failed at stage {stage}: {:?}",
                    done.turns.last().unwrap().error
                );
            }
        };

        // Turn 1：早期背景工作（约 4.5k tokens，默认 60% 自动目标 ~11.8k tokens 下将被切入摘要前缀，而 Turn 2 完整保留在后缀中）。
        engine
            .start(
                &thread.id,
                vec![Input::text(format!(
                    "Initialize book project {}",
                    "setup context ".repeat(1_600)
                ))],
            )
            .await
            .unwrap();
        wait_ok(&engine, &thread.id, &format!("{protocol:?}/turn1")).await;

        // Turn 2：带用户参考附图 + 早期工具图 page-1.png + 2 轮文本检查 + 近期工具图 page-4.png。
        engine
            .start(
                &thread.id,
                vec![
                    Input::text("Verify all pages against user style card."),
                    Input::Image {
                        url: user_data_url.clone(),
                        detail: None,
                    },
                ],
            )
            .await
            .unwrap();
        wait_ok(&engine, &thread.id, &format!("{protocol:?}/turn2")).await;

        let wire_key = if protocol == ModelProtocol::Responses {
            "input"
        } else {
            "messages"
        };
        // 核对压缩前同一周期内连续 Solve 请求（n=4..=7，此时 page-1.png 已在历史中）：
        // 每一轮发往 HTTP 线上的历史前缀必须严格不变（KV Cache 前缀 100% 稳定），且包含 stale_b64。
        {
            let logs = captured.lock().unwrap();
            assert_eq!(logs.len(), 7);
            for idx in 3..6 {
                let prev_items = logs[idx].2[wire_key].as_array().unwrap();
                let next_items = logs[idx + 1].2[wire_key].as_array().unwrap();
                assert!(
                    next_items.len() > prev_items.len(),
                    "request history must grow monotonically before compaction"
                );
                assert_eq!(
                    &next_items[..prev_items.len()],
                    &prev_items[..],
                    "pre-compaction wire prefix changed between solve requests {} and {} under {protocol:?}",
                    idx + 1,
                    idx + 2
                );
                assert!(logs[idx].1.contains(&stale_b64));
            }
            assert!(logs[6].1.contains(&stale_b64));
            assert!(logs[6].1.contains(&recent_b64));
        }
        let pre_compact_wire_bytes = captured.lock().unwrap()[6].0;

        // 执行上下文压缩：Turn 1 进入摘要，Turn 2 留在保留后缀；其中早期的 page-1.png 必须在检查点边界脱水，紧邻的 page-4.png 与用户附图保留。
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            engine.context_compact(thread.id.clone()),
        )
        .await
        .unwrap_or_else(|_| panic!("timed out compacting under {protocol:?}"))
        .unwrap();
        let compacted_state = engine.read(&thread.id, true).await.unwrap();
        let cp = compacted_state.context_checkpoint.as_ref().unwrap();
        let all_ids: Vec<_> = compacted_state
            .turns
            .iter()
            .flat_map(|t| &t.items)
            .map(|i| format!("{}:{}", i.id(), serde_json::to_value(i).unwrap()["type"]))
            .collect();
        assert_eq!(
            cp.dehydrated_tool_media.len(),
            1,
            "expected stale page-1.png in retained suffix to dehydrate at checkpoint; through={} remaining_items={all_ids:?}",
            cp.through_item_id
        );

        // Turn 3（压后第 1 轮 Solve）与 Turn 4（压后第 2 轮 Solve）：核对旧图退出 wire JSON，且新周期连续请求前缀恒定。
        for (idx, prompt) in [
            "Continue post-compaction check 1.",
            "Continue post-compaction check 2.",
        ]
        .into_iter()
        .enumerate()
        {
            engine
                .start(&thread.id, vec![Input::text(prompt)])
                .await
                .unwrap();
            wait_ok(&engine, &thread.id, &format!("{protocol:?}/post-{idx}")).await;
        }
        engine.shutdown().await;
        drop(engine);

        // 重启 Engine 并继续 Turn 5：核对重启恢复后脱水投影与重启前 100% 幂等一致，不破坏缓存前缀。
        let reopened = Engine::open(dir.path(), Arc::new(make_model()), limits).unwrap();
        reopened.bind_tool_host(&thread.id, host).await.unwrap();
        reopened
            .start(
                &thread.id,
                vec![Input::text("Continue after engine restart.")],
            )
            .await
            .unwrap();
        wait_ok(&reopened, &thread.id, &format!("{protocol:?}/reopened")).await;
        reopened.shutdown().await;
        server.abort();

        let logs = captured.lock().unwrap();
        assert_eq!(logs.len(), 10);
        for (post_idx, label) in [
            (7usize, "post-compact-1"),
            (8, "post-compact-2"),
            (9, "reopened"),
        ] {
            let (wire_bytes, ref raw, _) = logs[post_idx];
            assert!(
                !raw.contains(&stale_b64),
                "{label} ({protocol:?}): stale page-1.png base64 must be absent from HTTP wire body"
            );
            assert!(
                raw.contains("workspace://repo/page-1.png"),
                "{label} ({protocol:?}): original tool receipt metadata must remain intact"
            );
            assert!(
                raw.contains("was omitted at a context checkpoint to bound request size"),
                "{label} ({protocol:?}): dehydration notice must be present"
            );
            assert!(
                raw.contains(&recent_b64),
                "{label} ({protocol:?}): recent active page-4.png pixels must be preserved"
            );
            assert!(
                raw.contains(&user_data_url),
                "{label} ({protocol:?}): user-uploaded reference image must be preserved"
            );
            if protocol == ModelProtocol::Responses {
                assert!(
                    raw.contains("opaque-sig-3"),
                    "{label}: Responses encrypted reasoning context paired with dehydrated call must remain intact"
                );
            }
            if post_idx == 7 {
                assert!(
                    wire_bytes + 1_800 < pre_compact_wire_bytes,
                    "post-compaction HTTP body ({wire_bytes} B) should shrink materially vs pre-compaction ({pre_compact_wire_bytes} B)"
                );
            }
        }
        // 核对压后新周期连续请求（7 -> 8）与重启后请求（8 -> 9）的历史前缀逐项一致（排除最后一轮动态控制提示后）。
        for (a, b) in [(7usize, 8usize), (8usize, 9usize)] {
            let items_a = logs[a].2[wire_key].as_array().unwrap();
            let items_b = logs[b].2[wire_key].as_array().unwrap();
            // items_a 末尾是 Turn a 的 user prompt，其在 items_b 中作为已提交历史前缀原样保留。
            assert_eq!(
                &items_b[..items_a.len()],
                &items_a[..],
                "post-compaction / post-restart prefix must remain identical between requests {a} and {b} under {protocol:?}"
            );
        }
    }
}

#[tokio::test]
async fn responses_top_level_instructions_isolate_cross_sandbox_static_prefix_and_align_summary() {
    use areal_protocol::desktop::ThreadStart;

    let captured = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let captured_clone = captured.clone();
    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let captured_clone = captured_clone.clone();
            async move {
                let is_naming = body["input"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|m| {
                        m["role"] == "system"
                            && m["content"]
                                .to_string()
                                .contains("Generate a concise semantic session title")
                    });
                if !is_naming {
                    captured_clone.lock().unwrap().push(body.clone());
                }
                let text = if is_naming {
                    "Session Title".to_owned()
                } else if body["tool_choice"] == "none" {
                    "Checkpoint summary preserving all verified invariants.".to_owned()
                } else {
                    format!("verified outcome {}", "detail ".repeat(2_200))
                };
                let msg = json!({"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":text}]});
                let wire = format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type":"response.output_text.delta","delta":text}),
                    json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[msg],"usage":{"input_tokens":120,"output_tokens":32,"total_tokens":152}}}),
                );
                (
                    axum::http::StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    wire,
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/responses", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    struct DummyHost;
    #[async_trait::async_trait]
    impl areal_engine::tools::DynamicToolHost for DummyHost {
        fn id(&self) -> &str {
            "dummy"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn call(
            &self,
            _: Value,
            _: tokio_util::sync::CancellationToken,
        ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
            unreachable!()
        }
    }

    let make_engine = |dir: &std::path::Path| {
        let mut model = HttpModel::with_protocol(
            endpoint.clone(),
            "gpt-6.3-astra".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap();
        let limits = Limits {
            watchdog_disable: true,
            context_auto_compaction: true,
            context_soft_trigger_tokens: 15_000,
            context_soft_target_tokens: 12_000,
            context_output_reserve_tokens: 1_024,
            context_recent_bytes: 128,
            ..Limits::default()
        };
        model = model
            .with_options(areal_engine::model::ModelOptions {
                context_window_tokens: Some(32_000),
                max_output_tokens: Some(1_024),
                ..Default::default()
            })
            .unwrap();
        let engine = Engine::open(dir, Arc::new(model), limits).unwrap();
        engine
            .install_discovered_skill_sources(dir.to_path_buf(), Some(dir.to_path_buf()))
            .unwrap();
        engine
    };

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let engine_a = make_engine(dir_a.path());
    let engine_b = make_engine(dir_b.path());

    let start_thread = |engine: Arc<Engine>, cwd: String| async move {
        engine
            .create_configured(
                "gpt-6.3-astra".into(),
                ThreadStart {
                    first_input: None,
                    prepare_task_directory: None,
                    creation_admission: None,
                    request_id: "req".into(),
                    cwd: Some(cwd),
                    options: None,
                    admission_guard: None,
                    agent_profile: None,
                    model: None,
                    parameters: Default::default(),
                    dynamic_tools: vec![],
                },
                Arc::new(DummyHost),
            )
            .await
            .unwrap()
    };

    let thread_a = start_thread(
        engine_a.clone(),
        dir_a.path().to_string_lossy().into_owned(),
    )
    .await;
    let thread_b = start_thread(
        engine_b.clone(),
        dir_b.path().to_string_lossy().into_owned(),
    )
    .await;

    engine_a
        .start(
            &thread_a.id,
            vec![Input::text(format!(
                "Task A round 1 {}",
                "context ".repeat(900)
            ))],
        )
        .await
        .unwrap();
    assert_eq!(
        engine_a.wait(&thread_a.id).await.unwrap().turns[0].status,
        TurnStatus::Completed
    );
    engine_b
        .start(&thread_b.id, vec![Input::text("Task B round 1")])
        .await
        .unwrap();
    assert_eq!(
        engine_b.wait(&thread_b.id).await.unwrap().turns[0].status,
        TurnStatus::Completed
    );

    // 再在 thread_a 上跑第二轮并触发在线软压缩，验证 Summary 请求同样复用相同的顶层 instructions 与 input 前缀。
    engine_a
        .start(&thread_a.id, vec![Input::text("Task A round 2")])
        .await
        .unwrap();
    let finished_a2 = engine_a.wait(&thread_a.id).await.unwrap();
    let last_turn = finished_a2.turns.last().unwrap();
    assert_eq!(
        last_turn.status,
        TurnStatus::Completed,
        "{:?}",
        last_turn.error
    );

    engine_a.shutdown().await;
    engine_b.shutdown().await;
    server.abort();

    let seen = captured.lock().unwrap();
    assert!(
        seen.len() >= 4,
        "expected Solve A1, Solve B1, Summary A, Solve A2; got {}",
        seen.len()
    );
    let req_a1 = &seen[0];
    let req_b1 = &seen[1];
    let summary_req = seen
        .iter()
        .find(|r| r["tool_choice"] == "none")
        .expect("soft compaction must issue a prefix-aligned Summary request");

    let inst_a = req_a1["instructions"]
        .as_str()
        .expect("Responses Solve request must populate top-level instructions");
    let inst_b = req_b1["instructions"]
        .as_str()
        .expect("Responses Solve request must populate top-level instructions");
    assert!(
        inst_a.len() > 2_000,
        "top-level static instructions should carry Core rules (got {} bytes)",
        inst_a.len()
    );
    assert_eq!(
        inst_a, inst_b,
        "cross-sandbox Responses requests must emit byte-identical top-level instructions"
    );
    assert!(!inst_a.contains("Execution settings supplied by Core:"));
    assert!(!inst_a.contains("Standalone Skill installation roots:"));
    assert!(!inst_a.contains(&thread_a.id));
    assert!(!inst_a.contains(&dir_a.path().to_string_lossy().into_owned()));
    assert_eq!(
        summary_req["instructions"].as_str(),
        Some(inst_a),
        "prefix-aligned Summary request must reuse exact top-level instructions"
    );
    assert_eq!(summary_req["tools"], req_a1["tools"]);
    assert_eq!(
        summary_req["input"].as_array().unwrap().last().unwrap()["role"],
        "developer"
    );
    assert_eq!(req_a1["tools"], req_b1["tools"]);

    let sys_a = req_a1["input"][0]["content"][0]["text"].as_str().unwrap();
    let sys_b = req_b1["input"][0]["content"][0]["text"].as_str().unwrap();
    assert_eq!(req_a1["input"][0]["role"], "system");
    assert!(sys_a.contains("Standalone Skill installation roots:"));
    assert!(sys_a.contains("Execution settings supplied by Core:"));
    assert!(sys_b.contains("Execution settings supplied by Core:"));
    assert_ne!(
        sys_a, sys_b,
        "dynamic sandbox settings stay isolated in input[0]"
    );
}

#[tokio::test]
async fn stale_tool_media_watermark_auto_compacts_without_waiting_for_token_window_overflow() {
    use areal_protocol::{DynamicToolResponse, Modality, ToolContent, ToolDefinition};
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    fn valid_png_with_tag(tag: u8, payload_len: usize) -> Vec<u8> {
        let mut png = vec![
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, b'I', b'D', b'A', b'T', 0x08,
            0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
            0xb0, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82,
        ];
        png.extend(vec![tag; payload_len]);
        png
    }

    struct MultiScreenshotHost {
        payload_lens: Vec<usize>,
    }
    #[async_trait::async_trait]
    impl areal_engine::tools::DynamicToolHost for MultiScreenshotHost {
        fn id(&self) -> &str {
            "multi-screenshot"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn call(
            &self,
            request: Value,
            _: tokio_util::sync::CancellationToken,
        ) -> anyhow::Result<DynamicToolResponse> {
            let idx = request["arguments"]["index"].as_u64().unwrap() as usize;
            let png = valid_png_with_tag(b'A' + (idx as u8), self.payload_lens[idx - 1]);
            Ok(DynamicToolResponse {
                raw_mcp_result: None,
                success: true,
                content_items: vec![
                    ToolContent::InputText {
                        text:
                            json!({"path":format!("workspace://repo/shot-{idx}.png"),"index":idx})
                                .to_string(),
                    },
                    ToolContent::InlineMedia {
                        modality: Modality::Image,
                        mime_type: "image/png".into(),
                        data_base64: STANDARD.encode(&png),
                    },
                ],
                structured_content: None,
            })
        }
    }

    async fn run_vision_loop(
        payload_lens: &[usize],
    ) -> (areal_protocol::Thread, usize, Vec<axum::body::Bytes>) {
        let shot_rounds = payload_lens.len();
        let solve_bodies = Arc::new(std::sync::Mutex::new(Vec::<axum::body::Bytes>::new()));
        let summary_count = Arc::new(AtomicUsize::new(0));
        let solve_clone = solve_bodies.clone();
        let summary_clone = summary_count.clone();
        let step = Arc::new(AtomicUsize::new(0));
        let step_clone = step.clone();

        let app = Router::new()
            .route(
                "/v1/responses",
                post(move |body: axum::body::Bytes| {
                    let solve_clone = solve_clone.clone();
                    let summary_clone = summary_clone.clone();
                    let step_clone = step_clone.clone();
                    async move {
                        // 保留原始请求用于线协议断言，计时窗口内不再复制多轮完整的 base64 前缀。
                        let parsed: Value = serde_json::from_slice(&body).unwrap();
                        let is_naming =
                            parsed["input"].as_array().into_iter().flatten().any(|m| {
                                m["role"] == "system"
                                    && m["content"]
                                        .to_string()
                                        .contains("Generate a concise semantic session title")
                            });
                        let is_summary = parsed["tool_choice"] == "none"
                            && parsed["input"].as_array().into_iter().flatten().any(|m| {
                                (m["role"] == "developer" || m["role"] == "system")
                                    && m["content"]
                                        .to_string()
                                        .contains("dedicated checkpoint writer")
                            });
                        if is_naming {
                            let wire = format!(
                                "data: {}\n\ndata: {}\n\n",
                                json!({"type":"response.output_text.delta","delta":"Vision Title"}),
                                json!({"type":"response.completed","response":{"id":"resp_name","status":"completed","usage":{"input_tokens":20,"output_tokens":4,"total_tokens":24}}}),
                            );
                            return (
                                axum::http::StatusCode::OK,
                                [("content-type", "text/event-stream")],
                                wire,
                            );
                        }
                        let wire = if is_summary {
                            summary_clone.fetch_add(1, Ordering::SeqCst);
                            let text =
                                "Earlier layout screenshots verified; continue final checks.";
                            format!(
                                "data: {}\n\ndata: {}\n\n",
                                json!({"type":"response.output_text.delta","delta":text}),
                                json!({"type":"response.completed","response":{"id":"resp_sum","status":"completed","usage":{"input_tokens":80,"output_tokens":16,"total_tokens":96}}}),
                            )
                        } else {
                            solve_clone.lock().unwrap().push(body);
                            let round = step_clone.fetch_add(1, Ordering::SeqCst) + 1;
                            if round <= shot_rounds {
                                let args = json!({"index":round}).to_string();
                                let call_id = format!("call_shot_{round}");
                                let note = format!("Checking screenshot {round}");
                                let msg = json!({"id":format!("msg_{round}"),"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":note}]});
                                let fc = json!({"id":format!("fc_{round}"),"type":"function_call","call_id":call_id,"name":"capture_shot","arguments":args});
                                format!(
                                    "data: {}\n\ndata: {}\n\ndata: {}\n\n",
                                    json!({"type":"response.output_text.delta","delta":note}),
                                    json!({"type":"response.output_item.done","output_index":1,"item":fc}),
                                    json!({"type":"response.completed","response":{"id":format!("resp_{round}"),"status":"completed","output":[msg,fc],"usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}),
                                )
                            } else {
                                let done = "All layout screenshots verified.";
                                let msg = json!({"id":"msg_done","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":done}]});
                                format!(
                                    "data: {}\n\ndata: {}\n\n",
                                    json!({"type":"response.output_text.delta","delta":done}),
                                    json!({"type":"response.completed","response":{"id":"resp_done","status":"completed","output":[msg],"usage":{"input_tokens":100,"output_tokens":12,"total_tokens":112}}}),
                                )
                            }
                        };
                        (
                            axum::http::StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            wire,
                        )
                    }
                }),
            )
            .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/responses", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let model = HttpModel::with_protocol(
            endpoint,
            "vision-fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(areal_engine::model::ModelOptions {
            context_window_tokens: Some(256_000),
            ..Default::default()
        })
        .unwrap();
        let engine = Engine::open(
            dir.path(),
            Arc::new(model),
            Limits {
                watchdog_disable: true,
                context_auto_compaction: true,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine
            .create_with_tools(
                dir.path().to_string_lossy().into(),
                vec![ToolDefinition {
                    name: "capture_shot".into(),
                    description: "Inspect rendered screenshot".into(),
                    input_schema: json!({"type":"object","properties":{"index":{"type":"integer"}},"required":["index"]}),
                    output_schema: None,
                }],
                Arc::new(MultiScreenshotHost { payload_lens: payload_lens.to_vec() }),
            )
            .await
            .unwrap();

        engine
            .start(
                &thread.id,
                vec![Input::text("Iteratively verify layout screenshots.")],
            )
            .await
            .unwrap();
        let finished =
            tokio::time::timeout(std::time::Duration::from_secs(15), engine.wait(&thread.id))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            finished.turns[0].status,
            TurnStatus::Completed,
            "{:?}",
            finished.turns[0].error
        );
        engine.shutdown().await;
        server.abort();
        let solves = std::mem::take(&mut *solve_bodies.lock().unwrap());
        (finished, summary_count.load(Ordering::SeqCst), solves)
    }

    // 1. 低水位多图回归保护：9 张小图（6 张陈旧图、远低于 24 张与 8 MiB 水位）严禁提前触发压缩风暴，且每轮请求严格追加前缀以保持 KV Cache 命中。
    let (low_finished, low_summaries, low_solves) = run_vision_loop(&[2048; 9]).await;
    assert_eq!(
        low_summaries, 0,
        "small screenshot batches below media watermarks must not thrash compaction"
    );
    assert!(low_finished.context_checkpoint.is_none());
    assert_eq!(low_solves.len(), 10);
    let parsed_low: Vec<Value> = low_solves
        .iter()
        .map(|raw| serde_json::from_slice(raw).unwrap())
        .collect();
    for pair in parsed_low.windows(2) {
        assert_eq!(pair[0]["instructions"], pair[1]["instructions"]);
        assert_eq!(pair[0]["tools"], pair[1]["tools"]);
        let prev_in = pair[0]["input"].as_array().unwrap();
        let next_in = pair[1]["input"].as_array().unwrap();
        assert!(next_in.len() > prev_in.len());
        assert_eq!(
            &next_in[..prev_in.len()],
            prev_in.as_slice(),
            "ordinary multi-image rounds must keep byte-identical append-only KV-cache prefix"
        );
    }

    // 前 5 张合计 6.25 MiB，编码后约 8.33 MiB，单张均低于 8 MiB 水位。
    // 把大图放在第 5 轮，避免每轮全量重发多张大图，仍在第 7 轮后触发压缩。
    let mut hi_payloads = [128 * 1024; 8];
    hi_payloads[4] = 5_888 * 1024;
    let (finished, summaries, solves) = run_vision_loop(&hi_payloads).await;
    let checkpoint = finished
        .context_checkpoint
        .as_ref()
        .expect("stale tool media byte watermark must create a checkpoint automatically");
    assert!(
        checkpoint.dehydrated_tool_media.len() >= 5,
        "expected stale tool images in retained suffix to dehydrate, got {:?}",
        checkpoint.dehydrated_tool_media
    );
    assert_eq!(
        summaries, 1,
        "8 screenshots should trigger exactly 1 media-watermark compaction"
    );

    assert_eq!(solves.len(), 9);
    let marker_b64 =
        |idx: usize| STANDARD.encode(valid_png_with_tag(b'A' + (idx as u8), hi_payloads[idx - 1]));
    // 大图只随第 6、7 次求解发送。逐轮核对，避免夹具再次在等待窗口内反复传输大前缀。
    assert_eq!(
        solves
            .iter()
            .enumerate()
            .filter_map(|(i, body)| (body.len() >= 8 * 1024 * 1024).then_some(i + 1))
            .collect::<Vec<_>>(),
        [6, 7]
    );
    assert!(
        solves.iter().map(|body| body.len()).sum::<usize>() < 3 * solves[6].len(),
        "the entire loop must cost less than three full pre-compaction requests"
    );
    let before_compaction = std::str::from_utf8(&solves[6]).unwrap();
    let final_wire = std::str::from_utf8(solves.last().unwrap()).unwrap();
    for stale_idx in 1..=5 {
        let marker = marker_b64(stale_idx);
        assert!(
            before_compaction.contains(&marker),
            "screenshot {stale_idx} must be present before compaction"
        );
        assert!(
            !final_wire.contains(&marker),
            "stale screenshot {stale_idx} base64 must be dehydrated from final Solve wire body"
        );
    }
    assert!(
        final_wire.contains(&marker_b64(8)),
        "unobserved trailing screenshot 8 must remain materialized in final Solve wire body"
    );
}
