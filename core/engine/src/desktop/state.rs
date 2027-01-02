use super::*;

impl Engine {
    pub fn fork_snapshot_limit(&self) -> usize {
        if self.limits.max_history_bytes == 0 {
            64 * 1024 * 1024
        } else {
            self.limits.max_history_bytes.min(64 * 1024 * 1024)
        }
    }

    /// 能力声明读取部署实际限额；Side 工具预算仍受全局预算收窄。
    pub fn conversation_derivation_limits(&self) -> Value {
        let side_tool_calls = if self.limits.max_tool_calls == 0 {
            self.limits.max_side_tool_calls
        } else {
            self.limits
                .max_side_tool_calls
                .min(self.limits.max_tool_calls)
        };
        json!({
            "maxThreads": self.limits.max_threads,
            "maxActiveTurns": self.limits.max_active_turns,
            "maxSideTurnsPerSource": self.limits.max_side_turns_per_source,
            "maxSideTurnsPerDeployment": self.limits.max_side_turns_per_deployment,
            "maxSideModelRounds": self.limits.max_side_model_rounds,
            "maxSideToolCalls": side_tool_calls,
            "maxSideTurnSeconds": self.limits.max_side_turn_seconds,
        })
    }

    /// Fork 持有已提交前缀的不可变副本；创建不激活 Turn，也不继承来源执行绑定。
    pub async fn fork_thread(
        self: &Arc<Self>,
        identity: String,
        request: ForkThread,
    ) -> Result<Thread> {
        self.fork_thread_with_commit(identity, request, std::future::ready(()))
            .await
    }

    /// 在保留容量和快照之后、发布之前等待调用方就绪。最终校验与持久化仍由 Engine 完成。
    pub async fn fork_thread_with_commit(
        self: &Arc<Self>,
        identity: String,
        request: ForkThread,
        ready: impl Future<Output = ()> + Send + 'static,
    ) -> Result<Thread> {
        self.mutate(move |engine| async move {
            let hash = digest(&request)?;
            let method = "areal/thread/fork";
            if !valid_id(&request.request_id) {
                return Err(invalid(
                    "requestId must be 1..128 ASCII identifier characters",
                ));
            }
            let _request = engine
                .desktop
                .creation
                .lock(digest(&(&identity, method, &request.request_id))?)
                .await;
            if let Some((thread, _)) = engine
                .original_thread_receipt(&identity, &request.request_id, method, &hash)
                .await?
            {
                return Ok(thread);
            }
            if request.workspace_mode != "sharedCurrent"
                || !matches!(request.anchor.boundary.as_str(), "before" | "after")
            {
                return Err(invalid(
                    "boundary must be before or after; workspaceMode must be sharedCurrent",
                ));
            }
            let source_cell = engine.raw_cell(&request.source_thread_id).await?;
            if source_cell.archiving.load(Ordering::Acquire) {
                return Err(Error::Conflict);
            }
            let source_state = source_cell.state.lock().await;
            if source_cell.archiving.load(Ordering::Acquire) {
                return Err(Error::Conflict);
            }
            if source_state.thread.parent_thread_id.is_some()
                || source_state
                    .thread
                    .conversation
                    .as_ref()
                    .is_some_and(|conversation| {
                        !matches!(conversation, areal_protocol::Conversation::Fork { .. })
                    })
                || source_state
                    .thread
                    .desktop
                    .as_ref()
                    .is_some_and(|d| d.workflow_run.is_some() || d.archived)
            {
                return Err(invalid("SOURCE_KIND_UNSUPPORTED"));
            }
            let source_cwd = source_state.thread.cwd.clone();
            drop(source_state);
            // 固定读取一份已提交记录；流式状态和来源 checkpoint 不进入历史种子。
            let source = engine
                .store
                .read_thread(&request.source_thread_id)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            // 只合并目标持有的继承快照与本地账本；不沿来源链递归读取。
            let (mut logical, mut source_ids) = match &source.conversation {
                Some(areal_protocol::Conversation::Fork { history_seed, .. }) => engine
                    .store
                    .read_fork_snapshot_with_sources(&history_seed.snapshot_id)
                    .map_err(|e| Error::Storage(e.to_string()))?,
                None => (Vec::new(), Vec::new()),
                Some(areal_protocol::Conversation::Side { .. }) => {
                    return Err(invalid("SOURCE_KIND_UNSUPPORTED"));
                }
            };
            source_ids.extend(std::iter::repeat_n(source.id.clone(), source.turns.len()));
            logical.extend(source.turns.iter().cloned());
            let anchor_index = logical
                .iter()
                .position(|turn| turn.id == request.anchor.turn_id)
                .ok_or_else(|| invalid("ANCHOR_NOT_FOUND"))?;
            let anchor = &logical[anchor_index];
            if request.anchor.boundary == "after" && anchor.status == TurnStatus::InProgress {
                return Err(invalid("TURN_NOT_TERMINAL"));
            }
            let end = anchor_index + usize::from(request.anchor.boundary == "after");
            let prefix = &logical[..end];
            if prefix
                .iter()
                .any(|turn| turn.status == TurnStatus::InProgress)
            {
                return Err(invalid("HISTORY_UNRESOLVED"));
            }
            let mut turn_ids = std::collections::HashSet::new();
            let mut item_ids = std::collections::HashSet::new();
            if prefix.iter().any(|turn| {
                !turn_ids.insert(turn.id.as_str())
                    || turn.items.iter().any(|item| !item_ids.insert(item.id()))
            }) {
                return Err(invalid("HISTORY_INTEGRITY"));
            }
            // 前缀内每个工具及钩子都要结算；UNKNOWN 仅由来源人工检查解锁，历史结果不改写。
            if prefix.iter().flat_map(|t| &t.items).any(|item| match item {
                Item::DynamicToolCall {
                    status, execution, ..
                } => {
                    *status == areal_protocol::ToolStatus::InProgress
                        || execution.outcome == areal_protocol::ToolOutcome::Running
                        || execution
                            .hooks
                            .iter()
                            .any(|h| h.outcome == areal_protocol::ToolOutcome::Running)
                        || execution.plugin.as_ref().is_some_and(|p| {
                            p.operations
                                .iter()
                                .any(|o| o.outcome == areal_protocol::ToolOutcome::Running)
                        })
                        || (execution.inspection.is_none()
                            && (execution.outcome == areal_protocol::ToolOutcome::Unknown
                                || execution
                                    .hooks
                                    .iter()
                                    .any(|h| h.outcome == areal_protocol::ToolOutcome::Unknown)
                                || execution.plugin.as_ref().is_some_and(|p| {
                                    p.operations
                                        .iter()
                                        .any(|o| o.outcome == areal_protocol::ToolOutcome::Unknown)
                                })))
                }
                _ => false,
            }) {
                return Err(invalid("HISTORY_UNRESOLVED"));
            }
            // 历史锚点不能继承来源在后续轮次修改的配置。
            let anchor_config = prefix
                .last()
                .and_then(|turn| turn.configuration.clone())
                .unwrap_or_default();
            // 显式 target 是全新的普通配置选择；空对象表示当前部署默认模型。
            let config = if let Some(target) = &request.target {
                if target.agent_profile.is_some() {
                    engine.wait_for_deployment_mcp().await?;
                }
                let mut config = engine.resolve_config(
                    target.agent_profile.clone(),
                    target.model.clone(),
                    target.parameters.clone().unwrap_or_default(),
                    0,
                )?;
                config.allow_plugin_skills = config
                    .profile
                    .as_ref()
                    .is_some_and(|p| p.allow_plugin_skills);
                config
            } else {
                anchor_config
            };
            let mut config = engine.freeze_configuration(config);
            if config
                .profile
                .as_ref()
                .is_some_and(|p| p.workflow.is_some())
            {
                return Err(invalid("PROFILE_NOT_SUPPORTED"));
            }
            let model = engine
                .configured_model(&config)
                .map_err(|_| invalid("MODEL_CONTEXT_INCOMPATIBLE"))?;
            if !model
                .capabilities()
                .supports_input(areal_protocol::Modality::Text)
            {
                return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE"));
            }
            engine.validate_fork_replay(prefix, model.as_ref()).await?;
            let item_count = prefix.iter().map(|t| t.items.len()).sum();
            let turn_count = prefix.len();
            let snapshot_limit = engine.fork_snapshot_limit();
            let (slot, replay_recheck) = {
                let _gate = engine.desktop.lifecycle.gate.lock().await;
                let slot = engine.reserve_thread_slot().await?;
                let mut recheck = None;
                if request.target.is_some() {
                    let before = config.clone();
                    engine.refresh_live_config_under_gate(&mut config)?;
                    config = engine.freeze_configuration(config);
                    if config != before {
                        let refreshed = engine
                            .configured_model(&config)
                            .map_err(|_| invalid("MODEL_CONTEXT_INCOMPATIBLE"))?;
                        if !refreshed
                            .capabilities()
                            .supports_input(areal_protocol::Modality::Text)
                        {
                            return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE"));
                        }
                        recheck = Some(refreshed);
                    }
                }
                (slot, recheck)
            };
            if let Some(refreshed) = replay_recheck {
                engine
                    .validate_fork_replay(prefix, refreshed.as_ref())
                    .await?;
            }
            #[cfg(test)]
            engine
                .store
                .check_fork_fault(crate::store::ForkFault::BeforeSnapshot)?;
            let (snapshot_id, logical_bytes) = engine
                .store
                .write_fork_snapshot(prefix.to_vec(), source_ids[..end].to_vec(), snapshot_limit)
                .await
                .map_err(|e| Error::Storage(e.to_string()))?;
            #[cfg(test)]
            engine
                .store
                .check_fork_fault(crate::store::ForkFault::AfterSnapshot)?;
            let thread_id = id();
            let mut data = DesktopState {
                configuration: config,
                ..Default::default()
            };
            remember(
                &mut data,
                &identity,
                &request.request_id,
                method,
                hash.clone(),
                json!({"threadId":thread_id}),
            );
            let thread = Thread {
                conversation: Some(areal_protocol::Conversation::Fork {
                    version: 1,
                    origin: areal_protocol::ConversationOrigin {
                        source_thread_id: request.source_thread_id,
                        source_turn_id: request.anchor.turn_id,
                        boundary: request.anchor.boundary,
                        snapshot_id: snapshot_id.clone(),
                    },
                    history_seed: areal_protocol::HistorySeed {
                        snapshot_id,
                        turn_count,
                        item_count,
                        logical_bytes,
                    },
                    workspace_mode: "sharedCurrent".into(),
                }),
                goals: Default::default(),
                goal_owner: None,
                desktop: Some(data),
                id: thread_id.clone(),
                session_id: thread_id.clone(),
                parent_thread_id: None,
                preview: format!("分支 · {}", source.preview),
                name: None,
                name_attempt_turn_id: None,
                model_provider: engine.model_provider(),
                created_at: now(),
                updated_at: now(),
                status: ThreadStatus::Idle,
                cwd: source_cwd,
                cli_version: env!("CARGO_PKG_VERSION").into(),
                source: "appServer".into(),
                ephemeral: false,
                turns: Vec::new(),
                history_archive: None,
                context_checkpoint: None,
                dynamic_tools: Vec::new(),
                toolset_revision: 0,
            };
            #[cfg(test)]
            engine.test_derivation_barrier(method).await;
            ready.await;
            {
                let source_state = source_cell.state.lock().await;
                source_cell.ensure_unarchived(&source_state)?;
            }
            let mut thread = thread;
            if !engine.accepting_work()
                && let Some(d) = &mut thread.desktop
                && set_queue_pause(&mut d.queue, Some("serverDraining".into()))
            {
                d.queue.revision += 1;
            }
            let cell = Cell::new(
                thread.clone(),
                0,
                crate::tools::Bindings {
                    registry: engine.registry.clone(),
                    host: None,
                    schedule_host: None,
                    swarm_host: Default::default(),
                },
                None,
            );
            if let Err(error) = engine.persist(&thread).await {
                engine
                    .recover_derived_creation(
                        slot,
                        &cell,
                        &identity,
                        &request.request_id,
                        method,
                        &hash,
                    )
                    .await;
                return Err(error);
            }
            #[cfg(test)]
            engine
                .store
                .check_fork_fault(crate::store::ForkFault::AfterTarget)?;
            slot.publish(&cell).await;
            Ok(thread)
        })
        .await
    }

