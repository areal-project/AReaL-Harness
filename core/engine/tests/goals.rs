use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, RequestPurpose, ToolCall},
};
use areal_protocol::{Input, ModelUsage, goals::*};
use async_trait::async_trait;
use futures_util::stream;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

fn session_name_reply(messages: &[Message], tools: &[Value]) -> Option<ModelStream> {
    if !messages.iter().any(|message| {
        message
            .text_content()
            .starts_with("Generate a concise semantic session title")
    }) {
        return None;
    }
    assert!(tools.is_empty(), "session naming must not receive tools");
    Some(Box::pin(stream::iter([Ok(ModelEvent::TextDelta(
        "Goal fixture".into(),
    ))])))
}

struct Fixture {
    calls: AtomicUsize,
    report: bool,
    usage: bool,
    child: bool,
}
#[async_trait]
impl Model for Fixture {
    fn name(&self) -> &str {
        "goal-fixture"
    }
    async fn stream(&self, m: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.chat(m, vec![]).await
    }
    async fn chat_limited(
        &self,
        m: Vec<Message>,
        t: Vec<Value>,
        _: RequestPurpose,
        cap: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        assert!(cap.is_none_or(|n| n > 0));
        self.chat(m, t).await
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let has = |name: &str| tools.iter().any(|t| t["function"]["name"] == name);
        let view: Option<Value> = messages
            .iter()
            .rev()
            .filter_map(|m| {
                m.text_content()
                    .split("Current authoritative goal: ")
                    .nth(1)
                    .and_then(|s| serde_json::from_str(s).ok())
            })
            .next();
        let mut out = vec![Ok(ModelEvent::reasoning("inspect goal progress"))];
        if self.child && call == 0 {
            assert!(has("agent_spawn"));
            out.push(Ok(ModelEvent::ToolCall(ToolCall {
                id: format!("call-{call}"),
                name: "agent_spawn".into(),
                arguments: json!({"prompt":"Return the child result"}).to_string(),
            })));
        } else if self.report && has("goal_update") && call.is_multiple_of(2) {
            let v = view.unwrap();
            let complete = v["goal"]["usage"]["turnsStarted"].as_u64().unwrap() > 1;
            out.push(Ok(ModelEvent::ToolCall(ToolCall {id:format!("call-{call}"), name:"goal_update".into(), arguments:json!({"expectedRevision":v["revision"],"status":if complete {"complete"}else{"continue"},"summary":"fixture progress","evidence":["fixture check completed"],"remaining":if complete {vec![]}else{vec!["one more stage"]}}).to_string()})));
        } else {
            out.push(Ok(ModelEvent::TextDelta(
                "verified fixture response".into(),
            )));
        }
        if self.usage {
            out.push(Ok(ModelEvent::Usage(ModelUsage {
                input_tokens: 11,
                cached_input_tokens: 3,
                output_tokens: 7,
            })));
        }
        Ok(Box::pin(stream::iter(out)))
    }
}
fn model(report: bool, usage: bool) -> Arc<Fixture> {
    Arc::new(Fixture {
        calls: AtomicUsize::new(0),
        report,
        usage,
        child: false,
    })
}
fn request(thread_id: &str) -> GoalCreate {
    GoalCreate {
        model_override: None,
        infer_limits: false,
        interaction_mode: None,
        request_id: "create-1".into(),
        thread_id: thread_id.into(),
        expected_revision: 0,
        objective: "Finish both stages with evidence".into(),
        token_budget: None,
        max_turns: Some(5),
        max_active_seconds: None,
    }
}

#[tokio::test]
async fn unlimited_policy_rejects_an_unrepresentable_explicit_deadline() {
    let (_dir, engine, _rx) = controlled(Limits::default());
    let thread = engine.create("/workspace".into()).await.unwrap();
    let mut request = request(&thread.id);
    request.max_active_seconds = Some(u64::MAX);
    assert!(engine.goal_create("fixture".into(), request).await.is_err());
    engine.shutdown().await;
}
async fn stopped(e: &Engine, id: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let v = e.goal_get(id).await.unwrap();
            if v["goal"]["status"] != "active" && v["goal"]["activeTurnId"].is_null() {
                return v;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap()
}
fn control(v: &Value, request_id: &str) -> GoalControl {
    GoalControl {
        request_id: request_id.into(),
        thread_id: v["threadId"].as_str().unwrap().into(),
        goal_id: v["goal"]["id"].as_str().unwrap().into(),
        expected_revision: v["revision"].as_u64().unwrap(),
    }
}

struct OversizedSummary {
    summaries: AtomicUsize,
    always_oversized: bool,
}

#[async_trait]
impl Model for OversizedSummary {
    fn name(&self) -> &str {
        "oversized-summary"
    }

    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }

    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        self.chat_for(messages, tools, RequestPurpose::Solve).await
    }

    async fn chat_for(
        &self,
        messages: Vec<Message>,
        tools: Vec<Value>,
        purpose: RequestPurpose,
    ) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        let mut events = if purpose == RequestPurpose::Summary {
            let attempt = self.summaries.fetch_add(1, Ordering::SeqCst);
            if self.always_oversized || attempt == 0 {
                // 多字节片段跨过上限，末尾用量必须仍被消费。
                vec![
                    Ok(ModelEvent::text("x".repeat(16 * 1024 - 1))),
                    Ok(ModelEvent::text("猫猫")),
                    Ok(ModelEvent::text("tail")),
                ]
            } else {
                vec![Ok(ModelEvent::text(
                    "Initial implementation recorded; verification remains unfinished.",
                ))]
            }
        } else {
            vec![Ok(ModelEvent::text("recorded result ".repeat(200)))]
        };
        events.push(Ok(ModelEvent::Usage(ModelUsage {
            input_tokens: 11,
            cached_input_tokens: 3,
            output_tokens: 7,
        })));
        Ok(Box::pin(stream::iter(events)))
    }
}

