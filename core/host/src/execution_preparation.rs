//! Host 准备目录、配置和工具归属；Core 与原请求回执拥有执行结果。
use super::browser_service::{BrowserProvider, PendingPageBind};
use super::schedule_connection::PreDispatchError;
use super::{Host, library_store, session_commands, worktree_catalog};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::rc::{Rc, Weak};

pub(super) fn trace_failure(phase: &str, error: &anyhow::Error) {
    // 只记录阶段及结构化错误类别，不输出请求、配置、路径或底层消息中的凭据。
    let io = error
        .downcast_ref::<std::io::Error>()
        .map(std::io::Error::kind);
    let json = error
        .downcast_ref::<serde_json::Error>()
        .map(serde_json::Error::classify);
    let rpc = error
        .downcast_ref::<super::schedule_connection::RpcFailure>()
        .and_then(|failure| failure.0["code"].as_i64());
    let code = error
        .chain()
        .find_map(|cause| match cause.to_string().as_str() {
            "GUI execution configuration unavailable; history remains readable" => {
                Some("history_only")
            }
            "配置已保存，请在当前任务和终端结束后创建新任务" => {
                Some("restart_not_safe")
            }
            "EXECUTION_CONFIGURATION_UNAVAILABLE" => Some("execution_configuration_unavailable"),
            "CORE_CONNECTION_TIMEOUT" => Some("core_connection_timeout"),
            "RESYNC_REQUIRED" => Some("resync_required"),
            "RESOURCE_UNAVAILABLE" => Some("resource_unavailable"),
            "INVALID_PARAMS" => Some("invalid_params"),
            "INVALID_RESPONSE" => Some("invalid_response"),
            "CORE_INCOMPATIBLE" => Some("core_incompatible"),
            _ => None,
        })
        .unwrap_or("unclassified");
    eprintln!(
        "Host execution preparation failed: phase={phase} code={code} io={io:?} json={json:?} rpc={rpc:?}"
    );
}

pub(super) struct PreparedCore {
    provider: BrowserProvider,
    pending: Option<PendingPageBind>,
    host: Weak<Host>,
    project: String,
    method: String,
    scope: (String, String, String),
    browser: Option<(String, (String, String, String))>,
}

fn core_result(response: Value) -> Result<Value> {
    if let Some(error) = response.get("error") {
        return Err(crate::server::schedule_connection::RpcFailure(error.clone()).into());
    }
    response.get("result").cloned().context("INVALID_RESPONSE")
}

fn attach_tools_result(response: Value) -> Result<Value> {
    if let Some(error) = response.get("error")
        && error["code"] == -32009
        && matches!(
            error["data"]["outcome"]["kind"].as_str(),
            Some("rejected" | "noMutation")
        )
    {
        // 工具挂载在持久化前被 Core 明确拒绝（如正在压缩或工具集版本漂移），转为 TARGET_CHANGED 让发送侧明确失败而不进入未知态。
        anyhow::bail!("TARGET_CHANGED");
    }
    core_result(response)
}

fn browser_capability(caps: &Value) -> Result<()> {
    ensure!(
        caps["features"]["browserToolAttachment"] == true
            && caps["browserToolBundles"]
                .as_array()
                .is_some_and(|bundles| bundles
                    .iter()
                    .any(|bundle| bundle["bundleId"] == "areal.browser.v1")),
        "CORE_INCOMPATIBLE"
    );
    Ok(())
}

