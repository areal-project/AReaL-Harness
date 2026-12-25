use areal_engine::{
    Engine, Error, Limits, SessionCatalog,
    model::{Message, Model, ModelStream},
    tools::DynamicToolHost,
};
use areal_protocol::{
    Input, Item, TurnStatus,
    goals::{GoalControl, GoalCreate},
    tasks::{Schedule, TaskControl, TaskCreate, TaskMode, TaskRunNow},
};
use async_trait::async_trait;
use futures_util::stream;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

struct StaticReplyModel {
    calls: AtomicUsize,
    seen_prompts: Mutex<Vec<String>>,
}

impl StaticReplyModel {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            seen_prompts: Mutex::new(Vec::new()),
        })
    }

    fn prompts(&self) -> Vec<String> {
        self.seen_prompts.lock().unwrap().clone()
    }
}

#[async_trait]
impl Model for StaticReplyModel {
    fn name(&self) -> &str {
        "static-reply"
    }

    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.seen_prompts
            .lock()
            .unwrap()
            .push(format!("{messages:?}"));
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(Box::pin(stream::iter([
            Ok(areal_engine::model::ModelEvent::TextDelta(format!(
                "ok-{n}"
            ))),
            Ok(areal_engine::model::ModelEvent::Usage(
                areal_protocol::ModelUsage {
                    input_tokens: 10,
                    cached_input_tokens: 0,
                    output_tokens: 5,
                },
            )),
        ])))
    }

    async fn chat_limited(
        &self,
        messages: Vec<Message>,
        _: Vec<Value>,
        _: areal_engine::model::RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        self.stream(messages).await
    }
}

struct TestScheduleHost;

#[async_trait]
impl DynamicToolHost for TestScheduleHost {
    fn id(&self) -> &str {
        "fault-isolation-host"
    }

    fn identity(&self) -> &str {
        "owner"
    }

    fn is_closed(&self) -> bool {
        false
    }

    async fn prepare_schedule(
        &self,
        _: Value,
        _: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<Value> {
        Ok(json!({}))
    }

    async fn call(
        &self,
        _: Value,
        _: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected external tool")
    }
}

async fn wait_turn_done(engine: &Engine, thread_id: &str, turn_id: &str) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let thread = engine.read(thread_id, true).await.unwrap();
        if thread
            .turns
            .iter()
            .any(|turn| turn.id == turn_id && turn.status != TurnStatus::InProgress)
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for turn {turn_id}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn corrupted_session_is_quarantined_while_healthy_sessions_keep_working() {
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let model = StaticReplyModel::new();
        let limits = Limits {
            session_catalog: mode,
            ..Default::default()
        };
        let engine = Engine::open(dir.path(), model.clone(), limits.clone()).unwrap();
        let broken = engine.create("/broken".into()).await.unwrap();
        let healthy = engine.create("/healthy".into()).await.unwrap();
        let turn = engine
            .start(&healthy.id, vec![Input::text("before-restart")])
            .await
            .unwrap();
        wait_turn_done(&engine, &healthy.id, &turn.id).await;
        engine.shutdown().await;
        drop(engine);

        let broken_path = dir.path().join(format!("{}.json", broken.id));
        let corrupt_bytes = b"{not-valid-session-json".to_vec();
        std::fs::write(&broken_path, &corrupt_bytes).unwrap();

        let reopened = Engine::open(dir.path(), model.clone(), limits).unwrap();
        let quarantined = reopened.corrupted_sessions();
        assert_eq!(quarantined.len(), 1, "{mode:?}");
        assert_eq!(quarantined[0].id, broken.id, "{mode:?}");

        // 坏会话必须返回明确存储错误，不能伪装成 NotFound 或静默丢失原始字节。
        let read_err = reopened.read(&broken.id, true).await.unwrap_err();
        assert!(
            matches!(read_err, Error::Storage(ref msg) if msg.contains("CORRUPTED_SESSION")),
            "{mode:?}: {read_err}"
        );
        assert!(
            reopened
                .start(&broken.id, vec![Input::text("should-fail")])
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(&broken_path).unwrap(), corrupt_bytes);

        // 健康会话可正常读取、继续对话，并可新建其他会话。
        let healthy_read = reopened.read(&healthy.id, true).await.unwrap();
        assert_eq!(healthy_read.turns.len(), 1);
        let turn2 = reopened
            .start(&healthy.id, vec![Input::text("after-restart")])
            .await
            .unwrap();
        wait_turn_done(&reopened, &healthy.id, &turn2.id).await;
        let updated = reopened.read(&healthy.id, true).await.unwrap();
        assert_eq!(updated.turns.len(), 2);
        assert!(updated.turns[1].items.iter().any(|item| matches!(
            item,
            Item::AgentMessage { text, .. } if text.starts_with("ok-")
        )));
        assert_eq!(updated.turns[1].status, TurnStatus::Completed);

        let created = reopened.create("/brand-new".into()).await.unwrap();
        assert_eq!(
            reopened.read(&created.id, false).await.unwrap().id,
            created.id
        );
        assert_eq!(std::fs::read(&broken_path).unwrap(), corrupt_bytes);
        reopened.shutdown().await;
    }
}