#[tokio::test]
async fn oversized_goal_summary_drains_usage_before_retry_or_preserving_the_checkpoint() {
    for always_oversized in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(OversizedSummary {
            summaries: AtomicUsize::new(0),
            always_oversized,
        });
        let limits = Limits {
            context_window_bytes: 2000,
            context_recent_bytes: 256,
            max_completion_retries: 0,
            max_empty_completion_retries: 0,
            ..Limits::default()
        };
        let engine = Engine::open(dir.path(), model.clone(), limits).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        let mut create = request(&thread.id);
        create.max_turns = Some(2);
        engine.goal_create("test".into(), create).await.unwrap();
        let done = stopped(&engine, &thread.id).await;
        assert_eq!(done["goal"]["status"], "budgetLimited", "{done}");
        assert_eq!(done["goal"]["usage"]["unknownRequests"], 0);
        assert_eq!(done["goal"]["usage"]["accountingComplete"], true);
        assert_eq!(model.summaries.load(Ordering::SeqCst), 2);
        assert_eq!(done["goal"]["usage"]["tokensUsed"], 72);
        let history = engine.read(&thread.id, true).await.unwrap();
        assert!(
            history
                .turns
                .iter()
                .all(|turn| turn.status == areal_protocol::TurnStatus::Completed)
        );
        if always_oversized {
            assert!(history.context_checkpoint.is_none());
        } else {
            let checkpoint = history.context_checkpoint.as_ref().unwrap();
            assert!(checkpoint.summary.len() <= 16 * 1024);
            assert!(!checkpoint.summary.starts_with("DEGRADED CONTEXT:"));
        }
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn two_turn_goal_completes_once_and_retries_return_original_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let m = model(true, true);
    let e = Engine::open(dir.path(), m.clone(), Limits::default()).unwrap();
    let t = e.create("/workspace".into()).await.unwrap();
    let first = e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 2);
    assert_eq!(done["goal"]["usage"]["tokensUsed"], 72);
    assert_eq!(done["goal"]["usage"]["cachedInputTokens"], 12);
    let history = e.read(&t.id, true).await.unwrap();
    assert_eq!(history.turns.len(), 2);
    assert!(history.turns.iter().all(|turn| turn.items.iter().any(|item| matches!(item, areal_protocol::Item::Reasoning {content, ..} if content == &["inspect goal progress"]))));
    assert_eq!(
        history.turns[1].goal.as_ref().unwrap().origin,
        "continuation"
    );
    assert_eq!(
        first,
        e.goal_create("test".into(), request(&t.id)).await.unwrap()
    );
    assert_eq!(m.calls.load(Ordering::SeqCst), 4);
    // 已完成的 Goal 只保留历史，不再拥有普通队列。
    assert!(!e.queue(&t.id).await.unwrap().paused);
    e.interrupt(&t.id, &history.turns[0].id).await.unwrap();
    assert!(e.queue(&t.id).await.unwrap().pause_reason.is_none());
    assert_eq!(
        e.goal_get(&t.id).await.unwrap()["revision"],
        done["revision"]
    );
    assert_eq!(
        serde_json::to_value(e.read(&t.id, true).await.unwrap().turns).unwrap(),
        serde_json::to_value(history.turns).unwrap()
    );
    e.shutdown().await;
}
#[tokio::test]
async fn ordinary_turn_never_starts_a_goal_and_unreported_goals_stop() {
    let dir = tempfile::tempdir().unwrap();
    let m = model(false, true);
    let e = Engine::open(dir.path(), m.clone(), Limits::default()).unwrap();
    let t = e.create("/workspace".into()).await.unwrap();
    e.start(&t.id, vec![Input::text("ordinary")]).await.unwrap();
    e.wait(&t.id).await.unwrap();
    assert_eq!(m.calls.load(Ordering::SeqCst), 1);
    assert!(e.goal_get(&t.id).await.unwrap()["goal"].is_null());
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["reason"], "progressUnreported");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 3);
    e.shutdown().await;
}

struct ReportAfterReminder {
    calls: AtomicUsize,
}
#[async_trait]
impl Model for ReportAfterReminder {
    fn name(&self) -> &str {
        "goal-report-reminder"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        let call = self.calls.fetch_add(1, Ordering::SeqCst);
        let view: Value = messages
            .iter()
            .rev()
            .find_map(|m| {
                m.text_content()
                    .split("Current authoritative goal: ")
                    .nth(1)
                    .and_then(|s| serde_json::from_str(s).ok())
            })
            .unwrap();
        let event = match call % 4 {
            0 => ModelEvent::text("Unreported unfinished handoff"),
            1 => {
                assert!(messages.iter().any(|m| {
                    m.text_content()
                        .contains("Before ending this Turn, call goal_read")
                }));
                ModelEvent::ToolCall(ToolCall {
                    id: format!("call-{call}"),
                    name: "goal_read".into(),
                    arguments: "{}".into(),
                })
            }
            2 => {
                let complete = view["goal"]["usage"]["turnsStarted"].as_u64().unwrap() > 1;
                ModelEvent::ToolCall(ToolCall {
                    id: format!("call-{call}"),
                    name: "goal_update".into(),
                    arguments: json!({"expectedRevision":view["revision"],
                        "status":if complete {"complete"}else{"continue"},
                        "summary":"observed stage result","evidence":["fixture result observed"],
                        "remaining":if complete {vec![]}else{vec!["remaining stage"]}})
                    .to_string(),
                })
            }
            _ => ModelEvent::text("Reported stage result"),
        };
        Ok(Box::pin(stream::iter([
            Ok(event),
            Ok(ModelEvent::Usage(ModelUsage {
                input_tokens: 11,
                cached_input_tokens: 3,
                output_tokens: 7,
            })),
        ])))
    }
}

