//! 桌面状态复用 Thread 快照、现有工具注册表及 Turn 调度。
mod agents;
mod catalog;
mod context;
mod interactions;
mod mcp;
pub(crate) mod mcp_interactions;
pub(crate) mod mcp_tools;
pub(crate) mod media;
mod model_configuration;
mod model_selection;
mod plugin_mcp;
mod plugins;
mod processes;
mod queue;
mod request_index;
mod retention;
mod server;
mod side;
pub(crate) mod skill_loading;
mod skills;
mod state;
mod submissions;
mod tools;
mod toolset;
mod workflows;
use super::*;
use areal_protocol::desktop::*;
pub use catalog::{ConfiguredModels, Deployment};
pub use model_configuration::PreparedModelConfiguration;
pub use processes::ProcessConnection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use skills::{SkillLocation, SkillMetadata};
pub(crate) use tools::definitions;
pub use workflows::Workflow;

/// queue/steer 的显式空闲目标。实际轮次使用 UUID，非空字符串也满足 Host 的字段约束。
pub const IDLE_QUEUE_TARGET: &str = "idle";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SkillScope {
    Profile,
    Model,
    NativeSwarm,
}

impl SkillScope {
    pub(crate) fn for_model(bindings: &crate::tools::Bindings) -> Self {
        if bindings.swarm().is_some() {
            Self::NativeSwarm
        } else {
            Self::Model
        }
    }
}

pub(crate) struct Desktop {
    plugins: std::sync::RwLock<plugins::Manager>,
    plugin_refresh: Mutex<()>,
    authority: Mutex<(u64, plugins::Authority)>,
    authority_io: Arc<Semaphore>,
    discovered_skills: std::sync::Mutex<Option<skills::Discovery>>,
    configured_models: std::sync::RwLock<ConfiguredModels>,
    model_configuration: std::sync::RwLock<()>,
    pub(crate) default_profile: std::sync::RwLock<Option<VersionRef>>,
    worker_model: std::sync::atomic::AtomicBool,
    submissions: submissions::Submissions,
    pub(crate) lifecycle: server::Lifecycle,
    pub(crate) plugin_mcp: plugin_mcp::Manager,
    pub(crate) mcp_interactions: mcp_interactions::Manager,
    catalog: std::sync::RwLock<catalog::Catalog>,
    quarantined_profiles: std::sync::RwLock<std::collections::BTreeSet<String>>,
    quarantined_workflows: std::sync::RwLock<std::collections::BTreeSet<String>>,
    catalog_write: Mutex<()>,
    model_events: broadcast::Sender<Value>,
    model_revision: std::sync::atomic::AtomicU64,
    creation: request_index::RequestLocks,
    pub(crate) request_index: request_index::RequestIndex,
    credentials: std::sync::RwLock<BTreeMap<String, String>>,
    /// 仅记录当前 Runtime epoch 内以 `tty: true` 启动的交互式进程，不落盘不改 Core Store 格式。
    tty_processes: std::sync::RwLock<std::collections::HashSet<String>>,
    provider_models: std::sync::Mutex<BTreeMap<String, Arc<model::HttpModel>>>,
}
impl Desktop {
    pub fn open(root: &Path) -> anyhow::Result<Self> {
        Ok(Self {
            plugins: Default::default(),
            plugin_refresh: Mutex::new(()),
            authority: Default::default(),
            authority_io: Arc::new(Semaphore::new(1)),
            discovered_skills: Default::default(),
            configured_models: Default::default(),
            model_configuration: Default::default(),
            default_profile: Default::default(),
            worker_model: std::sync::atomic::AtomicBool::new(false),
            submissions: submissions::Submissions::open(root)?,
            plugin_mcp: plugin_mcp::Manager::open(root)?,
            mcp_interactions: mcp_interactions::Manager::open(root)?,
            lifecycle: Default::default(),
            catalog: std::sync::RwLock::new(catalog::Catalog::load(root)?),
            quarantined_profiles: Default::default(),
            quarantined_workflows: Default::default(),
            catalog_write: Mutex::new(()),
            model_events: broadcast::channel(128).0,
            model_revision: std::sync::atomic::AtomicU64::new(0),
            creation: Default::default(),
            request_index: Default::default(),
            credentials: std::sync::RwLock::new(BTreeMap::new()),
            tty_processes: std::sync::RwLock::new(std::collections::HashSet::new()),
            provider_models: Default::default(),
        })
    }
    pub(crate) fn mark_tty_process(&self, id: &str) {
        self.tty_processes.write().unwrap().insert(id.to_owned());
    }
    pub(crate) fn unmark_tty_process(&self, id: &str) {
        self.tty_processes.write().unwrap().remove(id);
    }
    pub(crate) fn is_tty_process(&self, id: &str) -> bool {
        self.tty_processes.read().unwrap().contains(id)
    }
}
impl Engine {
    pub fn subscribe_model_catalog(&self) -> broadcast::Receiver<Value> {
        self.desktop.model_events.subscribe()
    }
    pub(crate) fn emit_model_catalog_changed(&self) {
        let revision = self.desktop.model_revision.fetch_add(1, Ordering::Relaxed) + 1;
        let _ = self.desktop.model_events.send(notification(
            "areal/model/catalogChanged",
            json!({"revision":revision}),
        ));
    }
}
fn invalid(error: impl std::fmt::Display) -> Error {
    Error::Invalid(error.to_string())
}
pub(crate) fn digest(value: &impl Serialize) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(value).map_err(invalid)?)
    ))
}

