//! Drain 将资源结算与历史执行结果分开报告。
use super::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::MutexGuard;

#[derive(Default)]
pub(crate) struct AdmissionGate {
    serialize: Mutex<()>,
    revision: AtomicU64,
}
impl AdmissionGate {
    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        let guard = self.serialize.lock().await;
        self.revision.fetch_add(1, Ordering::Relaxed);
        guard
    }
    pub(crate) fn try_lock(
        &self,
    ) -> std::result::Result<MutexGuard<'_, ()>, tokio::sync::TryLockError> {
        let guard = self.serialize.try_lock()?;
        self.revision.fetch_add(1, Ordering::Relaxed);
        Ok(guard)
    }
    // 只读盘点必须在已开始的准入提交之后取样，但不占门等 Cell、Runtime 或 Workgroup。
    pub(super) async fn sample(&self) -> u64 {
        let _guard = self.serialize.lock().await;
        self.revision.load(Ordering::Relaxed)
    }
    fn validate(&self, sampled: u64) -> Option<MutexGuard<'_, ()>> {
        let guard = self.serialize.try_lock().ok()?;
        if self.revision.load(Ordering::Relaxed) != sampled {
            return None;
        }
        // 条件提交本身也失效其它盘点，例如模型变更与 Runtime 轮换同时准备。
        self.revision.fetch_add(1, Ordering::Relaxed);
        Some(guard)
    }
}