#[tokio::test]
async fn explicit_completion_recovery_reminds_goal_reports_without_losing_usage() {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(ReportAfterReminder {
        calls: AtomicUsize::new(0),
    });
    let engine = Engine::open(
        dir.path(),
        model.clone(),
        Limits {
            max_completion_retries: 1,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .goal_create("fixture".into(), request(&thread.id))
        .await
        .unwrap();
    let done = stopped(&engine, &thread.id).await;
    assert_eq!(done["goal"]["status"], "completed", "{done}");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 2);
    assert_eq!(done["goal"]["usage"]["tokensUsed"], 144);
    assert_eq!(done["goal"]["usage"]["unknownRequests"], 0);
    assert_eq!(done["goal"]["unreportedTurns"], 0);
    assert_eq!(model.calls.load(Ordering::SeqCst), 8);
    let history = engine.read(&thread.id, true).await.unwrap();
    assert!(history.turns.iter().flat_map(|t| &t.items).all(|item| !matches!(
        item, areal_protocol::Item::AgentMessage{text,..} if text.contains("Unreported unfinished")
    )));
    let audits = std::fs::read_dir(dir.path().join("audit"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .map(|e| std::fs::read_to_string(e.path()).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        audits
            .iter()
            .filter(|text| text.contains("active root Goal has no progress report"))
            .count(),
        2
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn ignored_goal_reminders_are_bounded_and_keep_the_pause_guard_and_ordinary_turns() {
    let dir = tempfile::tempdir().unwrap();
    let model = model(false, true);
    let engine = Engine::open(
        dir.path(),
        model.clone(),
        Limits {
            max_completion_retries: 2,
            ..Limits::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("ordinary")])
        .await
        .unwrap();
    engine.wait(&thread.id).await.unwrap();
    assert_eq!(model.calls.load(Ordering::SeqCst), 1);
    engine
        .goal_create("fixture".into(), request(&thread.id))
        .await
        .unwrap();
    let done = stopped(&engine, &thread.id).await;
    assert_eq!(done["goal"]["reason"], "progressUnreported");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 3);
    assert_eq!(done["goal"]["usage"]["tokensUsed"], 162);
    assert_eq!(model.calls.load(Ordering::SeqCst), 10);
    engine.shutdown().await;
}
#[tokio::test]
async fn budget_stops_before_request_and_can_be_increased_without_reset() {
    let dir = tempfile::tempdir().unwrap();
    let m = model(true, true);
    let e = Engine::open(dir.path(), m.clone(), Limits::default()).unwrap();
    let t = e.create("/workspace".into()).await.unwrap();
    let mut r = request(&t.id);
    r.token_budget = Some(1);
    e.goal_create("test".into(), r).await.unwrap();
    let limited = stopped(&e, &t.id).await;
    assert_eq!(limited["goal"]["status"], "budgetLimited");
    assert_eq!(m.calls.load(Ordering::SeqCst), 0);
    let c = control(&limited, "edit");
    let updated = e
        .goal_control(
            "test".into(),
            "update".into(),
            c.clone(),
            Some(GoalUpdate {
                infer_limits: false,
                control: c,
                objective: None,
                token_budget: Some(Some(100000)),
                max_turns: None,
                max_active_seconds: None,
            }),
        )
        .await
        .unwrap();
    e.goal_control(
        "test".into(),
        "resume".into(),
        control(&updated, "resume"),
        None,
    )
    .await
    .unwrap();
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 2);
    e.shutdown().await;
}
#[tokio::test]
async fn unknown_usage_is_not_zero_or_automatically_retried() {
    let dir = tempfile::tempdir().unwrap();
    let m = model(false, false);
    let e = Engine::open(dir.path(), m.clone(), Limits::default()).unwrap();
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "blocked");
    assert_eq!(done["goal"]["usage"]["unknownRequests"], 1);
    assert_eq!(done["goal"]["usage"]["accountingComplete"], false);
    assert!(done["goal"]["usage"]["reservedTokens"].as_u64().unwrap() > 0);
    assert_eq!(m.calls.load(Ordering::SeqCst), 1);
    e.shutdown().await;
}
#[tokio::test]
async fn goal_update_wire_preserves_null_budget_and_rejects_unknown_fields() {
    let v = json!({"requestId":"r","threadId":"t","expectedRevision":1,"goalId":"g","tokenBudget":null});
    let p: GoalUpdate = serde_json::from_value(v.clone()).unwrap();
    assert_eq!(p.token_budget, Some(None));
    let mut bad = v;
    bad["unexpected"] = json!(1);
    assert!(serde_json::from_value::<GoalUpdate>(bad).is_err());
}

struct Call {
    messages: Vec<Message>,
    tools: Vec<Value>,
    reply: tokio::sync::oneshot::Sender<Vec<ModelEvent>>,
}
impl Call {
    fn answer(self, text: &str) {
        self.send(vec![ModelEvent::TextDelta(text.into())]);
    }
    fn report(self, status: &str) {
        let view: Value = self
            .messages
            .iter()
            .rev()
            .find_map(|m| {
                m.text_content()
                    .split("Current authoritative goal: ")
                    .nth(1)
                    .and_then(|s| serde_json::from_str(s).ok())
            })
            .unwrap();
        self.send(vec![ModelEvent::ToolCall(ToolCall {
            id: "report".into(), name: "goal_update".into(),
            arguments: json!({"expectedRevision":view["revision"],"status":status,"summary":"verified progress","evidence":["observed fixture result"],"remaining":[]}).to_string(),
        })]);
    }
    fn send(self, mut events: Vec<ModelEvent>) {
        events.push(ModelEvent::Usage(ModelUsage {
            input_tokens: 11,
            cached_input_tokens: 3,
            output_tokens: 7,
        }));
        self.reply.send(events).unwrap();
    }
}
struct Controlled(tokio::sync::mpsc::UnboundedSender<Call>);
#[async_trait]
impl Model for Controlled {
    fn name(&self) -> &str {
        "controlled-goal"
    }
    async fn stream(&self, m: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.chat(m, vec![]).await
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.0
            .send(Call {
                messages,
                tools,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("test receiver closed"))?;
        Ok(Box::pin(stream::iter(rx.await?.into_iter().map(Ok))))
    }
    async fn chat_limited(
        &self,
        m: Vec<Message>,
        t: Vec<Value>,
        _: RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        self.chat(m, t).await
    }
}
fn controlled(
    limits: Limits,
) -> (
    tempfile::TempDir,
    Arc<Engine>,
    tokio::sync::mpsc::UnboundedReceiver<Call>,
) {
    let dir = tempfile::tempdir().unwrap();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let e = Engine::open(dir.path(), Arc::new(Controlled(tx)), limits).unwrap();
    (dir, e, rx)
}
async fn next(rx: &mut tokio::sync::mpsc::UnboundedReceiver<Call>) -> Call {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn stopping_an_ordinary_turn_after_a_completed_goal_pauses_its_queue() {
    let (_dir, engine, mut requests) = controlled(Limits::default());
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .goal_create("test".into(), request(&thread.id))
        .await
        .unwrap();
    next(&mut requests).await.report("complete");
    next(&mut requests).await.answer("finished");
    let goal = stopped(&engine, &thread.id).await;
    assert_eq!(goal["goal"]["status"], "completed");
    let ordinary = engine
        .start(&thread.id, vec![Input::text("separate ordinary work")])
        .await
        .unwrap();
    assert!(ordinary.goal.is_none());
    engine
        .start_durable(
            "test".into(),
            serde_json::from_value(json!({
                "threadId":thread.id, "requestId":"pending", "input":[{"type":"text","text":"next"}]
            }))
            .unwrap(),
            true,
        )
        .await
        .unwrap();
    let pending = next(&mut requests).await;
    engine
        .interrupt_guarded(
            &thread.id,
            &ordinary.id,
            Some(areal_protocol::desktop::TurnInterruptAdmissionGuard {
                ordinary_session: true,
            }),
        )
        .await
        .unwrap();
    let queue = engine.queue(&thread.id).await.unwrap();
    assert!(queue.paused);
    assert_eq!(queue.pause_reason.as_deref(), Some("stopped"));
    pending.answer("late");
    let settled = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = settled.turns.last().unwrap();
    assert_eq!(turn.status, areal_protocol::TurnStatus::Interrupted);
    assert!(matches!(
        turn.interruption,
        Some(areal_protocol::TurnInterruption::UserPause)
    ));
    let after = engine.goal_get(&thread.id).await.unwrap();
    assert_eq!(after["revision"], goal["revision"]);
    assert_eq!(after["goal"]["status"], "completed");
    engine.shutdown().await;
}

#[tokio::test]
async fn pause_settles_then_resume_keeps_unknown_reservations_and_clear_keeps_cas() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    let created = e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let pending = next(&mut rx).await;
    let pause = control(&created, "pause");
    let paused = e
        .goal_control("test".into(), "pause".into(), pause.clone(), None)
        .await
        .unwrap();
    let settled = stopped(&e, &t.id).await;
    assert_eq!(settled["goal"]["status"], "paused");
    let thread = e.read(&t.id, true).await.unwrap();
    let cause = thread
        .turns
        .last()
        .unwrap()
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap();
    assert_eq!(
        cause.details.as_ref().unwrap()["reason"],
        "goal_pause_requested"
    );
    assert_eq!(cause.details.as_ref().unwrap()["initiator"], "unknown");
    assert_eq!(settled["goal"]["usage"]["unknownRequests"], 1);
    assert!(pending.reply.is_closed());
    assert_eq!(
        e.goal_control("test".into(), "pause".into(), pause, None)
            .await
            .unwrap(),
        paused
    );
    let stale = control(&paused, "stale");
    assert!(
        e.goal_control("test".into(), "resume".into(), stale, None)
            .await
            .is_err()
    );
    e.goal_control(
        "test".into(),
        "resume".into(),
        control(&settled, "resume"),
        None,
    )
    .await
    .unwrap();
    next(&mut rx).await.report("complete");
    next(&mut rx).await.answer("finished");
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 2);
    assert_eq!(
        done["goal"]["usage"]["reservedTokens"],
        settled["goal"]["usage"]["reservedTokens"]
    );
    assert_eq!(done["goal"]["usage"]["accountingComplete"], false);
    assert!(!e.queue(&t.id).await.unwrap().paused);
    let cleared = e
        .goal_control("test".into(), "clear".into(), control(&done, "clear"), None)
        .await
        .unwrap();
    assert!(cleared["goal"].is_null());
    assert!(
        e.goal_create("test".into(), request(&t.id)).await.is_ok(),
        "duplicate create returns its original receipt"
    );
    assert!(e.goal_get(&t.id).await.unwrap()["goal"].is_null());
    let mut new = request(&t.id);
    new.request_id = "new".into();
    assert!(e.goal_create("test".into(), new.clone()).await.is_err());
    new.expected_revision = cleared["revision"].as_u64().unwrap();
    e.goal_create("test".into(), new).await.unwrap();
    next(&mut rx).await.report("complete");
    next(&mut rx).await.answer("new result");
    assert_eq!(stopped(&e, &t.id).await["goal"]["usage"]["tokensUsed"], 36);
    e.shutdown().await;
}

#[tokio::test]
async fn queued_input_invalidates_completion_and_precedes_automatic_continuation() {
    let (_dir, e, mut rx) = controlled(Limits {
        max_completion_retries: 0,
        max_empty_completion_retries: 0,
        ..Limits::default()
    });
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    next(&mut rx).await.report("complete");
    let final_reply = next(&mut rx).await;
    let queued = e
        .start_durable(
            "test".into(),
            areal_protocol::desktop::TurnStart {
                admission_guard: None,
                interaction_mode: None,
                request_id: "followup".into(),
                thread_id: t.id.clone(),
                input: vec![Input::text("also verify the new condition")],
                expected_config_revision: None,
            },
            true,
        )
        .await
        .unwrap();
    final_reply.answer("first stage");
    let second = next(&mut rx).await;
    assert!(
        second
            .messages
            .iter()
            .any(|m| m.text_content() == "also verify the new condition")
    );
    second.report("complete");
    next(&mut rx).await.answer("condition verified");
    assert_eq!(stopped(&e, &t.id).await["goal"]["status"], "completed");
    let history = e.read(&t.id, true).await.unwrap();
    assert_eq!(history.turns.len(), 2);
    assert_eq!(history.turns[1].goal.as_ref().unwrap().origin, "user");
    let queue = e.queue(&t.id).await.unwrap();
    assert_eq!(queue.items[0].id, queued["queueItemId"]);
    assert_eq!(
        queue.items[0].turn_id.as_deref(),
        Some(history.turns[1].id.as_str())
    );
    e.shutdown().await;
}

#[tokio::test]
async fn child_usage_is_charged_once_and_children_cannot_report_root_completion() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    let mut r = request(&t.id);
    r.token_budget = Some(100000);
    let created = e.goal_create("test".into(), r).await.unwrap();
    let root = next(&mut rx).await;
    let (child, _) = e
        .spawn_child(&t.id, vec![Input::text("child task")])
        .await
        .unwrap();
    assert_eq!(
        child.goal_owner.as_ref().unwrap().goal_id,
        created["goal"]["id"]
    );
    let child_call = next(&mut rx).await;
    assert!(
        child_call
            .tools
            .iter()
            .any(|t| t["function"]["name"] == "goal_read")
    );
    assert!(
        !child_call
            .tools
            .iter()
            .any(|t| t["function"]["name"] == "goal_update")
    );
    child_call.answer("child verified");
    e.wait(&child.id).await.unwrap();
    root.report("complete");
    next(&mut rx).await.answer("all work verified");
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    assert_eq!(done["goal"]["usage"]["tokensUsed"], 54);
    assert_eq!(done["goal"]["usage"]["cachedInputTokens"], 9);
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 1);
    e.shutdown().await;
}

