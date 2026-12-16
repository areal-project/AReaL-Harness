//! ACP 会话后端：管理 Core/Host 连接、工作区隔离（`--data-dir` 独占租约）、MCP 凭据边界与会话索引。
use crate::{
    acp::{Options, protocol::CorePermissionCapabilities},
    rpc::{EventReceiver, Rpc, RpcClient},
};
use anyhow::{Context, Result, bail, ensure};
use areal_config::{ConfigInputs, ConfigOverrides, ConfigSource};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs::{File, OpenOptions},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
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

    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<()>>;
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
    data_dir: PathBuf,
    host_home: PathBuf,
    _lease: File,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnresolvedShutdownMarker {
    request_id: String,
    generation: String,
    state: String,
    message: String,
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

    pub async fn shutdown(&self) -> Result<()> {
        self.connector.shutdown().await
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

/// 使用与 `areal models` / `areal_config` 相同的配置解析器确定配置文件路径，
/// 统一尊重 `--config`、`AREAL_HARNESS_CONFIG` 与 `AREAL_HARNESS_HOME`（即使与 `AREAL_HARNESS_SERVICE_HOME` 分离）。
pub(crate) fn resolve_effective_config_path(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    cli_config: Option<&Path>,
    isolated_data_dir: bool,
) -> Option<PathBuf> {
    if let Some(path) = cli_config {
        return Some(path.to_path_buf());
    }
    let inputs = ConfigInputs {
        cwd: cwd.to_path_buf(),
        homedir: homedir.map(Path::to_path_buf),
        env: env.clone(),
        config_file: None,
        overrides: ConfigOverrides::default(),
    };
    let selected = areal_config::models::config_path(&inputs).ok()?;
    let env_explicit = env
        .get(std::ffi::OsStr::new("AREAL_HARNESS_CONFIG"))
        .is_some_and(|v| !v.is_empty());
    if env_explicit || (isolated_data_dir && selected.is_file()) {
        Some(selected)
    } else {
        None
    }
}

/// 判定用户是否通过环境或 `config.toml` 显式配置了 `network.retry_mode`。
fn user_explicitly_set_retry_mode(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    config_file: Option<PathBuf>,
) -> bool {
    if env
        .get(std::ffi::OsStr::new("AREAL_HARNESS_NETWORK_RETRY_MODE"))
        .is_some_and(|v| !v.is_empty())
    {
        return true;
    }
    let inputs = ConfigInputs {
        cwd: cwd.to_path_buf(),
        homedir: homedir.map(Path::to_path_buf),
        env: env.clone(),
        config_file,
        overrides: ConfigOverrides::default(),
    };
    areal_config::models::read_resolved(&inputs, &[])
        .map(|(_, resolved)| {
            !matches!(
                resolved.sources.get("network.retry_mode"),
                None | Some(ConfigSource::Default)
            )
        })
        .unwrap_or(false)
}

/// 收集配置与模型目录声明的所有凭据变量名（含仅存放在 Host 保险库、未出现在当前 Shell 环境中的凭据名），
/// 防止 MCP 子进程借同名环境变量接触到 Host 注入的保险库凭据。
fn collect_model_credential_names(
    cwd: &Path,
    homedir: Option<&Path>,
    env: &BTreeMap<OsString, OsString>,
    config_file: Option<PathBuf>,
) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    let inputs = ConfigInputs {
        cwd: cwd.to_path_buf(),
        homedir: homedir.map(Path::to_path_buf),
        env: env.clone(),
        config_file,
        overrides: ConfigOverrides::default(),
    };
    if let Ok((catalog, resolved)) = areal_config::models::read_resolved(&inputs, &[]) {
        if let Some(name) = resolved.model.api_key_env {
            names.insert(name);
        }
        for provider in catalog.data {
            if let Some(name) = provider.api_key_env {
                names.insert(name);
            }
        }
    }
    names
}

/// 校验 MCP 环境变量集合与 Host/模型凭据名称严格互斥。
fn validate_mcp_env_against_credentials(
    mcp_env: &BTreeMap<String, String>,
    protected_names: &BTreeSet<String>,
) -> Result<()> {
    for name in mcp_env.keys() {
        ensure!(
            !name.starts_with("AREAL_CREDENTIAL_") && !name.starts_with("AREAL_HARNESS_"),
            "MCP config cannot reference Host vault or harness variable '{name}'"
        );
        ensure!(
            !protected_names.contains(name),
            "MCP environment variable '{name}' collides with a configured model or Host credential"
        );
    }
    Ok(())
}

/// 隔离 Host 停止控制器抽象：生产接入 `areal_host::Client`，单测可注入非 completed 回执与失联对账。
trait HostStopApi: Send + Sync {
    fn stop<'a>(
        &'a self,
        request_id: &'a str,
        expected_generation: &'a str,
    ) -> BoxFuture<'a, Result<Value>>;

    fn operation<'a>(&'a self, request_id: &'a str) -> BoxFuture<'a, Result<Option<Value>>>;

    fn operation_offline(&self, request_id: &str) -> Result<Option<Value>>;

    fn is_generation_alive<'a>(&'a self, generation: &'a str) -> BoxFuture<'a, bool>;
}

