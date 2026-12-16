//! ACP 会话后端：管理 Core/Host 连接、工作区隔离（`--data-dir` 独占租约）、MCP 凭据边界与会话索引。
use crate::{
    acp::{Options, protocol::CorePermissionCapabilities},
    rpc::{EventReceiver, Rpc, RpcClient},
};
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
};
use tokio::sync::Mutex;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 工作区 Core 连接接缝：生产环境接入 Host，测试环境可接入本地 WebSocket Core 夹具。
pub trait WorkspaceConnector: Send + Sync {
    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        mcp_servers: &'a [Value],
        explicit_data_dir: Option<PathBuf>,
    ) -> BoxFuture<'a, Result<ConnectedCore>>;

    fn shutdown<'a>(&'a self) -> BoxFuture<'a, ()>;
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIndexEntry {
    pub version: u32,
    pub cwd: String,
    pub data_dir: Option<String>,
}

struct OwnedIsolatedHost {
    client: areal_host::Client,
    owned_generation: String,
    _lease: File,
}

pub struct Backend {
    pub options: Options,
    connector: Arc<dyn WorkspaceConnector>,
}

struct HostConnector {
    options: Options,
    isolated_host: Mutex<Option<OwnedIsolatedHost>>,
}

pub struct ConnectedCore {
    pub rpc: RpcClient,
    pub events: EventReceiver,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    pub perm_caps: CorePermissionCapabilities,
    pub bounded_retry_enforced: bool,
}

impl Backend {
    pub fn new(options: Options) -> Arc<Self> {
        let connector = Arc::new(HostConnector {
            options: options.clone(),
            isolated_host: Mutex::new(None),
        });
        Self::with_connector(options, connector)
    }

    pub fn with_connector(options: Options, connector: Arc<dyn WorkspaceConnector>) -> Arc<Self> {
        Arc::new(Self { options, connector })
    }

