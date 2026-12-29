//! ACP 会话后端：管理 Core/Host 连接、工作区隔离（`--data-dir` 独占租约）、MCP 凭据边界与会话索引。
use crate::{
    acp::{Options, protocol::CorePermissionCapabilities},
    rpc::{EventReceiver, Rpc, RpcClient},
};
use anyhow::{Context, Result, bail, ensure};
use areal_config::{ConfigInputs, ConfigOverrides, ConfigSource};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ffi::OsString,
    fs::File,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Mutex, time::Instant};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 工作区 Core 连接接缝：生产环境接入 Host，测试环境可接入本地 WebSocket Core 夹具。
pub trait WorkspaceConnector: Send + Sync {
    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        mcp_servers: &'a [Value],
        route: Option<&'a SessionIndexEntry>,
        reattach_existing: bool,
    ) -> BoxFuture<'a, Result<ConnectedCore>>;

    fn release_workspace_binding<'a>(&'a self, _data_dir: &'a Path) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn begin_shutdown(&self) {}

    fn shutdown<'a>(&'a self, deadline: Instant) -> BoxFuture<'a, Result<()>>;
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIndexEntry {
    pub version: u32,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    #[serde(default)]
    pub thread_id: Option<String>,
    pub binding: Option<ProjectBinding>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBinding {
    pub host_home: PathBuf,
    pub host_id: String,
    pub project_id: String,
    pub shared_config_fingerprint: Option<String>,
}

impl ProjectBinding {
    fn verified(
        home: &Path,
        host_id_expected: &str,
        host_generation: &str,
        canonical_cwd: &Path,
        opened: &areal_host::OpenResult,
        plain: bool,
    ) -> Result<(Self, PathBuf)> {
        let registration = &opened.project.registration;
        let service = opened.service()?;
        let data_dir = registration.data_dir.canonicalize()?;
        ensure!(
            registration.workspace == canonical_cwd
                && registration.data_dir == data_dir
                && service.identity.workspace == canonical_cwd
                && service.identity.data_dir == data_dir
                && service.identity.service_id
                    == areal_local_service::storage::digest(
                        data_dir.as_os_str().as_encoded_bytes()
                    )[..24]
                && service.state == areal_protocol::service::State::Ready
                && matches!(&service.owner, Some(areal_protocol::service::Owner::Host {host_id, generation}) if host_id == host_id_expected && generation == host_generation),
            "Core service identity differs from Host registration"
        );
        let binding = ProjectBinding {
            host_home: home.to_owned(),
            host_id: host_id_expected.to_owned(),
            project_id: registration.project_id.clone(),
            shared_config_fingerprint: plain.then(|| service.identity.config_fingerprint.clone()),
        };
        Ok((binding, data_dir))
    }
}

impl SessionIndexEntry {
    fn matches_shared_deployment(&self, project: &areal_host::ProjectStatus) -> bool {
        project.uses_shared_model_config
            && self
                .binding
                .as_ref()
                .and_then(|binding| binding.shared_config_fingerprint.as_ref())
                .zip(project.service.as_ref())
                .is_some_and(|(fingerprint, service)| {
                    fingerprint == &service.identity.config_fingerprint
                })
    }

    fn project<'a>(
        &self,
        home: &Path,
        host_id: &str,
        projects: &'a [areal_host::ProjectStatus],
    ) -> Result<&'a areal_host::ProjectStatus> {
        // 旧索引只有目录，必须先找到唯一已注册项目，禁止通过 open 补注册候选目录。
        let mut matches = projects.iter().filter(|p| {
            p.registration.workspace == self.cwd && p.registration.data_dir == self.data_dir
        });
        let project = matches
            .next()
            .context("indexed project is no longer registered")?;
        ensure!(matches.next().is_none(), "ambiguous indexed project");
        if let Some(binding) = &self.binding {
            ensure!(
                binding.host_home == home
                    && binding.host_id == host_id
                    && binding.project_id == project.registration.project_id,
                "ACP session Host or project identity changed"
            );
        }
        Ok(project)
    }
}

// 启动 Future 和独占租约都归连接器持有。取消某个打开请求只释放借用，停机仍能继续等同一次启动。
enum PrivateHost {
    Idle,
    Starting {
        start: BoxFuture<'static, Result<OwnedIsolatedHost>>,
        marker_path: PathBuf,
        stop_request_id: String,
    },
    Ready(Box<OwnedIsolatedHost>),
}

impl PrivateHost {
    async fn finish_start(&mut self) -> Result<()> {
        if let Self::Starting { start, .. } = self {
            match start.await {
                Ok(owned) => *self = Self::Ready(Box::new(owned)),
                Err(error) => {
                    *self = Self::Idle;
                    return Err(error);
                }
            }
        }
        Ok(())
    }
}