    pub async fn fork_history(
        &self,
        thread_id: &str,
        cursor: Option<String>,
        max_bytes: Option<usize>,
    ) -> Result<Value> {
        self.conversation_history(thread_id, "inherited", cursor, max_bytes)
            .await
    }

    pub async fn conversation_history(
        &self,
        thread_id: &str,
        view: &str,
        cursor: Option<String>,
        max_bytes: Option<usize>,
    ) -> Result<Value> {
        if view == "own" {
            let max_bytes =
                max_bytes.unwrap_or(areal_protocol::desktop::DEFAULT_HISTORY_PAGE_BYTES);
            if !(1..=areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES).contains(&max_bytes) {
                return Err(invalid("maxBytes must be 1..1048576"));
            }
            return self.own_history("", thread_id, cursor, max_bytes).await;
        }
        if !matches!(view, "inherited" | "reference") {
            return Err(invalid("invalid history view"));
        }
        let max_bytes = max_bytes.unwrap_or(65536);
        if !(1..=262144).contains(&max_bytes) {
            return Err(invalid("maxBytes must be 1..262144"));
        }
        let thread = self.read(thread_id, false).await?;
        let seed = match (view, thread.conversation) {
            ("inherited", Some(areal_protocol::Conversation::Fork { history_seed, .. })) => {
                Some(history_seed)
            }
            (
                "reference",
                Some(areal_protocol::Conversation::Side {
                    reference_snapshot, ..
                }),
            ) => Some(reference_snapshot),
            _ => None,
        };
        let Some(history_seed) = seed else {
            if cursor.is_some() {
                return Err(invalid("invalid history cursor"));
            }
            let page = json!({"snapshotId":null,"data":[],"complete":true,"nextCursor":null});
            if page.to_string().len() > max_bytes {
                return Err(invalid("history page budget too small"));
            }
            return Ok(page);
        };
        // 同一个快照可被多个目标持有；游标必须同时绑定目标与历史层。
        let scope = digest(&json!([thread_id, history_seed.snapshot_id, view]))?;
        let (index, offset) = match cursor {
            Some(value) => {
                let parts: Vec<_> = value.split(':').collect();
                if parts.len() != 3 || parts[0] != scope {
                    return Err(invalid("invalid history cursor"));
                }
                (
                    parts[1].parse::<usize>().map_err(invalid)?,
                    parts[2].parse::<usize>().map_err(invalid)?,
                )
            }
            None => (0, 0),
        };
        self.store.fork_snapshot_page(history_seed.snapshot_id.clone(), move |turns, source_ids| {
        let item_count = turns.iter().map(|turn| turn.items.len()).sum::<usize>();
        // 只为当前页和一个有界前瞻条目构造 JSON 投影；整段解析仍由 Store 校验。
        let entries = turns.into_iter().zip(source_ids).flat_map(|(mut turn, source_thread_id)| {
            // 冻结分支快照与对话视图共用同一可见锚点语义：把指向 ModelContext 的 after_item_id 映射到最近的前置公开条目。
            let mut last_public: Option<String> = None;
            let mut hidden_anchors = std::collections::HashMap::new();
            for item in &turn.items {
                if matches!(item, Item::ModelContext { .. }) {
                    hidden_anchors.insert(item.id().to_owned(), last_public.clone());
                } else {
                    last_public = Some(item.id().to_owned());
                }
            }
            if !hidden_anchors.is_empty() {
                for activity in &mut turn.trace.activities {
                    if let Some(after) = activity.after_item_id.as_deref()
                        && let Some(mapped) = hidden_anchors.get(after)
                    {
                        activity.after_item_id = mapped.clone();
                    }
                }
            }
            let items = std::mem::take(&mut turn.items);
            let turn = Arc::new(turn);
            items.into_iter().map(move |item| (turn.clone(), source_thread_id.clone(), item))
        });
        if index > item_count || index == item_count && offset != 0 {
            return Err(invalid("invalid history cursor"));
        }
        let page_for = |data: Vec<Value>, next: Option<String>| {
            json!({
                "snapshotId":history_seed.snapshot_id,"data":data,"complete":next.is_none(),"nextCursor":next
            })
        };
        let mut data = Vec::new();
        for (position, (turn, source_thread_id, item)) in entries.enumerate().skip(index) {
            let presentation = json!({"id":turn.id,"status":turn.status,"error":turn.error,
                "startedAt":turn.started_at,"completedAt":turn.completed_at,
                "durationMs":turn.duration_ms,"goal":turn.goal,"usage":turn.usage,"generation":turn.generation,"trace":turn.trace});
            let entry = json!({"sourceThreadId":source_thread_id,
                "sourceTurnId":turn.id,"sourceItemId":item.id(),"sourceTurnStatus":turn.status,"turn":presentation,"item":item});
            let serialized = serde_json::to_string(&entry).map_err(invalid)?;
            let next =
                (position + 1 < item_count).then(|| format!("{}:{}:0", scope, position + 1));
            if position == index && offset > 0
                || page_for(vec![entry.clone()], next.clone())
                    .to_string()
                    .len()
                    > max_bytes
            {
                if offset > serialized.len() || !serialized.is_char_boundary(offset) {
                    return Err(invalid("invalid history cursor"));
                }
                // 分片覆盖完整条目 JSON；按整个响应的编码字节数预算，避免转义字符放大帧。
                let remaining = &serialized[offset..];
                let fragment_page = |part: &str| {
                    let next_offset = offset + part.len();
                    let next = if next_offset < serialized.len() {
                        Some(format!("{}:{}:{}", scope, position, next_offset))
                    } else if position + 1 < item_count {
                        Some(format!("{}:{}:0", scope, position + 1))
                    } else {
                        None
                    };
                    page_for(
                        vec![json!({"sourceThreadId":entry["sourceThreadId"],
                            "sourceTurnId":entry["sourceTurnId"],"sourceItemId":entry["sourceItemId"],"sourceTurnStatus":entry["sourceTurnStatus"],"fragment":{
                            "text":part,"offsetUtf8":offset,"nextOffsetUtf8":next_offset,"totalBytes":serialized.len()
                        }})],
                        next,
                    )
                };
                let page = crate::store::fit_history_fragment(remaining, max_bytes, fragment_page)
                    .ok_or_else(|| invalid("history page budget too small"))?;
                if data.is_empty() {
                    return Ok(page);
                }
                break;
            }
            let mut candidate = data.clone();
            candidate.push(entry.clone());
            if page_for(candidate, next).to_string().len() > max_bytes {
                break;
            }
            data.push(entry.clone());
        }
        let next = index + data.len();
        let cursor = (next < item_count).then(|| format!("{}:{}:0", scope, next));
        let page = page_for(data, cursor);
        if page.to_string().len() > max_bytes {
            return Err(invalid("history page budget too small"));
        }
        Ok(page)
        }).await
    }
    /// 空闲旧会话只追加部署固定 Browser 包，受理回执与工具表同一快照提交。
    pub async fn attach_browser_tools(
        self: &Arc<Self>,
        identity: String,
        request: AttachBrowserTools,
        host: Arc<dyn crate::tools::DynamicToolHost>,
    ) -> Result<Value> {
        self.mutate(move |engine| async move {
            let detach=request.bundle_id==areal_protocol::desktop::BROWSER_V1_DETACH;
            let tool = match request.bundle_id.as_str() {
                BROWSER_V1_BUNDLE | areal_protocol::desktop::BROWSER_V1_DETACH => areal_protocol::desktop::browser_v1_tool(),
                _ => return Err(invalid("unsupported desktop tool bundle")),
            };
            if host.is_closed() || host.identity() != identity {
                return Err(Error::Conflict);
            }
            let hash = digest(&request)?;
            let method = "areal/thread/tools/attach";
            let _request = engine.desktop.creation.lock(digest(&(&identity, method, &request.request_id))?).await;
            if let Some((original, result)) = engine.original_thread_receipt(&identity, &request.request_id, method, &hash).await? {
                if original.id != request.thread_id { return Err(Error::Conflict); }
                return Ok(result);
            }
            engine.wait_for_deployment_mcp().await?;
            let cell = engine.cell(&request.thread_id).await?;
            let mut state = cell.state.lock().await;
            if state.thread.is_read_only_side() { return Err(invalid("SIDE_POLICY_VIOLATION")); }
            let mut data = desktop(&state.thread);
            if let Some(result) = receipt(&data, &identity, &request.request_id, method, &hash)? {
                return Ok(result);
            }
            if state.poisoned || state.active.is_some() || state.compacting
                || !matches!(state.thread.status, ThreadStatus::Idle)
                || state.thread.parent_thread_id.is_some() || data.archived
                || state.thread.toolset_revision != request.expected_toolset_revision
            {
                return Err(Error::Conflict);
            }
            // 和其他工具表更新保持相同锁顺序，直到持久化完成前禁止后台 Run 接管。
            let _ordinary=if detach {Some(engine.toolset_admission(&state.thread).await?)}else{None};
            let mut bindings = cell.bindings.write().await;
            // 空工具表没有客户端工具执行权，共享连接不能阻止原生浏览器附件。
            if !state.thread.dynamic_tools.is_empty()
                && bindings.host.as_ref().is_some_and(|old| old.id() != host.id() && !old.is_closed()) {
                return Err(Error::Conflict);
            }
            let present = state.thread.dynamic_tools.iter().find(|entry| entry.name == tool.name);
            if present.is_some_and(|entry| digest(entry).ok() != digest(&tool).ok()) {
                return Err(Error::Conflict);
            }
            // 旧工具仅在原 live ToolHost 当前连接上继续执行；不能改绑给不认识它们的 GUI。
            let deployed = [areal_protocol::desktop::browser_v1_tool()];
            if state.thread.dynamic_tools.iter().any(|entry| !deployed.iter().any(|known| digest(entry).ok() == digest(known).ok()))
                && !bindings.host.as_ref().is_some_and(|old| old.id() == host.id() && !old.is_closed())
            {
                return Err(invalid("existing client tools require their original live host; browser attachment unavailable"));
            }
            let mut candidate = state.thread.clone();
            if detach {
                // 仅允许已授权桌面通道在原工具宿主离线、线程空闲且版本一致时撤下单独的内建工具。
                if identity!="desktop-owner" || present.is_none() || candidate.dynamic_tools.len()!=1
                    || candidate.is_side() || data.queue.items.iter().any(|i| matches!(i.status.as_str(),"running"|"pending"))
                    || bindings.host.as_ref().is_some_and(|h| !h.is_closed()) {return Err(Error::Conflict);}
                candidate.dynamic_tools.clear();
                candidate.toolset_revision=candidate.toolset_revision.checked_add(1).ok_or(Error::Conflict)?;
            } else if present.is_none() {
                candidate.dynamic_tools.push(tool);
                candidate.toolset_revision = candidate.toolset_revision.checked_add(1)
                    .ok_or(Error::Conflict)?;
            }
            let registry = engine.managed_registry(&candidate,cell.research).map_err(invalid)?;
            let result = json!({"threadId": candidate.id, "toolsetRevision":candidate.toolset_revision,
                "bundleId":request.bundle_id});
            remember(&mut data, &identity, &request.request_id, method, hash.clone(), result.clone());
            candidate.desktop = Some(data);
            if let Err(error) = engine.persist(&candidate).await {
                if let Some(saved) = engine.recover_thread_receipt(&cell,&identity,&request.request_id,method,&hash).await {
                    state.thread = saved;
                    state.poisoned = true;
                }
                return Err(error);
            }
            state.thread = candidate;
            bindings.registry = registry;
            bindings.host = (!detach).then_some(host);
            if detach {bindings.schedule_host=None;crate::prompt_prediction::invalidate(&mut state);}
            cell.emit("areal/thread/tools/attached", json!({"threadId":request.thread_id,
                "toolsetRevision":state.thread.toolset_revision,
                "dynamicTools":state.thread.dynamic_tools}));
            Ok(result)
        }).await
    }