#[tokio::test]
async fn capacity_wait_can_be_paused_without_starting_an_extra_turn() {
    let l = Limits {
        max_active_turns: 1,
        ..Default::default()
    };
    let (_dir, e, mut rx) = controlled(l);
    let t = e.create("/workspace".into()).await.unwrap();
    let old = e
        .start(&t.id, vec![Input::text("ordinary before goal")])
        .await
        .unwrap();
    next(&mut rx).await.answer("ordinary done");
    e.wait(&t.id).await.unwrap();
    let created = e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let _pending = next(&mut rx).await;
    e.goal_control(
        "test".into(),
        "pause".into(),
        control(&created, "pause"),
        None,
    )
    .await
    .unwrap();
    let paused = stopped(&e, &t.id).await;
    // 队列被单独恢复也不移交 Goal 所有权；旧停止不能在此时重新暂停队列。
    let resumed_queue = e
        .edit_queue(t.id.clone(), 0, "resume".into(), json!({}))
        .await
        .unwrap();
    assert!(!resumed_queue.paused);
    e.interrupt(&t.id, &old.id).await.unwrap();
    assert_eq!(
        serde_json::to_value(e.queue(&t.id).await.unwrap()).unwrap(),
        serde_json::to_value(resumed_queue).unwrap()
    );
    assert_eq!(
        e.goal_get(&t.id).await.unwrap()["revision"],
        paused["revision"]
    );
    let other = e.create("/other".into()).await.unwrap();
    e.start(&other.id, vec![Input::text("occupy capacity")])
        .await
        .unwrap();
    let occupied = next(&mut rx).await;
    e.goal_control(
        "test".into(),
        "resume".into(),
        control(&paused, "resume"),
        None,
    )
    .await
    .unwrap();
    let waiting = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let v = e.goal_get(&t.id).await.unwrap();
            if v["goal"]["waitingForCapacity"] == true {
                break v;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(waiting["goal"]["activeTurnId"].is_null());
    let queue = serde_json::to_value(e.queue(&t.id).await.unwrap()).unwrap();
    e.interrupt(&t.id, &old.id).await.unwrap();
    assert_eq!(
        serde_json::to_value(e.queue(&t.id).await.unwrap()).unwrap(),
        queue
    );
    let after = e.goal_get(&t.id).await.unwrap();
    assert_eq!(after["revision"], waiting["revision"]);
    assert_eq!(after["goal"]["status"], "active");
    e.goal_control(
        "test".into(),
        "pause".into(),
        control(&waiting, "pause-again"),
        None,
    )
    .await
    .unwrap();
    occupied.answer("done");
    e.wait(&other.id).await.unwrap();
    assert_eq!(stopped(&e, &t.id).await["goal"]["usage"]["turnsStarted"], 1);
    let paused = e.goal_get(&t.id).await.unwrap();
    e.goal_control(
        "test".into(),
        "resume".into(),
        control(&paused, "resume-again"),
        None,
    )
    .await
    .unwrap();
    next(&mut rx).await.report("complete");
    next(&mut rx).await.answer("done");
    assert_eq!(stopped(&e, &t.id).await["goal"]["usage"]["turnsStarted"], 2);
    e.shutdown().await;
}

#[tokio::test]
async fn restart_preserves_admission_and_unknown_usage_without_replaying_requests() {
    let (dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let _pending = next(&mut rx).await;
    // 复制已经落盘的准入和预留，模拟进程在请求返回前退出。
    let restored = tempfile::tempdir().unwrap();
    std::fs::copy(
        dir.path().join(format!("{}.json", t.id)),
        restored.path().join(format!("{}.json", t.id)),
    )
    .unwrap();
    std::fs::create_dir(restored.path().join("goals")).unwrap();
    for file in std::fs::read_dir(dir.path().join("goals")).unwrap() {
        let file = file.unwrap();
        std::fs::copy(
            file.path(),
            restored.path().join("goals").join(file.file_name()),
        )
        .unwrap();
    }
    e.shutdown().await;
    let m = model(true, true);
    let recovery = Engine::open(restored.path(), m.clone(), Limits::default()).unwrap();
    let paused = recovery.goal_get(&t.id).await.unwrap();
    assert_eq!(paused["goal"]["status"], "paused");
    assert_eq!(paused["goal"]["reason"], "serverRestarted");
    assert_eq!(paused["goal"]["usage"]["unknownRequests"], 1);
    assert_eq!(m.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        recovery.read(&t.id, true).await.unwrap().turns[0].status,
        areal_protocol::TurnStatus::Interrupted
    );
    recovery
        .goal_control(
            "test".into(),
            "resume".into(),
            control(&paused, "resume"),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        stopped(&recovery, &t.id).await["goal"]["status"],
        "completed"
    );
    recovery.shutdown().await;
}

#[tokio::test]
async fn active_time_limit_cancels_an_inflight_request_and_never_continues() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    let mut r = request(&t.id);
    r.max_active_seconds = Some(1);
    e.goal_create("test".into(), r).await.unwrap();
    let pending = next(&mut rx).await;
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "budgetLimited");
    assert!(
        done["goal"]["reason"]
            .as_str()
            .unwrap()
            .contains("GOAL_TIME_BUDGET")
    );
    assert!(pending.reply.is_closed());
    let thread = e.read(&t.id, true).await.unwrap();
    let outcome = thread.turns[0]
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap();
    assert_eq!(outcome.code, "AGENT_RUN_TIMEOUT");
    assert_eq!(outcome.source, "core_execution_budget");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 1);
    e.shutdown().await;
}