pub(super) async fn prepare_core(
    host: &Rc<Host>,
    connection: &str,
    source: &str,
    project: &str,
    method: &str,
    params: &mut Value,
    observed: Option<&Value>,
) -> Result<PreparedCore> {
    ensure!(
        [
            "areal/thread/start",
            "areal/turn/start",
            "areal/turn/enqueue",
            "areal/turn/submit",
            "turn/steer"
        ]
        .contains(&method)
            && params.is_object(),
        "INVALID_PARAMS"
    );
    let connections = &host.schedules.connections;
    if method == "areal/thread/start" {
        connections.refresh_gui(host, project).await?;
        if params.get("agentProfile").is_none()
            && matches!(
                host.slots.borrow()[project].registration.source,
                crate::ProjectSource::Gui { .. }
            )
        {
            let inputs = super::schedule_connection::inputs(host, project)?;
            if let Some(profile) = crate::launch::remote_profile(&inputs)? {
                params["agentProfile"] = serde_json::to_value(profile)?;
            }
        }
    }
    let scope = connections.shared_identity(host, project)?;
    let router = &host.browsers().router;
    let start = method == "areal/thread/start";
    let thread = if start {
        None
    } else {
        params["threadId"].as_str().map(String::from)
    };
    let provider = router.choose(project, &scope.1, thread.as_deref(), connection)?;
    let mut pending = if start {
        if router.disabled()
            && let Some(tools) = params["dynamicTools"].as_array_mut()
        {
            tools.retain(|tool| tool["name"] != "browser_v1");
        }
        Some(router.pending(
            project,
            &scope.1,
            params["requestId"].as_str().context("INVALID_PARAMS")?,
            provider.clone(),
        )?)
    } else {
        None
    };
    let browser = match connections
        .frontend_browser_lease(host, &provider, project)
        .await?
    {
        None => {
            // 同一次原子观察已核对会话归属。只撤下失去宿主的完整内建工具，保留业务工具。
            if let Some(state) = observed
                && !host.browsers().owns(project)
                && state["status"]["type"] == "idle"
                && state["desktop"]["archived"] != true
                && state["parentThreadId"].is_null()
                && state["conversation"]["policy"]["kind"] != "sideReadOnlyV1"
                && state["dynamicTools"] == json!([areal_protocol::desktop::browser_v1_tool()])
            {
                ensure!(state["id"].as_str() == thread.as_deref(), "TARGET_CHANGED");
                let result = connections
                    .remote_request(
                        host,
                        project,
                        (&scope.0, &scope.1, &scope.2),
                        "areal/thread/tools/attach",
                        json!({"requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,
                    "expectedToolsetRevision":state["toolsetRevision"].as_u64().unwrap_or(0),
                    "bundleId":areal_protocol::desktop::BROWSER_V1_DETACH}),
                    )
                    .await?;
                ensure!(
                    result["bundleId"] == areal_protocol::desktop::BROWSER_V1_DETACH
                        && result["threadId"] == state["id"],
                    "INVALID_RESPONSE"
                );
            }
            None
        }
        Some(lease) => {
            let identity = connections.workbench_identity(host, project, &lease)?;
            ensure!(
                identity.0 == scope.0 && identity.1 == scope.1,
                "RESYNC_REQUIRED"
            );
            let caps = core_result(
                connections
                    .workbench_request(
                        host,
                        project,
                        &lease,
                        "areal/capabilities",
                        json!({"apiVersion":"areal.core.v1"}),
                    )
                    .await?,
            )?;
            browser_capability(&caps)?;
            if method == "areal/thread/start" {
                params["dynamicTools"] = json!([areal_protocol::desktop::browser_v1_tool()]);
            } else if method != "turn/steer" {
                let thread = params["threadId"].as_str().context("INVALID_PARAMS")?;
                let observed = core_result(
                    connections
                        .workbench_request(
                            host,
                            project,
                            &lease,
                            "thread/read",
                            json!({"threadId":thread,"includeTurns":false}),
                        )
                        .await?,
                )?;
                let state = &observed["thread"];
                if state["status"]["type"] == "idle"
                    && state["desktop"]["archived"] != true
                    && state["parentThreadId"].is_null()
                    && state["conversation"]["policy"]["kind"] != "sideReadOnlyV1"
                {
                    let attached = super::workbench_submissions::submit(host,project,&lease,"areal/thread/tools/attach",json!({"requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"expectedToolsetRevision":state["toolsetRevision"].as_u64().unwrap_or(0),"bundleId":"areal.browser.v1"}),false,true).await?;
                    attach_tools_result(attached)?;
                }
            }
            Some((lease, identity))
        }
    };
    if params["model"]["providerId"] == "areal_openai" {
        host.ensure_subscription_for_project(source, project)
            .await?;
    }
    ensure!(
        connections.shared_identity(host, project)? == scope,
        "RESYNC_REQUIRED"
    );
    if let Some((lease, _)) = &browser {
        host.browsers().check_provider(project, &provider)?;
        if let Some(thread) = thread.as_deref() {
            pending = router.pending_turn(project, &scope.1, thread, &provider, lease)?;
        }
    }
    Ok(PreparedCore {
        provider,
        pending,
        host: Rc::downgrade(host),
        project: project.into(),
        method: method.into(),
        scope,
        browser,
    })
}

impl PreparedCore {
    pub(super) fn browser_lease(&self) -> Option<&str> {
        self.browser.as_ref().map(|(lease, _)| lease.as_str())
    }

    pub(super) fn commit_turn(&mut self, host: &Host, thread: &str) {
        if let Some(pending) = self.pending.take() {
            pending.commit(&host.browsers().router, thread, self.browser_lease());
        }
    }

    fn validate_dispatch(&self, host: &Host, source: &str, params: &Value) -> Result<()> {
        ensure!(
            host.gateway.workbench.active_source().as_deref() == Some(source),
            "RESYNC_REQUIRED"
        );
        let connections = &host.schedules.connections;
        ensure!(
            connections.shared_identity(host, &self.project)? == self.scope,
            "RESYNC_REQUIRED"
        );
        if let Some((lease, identity)) = &self.browser {
            host.browsers()
                .check_provider(&self.project, &self.provider)?;
            ensure!(
                host.browsers().leases.borrow().get(&self.project) == Some(lease),
                "STALE_GENERATION"
            );
            ensure!(
                connections.frontend_owns(lease)
                    && connections.workbench_identity(host, &self.project, lease)? == *identity,
                "CAPABILITY_UNAVAILABLE"
            );
            connections.workbench_validate(host, &self.project, lease, &self.method, params)?;
        }
        Ok(())
    }

    pub(super) async fn dispatch(&mut self, source: &str, params: &Value) -> Result<Value> {
        let pending = self.pending.take();
        let rejected = |e| PreDispatchError::wrap(e, false);
        let host = self
            .host
            .upgrade()
            .context("CAPABILITY_UNAVAILABLE")
            .map_err(rejected)?;
        host.admission()
            .map_err(|e| PreDispatchError::wrap(e, true))?;
        self.validate_dispatch(&host, source, params)
            .map_err(rejected)?;
        let connections = &host.schedules.connections;
        let result = if let Some((lease, _)) = &self.browser {
            core_result(
                connections
                    .workbench_request(&host, &self.project, lease, &self.method, params.clone())
                    .await?,
            )
        } else {
            connections
                .remote_request(
                    &host,
                    &self.project,
                    (&self.scope.0, &self.scope.1, &self.scope.2),
                    &self.method,
                    params.clone(),
                )
                .await
        }?;
        if let Some(pending) = pending {
            let thread = if self.method == "areal/thread/start" {
                result["thread"]["id"]
                    .as_str()
                    .or_else(|| result["threadId"].as_str())
            } else {
                params["threadId"].as_str()
            }
            .filter(|id| !id.is_empty())
            .context("INVALID_RESPONSE")?;
            pending.commit(&host.browsers().router, thread, self.browser_lease());
        }
        Ok(result)
    }
}

pub(super) struct PreparedCreation {
    pending: Option<PendingPageBind>,
    host: Weak<Host>,
    logical: String,
    project: String,
    scope: (String, String, String),
    browser_lease: Option<(String, (String, String, String))>,
    core_params: Value,
}

pub(super) async fn prepare(
    host: &Rc<Host>,
    connection: &str,
    source: &str,
    logical: &str,
    input: &Value,
) -> Result<PreparedCreation> {
    let object = input.as_object().context("INVALID_PARAMS")?;
    ensure!(
        object.keys().all(|key| [
            "projectId",
            "requestId",
            "worktree",
            "options",
            "parameters",
            "profile",
            "model",
            "browserEnabled",
            "firstMessage"
        ]
        .contains(&key.as_str())),
        "INVALID_PARAMS"
    );
    let id = input["requestId"].as_str().context("INVALID_PARAMS")?;
    uuid::Uuid::parse_str(id).context("INVALID_PARAMS")?;
    ensure!(
        input.get("browserEnabled").is_none_or(Value::is_boolean),
        "INVALID_PARAMS"
    );
    let first = super::gateway_owner::parse_first_message(input, true, 64 * 1024)?;
    let mut options = json!({"permissionPreset":"ask"});
    if let Some(requested) = input.get("options") {
        options
            .as_object_mut()
            .unwrap()
            .extend(requested.as_object().context("INVALID_PARAMS")?.clone());
    }
    if let Some(preset) = first.as_ref().and_then(|msg| msg.permission_preset) {
        options["permissionPreset"] = serde_json::to_value(preset)?;
    }
    let model = if let Some(msg) = first.as_ref().filter(|msg| msg.has_model) {
        serde_json::to_value(&msg.model)?
    } else {
        input.get("model").cloned().unwrap_or(Value::Null)
    };
    let parameters =
        if let Some(msg_params) = first.as_ref().and_then(|msg| msg.parameters.as_ref()) {
            serde_json::to_value(msg_params)?
        } else {
            input.get("parameters").cloned().unwrap_or(json!({}))
        };
    // 先验证客户端配置，非法配置不能先产生工作树或创建记录。
    let mut params: areal_protocol::desktop::ThreadStart = serde_json::from_value(json!({
        "requestId":id,"options":options,"model":model,
        "parameters":parameters,"agentProfile":input.get("profile")
    }))
    .context("INVALID_PARAMS")?;
    params.first_input = first.map(|msg| msg.input);
    let target =
        worktree_catalog::prepare_thread_target(host, source, logical, input.clone()).await?;
    let project = target["projectId"]
        .as_str()
        .context("INVALID_RESPONSE")?
        .to_owned();
    let root = target["root"]
        .as_str()
        .context("INVALID_RESPONSE")?
        .to_owned();
    let connections = &host.schedules.connections;
    let scope = connections.shared_identity(host, &project)?;
    let caps = session_commands::core_capabilities(host, &project).await?;
    ensure!(
        params.first_input.is_none() || caps["features"]["threadStartFirstInput"] == true,
        "CORE_INCOMPATIBLE"
    );
    ensure!(
        params
            .options
            .as_ref()
            .and_then(|opts| opts.permission_preset)
            != Some(areal_protocol::desktop::PermissionPreset::FullAccess)
            || caps["features"]["permissionFullAccess"] == true,
        "CORE_INCOMPATIBLE"
    );
    ensure!(
        session_commands::has_method(&caps, "areal/thread/start")
            && session_commands::has_method(&caps, "areal/request/read"),
        "CORE_INCOMPATIBLE"
    );
    params.cwd = Some(root);
    params.creation_admission = Some(
        serde_json::from_value(caps["features"]["threadCreationJournal"]["binding"].clone())
            .context("CORE_INCOMPATIBLE")?,
    );
    if input.get("profile").is_none() {
        params.agent_profile = target
            .get("resourceProfile")
            .filter(|value| !value.is_null())
            .cloned()
            .map(serde_json::from_value)
            .transpose()?;
    }
    if params
        .model
        .as_ref()
        .is_some_and(|model| model.provider_id == "areal_openai")
    {
        host.ensure_subscription_for_project(source, &project)
            .await?;
    }
    let router = &host.browsers().router;
    let pending = if input["browserEnabled"] == true
        || (input.get("browserEnabled").is_none() && router.offers_nsh(connection))
    {
        let provider = router.choose(&project, &scope.1, None, connection)?;
        Some(router.pending(&project, &scope.1, id, provider)?)
    } else {
        None
    };
    let browser_lease = if let Some(bind) = &pending
        && !router.disabled()
    {
        browser_capability(&caps)?;
        let lease = connections
            .frontend_browser_lease(host, &bind.provider, &project)
            .await?
            .context("CAPABILITY_UNAVAILABLE")?;
        params.dynamic_tools = vec![areal_protocol::desktop::browser_v1_tool()];
        let identity = connections.workbench_identity(host, &project, &lease)?;
        ensure!(
            identity.0 == scope.0 && identity.1 == scope.1,
            "RESYNC_REQUIRED"
        );
        Some((lease, identity))
    } else {
        None
    };
    ensure!(
        connections.shared_identity(host, &project)? == scope,
        "RESYNC_REQUIRED"
    );
    Ok(PreparedCreation {
        pending,
        host: Rc::downgrade(host),
        logical: logical.into(),
        project,
        scope,
        browser_lease,
        core_params: serde_json::to_value(params)?,
    })
}

impl PreparedCreation {
    pub(super) async fn dispatch(&mut self, source: &str, input: &Value) -> Result<Value> {
        let pending = self.pending.take();
        let host = self.host.upgrade().context("CAPABILITY_UNAVAILABLE")?;
        host.admission()?;
        ensure!(
            host.gateway.workbench.active_source().as_deref() == Some(source),
            "RESYNC_REQUIRED"
        );
        ensure!(
            host.schedules
                .connections
                .shared_identity(&host, &self.project)?
                == self.scope,
            "RESYNC_REQUIRED"
        );
        if let Some((lease, identity)) = &self.browser_lease {
            let bind = pending.as_ref().context("CAPABILITY_UNAVAILABLE")?;
            host.browsers()
                .check_provider(&self.project, &bind.provider)?;
            ensure!(
                host.browsers().leases.borrow().get(&self.project) == Some(lease),
                "STALE_GENERATION"
            );
            ensure!(
                host.schedules.connections.frontend_owns(lease),
                "CAPABILITY_UNAVAILABLE"
            );
            ensure!(
                host.schedules
                    .connections
                    .workbench_identity(&host, &self.project, lease)?
                    == *identity,
                "RESYNC_REQUIRED"
            );
        }
        let id = input["requestId"].as_str().context("INVALID_PARAMS")?;
        worktree_catalog::bind_thread_target_with_lease(
            &host,
            source,
            &self.logical,
            id,
            self.core_params.clone(),
            self.browser_lease.as_ref().map(|(lease, _)| lease.as_str()),
            pending,
        )
        .await?;
        let result =
            worktree_catalog::read_thread_target(&host, source, &self.logical, input.clone())
                .await?;
        if let Some(thread) = result["threadId"].as_str() {
            let alias = result["executionProjectId"]
                .as_str()
                .context("INVALID_RESPONSE")?;
            session_commands::record_thread_owner(
                &library_store::source_home(&host, source)?,
                alias,
                thread,
            );
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::attach_tools_result;
    use crate::server::schedule_connection::RpcFailure;
    use serde_json::json;

    #[test]
    fn attach_tools_result_maps_typed_rejected_conflict_to_target_changed() {
        for kind in ["rejected", "noMutation"] {
            let error = attach_tools_result(json!({
                "error": {
                    "code": -32009,
                    "message": "conflict",
                    "data": { "outcome": { "kind": kind } }
                }
            }))
            .unwrap_err();
            assert_eq!(error.to_string(), "TARGET_CHANGED");
            assert!(error.downcast_ref::<RpcFailure>().is_none());
        }

        let untyped_conflict = attach_tools_result(json!({
            "error": { "code": -32009, "message": "conflict" }
        }))
        .unwrap_err();
        assert_eq!(
            untyped_conflict
                .downcast_ref::<RpcFailure>()
                .expect("untyped -32009 must remain RpcFailure")
                .0["code"],
            -32009
        );

        let storage_error = attach_tools_result(json!({
            "error": { "code": -32603, "message": "storage failed" }
        }))
        .unwrap_err();
        assert_eq!(
            storage_error
                .downcast_ref::<RpcFailure>()
                .expect("storage error must remain RpcFailure")
                .0["code"],
            -32603
        );

        let ok = attach_tools_result(json!({
            "result": { "threadId": "t1", "toolsetRevision": 1 }
        }))
        .unwrap();
        assert_eq!(ok["toolsetRevision"], 1);
    }
}