    pub async fn create_configured(
        self: &Arc<Self>,
        identity: String,
        request: ThreadStart,
        host: Arc<dyn crate::tools::DynamicToolHost>,
    ) -> Result<Thread> {
        // 即使停服或 Runtime 已断开，仍须在同一键的锁内区分已有受理和新请求。
        self.track_mutation(move |engine| async move {
            if !valid_id(&request.request_id) {
                return Err(Error::Rejected(Box::new(invalid("invalid requestId"))));
            }
            let method = "areal/thread/start";
            let _request = engine.desktop.creation.lock(digest(&(&identity, method, &request.request_id))?).await;
            if let Some(original) = &request.creation_admission
                && original != &engine.creation_admission(&identity).await
            {
                return Err(Error::Rejected(Box::new(invalid(
                    "STALE_CREATION_INSTANCE: original Core instance has retired",
                ))));
            }
            let hash = digest(&request)?;
            if let Some(thread_id) = engine
                .creation_result(&identity, &request.request_id, &hash)
                .await?
            {
                return Ok(engine
                    .raw_cell(&thread_id)
                    .await?
                    .state
                    .lock()
                    .await
                    .thread
                    .clone());
            }
            if let Some((thread, _)) = engine.original_thread_receipt(&identity, &request.request_id, method, &hash).await? {
                if !engine.accepting_work() && thread.desktop.as_ref().is_some_and(|data|
                    data.workflow_run.is_none() && data.configuration.profile.as_ref().is_some_and(|profile| profile.workflow.is_some())
                ) {
                    return Err(engine.creation_unconfirmed(&request.request_id));
                }
                return if request.admission_guard.is_some() { Ok(thread) } else { engine.ensure_profile_workflow(thread, &hash).await };
            }
            let rejected = |error| Error::Rejected(Box::new(error));
            if !engine.accepting_work() {
                return Err(rejected(Error::Closed));
            }
            let profile = request.agent_profile.clone()
                .or_else(|| engine.desktop.default_profile.read().unwrap().clone());
            // 已有回执优先。新请求依赖工具目录时，先等部署完成，再解析 Profile、预占名额和写受理日志。
            if request.first_input.is_some() || !request.dynamic_tools.is_empty() || profile.is_some() {
                engine.wait_for_deployment_mcp().await.map_err(rejected)?;
            }
            let allow_plugin_skills = request.agent_profile.is_none();
            let mut data = DesktopState {
                configuration: engine
                    .resolve_config(
                        profile,
                        request.model.clone(),
                        request.parameters.clone(),
                        1,
                    )
                    .map_err(rejected)?,
                ..Default::default()
            };
            data.configuration.options = request.options.clone().unwrap_or_default();
            engine.apply_client_permissions(&mut data.configuration).map_err(rejected)?;
            engine.pin_desktop_default(&mut data.configuration);
            data.configuration.allow_plugin_skills = allow_plugin_skills
                || data
                    .configuration
                    .profile
                    .as_ref()
                    .is_some_and(|p| p.allow_plugin_skills);
            if let Some(guard) = &request.admission_guard {
                if !guard.ordinary_session {
                    return Err(rejected(invalid("ordinarySession must be true")));
                }
                if data
                    .configuration
                    .profile
                    .as_ref()
                    .is_some_and(|profile| profile.workflow.is_some())
                {
                    return Err(rejected(invalid(
                        "UNSUPPORTED_PROFILE: ordinary sessions cannot use a Workflow profile",
                    )));
                }
            }
            receipt(
                &data,
                &identity,
                &request.request_id,
                "areal/thread/start",
                &hash,
            ).map_err(rejected)?;
            remember(
                &mut data,
                &identity,
                &request.request_id,
                "areal/thread/start",
                hash.clone(),
                Value::Null,
            );
            let workflow = data
                .configuration
                .profile
                .as_ref()
                .and_then(|profile| profile.workflow.clone());
            if request.first_input.is_some() && workflow.is_some() {
                return Err(rejected(invalid(
                    "UNSUPPORTED_PROFILE: first input requires an ordinary session",
                )));
            }
            if let Some(reference) = &workflow {
                let definition = engine.workflow(reference).map_err(rejected)?;
                let start = profile_workgroup_start(&hash, definition.plan);
                engine
                    .workgroups()
                    .map_err(|error| rejected(invalid(error)))?
                    .validate_start(&start)
                    .map_err(|error| rejected(invalid(error)))?;
            }
            let task_directory = if request.prepare_task_directory == Some(true) {
                Some(task_directory_target(
                    Path::new(&engine.default_cwd()),
                    request.cwd.as_deref().ok_or_else(|| rejected(invalid("task cwd is required")))?,
                ).map_err(rejected)?)
            } else {
                None
            };
            // 在写入 accepted 提交前持生命周期门预占名额并向当前目录复核配置，使停服、容量或已移除模型的确定性拒绝不落为永久 UNKNOWN。
            let slots = {
                let _gate = engine.desktop.lifecycle.gate.lock().await;
                let slot = engine.reserve_thread_slot().await.map_err(rejected)?;
                let first_turn = request.first_input.as_ref()
                    .map(|_| engine.reserve_active_turn()).transpose().map_err(rejected)?;
                engine
                    .refresh_live_config_under_gate(&mut data.configuration)
                    .map_err(rejected)?;
                (slot, first_turn)
            };
            #[cfg(test)]
            engine
                .desktop
                .submissions
                .creation_checkpoint("beforeAdmission");
            engine
                .begin_creation(&identity, &request, hash.clone())
                .await?;
            #[cfg(test)]
            engine
                .desktop
                .submissions
                .creation_checkpoint("afterAdmission");
            if let Some(directory) = task_directory {
                prepare_task_directory(&directory).map_err(|error| {
                    tracing::warn!(%error, request_id = %request.request_id, "task directory creation remains unconfirmed");
                    engine.creation_unconfirmed(&request.request_id)
                })?;
            }
            let (thread, _) = engine
                .create_inner_with_slots(
                    request.cwd.unwrap_or_else(|| engine.default_cwd()),
                    None,
                    request
                        .first_input
                        .map(|input| (input, engine.shutdown.child_token())),
                    request.dynamic_tools,
                    Some(host),
                    Some(data),
                    Some(slots),
                )
                .await.map_err(|error| {
                    tracing::warn!(%error, request_id = %request.request_id, "thread creation remains unconfirmed");
                    engine.creation_unconfirmed(&request.request_id)
                })?;
            #[cfg(test)]
            engine
                .desktop
                .submissions
                .creation_checkpoint("afterSnapshot");
            let thread = engine.ensure_profile_workflow(thread, &hash).await.map_err(|error| {
                tracing::warn!(%error, request_id = %request.request_id, "thread workflow creation remains unconfirmed");
                engine.creation_unconfirmed(&request.request_id)
            })?;
            engine
                .complete_creation(&identity, &request.request_id, &thread)
                .await?;
            #[cfg(test)]
            engine
                .desktop
                .submissions
                .creation_checkpoint("afterCompletion");
            Ok(thread)
        })
        .await
    }