#[tokio::test]
async fn compaction_usage_belongs_to_the_goal_and_the_objective_survives() {
    let l = Limits {
        context_window_bytes: 5000,
        context_recent_bytes: 256,
        ..Default::default()
    };
    let (_dir, e, mut rx) = controlled(l);
    let t = e.create("/workspace".into()).await.unwrap();
    e.start(&t.id, vec![Input::text("initial investigation")])
        .await
        .unwrap();
    next(&mut rx).await.answer(&"old result ".repeat(250));
    e.wait(&t.id).await.unwrap();
    e.start(&t.id, vec![Input::text("more investigation")])
        .await
        .unwrap();
    next(&mut rx).await.answer(&"newer result ".repeat(220));
    e.wait(&t.id).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let summary = next(&mut rx).await;
    assert_eq!(summary.messages.first().unwrap().role, "system");
    assert_eq!(summary.messages.last().unwrap().role, "user");
    assert!(
        summary
            .messages
            .iter()
            .all(|m| m.tool_calls.is_empty() && m.provider_context.is_none())
    );
    assert!(
        summary
            .messages
            .last()
            .unwrap()
            .text_content()
            .starts_with("The following JSON is historical evidence")
    );
    assert!(summary.tools.is_empty());
    summary.answer("Earlier investigation is complete; now verify the new objective.");
    let solve = next(&mut rx).await;
    assert!(solve.messages.iter().any(|m| {
        m.text_content()
            .contains("Finish both stages with evidence")
    }));
    solve.report("complete");
    let mut calls = 3;
    let mut reply = next(&mut rx).await;
    if reply
        .messages
        .last()
        .unwrap()
        .text_content()
        .starts_with("The following JSON is historical evidence")
    {
        reply.answer("Goal completion was verified and reported; provide the final reply.");
        calls += 1;
        reply = next(&mut rx).await;
    }
    assert!(
        reply.messages.iter().any(|message| message
            .text_content()
            .contains("The root stop report for this Turn is already accepted.")),
        "compaction must preserve the live finish instruction independently of summary prose"
    );
    reply.answer("verified");
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    let finished = e.read(&t.id, true).await.unwrap();
    assert!(finished.turns.iter().flat_map(|turn| &turn.items).any(|item| {
        matches!(item, areal_protocol::Item::DynamicToolCall { tool, content_items: Some(content), .. }
            if tool == "goal_update" && content.iter().any(|part| part["text"].as_str().is_some_and(|text| text.contains("Stop report accepted for this Turn"))))
    }));
    assert_eq!(done["goal"]["usage"]["tokensUsed"], calls * 18);
    assert!(
        e.read(&t.id, true)
            .await
            .unwrap()
            .context_checkpoint
            .is_some()
    );
    e.shutdown().await;
}

