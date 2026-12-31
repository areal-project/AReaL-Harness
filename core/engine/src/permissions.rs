//! 权限模式和记忆由 Core 统一判定，客户端只提交已展示请求的回答。
mod reviewer;
pub(crate) use reviewer::ReviewOutcome;
mod scopes;
use crate::*;
use areal_config::{ConfigSource, PermissionConfig, PermissionMode};
use areal_protocol::desktop::PermissionGrant;
pub(crate) use scopes::{additional_schema, read_permission_tool};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) fn can_request_permissions(
    config: Option<&areal_protocol::desktop::EffectiveConfig>,
    thread: &Thread,
    research: bool,
) -> bool {
    use areal_protocol::desktop::PermissionPreset::{Ask, AutoReview};
    config.is_some_and(|c| {
        !c.read_only && matches!(c.options.permission_preset, Some(Ask | AutoReview))
    }) && !thread.is_read_only_side()
        && thread.parent_thread_id.is_none()
        && !research
}

// 基础网络策略与实际 scope 请求共用；继承仍受 Runtime 上限和单次授权约束。
pub(crate) fn base_network_policy(
    configuration: Option<&areal_protocol::desktop::EffectiveConfig>,
    side: bool,
) -> areal_runtime_protocol::NetworkRequest {
    if side
        || configuration.is_some_and(|config| {
            config.read_only
                || config.options.permission_preset.is_some_and(|preset| {
                    preset != areal_protocol::desktop::PermissionPreset::FullAccess
                })
        })
    {
        areal_runtime_protocol::NetworkRequest::Deny
    } else {
        areal_runtime_protocol::NetworkRequest::Inherit
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct ProjectGrants {
    pub workspace: String,
    pub grants: Vec<PermissionGrant>,
}

#[derive(Default)]
pub(crate) struct Permissions {
    pub config: std::sync::OnceLock<(PermissionConfig, Option<ConfigSource>)>,
    pub project: Mutex<ProjectGrants>,
    pub corrupted: std::sync::OnceLock<String>,
}

fn explicit_tool_action(config: &PermissionConfig, tool: &str) -> Option<&'static str> {
    [
        (&config.deny, "deny"),
        (&config.ask, "ask"),
        (&config.allow, "allow"),
    ]
    .into_iter()
    .find_map(|(rules, action)| {
        rules
            .iter()
            .any(|pattern| matches_tool(pattern, tool))
            .then_some(action)
    })
}

impl Engine {
    async fn browser_restrictions(&self, cell: &Cell) -> String {
        let state = cell.state.lock().await;
        restrictions(
            state
                .thread
                .turns
                .last()
                .and_then(|turn| turn.configuration.as_ref()),
        )
        .to_string()
    }

    pub(crate) async fn browser_permitted(&self, cell: &Cell, arguments: &Value) -> bool {
        let plan = &arguments["plan"];
        let Some(mut key) = browser_permit_key(plan) else {
            return false;
        };
        key.push_str(&self.browser_restrictions(cell).await);
        if !cell.browser_permits.lock().await.contains(&key) {
            return false;
        }
        browser_safe_plan(plan)
    }

    pub(crate) async fn remember_browser_permit(&self, cell: &Cell, permit: &Value) {
        if let Some(mut key) = browser_permit_key(permit) {
            key.push_str(&self.browser_restrictions(cell).await);
            let mut permits = cell.browser_permits.lock().await;
            if permits.len() < 64 {
                permits.insert(key);
            }
        }
    }

    pub fn permission_presets_available(&self) -> bool {
        self.runtime.as_ref().is_some_and(|runtime| {
            !runtime.client.is_closed()
                && runtime.client.info().capabilities["restrictedScopeIsolation"] == true
        })
    }

    pub fn permission_full_access_available(&self) -> bool {
        self.permission_presets_available()
            && self
                .runtime
                .as_ref()
                .is_some_and(|runtime| runtime.client.info().capabilities["fullAccess"] == true)
    }

    pub(crate) fn apply_client_permissions(
        &self,
        configuration: &mut areal_protocol::desktop::EffectiveConfig,
    ) -> Result<()> {
        use areal_protocol::desktop::PermissionPreset;
        let options = &configuration.options;
        if options
            .system_prompt
            .as_ref()
            .is_some_and(|s| s.len() > 32768)
            || options.append_instructions.len() > 32768
            || options.max_model_rounds.is_some_and(|n| n == 0 || n > 1024)
            || options.approval_tools.len() > 128
            || options.preapproved_tools.len() > 128
        {
            return Err(Error::Invalid("invalid client option budget".into()));
        }
        configuration.read_only |= options.read_only;
        if let Some(names) = &options.tool_allowlist {
            if names.len() > 128
                || configuration
                    .tool_allowlist
                    .as_ref()
                    .is_some_and(|allowed| names.iter().any(|n| !allowed.contains(n)))
            {
                return Err(Error::Invalid(
                    "client tools exceed profile boundary".into(),
                ));
            }
            configuration.tool_allowlist = Some(names.clone());
        }
        if options.permission_preset.is_some() && !self.permission_presets_available() {
            return Err(Error::Invalid(
                "PERMISSION_PRESETS_UNAVAILABLE: Runtime cannot enforce restricted scopes".into(),
            ));
        }
        if options.permission_preset == Some(PermissionPreset::FullAccess)
            && !self.permission_full_access_available()
        {
            return Err(Error::Invalid(
                "FULL_ACCESS_UNAVAILABLE: Runtime deployment does not permit full access".into(),
            ));
        }
        self.project_permissions(configuration);
        Ok(())
    }

    pub(crate) fn project_permissions(
        &self,
        configuration: &mut areal_protocol::desktop::EffectiveConfig,
    ) {
        use areal_protocol::desktop::{
            ApprovalReviewer, EffectivePermissions, PermissionPreset, ResourcePolicy,
        };
        configuration.permissions =
            configuration
                .options
                .permission_preset
                .map(|preset| EffectivePermissions {
                    resources: if preset == PermissionPreset::FullAccess && !configuration.read_only
                    {
                        ResourcePolicy::Deployment
                    } else {
                        ResourcePolicy::Workspace
                    },
                    reviewer: match preset {
                        PermissionPreset::Ask => ApprovalReviewer::Human,
                        PermissionPreset::AutoReview => ApprovalReviewer::Model,
                        PermissionPreset::FullAccess => ApprovalReviewer::None,
                    },
                    full_access_available: self.permission_full_access_available()
                        && !configuration.read_only,
                });
    }

    pub fn set_permissions(
        &self,
        config: PermissionConfig,
        source: Option<ConfigSource>,
    ) -> anyhow::Result<()> {
        self.permissions
            .config
            .set((config, source))
            .map_err(|_| anyhow::anyhow!("permissions are already configured"))?;
        Ok(())
    }

    pub fn permission_config(&self) -> PermissionConfig {
        self.permissions
            .config
            .get()
            .map(|(c, _)| c.clone())
            .unwrap_or_default()
    }

    pub(crate) fn permission_grant(
        &self,
        tool: &str,
        arguments: &Value,
        generation: Option<&str>,
        restrictions: &Value,
    ) -> anyhow::Result<PermissionGrant> {
        // Browser 许可不得跨越人工接管或页面替换。公网操作保留具体目标和负载，
        // 避免本地开发站点或另一表单的许可被静默复用于搜索提交。
        let grant_arguments = if tool == "browser_v1" && arguments["plan"].is_object() {
            let plan = &arguments["plan"];
            json!({"origin":plan["origin"],"targetOrigin":plan["targetOrigin"],
                "pageId":plan["pageId"],"pageGeneration":plan["pageGeneration"],
                "controlEpoch":plan["controlEpoch"],"browserHostId":plan["browserHostId"],
                "hostGeneration":plan["hostGeneration"],"operation":plan["operation"],
                "targetUrl":plan["targetUrl"],"target":plan["target"],"action":plan["action"],
                "parameters":arguments["arguments"]["parameters"],"document":plan["document"]})
        } else {
            arguments.clone()
        };
        let key = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!({
                "tool":tool,"arguments":grant_arguments,"generation":generation,
                "workspace":self.default_cwd(),"policy":self.permission_config(),"restrictions":restrictions,
                "runtime":self.runtime_capabilities()["capabilities"],
            }))?)
        );
        Ok(PermissionGrant {
            key,
            tool: tool.into(),
            arguments: arguments.clone(),
        })
    }

    pub(crate) async fn permission_identity(
        &self,
        cell: &Cell,
        tool: &str,
        args: &Value,
    ) -> (Option<String>, bool) {
        let bindings = cell.bindings.read().await;
        let name = if bindings.tool(tool).is_ok() {
            tool
        } else {
            args.get("tool").and_then(Value::as_str).unwrap_or(tool)
        };
        match bindings.tool(name).ok().map(|entry| entry.backend.clone()) {
            Some(
                tools::Backend::Builtin
                | tools::Backend::Core
                | tools::Backend::Coordination
                | tools::Backend::Agent,
            ) => (None, true),
            Some(tools::Backend::Plugin(p)) => (Some(p.host.generation.clone()), true),
            Some(tools::Backend::Swarm) => bindings.swarm().map_or((None, false), |binding| {
                (Some(binding.host.id().to_owned()), true)
            }),
            Some(tools::Backend::Command(command)) => (
                Some(format!(
                    "{:x}",
                    Sha256::digest(serde_json::to_vec(&command).unwrap())
                )),
                true,
            ),
            Some(tools::Backend::Client) => (
                bindings.host.as_ref().map(|host| host.id().to_owned()),
                bindings.host.is_some()
                    && !(tool == "browser_v1" && args["operation"] == "describe"),
            ),
            // MCP 尚未提供可验证的连接代际，只允许单次回答。
            _ => (None, false),
        }
    }

    pub(crate) fn explicitly_denies_tool(&self, tool: &str) -> bool {
        self.permissions
            .config
            .get()
            .is_some_and(|(config, _)| explicit_tool_action(config, tool) == Some("deny"))
    }

    pub(crate) async fn permission_action(
        &self,
        cell: &Cell,
        tool: &str,
        args: &Value,
    ) -> &'static str {
        let config = self.permission_config();
        if let Some(action) = explicit_tool_action(&config, tool) {
            return action;
        }
        let explicit_preset = cell
            .state
            .lock()
            .await
            .thread
            .turns
            .last()
            .and_then(|turn| turn.configuration.as_ref())
            .and_then(|c| c.options.permission_preset)
            .is_some();
        if config.mode == PermissionMode::Yolo && !explicit_preset {
            return "allow";
        }
        let bindings = cell.bindings.read().await;
        let Some(entry) = bindings.tool(tool).ok() else {
            return "ask";
        };
        match &entry.backend {
            tools::Backend::Builtin => {
                if matches!(
                    tool,
                    "read_file" | "search_files" | "image_read" | "fs_read" | "fs_stat" | "fs_list"
                ) {
                    let path = args.get("path").and_then(Value::as_str).unwrap_or(".");
                    if self.runtime.as_ref().is_some_and(|runtime| {
                        tools::resource_uri(path, runtime)
                            .is_ok_and(|uri| !uri.starts_with("workspace://host"))
                    }) {
                        return "allow";
                    }
                }
                if matches!(tool, "read_process" | "terminate_process" | "task_state") {
                    return "allow";
                }
            }
            // 纯 Core 目录检索与编排容器不直接执行宿主 I/O，实际读写与命令权限由各叶子调用独立校验。
            tools::Backend::Core
                if matches!(
                    tool,
                    "ask_user_question"
                        | "development_service_inspect"
                        | "skill_list"
                        | "skill_resource_read"
                        | "skill_load"
                        | "read_tool_result"
                        | "read_history"
                        | "read_conversation_context"
                        | "plan_update"
                        | "plan_read"
                        | "task_state"
                        | "goal_read"
                        | "goal_update"
                        | "scheduled_task_report_run"
                        | "tool_search"
                        | "edit_files"
                        | "tool_program"
                ) =>
            {
                return "allow";
            }
            tools::Backend::Swarm => return "allow",
            tools::Backend::Coordination if tool.starts_with("agent_") => return "allow",
            _ => {}
        }
        "ask"
    }

    pub async fn permission_read(&self, thread_id: &str) -> Result<Value> {
        let thread = self.read(thread_id, false).await?;
        let project = self.permissions.project.lock().await;
        Ok(json!({"configuration": self.permission_config(),
            "source":self.permissions.config.get().and_then(|(_,source)| source.as_ref()),
            "sandbox":self.sandbox(), "workspace":self.default_cwd(),
            "session":thread.desktop.as_ref().map(|d| &d.permission_grants),
            "project":if project.workspace == self.default_cwd() { project.grants.clone() } else { Vec::new() },
            "projectFile":self.store.root().join("desktop/permissions.json")}))
    }

    pub async fn permission_forget(
        self: &Arc<Self>,
        thread_id: String,
        project: bool,
    ) -> Result<Value> {
        self.mutate(move |engine| async move {
            let cell = engine.cell(&thread_id).await?;
            let mut state = cell.state.lock().await;
            // 忙碌时拒绝撤销，避免已受理副作用被误认为已撤回。
            if state.active.is_some() {
                return Err(Error::Conflict);
            }
            if project {
                let mut saved = engine.permissions.project.lock().await;
                let empty = ProjectGrants {
                    workspace: engine.default_cwd(),
                    grants: Vec::new(),
                };
                engine
                    .store
                    .save_metadata("permissions", &empty)
                    .await
                    .map_err(|e| Error::Storage(e.to_string()))?;
                *saved = empty;
            } else {
                let mut thread = state.thread.clone();
                thread
                    .desktop
                    .get_or_insert_with(Default::default)
                    .permission_grants
                    .clear();
                engine.persist(&thread).await?;
                state.thread = thread;
            }
            Ok(json!({"cleared":true}))
        })
        .await
    }
}