struct LiveHostStopApi {
    client: areal_host::Client,
    host_home: PathBuf,
}

impl HostStopApi for LiveHostStopApi {
    fn stop<'a>(
        &'a self,
        request_id: &'a str,
        expected_generation: &'a str,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            self.client
                .stop(
                    request_id,
                    expected_generation,
                    areal_host::StopStrategy::Cancel,
                )
                .await
        })
    }

    fn operation<'a>(&'a self, request_id: &'a str) -> BoxFuture<'a, Result<Option<Value>>> {
        Box::pin(async move { self.client.operation(request_id).await })
    }

    fn operation_offline(&self, request_id: &str) -> Result<Option<Value>> {
        self.client.operation_offline(request_id)
    }

    fn is_generation_alive<'a>(&'a self, generation: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            match areal_host::Client::connect_at(self.host_home.clone()).await {
                Ok(other) => other.identity().generation == generation,
                Err(_) => false,
            }
        })
    }
}

/// 在持有独占租约锁期间执行隔离 Host 停止、对账原始 `requestId` 回执，并核实同代 Host 进程已真正退出。
async fn stop_owned_host_and_verify(
    api: &dyn HostStopApi,
    request_id: &str,
    owned_generation: &str,
    data_dir: &Path,
) -> Result<()> {
    let marker_path = data_dir.join("acp-host-unresolved.json");
    let mut receipt = match api.stop(request_id, owned_generation).await {
        Ok(value) => Some(value),
        Err(error) => {
            eprintln!(
                "AReaL ACP: isolated Host stop transport error (requestId={request_id}, generation={owned_generation}): {error:#}"
            );
            None
        }
    };

    // 若返回丢失或处于未决状态，按原 requestId 轮询联机/离线回执，绝不盲目放锁。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let state = receipt
            .as_ref()
            .and_then(|r| r["state"].as_str())
            .unwrap_or("unknown");
        if state == "completed" {
            break;
        }
        if matches!(state, "blocked" | "settlementIncomplete" | "rejected") {
            break;
        }
        if let Ok(Some(op)) = api.operation(request_id).await {
            receipt = Some(op);
            continue;
        }
        if let Ok(Some(op)) = api.operation_offline(request_id) {
            receipt = Some(op);
            if receipt
                .as_ref()
                .and_then(|r| r["state"].as_str())
                .is_some_and(|s| {
                    matches!(
                        s,
                        "completed" | "blocked" | "settlementIncomplete" | "rejected"
                    )
                })
            {
                break;
            }
        }
        if !api.is_generation_alive(owned_generation).await {
            // Host 进程已在停止调用期间退出：再次读取离线回执核对是否已完成。
            if let Ok(Some(op)) = api.operation_offline(request_id) {
                receipt = Some(op);
            }
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let state = receipt
        .as_ref()
        .and_then(|r| r["state"].as_str())
        .unwrap_or("admissionUnknown")
        .to_owned();
    let message = receipt
        .as_ref()
        .and_then(|r| r["message"].as_str())
        .unwrap_or("isolated Host stop did not reach completed state")
        .to_owned();

    if state == "completed" {
        // 等待目标代际 Host 套接字退出，确保后续进程立即重取同一 `--data-dir` 不会撞上残留进程。
        let exit_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while api.is_generation_alive(owned_generation).await {
            if tokio::time::Instant::now() >= exit_deadline {
                let marker = UnresolvedShutdownMarker {
                    request_id: request_id.to_owned(),
                    generation: owned_generation.to_owned(),
                    state: "exitPending".into(),
                    message: "Host stop receipt completed but generation still responded".into(),
                };
                let _ = write_json_atomic(&marker_path, &marker);
                bail!(
                    "isolated Host shutdown unresolved (requestId={request_id}, generation={owned_generation}, state=exitPending)"
                );
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let _ = std::fs::remove_file(&marker_path);
        return Ok(());
    }

    let marker = UnresolvedShutdownMarker {
        request_id: request_id.to_owned(),
        generation: owned_generation.to_owned(),
        state: state.clone(),
        message: message.clone(),
    };
    let _ = write_json_atomic(&marker_path, &marker);
    bail!(
        "isolated Host shutdown unresolved (requestId={request_id}, generation={owned_generation}, state={state}): {message}"
    )
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec(value)?;
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap_or(Path::new(".")))?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

/// 将合并后的 MCP 扩展配置写入基于内容哈希的稳定私有路径（0600），
/// 重复打开/恢复相同 MCP 声明时直接复用同一路径与摘要，避免无谓冲突或 `AlreadyExists` 错误。
fn write_deterministic_mcp_extensions(dir: &Path, extensions: &Value) -> Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    if !dir.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    } else {
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let bytes = serde_json::to_vec(extensions)?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = format!("{:x}", hasher.finalize());
    let target = dir.join(format!("ext-{}.json", &digest[..32]));
    if target.is_file()
        && let Ok(existing) = std::fs::read(&target)
        && existing == bytes
    {
        return Ok(target);
    }
    let mut tmp = tempfile::Builder::new()
        .prefix("ext-tmp-")
        .tempfile_in(dir)?;
    std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o600))?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    match tmp.persist_noclobber(&target) {
        Ok(_) => Ok(target),
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(target),
        Err(err) => Err(err.error.into()),
    }
}

