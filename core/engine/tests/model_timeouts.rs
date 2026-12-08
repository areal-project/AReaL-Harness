use areal_engine::{Engine, Limits, model::HttpModel};
use areal_protocol::{Input, Thread, TurnStatus};
use axum::{
    Router,
    response::sse::{Event, Sse},
    routing::post,
};
use futures_util::{StreamExt, stream};
use serde_json::json;
use std::{convert::Infallible, sync::Arc, time::Duration};

#[derive(Clone, Copy)]
enum DelayedPhase {
    Headers,
    FirstBody,
    AfterActivity,
    HeadersAndFirstBody,
}

async fn delayed_response(phase: DelayedPhase) -> Thread {
    let app = Router::new().route(
        "/",
        post(move || async move {
            if matches!(
                phase,
                DelayedPhase::Headers | DelayedPhase::HeadersAndFirstBody
            ) {
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            Sse::new(stream::iter(0..3).then(move |index| async move {
                if matches!(
                    (phase, index),
                    (
                        DelayedPhase::FirstBody | DelayedPhase::HeadersAndFirstBody,
                        0
                    ) | (DelayedPhase::AfterActivity, 1)
                ) {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
                let data = if index == 0 {
                    json!({"choices":[{"index":0,"delta":{"content":"Verified result"}}]})
                        .to_string()
                } else if index == 1 {
                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}).to_string()
                } else {
                    "[DONE]".to_owned()
                };
                Ok::<_, Infallible>(Event::default().data(data))
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(HttpModel::new(endpoint, "fixture".into(), None).unwrap()),
        Limits {
            model_request_timeout: Duration::from_secs(5),
            stream_idle_timeout: Duration::from_secs(1),
            watchdog_disable: true,
            max_completion_retries: 0,
            max_empty_completion_retries: 0,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("Verify the delayed response")])
        .await
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
    result
}

#[tokio::test]
async fn delayed_response_headers_do_not_use_stream_idle_timeout() {
    let result = delayed_response(DelayedPhase::Headers).await;
    assert_eq!(
        result.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        result.turns[0].error
    );
}

#[tokio::test]
async fn delayed_first_response_body_does_not_use_stream_idle_timeout() {
    let result = delayed_response(DelayedPhase::FirstBody).await;
    assert_eq!(
        result.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        result.turns[0].error
    );
}

#[tokio::test]
async fn response_activity_starts_the_stream_idle_timeout() {
    let result = delayed_response(DelayedPhase::AfterActivity).await;
    assert_eq!(result.turns[0].status, TurnStatus::Failed);
    assert!(
        result.turns[0]
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("model stream idle timeout")
    );
}

#[tokio::test]
async fn first_response_deadline_includes_headers_and_first_body() {
    let result = delayed_response(DelayedPhase::HeadersAndFirstBody).await;
    assert_eq!(result.turns[0].status, TurnStatus::Failed);
    assert!(
        result.turns[0]
            .error
            .as_ref()
            .unwrap()
            .message
            .contains("model request idle timeout")
    );
}

#[tokio::test]
async fn empty_initial_metadata_frame_does_not_collapse_silent_reasoning_to_stream_idle_timeout() {
    for include_zero_usage in [false, true] {
        let app = Router::new().route(
            "/",
            post(move || async move {
                Sse::new(stream::iter(0..3).then(move |index| async move {
                    if index == 1 {
                        tokio::time::sleep(Duration::from_secs(2) + Duration::from_millis(200))
                            .await;
                    }
                    let data = match index {
                        0 => {
                            let mut frame = json!({"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]});
                            if include_zero_usage {
                                frame["usage"] = json!({"prompt_tokens":0,"completion_tokens":0,"total_tokens":0});
                            }
                            frame.to_string()
                        }
                        1 => json!({"choices":[{"index":0,"delta":{"content":"Solved after silent thinking"},"finish_reason":"stop"}]})
                            .to_string(),
                        _ => "[DONE]".to_owned(),
                    };
                    Ok::<_, Infallible>(Event::default().data(data))
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(HttpModel::new(endpoint, "fixture".into(), None).unwrap()),
            Limits {
                model_request_timeout: Duration::from_secs(5),
                stream_idle_timeout: Duration::from_secs(1),
                watchdog_disable: true,
                max_completion_retries: 0,
                max_empty_completion_retries: 0,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        engine
            .start(
                &thread.id,
                vec![Input::text("Reason silently before first token")],
            )
            .await
            .unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            result.turns[0].status,
            TurnStatus::Completed,
            "include_zero_usage={include_zero_usage}: {:?}",
            result.turns[0].error
        );
        engine.shutdown().await;
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn streaming_tool_argument_fragments_count_as_progress_without_early_execution_and_stall_times_out()
 {
    use areal_engine::tools::DynamicToolHost;
    use areal_protocol::{DynamicToolResponse, ToolDefinition};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio_util::sync::CancellationToken;

    struct ProbeHost {
        stream_done: Arc<AtomicBool>,
        early_execution: AtomicBool,
        calls: AtomicUsize,
    }
    #[async_trait::async_trait]
    impl DynamicToolHost for ProbeHost {
        fn id(&self) -> &str {
            "probe-host"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn call(
            &self,
            _request: serde_json::Value,
            _cancel: CancellationToken,
        ) -> anyhow::Result<DynamicToolResponse> {
            if !self.stream_done.load(Ordering::SeqCst) {
                self.early_execution.store(true, Ordering::SeqCst);
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(DynamicToolResponse {
                raw_mcp_result: None,
                success: true,
                content_items: vec![],
                structured_content: Some(json!({"ok":true})),
            })
        }
    }

    for stall in [false, true] {
        let stream_done = Arc::new(AtomicBool::new(false));
        let done_flag = stream_done.clone();
        let round = Arc::new(AtomicUsize::new(0));
        let round_counter = round.clone();
        let app = Router::new().route(
            "/",
            post(move || {
                let done_flag = done_flag.clone();
                let current_round = round_counter.fetch_add(1, Ordering::SeqCst);
                async move {
                    if current_round > 0 {
                        let events = vec![
                            Ok::<_, Infallible>(Event::default().data(
                                json!({"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]})
                                    .to_string(),
                            )),
                            Ok::<_, Infallible>(Event::default().data("[DONE]")),
                        ];
                        return Sse::new(stream::iter(events).boxed());
                    }
                    let arg_text = "{\"payload\":\"abcdefghij\"}";
                    let chunks: Vec<String> = arg_text
                        .as_bytes()
                        .chunks(3)
                        .map(|b| std::str::from_utf8(b).unwrap().to_owned())
                        .collect();
                    let total = chunks.len();
                    let s = stream::iter(0..=total + 1).then(move |idx| {
                        let chunks = chunks.clone();
                        let done_flag = done_flag.clone();
                        async move {
                            if idx < total {
                                tokio::time::sleep(Duration::from_millis(240)).await;
                                if stall && idx == 3 {
                                    tokio::time::sleep(Duration::from_millis(1200)).await;
                                }
                                let call_delta = if idx == 0 {
                                    json!({"index":0,"id":"call_stream_1","type":"function","function":{"name":"probe_tool","arguments":chunks[idx]}})
                                } else {
                                    json!({"index":0,"function":{"arguments":chunks[idx]}})
                                };
                                Ok::<_, Infallible>(Event::default().data(
                                    json!({"choices":[{"index":0,"delta":{"tool_calls":[call_delta]}}]}).to_string(),
                                ))
                            } else if idx == total {
                                done_flag.store(true, Ordering::SeqCst);
                                Ok::<_, Infallible>(Event::default().data(
                                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                                ))
                            } else {
                                Ok::<_, Infallible>(Event::default().data("[DONE]"))
                            }
                        }
                    });
                    Sse::new(s.boxed())
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(HttpModel::new(endpoint, "fixture".into(), None).unwrap()),
            Limits {
                model_request_timeout: Duration::from_secs(2),
                stream_idle_timeout: Duration::from_secs(1),
                watchdog_disable: true,
                max_completion_retries: 0,
                max_empty_completion_retries: 0,
                ..Limits::default()
            },
        )
        .unwrap();
        let host = Arc::new(ProbeHost {
            stream_done,
            early_execution: AtomicBool::new(false),
            calls: AtomicUsize::new(0),
        });
        let thread = engine
            .create_with_tools(
                "/workspace".into(),
                vec![ToolDefinition {
                    name: "probe_tool".into(),
                    description: "probe".into(),
                    input_schema: json!({"type":"object"}),
                    output_schema: None,
                }],
                host.clone(),
            )
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("Run probe")])
            .await
            .unwrap();
        let finished = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert!(!host.early_execution.load(Ordering::SeqCst));
        if stall {
            assert_eq!(finished.turns[0].status, TurnStatus::Failed);
            assert_eq!(host.calls.load(Ordering::SeqCst), 0);
            assert!(
                finished.turns[0]
                    .error
                    .as_ref()
                    .unwrap()
                    .message
                    .contains("model stream idle timeout"),
                "{:?}",
                finished.turns[0].error
            );
        } else {
            assert_eq!(
                finished.turns[0].status,
                TurnStatus::Completed,
                "{:?}",
                finished.turns[0].error
            );
            assert_eq!(host.calls.load(Ordering::SeqCst), 1);
        }
        engine.shutdown().await;
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn empty_responses_reasoning_keeps_first_deadline_while_opaque_content_starts_idle() {
    use areal_engine::model::ModelProtocol;
    for opaque in [false, true] {
        let route = post(move || async move {
            let mut reasoning = json!({"type": "reasoning", "id": "rs_1", "summary": []});
            if opaque {
                reasoning["encrypted_content"] = json!("opaque-fixture");
            }
            let early =
                json!({"type": "response.output_item.done", "output_index": 0, "item": reasoning});
            let message = json!({
                "type": "message", "id": "msg_1", "status": "completed", "role": "assistant",
                "content": [{"type": "output_text", "text": "ok"}]
            });
            let final_event = json!({
                "type": "response.completed",
                "response": {"id": "resp_1", "status": "completed", "output": [reasoning, message]}
            });
            let frames = stream::iter([early, final_event].into_iter().enumerate());
            Sse::new(frames.then(|(index, event)| async move {
                if index == 1 {
                    tokio::time::sleep(Duration::from_millis(450)).await;
                }
                Ok::<_, Infallible>(Event::default().data(event.to_string()))
            }))
        });
        let app = Router::new().route("/", route);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model = HttpModel::with_protocol(
            format!("http://{}/", listener.local_addr().unwrap()),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(model),
            Limits {
                model_request_timeout: Duration::from_secs(3),
                stream_idle_timeout: Duration::from_millis(150),
                watchdog_disable: true,
                max_empty_completion_retries: 0,
                max_completion_retries: 0,
                ..Default::default()
            },
        )
        .unwrap();
        let thread = engine
            .create(data.path().to_string_lossy().into_owned())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("answer")])
            .await
            .unwrap();
        let settled = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let turn = &settled.turns[0];
        if opaque {
            assert_eq!(turn.status, TurnStatus::Failed);
            assert!(
                turn.error
                    .as_ref()
                    .unwrap()
                    .message
                    .contains("model stream idle timeout")
            );
        } else {
            assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
        }
        engine.shutdown().await;
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn confirmed_http_rejection_can_read_its_body_while_another_turn_uses_the_only_slot() {
    use axum::{
        Json,
        body::{Body, Bytes},
        response::Response,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::{Notify, watch};
    let awaiting_body = Arc::new(Notify::new());
    let slow_count = Arc::new(AtomicUsize::new(0));
    let (fast_received, _) = watch::channel(false);
    let route = post({
        let awaiting_body = awaiting_body.clone();
        let slow_count = slow_count.clone();
        move |Json(body): Json<serde_json::Value>| {
            let awaiting_body = awaiting_body.clone();
            let slow_count = slow_count.clone();
            let fast_received = fast_received.clone();
            async move {
                let wire = body.to_string();
                if wire.contains("slow-rejection-fixture") {
                    slow_count.fetch_add(1, Ordering::SeqCst);
                    let mut ready = fast_received.subscribe();
                    let body = Body::from_stream(stream::once(async move {
                        awaiting_body.notify_one();
                        // 另一 Turn 实际上网才交付硬配额；退避或重发不能代替提前归还许可。
                        ready.wait_for(|received| *received).await.unwrap();
                        Ok::<_, Infallible>(Bytes::from_static(
                            br#"{"error":{"code":"insufficient_quota"}}"#,
                        ))
                    }));
                    Response::builder().status(429).body(body).unwrap()
                } else {
                    if wire.contains("healthy-admission-fixture") {
                        fast_received.send_replace(true);
                    }
                    let reply = json!({"choices": [{"index": 0, "delta": {"content": "ok"}, "finish_reason": "stop"}]});
                    Response::builder()
                        .header("content-type", "text/event-stream")
                        .body(Body::from(format!("data: {reply}\n\ndata: [DONE]\n\n")))
                        .unwrap()
                }
            }
        }
    });
    let app = Router::new().route("/", route);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(HttpModel::new(endpoint, "fixture".into(), None).unwrap()),
        Limits {
            model_concurrency: 1,
            watchdog_disable: true,
            max_completion_retries: 0,
            max_empty_completion_retries: 0,
            ..Default::default()
        },
    )
    .unwrap();
    let slow = engine
        .create(data.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    let fast = engine
        .create(data.path().to_string_lossy().into_owned())
        .await
        .unwrap();
    engine
        .start(&slow.id, vec![Input::text("slow-rejection-fixture")])
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), awaiting_body.notified())
        .await
        .unwrap();
    engine
        .start(&fast.id, vec![Input::text("healthy-admission-fixture")])
        .await
        .unwrap();
    let (slow, fast) = tokio::time::timeout(Duration::from_secs(8), async {
        tokio::join!(engine.wait(&slow.id), engine.wait(&fast.id))
    })
    .await
    .unwrap();
    assert_eq!(fast.unwrap().turns[0].status, TurnStatus::Completed);
    let error = slow.unwrap().turns[0]
        .error
        .clone()
        .unwrap()
        .outcome
        .unwrap();
    assert_eq!(error.details.unwrap()["code"], "insufficient_quota");
    assert_eq!(slow_count.load(Ordering::SeqCst), 1);
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn high_effort_reasoning_expands_default_pre_progress_timeout_unless_explicitly_overridden() {
    use areal_engine::{
        effective_model_request_timeout,
        model::{ModelOptions, ModelProtocol, RequestPurpose},
    };

    let build_model = |effort: Option<&str>, summary_effort: Option<&str>| {
        HttpModel::with_protocol(
            "http://127.0.0.1:9/".into(),
            "gpt-6-astra".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            reasoning_effort: effort.map(str::to_owned),
            summary_reasoning_effort: summary_effort.map(str::to_owned),
            ..ModelOptions::default()
        })
        .unwrap()
    };

    let default_limits = Limits::default();
    for (effort, expected_secs) in [
        (None, 300),
        (Some("low"), 300),
        (Some("medium"), 300),
        (Some("high"), 900),
        (Some("xhigh"), 1200),
        (Some("max"), 1200),
    ] {
        let model = build_model(effort, None);
        assert_eq!(
            effective_model_request_timeout(&default_limits, &model, RequestPurpose::Solve),
            Duration::from_secs(expected_secs),
            "solve effort={effort:?}"
        );
        // Summary unset auto-lowers to low, so default Summary request timeout remains 300s.
        assert_eq!(
            effective_model_request_timeout(&default_limits, &model, RequestPurpose::Summary),
            Duration::from_secs(300),
            "summary unset effort={effort:?}"
        );
    }

    let explicit_high_summary = build_model(Some("max"), Some("high"));
    assert_eq!(
        effective_model_request_timeout(
            &default_limits,
            &explicit_high_summary,
            RequestPurpose::Summary
        ),
        Duration::from_secs(900)
    );

    // Explicit user configuration of 300s (or custom test values) must never be overridden.
    let explicit_300 = Limits {
        model_request_timeout: Duration::from_secs(300),
        model_request_timeout_explicit: true,
        ..Limits::default()
    };
    let max_model = build_model(Some("max"), None);
    assert_eq!(
        effective_model_request_timeout(&explicit_300, &max_model, RequestPurpose::Solve),
        Duration::from_secs(300)
    );
    let custom_short = Limits {
        model_request_timeout: Duration::from_secs(5),
        ..Limits::default()
    };
    assert_eq!(
        effective_model_request_timeout(&custom_short, &max_model, RequestPurpose::Solve),
        Duration::from_secs(5)
    );
}
