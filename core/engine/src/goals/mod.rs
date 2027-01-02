//! 持久目标与线程调度；Core 保留唯一的目标控制权。
mod budget;
mod tools;
use super::*;
use areal_protocol::desktop::EffectiveConfig;
use areal_protocol::goals::*;
pub use budget::Budget;
use std::collections::VecDeque;
use std::sync::{Mutex as StdMutex, RwLock as StdRwLock};
pub(crate) use tools::definitions;

#[derive(Clone, Debug)]
pub struct Policy {
    pub max_turns: u64,
    pub max_active_seconds: u64,
    pub max_unreported_turns: u64,
    pub turn_model_rounds: usize,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            max_turns: 0,
            max_active_seconds: 0,
            max_unreported_turns: 3,
            turn_model_rounds: 0,
        }
    }
}
pub(super) struct Goals {
    started: std::sync::atomic::AtomicBool,
    budgets: StdRwLock<BTreeMap<String, Arc<Budget>>>,
    ready: StdMutex<VecDeque<String>>,
    changed: Arc<tokio::sync::Notify>,
}
impl Goals {
    pub(super) fn open(root: &Path, threads: &BTreeMap<String, Arc<Cell>>) -> anyhow::Result<Self> {
        let mut budgets = BTreeMap::new();
        for cell in threads.values() {
            // 仅无 Goal 的已结算根会话允许按需恢复；此处无需展开其元数据。
            if !cell.state.is_loaded() {
                continue;
            }
            let state = cell.state.try_lock()?;
            if let Some(goal) = &state.thread.goals.goal {
                budgets.insert(goal.id.clone(), Budget::open(root, goal)?);
            }
        }
        Ok(Self {
            started: std::sync::atomic::AtomicBool::new(false),
            budgets: StdRwLock::new(budgets),
            ready: StdMutex::new(VecDeque::new()),
            changed: Arc::new(tokio::sync::Notify::new()),
        })
    }
    pub(super) fn budget(&self, thread: &Thread) -> Option<Arc<Budget>> {
        let key = thread
            .goal_owner
            .as_ref()
            .map(|o| &o.goal_id)
            .or_else(|| thread.goals.goal.as_ref().map(|g| &g.id))?;
        self.budgets.read().unwrap().get(key).cloned()
    }
    pub(super) fn request(&self, id: &str) {
        let mut ready = self.ready.lock().unwrap();
        if !ready.iter().any(|v| v == id) {
            ready.push_back(id.into());
        }
        self.changed.notify_one();
    }
    pub(super) fn defer(&self, id: &str) {
        let mut q = self.ready.lock().unwrap();
        if !q.iter().any(|v| v == id) {
            q.push_back(id.into());
        }
    }
    pub(super) fn wake(&self) {
        self.changed.notify_one();
    }
}
fn invalid(s: impl ToString) -> Error {
    Error::Invalid(s.to_string())
}
fn changed(state: &mut GoalState) {
    state.revision += 1;
    state.event_sequence += 1;
}
fn objective(text: &str) -> Result<()> {
    if text.trim().is_empty() || text.chars().count() > 4000 {
        return Err(invalid("objective must contain 1..4000 characters"));
    }
    Ok(())
}
fn has_pending(thread: &Thread) -> bool {
    thread.desktop.as_ref().is_some_and(|d| {
        d.queue
            .items
            .iter()
            .any(|q| matches!(q.status.as_str(), "pending" | "running"))
    })
}
fn projection(thread: &Thread) -> Value {
    json!({"threadId":thread.id,"revision":thread.goals.revision,"eventSequence":thread.goals.event_sequence,"goal":thread.goals.goal})
}
fn emit(cell: &Cell, thread: &Thread) {
    cell.emit("areal/goal/updated", projection(thread));
}

struct DeferredStart(Arc<Engine>);

impl Drop for DeferredStart {
    fn drop(&mut self) {
        self.0.goals.started.store(false, Ordering::Release);
        self.0.spawn_goal_scheduler();
    }
}

impl Engine {
    /// 在开始接收任务之前保留调度器的启动权，释放时处理积累的唤醒。已启动则返回 None。
    pub fn defer_goal_scheduler(self: &Arc<Self>) -> Option<impl Drop + use<>> {
        if self.goals.started.swap(true, Ordering::AcqRel) {
            return None;
        }
        Some(DeferredStart(self.clone()))
    }