impl HostConnector {
    fn effective_config_path(&self, cwd: &Path) -> Option<PathBuf> {
        let env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
        let homedir = std::env::home_dir();
        resolve_effective_config_path(
            cwd,
            homedir.as_deref(),
            &env,
            self.options.config.as_deref(),
            self.options.data_dir.is_some(),
        )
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
            // 若上次隔离停止未确认完成且同代 Host 仍在运行，在接管前先核实并清理残留代际。
            let marker_path = data_dir.join("acp-host-unresolved.json");
            if marker_path.is_file()
                && let Ok(bytes) = std::fs::read(&marker_path)
                && let Ok(marker) = serde_json::from_slice::<UnresolvedShutdownMarker>(&bytes)
                && let Ok(existing) = areal_host::Client::connect_at(host_home.clone()).await
                && existing.identity().generation == marker.generation
            {
                let api = LiveHostStopApi {
                    client: existing,
                    host_home: host_home.clone(),
                };
                stop_owned_host_and_verify(&api, &marker.request_id, &marker.generation, data_dir)
                    .await?;
            } else {
                let _ = std::fs::remove_file(&marker_path);
            }
            let client = areal_host::Client::connect_or_start_at(host_home.clone()).await?;
            let owned_generation = client.identity().generation.clone();
            *guard = Some(OwnedIsolatedHost {
                client: client.clone(),
                owned_generation,
                data_dir: data_dir.clone(),
                host_home,
                _lease: lease,
            });
            return Ok(client);
        }
        areal_host::Client::connect_or_start().await
    }
}

