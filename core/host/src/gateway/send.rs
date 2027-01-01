use super::*;
use serde::Deserialize;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    creation_command_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_config_revision: Option<u64>,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enqueue: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attachments: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    conversation_quotes: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mcp_content: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_parts: Option<Vec<areal_protocol::ContextPart>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<Value>,
}

struct FifoSlotGuard {
    entry: Rc<gateway_owner::PendingCreationEntry>,
    command: String,
}
impl Drop for FifoSlotGuard {
    fn drop(&mut self) {
        let mut fifo = self.entry.fifo.borrow_mut();
        if let Some(pos) = fifo.iter().position(|(id, _)| id == &self.command) {
            fifo.remove(pos);
        }
        drop(fifo);
        self.entry.fifo_notify.notify_waiters();
    }
}
#[derive(Serialize)]
struct Semantic<'a> {
    method: &'a str,
    #[serde(flatten)]
    params: &'a Message,
}
impl NativeSession<'_> {
    pub(super) async fn send_session(
        &self,
        project: &str,
        generation: &str,
        request: &Value,
    ) -> Result<Value> {
        ensure!(
            exact(
                &request["context"],
                &[
                    "projectId",
                    "gatewayGeneration",
                    "grantRevision",
                    "serviceGeneration"
                ]
            ),
            "INVALID_PARAMS"
        );
        ensure!(
            request["params"]
                .get("enqueue")
                .is_none_or(Value::is_boolean)
                && request["params"]
                    .get("expectedTurnId")
                    .is_none_or(Value::is_string)
                && request["params"]
                    .get("command")
                    .is_none_or(Value::is_object)
                && request["params"]
                    .get("contextParts")
                    .is_none_or(|parts| self.gui_write && parts.is_array()),
            "INVALID_PARAMS"
        );
        let mut params: Message =
            serde_json::from_value(request["params"].clone()).context("INVALID_PARAMS")?;
        if let Some(reference) = &params.command {
            ensure!(
                self.gui_write && params.enqueue.is_none() && params.expected_turn_id.is_none(),
                "INVALID_PARAMS"
            );
            crate::server::session_commands::validate_plugin_command(reference)?;
        }
        if let Some(creation_id) = params.creation_command_id.as_mut() {
            *creation_id = creation_id.to_ascii_lowercase();
            ensure!(
                creation_id.len() == 36
                    && uuid::Uuid::parse_str(creation_id).is_ok()
                    && params.thread_id.is_none()
                    && params.expected_config_revision.is_none(),
                "INVALID_PARAMS"
            );
        } else {
            ensure!(
                params
                    .thread_id
                    .as_deref()
                    .is_some_and(|id| !id.is_empty() && id.len() <= 128)
                    && params
                        .expected_config_revision
                        .is_some_and(|rev| rev <= 9_007_199_254_740_991),
                "INVALID_PARAMS"
            );
        }
        ensure!(
            (self.gui_write
                || (params.attachments.is_none()
                    && params.conversation_quotes.is_none()
                    && params.mcp_content.is_none()
                    && !params.text.trim().is_empty()))
                && params.text.len() <= 64 * 1024
                && params
                    .expected_turn_id
                    .as_ref()
                    .is_none_or(|id| id.len() <= 128),
            "INVALID_PARAMS"
        );
        params.expected_turn_id = params.expected_turn_id.filter(|id| !id.is_empty());
        // 与桌面 Main 的 messageInput 同一套组装与上限；提前算出，非法输入不进 journal。
        message_input(&params).context("INVALID_PARAMS")?;
        let command = text(request, "commandId")?.to_ascii_lowercase();
        ensure!(command.len() == 36, "INVALID_PARAMS");
        uuid::Uuid::parse_str(&command).map_err(|_| fail("INVALID_PARAMS"))?;
        let digest = areal_local_service::storage::digest(&serde_json::to_vec(&Semantic {
            method: "session.send",
            params: &params,
        })?);
        self.authorize(Some(project), "submit")?;
        if let Some(record) = self.command_record(project, &command).await? {
            ensure!(
                record["remote"]["method"] == "session.send"
                    && record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), &command).await;
        }
        let result = if let Some(creation_id) = params.creation_command_id.clone() {
            self.admit_send_bound_to_creation(
                project,
                generation,
                request,
                &params,
                &creation_id,
                &command,
                &digest,
            )
            .await
        } else {
            self.admit_send(project, generation, request, &params, &command, &digest)
                .await
        };
        if result.is_err() {
            self.authorize(Some(project), "submit")?;
            if let Some(record) = self.command_record(project, &command).await? {
                ensure!(
                    record["remote"]["semanticDigest"] == digest,
                    "COMMAND_CONFLICT"
                );
                return self.command_result(project, Some(&record), &command).await;
            }
        }
        result
    }
    #[expect(
        clippy::too_many_arguments,
        reason = "首条消息按创建标识、代际和请求摘要准入"
    )]
    async fn admit_send_bound_to_creation(
        &self,
        project: &str,
        generation: &str,
        request: &Value,
        params: &Message,
        creation_id: &str,
        command: &str,
        digest: &str,
    ) -> Result<Value> {
        ensure!(
            request["context"]["gatewayGeneration"] == self.generation
                && request["context"]["grantRevision"] == self.grant["revision"]
                && request["context"]["serviceGeneration"] == generation,
            "RESYNC_REQUIRED"
        );
        if let Some(entry) = self.host.gateway.get_pending_creation(
            &self.host_peer,
            &self.peer,
            project,
            creation_id,
        ) {
            ensure!(
                entry.host_peer == self.host_peer && entry.device_peer == self.peer,
                "FORBIDDEN"
            );
            // 并发重试同一 commandId：先校验摘要，不重复入队，等队内原槽结算后回读权威回执。
            let already_queued = {
                let mut fifo = entry.fifo.borrow_mut();
                if let Some((_, existing_digest)) = fifo.iter().find(|(id, _)| id == command) {
                    ensure!(existing_digest == digest, "COMMAND_CONFLICT");
                    true
                } else {
                    fifo.push_back((command.to_owned(), digest.to_owned()));
                    false
                }
            };
            if already_queued {
                loop {
                    let notified = entry.fifo_notify.notified();
                    if !entry.fifo.borrow().iter().any(|(id, _)| id == command) {
                        break;
                    }
                    notified.await;
                }
                if let Some(record) = self.command_record(project, command).await? {
                    ensure!(
                        record["remote"]["method"] == "session.send"
                            && record["remote"]["semanticDigest"] == digest,
                        "COMMAND_CONFLICT"
                    );
                    return self.command_result(project, Some(&record), command).await;
                }
                // 首个并发请求在未落盘前失败，按创建结果继续结算。
            }
            let _slot = (!already_queued).then(|| FifoSlotGuard {
                entry: entry.clone(),
                command: command.to_owned(),
            });
            // 等待绑定的 session.create 结算（接受 / 明确拒绝 / 未知）。
            let outcome = loop {
                let notified = entry.notify.notified();
                let current = entry.outcome.borrow().clone();
                if !matches!(current, gateway_owner::PendingCreationOutcome::InFlight) {
                    break current;
                }
                notified.await;
            };
            let resolved_creation = match outcome {
                gateway_owner::PendingCreationOutcome::Accepted {
                    thread_id,
                    execution_project,
                } => Some((thread_id, execution_project)),
                gateway_owner::PendingCreationOutcome::Rejected { .. } => {
                    // 建会已明确拒绝，本次 send 尚未派发给 Core，返回确定性 CREATION_FAILED。
                    anyhow::bail!("CREATION_FAILED");
                }
                gateway_owner::PendingCreationOutcome::Unknown
                | gateway_owner::PendingCreationOutcome::InFlight => {
                    // 建会结果未知时不可毒化为终态失败，优先查持久日志并尝试对账；
                    // 本次 send 尚未派发给 Core，若原建会仍未确认则返回确定性 SUBMISSION_PENDING。
                    let Some(creation) = self.command_record(project, creation_id).await? else {
                        anyhow::bail!("SUBMISSION_PENDING");
                    };
                    ensure!(
                        creation["remote"]["method"] == "session.create",
                        "TARGET_CHANGED"
                    );
                    let reconciled = if creation.get("admissionState").is_none() {
                        self.reconcile_creation(project, &creation).await?
                    } else {
                        creation
                    };
                    self.host.gateway.resolve_pending_creation_from_record(
                        &self.host_peer,
                        &self.peer,
                        project,
                        creation_id,
                        &reconciled,
                    );
                    match reconciled["admissionState"].as_str() {
                        Some("accepted") => {
                            let thread_id = reconciled["threadId"]
                                .as_str()
                                .filter(|id| !id.is_empty())
                                .context("SUBMISSION_PENDING")?
                                .to_owned();
                            let execution_project =
                                reconciled["receipt"]["result"]["executionProjectId"]
                                    .as_str()
                                    .filter(|id| !id.is_empty())
                                    .unwrap_or(project)
                                    .to_owned();
                            Some((thread_id, execution_project))
                        }
                        Some("rejected") => anyhow::bail!("CREATION_FAILED"),
                        _ => anyhow::bail!("SUBMISSION_PENDING"),
                    }
                }
            };
            if let Some((thread_id, execution_project)) = resolved_creation {
                // 严格 FIFO：依次等待成为队首后再向 Core 提交，确保 turnId 与 queueItemId 顺序确定。
                if _slot.is_some() {
                    loop {
                        let notified = entry.fifo_notify.notified();
                        if entry
                            .fifo
                            .borrow()
                            .front()
                            .is_none_or(|(head, _)| head == command)
                        {
                            break;
                        }
                        notified.await;
                    }
                }
                // 等待建会或 FIFO 排队期间服务或网关代际发生漂移时，必须拒绝陈旧请求，不得切到新代际派发。
                self.authorize(Some(project), "submit")?;
                let (_, current_project_generation) = self.project(project)?;
                ensure!(current_project_generation == generation, "RESYNC_REQUIRED");
                let target_project = if execution_project.is_empty() {
                    project
                } else {
                    execution_project.as_str()
                };
                if let Some(record) = self.command_record(target_project, command).await? {
                    ensure!(
                        record["remote"]["method"] == "session.send"
                            && record["remote"]["semanticDigest"] == digest,
                        "COMMAND_CONFLICT"
                    );
                    return self
                        .command_result(target_project, Some(&record), command)
                        .await;
                }
                let target_generation = if target_project == project {
                    generation.to_owned()
                } else {
                    self.authorize(Some(target_project), "submit")?;
                    self.project(target_project)?.1
                };
                let mut resolved = params.clone();
                resolved.thread_id = Some(thread_id);
                return self
                    .admit_send(
                        target_project,
                        &target_generation,
                        request,
                        &resolved,
                        command,
                        digest,
                    )
                    .await;
            }
        }
        // 已完成的 session.create 不在内存表时，从持久化命令日志核对原创建结果。
        let Some(creation) = self.command_record(project, creation_id).await? else {
            anyhow::bail!("TARGET_CHANGED");
        };
        ensure!(
            creation["remote"]["method"] == "session.create",
            "TARGET_CHANGED"
        );
        let creation = if creation.get("admissionState").is_none() {
            self.reconcile_creation(project, &creation).await?
        } else {
            creation
        };
        match creation["admissionState"].as_str() {
            Some("accepted") => {
                let thread_id = creation["threadId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .context("SUBMISSION_PENDING")?
                    .to_owned();
                self.authorize(Some(project), "submit")?;
                let (_, current_project_generation) = self.project(project)?;
                ensure!(current_project_generation == generation, "RESYNC_REQUIRED");
                let target_project = creation["receipt"]["result"]["executionProjectId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .unwrap_or(project);
                let target_generation = if target_project == project {
                    generation.to_owned()
                } else {
                    self.authorize(Some(target_project), "submit")?;
                    self.project(target_project)?.1
                };
                let mut resolved = params.clone();
                resolved.thread_id = Some(thread_id);
                self.admit_send(
                    target_project,
                    &target_generation,
                    request,
                    &resolved,
                    command,
                    digest,
                )
                .await
            }
            Some("rejected") => {
                anyhow::bail!("CREATION_FAILED");
            }
            _ => {
                anyhow::bail!("SUBMISSION_PENDING");
            }
        }
    }
    async fn admit_send(
        &self,
        project: &str,
        generation: &str,
        request: &Value,
        params: &Message,
        command: &str,
        digest: &str,
    ) -> Result<Value> {
        let thread_id = params.thread_id.as_deref().context("INVALID_PARAMS")?;
        ensure!(
            request["context"]["gatewayGeneration"] == self.generation
                && request["context"]["grantRevision"] == self.grant["revision"]
                && (request["context"]["serviceGeneration"] == generation
                    || (params.creation_command_id.is_some()
                        && request["context"]["projectId"] != project)),
            "RESYNC_REQUIRED"
        );
        let (id, current_generation) = self.project(project)?;
        ensure!(current_generation == generation, "RESYNC_REQUIRED");
        crate::server::worktree_catalog::domain::allow_send(&self.host, &id, thread_id)?;
        let scope = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        ensure!(scope.1 == generation, "RESYNC_REQUIRED");
        let caps = self.capabilities(project, generation).await?;
        let submit = params.command.is_some()
            || (params.enqueue != Some(false) && caps["features"]["ordinaryTurnSubmit"] == true);
        // 先固定未决操作身份。观察之后才准入的 steer 不能借用旧观察绕过日志屏障。
        let prior_steer = if submit {
            self.host
                .journal
                .pending_read(&id)
                .await?
                .into_iter()
                .find(|row| {
                    row["method"] == "areal/queue/steer" && row["params"]["threadId"] == thread_id
                })
        } else {
            None
        };
        // 普通消息由 Core 在准入锁内选择启动或排队，观察到的活动轮次可能已经结束。
        let (observed, _, _observation) = self
            .host
            .schedules
            .connections
            .remote_observe(&self.host, &id, generation, thread_id)
            .await?;
        let state = projection::snapshot(
            &observed["thread"],
            &observed["ownership"],
            &[
                project.to_owned(),
                scope.0.clone(),
                scope.1.clone(),
                thread_id.to_owned(),
            ],
            &caps["features"],
        )?;
        let expected_config_revision = match params.expected_config_revision {
            Some(revision) => revision,
            None => state["configRevision"].as_u64().unwrap_or(0),
        };
        let active = state["activeTurnId"].as_str();
        let enqueue = !submit && params.enqueue.unwrap_or(active.is_some());
        let expected_turn = if params.enqueue.is_some() {
            params.expected_turn_id.as_deref()
        } else {
            active
        };
        let (method, feature) = if submit {
            ("areal/turn/submit", "ordinaryTurnSubmit")
        } else if enqueue {
            ("areal/turn/enqueue", "turnEnqueueAdmissionGuard")
        } else {
            ("areal/turn/start", "turnStartAdmissionGuard")
        };
        ensure!(
            caps["features"][feature] == true
                && caps["features"]["atomicObserveOwnership"] == true
                && caps["features"]["threadCreationJournal"]["binding"].is_object()
                && caps["methods"]
                    .as_array()
                    .is_some_and(|methods| [method, "areal/request/read"]
                        .iter()
                        .all(|required| methods.iter().any(|method| method == required))),
            "CORE_INCOMPATIBLE"
        );
        let operation = uuid::Uuid::new_v4().to_string();
        let input = message_input(params)?;
        let (native, native_bytes) = if submit {
            let typed: areal_protocol::desktop::TurnSubmitParams = serde_json::from_value(json!({
                "requestId":operation,"threadId":thread_id,
                "expectedConfigRevision":expected_config_revision,
                "intent":{"type":"message","input":input,"command":params.command},
            }))?;
            (serde_json::to_value(&typed)?, serde_json::to_vec(&typed)?)
        } else {
            let mut guard =
                json!({"ordinarySession":true,"configRevision":expected_config_revision});
            if enqueue {
                guard["expectedTurnId"] = json!(expected_turn);
            }
            let typed: areal_protocol::desktop::TurnStart = serde_json::from_value(json!({
                "requestId":operation,"threadId":thread_id,"input":input,
                "expectedConfigRevision":expected_config_revision,"admissionGuard":guard,
            }))?;
            (serde_json::to_value(&typed)?, serde_json::to_vec(&typed)?)
        };
        let mut execution = if !crate::server::cloud_sessions::CloudSessions::is_virtual(&id)
            && self.uses_workbench_execution()
        {
            self.host
                .gateway
                .workbench
                .prepare_observed_execution(
                    &self.host,
                    &self.connection,
                    &id,
                    method,
                    native.clone(),
                    Some(&observed["thread"]),
                )
                .await?
        } else {
            None
        };
        if let Some(prepared) = &execution {
            ensure!(prepared.params == native, "INVALID_RESPONSE");
        }
        self.authorize(Some(project), "submit")?;
        if let Some(record) = self.command_record(project, command).await? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), command).await;
        }
        ensure!(
            self.host
                .schedules
                .connections
                .shared_identity(&self.host, &id)?
                == scope,
            "RESYNC_REQUIRED"
        );
        ensure!(
            state["ownership"]["kind"] == "ordinary",
            "TASK_CONTROL_REQUIRED"
        );
        if enqueue {
            ensure!(
                expected_turn.is_some() && active == expected_turn,
                "TARGET_CHANGED"
            );
        } else if !submit {
            ensure!(active.is_none() && state["status"] == "idle", "TURN_BUSY");
            // 旧 Core 的 guarded enqueue 必须绑定活动轮次，不能在空闲间隙越过待处理项。
            if state["queue"]["pendingCount"] != 0 {
                ensure!(params.enqueue == Some(false), "CORE_INCOMPATIBLE");
                anyhow::bail!("TARGET_CHANGED");
            }
        }
        ensure!(
            if params.creation_command_id.is_some() {
                state["configRevision"].as_u64().unwrap_or(0) == expected_config_revision
            } else {
                state["configRevision"] == expected_config_revision
            },
            "TARGET_CHANGED"
        );
        let native_digest = areal_local_service::storage::digest(&native_bytes);
        let mut record = json!({"method":method,"operationId":operation,"params":native,"nativeDigest":native_digest,"coreScope":{"serviceId":scope.0,"generation":scope.1,"connectionId":scope.2,"storeBinding":caps["features"]["threadCreationJournal"]["binding"]},"threadId":thread_id,"remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":project,"commandId":command,"method":"session.send","capability":"submit","admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":{"threadId":thread_id,"expectedConfigRevision":expected_config_revision}}});
        if let Some(steer) = prior_steer
            && (state["status"] == "idle" || active.is_some())
            && steer["params"]["expectedTurnId"] != state["activeTurnId"]
        {
            record["priorSteerRequestId"] = steer["params"]["requestId"].clone();
        }
        ensure!(
            serde_json::to_vec(&record)?.len() <= self.command_pending_bytes(),
            "LIMIT_EXCEEDED"
        );
        self.host
            .journal
            .native_preflight(&id, &record, true)
            .await?;
        self.host
            .schedules
            .connections
            .workbench_core_admit(&self.host, &id, None, method, &record["params"])
            .await?;
        if let Some(prior) = self.command_record(project, command).await? {
            ensure!(
                prior["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&prior), command).await;
        }
        self.host.check_send_recovery(&id).await?;
        self.authorize(Some(project), "submit")?;
        self.revalidate(project)?;
        self.host
            .journal
            .native_admit(&id, record.clone(), true)
            .await?;
        self.authorize(Some(project), "submit")?;
        self.revalidate(project)?;
        let _sending = gateway_owner::push::sending(&self.host, &record);
        let response = if let Some(prepared) = &mut execution {
            prepared.dispatch().await
        } else {
            self.host
                .schedules
                .connections
                .remote_request(
                    &self.host,
                    &id,
                    (&scope.0, generation, &scope.2),
                    method,
                    native,
                )
                .await
        };
        let mut settled = record.clone();
        match response {
            Ok(result) => {
                if !Session::submission_receipt(&mut settled, &result) {
                    self.authorize(Some(project), "submit")?;
                    return Ok(Session::command_view(Some(&record), command));
                }
            }
            Err(error) => {
                let Some(rejected) = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .filter(|failure| {
                        matches!(
                            failure.0["data"]["outcome"]["kind"].as_str(),
                            Some("rejected" | "noMutation")
                        )
                    })
                else {
                    self.authorize(Some(project), "submit")?;
                    return Ok(Session::command_view(Some(&record), command));
                };
                settled["admissionState"] = json!("rejected");
                settled["error"] = if rejected.0["code"] == -32602
                    && rejected.0["message"]
                        .as_str()
                        .is_some_and(|message| message.contains("UNSUPPORTED_PROFILE:"))
                {
                    json!({"code":"UNSUPPORTED_PROFILE","coreCode":-32602})
                } else {
                    rejected.0.clone()
                };
            }
        }
        let settled = self.settle_command(&id, settled).await?;
        gateway_owner::push::track(&self.host, &id, project, &settled, false);
        self.authorize(Some(project), "submit")?;
        Ok(Session::command_view(Some(&settled), command))
    }
}
impl Session {
    pub(super) fn submission_receipt(record: &mut Value, result: &Value) -> bool {
        if matches!(
            record["remote"]["method"].as_str(),
            Some("task.pause" | "task.question.reply")
        ) {
            return tasks::apply_result(record, result);
        } else if record["remote"]["method"] == "session.control" {
            return controls::apply_result(record, result);
        } else if record["method"] == "areal/turn/enqueue"
            || (record["method"] == "areal/turn/submit" && result["turn"].is_null())
        {
            let Some(queue) = result["queueItemId"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 128)
            else {
                return false;
            };
            record["receipt"] = json!({"queueItemId":queue});
        } else {
            let Some(turn) = result["turn"]["id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 128)
            else {
                return false;
            };
            record["turnId"] = json!(turn);
        }
        record["admissionState"] = json!("accepted");
        true
    }
}
impl NativeSession<'_> {
    pub(super) async fn reconcile_submission(
        &self,
        project: &str,
        record: &Value,
    ) -> Result<Value> {
        if record.get("admissionState").is_some() || record["method"] == "turn/steer" {
            return Ok(record.clone());
        }
        self.authorize(
            Some(project),
            record["remote"]["capability"].as_str().unwrap_or("submit"),
        )?;
        let id = self.project_id(project)?;
        let Ok(scope) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)
        else {
            return Ok(record.clone());
        };
        if record["coreScope"]["serviceId"] != scope.0 {
            return Ok(record.clone());
        }
        let receipt: Result<Value> = async {
            let caps = self
                .rpc(project, &scope.1, "areal/capabilities", json!({}))
                .await?;
            let binding = &caps["features"]["threadCreationJournal"]["binding"];
            let original = &record["coreScope"]["storeBinding"];
            ensure!(
                original["identity"].is_string()
                    && original["journalEpoch"].is_string()
                    && binding["identity"] == original["identity"]
                    && binding["journalEpoch"] == original["journalEpoch"],
                "RESYNC_REQUIRED"
            );
            let task = record["params"].get("taskId");
            let thread = record["params"].get("threadId");
            let target = if let Some(task) = task {
                json!({"kind":"task","taskId":task})
            } else {
                json!({"kind":"thread","threadId":thread.context("RESOURCE_UNAVAILABLE")?})
            };
            let operation = record["params"]["requestId"]
                .as_str()
                .context("RESOURCE_UNAVAILABLE")?;
            let read = self
                .rpc(
                    project,
                    &scope.1,
                    "areal/request/read",
                    if task.is_some() {
                        json!({"requestId":operation})
                    } else {
                        json!({"threadId":thread,"requestId":operation})
                    },
                )
                .await?;
            ensure!(
                self.host
                    .schedules
                    .connections
                    .shared_identity(&self.host, &id)?
                    == scope,
                "RESYNC_REQUIRED"
            );
            let expected = areal_protocol::submissions::ExpectedSubmission {
                method: record["method"]
                    .as_str()
                    .context("RESOURCE_UNAVAILABLE")?
                    .into(),
                params: record["params"].clone(),
                operation: Some(
                    json!({"requestId":operation,"method":record["method"],"target":target}),
                ),
                digest: Some(
                    record["nativeDigest"]
                        .as_str()
                        .context("RESOURCE_UNAVAILABLE")?
                        .into(),
                ),
                identity: Some(
                    original["identity"]
                        .as_str()
                        .context("RESOURCE_UNAVAILABLE")?
                        .into(),
                ),
                strict: true,
            };
            areal_protocol::submissions::reconcile(
                &expected,
                &read,
                &Value::Null,
                thread.and_then(Value::as_str),
            )
            .context("RESOURCE_UNAVAILABLE")
        }
        .await;
        self.authorize(
            Some(project),
            record["remote"]["capability"].as_str().unwrap_or("submit"),
        )?;
        let Ok(receipt) = receipt else {
            return Ok(record.clone());
        };
        let mut settled = record.clone();
        if receipt["status"] == "failed"
            && matches!(
                receipt["error"]["data"]["outcome"]["kind"].as_str(),
                Some("rejected" | "noMutation")
            )
        {
            settled["admissionState"] = json!("rejected");
            settled["error"] = receipt["error"].clone();
        } else if receipt["status"] != "completed"
            || !Session::submission_receipt(&mut settled, &receipt["result"])
        {
            return Ok(record.clone());
        }
        let settled = self.settle_command(&id, settled).await?;
        if record["remote"]["method"] == "session.send" {
            gateway_owner::push::track(&self.host, &id, project, &settled, true);
        }
        Ok(settled)
    }
}

