//! 会话查询、创建、订阅与子任务归属。

use super::*;

const FOREGROUND_SESSION_HEADROOM: usize = 256;

// 读取与订阅快照共用当前执行状态；冻结历史不持久化模型容量等待。
fn project_side_capacity(thread: &mut Thread, active: Option<&Active>) {
    if thread.is_read_only_side()
        && let Some(desktop) = thread.desktop.as_mut()
    {
        desktop.side_capacity_status = active.map(|active| {
            if active.waiting_for_model_capacity {
                "waiting"
            } else {
                "available"
            }
            .into()
        });
    }
}

/// 准备期只保留原 Turn 的容量与冻结配置；父会话锁不随 Runtime 查询带出。
pub(crate) struct ChildPreparation {
    parent: Arc<Cell>,
    parent_cancel: CancellationToken,
    turn_id: String,
    session_id: String,
    ephemeral: bool,
    goal_owner: Option<areal_protocol::goals::GoalOwner>,
    hooks: Vec<plugin_hooks::BoundHook>,
    bindings: tools::Bindings,
    research: bool,
    model_owned: bool,
    slots: Arc<AtomicUsize>,
}

impl Drop for ChildPreparation {
    fn drop(&mut self) {
        self.slots.fetch_sub(1, Ordering::Relaxed);
    }
}

struct PendingScratch(Option<std::path::PathBuf>);

impl Drop for PendingScratch {
    fn drop(&mut self) {
        // 准入前只回收本次准备的空目录，不递归删除执行证据。
        if let Some(path) = &self.0 {
            let _ = std::fs::remove_dir(path);
        }
    }
}

pub(super) struct PreparedThread {
    pub(super) thread: Thread,
    pub(super) cell: Arc<Cell>,
    initial: Option<(
        Turn,
        CancellationToken,
        Option<CancellationToken>,
        OwnedSemaphorePermit,
    )>,
    model_changed: bool,
    scratch: PendingScratch,
}

pub(crate) struct ThreadSlot<'a>(&'a Engine);

impl Drop for ThreadSlot<'_> {
    fn drop(&mut self) {
        if self
            .0
            .pending_thread_creations
            .fetch_sub(1, Ordering::AcqRel)
            == 1
        {
            self.0.thread_creations_settled.notify_waiters();
        }
    }
}

impl ThreadSlot<'_> {
    fn publish_locked(self, threads: &mut catalog::ThreadCatalog, cell: &Arc<Cell>) {
        threads.insert(cell.id.clone(), cell.clone());
        // 持目录写锁将名额换成可见对象，另一创建者不能少算或重复计算。
        drop(self);
    }

    pub(super) async fn publish(self, cell: &Arc<Cell>) {
        let engine = self.0;
        self.publish_locked(&mut *engine.threads.write().await, cell);
    }

    /// rename 后的同步失败仍可能留下第一次提交。只发布同一 UUID 的落盘事实，禁止执行。
    pub(super) async fn recover(self, cell: &Arc<Cell>, state: &mut State) -> bool {
        if let Ok(saved) = self.0.store.read_thread(&cell.id).await {
            self.0.desktop.request_index.publish(&saved);
            let has_accepted_model = saved
                .desktop
                .as_ref()
                .and_then(|d| d.last_accepted_model.as_ref())
                .is_some();
            state.thread = saved;
            state.poisoned = true;
            self.publish(cell).await;
            return has_accepted_model;
        }
        false
    }
}

impl PreparedThread {
    pub(super) fn retain_scratch(&mut self) {
        self.scratch.0 = None;
    }
}

impl Active {
    pub(super) fn child_count(&self) -> usize {
        self.children.len()
            + self.isolated_children
            + self
                .preparing_children
                .as_ref()
                .map_or(0, |slots| slots.load(Ordering::Relaxed))
    }
}

impl Cell {
    pub(super) async fn release_unstarted_isolated_child(&self, turn_id: &str) {
        if let Some(active) = self.state.lock().await.active.as_mut()
            && active.id == turn_id
        {
            active.isolated_children -= 1;
        }
    }
}

impl Engine {
    pub async fn read_blob(&self, id: &str) -> Result<Vec<u8>> {
        self.store
            .read_blob(id)
            .await
            .map_err(|error| Error::Storage(error.to_string()))
    }

    pub async fn create(self: &Arc<Self>, cwd: String) -> Result<Thread> {
        self.mutate(move |engine| async move {
            engine
                .create_inner(cwd, None, None, Vec::new(), None, None)
                .await
                .map(|(thread, _)| thread)
        })
        .await
    }

    pub async fn create_with_tools(
        self: &Arc<Self>,
        cwd: String,
        definitions: Vec<areal_protocol::ToolDefinition>,
        host: Arc<dyn tools::DynamicToolHost>,
    ) -> Result<Thread> {
        self.mutate(move |engine| async move {
            engine
                .create_inner(cwd, None, None, definitions, Some(host), None)
                .await
                .map(|(thread, _)| thread)
        })
        .await
    }

