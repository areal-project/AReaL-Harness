use super::*;
impl NativeSession<'_> {
    async fn interaction(&self, project: &str, generation: &str, params: &Value) -> Result<Value> {
        let thread = text(params, "threadId")?;
        text(params, "turnId")?;
        text(params, "interactionId")?;
        let result = match self
            .rpc(
                project,
                generation,
                "areal/interaction/list",
                json!({"threadId":thread}),
            )
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let missing = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .is_some_and(|failure| failure.0["code"] == -32004);
                if !missing {
                    return Err(error);
                }
                self.authorize(Some(project), "observe")?;
                ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
                return Err(fail("TARGET_CHANGED"));
            }
        };
        result["data"]
            .as_array()
            .and_then(|items| {
                items.iter().find(|item| {
                    item["threadId"] == params["threadId"]
                        && item["turnId"] == params["turnId"]
                        && item["requestId"] == params["interactionId"]
                })
            })
            .cloned()
            .context("TARGET_CHANGED")
    }
    pub(crate) async fn interaction_page(
        &self,
        project: &str,
        generation: &str,
        params: &Value,
        offset: usize,
        max_bytes: usize,
    ) -> Result<(Value, String, usize, String, usize)> {
        let (id, _) = self.project(project)?;
        let thread = text(params, "threadId")?;
        let turn = text(params, "turnId")?;
        let interaction_id = text(params, "interactionId")?;
        if self
            .host
            .schedules
            .connections
            .supports_interaction_read(&self.host, &id)
        {
            match self
                .rpc(
                    project,
                    generation,
                    "areal/interaction/read",
                    json!({
                        "threadId": thread,
                        "turnId": turn,
                        "requestId": interaction_id,
                        "offset": offset,
                        "maxBytes": max_bytes,
                    }),
                )
                .await
            {
                Ok(result) => {
                    let item = result
                        .get("interaction")
                        .filter(|v| {
                            v.is_object()
                                && v["threadId"] == thread
                                && v["turnId"] == turn
                                && v["requestId"] == interaction_id
                        })
                        .cloned()
                        .context("CORE_INCOMPATIBLE")?;
                    let body_version = result["bodyVersion"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .context("CORE_INCOMPATIBLE")?
                        .to_owned();
                    let total_bytes =
                        result["totalBytes"].as_u64().context("CORE_INCOMPATIBLE")? as usize;
                    let returned_offset =
                        result["offsetUtf8"].as_u64().context("CORE_INCOMPATIBLE")? as usize;
                    let chunk = result["chunk"]
                        .as_str()
                        .context("CORE_INCOMPATIBLE")?
                        .to_owned();
                    let next_offset = result["nextOffsetUtf8"]
                        .as_u64()
                        .context("CORE_INCOMPATIBLE")?
                        as usize;
                    let complete = result["complete"].as_bool().context("CORE_INCOMPATIBLE")?;
                    ensure!(
                        returned_offset == offset
                            && next_offset == offset.saturating_add(chunk.len())
                            && next_offset <= total_bytes
                            && chunk.len() <= max_bytes
                            && (max_bytes == 0 || offset >= total_bytes || next_offset > offset)
                            && complete == (next_offset == total_bytes),
                        "CORE_INCOMPATIBLE"
                    );
                    return Ok((item, body_version, total_bytes, chunk, next_offset));
                }
                Err(error) => {
                    let rpc_code = error
                        .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                        .and_then(|failure| failure.0["code"].as_i64());
                    if rpc_code == Some(-32004) {
                        self.authorize(Some(project), "observe")?;
                        ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
                        return Err(fail("TARGET_CHANGED"));
                    }
                    if rpc_code != Some(-32601) {
                        return Err(error);
                    }
                    // 能力声明异常回退整表 `areal/interaction/list`。
                }
            }
        }
        let item = self.interaction(project, generation, params).await?;
        let review = Self::interaction_body(&item);
        let body = serde_json::to_string(&review)?;
        let body_version = areal_local_service::storage::digest(body.as_bytes());
        let total_bytes = body.len();
        ensure!(
            (offset < total_bytes || offset == 0) && body.is_char_boundary(offset),
            "INVALID_PARAMS"
        );
        let mut end = offset.saturating_add(max_bytes).min(total_bytes);
        while end > offset && !body.is_char_boundary(end) {
            end -= 1;
        }
        Ok((
            item,
            body_version,
            total_bytes,
            body[offset..end].to_owned(),
            end,
        ))
    }
    fn interaction_body(item: &Value) -> Value {
        let permissions = match &item["effectivePermissions"] {
            Value::Object(obj) => {
                let mut filtered = obj.clone();
                filtered.remove("grant");
                filtered.remove("runtime");
                Value::Object(filtered)
            }
            other => other.clone(),
        };
        json!({"tool":item["tool"],"generation":item["generation"],"effectiveArguments":item["effectiveArguments"],"effectivePermissions":permissions,"questions":item.get("questions").cloned().unwrap_or(json!([]))})
    }
    // 领域执行状态放在堆上，避免通用网关 future 内联携带创建、管理与模型准备的整棵状态机。
    pub(super) async fn respond(
        &self,
        project: &str,
        generation: &str,
        request: &Value,
    ) -> Result<Value> {
        let params = &request["params"];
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
            ) && exact(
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
        text(params, "threadId")?;
        text(params, "turnId")?;
        text(params, "interactionId")?;
        let capability = "answer";
        self.authorize(Some(project), capability)?;
        Session::validate_answer(params, self.gui_write)?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Semantic<'a> {
            method: &'a str,
            thread_id: &'a Value,
            turn_id: &'a Value,
            interaction_id: &'a Value,
            #[serde(skip_serializing_if = "Option::is_none")]
            arguments_digest: Option<&'a Value>,
            #[serde(skip_serializing_if = "Option::is_none")]
            decision: Option<&'a Value>,
            #[serde(skip_serializing_if = "Option::is_none")]
            answers: Option<&'a Value>,
        }
        let semantic = Semantic {
            method: "interaction.respond",
            thread_id: &params["threadId"],
            turn_id: &params["turnId"],
            interaction_id: &params["interactionId"],
            arguments_digest: params.get("argumentsDigest"),
            decision: params.get("decision"),
            answers: params.get("answers"),
        };
        let digest = areal_local_service::storage::digest(&serde_json::to_vec(&semantic)?);
        if let Some(record) = self.command_record(project, &command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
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
        if params["decision"] != "deny" {
            let page0 = self
                .interaction_page(project, generation, params, 0, 0)
                .await;
            if let Some(record) = self.command_record(project, &command)? {
                self.authorize(Some(project), capability)?;
                ensure!(
                    record["remote"]["semanticDigest"] == digest,
                    "COMMAND_CONFLICT"
                );
                return self.command_result(project, Some(&record), &command).await;
            }
            let (item, body_version, total_bytes, _, _) = page0?;
            ensure!(
                item["status"] == "pending"
                    && item["expiresAt"].as_i64().is_some_and(|at| at
                        > std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs() as i64),
                "TARGET_CHANGED"
            );
            if item["kind"] == "approval" {
                // 记住授权只对声明 gui-write-v1 的客户端开放，且以 Core 给出的 rememberAllowed 为准。
                ensure!(
                    params["decision"] == "allowOnce"
                        || item["effectivePermissions"]["rememberAllowed"] == true,
                    "INVALID_PARAMS"
                );
                ensure!(
                    params["argumentsDigest"] == item["argumentsDigest"],
                    "TARGET_CHANGED"
                );
            } else {
                ensure!(
                    item["kind"] == "question" && params.get("decision").is_none(),
                    "INVALID_PARAMS"
                );
                let answers = params["answers"].as_object().context("INVALID_PARAMS")?;
                let owned_questions;
                let questions = if let Some(inline) = item["questions"]
                    .as_array()
                    .filter(|questions| !questions.is_empty())
                {
                    inline
                } else {
                    // `areal/interaction/read` 会剥离元数据中的 `questions` 避免超 128 KiB；
                    // 此处按分片读取规范审阅正文并在写入 journal 前完成答案校验。
                    ensure!(total_bytes <= 2 * 1024 * 1024, "RESOURCE_UNAVAILABLE");
                    let mut offset = 0usize;
                    let mut assembled = String::new();
                    while offset < total_bytes {
                        let chunk_res = self
                            .interaction_page(project, generation, params, offset, 65_536)
                            .await;
                        // 每次分片异步返回后优先核对原命令回执（保留授权校验），
                        // 防止并发同 commandId 已落盘后此处按旧令牌或漂移返回矛盾的 TARGET_CHANGED。
                        if let Some(record) = self.command_record(project, &command)? {
                            self.authorize(Some(project), capability)?;
                            ensure!(
                                record["remote"]["semanticDigest"] == digest,
                                "COMMAND_CONFLICT"
                            );
                            return self.command_result(project, Some(&record), &command).await;
                        }
                        let (_, chunk_version, chunk_total, chunk, next_offset) = chunk_res?;
                        ensure!(
                            chunk_version == body_version
                                && chunk_total == total_bytes
                                && next_offset > offset,
                            "TARGET_CHANGED"
                        );
                        assembled.push_str(&chunk);
                        offset = next_offset;
                    }
                    let parsed: Value =
                        serde_json::from_str(&assembled).context("CORE_INCOMPATIBLE")?;
                    owned_questions = parsed
                        .get("questions")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    &owned_questions
                };
                ensure!(
                    !questions.is_empty()
                        && questions.len() <= 8
                        && answers.len() == questions.len()
                        && questions.iter().all(|question| {
                            question["id"].as_str().is_some_and(|id| {
                                answers.get(id).is_some_and(|answer| {
                                    question["allowFreeText"] == true
                                        || question["options"]
                                            .as_array()
                                            .is_some_and(|options| options.contains(answer))
                                })
                            })
                        }),
                    "INVALID_PARAMS"
                );
            }
            let target = json!({"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"],"kind":item["kind"],"argumentsDigest":item["argumentsDigest"],"expiresAt":item["expiresAt"]});
            let scope = self.scope(project, generation, &target, &body_version);
            ensure!(
                params.get("reviewToken").is_some()
                    && self.offset(params.get("reviewToken"), &scope)? == total_bytes,
                "REVIEW_INCOMPLETE"
            );
        }
        // 所有异步点查结束后、journal 写入前无 `.await` 再做最终查重，防止并发同 commandId 重复准入。
        if let Some(record) = self.command_record(project, &command)? {
            self.authorize(Some(project), capability)?;
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), &command).await;
        }
        let mut native = json!({"threadId":params["threadId"],"turnId":params["turnId"],"requestId":params["interactionId"]});
        if let Some(decision) = params.get("decision") {
            native["decision"] = decision.clone();
            native["argumentsDigest"] = params["argumentsDigest"].clone();
        } else {
            native["answers"] = params["answers"].clone();
        }
        let (id, _) = self.project(project)?;
        let (revision, mut snapshot) = self.host.journal.native_snapshot(&id)?;
        ensure!(
            crate::journal::has_capacity(&snapshot),
            "RESOURCE_UNAVAILABLE"
        );
        let operation = uuid::Uuid::new_v4().to_string();
        let mut target = json!({"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"]});
        if let Some(value) = params.get("argumentsDigest") {
            target["argumentsDigest"] = value.clone();
        }
        let record = json!({"method":"areal/interaction/respond","operationId":operation,"params":native,"threadId":params["threadId"],"turnId":params["turnId"],"remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":project,"commandId":command,"method":"interaction.respond","capability":capability,"admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":target}});
        self.authorize(Some(project), capability)?;
        ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
        snapshot["pending"]
            .as_array_mut()
            .unwrap()
            .push(record.clone());
        self.host.journal.native_replace(&id, revision, snapshot)?;
        let (service_id, current, connection_id) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        self.authorize(Some(project), capability)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let result = self
            .host
            .schedules
            .connections
            .remote_request(
                &self.host,
                &id,
                (&service_id, generation, &connection_id),
                "areal/interaction/respond",
                native,
            )
            .await;
        // 未得到权威回应时保留原 pending；查询只能返回原关联，不能再次派发。
        let mut settled = record.clone();
        match result {
            Ok(receipt) => {
                settled["admissionState"] = json!("accepted");
                settled["receipt"] = receipt;
            }
            Err(error) => {
                let definitive = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .filter(|failure| {
                        failure.0["code"]
                            .as_i64()
                            .is_some_and(|code| code != -32603)
                    });
                let Some(failure) = definitive else {
                    return self.command_result(project, Some(&record), &command).await;
                };
                settled["admissionState"] = json!("rejected");
                settled["error"] = failure.0.clone();
            }
        }
        settled["accepted"] = json!(settled["admissionState"] == "accepted");
        settled.as_object_mut().unwrap().remove("params");
        let (revision, mut snapshot) = self.host.journal.native_snapshot(&id)?;
        snapshot["pending"]
            .as_array_mut()
            .unwrap()
            .retain(|entry| entry["operationId"] != operation);
        snapshot["outcomes"][&operation] = settled.clone();
        self.host.journal.native_replace(&id, revision, snapshot)?;
        self.authorize(Some(project), capability)?;
        self.command_result(project, Some(&settled), &command).await
    }
}