#[tokio::test]
async fn corrupted_parent_session_isolates_child_subtree_and_preserves_independent_roots() {
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        let dir = tempfile::tempdir().unwrap();
        let model = StaticReplyModel::new();
        let limits = Limits {
            session_catalog: mode,
            ..Default::default()
        };
        let engine = Engine::open(dir.path(), model.clone(), limits.clone()).unwrap();
        let independent_root = engine.create("/independent-root".into()).await.unwrap();
        let parent = engine.create("/parent".into()).await.unwrap();
        let child = engine.create("/child".into()).await.unwrap();
        engine.shutdown().await;
        drop(engine);

        // 将 child 的磁盘记录改写为隶属于 parent 的子 Agent 会话，且携带未完成的 InProgress Turn，再损坏 parent。
        let child_path = dir.path().join(format!("{}.json", child.id));
        let mut child_record: Value =
            serde_json::from_slice(&std::fs::read(&child_path).unwrap()).unwrap();
        child_record["thread"]["parentThreadId"] = json!(parent.id);
        child_record["thread"]["sessionId"] = json!(parent.id);
        child_record["thread"]["turns"] = json!([{
            "id": "in-progress-child-turn",
            "status": "inProgress",
            "items": []
        }]);
        let child_bytes = serde_json::to_vec(&child_record).unwrap();
        std::fs::write(&child_path, &child_bytes).unwrap();

        let parent_path = dir.path().join(format!("{}.json", parent.id));
        let corrupt_parent = b"{corrupt-parent-json".to_vec();
        std::fs::write(&parent_path, &corrupt_parent).unwrap();

        // 坏父会话不得因孤立子会话导致整个 Core 启动失败，独立健康根会话必须继续可用。
        let reopened = Engine::open(dir.path(), model.clone(), limits).unwrap();
        let quarantined: std::collections::BTreeSet<String> = reopened
            .corrupted_sessions()
            .into_iter()
            .map(|entry| entry.id)
            .collect();
        assert!(quarantined.contains(&parent.id), "{mode:?}");
        assert!(quarantined.contains(&child.id), "{mode:?}");
        assert!(
            matches!(
                reopened.read(&parent.id, true).await.unwrap_err(),
                Error::Storage(ref msg) if msg.contains("CORRUPTED_SESSION")
            ),
            "{mode:?}"
        );
        assert!(
            matches!(
                reopened.read(&child.id, true).await.unwrap_err(),
                Error::Storage(ref msg) if msg.contains("CORRUPTED_SESSION")
            ),
            "{mode:?}"
        );
        assert_eq!(std::fs::read(&parent_path).unwrap(), corrupt_parent);
        assert_eq!(std::fs::read(&child_path).unwrap(), child_bytes);

        let turn = reopened
            .start(&independent_root.id, vec![Input::text("root still works")])
            .await
            .unwrap();
        wait_turn_done(&reopened, &independent_root.id, &turn.id).await;
        let updated = reopened.read(&independent_root.id, true).await.unwrap();
        assert_eq!(updated.turns.len(), 1);
        assert_eq!(updated.turns[0].status, TurnStatus::Completed);
        reopened.shutdown().await;
    }
}

