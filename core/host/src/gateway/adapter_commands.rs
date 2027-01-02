use super::*;

impl Session {
    pub(in super::super) fn validate_answer(params: &Value, allow_remember: bool) -> Result<()> {
        if let Some(decision) = params.get("decision") {
            ensure!(
                (matches!(decision.as_str(), Some("allowOnce" | "deny"))
                    || (allow_remember
                        && matches!(decision.as_str(), Some("allowSession" | "allowProject"))))
                    && params.get("answers").is_none()
                    && params["argumentsDigest"].as_str().is_some_and(|digest| {
                        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                    }),
                "INVALID_PARAMS"
            );
        } else {
            ensure!(
                params.get("argumentsDigest").is_none()
                    && params["answers"].as_object().is_some_and(|answers| {
                        !answers.is_empty()
                            && answers.len() <= 8
                            && answers.values().all(|answer| {
                                answer.as_str().is_some_and(|answer| answer.len() <= 4096)
                            })
                    }),
                "INVALID_PARAMS"
            );
        }
        Ok(())
    }

    pub(in super::super) async fn adapter_request(
        &mut self,
        project: &str,
        request: &Value,
    ) -> Result<Value> {
        let method = text(request, "method")?;
        let params = &request["params"];
        let write = matches!(method, "session.create" | "session.send");
        if write && let Some(revision) = params.get("capabilitiesRevision") {
            ensure!(revision.is_string(), "INVALID_PARAMS");
        }
        let backend = if method == "session.create" && params.get("backendId").is_some() {
            text(params, "backendId")?
        } else {
            CORE
        };
        let command = request["commandId"]
            .as_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok());
        let existing = if write || matches!(method, "interaction.respond" | "turn.stop") {
            match command {
                Some(id) => self.command_record(project, id).await?,
                None => None,
            }
        } else {
            None
        };
        let original = existing
            .as_ref()
            .map(Binding::original)
            .transpose()?
            .flatten();
        let binding = if let Some(original) = original {
            ensure!(
                method != "session.create" || backend == original.backend_id,
                "COMMAND_CONFLICT"
            );
            Some(original)
        } else if backend != CORE {
            self.adapter(backend)?;
            ensure!(existing.is_none(), "COMMAND_CONFLICT");
            Some(Binding {
                backend_id: backend.into(),
                ledger_binding: uuid::Uuid::new_v4().to_string(),
                session_epoch: uuid::Uuid::new_v4().to_string(),
            })
        } else if method == "subscription.close" {
            ensure!(exact(params, &["subscriptionId"]), "INVALID_PARAMS");
            let id = text(params, "subscriptionId")?;
            if let Some((owner, binding)) = self.adapter_subscriptions.get(id) {
                ensure!(owner == project, "FORBIDDEN");
                Some(binding.clone())
            } else {
                None
            }
        } else if method != "session.create"
            && let Some(thread) = params["threadId"]
                .as_str()
                .filter(|v| v.starts_with("adapter-"))
        {
            let scope = self.creation_command_scope(&self.project_id(project)?);
            let (_, snapshot) = self.host.journal.native_snapshot(&scope).await?;
            let row = snapshot["outcomes"]
                .as_object()
                .context("RESOURCE_UNAVAILABLE")?
                .values()
                .find(|row| {
                    row["threadId"] == thread
                        && row["remote"]["method"] == "session.create"
                        && row["remote"]["hostId"] == self.host_peer
                        && row["remote"]["devicePeerId"] == self.peer
                        && row["remote"]["projectId"] == project
                        && row["admissionState"] == "accepted"
                })
                .context("TARGET_CHANGED")?;
            Some(Binding::original(row)?.context("RESOURCE_UNAVAILABLE")?)
        } else {
            None
        };
        if let Some(binding) = binding {
            ensure!(self.capabilities_v1, "CAPABILITY_UNAVAILABLE");
            return self
                .bound_request(project, request, binding, existing)
                .await;
        }

