use super::*;
mod submit_config;

impl Engine {
    // 已封口的轮次可能仍在清理，失败结算也可能暂停旧队列。释放两把锁等它结算，
    // 再以最新状态决策，避免把新提交误当成停止前的积压项。
    async fn follow_up_admission<'a, 'b>(
        &'a self,
        cell: &'b Cell,
    ) -> (tokio::sync::MutexGuard<'a, ()>, dormant::Guard<'b>) {
        loop {
            let (gate, state) = self.turn_admission(cell).await;
            if !self.accepting_work()
                || !state
                    .active
                    .as_ref()
                    .is_some_and(|a| a.sealed || a.cancel.is_cancelled())
            {
                return (gate, state);
            }
            let mut settled = cell.settled.subscribe();
            drop(state);
            drop(gate);
            let _ = settled.changed().await;
        }
    }

    pub async fn submit_turn(
        self: &Arc<Self>,
        identity: String,
        request: TurnSubmit,
    ) -> Result<Value> {
        self.submit_turn_with_config(
            identity,
            TurnSubmitParams {
                submission: request,
                model: None,
                parameters: None,
                options: None,
            },
        )
        .await
    }

    pub async fn submit_turn_with_config(
        self: &Arc<Self>,
        identity: String,
        params: TurnSubmitParams,
    ) -> Result<Value> {
        let hash = digest(&params)?;
        let TurnSubmitParams {
            submission: request,
            model,
            parameters,
            options,
        } = params;
        let with_config = model.is_some() || parameters.is_some() || options.is_some();
        {
            let cell = self.cell(&request.thread_id).await?;
            let state = cell.state.lock().await;
            if let Some(result) = receipt(
                &desktop(&state.thread),
                &identity,
                &request.request_id,
                "areal/turn/submit",
                &hash,
            )? {
                return Ok(result);
            }
        }
        self.require_execution_configuration()?;
        self.admit_plugins().await?;
        self.mutate(move |engine| async move {
            let cell = engine.raw_cell(&request.thread_id).await?;
            let message = matches!(request.intent, TurnSubmitIntent::Message { .. });
            let (_gate, mut state, _catalog) = loop {
                let (gate, state) = if message {
                    engine.follow_up_admission(&cell).await
                } else {
                    engine.turn_admission(&cell).await
                };
                if !with_config { break (gate, state, None); }
                // 目录写者可能正在等待会话锁，不能持锁反向等待目录。
                if let Ok(catalog) = engine.desktop.catalog_write.try_lock() {
                    break (gate, state, Some(catalog));
                }
                drop(state);
                drop(gate);
                drop(engine.desktop.catalog_write.lock().await);
            };
            cell.ensure_unarchived(&state)?;
            let method = "areal/turn/submit";
            let mut data = desktop(&state.thread);
            if let Some(result) = receipt(&data, &identity, &request.request_id, method, &hash)? {
                return Ok(result);
            }
            if !engine.accepting_work() { return Err(Error::Closed); }
            let _ordinary = engine.ordinary_admission(&state.thread).await?;
            if state.thread.is_read_only_side() || (!message && state.thread.goals.goal.is_some())
                || state.thread.goal_owner.is_some()
                || state.poisoned || (!message && state.compacting) || data.archived
                || data.configuration.revision != request.expected_config_revision
                || state.active.as_ref().is_some_and(|active| active.cancel.is_cancelled() || active.sealed)
            { return Err(Error::Conflict); }
            if data.configuration.profile.as_ref().is_some_and(|profile| profile.workflow.is_some())
                || data.configuration.options.append_instructions.starts_with("AREAL_TASK_DRAFT_V1\n")
            { return Err(invalid("UNSUPPORTED_PROFILE: ordinary submit requires an ordinary conversation profile")); }
            engine.check_turn_available(&cell, &state).await?;
            if state.thread.is_side() && !matches!(&request.intent, TurnSubmitIntent::Message { .. }) {
                return Err(invalid("SIDE_POLICY_VIOLATION"));
            }
            let configured = if with_config {
                if !message { return Err(invalid("configuration changes require message intent")); }
                let config = engine.prepare_submit_config(&data.configuration, model, parameters, options)?;
                let mut source = state.thread.clone();
                engine.record_model_change(&mut source, &config);
                let staged = source.desktop.get_or_insert_with(Default::default);
                staged.configuration = config;
                staged.prompt_prediction = None;
                data = staged.clone();
                Some(source)
            } else { None };
            let command = match &request.intent {
                TurnSubmitIntent::Message { command, .. } | TurnSubmitIntent::Edit { command, .. } => command.clone(),
                TurnSubmitIntent::Continue { .. } => None,
            };
            let pending = data.queue.items.iter().any(|item| item.status == "pending");
            let mut edit_source = None;
            let (input, continued_from) = match request.intent {
                TurnSubmitIntent::Message { input, command } => (engine.expand_plugin_command(input, command.as_ref()).await?, None),
                TurnSubmitIntent::Edit { expected_turn_id, item_id, input, command } => {
                    if state.active.is_some()
                        || data.queue.items.iter().any(|item| matches!(item.status.as_str(), "pending" | "running"))
                        || state.thread.turns.last().is_none_or(|turn| turn.id != expected_turn_id)
                    { return Err(Error::Conflict); }
                    // Rebuild from authoritative history, including compacted input.
                    // Discard summaries as they may contain the replaced response.
                    let mut source = engine.store.hydrate(state.thread.clone()).await
                        .map_err(|error| Error::Storage(error.to_string()))?;
                    let (turn_index, item_index) = source.turns.iter().enumerate().rev()
                        .filter(|(_, turn)| turn.continued_from_turn_id.is_none() && turn.goal.is_none())
                        .find_map(|(at, turn)| turn.items.iter().rposition(|item| matches!(item, Item::UserMessage { .. })).map(|index| (at, index)))
                        .ok_or(Error::Conflict)?;
                    if source.turns[turn_index].items[item_index].id() != item_id {
                        return Err(Error::Conflict);
                    }
                    source.turns.truncate(turn_index + 1);
                    source.turns[turn_index].items.truncate(item_index);
                    if item_index == 0 { source.turns.pop(); }
                    source.context_checkpoint = None;
                    if source.turns.is_empty() { source.preview.clear(); }
                    edit_source = Some(source);
                    (engine.expand_plugin_command(input, command.as_ref()).await?, None)
                }
                TurnSubmitIntent::Continue { expected_turn_id } => {
                    if state.active.is_some() { return Err(Error::Conflict); }
                    let turn = state.thread.turns.last().ok_or(Error::Conflict)?;
                    let recovery = turn.error.as_ref().and_then(|error| error.outcome.as_ref())
                        .is_some_and(|outcome| outcome.source == "core_recovery" && outcome.code == "HARNESS_INTERNAL_ERROR"
                            && outcome.details.as_ref().and_then(|details| details.get("reason")).and_then(Value::as_str) == Some("unknown_tool_outcome"));
                    if turn.id != expected_turn_id || !(turn.status == TurnStatus::Interrupted
                        || turn.status == TurnStatus::Failed && (turn.interruption.is_some() || recovery))
                    { return Err(Error::Conflict); }
                    (vec![Input::text("Continue the unfinished work in this conversation using the recorded history and the current workspace. Check the current state before acting. Do not replay operations whose outcomes are unknown.")], Some(expected_turn_id))
                }
            };
            let scope = SkillScope::for_model(&*cell.bindings.read().await);
            let queued = pending || state.active.is_some() || state.compacting;
            let mut result;
            let mut accepted_configuration = None;
            let mut candidate;
            let mut activation = None;
            if queued {
                let queue_item = if continued_from.is_none() {
                    if data.queue.items.len() >= 128 { return Err(Error::Exhausted("queue history capacity reached".into())); }
                    let mut configuration = engine.next_request_configuration(data.configuration.clone());
                    engine.check_configuration_plugin_profile(&configuration)?;
                    engine.select_plugin_attachments(&mut configuration, &input, true, scope)?;
                    let configuration = engine.freeze_configuration(configuration);
                    let model = engine.configured_model(&configuration)?;
                    if let Some(source) = &configured {
                        engine.check_selected_plugin_tools(source, &configuration)?;
                        engine.validate_fork_model_compatibility(source, model.as_ref())?;
                    }
                    engine.validate_thread_input(&state.thread, &input, &model.capabilities())?;
                    accepted_configuration = Some(configuration.clone());
                    let item = QueueItem {queued_at_ms:Some(crate::execution_trace::now_ms()), id: id(), input, configuration, submitted_by: identity.clone(), status: "pending".into(), turn_id: None };
                    let item_id = item.id.clone();
                    data.queue.items.push(item);
                    Some(item_id)
                } else { None };
                set_queue_pause(&mut data.queue, None);
                data.queue.revision += 1;
                result = json!({"queueRevision": data.queue.revision, "configRevision": data.configuration.revision,
                    "queueItemId": queue_item});
                candidate = configured.unwrap_or_else(|| state.thread.clone());
                candidate.desktop = Some(data);
            } else {
                let (mut prepared, mut turn) = engine.prepare_turn_in_scope(edit_source.as_ref().or(configured.as_ref()).unwrap_or(&state.thread), input, scope)?;
                turn.continued_from_turn_id = continued_from;
                *prepared.turns.last_mut().unwrap() = turn.clone();
                let queue = &mut prepared.desktop.get_or_insert_with(Default::default).queue;
                if set_queue_pause(queue, None) {
                    queue.revision += 1;
                }
                let permit = engine.reserve_active_turn()?;
                accepted_configuration = turn.configuration.clone();
                result = json!({"turn": turn});
                if with_config {
                    result["turnId"] = json!(turn.id);
                    result["configRevision"] = json!(data.configuration.revision);
                }
                candidate = prepared;
                activation = Some((turn, permit));
            }
            let mut model_changed = false;
            if let Some(configuration) = accepted_configuration {
                model_changed = engine.remember_accepted_model(&mut candidate, &configuration)?;
                result["lastAcceptedModel"] = json!(candidate.desktop.as_ref().unwrap().last_accepted_model);
            }
            if let Some(command) = command { result["command"] = json!(command); }
            remember(candidate.desktop.as_mut().unwrap(), &identity, &request.request_id, method, hash, result.clone());
            engine.persist(&candidate).await?;
            state.thread = candidate;
            if with_config {
                crate::prompt_prediction::invalidate(&mut state);
                let data = state.thread.desktop.as_ref().unwrap();
                cell.emit("areal/thread/configured", json!({"threadId": request.thread_id, "configuration": data.configuration, "modelChanges": data.model_changes}));
            }
            if model_changed { engine.emit_model_catalog_changed(); }
            if edit_source.is_some() {
                // A deletion is explicit, unlike partial turn/completed events.
                cell.emit("areal/thread/edited", json!({"threadId": request.thread_id, "thread": state.thread}));
            }
            cell.emit("areal/queue/updated", json!({"threadId": request.thread_id, "queue": state.thread.desktop.as_ref().unwrap().queue}));
            if let Some((turn, permit)) = activation {
                engine.activate(&cell, &mut state, &turn, engine.shutdown.child_token(), permit);
            } else {
                drop(state);
                engine.spawn_goal_scheduler();
                engine.goals.request(&cell.id);
            }
            Ok(result)
        }).await
    }
    pub async fn start_durable(
        self: &Arc<Self>,
        identity: String,
        request: TurnStart,
        enqueue: bool,
    ) -> Result<Value> {
        self.start_durable_inner(identity, request, enqueue, None)
            .await
    }
    pub(super) async fn start_durable_with_skill(
        self: &Arc<Self>,
        identity: String,
        request: TurnStart,
        skill: VersionRef,
    ) -> Result<Value> {
        self.start_durable_inner(identity, request, false, Some(skill))
            .await
    }
    async fn start_durable_inner(
        self: &Arc<Self>,
        identity: String,
        request: TurnStart,
        enqueue: bool,
        skill: Option<VersionRef>,
    ) -> Result<Value> {
        self.require_execution_configuration()?;
        self.admit_plugins().await?;
        self.mutate(move |engine| async move {
            if !engine.accepting_work() { return Err(Error::Closed); }
            let cell = engine.raw_cell(&request.thread_id).await?;
            let (_gate, mut state) = if enqueue && request.admission_guard.is_none() {
                engine.follow_up_admission(&cell).await
            } else {
                engine.turn_admission(&cell).await
            };
            if !engine.accepting_work() { return Err(Error::Closed); }
            cell.ensure_unarchived(&state)?;
            engine.ensure_hook_session_open(&cell,&state.thread)?;
            if state.thread.is_read_only_side() && (enqueue || request.interaction_mode.is_some() || request.input.len() != 1 || !matches!(&request.input[0], Input::Text { .. })) {
                return Err(invalid("SIDE_POLICY_VIOLATION"));
            }
            let method = if enqueue {"areal/turn/enqueue"} else {"areal/turn/start"};
            let hash = digest(&request)?;
            let mut data = desktop(&state.thread);
            if let Some(result) = receipt(&data,&identity,&request.request_id,method,&hash)? { return Ok(result); }
            if !enqueue && data.queue.items.iter().any(|item| matches!(item.status.as_str(), "pending" | "running")) { return Err(Error::Conflict); }
            if state.poisoned || state.thread.parent_thread_id.is_some() || state.thread.source == "nativeTaskAgent" { return Err(Error::Conflict); }
            if request.expected_config_revision.is_some_and(|revision| revision != data.configuration.revision) { return Err(Error::Conflict); }
            // 锁顺序为 lifecycle → Thread → Tasks；持久化和激活完成前保留 Task 预留锁。
            let _ordinary = if let Some(guard) = &request.admission_guard {
                if !guard.ordinary_session { return Err(invalid("ordinary admission requires ordinarySession=true")); }
                if enqueue {
                    let expected = guard.expected_turn_id.as_deref().filter(|id| !id.is_empty()).ok_or_else(|| invalid("ordinary enqueue requires expectedTurnId"))?;
                    if state.active.as_ref().is_none_or(|active| active.id != expected) { return Err(Error::Conflict); }
                }
                if guard.config_revision != data.configuration.revision || data.archived
                { return Err(Error::Conflict); }
                if data.configuration.profile.as_ref().is_some_and(|profile| profile.workflow.is_some()) {
                    return Err(invalid("UNSUPPORTED_PROFILE: ordinary sessions cannot use a Workflow profile"));
                }
                Some(engine.ordinary_admission(&state.thread).await?)
            } else { None };
            let original_configuration = data.configuration.clone();
            if let Some(skill) = &skill {
                if state.thread.is_read_only_side() { return Err(invalid("setup requires an ordinary session")); }
                let mut scope = data.configuration.clone(); scope.selected_skills = None;
                if !engine.effective_skill_refs(&scope, SkillScope::Profile).contains(skill) { return Err(invalid("setup skill is outside the effective profile")); }
                data.configuration.selected_skills = Some(vec![skill.clone()]);
            }
            let mut configuration = engine.next_request_configuration(data.configuration.clone());
            engine.check_configuration_plugin_profile(&configuration)?;
            let scope = SkillScope::for_model(&*cell.bindings.read().await);
            if skill.is_none() {
                engine.select_plugin_attachments(&mut configuration, &request.input, !state.thread.is_read_only_side() && state.thread.parent_thread_id.is_none() && state.thread.source != "nativeTaskAgent", scope)?;
            }
            let mut configuration = engine.freeze_configuration(configuration);
            if let Some(mode) = request.interaction_mode { configuration.options.interaction_mode = mode; }
            engine.validate_thread_input(&state.thread,&request.input,&engine.configured_model(&configuration)?.capabilities())?;
            let accepted_configuration = configuration.clone();
            if enqueue {
                if data.queue.items.len()>=128 { return Err(Error::Exhausted("queue history capacity reached".into())); }
                let item = QueueItem {queued_at_ms:Some(crate::execution_trace::now_ms()),id:id(),input:request.input,configuration,submitted_by:identity.clone(),status:"pending".into(),turn_id:None};
                set_queue_pause(&mut data.queue, None);
                data.queue.revision+=1;
                let mut result = json!({"queueItemId":item.id,"queueRevision":data.queue.revision,"configRevision":item.configuration.revision});
                data.queue.items.push(item);
                let mut candidate=state.thread.clone();candidate.desktop=Some(data);
                let mut model_changed = false;
                if skill.is_none() {
                    model_changed = engine.remember_accepted_model(&mut candidate, &accepted_configuration)?;
                    result["lastAcceptedModel"] = json!(candidate.desktop.as_ref().unwrap().last_accepted_model);
                }
                remember(candidate.desktop.as_mut().unwrap(),&identity,&request.request_id,method,hash,result.clone());
                if let Some(goal) = &mut candidate.goals.goal
                    && goal.status == areal_protocol::goals::GoalStatus::Active
                {
                    goal.report_turn_id = None;
                    candidate.goals.revision += 1;
                    candidate.goals.event_sequence += 1;
                }
                engine.persist(&candidate).await?;state.thread=candidate;
                if model_changed { engine.emit_model_catalog_changed(); }
                engine.goal_emit(&cell, &state.thread);
                cell.emit("areal/queue/updated",json!({"threadId":request.thread_id,"queue":state.thread.desktop.as_ref().unwrap().queue}));
                drop(state);
                engine.spawn_goal_scheduler();
                engine.goals.request(&cell.id);
                Ok(result)
            } else {
                if state.active.is_some() || state.compacting { return Err(Error::Conflict); }
                if state.thread.is_read_only_side() && let Some(areal_protocol::Conversation::Side { origin, .. }) = &state.thread.conversation {
                    engine.check_side_capacity(&origin.source_thread_id, Some(&state.thread.id)).await?;
                }
                engine.check_turn_available(&cell,&state).await?;
                let previous_mode = data.configuration.options.interaction_mode;
                data.configuration.options.interaction_mode = configuration.options.interaction_mode;
                let mut source=state.thread.clone();source.desktop=Some(data);
                let (mut candidate,mut turn)=engine.prepare_turn_from_configuration(&source,request.input,skill.as_ref(),configuration,scope)?;
                if let Some(mode) = request.interaction_mode { turn.configuration.get_or_insert_with(Default::default).options.interaction_mode = mode; *candidate.turns.last_mut().unwrap() = turn.clone(); }
                candidate.desktop.as_mut().unwrap().configuration.options.interaction_mode = previous_mode;
                if skill.is_some() { candidate.desktop.as_mut().unwrap().configuration = original_configuration; }
                let permit=engine.reserve_active_turn()?;
                let mut result=json!({"turn":turn});
                let mut model_changed = false;
                if skill.is_none() {
                    model_changed = engine.remember_accepted_model(&mut candidate, &accepted_configuration)?;
                    result["lastAcceptedModel"] = json!(candidate.desktop.as_ref().unwrap().last_accepted_model);
                }
                remember(candidate.desktop.as_mut().unwrap(),&identity,&request.request_id,method,hash,result.clone());
                engine.persist(&candidate).await?;state.thread=candidate;
                if model_changed { engine.emit_model_catalog_changed(); }
                engine.activate(&cell,&mut state,&turn,engine.shutdown.child_token(),permit);
                Ok(result)
            }
        }).await
    }
    /// 队列转移、历史消息和受理收据同快照落盘；通知只发生在持久化成功后。
    pub async fn steer_queue(
        self: &Arc<Self>,
        identity: String,
        request: QueueSteer,
    ) -> Result<Value> {
        if request.expected_turn_id == IDLE_QUEUE_TARGET {
            let cell = self.cell(&request.thread_id).await?;
            let state = cell.state.lock().await;
            if let Some(result) = receipt(
                &desktop(&state.thread),
                &identity,
                &request.request_id,
                "areal/queue/steer",
                &digest(&request)?,
            )? {
                return Ok(result);
            }
            self.require_execution_configuration()?;
        }
        self.mutate(move |engine| async move {
            let cell = engine.cell(&request.thread_id).await?;
            if request.expected_turn_id == IDLE_QUEUE_TARGET {
                engine.admit_plugins().await?;
            }
            let (gate, mut state) = engine.turn_admission(&cell).await;
            if state.thread.is_read_only_side() { return Err(invalid("SIDE_POLICY_VIOLATION")); }
            let method = "areal/queue/steer";
            let hash = digest(&request)?;
            let data = desktop(&state.thread);
            if let Some(result) = receipt(&data, &identity, &request.request_id, method, &hash)? {
                return Ok(result);
            }
            if state.poisoned || data.archived || data.queue.revision != request.expected_revision {
                return Err(Error::Conflict);
            }
            let index = data.queue.items.iter().position(|item| item.id == request.queue_item_id).ok_or(Error::NotFound)?;
            if data.queue.items[index].status != "pending" { return Err(Error::Conflict); }
            // 空闲目标只匹配空闲会话。指定轮次即使刚结束也不能改投另一轮。
            if request.expected_turn_id == IDLE_QUEUE_TARGET {
                cell.ensure_unarchived(&state)?;
                if !engine.accepting_work() { return Err(Error::Closed); }
                if state.active.is_some() || state.compacting { return Err(Error::Conflict); }
                let _ordinary = engine.ordinary_admission(&state.thread).await?;
                engine.check_turn_available(&cell, &state).await?;
                let scope = SkillScope::for_model(&*cell.bindings.read().await);
                let (mut candidate, turn) = engine.prepare_queued_turn(&state.thread, index, scope)?;
                let permit = engine.reserve_active_turn()?;
                let next = candidate.desktop.as_mut().unwrap();
                let result = json!({"queueRevision":next.queue.revision,"queueItemId":request.queue_item_id,
                    "turnId":turn.id,"itemId":turn.items[0].id()});
                remember(next, &identity, &request.request_id, method, hash, result.clone());
                engine.persist(&candidate).await?;
                state.thread = candidate;
                engine.goal_emit(&cell, &state.thread);
                engine.activate(&cell, &mut state, &turn, engine.shutdown.child_token(), permit);
                state.active.as_mut().unwrap().hook_user_input = true;
                cell.emit("areal/queue/updated", json!({"threadId":request.thread_id,"queue":state.thread.desktop.as_ref().unwrap().queue}));
                return Ok(result);
            }
            drop(gate);
            let input=data.queue.items[index].input.clone();
            if Self::is_compacting(&state) || Self::is_thread_mutating_slash_command_input(&input) {
                return Err(Error::Conflict);
            }
            drop(engine.prepare_steer(&state,&request.expected_turn_id,input.clone())?);
            let cancel=state.active.as_ref().ok_or(Error::Conflict)?.cancel.clone();
            drop(state);
            engine.plugin_hooks_user_input(&cell,&input,&cancel).await?;
            let mut state=cell.state.lock().await;
            let data=desktop(&state.thread);
            if let Some(result)=receipt(&data,&identity,&request.request_id,method,&hash)?{return Ok(result);}
            // UserPromptSubmit 释放会话锁期间，同一轮可能已进入自动压缩。
            if state.poisoned || data.archived || data.queue.revision!=request.expected_revision || Self::is_compacting(&state) {return Err(Error::Conflict);}
            let index=data.queue.items.iter().position(|item|item.id==request.queue_item_id&&item.status=="pending").ok_or(Error::Conflict)?;
            let (mut candidate, item, permit) = engine.prepare_steer(&state, &request.expected_turn_id, data.queue.items[index].input.clone())?;
            let next = candidate.desktop.get_or_insert_with(Default::default);
            set_queue_pause(&mut next.queue, None);
            next.queue.items[index].status = "steered".into();
            next.queue.items[index].turn_id = Some(request.expected_turn_id.clone());
            next.queue.revision += 1;
            let result = json!({"queueRevision": next.queue.revision, "queueItemId": request.queue_item_id, "turnId": request.expected_turn_id, "itemId": item.id()});
            remember(next, &identity, &request.request_id, method, hash, result.clone());
            engine.persist(&candidate).await?;
            state.thread = candidate;
            emit_item(&cell, "item/started", &request.thread_id, &request.expected_turn_id, &item);
            emit_item(&cell, "item/completed", &request.thread_id, &request.expected_turn_id, &item);
            engine.goal_emit(&cell, &state.thread);
            cell.emit("areal/queue/updated", json!({"threadId": request.thread_id, "queue": state.thread.desktop.as_ref().unwrap().queue}));
            permit.send(false);
            Ok(result)
        }).await
    }
    pub(crate) async fn check_turn_available(&self, cell: &Cell, state: &State) -> Result<()> {
        self.ensure_hook_session_open(cell, &state.thread)?;
        if self.is_closed() {
            return Err(Error::Closed);
        }
        if state.poisoned {
            return Err(Error::Storage(
                "thread requires restart after persistence or cleanup failure".into(),
            ));
        }
        if !state.thread.dynamic_tools.is_empty() && {
            let bindings = cell.bindings.read().await;
            !bindings.can_start_without_tool_host()
                && bindings.host.as_ref().is_none_or(|host| host.is_closed())
        } {
            return Err(Error::ToolHostUnavailable);
        }
        if state.thread.turns.iter().flat_map(|t|&t.items).any(|i|matches!(i,Item::DynamicToolCall{execution,..} if execution.inspection.is_none() && (execution.outcome==areal_protocol::ToolOutcome::Unknown || execution.hooks.iter().any(|h|h.outcome==areal_protocol::ToolOutcome::Unknown)))){return Err(invalid("UNKNOWN requires operator inspection"));}
        if state.thread.turns.iter().flat_map(|turn| &turn.items).any(|item| matches!(item,
            Item::DynamicToolCall { execution, .. } if execution.inspection.is_none()
                && execution.plugin.as_ref().is_some_and(|plugin| plugin.operations.iter().any(|op| op.outcome == areal_protocol::ToolOutcome::Unknown))))
            || state.thread.desktop.as_ref().is_some_and(|data| data.hook_runs.iter().any(|hook| hook.outcome == "unknown" && hook.inspection.is_none()))
        { return Err(invalid("UNKNOWN requires operator inspection")); }
        if state.thread.desktop.as_ref().is_some_and(|data| {
            data.processes.iter().any(|process| {
                !process.cleanup_confirmed
                    && (process.state == "unknown"
                        || state.active.is_none() && process.lifetime == "turn")
            })
        }) {
            return Err(invalid(
                "UNKNOWN process cleanup requires operator inspection",
            ));
        }
        Ok(())
    }
    pub async fn queue(&self, thread_id: &str) -> Result<Queue> {
        Ok(desktop(&self.read(thread_id, false).await?).queue)
    }
    pub async fn edit_queue(
        self: &Arc<Self>,
        thread_id: String,
        expected: u64,
        action: String,
        args: Value,
    ) -> Result<Queue> {
        self.mutate(move |engine| async move {
            let cell = engine.cell(&thread_id).await?;
            let mut state = cell.state.lock().await;
            engine.ensure_hook_session_open(&cell, &state.thread)?;
            if state.thread.is_read_only_side() {
                return Err(invalid("SIDE_POLICY_VIOLATION"));
            }
            let mut candidate = state.thread.clone();
            let data = candidate.desktop.get_or_insert_with(Default::default);
            // 只有会覆盖内容或顺序的操作才比对版本；暂停、继续、删除按目标本身判断，
            // 队列在别处刚变过也照常执行，不让人为一次无害的并发重试。
            if matches!(action.as_str(), "update" | "reorder") && data.queue.revision != expected {
                return Err(Error::Conflict);
            }
            match action.as_str() {
                "pause" => {
                    set_queue_pause(&mut data.queue, Some("user".into()));
                }
                "resume" => {
                    set_queue_pause(&mut data.queue, None);
                }
                "update" | "remove" => {
                    let item = data
                        .queue
                        .items
                        .iter_mut()
                        .find(|item| Some(item.id.as_str()) == args["queueItemId"].as_str())
                        .ok_or(Error::NotFound)?;
                    if item.status != "pending" {
                        return Err(Error::Conflict);
                    }
                    if action == "remove" {
                        item.status = "removed".into();
                        if !data.queue.items.iter().any(|item| item.status == "pending") {
                            set_queue_pause(&mut data.queue, None);
                        }
                    } else {
                        let input: Vec<Input> =
                            serde_json::from_value(args["input"].clone()).map_err(invalid)?;
                        engine.validate_thread_input(
                            &state.thread,
                            &input,
                            &engine.configured_model(&item.configuration)?.capabilities(),
                        )?;
                        item.input = input;
                    }
                }
                "reorder" => {
                    let ids: Vec<String> =
                        serde_json::from_value(args["queueItemIds"].clone()).map_err(invalid)?;
                    let pending: Vec<_> = data
                        .queue
                        .items
                        .iter()
                        .filter(|i| i.status == "pending")
                        .cloned()
                        .collect();
                    if ids.len() != pending.len()
                        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
                        || ids.iter().any(|id| !pending.iter().any(|i| &i.id == id))
                    {
                        return Err(invalid(
                            "reorder must contain every pending item exactly once",
                        ));
                    }
                    let ordered: Vec<_> = ids
                        .iter()
                        .map(|id| pending.iter().find(|i| &i.id == id).unwrap().clone())
                        .collect();
                    let mut ordered = ordered.into_iter();
                    for item in &mut data.queue.items {
                        if item.status == "pending" {
                            *item = ordered.next().unwrap();
                        }
                    }
                }
                _ => return Err(invalid("unknown queue operation")),
            }
            data.queue.revision += 1;
            let queue = data.queue.clone();
            engine.persist(&candidate).await?;
            state.thread = candidate;
            cell.emit(
                "areal/queue/updated",
                json!({"threadId":thread_id,"queue":queue}),
            );
            drop(state);
            if action == "resume" {
                engine.spawn_goal_scheduler();
                engine.goals.request(&cell.id);
            }
            Ok(queue)
        })
        .await
    }
    fn prepare_queued_turn(
        &self,
        thread: &Thread,
        index: usize,
        scope: SkillScope,
    ) -> Result<(Thread, Turn)> {
        let data = thread.desktop.as_ref().unwrap();
        let item = &data.queue.items[index];
        let mut source = thread.clone();
        self.refresh_goal_usage(&mut source);
        source.desktop.as_mut().unwrap().configuration = item.configuration.clone();
        let (mut candidate, mut turn) = self.prepare_turn_from_configuration(
            &source,
            item.input.clone(),
            None,
            item.configuration.clone(),
            scope,
        )?;
        turn.trace.queued_at_ms = item.queued_at_ms;
        turn.trace.queue_duration_ms = item.queued_at_ms.map(|start| {
            crate::execution_trace::now_ms()
                .saturating_sub(start)
                .max(0) as u64
        });
        turn.configuration
            .get_or_insert_with(Default::default)
            .options
            .interaction_mode = item.configuration.options.interaction_mode;
        *candidate.turns.last_mut().unwrap() = turn.clone();
        let next = candidate.desktop.as_mut().unwrap();
        next.configuration = data.configuration.clone();
        next.queue.items[index].status = "running".into();
        next.queue.items[index].turn_id = Some(turn.id.clone());
        set_queue_pause(&mut next.queue, None);
        next.queue.revision += 1;
        Ok((candidate, turn))
    }
    pub(crate) async fn advance_thread(self: &Arc<Self>, cell: &Arc<Cell>) -> Result<()> {
        enum Next {
            Queued(usize),
            Goal,
        }
        let next = |thread: &Thread| {
            if let Some(data) = &thread.desktop
                && let Some(index) = data.queue.items.iter().position(|i| i.status == "pending")
            {
                return (!data.queue.paused).then_some(Next::Queued(index));
            }
            thread
                .goals
                .goal
                .as_ref()
                .is_some_and(|g| g.status == areal_protocol::goals::GoalStatus::Active)
                .then_some(Next::Goal)
        };
        // 每次 Turn 结算都会唤醒调度器。空唤醒不能推进准入版本，使并发 ifIdle 盘点失效。
        // 真正派发前仍在门内重新检查队列和目标，不能沿用预检时的索引。
        if next(&cell.state.lock().await.thread).is_none() {
            return Ok(());
        }
        self.admit_plugins().await?;
        let (_gate, mut state) = self.turn_admission(cell).await;
        if state.active.is_some() || state.compacting || !self.accepting_work() || state.poisoned {
            return Ok(());
        }
        let index = match next(&state.thread) {
            Some(Next::Queued(index)) => Some(index),
            Some(Next::Goal) if self.task_allows_continuation(&state.thread).await? => None,
            _ => return Ok(()),
        };
        let prepared = async {
            self.check_turn_available(cell, &state).await?;
            let scope = SkillScope::for_model(&*cell.bindings.read().await);
            let (candidate, turn) = if let Some(index) = index {
                self.prepare_queued_turn(&state.thread, index, scope)?
            } else {
                let mut source = state.thread.clone();
                self.refresh_goal_usage(&mut source);
                let input = vec![Input::text("Continue the active goal from confirmed evidence and remaining work. This automatic continuation adds no new user authorization. Report progress or completion with goal_update.")];
                let (mut candidate, mut turn) = self.prepare_turn_in_scope(&source, input, scope)?;
                if let Some(goal) = &mut turn.goal { goal.origin = "continuation".into(); }
                *candidate.turns.last_mut().unwrap() = turn.clone();
                (candidate, turn)
            };
            let permit = self.reserve_active_turn()?;
            Ok::<_, Error>((candidate, turn, permit))
        }.await;
        match prepared {
            Ok((candidate, turn, permit)) => {
                self.persist_dispatch(cell, &mut state, &candidate).await?;
                state.thread = candidate;
                self.goal_emit(cell, &state.thread);
                self.activate(cell, &mut state, &turn, self.shutdown.child_token(), permit);
                state.active.as_mut().unwrap().hook_user_input = index.is_some();
            }
            Err(Error::Exhausted(ref error)) if error.starts_with("active Turn capacity") => {
                let mut candidate = state.thread.clone();
                if let Some(goal) = &mut candidate.goals.goal
                    && !goal.waiting_for_capacity
                {
                    goal.waiting_for_capacity = true;
                    candidate.goals.event_sequence += 1;
                    self.persist_dispatch(cell, &mut state, &candidate).await?;
                    state.thread = candidate;
                    self.goal_emit(cell, &state.thread);
                }
                // 容量释放唤醒整个有界候选集合；这里不自唤醒形成忙循环。
                self.goals.defer(&state.thread.id);
            }
            Err(error) => {
                let mut candidate = state.thread.clone();
                if let Some(goal) = &mut candidate.goals.goal
                    && goal.status == areal_protocol::goals::GoalStatus::Active
                {
                    goal.status = areal_protocol::goals::GoalStatus::Blocked;
                    goal.reason = Some(error.to_string());
                    goal.waiting_for_capacity = false;
                    candidate.goals.revision += 1;
                    candidate.goals.event_sequence += 1;
                }
                if index.is_some() {
                    let queue = &mut candidate.desktop.as_mut().unwrap().queue;
                    set_queue_pause(queue, Some(error.to_string()));
                    queue.revision += 1;
                }
                self.persist_dispatch(cell, &mut state, &candidate).await?;
                state.thread = candidate;
                self.goal_emit(cell, &state.thread);
            }
        }
        if let Some(data) = &state.thread.desktop {
            cell.emit(
                "areal/queue/updated",
                json!({"threadId":state.thread.id,"queue":data.queue}),
            );
        }
        Ok(())
    }