pub(crate) fn retire_removed_desktop_tools(thread: &mut Thread) {
    // 过渡：到 0.2.0 删；仅识别旧部署的固定定义，保留其他同名客户端工具。
    const REMOVED_COMPUTER: &str =
        "d73942d3d47fd2c929e5888866efe8a2081bff8b500758fc91dc53e6eacaa3b4";
    let was_external_cua = thread
        .desktop
        .as_ref()
        .is_some_and(|data| data.configuration.options.retired_external_cua);
    let count = thread.dynamic_tools.len();
    thread.dynamic_tools.retain(|tool| {
        !(tool.name == "computer_v1" && digest(tool).is_ok_and(|hash| hash == REMOVED_COMPUTER)
            || was_external_cua && matches!(tool.name.as_str(), "js" | "js_reset"))
    });
    if thread.dynamic_tools.len() != count {
        thread.toolset_revision = thread.toolset_revision.saturating_add(1);
    }
}

/// 统一的运行时会话投影：原始持久化校验、GC 根遍历与崩溃恢复写盘保留原始事实，
/// 凡磁盘数据作为或替换活跃 `Engine` 会话视图（恢复、延迟物化、归档完整读取、取消归档）均经此入口投影。
pub(crate) fn project_live_thread(thread: &mut Thread) {
    retire_removed_desktop_tools(thread);
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':'))
}
// 暂停只约束仍在等待的消息，不能让历史项或正在执行的最后一项阻塞下一次提交。
pub(crate) fn set_queue_pause(queue: &mut Queue, reason: Option<String>) -> bool {
    let reason = reason.filter(|_| queue.items.iter().any(|item| item.status == "pending"));
    let changed = queue.paused != reason.is_some() || queue.pause_reason != reason;
    queue.paused = reason.is_some();
    queue.pause_reason = reason;
    changed
}
// 只读加载历史快照时仅在内存中清除空队列残留暂停标志，不触碰磁盘版本与字节。
pub(crate) fn normalize_empty_queue_pause(desktop: &mut DesktopState) {
    if !desktop
        .queue
        .items
        .iter()
        .any(|item| matches!(item.status.as_str(), "pending" | "running"))
    {
        set_queue_pause(&mut desktop.queue, None);
    }
}
fn desktop(thread: &Thread) -> DesktopState {
    thread.desktop.clone().unwrap_or_default()
}
pub(crate) fn receipt(
    state: &DesktopState,
    identity: &str,
    request: &str,
    method: &str,
    hash: &str,
) -> Result<Option<Value>> {
    if !valid_id(request) {
        return Err(invalid(
            "requestId must be 1..128 ASCII identifier characters",
        ));
    }
    if let Some(record) = state
        .receipts
        .iter()
        .find(|r| r.identity == identity && r.request_id == request && r.method == method)
    {
        if record.digest != hash {
            return Err(Error::Conflict);
        }
        return Ok(Some(record.result.clone()));
    }
    if state.receipts.len() >= 1024 {
        return Err(Error::Exhausted(
            "submission receipt capacity reached; retained keys are never silently forgotten"
                .into(),
        ));
    }
    Ok(None)
}
pub(crate) fn remember(
    state: &mut DesktopState,
    identity: &str,
    request: &str,
    method: &str,
    hash: String,
    result: Value,
) {
    state.receipts.push(RequestReceipt {
        identity: identity.into(),
        request_id: request.into(),
        method: method.into(),
        digest: hash,
        result,
    });
}

pub use areal_mcp::ServerConfig as McpConfig;
