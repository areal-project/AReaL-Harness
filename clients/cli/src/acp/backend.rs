//! ACP 会话后端：管理 Core/Host 连接、工作区隔离（`--data-dir`）、MCP 透传与会话索引。
use crate::{
    acp::Options,
    rpc::{EventReceiver, Rpc, RpcClient},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::OpenOptions,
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

pub struct Backend {
    pub options: Options,
    connector: Arc<dyn WorkspaceConnector>,
}

struct HostConnector {
    options: Options,
    isolated_host: Mutex<Option<areal_host::Client>>,
}

pub struct ConnectedCore {
    pub rpc: RpcClient,
    pub events: EventReceiver,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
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

    pub fn default_mode(&self) -> &'static str {
        if self
            .options
            .permissions
            .as_deref()
            .is_some_and(|p| p.to_ascii_uppercase().contains("ASK"))
        {
            "ask"
        } else {
            "full-access"
        }
    }

    pub fn load_append_instructions(&self, meta: Option<&Value>) -> Result<String> {
        let mut parts = Vec::new();
        if let Some(path) = &self.options.append_system_prompt_file {
            ensure!(
                std::fs::metadata(path)?.len() <= 32768,
                "instruction file exceeds 32 KiB"
            );
            let text = std::fs::read_to_string(path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            if !text.is_empty() {
                parts.push(text);
            }
        }
        if let Some(meta_append) = meta
            .and_then(|m| m.pointer("/areal/systemPrompt/append"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            parts.push(meta_append.to_owned());
        }
        let joined = parts.join("\n\n");
        ensure!(
            joined.len() <= 32768,
            "combined append instructions exceed 32 KiB"
        );
        Ok(joined)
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
                return Ok(existing.clone());
            }
            let host_home = data_dir.join("host-home");
            let client = areal_host::Client::connect_or_start_at(host_home).await?;
            *guard = Some(client.clone());
            return Ok(client);
        }
        areal_host::Client::connect_or_start().await
    }
}

