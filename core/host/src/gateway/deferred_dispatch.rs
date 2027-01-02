use super::*;
use crate::server::{
    ActivationOutcome,
    schedule_connection::{PreDispatchError, RpcFailure},
};
use areal_protocol::{
    desktop::{TurnSubmit, TurnSubmitIntent, TurnSubmitParams},
    submissions::{ExpectedSubmission, reconcile},
};

const SUBMIT: &str = "areal/turn/submit";
type Scope = (String, String, String);
fn accepted(result: &Value) -> Option<Phase> {
    let bounded = |id: &str| !id.trim().is_empty() && id.len() <= 128;
    let target = match (
        result["turn"]["id"].as_str(),
        result["queueItemId"].as_str(),
    ) {
        (Some(id), None) if bounded(id) => Target::TurnId(id.into()),
        (None, Some(id)) if bounded(id) && result["turn"].is_null() => {
            Target::QueueItemId(id.into())
        }
        _ => return None,
    };
    Some(Phase::Accepted { target })
}
fn response_phase(result: Result<Value>) -> Phase {
    match result {
        Ok(result) => accepted(&result).unwrap_or(Phase::Unknown),
        Err(error) => {
            let Some(failure) = error.downcast_ref::<RpcFailure>().filter(|f| {
                matches!(
                    f.0["data"]["outcome"]["kind"].as_str(),
                    Some("rejected" | "noMutation")
                )
            }) else {
                return Phase::Unknown;
            };
            let mut receipt = json!({});
            NativeCoreAdapter::project_receipt(
                &json!({"remote":{"method":"session.send"},"error":failure.0}),
                &mut receipt,
            );
            Phase::rejected(
                receipt["error"]["code"]
                    .as_str()
                    .unwrap_or("REQUEST_REJECTED"),
            )
        }
    }
}

// 仅此处将冻结的选择转换成 Core 原子请求。旧接口不能把配置和输入拆成两次提交。
fn submission(
    params: &RemoteSessionSendDeferredParams,
    state: &Value,
    has_delta: bool,
) -> Result<TurnSubmitParams> {
    // 纯消息可以采用本次观察到的版本，Core 仍须原子核对。配置变更只能使用客户端冻结的基线。
    let revision = state["configRevision"].as_u64().context("TARGET_CHANGED")?;
    ensure!(
        params
            .expected_config_revision
            .map_or(!has_delta, |expected| expected == revision),
        "TARGET_CHANGED"
    );
    let values = serde_json::to_value(params)?;
    Ok(TurnSubmitParams {
        submission: TurnSubmit {
            request_id: Uuid::new_v4().to_string(),
            thread_id: params.thread_id.clone(),
            expected_config_revision: revision,
            intent: TurnSubmitIntent::Message {
                input: send::rich_message_input(&params.text, &values)?,
                command: None,
            },
        },
        model: serde_json::from_value(values["model"].clone())?,
        parameters: serde_json::from_value(values["parameters"].clone())?,
        options: serde_json::from_value(values["options"].clone())?,
    })
}