#[tokio::test]
async fn quarantined_session_counts_toward_thread_capacity_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let model = StaticReplyModel::new();
    let limits = Limits {
        max_threads: 2,
        ..Default::default()
    };
    let engine = Engine::open(dir.path(), model.clone(), limits.clone()).unwrap();
    let broken = engine.create("/broken".into()).await.unwrap();
    let healthy = engine.create("/healthy".into()).await.unwrap();
    engine.shutdown().await;
    drop(engine);

    std::fs::write(dir.path().join(format!("{}.json", broken.id)), b"{corrupt").unwrap();

    let reopened = Engine::open(dir.path(), model.clone(), limits.clone()).unwrap();
    assert_eq!(reopened.corrupted_sessions().len(), 1);
    assert_eq!(
        reopened.read(&healthy.id, false).await.unwrap().id,
        healthy.id
    );
    // 磁盘已有 1 健康 + 1 隔离会话（合计已达 max_threads=2），再创建必须被容量门禁拒绝，防止下次重启超限。
    let err = reopened.create("/third-overflow".into()).await.unwrap_err();
    assert!(
        matches!(err, Error::Exhausted(_)),
        "unexpected error: {err}"
    );
    let status = reopened.server_status().await;
    assert_eq!(status["capacity"]["maxThreads"], limits.max_threads);
    assert_eq!(status["capacity"]["threads"], limits.max_threads);
    reopened.shutdown().await;
    drop(reopened);

    // 二次重启仍可正常打开。
    let reopened_again = Engine::open(dir.path(), model, limits).unwrap();
    assert_eq!(
        reopened_again.read(&healthy.id, false).await.unwrap().id,
        healthy.id
    );
    reopened_again.shutdown().await;
}

#[tokio::test]
async fn goal_resume_preserves_quarantined_task_catalog_head_and_leaf() {
    let dir = tempfile::tempdir().unwrap();
    let model = StaticReplyModel::new();
    let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let goal_thread = engine.create("/goal-thread".into()).await.unwrap();
    let healthy_thread = engine.create("/healthy-thread".into()).await.unwrap();
    let created = engine
        .goal_create(
            "owner".into(),
            GoalCreate {
                request_id: "create-fg-goal".into(),
                thread_id: goal_thread.id.clone(),
                expected_revision: 0,
                objective: "foreground goal".into(),
                token_budget: Some(100_000),
                max_turns: Some(4),
                max_active_seconds: None,
                interaction_mode: None,
                model_override: None,
                infer_limits: false,
            },
        )
        .await
        .unwrap();
    let goal_id = created["goal"]["id"].as_str().unwrap().to_owned();
    let turn_id = created["turnId"].as_str().unwrap().to_owned();
    wait_turn_done(&engine, &goal_thread.id, &turn_id).await;
    let view = engine.goal_get(&goal_thread.id).await.unwrap();
    if view["goal"]["status"] == "active" {
        engine
            .goal_control(
                "owner".into(),
                "pause".into(),
                GoalControl {
                    request_id: "pause-fg-goal".into(),
                    thread_id: goal_thread.id.clone(),
                    goal_id: goal_id.clone(),
                    expected_revision: view["revision"].as_u64().unwrap(),
                },
                None,
            )
            .await
            .unwrap();
    }
    engine.shutdown().await;
    drop(engine);

    let catalog_path = dir.path().join("desktop/task-mode.json");
    let original_catalog: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    let task_key = format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(goal_id.as_bytes())
    );
    let original_head = original_catalog["tasks"][&task_key].clone();
    let original_body = original_head["body"].as_str().unwrap().to_owned();
    let leaf_path = dir.path().join("desktop/task-ledger").join(&original_body);
    let corrupt_leaf = b"{corrupt-goal-task-leaf".to_vec();
    std::fs::write(&leaf_path, &corrupt_leaf).unwrap();

    let reopened = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let view_after = reopened.goal_get(&goal_thread.id).await.unwrap();
    // 恢复已隔离任务的 Goal 必须显式拒绝，绝不能用新 leaf 覆盖原 catalog head。
    let resume_err = reopened
        .goal_control(
            "owner".into(),
            "resume".into(),
            GoalControl {
                request_id: "resume-corrupted-goal".into(),
                thread_id: goal_thread.id.clone(),
                goal_id: goal_id.clone(),
                expected_revision: view_after["revision"].as_u64().unwrap(),
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(resume_err, Error::Storage(ref msg) if msg.contains("CORRUPTED_TASK")),
        "expected CORRUPTED_TASK, got: {resume_err}"
    );
    let catalog_after: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    assert_eq!(catalog_after["tasks"][&task_key], original_head);
    assert_eq!(std::fs::read(&leaf_path).unwrap(), corrupt_leaf);

    // 其他健康会话仍可正常创建新 Goal 并完成一轮对话。
    let healthy_goal = reopened
        .goal_create(
            "owner".into(),
            GoalCreate {
                request_id: "create-healthy-goal".into(),
                thread_id: healthy_thread.id.clone(),
                expected_revision: 0,
                objective: "healthy goal".into(),
                token_budget: Some(100_000),
                max_turns: Some(2),
                max_active_seconds: None,
                interaction_mode: None,
                model_override: None,
                infer_limits: false,
            },
        )
        .await
        .unwrap();
    let healthy_turn = healthy_goal["turnId"].as_str().unwrap();
    wait_turn_done(&reopened, &healthy_thread.id, healthy_turn).await;
    // 写入健康 Goal 后，原损坏任务的 catalog head 与 leaf 字节依然原样保留。
    let catalog_final: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    assert_eq!(catalog_final["tasks"][&task_key], original_head);
    assert_eq!(std::fs::read(&leaf_path).unwrap(), corrupt_leaf);
    reopened.shutdown().await;
}

