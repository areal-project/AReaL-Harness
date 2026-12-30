use areal_engine::{
    Engine, Limits,
    model::{HttpModel, Message, Model, ModelEvent, ModelProtocol, RequestPurpose, ToolCallLimits},
    tools::DynamicToolHost,
    workgroup::native::SharedModel,
};
use areal_protocol::{DynamicToolResponse, Input, Item, ToolDefinition, TurnStatus};
use async_trait::async_trait;
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::DefaultBodyLimit,
    routing::post,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[path = "support/history_store.rs"]
mod history_store;

fn frame(value: Value) -> String {
    format!("data: {value}\n\n")
}
fn usage() -> Value {
    json!({"prompt_tokens":7,"completion_tokens":3})
}
fn finished() -> String {
    frame(
        json!({"choices":[{"index":0,"delta":{"content":"verified"},"finish_reason":"stop"}],"usage":usage()}),
    )
}

#[tokio::test]
async fn context_overflow_compacts_once_before_retrying_without_tool_effects() {
    fn text_body(text: &str, responses: bool) -> String {
        if responses {
            frame(json!({"type":"response.output_text.delta","delta":text}))
                + &frame(
                    json!({"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":7,"output_tokens":3}}}),
                )
        } else {
            frame(
                json!({"choices":[{"index":0,"delta":{"content":text},"finish_reason":"stop"}],"usage":usage()}),
            )
        }
    }
    for responses in [false, true] {
        for recover in [false, true] {
            let overflow = frame(
                json!({"type":"error","error":{"code":"context_length_exceeded","type":"invalid_request_error"}}),
            );
            let fixture = Fixture::start(
                vec![
                    text_body(&"Original implementation evidence. ".repeat(300), responses),
                    overflow.clone(),
                    text_body(
                        "Implementation evidence retained; continue verification.",
                        responses,
                    ),
                    if recover {
                        text_body("verified", responses)
                    } else {
                        overflow
                    },
                ],
                None,
            )
            .await;
            let data = tempfile::tempdir().unwrap();
            let engine = Engine::open(
                &data.path().join("core"),
                Arc::new(fixture.model(&data.path().join("audit"), responses)),
                Limits::default(),
            )
            .unwrap();
            let writes = Arc::new(Writes::default());
            let thread = thread(&engine, writes.clone()).await;
            engine
                .start(&thread.id, vec![Input::text("Original task")])
                .await
                .unwrap();
            assert_eq!(
                settled(&engine, &thread.id)
                    .await
                    .turns
                    .last()
                    .unwrap()
                    .status,
                TurnStatus::Completed
            );
            engine
                .start(&thread.id, vec![Input::text("Continue verification")])
                .await
                .unwrap();
            let result = settled(&engine, &thread.id).await;
            assert_eq!(
                result.turns.last().unwrap().status,
                if recover {
                    TurnStatus::Completed
                } else {
                    TurnStatus::Failed
                }
            );
            assert!(result.context_checkpoint.is_some());
            assert_eq!(fixture.requests.lock().unwrap().len(), 4);
            assert!(writes.ids.lock().unwrap().is_empty());
            engine.shutdown().await;
        }
    }
}
fn calls_body(count: usize, size: usize, responses: bool) -> String {
    let arguments = if size <= 2 {
        "{}".into()
    } else {
        json!({"text":"x".repeat(size - 11)}).to_string()
    };
    if responses {
        let items: Vec<_> = (0..count).map(|n| json!({"type":"function_call","call_id":format!("call{n}"),"name":"write_once","arguments":arguments})).collect();
        items
            .iter()
            .map(|item| frame(json!({"type":"response.output_item.done","item":item})))
            .collect::<String>()
            + &frame(
                json!({"type":"response.completed","response":{"status":"completed","output":items,"usage":usage()}}),
            )
    } else {
        let calls: Vec<_> = (0..count).map(|n| json!({"index":100+n,"id":format!("call{n}"),"function":{"name":"write_once","arguments":arguments}})).collect();
        frame(
            json!({"choices":[{"index":0,"delta":{"tool_calls":calls},"finish_reason":"tool_calls"}],"usage":usage()}),
        )
    }
}
fn broken() -> String {
    frame(json!({"choices":[{"index":0,"delta":{"content":"discard-me"}}]}))
        + &frame(json!({"choices":[{"index":0,"delta":{"tool_calls":[
            {"index":100,"id":"must-not-run","function":{"name":"write_once","arguments":"{}"}},
            {"id":"private-secret","function":{"name":"write_once","arguments":"private-secret"}}
        ]}}],"usage":usage()}))
}

struct Fixture {
    endpoint: String,
    requests: Arc<Mutex<Vec<Value>>>,
    naming_hashes: Arc<Mutex<Vec<String>>>,
    count: tokio::sync::watch::Receiver<usize>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}