#[tokio::test]
async fn completion_is_not_published_when_final_persistence_fails() {
    let (dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    next(&mut rx).await.report("complete");
    let final_reply = next(&mut rx).await;
    let file = dir.path().join(format!("{}.json", t.id));
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    final_reply.answer("done");
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "failed");
    assert!(matches!(
        e.read(&t.id, true).await.unwrap().status,
        areal_protocol::ThreadStatus::SystemError
    ));
    e.shutdown().await;
}

#[tokio::test]
async fn drain_wait_stops_continuation_but_allows_current_turn_to_finish() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let current = next(&mut rx).await;
    let draining = e.clone();
    let task = tokio::spawn(async move { draining.drain("wait".into(), 5000).await });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if e.goal_get(&t.id).await.unwrap()["goal"]["reason"] == "serverDraining" {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    current.send(vec![ModelEvent::ToolCall(ToolCall {id:"plan".into(),name:"plan_update".into(),arguments:json!({"expectedRevision":0,"steps":[{"id":"one","text":"Finish already active work","status":"completed"}]}).to_string()})]);
    let reply = next(&mut rx).await;
    assert!(
        reply
            .messages
            .iter()
            .any(|m| m.role == "tool" && m.text_content().contains("completed"))
    );
    reply.answer("current work settled");
    task.await.unwrap().unwrap();
    let done = stopped(&e, &t.id).await;
    assert_eq!(done["goal"]["status"], "paused");
    assert_eq!(done["goal"]["reason"], "serverDraining");
    assert_eq!(done["goal"]["usage"]["turnsStarted"], 1);
    assert_eq!(
        e.read(&t.id, true).await.unwrap().turns[0].status,
        areal_protocol::TurnStatus::Completed
    );
    e.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn ordinary_turn_model_and_capacity_waits_have_no_aggregate_deadline() {
    let (_dir, e, mut rx) = controlled(Limits {
        model_concurrency: 1,
        model_request_timeout: Duration::from_secs(600),
        stream_idle_timeout: Duration::from_secs(600),
        ..Limits::default()
    });
    let first = e.create("/workspace".into()).await.unwrap();
    let second = e.create("/workspace".into()).await.unwrap();
    e.start(&first.id, vec![Input::text("first")])
        .await
        .unwrap();
    let pending = next(&mut rx).await;
    e.start(&second.id, vec![Input::text("queued")])
        .await
        .unwrap();
    tokio::time::advance(Duration::from_secs(301)).await;
    assert!(!pending.reply.is_closed());
    pending.answer("first completed");
    next(&mut rx).await.answer("second completed");
    for id in [&first.id, &second.id] {
        assert_eq!(
            e.wait(id).await.unwrap().turns[0].status,
            areal_protocol::TurnStatus::Completed
        );
    }
    e.shutdown().await;
}

#[tokio::test]
async fn live_goal_and_round_context_follow_a_stable_history_prefix() {
    let (_dir, e, mut rx) = controlled(Limits {
        goals: areal_engine::goals::Policy {
            turn_model_rounds: 8,
            ..Default::default()
        },
        ..Limits::default()
    });
    let t = e.create("/workspace".into()).await.unwrap();
    e.start(&t.id, vec![Input::text("establish stable history")])
        .await
        .unwrap();
    next(&mut rx).await.answer("verified earlier evidence");
    e.wait(&t.id).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let first = next(&mut rx).await;
    let dynamic = |m: &Message| {
        m.text_content().starts_with("Model round ")
            || m.text_content().contains("Current authoritative goal: ")
    };
    let boundary = first.messages.iter().position(dynamic).unwrap();
    let prefix: Vec<_> = first.messages[..boundary]
        .iter()
        .map(|m| (m.role.clone(), m.text_content()))
        .collect();
    assert!(
        prefix
            .iter()
            .any(|(_, text)| text == "verified earlier evidence")
    );
    assert!(
        first.messages[boundary..]
            .iter()
            .all(|m| m.role == "areal_context")
    );
    assert!(
        first
            .messages
            .iter()
            .any(|m| m.text_content().starts_with("Model round 1 "))
    );
    let first_messages = first.messages.clone();
    first.report("complete");
    let second = next(&mut rx).await;
    let next_prefix: Vec<_> = second.messages[..boundary]
        .iter()
        .map(|m| (m.role.clone(), m.text_content()))
        .collect();
    assert_eq!(prefix, next_prefix);
    // 包含 opaque context、工具调用和多模态内容，不仅比较可见文本。
    assert_eq!(
        &second.messages[..first_messages.len()],
        first_messages.as_slice()
    );
    assert!(
        second
            .messages
            .iter()
            .any(|m| m.text_content().starts_with("Model round 2 "))
    );
    assert_eq!(
        second
            .messages
            .iter()
            .filter(|m| m.text_content().contains("Current authoritative goal: "))
            .count(),
        2
    );
    second.answer("completed");
    assert_eq!(stopped(&e, &t.id).await["goal"]["status"], "completed");
    let before = e.context_read(&t.id, 0, 32).await.unwrap();
    e.shutdown().await;
    drop(e);
    let restored = Engine::open(_dir.path(), model(true, true), Limits::default()).unwrap();
    let after = restored.context_read(&t.id, 0, 32).await.unwrap();
    assert_eq!(before["data"], after["data"]);
    restored.shutdown().await;
}

#[tokio::test]
async fn unchanged_goal_state_is_not_repeated_but_goal_read_keeps_full_usage() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let first = next(&mut rx).await;
    first.send(vec![ModelEvent::ToolCall(ToolCall {
        id: "read-goal".into(),
        name: "goal_read".into(),
        arguments: "{}".into(),
    })]);
    let second = next(&mut rx).await;
    let snapshots: Vec<_> = second
        .messages
        .iter()
        .filter(|m| {
            m.role == "areal_context" && m.text_content().contains("Current authoritative goal: ")
        })
        .collect();
    assert_eq!(snapshots.len(), 1);
    assert_eq!(
        second
            .messages
            .iter()
            .filter(|m| {
                m.role == "areal_context" && m.text_content().contains("Current task channel: ")
            })
            .count(),
        1
    );
    assert_eq!(second.messages.last().unwrap().role, "tool");
    let text = snapshots[0].text_content();
    let view: Value =
        serde_json::from_str(text.split("Current authoritative goal: ").nth(1).unwrap()).unwrap();
    assert!(view["goal"]["usage"].get("tokensUsed").is_none());
    assert_eq!(view["goal"]["usage"]["turnsStarted"], 1);
    assert!(
        second
            .messages
            .iter()
            .any(|m| m.role == "tool" && m.text_content().contains("tokensUsed"))
    );
    second.report("complete");
    let final_reply = next(&mut rx).await;
    assert_eq!(
        final_reply
            .messages
            .iter()
            .filter(|m| m.role == "areal_context"
                && m.text_content().contains("Current authoritative goal: "))
            .count(),
        2
    );
    final_reply.answer("verified");
    assert_eq!(stopped(&e, &t.id).await["goal"]["status"], "completed");
    e.shutdown().await;
}

