use areal_engine::{
    Engine, Limits,
    model::{AgentStream, Message, Model, ModelEvent, ModelStream, RequestPurpose, ToolCall},
    tools::DynamicToolHost,
};
use areal_protocol::{
    DynamicToolResponse, Input, Item, ModelUsage, Thread, ToolContent, ToolDefinition, TurnStatus,
};
use async_trait::async_trait;
use futures_util::stream;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::Notify;

const PROMPT: &str = "Inspect the record, preserve the exact API and report verified evidence.";

fn text_tokens(text: &str) -> usize {
    text.bytes().filter(u8::is_ascii).count().div_ceil(3)
        + text.chars().filter(|c| !c.is_ascii()).count() * 2
}

fn request_tokens(messages: &[Message], tools: &[Value]) -> usize {
    messages
        .iter()
        .map(|m| {
            text_tokens(&m.text_content())
                + 16
                + m.tool_calls
                    .iter()
                    .map(|c| text_tokens(&c.to_string()))
                    .sum::<usize>()
                + m.provider_context
                    .as_ref()
                    .map_or(0, |c| text_tokens(&c.to_string()))
        })
        .sum::<usize>()
        + text_tokens(&serde_json::to_string(tools).unwrap())
        + 512
}

struct PreflightModel {
    requests: Mutex<Vec<(RequestPurpose, Vec<Message>)>>,
    payload_bytes: AtomicUsize,
    input_limit: usize,
    summary_gate: Option<(Notify, Notify)>,
}

#[async_trait]
impl Model for PreflightModel {
    fn name(&self) -> &str {
        "preflight-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat_for(
        &self,
        messages: Vec<Message>,
        tools: Vec<Value>,
        purpose: RequestPurpose,
    ) -> anyhow::Result<AgentStream> {
        let first = self.requests.lock().unwrap().is_empty();
        let estimate = request_tokens(&messages, &tools);
        assert!(
            estimate <= self.input_limit,
            "must never send the overflowing request"
        );
        if first {
            // 上一轮完整输入加新增调用确实越界；校准不能让真实窗口压力绕过预检。
            // 不触发字节保护，继续覆盖完整请求的强制恢复入口。
            assert!(estimate + 2048 < self.input_limit);
            let payload_bytes = (self.input_limit - estimate + 128) * 3;
            assert!(
                payload_bytes < 64000,
                "fixture must respect the tool argument limit"
            );
            self.payload_bytes.store(payload_bytes, Ordering::SeqCst);
        }
        self.requests.lock().unwrap().push((purpose, messages));
        let event = if purpose == RequestPurpose::Summary {
            assert!(tools.is_empty());
            if let Some((started, release)) = &self.summary_gate {
                started.notify_one();
                release.notified().await;
            }
            ModelEvent::text(
                "Observed the tool result. Continue without replaying the completed operation.",
            )
        } else if first {
            ModelEvent::ToolCall(ToolCall {
                id: "completed-operation".into(),
                name: "read_record".into(),
                arguments: json!({"payload":"x".repeat(self.payload_bytes.load(Ordering::SeqCst))})
                    .to_string(),
            })
        } else {
            // 自定义模型的默认适配器用空工具列表表达最终轮禁用。
            assert!(tools.is_empty());
            ModelEvent::text("Verified the requested record.")
        };
        Ok(Box::pin(stream::iter([
            Ok(event),
            Ok(ModelEvent::Usage(ModelUsage {
                input_tokens: estimate as u64,
                output_tokens: 1,
                cached_input_tokens: 0,
            })),
        ])))
    }
}

