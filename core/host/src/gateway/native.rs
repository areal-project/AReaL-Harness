use super::*;
#[path = "native_interactions.rs"]
mod interactions;
use areal_protocol::host::ModelSummaryFieldSupportedParams as Params;

pub(crate) struct NativeCoreAdapter;
pub(crate) struct NativeSession<'a>(pub &'a Session, pub Option<&'a str>);
impl NativeSession<'_> {
    pub(crate) fn revalidate(&self, project: &str) -> Result<()> {
        if let Some(revision) = self.1 {
            ensure!(
                self.effective(project, CORE, &NativeCoreAdapter)?
                    .capabilities_revision
                    == revision,
                "TARGET_CHANGED"
            );
        }
        Ok(())
    }
}
impl std::ops::Deref for NativeSession<'_> {
    type Target = Session;
    fn deref(&self) -> &Session {
        self.0
    }
}

impl NativeCoreAdapter {
    pub(crate) fn project_receipt(record: &Value, result: &mut Value) {
        if matches!(
            record["remote"]["method"].as_str(),
            Some(
                "session.create"
                    | "session.send"
                    | "session.control"
                    | "task.pause"
                    | "task.question.reply"
            )
        ) && record["method"] != "turn/steer"
        {
            result["nativeRequestId"] = record["operationId"].clone();
        }
        if let Some(error) = record.get("error") {
            if error["stage"] == "pre_dispatch" {
                result["error"] = json!({"code":error_code(error["code"].as_str().unwrap_or_default()),
                    "stage":"pre_dispatch","message":"命令未发送，请检查后重试"});
                return;
            }
            let core = error["coreCode"]
                .as_i64()
                .or_else(|| error["code"].as_i64());
            let code = if matches!(
                error["data"]["reason"].as_str(),
                Some("CREDENTIAL_UNAVAILABLE" | "MODEL_CREDENTIAL_UNAVAILABLE")
            ) {
                "PROVIDER_CREDENTIAL_REQUIRED"
            } else if error["data"]["reason"] == "EXECUTION_CONFIGURATION_UNAVAILABLE" {
                "EXECUTION_CONFIGURATION_UNAVAILABLE"
            } else if error["data"]["reason"] == "INPUT_LIMIT_EXCEEDED" {
                "INPUT_LIMIT_EXCEEDED"
            } else if error["data"]["reason"] == "MODEL_REASONING_EFFORT_UNSUPPORTED" {
                "MODEL_REASONING_EFFORT_UNSUPPORTED"
            } else if error["data"]["reason"] == "TOOL_HOST_UNAVAILABLE" {
                "CAPABILITY_UNAVAILABLE"
            } else if matches!(
                record["remote"]["method"].as_str(),
                Some("session.send" | "session.create")
            ) && error["code"] == "UNSUPPORTED_PROFILE"
            {
                "UNSUPPORTED_PROFILE"
            } else {
                match core {
                    Some(-32009) => "TARGET_CHANGED",
                    Some(-32001) => "CAPACITY_EXCEEDED",
                    Some(-32602) => "INVALID_PARAMS",
                    _ => "CORE_UNAVAILABLE",
                }
            };
            let message = match code {
                "CAPABILITY_UNAVAILABLE" => {
                    "Host 无法连接此会话所需的工具，请检查工具运行环境后重试"
                }
                "PROVIDER_CREDENTIAL_REQUIRED" => "模型服务凭据不可用，请检查模型服务设置后重试",
                "EXECUTION_CONFIGURATION_UNAVAILABLE" => {
                    "历史仍可读取，请修复会话的执行配置后再发送"
                }
                "MODEL_REASONING_EFFORT_UNSUPPORTED" => {
                    "当前模型不支持所选思考强度，请改选支持的档位或默认配置"
                }
                "INPUT_LIMIT_EXCEEDED" => "输入内容超出上限，请精简后重试",
                _ => "命令未受理，请刷新状态后检查草稿",
            };
            result["error"] = json!({"code":code,"message":message});
            if let Some(core) = core {
                result["error"]["coreCode"] = json!(core);
            }
        }
    }
    pub(crate) async fn unpaged_models(
        s: &Session,
        project: &str,
        request: &Value,
    ) -> Result<Value> {
        match s.project(project) {
            Ok((_, generation)) => s.project_models(project, &generation, request).await,
            Err(_) => {
                let result = s.persisted_model_catalog(project, request).await?;
                ensure!(s.project(project).is_err(), "RESYNC_REQUIRED");
                Ok(result)
            }
        }
    }
}

