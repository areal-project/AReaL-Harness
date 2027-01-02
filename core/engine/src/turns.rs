//! Turn 准入、追加输入、取消与终态结算。

use super::*;
use crate::desktop::SkillScope;

impl Cell {
    pub(super) fn ensure_unarchived(&self, state: &State) -> Result<()> {
        if self.archiving.load(Ordering::Acquire) {
            return Err(Error::Conflict);
        }
        if state.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            return Err(Error::Invalid(
                "THREAD_ARCHIVED: history is readable; archived sessions cannot accept mutations"
                    .into(),
            ));
        }
        Ok(())
    }
}

impl Engine {
    /// 保持生命周期门 → 会话的提交锁序，但绝不占着全局门排队等单个会话。
    pub(super) async fn turn_admission<'a, 'b>(
        &'a self,
        cell: &'b Cell,
    ) -> (tokio::sync::MutexGuard<'a, ()>, dormant::Guard<'b>) {
        // 目标和任务调度也会冻结工具表。等待时不占会话锁和生命周期门；失败由下游准入复核。
        if self.wait_for_deployment_mcp().await.is_err() {
            self.disable_execution();
        }
        loop {
            let state = cell.state.lock().await;
            if let Ok(gate) = self.desktop.lifecycle.gate.try_lock() {
                return (gate, state);
            }
            drop(state);
            let gate = self.desktop.lifecycle.gate.lock().await;
            if let Ok(state) = cell.state.try_lock() {
                return (gate, state);
            }
        }
    }

    pub async fn start(self: &Arc<Self>, thread_id: &str, input: Vec<Input>) -> Result<Turn> {
        let thread_id = thread_id.to_owned();
        self.mutate(move |engine| async move {
            let cell = engine.cell(&thread_id).await?;
            {
                let state = cell.state.lock().await;
                if state.thread.parent_thread_id.is_some()
                    || state.thread.source == "nativeTaskAgent"
                {
                    return Err(Error::Invalid(
                        "managed workers cannot accept independent turns".into(),
                    ));
                }
            }
            engine
                .start_inner(&thread_id, input, engine.shutdown.child_token())
                .await
        })
        .await
    }

    async fn start_inner(
        self: &Arc<Self>,
        thread_id: &str,
        input: Vec<Input>,
        cancel: CancellationToken,
    ) -> Result<Turn> {
        self.require_execution_configuration()?;
        self.admit_plugins().await?;
        let _admission = self.tasks.token();
        let cell = self.raw_cell(thread_id).await?;
        let (_gate, mut state) = self.turn_admission(&cell).await;
        cell.ensure_unarchived(&state)?;
        self.ensure_hook_session_open(&cell, &state.thread)?;
        if !self.accepting_work() || cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        if state.active.is_some() || state.compacting {
            return Err(Error::Conflict);
        }
        if state.thread.desktop.as_ref().is_some_and(|data| {
            data.queue
                .items
                .iter()
                .any(|item| matches!(item.status.as_str(), "pending" | "running"))
        }) {
            return Err(Error::Conflict);
        }
        if state.thread.is_read_only_side()
            && (input.len() != 1 || !matches!(&input[0], Input::Text { .. }))
        {
            return Err(Error::Invalid("SIDE_POLICY_VIOLATION".into()));
        }
        if state.thread.is_read_only_side()
            && let Some(areal_protocol::Conversation::Side { origin, .. }) =
                &state.thread.conversation
        {
            self.check_side_capacity(&origin.source_thread_id, Some(&state.thread.id))
                .await?;
        }
        if !state.thread.dynamic_tools.is_empty() && {
            let bindings = cell.bindings.read().await;
            !bindings.can_start_without_tool_host()
                && bindings.host.as_ref().is_none_or(|host| host.is_closed())
        } {
            return Err(Error::ToolHostUnavailable);
        }
        if state.poisoned {
            return Err(Error::Storage(
                "session requires restart after a write failure".into(),
            ));
        }
        if state.thread.turns.iter().flat_map(|turn| &turn.items).any(|item| matches!(item, Item::DynamicToolCall {execution,..} if outcome::tool_outcome_unknown(execution) && execution.inspection.is_none())) {
            return Err(Error::Invalid("an UNKNOWN tool result requires operator inspection and areal/tool/acknowledge before a new turn".into()));
        }
        if state.thread.desktop.as_ref().is_some_and(|d| {
            d.hook_runs
                .iter()
                .any(|r| r.outcome == "unknown" && r.inspection.is_none())
        }) {
            return Err(Error::Invalid(
                "UNKNOWN hook requires operator inspection; refusing replay".into(),
            ));
        }
        let scope = SkillScope::for_model(&*cell.bindings.read().await);
        let (candidate, turn) = self.prepare_turn_in_scope(&state.thread, input, scope)?;
        let admission = self.reserve_active_turn()?;
        self.persist(&candidate).await?;
        state.thread = candidate;
        self.activate(&cell, &mut state, &turn, cancel, admission);
        Ok(turn)
    }

    pub(super) fn prepare_turn(
        &self,
        thread: &Thread,
        input: Vec<Input>,
    ) -> Result<(Thread, Turn)> {
        self.prepare_turn_in_scope(thread, input, SkillScope::Model)
    }

    pub(super) fn prepare_turn_in_scope(
        &self,
        thread: &Thread,
        input: Vec<Input>,
        scope: SkillScope,
    ) -> Result<(Thread, Turn)> {
        let configuration = self.next_request_configuration(
            thread
                .desktop
                .as_ref()
                .map(|d| d.configuration.clone())
                .unwrap_or_default(),
        );
        self.check_configuration_plugin_profile(&configuration)?;
        self.prepare_turn_from_configuration(thread, input, None, configuration, scope)
    }