pub(crate) struct Lifecycle {
    pub draining: AtomicBool,
    pub execution_enabled: AtomicBool,
    pub gate: AdmissionGate,
    drain_gate: Mutex<()>,
    idle_clock: std::sync::Mutex<IdleClock>,
}
struct IdleClock {
    since: std::time::Instant,
    busy: bool,
}
impl Default for Lifecycle {
    fn default() -> Self {
        Self {
            draining: AtomicBool::new(false),
            execution_enabled: AtomicBool::new(true),
            gate: AdmissionGate::default(),
            drain_gate: Mutex::new(()),
            idle_clock: std::sync::Mutex::new(IdleClock {
                since: std::time::Instant::now(),
                busy: false,
            }),
        }
    }
}
fn lifecycle_assessment(
    status: &Value,
    unsettled_groups: bool,
    uninspected_outcomes: usize,
) -> Value {
    let mut settlement = Vec::new();
    for (field, code) in [
        ("activeTurns", "activeTurn"),
        ("resources", "resource"),
        ("compactions", "compaction"),
    ] {
        let count = status[field].as_array().map_or(0, Vec::len);
        if count > 0 {
            settlement.push(json!({"code":code,"count":count}));
        }
    }
    if unsettled_groups {
        settlement.push(json!({"code":"workgroup","count":1}));
    }
    let mut idle = settlement.clone();
    let goals = status["activeGoals"].as_array().map_or(0, Vec::len) as u64;
    for (code, count) in [
        ("activeGoal", goals),
        (
            "queuedMessage",
            status["pendingQueueItems"].as_u64().unwrap_or(0),
        ),
        ("activeTask", status["activeTasks"].as_u64().unwrap_or(0)),
    ] {
        if count > 0 {
            idle.push(json!({"code":code,"count":count}));
        }
    }
    json!({"version":1,"admission":if status["closed"] == true {"closed"}
        else if status["draining"] == true {"draining"} else {"open"},
        "ifIdle":{"allowed":idle.is_empty(),"reasons":idle},
        "settled":{"allowed":settlement.is_empty(),"reasons":settlement},
        "executionOutcomes":{"uninspectedUnknown":uninspected_outcomes}})
}
impl Engine {
    pub(crate) fn require_execution_configuration(&self) -> Result<()> {
        if !self
            .desktop
            .lifecycle
            .execution_enabled
            .load(Ordering::Acquire)
        {
            return Err(invalid(
                "EXECUTION_CONFIGURATION_UNAVAILABLE: history is readable; repair execution configuration before sending",
            ));
        }
        Ok(())
    }
    /// 执行装配失败只关闭工作准入，保留认证后的历史和取消入口。
    pub fn disable_execution(&self) {
        self.desktop
            .lifecycle
            .execution_enabled
            .store(false, Ordering::Release);
    }
    pub fn execution_enabled(&self) -> bool {
        self.desktop
            .lifecycle
            .execution_enabled
            .load(Ordering::Acquire)
    }
    pub(crate) fn accepting_work(&self) -> bool {
        self.desktop
            .lifecycle
            .execution_enabled
            .load(Ordering::Acquire)
            && !self.is_closed()
            && !self.desktop.lifecycle.draining.load(Ordering::Acquire)
    }
    pub(super) fn validate_idle_admission(
        &self,
        sampled: u64,
        status: &Value,
    ) -> Option<MutexGuard<'_, ()>> {
        let guard = self.desktop.lifecycle.gate.validate(sampled)?;
        // 子工作可能先预留容量再发布到目录；不能把此刻的空目录当作空闲。
        (status["capacity"]["activeTurns"].as_u64()
            == Some((self.limits.max_active_turns - self.active_turns.available_permits()) as u64)
            && self.desktop.plugin_mcp.pending_preparations() == 0
            && self.pending_thread_creations.load(Ordering::Acquire) == 0
            && self.pending_task_creations() == 0
            && [self.workgroups.get(), self.automatic_workgroups.get()]
                .into_iter()
                .flatten()
                .all(|service| service.pending_starts() == 0))
        .then_some(guard)
    }
    /// Validate the idle observation against the same gate that admits a Turn.
    /// No project resources are closed or drained by a Git operation.
    pub async fn worktree_idle_guard(&self) -> Option<MutexGuard<'_, ()>> {
        let sampled = self.desktop.lifecycle.gate.sample().await;
        let status = self.server_status().await;
        if status["lifecycle"]["ifIdle"]["allowed"] != true || !self.accepting_work() {
            return None;
        }
        self.validate_idle_admission(sampled, &status)
    }
    pub async fn server_status(&self) -> Value {
        self.server_status_bounded(None)
            .await
            .expect("unbounded server_status")
    }
    pub(super) async fn server_status_bounded(
        &self,
        cell_lock_timeout: Option<std::time::Duration>,
    ) -> Option<Value> {
        // 准备可能正在换成已发布记录。先看准备，再扫描目录；只看扫描后的计数会两头落空。
        let preparing_tasks = self.sample_task_preparations();
        let preparing_threads = self.pending_thread_creations.load(Ordering::Acquire);
        let active_tasks = self.task_active_count().await;
        let cells: Vec<_> = self.threads.read().await.values().cloned().collect();
        let mut active = Vec::new();
        let mut resources = Vec::new();
        let mut unknown = Vec::new();
        let mut uninspected_outcomes = 0usize;
        let mut quarantined_permits = 0;
        let mut compacting = Vec::new();
        let mut active_goals = Vec::new();
        let mut pending_queue_items = 0usize;
        let mut queues = Vec::new();
        let mut latest_activity = 0i64;
        for cell in &cells {
            if let Some(scope) = self.hook_task_unknown(cell).await {
                unknown.push(scope.clone());
                let mut resource = scope;
                resource["state"] = json!("cleanupUnknown");
                resources.push(resource);
            }
            let s = match cell_lock_timeout {
                Some(limit) => tokio::time::timeout(limit, cell.state.lock()).await.ok()?,
                None => cell.state.lock().await,
            };
            // 冷目录保留全部持久轮次的最大活动时间，不能只用尾轮摘要提前回收。
            latest_activity = latest_activity.max(s.latest_activity_at());
            if cell.archiving.load(Ordering::Acquire) {
                resources.push(json!({"threadId":s.thread.id,"kind":"archive","state":"closing"}));
            }
            if let Some((turn_id, _)) = &s.quarantined_hook_workspace {
                resources.push(json!({"threadId":s.thread.id,"turnId":turn_id,"kind":"hookWorkspace","state":"cleanupUnknown"}));
            }
            if cell.hooks.closing.load(Ordering::Acquire)
                && !cell.hooks.ended.load(Ordering::Acquire)
            {
                resources
                    .push(json!({"threadId":s.thread.id,"kind":"hookSession","state":"closing"}));
            }
            if s.thread
                .goals
                .goal
                .as_ref()
                .is_some_and(|goal| goal.status == areal_protocol::goals::GoalStatus::Active)
            {
                active_goals.push(s.thread.id.clone());
            }
            if s.compacting {
                compacting.push(s.thread.id.clone());
            }
            quarantined_permits += usize::from(s.quarantined_admission.is_some());
            if let Some(a) = &s.active {
                active.push(json!({"threadId":s.thread.id,"turnId":a.id}));
            }
            if let Some(d) = &s.thread.desktop {
                let pending = d
                    .queue
                    .items
                    .iter()
                    .filter(|item| item.status == "pending")
                    .count();
                let running = d
                    .queue
                    .items
                    .iter()
                    .filter(|item| item.status == "running")
                    .count();
                if pending + running > 0 {
                    queues.push(json!({"threadId":s.thread.id,"paused":d.queue.paused,"pending":pending,"running":running}));
                }
                pending_queue_items += pending + running;
                for hook in &d.hook_runs {
                    if hook.outcome == "running" {
                        resources.push(json!({"threadId":s.thread.id,"id":hook.id,"kind":"hook","state":"running"}));
                    }
                    if hook.outcome == "unknown" && hook.inspection.is_none() {
                        uninspected_outcomes += 1;
                        unknown.push(
                            json!({"threadId":s.thread.id,"invocationId":hook.id,"kind":"hook"}),
                        );
                    }
                }
                for p in &d.processes {
                    if !p.cleanup_confirmed {
                        resources.push(json!({"threadId":s.thread.id,"id":p.id,"state":p.state,"epoch":p.runtime_epoch}));
                    }
                }
            }
            for t in &s.thread.turns {
                for item in &t.items {
                    if let Item::DynamicToolCall { execution, .. } = item
                        && execution.inspection.is_none()
                        && (execution.outcome == areal_protocol::ToolOutcome::Unknown
                            || execution
                                .hooks
                                .iter()
                                .any(|h| h.outcome == areal_protocol::ToolOutcome::Unknown))
                    {
                        uninspected_outcomes += 1;
                        unknown.push(json!({"threadId":s.thread.id,"itemId":item.id()}));
                    }
                }
            }
        }
        let runtime = match &self.runtime {
            Some(r) if r.client.dormant() => {
                json!({"state":"dormant","runtimeEpoch":r.client.info().runtime_epoch,"admissionOpen":true,"activeProcesses":0})
            }
            Some(r) => match r.client.status().await {
                Ok(v) => {
                    *self.runtime_budget_sample.write().unwrap() =
                        crate::generation::RuntimeBudgetSample::from_status(
                            &v,
                            &r.client.info().runtime_epoch,
                        );
                    let scope_id = &r.client.info().root_scope_id;
                    let scope: areal_runtime_protocol::Result<areal_runtime_protocol::ScopeInfo> =
                        r.client
                            .call("scope.get", json!({"scopeId":scope_id}))
                            .await;
                    match scope {
                        Ok(scope) => {
                            let active = v["activeProcesses"]
                                .as_u64()
                                .unwrap_or(0)
                                .max(scope.active_processes as u64);
                            if active > 0
                                || scope.cleanup_error.is_some()
                                || scope.state == areal_runtime_protocol::ScopeState::Revoking
                            {
                                resources.push(json!({"kind":"runtime","scopeId":scope_id,
                                    "state":if scope.cleanup_error.is_some() {"cleanupUnknown"}
                                        else if scope.state == areal_runtime_protocol::ScopeState::Revoking {"closing"}
                                        else {"running"},
                                    "activeProcesses":active,"cleanupError":scope.cleanup_error,
                                    "epoch":r.client.info().runtime_epoch}));
                            }
                        }
                        Err(_) => resources.push(json!({"kind":"runtime","scopeId":scope_id,
                            "state":"cleanupUnknown","epoch":r.client.info().runtime_epoch})),
                    }
                    v
                }
                Err(_) => {
                    *self.runtime_budget_sample.write().unwrap() = None;
                    resources.push(json!({"kind":"runtime","state":"unavailable",
                        "epoch":r.client.info().runtime_epoch}));
                    json!({"state":"unavailable","epoch":r.client.info().runtime_epoch})
                }
            },
            None => Value::Null,
        };
        let mut groups = Vec::new();
        let mut unsettled = false;
        for (automatic, service) in [
            (false, self.workgroups.get()),
            (true, self.automatic_workgroups.get()),
        ] {
            let Some(service) = service else {
                continue;
            };
            let preparing = service.pending_starts();
            if preparing > 0 {
                resources.push(json!({"kind":"workgroupPreparation","state":"preparing","count":preparing,"automatic":automatic}));
            }
            for mut group in service.list().await.as_array().cloned().unwrap_or_default() {
                unsettled |= group["status"] == "running" || group["cleanupConfirmed"] != true;
                if let Some(id) = group["id"].as_str() {
                    match self.workgroup_delivery_status(id, automatic).await {
                        Ok(delivery) if !delivery.is_null() => {
                            unsettled |= matches!(
                                delivery["status"].as_str(),
                                Some("unknown" | "preparing" | "applying")
                            );
                            group["deliveryStatus"] = delivery["status"].clone();
                        }
                        Err(_) => unsettled = true,
                        _ => {}
                    }
                }
                groups.push(group);
            }
        }
        let in_use = self.limits.max_active_turns - self.active_turns.available_permits();
        let unpublished = in_use.saturating_sub(active.len() + quarantined_permits);
        if unpublished > 0 {
            resources.push(json!({"kind":"turnAdmission","state":"preparing","count":unpublished}));
        }
        let (pending_tasks, sole_preparation) = preparing_tasks.finish();
        if pending_tasks > 0 {
            let mut resource =
                json!({"kind":"taskPreparation","state":"running","count":pending_tasks});
            if let Some(id) = sole_preparation {
                resource["preparationId"] = json!(id);
            }
            resources.push(resource);
        }
        let pending_threads =
            preparing_threads.max(self.pending_thread_creations.load(Ordering::Acquire));
        if pending_threads > 0 {
            resources
                .push(json!({"kind":"threadCreation","state":"preparing","count":pending_threads}));
        }
        let preparations = self.desktop.plugin_mcp.pending_preparations();
        if preparations > 0 {
            resources
                .push(json!({"kind":"pluginPreparation","state":"running","count":preparations}));
        }
        let mut status = json!({"readReady":!self.is_closed(),"executionReady":self.desktop.lifecycle.execution_enabled.load(Ordering::Acquire),"configuration":self.configuration_status.read().unwrap().clone(),"activeTasks":active_tasks,"activeGoals":active_goals,"pendingQueueItems":pending_queue_items,"compactions":compacting,"workgroups":groups,"apiVersion":API_VERSION,"stateVersion":crate::store::STATE_VERSION,"productVersion":env!("CARGO_PKG_VERSION"),"draining":self.desktop.lifecycle.draining.load(Ordering::Acquire),"closed":self.is_closed(),"acceptingWork":self.accepting_work(),"activeTurns":active,"resources":resources,"unresolvedTools":unknown,"runtime":runtime,"capacity":{"threads":self.thread_capacity_used(cells.len()),"maxThreads":self.limits.max_threads,"activeTurns":in_use,"maxActiveTurns":self.limits.max_active_turns,"historyBytesPerThread":self.limits.max_history_bytes,"blobBytes":512*1024*1024u64}});
        status["lifecycle"] = lifecycle_assessment(&status, unsettled, uninspected_outcomes);
        status["queues"] = json!(queues);
        status["restartSafe"] = status["lifecycle"]["settled"]["allowed"].clone();
        // 观察、轮询和 WebSocket 心跳不延长空闲时间；活动工作与持久 Turn 时间才计入。
        let mut idle_clock = self.desktop.lifecycle.idle_clock.lock().unwrap();
        let busy = status["lifecycle"]["ifIdle"]["allowed"] != true;
        if busy || idle_clock.busy {
            // 从忙碌转为空闲后重新计时，不把最后一次忙碌观察之后的时间算作空闲。
            idle_clock.since = std::time::Instant::now();
        }
        idle_clock.busy = busy;
        let wall_now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        // 持久时间只精确到秒，取该秒末尾以免高估空闲时长、提前回收。
        let persisted_idle = wall_now.saturating_sub((latest_activity.max(0) as u128 + 1) * 1000);
        status["idleForMs"] = json!(
            idle_clock
                .since
                .elapsed()
                .as_millis()
                .min(persisted_idle)
                .min(u64::MAX as u128) as u64
        );
        Some(status)
    }
    pub async fn drain(self: &Arc<Self>, strategy: String, timeout_ms: u64) -> Result<Value> {
        self.drain_with_idle(strategy, timeout_ms, None).await
    }
    pub async fn drain_with_idle(
        self: &Arc<Self>,
        strategy: String,
        timeout_ms: u64,
        idle_timeout_ms: Option<u64>,
    ) -> Result<Value> {
        if !matches!(
            strategy.as_str(),
            "wait" | "cancel" | "ifIdle" | "runtimeRotation"
        ) || timeout_ms > 60000
            || idle_timeout_ms.is_some_and(|v| v == 0 || v > 604_800_000 || strategy != "ifIdle")
        {
            return Err(invalid(
                "strategy must be wait, cancel, ifIdle or runtimeRotation and timeoutMs <= 60000; idleTimeoutMs requires ifIdle and 1..604800000",
            ));
        }
        let engine = self.clone();
        // 宿主持有这次维护调用的响应窗口为 3 秒。过慢的只读盘点可继续结算，
        // 但不能在窗口耗尽后才关闭仍由旧实例提供的服务。
        let rotation_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        // 断线只放弃响应；已开始的结算仍由进程持有。
        tokio::spawn(async move {
            let lifecycle = &engine.desktop.lifecycle;
            let conditional = matches!(strategy.as_str(), "ifIdle" | "runtimeRotation");
            let observed = if conditional {
                let sampled = lifecycle.gate.sample().await;
                Some((sampled, engine.server_status().await))
            } else {
                None
            };
            // 条件盘点不独占任何门；显式停止和无关 Turn 可以在慢 RPC 完成前受理。
            let _drain = lifecycle.drain_gate.lock().await;
            let admission = if let Some((sampled, mut status)) = observed {
                if strategy == "runtimeRotation" && !engine.accepting_work() {
                    return Err(Error::Closed);
                }
                if strategy == "runtimeRotation" && tokio::time::Instant::now() >= rotation_deadline
                {
                    return Ok(status);
                }
                if idle_timeout_ms
                    .is_some_and(|minimum| status["idleForMs"].as_u64().unwrap_or(0) < minimum)
                {
                    return Err(Error::Rejected(Box::new(invalid(
                        "service idle timeout has not elapsed",
                    ))));
                }
                // 轮换盘点后仍可能产生 UNKNOWN，最终准入必须再次核对；
                // 有界历史/快照分页仍在后台读取时同样不抢跑空闲轮换，避免切断已结算轮次的客户端回执读取。
                let validated = (status["lifecycle"]["ifIdle"]["allowed"] == true
                    && (strategy != "runtimeRotation"
                        || (engine.store.active_history_reads() == 0
                            && (engine.runtime.is_none()
                                || status["unresolvedTools"]
                                    .as_array()
                                    .is_some_and(Vec::is_empty)))))
                .then(|| engine.validate_idle_admission(sampled, &status))
                .flatten();
                let Some(guard) = validated else {
                    if strategy == "runtimeRotation" {
                        // 这次轮换没有关闭准入。若盘点期间来了新工作，用新状态说明推迟原因。
                        drop(_drain);
                        let latest = if status["lifecycle"]["ifIdle"]["allowed"] == true {
                            engine.server_status().await
                        } else {
                            status
                        };
                        return if latest["draining"] == true {
                            Err(Error::Closed)
                        } else {
                            Ok(latest)
                        };
                    }
                    return Err(Error::Rejected(Box::new(invalid(
                        "service is busy; wait for work to settle or stop with --cancel",
                    ))));
                };
                if strategy == "runtimeRotation" {
                    // 已在同一代际校验全部证据；把本次关闭的状态随回执返回，
                    // 避免已关闭后又在第二次 Runtime RPC 上超时而遗失轮换权。
                    lifecycle.draining.store(true, Ordering::Release);
                    status["draining"] = json!(true);
                    status["acceptingWork"] = json!(false);
                    status["lifecycle"]["admission"] = json!("draining");
                    return Ok(status);
                }
                guard
            } else {
                lifecycle.gate.lock().await
            };
            lifecycle.draining.store(true, Ordering::Release);
            if strategy == "cancel" {
                // 先向已在做快照的原请求广播停止，不能等到慢会话全部完成排空才关掉派发。
                for service in [engine.workgroups.get(), engine.automatic_workgroups.get()]
                    .into_iter()
                    .flatten()
                {
                    service.request_stop();
                }
            }
            // 准入已关闭；仍持工作区租约的请求必须能取得准入门，观察 draining 并退出。
            drop(admission);
            engine.drain_task_modes().await?;
            let mut cells: Vec<_> = engine.threads.read().await.values().cloned().collect();
            let mut seen: std::collections::HashSet<String> =
                cells.iter().map(|cell| cell.id.clone()).collect();
            for cell in &cells {
                engine.apply_drain_to_cell(cell, &strategy).await?;
            }
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
            if tokio::time::timeout_at(deadline, engine.wait_task_creations())
                .await
                .is_err()
                || tokio::time::timeout_at(deadline, engine.wait_thread_creations())
                    .await
                    .is_err()
            {
                return Ok(engine.server_status().await);
            }
            let late_cells: Vec<_> = engine
                .threads
                .read()
                .await
                .values()
                .filter(|cell| seen.insert(cell.id.clone()))
                .cloned()
                .collect();
            for cell in &late_cells {
                engine.apply_drain_to_cell(cell, &strategy).await?;
            }
            cells.extend(late_cells);
            for cell in &cells {
                let mut settled = cell.settled.subscribe();
                if tokio::time::timeout_at(deadline, settled.wait_for(|v| *v))
                    .await
                    .is_err()
                {
                    return Ok(engine.server_status().await);
                }
                while cell.state.lock().await.compacting {
                    if tokio::time::Instant::now() >= deadline {
                        return Ok(engine.server_status().await);
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
            if strategy == "wait" {
                for service in [engine.workgroups.get(), engine.automatic_workgroups.get()]
                    .into_iter()
                    .flatten()
                {
                    if tokio::time::timeout_at(deadline, service.wait_settled())
                        .await
                        .is_err()
                    {
                        return Ok(engine.server_status().await);
                    }
                }
            }
            if strategy == "cancel" {
                for cell in &cells {
                    let closing_engine = engine.clone();
                    let cell = cell.clone();
                    // The accepted close owns cleanup even when the drain deadline
                    // expires or its caller disconnects; dropping a join is no abort.
                    let closing =
                        tokio::spawn(async move { closing_engine.plugin_hooks_end(&cell).await });
                    if tokio::time::timeout_at(deadline, closing).await.is_err() {
                        return Ok(engine.server_status().await);
                    }
                }
                for service in [engine.workgroups.get(), engine.automatic_workgroups.get()]
                    .into_iter()
                    .flatten()
                {
                    let _ = tokio::time::timeout_at(deadline, service.shutdown()).await;
                }
                for cell in &cells {
                    let _ = engine.close_managed(cell, None).await;
                }
            }
            let status = engine.server_status().await;
            // 只在无未决资源的空闲排空完成后回收，维护失败不改变已受理的停机结果。
            if strategy == "ifIdle"
                && status["restartSafe"] == true
                && let Err(error) = engine.store.collect_ledger(&engine.task_modes).await
            {
                tracing::warn!(%error, "skipped Task ledger collection after idle drain");
            }
            Ok(status)
        })
        .await
        .map_err(|_| invalid("drain task failed"))?
    }
    async fn apply_drain_to_cell(self: &Arc<Self>, cell: &Arc<Cell>, strategy: &str) -> Result<()> {
        if !cell.state.is_loaded()
            && cell
                .state
                .lock()
                .await
                .thread
                .desktop
                .as_ref()
                .is_some_and(|d| d.archived)
        {
            return Ok(());
        }
        self.materialize_cell(cell).await?;
        let mut state = cell.state.lock().await;
        if state.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            return Ok(());
        }
        let mut candidate = state.thread.clone();
        let mut changed = false;
        if let Some(goal) = &mut candidate.goals.goal
            && goal.status == areal_protocol::goals::GoalStatus::Active
        {
            goal.status = areal_protocol::goals::GoalStatus::Paused;
            goal.reason = Some("serverDraining".into());
            candidate.goals.revision += 1;
            candidate.goals.event_sequence += 1;
            changed = true;
            if let Some(budget) = self.goals.budget(&candidate) {
                budget.configure(
                    candidate.goals.goal.as_ref().and_then(|g| g.token_budget),
                    strategy == "wait",
                );
            }
        }
        if let Some(d) = &mut candidate.desktop
            && set_queue_pause(&mut d.queue, Some("serverDraining".into()))
        {
            d.queue.revision += 1;
            changed = true;
        }
        if changed {
            self.persist(&candidate).await?;
            state.thread = candidate;
        }
        self.goal_emit(cell, &state.thread);
        if strategy == "cancel"
            && let Some(active) = &mut state.active
        {
            active.request_stop(crate::outcome::StopRequest::ServerDrain);
        }
        if strategy == "cancel" {
            cell.hooks.cancel.cancel();
            if let Some(owner) = &state.compaction_owner {
                owner.cancellation.cancel();
            }
        }
        cell.emit(
            "areal/server/draining",
            json!({"threadId":state.thread.id,"strategy":strategy}),
        );
        Ok(())
    }
    pub async fn model_catalog(&self) -> Value {
        let last_accepted_model = self.last_accepted_model().await;
        let _configuration = self.desktop.model_configuration.read().unwrap();
        let mut data = Vec::new();
        let model = self.default_model();
        let default_model = self
            .desktop
            .configured_models
            .read()
            .unwrap()
            .default_model
            .clone();
        let parameters = self
            .default_model_metadata(None)
            .map(|(_, parameters)| parameters)
            .unwrap_or_default();
        if !model.name().is_empty() {
            let model_capabilities = model.capabilities();
            let declared = model_capabilities.declared.as_ref();
            let reasoning_efforts = declared
                .filter(|value| value.reasoning)
                .and_then(|value| value.reasoning_effort_options.clone())
                .unwrap_or_default();
            let available = model.check_work().map_or_else(
                |error| {
                    error
                        .downcast_ref::<model::ModelConfigurationError>()
                        .is_some()
                },
                |_| true,
            );
            data.push(json!({"providerId":null,"providerRevision":null,"modelId":model.name(),"parameters":parameters,"isDefault":default_model.is_none(),"available":available,"transport":model.provider(),"capabilities":declared,"reasoningEffortOptions":reasoning_efforts,"input":model.capabilities().input,"output":model.capabilities().output,"contextWindowTokens":model.capabilities().context_window_tokens,"effectiveContextWindowTokens":model.capabilities().context_window_tokens.unwrap_or(self.limits.context_window_tokens)}));
        }
        let mut factory = model::HttpModelFactory::default();
        for p in self.desktop.catalog.read().unwrap().providers.values() {
            for name in &p.models {
                let reference = ModelRef {
                    provider_id: p.id.clone(),
                    model_id: name.clone(),
                };
                let parameters = self.model_parameters(&reference, p);
                let result =
                    self.provider_model_with_factory(p, name, &parameters, None, &mut factory);
                let mut capabilities = match p.protocol.as_str() {
                    "responses" => model::ModelProtocol::Responses.capabilities(),
                    _ => model::ModelProtocol::ChatCompletions.capabilities(),
                };
                let resolved =
                    model::resolved_capabilities(&p.endpoint, name, p.model_capabilities.get(name));
                let declared = resolved.as_ref();
                if declared.is_some_and(|declared| !declared.vision) {
                    capabilities
                        .input
                        .retain(|modality| *modality != areal_protocol::Modality::Image);
                }
                let reasoning = declared.is_none_or(|declared| declared.reasoning);
                let reasoning_efforts: Vec<String> = if reasoning {
                    declared
                        .and_then(|declared| declared.reasoning_effort_options.clone())
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let window =
                    self.provider_context_window(p, name, parameters.context_window_tokens);
                let mut parameter_capabilities = vec![
                    "temperature",
                    "maxOutputTokens",
                    "contextWindowTokens",
                    "serviceTier",
                ];
                if reasoning {
                    parameter_capabilities.push("reasoningEffort");
                    if p.protocol == "responses" {
                        parameter_capabilities.push("reasoningSummary");
                    }
                }
                let mut entry = json!({"providerId":p.id,"providerRevision":p.revision,"modelId":name,"parameters":parameters,"isDefault":default_model.as_ref() == Some(&reference),"transport":p.protocol,"input":capabilities.input,"output":capabilities.output,"available":result.is_ok(),"credentialState":self.provider_view(p)["credentialState"],"contextWindowTokens":window.window_tokens,"effectiveContextWindowTokens":window.window_tokens,"reportedWindowTokens":window.reported_window_tokens,"reportedWindowSource":window.reported_window_source,"userBudgetTokens":window.user_budget_tokens,"windowSource":window.source,"capabilities":declared,"parameterCapabilities":parameter_capabilities,"reasoningEffortOptions":reasoning_efforts,"connectionState":"unchecked"});
                let configured = self.desktop.configured_models.read().unwrap();
                if let Some(provider_name) = configured.provider_names.get(&p.id) {
                    entry["providerName"] = json!(provider_name);
                }
                if let Some(display_name) =
                    configured.display_names.get(&(p.id.clone(), name.clone()))
                {
                    entry["displayName"] = json!(display_name);
                }
                data.push(entry);
            }
        }
        json!({"data":data,"lastAcceptedModel":last_accepted_model})
    }
}
