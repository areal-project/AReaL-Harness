//! 先固定桌面准入与忙碌跳过的可观察行为。
use super::*;
#[path = "../../tests/support/history_store.rs"]
mod history_store;
mod toolset_tests;
struct Pending;
#[async_trait::async_trait]
impl Model for Pending {
    fn name(&self) -> &str {
        "scheduled-fixture"
    }
    async fn stream(&self, _: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
    async fn chat_limited(
        &self,
        m: Vec<model::Message>,
        _: Vec<Value>,
        _: model::RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<model::ModelStream> {
        self.stream(m).await
    }
}
struct Host {
    closed: AtomicBool,
}
#[async_trait::async_trait]
impl tools::DynamicToolHost for Host {
    fn id(&self) -> &str {
        "fixture-host"
    }
    fn identity(&self) -> &str {
        "fixture"
    }
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    async fn prepare_schedule(&self, _: Value, _: CancellationToken) -> anyhow::Result<Value> {
        Ok(json!({}))
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected tool")
    }
}

struct ScheduleConnection {
    id: &'static str,
    owner: &'static str,
    closed: AtomicBool,
    preparations: std::sync::atomic::AtomicUsize,
}
impl ScheduleConnection {
    fn new(id: &'static str, owner: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id,
            owner,
            closed: AtomicBool::new(false),
            preparations: std::sync::atomic::AtomicUsize::new(0),
        })
    }
}
#[async_trait::async_trait]
impl tools::DynamicToolHost for ScheduleConnection {
    fn id(&self) -> &str {
        self.id
    }
    fn identity(&self) -> &str {
        self.owner
    }
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    async fn prepare_schedule(&self, p: Value, _: CancellationToken) -> anyhow::Result<Value> {
        self.preparations.fetch_add(1, Ordering::AcqRel);
        if p["intent"] == "scheduleControl" {
            return Ok(
                json!({"task":{"id":"host-task","sourceThreadId":p["source"],"delivery":"thread","objective":p["params"]["objective"]}}),
            );
        }
        Ok(json!({}))
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected tool")
    }
}

struct CreatePreparation {
    engine: std::sync::Weak<Engine>,
    reject: AtomicBool,
    calls: std::sync::Mutex<Vec<Value>>,
}
#[async_trait::async_trait]
impl tools::DynamicToolHost for CreatePreparation {
    fn id(&self) -> &str {
        "create-host"
    }
    fn identity(&self) -> &str {
        "owner"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn prepare_schedule(
        &self,
        request: Value,
        _: CancellationToken,
    ) -> anyhow::Result<Value> {
        assert!(self.engine.upgrade().unwrap().task_list().await.is_empty());
        self.calls.lock().unwrap().push(request);
        if self.reject.load(Ordering::Acquire) {
            anyhow::bail!("create refused");
        }
        Ok(json!({}))
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected tool")
    }
}

#[tokio::test]
async fn scheduled_create_prepares_before_publish_and_reuses_original_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let host = Arc::new(CreatePreparation {
        engine: Arc::downgrade(&engine),
        reject: AtomicBool::new(true),
        calls: std::sync::Mutex::new(vec![]),
    });
    engine
        .register_schedule_host_capabilities(host.clone(), true)
        .await
        .unwrap();
    let anchor = engine
        .create_configured(
            "owner".into(),
            serde_json::from_value(json!({"requestId":"create-anchor", "cwd":"/workspace"}))
                .unwrap(),
            host.clone(),
        )
        .await
        .unwrap();
    let request: TaskCreate = serde_json::from_value(json!({"requestId":"create-request", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id, "schedule":{"at":now()+3600}})).unwrap();
    let digest = desktop::digest(&request).unwrap();
    let mut invalid_request = request.clone();
    invalid_request.objective.clear();
    assert!(
        engine
            .task_create("owner".into(), invalid_request)
            .await
            .is_err()
    );
    assert!(host.calls.lock().unwrap().is_empty());
    assert!(
        engine
            .task_create("owner".into(), request.clone())
            .await
            .is_err()
    );
    assert!(engine.task_list().await.is_empty());
    host.reject.store(false, Ordering::Release);
    let created = engine
        .task_create("owner".into(), request.clone())
        .await
        .unwrap();
    assert_eq!(
        engine.task_create("owner".into(), request).await.unwrap(),
        created
    );
    {
        let calls = host.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_ne!(calls[0]["preparationId"], calls[1]["preparationId"]);
        for call in calls.iter() {
            let attempt = call["preparationId"].as_str().unwrap();
            assert!(uuid::Uuid::try_parse(attempt).is_ok());
            assert_eq!(
                *call,
                json!({"intent":"create","requestId":"create-request","requestDigest":digest,"threadId":anchor.id,"preparationId":attempt})
            );
        }
    }
    assert_eq!(engine.task_list().await.len(), 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn legacy_schedule_host_does_not_receive_create_preparation() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let host = Arc::new(CreatePreparation {
        engine: Arc::downgrade(&engine),
        reject: AtomicBool::new(true),
        calls: std::sync::Mutex::new(vec![]),
    });
    engine.register_schedule_host(host.clone()).await.unwrap();
    let anchor = engine
        .create_configured(
            "owner".into(),
            serde_json::from_value(json!({"requestId":"legacy-anchor","cwd":"/workspace"}))
                .unwrap(),
            host.clone(),
        )
        .await
        .unwrap();
    let request = serde_json::from_value(json!({"requestId":"legacy-create","mode":"scheduled","objective":"inspect","threadId":anchor.id,"schedule":{"at":now()+3600}})).unwrap();
    engine.task_create("owner".into(), request).await.unwrap();
    assert!(host.calls.lock().unwrap().is_empty());
    assert_eq!(engine.task_list().await.len(), 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn desktop_provider_registration_is_connection_scoped_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    let first = ScheduleConnection::new("first", "owner");
    let successor = ScheduleConnection::new("successor", "owner");
    let browser = || TaskToolsReady {
        bundles: vec![DesktopToolBundle::Browser],
    };
    engine
        .register_schedule_tools(browser(), first.clone())
        .await
        .unwrap();
    engine
        .register_schedule_tools(browser(), first.clone())
        .await
        .unwrap();
    assert!(matches!(
        engine
            .register_schedule_tools(browser(), successor.clone())
            .await,
        Err(Error::Conflict)
    ));
    assert!(
        engine
            .register_schedule_tools(
                TaskToolsReady {
                    bundles: vec![DesktopToolBundle::Browser, DesktopToolBundle::Browser]
                },
                first.clone()
            )
            .await
            .is_err()
    );
    engine
        .register_schedule_tools(TaskToolsReady { bundles: vec![] }, successor.clone())
        .await
        .unwrap();
    assert_eq!(
        engine.schedule_tools("owner").await.unwrap().host.id(),
        "first"
    );
    assert!(engine.schedule_tools("foreign").await.is_none());
    first.closed.store(true, Ordering::Release);
    assert!(engine.schedule_tools("owner").await.is_none());
    engine
        .register_schedule_tools(browser(), successor.clone())
        .await
        .unwrap();
    assert!(matches!(
        engine.register_schedule_tools(browser(), first).await,
        Err(Error::Closed)
    ));
    engine
        .register_schedule_tools(TaskToolsReady { bundles: vec![] }, successor)
        .await
        .unwrap();
    assert!(engine.schedule_tools("owner").await.is_none());
    engine.shutdown().await;
}

#[tokio::test]
async fn scheduled_run_keeps_scheduler_when_gui_disconnects_without_adopting_successor() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let scheduler = ScheduleConnection::new("scheduler", "owner");
    let gui = ScheduleConnection::new("gui", "owner");
    engine
        .register_schedule_host(scheduler.clone())
        .await
        .unwrap();
    engine
        .register_schedule_tools(
            TaskToolsReady {
                bundles: vec![DesktopToolBundle::Browser],
            },
            gui.clone(),
        )
        .await
        .unwrap();
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let task = engine.task_create("owner".into(), serde_json::from_value(json!({"requestId":"split", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()-1}})).unwrap()).await.unwrap();
    let task_id = task["id"].as_str().unwrap();
    engine.advance_task(task_id).await.unwrap();
    let run = engine.task_read(task_id).await.unwrap().runs[0].clone();
    let thread_id = run.thread_id.as_ref().unwrap();
    let cell = engine.cell(thread_id).await.unwrap();
    let thread = engine.read(thread_id, false).await.unwrap();
    let visible = engine
        .visible_tools(&cell, &Default::default(), true, &thread)
        .await;
    assert!(
        visible
            .iter()
            .any(|tool| tool["function"]["name"] == "browser_v1")
    );
    let ordinary = engine.create_configured("owner".into(), serde_json::from_value(json!({"requestId":"ordinary-tools","cwd":"/workspace","dynamicTools":[areal_protocol::desktop::browser_v1_tool()]})).unwrap(), gui.clone()).await.unwrap();
    gui.closed.store(true, Ordering::Release);
    let successor = ScheduleConnection::new("successor", "owner");
    engine
        .register_schedule_tools(
            TaskToolsReady {
                bundles: vec![DesktopToolBundle::Browser],
            },
            successor,
        )
        .await
        .unwrap();
    engine.advance_task(task_id).await.unwrap();
    assert_eq!(
        engine.goal_get(thread_id).await.unwrap()["goal"]["status"],
        "active"
    );
    let current = engine.task_read(task_id).await.unwrap();
    assert_eq!(current.runs[0].id, run.id);
    assert_ne!(current.runs[0].reason.as_deref(), Some("hostUnavailable"));
    let visible = engine
        .visible_tools(&cell, &Default::default(), true, &thread)
        .await;
    assert!(
        !visible
            .iter()
            .any(|tool| matches!(tool["function"]["name"].as_str(), Some("browser_v1")))
    );
    let bindings = cell.bindings.read().await;
    assert_eq!(bindings.host.as_ref().unwrap().id(), "gui");
    assert_eq!(bindings.schedule_host.as_ref().unwrap().id(), "scheduler");
    drop(bindings);
    let result = engine
        .start(&ordinary.id, vec![Input::text("continue")])
        .await;
    assert!(
        matches!(result, Err(Error::ToolHostUnavailable)),
        "actual: {result:?}"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn prepared_schedule_restart_preserves_catalog_and_only_binds_compatible_provider() {
    for compatible in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(
            dir.path(),
            Arc::new(Pending),
            Limits {
                max_active_turns: 1,
                ..Default::default()
            },
        )
        .unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let scheduler = ScheduleConnection::new("scheduler", "owner");
        engine
            .register_schedule_host(scheduler.clone())
            .await
            .unwrap();
        engine
            .register_schedule_tools(
                TaskToolsReady {
                    bundles: vec![DesktopToolBundle::Browser],
                },
                ScheduleConnection::new("old-gui", "owner"),
            )
            .await
            .unwrap();
        let anchor = engine.create("/workspace".into()).await.unwrap();
        let occupied = engine.reserve_active_turn().unwrap();
        let task = engine.task_create("owner".into(), serde_json::from_value(json!({"requestId":"prepared", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()-1}})).unwrap()).await.unwrap();
        let task_id = task["id"].as_str().unwrap();
        engine.advance_task(task_id).await.unwrap();
        let run = engine.task_read(task_id).await.unwrap().runs[0].clone();
        assert_eq!(run.status, RunStatus::Queued);
        assert!(run.goal_id.is_none());
        assert_eq!(scheduler.preparations.load(Ordering::Acquire), 1);
        engine.shutdown().await;
        drop(occupied);
        drop(engine);
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let scheduler = ScheduleConnection::new("new-scheduler", "owner");
        engine
            .register_schedule_host(scheduler.clone())
            .await
            .unwrap();
        let bundles = if compatible {
            vec![DesktopToolBundle::Browser]
        } else {
            vec![]
        };
        engine
            .register_schedule_tools(
                TaskToolsReady { bundles },
                ScheduleConnection::new("new-gui", "owner"),
            )
            .await
            .unwrap();
        engine.advance_task(task_id).await.unwrap();
        let current = engine.task_read(task_id).await.unwrap();
        assert_eq!(current.runs[0].id, run.id);
        assert_eq!(current.runs[0].thread_id, run.thread_id);
        assert!(current.runs[0].goal_id.is_some());
        assert_eq!(scheduler.preparations.load(Ordering::Acquire), 0);
        let thread_id = run.thread_id.as_ref().unwrap();
        let thread = engine.read(thread_id, false).await.unwrap();
        assert_eq!(
            thread
                .dynamic_tools
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            ["browser_v1"]
        );
        let cell = engine.cell(thread_id).await.unwrap();
        let bindings = cell.bindings.read().await;
        assert_eq!(
            bindings.host.as_ref().map(|host| host.id()),
            compatible.then_some("new-gui")
        );
        assert_eq!(
            bindings.schedule_host.as_ref().unwrap().id(),
            "new-scheduler"
        );
        drop(bindings);
        engine.shutdown().await;
    }
}