    pub fn default_mode(&self, perm_caps: CorePermissionCapabilities) -> &'static str {
        if self
            .options
            .permissions
            .as_deref()
            .is_some_and(|p| p.to_ascii_uppercase().contains("ASK"))
        {
            "ask"
        } else if perm_caps.supports_mode("full-access") {
            "full-access"
        } else {
            "ask"
        }
    }

    /// 加载附加系统指令；返回 `Ok(None)` 表示调用方未提供任何指令覆盖，
    /// 返回 `Ok(Some(""))` 表示显式提供了空文件或空元数据（应清除既有指令），
    /// 缺失/非法 UTF-8/超限错误一律向上传播，不静默回落。
    pub fn load_append_instructions(&self, meta: Option<&Value>) -> Result<Option<String>> {
        let mut supplied = false;
        let mut parts = Vec::new();
        if let Some(path) = &self.options.append_system_prompt_file {
            supplied = true;
            ensure!(
                std::fs::metadata(path)
                    .with_context(|| format!(
                        "instruction file not accessible: {}",
                        path.display()
                    ))?
                    .len()
                    <= 32768,
                "instruction file exceeds 32 KiB"
            );
            let text = std::fs::read_to_string(path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            if !text.is_empty() {
                parts.push(text);
            }
        }
        if let Some(meta_val) = meta.and_then(|m| m.pointer("/areal/systemPrompt/append")) {
            let meta_append = meta_val
                .as_str()
                .context("_meta.areal.systemPrompt.append must be a string")?;
            supplied = true;
            if !meta_append.is_empty() {
                parts.push(meta_append.to_owned());
            }
        }
        if !supplied {
            return Ok(None);
        }
        let joined = parts.join("\n\n");
        ensure!(
            joined.len() <= 32768,
            "combined append instructions exceed 32 KiB"
        );
        Ok(Some(joined))
    }

    pub fn service_home_override(&self) -> Option<PathBuf> {
        self.options
            .data_dir
            .as_ref()
            .map(|dir| dir.join("host-home"))
    }

    fn sessions_dir(&self) -> Result<PathBuf> {
        if let Some(data_dir) = &self.options.data_dir {
            return Ok(data_dir.join("sessions"));
        }
        Ok(areal_local_service::raw_home()?.join("acp/sessions"))
    }

    pub fn record_session(&self, session_id: &str, cwd: &Path, data_dir: &Path) -> Result<()> {
        if !is_safe_session_id(session_id) {
            return Ok(());
        }
        let dir = self.sessions_dir()?;
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("{session_id}.json"));
        let entry = SessionIndexEntry {
            version: 1,
            cwd: cwd.to_string_lossy().into_owned(),
            data_dir: Some(data_dir.to_string_lossy().into_owned()),
        };
        let bytes = serde_json::to_vec(&entry)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        tmp.write_all(&bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        Ok(())
    }

    pub fn lookup_session(&self, session_id: &str) -> Result<Option<SessionIndexEntry>> {
        if !is_safe_session_id(session_id) {
            return Ok(None);
        }
        let path = self.sessions_dir()?.join(format!("{session_id}.json"));
        if !path.exists() {
            return Ok(None);
        }
        let bytes = std::fs::read(path)?;
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub fn remove_session(&self, session_id: &str) {
        if !is_safe_session_id(session_id) {
            return;
        }
        if let Ok(dir) = self.sessions_dir() {
            let _ = std::fs::remove_file(dir.join(format!("{session_id}.json")));
        }
    }

    pub async fn shutdown(&self) {
        self.connector.shutdown().await;
    }

    pub async fn connect_workspace(
        &self,
        cwd: &Path,
        mcp_servers: &[Value],
        explicit_data_dir: Option<PathBuf>,
    ) -> Result<ConnectedCore> {
        self.connector
            .connect_workspace(cwd, mcp_servers, explicit_data_dir)
            .await
    }
}

impl HostConnector {
    fn effective_config_path(&self) -> Option<PathBuf> {
        if let Some(path) = &self.options.config {
            return Some(path.clone());
        }
        // 使用 `--data-dir` 隔离 Host 时，仍只读继承调用方 `AREAL_HARNESS_HOME/config.toml`（不写回）。
        if self.options.data_dir.is_some()
            && let Ok(home) = areal_local_service::raw_home()
        {
            let candidate = home.join("config.toml");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    async fn host_client(&self) -> Result<areal_host::Client> {
        if let Some(data_dir) = &self.options.data_dir {
            let mut guard = self.isolated_host.lock().await;
            if let Some(existing) = guard.as_ref() {
                return Ok(existing.client.clone());
            }
            // 在激活隔离 Host 前获取独占目录租约，避免第二个进程复用并强停第一个进程的隔离 Host。
            std::fs::create_dir_all(data_dir)?;
            let lease_path = data_dir.join("acp-host.lock");
            let lease = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lease_path)?;
            lease.try_lock_exclusive().with_context(|| {
                format!(
                    "data-dir is already owned by another active areal acp process: {}",
                    data_dir.display()
                )
            })?;
            let host_home = data_dir.join("host-home");
            let client = areal_host::Client::connect_or_start_at(host_home).await?;
            let owned_generation = client.identity().generation.clone();
            *guard = Some(OwnedIsolatedHost {
                client: client.clone(),
                owned_generation,
                _lease: lease,
            });
            return Ok(client);
        }
        areal_host::Client::connect_or_start().await
    }
}

impl WorkspaceConnector for HostConnector {
    fn shutdown<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let owned = self.isolated_host.lock().await.take();
            if let Some(owned) = owned {
                let request_id = uuid::Uuid::new_v4().to_string();
                let stopped = owned
                    .client
                    .stop(
                        &request_id,
                        &owned.owned_generation,
                        areal_host::StopStrategy::Cancel,
                    )
                    .await;
                if let Err(error) = stopped {
                    eprintln!("AReaL ACP: isolated Host shutdown error: {error:#}");
                }
                // 租约锁在停止结算后释放，确保退出收尾期间无并发第二所有者抢占。
                drop(owned._lease);
            }
        })
    }

    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        mcp_servers: &'a [Value],
        explicit_data_dir: Option<PathBuf>,
    ) -> BoxFuture<'a, Result<ConnectedCore>> {
        Box::pin(async move {
            let canonical_cwd = cwd.canonicalize().with_context(|| {
                format!("workspace directory not accessible: {}", cwd.display())
            })?;
            // 先校验 MCP 环境变量与凭据冲突，在打开 Host 前快速失败。
            let (mcp_entries, mcp_env) = parse_acp_mcp_servers(&canonical_cwd, mcp_servers)?;

            let state_dir = explicit_data_dir
                .or_else(|| self.options.data_dir.as_ref().map(|dir| dir.join("state")));
            let temp_root = if let Some(dir) = &self.options.data_dir {
                std::fs::create_dir_all(dir)?;
                tempfile::Builder::new()
                    .prefix("acp-launch-")
                    .tempdir_in(dir)?
            } else {
                tempfile::Builder::new()
                    .prefix("areal-acp-launch-")
                    .tempdir()?
            };

            let local_args = areal_local_service::LocalArgs {
                workspace: Some(canonical_cwd.clone()),
                data_dir: state_dir,
                config: self.effective_config_path(),
                permissions: self.options.permissions.clone(),
                allow_concurrent_writes: true,
                ..Default::default()
            };

            let host = self.host_client().await?;
            let isolated_host_home = self.options.data_dir.as_ref().map(|dir| {
                let path = dir.join("host-home");
                path.canonicalize().unwrap_or(path)
            });

            let user_set_retry_mode =
                std::env::var_os("AREAL_HARNESS_NETWORK_RETRY_MODE").is_some_and(|v| !v.is_empty());

            let build_input = |inject_bounded_retry: bool| -> Result<areal_host::ResolveProject> {
                let mut input = areal_host::ResolveProject::from_local_args(&local_args)?;
                // 使用 `--data-dir` 隔离时将 config_home 指向已准备好的临时宿主目录，避免 Core 在默认 ~/.areal 下创建 plugins/ 等目录。
                if let Some(host_home) = &isolated_host_home {
                    input.launch_inputs.config_home = host_home.clone();
                }
                // ACP 自启的 Core 默认使用有界网络重试（bounded），确保连续 429 在有限重试后收敛为结构化错误，不改变 TUI/Web/exec 默认值。
                if inject_bounded_retry && !user_set_retry_mode {
                    input
                        .launch_inputs
                        .environment
                        .insert("AREAL_HARNESS_NETWORK_RETRY_MODE".into(), "bounded".into());
                }
                if !mcp_entries.is_empty() {
                    let mut extensions = match &input.tool_extensions_file {
                        Some(path) => serde_json::from_slice(&std::fs::read(path)?)
                            .context("invalid tool extensions JSON")?,
                        None => json!({}),
                    };
                    let fields = extensions
                        .as_object_mut()
                        .context("tool extensions must be an object")?;
                    let servers = fields
                        .entry("mcpServers")
                        .or_insert_with(|| json!({}))
                        .as_object_mut()
                        .context("tool extensions mcpServers must be an object")?;
                    for (id, config) in &mcp_entries {
                        servers.insert(id.clone(), config.clone());
                    }
                    let path = temp_root.path().join("tool-extensions.json");
                    write_protected(&path, &serde_json::to_vec(&extensions)?)?;
                    input.launch_inputs.environment.insert(
                        "AREAL_HARNESS_TOOL_EXTENSIONS".into(),
                        path.to_string_lossy().into_owned(),
                    );
                }
                for (name, value) in &mcp_env {
                    if let Some(old) = input.credentials.insert(name.clone(), value.clone()) {
                        ensure!(&old == value, "conflicting model and MCP environment");
                    }
                    if !input.launch_inputs.credential_names.contains(name) {
                        input.launch_inputs.credential_names.push(name.clone());
                    }
                }
                Ok(input)
            };

            let mut bounded_retry_enforced = !user_set_retry_mode;
            let input = build_input(bounded_retry_enforced)?;
            let data_dir = input.registration.data_dir.clone();
            let opened = match host.open(input).await {
                Err(error)
                    if format!("{error:#}")
                        .contains(areal_local_service::CONFIGURATION_CONFLICT) =>
                {
                    if !mcp_entries.is_empty() {
                        host.restart(
                            build_input(bounded_retry_enforced)?,
                            areal_host::StopStrategy::IfIdle,
                        )
                        .await?
                    } else if bounded_retry_enforced {
                        // 共享工作区服务已由其他客户端以默认策略运行：先尝试平滑连接既有服务，由 ACP 侧监控 watchdogRetry 有界兜底。
                        bounded_retry_enforced = false;
                        host.open(build_input(false)?).await?
                    } else {
                        return Err(error);
                    }
                }
                result => result?,
            };
            let service = opened.service()?;
            let token = read_auth_token(&service.auth_file)?;
            drop(temp_root);

            let rpc = Rpc::connect(&service.endpoint, &token).await?;
            // 保留推理增量通知以便向 ACP 客户端输出 agent_thought_chunk。
            rpc.call(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "areal-acp",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                }),
            )
            .await?;
            rpc.send(json!({"method": "initialized", "params": {}}))
                .await?;
            let capabilities = rpc
                .call("areal/capabilities", json!({"apiVersion": "areal.core.v1"}))
                .await
                .unwrap_or_else(|_| json!({}));
            let perm_caps = CorePermissionCapabilities::from_capabilities_response(&capabilities);
            let (client, events) = rpc.split();
            Ok(ConnectedCore {
                rpc: client,
                events,
                cwd: canonical_cwd,
                data_dir,
                perm_caps,
                bounded_retry_enforced,
            })
        })
    }
}