impl Fixture {
    async fn start(bodies: Vec<String>, hold: Option<usize>) -> Self {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let naming_hashes = Arc::new(Mutex::new(Vec::new()));
        let names = naming_hashes.clone();
        let (tx, count) = tokio::sync::watch::channel(0);
        let app = Router::new().route(
            "/",
            post(move |Json(request): Json<Value>| {
                let naming = request.get("messages").or_else(|| request.get("input"))
                    .and_then(Value::as_array).is_some_and(|messages| messages.iter().any(|message|
                        message["role"] == "system" && message["content"].to_string().contains("Generate a concise semantic session title")));
                let n = if naming {
                    assert!(request.get("tools").and_then(Value::as_array).is_none_or(Vec::is_empty));
                    names.lock().unwrap().push(format!("{:x}", Sha256::digest(serde_json::to_vec(&request).unwrap())));
                    usize::MAX
                } else {
                    let mut requests = recorded.lock().unwrap();
                    requests.push(request.clone());
                    let n = requests.len() - 1;
                    tx.send_replace(n + 1);
                    n
                };
                let body = if naming {
                    if request.get("input").is_some() {
                        frame(json!({"type":"response.output_text.delta","delta":"Tool fixture"}))
                            + &frame(json!({"type":"response.completed","response":{"status":"completed","output":[]}}))
                    } else { frame(json!({"choices":[{"index":0,"delta":{"content":"Tool fixture"},"finish_reason":"stop"}]})) }
                } else { bodies[n.min(bodies.len() - 1)].clone() };
                async move {
                    let body = if hold == Some(n) {
                        Body::from_stream(
                            stream::iter([Ok::<_, Infallible>(Bytes::from(body))])
                                .chain(stream::pending()),
                        )
                    } else {
                        Body::from(body)
                    };
                    ([("content-type", "text/event-stream")], body)
                }
            }),
        )
        // 长历史用例会回传 >2 MiB thinking；夹具上限与该用例的上下文预算一致。
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            endpoint,
            requests,
            naming_hashes,
            count,
            server,
        }
    }
    async fn wait_requests(&mut self, count: usize) {
        tokio::time::timeout(Duration::from_secs(5), self.count.wait_for(|n| *n >= count))
            .await
            .unwrap()
            .unwrap();
    }
    fn model(&self, audit: &std::path::Path, responses: bool) -> HttpModel {
        HttpModel::with_protocol(
            self.endpoint.clone(),
            "fixture".into(),
            None,
            if responses {
                ModelProtocol::Responses
            } else {
                ModelProtocol::ChatCompletions
            },
        )
        .unwrap()
        .with_audit_directory(audit.into())
    }
}
#[derive(Default)]
struct Writes {
    ids: Mutex<Vec<String>>,
    unknown: bool,
}
#[async_trait]
impl DynamicToolHost for Writes {
    fn id(&self) -> &str {
        "fixture-writes"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        request: Value,
        _: CancellationToken,
    ) -> anyhow::Result<DynamicToolResponse> {
        self.ids
            .lock()
            .unwrap()
            .push(request["callId"].as_str().unwrap().into());
        anyhow::ensure!(!self.unknown, "fixture connection lost after submission");
        let mut result = json!({"written":true});
        if let Some(marker) = request.pointer("/arguments/marker") {
            result["marker"] = marker.clone();
        }
        Ok(DynamicToolResponse {
            raw_mcp_result: None,
            success: true,
            content_items: vec![],
            structured_content: Some(result),
        })
    }
}
async fn thread(engine: &Arc<Engine>, writes: Arc<Writes>) -> areal_protocol::Thread {
    engine
        .create_with_tools(
            "/workspace".into(),
            vec![ToolDefinition {
                name: "write_once".into(),
                description: "fixture mutation".into(),
                input_schema: json!({"type":"object"}),
                output_schema: None,
            }],
            writes,
        )
        .await
        .unwrap()
}
async fn settled(engine: &Arc<Engine>, id: &str) -> areal_protocol::Thread {
    tokio::time::timeout(Duration::from_secs(5), engine.wait(id))
        .await
        .unwrap()
        .unwrap()
}
async fn assert_pool_idle(pool: &SharedModel) {
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::task::yield_now().await;
        while pool.load().unwrap().in_flight != 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("ordinary and auxiliary requests release shared capacity");
}

impl Fixture {
    fn audits(&self, path: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(path.join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .filter(|record| {
                let naming = self
                    .naming_hashes
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|hash| record["bodySha256"] == *hash);
                if naming {
                    assert_eq!(record["purpose"], "Summary");
                    assert_eq!(record["toolCount"], 0);
                }
                !naming
            })
            .collect()
    }
}

#[tokio::test]
async fn pending_protocol_error_is_delivered_without_waiting_for_more_network_data() {
    for hold in [None, Some(0)] {
        let fixture = Fixture::start(vec![broken()], hold).await;
        let data = tempfile::tempdir().unwrap();
        let model = fixture.model(data.path(), false);
        let events = tokio::time::timeout(Duration::from_secs(2), async {
            model
                .chat(vec![Message::text("user", "fixture")], vec![])
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await
        })
        .await
        .unwrap();
        assert_eq!(events.iter().filter(|e| e.is_err()).count(), 1);
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Ok(ModelEvent::Usage(_))))
                .count(),
            1
        );
        assert!(
            events
                .iter()
                .all(|e| !matches!(e, Ok(ModelEvent::ToolCall(_))))
        );
        let audit = &fixture.audits(data.path())[0];
        assert_eq!(audit["outcome"], "failed");
        assert_eq!(audit["usageObserved"], true);
        assert_eq!(audit["usage"]["inputTokens"], 7);
        assert_eq!(audit["errorCode"], "invalid_tool_call_index");
        assert_eq!(audit["toolCallError"]["eventNumber"], 2);
        assert_eq!(audit["toolCallError"]["callCount"], 1);
        assert!(audit["requestId"].is_string());
        assert!(!audit.to_string().contains("private-secret"));
    }
}