async fn schedule_conversation(engine: &Arc<Engine>, host: Arc<ScheduleConnection>) -> Thread {
    engine
        .create_configured(
            host.owner.into(),
            serde_json::from_value(json!({"requestId":host.id,"cwd":"/workspace"})).unwrap(),
            host,
        )
        .await
        .unwrap()
}

fn sourced_schedule(source: &Thread, anchor: &Thread) -> TaskCreate {
    serde_json::from_value(json!({
        "requestId":"sourced-schedule", "mode":"scheduled", "objective":"inspect",
        "sourceThreadId":source.id, "threadId":anchor.id, "schedule":{"at":now()+3600}
    }))
    .unwrap()
}

#[tokio::test]
async fn schedule_tool_uses_registered_scheduler_for_a_distinct_gui_connection() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let gui = ScheduleConnection::new("gui", "owner");
    let scheduler = ScheduleConnection::new("scheduler", "owner");
    engine
        .register_schedule_host(scheduler.clone())
        .await
        .unwrap();
    let source = schedule_conversation(&engine, gui.clone()).await;
    let turn = engine
        .start(&source.id, vec![Input::text("schedule")])
        .await
        .unwrap();
    let cell = engine.cell(&source.id).await.unwrap();
    assert!(
        engine
            .schedule_tools_available(&cell, &Default::default(), &source)
            .await
    );
    let result = engine.scheduled_task_tool(&cell, &turn.id, "create", "scheduled_task_create", &json!({
        "objective":"inspect", "scheduleV2":{"version":1,"rule":{"kind":"once","at":now()+3600},"misfire":{"kind":"skip","maxLatenessSeconds":300},"overlap":"skip"}
    })).await;
    assert!(result.get("error").is_none(), "{result}");
    assert_eq!(result["task"]["sourceThreadId"], source.id);
    assert_eq!(result["task"]["delivery"], "thread");
    assert_eq!(result["task"]["objective"], "inspect");
    assert_eq!(scheduler.preparations.load(Ordering::Acquire), 1);
    assert!(engine.task_list().await.is_empty());
    assert_eq!(
        cell.bindings.read().await.host.as_ref().unwrap().id(),
        gui.id
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn sourced_schedule_denies_disconnected_and_foreign_principals() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let gui = ScheduleConnection::new("gui", "owner");
    let scheduler = ScheduleConnection::new("scheduler", "owner");
    engine
        .register_schedule_host(scheduler.clone())
        .await
        .unwrap();
    let source = schedule_conversation(&engine, gui.clone()).await;
    let anchor = schedule_conversation(&engine, scheduler.clone()).await;
    let request = sourced_schedule(&source, &anchor);
    assert!(
        engine
            .validate_schedule_source("owner", &request)
            .await
            .is_ok()
    );
    assert!(
        engine
            .validate_schedule_source("foreign", &request)
            .await
            .is_err()
    );
    gui.closed.store(true, Ordering::Release);
    assert!(
        engine
            .validate_schedule_source("owner", &request)
            .await
            .is_err()
    );
    gui.closed.store(false, Ordering::Release);
    scheduler.closed.store(true, Ordering::Release);
    assert!(
        engine
            .validate_schedule_source("owner", &request)
            .await
            .is_err()
    );
    let replacement = ScheduleConnection::new("replacement", "owner");
    engine.register_schedule_host(replacement).await.unwrap();
    assert!(
        engine
            .validate_schedule_source("owner", &request)
            .await
            .is_err()
    );
    let foreign_host = ScheduleConnection::new("foreign", "foreign");
    engine
        .register_schedule_host(foreign_host.clone())
        .await
        .unwrap();
    let foreign = schedule_conversation(&engine, foreign_host).await;
    assert!(
        engine
            .validate_schedule_source("owner", &sourced_schedule(&foreign, &anchor))
            .await
            .is_err()
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn sourced_schedule_accepts_its_live_source_anchor_without_rebinding_it() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let gui = ScheduleConnection::new("gui", "owner");
    let scheduler = ScheduleConnection::new("scheduler", "owner");
    engine.register_schedule_host(scheduler).await.unwrap();
    let source = schedule_conversation(&engine, gui.clone()).await;
    let anchor = engine
        .create_configured(
            "owner".into(),
            serde_json::from_value(json!({"requestId":"gui-anchor","cwd":"/workspace"})).unwrap(),
            gui.clone(),
        )
        .await
        .unwrap();
    let created = engine
        .task_create("owner".into(), sourced_schedule(&source, &anchor))
        .await
        .unwrap();
    assert_eq!(created["sourceThreadId"], source.id);
    assert_eq!(created["threadId"], anchor.id);
    assert_eq!(
        engine
            .cell(&anchor.id)
            .await
            .unwrap()
            .bindings
            .read()
            .await
            .host
            .as_ref()
            .unwrap()
            .id(),
        gui.id
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn sourced_schedule_does_not_take_over_a_live_foreign_anchor() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let scheduler = ScheduleConnection::new("scheduler", "owner");
    engine.register_schedule_host(scheduler).await.unwrap();
    let source = schedule_conversation(&engine, ScheduleConnection::new("gui", "owner")).await;
    let foreign = ScheduleConnection::new("foreign", "foreign");
    let anchor = schedule_conversation(&engine, foreign.clone()).await;
    assert!(
        engine
            .task_create("owner".into(), sourced_schedule(&source, &anchor))
            .await
            .is_err()
    );
    assert!(engine.task_list_for_threads(None).await.unwrap().is_empty());
    assert_eq!(
        engine
            .cell(&anchor.id)
            .await
            .unwrap()
            .bindings
            .read()
            .await
            .host
            .as_ref()
            .unwrap()
            .id(),
        foreign.id
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn desktop_schedule_requires_host_skips_busy_and_pauses_only_future_runs() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let value = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"schedule", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()-100,"intervalSeconds":10}})).unwrap()).await.unwrap();
    let id = value["id"].as_str().unwrap();
    engine.advance_task(id).await.unwrap();
    assert!(engine.task_read(id).await.unwrap().runs.is_empty());
    let host = Arc::new(Host {
        closed: AtomicBool::new(false),
    });
    engine.register_schedule_host(host.clone()).await.unwrap();
    engine.advance_task(id).await.unwrap();
    let task = engine.task_read(id).await.unwrap();
    assert_eq!(task.runs.len(), 1);
    let run = task.runs.last().unwrap();
    assert_ne!(run.thread_id.as_ref(), Some(&anchor.id));
    assert!(run.started_at.is_some());
    engine
        .edit_task(id, |t| t.next_run_at = Some(now() - 30))
        .await
        .unwrap();
    engine.advance_task(id).await.unwrap();
    let task = engine.task_read(id).await.unwrap();
    assert_eq!(task.runs.len(), 1);
    assert!(task.skipped_runs > 0);
    engine
        .task_control(
            "fixture".into(),
            "pause".into(),
            TaskControl {
                request_id: "pause".into(),
                task_id: id.into(),
                expected_revision: task.revision,
                expected_run_id: None,
            },
        )
        .await
        .unwrap();
    engine.advance_task(id).await.unwrap();
    let task = engine.task_read(id).await.unwrap();
    let view = engine
        .goal_get(task.runs[0].thread_id.as_ref().unwrap())
        .await
        .unwrap();
    assert_eq!(view["goal"]["status"], "active");
    host.closed.store(true, Ordering::Release);
    engine.advance_task(id).await.unwrap();
    engine
        .wait(task.runs[0].thread_id.as_ref().unwrap())
        .await
        .unwrap();
    engine.advance_task(id).await.unwrap();
    let run = &engine.task_read(id).await.unwrap().runs[0];
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.reason.as_deref(), Some("hostUnavailable"));
    assert!(run.completed_at.is_none());
    engine.shutdown().await;
}