pub struct ThreadConfigPatch<'a> {
    pub thread_id: &'a str,
    pub expected_revision: u64,
    pub base_options: Option<&'a Value>,
    pub append_instructions: Option<&'a str>,
    pub no_session_name: Option<bool>,
    pub mode: &'a str,
    pub perm_caps: CorePermissionCapabilities,
    pub model_ref: Option<&'a Value>,
    pub reasoning_effort: Option<&'a str>,
}

pub async fn configure_thread(rpc: &RpcClient, patch: ThreadConfigPatch<'_>) -> Result<Value> {
    ensure!(
        patch.perm_caps.supports_mode(patch.mode),
        "unsupported permission mode '{}' for this Core/Runtime deployment",
        patch.mode
    );
    let mut options = patch
        .base_options
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Some(append) = patch.append_instructions {
        options["appendInstructions"] = json!(append);
    }
    if let Some(no_session_name) = patch.no_session_name {
        options["automaticSessionName"] = json!(!no_session_name);
    }
    match patch.mode {
        "ask" => {
            // Core 内置交互/计划/只读元数据工具不执行宿主副作用，在 ask 模式下免除多余审批提示。
            let preapproved = vec![
                "ask_user_question",
                "plan_update",
                "plan_read",
                "skill_list",
                "skill_load",
                "skill_resource_read",
                "read_history",
                "read_tool_result",
                "read_conversation_context",
                "tool_search",
                "goal_read",
                "goal_update",
                "task_state",
            ];
            options["readOnly"] = json!(false);
            options["approvalTools"] = json!(["*"]);
            options["preapprovedTools"] = json!(preapproved);
            options["permissionPreset"] = if patch.perm_caps.permission_presets {
                json!("ask")
            } else {
                Value::Null
            };
        }
        "auto" => {
            options["readOnly"] = json!(false);
            options["approvalTools"] = json!([]);
            options["preapprovedTools"] = json!([]);
            options["permissionPreset"] = json!("autoReview");
        }
        "plan" => {
            options["readOnly"] = json!(true);
            options["approvalTools"] = json!([]);
            options["preapprovedTools"] = json!([]);
            options["permissionPreset"] = Value::Null;
        }
        _ => {
            // full-access
            options["readOnly"] = json!(false);
            options["approvalTools"] = json!([]);
            options["preapprovedTools"] = json!([]);
            options["permissionPreset"] = if patch.perm_caps.permission_presets {
                json!("fullAccess")
            } else {
                Value::Null
            };
        }
    }
    let mut payload = json!({
        "threadId": patch.thread_id,
        "expectedRevision": patch.expected_revision,
        "options": options,
    });
    if let Some(model) = patch.model_ref {
        payload["model"] = model.clone();
    }
    if let Some(effort) = patch.reasoning_effort {
        let value = if effort == "default" {
            Value::Null
        } else {
            json!(effort)
        };
        payload["parameters"] = json!({"reasoningEffort": value});
    }
    // 严格透传 Core 返回的权限不支持错误，绝不静默回落到更弱策略。
    rpc.call("areal/thread/configure", payload).await
}

fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn write_protected(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn read_auth_token(path: &Path) -> Result<String> {
    use std::os::unix::fs::PermissionsExt;
    ensure!(
        std::fs::metadata(path)?.permissions().mode() & 0o077 == 0,
        "auth file must have mode 600"
    );
    let raw = std::fs::read_to_string(path)?;
    let value: Value = serde_json::from_str(&raw)?;
    Ok(value["principals"][0]["token"]
        .as_str()
        .context("missing launcher identity")?
        .to_owned())
}

type ParsedMcpServers = (Vec<(String, Value)>, BTreeMap<String, String>);

fn insert_mcp_env(env: &mut BTreeMap<String, String>, name: String, value: String) -> Result<()> {
    if let Some(old) = env.insert(name.clone(), value.clone()) {
        ensure!(
            old == value,
            "conflicting MCP environment variable '{name}' across servers"
        );
    }
    Ok(())
}

fn parse_acp_mcp_servers(workspace: &Path, servers: &[Value]) -> Result<ParsedMcpServers> {
    let mut entries = Vec::new();
    let mut env = BTreeMap::new();
    for (idx, server) in servers.iter().enumerate() {
        let Some(obj) = server.as_object() else {
            continue;
        };
        let id = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("acp-mcp-{idx}"));
        ensure!(
            !entries.iter().any(|(existing, _)| existing == &id),
            "duplicate MCP server name '{id}'"
        );
        let kind = obj.get("type").and_then(Value::as_str);
        if let Some(command) = obj.get("command").and_then(Value::as_str) {
            let mut env_names = Vec::new();
            if let Some(raw_env) = obj.get("env") {
                if let Some(list) = raw_env.as_array() {
                    for pair in list {
                        if let (Some(name), Some(value)) =
                            (pair["name"].as_str(), pair["value"].as_str())
                        {
                            ensure!(
                                !is_reserved_mcp_env(name),
                                "MCP config cannot override reserved variable '{name}'"
                            );
                            insert_mcp_env(&mut env, name.to_owned(), value.to_owned())?;
                            env_names.push(name.to_owned());
                        }
                    }
                } else if let Some(map) = raw_env.as_object() {
                    for (name, value) in map {
                        if let Some(value) = value.as_str() {
                            ensure!(
                                !is_reserved_mcp_env(name),
                                "MCP config cannot override reserved variable '{name}'"
                            );
                            insert_mcp_env(&mut env, name.clone(), value.to_owned())?;
                            env_names.push(name.clone());
                        }
                    }
                }
            }
            let args = obj.get("args").cloned().unwrap_or_else(|| json!([]));
            let transport = json!({
                "type": "stdio",
                "command": command,
                "args": args,
                "cwd": workspace,
                "envVars": env_names,
            });
            entries.push((
                id,
                json!({"transport": transport, "startupTimeoutMs": 30000}),
            ));
        } else if (kind == Some("http") || obj.contains_key("url"))
            && let Some(url) = obj.get("url").and_then(Value::as_str)
        {
            let mut bearer = None;
            if let Some(headers) = obj.get("headers") {
                let auth_value = if let Some(list) = headers.as_array() {
                    list.iter()
                        .find(|h| {
                            h["name"]
                                .as_str()
                                .is_some_and(|n| n.eq_ignore_ascii_case("authorization"))
                        })
                        .and_then(|h| h["value"].as_str())
                } else if let Some(map) = headers.as_object() {
                    map.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                        .and_then(|(_, v)| v.as_str())
                } else {
                    None
                };
                if let Some(secret) = auth_value.and_then(|s| s.strip_prefix("Bearer ")) {
                    let var_name = format!("AREAL_ACP_MCP_{}", entries.len());
                    insert_mcp_env(&mut env, var_name.clone(), secret.to_owned())?;
                    bearer = Some(var_name);
                }
            }
            let transport = json!({
                "type": "streamableHttp",
                "url": url,
                "bearerTokenEnv": bearer,
            });
            entries.push((
                id,
                json!({"transport": transport, "startupTimeoutMs": 30000}),
            ));
        }
    }
    Ok((entries, env))
}