pub(crate) fn forced(
    config: Option<&areal_protocol::desktop::EffectiveConfig>,
    tool: &str,
    args: &Value,
) -> bool {
    // Hook 可按父工具要求审批，但预批准只匹配当前操作，不能沿父工具传播。
    let parent_tool = args.get("tool").and_then(Value::as_str);
    let matches = |name: &str| name == "*" || name == tool || parent_tool == Some(name);
    config.is_some_and(|c| {
        c.profile
            .as_ref()
            .is_some_and(|p| p.approval_tools.iter().any(|n| matches(n)))
            || (c.options.approval_tools.iter().any(|n| matches(n))
                && !c
                    .options
                    .preapproved_tools
                    .iter()
                    .any(|n| n == "*" || n == tool))
    })
}

pub(crate) fn restrictions(config: Option<&areal_protocol::desktop::EffectiveConfig>) -> Value {
    // 模型切换和配置 CAS 修订不扩大权限，不应导致相同请求重复询问。
    let default = areal_protocol::desktop::EffectiveConfig::default();
    let c = config.unwrap_or(&default);
    json!({
        "permissionPreset":c.options.permission_preset,"readOnly":c.read_only, "toolAllowlist":c.tool_allowlist,
        "profile":c.profile.as_ref().map(|p| (&p.id, &p.revision)),
        "approvalTools":c.options.approval_tools,"preapprovedTools":c.options.preapproved_tools,
    })
}