#[async_trait::async_trait(?Send)]
impl AgentAdapter for NativeCoreAdapter {
    fn probe(&self, s: &Session, project: &str) -> Result<Flags> {
        let current = s.project(project).ok();
        let online = current.is_some();
        let caps = current
            .as_ref()
            .and_then(|(id, _)| {
                s.host
                    .schedules
                    .connections
                    .model_capabilities(&s.host, id)
                    .ok()
                    .flatten()
            })
            .unwrap_or_default();
        let supports = |name: &str| {
            caps["methods"]
                .as_array()
                .is_some_and(|ms| ms.iter().any(|m| m == name))
        };
        let local_project = !crate::server::cloud_sessions::CloudSessions::is_virtual(project);
        Ok(Flags {
            history: online || (s.local && local_project),
            resume: online,
            receipt_lookup: true,
            cancel: online,
            approval: online,
            tools: online,
            attachments: online,
            watch: online,
            browser: online && local_project,
            terminal: online && local_project,
            tasks: supports("areal/task/create") && supports("areal/inbox/list"),
            model_params: online,
        })
    }
    async fn open(&self, s: &mut Session, c: Call<'_>) -> Result<Receipt> {
        ensure!(
            c.binding.is_none() && c.operation.is_none(),
            "RESOURCE_UNAVAILABLE"
        );
        NativeSession(s, c.expected_capabilities)
            .create_session(c.project, c.generation, c.request)
            .await
            .map(Receipt::Native)
    }
    async fn submit(&self, s: &mut Session, c: Call<'_>) -> Result<Receipt> {
        ensure!(
            c.binding.is_none() && c.operation.is_none(),
            "RESOURCE_UNAVAILABLE"
        );
        NativeSession(s, c.expected_capabilities)
            .send_session(c.project, c.generation, c.request)
            .await
            .map(Receipt::Native)
    }
    async fn events(&self, s: &mut Session, c: Call<'_>) -> Result<Value> {
        let params = &c.request["params"];
        if s.gui_read && params["view"] == "conversation" && params["mode"] == "auto" {
            s.open_session_auto(c.project, params).await
        } else {
            s.open_session(c.project, c.generation, params).await
        }
    }
    fn drain(&self, s: &mut Session, c: Call<'_>) -> Result<Value> {
        s.close_session(c.project, &c.request["params"])
    }
    async fn interrupt(&self, s: &mut Session, c: Call<'_>) -> Result<Receipt> {
        NativeSession(s, None)
            .stop_turn(c.project, c.generation, c.request)
            .await
            .map(Receipt::Native)
    }
    async fn decide(&self, s: &mut Session, c: Call<'_>) -> Result<Receipt> {
        NativeSession(s, None)
            .respond(c.project, c.generation, c.request)
            .await
            .map(Receipt::Native)
    }
    async fn reconcile(
        &self,
        s: &Session,
        project: &str,
        binding: Option<&Binding>,
        record: &Value,
    ) -> Result<Receipt> {
        ensure!(binding.is_none(), "RESOURCE_UNAVAILABLE");
        let native = NativeSession(s, None);
        let row = match record["remote"]["method"].as_str() {
            Some("session.create") => native.reconcile_creation(project, record).await?,
            Some("session.send" | "session.control" | "task.pause" | "task.question.reply") => {
                native.reconcile_submission(project, record).await?
            }
            _ => record.clone(),
        };
        Ok(Receipt::Native(row))
    }
    async fn list_models(
        &self,
        s: &Session,
        project: &str,
        query: &PageQuery,
    ) -> Result<ModelPage> {
        let request = json!({"context":{"projectId":project},"params":{}});
        let current = s.project(project).ok();
        let catalog = match &current {
            Some((_, generation)) => s.model_source(project, generation, &request, true).await?,
            None => s.persisted_source(project, &request, true).await?,
        };
        ensure!(s.project(project).ok() == current, "TARGET_CHANGED");
        let items = model_summaries(&catalog)?;
        let revision = current.as_ref().and_then(|(id, _)| {
            s.host
                .schedules
                .connections
                .model_catalog_revision(&s.host, id)
                .ok()
        });
        let page = ModelPage {
            project_id: project.into(),
            backend_id: CORE.into(),
            models: Vec::new(),
            next_cursor: None,
            catalog_revision: digest(&serde_json::to_vec(&(revision, &catalog))?),
            service_generation: current.map(|(_, g)| g),
            features: catalog
                .get("features")
                .cloned()
                .map(serde_json::from_value)
                .transpose()?,
            session_capabilities: s
                .capabilities_v1
                .then(|| s.effective(project, CORE, self))
                .transpose()?,
        };
        s.paginate(query, page, items)
    }
}