    async fn ensure_profile_workflow(
        self: &Arc<Self>,
        thread: Thread,
        hash: &str,
    ) -> Result<Thread> {
        let Some(reference) = thread
            .desktop
            .as_ref()
            .and_then(|data| data.configuration.profile.as_ref())
            .and_then(|profile| profile.workflow.clone())
        else {
            return Ok(thread);
        };
        if thread
            .desktop
            .as_ref()
            .is_some_and(|data| data.workflow_run.is_some())
        {
            return Ok(thread);
        }
        let definition = self.workflow(&reference)?;
        let run = self
            .start_workgroup(
                format!("thread:{}", thread.id),
                profile_workgroup_start(hash, definition.plan),
                self.shutdown.child_token(),
            )
            .await
            .map_err(invalid)?;
        let workgroup_id = run["id"]
            .as_str()
            .context("workflow start missing workgroup ID")
            .map_err(invalid)?
            .to_owned();
        let status = run["record"]["status"]
            .as_str()
            .unwrap_or("running")
            .to_owned();
        let mut candidate = thread.clone();
        candidate
            .desktop
            .get_or_insert_with(Default::default)
            .workflow_run = Some(areal_protocol::desktop::WorkflowRun {
            workflow: reference,
            workgroup_id,
            status,
        });
        self.persist(&candidate).await?;
        let cell = self.cell(&thread.id).await?;
        cell.state.lock().await.thread = candidate.clone();
        Ok(candidate)
    }
    pub async fn configure_thread(
        self: &Arc<Self>,
        request: ConfigureThread,
    ) -> Result<EffectiveConfig> {
        self.configure_thread_as(String::new(), request).await
    }
    pub async fn configure_thread_as(
        self: &Arc<Self>,
        identity: String,
        request: ConfigureThread,
    ) -> Result<EffectiveConfig> {
        self.admit_plugins().await?;
        self.mutate(move |engine| async move {
            let hash = digest(&request)?;
            let request_id = request.request_id.clone();
            let cell = engine.raw_cell(&request.thread_id).await?;
            let (_admission, mut state) = engine.turn_admission(&cell).await;
            cell.ensure_unarchived(&state)?;
            let is_side = state.thread.is_read_only_side();
            if let Some(request_id) = &request_id
                && let Some(result) = receipt(
                    &desktop(&state.thread),
                    &identity,
                    request_id,
                    "areal/thread/configure",
                    &hash,
                )?
            {
                return serde_json::from_value(result).map_err(invalid);
            }
            if state.active.is_some() || state.compacting {
                return Err(Error::Conflict);
            }
            let previous = desktop(&state.thread).configuration;
            if is_side {
                if request.options.is_some()
                    || request.agent_profile.is_some()
                    || request.reset_model
                    || request.selected_skills.is_some()
                    || previous.profile.is_some()
                    || (request.model.is_none() && request.parameters.is_none())
                {
                    return Err(invalid("SIDE_POLICY_VIOLATION"));
                }
                if previous.revision != request.expected_revision {
                    return Err(Error::Conflict);
                }
                let mut configuration = if request.model.is_none() {
                    let mut configuration = previous.clone();
                    configuration.revision += 1;
                    if let Some(parameters) = request.parameters {
                        engine.update_model_parameters(&mut configuration, parameters);
                    }
                    configuration
                } else {
                    let mut configuration = engine.resolve_config(
                        None,
                        request.model,
                        request.parameters.unwrap_or_default(),
                        previous.revision + 1,
                    )?;
                    engine.pin_desktop_default(&mut configuration);
                    configuration
                };
                configuration.options = previous.options;
                configuration.selected_skills = previous.selected_skills;
                configuration.instructions = previous.instructions;
                configuration.tool_allowlist = previous.tool_allowlist;
                configuration.read_only = true;
                engine.project_permissions(&mut configuration);
                if configuration.model.is_none() {
                    configuration.default_model_revision = previous.default_model_revision;
                }
                let model = engine
                    .configured_model(&configuration)
                    .map_err(|_| invalid("MODEL_CONTEXT_INCOMPATIBLE"))?;
                if !model
                    .capabilities()
                    .supports_input(areal_protocol::Modality::Text)
                {
                    return Err(invalid("MODEL_CONTEXT_INCOMPATIBLE"));
                }
                let mut candidate = state.thread.clone();
                engine.record_model_change(&mut candidate, &configuration);
                candidate
                    .desktop
                    .get_or_insert_with(Default::default)
                    .configuration = configuration.clone();
                candidate.desktop.as_mut().unwrap().prompt_prediction = None;
                if let Some(request_id) = &request_id {
                    remember(
                        candidate.desktop.as_mut().unwrap(),
                        &identity,
                        request_id,
                        "areal/thread/configure",
                        hash.clone(),
                        json!(configuration),
                    );
                }
                engine.persist(&candidate).await?;
                state.thread = candidate;
                crate::prompt_prediction::invalidate(&mut state);
                cell.emit(
                    "areal/thread/configured",
                    json!({"threadId":request.thread_id,"configuration":configuration,"modelChanges":state.thread.desktop.as_ref().map(|data| &data.model_changes)}),
                );
                return Ok(configuration);
            }
            if previous.revision != request.expected_revision {
                return Err(Error::Conflict);
            }
            if request.reset_model && request.model.is_some() {
                return Err(invalid("model and resetModel cannot be used together"));
            }
            let reset_parameters = request.reset_model
                || request
                    .model
                    .as_ref()
                    .is_some_and(|model| Some(model) != previous.model.as_ref());
            let inherited_plugin_scope = request.agent_profile.is_none();
            let preserve_model =
                request.model.is_none() && !request.reset_model && request.agent_profile.is_none();
            let mut configuration = if preserve_model {
                let mut configuration = previous.clone();
                configuration.revision += 1;
                if let Some(parameters) = request.parameters {
                    engine.update_model_parameters(&mut configuration, parameters);
                } else if configuration.model.is_none()
                    && configuration.default_model_revision.is_some()
                {
                    let parameters = configuration.parameters.clone();
                    engine.update_model_parameters(&mut configuration, parameters);
                }
                engine.validate_config_model(&configuration)?;
                configuration.read_only = configuration
                    .profile
                    .as_ref()
                    .is_some_and(|profile| profile.read_only);
                configuration.tool_allowlist = configuration
                    .profile
                    .as_ref()
                    .and_then(|profile| profile.tool_allowlist.clone());
                configuration.plugin_skills = None;
                configuration
            } else {
                let mut configuration = engine.resolve_config(
                    request.agent_profile.or_else(|| {
                        previous.profile.as_ref().map(|p| VersionRef {
                            id: p.id.clone(),
                            revision: p.revision.clone(),
                        })
                    }),
                    if request.reset_model {
                        None
                    } else {
                        request.model.or(previous.model.clone())
                    },
                    request.parameters.unwrap_or_else(|| {
                        if reset_parameters {
                            Default::default()
                        } else {
                            previous.parameters.clone()
                        }
                    }),
                    previous.revision + 1,
                )?;
                engine.pin_desktop_default(&mut configuration);
                configuration
            };
            if previous.profile.as_ref().map(|p| (&p.id, &p.revision))
                != configuration.profile.as_ref().map(|p| (&p.id, &p.revision))
                && (previous
                    .profile
                    .as_ref()
                    .is_some_and(|p| p.workflow.is_some())
                    || configuration
                        .profile
                        .as_ref()
                        .is_some_and(|p| p.workflow.is_some()))
            {
                return Err(invalid(
                    "workflow-bound profiles can only be selected when creating a new thread",
                ));
            }
            configuration.allow_plugin_skills = previous.allow_plugin_skills
                && (inherited_plugin_scope
                    || configuration
                        .profile
                        .as_ref()
                        .is_some_and(|p| p.allow_plugin_skills));
            configuration.options = request.options.unwrap_or(previous.options);
            let selected_skills = match request.selected_skills {
                Some(skills) if skills.is_empty() => None,
                Some(skills) => Some(skills),
                None => previous.selected_skills,
            };
            if let Some(skills) = &selected_skills {
                if skills.len() > 128 {
                    return Err(invalid("selected skills exceed budget"));
                }
                let mut unique = std::collections::BTreeSet::new();
                let catalog = engine.desktop.catalog.read().unwrap();
                for skill in skills {
                    if !unique.insert((skill.id.clone(), skill.revision.clone())) {
                        return Err(invalid("duplicate selected skill"));
                    }
                    if !catalog
                        .skills
                        .contains_key(&format!("{}/{}", skill.id, skill.revision))
                    {
                        return Err(invalid("selected skill is unavailable"));
                    }
                }
                drop(catalog);
                if !skills.iter().all(|skill| {
                    engine
                        .effective_skill_refs(&configuration, SkillScope::Profile)
                        .contains(skill)
                }) {
                    return Err(invalid("selected skill is outside the effective profile"));
                }
            }
            configuration.selected_skills = selected_skills;
            engine.apply_client_permissions(&mut configuration)?;
            let o = &configuration.options;
            configuration.read_only |= o.read_only;
            configuration.instructions = previous.instructions;
            if o.system_prompt.as_ref().is_some_and(|s| s.len() > 32768)
                || o.append_instructions.len() > 32768
                || o.max_model_rounds.is_some_and(|n| n == 0 || n > 1024)
                || o.approval_tools.len() > 128
                || o.preapproved_tools.len() > 128
            {
                return Err(invalid("invalid client option budget"));
            }
            if let Some(names) = &o.tool_allowlist {
                if names.len() > 128 {
                    return Err(invalid("tool allowlist exceeds budget"));
                }
                let registry = engine
                    .managed_registry(&state.thread, cell.research)
                    .map_err(invalid)?;
                for name in names {
                    registry.get(name).map_err(invalid)?;
                    if configuration
                        .tool_allowlist
                        .as_ref()
                        .is_some_and(|allowed| !allowed.contains(name))
                    {
                        return Err(invalid("client tools exceed profile boundary"));
                    }
                }
                configuration.tool_allowlist = Some(names.clone());
            }
            let mut candidate = state.thread.clone();
            engine.record_model_change(&mut candidate, &configuration);
            candidate
                .desktop
                .get_or_insert_with(Default::default)
                .configuration = configuration.clone();
            candidate.desktop.as_mut().unwrap().prompt_prediction = None;
            let registry = engine
                .managed_registry(&candidate, cell.research)
                .map_err(invalid)?;
            if let Some(request_id) = &request_id {
                remember(
                    candidate.desktop.as_mut().unwrap(),
                    &identity,
                    request_id,
                    "areal/thread/configure",
                    hash,
                    json!(configuration),
                );
            }
            engine.persist(&candidate).await?;
            state.thread = candidate;
            crate::prompt_prediction::invalidate(&mut state);
            cell.bindings.write().await.registry = registry;
            cell.emit(
                "areal/thread/configured",
                json!({"threadId":request.thread_id,"configuration":configuration,"modelChanges":state.thread.desktop.as_ref().map(|data| &data.model_changes)}),
            );
            Ok(configuration)
        })
        .await
    }
    pub async fn plan(&self, thread_id: &str) -> Result<Plan> {
        Ok(desktop(&self.read(thread_id, false).await?).plan)
    }
    pub async fn update_plan(self: &Arc<Self>, request: PlanUpdate) -> Result<Plan> {
        self.mutate(move |engine| async move { engine.update_plan_inner(request).await })
            .await
    }
    pub(super) async fn update_plan_inner(&self, request: PlanUpdate) -> Result<Plan> {
        if self
            .read(&request.thread_id, false)
            .await?
            .is_read_only_side()
        {
            return Err(invalid("SIDE_POLICY_VIOLATION"));
        }
        let mut ids = HashSet::new();
        if request.steps.len() > 64
            || request.steps.iter().any(|s| {
                !valid_id(&s.id)
                    || !ids.insert(&s.id)
                    || s.text.is_empty()
                    || s.text.len() > 1024
                    || !matches!(
                        s.status.as_str(),
                        "pending" | "inProgress" | "completed" | "cancelled"
                    )
            })
        {
            return Err(invalid(
                "invalid plan steps (maximum 64 steps, 1024 bytes each, unique IDs)",
            ));
        }
        let cell = self.cell(&request.thread_id).await?;
        let mut state = cell.state.lock().await;
        let mut candidate = state.thread.clone();
        let data = candidate.desktop.get_or_insert_with(Default::default);
        if data.plan.revision != request.expected_revision {
            return Err(Error::Conflict);
        }
        data.plan = Plan {
            revision: data.plan.revision + 1,
            steps: request.steps,
        };
        let plan = data.plan.clone();
        self.persist(&candidate).await?;
        state.thread = candidate;
        cell.emit(
            "areal/plan/updated",
            json!({"threadId":request.thread_id,"plan":plan}),
        );
        Ok(plan)
    }
    pub(crate) async fn visible_tools(
        &self,
        cell: &Cell,
        config: &EffectiveConfig,
        desktop_enabled: bool,
        thread: &Thread,
    ) -> Vec<Value> {
        let compact = self.configuration_tool_menu(config).compact;
        self.visible_tools_for_menu(cell, config, desktop_enabled, thread, compact)
            .await
    }