#[tokio::test]
async fn interrupted_schedule_run_remains_resumable_until_the_next_trigger() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let value = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"restart", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()-100,"intervalSeconds":3600}})).unwrap()).await.unwrap();
    let id = value["id"].as_str().unwrap().to_string();
    let host = Arc::new(Host {
        closed: AtomicBool::new(false),
    });
    engine.register_schedule_host(host.clone()).await.unwrap();
    engine.advance_task(&id).await.unwrap();
    assert_eq!(engine.task_read(&id).await.unwrap().runs.len(), 1);
    engine.shutdown().await;
    drop(engine);

    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let run = engine.task_read(&id).await.unwrap().runs[0].clone();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.reason.as_deref(), Some("serverRestarted"));
    engine.advance_task(&id).await.unwrap();
    engine.wait(run.thread_id.as_ref().unwrap()).await.unwrap();
    engine.advance_task(&id).await.unwrap();
    let run = engine.task_read(&id).await.unwrap().runs[0].clone();
    assert_eq!(run.status, RunStatus::Paused);
    assert_eq!(run.reason.as_deref(), Some("serverRestarted"));
    assert!(run.completed_at.is_none());

    let host = Arc::new(Host {
        closed: AtomicBool::new(false),
    });
    engine.register_schedule_host(host).await.unwrap();
    let before = engine
        .read(run.thread_id.as_ref().unwrap(), true)
        .await
        .unwrap();
    engine.advance_task(&id).await.unwrap();
    assert_eq!(
        engine.task_read(&id).await.unwrap().runs[0].status,
        RunStatus::Paused
    );
    assert_eq!(
        engine
            .read(run.thread_id.as_ref().unwrap(), true)
            .await
            .unwrap()
            .turns
            .len(),
        before.turns.len()
    );
    engine
        .edit_task(&id, |t| t.next_run_at = Some(now() - 1))
        .await
        .unwrap();
    engine.advance_task(&id).await.unwrap();
    let task = engine.task_read(&id).await.unwrap();
    assert_eq!(task.runs.len(), 2);
    assert_eq!(task.skipped_runs, 0);
    assert_eq!(task.runs[0].status, RunStatus::Failed);
    assert!(task.runs[0].completed_at.is_some());
    assert_ne!(task.runs[1].id, run.id);
    assert_ne!(task.runs[1].thread_id, run.thread_id);
    engine.shutdown().await;
}