// Core 将默认连接放在首行。它可能与具名默认模型同名，isDefault 也可能为 false。
// 只识别网关投影后的完整别名，避免把缺失供应商的坏数据当成默认连接。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CoreDefaultAlias {
    provider_id: (),
    provider_revision: (),
    model_id: String,
    display_name: String,
    is_default: bool,
    available: bool,
    context_window_tokens: Option<u64>,
    parameters: areal_protocol::desktop::ModelParameters,
    reasoning_effort_options: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capabilities: Option<areal_protocol::desktop::ModelCapabilityConfig>,
}

fn model_summaries(catalog: &Value) -> Result<Vec<ModelSummary>> {
    let mut rows = catalog["models"]
        .as_array()
        .context("INVALID_RESPONSE")?
        .as_slice();
    if let Some((first, rest)) = rows.split_first()
        && first.get("providerId") == Some(&Value::Null)
    {
        let alias = CoreDefaultAlias::deserialize(first).context("INVALID_PARAMS")?;
        // 回转核对必需的显式 null，反序列化本身无法区分字段缺失与 null。
        ensure!(
            text(first, "modelId")? == alias.display_name && serde_json::to_value(alias)? == *first,
            "INVALID_PARAMS"
        );
        rows = rest;
    }
    rows.iter()
        .map(|m| {
            let supported =
                |key: &str| !m["parameters"][key].is_null() && m["parameters"][key] != false;
            let id = text(m, "modelId")?;
            Ok(ModelSummary {
                id: id.into(),
                provider: text(m, "providerId")?.into(),
                display_name: m["displayName"].as_str().unwrap_or(id).into(),
                available: m["available"] != false && m["availability"] != "checking",
                supported_params: Params {
                    temperature: supported("temperature"),
                    max_output_tokens: supported("maxOutputTokens"),
                    context_window_tokens: supported("contextWindowTokens"),
                    reasoning_effort: supported("reasoningEffort")
                        || m["reasoningEffortOptions"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty()),
                    reasoning_summary: supported("reasoningSummary"),
                    service_tier: supported("serviceTier"),
                },
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alias() -> Value {
        json!({
            "providerId":null, "providerRevision":null, "modelId":"fixture",
            "displayName":"fixture", "isDefault":false, "available":true,
            "contextWindowTokens":null, "reasoningEffortOptions":[],
            "parameters":{"maxOutputTokens":16384,"reasoningEffort":null,"temperature":null}
        })
    }

    #[test]
    fn model_summaries_preserve_named_models_beside_core_alias() {
        let mut other = alias();
        other["isDefault"] = json!(true);
        other["contextWindowTokens"] = json!(8192);
        other["reasoningEffortOptions"] = json!(["low"]);
        other["capabilities"] =
            json!({"tools":true,"vision":false,"reasoning":true,"reasoningEffortOptions":["low"]});
        for default in [alias(), other] {
            let catalog = json!({"models":[default,
                {"providerId":"first","modelId":"fixture","available":true},
                {"providerId":"second","modelId":"fixture","available":false}]});
            let rows = model_summaries(&catalog).unwrap();
            assert_eq!(rows.len(), 2);
            assert_eq!(
                (&*rows[0].provider, &*rows[0].id, rows[0].available),
                ("first", "fixture", true)
            );
            assert_eq!(
                (&*rows[1].provider, &*rows[1].id, rows[1].available),
                ("second", "fixture", false)
            );
        }
    }

    #[test]
    fn model_summaries_reject_malformed_aliases() {
        let reject = |row: Value| {
            let catalog = json!({"models":[row,{"providerId":"p","modelId":"fixture"}]});
            assert_eq!(
                model_summaries(&catalog).unwrap_err().to_string(),
                "INVALID_PARAMS",
                "{catalog}"
            );
        };
        for field in alias().as_object().unwrap().keys() {
            let mut row = alias();
            row.as_object_mut().unwrap().remove(field);
            reject(row);
        }
        for (key, value) in [
            ("providerId", json!(false)),
            ("providerId", json!("")),
            ("providerRevision", json!(1)),
            ("modelId", json!(42)),
            ("modelId", json!("")),
            ("modelId", json!("x".repeat(129))),
            ("displayName", json!("other")),
            ("isDefault", json!("false")),
            ("available", Value::Null),
            ("parameters", json!({})),
            ("contextWindowTokens", json!(-1)),
            ("reasoningEffortOptions", json!([1])),
            ("capabilities", json!({})),
            ("providerName", json!("p")),
        ] {
            let mut row = alias();
            row[key] = value;
            reject(row);
        }
        let duplicate = json!({"models":[alias(),alias()]});
        assert_eq!(
            model_summaries(&duplicate).unwrap_err().to_string(),
            "INVALID_PARAMS"
        );
    }
}