#[tokio::test]
async fn round_warnings_wait_for_low_remaining_budget_and_task_context_tracks_channel_changes() {
    let (_dir, e, mut rx) = controlled(Limits {
        goals: areal_engine::goals::Policy {
            turn_model_rounds: 10,
            ..Default::default()
        },
        ..Limits::default()
    });
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    let first = next(&mut rx).await;
    assert!(first.messages.iter().any(|m| {
        m.text_content()
            .starts_with("The model round limit for this Turn is 10,")
    }));
    assert_eq!(
        first
            .messages
            .iter()
            .filter(|m| m.text_content().contains("Current task channel: "))
            .count(),
        1
    );
    first.send(vec![ModelEvent::ToolCall(ToolCall {
        id: "read-1".into(),
        name: "goal_read".into(),
        arguments: "{}".into(),
    })]);
    let second = next(&mut rx).await;
    assert!(
        !second
            .messages
            .iter()
            .any(|m| m.text_content().starts_with("Model round "))
    );
    assert_eq!(
        second
            .messages
            .iter()
            .filter(|m| m
                .text_content()
                .starts_with("The model round limit for this Turn is "))
            .count(),
        1
    );
    assert_eq!(
        second
            .messages
            .iter()
            .filter(|m| m.text_content().contains("Current task channel: "))
            .count(),
        1
    );
    assert_eq!(second.messages.last().unwrap().role, "tool");
    let second_messages = second.messages.clone();
    second.send(vec![ModelEvent::ToolCall(ToolCall {
        id: "ask-1".into(),
        name: "ask_user_question".into(),
        arguments: json!({
            "questions": [{"id": "choice", "title": "Prefer A or B?", "allowFreeText": true}],
            "mode": "async"
        })
        .to_string(),
    })]);
    let third = next(&mut rx).await;
    assert_eq!(
        &third.messages[..second_messages.len()],
        second_messages.as_slice()
    );
    assert!(
        third
            .messages
            .iter()
            .any(|m| m.text_content().starts_with("Model round 3 of 10."))
    );
    assert_eq!(
        third
            .messages
            .iter()
            .filter(|m| m.text_content().contains("Current task channel: "))
            .count(),
        2
    );
    third.report("complete");
    next(&mut rx).await.answer("completed");
    assert_eq!(stopped(&e, &t.id).await["goal"]["status"], "completed");
    e.shutdown().await;
}