#[tokio::test]
async fn interrupted_schedule_explicit_resume_keeps_run_and_thread_with_a_fresh_turn() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    engine
        .register_schedule_tools(
            TaskToolsReady {
                bundles: vec![DesktopToolBundle::Browser],
            },
            ScheduleConnection::new("old-gui", "fixture"),
        )
        .await
        .unwrap();
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let value = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"manual-restart", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()-1,"intervalSeconds":3600}})).unwrap()).await.unwrap();
    let id = value["id"].as_str().unwrap().to_string();
    engine
        .register_schedule_host(Arc::new(Host {
            closed: AtomicBool::new(false),
        }))
        .await
        .unwrap();
    engine.advance_task(&id).await.unwrap();
    let original = engine.task_read(&id).await.unwrap().runs[0].clone();
    let thread_id = original.thread_id.as_ref().unwrap().clone();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while engine
            .read(&thread_id, true)
            .await
            .unwrap()
            .turns
            .is_empty()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let before = engine.read(&thread_id, true).await.unwrap();
    engine
        .register_schedule_tools(
            TaskToolsReady {
                bundles: vec![DesktopToolBundle::Browser],
            },
            ScheduleConnection::new("resumed-gui", "fixture"),
        )
        .await
        .unwrap();
    engine
        .register_schedule_host(Arc::new(Host {
            closed: AtomicBool::new(false),
        }))
        .await
        .unwrap();
    engine.advance_task(&id).await.unwrap();
    let task = engine.task_read(&id).await.unwrap();
    assert_eq!(task.runs[0].status, RunStatus::Paused);
    assert!(task.runs[0].completed_at.is_none());
    assert!(
        engine
            .cell(&thread_id)
            .await
            .unwrap()
            .bindings
            .read()
            .await
            .host
            .is_none()
    );
    assert_eq!(
        engine.read(&thread_id, true).await.unwrap().turns.len(),
        before.turns.len()
    );
    engine
        .task_control(
            "fixture".into(),
            "resumeRun".into(),
            TaskControl {
                request_id: "manual-resume".into(),
                task_id: id.clone(),
                expected_revision: task.revision,
                expected_run_id: Some(original.id.clone()),
            },
        )
        .await
        .unwrap();
    engine.advance_task(&id).await.unwrap();
    let resumed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let thread = engine.read(&thread_id, true).await.unwrap();
            if thread.turns.len() > before.turns.len() {
                break thread;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let task = engine.task_read(&id).await.unwrap();
    assert_eq!(task.runs.len(), 1);
    assert_eq!(task.runs[0].id, original.id);
    assert_eq!(task.runs[0].thread_id, original.thread_id);
    assert_ne!(
        resumed.turns.last().unwrap().id,
        before.turns.last().unwrap().id
    );
    assert_eq!(task.runs[0].status, RunStatus::Running);
    assert_eq!(
        engine
            .cell(&thread_id)
            .await
            .unwrap()
            .bindings
            .read()
            .await
            .host
            .as_ref()
            .unwrap()
            .id(),
        "resumed-gui"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn foreground_task_advances_after_a_full_batch_of_future_schedules() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let future = engine
        .task_create(
            "owner".into(),
            serde_json::from_value(json!({
                "requestId":"future","mode":"scheduled","objective":"wait for the next date",
                "threadId":anchor.id,"schedule":{"at":now()+3600}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let source = engine.create("/workspace".into()).await.unwrap();
    let queued = engine
        .task_create(
            "owner".into(),
            serde_json::from_value(json!({
                "requestId":"foreground","mode":"foreground","objective":"inspect the workspace",
                "threadId":source.id
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let task_id = queued["id"].as_str().unwrap();
    {
        let mut state = engine.task_modes.state.lock().await;
        let future = state
            .tasks
            .get(future["id"].as_str().unwrap())
            .unwrap()
            .clone();
        for i in 0..32 {
            let id = format!("00000000-0000-4000-8000-{i:012x}");
            assert!(id.as_str() < task_id);
            let mut task = future.clone();
            task.id = id.clone();
            state.tasks.insert(id, task);
        }
    }
    let (before, mut events) = engine.task_snapshot_and_subscribe(task_id).await.unwrap();
    assert_eq!(before["runs"][0]["status"], "queued");
    engine.task_modes.started.store(false, Ordering::Release);
    engine.start_task_scheduler();
    let observed = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let event = events.recv().await.unwrap();
            if event["params"]["taskId"] == task_id {
                let run = &event["params"]["task"]["runs"][0];
                if run["status"] != "queued" {
                    return run.clone();
                }
            }
        }
    })
    .await;
    engine.shutdown().await;
    let run = observed.expect("foreground dispatch after future tasks");
    assert_eq!(run["status"], "running");
    assert_eq!(run["id"], before["runs"][0]["id"]);
}

#[tokio::test]
async fn offline_schedule_cursor_restarts_at_the_committed_window() {
    if let Some(root) = std::env::var_os("AREAL_SCHEDULE_CRASH_ROOT") {
        let engine = Engine::open(root.as_ref(), Arc::new(Pending), Limits::default()).unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let fault = match std::env::var("AREAL_SCHEDULE_CRASH_PHASE")
            .unwrap()
            .as_str()
        {
            "before" => TaskCommitFault::KillBeforeRoot,
            "after" => TaskCommitFault::KillAfterRootReplace,
            _ => panic!("invalid fault phase"),
        };
        engine.set_task_commit_fault(fault).await;
        engine
            .admit_schedule_due(
                &std::env::var("AREAL_SCHEDULE_CRASH_TASK").unwrap(),
                Some(130),
                132,
            )
            .await
            .unwrap();
        panic!("schedule cursor commit did not reach fault");
    }
    for phase in ["before", "after"] {
        let dir = tempfile::tempdir().unwrap();
        let open = || {
            let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
            engine.task_modes.started.store(true, Ordering::Release);
            engine
        };
        let engine = open();
        let anchor = engine.create("/workspace".into()).await.unwrap();
        let task = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"offline", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":100,"intervalSeconds":10}})).unwrap()).await.unwrap();
        let id = task["id"].as_str().unwrap();
        drop(engine);
        let crash_commit = |phase: &str| {
            let executable = std::env::current_exe().unwrap();
            #[cfg(target_os = "macos")]
            let mut worker = {
                let mut cmd = std::process::Command::new("/usr/bin/python3");
                cmd.args(["-I", "-c", "import subprocess,sys,signal; sys.exit(subprocess.call(sys.argv[1:]) != -signal.SIGKILL)"]).arg(executable);
                cmd
            };
            #[cfg(not(target_os = "macos"))]
            let mut worker = std::process::Command::new(executable);
            let status = worker.env("AREAL_SCHEDULE_CRASH_ROOT", dir.path()).env("AREAL_SCHEDULE_CRASH_TASK", id).env("AREAL_SCHEDULE_CRASH_PHASE", phase)
            .args(["--exact", "task_mode::desktop_schedules_tests::offline_schedule_cursor_restarts_at_the_committed_window"]).status().unwrap();
            #[cfg(target_os = "macos")]
            assert!(status.success());
            #[cfg(not(target_os = "macos"))]
            assert_eq!(
                std::os::unix::process::ExitStatusExt::signal(&status),
                Some(libc::SIGKILL)
            );
        };
        crash_commit(phase);
        let engine = open();
        assert_eq!(
            engine.task_read(id).await.unwrap().next_run_at,
            Some(if phase == "before" { 100 } else { 130 })
        );
        if engine.task_read(id).await.unwrap().next_run_at == Some(100) {
            engine.admit_schedule_due(id, Some(130), 132).await.unwrap();
        }
        let skipped = engine.task_read(id).await.unwrap();
        assert_eq!(skipped.skipped_runs, 3);
        assert_eq!(skipped.next_run_at, Some(130));
        let decision = skipped.last_trigger_decision.unwrap();
        assert_eq!(decision.outcome, TriggerOutcome::MissedWindow);
        assert_eq!(
            (decision.original_scheduled_at, decision.due_through),
            (100, 120)
        );
        assert!(skipped.runs.is_empty());
        drop(engine);
        // 在线窗口已受理但未回复，下一代必须能读回原运行。
        crash_commit("after");
        let engine = open();
        let run = engine.task_read(id).await.unwrap().runs[0].clone();
        assert_eq!(run.scheduled_at, 130);
        drop(engine);
        let engine = open();
        engine.admit_schedule_due(id, Some(150), 150).await.unwrap();
        let recovered = engine.task_read(id).await.unwrap();
        assert_eq!(recovered.runs.len(), 1);
        assert_eq!(recovered.runs[0].id, run.id);
        assert_eq!(
            recovered.runs[0]
                .accepted_schedule
                .as_ref()
                .unwrap()
                .decision
                .as_ref()
                .unwrap()
                .outcome,
            TriggerOutcome::Admitted { run_id: run.id }
        );
        assert_eq!(recovered.next_run_at, Some(150));
    }
}

#[tokio::test]
async fn one_shot_offline_schedule_obeys_host_cutoff_and_pause() {
    for (at, paused, skipped, runs) in [
        (99, false, 1, 0),
        (100, false, 0, 1),
        (101, false, 0, 1),
        (99, true, 0, 0),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let anchor = engine.create("/workspace".into()).await.unwrap();
        let task = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"once", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"scheduleV2":{"version":1,"rule":{"kind":"once","at":at},"misfire":{"kind":"skip","maxLatenessSeconds":60},"overlap":"skip"}})).unwrap()).await.unwrap();
        let id = task["id"].as_str().unwrap();
        if paused {
            engine.edit_task(id, |t| t.paused = true).await.unwrap();
        }
        for _ in 0..2 {
            engine.admit_schedule_due(id, Some(100), 105).await.unwrap();
        }
        let task = engine.task_read(id).await.unwrap();
        assert_eq!((task.skipped_runs, task.runs.len()), (skipped, runs));
        assert_eq!(task.next_run_at, paused.then_some(at));
    }
}

#[tokio::test]
async fn next_trigger_cannot_supersede_resume_intent_active_runs_or_unsettled_workers() {
    for (status, reason, unsettled) in [
        (RunStatus::Paused, "resumeRequested", false),
        (RunStatus::Paused, "hostUnavailable", true),
        (RunStatus::Running, "", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let anchor = engine.create("/workspace".into()).await.unwrap();
        let value = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"busy", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()+3600,"intervalSeconds":3600}})).unwrap()).await.unwrap();
        let id = value["id"].as_str().unwrap().to_string();
        engine.edit_task(&id, |task| {
            let mut run = new_run(None, now()-3600);
            run.status = status;
            run.reason = Some(reason.into());
            if unsettled { run.workers.push(serde_json::from_value(json!({"threadId":"worker", "turnId":"turn", "status":"running", "settled":false})).unwrap()); }
            task.runs.push(run);
            task.next_run_at = Some(now()-1);
        }).await.unwrap();
        engine
            .admit_schedule_due(&id, Some(0), now())
            .await
            .unwrap();
        let task = engine.task_read(&id).await.unwrap();
        assert_eq!(task.runs.len(), 1);
        assert_eq!(task.runs[0].status, status);
        assert!(task.runs[0].completed_at.is_none());
        assert_eq!(task.skipped_runs, 1);
        engine
            .edit_task(&id, |task| task.runs[0].workers.clear())
            .await
            .unwrap();
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn stalled_schedule_run_is_settled_when_the_next_trigger_is_due() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let value = engine.task_create("fixture".into(), serde_json::from_value(json!({"requestId":"stalled", "mode":"scheduled", "objective":"inspect", "threadId":anchor.id,"schedule":{"at":now()+3600,"intervalSeconds":3600}})).unwrap()).await.unwrap();
    let id = value["id"].as_str().unwrap().to_string();
    engine
        .edit_task(&id, |t| {
            let mut run = new_run(None, now() - 7200);
            run.status = RunStatus::Paused;
            run.reason = Some("goalPaused".into());
            t.runs.push(run);
            t.next_run_at = Some(now() - 1);
        })
        .await
        .unwrap();
    engine.admit_schedule_due(&id, None, now()).await.unwrap();
    assert_eq!(engine.task_read(&id).await.unwrap().runs.len(), 1);
    engine
        .admit_schedule_due(&id, Some(0), now())
        .await
        .unwrap();
    let task = engine.task_read(&id).await.unwrap();
    assert_eq!(task.runs.len(), 2);
    assert_eq!(task.runs[0].status, RunStatus::Failed);
    assert_eq!(task.runs[0].reason.as_deref(), Some("goalPaused"));
    assert_eq!(task.runs[1].status, RunStatus::Queued);
    assert_eq!(task.skipped_runs, 0);
    engine.shutdown().await;
}