    // 自动派发没有外部调用者承接错误；保存失败必须明确停止并禁止重放。
    async fn persist_dispatch(
        &self,
        cell: &Cell,
        state: &mut State,
        candidate: &Thread,
    ) -> Result<()> {
        if let Err(error) = self.persist(candidate).await {
            state.poisoned = true;
            state.thread.status = ThreadStatus::SystemError;
            if let Some(goal) = &mut state.thread.goals.goal {
                goal.status = areal_protocol::goals::GoalStatus::Failed;
                goal.reason = Some("storageFailure".into());
                state.thread.goals.revision += 1;
                state.thread.goals.event_sequence += 1;
            }
            self.goal_emit(cell, &state.thread);
            return Err(error);
        }
        Ok(())
    }
}

#[cfg(test)]
mod compaction_and_queue_steer_tests {
    use super::*;
    use crate::model::{
        Message, Model, ModelCapabilities, ModelEvent, ModelStream, RequestPurpose,
    };
    use std::sync::Mutex;
    use tokio::sync::{mpsc, oneshot};

    type TurnGate = mpsc::UnboundedSender<(String, oneshot::Sender<()>)>;

    struct CompactionAndTurnModel {
        summary_entered: mpsc::UnboundedSender<oneshot::Sender<()>>,
        turn_entered: Mutex<Option<TurnGate>>,
        hold_turns: bool,
    }