impl Host {
    pub(in crate::server) fn resume_deferred(self: &Rc<Self>, project: Option<&str>) {
        if !self.gateway.deferred_enabled() || !self.journal.deferred_demand(project) {
            return;
        }
        for key in self.journal.deferred_heads(project) {
            self.start_deferred_head(key);
        }
    }
    // 同项目其他线程可能正在等待换代。一个队首的进展不能唤醒所有退避中的请求。
    pub(super) fn advance_deferred(self: &Rc<Self>, key: &Key) {
        if let Some(head) = self
            .journal
            .deferred_heads(Some(&key.execution_project_id))
            .into_iter()
            .find(|head| head.thread_id == key.thread_id)
        {
            self.start_deferred_head(head);
        }
    }
    fn start_deferred_head(self: &Rc<Self>, key: Key) {
        self.gateway
            .deferred_host
            .get_or_init(|| Rc::downgrade(self));
        if self.stop.borrow().is_some() || self.stop_admission.exiting.get() {
            return;
        }
        // 直到准备句柄和浏览器预留释放后才交接。期间任意次唤醒合并为一次重读队首。
        let slot = (key.execution_project_id.clone(), key.thread_id.clone());
        let mut workers = self.gateway.deferred_workers.borrow_mut();
        if let Some(wake) = workers.get_mut(&slot) {
            *wake = true;
            return;
        }
        workers.insert(slot.clone(), false);
        let host = self.clone();
        tokio::task::spawn_local(async move {
            if let Ok(row) = host.journal.deferred(&key, Action::Read).await {
                match row.phase {
                    Phase::Stored => host.prepare_deferred(row).await,
                    Phase::Unknown => host.reconcile_deferred(&row).await,
                    _ => {}
                }
            }
            let wake = host.gateway.deferred_workers.borrow_mut().remove(&slot);
            if wake == Some(true) {
                host.advance_deferred(&key);
            }
        });
    }
    fn revalidate_deferred(&self, row: &Row) -> Result<Authority> {
        ensure!(gateway_owner::now_ms() < row.expires_at_ms, "EXPIRED");
        let input = row.input.as_ref().context("INVALID_PARAMS")?;
        let auth = self
            .deferred_submit_authority(&row.key, &row.logical_project_id, &input.params)
            .context("FORBIDDEN")?;
        ensure!(
            auth.revision == input.grant_revision && auth.source == input.source,
            "FORBIDDEN"
        );
        ensure!(
            self.registration_digest(&auth, &row.key)
                .context("TARGET_CHANGED")?
                == input.registration_digest,
            "TARGET_CHANGED"
        );
        Ok(auth)
    }
    fn scope_current(&self, id: &str, scope: &Scope) -> bool {
        self.ready_generation(id).as_ref() == Some(&scope.1)
            && self
                .slots
                .borrow()
                .get(id)
                .is_some_and(|slot| slot.live_idle_stop.is_none())
            && self
                .schedules
                .connections
                .shared_identity(self, id)
                .as_ref()
                .ok()
                == Some(scope)
    }
    async fn deferred_rpc(
        &self,
        id: &str,
        scope: &Scope,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        self.schedules
            .connections
            .remote_request(self, id, (&scope.0, &scope.1, &scope.2), method, params)
            .await
    }
    async fn prepare_deferred(self: &Rc<Self>, stored: Row) {
        let key = &stored.key;
        let Ok(row) = self
            .journal
            .deferred(key, Action::Claim(stored.receipt_sequence))
            .await
        else {
            return;
        };
        self.changed();
        if matches!(row.phase, Phase::Preparing) {
            let mut settlement = None;
            let result = match self.dispatch_deferred(&row).await {
                Ok(result) => result,
                Err(error) => {
                    // 派发之后只有令牌持有者能结算；取消抢先写入时不覆盖其结果。
                    let Ok(current) = self.journal.deferred(key, Action::Read).await else {
                        return;
                    };
                    if current.receipt_sequence != row.receipt_sequence {
                        return;
                    }
                    let cause = self.revalidate_deferred(&current).err().unwrap_or(error);
                    let reason = cause.to_string();
                    let expired = gateway_owner::now_ms() >= current.expires_at_ms;
                    settlement = cause
                        .downcast_ref::<crate::journal::PendingTarget>()
                        .map(|pending| pending.0.clone());
                    let action = if !expired
                        && (settlement.is_some()
                            || matches!(reason.as_str(), "RECONNECTING" | "RESYNC_REQUIRED"))
                    {
                        Action::Release(row.receipt_sequence)
                    } else {
                        let code = if expired {
                            "EXPIRED"
                        } else {
                            error_code(&reason)
                        };
                        Action::Finish(
                            Completion::BeforeDispatch(row.receipt_sequence),
                            Phase::rejected(code),
                        )
                    };
                    let Ok(result) = self.journal.deferred(key, action).await else {
                        return;
                    };
                    self.changed();
                    result
                }
            };
            if matches!(result.phase, Phase::Stored) && self.stop.borrow().is_none() {
                // 全局连接变化与本线程的准入阻塞无关，退避期间仍持有工作槽。
                let fallback = Duration::from_secs(2);
                if let Some(wake) = settlement {
                    let _ = tokio::time::timeout(fallback, wake.notified()).await;
                } else {
                    tokio::time::sleep(fallback).await;
                }
            }
        }
        if self.stop.borrow().is_none() && !self.stop_admission.exiting.get() {
            self.advance_deferred(key);
        }
    }
    async fn dispatch_deferred(self: &Rc<Self>, row: &Row) -> Result<Row> {
        let key = &row.key;
        let id = &key.execution_project_id;
        self.revalidate_deferred(row)?;
        ensure!(
            self.slots
                .borrow()
                .get(id)
                .is_some_and(|s| s.state != "stopping" || s.live_idle_stop.is_some()),
            "RECONNECTING"
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let generation = match self
            .activate_project_normal(id, deadline)
            .await
            .context("RECONNECTING")?
        {
            ActivationOutcome::Ready {
                service_generation, ..
            } => service_generation,
            ActivationOutcome::Pending { .. } => anyhow::bail!("RECONNECTING"),
            ActivationOutcome::Blocked { error_code, .. } => {
                anyhow::bail!(error_code.unwrap_or("CORE_UNAVAILABLE"))
            }
        };
        // 启动等待期间取消、过期或所有者切换都可能使原领取失效。
        let current = self.journal.deferred(key, Action::Read).await?;
        ensure!(
            current.receipt_sequence == row.receipt_sequence
                && matches!(current.phase, Phase::Preparing),
            "COMMAND_CONFLICT"
        );
        let auth = self.revalidate_deferred(&current)?;
        self.check_thread_binding(&auth, key)
            .await
            .context("TARGET_CHANGED")?;
        let connections = &self.schedules.connections;
        let scope = connections
            .shared_identity(self, id)
            .context("RECONNECTING")?;
        ensure!(generation == scope.1, "RECONNECTING");
        let status = self
            .deferred_rpc(id, &scope, "areal/server/status", json!({}))
            .await
            .context("RECONNECTING")?;
        ensure!(
            status["executionReady"] == true
                && status["acceptingWork"] == true
                && status["draining"] != true
                && status["closed"] != true
                && status["runtime"]["runtimeEpoch"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty())
                && status["runtime"]["admissionOpen"] == true
                && status["runtime"]["recovery"].is_null()
                && status["runtime"]["state"] != "unavailable",
            "RECONNECTING"
        );
        let caps = self
            .deferred_rpc(id, &scope, "areal/capabilities", json!({}))
            .await
            .context("RECONNECTING")?;
        let features = &caps["features"];
        let params = &row.input.as_ref().context("INVALID_PARAMS")?.params;
        let has_delta =
            params.model.is_some() || params.parameters.is_some() || params.options.is_some();
        if let Some(options) = &params.options {
            ensure!(
                features["permissionPresets"] == true
                    && (!matches!(options.permission_preset, Preset::Value3)
                        || features["permissionFullAccess"] == true),
                "CORE_INCOMPATIBLE"
            );
        }
        ensure!(
            features["ordinaryTurnSubmit"] == true
                && (!has_delta || features["atomicTurnSubmitConfig"] == true)
                && features["atomicObserveOwnership"] == true
                && caps["methods"]
                    .as_array()
                    .is_some_and(|m| [SUBMIT, "areal/request/read"]
                        .iter()
                        .all(|name| m.iter().any(|v| v == name))),
            "CORE_INCOMPATIBLE"
        );
        let binding = serde_json::from_value(features["threadCreationJournal"]["binding"].clone())
            .context("CORE_INCOMPATIBLE")?;
        let preparation_error = |error| {
            if self.scope_current(id, &scope) {
                error
            } else {
                fail("RECONNECTING")
            }
        };
        let (observed, _, _observation) = connections
            .remote_observe(self, id, &generation, &key.thread_id)
            .await
            .map_err(preparation_error)?;
        let state = projection::snapshot(
            &observed["thread"],
            &observed["ownership"],
            &[
                id.clone(),
                scope.0.clone(),
                generation.clone(),
                key.thread_id.clone(),
            ],
            features,
        )
        .context("TARGET_CHANGED")?;
        ensure!(
            state["ownership"]["kind"] == "ordinary",
            "TASK_CONTROL_REQUIRED"
        );
        let typed = submission(params, &state, has_delta)?;
        let params = serde_json::to_value(&typed)?;
        let mut execution = if auth.local || self.gateway.workbench.backend_has_source(&auth.source)
        {
            self.gateway
                .workbench
                .prepare_observed_execution(
                    self,
                    &key.command_id.to_string(),
                    id,
                    SUBMIT,
                    params.clone(),
                    Some(&observed["thread"]),
                )
                .await
                .map_err(preparation_error)?
        } else {
            None
        };
        ensure!(
            execution
                .as_ref()
                .is_none_or(|e| e.params == params && e.source == auth.source),
            "TARGET_CHANGED"
        );
        connections
            .workbench_core_admit(self, id, None, SUBMIT, &params)
            .await
            .map_err(preparation_error)?;
        self.check_send_recovery(id).await.map_err(|error| {
            // 项目停止或启动的回执仍待结算，保留输入，下次仍由恢复检查裁决。
            if error
                .downcast_ref::<crate::wire::Error>()
                .is_some_and(|e| e.code == "admissionUnknown")
            {
                fail("RECONNECTING")
            } else {
                preparation_error(error)
            }
        })?;
        self.check_thread_binding(&auth, key)
            .await
            .context("TARGET_CHANGED")?;
        let gate = self.gate(id)?;
        let _guard = gate.read().await;
        self.revalidate_deferred(row)?;
        self.admission().map_err(|_| fail("RECONNECTING"))?;
        ensure!(self.scope_current(id, &scope), "RECONNECTING");
        let fence = Fence {
            request_id: Uuid::parse_str(&typed.submission.request_id)?,
            method: SUBMIT.into(),
            digest: storage::digest(&serde_json::to_vec(&typed)?),
            store_binding: binding,
            service_id: scope.0.clone(),
            generation,
            ownership_token: Uuid::new_v4(),
        };
        let token = fence.ownership_token;
        self.journal
            .deferred(key, Action::Dispatch(row.receipt_sequence, Box::new(fence)))
            .await?;
        self.changed();
        #[cfg(test)]
        if let Some(hook) = self.gateway.before_deferred_rpc.take() {
            hook(self);
        }
        let action = if let Err(error) = self.revalidate_deferred(row).and_then(|_| {
            crate::server::worktree_catalog::domain::allow_send(self, id, &key.thread_id)
                .context("RESOURCE_UNAVAILABLE")
        }) {
            Action::Finish(
                Completion::Dispatched(token),
                Phase::rejected(&error.to_string()),
            )
        } else if !self.scope_current(id, &scope) || self.admission().is_err() {
            Action::ReleaseUnsent(token)
        } else {
            let response = if let Some(prepared) = &mut execution {
                prepared.dispatch().await
            } else {
                self.deferred_rpc(id, &scope, SUBMIT, params).await
            };
            if let Err(error) = &response
                && let Some(before) = error.downcast_ref::<PreDispatchError>()
            {
                if before.retry || !self.scope_current(id, &scope) {
                    Action::ReleaseUnsent(token)
                } else {
                    Action::Finish(
                        Completion::Dispatched(token),
                        Phase::rejected(error_code(&error.to_string())),
                    )
                }
            } else {
                Action::Finish(Completion::Dispatched(token), response_phase(response))
            }
        };
        self.finish_deferred(key, action).await
    }
    async fn finish_deferred(self: &Rc<Self>, key: &Key, action: Action) -> Result<Row> {
        let row = self.journal.deferred(key, action).await?;
        self.changed();
        if row.cancel_requested && matches!(row.phase, Phase::Accepted { .. }) {
            self.forward_deferred_cancel(&row);
        }
        Ok(row)
    }
    async fn deferred_store(&self, row: &Row) -> Result<Scope> {
        let id = &row.key.execution_project_id;
        let fence = row.fence.as_ref().context("INVALID_RESPONSE")?;
        let scope = self.schedules.connections.shared_identity(self, id)?;
        ensure!(scope.0 == fence.service_id, "TARGET_CHANGED");
        let caps = self
            .deferred_rpc(id, &scope, "areal/capabilities", json!({}))
            .await?;
        let binding = &caps["features"]["threadCreationJournal"]["binding"];
        ensure!(
            binding["identity"] == fence.store_binding.identity
                && binding["journalEpoch"] == fence.store_binding.journal_epoch,
            "TARGET_CHANGED"
        );
        Ok(scope)
    }
    pub(super) async fn reconcile_deferred(self: &Rc<Self>, row: &Row) {
        let Some(fence) = &row.fence else { return };
        let key = &row.key;
        let id = &key.execution_project_id;
        // 冷恢复只唤醒原项目读取原请求，不重放提交。
        if self.ready_generation(id).is_none() && self.journal.deferred_demand(Some(id)) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            let Ok(ActivationOutcome::Ready { .. }) =
                self.activate_project_normal(id, deadline).await
            else {
                return;
            };
        }
        let Ok(scope) = self.deferred_store(row).await else {
            return;
        };
        let params = json!({"requestId":fence.request_id,"threadId":key.thread_id});
        let Ok(read) = self
            .deferred_rpc(id, &scope, "areal/request/read", params.clone())
            .await
        else {
            return;
        };
        let expected = ExpectedSubmission {
            method: fence.method.clone(),
            params,
            operation: None,
            digest: Some(fence.digest.clone()),
            identity: Some(fence.store_binding.identity.clone()),
            strict: true,
        };
        if let Some(receipt) = reconcile(&expected, &read, &Value::Null, Some(&key.thread_id))
            && receipt["status"] == "completed"
            && let Some(phase) = accepted(&receipt["result"])
            && self.scope_current(id, &scope)
            && self
                .finish_deferred(
                    key,
                    Action::Finish(Completion::Dispatched(fence.ownership_token), phase),
                )
                .await
                .is_ok()
        {
            self.advance_deferred(key);
        }
    }
    pub(super) fn forward_deferred_cancel(self: &Rc<Self>, row: &Row) {
        let host = self.clone();
        let row = row.clone();
        tokio::task::spawn_local(async move {
            let _ = host.cancel_target(&row).await;
        });
    }
    async fn cancel_target(&self, row: &Row) -> Result<()> {
        let Phase::Accepted { target } = &row.phase else {
            return Ok(());
        };
        let key = &row.key;
        let id = &key.execution_project_id;
        let capability = match target {
            Target::TurnId(_) => "interrupt",
            Target::QueueItemId(_) => "submit",
        };
        let auth = self.deferred_authority(key, &row.logical_project_id, capability)?;
        self.check_thread_binding(&auth, key).await?;
        let scope = self.deferred_store(row).await?;
        let (observed, _, _lease) = self
            .schedules
            .connections
            .remote_observe(self, id, &scope.1, &key.thread_id)
            .await?;
        ensure!(
            observed["ownership"]["kind"] == "ordinary"
                && observed["thread"]["id"] == key.thread_id,
            "TARGET_CHANGED"
        );
        let (method, params) = match target {
            Target::TurnId(turn) => {
                ensure!(
                    observed["thread"]["turns"]
                        .as_array()
                        .is_some_and(|turns| turns
                            .iter()
                            .rev()
                            .find(|v| v["status"] == "inProgress")
                            .is_some_and(|v| v["id"] == *turn)),
                    "TARGET_CHANGED"
                );
                (
                    "turn/interrupt",
                    json!({"threadId":key.thread_id,"turnId":turn,"admissionGuard":{"ordinarySession":true}}),
                )
            }
            Target::QueueItemId(item) => {
                let queue = &observed["thread"]["desktop"]["queue"];
                ensure!(
                    queue["items"].as_array().is_some_and(|items| items
                        .iter()
                        .any(|v| v["id"] == *item && v["status"] == "pending")),
                    "TARGET_CHANGED"
                );
                (
                    "areal/queue/remove",
                    json!({"requestId":Uuid::new_v4(),"threadId":key.thread_id,"queueItemId":item,"expectedRevision":queue["revision"].as_u64().context("TARGET_CHANGED")?}),
                )
            }
        };
        self.deferred_authority(key, &row.logical_project_id, capability)?;
        self.deferred_rpc(id, &scope, method, params).await?;
        Ok(())
    }
}