fn is_reserved_mcp_env(name: &str) -> bool {
    name.starts_with("MULTICA_") || matches!(name, "TMPDIR" | "TMP" | "TEMP")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::protocol;

    #[test]
    fn parses_acp_stdio_and_http_mcp_servers() {
        let workspace = Path::new("/tmp/workspace");
        let (entries, env) = parse_acp_mcp_servers(
            workspace,
            &[
                json!({
                    "name": "local-tool",
                    "command": "node",
                    "args": ["server.js"],
                    "env": [{"name": "API_TOKEN", "value": "secret-1"}]
                }),
                json!({
                    "name": "remote-http",
                    "type": "http",
                    "url": "https://example.invalid/mcp",
                    "headers": [{"name": "Authorization", "value": "Bearer token-2"}]
                }),
            ],
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].0, "local-tool");
        assert_eq!(entries[0].1["transport"]["type"], "stdio");
        assert_eq!(entries[0].1["transport"]["envVars"], json!(["API_TOKEN"]));
        assert_eq!(env.get("API_TOKEN").map(String::as_str), Some("secret-1"));
        assert_eq!(entries[1].0, "remote-http");
        assert_eq!(entries[1].1["transport"]["type"], "streamableHttp");
        assert_eq!(
            entries[1].1["transport"]["bearerTokenEnv"],
            json!("AREAL_ACP_MCP_1")
        );
        assert_eq!(
            env.get("AREAL_ACP_MCP_1").map(String::as_str),
            Some("token-2")
        );
    }

    #[test]
    fn rejects_conflicting_mcp_env_and_bearer_collisions_across_servers() {
        let workspace = Path::new("/tmp/workspace");
        // 两个 stdio 服务在同名环境变量下提供不同凭据必须被拒绝。
        let conflict_stdio = parse_acp_mcp_servers(
            workspace,
            &[
                json!({
                    "name": "srv-a",
                    "command": "node",
                    "env": [{"name": "API_TOKEN", "value": "token-a"}]
                }),
                json!({
                    "name": "srv-b",
                    "command": "node",
                    "env": {"API_TOKEN": "token-b"}
                }),
            ],
        );
        assert!(conflict_stdio.is_err());
        assert!(
            format!("{:#}", conflict_stdio.unwrap_err()).contains("conflicting MCP environment")
        );

        // stdio 变量与 HTTP 自动生成的 AREAL_ACP_MCP_* 冲突也必须被拒绝。
        let conflict_bearer = parse_acp_mcp_servers(
            workspace,
            &[
                json!({
                    "name": "srv-a",
                    "command": "node",
                    "env": {"AREAL_ACP_MCP_1": "from-stdio"}
                }),
                json!({
                    "name": "srv-http",
                    "type": "http",
                    "url": "https://example.invalid/mcp",
                    "headers": [{"name": "Authorization", "value": "Bearer from-http"}]
                }),
            ],
        );
        assert!(conflict_bearer.is_err());

        // 同名同值允许共享。
        let identical = parse_acp_mcp_servers(
            workspace,
            &[
                json!({"name": "srv-a", "command": "node", "env": [{"name": "API_TOKEN", "value": "same"}]}),
                json!({"name": "srv-b", "command": "node", "env": {"API_TOKEN": "same"}}),
            ],
        );
        assert!(identical.is_ok());
    }

    #[test]
    fn load_append_instructions_distinguishes_omitted_empty_and_errors() {
        let dir = tempfile::tempdir().unwrap();
        let empty_file = dir.path().join("empty.txt");
        std::fs::write(&empty_file, "").unwrap();
        let missing_file = dir.path().join("missing.txt");
        let oversized_file = dir.path().join("oversized.txt");
        std::fs::write(&oversized_file, "a".repeat(32769)).unwrap();

        let none_backend = Backend::new(Options::default());
        assert_eq!(none_backend.load_append_instructions(None).unwrap(), None);

        let empty_backend = Backend::new(Options {
            append_system_prompt_file: Some(empty_file),
            ..Options::default()
        });
        assert_eq!(
            empty_backend.load_append_instructions(None).unwrap(),
            Some(String::new())
        );

        let missing_backend = Backend::new(Options {
            append_system_prompt_file: Some(missing_file),
            ..Options::default()
        });
        assert!(missing_backend.load_append_instructions(None).is_err());

        let big_backend = Backend::new(Options {
            append_system_prompt_file: Some(oversized_file),
            ..Options::default()
        });
        assert!(big_backend.load_append_instructions(None).is_err());
    }

    #[test]
    fn protocol_mode_defaults_follow_permissions_flag_and_capabilities() {
        let caps_all = CorePermissionCapabilities {
            permission_presets: true,
            permission_full_access: true,
        };
        let caps_no_full = CorePermissionCapabilities {
            permission_presets: true,
            permission_full_access: false,
        };
        let backend = Backend::new(Options {
            append_system_prompt_file: None,
            data_dir: None,
            config: None,
            permissions: Some("ASK_PERMISSIONS".into()),
            no_session_name: false,
        });
        assert_eq!(backend.default_mode(caps_all), "ask");
        let default_backend = Backend::new(Options::default());
        assert_eq!(default_backend.default_mode(caps_all), "full-access");
        assert_eq!(default_backend.default_mode(caps_no_full), "ask");
        assert!(protocol::is_valid_mode(
            default_backend.default_mode(caps_all)
        ));
    }
}