pub(crate) fn remember(grants: &mut Vec<PermissionGrant>, grant: PermissionGrant) -> Result<()> {
    if grants.iter().any(|g| g.key == grant.key) {
        return Ok(());
    }
    if grants.len() >= 64
        || serde_json::to_vec(&grants)
            .map_err(|e| Error::Invalid(e.to_string()))?
            .len()
            + serde_json::to_vec(&grant)
                .map_err(|e| Error::Invalid(e.to_string()))?
                .len()
            > 128 * 1024
    {
        return Err(Error::Exhausted(
            "permission memory is full; clear rules or allow once".into(),
        ));
    }
    grants.push(grant);
    Ok(())
}

pub(crate) fn matches_tool(pattern: &str, tool: &str) -> bool {
    let (mut p, mut t, mut star, mut restart) = (0, 0, None, 0);
    let (pattern, tool) = (pattern.as_bytes(), tool.as_bytes());
    while t < tool.len() {
        if p < pattern.len() && pattern[p] == tool[t] {
            p += 1;
            t += 1;
        } else if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            restart = t;
        } else if let Some(s) = star {
            restart += 1;
            t = restart;
            p = s + 1;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

fn browser_permit_key(plan: &Value) -> Option<String> {
    let page = plan["pageId"].as_str()?;
    let host = plan["browserHostId"].as_str()?;
    let host_generation = plan.get("hostGeneration")?;
    let page_generation = plan.get("pageGeneration")?;
    let control = plan.get("controlEpoch")?;
    let origin = plan["origin"].as_str()?;
    if page.is_empty()
        || host.is_empty()
        || host_generation.is_null()
        || page_generation.is_null()
        || control.is_null()
    {
        return None;
    }
    Some(
        json!([
            page,
            host,
            host_generation,
            page_generation,
            control,
            origin
        ])
        .to_string(),
    )
}

fn native_origin(raw: &str) -> Option<String> {
    if raw == "about:blank" {
        return Some(raw.to_owned());
    }
    let url = url::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.origin().ascii_serialization())
}

pub(crate) fn valid_native_plan(plan: &Value, arguments: &Value) -> bool {
    let current = plan["currentOrigin"].as_str();
    let target = if arguments["operation"] == "navigate" {
        arguments["parameters"]["url"]
            .as_str()
            .and_then(native_origin)
    } else {
        current.map(str::to_owned)
    };
    current.is_some()
        && current.and_then(native_origin).as_deref() == current
        && plan["origin"] == plan["currentOrigin"]
        && plan["canonicalOp"] == arguments["operation"]
        && target.is_some()
        && plan["resolvedTargetOrigin"].as_str() == target.as_deref()
        && plan["parameters"] == arguments["parameters"]
        && browser_permit_key(plan).is_some()
}

pub(crate) fn native_auto_approve(plan: &Value) -> bool {
    match plan["canonicalOp"].as_str() {
        Some("describe" | "observe" | "capture" | "wait") => true,
        Some("navigate" | "act") => plan["resolvedTargetOrigin"]
            .as_str()
            .and_then(|s| url::Url::parse(s).ok())
            .is_some_and(|url| match url.host() {
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                Some(url::Host::Domain("localhost")) => true,
                _ => false,
            }),
        _ => false,
    }
}

fn browser_safe_plan(plan: &Value) -> bool {
    match plan["operation"].as_str() {
        Some("observe" | "capture" | "diagnostics" | "wait" | "describe") => true,
        // 文件目录范围不继承页面网络许可，必须经过本次或既有精确文件审批。
        Some("openDocument") => false,
        Some("navigate" | "newPage") => plan["targetUrl"].as_str().is_some_and(|target| {
            url::Url::parse(target).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        }),
        Some("act") => {
            (plan["localDevelopment"] == true
                && matches!(
                    plan["action"]["kind"].as_str(),
                    Some("click" | "fill" | "press" | "scroll" | "drag")
                ))
                || matches!(
                    plan["target"]["semantics"]["kind"].as_str(),
                    Some(
                        "edit_field"
                            | "field_key"
                            | "focus_field"
                            | "link_navigation"
                            | "public_search"
                    )
                )
        }
        Some("runBatch") => plan["steps"].as_array().is_some_and(|steps| {
            !steps.is_empty()
                && steps.iter().all(|step| {
                    browser_safe_plan(step) && browser_permit_key(step) == browser_permit_key(plan)
                })
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use areal_protocol::desktop::{EffectiveConfig, PermissionPreset};

    struct Pending;
    #[async_trait::async_trait]
    impl Model for Pending {
        fn name(&self) -> &str {
            "skill-approval-fixture"
        }
        async fn stream(&self, _: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
            Ok(Box::pin(futures_util::stream::pending()))
        }
    }

    #[tokio::test]
    async fn skill_approval_presets_preserve_explicit_rules() {
        for preset in [
            None,
            Some(PermissionPreset::Ask),
            Some(PermissionPreset::AutoReview),
            Some(PermissionPreset::FullAccess),
        ] {
            for rule in ["default", "deny", "ask", "client", "profile"] {
                let dir = tempfile::tempdir().unwrap();
                let engine =
                    Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
                let mut policy = PermissionConfig {
                    mode: PermissionMode::AskPermissions,
                    ..Default::default()
                };
                if rule == "deny" {
                    policy.deny.push("skill_*".into());
                    policy.allow.push("skill_*".into());
                } else if rule == "ask" {
                    policy.ask.push("skill_*".into());
                    policy.allow.push("skill_*".into());
                }
                engine.set_permissions(policy, None).unwrap();
                let thread = engine.create("/workspace".into()).await.unwrap();
                engine
                    .start(&thread.id, vec![Input::text("Read the registered skill")])
                    .await
                    .unwrap();
                let cell = engine.cell(&thread.id).await.unwrap();
                let mut config = EffectiveConfig::default();
                // 此测试固定 Turn 的权限输入；不验证 Runtime 的 preset 准入与隔离。
                config.options.permission_preset = preset;
                if rule == "client" {
                    config.options.approval_tools = vec!["*".into()];
                } else if rule == "profile" {
                    config.profile = Some(serde_json::from_value(json!({"id":"test","revision":"1","displayName":"test","instructions":"","approvalTools":["skill_list","skill_resource_read","skill_load"]})).unwrap());
                    config.options.preapproved_tools = vec!["*".into()];
                }
                cell.state.lock().await.thread.turns[0].configuration = Some(config);
                for tool in ["skill_list", "skill_resource_read", "skill_load"] {
                    let args = if matches!(tool, "skill_resource_read" | "skill_load") {
                        json!({"skill":{"id":"fixture","revision":"v1"}})
                    } else {
                        json!({})
                    };
                    let expected = match rule {
                        "deny" => "deny",
                        "ask" => "ask",
                        _ => "allow",
                    };
                    assert_eq!(
                        engine.permission_action(&cell, tool, &args).await,
                        expected,
                        "{preset:?}/{rule}/{tool}"
                    );
                    let cancel = CancellationToken::new();
                    let approval = engine.approval(&cell, tool, tool, &args, &cancel);
                    if matches!(rule, "ask" | "client" | "profile") {
                        let observe = async {
                            loop {
                                let interactions = engine.interactions(&thread.id).await.unwrap();
                                if interactions["data"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .any(|i| i["status"] == "pending" && i["callId"] == tool)
                                {
                                    cancel.cancel();
                                    break;
                                }
                                tokio::task::yield_now().await;
                            }
                        };
                        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
                            tokio::join!(approval, observe)
                        })
                        .await
                        .expect("forced approval must reach the human without model review");
                        assert!(result.is_err());
                    } else {
                        let result = tokio::time::timeout(Duration::from_secs(1), approval)
                            .await
                            .expect("skill defaults must not wait for human or model review");
                        if rule == "deny" {
                            assert_eq!(
                                result.unwrap_err().code,
                                areal_runtime_protocol::ErrorCode::PermissionDenied
                            );
                        } else {
                            result.unwrap();
                        }
                    }
                }
                if rule == "default" {
                    assert!(
                        engine.interactions(&thread.id).await.unwrap()["data"]
                            .as_array()
                            .unwrap()
                            .is_empty()
                    );
                    assert_eq!(
                        engine
                            .permission_action(
                                &cell,
                                "development_service_start",
                                &json!({"argv":["server"]})
                            )
                            .await,
                        "ask",
                        "other Core tools must not be implicitly approved"
                    );
                    assert_eq!(
                        engine
                            .permission_action(&cell, "tool_search", &json!({}))
                            .await,
                        "allow",
                        "{preset:?}/tool_search pure Core discovery must not require approval"
                    );
                    cell.bindings.write().await.registry =
                        tools::registry::Registry::new(true, &tools::ToolExtensions::default())
                            .unwrap();
                    for orchestration_tool in ["edit_files", "tool_program"] {
                        assert_eq!(
                            engine
                                .permission_action(&cell, orchestration_tool, &json!({}))
                                .await,
                            "allow",
                            "{preset:?}/{orchestration_tool} pure Core orchestration must delegate approval to leaf operations"
                        );
                    }
                }
                engine.shutdown().await;
            }
        }
    }

    #[test]
    fn document_file_scope_cannot_inherit_browser_network_permit() {
        assert!(browser_safe_plan(
            &json!({"operation":"navigate","targetUrl":"http://a.localhost:30000/report.html"})
        ));
        for kind in ["exactHtml", "workspaceDirectory"] {
            assert!(!browser_safe_plan(
                &json!({"operation":"openDocument","localDevelopment":true,
                "targetUrl":"http://a.localhost:30000/report.html",
                "document":{"scope":{"kind":kind,"canonicalFile":"/tmp/report.html","canonicalRoot":"/tmp"}}})
            ));
        }
    }

    #[tokio::test]
    async fn remembered_document_approval_binds_scope_and_entry_digest() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        let original = json!({"arguments":{"operation":"openDocument","parameters":{"pageId":"page","path":"report.html"}},
            "plan":{"operation":"openDocument","document":{"scope":{"kind":"exactHtml","canonicalFile":"/tmp/report.html"},"entryDigest":"original"}}});
        let key = engine
            .permission_grant("browser_v1", &original, Some("host"), &Value::Null)
            .unwrap()
            .key;
        let mut changed = original.clone();
        changed["plan"]["document"]["entryDigest"] = json!("replaced");
        assert_ne!(
            key,
            engine
                .permission_grant("browser_v1", &changed, Some("host"), &Value::Null)
                .unwrap()
                .key
        );
        changed = original.clone();
        changed["plan"]["document"]["scope"] = json!({"kind":"workspaceDirectory","canonicalFile":"/tmp/report.html","canonicalRoot":"/tmp"});
        assert_ne!(
            key,
            engine
                .permission_grant("browser_v1", &changed, Some("host"), &Value::Null)
                .unwrap()
                .key
        );
        engine.shutdown().await;
    }

    #[test]
    fn network_projection_matches_readonly_side_and_permission_preset_boundaries() {
        use areal_protocol::desktop::PermissionPreset;
        use areal_runtime_protocol::NetworkRequest;
        let mut config = EffectiveConfig::default();
        assert_eq!(base_network_policy(None, false), NetworkRequest::Inherit);
        for preset in [
            None,
            Some(PermissionPreset::FullAccess),
            Some(PermissionPreset::Ask),
            Some(PermissionPreset::AutoReview),
        ] {
            config.options.permission_preset = preset;
            config.read_only = false;
            assert_eq!(
                base_network_policy(Some(&config), false),
                if preset.is_none() || preset == Some(PermissionPreset::FullAccess) {
                    NetworkRequest::Inherit
                } else {
                    NetworkRequest::Deny
                }
            );
            assert_eq!(
                base_network_policy(Some(&config), true),
                NetworkRequest::Deny
            );
            config.read_only = true;
            assert_eq!(
                base_network_policy(Some(&config), false),
                NetworkRequest::Deny
            );
        }
    }
    #[test]
    fn readonly_preapproval_does_not_approve_hooks_or_external_tool_arguments() {
        let mut config = EffectiveConfig::default();
        config.options.approval_tools = vec!["*".into()];
        config.options.preapproved_tools = vec!["fs_read".into()];
        assert!(!forced(Some(&config), "fs_read", &json!({"path":"file"})));
        assert!(forced(Some(&config), "fs_create", &json!({"path":"file"})));
        assert!(forced(
            Some(&config),
            "hook:audit",
            &json!({"tool":"fs_read"})
        ));
        assert!(forced(
            Some(&config),
            "external_tool",
            &json!({"tool":"fs_read"})
        ));
        config.options.preapproved_tools.push("hook:audit".into());
        assert!(!forced(
            Some(&config),
            "hook:audit",
            &json!({"tool":"fs_read"})
        ));
    }
    #[test]
    fn profile_approval_remains_mandatory() {
        let mut config = EffectiveConfig::default();
        config.options.preapproved_tools = vec!["*".into()];
        config.profile = Some(serde_json::from_value(json!({"id":"test","revision":"1","displayName":"test","instructions":"","approvalTools":["fs_read"]})).unwrap());
        assert!(forced(Some(&config), "fs_read", &json!({})));
        assert!(forced(
            Some(&config),
            "hook:audit",
            &json!({"tool":"fs_read"})
        ));
    }
    #[test]
    fn legacy_and_explicit_defaults_share_grants_but_readonly_does_not() {
        let mut config = areal_protocol::desktop::EffectiveConfig::default();
        assert_eq!(restrictions(None), restrictions(Some(&config)));
        config.revision += 1;
        assert_eq!(restrictions(None), restrictions(Some(&config)));
        config.read_only = true;
        assert_ne!(restrictions(None), restrictions(Some(&config)));
    }

    #[test]
    fn tool_patterns_do_not_match_unrelated_tools() {
        assert!(matches_tool("mcp__*__read*", "mcp__repo__read_file"));
        assert!(!matches_tool("read*", "fs_write"));
        assert!(!matches_tool("run_command", "run_command_extra"));
        assert!(matches_tool("*", "run_command"));
    }
}