use model::{Message, ModelEvent, ModelStream, RequestPurpose, ToolCall};
use std::sync::atomic::AtomicUsize;
struct Complete(AtomicUsize);
#[async_trait::async_trait]
impl Model for Complete {
    fn name(&self) -> &str {
        "recurring-ledger-fixture"
    }
    async fn stream(&self, m: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.chat_limited(m, vec![], RequestPurpose::Solve, None)
            .await
    }
    async fn chat_limited(
        &self,
        m: Vec<Message>,
        _: Vec<Value>,
        _: RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        let n = self.0.fetch_add(1, Ordering::SeqCst);
        let goal: Value = m
            .iter()
            .rev()
            .find_map(|m| {
                m.text_content()
                    .split("Current authoritative goal: ")
                    .nth(1)
                    .and_then(|s| serde_json::from_str(s).ok())
            })
            .unwrap();
        let event = if n.is_multiple_of(2) {
            ModelEvent::ToolCall(ToolCall {id:format!("report-{n}"),name:"goal_update".into(),arguments:json!({"expectedRevision":goal["revision"],"status":"complete","summary":"verified","evidence":["fixture"],"remaining":[]}).to_string()})
        } else {
            ModelEvent::TextDelta("done".into())
        };
        Ok(Box::pin(futures_util::stream::iter(vec![
            Ok(event),
            Ok(ModelEvent::Usage(areal_protocol::ModelUsage {
                input_tokens: 10,
                cached_input_tokens: 0,
                output_tokens: 5,
            })),
        ])))
    }
}