struct OwnedIsolatedHost {
    client: areal_host::Client,
    owned_generation: String,
    stop_request_id: String,
    data_dir: PathBuf,
    host_home: PathBuf,
    lease: File,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnresolvedShutdownMarker {
    request_id: String,
    generation: String,
    state: String,
    message: String,
}

impl UnresolvedShutdownMarker {
    fn read(data_dir: &Path) -> Result<Option<Self>> {
        match std::fs::read(data_dir.join("acp-host-unresolved.json")) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// 只有确认本次连接的代际已停，调用者才需重新连接。
    async fn recover(
        &self,
        api: &dyn HostStopApi,
        connected_generation: &str,
        data_dir: &Path,
    ) -> Result<bool> {
        let current = connected_generation == self.generation;
        // taskActive 只记录所有权；一旦写入停止意图，即使传输丢失也只能读原回执。
        if self.state == "taskActive" && !current {
            api.wait_released(&self.generation, &self.request_id)
                .await?;
            std::fs::remove_file(data_dir.join("acp-host-unresolved.json"))?;
        } else {
            settle_stop(
                api,
                &self.request_id,
                &self.generation,
                data_dir,
                Instant::now() + Duration::from_secs(5),
                self.state == "taskActive",
            )
            .await?;
        }
        Ok(current)
    }
}

pub struct Backend {
    pub options: Options,
    connector: Arc<dyn WorkspaceConnector>,
}

struct HostConnector {
    options: Options,
    isolated_host: Mutex<PrivateHost>,
    stopping: tokio::sync::watch::Sender<bool>,
    /// 记录各 data_dir 当前活跃会话持有的非可逆 MCP 凭据绑定摘要及引用计数，防止并发会话混用不同 MCP 凭据。
    active_bindings: Mutex<HashMap<PathBuf, (Option<String>, usize)>>,
}

pub struct ConnectedCore {
    pub binding: ProjectBinding,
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
            isolated_host: Mutex::new(PrivateHost::Idle),
            stopping: tokio::sync::watch::Sender::new(false),
            active_bindings: Mutex::new(HashMap::new()),
        });
        Self::with_connector(options, connector)
    }

    pub fn with_connector(options: Options, connector: Arc<dyn WorkspaceConnector>) -> Arc<Self> {
        Arc::new(Self { options, connector })
    }

    pub fn mode_caps(&self, caps: CorePermissionCapabilities) -> CorePermissionCapabilities {
        // 启动方的自动应答授权只覆盖单次请求，提升 Core 权限还需显式授权。
        if self.options.approval_mode == super::ApprovalMode::Allow
            && self
                .options
                .permissions
                .as_deref()
                .is_some_and(|p| p.eq_ignore_ascii_case("YOLO"))
        {
            caps
        } else {
            CorePermissionCapabilities::default()
        }
    }

    pub fn default_mode(&self, caps: CorePermissionCapabilities) -> &'static str {
        if self.mode_caps(caps).supports_mode("full-access") {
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

    pub fn record_session(
        &self,
        session_id: &str,
        cwd: &Path,
        data_dir: &Path,
        binding: &ProjectBinding,
    ) -> Result<()> {
        ensure!(is_safe_session_id(session_id), "invalid Core thread ID");
        let dir = self.sessions_dir()?;
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("{session_id}.json"));
        let entry = SessionIndexEntry {
            version: 2,
            cwd: cwd.to_owned(),
            data_dir: data_dir.to_owned(),
            thread_id: Some(session_id.into()),
            binding: Some(binding.clone()),
        };
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        tmp.write_all(&serde_json::to_vec(&entry)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        Ok(())
    }

    pub fn lookup_session(&self, session_id: &str) -> Result<Option<SessionIndexEntry>> {
        ensure!(is_safe_session_id(session_id), "invalid ACP session ID");
        let path = self.sessions_dir()?.join(format!("{session_id}.json"));
        let bytes = match std::fs::read(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            result => result?,
        };
        let entry: SessionIndexEntry =
            serde_json::from_slice(&bytes).context("corrupt ACP session index")?;
        ensure!(
            entry.cwd.is_absolute()
                && entry.data_dir.is_absolute()
                && match entry.version {
                    1 => entry.thread_id.is_none() && entry.binding.is_none(),
                    2 => entry.thread_id.as_deref() == Some(session_id) && entry.binding.is_some(),
                    _ => false,
                },
            "invalid ACP session index or thread mismatch"
        );
        Ok(Some(entry))
    }

    pub fn remove_session(&self, session_id: &str) -> Result<()> {
        ensure!(is_safe_session_id(session_id), "invalid ACP session ID");
        let path = self.sessions_dir()?.join(format!("{session_id}.json"));
        match std::fs::remove_file(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => Ok(result?),
        }
    }

    pub fn record_unresolved(&self, records: &[Value]) -> Result<()> {
        let path = self
            .sessions_dir()?
            .with_file_name("unresolved")
            .join(format!("{}.json", uuid::Uuid::new_v4()));
        write_json_atomic(&path, &records)
    }

    pub fn begin_shutdown(&self) {
        self.connector.begin_shutdown();
    }

    pub async fn shutdown(&self, deadline: Instant) -> Result<()> {
        self.connector.shutdown(deadline).await
    }

    pub async fn connect_workspace(
        &self,
        cwd: &Path,
        mcp_servers: &[Value],
        route: Option<&SessionIndexEntry>,
        reattach: bool,
    ) -> Result<ConnectedCore> {
        let core = self
            .connector
            .connect_workspace(cwd, mcp_servers, route, reattach)
            .await?;
        if let Some(route) = route
            && (core.cwd != route.cwd
                || core.data_dir != route.data_dir
                || route.binding.as_ref().is_some_and(|binding| {
                    binding.host_home != core.binding.host_home
                        || binding.host_id != core.binding.host_id
                        || binding.project_id != core.binding.project_id
                }))
        {
            self.release_workspace_binding(&core.data_dir).await;
            bail!("ACP session route changed");
        }
        Ok(core)
    }

    pub async fn reattach_workspace(
        &self,
        id: &str,
        cwd: &Path,
        data_dir: &Path,
    ) -> Result<ConnectedCore> {
        let entry = self
            .lookup_session(id)?
            .context("missing ACP session index")?;
        ensure!(
            entry.cwd == cwd && entry.data_dir == data_dir,
            "ACP session route changed"
        );
        self.connect_workspace(cwd, &[], Some(&entry), true).await
    }

    pub async fn release_workspace_binding(&self, data_dir: &Path) {
        self.connector.release_workspace_binding(data_dir).await;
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

/// 隔离 Host 停止控制器抽象：生产接入 `areal_host::Client` + `areal_host::wait_released`，单测可注入非 completed 回执与失联对账。
trait HostStopApi: Send + Sync {
    fn stop<'a>(
        &'a self,
        request_id: &'a str,
        expected_generation: &'a str,
    ) -> BoxFuture<'a, Result<Value>>;

    fn operation<'a>(&'a self, request_id: &'a str) -> BoxFuture<'a, Result<Option<Value>>>;

    fn operation_offline(&self, request_id: &str) -> Result<Option<Value>>;

    fn wait_released<'a>(
        &'a self,
        generation: &'a str,
        request_id: &'a str,
    ) -> BoxFuture<'a, Result<()>>;
}

struct LiveHostStopApi {
    client: areal_host::Client,
    host_home: PathBuf,
}