    pub(crate) async fn visible_tools_for_menu(
        &self,
        cell: &Cell,
        config: &EffectiveConfig,
        desktop_enabled: bool,
        thread: &Thread,
        compact: bool,
    ) -> Vec<Value> {
        let definitions = self
            .authorized_tools(cell, config, desktop_enabled, thread)
            .await;
        self.apply_menu_visibility(cell, config, thread, definitions, compact)
            .await
    }

    async fn apply_menu_visibility(
        &self,
        cell: &Cell,
        config: &EffectiveConfig,
        thread: &Thread,
        mut definitions: Vec<Value>,
        compact: bool,
    ) -> Vec<Value> {
        if !compact {
            definitions.retain(|d| d["function"]["name"] != "tool_search");
        }
        let headless =
            config.options.interaction_mode == areal_protocol::tasks::InteractionMode::Headless;
        let goal_enabled = cell.goal_role.load(Ordering::Acquire) != 0;
        let allow_thread_processes = self.runtime.is_some()
            && config
                .profile
                .as_ref()
                .is_some_and(|p| p.allow_thread_processes);
        let frozen_turn_state = {
            let state = cell.state.lock().await;
            state.active.as_ref().map(|active| {
                (
                    active.had_managed_processes_at_start,
                    active.had_conversation_refs_at_start,
                )
            })
        };
        let has_managed_processes = match frozen_turn_state {
            Some((had_processes, _)) => had_processes,
            None => thread
                .desktop
                .as_ref()
                .is_some_and(|d| !d.processes.is_empty()),
        };
        let hide_inspect_service = !allow_thread_processes
            && !has_managed_processes
            && (headless
                || config
                    .profile
                    .as_ref()
                    .is_some_and(|p| !p.allow_thread_processes));
        let has_conversation_refs = match frozen_turn_state {
            Some((_, had_refs)) => had_refs,
            None if headless => self.has_selected_conversation_references(thread).await,
            None => true,
        };
        let hide_headless_conversation_ref = headless && !has_conversation_refs;

        let bindings = cell.bindings.read().await;
        let has_core_tool = |defs: &[Value], target: &str| {
            defs.iter().any(|d| d["function"]["name"] == target)
                && bindings
                    .registry
                    .get(target)
                    .is_ok_and(|entry| matches!(entry.backend, crate::tools::Backend::Core))
        };
        let writable_runtime = !config.read_only
            && self
                .runtime
                .as_ref()
                .is_some_and(|runtime| runtime.writable);
        let has_edit_files = writable_runtime && has_core_tool(&definitions, "edit_files");
        let has_plan_update = has_core_tool(&definitions, "plan_update");
        let explicitly_requested_plan = config
            .profile
            .as_ref()
            .and_then(|p| p.tool_allowlist.as_ref())
            .is_some_and(|allow| {
                allow
                    .iter()
                    .any(|n| matches!(n.as_str(), "plan_read" | "plan_update"))
            })
            || !definitions.iter().any(|d| {
                !matches!(
                    d["function"]["name"].as_str(),
                    Some("plan_read" | "plan_update" | "tool_search")
                )
            });

        definitions.retain(|d| {
            let name = d["function"]["name"].as_str().unwrap_or("");
            let is_core_or_builtin = bindings.registry.get(name).is_ok_and(|entry| {
                matches!(
                    entry.backend,
                    crate::tools::Backend::Core | crate::tools::Backend::Builtin
                )
            });
            if !is_core_or_builtin {
                return true;
            }
            if name == "development_service_start" && !allow_thread_processes {
                return false;
            }
            if name == "development_service_inspect" && hide_inspect_service {
                return false;
            }
            if name == "read_conversation_context" && hide_headless_conversation_ref {
                return false;
            }
            if headless
                && !goal_enabled
                && (name == "ask_user_question" || name.starts_with("scheduled_task_"))
            {
                return false;
            }
            if headless
                && !goal_enabled
                && !config.read_only
                && !explicitly_requested_plan
                && matches!(name, "plan_read" | "plan_update")
            {
                return false;
            }
            if !compact
                && matches!(name, "fs_create" | "fs_write" | "fs_apply_patches")
                && has_edit_files
            {
                return false;
            }
            if name == "plan_read" && has_plan_update && !config.read_only {
                return false;
            }
            true
        });
        self.project_skill_tools(config, &bindings, definitions)
    }