        // 恢复优先于在线检查。显式原生标识和投影版本均不进入旧摘要。
        let mut normalized;
        let request = if (method == "session.create" && params.get("backendId").is_some())
            || (write && params.get("capabilitiesRevision").is_some())
        {
            normalized = request.clone();
            if method == "session.create" {
                normalized["params"]
                    .as_object_mut()
                    .unwrap()
                    .remove("backendId");
            }
            if normalized["params"]
                .as_object_mut()
                .unwrap()
                .remove("capabilitiesRevision")
                .is_some()
            {
                ensure!(self.capabilities_v1, "CAPABILITY_UNAVAILABLE");
            }
            &normalized
        } else {
            request
        };
        let generation = match method {
            "subscription.close" => String::new(),
            "session.open"
                if self.gui_read
                    && params["view"] == "conversation"
                    && params["mode"] == "auto" =>
            {
                String::new()
            }
            "turn.stop" => text(&request["context"], "serviceGeneration")?.into(),
            _ if write && existing.is_some() => {
                text(&request["context"], "serviceGeneration")?.into()
            }
            _ => {
                if write && command.is_some() {
                    self.host
                        .check_send_recovery(&self.project_id(project)?)
                        .await?;
                }
                match self.project(project) {
                    Ok((_, generation)) => generation,
                    Err(error)
                        if write
                            && error.to_string() == "CORE_UNAVAILABLE"
                            && let Some(command) = command
                            && matches!(self.command_record(project, command).await, Ok(None)) =>
                    {
                        return Err(ProjectUnavailableBeforeAdmission.into());
                    }
                    Err(error) => return Err(error),
                }
            }
        };
        if write && existing.is_none() {
            NativeSession(self, params["capabilitiesRevision"].as_str()).revalidate(project)?;
        }
        let call = Call {
            project,
            generation: &generation,
            request,
            binding: None,
            operation: None,
            expected_capabilities: params["capabilitiesRevision"].as_str(),
        };
        let adapter = NativeCoreAdapter;
        let result = match method {
            "session.open" => {
                let mut view = adapter.events(self, call).await?;
                if self.capabilities_v1 {
                    view["sessionCapabilities"] = json!(self.effective(project, CORE, &adapter)?);
                }
                return Ok(view);
            }
            "subscription.close" => return adapter.drain(self, call),
            "session.create" => adapter.open(self, call).await,
            "session.send" => adapter.submit(self, call).await,
            "turn.stop" => adapter.interrupt(self, call).await,
            "interaction.respond" => adapter.decide(self, call).await,
            _ => return Err(fail("INVALID_PARAMS")),
        };
        match result {
            Ok(Receipt::Native(mut view)) => {
                if write && self.capabilities_v1 {
                    view["sessionCapabilities"] = json!(self.effective(project, CORE, &adapter)?);
                }
                Ok(view)
            }
            Err(error)
                if write
                    && existing.is_none()
                    && error.to_string() == "RESYNC_REQUIRED"
                    && command.is_some() =>
            {
                self.resync_rejection(request).await
            }
            Err(error) => Err(error),
            _ => Err(fail("INVALID_RESPONSE")),
        }
    }

    async fn bound_request(
        &mut self,
        project: &str,
        request: &Value,
        binding: Binding,
        existing: Option<Value>,
    ) -> Result<Value> {
        let context = &request["context"];
        ensure!(
            exact(
                context,
                &[
                    "projectId",
                    "gatewayGeneration",
                    "grantRevision",
                    "serviceGeneration"
                ]
            ),
            "INVALID_PARAMS"
        );
        let method = text(request, "method")?;
        let params = &request["params"];
        let capability = match method {
            "session.create" | "session.send" => "submit",
            "interaction.respond" => "answer",
            "turn.stop" => "interrupt",
            "subscription.close" | "session.open" => "observe",
            _ => return Err(fail("CAPABILITY_UNAVAILABLE")),
        };
        self.authorize(Some(project), capability)?;
        if let Some(row) = existing {
            return self.bound_retry(project, request, &row).await;
        }
        if !matches!(method, "session.open" | "subscription.close") {
            let id = self.project_id(project)?;
            self.host.check_send_recovery(&id).await?;
            self.authorize(Some(project), capability)?;
            if let Some(row) = self
                .command_record(project, text(request, "commandId")?)
                .await?
            {
                return self.bound_retry(project, request, &row).await;
            }
        }
        let adapter = self.adapter(&binding.backend_id)?;
        let caps = self.effective(project, &binding.backend_id, adapter.as_ref())?;
        let call = Call {
            project,
            generation: &binding.session_epoch,
            request,
            binding: Some(&binding),
            operation: None,
            expected_capabilities: params["capabilitiesRevision"].as_str(),
        };
        if method == "session.open" {
            ensure!(caps.capabilities.history, "CAPABILITY_UNAVAILABLE");
            let mut value = adapter.events(self, call).await?;
            self.authorize(Some(project), capability)?;
            let id = text(&value, "subscriptionId")?;
            ensure!(
                !self.adapter_subscriptions.contains_key(id),
                "INVALID_RESPONSE"
            );
            self.adapter_subscriptions
                .insert(id.to_owned(), (project.to_owned(), binding));
            value["sessionCapabilities"] = json!(caps);
            return Ok(value);
        }
        if method == "subscription.close" {
            let result = adapter.drain(self, call)?;
            self.adapter_subscriptions
                .remove(text(params, "subscriptionId")?);
            return Ok(result);
        }
        let command = text(request, "commandId")?.to_ascii_lowercase();
        ensure!(
            command.len() == 36 && uuid::Uuid::parse_str(&command).is_ok(),
            "INVALID_PARAMS"
        );
        let semantic = digest(&serde_json::to_vec(&(method, params))?);
        ensure!(
            serde_json::to_vec(params)?.len() <= self.command_pending_bytes(),
            "LIMIT_EXCEEDED"
        );
        ensure!(
            context["gatewayGeneration"] == self.generation
                && context["grantRevision"] == self.grant["revision"]
                && (method == "session.create"
                    || context["serviceGeneration"] == binding.session_epoch),
            "TARGET_CHANGED"
        );
        if let Some(expected) = params.get("capabilitiesRevision") {
            ensure!(expected == &caps.capabilities_revision, "TARGET_CHANGED");
        }
        match method {
            "session.create" => ensure!(
                exact(params, &["backendId", "capabilitiesRevision"]),
                "INVALID_PARAMS"
            ),
            "session.send" => {
                ensure!(
                    exact(
                        params,
                        &[
                            "threadId",
                            "text",
                            "expectedConfigRevision",
                            "capabilitiesRevision"
                        ]
                    ) && params["expectedConfigRevision"]
                        .as_u64()
                        .is_some_and(|v| v <= 9_007_199_254_740_991)
                        && params["text"].as_str().is_some_and(|t| t.len()
                            <= self.command_text_bytes()
                            && !t.trim().is_empty()),
                    "INVALID_PARAMS"
                );
                // 尚无能证明无审批执行的外部适配器。
                ensure!(caps.capabilities.approval, "CAPABILITY_UNAVAILABLE");
            }
            "interaction.respond" => {
                ensure!(
                    exact(
                        params,
                        &[
                            "threadId",
                            "turnId",
                            "interactionId",
                            "argumentsDigest",
                            "decision",
                            "answers",
                            "reviewToken"
                        ]
                    ),
                    "INVALID_PARAMS"
                );
                text(params, "turnId")?;
                text(params, "interactionId")?;
                // 与原生交互一致，拒绝操作无需先读完审批内容。
                ensure!(
                    match params.get("reviewToken") {
                        Some(token) => token
                            .as_str()
                            .is_some_and(|v| !v.is_empty() && v.len() <= 2048),
                        None => params["decision"] == "deny",
                    },
                    "INVALID_PARAMS"
                );
                Self::validate_answer(params, false)?;
                ensure!(caps.capabilities.approval, "CAPABILITY_UNAVAILABLE");
            }
            "turn.stop" => {
                ensure!(
                    exact(params, &["threadId", "expectedTurnId"]),
                    "INVALID_PARAMS"
                );
                text(params, "expectedTurnId")?;
                ensure!(caps.capabilities.cancel, "CAPABILITY_UNAVAILABLE");
            }
            _ => return Err(fail("INVALID_PARAMS")),
        }
        let thread = if method == "session.create" {
            format!("adapter-{}", uuid::Uuid::new_v4())
        } else {
            text(params, "threadId")?.to_owned()
        };
        let operation = uuid::Uuid::new_v4().to_string();
        let scope = self.creation_command_scope(&self.project_id(project)?);
        let mut remote = json!(binding);
        remote.as_object_mut().unwrap().extend(json!({"hostId":self.host_peer,"projectId":project,"devicePeerId":self.peer,"commandId":command,"method":method,"capability":capability,"admittedGrantRevision":self.grant["revision"],"semanticDigest":semantic,"target":{"threadId":thread}}).as_object().unwrap().clone());
        if method == "session.send" {
            remote["target"]["expectedConfigRevision"] = params["expectedConfigRevision"].clone();
        }
        let row = json!({"remote":remote,"operationId":operation,"method":method,"params":{"threadId":thread},"dispatchStarted":true});
        ensure!(
            serde_json::to_vec(&row)?.len() <= self.command_pending_bytes(),
            "LIMIT_EXCEEDED"
        );
        self.host
            .journal
            .native_admit(&scope, row.clone(), method == "session.send")
            .await?;
        if let Err(error) = self.authorize(Some(project), capability) {
            // No adapter received this operation. Finish our own slot even
            // when the former caller can no longer observe its receipt.
            let mut rejected = row.clone();
            rejected["admissionState"] = json!("rejected");
            self.host
                .journal
                .native_finish(&scope, &row, Some(rejected))
                .await?;
            return Err(error);
        }
        let call = Call {
            operation: Some(&operation),
            ..call
        };
        let receipt = match method {
            "session.create" => adapter.open(self, call).await,
            "session.send" => adapter.submit(self, call).await,
            "turn.stop" => adapter.interrupt(self, call).await,
            _ => adapter.decide(self, call).await,
        }
        .unwrap_or(Receipt::Bound(None));
        self.authorize(Some(project), capability)?;
        self.bound_result(project, &row, receipt).await
    }

    async fn bound_retry(&self, project: &str, request: &Value, row: &Value) -> Result<Value> {
        let method = text(request, "method")?;
        let command = text(request, "commandId")?.to_ascii_lowercase();
        ensure!(
            Binding::original(row)?.is_some()
                && row["remote"]["method"] == method
                && row["remote"]["semanticDigest"]
                    == digest(&serde_json::to_vec(&(method, &request["params"]))?),
            "COMMAND_CONFLICT"
        );
        self.command_result(project, Some(row), &command).await
    }

    pub(in super::super) async fn bound_result(
        &self,
        project: &str,
        row: &Value,
        receipt: Receipt,
    ) -> Result<Value> {
        let binding = Binding::original(row)?.context("RESOURCE_UNAVAILABLE")?;
        let mut settled = row.clone();
        if row.get("admissionState").is_none() {
            match receipt {
                Receipt::Bound(Some(Admission {
                    accepted: true,
                    turn_id,
                })) => {
                    settled["admissionState"] = json!("accepted");
                    settled["threadId"] = row["remote"]["target"]["threadId"].clone();
                    if let Some(turn) = turn_id {
                        settled["turnId"] = json!(turn);
                    }
                }
                Receipt::Bound(Some(Admission {
                    accepted: false, ..
                })) => settled["admissionState"] = json!("rejected"),
                Receipt::Bound(None) => (),
                Receipt::Native(_) => return Err(fail("INVALID_RESPONSE")),
            }
            if settled.get("admissionState").is_some() {
                let scope = self.creation_command_scope(&self.project_id(project)?);
                settled = self
                    .host
                    .journal
                    .native_finish(&scope, row, Some(settled))
                    .await?;
            }
        }
        let mut view = Self::command_view(Some(&settled), text(&row["remote"], "commandId")?);
        if self.capabilities_v1
            && matches!(
                row["remote"]["method"].as_str(),
                Some("session.create" | "session.send")
            )
        {
            view["serviceGeneration"] = json!(binding.session_epoch);
            if let Ok(adapter) = self.adapter(&binding.backend_id)
                && let Ok(caps) = self.effective(project, &binding.backend_id, adapter.as_ref())
            {
                view["sessionCapabilities"] = json!(caps);
            }
        }
        Ok(view)
    }
}