    /// Setup's Core-selected skill is the complete selection. Package text is not
    /// a user Composer attachment and must never be parsed for additional refs.
    pub(super) fn prepare_turn_from_configuration(
        &self,
        thread: &Thread,
        input: Vec<Input>,
        skill: Option<&areal_protocol::desktop::VersionRef>,
        mut configuration: areal_protocol::desktop::EffectiveConfig,
        scope: SkillScope,
    ) -> Result<(Thread, Turn)> {
        if let Some(skill) = skill {
            configuration.selected_skills = Some(vec![skill.clone()]);
        } else {
            self.select_plugin_attachments(
                &mut configuration,
                &input,
                !thread.is_read_only_side()
                    && thread.parent_thread_id.is_none()
                    && thread.source != "nativeTaskAgent",
                scope,
            )?;
        }
        self.check_selected_plugin_tools(thread, &configuration)?;
        let configuration = self.freeze_configuration(configuration);
        let model = self.configured_model(&configuration)?;
        self.validate_fork_model_compatibility(thread, model.as_ref())?;
        self.validate_thread_input(thread, &input, &model.capabilities())?;
        let mut candidate = thread.clone();
        if let Some(data) = &mut candidate.desktop {
            data.prompt_prediction = None;
            if data
                .configuration
                .profile
                .as_ref()
                .is_some_and(|profile| profile.id == "areal-discovered-skills")
            {
                data.configuration.profile = configuration.profile.clone();
            }
        }
        let text = input
            .iter()
            .map(Input::as_text)
            .find(|text| !text.trim().is_empty())
            .unwrap_or_else(|| match input[0].modality() {
                Modality::Image => "[Image]",
                Modality::Audio => "[Audio]",
                Modality::File => "[File]",
                Modality::Text => "",
            });
        if candidate.preview.is_empty() {
            candidate.preview = text.chars().take(120).collect();
        }
        let admitted_at_ms = crate::execution_trace::now_ms();
        let mut turn = Turn {
            process_receipts: Vec::new(),
            trace: areal_protocol::TurnTrace {
                started_at_ms: Some(admitted_at_ms),
                ..Default::default()
            },
            interruption: None,
            continued_from_turn_id: None,
            started_at: Some(now()),
            completed_at: None,
            duration_ms: None,
            goal: None,
            instruction_snapshot: None,
            instruction_attribution: None,
            generation: None,
            configuration: (thread.desktop.is_some()
                || configuration.default_model_revision.is_some())
            .then_some(configuration),
            id: id(),
            status: TurnStatus::InProgress,
            error: None,
            items: vec![Item::UserMessage {
                created_at: Some(crate::now()),
                created_at_ms: Some(admitted_at_ms),
                id: id(),
                content: input,
            }],
            usage: None,
        };
        self.prepare_goal_turn(&mut candidate, &mut turn)?;
        candidate.turns.push(turn.clone());
        candidate.updated_at = now();
        candidate.status = ThreadStatus::Active {
            active_flags: Vec::new(),
        };
        // 给最终输出预留空间；接受成功的输入和开始状态先落盘。
        if self.limits.max_history_bytes > 0
            && serde_json::to_vec(&candidate)
                .unwrap()
                .len()
                .saturating_add(
                    candidate
                        .history_archive
                        .as_ref()
                        .map_or(0, |a| usize::try_from(a.bytes).unwrap_or(usize::MAX)),
                )
                .saturating_add(self.limits.max_output_bytes.saturating_mul(6))
                .saturating_add(1024)
                > self.limits.max_history_bytes
        {
            return Err(Error::Exhausted(
                "insufficient session history space for another turn".into(),
            ));
        }
        Ok((candidate, turn))
    }

    pub(super) fn reserve_active_turn(&self) -> Result<OwnedSemaphorePermit> {
        if !self.accepting_work() {
            return Err(Error::Closed);
        }
        self.active_turns.clone().try_acquire_owned().map_err(|_| {
            Error::Exhausted("active Turn capacity reached; wait for a Turn to settle".into())
        })
    }

    pub(crate) fn activate(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        state: &mut State,
        turn: &Turn,
        cancel: CancellationToken,
        admission: OwnedSemaphorePermit,
    ) {
        self.activate_with_tool(cell, state, turn, cancel, admission, (None, None));
    }

    pub(super) fn activate_with_tool(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        state: &mut State,
        turn: &Turn,
        cancel: CancellationToken,
        admission: OwnedSemaphorePermit,
        direct_tool: (
            Option<model::ToolCall>,
            Option<serde_json::Map<String, Value>>,
        ),
    ) {
        let (direct_tool, tool_meta) = direct_tool;
        prompt_prediction::invalidate(state);
        self.spawn_goal_scheduler();
        self.start_task_scheduler();
        let (tx, rx) = mpsc::channel(self.limits.mailbox_capacity);
        let mut model = if direct_tool.is_some() {
            self.model.clone()
        } else {
            self.configured_model(&turn.configuration.clone().unwrap_or_default())
                .expect("configuration validated before admission")
        };
        if turn.goal.is_some() || state.thread.goal_owner.is_some() {
            if let Some(budget) = self.goals.budget(&state.thread) {
                if let Some(goal) = &state.thread.goals.goal {
                    budget.configure(goal.token_budget, true);
                    budget.begin();
                }
                if state.thread.source == "nativeTaskAgent" {
                    budget.begin();
                }
                model = budget.wrap(model);
                cell.goal_role
                    .store(if turn.goal.is_some() { 1 } else { 2 }, Ordering::Release);
            }
        } else {
            cell.goal_role.store(0, Ordering::Release);
        }
        cell.cancel_grace_ms.store(1000, Ordering::Release);
        let execution_started = std::time::Instant::now();
        let started_at_ms = crate::execution_trace::now_ms();
        let trace = &mut state.thread.turns.last_mut().unwrap().trace;
        trace.started_at_ms = Some(started_at_ms);
        trace.queue_duration_ms = Some(trace.queued_at_ms.map_or(0, |queued| {
            started_at_ms.saturating_sub(queued).max(0) as u64
        }));
        let had_managed_processes_at_start = state
            .thread
            .desktop
            .as_ref()
            .is_some_and(|d| !d.processes.is_empty());
        let had_conversation_refs_at_start =
            !state.thread.is_side() && Self::turn_has_conversation_references(turn);
        state.active = Some(Active {
            had_managed_processes_at_start,
            had_conversation_refs_at_start,
            tool_exposure: Default::default(),
            native_tool_exposure: Default::default(),
            observation_results: Default::default(),
            pending_skill_loads: Default::default(),
            context_usage: None,
            context_sequence: 0,
            generation: Default::default(),
            registry: cell.inherited_registry.clone().map(Ok).unwrap_or_else(|| {
                self.managed_registry(&state.thread, cell.research)
                    .map_err(|e| e.to_string())
            }),
            hooks: cell
                .hooks
                .inherited
                .get()
                .map(|hooks| self.admitted_plugin_hooks(&state.thread, hooks))
                .unwrap_or_else(|| self.frozen_plugin_hooks(&state.thread)),
            hook_user_input: true,
            hook_tasks: TaskTracker::new(),
            direct_tool,
            tool_meta,
            tool_calls: 0,
            waiting_for_model_capacity: false,
            started: execution_started,
            isolated_children: 0,
            preparing_children: None,
            workspace_exclusive: false,
            deferred_workspace_guard: None,
            workspace_lease_pinned: false,
            workspace_version: None,
            workspace_recheck: None,
            workspace_conflict_call: None,
            workspace_conflict_root_id: None,
            _admission: admission,
            id: turn.id.clone(),
            cancel: cancel.clone(),
            stop_request: None,
            admitted_stop: false,
            parent_cancel: None,
            steer: tx,
            children: Vec::new(),
            model_children: Vec::new(),
            open_items: HashSet::new(),
            sealed: false,
            final_answer_accepted: false,
            swarm_wait_armed: false,
            #[cfg(test)]
            model_admission_gate: None,
            scope: None,
            base_scope: None,
            navigation_scopes: BTreeMap::new(),
            model,
            tools: TaskTracker::new(),
            process_cursors: BTreeMap::new(),
            handles: tools::Handles::default(),
        });
        let pending =
            self.pending_trusted_plugins(cell, &state.thread, turn, state.active.as_ref().unwrap());
        cell.settled.send_replace(false);
        let thread_id = &state.thread.id;
        cell.emit("turn/started", json!({"threadId": thread_id, "turn": turn}));
        emit_item(cell, "item/started", thread_id, &turn.id, &turn.items[0]);
        emit_item(cell, "item/completed", thread_id, &turn.id, &turn.items[0]);
        let engine = self.clone();
        let run_cell = cell.clone();
        let session_id = state.thread.session_id.clone();
        let parent_thread_id = state.thread.parent_thread_id.clone().unwrap_or_default();
        let span = info_span!(
            target: trajectory::TARGET,
            "invoke_agent",
            otel.kind = "internal",
            otel.status_code = tracing::field::Empty,
            error.type = tracing::field::Empty,
            areal.turn.number = state.thread.turns.len() as u64 + state.thread.history_archive.as_ref().map_or(0, |a| a.completed_turns),
            otel.name = "invoke_agent",
            gen_ai.operation.name = "invoke_agent",
            gen_ai.conversation.id = %session_id,
            areal.thread.id = %thread_id,
            areal.parent_thread.id = %parent_thread_id,
            areal.turn.id = %turn.id,
            gen_ai.request.model = %state.active.as_ref().unwrap().model.name(),
            gen_ai.provider.name = %state.active.as_ref().unwrap().model.provider(),
            areal.turn.status = tracing::field::Empty,
        );
        self.tasks
            .spawn(async move { engine.run(run_cell, cancel, rx, pending).await }.instrument(span));
    }