    /// 部署、模型能力、线程角色、授权列表与运行时边界仍然生效。呈现策略不得反向决定权限。
    pub(crate) async fn authorized_tools(
        &self,
        cell: &Cell,
        config: &EffectiveConfig,
        desktop_enabled: bool,
        thread: &Thread,
    ) -> Vec<Value> {
        let declared = match (&config.model, &config.provider) {
            (Some(model), Some(provider)) => {
                provider.model_capabilities.get(&model.model_id).cloned()
            }
            (None, None) => self
                .default_model_for(config)
                .ok()
                .and_then(|model| model.capabilities().declared),
            _ => None,
        };
        if declared.is_some_and(|capabilities| !capabilities.tools) {
            return Vec::new();
        }
        let goal_enabled = cell.goal_role.load(Ordering::Acquire) != 0;
        let exclusive = cell.exclusive_writer;
        let restricted_unavailable = self.runtime.as_ref().is_some_and(|runtime| {
            runtime.client.info().capabilities["restrictedScopes"]["available"] == false
        });
        let inspection_unavailable = restricted_unavailable
            && (!self.inspection_inherits_permissions()
                || config.read_only
                || self
                    .runtime
                    .as_ref()
                    .is_none_or(|runtime| !runtime.writable));
        let writing_unavailable = config.read_only
            || self
                .runtime
                .as_ref()
                .is_none_or(|runtime| !runtime.writable);
        let schedules_available =
            desktop_enabled && self.schedule_tools_available(cell, config, thread).await;
        let bindings = cell.bindings.read().await;
        let can_request =
            crate::permissions::can_request_permissions(Some(config), thread, cell.research);
        let mut definitions = bindings.registry.definitions(can_request);
        if let Some(swarm) = bindings.swarm() {
            // 延迟发布的工具可能与既有绑定同名，菜单和 Bindings::tool 保持同一优先级。
            definitions.extend(swarm.registry.definitions(false).into_iter().filter(|d| {
                d["function"]["name"]
                    .as_str()
                    .is_some_and(|name| bindings.registry.get(name).is_err())
            }));
        }
        let core_names: Vec<_> = crate::desktop::definitions()
            .into_iter()
            .map(|d| d.name)
            .collect();
        definitions.retain(|d| {
            let name = d["function"]["name"].as_str().unwrap_or("");
            if bindings.schedule_host.is_some()
                && bindings.host.as_ref().is_none_or(|host| host.is_closed())
                && bindings.registry.get(name).is_ok_and(|entry| matches!(entry.backend, crate::tools::Backend::Client))
            {
                return false;
            }
            let native_research = bindings.registry.get(name).is_ok_and(|entry| {
                matches!(entry.backend, crate::tools::Backend::Agent)
            });
            let native_coordination = bindings.registry.get(name).is_ok_and(|entry| {
                matches!(entry.backend, crate::tools::Backend::Coordination)
            });
            // 只投影可信原生委派的已知能力；不按名称过滤外部工具，也不改变历史句柄的控制入口。
            if restricted_unavailable && name == "delegate_tasks"
                && native_research
            {
                return false;
            }
            if inspection_unavailable && writing_unavailable && name == "agent_spawn"
                && native_coordination
            {
                return false;
            }
            (name != "mcp_tool_search" || self.extensions.policy.lazy_mcp_schemas)
                && (name != "side_context_read" || thread.is_side())
                && (if name=="scheduled_task_report_run"{crate::task_mode::dispatch::scheduled_root(thread).is_some()}else{!name.starts_with("scheduled_task_") || schedules_available})
                && (!matches!(name, "task_spawn" | "task_wait" | "task_channel_read") || goal_enabled)
                && (!matches!(name, "task_spawn" | "task_wait")
                    || cell.goal_role.load(Ordering::Acquire) == 1)
                && (!name.starts_with("goal_")
                    || (goal_enabled && (!matches!(name, "goal_update" | "goal_set_limits") || cell.depth == 0)))
                // 普通模型只看到一套委派；旧RPC与显式旧工具调用保留兼容。
                && !name.starts_with("workgroup_")
                && !matches!(name,"agent_spawn_configured"|"agent_wait_all"|"task_spawn")
                && (!exclusive
                    || !matches!(name,"agent_spawn"|"delegate_tasks"))
                && (!matches!(name, "agent_spawn" | "agent_spawn_configured")
                    || (cell.depth < self.limits.max_agent_depth
                        && self.limits.max_children_per_turn > 0))
                // Explicit research-agent extensions own the child lifecycle;
                // exposing the desktop facade as well creates two subtly
                // different spawn/wait contracts for the same Turn.
                && (self.extensions.agents.is_none()
                    || !matches!(name, "agent_spawn_configured" | "agent_wait_all"))
                && (name != "agent_report" || cell.depth > 0 || cell.handoff_worker.load(Ordering::Acquire))
                // 原文回取属于所有 Core 会话，不依赖桌面扩展状态。
                && (desktop_enabled || name=="scheduled_task_report_run" || matches!(name, "read_tool_result" | "read_history" | "read_conversation_context" | "tool_search") || !core_names.iter().any(|n| n == name))
                && config
                    .tool_allowlist
                    .as_ref()
                    .is_none_or(|a| a.iter().any(|n| n == name))
                && (!config.read_only
                    || bindings.tool(name).is_ok_and(|t| {
                        crate::agents::read_only_tool(name, &t.backend)
                            || matches!(
                                t.backend,
                                crate::tools::Backend::Builtin
                                    | crate::tools::Backend::Core
                                    | crate::tools::Backend::Command(_)
                            )
                    }))
        });
        if inspection_unavailable {
            for definition in &mut definitions {
                if definition["function"]["name"] == "agent_spawn"
                    && bindings.registry.get("agent_spawn").is_ok_and(|entry| {
                        matches!(entry.backend, crate::tools::Backend::Coordination)
                    })
                {
                    // 可写协作仍按原授权准入；模型不能把不可用只读分析冒充为可写任务。
                    definition["function"]["parameters"]["properties"]["intent"]["enum"] =
                        json!(["modify"]);
                    let description = definition["function"]["description"].as_str().unwrap_or("");
                    definition["function"]["description"] = json!(format!(
                        "{description} Read-only inspection is unavailable in this deployment. Do not use modify to bypass an inspection permission boundary."
                    ));
                }
            }
        }
        if !goal_enabled {
            for definition in &mut definitions {
                if definition["function"]["name"] == "ask_user_question"
                    && bindings
                        .registry
                        .get("ask_user_question")
                        .is_ok_and(|entry| matches!(entry.backend, crate::tools::Backend::Core))
                {
                    // 普通会话没有持久 Task 通道，不向模型声明无法履行的异步契约。
                    definition["function"]["parameters"]["properties"]["mode"]["enum"] =
                        json!(["wait"]);
                }
            }
        }
        let trusted_checks = self
            .workgroups
            .get()
            .is_some_and(|service| service.is_strict());
        for definition in &mut definitions {
            if definition["function"]["name"] == "agent_spawn"
                && bindings
                    .registry
                    .get("agent_spawn")
                    .is_ok_and(|entry| matches!(entry.backend, crate::tools::Backend::Coordination))
            {
                let guarantee =
                    &mut definition["function"]["parameters"]["properties"]["requireTrustedChecks"];
                guarantee["description"] = json!(if trusted_checks {
                    "A host-owned trusted verifier is configured. Set true only when that guarantee is required; child self-checks alone are not trusted verification."
                } else {
                    "No host-owned trusted verifier is configured in this deployment. Omit or use false. Child self-checks remain available and are reported without trusted-verification claims."
                });
                if !trusted_checks {
                    // 配置能力是稳定事实；不能暴露一个本部署必然拒绝的创建选项。
                    guarantee["enum"] = json!([false]);
                }
            }
        }
        if let Some(service) = self.workgroups.get() {
            for definition in &mut definitions {
                if definition["function"]["name"] == "workgroup_start" {
                    definition["function"]["parameters"]["properties"]["workers"]["maximum"] =
                        json!(service.policy().workers);
                }
            }
        }
        definitions
    }
    pub async fn inspect(&self, thread_id: &str) -> Result<Value> {
        let cell = self.cell(thread_id).await?;
        let state = cell.state.lock().await;
        // 休眠恢复、空白创建和分支可能早于部署发布。仅补齐空闲绑定，运行中的回合保留冻结目录。
        if state.active.is_none()
            && self.registry.deferred_tools_published()
            && !cell.research
            && !state.thread.is_read_only_side()
            && cell
                .bindings
                .read()
                .await
                .registry
                .mcp_generations()
                .is_empty()
        {
            let registry = self
                .managed_registry(&state.thread, cell.research)
                .map_err(invalid)?;
            cell.bindings.write().await.registry = registry;
        }
        let config = state
            .thread
            .turns
            .last()
            .filter(|_| state.active.is_some())
            .and_then(|t| t.configuration.clone())
            .unwrap_or_else(|| desktop(&state.thread).configuration);
        let thread = state.thread.clone();
        let active_turn_id = state.active.as_ref().map(|active| active.id.clone());
        drop(state);
        let live_processes = self.live_process_count(&thread).await;
        let definitions = self
            .authorized_tools(&cell, &config, thread.desktop.is_some(), &thread)
            .await;
        let authorized_names: Vec<_> = definitions
            .iter()
            .filter_map(|d| d["function"]["name"].as_str().map(str::to_owned))
            .collect();
        let compact = self.configuration_tool_menu(&config).compact;
        let mut headless_config = config.clone();
        headless_config.options.interaction_mode = areal_protocol::tasks::InteractionMode::Headless;
        let tools = self
            .apply_menu_visibility(&cell, &config, &thread, definitions.clone(), compact)
            .await;
        let headless_tools = self
            .apply_menu_visibility(&cell, &headless_config, &thread, definitions, compact)
            .await;
        let model_metadata = config
            .model
            .is_none()
            .then(|| {
                config
                    .default_model_revision
                    .as_deref()
                    .and_then(|revision| self.default_model_metadata(Some(revision)))
            })
            .flatten();
        Ok(
            json!({"modelName":model_metadata.as_ref().map(|(name, _)| name),"resolvedParameters":model_metadata.map(|(_, parameters)| super::catalog::merge_model_parameters(config.parameters.clone(), parameters)),"threadId":thread_id,"sessionId":thread.session_id,"parentThreadId":thread.parent_thread_id,
            "activeTurnId":active_turn_id,"configuration":config,
            "activeManagedProcessCount":live_processes,"hasLiveManagedProcesses":live_processes > 0,
            "instructionSnapshot":thread.turns.last().and_then(|t|t.instruction_snapshot.as_ref()),"instructionSources":["runtime/defaultOrClientSystem","profile","childTask","clientAppend","workspace/AGENTS.md"],"tools":tools,"headlessTools":headless_tools,"authorizedToolNames":authorized_names,"loadedSkills":thread.desktop.as_ref().map(|d| &d.loaded_skills),
            "contextCheckpoint":thread.context_checkpoint,"usage":thread.turns.last().and_then(|t| t.usage.as_ref()),
            "usageKnown":thread.turns.last().is_some_and(|t| t.usage.is_some()),
            "limits":{"historyBytes":self.limits.max_history_bytes,"contextBytes":self.limits.context_window_bytes},
            "runtime":self.runtime_capabilities()}),
        )
    }
    pub async fn find_request(&self, identity: &str, request_id: &str) -> Result<Value> {
        let mut management = self.management_receipts(identity, request_id).await;
        for id in self
            .desktop
            .request_index
            .threads(identity, request_id, None)
        {
            let cell = self.threads.read().await.get(&id).cloned();
            let matches = |thread: &Thread| {
                thread
                    .desktop
                    .iter()
                    .flat_map(|d| &d.receipts)
                    .filter(|r| r.identity == identity && r.request_id == request_id)
                    .cloned()
                    .collect::<Vec<_>>()
            };
            let records = if let Some(cell) = cell {
                matches(&cell.state.lock().await.thread)
            } else {
                matches(
                    &self
                        .store
                        .read_thread_record(&id)
                        .await
                        .map_err(|e| Error::Storage(e.to_string()))?,
                )
            };
            for receipt in &records {
                let mut v = json!(receipt);
                v["threadId"] = json!(id);
                normalize_thread_receipt(&mut v, &id)?;
                if receipt.method == "areal/thread/start" {
                    // 会话快照与创建回执原子提交，优先于未结算的日志标记。
                    management["data"]
                        .as_array_mut()
                        .unwrap()
                        .retain(|entry| entry["method"] != "areal/thread/start");
                }
                management["data"].as_array_mut().unwrap().push(v);
            }
        }
        management["data"]
            .as_array_mut()
            .unwrap()
            .extend(self.task_receipts(identity, request_id).await?);
        management["retention"] = json!("threadAndDeploymentLifetime");
        management["capacities"] =
            json!({"thread":1024,"management":4096,"submissionJournal":4096,"task":8192});
        Ok(management)
    }
    pub async fn request_status(
        &self,
        identity: &str,
        thread_id: &str,
        request_id: &str,
    ) -> Result<Value> {
        self.raw_cell(thread_id).await?;
        let mut records = self.find_request(identity, request_id).await?;
        records["capacity"] = json!(1024);
        records["data"]
            .as_array_mut()
            .unwrap()
            .retain(|entry| entry["threadId"] == thread_id || entry["state"].is_string());
        Ok(records)
    }