#[derive(Default)]
struct RecordHost {
    calls: AtomicUsize,
}
#[async_trait]
impl DynamicToolHost for RecordHost {
    fn id(&self) -> &str {
        "record-fixture"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        request: Value,
        _: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<DynamicToolResponse> {
        assert!(!request["arguments"]["payload"].as_str().unwrap().is_empty());
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(DynamicToolResponse {
            raw_mcp_result: None,
            success: true,
            structured_content: None,
            content_items: vec![ToolContent::InputText {
                text: "record observed successfully".into(),
            }],
        })
    }
}

fn limits() -> Limits {
    Limits {
        context_window_tokens: 26000,
        context_output_reserve_tokens: 2000,
        context_window_bytes: 0,
        ..Limits::default()
    }
}

async fn fixture(
    limits: Limits,
    hold_summary: bool,
) -> (
    tempfile::TempDir,
    Arc<Engine>,
    Arc<PreflightModel>,
    Arc<RecordHost>,
    Thread,
) {
    let data = tempfile::tempdir().unwrap();
    let model = Arc::new(PreflightModel {
        requests: Mutex::new(vec![]),
        payload_bytes: AtomicUsize::new(0),
        input_limit: limits.context_window_tokens - limits.context_output_reserve_tokens,
        summary_gate: hold_summary.then(|| (Notify::new(), Notify::new())),
    });
    let host = Arc::new(RecordHost::default());
    let engine = Engine::open(data.path(), model.clone(), limits).unwrap();
    let thread = engine.create_with_tools("/workspace".into(), vec![ToolDefinition {
        name: "read_record".into(), description: "Read a record once".into(),
        input_schema: json!({"type":"object","properties":{"payload":{"type":"string"}},"required":["payload"]}), output_schema: None,
    }], host.clone()).await.unwrap();
    engine
        .configure_thread(
            serde_json::from_value(
                json!({"threadId":thread.id,"expectedRevision":1,"options":{"maxModelRounds":2}}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    (data, engine, model, host, thread)
}

async fn wait(engine: &Arc<Engine>, thread: &Thread) -> Thread {
    tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap()
}

fn request_context_count(thread: &Thread) -> usize {
    thread.turns.iter().flat_map(|t| &t.items).filter(|i| matches!(i, Item::ModelContext { value, .. } if value["type"] == "areal_request_context")).count()
}

async fn budget_endpoint(
    handler: impl Fn(&Value) -> (axum::http::StatusCode, String) + Clone + Send + Sync + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = axum::Router::new().route(
        "/",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let (status, text) = handler(&body);
            async move { (status, [("content-type", "text/event-stream")], text) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    (
        endpoint,
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
    )
}

fn budget_reply(text: &str) -> (axum::http::StatusCode, String) {
    let event = json!({"choices":[{"index":0,"delta":{"content":text},"finish_reason":"stop"}],
        "usage":{"prompt_tokens":100,"completion_tokens":20}});
    (
        axum::http::StatusCode::OK,
        format!("data: {event}\n\ndata: [DONE]\n\n"),
    )
}

async fn budget_thread(engine: &Arc<Engine>, max_rounds: Option<u64>) -> Thread {
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId":thread.id, "expectedRevision":1,
                "options":{"automaticSessionName":false,"maxModelRounds":max_rounds}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    thread
}

#[tokio::test]
async fn manual_summary_keeps_input_space_and_sends_the_effective_output_cap() {
    use areal_engine::model::{HttpModel, ModelOptions};
    for (window, cap, expected) in [
        (32768, 32767, 16384),
        (32000, 30000, 30000),
        (131072, 32768, 32768),
    ] {
        let observed = Arc::new(Mutex::new(Vec::new()));
        let requests = observed.clone();
        let (endpoint, server) = budget_endpoint(move |body| {
            let messages = body["messages"].as_array().unwrap();
            if messages[0]["content"]
                .as_str()
                .is_some_and(|s| s.starts_with("Summarize this session prefix"))
            {
                let input_tokens: usize = messages
                    .iter()
                    .map(|m| text_tokens(m["content"].as_str().unwrap()) + 16)
                    .sum();
                requests.lock().unwrap().push((
                    body["max_completion_tokens"].as_u64().unwrap(),
                    input_tokens,
                ));
                budget_reply("Checkpoint of earlier observations.")
            } else {
                assert_eq!(body["max_completion_tokens"], 4096);
                budget_reply(&"Earlier observation. ".repeat(200))
            }
        })
        .await;
        let model = HttpModel::new(endpoint, "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                max_output_tokens: Some(4096),
                context_window_tokens: Some(window),
                summary_max_output_tokens: Some(cap),
                ..Default::default()
            })
            .unwrap();
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(model),
            Limits {
                context_auto_compaction: false,
                context_recent_bytes: 256,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = budget_thread(&engine, None).await;
        for prompt in ["observe first record", "observe second record"] {
            engine
                .start(&thread.id, vec![Input::text(prompt)])
                .await
                .unwrap();
            assert_eq!(
                wait(&engine, &thread).await.turns.last().unwrap().status,
                TurnStatus::Completed
            );
        }
        let result = engine.context_compact(thread.id.clone()).await.unwrap();
        assert_eq!(
            result["checkpoint"]["summary"],
            "Checkpoint of earlier observations."
        );
        let requests = observed.lock().unwrap().clone();
        assert_eq!(requests.len(), 1);
        let (wire_cap, estimated_input) = requests[0];
        assert_eq!(wire_cap, expected);
        assert!(estimated_input + wire_cap as usize <= window);
        engine.shutdown().await;
        server.abort();
    }
}

#[tokio::test]
async fn truncated_summary_reserves_retry_instructions_and_honors_the_dedicated_cap() {
    use areal_engine::model::{HttpModel, ModelOptions};
    async fn attempts(window: usize, solve: u64, summary: u64) -> Vec<(u64, usize)> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let (endpoint, server) = budget_endpoint(move |body| {
            let messages = body["messages"].as_array().unwrap();
            if !messages[0]["content"].as_str().unwrap().starts_with("Summarize this session prefix") {
                assert_eq!(body["max_completion_tokens"], solve);
                return budget_reply(&"Earlier observation. ".repeat(200));
            }
            let cap = body["max_completion_tokens"].as_u64().unwrap();
            let cost = |m: &Value| text_tokens(m["content"].as_str().unwrap()) + 16;
            let input: usize = messages.iter().map(cost).sum();
            let instructions = messages.iter().filter(|m| m["role"] == "system").map(cost).sum();
            assert!(input + cap as usize <= window, "wire input={input}, output={cap}, window={window}");
            let mut seen = requests.lock().unwrap();
            seen.push((cap, instructions));
            if seen.len() == 1 {
                let event = json!({"choices":[{"index":0,"delta":{"reasoning_content":"checking"},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":cap}});
                (axum::http::StatusCode::OK, format!("data: {event}\n\ndata: [DONE]\n\n"))
            } else {
                budget_reply("Check A passed.")
            }
        }).await;
        let model = HttpModel::new(endpoint, "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                max_output_tokens: Some(solve),
                context_window_tokens: Some(window),
                summary_max_output_tokens: Some(summary),
                ..Default::default()
            })
            .unwrap();
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(model),
            Limits {
                context_auto_compaction: false,
                context_recent_bytes: 256,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = budget_thread(&engine, None).await;
        for prompt in ["first observation", "second observation"] {
            engine
                .start(&thread.id, vec![Input::text(prompt)])
                .await
                .unwrap();
            assert_eq!(
                wait(&engine, &thread).await.turns.last().unwrap().status,
                TurnStatus::Completed
            );
        }
        let result = engine.context_compact(thread.id.clone()).await;
        let seen = seen.lock().unwrap().clone();
        engine.shutdown().await;
        server.abort();
        assert_eq!(
            result.unwrap_or_else(|err| panic!(
                "solve={solve}, dedicated={summary}, submitted={seen:?}: {err:#}"
            ))["checkpoint"]["summary"],
            "Check A passed."
        );
        assert_eq!(seen.len(), 2);
        seen
    }
    let small = attempts(65_536, 30_000, 4096).await;
    assert_eq!((small[0].0, small[1].0), (4096, 4096));
    let window = 32_768;
    let roomy = attempts(window, 4096, 30_000).await;
    assert_eq!((roomy[0].0, roomy[1].0), (30_000, 30_000));
    // 剩余输入空间恰好装下实测的重试指令，首次能留出证据，重试必须另给摘录留空间。
    let dedicated = (window - roomy[1].1) as u64;
    let narrow = attempts(window, 4096, dedicated).await;
    assert_eq!((narrow[0].0, narrow[1].0), (dedicated, window as u64 / 2));
}

#[tokio::test]
async fn byte_rejection_without_a_reducible_prefix_keeps_the_original_error_and_single_attempt() {
    use areal_engine::model::{HttpModel, ModelOptions};
    let mut rejected = Vec::new();
    for (wire_cap, rounds) in [(1024, 2), (1024, 1), (1 << 20, 2), (1 << 20, 1)] {
        let observed = Arc::new(AtomicUsize::new(0));
        let requests = observed.clone();
        let (endpoint, server) = budget_endpoint(move |_| {
            requests.fetch_add(1, Ordering::SeqCst);
            (axum::http::StatusCode::PAYLOAD_TOO_LARGE, String::new())
        })
        .await;
        let audit = tempfile::tempdir().unwrap();
        let model = HttpModel::new(endpoint, "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                max_request_bytes: wire_cap,
                ..Default::default()
            })
            .unwrap()
            .with_audit_directory(audit.path().into());
        let data = tempfile::tempdir().unwrap();
        let engine = Engine::open(data.path(), Arc::new(model), Limits::default()).unwrap();
        let thread = budget_thread(&engine, Some(rounds)).await;
        engine
            .start(
                &thread.id,
                vec![Input::text("mandatory input ".repeat(200))],
            )
            .await
            .unwrap();
        let result = wait(&engine, &thread).await;
        let turn = result.turns.last().unwrap();
        assert_eq!(turn.status, TurnStatus::Failed);
        let outcome = turn.error.as_ref().unwrap().outcome.as_ref().unwrap();
        assert!(result.context_checkpoint.is_none());
        let attempts = std::fs::read_to_string(audit.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .count();
        rejected.push((
            outcome.code.clone(),
            outcome
                .details
                .as_ref()
                .and_then(|d| d["requestSent"].as_bool()),
            observed.load(Ordering::SeqCst),
            attempts,
        ));
        engine.shutdown().await;
        server.abort();
    }
    let expected = [false, false, true, true].map(|sent| {
        (
            String::from("MODEL_REQUEST_TOO_LARGE"),
            Some(sent),
            usize::from(sent),
            1,
        )
    });
    assert_eq!(rejected, expected);
}

#[tokio::test]
async fn upstream_byte_rejection_retries_after_a_smaller_checkpoint_is_committed() {
    use areal_engine::model::HttpModel;
    let observed = Arc::new(Mutex::new(Vec::new()));
    let requests = observed.clone();
    let (endpoint, server) = budget_endpoint(move |body| {
        let text = body["messages"].to_string();
        let (step, response) = if text.contains("Summarize this session prefix") {
            (
                "summary",
                budget_reply("Checkpoint of earlier byte evidence."),
            )
        } else if !text.contains("continue-with-checkpoint") {
            ("seed", budget_reply(&"reducible-record ".repeat(300)))
        } else if text.contains("Checkpoint of earlier byte evidence.")
            && !text.contains("reducible-record")
        {
            ("recovered", budget_reply("Verified after compaction."))
        } else {
            (
                "rejected",
                (axum::http::StatusCode::PAYLOAD_TOO_LARGE, String::new()),
            )
        };
        requests.lock().unwrap().push(step);
        response
    })
    .await;
    let data = tempfile::tempdir().unwrap();
    let model = HttpModel::new(endpoint, "fixture".into(), None).unwrap();
    let engine = Engine::open(data.path(), Arc::new(model), Limits::default()).unwrap();
    let thread = budget_thread(&engine, None).await;
    for prompt in ["read earlier record", "continue-with-checkpoint"] {
        engine
            .start(&thread.id, vec![Input::text(prompt)])
            .await
            .unwrap();
        let result = wait(&engine, &thread).await;
        assert_eq!(
            result.turns.last().unwrap().status,
            TurnStatus::Completed,
            "{:?}",
            result.turns.last().unwrap().error
        );
    }
    let state = engine.read(&thread.id, true).await.unwrap();
    assert_eq!(state.context_checkpoint.unwrap().compactions, 1);
    assert_eq!(
        *observed.lock().unwrap(),
        ["seed", "rejected", "summary", "recovered"]
    );
    engine.shutdown().await;
    server.abort();
}

#[tokio::test]
async fn a_short_checkpoint_can_fit_with_less_than_128_tokens_to_spare() {
    use areal_engine::model::{HttpModel, ModelOptions};
    async fn run(
        limit: usize,
        byte_trigger: usize,
    ) -> (TurnStatus, Vec<usize>, Option<Value>, Vec<&'static str>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let (endpoint, server) = budget_endpoint(move |body| {
            let messages = &body["messages"];
            let (kind, text) = if messages[0]["content"]
                .as_str()
                .unwrap()
                .starts_with("Summarize this session prefix")
            {
                ("summary", "Check A passed.".to_owned())
            } else if messages.to_string().contains("binding tail") {
                assert!(messages.to_string().contains("Check A passed."));
                ("final", "Done.".to_owned())
            } else {
                ("seed", "Historical check output. ".repeat(300))
            };
            requests.lock().unwrap().push(kind);
            budget_reply(&text)
        })
        .await;
        let data = tempfile::tempdir().unwrap();
        let model = HttpModel::new(endpoint, "fixture".into(), None)
            .unwrap()
            .with_options(ModelOptions {
                context_window_tokens: Some(limit + 2048),
                max_output_tokens: Some(2048),
                ..Default::default()
            })
            .unwrap();
        let engine = Engine::open(
            data.path(),
            Arc::new(model),
            Limits {
                context_output_reserve_tokens: 2048,
                context_window_bytes: byte_trigger,
                context_recent_bytes: 128,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = budget_thread(&engine, None).await;
        engine
            .start(&thread.id, vec![Input::text("seed")])
            .await
            .unwrap();
        assert_eq!(
            wait(&engine, &thread).await.turns[0].status,
            TurnStatus::Completed
        );
        let turn = engine
            .start(&thread.id, vec![Input::text("binding tail ".repeat(180))])
            .await
            .unwrap();
        let settled = wait(&engine, &thread).await;
        let rows: Vec<Value> = std::fs::read_dir(data.path().join("audit"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|p| p.extension().is_some_and(|ext| ext == "json"))
            .map(|p| serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap())
            .collect();
        let mut budgets: Vec<_> = rows
            .iter()
            .filter(|v| v["kind"] == "contextRequestBudget" && v["turnId"] == turn.id)
            .map(|v| v["rawEstimatedInputTokens"].as_u64().unwrap() as usize)
            .collect();
        budgets.sort_unstable_by(|a, b| b.cmp(a));
        let cp = rows
            .into_iter()
            .find(|v| v["kind"] == "contextCompactionCandidate");
        engine.shutdown().await;
        server.abort();
        let observed = seen.lock().unwrap().clone();
        (
            settled.turns.last().unwrap().status.clone(),
            budgets,
            cp,
            observed,
        )
    }
    // 先用字节保护取得完整候选的真实预检开销，避免把工具 schema 或固定提示大小写死在用例中。
    let (status, budgets, cp, observed) = run(120_000, 4096).await;
    assert_eq!(status, TurnStatus::Completed);
    assert_eq!(observed, ["seed", "summary", "final"]);
    let cp = cp.unwrap();
    assert!(cp["beforeBytes"].as_u64().unwrap() > cp["afterBytes"].as_u64().unwrap() + 1024);
    let limit = budgets.last().unwrap() + 32;
    assert!(budgets[0] > limit);
    // 同一任务移除字节触发；新窗口可保留完整用户约束并装入短摘要，只是没有 128 tokens 余量。
    let (status, budgets, cp, observed) = run(limit, 0).await;
    assert_eq!(
        status,
        TurnStatus::Completed,
        "limit={limit}, raw requests={budgets:?}, checkpoint={}, model requests={observed:?}",
        cp.is_some()
    );
    assert_eq!(observed, ["seed", "summary", "final"]);
    assert_eq!(cp.unwrap()["summaryBytes"], "Check A passed.".len());
    assert!(budgets[0] > limit && *budgets.last().unwrap() <= limit);
}

#[tokio::test]
async fn full_request_preflight_compacts_completed_tail_without_replaying_tools() {
    let (data, engine, model, host, thread) = fixture(limits(), false).await;
    engine
        .start(&thread.id, vec![Input::text(PROMPT)])
        .await
        .unwrap();
    let done = wait(&engine, &thread).await;
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert_eq!(host.calls.load(Ordering::SeqCst), 1);
    assert_eq!(done.context_checkpoint.as_ref().unwrap().compactions, 1);
    assert_eq!(
        request_context_count(&done),
        2,
        "only the two accepted solve requests may persist context"
    );
    {
        let requests = model.requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|(p, _)| *p == RequestPurpose::Summary)
                .count(),
            1
        );
        assert_eq!(
            requests
                .iter()
                .filter(|(p, _)| *p == RequestPurpose::Solve)
                .count(),
            2
        );
        let resumed = &requests.last().unwrap().1;
        assert!(
            resumed
                .iter()
                .any(|m| m.role == "user" && m.text_content() == PROMPT)
        );
        assert!(
            resumed
                .iter()
                .any(|m| m.text_content().contains("Observed the tool result"))
        );
        assert!(!resumed.iter().any(|m| m.role == "tool"));
    }
    let original = done
        .turns
        .iter()
        .flat_map(|t| &t.items)
        .find(|i| matches!(i, Item::DynamicToolCall { .. }))
        .unwrap();
    let original = serde_json::to_value(original).unwrap();
    assert_eq!(
        original["arguments"]["payload"].as_str().unwrap().len(),
        model.payload_bytes.load(Ordering::SeqCst)
    );
    engine.shutdown().await;
    drop(engine);
    let restored = Engine::open(data.path(), model, limits()).unwrap();
    let history = restored.read(&thread.id, true).await.unwrap();
    let record = history
        .turns
        .iter()
        .flat_map(|t| &t.items)
        .find(|i| matches!(i, Item::DynamicToolCall { .. }))
        .unwrap();
    assert_eq!(serde_json::to_value(record).unwrap(), original);
    restored.shutdown().await;
}

#[tokio::test]
async fn late_preflight_respects_manual_and_disabled_modes_without_phantom_context() {
    for enabled in [true, false] {
        let (_data, engine, model, host, thread) = fixture(
            Limits {
                context_compaction_enabled: enabled,
                context_auto_compaction: false,
                ..limits()
            },
            false,
        )
        .await;
        engine
            .start(&thread.id, vec![Input::text(PROMPT)])
            .await
            .unwrap();
        let done = wait(&engine, &thread).await;
        assert_eq!(done.turns.last().unwrap().status, TurnStatus::Failed);
        let outcome = done
            .turns
            .last()
            .unwrap()
            .error
            .as_ref()
            .unwrap()
            .outcome
            .as_ref()
            .unwrap();
        assert_eq!(outcome.code, "LLM_CONTEXT_WINDOW_EXCEEDED");
        assert_eq!(outcome.source, "core_context_budget");
        assert!(done.context_checkpoint.is_none());
        assert_eq!(model.requests.lock().unwrap().len(), 1);
        assert_eq!(host.calls.load(Ordering::SeqCst), 1);
        assert_eq!(request_context_count(&done), 1);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn irreducible_input_fails_without_sending_or_silently_dropping_constraints() {
    let (_data, engine, model, host, thread) = fixture(limits(), false).await;
    let prompt = "Preserve this exact constraint. ".repeat(3000);
    engine
        .start(&thread.id, vec![Input::text(&prompt)])
        .await
        .unwrap();
    let done = wait(&engine, &thread).await;
    assert_eq!(done.turns.last().unwrap().status, TurnStatus::Failed);
    assert_eq!(
        done.turns
            .last()
            .unwrap()
            .error
            .as_ref()
            .unwrap()
            .outcome
            .as_ref()
            .unwrap()
            .code,
        "LLM_CONTEXT_WINDOW_EXCEEDED"
    );
    assert!(done.context_checkpoint.is_none());
    assert!(model.requests.lock().unwrap().is_empty());
    assert_eq!(host.calls.load(Ordering::SeqCst), 0);
    assert_eq!(request_context_count(&done), 0);
    let original = done
        .turns
        .iter()
        .flat_map(|t| &t.items)
        .find_map(|i| match i {
            Item::UserMessage { content, .. } => Some(serde_json::to_value(content).unwrap()),
            _ => None,
        })
        .unwrap();
    assert_eq!(original[0]["text"], prompt);
    engine.shutdown().await;
}

#[tokio::test]
async fn user_steer_during_late_preflight_compaction_survives_the_rebuilt_request() {
    let (_data, engine, model, host, thread) = fixture(limits(), true).await;
    let active = engine
        .start(&thread.id, vec![Input::text(PROMPT)])
        .await
        .unwrap();
    let (started, release) = model.summary_gate.as_ref().unwrap();
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    let revision =
        "Latest correction: preserve the already accepted change; only report remaining work.";
    engine
        .steer(&thread.id, &active.id, vec![Input::text(revision)])
        .await
        .unwrap();
    release.notify_one();
    let done = wait(&engine, &thread).await;
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert_eq!(host.calls.load(Ordering::SeqCst), 1);
    assert_eq!(request_context_count(&done), 2);
    {
        let requests = model.requests.lock().unwrap();
        let resumed = &requests.last().unwrap().1;
        assert!(
            resumed
                .iter()
                .any(|m| m.role == "user" && m.text_content() == revision)
        );
        assert_eq!(requests.len(), 3);
    }
    let items = &done.turns.last().unwrap().items;
    let revision_index = items.iter().position(|i| matches!(i, Item::UserMessage { content, .. } if serde_json::to_string(content).unwrap().contains(revision))).unwrap();
    let final_context = items.iter().rposition(|i| matches!(i, Item::ModelContext { value, .. } if value["type"] == "areal_request_context")).unwrap();
    assert!(revision_index < final_context);
    engine.shutdown().await;
}

struct RecoveryCompaction {
    recovery_requests: AtomicUsize,
    summaries: AtomicUsize,
}

#[async_trait]
impl Model for RecoveryCompaction {
    fn name(&self) -> &str {
        "recovery-compaction-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat_for(
        &self,
        messages: Vec<Message>,
        _: Vec<Value>,
        purpose: RequestPurpose,
    ) -> anyhow::Result<AgentStream> {
        let event = if purpose == RequestPurpose::Summary {
            self.summaries.fetch_add(1, Ordering::SeqCst);
            ModelEvent::text("Previous reference inspection completed; no operation needs replay.")
        } else if !messages
            .iter()
            .any(|m| m.text_content() == "finish-recovery")
        {
            ModelEvent::text("Previously verified reference evidence. ".repeat(300))
        } else if self.recovery_requests.fetch_add(1, Ordering::SeqCst) == 0 {
            // 仍在窗口内的真实用量接近上限，下一次恢复请求需要压缩旧的已完成 Turn。
            return Ok(Box::pin(stream::iter([Ok(ModelEvent::Usage(
                ModelUsage {
                    input_tokens: 23900,
                    output_tokens: 0,
                    cached_input_tokens: 0,
                },
            ))])));
        } else {
            assert!(self.summaries.load(Ordering::SeqCst) > 0);
            assert!(
                messages.iter().any(|m| {
                    m.role == "user"
                        && m.text_content()
                            .contains("Your last response contained no visible answer")
                }),
                "rebuilding after compaction must preserve the unconsumed recovery hint"
            );
            ModelEvent::text("Verified recovery without repeating work.")
        };
        Ok(Box::pin(stream::iter([
            Ok(event),
            Ok(ModelEvent::Usage(ModelUsage {
                input_tokens: 100,
                output_tokens: 1,
                cached_input_tokens: 0,
            })),
        ])))
    }
}

#[tokio::test]
async fn recovery_hint_survives_request_rebuild_after_compaction() {
    let data = tempfile::tempdir().unwrap();
    let model = Arc::new(RecoveryCompaction {
        recovery_requests: AtomicUsize::new(0),
        summaries: AtomicUsize::new(0),
    });
    let engine = Engine::open(
        data.path(),
        model.clone(),
        Limits {
            max_completion_retries: 0,
            max_empty_completion_retries: 1,
            ..limits()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("seed-history")])
        .await
        .unwrap();
    assert_eq!(
        wait(&engine, &thread).await.turns[0].status,
        TurnStatus::Completed
    );
    engine
        .start(&thread.id, vec![Input::text("finish-recovery")])
        .await
        .unwrap();
    let done = wait(&engine, &thread).await;
    engine.shutdown().await;
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert_eq!(model.recovery_requests.load(Ordering::SeqCst), 2);
    assert_eq!(model.summaries.load(Ordering::SeqCst), 1);
    assert!(
        done.turns
            .last()
            .unwrap()
            .usage
            .as_ref()
            .unwrap()
            .input_tokens
            >= 24100
    );
}

#[tokio::test]
async fn truncated_or_budget_exceeding_summary_retries_concisely_and_settled_margin_avoids_false_death()
 {
    use axum::{Json, Router, routing::post};
    // 场景 1：模拟 RL 推理模型首次摘要思维链打满 16384 输出上限（finish_reason=length + 末次 usage），
    // 第二次收到精简重试指令后输出合法检查点并完整保留两次用量；审计日志记录真实截断原因而非 FinalUsageError 标记。
    let summary_calls = Arc::new(AtomicUsize::new(0));
    let seen_summary = summary_calls.clone();
    let app = Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let seen_summary = seen_summary.clone();
            async move {
                let messages = request["messages"].as_array().unwrap();
                let is_summary = messages.first().and_then(|m| m["content"].as_str()).is_some_and(|text| {
                    text.starts_with("Summarize this session prefix for continuation.")
                });
                if is_summary {
                    let attempt = seen_summary.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        let body = "data: {\"id\":\"s0\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"long chain of thought\"},\"finish_reason\":\"length\"}],\"usage\":{\"prompt_tokens\":420,\"completion_tokens\":16384}}\n\ndata: [DONE]\n\n";
                        return ([("content-type", "text/event-stream")], body.to_owned());
                    }
                    let has_retry_guidance = messages.iter().any(|m| {
                        m["content"]
                            .as_str()
                            .is_some_and(|text| text.contains("Internal compaction retry"))
                    });
                    assert!(
                        has_retry_guidance,
                        "second summary attempt must carry compaction retry guidance: {messages:?}"
                    );
                    let body = "data: {\"id\":\"s1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Checkpoint: preserved original API and completed record read; finish verification next.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":430,\"completion_tokens\":64}}\n\ndata: [DONE]\n\n";
                    return ([("content-type", "text/event-stream")], body.to_owned());
                }
                let has_tool = messages.iter().any(|m| m["role"] == "tool");
                let has_checkpoint = messages
                    .iter()
                    .any(|m| m["content"].as_str().is_some_and(|t| t.contains("Checkpoint: preserved original API")));
                let body = if !has_tool && !has_checkpoint {
                    let call = json!({
                        "id": "r0",
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "tool_calls": [{
                                    "index": 0,
                                    "id": "call-record",
                                    "type": "function",
                                    "function": {
                                        "name": "read_record",
                                        "arguments": json!({"payload": "x".repeat(4500)}).to_string()
                                    }
                                }]
                            },
                            "finish_reason": "tool_calls"
                        }],
                        "usage": {"prompt_tokens": 22500, "completion_tokens": 120}
                    });
                    format!("data: {call}\n\ndata: [DONE]\n\n")
                } else {
                    "data: {\"id\":\"r1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed after concise retry.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":900,\"completion_tokens\":12}}\n\ndata: [DONE]\n\n".to_owned()
                };
                ([("content-type", "text/event-stream")], body)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let http = Arc::new(
        areal_engine::model::HttpModel::new(endpoint, "rl-thinking-fixture".into(), None)
            .unwrap()
            .with_options(areal_engine::model::ModelOptions {
                context_window_tokens: Some(26000),
                max_output_tokens: Some(2000),
                ..Default::default()
            })
            .unwrap(),
    );
    let host = Arc::new(RecordHost::default());
    let engine = Engine::open(data.path(), http, limits()).unwrap();
    let thread = engine
        .create_with_tools(
            "/workspace".into(),
            vec![ToolDefinition {
                name: "read_record".into(),
                description: "Read a record once".into(),
                input_schema: json!({"type":"object","properties":{"payload":{"type":"string"}},"required":["payload"]}),
                output_schema: None,
            }],
            host.clone(),
        )
        .await
        .unwrap();
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread.id,
                "expectedRevision": 1,
                "options": {"automaticSessionName": false}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text(PROMPT)])
        .await
        .unwrap();
    let done = wait(&engine, &thread).await;
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert_eq!(summary_calls.load(Ordering::SeqCst), 2);
    assert_eq!(host.calls.load(Ordering::SeqCst), 1);
    let cp = done.context_checkpoint.as_ref().unwrap();
    assert_eq!(cp.usage.output_tokens, 16384 + 64);
    let mut attempts: Vec<Value> = std::fs::read_dir(data.path().join("audit"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .map(|path| serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap())
        .filter(|audit| audit["kind"] == "contextSummary" && audit["threadId"] == thread.id)
        .collect();
    attempts.sort_by_key(|audit| audit["attempt"].as_u64().unwrap());
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0]["attempt"], 1);
    assert_eq!(attempts[0]["error"], "model stopped with reason: length");
    assert_eq!(attempts[0]["usage"]["outputTokens"], 16384);
    assert_eq!(attempts[1]["attempt"], 2);
    assert!(attempts[1]["error"].is_null());
    assert_eq!(attempts[1]["usage"]["outputTokens"], 64);
    engine.shutdown().await;
    server.abort();

    // 场景 2：当净节省字节小于 16 KiB（例如 ~3000B）且首次摘要返回 5000B 时，必须进入第二次精简重试而非直接失败。
    struct NetSavingRetryModel {
        summaries: AtomicUsize,
    }
    #[async_trait]
    impl Model for NetSavingRetryModel {
        fn name(&self) -> &str {
            "net-saving-retry"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat_for(
            &self,
            _: Vec<Message>,
            _: Vec<Value>,
            purpose: RequestPurpose,
        ) -> anyhow::Result<AgentStream> {
            if purpose == RequestPurpose::Summary {
                let attempt = self.summaries.fetch_add(1, Ordering::SeqCst);
                let text = if attempt == 0 {
                    "Valid text exceeding net saving budget. ".repeat(140)
                } else {
                    "Concise checkpoint within net saving budget.".to_owned()
                };
                return Ok(Box::pin(stream::iter([Ok(ModelEvent::text(text))])));
            }
            Ok(Box::pin(stream::iter([Ok(ModelEvent::text(
                "historical observation ".repeat(160),
            ))])))
        }
    }
    let dir2 = tempfile::tempdir().unwrap();
    let model2 = Arc::new(NetSavingRetryModel {
        summaries: AtomicUsize::new(0),
    });
    let engine2 = Engine::open(
        dir2.path(),
        model2.clone(),
        Limits {
            context_auto_compaction: false,
            context_recent_bytes: 256,
            ..Limits::default()
        },
    )
    .unwrap();
    let t2 = engine2.create("/workspace".into()).await.unwrap();
    for p in ["step-1", "step-2"] {
        engine2.start(&t2.id, vec![Input::text(p)]).await.unwrap();
        assert_eq!(
            wait(&engine2, &t2).await.turns.last().unwrap().status,
            TurnStatus::Completed
        );
    }
    engine2
        .context_compact(t2.id.clone())
        .await
        .expect("second concise summary attempt should satisfy net saving budget");
    assert_eq!(model2.summaries.load(Ordering::SeqCst), 2);
    engine2.shutdown().await;

    // 场景 3：+10% 校准安全垫触发预检压缩，但摘要失败时若“已结算真实输入 + 保守增量”仍 <= input_limit，
    // 保留旧 checkpoint 继续求解完成；反之若真实输入 + 增量已超过 input_limit，仍须拒绝发送。
    for (settled_input, should_complete) in [(22_000u64, true), (23_600u64, false)] {
        struct CalibratedMarginModel {
            settled_input: u64,
            solve_calls: AtomicUsize,
            summary_calls: AtomicUsize,
        }
        #[async_trait]
        impl Model for CalibratedMarginModel {
            fn name(&self) -> &str {
                "calibrated-margin"
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                unreachable!()
            }
            async fn chat_for(
                &self,
                _: Vec<Message>,
                _: Vec<Value>,
                purpose: RequestPurpose,
            ) -> anyhow::Result<AgentStream> {
                if purpose == RequestPurpose::Summary {
                    self.summary_calls.fetch_add(1, Ordering::SeqCst);
                    anyhow::bail!("model HTTP status 400 Bad Request");
                }
                let round = self.solve_calls.fetch_add(1, Ordering::SeqCst);
                let event = if round == 0 {
                    ModelEvent::ToolCall(ToolCall {
                        id: "margin-op".into(),
                        name: "read_record".into(),
                        arguments: json!({"payload": "x".repeat(1800)}).to_string(),
                    })
                } else {
                    ModelEvent::text("Completed within real context window.")
                };
                Ok(Box::pin(stream::iter([
                    Ok(event),
                    Ok(ModelEvent::Usage(ModelUsage {
                        input_tokens: self.settled_input,
                        output_tokens: 10,
                        cached_input_tokens: 0,
                    })),
                ])))
            }
        }
        let dir3 = tempfile::tempdir().unwrap();
        let model3 = Arc::new(CalibratedMarginModel {
            settled_input,
            solve_calls: AtomicUsize::new(0),
            summary_calls: AtomicUsize::new(0),
        });
        let host3 = Arc::new(RecordHost::default());
        let engine3 = Engine::open(dir3.path(), model3.clone(), limits()).unwrap();
        let t3 = engine3
            .create_with_tools(
                "/workspace".into(),
                vec![ToolDefinition {
                    name: "read_record".into(),
                    description: "Read a record once".into(),
                    input_schema: json!({"type":"object","properties":{"payload":{"type":"string"}},"required":["payload"]}),
                    output_schema: None,
                }],
                host3,
            )
            .await
            .unwrap();
        engine3
            .configure_thread(
                serde_json::from_value(json!({
                    "threadId": t3.id,
                    "expectedRevision": 1,
                    "options": {"automaticSessionName": false}
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        engine3
            .start(&t3.id, vec![Input::text(PROMPT)])
            .await
            .unwrap();
        let done3 = wait(&engine3, &t3).await;
        assert_eq!(model3.summary_calls.load(Ordering::SeqCst), 1);
        if should_complete {
            assert_eq!(
                done3.turns.last().unwrap().status,
                TurnStatus::Completed,
                "{:?}",
                done3.turns.last().unwrap().error
            );
            assert_eq!(model3.solve_calls.load(Ordering::SeqCst), 2);
        } else {
            assert_eq!(done3.turns.last().unwrap().status, TurnStatus::Failed);
            assert_eq!(model3.solve_calls.load(Ordering::SeqCst), 1);
        }
        engine3.shutdown().await;
    }
}

#[tokio::test]
async fn reactive_overflow_on_smaller_upstream_window_and_media_byte_cap_adapt_and_complete() {
    use axum::{Json, Router, routing::post};
    // 场景 A：未知自定义模型回退到 128K 默认窗口（target=68812），但真实上游 SGLang 仅支持 ~6000 tokens；
    // 被动捕获 context_length_exceeded 后必须按实测溢出水位收紧压缩目标与摘要输入上限，不能保留 65K+ 二次撞墙。
    let app = Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| async move {
            let wire_chars: usize = serde_json::to_string(&request["messages"])
                .unwrap_or_default()
                .len();
            if wire_chars > 26_000 {
                return (
                    axum::http::StatusCode::BAD_REQUEST,
                    [("content-type", "application/json")],
                    json!({"error":{"code":"context_length_exceeded","type":"invalid_request_error","message":"maximum context length exceeded"}}).to_string(),
                );
            }
            let messages = request["messages"].as_array().unwrap();
            let is_summary = messages.first().and_then(|m| m["content"].as_str()).is_some_and(|text| {
                text.starts_with("Summarize this session prefix for continuation.")
            });
            if is_summary {
                let body = "data: {\"id\":\"sum\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Checkpoint: condensed earlier records within upstream window.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1200,\"completion_tokens\":30}}\n\ndata: [DONE]\n\n";
                return (
                    axum::http::StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    body.to_owned(),
                );
            }
            let tool_results = messages.iter().filter(|m| m["role"] == "tool").count();
            let has_checkpoint = messages
                .iter()
                .any(|m| m["content"].as_str().is_some_and(|t| t.contains("Checkpoint: condensed earlier records")));
            let body = if !has_checkpoint && tool_results < 3 {
                let call = json!({
                    "id": format!("step-{tool_results}"),
                    "choices": [{
                        "index": 0,
                        "delta": {
                            "tool_calls": [{
                                "index": 0,
                                "id": format!("call-{tool_results}"),
                                "type": "function",
                                "function": {
                                    "name": "read_record",
                                    "arguments": json!({"payload": "y".repeat(4200)}).to_string()
                                }
                            }]
                        },
                        "finish_reason": "tool_calls"
                    }],
                    "usage": {"prompt_tokens": 1500 + tool_results * 1500, "completion_tokens": 40}
                });
                format!("data: {call}\n\ndata: [DONE]\n\n")
            } else {
                "data: {\"id\":\"done\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed on smaller upstream window.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1800,\"completion_tokens\":10}}\n\ndata: [DONE]\n\n".to_owned()
            };
            (
                axum::http::StatusCode::OK,
                [("content-type", "text/event-stream")],
                body,
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let http = Arc::new(
        areal_engine::model::HttpModel::new(endpoint, "custom-6k-sglang".into(), None).unwrap(),
    );
    let host = Arc::new(RecordHost::default());
    // 保持默认 128K 窗口配置，验证未配置 contextWindowTokens 的私有小窗口部署自动收敛。
    let engine = Engine::open(data.path(), http, Limits::default()).unwrap();
    let thread = engine
        .create_with_tools(
            "/workspace".into(),
            vec![ToolDefinition {
                name: "read_record".into(),
                description: "Read a record once".into(),
                input_schema: json!({"type":"object","properties":{"payload":{"type":"string"}},"required":["payload"]}),
                output_schema: None,
            }],
            host,
        )
        .await
        .unwrap();
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread.id,
                "expectedRevision": 1,
                "options": {"automaticSessionName": false}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text(PROMPT)])
        .await
        .unwrap();
    let done = wait(&engine, &thread).await;
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert!(done.context_checkpoint.is_some());
    engine.shutdown().await;
    server.abort();

    // 场景 B：1M 大窗口模型（context_window_bytes=0）累积多张 data:image 内联截图，
    // token 估算远低于 1M，但请求序列化字节逼近/超过 max_request_bytes 时自动压缩旧附件而不报 MODEL_REQUEST_TOO_LARGE。
    let app_media = Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| async move {
            let messages = request["messages"].as_array().unwrap();
            let is_summary = messages.first().and_then(|m| m["content"].as_str()).is_some_and(|text| {
                text.starts_with("Summarize this session prefix for continuation.")
            });
            let text = if is_summary {
                "Checkpoint: earlier screenshots inspected; focus on latest image."
            } else {
                "Inspected screenshot."
            };
            let body = format!(
                "data: {{\"id\":\"m\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{text:?}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":500,\"completion_tokens\":8}}}}\n\ndata: [DONE]\n\n"
            );
            ([("content-type", "text/event-stream")], body)
        }),
    );
    let listener_media = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint_media = format!("http://{}/", listener_media.local_addr().unwrap());
    let server_media =
        tokio::spawn(async move { axum::serve(listener_media, app_media).await.unwrap() });
    let dir_media = tempfile::tempdir().unwrap();
    let model_media = Arc::new(
        areal_engine::model::HttpModel::new(endpoint_media, "qwen3.8-max".into(), None)
            .unwrap()
            .with_options(areal_engine::model::ModelOptions {
                context_window_tokens: Some(1_000_000),
                max_request_bytes: 80 * 1024,
                ..Default::default()
            })
            .unwrap(),
    );
    let engine_media = Engine::open(dir_media.path(), model_media, Limits::default()).unwrap();
    let thread_media = engine_media.create("/workspace".into()).await.unwrap();
    engine_media
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread_media.id,
                "expectedRevision": 1,
                "options": {"automaticSessionName": false}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let img_url = format!("data:image/png;base64,{}", "A".repeat(20 * 1024));
    for step in 0..3 {
        engine_media
            .start(
                &thread_media.id,
                vec![
                    Input::text(format!("inspect screenshot {step}")),
                    Input::Image {
                        url: img_url.clone(),
                        detail: None,
                    },
                ],
            )
            .await
            .unwrap();
        let settled = wait(&engine_media, &thread_media).await;
        assert_eq!(
            settled.turns.last().unwrap().status,
            TurnStatus::Completed,
            "step {step} failed: {:?}",
            settled.turns.last().unwrap().error
        );
    }
    let final_state = engine_media.read(&thread_media.id, true).await.unwrap();
    assert!(
        final_state.context_checkpoint.is_some(),
        "wire byte budget must compact historical inline media before MODEL_REQUEST_TOO_LARGE"
    );
    engine_media.shutdown().await;
    server_media.abort();
}

#[tokio::test]
async fn large_steer_during_summary_commits_prefix_checkpoint_and_replans_second_compaction() {
    let (_data, engine, model, host, thread) = fixture(
        Limits {
            context_recent_tokens: 4000,
            ..limits()
        },
        true,
    )
    .await;
    // 先铺垫一轮已完成历史，使第二轮首次压缩保留近期工具轮次（cut 在首轮与次轮之间）。
    engine
        .start(&thread.id, vec![Input::text("seed earlier history")])
        .await
        .unwrap();
    let (started, release) = model.summary_gate.as_ref().unwrap();
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    release.notify_one();
    let seeded = wait(&engine, &thread).await;
    assert_eq!(seeded.turns.last().unwrap().status, TurnStatus::Completed);
    model.requests.lock().unwrap().clear();

    let active = engine
        .start(&thread.id, vec![Input::text(PROMPT)])
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .unwrap();
    // 摘要进行期间收到较大 steer，使得“首次摘要保留的近期轮次 + 新 steer”超过 input_limit，
    // 但二次压缩将近期已结算轮次一并归档后即可装入窗口。
    let big_steer = format!(
        "Additional user revision during slow summary: {}",
        "preserve constraint ".repeat(550)
    );
    engine
        .steer(&thread.id, &active.id, vec![Input::text(&big_steer)])
        .await
        .unwrap();
    release.notify_one();
    // 若触发二次摘要，同样放行 summary_gate。
    let release_clone = model.clone();
    let releaser = tokio::spawn(async move {
        if let Some((s, r)) = &release_clone.summary_gate {
            while tokio::time::timeout(Duration::from_millis(500), s.notified())
                .await
                .is_ok()
            {
                r.notify_one();
            }
        }
    });
    let done = wait(&engine, &thread).await;
    releaser.abort();
    assert_eq!(
        done.turns.last().unwrap().status,
        TurnStatus::Completed,
        "{:?}",
        done.turns.last().unwrap().error
    );
    assert_eq!(host.calls.load(Ordering::SeqCst), 2);
    assert!(done.context_checkpoint.as_ref().unwrap().compactions >= 2);
    engine.shutdown().await;
}

#[tokio::test]
async fn stubborn_rl_summary_truncation_shrinks_quoted_evidence_on_retry() {
    use axum::{Json, Router, routing::post};
    let summary_payloads = Arc::new(Mutex::new(Vec::<(u64, String)>::new()));
    let recorded_payloads = summary_payloads.clone();
    let app = Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let recorded_payloads = recorded_payloads.clone();
            async move {
                let messages = request["messages"].as_array().unwrap();
                let is_summary = messages
                    .first()
                    .and_then(|m| m["content"].as_str())
                    .is_some_and(|text| {
                        text.starts_with("Summarize this session prefix for continuation.")
                    });
                if is_summary {
                    let max_completion = request["max_completion_tokens"].as_u64().unwrap_or(0);
                    let evidence = messages[1]["content"].as_str().unwrap_or("").to_owned();
                    let size = evidence.len();
                    recorded_payloads
                        .lock()
                        .unwrap()
                        .push((max_completion, evidence));
                    // 模拟未做摘要对齐的 RL 长思考权重：首次喂入全量 >36 KiB JSON 且输出限 16384 时打满截断；
                    // 第二次重试自动收缩证据至 <=36 KiB 并解锁模型配置的 max_output_tokens=32768 后顺利收敛。
                    if size > 36_000 || max_completion < 32_768 {
                        let body = "data: {\"id\":\"s-big\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"exhaustive audit over massive json\"},\"finish_reason\":\"length\"}],\"usage\":{\"prompt_tokens\":18000,\"completion_tokens\":16384}}\n\ndata: [DONE]\n\n";
                        return ([("content-type", "text/event-stream")], body.to_owned());
                    }
                    let body = "data: {\"id\":\"s-fit\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Checkpoint: HEAD_BINDING_CONSTRAINT preserved and PREFIX_TAIL_PROGRESS verified.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":8500,\"completion_tokens\":90}}\n\ndata: [DONE]\n\n";
                    return ([("content-type", "text/event-stream")], body.to_owned());
                }
                let turn_inputs = messages.iter().filter(|m| m["role"] == "user").count();
                let content = match turn_inputs {
                    1 => format!("HEAD_BINDING_CONSTRAINT {}", "initial analysis ".repeat(900)),
                    2 => "middle exploration log ".repeat(1100),
                    3 => format!("{} PREFIX_TAIL_PROGRESS", "prefix closing check ".repeat(900)),
                    _ => "retained recent turn".to_owned(),
                };
                let body = format!(
                    "data: {{\"id\":\"solve-{turn_inputs}\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":{content:?}}},\"finish_reason\":\"stop\"}}],\"usage\":{{\"prompt_tokens\":4000,\"completion_tokens\":400}}}}\n\ndata: [DONE]\n\n"
                );
                ([("content-type", "text/event-stream")], body)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let http = Arc::new(
        areal_engine::model::HttpModel::new(endpoint, "custom-rl-step9".into(), None)
            .unwrap()
            .with_options(areal_engine::model::ModelOptions {
                max_output_tokens: Some(32_768),
                ..Default::default()
            })
            .unwrap(),
    );
    let engine = Engine::open(
        data.path(),
        http,
        Limits {
            context_auto_compaction: false,
            context_recent_bytes: 256,
            network_retry_mode: areal_config::NetworkRetryMode::Bounded,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread.id,
                "expectedRevision": 1,
                "options": {"automaticSessionName": false}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    for idx in 0..4 {
        engine
            .start(&thread.id, vec![Input::text(format!("step-{idx}"))])
            .await
            .unwrap();
        assert_eq!(
            wait(&engine, &thread).await.turns.last().unwrap().status,
            TurnStatus::Completed
        );
    }
    engine
        .context_compact(thread.id.clone())
        .await
        .expect("truncation retry must shrink large summary input, unlock model max_output_tokens, and succeed");
    let payloads = summary_payloads.lock().unwrap().clone();
    assert_eq!(payloads.len(), 2);
    assert_eq!(payloads[0].0, 16_384);
    assert!(
        payloads[0].1.len() > 36_000,
        "first payload len={}",
        payloads[0].1.len()
    );
    assert_eq!(payloads[1].0, 32_768);
    assert!(
        payloads[1].1.len() <= 36_000,
        "second payload len={}",
        payloads[1].1.len()
    );
    assert!(
        payloads[1].1.contains("HEAD_BINDING_CONSTRAINT")
            && payloads[1].1.contains("PREFIX_TAIL_PROGRESS")
            && payloads[1].1.contains("[omitted]"),
        "shrunk retry evidence must preserve head and tail around omitted middle"
    );
    let after = engine.read(&thread.id, true).await.unwrap();
    assert!(
        after
            .context_checkpoint
            .as_ref()
            .unwrap()
            .summary
            .contains("HEAD_BINDING_CONSTRAINT")
    );
    engine.shutdown().await;
    server.abort();
}

#[tokio::test]
async fn soft_compaction_uses_chat_preflight_and_cools_down_failed_summaries() {
    use areal_engine::model::HttpModel;
    for (target, reject, no_prefix) in [
        (16_000, false, false),
        (16_000, true, false),
        (1_000, false, false),
        (16_000, false, true),
    ] {
        let summaries = Arc::new(AtomicUsize::new(0));
        let calls = summaries.clone();
        let (endpoint, server) = budget_endpoint(move |body| {
            let messages = body["messages"].to_string();
            if messages.contains("Summarize this session prefix") {
                calls.fetch_add(1, Ordering::SeqCst);
                if reject {
                    return (
                        axum::http::StatusCode::OK,
                        "data: {\"error\":{\"code\":\"bad_gateway\"}}\n\n".into(),
                    );
                }
                return budget_reply("Earlier record was verified.");
            }
            if no_prefix || messages.contains("current task") {
                budget_reply("Done.")
            } else {
                budget_reply(&"observed record ".repeat(2500))
            }
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            dir.path(),
            Arc::new(HttpModel::new(endpoint, "fixture".into(), None).unwrap()),
            Limits {
                context_window_tokens: 128_000,
                context_soft_trigger_tokens: 20_000,
                context_soft_target_tokens: target,
                ..Default::default()
            },
        )
        .unwrap();
        let thread = budget_thread(&engine, None).await;
        let seed = if no_prefix {
            "mandatory input ".repeat(2400)
        } else {
            "seed evidence".into()
        };
        for prompt in [seed.as_str(), "current task", "current task follow-up"] {
            engine
                .start(&thread.id, vec![Input::text(prompt)])
                .await
                .unwrap();
            let settled = wait(&engine, &thread).await;
            assert_eq!(
                settled.turns.last().unwrap().status,
                TurnStatus::Completed,
                "{:?}",
                settled.turns.last().unwrap().error
            );
        }
        let rows = std::fs::read_dir(dir.path().join("audit"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|s| s == "json"))
            .map(|p| serde_json::from_slice::<Value>(&std::fs::read(p).unwrap()).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            summaries.load(Ordering::SeqCst),
            usize::from(target == 16_000 && !no_prefix),
            "{:?}",
            rows.iter()
                .filter(|v| v["kind"] == "contextCompactionDecision")
                .collect::<Vec<_>>()
        );
        let result = engine.read(&thread.id, true).await.unwrap();
        if reject || no_prefix || target == 1_000 {
            assert!(result.context_checkpoint.is_none());
            assert!(
                rows.iter()
                    .any(|v| v["kind"] == "contextCompactionDecision" && v["softCooldown"] == true)
            );
        } else {
            assert_eq!(result.context_checkpoint.unwrap().compactions, 1);
            let saved = rows
                .iter()
                .find(|v| v["kind"] == "contextCompactionCandidate")
                .unwrap();
            assert_eq!(saved["trigger"], "soft");
            assert_eq!(saved["targetTokens"], target);
            assert!(saved["afterEstimatedTokens"].as_u64().unwrap() <= target as u64);
        }
        engine.shutdown().await;
        server.abort();
    }
}

#[tokio::test]
async fn squeezed_physical_window_length_stop_and_vllm_stream_overflow_compact_without_deadlock() {
    use areal_engine::model::HttpModel;

    // 实验 1 & 2：配置 1M 窗口但后端实际为 256K (262,140) 物理窗口 ——
    // 无论后端返回短输出 finish_reason="length" (261,858 + 282 = 262,140)，
    // 还是在 HTTP 200 SSE 流中返回 vLLM BadRequestError (code=400 + maximum context length)，
    // Core 都必须立即触发上下文压缩自愈，绝不反向追加 +57 tokens recovery_hint 死锁会话。
    for stream_error_mode in [false, true] {
        let summaries = Arc::new(AtomicUsize::new(0));
        let recovery_hints_seen = Arc::new(AtomicUsize::new(0));
        let solve_attempts = Arc::new(AtomicUsize::new(0));
        let summaries_ref = summaries.clone();
        let hints_ref = recovery_hints_seen.clone();
        let solve_ref = solve_attempts.clone();

        let (endpoint, server) = budget_endpoint(move |body| {
            let messages = body["messages"].to_string();
            if messages.contains("The previous model completion was discarded") {
                hints_ref.fetch_add(1, Ordering::SeqCst);
            }
            if messages.contains("Summarize this session prefix") {
                summaries_ref.fetch_add(1, Ordering::SeqCst);
                return budget_reply("Checkpoint: S1 story and S2 character prompts verified.");
            }
            let n = solve_ref.fetch_add(1, Ordering::SeqCst);
            if messages.contains("trigger-256k-wall") && !messages.contains("Checkpoint: S1 story") {
                if stream_error_mode {
                    let err = json!({
                        "error": {
                            "message": "This model's maximum context length is 262144 tokens. However, your messages resulted in 262172 tokens.",
                            "type": "BadRequestError",
                            "param": null,
                            "code": 400
                        }
                    });
                    return (
                        axum::http::StatusCode::OK,
                        format!("event: error\ndata: {err}\n\n"),
                    );
                }
                let event = json!({
                    "choices": [{
                        "index": 0,
                        "delta": {"content": "<think> squeezed by 256K ceiling"},
                        "finish_reason": "length"
                    }],
                    "usage": {"prompt_tokens": 261_858, "completion_tokens": 282}
                });
                return (
                    axum::http::StatusCode::OK,
                    format!("data: {event}\n\ndata: [DONE]\n\n"),
                );
            }
            budget_reply(&format!("round-{n}-settled {}", "record ".repeat(200)))
        })
        .await;

        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            dir.path(),
            Arc::new(HttpModel::new(endpoint, "areal_3d_self_improve".into(), None).unwrap()),
            Limits {
                context_window_tokens: 1_000_000,
                context_output_reserve_tokens: 16_384,
                ..Default::default()
            },
        )
        .unwrap();
        let thread = budget_thread(&engine, None).await;
        for prompt in [
            "step-1 seed history",
            "step-2 more context",
            "trigger-256k-wall",
        ] {
            engine
                .start(&thread.id, vec![Input::text(prompt)])
                .await
                .unwrap();
            let settled = wait(&engine, &thread).await;
            assert_eq!(
                settled.turns.last().unwrap().status,
                TurnStatus::Completed,
                "mode={stream_error_mode} failed: {:?}",
                settled.turns.last().unwrap().error
            );
        }
        assert_eq!(
            recovery_hints_seen.load(Ordering::SeqCst),
            0,
            "mode={stream_error_mode}: must never append +57 token recovery_hint on physical window squeeze"
        );
        assert_eq!(
            summaries.load(Ordering::SeqCst),
            1,
            "mode={stream_error_mode}: must compact exactly once to escape 256K ceiling"
        );
        let final_thread = engine.read(&thread.id, true).await.unwrap();
        assert!(final_thread.context_checkpoint.is_some());

        // 跨 Turn 记忆验证：同一会话后续新 Turn 若输入再次超过已学到的物理天花板，
        // 必须在发送前主动触发预检压缩，而不再白发一次超限请求撞墙。
        if !stream_error_mode {
            let huge_follow_up = format!("follow-up-after-ceiling {}", "detail ".repeat(220));
            engine
                .start(&thread.id, vec![Input::text(&huge_follow_up)])
                .await
                .unwrap();
            let settled_next = wait(&engine, &thread).await;
            assert_eq!(
                settled_next.turns.last().unwrap().status,
                TurnStatus::Completed
            );
            assert!(
                summaries.load(Ordering::SeqCst) >= 2,
                "subsequent turn must proactively preflight-compact against learned physical ceiling"
            );
        }
        engine.shutdown().await;
        server.abort();
    }

    // 实验 3（反例）：输入很小而单次输出真的达到 max_output_tokens (15,000 >= 16,384 / 2) 触发 length 时，
    // 绝不误触发上下文压缩，而是保持原有 recovery_hint 截断恢复机制。
    let summaries = Arc::new(AtomicUsize::new(0));
    let hints = Arc::new(AtomicUsize::new(0));
    let summaries_ref = summaries.clone();
    let hints_ref = hints.clone();
    let (endpoint, server) = budget_endpoint(move |body| {
        let messages = body["messages"].to_string();
        if messages.contains("Summarize this session prefix") {
            summaries_ref.fetch_add(1, Ordering::SeqCst);
            return budget_reply("unexpected summary");
        }
        if messages.contains("The previous model completion was discarded") {
            hints_ref.fetch_add(1, Ordering::SeqCst);
            return budget_reply("Recovered with concise output.");
        }
        if messages.contains("genuine-long-output") {
            let event = json!({
                "choices": [{
                    "index": 0,
                    "delta": {"content": "long generation..."},
                    "finish_reason": "length"
                }],
                "usage": {"prompt_tokens": 12_000, "completion_tokens": 15_500}
            });
            return (
                axum::http::StatusCode::OK,
                format!("data: {event}\n\ndata: [DONE]\n\n"),
            );
        }
        budget_reply("seed ok")
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(HttpModel::new(endpoint, "areal_3d_self_improve".into(), None).unwrap()),
        Limits {
            context_window_tokens: 1_000_000,
            context_output_reserve_tokens: 16_384,
            ..Default::default()
        },
    )
    .unwrap();
    let thread = budget_thread(&engine, None).await;
    for prompt in ["seed", "genuine-long-output"] {
        engine
            .start(&thread.id, vec![Input::text(prompt)])
            .await
            .unwrap();
        let settled = wait(&engine, &thread).await;
        assert_eq!(settled.turns.last().unwrap().status, TurnStatus::Completed);
    }
    assert_eq!(summaries.load(Ordering::SeqCst), 0);
    assert_eq!(hints.load(Ordering::SeqCst), 1);
    engine.shutdown().await;
    server.abort();
}