impl LiveHostStopApi {
    fn verify(&self, receipt: Value, id: &str) -> Result<Value> {
        ensure!(
            receipt["requestId"] == id && receipt["hostId"] == self.client.identity().host_id,
            "isolated Host stop receipt identity mismatch"
        );
        ensure!(
            receipt["generation"].is_string(),
            "missing Host receipt generation"
        );
        Ok(receipt)
    }
}
impl HostStopApi for LiveHostStopApi {
    fn stop<'a>(
        &'a self,
        request_id: &'a str,
        expected_generation: &'a str,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let receipt = self
                .client
                .stop(
                    request_id,
                    expected_generation,
                    areal_host::StopStrategy::Cancel,
                )
                .await?;
            self.verify(receipt, request_id)
        })
    }

    fn operation<'a>(&'a self, request_id: &'a str) -> BoxFuture<'a, Result<Option<Value>>> {
        Box::pin(async move {
            self.client
                .operation(request_id)
                .await?
                .map(|r| self.verify(r, request_id))
                .transpose()
        })
    }

    fn operation_offline(&self, request_id: &str) -> Result<Option<Value>> {
        self.client
            .operation_offline(request_id)?
            .map(|r| self.verify(r, request_id))
            .transpose()
    }

    fn wait_released<'a>(
        &'a self,
        generation: &'a str,
        request_id: &'a str,
    ) -> BoxFuture<'a, Result<()>> {
        let host_home = self.host_home.clone();
        let gen_str = generation.to_owned();
        Box::pin(async move {
            let uuid = uuid::Uuid::parse_str(&gen_str)
                .with_context(|| format!("invalid Host generation UUID: {gen_str}"))?;
            areal_host::wait_released_for_stop(
                &host_home,
                uuid,
                &self.client.identity().host_id,
                Some(request_id),
            )
            .await
        })
    }
}