    #[async_trait::async_trait]
    impl Model for CompactionAndTurnModel {
        fn name(&self) -> &str {
            "compaction-queue-fixture"
        }
        fn capabilities(&self) -> ModelCapabilities {
            ModelCapabilities {
                context_window_tokens: Some(128_000),
                summary_output_tokens: Some(30_000),
                ..ModelCapabilities::text()
            }
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat_for(
            &self,
            messages: Vec<Message>,
            _: Vec<Value>,
            purpose: RequestPurpose,
        ) -> anyhow::Result<ModelStream> {
            if purpose == RequestPurpose::Summary {
                let (tx, rx) = oneshot::channel();
                let _ = self.summary_entered.send(tx);
                let _ = rx.await;
                return Ok(Box::pin(futures_util::stream::iter([Ok(
                    ModelEvent::TextDelta(
                        "Compact summary of prior work; ready to continue.".into(),
                    ),
                )])));
            }
            let prompt = messages
                .last()
                .map(|m| m.text_content())
                .unwrap_or_default();
            let sender = self
                .hold_turns
                .then(|| self.turn_entered.lock().unwrap().clone())
                .flatten();
            if let Some(sender) = sender {
                let (tx, rx) = oneshot::channel();
                let _ = sender.send((prompt.clone(), tx));
                let _ = rx.await;
            }
            let reply = if prompt.starts_with("seed") {
                "recorded work ".repeat(3500)
            } else {
                format!("ack:{prompt}")
            };
            Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::TextDelta(reply),
            )])))
        }
    }

    #[tokio::test]
    async fn idle_scheduler_wake_after_completion_preserves_if_idle_sample() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let model = Arc::new(CompactionAndTurnModel {
            summary_entered: mpsc::unbounded_channel().0,
            turn_entered: Mutex::new(None),
            hold_turns: false,
        });
        let engine = Engine::open(dir.path(), model, Limits::default())?;
        let thread = engine.create("/workspace".into()).await?.id;
        let deferred = engine.defer_goal_scheduler().unwrap();
        engine.start(&thread, vec![Input::text("hello")]).await?;
        assert_eq!(
            engine.wait(&thread).await?.turns[0].status,
            TurnStatus::Completed
        );

        // 将完成后的调度唤醒精确放在 ifIdle 取样与准入复核之间。
        let sampled = engine.desktop.lifecycle.gate.sample().await;
        let status = engine.server_status().await;
        assert_eq!(status["lifecycle"]["ifIdle"]["allowed"], true);
        engine.advance_thread(&engine.cell(&thread).await?).await?;
        assert!(engine.validate_idle_admission(sampled, &status).is_some());
        drop(deferred);
        engine.shutdown().await;
        Ok(())
    }

    #[tokio::test]
    async fn submit_turn_enqueues_during_manual_compaction_and_drains_after() {
        let dir = tempfile::tempdir().unwrap();
        let (summary_tx, mut summary_rx) = mpsc::unbounded_channel();
        let model = Arc::new(CompactionAndTurnModel {
            summary_entered: summary_tx,
            turn_entered: Mutex::new(None),
            hold_turns: false,
        });
        let engine = Engine::open(
            dir.path(),
            model,
            Limits {
                context_auto_compaction: false,
                context_recent_bytes: 256,
                ..Limits::default()
            },
        )
        .unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap().id;
        for prompt in ["seed-1", "seed-2"] {
            engine
                .start(&thread, vec![Input::text(prompt)])
                .await
                .unwrap();
            engine.wait(&thread).await.unwrap();
        }
        let compacting = {
            let engine = engine.clone();
            let thread = thread.clone();
            tokio::spawn(async move { engine.context_compact(thread).await })
        };
        let release_summary = tokio::time::timeout(Duration::from_secs(5), summary_rx.recv())
            .await
            .unwrap()
            .unwrap();

        // 确认真实压缩标记已落到 trace.activities 且 state.compacting 为真。
        let during = engine.read(&thread, true).await.unwrap();
        assert!(during.turns.iter().any(|turn| {
            turn.trace
                .activities
                .iter()
                .any(|a| a.kind == "compaction" && a.status == "running")
        }));

        // 手动压缩期间普通消息 submit_turn 不应冲突，而应原子入队到 FIFO。
        let revision = desktop(&during).configuration.revision;
        let submitted = engine
            .submit_turn(
                "owner".into(),
                TurnSubmit {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    thread_id: thread.clone(),
                    expected_config_revision: revision,
                    intent: TurnSubmitIntent::Message {
                        input: vec![Input::text("queued-during-compaction")],
                        command: None,
                    },
                },
            )
            .await
            .unwrap();
        assert!(submitted["queueItemId"].is_string());
        assert!(submitted["turn"].is_null());

        // 压缩完成后，排队中的消息应自动出队并执行完毕。
        release_summary.send(()).unwrap();
        compacting.await.unwrap().unwrap();
        let queue_item_id = submitted["queueItemId"].as_str().unwrap().to_owned();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = engine.read(&thread, true).await.unwrap();
            let item = snapshot
                .desktop
                .as_ref()
                .and_then(|d| d.queue.items.iter().find(|i| i.id == queue_item_id));
            if let Some(turn_id) = item.and_then(|i| i.turn_id.as_deref())
                && let Some(turn) = snapshot.turns.iter().find(|t| t.id == turn_id)
                && turn.status != TurnStatus::InProgress
            {
                assert_eq!(
                    turn.status,
                    TurnStatus::Completed,
                    "drained turn failed: {:?}",
                    turn.error
                );
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "queued message did not drain after compaction: {:?}",
                snapshot.desktop.as_ref().map(|d| &d.queue)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn queue_steer_rechecks_compaction_started_during_user_prompt_submit() {
        let dir = tempfile::tempdir().unwrap();
        let (summary_tx, _) = mpsc::unbounded_channel();
        let (turn_tx, mut turn_rx) = mpsc::unbounded_channel();
        let model = Arc::new(CompactionAndTurnModel {
            summary_entered: summary_tx,
            turn_entered: Mutex::new(Some(turn_tx)),
            hold_turns: true,
        });
        let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap().id;
        let active = engine
            .start(&thread, vec![Input::text("active")])
            .await
            .unwrap();
        let (_, release_turn) = turn_rx.recv().await.unwrap();
        let cell = engine.cell(&thread).await.unwrap();
        let revision = desktop(&cell.state.lock().await.thread)
            .configuration
            .revision;
        let queued = engine
            .submit_turn(
                "owner".into(),
                TurnSubmit {
                    request_id: id(),
                    thread_id: thread.clone(),
                    expected_config_revision: revision,
                    intent: TurnSubmitIntent::Message {
                        input: vec![Input::text("pending")],
                        command: None,
                    },
                },
            )
            .await
            .unwrap();
        let request = QueueSteer {
            request_id: id(),
            thread_id: thread.clone(),
            expected_revision: queued["queueRevision"].as_u64().unwrap(),
            queue_item_id: queued["queueItemId"].as_str().unwrap().to_owned(),
            expected_turn_id: active.id.clone(),
        };
        let before = engine.queue(&thread).await.unwrap();
        // Tokio 互斥锁按 FIFO 唤醒。先让 cell() 排队，再紧跟其后取锁，
        // 让压缩恰好排在 turn_admission 之后、UserPromptSubmit 读取活动轮之前。
        let guard = cell.state.lock().await;
        let original_items = json!(guard.thread.turns.last().unwrap().items);
        let steer = engine.steer_queue("owner".into(), request);
        tokio::pin!(steer);
        assert!(futures_util::poll!(&mut steer).is_pending());
        tokio::task::yield_now().await;
        drop(guard);
        assert!(cell.state.try_lock().is_err());
        let guard = cell.state.lock().await;
        assert!(!Engine::is_compacting(&guard));
        drop(guard);
        assert!(cell.state.try_lock().is_err());
        let mut timer = engine
            .trace_begin(&cell, "compaction", "上下文压缩", None, None)
            .await
            .unwrap();
        assert!(timer.is_some());
        assert!(matches!(steer.await, Err(Error::Conflict)));
        assert_eq!(json!(engine.queue(&thread).await.unwrap()), json!(before));
        let snapshot = engine.read(&thread, true).await.unwrap();
        assert_eq!(json!(snapshot.turns.last().unwrap().items), original_items);
        engine.trace_finish(&cell, &mut timer, None).await.unwrap();
        engine.interrupt(&thread, &active.id).await.unwrap();
        let _ = release_turn.send(());
        engine.wait(&thread).await.unwrap();
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn queue_steer_refuses_thread_mutating_slash_commands_into_active_turn() {
        let dir = tempfile::tempdir().unwrap();
        let (summary_tx, _summary_rx) = mpsc::unbounded_channel();
        let (turn_tx, mut turn_rx) = mpsc::unbounded_channel();
        let model = Arc::new(CompactionAndTurnModel {
            summary_entered: summary_tx,
            turn_entered: Mutex::new(Some(turn_tx)),
            hold_turns: true,
        });
        let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap().id;
        let revision = desktop(&engine.read(&thread, false).await.unwrap())
            .configuration
            .revision;
        let started = engine
            .submit_turn(
                "owner".into(),
                TurnSubmit {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    thread_id: thread.clone(),
                    expected_config_revision: revision,
                    intent: TurnSubmitIntent::Message {
                        input: vec![Input::text("active-turn")],
                        command: None,
                    },
                },
            )
            .await
            .unwrap();
        let active_turn_id = started["turn"]["id"].as_str().unwrap().to_owned();
        let (_prompt, release_turn) = tokio::time::timeout(Duration::from_secs(5), turn_rx.recv())
            .await
            .unwrap()
            .unwrap();

        for slash in ["/compact", "/clear", "/fork branch-a"] {
            let queued = engine
                .submit_turn(
                    "owner".into(),
                    TurnSubmit {
                        request_id: uuid::Uuid::new_v4().to_string(),
                        thread_id: thread.clone(),
                        expected_config_revision: revision,
                        intent: TurnSubmitIntent::Message {
                            input: vec![Input::text(slash)],
                            command: None,
                        },
                    },
                )
                .await
                .unwrap();
            let queue_item_id = queued["queueItemId"].as_str().unwrap().to_owned();
            let queue_revision = queued["queueRevision"].as_u64().unwrap();
            let err = engine
                .steer_queue(
                    "owner".into(),
                    QueueSteer {
                        request_id: uuid::Uuid::new_v4().to_string(),
                        thread_id: thread.clone(),
                        expected_revision: queue_revision,
                        queue_item_id: queue_item_id.clone(),
                        expected_turn_id: active_turn_id.clone(),
                    },
                )
                .await
                .unwrap_err();
            assert!(
                matches!(err, Error::Conflict),
                "expected Conflict for queueSteer of {slash}, got {err:?}"
            );
            let snapshot = engine.read(&thread, true).await.unwrap();
            let item = snapshot
                .desktop
                .as_ref()
                .unwrap()
                .queue
                .items
                .iter()
                .find(|item| item.id == queue_item_id)
                .unwrap();
            assert_eq!(item.status, "pending");
            let active_turn = snapshot
                .turns
                .iter()
                .find(|turn| turn.id == active_turn_id)
                .unwrap();
            assert!(
                !active_turn.items.iter().any(|item| matches!(
                    item,
                    Item::UserMessage { content, .. }
                        if content.iter().any(|part| matches!(part, Input::Text { text, .. } if text == slash))
                )),
                "{slash} must never be injected into active turn"
            );
        }

        engine.interrupt(&thread, &active_turn_id).await.unwrap();
        let _ = release_turn.send(());
        engine.wait(&thread).await.unwrap();
        engine.shutdown().await;
    }
}

#[cfg(test)]
mod atomic_submit_tests;