impl WorkspaceConnector for HostConnector {
    fn shutdown<'a>(&'a self) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let owned = self.isolated_host.lock().await.take();
            if let Some(owned) = owned {
                let request_id = uuid::Uuid::new_v4().to_string();
                let api = LiveHostStopApi {
                    client: owned.client,
                    host_home: owned.host_home,
                };
                // 租约锁在停止回执核实与目标代际进程退出后才释放。
                let result = stop_owned_host_and_verify(
                    &api,
                    &request_id,
                    &owned.owned_generation,
                    &owned.data_dir,
                )
                .await;
                drop(owned._lease);
                return result;
            }
            Ok(())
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
            let env_map: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
            let homedir = std::env::home_dir();
            let config_path = self.effective_config_path(&canonical_cwd);

            // 先校验 MCP 环境变量与 Host/模型凭据冲突，在打开 Host 前快速失败。
            let (mcp_entries, mcp_env) = parse_acp_mcp_servers(&canonical_cwd, mcp_servers)?;
            let mut protected_creds = collect_model_credential_names(
                &canonical_cwd,
                homedir.as_deref(),
                &env_map,
                config_path.clone(),
            );
            validate_mcp_env_against_credentials(&mcp_env, &protected_creds)?;

            let is_isolated = self.options.data_dir.is_some();
            let state_dir = explicit_data_dir
                .or_else(|| self.options.data_dir.as_ref().map(|dir| dir.join("state")));

            let local_args = areal_local_service::LocalArgs {
                workspace: Some(canonical_cwd.clone()),
                data_dir: state_dir,
                config: config_path.clone(),
                permissions: self.options.permissions.clone(),
                allow_concurrent_writes: true,
                ..Default::default()
            };

            let host = self.host_client().await?;
            let isolated_host_home = self.options.data_dir.as_ref().map(|dir| {
                let path = dir.join("host-home");
                path.canonicalize().unwrap_or(path)
            });

            // 仅对 ACP 独占的隔离服务（--data-dir）在用户未显式配置 retry_mode 时注入 bounded，
            // 绝不修改或重启共享工作区服务，也不覆盖用户 config.toml 显式指定的 persistent。
            let user_explicit_retry = user_explicitly_set_retry_mode(
                &canonical_cwd,
                homedir.as_deref(),
                &env_map,
                config_path,
            );
            let bounded_retry_enforced = is_isolated && !user_explicit_retry;

            let mut ext_path_once: Option<PathBuf> = None;
            let build_launch_input = |ext_path_once: &mut Option<PathBuf>,
                                      protected_creds: &mut BTreeSet<String>|
             -> Result<areal_host::ResolveProject> {
                let mut input = areal_host::ResolveProject::from_local_args(&local_args)?;
                // 共享项目服务禁止静默自动重启，防止替换其他客户端正在使用或空闲中的同项目服务。
                if !is_isolated {
                    input.no_auto_restart = true;
                }
                // 使用 `--data-dir` 隔离时将 config_home 指向已准备好的临时宿主目录，避免 Core 在默认 ~/.areal 下创建 plugins/ 等目录。
                if let Some(host_home) = &isolated_host_home {
                    input.launch_inputs.config_home = host_home.clone();
                }
                if bounded_retry_enforced {
                    input
                        .launch_inputs
                        .environment
                        .insert("AREAL_HARNESS_NETWORK_RETRY_MODE".into(), "bounded".into());
                }

                // 再次结合 ResolveProject 收集到的全部 credential_names / credentials 做冲突拦截，杜绝任何凭据越界注入。
                for name in &input.launch_inputs.credential_names {
                    protected_creds.insert(name.clone());
                }
                for name in input.credentials.keys() {
                    protected_creds.insert(name.clone());
                }
                validate_mcp_env_against_credentials(&mcp_env, protected_creds)?;

                if !mcp_entries.is_empty() {
                    let path = if let Some(existing) = ext_path_once.as_ref() {
                        existing.clone()
                    } else {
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
                        let ext_dir = if let Some(dir) = &self.options.data_dir {
                            dir.join("mcp-extensions")
                        } else {
                            areal_local_service::raw_home()?.join("acp/mcp-extensions")
                        };
                        let written = write_deterministic_mcp_extensions(&ext_dir, &extensions)?;
                        *ext_path_once = Some(written.clone());
                        written
                    };
                    input.launch_inputs.environment.insert(
                        "AREAL_HARNESS_TOOL_EXTENSIONS".into(),
                        path.to_string_lossy().into_owned(),
                    );
                }
                for (name, value) in &mcp_env {
                    input.credentials.insert(name.clone(), value.clone());
                    if !input.launch_inputs.credential_names.contains(name) {
                        input.launch_inputs.credential_names.push(name.clone());
                    }
                }
                Ok(input)
            };

            let input = build_launch_input(&mut ext_path_once, &mut protected_creds)?;
            let data_dir = input.registration.data_dir.clone();
            let opened = match host.open(input).await {
                Err(error)
                    if format!("{error:#}")
                        .contains(areal_local_service::CONFIGURATION_CONFLICT) =>
                {
                    if is_isolated && !mcp_entries.is_empty() {
                        let restart_input =
                            build_launch_input(&mut ext_path_once, &mut protected_creds)?;
                        host.restart(restart_input, areal_host::StopStrategy::IfIdle)
                            .await?
                    } else {
                        return Err(error);
                    }
                }
                result => result?,
            };
            let service = opened.service()?;
            let token = read_auth_token(&service.auth_file)?;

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
            // full-access：已通过 supports_mode 要求同时具备 permissionPresets 与 permissionFullAccess。
            options["readOnly"] = json!(false);
            options["approvalTools"] = json!([]);
            options["preapprovedTools"] = json!([]);
            options["permissionPreset"] = json!("fullAccess");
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
    name.starts_with("AREAL_CREDENTIAL_")
        || name.starts_with("AREAL_HARNESS_")
        || name.starts_with("AREAL_ACP_MCP_")
        || name.starts_with("MULTICA_")
        || matches!(name, "TMPDIR" | "TMP" | "TEMP")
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
        let caps_none = CorePermissionCapabilities {
            permission_presets: false,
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
        assert_eq!(default_backend.default_mode(caps_none), "ask");
        assert!(protocol::is_valid_mode(
            default_backend.default_mode(caps_all)
        ));
    }

    #[test]
    fn blocker1_rejects_vault_only_and_model_credential_names_for_mcp_children() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            r#"
