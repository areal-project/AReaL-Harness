use super::*;

#[derive(Debug)]
struct OutcomeWrite;
impl std::fmt::Display for OutcomeWrite {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("persist command outcome")
    }
}
impl std::error::Error for OutcomeWrite {}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawFirstMessage {
    text: String,
    model: Option<areal_protocol::desktop::ModelRef>,
    #[serde(default)]
    parameters: Option<areal_protocol::desktop::ModelParameters>,
    options: Option<FirstMessageOptions>,
    #[serde(default)]
    conversation_quotes: Option<Value>,
    #[serde(default)]
    mcp_content: Option<Value>,
    #[serde(default)]
    context_parts: Option<Vec<areal_protocol::ContextPart>>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FirstMessageOptions {
    permission_preset: areal_protocol::desktop::PermissionPreset,
}

pub(crate) struct ParsedFirstMessage {
    pub(crate) input: Vec<areal_protocol::Input>,
    pub(crate) model: Option<areal_protocol::desktop::ModelRef>,
    pub(crate) has_model: bool,
    pub(crate) parameters: Option<areal_protocol::desktop::ModelParameters>,
    pub(crate) permission_preset: Option<areal_protocol::desktop::PermissionPreset>,
}

/// 校验并组装 `session.create.params.firstMessage`。
/// 非 gui-write 客户端仅允许非空纯文本与受限参数；gui-write 客户端支持与 `session.send` 同源的富输入，
/// 同时禁止顶层与 `firstMessage` 重复声明同一配置分组。
pub(crate) fn parse_first_message(
    params: &Value,
    allow_rich: bool,
    max_text_bytes: usize,
) -> Result<Option<ParsedFirstMessage>> {
    let Some(first_value) = params.get("firstMessage") else {
        return Ok(None);
    };
    let raw: RawFirstMessage =
        serde_json::from_value(first_value.clone()).context("INVALID_PARAMS")?;
    ensure!(raw.text.len() <= max_text_bytes, "INVALID_PARAMS");
    if let Some(model) = &raw.model {
        ensure!(
            !model.provider_id.is_empty()
                && model.provider_id.len() <= 128
                && !model.model_id.is_empty()
                && model.model_id.len() <= 128,
            "INVALID_PARAMS"
        );
    }
    let has_model = first_value.get("model").is_some();
    ensure!(
        !(params.get("model").is_some() && has_model),
        "INVALID_PARAMS"
    );
    let has_parameters = first_value.get("parameters").is_some();
    ensure!(
        !(params.get("parameters").is_some() && has_parameters),
        "INVALID_PARAMS"
    );
    if let Some(parameters) = first_value.get("parameters") {
        ensure!(exact(parameters, &["reasoningEffort"]), "INVALID_PARAMS");
        ensure!(
            matches!(
                parameters["reasoningEffort"].as_str(),
                Some(
                    "default"
                        | "none"
                        | "minimal"
                        | "low"
                        | "medium"
                        | "high"
                        | "xhigh"
                        | "max"
                        | "ultra"
                )
            ),
            "INVALID_PARAMS"
        );
    }
    let has_options = first_value.get("options").is_some();
    ensure!(
        !((params.get("options").is_some() || params.get("permissionPreset").is_some())
            && has_options),
        "INVALID_PARAMS"
    );
    if !allow_rich {
        ensure!(
            raw.conversation_quotes.is_none()
                && raw.mcp_content.is_none()
                && raw.context_parts.is_none()
                && !raw.text.trim().is_empty(),
            "INVALID_PARAMS"
        );
    } else if first_value.get("contextParts").is_some() {
        ensure!(first_value["contextParts"].is_array(), "INVALID_PARAMS");
    }
    let input = send::rich_message_input(&raw.text, first_value).context("INVALID_PARAMS")?;
    Ok(Some(ParsedFirstMessage {
        input,
        model: raw.model,
        has_model,
        parameters: has_parameters.then(|| raw.parameters.unwrap_or_default()),
        permission_preset: raw.options.map(|options| options.permission_preset),
    }))
}

fn creation_target(params: &Value) -> Value {
    let Some(object) = params.as_object() else {
        return json!({});
    };
    let mut target = object.clone();
    target.remove("firstMessage");
    Value::Object(target)
}

// 配对草稿只选择项目内已有配置。客户端 requestId 参与原命令摘要，
// Core 请求 ID 仍由 Host 分配，避免不同设备共用同一原生请求槽。
fn validate_paired_draft(params: &Value) -> Result<()> {
    ensure!(
        exact(
            params,
            &[
                "requestId",
                "parameters",
                "options",
                "profile",
                "model",
                "firstMessage"
            ]
        ),
        "INVALID_PARAMS"
    );
    if let Some(id) = params.get("requestId") {
        uuid::Uuid::parse_str(id.as_str().context("INVALID_PARAMS")?)
            .map_err(|_| fail("INVALID_PARAMS"))?;
    }
    if let Some(profile) = params.get("profile") {
        ensure!(exact(profile, &["id", "revision"]), "INVALID_PARAMS");
        text(profile, "id")?;
        text(profile, "revision")?;
    }
    if let Some(model) = params.get("model").filter(|model| !model.is_null()) {
        ensure!(exact(model, &["providerId", "modelId"]), "INVALID_PARAMS");
        text(model, "providerId")?;
        text(model, "modelId")?;
    }
    if let Some(parameters) = params.get("parameters") {
        ensure!(parameters.is_object(), "INVALID_PARAMS");
        let parameters: areal_protocol::desktop::ModelParameters =
            serde_json::from_value(parameters.clone()).context("INVALID_PARAMS")?;
        ensure!(
            matches!(
                parameters.service_tier.as_deref(),
                None | Some("fast" | "default")
            ),
            "INVALID_PARAMS"
        );
    }
    controls::validate_options(params)?;
    if let Some(options) = params.get("options") {
        // 草稿切换预设时会清空两个列表，不能借创建请求单独授予工具权限。
        for key in ["approvalTools", "preapprovedTools"] {
            ensure!(
                options
                    .get(key)
                    .is_none_or(|items| items.as_array().is_some_and(Vec::is_empty)),
                "INVALID_PARAMS"
            );
        }
    }
    Ok(())
}

impl Session {
    pub(super) fn creation_command_scope(&self, project: &str) -> String {
        // 外层工作台命令不占项目原生请求的槽；同一 requestId 仍由后台提交到 Core。
        format!(
            "workbench-{}",
            areal_local_service::storage::digest(
                json!([self.peer, project, "session.create"])
                    .to_string()
                    .as_bytes()
            )
        )
    }
}
struct PendingCreationGuard {
    entry: Rc<gateway_owner::PendingCreationEntry>,
    settled: bool,
}
impl PendingCreationGuard {
    fn new(entry: Rc<gateway_owner::PendingCreationEntry>) -> Self {
        Self {
            entry,
            settled: false,
        }
    }
    fn settle(&mut self, outcome: gateway_owner::PendingCreationOutcome) {
        if !self.settled {
            *self.entry.outcome.borrow_mut() = outcome;
            self.settled = true;
            self.entry.notify.notify_waiters();
        }
    }
    fn settle_from_record(&mut self, project: &str, record: &Value) {
        match record["admissionState"].as_str() {
            Some("accepted") => {
                if let Some(thread_id) = record["threadId"].as_str().filter(|id| !id.is_empty()) {
                    let execution_project = record["receipt"]["result"]["executionProjectId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .unwrap_or(project)
                        .to_owned();
                    self.settle(gateway_owner::PendingCreationOutcome::Accepted {
                        thread_id: thread_id.to_owned(),
                        execution_project,
                    });
                } else {
                    self.settle(gateway_owner::PendingCreationOutcome::Unknown);
                }
            }
            Some("rejected") => {
                let code = record["error"]["code"]
                    .as_str()
                    .unwrap_or("CREATION_FAILED")
                    .to_owned();
                let message = record["error"]["message"]
                    .as_str()
                    .unwrap_or("会话创建失败，待发消息已保留。")
                    .to_owned();
                self.settle(gateway_owner::PendingCreationOutcome::Rejected { code, message });
            }
            _ => {
                self.settle(gateway_owner::PendingCreationOutcome::Unknown);
            }
        }
    }
}
impl Drop for PendingCreationGuard {
    fn drop(&mut self) {
        if !self.settled {
            *self.entry.outcome.borrow_mut() = gateway_owner::PendingCreationOutcome::Unknown;
            self.entry.notify.notify_waiters();
        }
    }
}

impl NativeSession<'_> {
    async fn prepare_creation_scope(
        &self,
        project: &str,
        id: &str,
        original: &(String, String, String),
    ) -> Result<(String, String, String)> {
        // 配置刷新可以重启 Core，但尚未准入的创建仍绑定原项目和服务身份。
        // 刷新后的代际成为本次准入目标，后续准备与提交继续严格核对该快照。
        self.host
            .schedules
            .connections
            .refresh_gui(&self.host, id)
            .await
            .inspect_err(|error| {
                crate::server::execution_preparation::trace_failure("gateway.create.refresh", error)
            })?;
        self.authorize(Some(project), "submit")?;
        ensure!(self.project_id(project)? == id, "RESYNC_REQUIRED");
        let current = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, id)?;
        ensure!(current.0 == original.0, "RESYNC_REQUIRED");
        Ok(current)
    }
    pub(super) async fn create_session(
        &self,
        project: &str,
        generation: &str,
        request: &Value,
    ) -> Result<Value> {
        let params = &request["params"];
        let first = parse_first_message(params, self.gui_write, self.command_text_bytes())?;
        ensure!(
            (exact(params, &[])
                || (first.is_some() && exact(params, &["firstMessage"]))
                || (self.gui_write
                    && exact(
                        params,
                        &[
                            "permissionPreset",
                            "agentProfile",
                            "requestId",
                            "parameters",
                            "options",
                            "profile",
                            "model",
                            "worktree",
                            "browserEnabled",
                            "firstMessage"
                        ]
                    )
                    && params.get("permissionPreset").is_none_or(|preset| matches!(
                        preset.as_str(),
                        Some("ask" | "autoReview" | "fullAccess")
                    ))
                    && params.get("agentProfile").is_none_or(|profile| {
                        exact(profile, &["id", "revision"])
                            && profile["id"]
                                .as_str()
                                .is_some_and(|id| !id.is_empty() && id.len() <= 128)
                            && profile["revision"].as_str().is_some_and(|revision| {
                                !revision.is_empty() && revision.len() <= 128
                            })
                    })))
                && exact(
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
        let command = text(request, "commandId")?.to_ascii_lowercase();
        uuid::Uuid::parse_str(&command).map_err(|_| fail("INVALID_PARAMS"))?;
        self.authorize(Some(project), "submit")?;
        self.authorize_permission_options(project, params)?;
        self.authorize_permission_options(project, &params["options"])?;
        self.authorize_permission_options(project, &params["firstMessage"]["options"])?;
        let draft = !exact(
            params,
            &["permissionPreset", "agentProfile", "firstMessage"],
        );
        if draft && !self.local {
            validate_paired_draft(params)?;
        }
        let digest =
            areal_local_service::storage::digest(&serde_json::to_vec(&if exact(params, &[]) {
                json!({"method":"session.create"})
            } else {
                json!({"method":"session.create","params":params})
            })?);
        if let Some(record) = self.command_record(project, &command)? {
            ensure!(
                record["remote"]["method"] == "session.create"
                    && record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), &command).await;
        }
        ensure!(
            request["context"]["gatewayGeneration"] == self.generation
                && request["context"]["grantRevision"] == self.grant["revision"]
                && request["context"]["serviceGeneration"] == generation,
            "RESYNC_REQUIRED"
        );
        let (id, _) = self.project(project)?;
        let scope = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        ensure!(scope.1 == generation, "RESYNC_REQUIRED");
        let mut pending_guard = self
            .host
            .gateway
            .try_register_pending_creation(&self.host_peer, &self.peer, project, &command, &digest)?
            .map(PendingCreationGuard::new);
        let outcome = self
            .create_session_inner(
                project, &id, scope, generation, request, params, first, draft, &command, &digest,
            )
            .await;
        if let Some(guard) = pending_guard.as_mut() {
            match &outcome {
                Ok(view) => guard.settle_from_record(project, view),
                Err(error) => {
                    let code = error_code(&error.to_string()).to_owned();
                    if code != "COMMAND_CONFLICT" && gateway_owner::settled_failure(&code) {
                        guard.settle(gateway_owner::PendingCreationOutcome::Rejected {
                            code,
                            message: error.to_string(),
                        });
                    } else {
                        guard.settle(gateway_owner::PendingCreationOutcome::Unknown);
                    }
                }
            }
        }
        outcome
    }
    #[allow(clippy::too_many_arguments)]
    async fn create_session_inner(
        &self,
        project: &str,
        id: &str,
        scope: (String, String, String),
        _generation: &str,
        _request: &Value,
        params: &Value,
        first: Option<ParsedFirstMessage>,
        draft: bool,
        command: &str,
        digest: &str,
    ) -> Result<Value> {
        let id = id.to_owned();
        if draft && self.local {
            ensure!(
                self.gui_write
                    && params.get("permissionPreset").is_none()
                    && params.get("agentProfile").is_none(),
                "INVALID_PARAMS"
            );
            let operation = params
                .get("requestId")
                .map(|value| value.as_str().context("INVALID_PARAMS"))
                .transpose()?
                .unwrap_or(command)
                .to_owned();
            uuid::Uuid::parse_str(&operation).map_err(|_| fail("INVALID_PARAMS"))?;
            let mut original = params.clone();
            original["requestId"] = json!(operation);
            let scope = self.prepare_creation_scope(project, &id, &scope).await?;
            if let Some(record) = self.command_record(project, command)? {
                ensure!(
                    record["remote"]["semanticDigest"] == digest,
                    "COMMAND_CONFLICT"
                );
                return self.command_result(project, Some(&record), command).await;
            }
            let mut execution = self
                .host
                .gateway
                .workbench
                .prepare_execution(
                    &self.host,
                    &self.connection,
                    &id,
                    "workbench/thread/create",
                    original.clone(),
                )
                .await
                .inspect_err(|error| {
                    crate::server::execution_preparation::trace_failure(
                        "gateway.create.prepare",
                        error,
                    )
                })?
                // 桌面仍在进程内跑后台时 Host 够不到它，模型与工作树选项无处可落，明确拒绝而不是丢掉选项。
                .ok_or_else(|| {
                    crate::wire::error(
                        "CAPABILITY_UNAVAILABLE",
                        "桌面后台未交给 Host 管理，网页暂不能带选项新建对话；请在桌面应用中新建",
                    )
                })?;
            for (key, value) in original.as_object().unwrap() {
                ensure!(execution.params[key] == *value, "INVALID_RESPONSE");
            }
            self.authorize(Some(project), "submit")?;
            self.authorize_permission_options(project, &params["options"])?;
            self.authorize_permission_options(project, &params["firstMessage"]["options"])?;
            if let Some(record) = self.command_record(project, command)? {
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
            let record = json!({"method":"workbench/thread/create","workbenchJournal":true,"operationId":operation,"params":execution.params,"backendSource":execution.source,
                "coreScope":{"serviceId":scope.0,"generation":scope.1,"connectionId":scope.2},
                "remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":project,"commandId":command,"method":"session.create","capability":"submit","admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":creation_target(params)}});
            ensure!(
                serde_json::to_vec(&record)?.len() <= self.command_pending_bytes(),
                "LIMIT_EXCEEDED"
            );
            self.host.check_send_recovery(&id).await?;
            let command_scope = self.creation_command_scope(&id);
            let (revision, snapshot) = self.host.journal.native_snapshot(&command_scope)?;
            self.revalidate(project)?;
            self.host.journal.native_admit(
                &command_scope,
                revision,
                snapshot,
                record.clone(),
                false,
            )?;
            let dispatched = execution.dispatch().await;
            let settled = if let Some(failure) = dispatched
                .as_ref()
                .err()
                .and_then(|error| {
                    error.downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                })
                .filter(|failure| failure.0["data"]["outcome"]["kind"] == "noMutation")
            {
                let mut rejected = record.clone();
                rejected["admissionState"] = json!("rejected");
                rejected["error"] = failure.0.clone();
                self.settle_command(&id, rejected)?
            } else {
                self.reconcile_creation(project, &record).await?
            };
            self.authorize(Some(project), "submit")?;
            return Ok(Session::command_view(Some(&settled), command));
        }
        let scope = if self.uses_workbench_execution() {
            self.prepare_creation_scope(project, &id, &scope).await?
        } else {
            scope
        };
        let generation = scope.1.as_str();
        if let Some(record) = self.command_record(project, command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), command).await;
        }
        let caps = self.capabilities(project, generation).await?;
        if let Some(record) = self.command_record(project, command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), command).await;
        }
        let configured = crate::launch::remote_profile(
            &crate::server::schedule_connection::inputs(&self.host, &id)?,
        )?;
        let profile = match params.get("agentProfile").or_else(|| params.get("profile")) {
            Some(requested) => Some(serde_json::from_value(requested.clone())?),
            None => configured.clone(),
        };
        let profiles = if profile.is_some() {
            Some(
                self.rpc(project, generation, "areal/profile/list", json!({}))
                    .await,
            )
        } else {
            None
        };
        if let Some(record) = self.command_record(project, command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), command).await;
        }
        if let (Some(profile), Some(profiles)) = (&profile, profiles) {
            let profiles = profiles?;
            ensure!(
                profiles["data"].as_array().is_some_and(|rows| rows
                    .iter()
                    .any(|row| row["id"] == profile.id && row["revision"] == profile.revision)),
                "RESOURCE_UNAVAILABLE"
            );
        }
        ensure!(
            (params["permissionPreset"] != "fullAccess"
                && params["options"]["permissionPreset"] != "fullAccess"
                && params["firstMessage"]["options"]["permissionPreset"] != "fullAccess")
                || caps["features"]["permissionFullAccess"] == true,
            "CORE_INCOMPATIBLE"
        );
        ensure!(
            first.is_none() || caps["features"]["threadStartFirstInput"] == true,
            "CORE_INCOMPATIBLE"
        );
        ensure!(
            caps["features"]["threadStartAdmissionGuard"] == true
                && caps["features"]["permissionPresets"] == true
                && caps["features"]["threadCreationJournal"]["binding"].is_object()
                && caps["methods"].as_array().is_some_and(|methods| methods
                    .iter()
                    .any(|method| method == "areal/thread/start")
                    && methods.iter().any(|method| method == "areal/request/read")),
            "CORE_INCOMPATIBLE"
        );
        ensure!(
            self.host
                .schedules
                .connections
                .shared_identity(&self.host, &id)?
                == scope,
            "RESYNC_REQUIRED"
        );
        ensure!(
            crate::launch::remote_profile(&crate::server::schedule_connection::inputs(
                &self.host, &id
            )?)? == configured,
            "RESYNC_REQUIRED"
        );
        let operation = uuid::Uuid::new_v4().to_string();
        let workspace = self.host.slots.borrow()[&id].registration.workspace.clone();
        let mut native = json!({"requestId":operation,"cwd":workspace,"options":{"permissionPreset":params.get("permissionPreset").cloned().unwrap_or(json!("ask"))},"agentProfile":profile,"admissionGuard":{"ordinarySession":true},"creationAdmission":caps["features"]["threadCreationJournal"]["binding"]});
        if draft {
            for key in ["model", "parameters"] {
                if let Some(value) = params.get(key) {
                    native[key] = value.clone();
                }
            }
            if let Some(options) = params.get("options") {
                native["options"]
                    .as_object_mut()
                    .unwrap()
                    .extend(options.as_object().unwrap().clone());
            }
        }
        if let Some(first) = first {
            native["firstInput"] = serde_json::to_value(first.input)?;
            if first.has_model {
                native["model"] = serde_json::to_value(first.model)?;
            }
            if let Some(parameters) = first.parameters {
                native["parameters"] = serde_json::to_value(parameters)?;
            }
            if let Some(permission_preset) = first.permission_preset {
                native["options"]["permissionPreset"] = serde_json::to_value(permission_preset)?;
            }
        }
        self.authorize_permission_options(project, &native["options"])?;
        let native: areal_protocol::desktop::ThreadStart = serde_json::from_value(native)?;

        let original = serde_json::to_value(native)?;
        let mut execution = if self.uses_workbench_execution() {
            self.host
                .gateway
                .workbench
                .prepare_execution(
                    &self.host,
                    &self.connection,
                    &id,
                    "areal/thread/start",
                    original.clone(),
                )
                .await?
        } else {
            None
        };
        let native = execution
            .as_ref()
            .map(|prepared| prepared.params.clone())
            .unwrap_or_else(|| original.clone());
        for field in [
            "requestId",
            "cwd",
            "admissionGuard",
            "creationAdmission",
            "firstInput",
        ] {
            ensure!(native[field] == original[field], "INVALID_RESPONSE");
        }
        if draft {
            for key in ["model", "parameters", "options"] {
                ensure!(native[key] == original[key], "INVALID_RESPONSE");
            }
        }
        if original.get("firstInput").is_some() {
            if !params["firstMessage"]["model"].is_null() {
                ensure!(native["model"] == original["model"], "INVALID_RESPONSE");
            }
            if params["firstMessage"]["parameters"]
                .get("reasoningEffort")
                .is_some()
            {
                ensure!(
                    native["parameters"]["reasoningEffort"]
                        == original["parameters"]["reasoningEffort"],
                    "INVALID_RESPONSE"
                );
            }
        }
        ensure!(
            native["options"]["permissionPreset"] == original["options"]["permissionPreset"]
                && native["agentProfile"] == original["agentProfile"],
            "INVALID_RESPONSE"
        );
        let typed: areal_protocol::desktop::ThreadStart = serde_json::from_value(native.clone())?;
        let native_digest = areal_local_service::storage::digest(&serde_json::to_vec(&typed)?);
        self.authorize(Some(project), "submit")?;
        self.authorize_permission_options(project, params)?;
        self.authorize_permission_options(project, &params["options"])?;
        self.authorize_permission_options(project, &params["firstMessage"]["options"])?;
        if let Some(record) = self.command_record(project, command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), command).await;
        }
        let record = json!({"method":"areal/thread/start","operationId":operation,"params":native,"nativeDigest":native_digest,"coreScope":{"serviceId":scope.0,"generation":scope.1,"connectionId":scope.2},"remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":project,"commandId":command,"method":"session.create","capability":"submit","admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":creation_target(params)}});
        ensure!(
            serde_json::to_vec(&record)?.len() <= self.command_pending_bytes(),
            "LIMIT_EXCEEDED"
        );
        self.host.check_send_recovery(&id).await?;
        let (revision, snapshot) = self.host.journal.native_snapshot(&id)?;
        ensure!(
            crate::journal::has_capacity(&snapshot),
            "RESOURCE_UNAVAILABLE"
        );
        self.authorize(Some(project), "submit")?;
        ensure!(
            self.host
                .schedules
                .connections
                .shared_identity(&self.host, &id)?
                == scope,
            "RESYNC_REQUIRED"
        );
        self.revalidate(project)?;
        self.host
            .journal
            .native_admit(&id, revision, snapshot, record.clone(), false)?;
        let result = if let Some(prepared) = &mut execution {
            prepared.dispatch().await
        } else {
            self.host
                .schedules
                .connections
                .remote_request(
                    &self.host,
                    &id,
                    (&scope.0, generation, &scope.2),
                    "areal/thread/start",
                    native,
                )
                .await
        };
        let mut settled = record.clone();
        match result {
            Ok(value) => {
                let Some(thread) = value["thread"]["id"]
                    .as_str()
                    .filter(|thread| !thread.is_empty())
                else {
                    self.authorize(Some(project), "submit")?;
                    return Ok(Session::command_view(Some(&record), command));
                };
                settled["threadId"] = json!(thread);
                if original.get("firstInput").is_some() {
                    let Some(turn) = value["turn"]["id"].as_str().filter(|id| !id.is_empty())
                    else {
                        return Ok(Session::command_view(Some(&record), command));
                    };
                    settled["turnId"] = json!(turn);
                }
                settled["receipt"] = Self::creation_receipt(&operation, thread);
                Self::creation_turn_receipt(&mut settled);
                if let Some(revision) = value["thread"]["desktop"]["configuration"]["revision"]
                    .as_u64()
                    .or_else(|| value["configRevision"].as_u64())
                {
                    Self::creation_config_revision(&mut settled, revision);
                }
                settled["admissionState"] = json!("accepted");
            }
            Err(error) => {
                let rejected = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .filter(|failure| {
                        matches!(
                            failure.0["data"]["outcome"]["kind"].as_str(),
                            Some("rejected" | "noMutation")
                        )
                    });
                let Some(rejected) = rejected else {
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
        let settled = match self.settle_command(&id, settled) {
            Ok(settled) => settled,
            Err(error)
                if error.is::<OutcomeWrite>()
                    && error.downcast_ref::<std::io::Error>().is_some() =>
            {
                match self.command_record(project, command) {
                    Ok(Some(pending)) if pending == record => pending,
                    _ => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        self.authorize(Some(project), "submit")?;
        Ok(Session::command_view(Some(&settled), command))
    }
    fn creation_receipt(operation: &str, thread: &str) -> Value {
        json!({"requestId":operation,"method":"areal/thread/start","status":"completed","accepted":true,"threadId":thread,"result":{"threadId":thread},"operation":{"requestId":operation,"method":"areal/thread/start","target":{"kind":"thread","threadId":thread}}})
    }
    fn creation_turn_receipt(settled: &mut Value) {
        if let Some(turn) = settled.get("turnId").cloned() {
            settled["receipt"]["turnId"] = turn.clone();
            settled["receipt"]["result"]["turnId"] = turn;
        }
    }
    fn creation_config_revision(settled: &mut Value, revision: u64) {
        settled["configRevision"] = json!(revision);
        settled["receipt"]["configRevision"] = json!(revision);
        settled["receipt"]["result"]["configRevision"] = json!(revision);
    }
}
impl Session {
    pub(super) fn settle_command(&self, id: &str, mut record: Value) -> Result<Value> {
        record["operationId"]
            .as_str()
            .context("RESOURCE_UNAVAILABLE")?;
        let scope = if record["workbenchJournal"] == true {
            ensure!(
                record["method"] == "workbench/thread/create",
                "INVALID_RESPONSE"
            );
            self.creation_command_scope(id)
        } else {
            id.to_owned()
        };
        let original = record.clone();
        record["accepted"] = json!(record["admissionState"] == "accepted");
        record.as_object_mut().unwrap().remove("params");
        self.host
            .journal
            .native_finish(&scope, &original, Some(record))
            .context(OutcomeWrite)
    }
}
impl NativeSession<'_> {
    pub(super) async fn reconcile_creation(&self, project: &str, record: &Value) -> Result<Value> {
        if record.get("admissionState").is_some() {
            return Ok(record.clone());
        }
        self.authorize(Some(project), "submit")?;
        let id = self.project_id(project)?;
        if record["method"] == "workbench/thread/create" {
            let Some(source) = record["backendSource"].as_str() else {
                return Ok(record.clone());
            };
            let Ok(result) = self
                .host
                .gateway
                .workbench
                .read_creation(&self.host, &id, source, &record["params"])
                .await
            else {
                return Ok(record.clone());
            };
            let mut settled = record.clone();
            if result["state"] == "ready" {
                let Some(thread) = result["threadId"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                else {
                    return Ok(record.clone());
                };
                let operation = record["operationId"].as_str().context("INVALID_RESPONSE")?;
                settled["threadId"] = json!(thread);
                if record["params"].get("firstMessage").is_some() {
                    let Some(turn) = result["turnId"].as_str().filter(|value| !value.is_empty())
                    else {
                        return Ok(record.clone());
                    };
                    settled["turnId"] = json!(turn);
                }
                settled["receipt"] = Self::creation_receipt(operation, thread);
                Self::creation_turn_receipt(&mut settled);
                if let Some(revision) = result["configRevision"].as_u64() {
                    Self::creation_config_revision(&mut settled, revision);
                }
                settled["receipt"]["result"]["executionProjectId"] =
                    result["executionProjectId"].clone();
                settled["admissionState"] = json!("accepted");
            } else if result["state"] == "rejected" {
                settled["admissionState"] = json!("rejected");
                settled["error"] = if result["error"].is_object() {
                    if result["error"]["code"] == -32602
                        && result["error"]["message"]
                            .as_str()
                            .is_some_and(|message| message.contains("UNSUPPORTED_PROFILE:"))
                    {
                        json!({"code":"UNSUPPORTED_PROFILE","coreCode":-32602})
                    } else {
                        result["error"].clone()
                    }
                } else {
                    json!({"code":"CREATION_REJECTED","message":result["message"]})
                };
            } else {
                return Ok(record.clone());
            }
            self.authorize(Some(project), "submit")?;
            let settled = self.settle_command(&id, settled)?;
            if let Some(command_id) = settled["remote"]["commandId"].as_str() {
                self.host.gateway.resolve_pending_creation_from_record(
                    &self.host_peer,
                    &self.peer,
                    project,
                    command_id,
                    &settled,
                );
            }
            return Ok(settled);
        }
        let Ok((service, generation, connection)) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)
        else {
            return Ok(record.clone());
        };
        if record["coreScope"]["serviceId"] != service {
            return Ok(record.clone());
        }
        let Some(operation) = record["params"]["requestId"].as_str() else {
            return Ok(record.clone());
        };
        let Some(digest) = record["nativeDigest"].as_str() else {
            return Ok(record.clone());
        };
        let Ok(original) = serde_json::from_value::<areal_protocol::desktop::CreationAdmission>(
            record["params"]["creationAdmission"].clone(),
        ) else {
            return Ok(record.clone());
        };
        if original.identity.is_empty()
            || uuid::Uuid::parse_str(&original.journal_epoch).is_err()
            || uuid::Uuid::parse_str(&original.core_instance_id).is_err()
        {
            return Ok(record.clone());
        }
        let caps = self
            .rpc(project, &generation, "areal/capabilities", json!({}))
            .await;
        self.authorize(Some(project), "submit")?;
        let Ok(caps) = caps else {
            return Ok(record.clone());
        };
        let Ok(binding) = serde_json::from_value::<areal_protocol::desktop::CreationAdmission>(
            caps["features"]["threadCreationJournal"]["binding"].clone(),
        ) else {
            return Ok(record.clone());
        };
        if binding.identity != original.identity
            || binding.journal_epoch != original.journal_epoch
            || uuid::Uuid::parse_str(&binding.core_instance_id).is_err()
            || self
                .host
                .schedules
                .connections
                .shared_identity(&self.host, &id)
                .ok()
                != Some((service.clone(), generation.clone(), connection.clone()))
        {
            return Ok(record.clone());
        }
        let result = self
            .host
            .schedules
            .connections
            .remote_request(
                &self.host,
                &id,
                (&service, &generation, &connection),
                "areal/request/read",
                json!({"requestId":operation,"creationAdmission":original}),
            )
            .await;
        self.authorize(Some(project), "submit")?;
        let Ok(value) = result else {
            return Ok(record.clone());
        };
        if self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)
            .ok()
            != Some((service.clone(), generation.clone(), connection.clone()))
        {
            return Ok(record.clone());
        }
        let Some(receipts) = value["data"].as_array() else {
            return Ok(record.clone());
        };
        let expected = areal_protocol::submissions::ExpectedSubmission {
            method: "areal/thread/start".into(),
            params: record["params"].clone(),
            operation: None,
            digest: Some(digest.to_owned()),
            identity: original.identity.clone().into(),
            strict: true,
        };
        let candidate =
            areal_protocol::submissions::reconcile(&expected, &value, &Value::Null, None);
        if receipts.is_empty()
            && value["creationAdmission"]["status"] == "notAdmitted"
            && value["creationAdmission"]["requestId"] == operation
            && value["creationAdmission"]["method"] == "areal/thread/start"
            && value["creationAdmission"]["identity"] == original.identity
            && value["creationAdmission"]["journalEpoch"] == original.journal_epoch
            && value["creationAdmission"]["coreInstanceId"] == original.core_instance_id
            && binding.core_instance_id != original.core_instance_id
        {
            let mut settled = record.clone();
            settled["admissionState"] = json!("rejected");
            let settled = self.settle_command(&id, settled)?;
            if let Some(command_id) = settled["remote"]["commandId"].as_str() {
                self.host.gateway.resolve_pending_creation_from_record(
                    &self.host_peer,
                    &self.peer,
                    project,
                    command_id,
                    &settled,
                );
            }
            return Ok(settled);
        }
        let Some(receipt) = candidate else {
            return Ok(record.clone());
        };
        let thread = receipt["threadId"]
            .as_str()
            .or_else(|| receipt["result"]["threadId"].as_str())
            .or_else(|| receipt["response"]["result"]["threadId"].as_str());
        let Some(thread) = thread else {
            return Ok(record.clone());
        };
        if thread.is_empty()
            || receipt["operation"]["requestId"] != operation
            || receipt["operation"]["method"] != "areal/thread/start"
            || receipt["operation"]["target"]["kind"] != "thread"
            || receipt["operation"]["target"]["threadId"] != thread
            || receipt["status"] != "completed"
        {
            return Ok(record.clone());
        }
        let mut settled = record.clone();
        settled["threadId"] = json!(thread);
        if record["params"].get("firstInput").is_some() {
            let turn = receipt["turnId"]
                .as_str()
                .or_else(|| receipt["result"]["turnId"].as_str());
            let Some(turn) = turn.filter(|id| !id.is_empty()) else {
                return Ok(record.clone());
            };
            settled["turnId"] = json!(turn);
        }
        settled["receipt"] = Self::creation_receipt(operation, thread);
        Self::creation_turn_receipt(&mut settled);
        let mut config_revision = receipt["configRevision"]
            .as_u64()
            .or_else(|| receipt["result"]["configRevision"].as_u64());
        let supports_thread_read = caps["methods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|method| method == "thread/read"));
        if config_revision.is_none() && supports_thread_read {
            // 丢失 start 响应后若 Core 回执仅含 threadId/turnId，向同一在线连接补读权威 configuration.revision；
            // 补读失败或缺少 revision 时保持未封口状态，由后续 command.read 重试。
            let read = self
                .host
                .schedules
                .connections
                .remote_request(
                    &self.host,
                    &id,
                    (&service, &generation, &connection),
                    "thread/read",
                    json!({"threadId": thread, "includeTurns": false}),
                )
                .await;
            self.authorize(Some(project), "submit")?;
            if self
                .host
                .schedules
                .connections
                .shared_identity(&self.host, &id)
                .ok()
                != Some((service, generation, connection))
            {
                return Ok(record.clone());
            }
            let Ok(read) = read else {
                return Ok(record.clone());
            };
            let Some(revision) = read["thread"]["desktop"]["configuration"]["revision"].as_u64()
            else {
                return Ok(record.clone());
            };
            config_revision = Some(revision);
        }
        if let Some(revision) = config_revision {
            Self::creation_config_revision(&mut settled, revision);
        }
        settled["admissionState"] = json!("accepted");
        let settled = self.settle_command(&id, settled)?;
        if let Some(command_id) = settled["remote"]["commandId"].as_str() {
            self.host.gateway.resolve_pending_creation_from_record(
                &self.host_peer,
                &self.peer,
                project,
                command_id,
                &settled,
            );
        }
        Ok(settled)
    }
}