#[tokio::test]
async fn corrupted_scheduled_task_does_not_block_healthy_sessions_or_auto_rerun() {
    let dir = tempfile::tempdir().unwrap();
    let model = StaticReplyModel::new();
    let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let healthy_session = engine.create("/healthy".into()).await.unwrap();
    let task_thread_a = engine.create("/task-a".into()).await.unwrap();
    let task_thread_b = engine.create("/task-b".into()).await.unwrap();
    // 两项旧账本任务均已到期，重启后只显式推进健康任务。
    let due_at = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64)
        - 1;
    let task_a = engine
        .task_create(
            "owner".into(),
            TaskCreate {
                request_id: "create-task-a".into(),
                mode: TaskMode::Scheduled,
                objective: "corrupted scheduled task sentinel".into(),
                thread_id: Some(task_thread_a.id.clone()),
                source_thread_id: None,
                interaction_mode: None,
                delivery: None,
                model: None,
                parameters: None,
                schedule: Some(Schedule {
                    at: due_at,
                    interval_seconds: Some(3600),
                    timezone: None,
                }),
                schedule_v2: None,
                token_budget: None,
                max_turns: Some(1),
                max_active_seconds: None,
            },
        )
        .await
        .unwrap();
    let task_a_id = task_a["id"].as_str().unwrap().to_owned();
    let task_b = engine
        .task_create(
            "owner".into(),
            TaskCreate {
                request_id: "create-task-b".into(),
                mode: TaskMode::Scheduled,
                objective: "healthy scheduled task sentinel".into(),
                thread_id: Some(task_thread_b.id.clone()),
                source_thread_id: None,
                interaction_mode: None,
                delivery: None,
                model: None,
                parameters: None,
                schedule: Some(Schedule {
                    at: due_at,
                    interval_seconds: Some(3600),
                    timezone: None,
                }),
                schedule_v2: None,
                token_budget: None,
                max_turns: Some(1),
                max_active_seconds: None,
            },
        )
        .await
        .unwrap();
    let task_b_id = task_b["id"].as_str().unwrap().to_owned();
    engine.shutdown().await;
    drop(engine);

    // 精确损坏 task_a 的正文文件，保留 task_b 完好。
    let catalog_path = dir.path().join("desktop/task-mode.json");
    let catalog: Value = serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    let task_a_key = format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(task_a_id.as_bytes())
    );
    let task_a_body = catalog["tasks"][&task_a_key]["body"]
        .as_str()
        .unwrap()
        .to_owned();
    let bad_leaf = dir.path().join("desktop/task-ledger").join(&task_a_body);
    std::fs::write(&bad_leaf, b"{corrupt-task-leaf").unwrap();

    let reopened = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    reopened
        .register_schedule_host(Arc::new(TestScheduleHost))
        .await
        .unwrap();
    reopened.start_task_scheduler();

    assert!(
        reopened
            .task_read(&task_b_id)
            .await
            .unwrap()
            .runs
            .is_empty()
    );
    // 旧账本的损坏项不能妨碍健康项执行或触发坏任务重跑。
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            reopened.advance_schedule_fixture(&task_b_id).await.unwrap();
            let task = reopened.task_read(&task_b_id).await.unwrap();
            if let Some(run) = task.runs.first()
                && (matches!(
                    run.status,
                    areal_protocol::tasks::RunStatus::Paused
                        | areal_protocol::tasks::RunStatus::Blocked
                ) || run.status.terminal())
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("healthy due scheduled task should settle");
    let settled_b = reopened.task_read(&task_b_id).await.unwrap();
    assert_eq!(
        settled_b.runs.len(),
        1,
        "healthy task should run exactly once"
    );
    let run_b = &settled_b.runs[0];
    let run_b_thread = reopened
        .read(run_b.thread_id.as_deref().unwrap(), true)
        .await
        .unwrap();
    assert_eq!(
        run_b_thread.turns.len(),
        1,
        "healthy scheduled run should execute exactly one turn"
    );
    let prompts = model.prompts();
    let healthy_prompts: Vec<&String> = prompts
        .iter()
        .filter(|p| p.contains("healthy scheduled task sentinel"))
        .collect();
    assert!(!healthy_prompts.is_empty());
    assert!(
        healthy_prompts.iter().all(|p| p.contains(&run_b.id)),
        "every healthy scheduled model call must belong to the single settled run {}",
        run_b.id
    );
    assert!(
        prompts
            .iter()
            .all(|p| !p.contains("corrupted scheduled task sentinel")),
        "corrupted task must never execute: {prompts:?}"
    );

    // 同一根线程（曾挂有坏定时任务 A）上新建无关前台 Goal 仍必须成功，不受坏定时任务阻断。
    let unrelated_goal = reopened
        .goal_create(
            "owner".into(),
            GoalCreate {
                request_id: "new-goal-on-task-a-thread".into(),
                thread_id: task_thread_a.id.clone(),
                expected_revision: 0,
                objective: "unrelated foreground goal on same root thread".into(),
                token_budget: Some(100_000),
                max_turns: Some(1),
                max_active_seconds: None,
                interaction_mode: None,
                model_override: None,
                infer_limits: false,
            },
        )
        .await
        .unwrap();
    let unrelated_turn = unrelated_goal["turnId"].as_str().unwrap();
    wait_turn_done(&reopened, &task_thread_a.id, unrelated_turn).await;
    let unrelated_thread = reopened.read(&task_thread_a.id, true).await.unwrap();
    let unrelated_turn_record = unrelated_thread
        .turns
        .iter()
        .find(|t| t.id == unrelated_turn)
        .unwrap();
    assert_eq!(
        unrelated_turn_record.status,
        TurnStatus::Completed,
        "turn failed with error: {:?}",
        unrelated_turn_record.error
    );

    // 坏任务可精确定位，读取/运行/控制均返回明确的 CORRUPTED_TASK 错误。
    let quarantined = reopened.corrupted_tasks().await;
    assert_eq!(quarantined.len(), 1);
    assert_eq!(quarantined[0].task_id.as_deref(), Some(task_a_id.as_str()));
    let read_err = reopened.task_read(&task_a_id).await.unwrap_err();
    assert!(
        matches!(read_err, Error::Storage(ref msg) if msg.contains("CORRUPTED_TASK")),
        "{read_err}"
    );
    let run_err = match reopened
        .task_run_now(
            "owner".into(),
            TaskRunNow {
                request_id: "run-bad".into(),
                task_id: task_a_id.clone(),
                expected_revision: 1,
            },
        )
        .await
    {
        Err(err) => err,
        Ok(_) => panic!("corrupted task_run_now must fail"),
    };
    assert!(
        matches!(run_err, Error::Storage(ref msg) if msg.contains("CORRUPTED_TASK")),
        "{run_err}"
    );
    let ctrl_err = reopened
        .task_control(
            "owner".into(),
            "pause".into(),
            TaskControl {
                request_id: "pause-bad".into(),
                task_id: task_a_id.clone(),
                expected_revision: 1,
                expected_run_id: None,
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(ctrl_err, Error::Storage(ref msg) if msg.contains("CORRUPTED_TASK")),
        "{ctrl_err}"
    );

    // 健康任务 B 仍可暂停，且持久化健康任务后坏任务原始目录项仍原样保留。
    let task_b_rev = reopened.task_read(&task_b_id).await.unwrap().revision;
    reopened
        .task_control(
            "owner".into(),
            "pause".into(),
            TaskControl {
                request_id: "pause-good".into(),
                task_id: task_b_id.clone(),
                expected_revision: task_b_rev,
                expected_run_id: None,
            },
        )
        .await
        .unwrap();
    let updated_catalog: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    assert_eq!(
        updated_catalog["tasks"][&task_a_key]["body"].as_str(),
        Some(task_a_body.as_str())
    );
    assert_eq!(std::fs::read(&bad_leaf).unwrap(), b"{corrupt-task-leaf");

    // 健康会话仍可打开并完成完整对话，且可创建新会话。
    let turn = reopened
        .start(&healthy_session.id, vec![Input::text("chat still works")])
        .await
        .unwrap();
    wait_turn_done(&reopened, &healthy_session.id, &turn.id).await;
    let thread = reopened.read(&healthy_session.id, true).await.unwrap();
    assert_eq!(thread.turns.len(), 1);
    assert_eq!(thread.turns[0].status, TurnStatus::Completed);
    let fresh = reopened.create("/fresh-session".into()).await.unwrap();
    assert_eq!(reopened.read(&fresh.id, false).await.unwrap().id, fresh.id);
    reopened.shutdown().await;
}