    pub(crate) async fn active_permissions(
        &self,
        cell: &Cell,
    ) -> anyhow::Result<areal_runtime_protocol::PermissionRequest> {
        if !cell.state.lock().await.thread.is_read_only_side()
            && let Some(scratch) = self.command_scratch(cell)
        {
            // 目录由可信 Core 创建，Runtime 再绑定和校验目录身份。
            std::fs::create_dir_all(scratch).context("cannot create task scratch")?;
        }
        let state = cell.state.lock().await;
        let configuration = state
            .active
            .as_ref()
            .and_then(|_| state.thread.turns.last())
            .and_then(|t| t.configuration.as_ref())
            .or_else(|| state.thread.desktop.as_ref().map(|d| &d.configuration));
        let workspace = configuration
            .and_then(|c| c.options.permission_preset)
            .is_some_and(|preset| preset != PermissionPreset::FullAccess);
        let readonly = configuration.is_some_and(|c| c.read_only);
        let side = state.thread.is_read_only_side();
        Ok(areal_runtime_protocol::PermissionRequest {
            read_roots: if side {
                let configuration = desktop(&state.thread).configuration;
                Some(
                    if state.thread.side_workspace_read()
                        && configuration
                            .tool_allowlist
                            .as_ref()
                            .is_some_and(|allowed| {
                                allowed.iter().any(|name| {
                                    crate::tools::side_file_tool(
                                        name,
                                        &crate::tools::registry::Backend::Builtin,
                                    )
                                })
                            })
                    {
                        vec!["workspace://repo".into()]
                    } else {
                        Vec::new()
                    },
                )
            } else if readonly || cell.research || workspace {
                Some(
                    vec!["workspace://repo".into(), self.scratch_uri(cell)]
                        .into_iter()
                        .filter(|p| {
                            p == "workspace://repo"
                                || self
                                    .runtime
                                    .as_ref()
                                    .is_some_and(|r| r.command_scratch.is_some())
                        })
                        .collect(),
                )
            } else {
                None
            },
            write_roots: if side {
                Some(Vec::new())
            } else if readonly {
                Some(
                    if self
                        .runtime
                        .as_ref()
                        .is_some_and(|r| r.command_scratch.is_some())
                    {
                        vec![self.scratch_uri(cell)]
                    } else {
                        Vec::new()
                    },
                )
            } else if workspace && !cell.research {
                Some(
                    vec!["workspace://repo".into(), self.scratch_uri(cell)]
                        .into_iter()
                        .filter(|p| {
                            p == "workspace://repo"
                                || self
                                    .runtime
                                    .as_ref()
                                    .is_some_and(|r| r.command_scratch.is_some())
                        })
                        .collect(),
                )
            } else {
                self.scope_permissions(cell).write_roots
            },
            network: crate::permissions::base_network_policy(configuration, side),
        })
    }
}