    pub async fn steer(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        input: Vec<Input>,
    ) -> Result<()> {
        self.steer_with_item_id(thread_id, turn_id, input)
            .await
            .map(|_| ())
    }

    pub async fn steer_with_item_id(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        input: Vec<Input>,
    ) -> Result<String> {
        let thread_id = thread_id.to_owned();
        let turn_id = turn_id.to_owned();
        if self.read(&thread_id, false).await?.is_read_only_side() {
            return Err(Error::Invalid("SIDE_POLICY_VIOLATION".into()));
        }
        self.mutate(move |engine| async move {
            engine.steer_inner(&thread_id, &turn_id, input, false).await
        })
        .await
    }

    pub(crate) async fn steer_child_input(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        input: Vec<Input>,
    ) -> Result<bool> {
        let thread_id = thread_id.to_owned();
        let turn_id = turn_id.to_owned();
        let result = self
            .mutate(move |engine| async move {
                engine.steer_inner(&thread_id, &turn_id, input, true).await
            })
            .await;
        // 读取回执和持久化输入之间子任务可能已封闭；不启动新 Turn 或重放修订。
        // 只有目标生命周期冲突属于未送达回执，其余校验/存储/额度错误仍向上传播。
        match result {
            Ok(_) => Ok(true),
            Err(Error::Conflict) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn steer_inner(
        self: &Arc<Self>,
        thread_id: &str,
        turn_id: &str,
        input: Vec<Input>,
        settle_request: bool,
    ) -> Result<String> {
        let cell = self.cell(thread_id).await?;
        if !settle_request {
            let cancel = {
                let state = cell.state.lock().await;
                self.ensure_hook_session_open(&cell, &state.thread)?;
                // Validate admission without publishing user input; release the lock
                // while hooks run, then validate the still-current Turn again below.
                drop(self.prepare_steer(&state, turn_id, input.clone())?);
                state.active.as_ref().ok_or(Error::Conflict)?.cancel.clone()
            };
            self.plugin_hooks_user_input(&cell, &input, &cancel).await?;
        }
        let mut state = cell.state.lock().await;
        let (candidate, item, permit) = self.prepare_steer(&state, turn_id, input)?;
        self.persist(&candidate).await?;
        state.thread = candidate;
        emit_item(&cell, "item/started", thread_id, turn_id, &item);
        emit_item(&cell, "item/completed", thread_id, turn_id, &item);
        self.goal_emit(&cell, &state.thread);
        permit.send(settle_request);
        Ok(item.id().to_owned())
    }

    pub(crate) fn is_compacting(state: &State) -> bool {
        state.compacting
            || state.thread.turns.iter().any(|turn| {
                turn.trace.activities.iter().any(|activity| {
                    activity.kind == "compaction"
                        && activity.status == "running"
                        && activity.completed_at_ms.is_none()
                })
            })
    }

    pub(crate) fn is_thread_mutating_slash_command_input(input: &[Input]) -> bool {
        input
            .iter()
            .find_map(|part| match part {
                Input::Text { text, .. } => {
                    let trimmed = text.trim();
                    (!trimmed.is_empty()).then_some(trimmed)
                }
                _ => None,
            })
            .and_then(|text| text.strip_prefix('/'))
            .and_then(|rest| rest.split(|ch: char| ch.is_whitespace()).next())
            .is_some_and(|command| {
                command.eq_ignore_ascii_case("compact")
                    || command.eq_ignore_ascii_case("clear")
                    || command.eq_ignore_ascii_case("fork")
            })
    }

    // 通道容量、附件和历史上限在持有同一 Thread 锁时校验，供普通引导与队列转移共用。
    // 自动 preflight/摘要压缩在活动轮内进行，允许 engine.steer 注入用户纠偏；
    // 仅拒绝手动独占压缩（state.compacting）与会改写线程结构的斜杠命令。
    pub(crate) fn prepare_steer(
        &self,
        state: &State,
        turn_id: &str,
        input: Vec<Input>,
    ) -> Result<(Thread, Item, tokio::sync::mpsc::OwnedPermit<bool>)> {
        if state.compacting || Self::is_thread_mutating_slash_command_input(&input) {
            return Err(Error::Conflict);
        }
        let active = state
            .active
            .as_ref()
            .filter(|a| a.id == turn_id && !a.cancel.is_cancelled() && !a.sealed)
            .ok_or(Error::Conflict)?;
        self.validate_thread_input(&state.thread, &input, &active.model.capabilities())?;
        let permit = active
            .steer
            .clone()
            .try_reserve_owned()
            .map_err(|_| Error::Exhausted("steering mailbox is full".into()))?;
        let item = Item::UserMessage {
            created_at: Some(crate::now()),
            created_at_ms: Some(crate::execution_trace::now_ms()),
            id: id(),
            content: input,
        };
        let mut candidate = state.thread.clone();
        candidate.turns.last_mut().unwrap().items.push(item.clone());
        if let Some(goal) = &mut candidate.goals.goal {
            goal.report_turn_id = None;
            candidate.goals.revision += 1;
            candidate.goals.event_sequence += 1;
        }
        if self.limits.max_history_bytes > 0
            && serde_json::to_vec(&candidate)
                .unwrap()
                .len()
                .saturating_add(
                    candidate
                        .history_archive
                        .as_ref()
                        .map_or(0, |a| usize::try_from(a.bytes).unwrap_or(usize::MAX)),
                )
                .saturating_add(self.limits.max_output_bytes.saturating_mul(6))
                .saturating_add(1024)
                > self.limits.max_history_bytes
        {
            return Err(Error::Exhausted("session history limit reached".into()));
        }
        Ok((candidate, item, permit))
    }

    pub async fn interrupt(&self, thread_id: &str, turn_id: &str) -> Result<()> {
        self.interrupt_guarded(thread_id, turn_id, None).await
    }

    pub async fn interrupt_guarded(
        &self,
        thread_id: &str,
        turn_id: &str,
        admission_guard: Option<areal_protocol::desktop::TurnInterruptAdmissionGuard>,
    ) -> Result<()> {
        self.interrupt_with_request(
            thread_id,
            turn_id,
            admission_guard,
            outcome::StopRequest::Requested,
        )
        .await
    }

    pub(crate) async fn interrupt_managed(&self, thread_id: &str, turn_id: &str) -> Result<()> {
        self.interrupt_with_request(thread_id, turn_id, None, outcome::StopRequest::Managed)
            .await
    }

    async fn interrupt_with_request(
        &self,
        thread_id: &str,
        turn_id: &str,
        admission_guard: Option<areal_protocol::desktop::TurnInterruptAdmissionGuard>,
        request: outcome::StopRequest,
    ) -> Result<()> {
        let cell = self.cell(thread_id).await?;
        let mut state = cell.state.lock().await;
        // Thread → Tasks 锁持续到队列持久化和取消完成，防止所有权在校验后改变。
        let _ordinary = if let Some(guard) = admission_guard {
            if !guard.ordinary_session {
                return Err(Error::Invalid("ordinarySession must be true".into()));
            }
            if state
                .active
                .as_ref()
                .is_none_or(|active| active.id != turn_id)
            {
                return Err(Error::Conflict);
            }
            Some(self.ordinary_admission(&state.thread).await?)
        } else if state.active.is_none() {
            if !state
                .thread
                .turns
                .iter()
                .any(|t| t.id == turn_id && t.status != TurnStatus::InProgress)
            {
                return Err(Error::Conflict);
            }
            // 未带 guard 的公开停止可暂停空闲普通会话的队列，但不是历史 Turn 或新所有者的取消。
            if request != outcome::StopRequest::Requested
                || state.thread.goals.goal.as_ref().is_some_and(|g| {
                    g.status != areal_protocol::goals::GoalStatus::Completed
                        || g.settling
                        || g.active_turn_id.is_some()
                })
                || state.thread.is_side()
                || state.thread.desktop.as_ref().is_none_or(|d| {
                    d.queue.paused || !d.queue.items.iter().any(|item| item.status == "pending")
                })
            {
                return Ok(());
            }
            let (owner, guard) = self.ownership_and_lock(&state.thread, None).await;
            if owner != areal_protocol::desktop::ThreadOwnership::Ordinary {
                return Ok(());
            }
            Some(guard)
        } else {
            None
        };
        if let Some(active) = &state.active {
            if active.id != turn_id {
                return Err(Error::Conflict);
            }
            // Agent 受管停止会先封闭整棵子树的准入；sealed 本身不等于取消或自然完成。
            if active.final_answer_accepted || active.cancel.is_cancelled() {
                return Ok(());
            }
        }
        if state.active.is_some()
            && state
                .thread
                .turns
                .last()
                .and_then(|turn| turn.goal.as_ref())
                .zip(state.thread.goals.goal.as_ref())
                .is_some_and(|(owner, goal)| owner.goal_id == goal.id)
        {
            let mut candidate = state.thread.clone();
            let goal = candidate.goals.goal.as_mut().unwrap();
            if goal.status == areal_protocol::goals::GoalStatus::Active {
                goal.status = areal_protocol::goals::GoalStatus::Paused;
                goal.reason = Some(
                    if request == outcome::StopRequest::Requested {
                        "user"
                    } else {
                        "managedStop"
                    }
                    .into(),
                );
                goal.settling = state.active.is_some();
                goal.report_turn_id = None;
                candidate.goals.revision += 1;
                candidate.goals.event_sequence += 1;
                let queue = &mut candidate.desktop.get_or_insert_with(Default::default).queue;
                if !queue.paused
                    && desktop::set_queue_pause(queue, Some(format!("goal:{}", goal.id)))
                {
                    queue.revision += 1;
                }
                self.persist(&candidate).await?;
                state.thread = candidate;
                if let Some(budget) = self.goals.budget(&state.thread) {
                    budget.configure(
                        state
                            .thread
                            .goals
                            .goal
                            .as_ref()
                            .and_then(|g| g.token_budget),
                        false,
                    );
                }
                self.goal_emit(&cell, &state.thread);
            }
        } else if state.thread.desktop.is_some() {
            let mut candidate = state.thread.clone();
            if request == outcome::StopRequest::Requested
                && state
                    .active
                    .as_ref()
                    .is_some_and(|a| !a.sealed && !a.cancel.is_cancelled())
                && !state.thread.is_read_only_side()
                && state.thread.parent_thread_id.is_none()
                && state.thread.goal_owner.is_none()
                && state.thread.source != "nativeTaskAgent"
                && let Some(turn) = candidate.turns.iter_mut().find(|turn| turn.id == turn_id)
                && turn.interruption.is_none()
            {
                turn.interruption = Some(areal_protocol::TurnInterruption::UserPause);
            }
            let queue = &mut candidate.desktop.as_mut().unwrap().queue;
            if desktop::set_queue_pause(queue, Some("stopped".into())) {
                queue.revision += 1;
            }
            if let Err(error) = self.persist(&candidate).await {
                if let Some(active) = &mut state.active {
                    active.request_stop(outcome::StopRequest::PersistenceFailed);
                }
                return Err(error);
            }
            state.thread = candidate;
            cell.emit(
                "areal/queue/updated",
                json!({"threadId":thread_id,"queue":state.thread.desktop.as_ref().unwrap().queue}),
            );
        }
        if let Some(active) = &mut state.active {
            active.request_stop(request);
        }
        Ok(())
    }

    pub async fn acknowledge_tool(
        self: &Arc<Self>,
        thread_id: String,
        item_id: String,
        inspection: String,
    ) -> Result<()> {
        if inspection.trim().is_empty() || inspection.len() > 1024 {
            return Err(Error::Invalid(
                "inspection must contain 1..1024 bytes describing the checked outcome".into(),
            ));
        }
        self.mutate(move |engine| async move {
            let cell = engine.raw_cell(&thread_id).await?;
            let mut state = cell.state.lock().await;
            if state
                .thread
                .desktop
                .as_ref()
                .is_some_and(|data| data.archived)
                && !state.thread.is_executable_side()
            {
                return Err(Error::Invalid("THREAD_ARCHIVED".into()));
            }
            if state.active.is_some() || state.compacting {
                return Err(Error::Conflict);
            }
            let mut candidate = if state.thread.is_executable_side()
                && state
                    .thread
                    .desktop
                    .as_ref()
                    .is_some_and(|data| data.archived)
            {
                engine
                    .store
                    .read_thread(&thread_id)
                    .await
                    .map_err(|error| Error::Storage(error.to_string()))?
            } else {
                state.thread.clone()
            };
            let item = candidate
                .turns
                .iter_mut()
                .flat_map(|turn| &mut turn.items)
                .find(|item| item.id() == item_id)
                .ok_or(Error::NotFound)?;
            match item {
                Item::DynamicToolCall { execution, .. }
                    if execution.outcome == areal_protocol::ToolOutcome::Unknown
                        || execution
                            .hooks
                            .iter()
                            .any(|hook| hook.outcome == areal_protocol::ToolOutcome::Unknown)
                        || execution.plugin.as_ref().is_some_and(|plugin| {
                            plugin.operations.iter().any(|operation| {
                                operation.outcome == areal_protocol::ToolOutcome::Unknown
                            })
                        }) =>
                {
                    execution.inspection = Some(inspection)
                }
                _ => {
                    return Err(Error::Invalid(
                        "only UNKNOWN tools can be acknowledged".into(),
                    ));
                }
            }
            engine.persist(&candidate).await?;
            state.thread = candidate;
            cell.emit(
                "areal/thread/edited",
                json!({"threadId":cell.id,"thread":state.thread}),
            );
            engine.finish_side_close(&cell, &mut state).await?;
            Ok(())
        })
        .await
    }

    async fn run(
        self: Arc<Self>,
        cell: Arc<Cell>,
        cancel: CancellationToken,
        mut steer: mpsc::Receiver<bool>,
        pending: Vec<TrustedPlugin>,
    ) {
        let prompt_span = info_span!(target: trajectory::TARGET, "areal.user_prompt",
            gen_ai.input.messages = tracing::field::Empty,
            areal.capture.truncated = tracing::field::Empty);
        let input = {
            let state = cell.state.lock().await;
            trajectory::capture_prompt(
                &prompt_span,
                state
                    .thread
                    .turns
                    .last()
                    .map_or(&[], |turn| turn.items.as_slice()),
            )
        };
        input.record(&prompt_span, "gen_ai.input.messages");
        prompt_span.in_scope(|| {
            tracing::event!(target: trajectory::TARGET, tracing::Level::INFO, { "event.name" = "areal.user_prompt" });
        });
        drop(prompt_span);
        // 普通 Turn 没有组合时限；仅保留显式研究 worker 和 Goal 预算。
        let worker_deadline = self
            .extensions
            .agents
            .as_ref()
            .filter(|_| cell.research)
            .map(|a| tokio::time::Instant::now() + Duration::from_secs(a.worker_timeout_seconds));
        let side_deadline = cell.state.lock().await.thread.is_read_only_side().then(|| {
            tokio::time::Instant::now() + Duration::from_secs(self.limits.max_side_turn_seconds)
        });
        let goal_budget = {
            let state = cell.state.lock().await;
            if state.thread.goal_owner.is_some()
                || state.thread.turns.last().is_some_and(|t| t.goal.is_some())
            {
                self.goals.budget(&state.thread)
            } else {
                None
            }
        };
        let goal_expired = async {
            match &goal_budget {
                Some(budget) => budget.wait_deadline().await,
                None => std::future::pending::<()>().await,
            }
        };
        let worker_expired = async {
            match worker_deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let mut workspace_guard = None;
        let side_expired = async {
            match side_deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        let parent_cancel = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .parent_cancel
            .clone();
        let mut core_shutdown_observed = false;
        let mut parent_cancelled = false;
        let mut result = {
            let generation = std::panic::AssertUnwindSafe(async {
                self.wait_for_deployment_mcp().await?;
                if !pending.is_empty() {
                    let turn_id = cell.state.lock().await.active.as_ref().unwrap().id.clone();
                    self.prepare_turn_plugins(cell.clone(), turn_id, pending).await?;
                }
                anyhow::ensure!(!cancel.is_cancelled(), outcome::TurnCancelled);
                // 继承分析者的已冻结插件 hooks 可能在首个工具之前产生副作用，沿用整轮作者租约。
                let writer_hooks = {
                    let state = cell.state.lock().await;
                    state.thread.desktop.as_ref().is_some_and(|d| d.execution_policy.deferred_write || d.execution_policy.exclusive_write)
                        && state.active.as_ref().is_some_and(|active| !active.hooks.is_empty())
                };
                if writer_hooks {
                    let guard=tokio::select! {biased; _=cancel.cancelled()=>anyhow::bail!(outcome::TurnCancelled), guard=self.workspace_gate.clone().write_owned()=>guard};
                    self.ensure_workspace_processes_settled().await?;
                    cell.state.lock().await.active.as_mut().unwrap().workspace_exclusive=true;
                    cell.state.lock().await.active.as_mut().unwrap().workspace_lease_pinned=true;
                    workspace_guard=Some(guard);
                }
                let (registry, direct) = {
                    let state = cell.state.lock().await;
                    let active = state.active.as_ref().unwrap();
                    (active.registry.clone().map_err(anyhow::Error::msg)?, active.direct_tool.clone())
                };
                cell.bindings.write().await.registry = registry;
                self.plugin_hooks_before_turn(&cell,&cancel).await?;
                if let Some(call) = direct {
                    Box::pin(self.tool(&cell, &cancel, call, usize::MAX)).await.map(|_| ())
                } else {
                    // 将长轮次生成状态机移至堆上，避免 Linux debug 2 MiB 线程栈溢出。
                    // Admission has committed the user Turn. Fetch context outside both
                    // lifecycle and session locks, before its first model request.
                    let schedule_context=self.admitted_schedule_context(&cell,&cancel).await?;
                    Box::pin(self.generate(&cell, &cancel, &mut steer,schedule_context)).await
                }
            }).catch_unwind();
            tokio::pin!(generation);
            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    core_shutdown_observed = self.shutdown.is_cancelled();
                    parent_cancelled = parent_cancel.as_ref().is_some_and(CancellationToken::is_cancelled);
                    // 不能先丢弃 generate，否则内部流收尾永远无法执行。
                    // 收尾仍受原 Goal/worker 截止时间约束，过时工具不会执行。
                    let started = tokio::time::Instant::now();
                    let deadline = worker_deadline.into_iter().chain(side_deadline).chain(goal_budget.as_ref().and_then(|b| b.deadline())).min();
                    let mut end = deadline.unwrap_or(started + Duration::from_secs(60));
                    let settled = loop {
                        // 重复取消不得延长期限；force 升级最多在 50ms 后缩短收尾。
                        let grace = Duration::from_millis(cell.cancel_grace_ms.load(Ordering::Acquire) as u64);
                        end = end.min(started + grace);
                        if tokio::time::Instant::now() >= end { break None; }
                        tokio::select! {
                            result = &mut generation => break Some(result),
                            _ = tokio::time::sleep_until(end.min(tokio::time::Instant::now() + Duration::from_millis(50))) => {}
                        }
                    };
                    // 停止已被观察到；仍保留生成器在收尾时交付的权威错误。
                    match settled {
                        Some(Ok(Err(error))) if error.is::<outcome::TerminalFailure>()
                            || model::terminal_outcome(&error).is_some() => Err(error),
                        Some(Err(_)) => Err(outcome::turn_panic()),
                        _ => Err(outcome::TurnCancelled.into()),
                    }
                },
                _ = goal_expired => Err(crate::outcome::TerminalFailure::new(
                    "GOAL_TIME_BUDGET",
                    crate::outcome::outcome("AGENT_RUN_TIMEOUT", "agent", "core_execution_budget", json!({"goalDeadlineReached":true})),
                ).into()),
                _ = worker_expired => Err(crate::outcome::TerminalFailure::new(
                    "research worker deadline exceeded",
                    crate::outcome::outcome("AGENT_RUN_TIMEOUT", "agent", "core_execution_budget", json!({"goalDeadlineReached":false})),
                ).into()),
                _ = side_expired => Err(crate::outcome::TerminalFailure::new(
                    "Side Turn deadline exceeded",
                    crate::outcome::outcome("AGENT_RUN_TIMEOUT", "agent", "core_side_budget", json!({"sideDeadlineReached":true})),
                ).into()),
                result = &mut generation => {
                    let result = result.unwrap_or_else(|_| Err(outcome::turn_panic()));
                    if result.as_ref().is_err_and(|e| e.is::<outcome::TurnCancelled>()) {
                        core_shutdown_observed = self.shutdown.is_cancelled();
                        parent_cancelled = parent_cancel.as_ref().is_some_and(CancellationToken::is_cancelled);
                    }
                    result
                },
            };
            // 在清理及账本刷新之前释放生成 future，包括内部计量 guard。
            result
        };
        if cancel.is_cancelled() && cell.state.lock().await.thread.parent_thread_id.is_none() {
            let _ = self
                .plugin_hook_event(
                    &cell,
                    areal_plugins::hooks::HookEvent::Interrupt,
                    json!({}),
                    &CancellationToken::new(),
                )
                .await;
        }
        // 关闭子任务准入并传播取消，再等待子树；整个过程不持有父会话锁。
        let (children, tools, hook_tasks, finish_hooks) = {
            let mut state = cell.state.lock().await;
            // 本处取消 token 是为了收回子任务，不能据此覆盖已经观察到的生成结果。
            let child = state.thread.parent_thread_id.is_some();
            let active = state.active.as_mut().unwrap();
            active.sealed = true;
            let finish_hooks = child && result.is_ok() && !active.hook_tasks.is_empty();
            (
                active.children.clone(),
                active.tools.clone(),
                active.hook_tasks.clone(),
                finish_hooks,
            )
        };
        // 正常交付让原作者已接纳的 hook 自然收尾；外部中断仍通过原 Turn token 生效。
        // 准入已在同一状态锁内封闭，没有后续 hook 能插入 tracker。
        hook_tasks.close();
        if finish_hooks {
            hook_tasks.wait().await;
            if cancel.is_cancelled() {
                core_shutdown_observed = self.shutdown.is_cancelled();
                parent_cancelled = parent_cancel
                    .as_ref()
                    .is_some_and(CancellationToken::is_cancelled);
                result = Err(outcome::TurnCancelled.into());
            }
        }
        cancel.cancel();
        tools.close();
        tools.wait().await;
        hook_tasks.wait().await;
        let mut cleanup_failed = false;
        use outcome::SettlementIssue;
        let mut settlement_issues = outcome::SettlementIssues::default();
        let mut dependency_failed = false;
        let (active_id, unsettled_hooks) = {
            let mut state = cell.state.lock().await;
            let active_id = state.active.as_ref().unwrap().id.clone();
            if state.thread.parent_thread_id.is_some()
                && let Some(data) = &mut state.thread.desktop
            {
                for run in &mut data.hook_runs {
                    if run.turn_id.as_ref() == Some(&active_id) && run.outcome == "running" {
                        // 该 Turn 的 tracker 已排空，未写下终态的任务不能再按在途或成功处理。
                        run.outcome = "unknown".into();
                    }
                }
            }
            let unsettled = plugin_hooks::unresolved_turn_hook(&state.thread, &active_id);
            (active_id, unsettled)
        };
        if unsettled_hooks {
            settlement_issues.observe(SettlementIssue::HookUnknown);
            // 未决启动仍可能到达 Runtime；先撤销原作者的权威作用域，迟到请求不能换代执行。
            if self.retire_hook_task_scope(&cell, false).await.is_err() {
                cleanup_failed = true;
            }
        }
        if self.close_managed(&cell, Some(&active_id)).await.is_err() {
            cleanup_failed = true;
            settlement_issues.observe(SettlementIssue::ManagedProcess);
        }
        for service in [self.workgroups.get(), self.automatic_workgroups.get()]
            .into_iter()
            .flatten()
        {
            let owner = {
                let state = cell.state.lock().await;
                format!("{}/{}", state.thread.id, state.active.as_ref().unwrap().id)
            };
            match service.settle_owner(&owner, true).await {
                Ok(groups)
                    if groups
                        .iter()
                        .all(|g| g["record"]["cleanupConfirmed"] == true) =>
                {
                    dependency_failed |=
                        groups.iter().any(|g| g["record"]["status"] != "completed");
                }
                _ => {
                    cleanup_failed = true;
                    settlement_issues.observe(SettlementIssue::Workgroup);
                }
            }
        }
        let scope = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .scope
            .clone();
        if let (Some(runtime), Some(scope)) = (&self.runtime, scope)
            && runtime.client.close_scope(&scope).await.is_err()
        {
            cleanup_failed = true;
            settlement_issues.observe(SettlementIssue::Scope);
        }
        // 清理完成不等于观察到退出码。Runtime 尚存活时查询原句柄，随同 Turn
        // 持久化终态，避免 CLI 退出后调用方只能反复读取旧的 running 工具结果。
        let pending = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .handles
            .pending_processes();
        let mut process_receipts = Vec::with_capacity(pending.len());
        for (process_id, runtime_process_id, scope_id) in pending {
            let mut receipt = areal_protocol::ProcessReceipt {
                process_id,
                runtime_process_id,
                scope_id,
                state: areal_protocol::ProcessReceiptState::Unknown,
                exit_code: None,
                signal: None,
                stop_reason: None,
                cleanup_confirmed: false,
                error: None,
            };
            if let Some(runtime) = &self.runtime {
                match runtime.client.process(&receipt.runtime_process_id).await {
                    Ok(info)
                        if info.process_id == receipt.runtime_process_id
                            && info.scope_id == receipt.scope_id =>
                    {
                        receipt.exit_code = info.exit_code;
                        receipt.signal = info.signal;
                        receipt.stop_reason = info.stop_reason;
                        receipt.cleanup_confirmed = info.cleanup_confirmed;
                        if info.state == areal_runtime_protocol::ProcessState::Exited
                            && (receipt.exit_code.is_some() ^ receipt.signal.is_some())
                            && receipt.cleanup_confirmed
                        {
                            receipt.state = areal_protocol::ProcessReceiptState::Exited;
                        } else {
                            receipt.error =
                                Some(info.failure_reason.or(info.cleanup_error).unwrap_or_else(
                                    || "Runtime did not confirm a terminal process outcome".into(),
                                ));
                        }
                    }
                    Ok(_) => receipt.error = Some("Runtime process identity differs".into()),
                    Err(error) => receipt.error = Some(error.to_string()),
                }
            } else {
                receipt.error = Some("Original Runtime is unavailable".into());
            }
            // UNKNOWN 阻止成功或普通取消结算，但不能覆盖已经确定的模型、预算或清理错误。
            if matches!(receipt.state, areal_protocol::ProcessReceiptState::Unknown) {
                settlement_issues.observe(SettlementIssue::ProcessUnknown);
            }
            process_receipts.push(receipt);
        }
        for child in children {
            match self.wait(&child).await {
                Ok(thread) if !matches!(thread.status, ThreadStatus::SystemError) => {
                    dependency_failed |= thread
                        .turns
                        .last()
                        .is_none_or(|t| t.status != TurnStatus::Completed);
                }
                _ => {
                    cleanup_failed = true;
                    settlement_issues.observe(SettlementIssue::Child);
                }
            }
        }
        let budget = {
            let state = cell.state.lock().await;
            if state.thread.turns.last().is_some_and(|t| t.goal.is_some())
                || state.thread.source == "nativeTaskAgent"
            {
                self.goals.budget(&state.thread)
            } else {
                None
            }
        };
        if let Some(budget) = &budget {
            budget.end();
            if budget.flush().await.is_err() {
                cleanup_failed = true;
                settlement_issues.observe(SettlementIssue::GoalLedger);
            }
        }
        let mut state = cell.state.lock().await;
        if dependency_failed
            && state.thread.goals.goal.as_ref().is_some_and(|g| {
                g.report_turn_id.as_deref() == Some(active_id.as_str())
                    && g.report.as_ref().is_some_and(|r| {
                        r.status == areal_protocol::goals::GoalReportStatus::Complete
                    })
            })
        {
            settlement_issues.observe(SettlementIssue::GoalDependency);
        }
        if let Some(desktop) = &mut state.thread.desktop {
            for run in desktop.hook_runs.iter_mut().filter(|r| {
                r.turn_id.as_deref() == Some(active_id.as_str()) && r.inspection.is_none()
            }) {
                // 同步 hook 已 join；会话异步 hook 可以在本轮之后交付，但已确认的 UNKNOWN 仍属原轮。
                if run.outcome == "running" && !run.asynchronous {
                    run.outcome = "unknown".into();
                }
                if run.outcome == "unknown" {
                    settlement_issues.observe(SettlementIssue::HookUnknown);
                }
            }
        }
        state.poisoned |= cleanup_failed;
        let thread_id = state.thread.id.clone();
        let open_items = std::mem::take(&mut state.active.as_mut().unwrap().open_items);
        let elapsed_ms = state
            .active
            .as_ref()
            .unwrap()
            .started
            .elapsed()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        let generation = state
            .active
            .as_ref()
            .unwrap()
            .generation
            .lock()
            .unwrap()
            .clone();
        let active = state.active.as_ref().unwrap();
        // 生成和子 Hook 收尾都可能观察到停止；两者都不能撤销已接受的回答。
        // 未知工具、Hook 或清理失败仍由下面的结算检查裁定。
        if active.final_answer_accepted
            && result
                .as_ref()
                .is_err_and(|e| e.is::<outcome::TurnCancelled>())
        {
            result = Ok(());
        }
        let stop_request = active.stop_request;
        let admitted_stop =
            (active.admitted_stop || stop_request.is_some()).then_some(active.admitted_stop);
        let turn = state.thread.turns.last_mut().unwrap();
        turn.process_receipts = process_receipts;
        if generation.measured_requests + generation.unmeasured_requests > 0 {
            turn.generation = Some(generation);
        }
        for activity in &mut turn.trace.activities {
            if activity.status == "running" {
                activity.status = "unknown".into();
            }
        }
        let turn_completed_ms =
            crate::execution_trace::now_ms().max(turn.trace.started_at_ms.unwrap_or(i64::MIN));
        turn.completed_at = Some(now());
        turn.trace.completed_at_ms = Some(turn_completed_ms);
        turn.duration_ms = Some(elapsed_ms);
        for item in &mut turn.items {
            if let Item::DynamicToolCall {
                execution,
                status,
                success,
                content_items,
                ..
            } = item
            {
                for hook in &mut execution.hooks {
                    if hook.outcome == areal_protocol::ToolOutcome::Running {
                        hook.outcome = areal_protocol::ToolOutcome::Unknown;
                    }
                }
                if let Some(plugin) = &mut execution.plugin {
                    for op in &mut plugin.operations {
                        if op.outcome == areal_protocol::ToolOutcome::Running {
                            op.outcome = areal_protocol::ToolOutcome::Unknown;
                        }
                    }
                }
                if execution.outcome == areal_protocol::ToolOutcome::Running {
                    execution.outcome = areal_protocol::ToolOutcome::Unknown;
                    *status = areal_protocol::ToolStatus::Failed;
                    *success = Some(false);
                    *content_items = Some(vec![
                        json!({"type":"inputText","text":"UNKNOWN: result was not durably confirmed; inspect before retrying"}),
                    ]);
                }
                if outcome::tool_outcome_unknown(execution) {
                    settlement_issues.observe(SettlementIssue::ToolUnknown);
                }
            }
        }
        // Core 已观察到停机中断时，Turn 的中断原因与各工具的未决结算分别保留。
        if !(core_shutdown_observed
            && result
                .as_ref()
                .is_err_and(|e| e.is::<outcome::TurnCancelled>()))
        {
            settlement_issues.apply(&mut result);
        }
        match result {
            Ok(()) => turn.status = TurnStatus::Completed,
            Err(error) if error.is::<outcome::TurnCancelled>() => {
                turn.status = TurnStatus::Interrupted;
                turn.error = Some(outcome::interruption(
                    stop_request,
                    core_shutdown_observed,
                    parent_cancelled,
                ));
            }
            Err(error) => {
                turn.status = TurnStatus::Failed;
                turn.error = Some(crate::outcome::turn_error(&error));
            }
        }
        // stopRequested 是已知准入事实，不替代模型、工具或清理的主终态。
        settlement_issues.attach(turn.error.as_mut());
        outcome::attach_admitted_stop(turn.error.as_mut(), admitted_stop);
        // 中断时仍提交已送达的文本前缀，不重放模型请求。
        for item in turn
            .items
            .iter_mut()
            .filter(|i| open_items.contains(i.id()))
        {
            match item {
                Item::AgentMessage {
                    text,
                    created_at_ms,
                    completed_at_ms,
                    ..
                } => {
                    if created_at_ms.is_some() || !text.is_empty() {
                        let base = completed_at_ms.unwrap_or(turn_completed_ms);
                        *completed_at_ms = Some(base.max(created_at_ms.unwrap_or(base)));
                    }
                }
                Item::Reasoning {
                    created_at_ms,
                    completed_at_ms,
                    ..
                } => {
                    let base = completed_at_ms.unwrap_or(turn_completed_ms);
                    *completed_at_ms = Some(base.max(created_at_ms.unwrap_or(base)));
                }
                _ => {}
            }
        }
        for item in turn.items.iter().filter(|i| open_items.contains(i.id())) {
            emit_item(&cell, "item/completed", &thread_id, &turn.id, item);
        }
        let final_turn = state.thread.turns.last().unwrap().clone();
        if let Some(data) = &mut state.thread.desktop {
            if let Some(item) = data.queue.items.iter_mut().find(|item| {
                item.status == "running" && item.turn_id.as_deref() == Some(&final_turn.id)
            }) {
                item.status = match final_turn.status {
                    TurnStatus::Completed => "completed",
                    TurnStatus::Interrupted => "cancelled",
                    _ => "failed",
                }
                .into();
                data.queue.revision += 1;
            }
            if final_turn.status != TurnStatus::Completed
                && !data.queue.paused
                && final_turn.goal.is_none()
                && desktop::set_queue_pause(
                    &mut data.queue,
                    Some("turn did not complete successfully".into()),
                )
            {
                data.queue.revision += 1;
            }
        }
        let (input, agents) = self.task_wait_state(&state.thread).await;
        if let Some(goal) = &mut state.thread.goals.goal {
            goal.waiting_for_input = input;
            goal.waiting_for_agents = agents;
        }
        self.settle_goal(&mut state.thread);
        state.thread.updated_at = now();
        state.thread.status = if state.poisoned {
            ThreadStatus::SystemError
        } else {
            ThreadStatus::Idle
        };
        if self.persist(&state.thread).await.is_err() {
            state.poisoned = true;
            state.thread.status = ThreadStatus::SystemError;
            if let Some(goal) = &mut state.thread.goals.goal {
                goal.status = areal_protocol::goals::GoalStatus::Failed;
                goal.reason = Some("storageFailure".into());
            }
            let turn = state.thread.turns.last_mut().unwrap();
            let prior_outcome = turn
                .error
                .as_ref()
                .and_then(|error| error.outcome.as_ref())
                .map(|o| json!({"code":o.code, "source":o.source}));
            turn.status = TurnStatus::Failed;
            turn.error = Some(crate::outcome::infrastructure(
                "Core could not persist the terminal turn",
                "core_store",
                "persist_failed",
            ));
            settlement_issues.attach(turn.error.as_mut());
            outcome::attach_admitted_stop(turn.error.as_mut(), admitted_stop);
            if let Some(prior) = prior_outcome {
                turn.error
                    .as_mut()
                    .unwrap()
                    .outcome
                    .as_mut()
                    .unwrap()
                    .details
                    .as_mut()
                    .unwrap()["priorOutcome"] = prior;
            }
        }
        // 副作用与清理均已结束；必须先释放写租约，再发布资源已结算的观察结果。
        let lease = workspace_guard.or_else(|| {
            state
                .active
                .as_mut()
                .unwrap()
                .deferred_workspace_guard
                .take()
        });
        if unsettled_hooks {
            state.quarantined_hook_workspace = lease.map(|guard| (active_id.clone(), guard));
        } else {
            drop(lease);
        }
        // 轨迹发送仅观察最终结算，不参与请求成败；时间来自执行记录而非上传时钟。
        if let Some(turn) = state.thread.turns.last() {
            let status = match turn.status {
                TurnStatus::Completed => "completed",
                TurnStatus::Interrupted => "interrupted",
                TurnStatus::Failed => "failed",
                TurnStatus::InProgress => "in_progress",
            };
            // 以持久化尝试后的最终状态记账，避免存储失败却先输出成功或中断。
            let cause = turn.error.as_ref().and_then(|error| error.outcome.as_ref());
            let details = cause.and_then(|outcome| outcome.details.as_ref());
            let reason = details.and_then(|d| areal_protocol::diagnostic_turn_reason(&d["reason"]));
            let shutdown = details.and_then(|d| d["coreShutdownObserved"].as_bool());
            let stop_requested = details.and_then(|d| d["stopRequested"].as_bool());
            let issues = details
                .and_then(|d| d["settlementIssues"].as_array())
                .map(|issues| {
                    issues
                        .iter()
                        .filter_map(areal_protocol::diagnostic_turn_reason)
                        .collect::<Vec<_>>()
                        .join(",")
                })
                .filter(|labels| !labels.is_empty());
            let interruption = turn.interruption.as_ref().map(|value| match value {
                areal_protocol::TurnInterruption::UserPause => "userPause",
                areal_protocol::TurnInterruption::CoreRecovery => "coreRecovery",
            });
            tracing::Span::current().record("areal.turn.status", status);
            if turn.status == TurnStatus::Failed {
                tracing::Span::current().record("otel.status_code", "ERROR");
                tracing::Span::current()
                    .record("error.type", cause.map_or(status, |c| c.code.as_str()));
            }
            tracing::info!(
                areal.thread.id = %thread_id, areal.turn.id = %turn.id,
                areal.turn.status = status, outcome_code = cause.map(|c| c.code.as_str()),
                outcome_class = cause.map(|c| c.class.as_str()), outcome_source = cause.map(|c| c.source.as_str()),
                outcome_reason = reason, core_shutdown_observed = shutdown, stop_requested,
                settlement_issues = issues.as_deref(),
                "agent turn settled"
            );
            tracing::event!(target: trajectory::TARGET, tracing::Level::INFO, {
                "event.name" = "areal.turn.completed",
                areal.turn.status = status,
                areal.turn.outcome.code = cause.map(|c| c.code.as_str()),
                areal.turn.outcome.class = cause.map(|c| c.class.as_str()),
                areal.turn.outcome.source = cause.map(|c| c.source.as_str()),
                areal.turn.outcome.reason = reason,
                areal.turn.interruption = interruption,
                areal.turn.core_shutdown_observed = shutdown,
                areal.turn.stop_requested = stop_requested,
                areal.turn.settlement_issues = issues.as_deref(),
                areal.turn.started_at_ms = turn
                    .trace
                    .started_at_ms
                    .or_else(|| turn.started_at.map(|t| t.saturating_mul(1000))),
                areal.turn.completed_at_ms = turn
                    .trace
                    .completed_at_ms
                    .or_else(|| turn.completed_at.map(|t| t.saturating_mul(1000))),
                areal.duration_ms = turn.duration_ms,
                gen_ai.usage.input_tokens = turn.usage.as_ref().map(|u|u.input_tokens),
                gen_ai.usage.output_tokens = turn.usage.as_ref().map(|u|u.output_tokens),
            });
        }
        let active = state.active.take().unwrap();
        let name_model = active.model.clone();
        prompt_prediction::capture(
            &mut state,
            active.model.clone(),
            self.shutdown.child_token(),
        );
        let name_turn = state
            .thread
            .turns
            .last()
            .filter(|turn| turn.status == TurnStatus::Completed && !state.poisoned)
            .cloned();
        if state.poisoned {
            state.quarantined_admission = Some(active._admission);
        } else {
            drop(active);
        }
        if let Some(data) = &state.thread.desktop {
            cell.emit(
                "areal/queue/updated",
                json!({"threadId":thread_id,"queue":data.queue}),
            );
        }
        cell.emit(
            "turn/completed",
            json!({"threadId": thread_id, "turn": state.thread.turns.last()}),
        );
        if let Some(turn) = &name_turn {
            self.task_modes
                .directory
                .publish_turn_completion(&state.thread, turn);
        }
        self.goal_emit(&cell, &state.thread);
        cell.settled.send_replace(true);
        drop(state);
        // 队列推进仍调用同一 Turn 准入与 activate，先持久化唯一的 item→Turn 关联。
        self.goals.request(&cell.id);
        self.goals.wake();
        self.wake_tasks();
        if let Some(turn) = name_turn {
            self.schedule_session_name(cell.clone(), turn, name_model);
        }
    }
}