#[tokio::test]
async fn corrupted_project_permissions_preserves_file_allows_history_and_blocks_execution() {
    use std::os::unix::fs::symlink;

    // 场景 1：常规 JSON 文件损坏。
    {
        let dir = tempfile::tempdir().unwrap();
        let model = StaticReplyModel::new();
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/history".into()).await.unwrap();
        engine.shutdown().await;
        drop(engine);

        let permissions_path = dir.path().join("desktop/permissions.json");
        std::fs::create_dir_all(permissions_path.parent().unwrap()).unwrap();
        let corrupt_bytes = b"{bad-permissions-json".to_vec();
        std::fs::write(&permissions_path, &corrupt_bytes).unwrap();

        let reopened = Engine::open(dir.path(), model, Limits::default()).unwrap();
        assert!(reopened.permissions_corrupted().is_some());
        assert_eq!(reopened.read(&thread.id, true).await.unwrap().id, thread.id);
        assert!(!reopened.execution_enabled());
        assert_eq!(std::fs::read(&permissions_path).unwrap(), corrupt_bytes);
        reopened.shutdown().await;
    }

    // 场景 2：悬空符号链接不能被当作首次启动，必须关闭执行并原样保留原链接。
    {
        let dir = tempfile::tempdir().unwrap();
        let model = StaticReplyModel::new();
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/history-symlink".into()).await.unwrap();
        engine.shutdown().await;
        drop(engine);

        let permissions_path = dir.path().join("desktop/permissions.json");
        std::fs::create_dir_all(permissions_path.parent().unwrap()).unwrap();
        let missing_target = dir
            .path()
            .join("desktop/nonexistent-permissions-target.json");
        symlink(&missing_target, &permissions_path).unwrap();

        let reopened = Engine::open(dir.path(), model, Limits::default()).unwrap();
        assert!(reopened.permissions_corrupted().is_some());
        assert_eq!(reopened.read(&thread.id, true).await.unwrap().id, thread.id);
        assert!(!reopened.execution_enabled());
        assert!(
            std::fs::symlink_metadata(&permissions_path)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        reopened.shutdown().await;
    }
}

#[tokio::test]
async fn corrupted_task_hot_bytes_does_not_exhaust_healthy_task_write_budget() {
    let dir = tempfile::tempdir().unwrap();
    let model = StaticReplyModel::new();
    let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let thread = engine.create("/budget".into()).await.unwrap();
    let future_at = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64)
        + 3600;
    let task_a = engine
        .task_create(
            "owner".into(),
            TaskCreate {
                request_id: "create-budget-bad".into(),
                mode: TaskMode::Scheduled,
                objective: "task with bogus hot_bytes".into(),
                thread_id: Some(thread.id.clone()),
                source_thread_id: None,
                interaction_mode: None,
                delivery: None,
                model: None,
                parameters: None,
                schedule: Some(Schedule {
                    at: future_at,
                    interval_seconds: Some(3600),
                    timezone: None,
                }),
                schedule_v2: None,
                token_budget: None,
                max_turns: None,
                max_active_seconds: None,
            },
        )
        .await
        .unwrap();
    let task_a_id = task_a["id"].as_str().unwrap().to_owned();
    engine.shutdown().await;
    drop(engine);

    // 将坏任务 head 的 hot_bytes 篡改为超过 32 MiB，而实际 leaf 文件很小。
    let catalog_path = dir.path().join("desktop/task-mode.json");
    let mut catalog: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    let task_a_key = format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(task_a_id.as_bytes())
    );
    catalog["tasks"][&task_a_key]["hot_bytes"] = json!(100_000_000u64);
    let tampered_head = catalog["tasks"][&task_a_key].clone();
    std::fs::write(&catalog_path, serde_json::to_vec(&catalog).unwrap()).unwrap();

    let reopened = Engine::open(dir.path(), model, Limits::default()).unwrap();
    assert_eq!(reopened.corrupted_tasks().await.len(), 1);
    // 创建新的健康任务不能因坏 head 的无效 hot_bytes 被写预算拒绝。
    let created = reopened
        .task_create(
            "owner".into(),
            TaskCreate {
                request_id: "create-budget-good".into(),
                mode: TaskMode::Scheduled,
                objective: "healthy task after bogus hot_bytes".into(),
                thread_id: Some(thread.id.clone()),
                source_thread_id: None,
                interaction_mode: None,
                delivery: None,
                model: None,
                parameters: None,
                schedule: Some(Schedule {
                    at: future_at,
                    interval_seconds: Some(3600),
                    timezone: None,
                }),
                schedule_v2: None,
                token_budget: None,
                max_turns: None,
                max_active_seconds: None,
            },
        )
        .await
        .unwrap();
    assert!(created["id"].as_str().is_some());
    // 原坏任务的 catalog head 仍原样保留。
    let updated_catalog: Value =
        serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
    assert_eq!(updated_catalog["tasks"][&task_a_key], tampered_head);
    reopened.shutdown().await;
}