#[tokio::test]
async fn new_turn_replaces_old_round_and_channel_limits_without_repeating_defaults() {
    let (_dir, e, mut rx) = controlled(Limits::default());
    let t = e.create("/workspace".into()).await.unwrap();
    let mut revision = 1;
    let headless = "This execution is headless.";
    let interactive = "This Turn is interactive and has no active task channel.";
    let asynchronous = "Use the independent task channel for questions.";
    let cases = [
        (None, "interactive", None, None),
        (
            Some(1),
            "headless",
            Some("Model round 1 of 1."),
            Some(headless),
        ),
        (
            Some(60),
            "interactive",
            Some("The model round limit for this Turn is 60,"),
            Some(interactive),
        ),
        (
            None,
            "asynchronous",
            Some("This Turn has no model round limit."),
            Some(asynchronous),
        ),
        (None, "interactive", None, Some(interactive)),
        (None, "asynchronous", None, Some(asynchronous)),
        (None, "asynchronous", None, None),
    ];
    for (i, (limit, mode, expected_budget, expected_mode)) in cases.into_iter().enumerate() {
        let config = e
            .configure_thread(
                serde_json::from_value(json!({
                    "threadId":t.id, "expectedRevision":revision,
                    "options":{"maxModelRounds":limit, "interactionMode":mode}
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        revision = config.revision;
        let input = format!("Turn {i}: user text quotes: This execution is headless.");
        e.start(&t.id, vec![Input::text(&input)]).await.unwrap();
        let call = next(&mut rx).await;
        let user = call
            .messages
            .iter()
            .rposition(|m| m.role == "user" && m.text_content() == input)
            .unwrap();
        let statuses: Vec<_> = call.messages[user + 1..]
            .iter()
            .filter(|m| m.role == "areal_context")
            .map(Message::text_content)
            .collect();
        let expected: Vec<_> = [expected_budget, expected_mode]
            .into_iter()
            .flatten()
            .collect();
        assert_eq!(statuses.len(), expected.len(), "Turn {i}: {statuses:?}");
        for prefix in expected {
            assert!(
                statuses.iter().any(|s| s.starts_with(prefix)),
                "Turn {i}: {statuses:?}"
            );
        }
        if i == 2 {
            assert!(call.messages[..user].iter().any(|m| {
                m.text_content()
                    .contains("This is the final allowed round.")
            }));
        }
        call.answer("settled");
        e.wait(&t.id).await.unwrap();
    }
    e.shutdown().await;
}

struct CancelTail {
    entered: tokio::sync::Notify,
    before_headers: bool,
    missing: bool,
}
#[async_trait]
impl Model for CancelTail {
    fn name(&self) -> &str {
        "cancel-tail"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.entered.notify_one();
        if self.before_headers {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if self.missing {
            return Ok(Box::pin(stream::pending()));
        }
        let tail = stream::once(async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            Ok(ModelEvent::ToolCall(ToolCall {
                id: "stale-call".into(),
                name: "fs_create".into(),
                arguments: r#"{"path":"must-not-exist","text":"stale"}"#.into(),
            }))
        });
        use futures_util::StreamExt;
        Ok(Box::pin(tail.chain(stream::iter(vec![Ok(
            ModelEvent::Usage(ModelUsage {
                input_tokens: 20,
                output_tokens: 10,
                cached_input_tokens: 0,
            }),
        )]))))
    }
}

#[tokio::test]
async fn real_goal_pause_drains_stream_and_preheader_request_without_running_stale_tools() {
    for before_headers in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(CancelTail {
            entered: tokio::sync::Notify::new(),
            before_headers,
            missing: false,
        });
        let e = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let t = e.create("/workspace".into()).await.unwrap();
        e.goal_create("test".into(), request(&t.id)).await.unwrap();
        model.entered.notified().await;
        let g = e.goal_get(&t.id).await.unwrap();
        e.goal_control(
            "test".into(),
            "pause".into(),
            control(&g, "pause-drain"),
            None,
        )
        .await
        .unwrap();
        let end = stopped(&e, &t.id).await;
        assert_eq!(end["goal"]["status"], "paused");
        assert_eq!(end["goal"]["usage"]["unknownRequests"], 0);
        assert_eq!(end["goal"]["usage"]["tokensUsed"], 30);
        let state = e.read(&t.id, true).await.unwrap();
        assert!(
            !state
                .turns
                .iter()
                .flat_map(|t| &t.items)
                .any(|i| matches!(i, areal_protocol::Item::DynamicToolCall { .. }))
        );
        e.shutdown().await;
    }
}

#[tokio::test]
async fn real_goal_pause_preserves_unknown_when_tail_never_arrives() {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(CancelTail {
        entered: tokio::sync::Notify::new(),
        before_headers: false,
        missing: true,
    });
    let e = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let t = e.create("/workspace".into()).await.unwrap();
    e.goal_create("test".into(), request(&t.id)).await.unwrap();
    model.entered.notified().await;
    let g = e.goal_get(&t.id).await.unwrap();
    e.goal_control(
        "test".into(),
        "pause".into(),
        control(&g, "pause-missing"),
        None,
    )
    .await
    .unwrap();
    let end = stopped(&e, &t.id).await;
    assert_eq!(end["goal"]["usage"]["unknownRequests"], 1);
    assert_eq!(end["goal"]["usage"]["accountingComplete"], false);
    assert!(end["goal"]["usage"]["reservedTokens"].as_u64().unwrap() > 0);
    let thread = e.read(&t.id, true).await.unwrap();
    assert!(
        thread.turns.last().unwrap().usage.is_none(),
        "missing provider usage must not become a zero usage record"
    );
    e.shutdown().await;
}

struct StreamingControlled(tokio::sync::mpsc::UnboundedSender<Call>);
#[async_trait]
impl Model for StreamingControlled {
    fn name(&self) -> &str {
        "streaming-controlled"
    }
    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.chat(messages, vec![]).await
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if let Some(reply) = session_name_reply(&messages, &tools) {
            return Ok(reply);
        }
        use futures_util::StreamExt;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.0
            .send(Call {
                messages,
                tools,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("test receiver closed"))?;
        Ok(Box::pin(
            stream::once(async move {
                rx.await
                    .unwrap_or_default()
                    .into_iter()
                    .map(Ok)
                    .collect::<Vec<_>>()
            })
            .flat_map(stream::iter),
        ))
    }
    async fn chat_limited(
        &self,
        m: Vec<Message>,
        t: Vec<Value>,
        _: RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        self.chat(m, t).await
    }
}

#[tokio::test]
async fn goal_steering_settles_opening_and_streaming_requests_before_discarding_tools() {
    for streaming in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let model: Arc<dyn Model> = if streaming {
            Arc::new(StreamingControlled(tx))
        } else {
            Arc::new(Controlled(tx))
        };
        let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let mut req = request(&thread.id);
        req.token_budget = Some(1000000);
        engine.goal_create("test".into(), req).await.unwrap();
        let first = next(&mut rx).await;
        let turn = engine
            .read(&thread.id, true)
            .await
            .unwrap()
            .turns
            .last()
            .unwrap()
            .id
            .clone();
        engine
            .steer(
                &thread.id,
                &turn,
                vec![Input::text("LATEST: do not run the obsolete tool")],
            )
            .await
            .unwrap();
        // 超过旧的一秒 drain，确认不会先丢弃请求或派发新请求。
        assert!(
            tokio::time::timeout(Duration::from_millis(1200), rx.recv())
                .await
                .is_err()
        );
        assert!(!first.reply.is_closed());
        first.send(vec![ModelEvent::ToolCall(ToolCall {
            id: "obsolete".into(),
            name: "must_not_execute".into(),
            arguments: "{}".into(),
        })]);
        let revised = next(&mut rx).await;
        assert!(
            revised
                .messages
                .iter()
                .any(|m| m.role == "user" && m.text_content().contains("LATEST:"))
        );
        revised.report("complete");
        next(&mut rx)
            .await
            .answer("Completed current request without the obsolete side effect.");
        let done = stopped(&engine, &thread.id).await;
        assert_eq!(done["goal"]["status"], "completed");
        assert_eq!(done["goal"]["usage"]["unknownRequests"], 0);
        assert_eq!(done["goal"]["usage"]["reservedTokens"], 0);
        assert_eq!(done["goal"]["usage"]["tokensUsed"], 54);
        let history = engine.read(&thread.id, true).await.unwrap();
        assert!(!history.turns.iter().flat_map(|t|&t.items).any(|i|matches!(i,areal_protocol::Item::DynamicToolCall {tool,..} if tool=="must_not_execute")));
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn steering_a_goal_child_does_not_block_the_shared_parent_ledger() {
    let (dir, engine, mut rx) = controlled(Limits::default());
    let thread = engine.create("/fixture".into()).await.unwrap();
    engine
        .goal_create("test".into(), request(&thread.id))
        .await
        .unwrap();
    let parent = next(&mut rx).await;
    let (child, turn) = engine
        .spawn_child(
            &thread.id,
            vec![Input::text("Investigate a bounded subtask")],
        )
        .await
        .unwrap();
    let first = next(&mut rx).await;
    engine
        .steer(
            &child.id,
            &turn.id,
            vec![Input::text("CHILD CORRECTION: report only, no writes")],
        )
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(1200), rx.recv())
            .await
            .is_err()
    );
    first.answer("superseded response");
    let corrected = next(&mut rx).await;
    assert!(
        corrected
            .messages
            .iter()
            .any(|m| m.text_content().contains("CHILD CORRECTION"))
    );
    corrected.answer("Verified bounded findings");
    engine.wait(&child.id).await.unwrap();
    parent.report("complete");
    next(&mut rx)
        .await
        .answer("Complete using verified child findings");
    let done = stopped(&engine, &thread.id).await;
    assert_eq!(done["goal"]["status"], "completed");
    assert_eq!(done["goal"]["usage"]["unknownRequests"], 0);
    assert_eq!(done["goal"]["usage"]["tokensUsed"], 72);
    assert!(dir.path().exists());
    engine.shutdown().await;
}