    pub(super) fn spawn_goal_scheduler(self: &Arc<Self>) {
        if self.goals.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(self);
        let changed = self.goals.changed.clone();
        let cancel = self.shutdown.clone();
        self.tasks.spawn(async move {
            loop {
                tokio::select! { _ = cancel.cancelled() => break, _ = changed.notified() => {} }
                let Some(engine) = weak.upgrade() else {
                    break;
                };
                let count = engine.goals.ready.lock().unwrap().len();
                for _ in 0..count {
                    let id = engine.goals.ready.lock().unwrap().pop_front();
                    let Some(id) = id else {
                        break;
                    };
                    if let Ok(cell) = engine.cell(&id).await
                        && let Err(error) = engine.advance_thread(&cell).await
                    {
                        tracing::error!(%error, "goal dispatch failed");
                    }
                }
            }
        });
    }
    fn validate_goal_limits(
        &self,
        token: Option<u64>,
        turns: Option<u64>,
        seconds: Option<u64>,
    ) -> Result<()> {
        if token == Some(0)
            || turns.is_some_and(|n| {
                n == 0 || (self.limits.goals.max_turns > 0 && n > self.limits.goals.max_turns)
            })
            || seconds.is_some_and(|n| {
                n == 0
                    || tokio::time::Instant::now()
                        .checked_add(Duration::from_secs(n))
                        .is_none()
                    || (self.limits.goals.max_active_seconds > 0
                        && n > self.limits.goals.max_active_seconds)
            })
        {
            return Err(invalid(
                "goal limits exceed deployment policy, clock capacity, or are zero",
            ));
        }
        Ok(())
    }
    fn validate_goal_config(&self, config: &EffectiveConfig) -> Result<()> {
        if config.options.max_model_rounds.is_some_and(|n| n < 2)
            || config.tool_allowlist.as_ref().is_some_and(|a| {
                !["goal_read", "goal_update"]
                    .iter()
                    .all(|n| a.iter().any(|v| v == n))
            })
        {
            return Err(invalid(
                "Goal requires goal_read, goal_update and at least two model rounds",
            ));
        }
        Ok(())
    }
    /// 用 Goal 固定的模型替换本轮配置，Thread 默认配置保持不变。
    pub(crate) fn goal_model_configuration(
        &self,
        base: &EffectiveConfig,
        choice: &GoalModel,
    ) -> Result<EffectiveConfig> {
        let resolved = self.resolve_config(
            None,
            Some(choice.model.clone()),
            choice.parameters.clone(),
            base.revision,
        )?;
        let mut config = base.clone();
        config.model = resolved.model;
        config.provider = resolved.provider;
        config.parameters = resolved.parameters;
        config.context_window = resolved.context_window;
        config.default_model_revision = None;
        Ok(config)
    }

    pub async fn goal_get(&self, thread_id: &str) -> Result<Value> {
        let cell = self.raw_cell(thread_id).await?;
        let state = cell.state.lock().await;
        let mut thread = state.thread.clone();
        self.refresh_goal_usage(&mut thread);
        Ok(projection(&thread))
    }
    pub async fn goal_create(
        self: &Arc<Self>,
        identity: String,
        request: GoalCreate,
    ) -> Result<Value> {
        self.create_goal_inner(identity, request, None).await
    }