#[tokio::test]
async fn quarantined_plugin_profile_isolation_keeps_independent_profiles_working() {
    use areal_protocol::desktop::VersionRef;
    let dir = tempfile::tempdir().unwrap();
    let model = StaticReplyModel::new();
    let deployment_path = dir.path().join("deployment.json");
    std::fs::write(
        &deployment_path,
        serde_json::to_vec(&json!({
            "profiles": [
                {
                    "id": "needs-quarantined-plugin",
                    "revision": "p1",
                    "displayName": "Needs Quarantined Plugin",
                    "instructions": "restricted",
                    "toolAllowlist": ["agent_spawn"]
                },
                {
                    "id": "uses-quarantined-workflow",
                    "revision": "p1",
                    "displayName": "Uses Quarantined Workflow",
                    "instructions": "wraps workflow",
                    "workflow": {"id": "wf-plugin", "revision": "w1"}
                },
                {
                    "id": "independent-profile",
                    "revision": "p1",
                    "displayName": "Independent Profile",
                    "instructions": "healthy",
                    "toolAllowlist": []
                }
            ],
            "skills": [],
            "workflows": [
                {
                    "id": "wf-plugin",
                    "revision": "w1",
                    "displayName": "Plugin Workflow",
                    "plan": {
                        "objective": "use plugin profile",
                        "tasks": [{
                            "id": "step_1",
                            "instruction": "do work",
                            "writes": [],
                            "depends": [],
                            "integrationDepends": [],
                            "checks": [],
                            "configuration": {
                                "agentProfile": {"id": "needs-quarantined-plugin", "revision": "p1"}
                            }
                        }]
                    }
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    // 首次启动工具存在，将依赖该工具的 profile 与 workflow 写入持久化 catalog.json。
    {
        let boot1_limits = Limits {
            max_children_per_turn: 4,
            max_agent_depth: 2,
            ..Default::default()
        };
        let engine = Engine::open(dir.path(), model.clone(), boot1_limits).unwrap();
        engine.install_deployment(&deployment_path).unwrap();
        assert!(
            engine
                .profile(&VersionRef {
                    id: "needs-quarantined-plugin".into(),
                    revision: "p1".into(),
                })
                .is_ok()
        );
        assert!(
            engine
                .workflow(&VersionRef {
                    id: "wf-plugin".into(),
                    revision: "w1".into(),
                })
                .is_ok()
        );
        engine.shutdown().await;
    }

    // 同一数据目录重启且工具缺失（模拟插件隔离后缺失工具），并附加本次新增的 W2 workflow 与引用它的 runner-new：
    // 1. 未隔离插件时严格拒绝；
    // 2. 托管模式隔离坏插件后，紧接着执行真实启动顺序里的 install_default_skills（SkillSource::Discovery）也必须成功；
    // 3. 旧 catalog.json 与本次新增的依赖 profile/workflow 均不可见且不可按版本查询，独立 profile 仍可执行。
    let deployment_boot2 = dir.path().join("deployment-boot2.json");
    std::fs::write(
        &deployment_boot2,
        serde_json::to_vec(&json!({
            "profiles": [
                {
                    "id": "needs-quarantined-plugin",
                    "revision": "p1",
                    "displayName": "Needs Quarantined Plugin",
                    "instructions": "restricted",
                    "toolAllowlist": ["agent_spawn"]
                },
                {
                    "id": "uses-quarantined-workflow",
                    "revision": "p1",
                    "displayName": "Uses Quarantined Workflow",
                    "instructions": "wraps workflow",
                    "workflow": {"id": "wf-plugin", "revision": "w1"}
                },
                {
                    "id": "runner-new",
                    "revision": "r2",
                    "displayName": "Runner New",
                    "instructions": "wraps new workflow",
                    "workflow": {"id": "wf-new", "revision": "w2"}
                },
                {
                    "id": "independent-profile",
                    "revision": "p1",
                    "displayName": "Independent Profile",
                    "instructions": "healthy",
                    "toolAllowlist": []
                }
            ],
            "skills": [],
            "workflows": [
                {
                    "id": "wf-plugin",
                    "revision": "w1",
                    "displayName": "Plugin Workflow",
                    "plan": {
                        "objective": "use plugin profile",
                        "tasks": [{
                            "id": "step_1",
                            "instruction": "do work",
                            "writes": [],
                            "depends": [],
                            "integrationDepends": [],
                            "checks": [],
                            "configuration": {
                                "agentProfile": {"id": "needs-quarantined-plugin", "revision": "p1"}
                            }
                        }]
                    }
                },
                {
                    "id": "wf-new",
                    "revision": "w2",
                    "displayName": "New Plugin Workflow",
                    "plan": {
                        "objective": "use plugin profile in new workflow",
                        "tasks": [{
                            "id": "step_new",
                            "instruction": "do work",
                            "writes": [],
                            "depends": [],
                            "integrationDepends": [],
                            "checks": [],
                            "configuration": {
                                "agentProfile": {"id": "needs-quarantined-plugin", "revision": "p1"}
                            }
                        }]
                    }
                },
                {
                    "id": "wf-upper",
                    "revision": "u2",
                    "displayName": "Upper Workflow Referencing Runner New",
                    "plan": {
                        "objective": "upper chain over runner-new",
                        "tasks": [{
                            "id": "step_upper",
                            "instruction": "do work",
                            "writes": [],
                            "depends": [],
                            "integrationDepends": [],
                            "checks": [],
                            "configuration": {
                                "agentProfile": {"id": "runner-new", "revision": "r2"}
                            }
                        }]
                    }
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    let boot2_limits = Limits {
        max_children_per_turn: 0,
        max_agent_depth: 0,
        ..Default::default()
    };
    let reopened = Engine::open(dir.path(), model.clone(), boot2_limits.clone()).unwrap();
    assert!(reopened.install_deployment(&deployment_boot2).is_err());
    reopened
        .install_deployment_with_quarantined_plugins(&deployment_boot2, true)
        .unwrap();
    // 复现真实启动顺序：部署安装后紧接着安装发现的 Skill（SkillSource::Discovery）。
    reopened.install_default_skills(vec![]).unwrap();
    assert!(reopened.execution_enabled());
    let listed = reopened.profiles();
    let ids: Vec<&str> = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|p| p["id"].as_str())
        .collect();
    assert!(ids.contains(&"independent-profile"));
    assert!(!ids.contains(&"needs-quarantined-plugin"));
    assert!(!ids.contains(&"uses-quarantined-workflow"));
    assert!(!ids.contains(&"runner-new"));
    assert!(matches!(
        reopened.profile(&VersionRef {
            id: "runner-new".into(),
            revision: "r2".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        reopened.workflow(&VersionRef {
            id: "wf-upper".into(),
            revision: "u2".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        reopened.profile(&VersionRef {
            id: "needs-quarantined-plugin".into(),
            revision: "p1".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        reopened.profile(&VersionRef {
            id: "uses-quarantined-workflow".into(),
            revision: "p1".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(reopened.workflows()["data"].as_array().unwrap().is_empty());
    assert!(matches!(
        reopened.workflow(&VersionRef {
            id: "wf-plugin".into(),
            revision: "w1".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(
        reopened
            .profile(&VersionRef {
                id: "independent-profile".into(),
                revision: "p1".into(),
            })
            .is_ok()
    );
    reopened.shutdown().await;
    drop(reopened);

    // 第三次重启不再携带上层链部署，验证本次被隔离的新增上层 workflow（wf-upper/u2）并未带着悬空引用写入 catalog.json。
    let reopened3 = Engine::open(dir.path(), model, boot2_limits).unwrap();
    assert!(matches!(
        reopened3.workflow(&VersionRef {
            id: "wf-upper".into(),
            revision: "u2".into(),
        }),
        Err(Error::NotFound)
    ));
    assert!(matches!(
        reopened3.profile(&VersionRef {
            id: "runner-new".into(),
            revision: "r2".into(),
        }),
        Err(Error::NotFound)
    ));
    reopened3.shutdown().await;
}