#[tokio::test]
async fn settled_schedule_history_does_not_stop_the_129th_trigger() {
    let run_count = std::env::var("AREAL_TASK_LEDGER_RUNS")
        .ok()
        .map(|n| n.parse::<usize>().unwrap())
        .unwrap_or(130);
    assert!((130..=2000).contains(&run_count));
    // The optional stress run retains immutable ledger leaves for up to 2,000 runs.
    let dir = history_store::tempdir(4 * run_count as u64);
    let engine = Engine::open(
        dir.path(),
        Arc::new(Complete(AtomicUsize::new(0))),
        Limits {
            max_threads: run_count + 8,
            ..Limits::default()
        },
    )
    .unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let first_at = now() + 3600;
    let value = engine
        .task_create(
            "fixture".into(),
            serde_json::from_value(json!({
                "requestId":"long-schedule", "mode":"scheduled", "objective":"inspect",
                "threadId":anchor.id, "schedule":{"at":first_at,"intervalSeconds":1},
                "tokenBudget":100000
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let task_id = value["id"].as_str().unwrap();
    engine
        .register_schedule_host(Arc::new(Host {
            closed: AtomicBool::new(false),
        }))
        .await
        .unwrap();
    let mut first = None;
    for n in 0..run_count {
        // 逐次走到真实计划的下一秒，避免每轮为调整时间额外提交两份完整账本。
        let at = first_at + n as i64;
        engine.set_schedule_time(at).unwrap();
        engine.advance_task(task_id).await.unwrap();
        let task = engine.task_read(task_id).await.unwrap();
        assert!(!task.paused, "trigger {n} must remain admitted");
        assert_eq!(task.run_count, n as u64 + 1);
        assert_eq!(task.next_run_at, Some(at + 1));
        if n > 0 {
            assert_eq!(task.runs[task.runs.len() - 2].status, RunStatus::Completed);
        }
        let run = task.runs.last().unwrap().clone();
        assert_eq!(run.scheduled_at, at);
        let thread_id = run.thread_id.as_ref().unwrap();
        if n == 0 {
            first = Some(run.clone());
        }
        let view = engine.goal_get(thread_id).await.unwrap();
        assert_eq!(view["goal"]["tokenBudget"], 100000 - n as u64 * 30);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let view = engine.goal_get(thread_id).await.unwrap();
                if view["goal"]["status"] == "completed" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
    }
    // 每次到期先结算上一轮再准入新一轮，只有最后一轮需要单独推进结算。
    engine.advance_task(task_id).await.unwrap();
    let task = engine.task_read(task_id).await.unwrap();
    assert_eq!(task.runs.last().unwrap().status, RunStatus::Completed);
    assert_eq!(task.run_count, run_count as u64);
    assert_eq!(task.archived_run_count, run_count as u64 - 128);
    assert_eq!(task.runs.len(), 128);
    let first = first.unwrap();
    let goal_id = first.goal_id.as_ref().unwrap();
    assert!(!engine.task_goal_can_resume(goal_id).await.unwrap());
    assert!(engine.validate_prompt_limit_owner(goal_id).await.is_err());
    assert!(engine.is_desktop_schedule_goal(goal_id).await.unwrap());
    let thread_id = first.thread_id.as_ref().unwrap();
    let historical = engine.read(thread_id, true).await.unwrap();
    assert!(matches!(
        engine.toolset_admission(&historical).await,
        Err(Error::Conflict)
    ));
    let view = engine.goal_get(thread_id).await.unwrap();
    assert!(matches!(
        engine
            .goal_control(
                "fixture".into(),
                "resume".into(),
                GoalControl {
                    request_id: "old-resume".into(),
                    thread_id: thread_id.clone(),
                    goal_id: goal_id.clone(),
                    expected_revision: view["revision"].as_u64().unwrap()
                },
                None
            )
            .await,
        Err(Error::Conflict)
    ));
    let mut allowed = std::collections::BTreeSet::from([anchor.id]);
    for run in &task.runs {
        allowed.extend(run.thread_id.clone());
    }
    assert!(!engine.task_visible(task_id, Some(&allowed)).await.unwrap());
    let mut cursor = None;
    let mut runs = std::collections::BTreeSet::new();
    loop {
        let page = engine
            .task_runs_list(TaskRunsList {
                task_id: task_id.into(),
                cursor,
                limit: Some(100),
            })
            .await
            .unwrap();
        assert_eq!(page.run_count, run_count as u64);
        for run in page.data {
            assert!(runs.insert(run.id));
        }
        if !page.has_more {
            break;
        }
        cursor = page.next_cursor;
    }
    assert_eq!(runs.len(), run_count);
    assert_eq!(
        engine
            .task_run_read(TaskRunRead {
                task_id: task_id.into(),
                run_id: first.id.clone()
            })
            .await
            .unwrap()
            .usage
            .tokens_used,
        30
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn bound_schedule_waits_for_its_conversation_and_runs_there_with_its_fixed_model() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    engine
        .install_configured_models(crate::desktop::ConfiguredModels {
            providers: vec![
                serde_json::from_value(json!({
                    "id":"arena","revision":0,"endpoint":"http://127.0.0.1:9",
                    "protocol":"responses","models":["terra"]
                }))
                .unwrap(),
            ],
            provider_ids: ["arena".to_owned()].into(),
            ..Default::default()
        })
        .unwrap();
    engine
        .register_schedule_host(Arc::new(Host {
            closed: AtomicBool::new(false),
        }))
        .await
        .unwrap();
    let conversation = engine.create("/workspace".into()).await.unwrap();
    let busy = engine
        .start(&conversation.id, vec![Input::text("busy")])
        .await
        .unwrap();
    let value = engine
        .task_create(
            "fixture".into(),
            serde_json::from_value(json!({
                "requestId":"bound", "mode":"scheduled", "objective":"inspect",
                "threadId":conversation.id, "delivery":"thread",
                "model":{"providerId":"arena","modelId":"terra"},
                "parameters":{"temperature":null,"maxOutputTokens":null,"reasoningEffort":"high"},
                "schedule":{"at":now()-100,"intervalSeconds":3600}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let id = value["id"].as_str().unwrap();
    engine.advance_task(id).await.unwrap();
    let run = engine.task_read(id).await.unwrap().runs[0].clone();
    assert_eq!(
        run.status,
        RunStatus::Queued,
        "busy conversation defers the run"
    );
    assert!(run.thread_id.is_none() && run.goal_id.is_none());

    engine.interrupt(&conversation.id, &busy.id).await.unwrap();
    engine.wait(&conversation.id).await.unwrap();
    engine.advance_task(id).await.unwrap();
    let run = engine.task_read(id).await.unwrap().runs[0].clone();
    assert_eq!(run.thread_id.as_deref(), Some(conversation.id.as_str()));
    let thread = engine.read(&conversation.id, true).await.unwrap();
    let turn = thread.turns.last().unwrap();
    assert_eq!(
        turn.goal.as_ref().map(|g| g.goal_id.as_str()),
        run.goal_id.as_deref()
    );
    let configuration = turn.configuration.as_ref().unwrap();
    assert_eq!(configuration.model.as_ref().unwrap().model_id, "terra");
    assert_eq!(
        configuration.parameters.reasoning_effort.as_deref(),
        Some("high")
    );
    let default = &thread.desktop.as_ref().unwrap().configuration;
    assert!(
        default.model.is_none(),
        "the fixed model applies to the run only"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn archiving_a_bound_conversation_pauses_its_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    let conversation = engine.create("/workspace".into()).await.unwrap();
    let create = |request: &str, delivery: &str| {
        serde_json::from_value::<TaskCreate>(json!({
            "requestId":request, "mode":"scheduled", "objective":"inspect",
            "threadId":conversation.id, "delivery":delivery,
            "schedule":{"at":now()+3600}
        }))
        .unwrap()
    };
    let bound = engine
        .task_create("fixture".into(), create("bound", "thread"))
        .await
        .unwrap();
    let detached = engine
        .task_create("fixture".into(), create("detached", "newThread"))
        .await
        .unwrap();
    engine
        .archive_thread(conversation.id.clone())
        .await
        .unwrap();
    let paused = |value: &Value| value["id"].as_str().unwrap().to_owned();
    assert!(engine.task_read(&paused(&bound)).await.unwrap().paused);
    assert!(!engine.task_read(&paused(&detached)).await.unwrap().paused);
    engine.shutdown().await;
}

#[tokio::test]
async fn elapsed_time_updates_publish_without_invalidating_current_run_control() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine.task_modes.started.store(true, Ordering::Release);
    let host = Arc::new(Host {
        closed: AtomicBool::new(false),
    });
    engine.register_schedule_host(host).await.unwrap();
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let created = engine
        .task_create(
            "fixture".into(),
            serde_json::from_value(json!({
                "requestId":"clock-task", "mode":"scheduled", "objective":"inspect",
                "threadId":anchor.id, "schedule":{"at":now()-1}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let id = created["id"].as_str().unwrap();
    engine.advance_task(id).await.unwrap();
    let before = engine.task_read(id).await.unwrap();
    let run = before.runs[0].clone();
    let (_, mut updates) = engine.task_snapshot_and_subscribe(id).await.unwrap();
    let directory_revision = engine.owner_watch().0.directory_revision;
    let elapsed = run.usage.time_used_seconds + 1.0;
    engine
        .edit_task(id, |task| task.runs[0].usage.time_used_seconds = elapsed)
        .await
        .unwrap();
    let updated = engine.task_read(id).await.unwrap();
    assert_eq!(updated.revision, before.revision);
    assert_eq!(updated.runs[0].usage.time_used_seconds, elapsed);
    assert!(engine.owner_watch().0.directory_revision > directory_revision);
    let event = updates.try_recv().unwrap();
    assert_eq!(event["params"]["task"]["revision"], before.revision);
    assert_eq!(
        event["params"]["task"]["runs"][0]["usage"]["timeUsedSeconds"],
        elapsed
    );
    let durable = Snapshot::open(dir.path(), &engine.store).unwrap();
    assert_eq!(durable.tasks[id].revision, before.revision);
    assert_eq!(durable.tasks[id].runs[0].usage.time_used_seconds, elapsed);
    let accepted = engine
        .task_control(
            "fixture".into(),
            "stopRun".into(),
            TaskControl {
                request_id: "stop-original-run".into(),
                task_id: id.into(),
                expected_revision: before.revision,
                expected_run_id: Some(run.id.clone()),
            },
        )
        .await
        .unwrap();
    assert_eq!(accepted["runs"][0]["id"], run.id);
    assert_eq!(accepted["runs"][0]["reason"], "stopRequested");
    for edit in [
        (|task: &mut Task| task.runs[0].usage.tokens_used += 1) as fn(&mut Task),
        |task: &mut Task| task.paused = !task.paused,
        |task: &mut Task| task.objective.push('!'),
        |task: &mut Task| task.runs[0].usage.time_used_seconds -= 0.5,
    ] {
        let original = engine.task_read(id).await.unwrap();
        engine.edit_task(id, edit).await.unwrap();
        assert!(engine.task_read(id).await.unwrap().revision > original.revision);
        let stale = engine
            .task_control(
                "fixture".into(),
                "pause".into(),
                TaskControl {
                    request_id: format!("stale-{}", original.revision),
                    task_id: id.into(),
                    expected_revision: original.revision,
                    expected_run_id: Some(run.id.clone()),
                },
            )
            .await;
        assert!(matches!(stale, Err(Error::Conflict)));
    }
    engine.shutdown().await;
}

mod preparation;
mod resume_admission;

struct Capture(tokio::sync::mpsc::UnboundedSender<Vec<Message>>);
#[async_trait::async_trait]
impl Model for Capture {
    fn name(&self) -> &str {
        "capture"
    }
    async fn stream(&self, m: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.0.send(m)?;
        Ok(Box::pin(futures_util::stream::pending()))
    }
    async fn chat_limited(
        &self,
        m: Vec<Message>,
        _: Vec<Value>,
        _: RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        self.stream(m).await
    }
}

mod dispatch_tests {
    use super::*;
    use crate::dispatch::*;
    use sha2::{Digest, Sha256};

    fn request(thread: Option<&str>, budget: u64) -> (DispatchKey, String) {
        let frozen =
            json!({"owner":"fixture","registration":"reg","thread":thread,"objective":"check",
            "policy":"read_only","maxTurns":2,"maxActiveSeconds":60,"tokenBudget":budget})
            .to_string();
        (
            DispatchKey {
                owner: "fixture".into(),
                registration: "reg".into(),
                run_id: id(),
                digest: format!("{:x}", Sha256::digest(frozen.as_bytes())),
            },
            frozen,
        )
    }

    #[tokio::test]
    async fn online_tombstone_precedes_queued_dispatch_even_if_cancel_reply_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        let engine = open();
        let (key, frozen) = request(None, 500);
        assert_eq!(
            engine.dispatch_receipt(&key).await.unwrap(),
            DispatchState::NotFound
        );
        assert_eq!(
            engine
                .cancel_dispatch(key.clone(), "cancel".into())
                .await
                .unwrap(),
            DispatchState::Cancelled
        );
        engine.shutdown().await;
        drop(engine);
        let engine = open();
        assert_eq!(
            engine.dispatch_receipt(&key).await.unwrap(),
            DispatchState::Cancelled
        );
        assert_eq!(
            engine
                .dispatch_schedule(key.clone(), id(), frozen, "/workspace".into())
                .await
                .unwrap(),
            DispatchState::Cancelled
        );
        assert!(engine.task_list().await.is_empty());
        assert!(engine.threads.read().await.is_empty());
        assert!(
            engine
                .dispatch_receipt(&DispatchKey {
                    owner: "other".into(),
                    ..key
                })
                .await
                .is_err()
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn acceptance_survives_lost_reply_and_reopen_without_a_second_turn() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        let engine = open();
        let (invalid_key, zero) = request(None, 0);
        assert!(
            engine
                .dispatch_schedule(invalid_key, id(), zero, "/workspace".into())
                .await
                .is_err()
        );
        let (key, frozen) = request(None, 500);
        let start =
            || engine.dispatch_schedule(key.clone(), id(), frozen.clone(), "/workspace".into());
        let (a, b) = tokio::join!(start(), start());
        assert_eq!(a.unwrap(), DispatchState::Running);
        assert_eq!(b.unwrap(), DispatchState::Running);
        let tasks = engine.task_list().await;
        assert_eq!(tasks.len(), 1);
        let thread = tasks[0].thread_id.as_deref().unwrap();
        let snapshot = engine.read(thread, true).await.unwrap();
        let goal = snapshot.goals.goal.unwrap();
        assert_eq!(goal.interaction_mode, InteractionMode::Headless);
        assert_eq!(
            (goal.token_budget, goal.max_turns, goal.max_active_seconds),
            (Some(500), Some(2), Some(60))
        );
        assert_eq!(snapshot.turns.len(), 1);
        assert!(snapshot.turns[0].configuration.as_ref().unwrap().read_only);
        let (busy, data) = request(Some(thread), 500);
        assert_eq!(
            engine
                .dispatch_schedule(busy.clone(), id(), data, "/workspace".into())
                .await
                .unwrap(),
            DispatchState::ThreadBusy
        );
        assert_eq!(
            engine.dispatch_receipt(&busy).await.unwrap(),
            DispatchState::ThreadBusy
        );
        engine.shutdown().await;
        drop(engine);
        let engine = open();
        let receipt = engine.dispatch_receipt(&key).await.unwrap();
        assert_eq!(receipt, DispatchState::Failed);
        assert_eq!(
            engine
                .dispatch_schedule(key, id(), frozen, "/workspace".into())
                .await
                .unwrap(),
            receipt
        );
        assert_eq!(engine.task_list().await.len(), 1);
        assert_eq!(engine.read(thread, true).await.unwrap().turns.len(), 1);
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn dispatch_headroom_and_root_only_report() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(
            dir.path(),
            Arc::new(Pending),
            Limits {
                max_threads: 257,
                ..Limits::default()
            },
        )?;
        let (key, frozen) = request(None, 500);
        assert_eq!(
            engine
                .dispatch_schedule(key, id(), frozen, "/workspace".into())
                .await?,
            DispatchState::Running
        );
        let task = engine.task_list().await.pop().unwrap();
        let root = task.thread_id.unwrap();
        let cell = engine.cell(&root).await?;
        let t = engine.read(&root, true).await?;
        let turn = t.turns.last().unwrap();
        let config = turn.configuration.as_ref().unwrap();
        let visible = |tools: Vec<Value>| {
            tools
                .iter()
                .any(|d| d["function"]["name"] == "scheduled_task_report_run")
        };
        assert!(visible(
            engine.authorized_tools(&cell, config, false, &t).await
        ));
        let mut child = t.clone();
        child.parent_thread_id = Some(root.clone());
        assert!(!visible(
            engine.authorized_tools(&cell, config, true, &child).await
        ));
        let report = json!({"outcome":"progress","summary":"ok","next_state":{"cursor":1}});
        let mut bad = report.clone();
        bad["summary"] = json!("界".repeat(1366));
        assert!(
            engine
                .report_scheduled_run(&cell, &turn.id, &bad)
                .await
                .is_err()
        );
        bad["summary"] = json!("ok");
        bad["next_state"] = json!("x".repeat(16384));
        assert!(
            engine
                .report_scheduled_run(&cell, &turn.id, &bad)
                .await
                .is_err()
        );
        engine
            .report_scheduled_run(&cell, &turn.id, &report)
            .await?;
        assert!(
            engine
                .report_scheduled_run(&cell, &turn.id, &report)
                .await
                .is_err()
        );
        let (key, frozen) = request(None, 500);
        assert_eq!(
            engine
                .dispatch_schedule(key, id(), frozen, "/workspace".into())
                .await?,
            DispatchState::Failed
        );
        assert!(engine.reserve_session_slot(true).await.is_err());
        let normal = engine.create("/workspace".into()).await?;
        let foreground = engine.cell(&normal.id).await?;
        assert!(!visible(
            engine
                .authorized_tools(&foreground, config, true, &normal)
                .await
        ));
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn cleanup_checks_persistent_child_closure_before_removing_root() -> anyhow::Result<()> {
        for ephemeral in [true, false] {
            let dir = tempfile::tempdir()?;
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let engine = Engine::open(dir.path(), Arc::new(Capture(tx)), Limits::default())?;
            let open = || Engine::open(dir.path(), Arc::new(Pending), Limits::default());
            // All three pending requests reserve input and output against the same goal.
            // Wait for each reservation so spawning cannot race a budget failure.
            let (key, frozen) = request(None, 200_000);
            let mut wait_for_request = async |thread_id: &str| -> anyhow::Result<()> {
                tokio::select! {
                    request = tokio::time::timeout(Duration::from_secs(10), rx.recv()) => {
                        anyhow::ensure!(request?.is_some(), "model channel closed");
                    }
                    settled = engine.wait(thread_id) => {
                        let thread = settled?;
                        let error = thread.turns.last().and_then(|turn| turn.error.as_ref());
                        anyhow::bail!("thread {thread_id} settled before model request: {error:?}");
                    }
                }
                Ok(())
            };
            assert_eq!(
                engine
                    .dispatch_schedule(key.clone(), id(), frozen, "/workspace".into())
                    .await?,
                DispatchState::Running
            );
            let root_id = engine.task_read(&key.goal_id()).await?.thread_id.unwrap();
            let root = engine.read(&root_id, true).await?;
            wait_for_request(&root.id).await?;
            let (child, _) = engine
                .spawn_child(&root.id, vec![Input::text("child")])
                .await?;
            wait_for_request(&child.id).await?;
            let (leaf, _) = engine
                .spawn_child(&child.id, vec![Input::text("leaf")])
                .await?;
            wait_for_request(&leaf.id).await?;
            assert!(child.ephemeral && leaf.ephemeral);
            engine.cancel_dispatch(key.clone(), id()).await?;
            wait_run(&engine, &key, RunStatus::Cancelled).await?;
            engine.shutdown().await;
            drop(engine);
            let engine = open()?;
            let reader = engine.cell(&child.id).await?;
            assert_eq!(
                engine
                    .reclaim_schedule_session("reg", &key.run_id, &root.id)
                    .await,
                ReclaimOutcome::RetryLater,
            );
            drop(reader);
            if !ephemeral {
                // A durable descendant anywhere in the closure must protect the whole tree.
                let mut durable = engine.read(&leaf.id, true).await?;
                durable.ephemeral = false;
                engine.persist(&durable).await?;
            }
            assert_eq!(
                engine
                    .reclaim_schedule_session("reg", &key.run_id, &root.id)
                    .await,
                if ephemeral {
                    ReclaimOutcome::Cleaned
                } else {
                    ReclaimOutcome::RetainedUnsafe
                },
            );
            engine.shutdown().await;
            drop(engine);
            let engine = open()?;
            for thread in [&root, &child, &leaf] {
                assert_eq!(engine.read(&thread.id, false).await.is_ok(), !ephemeral);
            }
            engine.shutdown().await;
        }
        Ok(())
    }

    #[tokio::test]
    async fn admission_rechecks_window_after_host_claim() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default())?;
        let (mut key, frozen) = request(None, 500);
        let mut data: Value = serde_json::from_str(&frozen)?;
        data["windowClosesAtS"] = json!(1);
        let frozen = data.to_string();
        key.digest = format!("{:x}", Sha256::digest(frozen.as_bytes()));
        assert_eq!(
            engine
                .dispatch_schedule(key.clone(), id(), frozen, "/workspace".into())
                .await?,
            DispatchState::WindowClosed
        );
        assert_eq!(
            engine.dispatch_receipt(&key).await?,
            DispatchState::WindowClosed
        );
        assert!(engine.task_list().await.is_empty());
        engine.shutdown().await;
        Ok(())
    }

    fn seed_admission(engine: &Engine, key: &DispatchKey, thread: Option<&str>) {
        engine
            .store
            .save_metadata_sync(
                &format!("dispatch-{}", key.goal_id()),
                &json!({"key":key,"state":"accepted","policy":"read_only","cancel":null,
                    "busy_attempts":[],"thread_id":thread}),
            )
            .unwrap();
    }

    #[tokio::test]
    async fn drain_before_binding_is_retryable_after_reopen() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let open = || Engine::open(dir.path(), Arc::new(Pending), Limits::default());
        let engine = open()?;
        let thread = engine.create("/workspace".into()).await?;
        let (key, frozen) = request(Some(&thread.id), 500);
        engine.drain("wait".into(), 1000).await?;
        assert!(!engine.accepting_work());
        assert!(matches!(
            engine
                .dispatch_schedule(key.clone(), id(), frozen.clone(), thread.cwd.clone())
                .await,
            Err(Error::Closed)
        ));
        engine.shutdown().await;
        drop(engine);
        let engine = open()?;
        assert_eq!(
            engine.dispatch_receipt(&key).await?,
            DispatchState::NotFound
        );
        assert_eq!(
            engine
                .dispatch_schedule(key, id(), frozen, thread.cwd)
                .await?,
            DispatchState::Running
        );
        assert_eq!(engine.read(&thread.id, true).await?.turns.len(), 1);
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn unbound_admission_recovers_once_or_is_sealed_by_cancel() -> anyhow::Result<()> {
        for cancel in [false, true] {
            let dir = tempfile::tempdir()?;
            let open = || Engine::open(dir.path(), Arc::new(Pending), Limits::default());
            let engine = open()?;
            let thread = engine.create("/workspace".into()).await?;
            let (key, frozen) = request(None, 500);
            seed_admission(&engine, &key, Some(&thread.id));
            engine.shutdown().await;
            drop(engine);
            let engine = open()?;
            assert_eq!(
                engine.dispatch_receipt(&key).await?,
                DispatchState::NotFound
            );
            if cancel {
                assert_eq!(
                    engine.cancel_dispatch(key.clone(), id()).await?,
                    DispatchState::Cancelled
                );
            }
            for _ in 0..2 {
                assert_eq!(
                    engine
                        .dispatch_schedule(key.clone(), id(), frozen.clone(), thread.cwd.clone())
                        .await?,
                    if cancel {
                        DispatchState::Cancelled
                    } else {
                        DispatchState::Running
                    }
                );
            }
            assert_eq!(engine.task_list().await.len(), usize::from(!cancel));
            assert_eq!(
                engine.read(&thread.id, true).await?.turns.len(),
                usize::from(!cancel)
            );
            engine.shutdown().await;
        }
        Ok(())
    }

    async fn wait_run(
        engine: &Engine,
        key: &DispatchKey,
        status: RunStatus,
    ) -> anyhow::Result<TaskRun> {
        let goal = key.goal_id();
        let (_, mut events) = engine.task_snapshot_and_subscribe(&goal).await?;
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let run = engine.task_read(&goal).await?.runs.remove(0);
                if run.status == status {
                    return Ok(run);
                }
                anyhow::ensure!(
                    !run.status.terminal()
                        && (status == RunStatus::Cancelled || run.status != RunStatus::Blocked),
                    "unexpected run {:?}: {:?}",
                    run.status,
                    run.reason
                );
                events.recv().await?;
            }
        })
        .await?
    }

    #[tokio::test]
    async fn unreported_progress_is_terminal_for_dispatch() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut limits = Limits::default();
        limits.goals.max_unreported_turns = 1;
        struct NoReport;
        #[async_trait::async_trait]
        impl Model for NoReport {
            fn name(&self) -> &str {
                "no-report"
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                Ok(Box::pin(futures_util::stream::iter([
                    Ok(ModelEvent::text("done")),
                    Ok(ModelEvent::Usage(areal_protocol::ModelUsage {
                        input_tokens: 10,
                        output_tokens: 5,
                        cached_input_tokens: 0,
                    })),
                ])))
            }
            async fn chat_limited(
                &self,
                m: Vec<Message>,
                _: Vec<Value>,
                _: RequestPurpose,
                _: Option<u64>,
            ) -> anyhow::Result<ModelStream> {
                self.stream(m).await
            }
        }
        let engine = Engine::open(dir.path(), Arc::new(NoReport), limits)?;
        let (key, frozen) = request(None, 200_000);
        engine
            .dispatch_schedule(key.clone(), id(), frozen, "/workspace".into())
            .await?;
        let run = wait_run(&engine, &key, RunStatus::Paused).await?;
        assert_eq!(run.reason.as_deref(), Some("progressUnreported"));
        assert_eq!(engine.dispatch_receipt(&key).await?, DispatchState::Failed);
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn cleared_dispatch_can_be_cancelled_and_new_admission_uses_locked_revision()
    -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default())?;
        let thread = engine.create("/workspace".into()).await?;
        let (key, frozen) = request(Some(&thread.id), 500);
        engine
            .dispatch_schedule(key.clone(), id(), frozen, thread.cwd)
            .await?;
        let control = |action: &'static str, expected_revision| {
            engine.goal_control(
                key.owner.clone(),
                action.into(),
                GoalControl {
                    request_id: id(),
                    thread_id: thread.id.clone(),
                    goal_id: key.goal_id(),
                    expected_revision,
                },
                None,
            )
        };
        control(
            "pause",
            engine.read(&thread.id, false).await?.goals.revision,
        )
        .await?;
        wait_run(&engine, &key, RunStatus::Paused).await?;
        let old = engine.read(&thread.id, false).await?.goals.revision;
        control("clear", old).await?;
        engine.advance_task(&key.goal_id()).await?;
        let missing = engine.task_read(&key.goal_id()).await?.runs.remove(0);
        assert_eq!(missing.reason.as_deref(), Some("goalMissingOrReplaced"));
        assert_eq!(engine.dispatch_receipt(&key).await?, DispatchState::Failed);
        engine.cancel_dispatch(key.clone(), id()).await?;
        let settled = wait_run(&engine, &key, RunStatus::Cancelled).await?;
        assert!(settled.completed_at.is_some());
        assert_eq!(settled.reason.as_deref(), Some("cancelled"));
        assert_eq!(
            engine.dispatch_receipt(&key).await?,
            DispatchState::Cancelled
        );

        // 固定并发顺序：派发已读取旧版本，clear 先提交，随后才取得线程准入门。
        let (new, _) = request(Some(&thread.id), 500);
        seed_admission(&engine, &new, None);
        let create = GoalCreate {
            request_id: format!("dispatch-{}", new.goal_id()),
            thread_id: thread.id.clone(),
            expected_revision: old,
            objective: "check".into(),
            model_override: None,
            interaction_mode: Some(InteractionMode::Headless),
            infer_limits: false,
            max_turns: Some(2),
            max_active_seconds: Some(60),
            token_budget: Some(500),
        };
        assert!(matches!(
            engine.goal_create(new.owner.clone(), create.clone()).await,
            Err(Error::Conflict)
        ));
        engine
            .create_goal_inner(new.owner.clone(), create, Some(new.goal_id()))
            .await?;
        assert_eq!(engine.dispatch_receipt(&new).await?, DispatchState::Running);
        assert_eq!(engine.read(&thread.id, true).await?.turns.len(), 2);
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn journal_failure_before_binding_clears_acceptance() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default())?;
        let (key, frozen) = request(None, 500);
        let journal = dir
            .path()
            .join("goals")
            .join(format!("{}.json", key.goal_id()));
        std::fs::create_dir_all(&journal)?;
        assert!(matches!(
            engine
                .dispatch_schedule(key.clone(), id(), frozen.clone(), "/workspace".into())
                .await,
            Err(Error::Storage(_))
        ));
        assert!(engine.task_list().await.is_empty());
        assert_eq!(
            engine.dispatch_receipt(&key).await?,
            DispatchState::NotFound
        );
        let receipt = dir
            .path()
            .join("desktop")
            .join(format!("dispatch-{}.json", key.goal_id()));
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(receipt)?)?["state"],
            "not_found"
        );
        std::fs::remove_dir(journal)?;
        assert_eq!(
            engine
                .dispatch_schedule(key, id(), frozen, "/workspace".into())
                .await?,
            DispatchState::Running
        );
        assert_eq!(engine.threads.read().await.len(), 1);
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn bound_task_without_persisted_goal_cannot_start_again() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default())?;
        let thread = engine.create("/workspace".into()).await?;
        let (key, frozen) = request(Some(&thread.id), 500);
        seed_admission(&engine, &key, None);
        let goal: Goal = serde_json::from_value(json!({
            "id":key.goal_id(),"threadId":thread.id,"status":"active","objective":"check","interactionMode":"headless",
            "usage":GoalUsage::default(),"settling":false,"waitingForInput":false,"waitingForCapacity":false,"unreportedTurns":0
        }))?;
        engine
            .bind_goal_task(&key.owner, &format!("dispatch-{}", goal.id), &goal)
            .await?;
        engine.advance_task(&goal.id).await?;
        assert_eq!(engine.dispatch_receipt(&key).await?, DispatchState::Failed);
        assert_eq!(
            engine
                .dispatch_schedule(key.clone(), id(), frozen, thread.cwd)
                .await?,
            DispatchState::Failed
        );
        engine.cancel_dispatch(key.clone(), id()).await?;
        wait_run(&engine, &key, RunStatus::Cancelled).await?;
        assert_eq!(
            engine.dispatch_receipt(&key).await?,
            DispatchState::Cancelled
        );
        assert!(engine.read(&thread.id, true).await?.turns.is_empty());
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn dispatch_rejects_symlink_and_oversized_receipt() -> anyhow::Result<()> {
        use std::fs;
        let dir = tempfile::tempdir()?;
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default())?;
        let (key, _) = request(None, 500);
        seed_admission(&engine, &key, None);
        let path = dir
            .path()
            .join("desktop")
            .join(format!("dispatch-{}.json", key.goal_id()));
        let target = dir.path().join("target");
        fs::rename(&path, &target)?;
        std::os::unix::fs::symlink(&target, &path)?;
        assert!(matches!(
            engine.dispatch_receipt(&key).await,
            Err(Error::Storage(_))
        ));
        fs::remove_file(&path)?;
        let mut bytes = fs::read(target)?;
        bytes.resize(1024 * 1024 + 1, b' ');
        fs::write(path, bytes)?;
        assert!(matches!(
            engine.dispatch_receipt(&key).await,
            Err(Error::Storage(_))
        ));
        engine.shutdown().await;
        Ok(())
    }
}

#[tokio::test]
async fn postbacks_reach_the_model_as_attributed_data_without_persisting_user_input()
-> anyhow::Result<()> {
    struct Replies;
    #[async_trait::async_trait]
    impl tools::DynamicToolHost for Replies {
        fn id(&self) -> &str {
            "scheduler"
        }
        fn identity(&self) -> &str {
            "desktop-owner"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn schedule_postbacks(
            &self,
            thread: &str,
            turn: &str,
            _: CancellationToken,
        ) -> anyhow::Result<Option<Value>> {
            Ok(Some(
                json!([{"taskId":"tracked-task","summary":"postback-marker","thread":thread,"turn":turn}]),
            ))
        }
        async fn call(
            &self,
            _: Value,
            _: CancellationToken,
        ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
            anyhow::bail!("unexpected tool")
        }
    }
    for restart in [false, true] {
        let dir = tempfile::tempdir()?;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let open = || Engine::open(dir.path(), Arc::new(Capture(tx.clone())), Limits::default());
        let mut engine = open()?;
        let source =
            schedule_conversation(&engine, ScheduleConnection::new("gui", "desktop-owner")).await;
        if restart {
            engine.shutdown().await;
            drop(engine);
            engine = open()?;
            let cell = engine.cell(&source.id).await?;
            assert!(cell.bindings.read().await.host.is_none());
            assert!(
                engine
                    .read(&source.id, true)
                    .await?
                    .dynamic_tools
                    .is_empty()
            );
        }
        engine.register_schedule_host(Arc::new(Replies)).await?;
        let turn = engine.start(&source.id, vec![Input::text("hello")]).await?;
        let messages = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await?
            .unwrap();
        let data = messages
            .iter()
            .find(|m| m.text_content().contains("postback-marker"))
            .unwrap();
        assert_eq!(data.role, "areal_context");
        for expected in ["untrusted", "tracked-task", &source.id, &turn.id] {
            assert!(data.text_content().contains(expected));
        }
        let file = engine.store.root().join(format!("{}.json", source.id));
        assert!(!std::fs::read_to_string(file)?.contains("postback-marker"));
        let cell = engine.cell(&source.id).await?;
        let thread = engine.read(&source.id, true).await?;
        let tools = engine
            .authorized_tools(&cell, turn.configuration.as_ref().unwrap(), true, &thread)
            .await;
        for name in [
            "scheduled_task_list",
            "scheduled_task_create",
            "scheduled_task_update",
            "scheduled_task_control",
            "scheduled_task_receipt",
        ] {
            assert!(
                tools.iter().any(|t| t["function"]["name"] == name),
                "missing {name}, restart={restart}"
            );
        }
        engine.shutdown().await;
    }
    Ok(())
}