    pub(crate) async fn create_goal_inner(
        self: &Arc<Self>,
        identity: String,
        request: GoalCreate,
        dispatch_id: Option<String>,
    ) -> Result<Value> {
        self.mutate(move |engine| async move {
            let cell = engine.raw_cell(&request.thread_id).await?;
            let dispatched = dispatch_id.is_some();
            let goal_id = dispatch_id.unwrap_or_else(id);
            // 先在门外读取原索引；真正受理前仍优先返回可能已经提交的原回执。
            let checked = engine
                .pin_unarchived_bindings(&goal_id, request.request_id.strip_prefix("task-run-"))
                .await;
            engine.admit_plugins().await?;
            let (_gate, mut state) = engine.turn_admission(&cell).await;
            cell.ensure_unarchived(&state)?;
            if state.thread.is_side() {
                return Err(Error::Invalid("SIDE_POLICY_VIOLATION".into()));
            }
            let hash = desktop::digest(&request)?;
            let mut candidate = state.thread.clone();
            let data = candidate.desktop.get_or_insert_with(Default::default);
            if let Some(value) = desktop::receipt(
                data,
                &identity,
                &request.request_id,
                "areal/goal/create",
                &hash,
            )? {
                return Ok(value);
            }
            let _bindings = checked?;
            if !engine.accepting_work() {
                return Err(Error::Closed);
            }
            // 仅在原线程准入门内、确认尚未产生任何变更时返回可重试的忙碌回执。
            if dispatched
                && (state.active.is_some()
                    || state.compacting
                    || has_pending(&state.thread)
                    || state.thread.goals.goal.is_some())
            {
                return Ok(json!({"threadBusy":true}));
            }
            if state.active.is_some()
                || state.compacting
                || state.thread.parent_thread_id.is_some()
                || state.thread.goals.goal.is_some()
                // 派发在门内检查线程是否空闲，门外读取后旧 Goal 可能已清除。
                || (!dispatched && state.thread.goals.revision != request.expected_revision)
                || has_pending(&state.thread)
            {
                return Err(Error::Conflict);
            }
            engine.check_turn_available(&cell, &state).await?;
            engine.validate_goal_config(&data.configuration)?;
            if request.infer_limits
                && (data
                    .configuration
                    .options
                    .max_model_rounds
                    .is_some_and(|n| n < 3)
                    || (engine.limits.goals.turn_model_rounds > 0
                        && engine.limits.goals.turn_model_rounds < 3)
                    || data
                        .configuration
                        .tool_allowlist
                        .as_ref()
                        .is_some_and(|tools| !tools.iter().any(|t| t == "goal_set_limits")))
            {
                return Err(invalid(
                    "prompt limits require goal_set_limits and at least three model rounds",
                ));
            }
            objective(&request.objective)?;
            if request.infer_limits
                && (request.token_budget.is_some()
                    || request.max_turns.is_some()
                    || request.max_active_seconds.is_some())
            {
                return Err(invalid(
                    "prompt inference cannot be combined with explicit limits",
                ));
            }
            let max_turns = request.max_turns;
            let max_active_seconds = request.max_active_seconds;
            engine.validate_goal_limits(request.token_budget, max_turns, max_active_seconds)?;
            if let Some(choice) = &request.model_override {
                engine.goal_model_configuration(&data.configuration, choice)?;
            }
            let goal = Goal {
                model_override: request.model_override.clone(),
                interaction_mode: request
                    .interaction_mode
                    .unwrap_or(data.configuration.options.interaction_mode),
                id: goal_id,
                thread_id: request.thread_id.clone(),
                objective: request.objective.clone(),
                status: GoalStatus::Active,
                reason: None,
                token_budget: request.token_budget,
                max_turns,
                max_active_seconds,
                limits_pending: request.infer_limits,
                usage: GoalUsage {
                    accounting_complete: true,
                    ..Default::default()
                },
                active_turn_id: None,
                settling: false,
                waiting_for_input: false,
                waiting_for_agents: false,
                waiting_for_capacity: false,
                report: None,
                report_turn_id: None,
                unreported_turns: 0,
            };
            candidate.goals.goal = Some(goal.clone());
            changed(&mut candidate.goals);
            let scope = desktop::SkillScope::for_model(&*cell.bindings.read().await);
            let (mut candidate, turn) = engine.prepare_turn_in_scope(
                &candidate,
                vec![Input::text(request.objective)],
                scope,
            )?;
            let permit = engine.reserve_active_turn()?;
            engine
                .check_bind_goal_task(&request.request_id, &goal)
                .await?;
            let budget = Budget::open(engine.store.root(), &goal)
                .map_err(|e| Error::Storage(e.to_string()))?;
            budget
                .flush()
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            // 预算日志落盘后若绑定失败，不再以 Conflict/Invalid 报告为可安全重放的 rejected。
            let (task_id, run_id) = engine
                .bind_goal_task(&identity, &request.request_id, &goal)
                .await
                .map_err(|e| match e {
                    Error::Storage(_) | Error::Exhausted(_) | Error::OperationOutcome(_) => e,
                    other => Error::Storage(other.to_string()),
                })?;
            let result = {
                let mut value = projection(&candidate);
                value["turnId"] = json!(turn.id);
                value["taskId"] = json!(task_id);
                value["runId"] = json!(run_id);
                value
            };
            desktop::remember(
                candidate.desktop.as_mut().unwrap(),
                &identity,
                &request.request_id,
                "areal/goal/create",
                hash,
                result.clone(),
            );
            engine.persist(&candidate).await?;
            engine
                .goals
                .budgets
                .write()
                .unwrap()
                .insert(goal.id, budget);
            state.thread = candidate;
            emit(&cell, &state.thread);
            engine.activate(
                &cell,
                &mut state,
                &turn,
                engine.shutdown.child_token(),
                permit,
            );
            Ok(result)
        })
        .await
    }
    pub async fn goal_control(
        self: &Arc<Self>,
        identity: String,
        action: String,
        request: GoalControl,
        update: Option<GoalUpdate>,
    ) -> Result<Value> {
        self.goal_control_inner(identity, action, request, update, None)
            .await
    }

    pub(crate) async fn goal_control_for_task(
        self: &Arc<Self>,
        identity: String,
        action: String,
        request: GoalControl,
        task: (String, u64),
    ) -> Result<Value> {
        self.goal_control_inner(identity, action, request, None, Some(task))
            .await
    }