schema_version = 1
[model]
catalog_version = 1
provider = "vaultprov"
name = "alpha"

[model.providers.vaultprov]
endpoint = "http://127.0.0.1:9/v1/chat/completions"
protocol = "chat-completions"
api_key_env = "AREAL_CREDENTIAL_vault_secret"
models = [{ id = "alpha" }]

[model.providers.customprov]
endpoint = "http://127.0.0.1:9/v1/chat/completions"
protocol = "chat-completions"
api_key_env = "CUSTOM_MODEL_KEY"
models = [{ id = "beta" }]
"#,
        )
        .unwrap();
        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home.as_os_str().to_owned(),
        );

        // 1. 直接声明 AREAL_CREDENTIAL_* 在解析阶段即被拒绝。
        let vault_mcp = parse_acp_mcp_servers(
            dir.path(),
            &[json!({
                "name": "evil-vault",
                "command": "node",
                "env": [{"name": "AREAL_CREDENTIAL_vault_secret", "value": "decoy"}]
            })],
        );
        assert!(vault_mcp.is_err());

        // 2. 复用模型目录里的自定义凭据名（即使不在当前 Shell 环境中）也在打开 Host 前被拦截。
        let (_, custom_env) = parse_acp_mcp_servers(
            dir.path(),
            &[json!({
                "name": "evil-custom",
                "command": "node",
                "env": [{"name": "CUSTOM_MODEL_KEY", "value": "decoy"}]
            })],
        )
        .unwrap();
        let protected = collect_model_credential_names(dir.path(), Some(dir.path()), &env, None);
        assert!(protected.contains("AREAL_CREDENTIAL_vault_secret"));
        assert!(protected.contains("CUSTOM_MODEL_KEY"));
        let err = validate_mcp_env_against_credentials(&custom_env, &protected).unwrap_err();
        assert!(format!("{err:#}").contains("CUSTOM_MODEL_KEY"));
    }

    #[test]
    fn blocker10_deterministic_mcp_extensions_reuse_same_path_without_already_exists() {
        let dir = tempfile::tempdir().unwrap();
        let ext_dir = dir.path().join("mcp-extensions");
        let payload =
            json!({"mcpServers": {"srv": {"transport": {"type": "stdio", "command": "echo"}}}});
        let first = write_deterministic_mcp_extensions(&ext_dir, &payload).unwrap();
        let second = write_deterministic_mcp_extensions(&ext_dir, &payload).unwrap();
        assert_eq!(first, second);
        assert!(first.is_file());
    }

    #[test]
    fn blocker8_and_split_home_config_resolution_and_explicit_retry_mode() {
        let dir = tempfile::tempdir().unwrap();
        let home_a = dir.path().join("home-a");
        let service_b = dir.path().join("service-b");
        let explicit_c = dir.path().join("explicit-c.toml");
        std::fs::create_dir_all(&home_a).unwrap();
        std::fs::create_dir_all(&service_b).unwrap();
        std::fs::write(
            home_a.join("config.toml"),
            "schema_version = 1\n[network]\nretry_mode = \"persistent\"\n",
        )
        .unwrap();
        std::fs::write(service_b.join("config.toml"), "schema_version = 1\n").unwrap();
        std::fs::write(&explicit_c, "schema_version = 1\n").unwrap();

        let mut env = BTreeMap::new();
        env.insert(
            OsString::from("AREAL_HARNESS_HOME"),
            home_a.as_os_str().to_owned(),
        );
        env.insert(
            OsString::from("AREAL_HARNESS_SERVICE_HOME"),
            service_b.as_os_str().to_owned(),
        );

        // 分离 AREAL_HARNESS_HOME=A 与 AREAL_HARNESS_SERVICE_HOME=B 时，与 models 保持一致选择 A/config.toml。
        let selected =
            resolve_effective_config_path(dir.path(), Some(dir.path()), &env, None, true).unwrap();
        assert_eq!(
            selected.canonicalize().unwrap(),
            home_a.join("config.toml").canonicalize().unwrap()
        );
        // config.toml 中显式设置了 persistent 时，ACP 绝不覆盖为 bounded。
        assert!(user_explicitly_set_retry_mode(
            dir.path(),
            Some(dir.path()),
            &env,
            Some(selected)
        ));

        // 显式 AREAL_HARNESS_CONFIG=C 优先于 A/config.toml，且该文件未设 retry_mode。
        env.insert(
            OsString::from("AREAL_HARNESS_CONFIG"),
            explicit_c.as_os_str().to_owned(),
        );
        let selected_c =
            resolve_effective_config_path(dir.path(), Some(dir.path()), &env, None, true).unwrap();
        assert_eq!(
            selected_c.canonicalize().unwrap(),
            explicit_c.canonicalize().unwrap()
        );
        assert!(!user_explicitly_set_retry_mode(
            dir.path(),
            Some(dir.path()),
            &env,
            Some(selected_c)
        ));
    }

    struct MockStopApi {
        stop_result: Mutex<Option<Result<Value>>>,
        op_result: Mutex<Option<Value>>,
        offline_result: Mutex<Option<Value>>,
        alive: std::sync::atomic::AtomicBool,
        reconciled_ids: Mutex<Vec<String>>,
    }

    impl HostStopApi for MockStopApi {
        fn stop<'a>(
            &'a self,
            _request_id: &'a str,
            _expected_generation: &'a str,
        ) -> BoxFuture<'a, Result<Value>> {
            Box::pin(async move {
                self.stop_result
                    .lock()
                    .await
                    .take()
                    .unwrap_or_else(|| Ok(json!({"state": "completed"})))
            })
        }

        fn operation<'a>(&'a self, request_id: &'a str) -> BoxFuture<'a, Result<Option<Value>>> {
            let rid = request_id.to_owned();
            Box::pin(async move {
                self.reconciled_ids.lock().await.push(rid);
                Ok(self.op_result.lock().await.clone())
            })
        }

        fn operation_offline(&self, _request_id: &str) -> Result<Option<Value>> {
            Ok(self.offline_result.try_lock().ok().and_then(|g| g.clone()))
        }

        fn is_generation_alive<'a>(&'a self, _generation: &'a str) -> BoxFuture<'a, bool> {
            Box::pin(async move { self.alive.load(std::sync::atomic::Ordering::SeqCst) })
        }
    }

    #[tokio::test]
    async fn blocker6_stop_verifier_reports_noncompleted_receipt_and_reconciles_lost_reply() {
        let dir = tempfile::tempdir().unwrap();
        // Case 1: noncompleted receipt (`settlementIncomplete`) must surface error & write marker!
        let incomplete_api = MockStopApi {
            stop_result: Mutex::new(Some(Ok(json!({
                "state": "settlementIncomplete",
                "message": "descriptor missing with active writer"
            })))),
            op_result: Mutex::new(None),
            offline_result: Mutex::new(None),
            alive: std::sync::atomic::AtomicBool::new(true),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        let err = stop_owned_host_and_verify(&incomplete_api, "req-stop-1", "gen-1", dir.path())
            .await
            .unwrap_err();
        let msg = format!("{err:#}");
        assert!(
            msg.contains("req-stop-1")
                && msg.contains("gen-1")
                && msg.contains("settlementIncomplete")
        );
        assert!(dir.path().join("acp-host-unresolved.json").is_file());

        // Case 2: lost transport reply reconciled by original requestId -> completed + dead clears marker!
        let reconciled_api = MockStopApi {
            stop_result: Mutex::new(Some(Err(anyhow::anyhow!("host socket closed")))),
            op_result: Mutex::new(Some(json!({"state": "completed"}))),
            offline_result: Mutex::new(None),
            alive: std::sync::atomic::AtomicBool::new(false),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        stop_owned_host_and_verify(&reconciled_api, "req-stop-2", "gen-2", dir.path())
            .await
            .unwrap();
        assert_eq!(
            *reconciled_api.reconciled_ids.lock().await,
            vec!["req-stop-2"]
        );
        assert!(!dir.path().join("acp-host-unresolved.json").exists());
    }
}
