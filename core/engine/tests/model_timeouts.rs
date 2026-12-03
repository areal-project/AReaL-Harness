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