impl WorkspaceConnector for HostConnector {
    fn shutdown<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let host = self.isolated_host.lock().await.take();
            if let Some(host) = host {
                let generation = host.identity().generation.clone();
                let request_id = uuid::Uuid::new_v4().to_string();
                let _ = host
                    .stop(&request_id, &generation, areal_host::StopStrategy::Cancel)
                    .await;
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

            let (mcp_entries, mcp_env) = parse_acp_mcp_servers(&canonical_cwd, mcp_servers)?;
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
            let build_input = || -> Result<areal_host::ResolveProject> {
                let mut input = areal_host::ResolveProject::from_local_args(&local_args)?;
                // 使用 `--data-dir` 隔离时将 config_home 指向已准备好的临时宿主目录，避免 Core 在默认 ~/.areal 下创建 plugins/ 等目录。
                if let Some(host_home) = &isolated_host_home {
                    input.launch_inputs.config_home = host_home.clone();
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

            let input = build_input()?;
            let data_dir = input.registration.data_dir.clone();
            let opened = match host.open(input).await {
                Err(error)
                    if !mcp_entries.is_empty()
                        && format!("{error:#}")
                            .contains(areal_local_service::CONFIGURATION_CONFLICT) =>
                {
                    host.restart(build_input()?, areal_host::StopStrategy::IfIdle)
                        .await?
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
            let (client, events) = rpc.split();
            Ok(ConnectedCore {
                rpc: client,
                events,
                cwd: canonical_cwd,
                data_dir,
            })
        })
    }
}

pub struct ThreadConfigPatch<'a> {
    pub thread_id: &'a str,
    pub expected_revision: u64,
    pub base_options: Option<&'a Value>,
    pub append_instructions: Option<&'a str>,
    pub no_session_name: bool,
    pub mode: &'a str,
    pub model_ref: Option<&'a Value>,
    pub reasoning_effort: Option<&'a str>,
    pub preapproved_tools: &'a [String],
}

pub async fn configure_thread(rpc: &RpcClient, patch: ThreadConfigPatch<'_>) -> Result<Value> {
    let build_payload = |use_preset: bool| {
        let mut options = patch
            .base_options
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        if let Some(append) = patch.append_instructions {
            options["appendInstructions"] = json!(append);
        }
        if patch.no_session_name {
            options["automaticSessionName"] = json!(false);
        }
        match patch.mode {
            "ask" => {
                // Core 内置交互/计划/只读元数据工具不执行宿主副作用，在 ask 模式下免除多余审批提示。
                let mut preapproved = vec![
                    "ask_user_question".to_owned(),
                    "plan_update".to_owned(),
                    "plan_read".to_owned(),
                    "skill_list".to_owned(),
                    "skill_load".to_owned(),
                    "skill_resource_read".to_owned(),
                    "read_history".to_owned(),
                    "read_tool_result".to_owned(),
                    "read_conversation_context".to_owned(),
                    "tool_search".to_owned(),
                    "goal_read".to_owned(),
                    "goal_update".to_owned(),
                    "task_state".to_owned(),
                ];
                for tool in patch.preapproved_tools {
                    if !preapproved.contains(tool) {
                        preapproved.push(tool.clone());
                    }
                }
                options["readOnly"] = json!(false);
                options["approvalTools"] = json!(["*"]);
                options["preapprovedTools"] = json!(preapproved);
                options["permissionPreset"] = if use_preset {
                    json!("ask")
                } else {
                    Value::Null
                };
            }
            "auto" => {
                options["readOnly"] = json!(false);
                options["approvalTools"] = json!([]);
                options["preapprovedTools"] = json!(patch.preapproved_tools);
                options["permissionPreset"] = if use_preset {
                    json!("autoReview")
                } else {
                    Value::Null
                };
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
                options["preapprovedTools"] = json!(patch.preapproved_tools);
                options["permissionPreset"] = if use_preset {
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
        payload
    };

    let want_preset = matches!(patch.mode, "ask" | "auto" | "full-access");
    match rpc
        .call("areal/thread/configure", build_payload(want_preset))
        .await
    {
        Ok(effective) => Ok(effective),
        Err(error)
            if want_preset
                && (format!("{error:#}").contains("PERMISSION_PRESETS_UNAVAILABLE")
                    || format!("{error:#}").contains("FULL_ACCESS_UNAVAILABLE")) =>
        {
            rpc.call("areal/thread/configure", build_payload(false))
                .await
        }
        Err(error) => Err(error),
    }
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
        let kind = obj.get("type").and_then(Value::as_str);
        if let Some(command) = obj.get("command").and_then(Value::as_str) {
            let mut env_names = Vec::new();
            if let Some(raw_env) = obj.get("env") {
                if let Some(list) = raw_env.as_array() {
                    for pair in list {
                        if let (Some(name), Some(value)) =
                            (pair["name"].as_str(), pair["value"].as_str())
                            && !is_reserved_mcp_env(name)
                        {
                            env.insert(name.to_owned(), value.to_owned());
                            env_names.push(name.to_owned());
                        }
                    }
                } else if let Some(map) = raw_env.as_object() {
                    for (name, value) in map {
                        if let Some(value) = value.as_str()
                            && !is_reserved_mcp_env(name)
                        {
                            env.insert(name.clone(), value.to_owned());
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
                    env.insert(var_name.clone(), secret.to_owned());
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
    fn protocol_mode_defaults_follow_permissions_flag() {
        let backend = Backend::new(Options {
            append_system_prompt_file: None,
            data_dir: None,
            config: None,
            permissions: Some("ASK_PERMISSIONS".into()),
            no_session_name: false,
        });
        assert_eq!(backend.default_mode(), "ask");
        let default_backend = Backend::new(Options::default());
        assert_eq!(default_backend.default_mode(), "full-access");
        assert!(protocol::is_valid_mode(default_backend.default_mode()));
    }
}