    /// Reconnect the executor of a persisted dynamic-tool thread while idle.
    pub async fn bind_tool_host(
        &self,
        thread_id: &str,
        host: Arc<dyn tools::DynamicToolHost>,
    ) -> Result<()> {
        let cell = self.cell(thread_id).await?;
        let state = cell.state.lock().await;
        self.ensure_hook_session_open(&cell, &state.thread)?;
        if state.thread.dynamic_tools.is_empty() {
            return Ok(());
        }
        let mut bindings = cell.bindings.write().await;
        if bindings
            .host
            .as_ref()
            .is_some_and(|old| old.id() == host.id())
        {
            return Ok(());
        }
        if state.active.is_some() || bindings.host.as_ref().is_some_and(|old| !old.is_closed()) {
            return Err(Error::Conflict);
        }
        bindings.host = Some(host);
        Ok(())
    }

    // TaskRun 的独立 Session 也需复用创建与回滚边界，预检不能延后到首个工具。
    pub(crate) async fn create_inner(
        self: &Arc<Self>,
        cwd: String,
        parent: Option<ChildPreparation>,
        initial: Option<(Vec<Input>, CancellationToken)>,
        dynamic_tools: Vec<areal_protocol::ToolDefinition>,
        host: Option<Arc<dyn tools::DynamicToolHost>>,
        desktop: Option<areal_protocol::desktop::DesktopState>,
    ) -> Result<(Thread, Option<Turn>)> {
        self.create_inner_with_slots(cwd, parent, initial, dynamic_tools, host, desktop, None)
            .await
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "子线程可复用预留的线程槽和执行许可"
    )]
    pub(crate) async fn create_inner_with_slots<'a>(
        self: &'a Arc<Self>,
        cwd: String,
        parent: Option<ChildPreparation>,
        initial: Option<(Vec<Input>, CancellationToken)>,
        dynamic_tools: Vec<areal_protocol::ToolDefinition>,
        host: Option<Arc<dyn tools::DynamicToolHost>>,
        mut desktop: Option<areal_protocol::desktop::DesktopState>,
        pre_reserved_slots: Option<(ThreadSlot<'a>, Option<OwnedSemaphorePermit>)>,
    ) -> Result<(Thread, Option<Turn>)> {
        let _admission = self.tasks.token();
        // 根创建没有其它执行 owner。与条件停服/配置切换原子登记；慢准备和写盘都在门外。
        let (root_slot, first_turn) = match pre_reserved_slots {
            Some((slot, permit)) => (Some(slot), permit),
            None if parent.is_none() => {
                let _gate = self.desktop.lifecycle.gate.lock().await;
                let slot = self.reserve_thread_slot().await?;
                if let Some(d) = &mut desktop {
                    self.refresh_live_config_under_gate(&mut d.configuration)?;
                }
                (Some(slot), None)
            }
            None => (None, None),
        };
        let PreparedThread {
            mut thread,
            cell,
            initial,
            model_changed,
            scratch: mut scratch_reservation,
        } = self
            .prepare_thread(
                cwd,
                parent.as_ref(),
                initial.map(|(input, cancel)| (input, cancel, first_turn)),
                dynamic_tools,
                host,
                desktop,
                false,
                &self.shutdown,
            )
            .await?;
        let thread_id = thread.id.clone();
        // 只在发布时重新占有父状态。晚到的只读回执不能在新 Turn 中创建子会话。
        let parent_cell = parent.as_ref().map(|source| source.parent.clone());
        let mut owner = match parent.as_ref().zip(parent_cell.as_ref()) {
            Some((source, cell)) => {
                let state = cell.state.lock().await;
                if state.poisoned
                    || state.active.as_ref().is_none_or(|active| {
                        active.id != source.turn_id || active.sealed || active.cancel.is_cancelled()
                    })
                {
                    return Err(Error::Conflict);
                }
                Some(state)
            }
            None => None,
        };
        let mut guard = cell.state.lock().await;
        let slot = match root_slot {
            Some(slot) => slot,
            None => {
                self.reserve_session_slot(
                    thread
                        .goal_owner
                        .as_ref()
                        .is_some_and(|owner| crate::dispatch::is_dispatch_goal(&owner.goal_id)),
                )
                .await?
            }
        };
        if !self.accepting_work()
            || initial
                .as_ref()
                .is_some_and(|(_, cancel, _, _)| cancel.is_cancelled())
        {
            return Err(Error::Closed);
        }
        if let Err(error) = self.persist(&thread).await {
            let recovered_model = slot.recover(&cell, &mut guard).await;
            drop(guard);
            if model_changed && recovered_model {
                self.emit_model_catalog_changed();
            }
            return Err(error);
        }
        // drain 关门后在同一目录取快照。如果它先取到目录，未发布的首轮只结算、不执行；
        // 若我们先提交，drain 一定能看到此 Cell，并在本状态锁之后取消/等待原 Turn。
        let mut directory = self.threads.write().await;
        let stopped = initial
            .as_ref()
            .is_some_and(|(_, cancel, _, _)| !self.accepting_work() || cancel.is_cancelled());
        let turn = if stopped {
            let (mut turn, _, parent_cancel, _permit) = initial.unwrap();
            drop(directory);
            turn.status = TurnStatus::Interrupted;
            turn.error = Some(crate::outcome::interruption(
                (!self.accepting_work()).then_some(crate::outcome::StopRequest::ServerDrain),
                self.shutdown.is_cancelled(),
                parent_cancel
                    .as_ref()
                    .is_some_and(CancellationToken::is_cancelled),
            ));
            turn.started_at = None;
            turn.completed_at = Some(now());
            turn.duration_ms = Some(0);
            turn.trace = Default::default();
            thread.status = ThreadStatus::Idle;
            *thread.turns.last_mut().unwrap() = turn.clone();
            if let Err(error) = self.persist(&thread).await {
                let recovered_model = slot.recover(&cell, &mut guard).await;
                drop(guard);
                if model_changed && recovered_model {
                    self.emit_model_catalog_changed();
                }
                return Err(error);
            }
            guard.thread = thread.clone();
            slot.publish(&cell).await;
            Some(turn)
        } else {
            slot.publish_locked(&mut directory, &cell);
            drop(directory);
            initial.map(|(turn, cancel, parent_cancel, admission)| {
                self.activate(&cell, &mut guard, &turn, cancel, admission);
                guard.active.as_mut().unwrap().parent_cancel = parent_cancel;
                turn
            })
        };
        if let (Some(source), Some(state), Some(turn)) = (&parent, &mut owner, &turn) {
            let active = state
                .active
                .as_mut()
                .expect("parent locked across child admission");
            active.children.push(thread_id.clone());
            if source.model_owned {
                active.model_children.push(thread_id.clone());
            }
            source.parent.emit(
                "areal/agent/spawned",
                json!({
                    "parentThreadId":source.parent.id,"threadId":thread_id,"turnId":turn.id
                }),
            );
        }
        drop(guard);
        // 父锁内将预留换成已发布的子任务，不能让并发准入把同一个名额计两遍。
        drop(parent);
        drop(owner);
        scratch_reservation.0 = None;
        if model_changed {
            self.emit_model_catalog_changed();
        }
        Ok((thread, turn))
    }

    /// 所有创建入口共用不可见名额。目录读锁保证已发布计数与并发预留代表同一时刻。
    pub(super) async fn reserve_thread_slot(&self) -> Result<ThreadSlot<'_>> {
        self.reserve_session_slot(false).await
    }

    pub(crate) async fn reserve_session_slot(&self, scheduled: bool) -> Result<ThreadSlot<'_>> {
        let threads = self.threads.read().await;
        if !self.accepting_work() {
            return Err(Error::Closed);
        }
        let available = self
            .limits
            .max_threads
            .saturating_sub(self.thread_capacity_used(threads.len()));
        self.pending_thread_creations
            .try_update(Ordering::AcqRel, Ordering::Acquire, |pending| {
                let reserved = if scheduled {
                    FOREGROUND_SESSION_HEADROOM
                } else {
                    0
                };
                (available.saturating_sub(pending) > reserved).then(|| pending + 1)
            })
            .map_err(|_| Error::Exhausted("thread capacity reached".into()))?;
        Ok(ThreadSlot(self))
    }

    pub(crate) async fn wait_thread_creations(&self) {
        loop {
            let notified = self.thread_creations_settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.pending_thread_creations.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }

    pub(super) async fn prepare_task_worker_thread(
        self: &Arc<Self>,
        cwd: String,
        desktop: areal_protocol::desktop::DesktopState,
        cancel: &CancellationToken,
    ) -> Result<PreparedThread> {
        self.prepare_thread(
            cwd,
            None,
            None,
            Vec::new(),
            None,
            Some(desktop),
            true,
            cancel,
        )
        .await
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "准备阶段借用父线程并单独控制执行检查与取消"
    )]
    async fn prepare_thread(
        self: &Arc<Self>,
        cwd: String,
        parent: Option<&ChildPreparation>,
        initial: Option<(Vec<Input>, CancellationToken, Option<OwnedSemaphorePermit>)>,
        dynamic_tools: Vec<areal_protocol::ToolDefinition>,
        host: Option<Arc<dyn tools::DynamicToolHost>>,
        desktop: Option<areal_protocol::desktop::DesktopState>,
        check_execution: bool,
        prepare_cancel: &CancellationToken,
    ) -> Result<PreparedThread> {
        if !self.accepting_work() {
            return Err(Error::Closed);
        }
        if !dynamic_tools.is_empty() || initial.is_some() {
            self.wait_for_deployment_mcp().await?;
        }
        let depth = parent.map_or(0, |p| p.parent.depth + 1);
        let research = parent.is_some_and(|p| p.research);
        if !Path::new(&cwd).is_absolute() {
            return Err(Error::Invalid("cwd must be absolute".into()));
        }
        if let Some(runtime) = &self.runtime {
            let cwd = Path::new(&cwd)
                .canonicalize()
                .map_err(|_| Error::Invalid("cwd must exist in the Runtime workspace".into()))?;
            if !cwd.is_dir() || !cwd.starts_with(&runtime.workspace) {
                return Err(Error::Invalid(
                    "cwd is outside the configured Runtime workspace".into(),
                ));
            }
        }
        // 旧 thread/start 也使用同一默认 Skill 配置；子任务继续继承父任务的冻结配置。
        let default_profile = self.desktop.default_profile.read().unwrap().clone();
        let desktop = if desktop.is_none()
            && parent.is_none()
            && (default_profile.is_some() || self.plugin_store().is_ok())
        {
            Some(areal_protocol::desktop::DesktopState {
                configuration: {
                    let mut c =
                        self.resolve_config(default_profile, None, Default::default(), 1)?;
                    c.allow_plugin_skills = true;
                    c
                },
                ..Default::default()
            })
        } else {
            desktop
        };
        let parent_bindings = parent.map(|p| &p.bindings);
        let bindings = tools::Bindings {
            registry: if research {
                self.registry.clone().research_only()
            } else if let Some(bindings) = parent_bindings {
                bindings.registry.clone()
            } else {
                self.registry
                    .with_dynamic(&dynamic_tools)
                    .map_err(|e| Error::Invalid(e.to_string()))?
            },
            host,
            swarm_host: Default::default(),
            schedule_host: parent_bindings.and_then(|bindings| bindings.schedule_host.clone()),
        };
        if initial.is_some()
            && !dynamic_tools.is_empty()
            && !bindings.can_start_without_tool_host()
            && bindings.host.as_ref().is_none_or(|host| host.is_closed())
        {
            return Err(Error::ToolHostUnavailable);
        }
        let thread_id = id();
        let mut thread = Thread {
            conversation: None,
            history_archive: None,
            goals: Default::default(),
            goal_owner: parent.and_then(|p| p.goal_owner.clone()),
            desktop,
            id: thread_id.clone(),
            session_id: parent
                .as_ref()
                .map_or_else(|| thread_id.clone(), |p| p.session_id.clone()),
            parent_thread_id: parent.map(|p| p.parent.id.clone()),
            preview: String::new(),
            name: None,
            name_attempt_turn_id: None,
            model_provider: self.model_provider(),
            created_at: now(),
            updated_at: now(),
            status: ThreadStatus::Idle,
            cwd,
            cli_version: env!("CARGO_PKG_VERSION").into(),
            source: if research {
                "nativeResearchAgent"
            } else {
                "appServer"
            }
            .into(),
            ephemeral: self.limits.ephemeral || parent.is_some_and(|p| p.ephemeral),
            turns: Vec::new(),
            context_checkpoint: None,
            dynamic_tools,
            toolset_revision: 0,
        };
        let parent_cancel = parent.map(|p| p.parent_cancel.clone());
        let mut model_changed = false;
        let initial = match initial {
            Some((input, cancel, permit)) => {
                if cancel.is_cancelled() {
                    return Err(Error::Closed);
                }
                let (mut candidate, turn) = self.prepare_turn(&thread, input)?;
                if let Some(configuration) = turn.configuration.clone() {
                    model_changed = self.remember_accepted_model(&mut candidate, &configuration)?;
                }
                let admission = match permit {
                    Some(permit) => permit,
                    None => self.reserve_active_turn()?,
                };
                thread = candidate;
                Some((turn, cancel, parent_cancel, admission))
            }
            None => None,
        };
        if let Some(data) = &mut thread.desktop {
            for receipt in &mut data.receipts {
                if receipt.method == "areal/thread/start" && receipt.result.is_null() {
                    receipt.result = json!({"threadId":thread_id});
                    if let Some((turn, _, _, _)) = &initial {
                        receipt.result["turnId"] = json!(turn.id);
                    }
                }
            }
        }
        // 注册预留容量后释放目录锁；磁盘 I/O 不串行化不同会话。
        let parent_scratch = parent.map(|p| p.parent.scratch_path.as_path());
        let cell = Cell::new(thread.clone(), depth, bindings, parent_scratch);
        if let Some(source) = parent
            && !research
        {
            let _ = cell.hooks.inherited.set(source.hooks.clone());
            cell.hooks.child_start.store(true, Ordering::Release);
        }
        let mut scratch_reservation = PendingScratch(None);
        let scratch = self.command_scratch(&cell);
        if research && scratch.is_none() {
            return Err(Error::Invalid("research agent scratch unavailable".into()));
        }
        if (research || check_execution || (parent.is_some() && initial.is_some()))
            && let Some(scratch) = scratch
        {
            if let Some(parent) = scratch.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| Error::Storage(format!("create agent scratch parent: {e}")))?;
            }
            std::fs::create_dir(&scratch)
                .map_err(|e| Error::Storage(format!("create private agent scratch: {e}")))?;
            scratch_reservation.0 = Some(scratch);
        }
        if (check_execution || (parent.is_some() && initial.is_some()))
            && let Some(runtime) = &self.runtime
        {
            // 子任务先证明收窄后的执行路径可用，再持久化和发送首个模型请求。
            // 这是只读能力查询；拒绝不创建执行，也不改变父任务的权限和可用性。
            let permissions = self.active_permissions(&cell).await.map_err(|error| {
                Error::Invalid(format!("child scope preparation failed: {error}"))
            })?;
            let check = runtime
                .client
                .check_scope(areal_runtime_protocol::CheckScope {
                    parent_scope_id: runtime.command_scope.as_ref().map_or_else(
                        || runtime.client.info().root_scope_id.clone(),
                        |scope| scope.scope_id.clone(),
                    ),
                    permissions,
                });
            let cancel = initial
                .as_ref()
                .map_or(prepare_cancel, |(_, token, _, _)| token);
            let checked = tokio::select! { biased;
                _ = cancel.cancelled() => return Err(Error::Closed),
                result = check => result,
            }.map_err(|error| Error::Invalid(format!(
                "child execution unavailable before model start: {error}; continue in the parent or use a deployment that supports this scope; do not widen permissions or retry unchanged"
            )))?;
            if !checked.available {
                return Err(Error::Invalid(
                    "child execution scope is unavailable; no child was started".into(),
                ));
            }
        }
        Ok(PreparedThread {
            thread,
            cell,
            initial,
            model_changed,
            scratch: scratch_reservation,
        })
    }

    pub async fn read(&self, thread_id: &str, include_turns: bool) -> Result<Thread> {
        let cell = if include_turns {
            self.raw_cell(thread_id).await?
        } else {
            self.lookup_cell(thread_id).await?
        };
        let mut thread = {
            let state = cell.state.lock().await;
            let mut thread = if include_turns {
                state.thread.clone()
            } else {
                crate::catalog::metadata(&state.thread)
            };
            project_side_capacity(&mut thread, state.active.as_ref());
            thread
        };
        if include_turns && thread.desktop.as_ref().is_some_and(|d| d.archived) {
            thread = self
                .store
                .read_thread(thread_id)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            crate::desktop::project_live_thread(&mut thread);
        }
        if include_turns {
            thread = self
                .store
                .hydrate(thread)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
        }
        self.refresh_goal_usage(&mut thread);
        if !include_turns {
            thread.turns.clear();
            thread.context_checkpoint = None;
            thread.history_archive = None;
        }
        Ok(thread)
    }

    pub async fn list(
        &self,
        after: Option<&str>,
        limit: usize,
        parent: Option<&str>,
    ) -> Result<(Vec<Thread>, Option<String>)> {
        self.list_filtered(after, limit, |thread| {
            parent.is_none_or(|p| thread.parent_thread_id.as_deref() == Some(p))
        })
        .await
    }

    pub async fn subscribe(&self, thread_id: &str) -> Result<broadcast::Receiver<Value>> {
        Ok(self.cell(thread_id).await?.events.subscribe())
    }

    pub async fn snapshot_and_subscribe(
        &self,
        thread_id: &str,
    ) -> Result<(Thread, broadcast::Receiver<Value>)> {
        let (thread, _, events) = self
            .snapshot_and_subscribe_with_ownership(thread_id, None)
            .await?;
        Ok((thread, events))
    }

    /// 按 Thread → Tasks 顺序捕获快照、所有权与订阅；授权范围只控制标识的可见性。
    pub async fn snapshot_and_subscribe_with_ownership(
        &self,
        thread_id: &str,
        allowed: Option<&std::collections::BTreeSet<String>>,
    ) -> Result<(
        Thread,
        areal_protocol::desktop::ThreadOwnership,
        broadcast::Receiver<Value>,
    )> {
        let cell = self.raw_cell(thread_id).await?;
        let state = cell.state.lock().await;
        let (ownership, _tasks) = self.ownership_and_lock(&state.thread, allowed).await;
        let mut thread = if state.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            let mut archived = self
                .store
                .read_thread(thread_id)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            crate::desktop::project_live_thread(&mut archived);
            archived
        } else {
            self.store
                .hydrate(state.thread.clone())
                .await
                .map_err(|e| Error::Storage(e.to_string()))?
        };
        project_side_capacity(&mut thread, state.active.as_ref());
        self.refresh_goal_usage(&mut thread);
        Ok((thread, ownership, cell.events.subscribe()))
    }

    /// 有界显示与订阅仍在 Thread → Tasks 同一临界区；传输外壳由调用方提供并一起预算。
    pub async fn snapshot_and_subscribe_bounded(
        &self,
        thread_id: &str,
        identity: &str,
        allowed: Option<&std::collections::BTreeSet<String>>,
        max_bytes: usize,
        mut envelope: Value,
        conversation: bool,
    ) -> Result<(Value, broadcast::Receiver<Value>)> {
        let started = std::time::Instant::now();
        if conversation
            && let Some(hit) = Box::pin(async {
                let cell = self.lookup_cell(thread_id).await?;
                let state = cell.state.lock().await;
                let loaded = cell.state.is_loaded();
                let archived = state.thread.desktop.as_ref().is_some_and(|d| d.archived);
                let eligible_fast = !loaded || archived || state.active.is_none();
                if eligible_fast {
                    let expected_tail = (loaded && !archived)
                        .then(|| crate::store::baseline::TailSignature::of(&state.thread));
                    if let Some(stored) = self
                        .store
                        .read_baseline_for_live(thread_id, expected_tail)
                        .await
                    {
                        let (ownership, _tasks) =
                            self.ownership_and_lock(&state.thread, allowed).await;
                        let mut live_metadata =
                            crate::store::archive::own::thread_metadata_for_conversation(
                                &state.thread,
                                false,
                            );
                        project_side_capacity(&mut live_metadata, state.active.as_ref());
                        self.refresh_goal_usage(&mut live_metadata);
                        if let Some(result) = crate::store::baseline::materialize_for_live(
                            &stored,
                            envelope.clone(),
                            &live_metadata,
                            json!(ownership),
                            identity,
                            max_bytes,
                        ) {
                            tracing::debug!(
                                target: "areal::session_load",
                                thread_id,
                                source = "sqlite_baseline",
                                total_ms = started.elapsed().as_secs_f64() * 1000.0,
                                "conversation baseline"
                            );
                            return Ok::<_, Error>(Some((result, cell.events.subscribe())));
                        }
                    }
                }
                Ok(None)
            })
            .await?
        {
            return Ok(hit);
        }
        let cell = self.raw_cell(thread_id).await?;
        let materialized = started.elapsed();
        let state = cell.state.lock().await;
        let locked = started.elapsed();
        let (ownership, _tasks) = self.ownership_and_lock(&state.thread, allowed).await;
        let mut thread = if state.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            let mut archived = self
                .store
                .read_thread_record(thread_id)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            crate::desktop::project_live_thread(&mut archived);
            archived
        } else {
            state.thread.clone()
        };
        project_side_capacity(&mut thread, state.active.as_ref());
        self.refresh_goal_usage(&mut thread);
        // 首屏外壳不包含历史正文与摘要长文，仅保留轻量的 checkpoint 计数/边界元数据；
        // conversation 视图进一步收敛重型辅助表与大审批载荷，确保 128 KiB 预算留给对话正文。
        if conversation {
            let metadata =
                crate::store::archive::own::thread_metadata_for_conversation(&thread, false);
            envelope["cwd"] = json!(metadata.cwd);
            envelope["thread"] = json!(metadata);
        } else {
            let turns = std::mem::take(&mut thread.turns);
            let full_checkpoint = std::mem::take(&mut thread.context_checkpoint);
            thread.context_checkpoint =
                crate::store::archive::own::checkpoint_header(full_checkpoint.as_ref());
            if let Some(desktop) = thread.desktop.as_mut() {
                desktop.receipts.clear();
            }
            envelope["cwd"] = json!(thread.cwd);
            envelope["thread"] = json!(thread);
            thread.turns = turns;
            thread.context_checkpoint = full_checkpoint;
        }
        envelope["ownership"] = json!(ownership);
        let empty_active_turn = thread
            .turns
            .last()
            .filter(|turn| turn.status == TurnStatus::InProgress && turn.items.is_empty())
            .cloned();
        let prepared = started.elapsed();
        let result = self
            .store
            .own_history_page(
                thread,
                identity.into(),
                None,
                max_bytes,
                Some(envelope),
                empty_active_turn,
                conversation,
            )
            .await?;
        tracing::debug!(
            target: "areal::session_load",
            thread_id,
            materialize_ms = materialized.as_secs_f64() * 1000.0,
            lock_ms = (locked - materialized).as_secs_f64() * 1000.0,
            prepare_ms = (prepared - locked).as_secs_f64() * 1000.0,
            page_ms = (started.elapsed() - prepared).as_secs_f64() * 1000.0,
            total_ms = started.elapsed().as_secs_f64() * 1000.0,
            "conversation baseline"
        );
        Ok((result, cell.events.subscribe()))
    }

    /// 旧页仅构造显示投影；归档会话从持久 Record 读取，不能使用已释放 turns 的驻留副本。
    pub async fn own_history(
        &self,
        identity: &str,
        thread_id: &str,
        cursor: Option<String>,
        max_bytes: usize,
    ) -> Result<Value> {
        let cell = self.raw_cell(thread_id).await?;
        let state = cell.state.lock().await;
        let thread = if state.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            let mut archived = self
                .store
                .read_thread_record(thread_id)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            crate::desktop::project_live_thread(&mut archived);
            archived
        } else {
            state.thread.clone()
        };
        self.store
            .own_history_page(
                thread,
                identity.into(),
                cursor,
                max_bytes,
                None,
                None,
                false,
            )
            .await
    }

    pub async fn spawn_child(
        self: &Arc<Self>,
        parent_id: &str,
        input: Vec<Input>,
    ) -> Result<(Thread, Turn)> {
        let parent_id = parent_id.to_owned();
        self.mutate(move |engine| async move {
            engine
                .spawn_child_inner(&parent_id, input, false, None, None, None)
                .await
        })
        .await
    }

    pub async fn spawn_configured_child(
        self: &Arc<Self>,
        request: areal_protocol::desktop::AgentSpawn,
    ) -> Result<(Thread, Turn)> {
        self.spawn_configured_child_inner(request, None).await
    }

    pub(crate) async fn spawn_configured_model_child(
        self: &Arc<Self>,
        request: areal_protocol::desktop::AgentSpawn,
        parent_turn: String,
    ) -> Result<(Thread, Turn)> {
        self.spawn_configured_child_inner(request, Some(parent_turn))
            .await
    }

    async fn spawn_configured_child_inner(
        self: &Arc<Self>,
        request: areal_protocol::desktop::AgentSpawn,
        model_parent_turn: Option<String>,
    ) -> Result<(Thread, Turn)> {
        if request.workspace_mode.as_deref() == Some("isolatedWrite") {
            return Err(Error::Invalid("use spawn_agent for isolated writes".into()));
        }
        let execution_policy = areal_protocol::delegation::ChildExecutionPolicy {
            exclusive_write: request.workspace_mode.as_deref() == Some("sharedWrite"),
            ..Default::default()
        };
        self.mutate(move |engine| async move {
            engine
                .spawn_child_with_policy(
                    &request.parent_thread_id,
                    request.input.clone(),
                    false,
                    model_parent_turn.as_deref(),
                    Some(&request),
                    None,
                    execution_policy,
                )
                .await
        })
        .await
    }

    pub(crate) async fn spawn_delegated_child(
        self: &Arc<Self>,
        request: areal_protocol::desktop::AgentSpawn,
        parent_turn: String,
        exclusive_write: bool,
        max_model_rounds: Option<usize>,
    ) -> Result<(Thread, Turn)> {
        if request.workspace_mode.as_deref() == Some("isolatedWrite") {
            return Err(Error::Invalid(
                "shared child cannot use an isolated workspace".into(),
            ));
        }
        self.mutate(move |engine| async move {
            engine
                .spawn_child_with_policy(
                    &request.parent_thread_id,
                    request.input.clone(),
                    false,
                    Some(&parent_turn),
                    Some(&request),
                    max_model_rounds,
                    areal_protocol::delegation::ChildExecutionPolicy {
                        exclusive_write,
                        deferred_write: !exclusive_write
                            && request.workspace_mode.as_deref() == Some("sharedWrite"),
                    },
                )
                .await
        })
        .await
    }

    pub(super) async fn spawn_child_inner(
        self: &Arc<Self>,
        parent_id: &str,
        input: Vec<Input>,
        research: bool,
        model_parent_turn: Option<&str>,
        request: Option<&areal_protocol::desktop::AgentSpawn>,
        max_model_rounds: Option<usize>,
    ) -> Result<(Thread, Turn)> {
        self.spawn_child_with_policy(
            parent_id,
            input,
            research,
            model_parent_turn,
            request,
            max_model_rounds,
            Default::default(),
        )
        .await
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "子代理继承父轮次身份、模型轮数和执行策略"
    )]
    async fn spawn_child_with_policy(
        self: &Arc<Self>,
        parent_id: &str,
        input: Vec<Input>,
        research: bool,
        model_parent_turn: Option<&str>,
        request: Option<&areal_protocol::desktop::AgentSpawn>,
        max_model_rounds: Option<usize>,
        mut execution_policy: areal_protocol::delegation::ChildExecutionPolicy,
    ) -> Result<(Thread, Turn)> {
        let parent = self.cell(parent_id).await?;
        let mut state = parent.state.lock().await;
        let active = state
            .active
            .as_ref()
            .filter(|a| {
                !a.cancel.is_cancelled()
                    && !a.sealed
                    && model_parent_turn.is_none_or(|id| id == a.id)
            })
            .ok_or(Error::Conflict)?;
        if parent.research || parent.depth >= self.limits.max_agent_depth {
            return Err(Error::Exhausted("agent depth limit reached".into()));
        }
        if active.child_count() >= self.limits.max_children_per_turn {
            return Err(Error::Exhausted("parent Turn child limit reached".into()));
        }
        let token = active.cancel.child_token();
        let mut configuration = self.child_configuration(&state.thread, request)?;
        // 父配置或可信 Profile 的只读限制不能被继承模式解除。
        if configuration
            .as_ref()
            .is_some_and(|config| config.read_only)
        {
            execution_policy.deferred_write = false;
        }
        if execution_policy.deferred_write {
            configuration.get_or_insert_with(Default::default).instructions.push_str(
                "\nThis is an inspection/report task. It inherits the parent's execution permissions, not a separate read-only OS sandbox. Do not modify source: those capabilities are not authorization to expand your assigned task. Use file reads and search where sufficient; commands and ambient tools may acquire an exclusive workspace lease. Return findings and evidence."
            );
        }
        if let Some(max) = max_model_rounds {
            let config = configuration.get_or_insert_with(Default::default);
            if max == 0
                || max > 1024
                || config
                    .options
                    .max_model_rounds
                    .is_some_and(|parent| max > parent)
            {
                return Err(Error::Invalid(
                    "child maxModelRounds must be 1..1024 and cannot exceed the parent limit"
                        .into(),
                ));
            }
            config.options.max_model_rounds = Some(max);
            if state.thread.desktop.is_none() {
                // 为预算创建配置不能顺带开放原父任务未启用的桌面工具。
                let mut allowed: Vec<_> = self
                    .authorized_tools(&parent, config, false, &state.thread)
                    .await
                    .iter()
                    .filter_map(|d| d["function"]["name"].as_str().map(str::to_owned))
                    .collect();
                if config
                    .tool_allowlist
                    .as_ref()
                    .is_none_or(|names| names.iter().any(|name| name == "agent_report"))
                    && parent
                        .bindings
                        .read()
                        .await
                        .registry
                        .get("agent_report")
                        .is_ok()
                {
                    allowed.push("agent_report".into());
                }
                config.tool_allowlist = Some(allowed);
            }
        }
        validate_input(
            &input,
            &self
                .configured_model(&configuration.clone().unwrap_or_default())?
                .capabilities(),
        )?;
        let cwd = state.thread.cwd.clone();
        let dynamic_tools = if research {
            Vec::new()
        } else {
            state.thread.dynamic_tools.clone()
        };
        let turn_id = active.id.clone();
        let hooks = active.hooks.clone();
        let bindings = parent.bindings.read().await.clone();
        let host = if research {
            None
        } else {
            bindings.host.clone()
        };
        let goal_owner = state
            .thread
            .goals
            .goal
            .as_ref()
            .filter(|goal| goal.status == areal_protocol::goals::GoalStatus::Active)
            .map(|goal| areal_protocol::goals::GoalOwner {
                thread_id: parent.id.clone(),
                goal_id: goal.id.clone(),
            })
            .or_else(|| state.thread.goal_owner.clone());
        let parent_cancel = active.cancel.clone();
        let slots = state
            .active
            .as_mut()
            .unwrap()
            .preparing_children
            .get_or_insert_with(Default::default)
            .clone();
        slots.fetch_add(1, Ordering::Relaxed);
        let source = ChildPreparation {
            parent: parent.clone(),
            parent_cancel,
            turn_id,
            hooks,
            bindings,
            slots,
            session_id: state.thread.session_id.clone(),
            ephemeral: state.thread.ephemeral
                || goal_owner
                    .as_ref()
                    .is_some_and(|owner| crate::dispatch::is_dispatch_goal(&owner.goal_id)),
            model_owned: model_parent_turn.is_some(),
            research,
            goal_owner,
        };
        drop(state);
        let (child, turn) = self
            .create_inner(
                cwd,
                Some(source),
                Some((input, token)),
                dynamic_tools,
                host,
                configuration.map(|configuration| areal_protocol::desktop::DesktopState {
                    configuration,
                    execution_policy,
                    ..Default::default()
                }),
            )
            .await?;
        let turn = turn.expect("child creation includes its initial turn");
        Ok((child, turn))
    }

    pub async fn wait(&self, thread_id: &str) -> Result<Thread> {
        let cell = self.cell(thread_id).await?;
        let mut settled = cell.settled.subscribe();
        loop {
            settled
                .wait_for(|done| *done)
                .await
                .map_err(|_| Error::Closed)?;
            // 队列可能在通知与快照之间激活下一轮，不能把上一轮的结算通知用于新一轮。
            let thread = self.read(thread_id, true).await?;
            if !settled.has_changed().map_err(|_| Error::Closed)? {
                return Ok(thread);
            }
        }
    }
}