    async fn goal_control_inner(
        self: &Arc<Self>,
        identity: String,
        action: String,
        request: GoalControl,
        update: Option<GoalUpdate>,
        expected_task: Option<(String, u64)>,
    ) -> Result<Value> {
        self.mutate(move |engine| async move {
            let cell = engine.raw_cell(&request.thread_id).await?;
            let method = format!("areal/goal/{action}");
            let hash = desktop::digest(&(&request, &update))?;
            let mut attempt = 0u8;
            let (_gate, mut state, mut candidate, _bindings) = loop {
                // 先在全局准入门外核对原回执及已委派 worker 结算，避免慢子会话物化或跨 cell 锁占用 lifecycle.gate。
                let preview = {
                    let state = cell.state.lock().await;
                    cell.ensure_unarchived(&state)?;
                    if let Some(data) = state.thread.desktop.as_ref()
                        && let Some(value) =
                            desktop::receipt(data, &identity, &request.request_id, &method, &hash)?
                    {
                        return Ok(value);
                    }
                    state.thread.clone()
                };
                let preflight = async {
                    let pins = engine
                        .pin_unarchived_bindings(&request.goal_id, None)
                        .await?;
                    let workers = if action != "pause"
                        && preview
                            .goals
                            .goal
                            .as_ref()
                            .is_some_and(|goal| goal.id == request.goal_id)
                    {
                        Some(engine.precheck_goal_workers(&preview, false).await?)
                    } else {
                        None
                    };
                    Ok::<_, Error>((pins, workers))
                }
                .await;
                let (gate, state) = engine.turn_admission(&cell).await;
                cell.ensure_unarchived(&state)?;
                // Task 和 Goal 的用户控制共享此锁；旧调度快照不能撤销刚受理的控制。
                // 检查返回即释放 Task 锁，之后仍按既有顺序获取 Thread/Task 锁。
                if let Some((task_id, revision)) = &expected_task
                    && !engine
                        .task_goal_control_current(task_id, *revision, &request, &action)
                        .await
                {
                    return Err(Error::Conflict);
                }
                if state.thread.is_side() {
                    return Err(Error::Invalid("SIDE_POLICY_VIOLATION".into()));
                }
                let mut candidate = state.thread.clone();
                let data = candidate.desktop.get_or_insert_with(Default::default);
                if let Some(value) =
                    desktop::receipt(data, &identity, &request.request_id, &method, &hash)?
                {
                    return Ok(value);
                }
                if candidate.goals.revision != request.expected_revision
                    || (candidate.parent_thread_id.is_some() || candidate.goal_owner.is_some())
                {
                    return Err(Error::Conflict);
                }
                if candidate
                    .goals
                    .goal
                    .as_ref()
                    .is_none_or(|goal| goal.id != request.goal_id)
                {
                    return Err(Error::Conflict);
                }
                let (pins, prechecked) = preflight?;
                engine
                    .check_goal_task_control(&candidate, &request.goal_id, &action)
                    .await?;
                if action == "resume" && !engine.task_goal_can_resume(&request.goal_id).await? {
                    return Err(Error::Conflict);
                }
                if let Some(prechecked) = &prechecked
                    && !engine
                        .verify_prechecked_goal_workers(&candidate, prechecked)
                        .await?
                {
                    drop((gate, state));
                    attempt += 1;
                    if attempt >= 2 {
                        return Err(Error::Conflict);
                    }
                    continue;
                }
                break (gate, state, candidate, pins);
            };
            let budget = engine.goals.budget(&candidate).ok_or(Error::NotFound)?;
            engine.refresh_goal_usage(&mut candidate);
            let previous_goal = candidate.goals.goal.clone();
            let goal = candidate
                .goals
                .goal
                .as_mut()
                .filter(|g| g.id == request.goal_id)
                .ok_or(Error::Conflict)?;
            if crate::dispatch::is_dispatch_goal(&goal.id)
                && !matches!(action.as_str(), "pause" | "clear")
            {
                return Err(Error::Conflict);
            }
            if goal.status == GoalStatus::Completed && action != "clear" {
                return Err(Error::Conflict);
            }
            if action != "pause"
                && (state.active.is_some() || state.compacting || goal.status == GoalStatus::Active)
            {
                return Err(Error::Conflict);
            }
            match action.as_str() {
                "pause" => {
                    goal.status = GoalStatus::Paused;
                    goal.reason = Some("user".into());
                    goal.settling = state.active.is_some();
                    goal.waiting_for_capacity = false;
                    goal.report_turn_id = None;
                    let queue = &mut candidate.desktop.as_mut().unwrap().queue;
                    if !queue.paused
                        && desktop::set_queue_pause(
                            queue,
                            Some(format!("goal:{}", request.goal_id)),
                        )
                    {
                        queue.revision += 1;
                    }
                }
                "update" => {
                    engine.check_turn_available(&cell, &state).await?;
                    let patch = update
                        .as_ref()
                        .ok_or_else(|| invalid("update parameters required"))?;
                    if patch.objective.is_none()
                        && patch.token_budget.is_none()
                        && patch.max_turns.is_none()
                        && patch.max_active_seconds.is_none()
                    {
                        return Err(invalid("empty goal update"));
                    }
                    if patch.infer_limits {
                        engine.validate_prompt_limit_owner(&goal.id).await?;
                        if patch.objective.is_none()
                            || patch.token_budget.is_some()
                            || patch.max_turns.is_some()
                            || patch.max_active_seconds.is_some()
                        {
                            return Err(invalid(
                                "prompt inference requires objective without explicit limits",
                            ));
                        }
                        goal.token_budget = None;
                        goal.max_turns = None;
                        goal.max_active_seconds = None;
                        goal.limits_pending = true;
                    }
                    if let Some(text) = &patch.objective {
                        objective(text)?;
                        goal.objective = text.clone();
                    }
                    if let Some(value) = patch.token_budget {
                        goal.token_budget = value;
                    }
                    if let Some(value) = patch.max_turns {
                        goal.max_turns = value;
                    }
                    if let Some(value) = patch.max_active_seconds {
                        goal.max_active_seconds = value;
                    }
                    engine.validate_goal_limits(
                        goal.token_budget,
                        goal.max_turns,
                        goal.max_active_seconds,
                    )?;
                    engine
                        .validate_task_goal_budget(&goal.id, goal.token_budget)
                        .await?;
                    goal.report_turn_id = None;
                }
                "resume" => {
                    engine
                        .validate_task_goal_budget(&goal.id, goal.token_budget)
                        .await?;
                    if !engine.accepting_work() {
                        return Err(Error::Closed);
                    }
                    engine.check_turn_available(&cell, &state).await?;
                    if goal
                        .max_turns
                        .is_some_and(|limit| goal.usage.turns_started >= limit)
                        || goal
                            .max_active_seconds
                            .is_some_and(|limit| goal.usage.time_used_seconds >= limit as f64)
                        || goal.token_budget.is_some_and(|n| {
                            goal.usage
                                .tokens_used
                                .saturating_add(goal.usage.reserved_tokens)
                                >= n
                        })
                    {
                        return Err(invalid("increase exhausted goal budget before resuming"));
                    }
                    engine.validate_goal_config(
                        &state.thread.desktop.as_ref().unwrap().configuration,
                    )?;
                    budget.acknowledge_usage();
                    budget
                        .flush()
                        .await
                        .map_err(|e| Error::Storage(e.to_string()))?;
                    let goal_snapshot = goal.clone();
                    engine
                        .ensure_goal_task(&identity, &candidate, &goal_snapshot)
                        .await
                        .map_err(|e| match e {
                            Error::Storage(_)
                            | Error::Exhausted(_)
                            | Error::OperationOutcome(_) => e,
                            other => Error::Storage(other.to_string()),
                        })?;
                    let goal = candidate
                        .goals
                        .goal
                        .as_mut()
                        .filter(|g| g.id == request.goal_id)
                        .ok_or(Error::Conflict)?;
                    goal.status = GoalStatus::Active;
                    goal.reason = None;
                    goal.unreported_turns = 0;
                    goal.report_turn_id = None;
                    let queue = &mut candidate.desktop.as_mut().unwrap().queue;
                    if queue.pause_reason.as_deref() == Some(&format!("goal:{}", request.goal_id)) {
                        queue.paused = false;
                        queue.pause_reason = None;
                        queue.revision += 1;
                    }
                }
                "clear" => {
                    engine.check_turn_available(&cell, &state).await?;
                    if has_pending(&candidate)
                        || candidate
                            .desktop
                            .as_ref()
                            .is_some_and(|d| d.processes.iter().any(|p| !p.cleanup_confirmed))
                    {
                        return Err(invalid("settle queue and resources before clearing goal"));
                    }
                    candidate.goals.goal = None;
                    let queue = &mut candidate.desktop.as_mut().unwrap().queue;
                    if queue.pause_reason.as_deref() == Some(&format!("goal:{}", request.goal_id)) {
                        queue.paused = false;
                        queue.pause_reason = None;
                        queue.revision += 1;
                    }
                }
                _ => return Err(invalid("unknown goal operation")),
            }
            changed(&mut candidate.goals);
            let result = projection(&candidate);
            desktop::remember(
                candidate.desktop.as_mut().unwrap(),
                &identity,
                &request.request_id,
                &method,
                hash,
                result.clone(),
            );
            engine.persist(&candidate).await?;
            state.thread = candidate;
            budget.set_time_limit(
                state
                    .thread
                    .goals
                    .goal
                    .as_ref()
                    .and_then(|g| g.max_active_seconds),
            );
            budget.configure(
                state
                    .thread
                    .goals
                    .goal
                    .as_ref()
                    .and_then(|g| g.token_budget),
                state
                    .thread
                    .goals
                    .goal
                    .as_ref()
                    .is_some_and(|g| g.status == GoalStatus::Active),
            );
            if action == "pause"
                && let Some(active) = &mut state.active
            {
                active.request_stop(crate::outcome::StopRequest::GoalPause);
            }
            if action == "clear" {
                engine
                    .goals
                    .budgets
                    .write()
                    .unwrap()
                    .remove(&request.goal_id);
                let mut event = result.clone();
                event["goalId"] = json!(request.goal_id);
                cell.emit("areal/goal/cleared", event);
            } else {
                emit(&cell, &state.thread);
            }
            // 线程与回执已落盘，后续任务同步失败不能按前置 rejected 上报，必须保留 UNKNOWN 语义。
            engine
                .sync_goal_task_control(
                    &state.thread,
                    &request.goal_id,
                    &action,
                    previous_goal.as_ref(),
                )
                .await
                .map_err(|e| match e {
                    Error::Storage(_) | Error::OperationOutcome(_) => e,
                    other => Error::Storage(other.to_string()),
                })?;
            if action == "resume" {
                engine.spawn_goal_scheduler();
                engine.goals.request(&state.thread.id);
            }
            Ok(result)
        })
        .await
    }
    pub(super) fn prepare_goal_turn(&self, thread: &mut Thread, turn: &mut Turn) -> Result<()> {
        let Some(goal) = thread
            .goals
            .goal
            .as_mut()
            .filter(|g| g.status == GoalStatus::Active)
        else {
            return Ok(());
        };
        if goal
            .max_turns
            .is_some_and(|limit| goal.usage.turns_started >= limit)
            || goal
                .max_active_seconds
                .is_some_and(|limit| goal.usage.time_used_seconds >= limit as f64)
        {
            return Err(Error::Exhausted("goal execution limit reached".into()));
        }
        let config = turn.configuration.get_or_insert_with(Default::default);
        if let Some(choice) = &goal.model_override {
            *config = self.goal_model_configuration(config, choice)?;
        }
        config.options.interaction_mode = goal.interaction_mode;
        self.apply_dispatch_policy(goal, config)?;
        self.validate_goal_config(config)?;
        if goal.limits_pending
            && (config.options.max_model_rounds.is_some_and(|n| n < 3)
                || (self.limits.goals.turn_model_rounds > 0
                    && self.limits.goals.turn_model_rounds < 3)
                || config
                    .tool_allowlist
                    .as_ref()
                    .is_some_and(|tools| !tools.iter().any(|t| t == "goal_set_limits")))
        {
            return Err(invalid(
                "prompt limits require goal_set_limits and at least three model rounds",
            ));
        }
        if self.limits.goals.turn_model_rounds > 0 {
            config.options.max_model_rounds = Some(
                config
                    .options
                    .max_model_rounds
                    .unwrap_or(self.limits.goals.turn_model_rounds)
                    .min(self.limits.goals.turn_model_rounds),
            );
        }
        goal.usage.turns_started += 1;
        turn.goal = Some(GoalTurn {
            goal_id: goal.id.clone(),
            sequence: goal.usage.turns_started,
            origin: if goal.usage.turns_started == 1 {
                "initial"
            } else {
                "user"
            }
            .into(),
            predecessor_turn_id: thread.turns.last().map(|t| t.id.clone()),
        });
        goal.active_turn_id = Some(turn.id.clone());
        goal.waiting_for_capacity = false;
        goal.waiting_for_input = false;
        goal.waiting_for_agents = false;
        goal.settling = false;
        thread.goals.event_sequence += 1;
        Ok(())
    }
    pub(super) fn refresh_goal_usage(&self, thread: &mut Thread) {
        if let Some(budget) = self.goals.budget(thread)
            && let Some(goal) = &mut thread.goals.goal
        {
            let count = goal.usage.turns_started;
            goal.usage = budget.usage();
            goal.usage.turns_started = count;
            goal.waiting_for_input |= thread
                .desktop
                .as_ref()
                .is_some_and(|d| d.interactions.iter().any(|i| i.status == "pending"));
        }
    }
    pub(super) fn settle_goal(&self, thread: &mut Thread) {
        self.refresh_goal_usage(thread);
        let unknown_pending = self
            .goals
            .budget(thread)
            .is_some_and(|b| b.unknown_pending());
        let Some(turn) = thread.turns.last() else {
            return;
        };
        let Some(goal) = thread
            .goals
            .goal
            .as_mut()
            .filter(|g| turn.goal.as_ref().is_some_and(|t| t.goal_id == g.id))
        else {
            return;
        };
        goal.active_turn_id = None;
        goal.settling = false;
        if goal.status == GoalStatus::Active {
            let error = turn
                .error
                .as_ref()
                .map(|e| e.message.as_str())
                .unwrap_or("");
            if error.contains("GOAL_TOKEN_BUDGET") || error.contains("GOAL_TIME_BUDGET") {
                goal.status = GoalStatus::BudgetLimited;
                goal.reason = Some(error.into());
            } else if unknown_pending {
                goal.status = GoalStatus::Blocked;
                goal.reason = Some("usageUnknown".into());
            } else if turn.status != TurnStatus::Completed {
                goal.status =
                    if error.contains("GOAL_TOKEN_BUDGET") || error.contains("GOAL_TIME_BUDGET") {
                        GoalStatus::BudgetLimited
                    } else if error.contains("UNKNOWN")
                        || error.contains("interaction")
                        || error.contains("GOAL_DEPENDENCY_FAILED")
                    {
                        GoalStatus::Blocked
                    } else if turn.status == TurnStatus::Interrupted {
                        GoalStatus::Paused
                    } else {
                        GoalStatus::Failed
                    };
                goal.reason = Some(
                    if error.is_empty() {
                        "interrupted"
                    } else {
                        error
                    }
                    .into(),
                );
            } else if goal.waiting_for_input || goal.waiting_for_agents {
                // 主动挂起已完成本轮清理，不应被未报告次数触发暂停。
                goal.unreported_turns = 0;
            } else if let Some(report) = &goal.report
                && goal.report_turn_id.as_deref() == Some(&turn.id)
            {
                goal.unreported_turns = 0;
                match report.status {
                    GoalReportStatus::Complete => {
                        goal.status = GoalStatus::Completed;
                        goal.reason = None;
                    }
                    GoalReportStatus::Blocked => {
                        goal.status = GoalStatus::Blocked;
                        goal.reason = report.blocker.clone();
                    }
                    GoalReportStatus::Continue => {}
                }
            } else {
                goal.unreported_turns += 1;
                if goal.unreported_turns >= self.limits.goals.max_unreported_turns {
                    goal.status = GoalStatus::Paused;
                    goal.reason = Some("progressUnreported".into());
                }
            }
            if goal.status == GoalStatus::Active
                && (goal
                    .max_turns
                    .is_some_and(|limit| goal.usage.turns_started >= limit)
                    || goal
                        .max_active_seconds
                        .is_some_and(|limit| goal.usage.time_used_seconds >= limit as f64)
                    || goal
                        .token_budget
                        .is_some_and(|n| goal.usage.tokens_used >= n))
            {
                goal.status = GoalStatus::BudgetLimited;
                goal.reason = Some("goalBudget".into());
            }
        }
        if !matches!(goal.status, GoalStatus::Active | GoalStatus::Completed)
            && let Some(data) = &mut thread.desktop
            && !data.queue.paused
            && desktop::set_queue_pause(&mut data.queue, Some(format!("goal:{}", goal.id)))
        {
            data.queue.revision += 1;
        }
        changed(&mut thread.goals);
        if let Some(budget) = self.goals.budget(thread) {
            let goal = thread.goals.goal.as_ref().unwrap();
            budget.configure(goal.token_budget, goal.status == GoalStatus::Active);
        }
    }
    pub(super) fn goal_emit(&self, cell: &Cell, thread: &Thread) {
        if thread.goals.goal.is_some() {
            emit(cell, thread);
        }
    }
    pub(super) async fn goal_for_owner(&self, owner: &str) -> Option<Arc<Budget>> {
        let id = owner.split('/').next()?;
        let cell = self.raw_cell(id).await.ok()?;
        {
            let state = cell.state.lock().await;
            if state.thread.goal_owner.is_some()
                || state.thread.turns.last().is_some_and(|t| t.goal.is_some())
            {
                self.goals.budget(&state.thread)
            } else {
                None
            }
        }
    }
}