fn blob_url(value: &Value) -> Option<&str> {
    value.as_str().filter(|url| {
        url.strip_prefix("areal://blob/").is_some_and(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    })
}

/// 桌面 `media.cjs` messageInput 的移植：正文、引用、附件与 MCP 内容按同一顺序与上限组装。
/// 已发布客户端只会带正文，结果与原来的单个文本项相同。
pub(super) fn rich_message_input(text: &str, values: &Value) -> Result<Vec<areal_protocol::Input>> {
    rich_message_input_with_command(text, values, false)
}

pub(crate) fn rich_message_input_with_command(
    text: &str,
    values: &Value,
    allow_empty_for_command: bool,
) -> Result<Vec<areal_protocol::Input>> {
    ensure!(text.len() <= 64 * 1024, "INVALID_PARAMS");
    message_input_with_empty(
        &Message {
            thread_id: Some(String::new()),
            creation_command_id: None,
            expected_config_revision: Some(0),
            text: text.to_owned(),
            enqueue: None,
            expected_turn_id: None,
            attachments: values.get("attachments").cloned(),
            conversation_quotes: values.get("conversationQuotes").cloned(),
            mcp_content: values.get("mcpContent").cloned(),
            context_parts: values
                .get("contextParts")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?,
            command: None,
        },
        allow_empty_for_command,
    )
}
fn message_input(params: &Message) -> Result<Vec<areal_protocol::Input>> {
    message_input_with_empty(params, params.command.is_some())
}
fn message_input_with_empty(
    params: &Message,
    allow_empty_for_command: bool,
) -> Result<Vec<areal_protocol::Input>> {
    use areal_protocol::Input;
    if let Some(parts) = &params.context_parts {
        ensure!(parts.len() <= 32, "contextParts");
        ensure!(
            parts.iter().all(|part| match part {
                areal_protocol::ContextPart::ReviewComment { comment } => {
                    comment.start > 0
                        && comment.end >= comment.start
                        && comment.end - comment.start <= 999
                        && (comment.side == "additions" || comment.side == "deletions")
                }
            }),
            "contextParts"
        );
        ensure!(
            serde_json::to_vec(parts)
                .map(|value| value.len() <= 2 * 1024 * 1024)
                .unwrap_or(false),
            "contextParts"
        );
    }
    let mut input = Vec::new();
    let non_empty_parts = params
        .context_parts
        .as_ref()
        .filter(|parts| !parts.is_empty());
    if !params.text.trim().is_empty() {
        let text = Input::text(params.text.clone());
        input.push(match non_empty_parts {
            Some(parts) => text.with_context_parts(parts.clone()),
            None => text,
        });
    } else if let Some(parts) = non_empty_parts {
        input.push(Input::text("").with_context_parts(parts.clone()));
    }
    let quotes = match &params.conversation_quotes {
        None => Vec::new(),
        Some(value) => value.as_array().context("quotes")?.clone(),
    };
    let units = |text: &str| text.encode_utf16().count();
    ensure!(
        quotes.len() <= 8
            && quotes.iter().all(|quote| {
                exact(quote, &["text"])
                    && quote["text"]
                        .as_str()
                        .is_some_and(|text| !text.trim().is_empty() && units(text) <= 8000)
            })
            && quotes
                .iter()
                .map(|quote| units(quote["text"].as_str().unwrap_or_default()))
                .sum::<usize>()
                <= 16000,
        "quotes"
    );
    if !quotes.is_empty() {
        let values: Vec<Value> = quotes
            .iter()
            .map(|quote| json!({"text":quote["text"]}))
            .collect();
        input.push(Input::text(format!(
            "# userselect:\n```userselect\n{}\n```",
            serde_json::to_string(&values)?
        )));
    }
    let media = match &params.attachments {
        None => Vec::new(),
        Some(value) => value.as_array().context("attachments")?.clone(),
    };
    ensure!(media.len() <= 16, "attachments");
    for item in &media {
        let kind = item["type"].as_str().unwrap_or_default();
        let url = blob_url(&item["url"]).context("attachment")?;
        ensure!(
            item.as_object().is_some_and(|object| object
                .keys()
                .all(|key| matches!(key.as_str(), "type" | "url" | "name" | "mimeType" | "_meta"))),
            "attachment"
        );
        input.push(match kind {
            "image" => Input::Image {
                url: url.into(),
                detail: None,
            },
            "audio" => Input::Audio { url: url.into() },
            "file" => Input::File {
                url: url.into(),
                name: Some(
                    item["name"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(255)
                        .collect(),
                ),
                mime_type: item["mimeType"].as_str().map(str::to_owned),
            },
            _ => anyhow::bail!("attachment"),
        });
    }
    let mut blocks = match &params.mcp_content {
        None => Vec::new(),
        Some(value) => value.as_array().context("mcpContent")?.clone(),
    };
    for item in &media {
        if let Some(meta) = item.get("_meta") {
            let mut link = json!({"type":"resource_link","uri":item["url"],"name":item["name"].as_str().or(item["type"].as_str()).unwrap_or_default().chars().take(255).collect::<String>(),"_meta":meta});
            if let Some(mime) = item["mimeType"].as_str() {
                link["mimeType"] = json!(mime);
            }
            blocks.push(link);
        }
    }
    ensure!(blocks.len() <= 32, "mcpContent");
    let mut total = 0;
    for block in blocks {
        total += serde_json::to_vec(&block)?.len();
        input.push(Input::mcp_text(block).map_err(|error| anyhow::anyhow!(error))?);
    }
    ensure!(total <= MCP_CONTENT_BYTES, "mcpContent");
    ensure!(
        allow_empty_for_command
            || (!input.is_empty()
                && !input.iter().all(|item| {
                    item.modality() == areal_protocol::Modality::Text
                        && item.model_text().trim().is_empty()
                })),
        "empty"
    );
    Ok(input)
}
/// 桌面每块 64 KiB、最多 32 块；经 Host 时整条命令要放进 1 MiB 帧，所以总量另设上限。
pub(crate) const MCP_CONTENT_BYTES: usize = 512 * 1024;

/// gui-write-v1 的输入上限与桌面 Main 一致；总量上限保证命令放得进 1 MiB 帧。
pub(crate) const GUI_WRITE_PENDING_BYTES: usize = 704 * 1024;

pub(crate) fn write_limits() -> Value {
    json!({"commandTextBytes":64 * 1024,"commandPendingBytes":super::GUI_WRITE_PENDING_BYTES,"attachments":16,"quotes":8,"quoteUnits":16000,"mcpBlocks":32,"mcpBlockBytes":64 * 1024,"mcpContentBytes":MCP_CONTENT_BYTES,"uploadChunkBytes":super::uploads::CHUNK_BYTES,"uploadBytes":crate::server::conversation_media::MAX_BYTES})
}