#[tokio::test]
async fn finite_recovery_keeps_confirmed_operations_and_usage_without_network_retry() {
    for (budget, failures) in [(0, 1), (1, 1), (2, 2), (2, 3)] {
        let mut bodies = vec![calls_body(1, 2, false)];
        bodies.extend(std::iter::repeat_n(broken(), failures));
        bodies.push(finished());
        let fixture = Fixture::start(bodies, None).await;
        let data = tempfile::tempdir().unwrap();
        let audit = data.path().join("requests");
        let pool = SharedModel::pool(Arc::new(fixture.model(&audit, false)), 1).unwrap();
        let engine = Engine::open(
            &data.path().join("core"),
            pool.clone(),
            Limits {
                max_completion_retries: budget,
                ..Limits::default()
            },
        )
        .unwrap();
        let writes = Arc::new(Writes::default());
        let thread = thread(&engine, writes.clone()).await;
        engine
            .start(&thread.id, vec![Input::text("fixture")])
            .await
            .unwrap();
        let result = settled(&engine, &thread.id).await;
        let success = budget >= failures;
        assert_eq!(
            result.turns[0].status,
            if success {
                TurnStatus::Completed
            } else {
                TurnStatus::Failed
            }
        );
        assert_eq!(*writes.ids.lock().unwrap(), ["call0"]);
        let expected = if success { failures + 2 } else { budget + 2 };
        assert_eq!(fixture.requests.lock().unwrap().len(), expected);
        assert_eq!(
            result.turns[0].usage.as_ref().unwrap().input_tokens,
            (7 * expected) as u64
        );
        assert_pool_idle(&pool).await;
        assert_eq!(
            result.turns[0]
                .items
                .iter()
                .filter(|i| matches!(i, Item::DynamicToolCall { .. }))
                .count(),
            1
        );
        for request in fixture.requests.lock().unwrap().iter().skip(2) {
            assert!(!request.to_string().contains("discard-me"));
            assert!(!request.to_string().contains("must-not-run"));
            assert_eq!(
                request["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|m| m["role"] == "tool")
                    .count(),
                1
            );
        }
        let audits = fixture.audits(&audit);
        assert_eq!(audits.len(), expected);
        for record in audits.iter().filter(|r| r["outcome"] == "failed") {
            assert_eq!(record["errorCode"], "invalid_tool_call_index");
        }
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn output_budget_handoff_preserves_confirmed_tools_and_skips_unexecuted_calls() {
    let fixture = Fixture::start(
        vec![
            calls_body(1, 2, false),
            calls_body(1, 20 * 1024, false),
            finished(),
        ],
        None,
    )
    .await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        &data.path().join("core"),
        Arc::new(fixture.model(&data.path().join("requests"), false)),
        Limits {
            max_output_bytes: 52 * 1024,
            ..Limits::default()
        },
    )
    .unwrap();
    let writes = Arc::new(Writes::default());
    let thread = thread(&engine, writes.clone()).await;
    engine
        .start(&thread.id, vec![Input::text("fixture")])
        .await
        .unwrap();
    let result = settled(&engine, &thread.id).await;
    assert_eq!(
        result.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        result.turns[0].error
    );
    assert_eq!(*writes.ids.lock().unwrap(), ["call0"]);
    assert_eq!(
        result.turns[0]
            .items
            .iter()
            .filter(|item| matches!(item, Item::DynamicToolCall { .. }))
            .count(),
        1
    );
    {
        let requests = fixture.requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2]["tool_choice"], "none");
        assert!(
            requests[2]
                .to_string()
                .contains("This call and any later calls in the response were NOT executed")
        );
        assert!(requests[2].to_string().contains("task is unfinished"));
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn output_budget_too_small_to_start_tools_requests_handoff_immediately() {
    let fixture = Fixture::start(vec![finished()], None).await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        &data.path().join("core"),
        Arc::new(fixture.model(&data.path().join("requests"), false)),
        Limits {
            max_output_bytes: 40 * 1024,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = thread(&engine, Arc::new(Writes::default())).await;
    engine
        .start(&thread.id, vec![Input::text("fixture")])
        .await
        .unwrap();
    assert_eq!(
        settled(&engine, &thread.id).await.turns[0].status,
        TurnStatus::Completed
    );
    {
        let requests = fixture.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["tool_choice"], "none");
        assert!(requests[0].to_string().contains("task is unfinished"));
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn both_protocols_honor_request_budgets_through_the_shared_pool_before_execution() {
    for responses in [false, true] {
        for (count, size, max_calls, buffer, expected) in [
            (17, 2, 20, 4 * 1024 * 1024, None),
            (2, 40 * 1024, 2, 4 * 1024 * 1024, None),
            (2, 2, 1, 4 * 1024 * 1024, Some("calls")),
            (1, 2, 1, 1, Some("buffer_bytes")),
            (1, 65537, 1, 4 * 1024 * 1024, Some("argument_bytes")),
        ] {
            let final_body = if responses {
                frame(json!({"type":"response.output_text.delta","delta":"verified"}))
                    + &frame(json!({"type":"response.completed","response":{"status":"completed"}}))
            } else {
                finished()
            };
            let fixture =
                Fixture::start(vec![calls_body(count, size, responses), final_body], None).await;
            let data = tempfile::tempdir().unwrap();
            let audit = data.path().join("requests");
            let pool = SharedModel::pool(Arc::new(fixture.model(&audit, responses)), 1).unwrap();
            let engine = Engine::open(
                &data.path().join("core"),
                pool.clone(),
                Limits {
                    max_tool_calls: max_calls,
                    max_tool_buffer_bytes: buffer,
                    max_output_bytes: 4 * 1024 * 1024,
                    max_history_bytes: 32 * 1024 * 1024,
                    max_completion_retries: 2,
                    ..Limits::default()
                },
            )
            .unwrap();
            let writes = Arc::new(Writes::default());
            let thread = thread(&engine, writes.clone()).await;
            engine
                .start(&thread.id, vec![Input::text("fixture")])
                .await
                .unwrap();
            let result = settled(&engine, &thread.id).await;
            assert_eq!(
                result.turns[0].status,
                if expected.is_none() {
                    TurnStatus::Completed
                } else {
                    TurnStatus::Failed
                },
                "{:?}",
                result.turns[0].error
            );
            assert_eq!(
                writes.ids.lock().unwrap().len(),
                if expected.is_none() { count } else { 0 }
            );
            assert_eq!(
                fixture.requests.lock().unwrap().len(),
                if expected.is_none() { 2 } else { 1 }
            );
            assert_pool_idle(&pool).await;
            if let Some(kind) = expected {
                let audit = &fixture.audits(&audit)[0];
                assert_eq!(audit["errorCode"], "tool_call_budget_exceeded");
                assert_eq!(audit["toolCallError"]["budget"], kind);
            }
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn cancellation_timeout_and_steer_remain_effective_after_protocol_recovery() {
    for action in ["cancel", "timeout", "steer"] {
        let waiting = frame(json!({"choices":[{"index":0,"delta":{"content":"waiting"}}]}));
        let mut fixture = Fixture::start(vec![broken(), waiting, finished()], Some(1)).await;
        let data = tempfile::tempdir().unwrap();
        let pool = SharedModel::pool(
            Arc::new(fixture.model(&data.path().join("requests"), false)),
            1,
        )
        .unwrap();
        let engine = Engine::open(
            &data.path().join("core"),
            pool.clone(),
            Limits {
                max_completion_retries: 1,
                watchdog_disable: action == "timeout",
                stream_idle_timeout: if action == "timeout" {
                    Duration::from_millis(200)
                } else {
                    Duration::from_secs(10)
                },
                ..Limits::default()
            },
        )
        .unwrap();
        let writes = Arc::new(Writes::default());
        let thread = thread(&engine, writes.clone()).await;
        let turn = engine
            .start(&thread.id, vec![Input::text("fixture")])
            .await
            .unwrap();
        fixture.wait_requests(2).await;
        if action == "cancel" {
            engine.interrupt(&thread.id, &turn.id).await.unwrap();
        }
        if action == "steer" {
            engine
                .steer(&thread.id, &turn.id, vec![Input::text("corrected request")])
                .await
                .unwrap();
        }
        let result = settled(&engine, &thread.id).await;
        assert_eq!(
            result.turns[0].status,
            match action {
                "cancel" => TurnStatus::Interrupted,
                "timeout" => TurnStatus::Failed,
                _ => TurnStatus::Completed,
            }
        );
        assert!(writes.ids.lock().unwrap().is_empty());
        assert_pool_idle(&pool).await;
        {
            let requests = fixture.requests.lock().unwrap();
            assert_eq!(requests.len(), if action == "steer" { 3 } else { 2 });
            if action == "steer" {
                assert!(requests[2].to_string().contains("corrected request"));
            }
        }
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn unknown_tool_result_stops_before_any_further_model_request() {
    let fixture = Fixture::start(vec![calls_body(1, 2, false), broken()], None).await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        &data.path().join("core"),
        Arc::new(fixture.model(&data.path().join("requests"), false)),
        Limits {
            max_completion_retries: 2,
            ..Limits::default()
        },
    )
    .unwrap();
    let writes = Arc::new(Writes {
        unknown: true,
        ..Writes::default()
    });
    let thread = thread(&engine, writes.clone()).await;
    engine
        .start(&thread.id, vec![Input::text("fixture")])
        .await
        .unwrap();
    assert_eq!(
        settled(&engine, &thread.id).await.turns[0].status,
        TurnStatus::Failed
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    assert_eq!(writes.ids.lock().unwrap().len(), 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn summary_requests_and_configured_models_preserve_buffer_limits() {
    let fixture = Fixture::start(vec![calls_body(1, 2, false)], None).await;
    let data = tempfile::tempdir().unwrap();
    let configured = fixture
        .model(data.path(), false)
        .configure(&Default::default())
        .unwrap();
    let pool = SharedModel::pool(configured, 1).unwrap();
    for purpose in [RequestPurpose::Solve, RequestPurpose::Summary] {
        let events = pool
            .chat_with_limits(
                vec![Message::text("user", "fixture")],
                vec![],
                purpose,
                ToolCallLimits {
                    require_call: false,
                    max_calls: 1,
                    max_buffer_bytes: 1,
                },
                None,
            )
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert!(events.iter().any(Result::is_err));
        assert_pool_idle(&pool).await;
    }
    let records = fixture.audits(data.path());
    assert_eq!(records[0]["toolCallError"]["budget"], "buffer_bytes");
    assert_eq!(records[1]["toolCallError"]["budget"], "calls");
}

struct ScriptedCalls {
    batches: Vec<Vec<areal_engine::model::ToolCall>>,
    requests: std::sync::atomic::AtomicUsize,
}
#[async_trait]
impl Model for ScriptedCalls {
    fn name(&self) -> &str {
        "custom-model-budget-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<areal_engine::model::ModelStream> {
        let n = self
            .requests
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let events = match self.batches.get(n) {
            Some(calls) => calls
                .iter()
                .cloned()
                .map(|call| Ok(ModelEvent::ToolCall(call)))
                .collect::<Vec<_>>(),
            None => vec![Ok(ModelEvent::text("verified"))],
        };
        Ok(Box::pin(stream::iter(events)))
    }
}
#[tokio::test]
async fn engine_enforces_remaining_count_and_bytes_for_legacy_custom_models() {
    for (prefix, count, size, max_calls, buffer, kind) in [
        (true, 1, 2, 1, 4194304, "calls"),
        (false, 3, 2, 2, 4194304, "calls"),
        (false, 1, 2, 2, 1, "buffer_bytes"),
        (false, 1, 65537, 2, 4194304, "argument_bytes"),
    ] {
        let call = |size: usize| areal_engine::model::ToolCall {
            id: "call".into(),
            name: "write_once".into(),
            arguments: if size == 2 {
                "{}".into()
            } else {
                json!({"text":"x".repeat(size - 11)}).to_string()
            },
        };
        let mut batches = if prefix { vec![vec![call(2)]] } else { vec![] };
        batches.push(vec![call(size); count]);
        let model = Arc::new(ScriptedCalls {
            batches,
            requests: Default::default(),
        });
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            model.clone(),
            Limits {
                max_tool_calls: max_calls,
                max_tool_buffer_bytes: buffer,
                max_completion_retries: 2,
                ..Limits::default()
            },
        )
        .unwrap();
        let writes = Arc::new(Writes::default());
        let thread = thread(&engine, writes.clone()).await;
        engine
            .start(&thread.id, vec![Input::text("fixture")])
            .await
            .unwrap();
        let result = settled(&engine, &thread.id).await;
        assert_eq!(result.turns[0].status, TurnStatus::Failed);
        assert!(
            result.turns[0]
                .error
                .as_ref()
                .unwrap()
                .message
                .contains(kind)
        );
        assert_eq!(writes.ids.lock().unwrap().len(), usize::from(prefix));
        assert_eq!(
            model.requests.load(std::sync::atomic::Ordering::SeqCst),
            1 + usize::from(prefix)
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn goal_requests_keep_output_caps_and_tool_budgets_through_shared_pools() {
    for responses in [false, true] {
        for (count, buffer, expected, limit) in [(2, 4096, "calls", 1), (1, 1, "buffer_bytes", 1)] {
            let fixture = Fixture::start(vec![calls_body(count, 2, responses)], None).await;
            let data = tempfile::tempdir().unwrap();
            let audit = data.path().join("requests");
            let model = fixture
                .model(&audit, responses)
                .configure(&areal_protocol::desktop::ModelParameters {
                    max_output_tokens: Some(16000),
                    ..Default::default()
                })
                .unwrap();
            let pool = SharedModel::pool(model, 1).unwrap();
            let engine = Engine::open(
                &data.path().join("core"),
                pool.clone(),
                Limits {
                    max_tool_calls: 1,
                    max_tool_buffer_bytes: buffer,
                    max_completion_retries: 2,
                    ..Limits::default()
                },
            )
            .unwrap();
            let writes = Arc::new(Writes::default());
            let thread = thread(&engine, writes.clone()).await;
            engine
                .goal_create(
                    "fixture".into(),
                    areal_protocol::goals::GoalCreate {
                        model_override: None,
                        infer_limits: false,
                        interaction_mode: None,
                        request_id: "goal-budget".into(),
                        thread_id: thread.id.clone(),
                        expected_revision: 0,
                        objective: "Run the fixture with both request budgets".into(),
                        token_budget: Some(16000),
                        max_turns: Some(1),
                        max_active_seconds: None,
                    },
                )
                .await
                .unwrap();
            let goal = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let goal = engine.goal_get(&thread.id).await.unwrap();
                    if goal["goal"]["status"] != "active" && goal["goal"]["activeTurnId"].is_null()
                    {
                        break goal;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(goal["goal"]["status"], "blocked", "{goal}");
            assert_eq!(goal["goal"]["reason"], "usageUnknown");
            assert_eq!(goal["goal"]["usage"]["unknownRequests"], 1);
            assert!(writes.ids.lock().unwrap().is_empty());
            assert_pool_idle(&pool).await;
            {
                let requests = fixture.requests.lock().unwrap();
                assert_eq!(requests.len(), 1);
                let field = if responses {
                    "max_output_tokens"
                } else {
                    "max_completion_tokens"
                };
                assert!(
                    requests[0][field]
                        .as_u64()
                        .is_some_and(|cap| cap > 0 && cap < 16000)
                );
            }
            let records = fixture.audits(&audit);
            assert_eq!(records[0]["errorCode"], "tool_call_budget_exceeded");
            assert_eq!(records[0]["toolCallError"]["budget"], expected);
            assert_eq!(records[0]["toolCallError"]["limit"], limit);
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn final_round_only_classifies_http_call_budget_errors_as_round_exhaustion() {
    let invalid = frame(json!({"choices":[{"index":0,"delta":{"tool_calls":[{}]}}]}));
    for (responses, body, expected, error_code, retries) in [
        (
            false,
            calls_body(1, 2, false),
            "MAX_MODEL_ROUNDS",
            "tool_call_budget_exceeded",
            2,
        ),
        (
            true,
            calls_body(1, 2, true),
            "MAX_MODEL_ROUNDS",
            "tool_call_budget_exceeded",
            2,
        ),
        (
            false,
            invalid,
            "invalid_tool_call_index",
            "invalid_tool_call_index",
            0,
        ),
    ] {
        let fixture = Fixture::start(vec![body], None).await;
        let data = tempfile::tempdir().unwrap();
        let audit = data.path().join("requests");
        let pool = SharedModel::pool(Arc::new(fixture.model(&audit, responses)), 1).unwrap();
        let engine = Engine::open(
            &data.path().join("core"),
            pool.clone(),
            Limits {
                max_completion_retries: retries,
                ..Limits::default()
            },
        )
        .unwrap();
        let writes = Arc::new(Writes::default());
        let thread = thread(&engine, writes.clone()).await;
        engine
            .configure_thread(
                serde_json::from_value(json!({
                    "threadId":thread.id,"expectedRevision":1,"options":{"maxModelRounds":1}
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("fixture")])
            .await
            .unwrap();
        let result = settled(&engine, &thread.id).await;
        assert_eq!(result.turns[0].status, TurnStatus::Failed);
        let message = &result.turns[0].error.as_ref().unwrap().message;
        assert!(message.contains(expected), "{message}");
        let outcome = result.turns[0]
            .error
            .as_ref()
            .unwrap()
            .outcome
            .as_ref()
            .unwrap();
        if expected == "MAX_MODEL_ROUNDS" {
            assert_eq!(outcome.code, "AGENT_MAX_TURNS_EXCEEDED");
            assert_eq!(outcome.class, "agent");
            assert_eq!(outcome.source, "core_model_round_budget");
            assert_eq!(outcome.details.as_ref().unwrap()["maxModelRounds"], 1);
        } else {
            assert_eq!(outcome.code, "LLM_RESPONSE_FAILED");
        }
        if expected != "MAX_MODEL_ROUNDS" {
            assert!(!message.contains("MAX_MODEL_ROUNDS"));
        }
        assert!(writes.ids.lock().unwrap().is_empty());
        assert!(
            !result.turns[0]
                .items
                .iter()
                .any(|item| matches!(item, Item::DynamicToolCall { .. }))
        );
        assert_pool_idle(&pool).await;
        {
            let requests = fixture.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            assert!(
                requests[0]["tools"]
                    .as_array()
                    .is_some_and(|tools| !tools.is_empty())
            );
            assert_eq!(requests[0]["tool_choice"], "none");
        }
        let records = fixture.audits(&audit);
        assert_eq!(records[0]["errorCode"], error_code);
        if error_code == "tool_call_budget_exceeded" {
            assert_eq!(records[0]["toolCallError"]["budget"], "calls");
            assert_eq!(records[0]["toolCallError"]["limit"], 0);
        }
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn remaining_turn_allowance_reaches_http_decoder_after_a_confirmed_call() {
    let fixture = Fixture::start(vec![calls_body(1, 2, false)], None).await;
    let data = tempfile::tempdir().unwrap();
    let audit = data.path().join("requests");
    let pool = SharedModel::pool(Arc::new(fixture.model(&audit, false)), 1).unwrap();
    let engine = Engine::open(
        &data.path().join("core"),
        pool,
        Limits {
            max_tool_calls: 1,
            max_completion_retries: 2,
            ..Limits::default()
        },
    )
    .unwrap();
    let writes = Arc::new(Writes::default());
    let thread = thread(&engine, writes.clone()).await;
    engine
        .start(&thread.id, vec![Input::text("fixture")])
        .await
        .unwrap();
    let result = settled(&engine, &thread.id).await;
    assert_eq!(result.turns[0].status, TurnStatus::Failed);
    let message = &result.turns[0].error.as_ref().unwrap().message;
    assert!(message.contains("tool_call_budget_exceeded"));
    assert!(!message.contains("MAX_MODEL_ROUNDS"));
    assert_eq!(writes.ids.lock().unwrap().len(), 1);
    assert_eq!(fixture.requests.lock().unwrap().len(), 2);
    let records = fixture.audits(&audit);
    assert_eq!(records[1]["outcome"], "failed");
    assert_eq!(records[1]["toolCallError"]["budget"], "calls");
    assert_eq!(records[1]["toolCallError"]["limit"], 0);
    engine.shutdown().await;
}

#[tokio::test]
async fn protocol_error_distinguishes_unobserved_usage_from_observed_zero() {
    for observed in [false, true] {
        let mut event = json!({"choices":[{"index":0,"delta":{"tool_calls":[{}]}}]});
        if observed {
            event["usage"] = json!({"prompt_tokens":0,"completion_tokens":0});
        }
        let fixture = Fixture::start(vec![frame(event)], None).await;
        let data = tempfile::tempdir().unwrap();
        let model = fixture.model(data.path(), false);
        let events = model
            .stream(vec![Message::text("user", "fixture")])
            .await
            .unwrap()
            .collect::<Vec<_>>()
            .await;
        assert_eq!(events.iter().filter(|e| e.is_err()).count(), 1);
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Ok(ModelEvent::Usage(_))))
                .count(),
            usize::from(observed)
        );
        let audit = &fixture.audits(data.path())[0];
        assert_eq!(audit["errorCode"], "invalid_tool_call_index");
        assert_eq!(audit["usageObserved"], observed);
        assert_eq!(audit["usage"]["inputTokens"], 0);
    }
}

#[tokio::test]
async fn unspecified_budgets_allow_long_tool_runs_and_large_durable_history() {
    // 每轮都会持久化并重放整个前缀。保持 140 次非空推理、合计 2240 KiB，
    // 只在末尾用多次各不足 1 MiB 的响应跨过累计历史门槛。
    let mut sizes = vec![1; 137];
    sizes.extend([704 * 1024 - 137, 768 * 1024, 768 * 1024]);
    assert_eq!(sizes.len(), 140);
    assert_eq!(sizes.iter().sum::<usize>(), 2240 * 1024);
    let calls = sizes.len();
    let bodies = sizes
        .iter()
        .enumerate()
        .map(|(n, &size)| {
            frame(json!({"choices":[{"index":0,"delta":{"reasoning_content":"r".repeat(size)}}]}))
                + &calls_body(1, 2, false).replace("call0", &format!("call{n}"))
        })
        .chain([finished()])
        .collect();
    let fixture = Fixture::start(bodies, None).await;
    let data = history_store::tempdir(512);
    let limits = Limits {
        // 本用例单独检查累计预算；压缩和溢出恢复由上下文用例覆盖。
        context_window_bytes: 8 * 1024 * 1024,
        context_window_tokens: 2_000_000,
        ..Limits::default()
    };
    let engine = Engine::open(
        data.path(),
        Arc::new(fixture.model(&data.path().join("audit"), false)),
        limits.clone(),
    )
    .unwrap();
    let writes = Arc::new(Writes::default());
    let thread = thread(&engine, writes.clone()).await;
    engine
        .start(
            &thread.id,
            vec![Input::text("Finish all requested operations")],
        )
        .await
        .unwrap();
    // 这是 140 次持久化和 >2 MiB 历史的正确性回归；共享 CI 的磁盘抖动不作为产品性能门槛。
    let result = tokio::time::timeout(Duration::from_secs(180), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        result.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        result.turns.last().unwrap().error
    );
    assert_eq!(writes.ids.lock().unwrap().len(), calls);
    assert!(serde_json::to_vec(&result).unwrap().len() > 2 * 1024 * 1024);
    {
        let requests = fixture.requests.lock().unwrap();
        let replayed: Vec<_> = requests.last().unwrap()["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|message| message["reasoning_content"].as_str())
            .map(str::len)
            .collect();
        assert_eq!(replayed, sizes);
    }
    engine.shutdown().await;
    drop(engine);
    let restored = Engine::open(
        data.path(),
        Arc::new(fixture.model(&data.path().join("audit"), false)),
        limits,
    )
    .unwrap();
    restored
        .bind_tool_host(&thread.id, writes.clone())
        .await
        .unwrap();
    // 大历史恢复后仍能接纳新一轮，不受旧的 511 KiB 准入余量限制。
    restored
        .start(&thread.id, vec![Input::text("Report the verified result")])
        .await
        .unwrap();
    let result = settled(&restored, &thread.id).await;
    assert_eq!(result.turns.last().unwrap().status, TurnStatus::Completed);
    assert_eq!(writes.ids.lock().unwrap().len(), calls);
    restored.shutdown().await;
}

#[tokio::test]
async fn unlimited_run_still_rejects_an_oversized_single_response() {
    let fixture = Fixture::start(vec![finished()], None).await;
    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(fixture.model(&data.path().join("audit"), false)),
        Limits {
            max_response_bytes: 4,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("Respond")])
        .await
        .unwrap();
    let result = settled(&engine, &thread.id).await;
    let turn = result.turns.last().unwrap();
    assert_eq!(turn.status, TurnStatus::Failed);
    assert!(
        turn.error
            .as_ref()
            .unwrap()
            .message
            .contains("response byte limit")
    );
    engine.shutdown().await;
}

fn opaque_calls(ids: &[String], responses: bool) -> String {
    let args = |index| json!({"marker":format!("fixture-result-{index}")}).to_string();
    if responses {
        let items: Vec<_> = ids.iter().enumerate().map(|(i,id)| json!({"type":"function_call","call_id":id,"name":"write_once","arguments":args(i)})).collect();
        return items
            .iter()
            .map(|item| frame(json!({"type":"response.output_item.done","item":item})))
            .collect::<String>()
            + &frame(
                json!({"type":"response.completed","response":{"status":"completed","output":items,"usage":usage()}}),
            );
    }
    // 两个调用先交错发送公共前缀，再按相反顺序送来区分身份的末字节。
    let heads: Vec<_> = ids.iter().enumerate().map(|(index, id)| json!({"index":index,"id":&id[..id.len()-1],"type":"function","function":{"name":"write_once","arguments":args(index)}})).collect();
    let tails: Vec<_> = ids
        .iter()
        .enumerate()
        .rev()
        .map(|(index, id)| json!({"index":index,"id":&id[id.len()-1..]}))
        .collect();
    frame(json!({"choices":[{"index":0,"delta":{"tool_calls":heads}}]}))
        + &frame(
            json!({"choices":[{"index":0,"delta":{"tool_calls":tails},"finish_reason":"tool_calls"}],"usage":usage()}),
        )
}

#[tokio::test]
async fn opaque_tool_ids_round_trip_unchanged() {
    for responses in [false, true] {
        for size in [256, 5_544, 64 * 1024] {
            let prefix = "p".repeat(size - 1);
            let ids = [format!("{prefix}A"), format!("{prefix}B")];
            let final_body = if responses {
                frame(json!({"type":"response.output_text.delta","delta":"verified"}))
                    + &frame(json!({"type":"response.completed","response":{"status":"completed"}}))
            } else {
                finished()
            };
            let fixture =
                Fixture::start(vec![opaque_calls(&ids, responses), final_body], None).await;
            let data = tempfile::tempdir().unwrap();
            let engine = Engine::open(
                &data.path().join("core"),
                Arc::new(fixture.model(&data.path().join("audit"), responses)),
                Limits::default(),
            )
            .unwrap();
            let writes = Arc::new(Writes::default());
            let thread = thread(&engine, writes.clone()).await;
            engine
                .start(&thread.id, vec![Input::text("fixture")])
                .await
                .unwrap();
            let turn = settled(&engine, &thread.id).await;
            assert_eq!(
                turn.turns[0].status,
                TurnStatus::Completed,
                "responses={responses}, size={size}: {:?}",
                turn.turns[0].error
            );
            let mut actual = writes.ids.lock().unwrap().clone();
            actual.sort();
            assert!(actual == ids, "tool host invoked once per original ID");
            {
                let requests = fixture.requests.lock().unwrap();
                assert_eq!(requests.len(), 2);
                let request = &requests[1];
                let mut calls = Vec::new();
                let mut outputs = Vec::new();
                if responses {
                    for item in request["input"].as_array().unwrap() {
                        match item["type"].as_str() {
                            Some("function_call") => calls.push(item["call_id"].as_str().unwrap()),
                            Some("function_call_output") => outputs.push((
                                item["call_id"].as_str().unwrap(),
                                item["output"].to_string(),
                            )),
                            _ => {}
                        }
                    }
                } else {
                    for item in request["messages"].as_array().unwrap() {
                        if let Some(arr) = item["tool_calls"].as_array() {
                            calls.extend(arr.iter().map(|call| call["id"].as_str().unwrap()));
                        }
                        if item["role"] == "tool" {
                            outputs.push((
                                item["tool_call_id"].as_str().unwrap(),
                                item["content"].to_string(),
                            ));
                        }
                    }
                }
                calls.sort_unstable();
                outputs.sort_unstable();
                assert!(calls == ids, "assistant call identity changed");
                assert_eq!(outputs.len(), ids.len());
                for (index, (id, content)) in outputs.iter().enumerate() {
                    assert!(
                        *id == ids[index] && content.contains(&format!("fixture-result-{index}")),
                        "wire result mismatch: responses={responses}, size={size}, index={index}"
                    );
                }
            }
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn opaque_tool_ids_reject_oversize_aggregate_and_duplicates_before_dispatch() {
    for responses in [false, true] {
        let long = "p".repeat(5_544);
        for (ids, buffer, expected) in [
            (vec!["p".repeat(64 * 1024 + 1)], 4 * 1024 * 1024, "id_bytes"),
            (vec![long.clone()], 4 * 1024, "buffer_bytes"),
            (vec![long.clone(), long], 4 * 1024 * 1024, "duplicate"),
        ] {
            let data = tempfile::tempdir().unwrap();
            let audit = data.path().join("audit");
            let fixture = Fixture::start(vec![opaque_calls(&ids, responses)], None).await;
            let engine = Engine::open(
                &data.path().join("core"),
                Arc::new(fixture.model(&audit, responses)),
                Limits {
                    max_tool_buffer_bytes: buffer,
                    ..Limits::default()
                },
            )
            .unwrap();
            let writes = Arc::new(Writes::default());
            let thread = thread(&engine, writes.clone()).await;
            engine
                .start(&thread.id, vec![Input::text("fixture")])
                .await
                .unwrap();
            let turn = settled(&engine, &thread.id).await;
            assert_eq!(turn.turns[0].status, TurnStatus::Failed);
            assert!(writes.ids.lock().unwrap().is_empty());
            assert_eq!(fixture.requests.lock().unwrap().len(), 1);
            if expected == "duplicate" {
                let message = if responses {
                    "conflicting function call replay"
                } else {
                    "duplicate tool call ID"
                };
                assert!(
                    turn.turns[0]
                        .error
                        .as_ref()
                        .is_some_and(|error| error.message.contains(message))
                );
            } else {
                let records = fixture.audits(&audit);
                let err = &records[0]["toolCallError"];
                assert_eq!(err["budget"], expected);
                if expected == "id_bytes" {
                    assert_eq!(err["limit"], 65_536);
                    assert_eq!(err["observed"], 65_537);
                }
            }
            engine.shutdown().await;
        }
    }
}