fn profile_workgroup_start(
    hash: &str,
    plan: crate::workgroup::Plan,
) -> crate::workgroup::service::Start {
    crate::workgroup::service::Start {
        request_id: format!("profile-workflow-{}", &hash[..32]),
        plan,
        workers: None,
        admission: Default::default(),
    }
}

fn normalize_thread_receipt(value: &mut Value, thread_id: &str) -> Result<()> {
    value["operation"] = json!({"requestId":value["requestId"],"method":value["method"],"target":{"kind":"thread","threadId":thread_id}});
    value["status"] = json!("completed");
    if value["method"] == "areal/thread/start" && value["result"]["turnId"].is_string() {
        value["turnId"] = value["result"]["turnId"].clone();
    }
    if value["method"] == "areal/thread/configure" {
        value["configurationHash"] = json!(digest(&value["result"])?);
        value["expectedRevision"] = json!(
            value["result"]["revision"]
                .as_u64()
                .and_then(|revision| revision.checked_sub(1))
        );
        value["resultingRevision"] = value["result"]["revision"].clone();
    }
    Ok(())
}

// 只接受工作区的直接子目录；已存在目录也必须拒绝符号链接。
pub(super) fn task_directory_target(workspace: &Path, cwd: &str) -> Result<std::path::PathBuf> {
    let workspace = workspace.canonicalize().map_err(invalid)?;
    let target = Path::new(cwd);
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.starts_with('.')
                && name.encode_utf16().count() <= 128
                && !name.contains(['/', '\\'])
        })
        .ok_or_else(|| invalid("invalid task directory name"))?;
    if target.parent() != Some(workspace.as_path()) || workspace.join(name) != target {
        return Err(invalid("task directory must be a direct workspace child"));
    }
    match std::fs::symlink_metadata(target) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(invalid("task directory must not be a symlink or file"));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(invalid(error)),
    }
    Ok(target.to_path_buf())
}
fn prepare_task_directory(target: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(target) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let metadata = std::fs::symlink_metadata(target)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(std::io::Error::other("task directory identity changed"));
    }
    Ok(())
}