// 首次停止须先持久化意图，恢复只能按原请求读回执，两个阶段共享调用者的截止时间。
async fn settle_stop(
    api: &dyn HostStopApi,
    request_id: &str,
    owned_generation: &str,
    data_dir: &Path,
    deadline: Instant,
    dispatch: bool,
) -> Result<()> {
    use tokio::time::{Instant, timeout_at};
    let path = data_dir.join("acp-host-unresolved.json");

    let mut marker = UnresolvedShutdownMarker {
        request_id: request_id.into(),
        generation: owned_generation.into(),
        state: "admissionUnknown".into(),
        message: String::new(),
    };
    let mut receipt = if dispatch {
        ensure!(
            Instant::now() < deadline,
            "private Host shutdown deadline reached"
        );
        write_json_atomic(&path, &marker)?;
        timeout_at(deadline, api.stop(request_id, owned_generation))
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };
    loop {
        if let Some(r) = receipt.take() {
            ensure!(
                r.get("generation").is_none_or(|g| g == owned_generation),
                "isolated Host stop generation mismatch"
            );
            if let Some(message) = r["message"].as_str() {
                marker.message = message.to_owned();
            }
            match r["state"].as_str() {
                Some("completed") => {
                    marker.state = "releaseUnconfirmed".into();
                    write_json_atomic(&path, &marker)?;
                    timeout_at(deadline, api.wait_released(owned_generation, request_id))
                        .await
                        .context("isolated Host release unconfirmed")??;
                    std::fs::remove_file(path)?;
                    return Ok(());
                }
                Some(state @ ("blocked" | "settlementIncomplete" | "rejected")) => {
                    marker.state = state.into();
                    break;
                }
                _ => (),
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        receipt = timeout_at(deadline, api.operation(request_id))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .or_else(|| api.operation_offline(request_id).ok().flatten());
        if receipt.as_ref().is_none_or(|r| {
            !matches!(
                r["state"].as_str(),
                Some("completed" | "blocked" | "settlementIncomplete" | "rejected")
            )
        }) {
            tokio::time::sleep_until(deadline.min(Instant::now() + Duration::from_millis(50)))
                .await;
        }
    }
    write_json_atomic(&path, &marker)?;
    bail!(
        "isolated Host shutdown unresolved (requestId={request_id}, generation={owned_generation}, state={}, message={})",
        marker.state,
        marker.message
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

/// 计算 MCP 扩展配置与敏感凭据值的不可逆绑定摘要（绝不向文件、路径或日志写入任何明文凭据），
/// 确保不同凭据值的同名 MCP 声明产生不同路径指纹，避免后继会话复用前序会话的 Core/MCP 进程凭据。
fn mcp_binding_digest(extensions: &Value, mcp_env: &BTreeMap<String, String>) -> Result<String> {
    let ext_bytes = serde_json::to_vec(extensions)?;
    let mut hasher = Sha256::new();
    hasher.update(b"areal-acp-mcp-binding-v1\0");
    hasher.update((ext_bytes.len() as u64).to_le_bytes());
    hasher.update(&ext_bytes);
    hasher.update(b"\0");
    for (name, value) in mcp_env {
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
        hasher.update(b"=");
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
        hasher.update(b"\0");
    }
    let digest = format!("{:x}", hasher.finalize());
    Ok(digest[..32].to_owned())
}

/// 将合并后的 MCP 扩展配置写入基于不可逆凭据绑定摘要的稳定私有路径（0600），
/// 相同声明与相同凭据值直接复用同一路径与摘要；凭据轮换时生成新路径，强制 Host 识别配置变更。
fn write_deterministic_mcp_extensions(
    dir: &Path,
    extensions: &Value,
    binding_digest: &str,
) -> Result<PathBuf> {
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
    let target = dir.join(format!("ext-{binding_digest}.json"));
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

fn private_home(data: &Path) -> Result<PathBuf> {
    let home = data.join("host-home");
    ensure!(
        storage::canonical_pending(&home)? == home
            && storage::canonical_pending(&data.join("state"))? == data.join("state"),
        "private ACP directories cannot be aliases"
    );
    for shared in [
        Some(areal_local_service::raw_home()?),
        std::env::var_os("AREAL_HARNESS_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from),
        std::env::home_dir().map(|d| d.join(".areal")),
    ]
    .into_iter()
    .flatten()
    {
        ensure!(
            home != storage::canonical_pending(&shared)?,
            "private ACP home aliases shared Host"
        );
    }
    Ok(home)
}
async fn check_private_host(client: &areal_host::Client, data: &Path, lease: &File) -> Result<()> {
    ensure!(
        private_home(data)? == client.home(),
        "private ACP Host identity changed"
    );
    let projects = client.list().await?;
    ensure!(projects.iter().all(|r| r.source==areal_host::ProjectSource::Cli && r.data_dir==data.join("state")),
        "private Host has foreign registrations");
    storage::check_lock_identity(lease, &data.join("acp-host.lock"))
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

    async fn check_binding(&self, data_dir: &Path, desired: &Option<String>) -> Result<()> {
        if let Some((active, count)) = self.active_bindings.lock().await.get(data_dir)
            && *count > 0
            && active != desired
        {
            bail!(
                "MCP credential binding conflict: workspace already has incompatible MCP credentials"
            );
        }
        Ok(())
    }

    async fn host_client(&self) -> Result<areal_host::Client> {
        let Some(data_dir) = &self.options.data_dir else {
            return areal_host::Client::connect_or_start().await;
        };
        let mut stopping = self.stopping.subscribe();
        let mut host = self.isolated_host.lock().await;
        if let PrivateHost::Ready(owned) = &*host {
            return Ok(owned.client.clone());
        }
        ensure!(!*stopping.borrow(), "ACP is stopping");
        if matches!(*host, PrivateHost::Idle) {
            // 在激活隔离 Host 前获取独占目录租约，避免第二个进程复用并强停第一个进程的隔离 Host。
            std::fs::create_dir_all(data_dir)?;
            let canonical = data_dir.canonicalize()?;
            let data_dir = &canonical;
            let host_home = private_home(data_dir)?;
            let lease_path = data_dir.join("acp-host.lock");
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
            let lease = std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&lease_path)?;
            let meta = lease.metadata()?;
            ensure!(
                meta.is_file() && meta.uid() == unsafe { libc::geteuid() },
                "invalid ACP lease owner"
            );
            lease.try_lock_exclusive().with_context(|| {
                format!(
                    "data-dir is already owned by another active areal-harness acp process: {}",
                    data_dir.display()
                )
            })?;
            storage::check_lock_identity(&lease, &lease_path)?;
            // 若上次隔离停止未确认完成且同代 Host 仍在运行，在接管前先核实并清理残留代际。
            let marker_path = data_dir.join("acp-host-unresolved.json");
            let mut marker = UnresolvedShutdownMarker::read(data_dir)?;
            ensure!(
                marker.as_ref().is_none_or(|m| m.state != "launchPending"),
                "previous private Host launch is unconfirmed, cannot verify its generation"
            );
            // 以最终连接的代际为准，瞬时连接失败不能清除旧任务的停止记录。
            let running = host_home.join("host.lock").exists()
                && !storage::available(&host_home.join("host.lock"))?;
            if !running && let Some(previous) = marker.take() {
                // 先在离线原代上核实回执，不能为了读取未知停止结果而启动后继。
                let identity: String = storage::read(&host_home.join("host/identity.json"))?;
                if previous.state != "taskActive" {
                    let receipt = areal_host::operation_offline(&host_home, &previous.request_id)?
                        .context("previous ACP Host stop remains unresolved")?;
                    ensure!(
                        receipt["state"] == "completed"
                            && receipt["generation"] == previous.generation
                            && receipt["hostId"] == identity
                            && receipt["requestId"] == previous.request_id,
                        "previous ACP Host stop is unconfirmed"
                    );
                }
                areal_host::wait_released_for_stop(
                    &host_home,
                    previous.generation.parse()?,
                    &identity,
                    Some(&previous.request_id),
                )
                .await?;
                std::fs::remove_file(&marker_path)?;
            }
            if running {
                let prior = marker
                    .as_ref()
                    .context("refusing to adopt a running Host without ACP ownership")?;
                let client = areal_host::Client::connect_at(host_home.clone()).await?;
                ensure!(
                    prior.generation == client.identity().generation,
                    "refusing to adopt a successor Host"
                );
                check_private_host(&client, data_dir, &lease).await?;
                let generation = client.identity().generation.clone();
                let api = LiveHostStopApi {
                    client,
                    host_home: host_home.clone(),
                };
                prior.recover(&api, &generation, data_dir).await?;
            }
            // 原代恢复和首次启动共用一个入口。停止期间不能为了已取消的请求再启动后继。
            ensure!(!*stopping.borrow(), "ACP is stopping");
            let stop_request_id = uuid::Uuid::new_v4().to_string();
            *host = PrivateHost::Starting {
                start: Box::pin(Self::launch_private(
                    canonical,
                    host_home,
                    lease,
                    stop_request_id.clone(),
                )),
                marker_path,
                stop_request_id,
            };
        }
        tokio::select! {
            biased;
            result = host.finish_start() => result?,
            _ = stopping.changed() => bail!("ACP is stopping"),
        }
        ensure!(!*stopping.borrow(), "ACP is stopping");
        let PrivateHost::Ready(owned) = &*host else {
            bail!("missing private Host")
        };
        Ok(owned.client.clone())
    }

    async fn launch_private(
        data_dir: PathBuf,
        host_home: PathBuf,
        lease: File,
        stop_request_id: String,
    ) -> Result<OwnedIsolatedHost> {
        let client = areal_host::Client::connect_or_start_at(host_home.clone()).await?;
        check_private_host(&client, &data_dir, &lease).await?;
        let owned_generation = client.identity().generation.clone();
        // 在项目激活前记录私有代际，异常退出后也须先对账。
        write_json_atomic(
            &data_dir.join("acp-host-unresolved.json"),
            &UnresolvedShutdownMarker {
                request_id: stop_request_id.clone(),
                generation: owned_generation.clone(),
                state: "taskActive".into(),
                message: String::new(),
            },
        )?;
        Ok(OwnedIsolatedHost {
            stop_request_id,
            client,
            owned_generation,
            data_dir,
            host_home,
            lease,
        })
    }
}

impl WorkspaceConnector for HostConnector {
    fn begin_shutdown(&self) {
        self.stopping.send_replace(true);
    }

    fn shutdown<'a>(&'a self, deadline: Instant) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            self.begin_shutdown();
            let mut host = self.isolated_host.lock().await;
            if let PrivateHost::Starting {
                marker_path,
                stop_request_id,
                ..
            } = &*host
            {
                // 只在停机接管未完成的启动时记录未知代际。正常启动报错不能永久阻塞重试。
                if let Err(error) = write_json_atomic(
                    marker_path,
                    &UnresolvedShutdownMarker {
                        request_id: stop_request_id.clone(),
                        generation: String::new(),
                        state: "launchPending".into(),
                        message: String::new(),
                    },
                ) {
                    // 仍需接回启动结果，后续写入实际代际和停止意图成功后才可下发停止。
                    eprintln!("AReaL ACP: cannot record pending private Host launch: {error}");
                }
            }
            host.finish_start().await?;
            if let PrivateHost::Ready(owned) = std::mem::replace(&mut *host, PrivateHost::Idle) {
                check_private_host(&owned.client, &owned.data_dir, &owned.lease).await?;
                let api = LiveHostStopApi {
                    client: owned.client,
                    host_home: owned.host_home,
                };
                // 租约锁在停止回执核实与目标代际进程退出后才释放。
                let result = settle_stop(
                    &api,
                    &owned.stop_request_id,
                    &owned.owned_generation,
                    &owned.data_dir,
                    deadline,
                    true,
                )
                .await;
                drop(owned.lease);
                return result;
            }
            Ok(())
        })
    }

    fn release_workspace_binding<'a>(&'a self, data_dir: &'a Path) -> BoxFuture<'a, ()> {
        let key = data_dir.to_owned();
        Box::pin(async move {
            let mut bindings = self.active_bindings.lock().await;
            if let Some((_, count)) = bindings.get_mut(&key) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    bindings.remove(&key);
                }
            }
        })
    }

    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        mcp_servers: &'a [Value],
        route: Option<&'a SessionIndexEntry>,
        reattach_existing: bool,
    ) -> BoxFuture<'a, Result<ConnectedCore>> {
        Box::pin(async move {
            let canonical_cwd = cwd.canonicalize().with_context(|| {
                format!("workspace directory not accessible: {}", cwd.display())
            })?;
            let env_map: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
            let homedir = std::env::home_dir();
            let config_path = self.effective_config_path(&canonical_cwd);

            // 先校验 MCP 环境变量与 Host/模型凭据冲突，在打开 Host 前快速失败。
            let (mcp_entries, mcp_env) =
                parse_acp_mcp_servers(&canonical_cwd, mcp_servers).context(InvalidMcpParams)?;
            let mut protected_creds = collect_model_credential_names(
                &canonical_cwd,
                homedir.as_deref(),
                &env_map,
                config_path.clone(),
            );
            validate_mcp_env_against_credentials(&mcp_env, &protected_creds)?;

            let is_isolated = self.options.data_dir.is_some();
            let state_dir = route
                .map(|r| r.data_dir.clone())
                .or_else(|| self.options.data_dir.as_ref().map(|dir| dir.join("state")));

            let local_args = areal_local_service::LocalArgs {
                workspace: Some(canonical_cwd.clone()),
                data_dir: state_dir,
                config: config_path.clone(),
                permissions: self.options.permissions.clone(),
                task_credential_command: self.options.task_credential_command.clone(),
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

            let mut ext_path_once: Option<(PathBuf, String)> = None;
            let build_launch_input = |ext_path_once: &mut Option<(PathBuf, String)>,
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
                    let path = if let Some((existing, _)) = ext_path_once.as_ref() {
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
                        let binding = mcp_binding_digest(&extensions, &mcp_env)?;
                        let ext_dir = if let Some(dir) = &self.options.data_dir {
                            dir.join("mcp-extensions")
                        } else {
                            areal_local_service::raw_home()?.join("acp/mcp-extensions")
                        };
                        let written =
                            write_deterministic_mcp_extensions(&ext_dir, &extensions, &binding)?;
                        *ext_path_once = Some((written.clone(), binding));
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

            let plain = !is_isolated
                && mcp_servers.is_empty()
                && self.options.permissions.is_none()
                && local_args.config.is_none();
            let input = build_launch_input(&mut ext_path_once, &mut protected_creds)?;
            let desired_binding = ext_path_once.as_ref().map(|(_, digest)| digest.clone());
            let identity = host.identity();
            let mut save_fingerprint = plain;
            let opened = async {
                if let Some(route) = route {
                    let status = host.status().await?;
                    ensure!(
                        status.host_id == identity.host_id
                            && status.generation == identity.generation,
                        "Host identity changed"
                    );
                    let project =
                        route.project(host.home(), &identity.host_id, &status.projects)?;
                    ensure!(
                        route.cwd == canonical_cwd && route.data_dir == input.registration.data_dir,
                        "ACP session route changed"
                    );
                    if reattach_existing
                        && project
                            .service
                            .as_ref()
                            .is_some_and(|s| s.state == areal_protocol::service::State::Ready)
                    {
                        // 分叉复用连接时只继承原索引已确认的共享部署，不为其他部署新增信任。
                        save_fingerprint &= route.matches_shared_deployment(project);
                        Ok(areal_host::OpenResult {
                            project: project.clone(),
                            service: project.service.clone(),
                        })
                    } else {
                        self.check_binding(&route.data_dir, &desired_binding)
                            .await?;
                        // Host 会补全共享项目的部署与 scratch。仅对原部署仍在运行的无覆盖恢复，
                        // 让 Host 复核其已保存的启动输入，避免用裸 CLI 参数覆盖已有部署。
                        let reuse = plain && route.matches_shared_deployment(project);
                        host.ensure_with_restart_policy(
                            &uuid::Uuid::new_v4().to_string(),
                            &project.registration.project_id,
                            (!reuse).then_some(input.launch_inputs),
                            input.credentials,
                            input.no_auto_restart,
                        )
                        .await
                    }
                } else {
                    self.check_binding(&input.registration.data_dir, &desired_binding)
                        .await?;
                    host.open(input).await
                }
            }
            .await;
            let opened = match opened {
                Err(error)
                    if is_isolated
                        && !mcp_entries.is_empty()
                        && format!("{error:#}")
                            .contains(areal_local_service::CONFIGURATION_CONFLICT) =>
                {
                    let restart_input =
                        build_launch_input(&mut ext_path_once, &mut protected_creds)?;
                    host.restart(restart_input, areal_host::StopStrategy::IfIdle)
                        .await?
                }
                result => result?,
            };
            let (binding, data_dir) = ProjectBinding::verified(
                host.home(),
                &identity.host_id,
                &identity.generation,
                &canonical_cwd,
                &opened,
                save_fingerprint,
            )?;
            let service = opened.service()?;
            if !reattach_existing {
                self.check_binding(&data_dir, &desired_binding).await?;
            }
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
            {
                let mut bindings = self.active_bindings.lock().await;
                let entry = bindings
                    .entry(data_dir.clone())
                    .or_insert_with(|| (desired_binding.clone(), 0));
                ensure!(
                    reattach_existing || entry.0 == desired_binding,
                    "MCP credential binding conflict during connection"
                );
                if entry.1 == 0 {
                    entry.0 = desired_binding;
                }
                entry.1 += 1;
            }
            Ok(ConnectedCore {
                binding,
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

pub(super) const PREAPPROVED: &[&str] = &[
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

pub(super) fn confirmed_mode(
    config: &Value,
    caps: CorePermissionCapabilities,
) -> Option<&'static str> {
    config["revision"].as_u64()?;
    let options = &config["options"];
    if config["readOnly"] == true || options["readOnly"] == true {
        return Some("plan");
    }
    match options["permissionPreset"].as_str() {
        Some("autoReview") if caps.supports_mode("auto") => return Some("auto"),
        Some("fullAccess") if caps.supports_mode("full-access") => return Some("full-access"),
        Some("ask") if caps.permission_presets => (),
        None if options["permissionPreset"].is_null() && !caps.permission_presets => (),
        _ => return None,
    }
    // 单凭 preset 或通配符不足以证明审批生效，外部客户端还可单独预批准工具。
    if !options["approvalTools"]
        .as_array()?
        .iter()
        .any(|v| v == "*")
    {
        return None;
    }
    if let Some(tools) = options.get("preapprovedTools")
        && !tools.as_array()?.iter().all(|tool| {
            tool.as_str()
                .is_some_and(|name| PREAPPROVED.contains(&name))
        })
    {
        return None;
    }
    Some("ask")
}

pub struct ThreadConfigPatch<'a> {
    pub thread_id: &'a str,
    pub expected_revision: u64,
    pub base_options: Option<&'a Value>,
    pub append_instructions: Option<&'a str>,
    pub no_session_name: Option<bool>,
    pub mode: &'a str,
    pub perm_caps: CorePermissionCapabilities,
    pub reset_model: bool,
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
            options["readOnly"] = json!(false);
            options["approvalTools"] = json!(["*"]);
            options["preapprovedTools"] = json!(PREAPPROVED);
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
    } else if patch.reset_model {
        payload["resetModel"] = json!(true);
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
    let effective = rpc.call("areal/thread/configure", payload).await?;
    ensure!(
        effective["revision"]
            .as_u64()
            .is_some_and(|rev| rev > patch.expected_revision)
            && confirmed_mode(&effective, patch.perm_caps) == Some(patch.mode),
        "Core did not confirm requested ACP permission policy"
    );
    Ok(effective)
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

#[derive(Debug)]
pub(super) struct InvalidMcpParams;

impl std::fmt::Display for InvalidMcpParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Invalid MCP server parameters")
    }
}

fn mcp_bearer(headers: &Value) -> Result<Option<&str>> {
    const ERROR: &str = "HTTP MCP headers support only one Authorization: Bearer <token>";
    let (name, value) = match headers {
        Value::Null => return Ok(None),
        Value::Array(list) if list.is_empty() => return Ok(None),
        Value::Object(map) if map.is_empty() => return Ok(None),
        Value::Array(list) if list.len() == 1 => {
            (list[0]["name"].as_str().context(ERROR)?, &list[0]["value"])
        }
        Value::Object(map) if map.len() == 1 => {
            let (name, value) = map.iter().next().context(ERROR)?;
            (name.as_str(), value)
        }
        _ => bail!(ERROR),
    };
    ensure!(name.eq_ignore_ascii_case("authorization"), ERROR);
    let (scheme, token) = value
        .as_str()
        .and_then(|v| v.split_once(' '))
        .context(ERROR)?;
    ensure!(
        scheme.eq_ignore_ascii_case("bearer")
            && !token.is_empty()
            && token.bytes().all(|b| b.is_ascii_graphic()),
        ERROR
    );
    Ok(Some(token))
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
            if let Some(headers) = obj.get("headers")
                && let Some(secret) = mcp_bearer(headers)?
            {
                let var_name = format!("AREAL_ACP_MCP_{}", entries.len());
                insert_mcp_env(&mut env, var_name.clone(), secret.to_owned())?;
                bearer = Some(var_name);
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
    fn null_http_headers_match_omitted_headers() {
        let mut server = json!({"name":"remote","type":"http","url":"https://example.org"});
        let omitted = parse_acp_mcp_servers(Path::new("/"), std::slice::from_ref(&server)).unwrap();
        server["headers"] = Value::Null;
        assert_eq!(
            parse_acp_mcp_servers(Path::new("/"), &[server]).unwrap(),
            omitted
        );
    }

    #[test]
    fn rejects_unsupported_http_headers_without_echoing_values() {
        for headers in [
            json!([{"name":"Authorization","value":"Bearer private"},{"name":"X-Probe","value":"private"}]),
            json!({"Authorization":"Basic private"}),
            json!({"X-Key":"private"}),
            json!({"Authorization":"Bearer "}),
            json!({"Authorization":"Bearer private","authorization":"Bearer private"}),
            json!([{"name":"authorization","value":42}]),
            json!("private"),
        ] {
            let server = json!({"name":"remote","type":"http","url":"https://example.org","headers":headers});
            let error = parse_acp_mcp_servers(Path::new("/"), &[server]).unwrap_err();
            assert!(error.to_string().contains("Bearer"));
            assert!(!error.to_string().contains("private"));
        }
    }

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
    fn registered_store_survives_restart_and_rejects_ambiguous_or_mismatched_identity() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap();
        let cwd = home.join("workspace");
        let chosen = home.join("Y");
        std::fs::create_dir(&chosen).unwrap();
        let mut opened: areal_host::OpenResult = serde_json::from_value(json!({
            "project":{"state":"ready","registration":{"workspace":cwd,"dataDir":chosen,"projectId":"p","defaultBinding":true,"source":{"kind":"cli"}}},
            "service":{"workspace":cwd,"dataDir":chosen,"state":"ready","protocolVersion":1,
                "serviceId":&areal_local_service::storage::digest(chosen.as_os_str().as_encoded_bytes())[..24],
                "owner":{"kind":"host","hostId":"host","generation":"gen"},"generation":"service","configFingerprint":"config",
                "endpoint":"","webUrl":"","authFile":"","logFile":"","hostPid":1,"corePid":2}
        })).unwrap();
        let options = Options {
            data_dir: Some(home.clone()),
            ..Default::default()
        };
        let (binding, store) =
            ProjectBinding::verified(&home, "host", "gen", &cwd, &opened, true).unwrap();
        Backend::new(options.clone())
            .record_session("thread", &cwd, &store, &binding)
            .unwrap();
        let entry = Backend::new(options)
            .lookup_session("thread")
            .unwrap()
            .unwrap();
        let mut project = opened.project.clone();
        project.uses_shared_model_config = true;
        project.service = opened.service.clone();
        assert!(entry.matches_shared_deployment(&project));
        project
            .service
            .as_mut()
            .unwrap()
            .identity
            .config_fingerprint = "changed".into();
        assert!(!entry.matches_shared_deployment(&project));
        let projects = std::slice::from_ref(&project);
        assert_eq!(
            entry
                .project(&home, "host", projects)
                .unwrap()
                .registration
                .data_dir,
            chosen
        );
        assert!(entry.project(&home, "other", projects).is_err());
        assert!(
            entry
                .project(&home, "host", &[project.clone(), project])
                .is_err()
        );
        assert!(ProjectBinding::verified(&home, "host", "new", &cwd, &opened, true).is_err());
        opened.service.as_mut().unwrap().identity.data_dir = home.join("X");
        assert!(ProjectBinding::verified(&home, "host", "gen", &cwd, &opened, true).is_err());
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
            permissions: Some("ASK_PERMISSIONS".into()),
            ..Options::default()
        });
        assert_eq!(backend.default_mode(caps_all), "ask");
        let default_backend = Backend::new(Options::default());
        // Core 支持完全访问不代表启动方授权了完全访问。
        assert_eq!(default_backend.default_mode(caps_all), "ask");
        let explicit = Backend::new(Options {
            approval_mode: super::super::ApprovalMode::Allow,
            permissions: Some("YOLO".into()),
            ..Default::default()
        });
        assert_eq!(explicit.default_mode(caps_all), "full-access");
        assert_eq!(explicit.default_mode(caps_no_full), "ask");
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
    fn blocker10_deterministic_mcp_extensions_bind_secret_values_without_leaking_raw_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let ext_dir = dir.path().join("mcp-extensions");
        let payload = json!({"mcpServers": {"srv": {"transport": {"type": "stdio", "command": "echo", "envVars": ["MCP_CUSTOM_TOKEN"]}}}});
        let env_a =
            BTreeMap::from([("MCP_CUSTOM_TOKEN".to_owned(), "secret-token-AAA".to_owned())]);
        let env_b =
            BTreeMap::from([("MCP_CUSTOM_TOKEN".to_owned(), "secret-token-BBB".to_owned())]);
        let digest_a1 = mcp_binding_digest(&payload, &env_a).unwrap();
        let digest_a2 = mcp_binding_digest(&payload, &env_a).unwrap();
        let digest_b = mcp_binding_digest(&payload, &env_b).unwrap();
        assert_eq!(digest_a1, digest_a2);
        assert_ne!(
            digest_a1, digest_b,
            "rotated MCP token must produce a distinct credential binding"
        );
        let first = write_deterministic_mcp_extensions(&ext_dir, &payload, &digest_a1).unwrap();
        let second = write_deterministic_mcp_extensions(&ext_dir, &payload, &digest_a2).unwrap();
        let rotated = write_deterministic_mcp_extensions(&ext_dir, &payload, &digest_b).unwrap();
        assert_eq!(first, second);
        assert_ne!(first, rotated);
        // 路径和文件内容中绝不出现明文凭据。
        assert!(!first.to_string_lossy().contains("secret-token-AAA"));
        assert!(
            !std::fs::read_to_string(&first)
                .unwrap()
                .contains("secret-token-AAA")
        );

        // HTTP bearer 轮换同样产生不同绑定。
        let bearer_a = BTreeMap::from([("AREAL_ACP_MCP_0".to_owned(), "bearer-1".to_owned())]);
        let bearer_b = BTreeMap::from([("AREAL_ACP_MCP_0".to_owned(), "bearer-2".to_owned())]);
        assert_ne!(
            mcp_binding_digest(&payload, &bearer_a).unwrap(),
            mcp_binding_digest(&payload, &bearer_b).unwrap()
        );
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
        release_ok: std::sync::atomic::AtomicBool,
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

        fn wait_released<'a>(
            &'a self,
            _generation: &'a str,
            _request_id: &'a str,
        ) -> BoxFuture<'a, Result<()>> {
            let ok = self.release_ok.load(std::sync::atomic::Ordering::SeqCst);
            Box::pin(async move {
                if ok {
                    Ok(())
                } else {
                    bail!("original Host lease is still held")
                }
            })
        }
    }

    #[tokio::test]
    async fn task_active_recovery_stops_only_the_recorded_generation_and_preserves_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join("acp-host-unresolved.json");
        let marker = UnresolvedShutdownMarker {
            request_id: "original-stop".into(),
            generation: "old".into(),
            state: "taskActive".into(),
            message: String::new(),
        };
        let api = MockStopApi {
            stop_result: Mutex::new(Some(Err(anyhow::anyhow!("lost reply")))),
            op_result: Mutex::new(Some(json!({"state":"completed"}))),
            offline_result: Mutex::new(None),
            release_ok: std::sync::atomic::AtomicBool::new(true),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        write_json_atomic(&path, &marker).unwrap();
        let recorded = UnresolvedShutdownMarker::read(data).unwrap().unwrap();
        assert!(!recorded.recover(&api, "new", data).await.unwrap());
        assert!(!path.exists());
        assert!(api.stop_result.lock().await.is_some());

        write_json_atomic(&path, &marker).unwrap();
        let recorded = UnresolvedShutdownMarker::read(data).unwrap().unwrap();
        assert!(recorded.recover(&api, "old", data).await.unwrap());
        assert_eq!(*api.reconciled_ids.lock().await, ["original-stop"]);
        assert!(!path.exists());

        let pending = UnresolvedShutdownMarker {
            state: "admissionUnknown".into(),
            ..marker.clone()
        };
        write_json_atomic(&path, &pending).unwrap();
        *api.stop_result.lock().await = Some(Err(anyhow::anyhow!("must not dispatch again")));
        api.release_ok
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(pending.recover(&api, "old", data).await.is_err());
        assert!(api.stop_result.lock().await.is_some());
        assert_eq!(
            UnresolvedShutdownMarker::read(data).unwrap().unwrap().state,
            "releaseUnconfirmed"
        );
        assert!(marker.recover(&api, "successor", data).await.is_err());
        assert!(path.exists());

        std::fs::write(&path, b"{").unwrap();
        assert!(UnresolvedShutdownMarker::read(data).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{");
    }

    #[tokio::test]
    async fn blocker6_stop_verifier_bounds_admission_unknown_and_waits_for_host_lock_release() {
        let dir = tempfile::tempdir().unwrap();
        // Case 1: noncompleted receipt (`settlementIncomplete`) must surface error & write marker!
        let incomplete_api = MockStopApi {
            stop_result: Mutex::new(Some(Ok(json!({
                "state": "settlementIncomplete",
                "message": "descriptor missing with active writer"
            })))),
            op_result: Mutex::new(None),
            offline_result: Mutex::new(None),
            release_ok: std::sync::atomic::AtomicBool::new(false),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        let err = settle_stop(
            &incomplete_api,
            "req-stop-1",
            "gen-1",
            dir.path(),
            Instant::now() + Duration::from_secs(5),
            true,
        )
        .await
        .unwrap_err();
        let msg = format!("{err:#}");
        assert!(
            msg.contains("req-stop-1")
                && msg.contains("gen-1")
                && msg.contains("settlementIncomplete")
                && msg.contains("descriptor missing with active writer")
        );
        assert_eq!(
            UnresolvedShutdownMarker::read(dir.path())
                .unwrap()
                .unwrap()
                .message,
            "descriptor missing with active writer"
        );
        assert!(dir.path().join("acp-host-unresolved.json").is_file());

        // Case 2: persistent Ok(Some(admissionUnknown)) MUST terminate promptly at deadline (no infinite loop)!
        let stuck_unknown_api = MockStopApi {
            stop_result: Mutex::new(Some(Ok(json!({
                "state": "admissionUnknown",
                "message": "pending control receipt"
            })))),
            op_result: Mutex::new(Some(json!({
                "state": "admissionUnknown",
                "message": "still unknown"
            }))),
            offline_result: Mutex::new(None),
            release_ok: std::sync::atomic::AtomicBool::new(false),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        let t0 = std::time::Instant::now();
        let err2 = settle_stop(
            &stuck_unknown_api,
            "req-stop-loop",
            "gen-loop",
            dir.path(),
            Instant::now() + Duration::from_millis(200),
            true,
        )
        .await
        .unwrap_err();
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "persistent admissionUnknown must terminate at deadline, took {:?}",
            t0.elapsed()
        );
        assert!(format!("{err2:#}").contains("admissionUnknown"));
        assert!(dir.path().join("acp-host-unresolved.json").is_file());

        // Case 3: lost transport reply reconciled by original requestId -> completed + wait_released clears marker!
        let reconciled_api = MockStopApi {
            stop_result: Mutex::new(Some(Err(anyhow::anyhow!("host socket closed")))),
            op_result: Mutex::new(Some(json!({"state": "completed"}))),
            offline_result: Mutex::new(None),
            release_ok: std::sync::atomic::AtomicBool::new(true),
            reconciled_ids: Mutex::new(Vec::new()),
        };
        settle_stop(
            &reconciled_api,
            "req-stop-2",
            "gen-2",
            dir.path(),
            Instant::now() + Duration::from_secs(5),
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            *reconciled_api.reconciled_ids.lock().await,
            vec!["req-stop-2"]
        );
        assert!(!dir.path().join("acp-host-unresolved.json").exists());

        // Case 4: Real `areal_host::wait_released` with NO socket while `host.lock` is still held waits for lock release!
        #[cfg(unix)]
        use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt as _};
        let lock_dir = dir.path().join("host-home");
        std::fs::create_dir_all(lock_dir.join("host")).unwrap();
        let gen_uuid = uuid::Uuid::new_v4();
        let host_id = uuid::Uuid::new_v4().to_string();
        areal_local_service::storage::write(&lock_dir.join("host/identity.json"), &host_id)
            .unwrap();
        let lock_file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(lock_dir.join("host.lock"))
            .unwrap();
        lock_file.lock_exclusive().unwrap();
        let wait_home = lock_dir.clone();
        let waiter =
            tokio::spawn(async move { areal_host::wait_released(&wait_home, gen_uuid).await });
        // 即使没有 socket 文件，只要 host.lock 仍被持有，wait_released 绝不提前返回成功！
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            !waiter.is_finished(),
            "wait_released must not declare release while host.lock is still held"
        );
        {
            use std::io::Write as _;
            let mut run_file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(lock_dir.join("host/service-run.json"))
                .unwrap();
            run_file
                .write_all(
                    &serde_json::to_vec(&json!({
                        "active": false,
                        "managed": false,
                        "pid": 0,
                        "acknowledgedStopRequestId": null,
                        "crashes": [],
                        "crashLoopStopped": false,
                        "lastCleanExitHostId": host_id,
                        "lastCleanExitGeneration": gen_uuid.to_string()
                    }))
                    .unwrap(),
                )
                .unwrap();
        }
        drop(lock_file);
        waiter.await.unwrap().expect(
            "wait_released should succeed once host.lock is released and clean exit recorded",
        );
    }
}