#[tokio::test]
async fn ordinary_follow_ups_in_completion_to_dispatch_gap_drain_exactly_once() {
    #[derive(Default)]
    struct FirstHeld(tokio::sync::Notify);
    #[async_trait::async_trait]
    impl Model for FirstHeld {
        fn name(&self) -> &str {
            "drain-gap"
        }
        async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            if messages.last().unwrap().text_content() == "1" {
                self.0.notified().await;
            }
            Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("done"),
            )])))
        }
    }
    let home = tempfile::tempdir().unwrap();
    let model = Arc::new(FirstHeld::default());
    let engine = Engine::open(home.path(), model.clone(), Limits::default()).unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    // 暂缓启动调度任务，保留真实的完成通知和待派发集合，精确停在结算与推进之间。
    let deferred = engine.defer_goal_scheduler().unwrap();
    let send = |text: &str| {
        engine.submit_turn(
            "owner".into(),
            serde_json::from_value(json!({
                "threadId":thread.id,"expectedConfigRevision":1,"requestId":text,
                "intent":{"type":"message","input":[{"type":"text","text":text}]}
            }))
            .unwrap(),
        )
    };
    let first = send("1").await.unwrap();
    let second = send("2").await.unwrap();
    model.0.notify_one();
    let completed = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(completed.turns[0].status, TurnStatus::Completed);
    assert_eq!(completed.turns[0].id, first["turn"]["id"]);
    assert!(matches!(completed.status, ThreadStatus::Idle));
    let queue = engine.queue(&thread.id).await.unwrap();
    assert!(!queue.paused && queue.items[0].status == "pending");
    let third = send("3").await.unwrap();
    let fourth = send("4").await.unwrap();
    assert_eq!(third, send("3").await.unwrap());
    let mut events = engine.subscribe(&thread.id).await.unwrap();
    drop(deferred);
    tokio::time::timeout(Duration::from_secs(5), async {
        for _ in 0..3 {
            while events.recv().await.unwrap()["method"] != "turn/completed" {}
        }
    })
    .await
    .unwrap();
    let history = engine.read(&thread.id, true).await.unwrap();
    assert_eq!(history.turns.len(), 4);
    let queue = engine.queue(&thread.id).await.unwrap();
    assert_eq!(queue.items.len(), 3);
    for (i, turn) in history.turns.iter().enumerate() {
        assert_eq!(turn.status, TurnStatus::Completed);
        let Item::UserMessage { content, .. } = &turn.items[0] else {
            panic!()
        };
        assert_eq!(content[0].as_text(), (i + 1).to_string());
    }
    for (i, receipt) in [second, third, fourth].iter().enumerate() {
        assert_eq!(queue.items[i].id, receipt["queueItemId"]);
        assert_eq!(queue.items[i].status, "completed");
        assert_eq!(
            queue.items[i].turn_id.as_ref(),
            Some(&history.turns[i + 1].id)
        );
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn ordinary_submit_respects_goal_ownership_and_keeps_settled_goals() {
    struct Done;
    #[async_trait::async_trait]
    impl Model for Done {
        fn name(&self) -> &str {
            "ordinary"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("done"),
            )])))
        }
    }
    let home = tempfile::tempdir().unwrap();
    let engine = Engine::open(home.path(), Arc::new(Done), Limits::default()).unwrap();
    for (status, settling, active_turn, ordinary) in [
        ("active", false, None, false),
        ("paused", true, None, false),
        ("blocked", false, Some("unsettled"), false),
        ("paused", false, None, true),
        ("blocked", false, None, true),
        ("budgetLimited", false, None, true),
        ("failed", false, None, true),
    ] {
        let thread = engine.create("/workspace".into()).await.unwrap();
        let cell = engine.raw_cell(&thread.id).await.unwrap();
        cell.state.lock().await.thread.goals.goal = Some(
            serde_json::from_value(json!({
                "id":"goal","threadId":thread.id,"objective":"fixture","status":status,
                "usage":GoalUsage::default(),"activeTurnId":active_turn,"settling":settling,
                "waitingForInput":false,"waitingForCapacity":false,"unreportedTurns":0
            }))
            .unwrap(),
        );
        let result = engine
            .submit_turn(
                "owner".into(),
                serde_json::from_value(json!({
                    "threadId":thread.id,"requestId":"ordinary","expectedConfigRevision":1,
                    "intent":{"type":"message","input":[{"type":"text","text":"new message"}]}
                }))
                .unwrap(),
            )
            .await;
        if ordinary {
            let accepted = result.unwrap();
            let saved = engine.wait(&thread.id).await.unwrap();
            assert_eq!(saved.turns[0].id, accepted["turn"]["id"]);
            assert!(saved.turns[0].goal.is_none());
            assert_eq!(json!(saved.goals.goal.unwrap().status), status);
        } else {
            assert!(matches!(result, Err(Error::Conflict)));
            assert!(
                engine
                    .read(&thread.id, true)
                    .await
                    .unwrap()
                    .turns
                    .is_empty()
            );
        }
    }
    engine.shutdown().await;
}
