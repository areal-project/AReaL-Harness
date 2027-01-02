#[path = "analytics.rs"]
mod analytics;
#[path = "bots.rs"]
pub(crate) mod bots;
#[path = "browser_service/mod.rs"]
mod browser_service;
#[path = "cloud.rs"]
mod cloud;
#[path = "cloud_sessions.rs"]
mod cloud_sessions;
#[path = "conversation_media.rs"]
pub(crate) mod conversation_media;
#[path = "conversation_read.rs"]
mod conversation_read;
#[path = "execution_preparation.rs"]
mod execution_preparation;
#[path = "feedback.rs"]
mod feedback;
#[path = "feedback_context.rs"]
mod feedback_context;
#[path = "frontend_notices.rs"]
mod frontend_notices;
#[path = "gateway/owner.rs"]
mod gateway_owner;
#[path = "idle.rs"]
mod idle;
#[path = "library_commands.rs"]
mod library_commands;
#[path = "library_service.rs"]
mod library_service;
#[path = "library_store.rs"]
mod library_store;
#[path = "loopback.rs"]
mod loopback;
#[path = "manage_service.rs"]
mod manage_service;
#[path = "native_desktop.rs"]
mod native_desktop;
#[path = "plugins.rs"]
mod plugins;
#[path = "power.rs"]
mod power;
#[path = "project_inputs.rs"]
mod project_inputs;
#[path = "projectless.rs"]
mod projectless;
#[path = "provider_catalog.rs"]
mod provider_catalog;
#[path = "provider_config.rs"]
mod provider_config;
#[path = "provider_local_detect.rs"]
mod provider_local_detect;
#[path = "provider_probe.rs"]
mod provider_probe;
#[path = "remote_commands.rs"]
mod remote_commands;
#[path = "resource_inspections.rs"]
mod resource_inspections;
#[path = "resources.rs"]
mod resources;
#[path = "runtime_drain.rs"]
pub(super) mod runtime_drain;
#[path = "schedule_connection.rs"]
pub(crate) mod schedule_connection;
#[path = "schedules.rs"]
mod schedules;
#[path = "session_commands.rs"]
mod session_commands;
#[path = "shell_subscription.rs"]
mod shell_subscription;
#[path = "side_owners.rs"]
mod side_owners;
#[path = "subscription/host.rs"]
mod subscriptions;
#[path = "swarm.rs"]
mod swarm;
#[path = "task_catalog.rs"]
mod task_catalog;
#[path = "trajectory.rs"]
mod trajectory;
#[path = "updates.rs"]
pub(crate) mod updates;
#[cfg(test)]
#[path = "vault_liveness_tests.rs"]
mod vault_liveness_tests;
#[path = "workbench_lifecycle.rs"]
mod workbench_lifecycle;

#[path = "window_terminals.rs"]
mod window_terminals;
#[path = "workbench_route.rs"]
mod workbench_route;
#[path = "workbench_submissions.rs"]
mod workbench_submissions;
#[path = "workbench_utility.rs"]
mod workbench_utility;
#[path = "workspace_ops.rs"]
mod workspace_ops;
#[path = "worktree_catalog.rs"]
pub(crate) mod worktree_catalog;
use crate::{
    Activity, CAPABILITIES, HostIdentity, HostStatus, LaunchInputs, OpenResult, ProjectActivity,
    ProjectRegistration, ProjectStatus, StopStrategy, VERSION, launch,
    wire::{self, error},
};
use anyhow::{Context, Result, ensure};
use areal_local_service::{LifetimeWriter, OwnerLifetime, storage};
use areal_protocol::service::{Owner, Service, State, StopOperation, StopOperationState};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    rc::Rc,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::BufReader,
    net::UnixStream,
    sync::{Mutex, Notify, OwnedRwLockWriteGuard, RwLock, watch},
};

#[path = "activation_recovery.rs"]
mod activation_recovery;
#[path = "lifecycle_v2/mod.rs"]
pub(crate) mod lifecycle_v2;
#[path = "recovery_index.rs"]
mod recovery_index;
#[path = "retirement.rs"]
pub(crate) mod retirement;
#[path = "stop_diagnostic.rs"]
mod stop_diagnostic;

const DESKTOP_CORE_MAX_FRAME: usize = 64 * 1024 * 1024;

pub struct RunOptions {
    pub home: PathBuf,
    pub bin_dir: PathBuf,
}
impl RunOptions {
    pub fn current() -> Result<Self> {
        Ok(Self {
            home: areal_local_service::raw_home()?,
            bin_dir: std::env::current_exe()?
                .canonicalize()?
                .parent()
                .context("binary directory")?
                .into(),
        })
    }
}
pub enum HostExit {
    Stopped,
    AlreadyRunning,
}
impl HostExit {
    pub fn code(&self) -> i32 {
        match self {
            Self::AlreadyRunning if cfg!(target_os = "linux") => 73,
            _ => 0,
        }
    }
}
#[derive(Clone)]
struct LiveEnsure {
    request_id: String,
    admitted: Rc<std::cell::Cell<bool>>,
    done: Rc<watch::Sender<bool>>,
}

struct LiveEnsureGuard {
    host: Rc<Host>,
    project_id: String,
    entry: LiveEnsure,
}
impl Drop for LiveEnsureGuard {
    fn drop(&mut self) {
        if let Some(slot) = self.host.slots.borrow_mut().get_mut(&self.project_id)
            && slot
                .live_ensure
                .as_ref()
                .is_some_and(|current| Rc::ptr_eq(&current.done, &self.entry.done))
        {
            slot.live_ensure = None;
        }
        let _ = self.entry.done.send(true);
    }
}

struct ScopedLiveEnsureGuard<'a> {
    host: &'a Host,
    project_id: String,
    entry: LiveEnsure,
}
impl Drop for ScopedLiveEnsureGuard<'_> {
    fn drop(&mut self) {
        if let Some(slot) = self.host.slots.borrow_mut().get_mut(&self.project_id)
            && slot
                .live_ensure
                .as_ref()
                .is_some_and(|current| Rc::ptr_eq(&current.done, &self.entry.done))
        {
            slot.live_ensure = None;
        }
        let _ = self.entry.done.send(true);
    }
}

#[derive(Clone)]
pub(super) struct LiveIdleStop {
    pub(super) request_id: String,
    pub(super) service_generation: String,
    pub(super) done: Rc<watch::Sender<bool>>,
}

struct ScopedLiveIdleStopGuard<'a> {
    host: &'a Host,
    project_id: String,
    entry: LiveIdleStop,
}
impl Drop for ScopedLiveIdleStopGuard<'_> {
    fn drop(&mut self) {
        if let Some(slot) = self.host.slots.borrow_mut().get_mut(&self.project_id)
            && slot
                .live_idle_stop
                .as_ref()
                .is_some_and(|current| Rc::ptr_eq(&current.done, &self.entry.done))
        {
            slot.live_idle_stop = None;
        }
        let _ = self.entry.done.send(true);
    }
}

pub(super) enum ActivationOutcome {
    Ready {
        service_generation: String,
        activation_id: Option<String>,
    },
    Pending {
        activation_id: Option<String>,
        reason: &'static str,
    },
    Blocked {
        activation_id: Option<String>,
        reason: &'static str,
        error_code: Option<&'static str>,
    },
}

impl ActivationOutcome {
    fn response(self, project: &str, activation_errors: bool) -> Value {
        let (mut result, activation) = match self {
            Self::Ready {
                service_generation,
                activation_id,
            } => (
                json!({"state":"ready","serviceGeneration":service_generation}),
                activation_id,
            ),
            Self::Pending {
                reason,
                activation_id,
            } => (json!({"state":"pending","reason":reason}), activation_id),
            Self::Blocked {
                reason,
                activation_id,
                error_code,
            } => {
                let mut result = json!({"state":"blocked","reason":reason});
                if activation_errors && let Some(code) = error_code {
                    result["error"] = json!({"code":code});
                }
                (result, activation_id)
            }
        };
        result["projectId"] = json!(project);
        if let Some(id) = activation {
            result["activationId"] = json!(id);
        }
        result
    }
}

async fn wait_watch_true(tx: &watch::Sender<bool>, deadline: tokio::time::Instant) -> bool {
    let mut rx = tx.subscribe();
    if *rx.borrow() {
        return true;
    }
    tokio::time::timeout_at(deadline, async {
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                return true;
            }
        }
        true
    })
    .await
    .unwrap_or(false)
}

struct Slot {
    idle: idle::IdleWindow,
    registration: ProjectRegistration,
    // 状态与活动观察可以并行；激活、停止和凭据切换仍需独占项目。
    gate: Arc<RwLock<()>>,
    writer: Option<LifetimeWriter>,
    uncertain_start: bool,
    lifetime: Option<Rc<OwnerLifetime>>,
    state: String,
    service: Option<Service>,
    migration: Option<Value>,
    credentials: BTreeMap<String, String>,
    imported_credentials: BTreeSet<String>,
    // 仅保留本代覆盖值的摘要来判断复用，下一代必须重新提供凭据。
    active_overrides: BTreeMap<String, String>,
    live_ensure: Option<LiveEnsure>,
    live_idle_stop: Option<LiveIdleStop>,
    // 只在本代、当前登记内解除历史停机对子项目的准入阻塞，原回执仍为 UNKNOWN。
    retired_stop_targets: BTreeSet<String>,
    probe_failures: u8,
    /// 去重连续相同的活动观察失败日志，避免轮询刷屏；恢复成功或状态变化时重置。
    last_activity_unavailable: Option<(&'static str, &'static str)>,
    /// 供单测观察 `prepare_activation` 产出的投影启动输入（未进入 `before_launch` 前不会提前写盘 `inputs.json`）。
    #[cfg(test)]
    last_prepared_inputs: Option<LaunchInputs>,
    #[cfg(test)]
    last_credential_issues: BTreeMap<String, &'static str>,
}
#[derive(Default)]
struct StopAdmission {
    release: RefCell<Option<String>>,
    reconnect_until: Cell<Option<tokio::time::Instant>>,
    #[cfg(test)]
    reconnect_grace: Option<Duration>,
    inventory_required: bool,
    published: Cell<bool>,
    fences: RefCell<Vec<std::fs::File>>,
    degraded: RefCell<Vec<String>>,
    managed: bool,
    stopping: Cell<bool>,
    exiting: Cell<bool>,
    update_reserved: Cell<bool>,
    app_run_id: Option<String>,
}

// 停止可能在首个回执落盘前等待项目锁，future 被取消时也要释放进行中标记。
struct ActiveStop<'a>(&'a Cell<bool>);
impl Drop for ActiveStop<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}
impl StopAdmission {
    fn begin(&self) -> ActiveStop<'_> {
        self.stopping.set(true);
        ActiveStop(&self.stopping)
    }
}
pub(crate) struct Host {
    clients: RefCell<BTreeMap<String, Option<u32>>>,
    home: PathBuf,
    bin: PathBuf,
    identity: HostIdentity,
    token: String,
    slots: RefCell<BTreeMap<String, Slot>>,
    stop: RefCell<Option<Value>>,
    recovery: recovery_index::Recovery,
    host_stop_gate: Mutex<()>,
    stop_admission: StopAdmission,
    changes: watch::Sender<u64>,
    exit: Notify,
    registry: Rc<crate::workbench_owner::WorkbenchOwner>,
    journal: crate::journal::Journal,
    remote: crate::remote_state::RemoteState,
    gateway: gateway_owner::Gateway,
    subscriptions: subscriptions::Subscriptions,
    schedules: schedules::Schedules,
    bots: bots::Bots,
    power: power::Power,
    loopback: loopback::Loopback,
    read_models: shell_subscription::ReadModels,
}
impl Slot {
    fn imported(registration: ProjectRegistration) -> Self {
        Self {
            idle: Default::default(),
            registration,
            gate: Arc::new(RwLock::new(())),
            writer: None,
            uncertain_start: false,
            lifetime: None,
            state: "stopped".into(),
            service: None,
            migration: None,
            credentials: BTreeMap::new(),
            imported_credentials: BTreeSet::new(),
            active_overrides: BTreeMap::new(),
            live_ensure: None,
            live_idle_stop: None,
            retired_stop_targets: BTreeSet::new(),
            probe_failures: 0,
            last_activity_unavailable: None,
            #[cfg(test)]
            last_prepared_inputs: None,
            #[cfg(test)]
            last_credential_issues: BTreeMap::new(),
        }
    }
}
struct ConnectionGuard {
    host: Rc<Host>,
    id: String,
}
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.host.schedules.streams.borrow_mut().remove(&self.id);
        self.host.gateway.workbench.desktop.disconnect(&self.id);
        self.host
            .gateway
            .workbench
            .windows
            .revoke(&self.host, &self.id);
        self.host.loopback.revoke_native(&self.id);
        self.host.browsers().router.disconnect(&self.id);
        self.host.disconnect_client(&self.id);
        self.host
            .gateway
            .workbench
            .disconnect_connection(&self.host, &self.id);
        self.host.journal.disconnect(&self.id);
        self.host.remote.disconnect(&self.id);
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    digest: String,
    receipt: Value,
    #[serde(default)]
    evidence: Value,
}
/// Host 操作回执的状态机。落盘仍是 receipt 里的 `state` 字符串，这里只给读写一个类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ReceiptState {
    AcceptedPending,
    AdmissionUnknown,
    SettlementIncomplete,
    /// 只用于 host.stop 汇总：部分目标已完成。
    Partial,
    Blocked,
    Completed,
}
impl ReceiptState {
    /// 读不出或不认识的状态返回 None，调用方一律按未结算处理。
    fn of(receipt: &Value) -> Option<Self> {
        Self::deserialize(&receipt["state"]).ok()
    }
    fn settled(state: Option<Self>) -> bool {
        matches!(state, Some(Self::Completed | Self::Blocked))
    }
    fn is(receipt: &Value, state: Self) -> bool {
        Self::of(receipt) == Some(state)
    }
}
#[derive(Clone, Copy)]
enum PendingIntent<'a> {
    Activate,
    RuntimeDrain,
    Stop(StopStrategy),
    HostStopLocked(StopStrategy, Option<&'a retirement::Guards>),
}

impl Operation {
    /// 只有自己和全部停止目标都已结算才算结算；状态未知一律当未结算保留。
    fn settled(&self) -> bool {
        let done = |receipt: &Value| ReceiptState::settled(ReceiptState::of(receipt));
        done(&self.receipt)
            && self.evidence["schedulingIntentPending"] != true
            && self.receipt["migration"]["phase"] != "draining"
            && self.receipt["projects"]
                .as_array()
                .is_none_or(|targets| targets.iter().all(|target| done(&target["receipt"])))
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Hello {
    protocol_versions: Vec<u32>,
    capabilities: Vec<String>,
    auth_token: String,
}
#[cfg(test)]
use tokio::net::UnixListener;

fn local_hello(
    identity: &HostIdentity,
    app_run_id: Option<String>,
    offered: &[String],
    digest: Option<&str>,
) -> areal_protocol::host::LocalHelloResult {
    let negotiated = offered.iter().any(|v| v == "runtimeMetadataV1");
    let mut capabilities: Vec<_> = CAPABILITIES.iter().map(|v| (*v).to_owned()).collect();
    if offered.iter().any(|v| v == "providerSetupV1") {
        capabilities.push("providerSetupV1".into());
    }
    if offered.iter().any(|v| v == "projectStreamV1") {
        capabilities.push("projectStreamV1".into());
    }
    if negotiated {
        capabilities.push("runtimeMetadataV1".into());
    }
    areal_protocol::host::LocalHelloResult {
        owner_nonce: None,
        version: VERSION.into(),
        host_id: identity.host_id.clone(),
        generation: identity.generation.clone(),
        capabilities,
        executable_version: identity.executable_version.clone(),
        executable_digest: identity.executable_digest.clone(),
        app_run_id,
        pid: Some(identity.pid.into()),
        browser_methods: None,
        runtime_version: negotiated.then(|| identity.executable_version.clone()),
        staged_runtime: negotiated.then_some(digest.is_some()),
        bundle_digest: digest.filter(|_| negotiated).map(str::to_owned),
    }
}

#[test]
fn strict_v1_hello_never_receives_unsolicited_fields() {
    let identity = HostIdentity {
        version: 1,
        host_id: "host".into(),
        generation: "gen".into(),
        socket_path: "s".into(),
        auth_file: "a".into(),
        pid: 5,
        executable_version: "0.1.35".into(),
        executable_digest: Some("a".repeat(64)),
    };
    let digest = "b".repeat(64);
    let old = json!(local_hello(&identity, None, &[], Some(&digest)));
    assert_eq!(
        old,
        json!({"version":1,"hostId":"host","generation":"gen","pid":5,"executableVersion":"0.1.35","executableDigest":"a".repeat(64),"capabilities":CAPABILITIES})
    );
    serde_json::from_value::<areal_protocol::host::LocalHelloResult>(old).unwrap();
    for staged in [None, Some(digest.as_str())] {
        let value = json!(local_hello(
            &identity,
            None,
            &["runtimeMetadataV1".into()],
            staged
        ));
        assert_eq!(value["bundleDigest"].as_str(), staged);
        assert_eq!(value["stagedRuntime"], staged.is_some());
        assert_eq!(value["runtimeVersion"], "0.1.35");
        serde_json::from_value::<areal_protocol::host::LocalHelloResult>(value).unwrap();
    }
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Register {
    #[serde(default)]
    bind_existing: bool,
    request_id: String,
    expected_generation: String,
    registration: ProjectRegistration,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ensure {
    #[serde(default)]
    no_auto_restart: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    resume_scheduling: bool,
    request_id: String,
    expected_generation: String,
    project_id: String,
    #[serde(default)]
    launch_inputs: Option<LaunchInputs>,
    #[serde(default, skip_serializing)]
    credentials: BTreeMap<String, String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stop {
    request_id: String,
    expected_generation: String,
    strategy: StopStrategy,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    suppress_scheduling: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    service_generation: Option<String>,
}
fn default_true() -> bool {
    true
}
fn is_true(value: &bool) -> bool {
    *value
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationQuery {
    request_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

pub async fn run(options: RunOptions) -> Result<HostExit> {
    tokio::task::LocalSet::new()
        .run_until(run_local(options))
        .await
}
pub async fn run_managed(options: RunOptions) -> Result<HostExit> {
    tokio::task::LocalSet::new()
        .run_until(run_local_mode(options, true, false))
        .await
}
async fn run_local(options: RunOptions) -> Result<HostExit> {
    run_local_mode(options, false, false).await
}
pub(crate) async fn run_local_mode(
    options: RunOptions,
    managed: bool,
    wait_for_lock: bool,
) -> Result<HostExit> {
    // 将 Host 主循环状态机移至堆上，避免 LocalSet/CLI 入口在 Linux 2 MiB 调试栈上展开超限帧。
    Box::pin(run_local_mode_inner(options, managed, wait_for_lock, None)).await
}
struct DesktopOwner {
    app_run_id: uuid::Uuid,
    generation: uuid::Uuid,
    lifetime: areal_local_service::gui_owner::OwnerLifetime,
    ready: Cell<bool>,
    shutdown: Notify,
}

pub async fn run_desktop(
    options: RunOptions,
    app_run_id: uuid::Uuid,
    generation: uuid::Uuid,
) -> Result<HostExit> {
    let owner = DesktopOwner {
        app_run_id,
        generation,
        // SAFETY: Desktop 启动协议独占从父进程继承的 fd 3。
        lifetime: unsafe { areal_local_service::gui_owner::OwnerLifetime::from_inherited_fd(3)? },
        ready: Cell::new(false),
        shutdown: Notify::new(),
    };
    tokio::task::LocalSet::new().run_until(async {
        owner.lifetime.check_open()?;
        let mut run = Box::pin(run_local_mode_inner(options, false, true, Some(&owner)));
        tokio::select! {
            biased;
            _ = owner.lifetime.closed() => {
                if owner.ready.get() { owner.shutdown.notify_one(); run.await } else { Ok(HostExit::Stopped) }
            },
            result = &mut run => result,
        }
    }).await
}
pub(crate) fn prepare_stop_pointer(
    home: &std::path::Path,
    managed: bool,
    controlled: bool,
) -> Result<()> {
    if !controlled && let Err(cause) = recovery_index::stop_pointer(home, !managed) {
        crate::fault_events::record_and_log(
            "stopPointerUnresolved",
            "host.startup",
            "stop",
            "stop.json",
            false,
        );
        if managed {
            return Err(cause);
        }
    }
    Ok(())
}

#[cfg(test)]
tokio::task_local! {
    static PUBLISHED: tokio::sync::mpsc::UnboundedSender<Rc<Host>>;
    static INVALID_BOT_HTTP: bool;
    pub(crate) static BEFORE_CUTOVER: Rc<Notify>;
}

async fn run_local_mode_inner(
    options: RunOptions,
    managed: bool,
    wait_for_lock: bool,
    desktop: Option<&DesktopOwner>,
) -> Result<HostExit> {
    let home = storage::prepare_host_home(&options.home)?;
    // 安装结构化脱敏 panic hook，仅落盘产品相对位置与帧，绝不记录 panic payload 原文。
    crate::diagnostics::install_panic_hook(home.clone(), "host");
    // 托管与非托管启动均在入口核验并轮转日志（拒绝符号链接），防止 launchd / 长期运行无界增长。
    let active_log_path = home.join(if managed {
        "host-service.log"
    } else {
        "host.log"
    });
    let _ = storage::rotate_attached_stdio_log(&active_log_path, 2 * 1024 * 1024, 3);
    let (lock, transition) = match updates::handoff::inherit(&home, managed)? {
        Some((lock, transition)) => (lock, Some(transition)),
        None => {
            let Some(lock) = crate::service_run::acquire_host_lock(&home, wait_for_lock).await?
            else {
                return Ok(HostExit::AlreadyRunning);
            };
            (lock, None)
        }
    };
    let recovered = crate::host_db::activate(&home, &lock)?;
    lifecycle_v2::check_home(&home, &lock).context("inventoryUnverifiable")?;
    let lock = Arc::new(lock);
    let directory = home.join("host");
    storage::private_dir(&directory)?;
    let mut discovery_guard = crate::publication::Publication::new(&home, &lock)?;
    discovery_guard.prepare_cutover().await?;
    let mut healed_this_boot = lifecycle_v2::recovery::starting(&home)?;
    #[cfg(test)]
    if BEFORE_CUTOVER
        .try_with(|entered| entered.notify_one())
        .is_ok()
    {
        std::future::pending::<()>().await;
    }
    healed_this_boot.schedules = recovered;
    let degraded = crate::host_db::check_domains(&directory)?;
    let quarantined = crate::workbench_cutover::quarantined(&home)?;
    let controlled = transition.is_some();
    if !controlled {
        crate::staged_runtime::activate(&home, managed, &lock)?;
    }
    // 托管重启不能代替用户确认停机。损坏的指针可能仍对应未确认的已完成操作。

    let Some(delay) = crate::service_run::ServiceRun::prepare(
        &home,
        managed,
        &discovery_guard,
        controlled,
        (!wait_for_lock && desktop.is_none()).then_some(lock.as_ref()),
    )?
    else {
        return Ok(HostExit::Stopped);
    };
    tokio::time::sleep(delay).await;
    discovery_guard.check()?;
    storage::private_dir(&directory.join("launch"))?;
    let host_id = storage::read_optional::<String>(&directory.join("identity.json"))?
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    discovery_guard.write("identity.json", &host_id)?;
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let (listener, socket) = discovery_guard.bind().await?;
    #[cfg(test)]
    let executable_version = std::env::var("AREAL_TEST_PINNED_OLD_VERSION")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into());
    #[cfg(not(test))]
    let executable_version = env!("CARGO_PKG_VERSION").into();
    let identity = HostIdentity {
        version: VERSION,
        host_id,
        generation: desktop
            .map_or_else(uuid::Uuid::new_v4, |owner| owner.generation)
            .to_string(),
        socket_path: socket.clone(),
        auth_file: directory.join("auth.json"),
        pid: std::process::id(),
        executable_version,
        executable_digest: Some(storage::file_digest(&std::env::current_exe()?)?),
    };
    discovery_guard.write("auth.json", &token)?;
    let mut slots = BTreeMap::new();
    for path in crate::records::list(&directory.join("projects"))? {
        let registration: ProjectRegistration = match crate::records::read(&path) {
            Ok(registration) => registration,
            Err(_) => {
                // 单项目注册文件损坏时仅隔离该项目，允许其余健康项目正常上线；stderr 只落固定码与脱敏摘要。
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "projectRegistrationCorrupt",
                    "host.startup",
                    "project",
                    name,
                    true,
                );
                continue;
            }
        };
        if quarantined.contains(&registration.project_id) {
            continue;
        }
        slots.insert(
            registration.project_id.clone(),
            Slot::imported(registration),
        );
    }
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&home)?;
    #[cfg(test)]
    if tests::SETUP_VAULT
        .try_with(|root| root == &home)
        .unwrap_or(false)
    {
        registry.vault = crate::vault::Vault::isolated_files(&home);
    }
    registry.vault.hold_owner(lock.clone(), &identity, &token);
    if registry.recover_setups().is_err() {
        crate::fault_events::record_and_log(
            "providerSetupUnknown",
            "host.startup",
            "provider",
            "setup",
            true,
        );
    }
    let importing = !areal_local_service::inventory::tracked(&home)?;
    // 首次导入时把旧版仅保存在指针中的子目标合并到原操作，之后只查原操作。
    if importing
        && let Ok(Some(snapshot)) = storage::read_optional::<Value>(&directory.join("stop.json"))
        && valid_stop_pointer(&snapshot)
        && let Some(id) = snapshot["requestId"].as_str()
    {
        let path = wire::operation_path(&home, id);
        if let Ok(mut record) = crate::records::read::<Operation>(&path)
            && record.receipt["method"] == "host.stop"
            && !record.receipt["projects"].is_array()
        {
            record.receipt = crate::restore_host_stop(record.receipt, Some(snapshot));
            crate::records::write(&path, &record)?;
        }
    }
    lifecycle_v2::bootstrap(&home, &slots).context("inventoryUnverifiable")?;
    let journal = crate::journal::Journal::open(home.clone(), lock.clone()).await?;
    let remote = crate::remote_state::RemoteState::new(&home);
    let stop: Option<Value> = if !importing || desktop.is_some() {
        // 桌面端显式启动的新一代强绑定 Host 已取得 host.lock，不继承上一代遗留的未结算 stop.json；
        // 各项目写入排他由各自 start.lock / service.lock / owner.lock 与 Runtime 租约独立守卫，
        // 历史停止回执仍保留在 host/operations/ 中供诊断查询。
        None
    } else {
        match storage::read_optional::<Value>(&directory.join("stop.json")) {
            Ok(None) => None,
            Ok(Some(stop)) if valid_stop_pointer(&stop) => {
                Some(stop).filter(|v| !completed_stop(v) && !settled_refusal(v))
            }
            _ => {
                // host/stop.json 损坏时保留未知停止占位以阻断新停止准入，同时允许 Host 启动服务健康项目。
                crate::fault_events::record_and_log(
                    "stopPointerCorrupt",
                    "host.startup",
                    "stop",
                    "stop.json",
                    true,
                );
                Some(json!({
                    "version": VERSION,
                    "requestId": "corrupt-stop-pointer",
                    "state": "admissionUnknown"
                }))
            }
        }
    };
    let (changes, _) = watch::channel(0);
    let host = Rc::new(Host {
        schedules: schedules::Schedules::after_cutover(&home)?,
        bots: bots::Bots::load(&home)?,
        home,
        bin: options.bin_dir.canonicalize()?,
        identity,
        token,
        slots: RefCell::new(slots),
        stop: RefCell::new(stop),
        recovery: recovery_index::Recovery::new(&lock),
        host_stop_gate: Mutex::new(()),
        stop_admission: StopAdmission {
            #[cfg(test)]
            reconnect_grace: Some(Duration::from_millis(100)),
            inventory_required: true,
            managed,
            app_run_id: desktop.map(|d| d.app_run_id.to_string()),
            ..Default::default()
        },
        clients: Default::default(),
        changes,
        exit: Notify::new(),
        registry: registry.into(),
        journal,
        remote,
        gateway: gateway_owner::Gateway::default(),
        subscriptions: subscriptions::Subscriptions::default(),
        power: power::Power::default(),
        read_models: Default::default(),
        loopback: loopback::Loopback::default(),
    });
    host.browsers().init(&host);
    let interrupted_stop = host
        .stop
        .borrow()
        .as_ref()
        .and_then(|receipt| receipt["requestId"].as_str())
        .filter(|id| *id != "corrupt-stop-pointer")
        .map(str::to_owned);
    if let Some(request_id) = interrupted_stop {
        match host.receipt(&request_id) {
            Ok(Some(record)) if record.receipt["preparationPending"] == true => {
                // 新进程已持有 Host 锁；仅结算原准备中断，不重放停止或放行已派发的 UNKNOWN。
                host.reconcile(&request_id).await?;
            }
            Ok(Some(record)) => {
                // 本代已独占 host.lock。只有原操作与旧代指针一致时才能解除全局准入限制。
                let stale = host.stop.borrow().as_ref().is_some_and(|stop| {
                    host.previous_generation_stop(stop)
                        && record.receipt["requestId"] == request_id
                        && record.receipt["generation"] == stop["generation"]
                        && record.receipt["strategy"] == stop["strategy"]
                        && host.previous_generation_stop(&record.receipt)
                });
                if stale {
                    // receipt 可能从指针恢复了原操作缺少的目标。先持久化，再解除引用。
                    host.write_operation(&request_id, &record)?;
                    areal_local_service::inventory::change(
                        &host.home,
                        |v| {
                            v.set_stop(&Value::Null);
                            Ok(())
                        },
                        || Ok(std::fs::remove_file(directory.join("stop.json"))?),
                    )?;
                    host.stop.borrow_mut().take();
                    // 此后仅结算历史目标，不重放停止，也不写回当前代的指针。
                    if host.reconcile(&request_id).await.is_err() {
                        crate::fault_events::record_and_log(
                            "stopReconciliationFailed",
                            "host.startup",
                            "operation",
                            &request_id,
                            false,
                        );
                    }
                }
            }
            Ok(None) | Err(_) => {
                // 原操作缺失或损坏时保留唯一的停止证据，阻断新停止，但不拖垮 Host 启动。
                crate::fault_events::record_and_log(
                    "operationReceiptCorrupt",
                    "host.startup",
                    "operation",
                    &request_id,
                    true,
                );
            }
        }
    }
    host.stop_admission.degraded.borrow_mut().extend(degraded);
    let registrations = host.registrations();
    for r in &registrations {
        areal_engine::bind_task_host(&r.data_dir, &host.home);
    }
    healed_this_boot.schedules |= host.schedules.store().is_err();
    host.import_schedules(&registrations)?;
    host.isolate_deleted()?;
    plugins::import(&host, &registrations);
    // 先恢复待生效的调度意图和中断的启动；24h 过期回执裁剪推迟到 settle_update_start() 之后并受跨目录引用集保护。
    let startup_operations = match crate::records::list(&directory.join("operations")) {
        Ok(paths) => paths,
        Err(_) => {
            crate::fault_events::record_and_log(
                "operationsDirUnreadable",
                "host.startup",
                "operation",
                "operations",
                true,
            );
            Vec::new()
        }
    };
    for path in startup_operations {
        let record: Operation = match crate::records::read(&path) {
            Ok(record) => record,
            Err(_) => {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "operationReceiptCorrupt",
                    "host.startup",
                    "operation",
                    name,
                    true,
                );
                continue;
            }
        };
        if host.schedules.store().is_err()
            && (record.evidence["schedulingIntentPending"] == true
                || record.evidence["origin"] == "schedule")
        {
            continue;
        }
        if record.evidence["schedulingIntentPending"] == true {
            host.apply_scheduling_intent(
                record.receipt["requestId"]
                    .as_str()
                    .context("missing scheduling request identity")?,
            )?;
        }
        if record.receipt["method"] == "project.ensure"
            && !record.settled()
            && let Some(id) = record.receipt["requestId"].as_str()
            && wire::operation_path(&host.home, id) == path
            && host.reconcile(id).await.is_err()
        {
            crate::fault_events::record_and_log(
                "activationRecoveryUnavailable",
                "host.startup",
                "operation",
                id,
                true,
            );
        }
    }
    host.subscriptions.restoring.set(true);
    let restoring_subscriptions = host.restore_subscriptions();
    tokio::pin!(restoring_subscriptions);
    let mut restoring = true;
    lifecycle_v2::isolate_endpoint(&host)?;
    let mut loopback = loopback::bind(
        host.clone(),
        std::env::var_os("AREAL_HOST_WEBSOCKET").is_none_or(|value| value != "0")
            && lifecycle_v2::browser_available(&host),
    )
    .await?;
    if let Some(owner) = desktop {
        owner.lifetime.check_open()?;
        owner.ready.set(true);
    }
    // 本代发布服务的时刻是所有项目共享的离线边界，包含启动时的导入和回执恢复耗时。
    host.schedules.recovered_at.set(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_secs()
            .try_into()?,
    );
    discovery_guard.authenticate(&crate::auth_binding::Binding::new(
        &host.identity,
        &lock,
        &host.token,
    )?)?;
    host.stop_admission.published.set(true);
    host.settle_update_start(transition.as_ref())?;
    if controlled {
        ensure!(
            !areal_local_service::inventory::load(&host.home)?.latched(),
            "upgrade handoff not consumed"
        );
    }
    lifecycle_v2::recovery::healthy(&host.home, &healed_this_boot)?;
    host.refresh_update_stop_reservation();
    let active_stop_id = host
        .stop
        .borrow()
        .as_ref()
        .and_then(|receipt| receipt["requestId"].as_str())
        .map(str::to_owned);
    prune_expired_operations(&host.home, active_stop_id.as_deref())?;
    if host
        .rebuild_recovery()
        .and_then(|()| host.check_foreign_stops())
        .is_err()
    {
        crate::fault_events::record_and_log(
            "operationReceiptCorrupt",
            "host.startup",
            "operation",
            "operations",
            true,
        );
    }
    #[cfg(test)]
    let _ = PUBLISHED.try_with(|tx| tx.send(host.clone()));
    worktree_catalog::lifecycle::recover(&host).await?;
    swarm::start(&host);
    #[cfg(test)]
    if std::env::var_os("AREAL_TEST_PAUSE_DEFERRED_RECOVERY").is_some() {
        host.gateway.disable_deferred.set(true);
    }
    host.resume_deferred(None);
    let scheduler = schedules::run(host.clone());
    let connections = schedule_connection::run(host.clone());
    let gateway = gateway_owner::run(host.clone());
    let subscriptions = host.run_subscriptions();
    let power = power::run(host.clone());
    // 生命周期巡检持有停止操作 future；堆上固定，避免把完整清理状态机叠进 Host 主循环栈。
    let idle = Box::pin(idle::run(host.clone()));
    let release = Box::pin(idle::release_unused(host.clone()));
    let read_models = Box::pin(shell_subscription::run(host.clone()));

    tokio::pin!(scheduler, connections, gateway);
    tokio::pin!(subscriptions, power, idle, release, read_models);
    let mut last_accept_error: Option<std::time::Instant> = None;
    let mut log_rotation_tick = tokio::time::interval(Duration::from_secs(60));
    log_rotation_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let owner_closed = async {
        match desktop {
            Some(owner) => owner.shutdown.notified().await,
            None => std::future::pending().await,
        }
    };
    tokio::pin!(owner_closed);
    let mut owner_cleanup = Ok(());
    loop {
        tokio::select! {
            _=host.exit.notified()=>break,
            _=&mut owner_closed => {
                owner_cleanup = tokio::time::timeout(Duration::from_secs(30), Box::pin(host.stop_after_owner_exit())).await.context("desktop owner cleanup timed out").and_then(|result| result);
                break;
            },
            _=log_rotation_tick.tick()=> {
                let log_path = active_log_path.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = storage::rotate_attached_stdio_log(&log_path, 2 * 1024 * 1024, 3);
                });
            },
            result=&mut restoring_subscriptions, if restoring=> {
                restoring = false;
                match result {
                    Ok(()) => host.subscriptions.restoring.set(false),
                    Err(_) => {
                        // 订阅恢复失败时保持 restoring=true 阻断订阅写入，但不拖垮 Host 与其他健康项目。
                        crate::fault_events::record_and_log(
                            "subscriptionRestoreFailed",
                            "host.subscriptions",
                            "subscription",
                            "restore",
                            true,
                        );
                    }
                }
            },
            result=loopback.run()=>{result?;unreachable!("loopback listener lives with Host")},
            _=&mut scheduler=>unreachable!("scheduler lifetime is the Host lifetime"),
            _=&mut connections=>unreachable!("schedule connections live with the Host"),
            _=&mut gateway=>unreachable!("Gateway lives with the Host"),
            _=&mut subscriptions=>unreachable!("subscription owners live with the Host"),
            _=&mut power=>unreachable!("power protection lives with the Host"),
            _=&mut idle=>unreachable!("idle collection lives with the Host"),
            _=&mut release=>unreachable!("release policy lives with the Host"),
            _=&mut read_models=>unreachable!("read projections live with the Host"),
            connection=listener.accept()=> match connection {
                Ok((stream,_))=> {
                    let host=host.clone();
                    tokio::task::spawn_local(async move {let _=connection_loop(host,stream).await;});
                }
                Err(_)=> {
                    if last_accept_error.is_none_or(|t| t.elapsed() >= Duration::from_secs(5)) {
                        last_accept_error = Some(std::time::Instant::now());
                        crate::fault_events::record_and_log(
                            "listenerAcceptError",
                            "host.control",
                            "listener",
                            "control.sock",
                            false,
                        );
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    }
    host.stop_admission.exiting.set(true);
    discovery_guard.disarm();
    drop(loopback);
    host.gateway.workbench.cloud.sessions.close_all(&host);
    host.gateway.workbench.stop().await;
    host.close_subscriptions().await;
    host.power.close().await;
    // 启动失败的浏览器也必须等到原进程退出。已回收但没有 CLEAN 的代次不阻断 Host 自身的收尾。
    if host.browsers().stop_provider().is_err() {
        crate::fault_events::record_and_log(
            "browserProviderLost",
            "host.shutdown",
            "browser",
            "provider",
            true,
        );
    }
    // 系统凭据调用可能仍在等待用户；不能先释放 Host 锁而允许第二写者启动。
    host.registry.vault.close().await;
    host.journal.close().await;

    discovery_guard.cleanup()?;
    host.stop_admission.published.set(false);
    owner_cleanup?;
    crate::service_run::ServiceRun::finish(
        &discovery_guard,
        &host.home,
        &host.identity.host_id,
        &host.identity.generation,
    )?;
    host.record_clean_stop_exit()?;
    if desktop.is_none() {
        host.exec_update(managed)?;
    }
    host.stop_admission.fences.borrow_mut().clear();
    drop(lock);
    Ok(HostExit::Stopped)
}

/// 跨目录引用保护的过期回执清理：必须在 `settle_update_start()` 之后调用，
/// 且在发现上游指针或跨目录未决事务不可读时保守跳过对应目录裁剪，绝不误删仍在引用中的已结算回执。
pub(super) fn prune_expired_operations(
    home: &std::path::Path,
    active_stop_id: Option<&str>,
) -> Result<()> {
    let host_dir = home.join("host");
    let update_refs = updates::protected_update_operation_ids(home);
    let mut protected_host_ops = update_refs.ids;
    let mut host_ops_refs_complete = update_refs.complete;
    match crate::lifecycle::protected_operations(home) {
        Ok(ids) => protected_host_ops.extend(ids),
        Err(_) => host_ops_refs_complete = false,
    }
    if let Some(id) = active_stop_id {
        if id == "corrupt-stop-pointer" {
            host_ops_refs_complete = false;
        } else {
            protected_host_ops.insert(id.to_owned());
        }
    }
    let stop_pointer = host_dir.join("stop.json");
    if areal_local_service::inventory::tracked(home)? {
        if let Some(id) = areal_local_service::inventory::load(home)?.completed_stop() {
            protected_host_ops.insert(id.to_owned());
        }
    } else if stop_pointer.exists() {
        match storage::read_optional::<Value>(&stop_pointer) {
            Ok(Some(stop_val)) if stop_val.is_object() => {
                if let Some(id) = stop_val["requestId"].as_str() {
                    protected_host_ops.insert(id.to_owned());
                } else {
                    host_ops_refs_complete = false;
                }
            }
            Ok(None) => {}
            _ => {
                host_ops_refs_complete = false;
                crate::fault_events::record_and_log(
                    "stopPointerCorrupt",
                    "host.gc",
                    "stop",
                    "stop.json",
                    true,
                );
            }
        }
    }

    let (mut protected_vault_ops, mut vault_refs_complete) =
        crate::vault::Vault::protected_slot_operation_ids(home)?;
    let sub_ops_dir = host_dir.join("subscription-operations");
    if sub_ops_dir.exists() {
        match storage::json_records(&sub_ops_dir, false) {
            Err(_) => {
                // 目录损坏（如路径误成普通文件或不可枚举）时暂停依赖该引用集的 GC，不阻断 Host 启动。
                vault_refs_complete = false;
                crate::fault_events::record_and_log(
                    "subscriptionOpsDirUnreadable",
                    "host.gc",
                    "subscriptionOperation",
                    "subscription-operations",
                    true,
                );
            }
            Ok(records) => {
                for path in records {
                    let record: Value = match storage::read::<Value>(&path) {
                        Ok(record)
                            if record.is_object()
                                && record["receipt"].is_object()
                                && matches!(
                                    record["receipt"]["state"].as_str(),
                                    Some("acceptedPending" | "completed" | "blocked")
                                )
                                && record["receipt"]["requestId"].is_string() =>
                        {
                            record
                        }
                        _ => {
                            // 上游未决订阅回执不可读或结构不完整时无法穷举其引用的 Vault 回执 ID，保守暂停 vault-operations 裁剪。
                            vault_refs_complete = false;
                            let name = path
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("unknown");
                            crate::fault_events::record_and_log(
                                "subscriptionOperationCorrupt",
                                "host.gc",
                                "subscriptionOperation",
                                name,
                                true,
                            );
                            continue;
                        }
                    };
                    let pending_or_unknown = record["receipt"]["state"] == "acceptedPending"
                        || record["receipt"]["error"]["code"] == "outcomeUnknown";
                    if pending_or_unknown {
                        let is_handoff = record["receipt"]["method"] == "subscription.handoff";
                        if is_handoff && !record["context"].is_object() {
                            vault_refs_complete = false;
                        }
                        if let Some(id) = record["context"]["transportRequestId"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                        {
                            protected_vault_ops.insert(id.to_owned());
                        } else if is_handoff {
                            // 未决 handoff 缺少 transportRequestId，保守暂停 vault-operations 裁剪。
                            vault_refs_complete = false;
                        }
                        if let Some(id) = record["context"]["portRequestId"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                        {
                            protected_vault_ops.insert(id.to_owned());
                        } else if is_handoff {
                            // 未决 handoff 同样依赖 portRequestId 证明第二次 revision 变更，缺失时必须暂停裁剪。
                            vault_refs_complete = false;
                        }
                        if let Some(id) = record["receipt"]["requestId"].as_str() {
                            protected_host_ops.insert(id.to_owned());
                        }
                    }
                }
            }
        }
    }

    if host_ops_refs_complete {
        match crate::records::list(&host_dir.join("operations")) {
            Err(_) => {
                crate::fault_events::record_and_log(
                    "operationsDirUnreadable",
                    "host.gc",
                    "operation",
                    "operations",
                    true,
                );
            }
            Ok(records) => {
                for path in records {
                    let record: Operation = match crate::records::read(&path) {
                        Ok(record) => record,
                        Err(_) => continue,
                    };
                    if record.evidence["schedulingIntentPending"] == true {
                        continue;
                    }
                    let stem = path.file_stem().and_then(|s| s.to_str());
                    let request_id = record.receipt["requestId"].as_str();
                    if request_id.is_some_and(|id| protected_host_ops.contains(id))
                        || stem.is_some_and(|id| protected_host_ops.contains(id))
                    {
                        continue;
                    }
                    if record.settled() {
                        crate::records::purge(&path)?;
                    }
                }
            }
        }
    }

    let vault_ops_dir = host_dir.join("vault-operations");
    if vault_refs_complete && vault_ops_dir.exists() {
        match storage::json_records(&vault_ops_dir, false) {
            Err(_) => {
                crate::fault_events::record_and_log(
                    "vaultOperationsDirUnreadable",
                    "host.gc",
                    "vaultOperation",
                    "vault-operations",
                    true,
                );
            }
            Ok(records) => {
                for path in records {
                    let receipt: Value = match storage::read::<Value>(&path) {
                        Ok(receipt) if receipt.is_object() => receipt,
                        _ => {
                            // 损坏的回执原件绝不删除，以免掩盖原写入状态。
                            let name = path
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("unknown");
                            crate::fault_events::record_and_log(
                                "vaultOperationCorrupt",
                                "host.gc",
                                "vaultOperation",
                                name,
                                true,
                            );
                            continue;
                        }
                    };
                    let settled = matches!(
                        receipt["state"].as_str(),
                        Some("completed" | "blocked" | "failed")
                    );
                    let stem = path.file_stem().and_then(|s| s.to_str());
                    let request_id = receipt["requestId"].as_str();
                    if !settled
                        || request_id.is_some_and(|id| protected_vault_ops.contains(id))
                        || stem.is_some_and(|id| protected_vault_ops.contains(id))
                    {
                        continue;
                    }
                    if storage::past_retention(&path)? {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
    }

    Ok(())
}

const NATIVE_METHODS: &[&str] = &[
    "web.ticket",
    "providers.revealKey",
    "lifecycle.read",
    "host.shellSettings.read",
    "host.sessionEnv.replace",
    "host.sessionEnv.names",
    "terminals.settle",
    "web.nativeRevoke",
    "web.mintSurfaceBootstrap",
    "web.redeemSurfaceBootstrap",
    "web.revokeSurfaceBootstrap",
    "providers.read",
    "providers.command",
    "feedback.read",
    "feedback.command",
    "library.command",
    "manage.read",
    "manage.command",
    "trajectory.read",
    "trajectory.command",
    "cloud.settings",
    "cloud.session",
    "remote.control",
    "workbench.utility",
    "projectless.summary",
    "analytics.read",
    "plugins.read",
    "plugins.command",
    "side.start",
    "side.send",
    "side.create",
    "side.close",
    "side.recover",
    "side.openOwned",
    "side.closeOwned",
    "side.list",
    "side.context",
    "resources.command",
    "resources.status",
    "resources.prepareCreator",
    "projectless.command",
    "worktree.project.add",
    "plugins.importArchive",
    "workspace.resolve",
    "workspace.command",
    "native.receipt",
];
const MAX_CONCURRENT_LOCAL_REQUESTS: usize = 64;

fn is_concurrent_local_method(method: &str) -> bool {
    matches!(
        method,
        "host.status"
            | "tasks.read"
            | "tasks.command"
            | "worktree.read"
            | "worktree.command"
            | "remote.gateway.state"
    )
}

async fn write_local_frame(
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
    value: &Value,
    limit: usize,
) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    ensure!(bytes.len() <= limit, "frame exceeds negotiated limit");
    writer.write_all(&bytes).await?;
    Ok(())
}

fn authorize_uid(uid: u32) -> Result<()> {
    ensure!(uid == unsafe { libc::geteuid() }, "unauthorized peer");
    Ok(())
}

/// Local-only upgrade following peer UID, Host token and version checks. The
/// connection guard remains live until either end of this project stream closes.
async fn project_stream(
    host: &Host,
    mut reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    mut writer: tokio::net::unix::OwnedWriteHalf,
) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
    enum Target {
        Registered {
            project_id: String,
            identity: areal_protocol::service::Identity,
        },
        Ephemeral {
            ephemeral: bool,
        },
    }
    let value = tokio::time::timeout(Duration::from_secs(10), wire::read(&mut reader))
        .await??
        .context("project stream request required")?;
    let request: wire::Request = serde_json::from_value(value)?;
    ensure!(
        request.version == VERSION && !request.id.is_empty() && request.method == "project.stream",
        "invalid project stream request"
    );
    let target: Target = serde_json::from_value(request.params)?;
    let (service, temporary) = match target {
        Target::Registered {
            project_id,
            identity,
        } => {
            let service = async {
                ensure!(
                    host.slots.borrow().contains_key(&project_id),
                    "unknown project"
                );
                let project = host.project_status(&project_id).await;
                let service = project.service.context("missing project service")?;
                ensure!(
                    project.state == "ready" && service.identity == identity,
                    "project service changed"
                );
                anyhow::Ok(service)
            };
            (
                tokio::time::timeout(Duration::from_secs(10), service).await?,
                None,
            )
        }
        Target::Ephemeral { ephemeral } => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Launch {
                inputs: LaunchInputs,
                credentials: BTreeMap<String, String>,
            }
            ensure!(ephemeral, "invalid stream target");
            host.admission()?;
            let root = tempfile::Builder::new()
                .prefix("stream-")
                .tempdir_in(&host.home)?;
            wire::write(&mut writer, &json!({"stagingDir":root.path()})).await?;
            let Some(value) =
                tokio::time::timeout(Duration::from_secs(10), wire::read(&mut reader)).await??
            else {
                return Ok(());
            };
            let launch: Launch = serde_json::from_value(value)?;
            let (writer, lifetime) = OwnerLifetime::pair()?;
            let service = host
                .ephemeral_service(launch.inputs, launch.credentials, root.path(), &lifetime)
                .await;
            (service, Some((root, writer)))
        }
    };
    let result = relay_project_stream(host, service, reader, writer, request.id).await;
    if let Some((root, writer)) = temporary {
        // Owner EOF also covers SIGKILL and a client that vanished during startup.
        drop(writer);
        let data = root.path().join("state");
        while !matches!(storage::project_locks(&data)?, storage::ProjectLocks::Free) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        root.close()?;
    }
    result
}

async fn relay_project_stream(
    host: &Host,
    service: Result<Service>,
    reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    mut writer: tokio::net::unix::OwnedWriteHalf,
    id: String,
) -> Result<()> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{
        WebSocketStream,
        tungstenite::{
            Message,
            protocol::{Role, WebSocketConfig},
        },
    };
    let session = service.and_then(|service| {
        ensure!(
            service.owner.as_ref() == Some(&host.owner()),
            "project service changed"
        );
        Ok(areal_local_service::engine(&service)?.session(None))
    });
    let Ok(mut core) = session else {
        return wire::write(&mut writer, &json!({"version":VERSION, "id":id,
            "error":{"code":"projectUnavailable","message":"Project service unavailable or generation changed; original result is UNKNOWN"}})).await;
    };
    wire::write(
        &mut writer,
        &json!({"version":VERSION, "id":id, "result":{}}),
    )
    .await?;
    // The authenticated UDS upgrade already negotiated the framing. Keep the
    // buffered reader, including any first frame pipelined after the upgrade.
    let config = WebSocketConfig::default()
        .max_message_size(Some(areal_protocol::MAX_FRAME_BYTES))
        .max_frame_size(Some(areal_protocol::MAX_FRAME_BYTES));
    let mut client = WebSocketStream::from_raw_socket(
        tokio::io::join(reader, writer),
        Role::Server,
        Some(config),
    )
    .await;
    let requests = core.requests.clone();
    loop {
        tokio::select! {
            incoming=async {
                let permit = requests.reserve().await.context("project command channel unavailable")?;
                Ok::<_,anyhow::Error>((permit, client.next().await.transpose()?))
            }=>{
                let (permit, frame) = incoming?;
                match frame {
                Some(Message::Text(text))=>permit.send(serde_json::from_str(&text)?),
                Some(Message::Close(_))|None=>break,
                Some(Message::Ping(_))=>client.flush().await?,
                _=>{}
                }
            },
            frame=core.recv()=>match frame{
                Some(value)=>client.send(Message::Text(serde_json::to_string(&value)?.into())).await?,
                None=>break,
            }
        }
    }
    Ok(())
}

async fn connection_loop(host: Rc<Host>, stream: UnixStream) -> Result<()> {
    let credentials = stream.peer_cred()?;
    authorize_uid(credentials.uid())?;

    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let value = tokio::time::timeout(Duration::from_secs(10), wire::read(&mut reader))
        .await??
        .context("hello required")?;
    let request: wire::Request = serde_json::from_value(value)?;
    ensure!(
        request.version == VERSION && !request.id.is_empty() && request.method == "hello",
        "hello required"
    );
    let hello: Hello = serde_json::from_value(request.params)?;
    ensure!(hello.auth_token == host.token, "unauthorized");
    let v2 = hello.capabilities.iter().any(|v| v == "nativeDesktopV2");
    let parent = uuid::Uuid::new_v4().to_string();
    let nsh = hello.capabilities.iter().any(|v| v == "nativeNshDesktopV1");
    let native = hello.capabilities.iter().any(|v| v == "browserNativeV1");
    let (native_tx, mut native_rx) = tokio::sync::mpsc::channel::<Value>(8);
    let lifecycle = hello.capabilities.iter().any(|v| v == "lifecycleV2");
    let stop_blockers = hello.capabilities.iter().any(|v| v == "stopBlockersV1");
    let diagnostics = stop_blockers && hello.capabilities.iter().any(|v| v == "stopDiagnosticsV1");
    let runtime = hello.capabilities.iter().any(|v| v == "browserRuntimeV1");
    let browser_enabled =
        host.browsers().enabled() && hello.capabilities.iter().any(|v| v == "browserServiceV1");
    let methods = gateway_owner::LocalSession::browser_methods(
        |name| hello.capabilities.iter().any(|v| v == name),
        true,
        true,
    );
    let mut response = if hello.protocol_versions.contains(&VERSION) {
        json!({"version":VERSION,"id":request.id,"result":local_hello(&host.identity,host.stop_admission.app_run_id.clone(),&hello.capabilities,crate::staged_runtime::digest())})
    } else {
        json!({"version":VERSION,"id":request.id,"error":{"code":"versionMismatch","message":"Host requires protocol version 1"}})
    };
    let swarm_v1 = host
        .gateway
        .negotiate_swarm(hello.capabilities.iter().any(|v| v == "swarmV1"));
    if swarm_v1 && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("swarmV1"));
    }
    if v2 && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.extend([
            json!("nativeDesktopV2"),
            json!("localDesktop"),
            json!("surfaceV2"),
        ]);
        response["result"]["ownerNonce"] = json!(parent);
    }
    if nsh && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("nativeNshDesktopV1"));
    }
    if let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("schedulesV2"));
        if lifecycle {
            caps.push(json!("lifecycleV2"));
        }
    }
    if native && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("browserNativeV1"));
    }
    if stop_blockers && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("stopBlockersV1"));
        if diagnostics {
            caps.push(json!("stopDiagnosticsV1"));
        }
    }
    if runtime && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("browserRuntimeV1"));
    }
    if browser_enabled && let Some(caps) = response["result"]["capabilities"].as_array_mut() {
        caps.push(json!("browserServiceV1"));
        caps.extend(
            gateway_owner::LocalSession::browser_groups(&methods)
                .into_iter()
                .map(Value::from),
        );
        if hello
            .capabilities
            .iter()
            .any(|v| gateway_owner::LocalSession::browser_extension(v))
        {
            response["result"]["browserMethods"] = json!(methods);
        }
    }
    wire::write(&mut writer, &response).await?;
    if !hello.protocol_versions.contains(&VERSION) {
        return Ok(());
    }
    let frame_limit = if v2 {
        DESKTOP_CORE_MAX_FRAME
    } else {
        wire::MAX_FRAME
    };
    let connection = ConnectionGuard {
        host: host.clone(),
        id: parent,
    };
    if v2 {
        host.gateway.workbench.desktop.connect(&connection.id);
    }
    let mut shell_events: Option<tokio::sync::broadcast::Receiver<Value>> = None;
    host.connect_client(
        connection.id.clone(),
        credentials.pid().and_then(|pid| u32::try_from(pid).ok()),
    );
    if hello.capabilities.iter().any(|v| v == "projectStreamV1") {
        return Box::pin(project_stream(&host, reader, writer)).await;
    }
    let browser = browser_enabled.then(|| host.browsers().connect(&connection.id, false, methods));
    let mut browser_tick = tokio::time::interval(Duration::from_millis(100));
    browser_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut subscription: Option<(String, u64)> = None;
    let mut changes = host.changes.subscribe();
    let mut tick = tokio::time::interval(Duration::from_secs(3));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut previous = Value::Null;
    let swarm_feed = swarm::Feed::default();
    let mut gateway_subscription: Option<(String, String, u64, Value)> = None;
    let mut frame_bytes = Vec::new();
    let (local_results, mut local_responses) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let mut local_in_flight = 0usize;
    loop {
        // 仅在宿主变更通知或周期对账触发时刷新订阅，避免每条流式事件与常规请求都全量探测所有项目。
        let mut refresh_subscription = false;
        tokio::select! {
            event=async {shell_events.as_mut().unwrap().recv().await},if shell_events.is_some()=>{
                let value=match event{
                    Ok(event)=>event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>{
                        let source=native_desktop::source(&host)?;
                        let (mut snapshot,rx)=host.gateway.workbench.desktop.subscribe(&host,&source)?;
                        shell_events=Some(rx);
                        snapshot["resync"]=json!(true);
                        json!({"version":1,"method":"host.shellSettings.changed","params":snapshot})
                    }
                    Err(_)=>return Ok(()),
                };
                write_local_frame(&mut writer,&value,frame_limit).await?;
                if native_desktop::delivered(&host.home, &value).is_err() {
                    eprintln!("unable to persist recovery notice delivery");
                }
            }
            mut event=swarm_feed.next(), if swarm_v1 => {
                event["version"]=json!(VERSION);
                write_local_frame(&mut writer,&event,frame_limit).await?;
            }
            Some(event)=native_rx.recv(), if native => {
                if host.browsers().router.current_exec(&connection.id,&event) {
                    wire::write(&mut writer,&event).await?;
                }
            }
            _=browser_tick.tick(),if browser.as_ref().is_some_and(|client| !client.subscriptions.borrow().is_empty())=>{
                let events=browser.as_ref().unwrap().subscriptions.borrow_mut().poll(&host)?;
                for event in events{write_local_frame(&mut writer,&json!({"version":1,"method":event["event"],"params":event}),frame_limit).await?;}
            }
            response=local_responses.recv(), if local_in_flight > 0 => {
                local_in_flight -= 1;
                write_local_frame(&mut writer,&response.context("local response task ended")?,frame_limit).await?;
            },
            value=wire::read_buffered_limit(&mut reader,&mut frame_bytes,frame_limit)=> {
                let Some(value)=value? else {return Ok(());};
                let request:wire::Request=serde_json::from_value(value)?;
                // 仅此入口具有经 peer_cred 和令牌认证的控制连接身份，不能经网关转发。
                if v2 && NATIVE_METHODS.contains(&request.method.as_str()){
                    let result=if request.version==VERSION && !request.id.is_empty(){
                        let mut params=request.params;
                        match session_commands::take_side_watch(&request.method,&mut params,false) {
                            Err(e)=>Err(e),
                            Ok(_)=>Box::pin(native_desktop::request(&host,&connection.id,&request.method,params,&mut shell_events)).await,
                        }
                    }else{Err(error("invalidRequest","invalid native envelope"))};
                    let response=match result{
                        Ok(value)=>json!({"version":1,"id":request.id,"result":value}),
                        Err(e)=>{
                            let mut failure=local_command_error(&e);
                            if matches!(e.to_string().as_str(),"FORBIDDEN"|"INVALID_PARAMS"|"TARGET_CHANGED"|"RESYNC_REQUIRED"|"COMMAND_CONFLICT"|"RESOURCE_UNAVAILABLE"){failure["code"]=json!(e.to_string());}
                            json!({"version":1,"id":request.id,"error":failure})
                        }
                    };
                    write_local_frame(&mut writer,&response,frame_limit).await?;
                    continue;
                }
                if request.method == "setup.commit" || request.method == "setup.receipt" {
                    let result = async {
                        ensure!(request.version == VERSION && !request.id.is_empty()
                            && hello.capabilities.iter().any(|v| v == "providerSetupV1"),
                            error("forbidden", "providerSetupV1 negotiation required"));
                        if request.method == "setup.receipt" {
                            let query: areal_protocol::host::LocalSetupReceiptParams = serde_json::from_value(request.params)?;
                            return host.registry.setup_receipt(&query.request_id);
                        }
                        let input: areal_protocol::host::LocalSetupCommitParams = serde_json::from_value(request.params)
                            .map_err(|_| error("invalidRequest","invalid setup parameters"))?;
                        host.generation(&input.expected_generation)?;
                        host.admission()?;
                        let result = host.registry.commit_setup(input).await;
                        host.changed();
                        result
                    }.await;
                    let reply = match result {
                        Ok(value) => json!({"version":VERSION,"id":request.id,"result":value}),
                        Err(e) => json!({"version":VERSION,"id":request.id,"error":local_command_error(&e)}),
                    };
                    wire::write(&mut writer,&reply).await?;
                    continue;
                }
                if request.method=="web.nativeNshTicket" || request.method=="web.nativeNshRevoke" {
                    let result = (|| -> Result<Value> {
                        ensure!(nsh && request.version == VERSION && !request.id.is_empty(),error("forbidden","Native desktop channel required"));
                        let input:areal_protocol::host::LocalNativeNshParams=serde_json::from_value(request.params)?;
                        host.generation(&input.expected_generation)?;
                        if request.method=="web.nativeNshRevoke" {
                            host.loopback.revoke_native(&connection.id);
                            return Ok(serde_json::to_value(host.loopback.endpoint()?)?);
                        }
                        host.admission()?;
                        Ok(serde_json::to_value(host.loopback.native_ticket(&connection.id, input.expected_generation)?)?)
                    })();
                    let response=match result {
                        Ok(result)=>json!({"version":VERSION,"id":request.id,"result":result}),
                        Err(e)=>json!({"version":VERSION,"id":request.id,"error":local_command_error(&e)}),
                    };
                    wire::write(&mut writer,&response).await?;
                    continue;
                }
                if request.method=="browser.native.register" || request.method=="browser.native.focusChanged" || request.method=="browser.native.result" {
                    let result = if native && request.version==VERSION && !request.id.is_empty() && request.id.len()<=64 {
                        host.browsers().router.local(&host.identity.generation,&connection.id,&native_tx,&request)
                    } else { Err(error("forbidden","Native channel required")) };
                    let response=match result {
                        Ok(result)=>json!({"version":VERSION,"id":request.id,"result":result}),
                        Err(e)=>json!({"version":VERSION,"id":request.id,"error":local_command_error(&e)}),
                    };
                    wire::write(&mut writer,&response).await?;
                    continue;
                }
                if request.method=="browser.runtime.status" || request.method=="browser.runtime.install" || request.method=="browser.runtime.import" || request.method=="browser.runtime.cancel" || request.method=="browser.runtime.prune" {
                    let result = if runtime && request.version == VERSION && !request.id.is_empty() {
                        host.runtime_rpc(&request.method,request.params,None).await
                    } else { Err(error("forbidden","Runtime capability required")) };
                    let response=match result {
                        Ok(result)=>json!({"version":VERSION,"id":request.id,"result":result}),
                        Err(e)=>json!({"version":VERSION,"id":request.id,"error":local_command_error(&e)}),
                    };
                    write_local_frame(&mut writer,&response,frame_limit).await?;
                    continue;
                }
                if browser_enabled && request.version==VERSION && (request.method.starts_with("browser.")||request.method=="command.read"||request.method=="subscription.close"){
                    let mut local=gateway_owner::LocalSession::new(host.clone(),connection.id.clone())?;
                    let reply=Box::pin(local.unix_browser(request)).await;
                    write_local_frame(&mut writer,&reply,frame_limit).await?;
                    continue;
                }
                if request.version == VERSION
                    && !request.id.is_empty()
                    && is_concurrent_local_method(&request.method)
                {
                    // 桌面主进程复用单条 control.sock；终端长轮询或仓库审查不能队头阻塞同连接的其他请求。
                    if local_in_flight >= MAX_CONCURRENT_LOCAL_REQUESTS {
                        let response = json!({
                            "version": VERSION,
                            "id": request.id,
                            "error": {
                                "code": "CAPACITY_EXCEEDED",
                                "message": "too many concurrent requests on local connection"
                            }
                        });
                        write_local_frame(&mut writer, &response, frame_limit).await?;
                        continue;
                    }
                    local_in_flight += 1;
                    let owned = host.clone();
                    let responses = local_results.clone();
                    let request_id = request.id;
                    let method = request.method;
                    let params = request.params;
                    // 不把 ConnectionGuard 移入子任务，确保客户端断连时立即触发清理。
                    tokio::task::spawn_local(async move {
                        let result = Box::pin(owned.dispatch_concurrent_local(&method, params)).await;
                        let result = if lifecycle { result.map(|r|owned.lifecycle_response(&method,r)) } else { result };
                        let response = match result {
                            Ok(value) => json!({"version": VERSION, "id": request_id, "result": value}),
                            Err(e) => json!({"version": VERSION, "id": request_id, "error": local_command_error(&e)}),
                        };
                        let _ = responses.send(response);
                    });
                    continue;
                }
                let result=if request.version!=VERSION {Err(error("unsupportedVersion","Host requires version 1"))} else if request.id.is_empty() {Err(error("invalidRequest","id must be nonempty"))} else if request.method=="host.subscribe" {serde_json::from_value::<Empty>(request.params).map_err(anyhow::Error::from)?;let id=uuid::Uuid::new_v4().to_string();subscription=Some((id.clone(),0));let status=host.status().await;previous=serde_json::to_value(&status)?;Ok(json!({"subscriptionId":id,"generation":host.identity.generation,"sequence":0,"status":status}))} else if request.method=="remote.gateway.subscribe" {
                    #[derive(Deserialize)]
                    #[serde(rename_all="camelCase",deny_unknown_fields)]
                    struct Query { source_id:String }
                    let input:Query=serde_json::from_value(request.params)?;

                    async {
                        ensure!(gateway_subscription.as_ref().is_none_or(|(source,_,_,_)|source==&input.source_id),error("sourceNotFound","connection already subscribes to another Remote source"));
                        let state=host.gateway_state_async(&input.source_id).await?;
                        let id=uuid::Uuid::new_v4().to_string();
                        gateway_subscription=Some((input.source_id,id.clone(),0,state.clone()));
                        Ok(json!({"subscriptionId":id,"generation":host.identity.generation,"sequence":0,"state":state}))
                    }.await
                } else if let Some(error) = swarm::route(&request.method, swarm_v1, true) {
                    Err(error)
                } else if swarm::registered(&request.method) {
                    Box::pin(host.swarm_request(&swarm_feed,&request.method,&request.params)).await
                } else {host.dispatch_connection(&request.method,request.params,&connection).await};
                let result = if lifecycle {result.map(|v|host.lifecycle_response(&request.method,v))} else {result};
                let result = activation_recovery::stop_projection(&request.method, stop_blockers, result);
                let result = if diagnostics {result.and_then(|value|host.project_stop_diagnostic(&request.method,value))} else {result};
                let response=match result {Ok(value)=>json!({"version":VERSION,"id":request.id,"result":value}),Err(e)=>json!({"version":VERSION,"id":request.id,"error":local_command_error(&e)})};
                let sent=write_local_frame(&mut writer,&response,frame_limit).await;
                if host.stop.borrow().as_ref().is_some_and(|v| ReceiptState::is(v, ReceiptState::Completed)) {host.exit.notify_one();}
                sent?;
            },
            _=changes.changed()=>{for event in host.schedule_events(&connection.id)? {write_local_frame(&mut writer,&json!({"version":VERSION,"method":"schedules.changed","params":event}),frame_limit).await?;} refresh_subscription = subscription.is_some() || gateway_subscription.is_some();},
            _=tick.tick(),if subscription.is_some() || gateway_subscription.is_some()=>{refresh_subscription = true;}
        }
        if !refresh_subscription {
            continue;
        }
        if let Some((id, sequence)) = &mut subscription {
            let status = serde_json::to_value(host.status().await)?;
            if status != previous {
                *sequence += 1;
                wire::write(&mut writer,&json!({"version":VERSION,"method":"host.statusChanged","params":{"subscriptionId":id,"generation":host.identity.generation,"sequence":sequence,"status":status}})).await?;
                previous = status;
            }
        }
        if let Some((source, id, sequence, previous)) = &mut gateway_subscription {
            let state = host.gateway_state(source)?;
            if state != *previous {
                *sequence += 1;
                wire::write(&mut writer,&json!({"version":VERSION,"method":"remote.gateway.stateChanged","params":{"subscriptionId":id,"generation":host.identity.generation,"sequence":sequence,"state":state}})).await?;
                *previous = state;
            }
        }
    }
}

fn local_command_error(error: &anyhow::Error) -> Value {
    if let Some(rejected) = error.downcast_ref::<StoredRejection>() {
        return json!({"code":rejected.0["code"],"message":rejected.0["message"]});
    }
    if let Some(rejected) = task_catalog::task_rejection_response(error) {
        return rejected;
    }
    let code = error
        .downcast_ref::<wire::Error>()
        .map(|error| error.code)
        .unwrap_or(if error.downcast_ref::<serde_json::Error>().is_some() {
            "invalidRequest"
        } else {
            "internalError"
        });
    json!({"code":code,"message":format!("{error:#}")})
}
impl Host {
    fn registrations(&self) -> Vec<ProjectRegistration> {
        self.slots
            .borrow()
            .values()
            .map(|slot| slot.registration.clone())
            .collect()
    }

    fn intent_digest(
        &self,
        method: &str,
        source_id: &str,
        request_id: &str,
        value: &Value,
    ) -> Result<String> {
        use hmac::{Hmac, Mac};
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(self.token.as_bytes())?;
        mac.update(&serde_json::to_vec(&json!([
            "areal.host.intent.v1",
            method,
            source_id,
            request_id
        ]))?);
        mac.update(&[0]);
        mac.update(&serde_json::to_vec(value)?);
        Ok(mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect())
    }
    fn client_operation(&self, id: &str) -> Result<Option<Value>> {
        if let Some(receipt) = self.registry.operation(id)? {
            return Ok(Some(receipt));
        }
        if let Some(receipt) = self.journal.reserved(id)? {
            return Ok(Some(receipt));
        }
        if let Some(receipt) = crate::vault::Vault::operation_offline(&self.home, id)? {
            return Ok(Some(receipt));
        }
        if let Some(receipt) = crate::remote_state::RemoteState::operation_offline(&self.home, id)?
        {
            return Ok(Some(receipt));
        }
        self.subscription_operation(id)
    }
    fn validate_client_state(&self, method: &str, params: &Value) -> Result<()> {
        if let Some(id) = params.get("requestId").and_then(Value::as_str) {
            wire::request_id(id)?;
            self.admission()?;
            self.generation(
                params["expectedGeneration"]
                    .as_str()
                    .ok_or_else(|| error("invalidRequest", "expectedGeneration is required"))?,
            )?;
            if self.receipt(id)?.is_some() {
                return Err(error(
                    "requestConflict",
                    "requestId belongs to a Host lifecycle operation",
                ));
            }
            if let Some(receipt) = self.client_operation(id)? {
                let same = receipt["method"] == method
                    || (method.starts_with("journal.")
                        && receipt["method"]
                            .as_str()
                            .is_some_and(|m| m.starts_with("journal.")));
                if !same {
                    return Err(error(
                        "requestConflict",
                        "requestId belongs to a different domain operation",
                    ));
                }
            }
        }
        Ok(())
    }
    async fn client_state(
        &self,
        method: &str,
        params: Value,
        connection: &ConnectionGuard,
    ) -> Result<Value> {
        self.validate_client_state(method, &params)?;
        match method {
            "journal.read" | "journal.prepare" | "journal.commit" => {
                let project = if method == "journal.commit" {
                    self.journal
                        .project_for_slot(
                            params["requestId"]
                                .as_str()
                                .context("requestId is required")?,
                            params["slotId"].as_str().context("slotId is required")?,
                        )
                        .await?
                } else {
                    Some(
                        params["projectId"]
                            .as_str()
                            .ok_or_else(|| error("invalidRequest", "projectId is required"))?
                            .to_owned(),
                    )
                };
                if let Some(id) = project {
                    if !self.slots.borrow().contains_key(&id) {
                        return Err(error("projectNotFound", "project is not published"));
                    }
                    if self.registry.unpublished_reserved(&id)? {
                        return Err(error(
                            "migrationPending",
                            "project is reserved by an unpublished GUI import",
                        ));
                    }
                }
                self.journal.dispatch(method, params, &connection.id).await
            }
            "vault.read" | "vault.replace" => self.registry.vault.dispatch(
                method,
                params,
                &self.identity.generation,
                &self.registry,
            ),
            "remote.gateway.state" => {
                let source = params["sourceId"]
                    .as_str()
                    .context("missing Remote source")?;
                self.gateway_state(source)
            }
            "remote.gateway.status" => {
                ensure!(params == json!({}), "invalid gateway status parameters");
                Ok(self.gateway.status())
            }
            "remote.gateway.handoff" => self.remote.handoff(params, &self.identity, &self.registry),
            "remote.read" | "remote.replace" | "remote.gateway.replace" | "remote.acquire" => {
                let projects = if method == "remote.read" {
                    Vec::new()
                } else {
                    let source = params["sourceId"]
                        .as_str()
                        .ok_or_else(|| error("invalidRequest", "sourceId is required"))?;
                    let current = self.registrations();
                    self.registry.remote_projects(source, &current)?
                };
                let result = self.remote.dispatch(
                    method,
                    params,
                    &connection.id,
                    &self.identity.generation,
                    &self.registry,
                    &projects,
                )?;
                if method == "remote.gateway.replace" {
                    let snapshot = self.remote.snapshot(&self.registry)?;
                    self.gateway.refresh_config(&snapshot["config"]);
                }
                Ok(result)
            }
            _ => Err(error("methodNotFound", "unknown Host client-state method")),
        }
    }
    fn apply_scheduling_intent(&self, id: &str) -> Result<()> {
        let mut record = self.receipt(id)?.context("missing scheduling operation")?;
        if record.evidence["schedulingIntentPending"] != true {
            return Ok(());
        }
        let project = record.receipt["projectId"]
            .as_str()
            .context("missing scheduling project")?;
        let suppressed = record.evidence["scheduleActivationSuppressed"]
            .as_bool()
            .context("missing scheduling intent")?;
        self.schedules.suppress(project, suppressed)?;
        record.evidence["schedulingIntentPending"] = json!(false);
        self.write_operation(id, &record)
    }
    fn changed(&self) {
        self.changes.send_modify(|sequence| *sequence += 1);
    }
    fn owner(&self) -> Owner {
        Owner::Host {
            host_id: self.identity.host_id.clone(),
            generation: self.identity.generation.clone(),
        }
    }
    fn gate(&self, id: &str) -> Result<Arc<RwLock<()>>> {
        self.slots
            .borrow()
            .get(id)
            .map(|s| s.gate.clone())
            .ok_or_else(|| error("projectNotFound", "unknown projectId"))
    }
    fn generation(&self, generation: &str) -> Result<()> {
        if generation != self.identity.generation {
            return Err(error("generationMismatch", "Host generation changed"));
        }
        Ok(())
    }
    fn admission(&self) -> Result<()> {
        if self.stop_admission.stopping.get()
            || self.stop_admission.exiting.get()
            || self.stop.borrow().is_some()
        {
            return Err(error(
                "stopInProgress",
                "Host stop intent prevents activation",
            ));
        }
        Ok(())
    }
    fn service_id(registration: &ProjectRegistration) -> String {
        Self::data_service_id(&registration.data_dir)
    }
    fn data_service_id(data_dir: &std::path::Path) -> String {
        storage::digest(data_dir.as_os_str().as_encoded_bytes())[..24].into()
    }
    fn record_path(&self, id: &str) -> PathBuf {
        self.home
            .join("host/projects")
            .join(format!("{}.json", storage::digest(id.as_bytes())))
    }
    fn receipt(&self, id: &str) -> Result<Option<Operation>> {
        let mut record: Option<Operation> = self.read_operation(id)?;
        if let Some(record) = &mut record
            && record.receipt["method"] == "host.stop"
            && !record.receipt["projects"].is_array()
            && !areal_local_service::inventory::tracked(&self.home)?
        {
            record.receipt = crate::restore_host_stop(
                record.receipt.clone(),
                storage::read_optional(&self.home.join("host/stop.json"))?,
            );
        }
        Ok(record)
    }
    fn save(&self, id: &str, digest: &str, receipt: &Value) -> Result<()> {
        self.write_operation(
            id,
            &Operation {
                digest: digest.into(),
                receipt: receipt.clone(),
                evidence: self
                    .receipt(id)?
                    .map(|record| record.evidence)
                    .unwrap_or(Value::Null),
            },
        )
    }
    fn accepted(
        &self,
        id: &str,
        method: &str,
        params: &impl Serialize,
        project_id: &str,
    ) -> Result<(String, Option<Value>)> {
        self.accepted_from(id, method, params, project_id, "local")
    }
    fn accepted_from(
        &self,
        id: &str,
        method: &str,
        params: &impl Serialize,
        project_id: &str,
        origin: &str,
    ) -> Result<(String, Option<Value>)> {
        wire::request_id(id)?;
        if self.client_operation(id)?.is_some() {
            return Err(error(
                "requestConflict",
                "requestId belongs to a client-state operation",
            ));
        }
        let digest = storage::digest(&serde_json::to_vec(
            &json!({"method":method,"params":params}),
        )?);
        if let Some(operation) = self.receipt(id)? {
            if operation.digest != digest {
                return Err(error(
                    "requestConflict",
                    "requestId already binds different parameters",
                ));
            }
            return Ok((digest, Some(operation.receipt)));
        }
        let mut receipt = json!({"version":VERSION,"requestId":id,"method":method,"hostId":self.identity.host_id,"generation":self.identity.generation,"projectId":project_id,"state":"acceptedPending"});
        if method == "host.stop" {
            receipt["strategy"] = serde_json::to_value(params)?["strategy"].clone();
            receipt["projects"] = json!([]);
            receipt["preparationPending"] = json!(true);
        }
        let mut evidence = if method == "projects.register" {
            let value = serde_json::to_value(params)?;
            json!({"registration":value["registration"],"created":!self.slots.borrow().contains_key(project_id),"bindExisting":value["bindExisting"]})
        } else if (method == "project.stop"
            && serde_json::to_value(params)?["suppressScheduling"] != false)
            || (method == "project.ensure"
                && serde_json::to_value(params)?["resumeScheduling"] == true)
        {
            self.schedules.store()?;
            json!({"schedulingIntentPending":true,"scheduleActivationSuppressed":method=="project.stop"})
        } else {
            Value::Null
        };
        if method == "project.ensure" {
            evidence["stage"] = json!("preparing");
            evidence["origin"] = json!(origin);
        }
        self.write_operation(
            id,
            &Operation {
                digest: digest.clone(),
                receipt,
                evidence,
            },
        )?;
        Ok((digest, None))
    }
    async fn status(&self) -> HostStatus {
        let ids: Vec<_> = self.slots.borrow().keys().cloned().collect();
        for id in ids {
            self.project_status(&id).await;
        }
        self.status_snapshot()
    }
    fn status_snapshot(&self) -> HostStatus {
        let ids: Vec<_> = self.slots.borrow().keys().cloned().collect();
        let mut projects: Vec<_> = ids
            .iter()
            .map(|id| self.project_status_snapshot(id))
            .collect();
        for (registration, migration_id) in self.registry.pending_projects().unwrap_or_default() {
            if projects
                .iter()
                .any(|p| p.registration.project_id == registration.project_id)
            {
                continue;
            }
            projects.push(ProjectStatus {
                registration,
                state: "legacyPending".into(),
                service: None,
                uses_shared_model_config: true,
                schedule_activation_suppressed: true,
                schedule_activation_error: Some("migrationPending".into()),
                migration: Some(json!({"phase":"legacyPending","migrationId":migration_id})),
            });
        }
        let stop = self.stop.borrow();
        HostStatus {
            host_id: self.identity.host_id.clone(),
            generation: self.identity.generation.clone(),
            state: if stop
                .as_ref()
                .is_some_and(|s| ReceiptState::is(s, ReceiptState::Completed))
            {
                "stopped"
            } else if stop.is_some() {
                "stopping"
            } else {
                "running"
            }
            .into(),
            projects,
            restart_pending: updates::restart_pending(&self.home).unwrap_or(true),
            stop_intent: stop.is_some(),
            capabilities: CAPABILITIES.iter().map(|s| (*s).into()).collect(),
        }
    }
    async fn activity(&self) -> Activity {
        let ids: Vec<_> = self.slots.borrow().keys().cloned().collect();
        let mut result = Activity {
            complete: true,
            projects: Vec::new(),
            total_active_tasks: 0,
        };
        for id in ids {
            let gate = self.slots.borrow()[&id].gate.clone();
            let acquired = std::cell::Cell::new(false);
            let observed = tokio::time::timeout(Duration::from_secs(3), async {
                // 短配置同步可能正在排队写锁；等它结算后重取权威身份，锁等待共用原观察预算。
                let _guard = gate.read().await;
                acquired.set(true);
                let (registration, supervised, known_service, stable) = {
                    let slots = self.slots.borrow();
                    let slot = &slots[&id];
                    (
                        slot.registration.clone(),
                        slot.writer.is_some(),
                        slot.service.clone(),
                        !slot.uncertain_start && slot.migration.is_none(),
                    )
                };
                if !stable {
                    return Err(("hostLifecycleState", "unstableSlot"));
                }
                crate::activity::observe(
                    &self.home,
                    &registration,
                    &self.owner(),
                    supervised,
                    known_service.as_ref(),
                )
                .await
                .map_err(|cause| {
                    (
                        crate::activity::failure_stage(&cause),
                        crate::activity::failure_reason(&cause),
                    )
                })
            })
            .await
            .unwrap_or_else(|_| {
                let stage = if acquired.get() {
                    "observationBudget"
                } else {
                    "hostLifecycleGate"
                };
                Err((stage, "timeout"))
            });
            let observed = match observed {
                Ok(activity) => {
                    if let Some(slot) = self.slots.borrow_mut().get_mut(&id) {
                        slot.last_activity_unavailable = None;
                    }
                    Some(crate::activity::with_deferred(
                        activity,
                        self.journal.deferred_demand(Some(&id)),
                    ))
                }
                Err((stage, reason)) => {
                    let should_log = self
                        .slots
                        .borrow_mut()
                        .get_mut(&id)
                        .map(|slot| {
                            slot.last_activity_unavailable.replace((stage, reason))
                                != Some((stage, reason))
                        })
                        .unwrap_or(true);
                    if should_log {
                        eprintln!(
                            "Host activity unavailable: projectId={id} stage={stage} reason={reason}"
                        );
                    }
                    None
                }
            };
            let observed = observed.filter(|activity| {
                let ProjectActivity::Observed { active_tasks, .. } = activity else {
                    return false;
                };
                if let Some(total) = result.total_active_tasks.checked_add(*active_tasks) {
                    result.total_active_tasks = total;
                    true
                } else {
                    false
                }
            });
            result.complete &= observed.is_some();
            result
                .projects
                .push(observed.unwrap_or(ProjectActivity::Unavailable { project_id: id }));
        }
        let bot_commands = self.bots.in_flight_commands() as u64;
        if bot_commands > 0 {
            result.total_active_tasks = result.total_active_tasks.saturating_add(bot_commands);
        }
        result
    }
    fn uses_shared_config(&self, project: &ProjectRegistration, inputs: &LaunchInputs) -> bool {
        let native = (inputs.config_home != self.home)
            .then(|| project_inputs::native_config_home(self, project))
            .flatten();
        let home = native.as_deref().unwrap_or(&self.home);
        [
            inputs.config_path.as_deref(),
            inputs.options.config.as_deref(),
        ]
        .into_iter()
        .all(|path| crate::workbench_owner::shared_config(home, &inputs.config_home, path))
    }
    fn project_uses_shared_config(&self, registration: &ProjectRegistration) -> bool {
        use std::os::unix::fs::MetadataExt;
        enum StampProbe {
            Missing,
            File(shell_subscription::SharedConfigStamp),
            Uncacheable,
        }
        let probe_stamp = |path: &std::path::Path| match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_file() => {
                StampProbe::File(shell_subscription::SharedConfigStamp {
                    dev: meta.dev(),
                    ino: meta.ino(),
                    len: meta.len(),
                    mode: meta.mode(),
                    uid: meta.uid(),
                    mtime: meta.mtime(),
                    mtime_nsec: meta.mtime_nsec(),
                    ctime: meta.ctime(),
                    ctime_nsec: meta.ctime_nsec(),
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => StampProbe::Missing,
            _ => StampProbe::Uncacheable,
        };
        let path = self
            .home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()))
            .join("inputs.json");
        let is_gui = matches!(registration.source, crate::ProjectSource::Gui { .. });
        let key = (registration.project_id.clone(), is_gui);
        let before = probe_stamp(&path);
        match before {
            StampProbe::Missing => {
                // 缺失路径直接返回默认结果并清除旧缓存，不把后续并发创建的文件内容绑定到缺失状态。
                if self
                    .read_models
                    .shared_config_cache
                    .borrow()
                    .contains_key(&key)
                {
                    self.read_models
                        .shared_config_cache
                        .borrow_mut()
                        .remove(&key);
                }
                return is_gui;
            }
            StampProbe::File(current_stamp) => {
                if let Some((cached_stamp, cached_value)) =
                    self.read_models.shared_config_cache.borrow().get(&key)
                    && *cached_stamp == current_stamp
                {
                    return *cached_value;
                }
            }
            StampProbe::Uncacheable => {}
        }
        let resolved = match storage::read_optional::<LaunchInputs>(&path) {
            Ok(Some(inputs)) if is_gui => {
                let shared = self.home.join("config.toml");
                Ok(Some(
                    inputs.config_path.as_deref().is_none_or(|p| p == shared)
                        && inputs.options.config.as_deref().is_none_or(|p| p == shared),
                ))
            }
            // 分目录的归属还受工作台目录变更影响，不能只按 inputs.json 缓存。
            Ok(Some(inputs)) if inputs.config_home != self.home => {
                self.read_models
                    .shared_config_cache
                    .borrow_mut()
                    .remove(&key);
                return self.uses_shared_config(registration, &inputs);
            }
            Ok(Some(inputs)) => Ok(Some(self.uses_shared_config(registration, &inputs))),
            Ok(None) => Ok(None),
            Err(_) => Err(()),
        };
        let mut cache = self.read_models.shared_config_cache.borrow_mut();
        match (before, resolved) {
            (StampProbe::File(before_stamp), Ok(Some(value))) => {
                // 仅在读前后文件印记一致时写入缓存，避免并发改写把新内容记在旧印记下。
                if matches!(probe_stamp(&path), StampProbe::File(after) if after == before_stamp) {
                    if cache.len() >= 256 && !cache.contains_key(&key) {
                        cache.clear();
                    }
                    cache.insert(key, (before_stamp, value));
                } else {
                    cache.remove(&key);
                }
                value
            }
            (_, Ok(Some(value))) => {
                cache.remove(&key);
                value
            }
            (_, Ok(None)) => {
                cache.remove(&key);
                is_gui
            }
            (_, Err(())) => {
                cache.remove(&key);
                false
            }
        }
    }
    async fn project_status(&self, id: &str) -> ProjectStatus {
        let (registration, gate) = {
            let slots = self.slots.borrow();
            let s = &slots[id];
            (s.registration.clone(), s.gate.clone())
        };
        if let Ok(_guard) = tokio::time::timeout(Duration::from_millis(500), gate.read()).await {
            let instance = Self::service_id(&registration);
            let observed = tokio::time::timeout(
                Duration::from_millis(500),
                areal_local_service::status(&self.home, &instance),
            )
            .await;
            let connection_observation = self.schedules.connections.observation_state(self, id);
            match observed {
                Ok(Ok(service))
                    if !(service.state == State::Unavailable
                        && connection_observation
                            == schedule_connection::ConnectionObservation::Live
                        && self.slots.borrow().get(id).is_some_and(|slot| {
                            slot.state == "ready"
                                && !slot.uncertain_start
                                && slot.writer.is_some()
                                && slot.service.as_ref().is_some_and(|previous| {
                                    previous.identity == service.identity
                                        && previous.owner == service.owner
                                        && service.owner.as_ref() == Some(&self.owner())
                                })
                        })) =>
                {
                    let mut slots = self.slots.borrow_mut();
                    let slot = slots.get_mut(id).unwrap();
                    slot.probe_failures = 0;
                    slot.state = match service.state {
                        State::Ready
                            if service.owner.as_ref() == Some(&self.owner())
                                && slot.writer.is_some() =>
                        {
                            "ready"
                        }
                        State::Ready if service.owner.is_none() => "legacyPending",
                        State::Ready => "unavailable",
                        State::Stopped => "stopped",
                        State::Stopping => "stopping",
                        State::Unavailable => "unavailable",
                    }
                    .into();
                    slot.service = Some(service);
                }
                other => {
                    // 探测超时、错误，或持有存活同代实时连接时的瞬态 Unavailable 只代表本次观察没有完成；
                    // 执行身份由服务回执与实时连接自身确认，一旦实时连接关闭或落盘停机/换代即立刻收敛。
                    let reason = match &other {
                        Err(_) => "timeout",
                        Ok(Ok(_)) => "transient_unavailable",
                        Ok(Err(_)) => "probe_error",
                    };
                    let mut slots = self.slots.borrow_mut();
                    let slot = slots.get_mut(id).unwrap();
                    slot.probe_failures = slot.probe_failures.saturating_add(1);
                    let supervised = slot.writer.is_some()
                        && slot
                            .service
                            .as_ref()
                            .is_some_and(|service| service.owner.as_ref() == Some(&self.owner()));
                    // 已有存活实时连接时保留 ready；尚未建连前给予有限次瞬态超时宽限（< 3 次）；原连接已关闭则立即撤销 ready。
                    let transient_protected = (other.is_err() || matches!(other, Ok(Ok(_))))
                        && supervised
                        && !slot.uncertain_start
                        && match connection_observation {
                            schedule_connection::ConnectionObservation::Live => true,
                            schedule_connection::ConnectionObservation::NeverConnected => {
                                other.is_err() && slot.probe_failures < 3
                            }
                            schedule_connection::ConnectionObservation::Closed => false,
                        };
                    if slot.state == "ready" && !transient_protected {
                        slot.state = "unavailable".into();
                    }
                    if slot.service.is_some() {
                        eprintln!(
                            "Host service observation incomplete: project={id} reason={reason} consecutive={}",
                            slot.probe_failures
                        );
                    }
                }
            }
        }
        self.project_status_snapshot(id)
    }
    fn project_status_snapshot(&self, id: &str) -> ProjectStatus {
        let slots = self.slots.borrow();
        let slot = &slots[id];
        let registration = slot.registration.clone();
        ProjectStatus {uses_shared_model_config:self.project_uses_shared_config(&registration),schedule_activation_suppressed:self.schedules.suppressed(id),schedule_activation_error:self.schedules.error(id),registration,state:slot.state.clone(),service:slot.service.clone().filter(|s|s.owner.as_ref()==Some(&self.owner()) && slot.writer.is_some() && slot.state=="ready"),migration:slot.migration.clone().or_else(||slot.service.as_ref().filter(|s|s.owner.is_none() && s.state==State::Ready).map(|s|json!({"serviceId":s.identity.service_id,"generation":s.identity.generation,"phase":"legacyPending"})))}
    }
    async fn dispatch_connection(
        self: &Rc<Self>,
        method: &str,
        params: Value,
        connection: &ConnectionGuard,
    ) -> Result<Value> {
        if is_concurrent_local_method(method) {
            return self.dispatch_concurrent_local(method, params).await;
        }
        if method == "schedules.list"
            || method == "schedules.read"
            || method == "schedules.runHistory"
            || method == "schedules.subscribe"
            || method == "schedules.unsubscribe"
            || method == "schedules.create"
            || method == "schedules.edit"
            || method == "schedules.pause"
            || method == "schedules.resume"
            || method == "schedules.runNow"
            || method == "schedules.stop"
            || method == "schedules.delete"
            || method == "schedules.receipt"
        {
            return self.schedule_rpc(&connection.id, method, &params);
        }
        if bots::METHODS.contains(&method) {
            return bots::request(self, method, &params).await;
        }
        if method == "backend.status" {
            serde_json::from_value::<Empty>(params)?;
            // 升级客户端用同一查询区分持有旧子进程的上一代 Host。
            return Ok(json!({
                "hostId": self.identity.host_id,
                "generation": self.identity.generation,
                "owned": false,
                "service": null,
            }));
        }
        if method == "web.endpoint" {
            ensure!(
                params.as_object().is_some_and(|params| params.is_empty()),
                wire::error("invalidRequest", "endpoint takes no arguments")
            );
            return Ok(serde_json::to_value(self.loopback.endpoint()?)?);
        }
        if method == "web.approve" {
            return self.loopback.approve(self, params);
        }
        if method == "web.devices" {
            ensure!(
                params.as_object().is_some_and(|params| params.is_empty()),
                wire::error("invalidRequest", "devices takes no arguments")
            );
            return self.loopback.devices();
        }
        if method == "web.revoke" {
            return self.loopback.revoke(self, params);
        }
        if method == "remote.gateway.control" {
            return connection.host.gateway_control(params).await;
        }
        if method.starts_with("subscription.") {
            return self.subscription_dispatch(method, params, connection).await;
        }
        if matches!(
            method,
            "remote.read"
                | "remote.replace"
                | "remote.gateway.replace"
                | "remote.acquire"
                | "remote.gateway.handoff"
        ) {
            self.validate_client_state(method, &params)?;
            if method == "remote.gateway.handoff" {
                return self
                    .remote
                    .handoff_async(params, &self.identity, &self.registry)
                    .await;
            }
            let projects = if method == "remote.read" {
                Vec::new()
            } else {
                let source = params["sourceId"]
                    .as_str()
                    .ok_or_else(|| error("invalidRequest", "sourceId is required"))?;
                let current = self.registrations();
                self.registry.remote_projects(source, &current)?
            };
            let result = self
                .remote
                .dispatch_async(
                    method,
                    params,
                    &connection.id,
                    &self.identity.generation,
                    &self.registry,
                    &projects,
                )
                .await?;
            if method == "remote.gateway.replace" {
                let snapshot = self.remote.snapshot_async(&self.registry).await?;
                self.gateway.refresh_config(&snapshot["config"]);
            }
            return Ok(result);
        }
        if method == "vault.read" || method == "vault.replace" {
            self.validate_client_state(method, &params)?;
            return self
                .registry
                .vault
                .dispatch_async(method, params, &self.identity.generation, &self.registry)
                .await;
        }
        if method.starts_with("journal.")
            || method.starts_with("vault.")
            || method.starts_with("remote.")
        {
            return self.client_state(method, params, connection).await;
        }
        self.dispatch(method, params).await
    }
    async fn dispatch_concurrent_local(
        self: &Rc<Self>,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        if method == "tasks.read" {
            serde_json::from_value::<areal_protocol::host::LocalTasksReadParams>(params.clone())?;
            return task_catalog::read(self, "local", &params).await;
        }
        if method == "tasks.command" {
            serde_json::from_value::<areal_protocol::host::LocalTasksCommandParams>(
                params.clone(),
            )?;
            return task_catalog::native_command(self, "local", &params).await;
        }
        if method == "worktree.read" {
            serde_json::from_value::<areal_protocol::host::LocalWorktreeReadParams>(
                params.clone(),
            )?;
            let source = params["sourceId"].as_str().unwrap_or("host").to_owned();
            return worktree_catalog::read(self, &source, params).await;
        }
        if method == "worktree.command" {
            serde_json::from_value::<areal_protocol::host::LocalWorktreeCommandParams>(
                params.clone(),
            )?;
            return workbench_route::backend_command(
                self,
                "local",
                &json!({"method":method,"commandId":params["commandId"],"params":params["request"]}),
            )
            .await;
        }
        if method == "remote.gateway.state" {
            self.validate_client_state(method, &params)?;
            let source = params["sourceId"]
                .as_str()
                .context("missing Remote source")?;
            return self.gateway_state_async(source).await;
        }
        self.dispatch(method, params).await
    }
    async fn dispatch(&self, method: &str, params: Value) -> Result<Value> {
        // 将大分支分发状态机移至堆上，避免每个调用方内联几十 KiB 的异步帧。
        Box::pin(self.dispatch_inner(method, params)).await
    }
    fn attachment_state(&self) -> Result<areal_protocol::host::LocalHostStopStateResult> {
        use areal_protocol::host::{
            LocalHostStopStateResult,
            LocalHostStopStateResultFieldState::{
                Value1 as Attachable, Value2 as Stopping, Value3 as Unsettled,
            },
        };
        ensure!(
            self.identity.host_id.len() == 36
                && uuid::Uuid::parse_str(&self.identity.host_id).is_ok(),
            "invalid stable Host identity"
        );
        let stop = self.stop.borrow();
        let state = if self.stop_admission.exiting.get()
            || self.stop_admission.stopping.get()
            || stop
                .as_ref()
                .is_some_and(|v| ReceiptState::is(v, ReceiptState::Completed))
        {
            Stopping
        } else if stop.is_some() || self.stop_admission.update_reserved.get() {
            Unsettled
        } else {
            Attachable
        };
        Ok(LocalHostStopStateResult {
            live_phase: None,
            operation_outcome: None,
            blocks_lifecycle: None,
            block_scope: None,
            observation_generation: None,
            outstanding_target: None,
            lifecycle_action: None,
            workspace_unavailable: None,
            degraded_domains: None,
            host_id: self.identity.host_id.clone(),
            generation: self.identity.generation.clone(),
            state,
        })
    }
    async fn dispatch_inner(&self, method: &str, params: Value) -> Result<Value> {
        match method {
            "host.status" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(serde_json::to_value(self.status().await)?)
            }
            "host.stopState" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(serde_json::to_value(self.attachment_state()?)?)
            }
            "host.activity" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(serde_json::to_value(self.activity().await)?)
            }
            "diagnostics.collect" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(self.diagnostics_collect().await)
            }
            "diagnostics.healthSummary" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(self.diagnostics_health_summary_local().await)
            }
            "host.power" => {
                let query: power::Query = serde_json::from_value(params)?;
                self.refresh_power().await?;
                serde_json::to_value(self.power.view(&query.source_id)?).map_err(Into::into)
            }
            "projects.list" => {
                serde_json::from_value::<Empty>(params)?;
                Ok(
                    json!({"projects":self.slots.borrow().values().map(|s|s.registration.clone()).collect::<Vec<_>>()}),
                )
            }
            "projects.register" => self.register(serde_json::from_value(params)?).await,
            "project.ensure" => self.ensure(serde_json::from_value(params)?).await,
            "project.runtimeDrain" => self.runtime_drain(serde_json::from_value(params)?).await,
            "project.stop" => self.stop_project(serde_json::from_value(params)?).await,
            "host.stop" => self.stop_host(serde_json::from_value(params)?).await,
            "host.release" => self.release_when_unused(serde_json::from_value(params)?),
            "host.operation" => {
                let query: OperationQuery = serde_json::from_value(params)?;
                wire::request_id(&query.request_id)?;
                if self
                    .receipt(&query.request_id)?
                    .is_some_and(|record| record.receipt["method"] == "host.update")
                {
                    return Ok(
                        json!({"operation":self.reconcile_update(&query.request_id).await?}),
                    );
                }
                if let Some(operation) = self.registry.operation(&query.request_id)? {
                    return Ok(json!({"operation":operation}));
                }
                Ok(
                    json!({"operation":match self.registry.vault.operation_async(&query.request_id, &self.registry).await? {
                        Some(receipt) => Some(receipt),
                        None => match self.remote.operation_async(&query.request_id, &self.registry).await? {
                            Some(receipt) => Some(receipt),
                            None => match self.journal.operation(&query.request_id).await? {
                                Some(receipt) => Some(receipt),
                                None => match self.client_operation(&query.request_id)? { Some(receipt) => Some(receipt), None => self.reconcile(&query.request_id).await? }
                            }
                        }
                    }}),
                )
            }
            "host.updateStatus" => {
                serde_json::from_value::<Empty>(params)?;
                self.update_status()
            }
            "host.update" => self.update(serde_json::from_value(params)?).await,
            _ => Err(error("methodNotFound", "unknown Host method")),
        }
    }
    pub(super) fn degraded_project_ids(&self) -> BTreeSet<String> {
        self.slots
            .borrow()
            .iter()
            .filter(|(id, slot)| slot.uncertain_start || self.journal.is_project_corrupt(id))
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) async fn diagnostics_collect(&self) -> Value {
        crate::diagnostics::collect_bundle_async(
            self.home.clone(),
            Some((
                self.identity.host_id.clone(),
                self.identity.generation.clone(),
            )),
        )
        .await
    }

    pub(super) async fn diagnostics_health_summary_local(&self) -> Value {
        let degraded: Vec<String> = self.degraded_project_ids().into_iter().collect();
        crate::diagnostics::health_summary_local_async(self.home.clone(), degraded).await
    }

    async fn register(&self, mut input: Register) -> Result<Value> {
        self.generation(&input.expected_generation)?;
        self.admission()?;
        wire::request_id(&input.request_id)?;
        let r = &mut input.registration;
        ensure!(
            !crate::workbench_cutover::quarantined(&self.home)?.contains(&r.project_id),
            "migrationConflict"
        );
        ensure!(
            !r.project_id.is_empty() && r.project_id.len() <= 256,
            "invalidRequest: projectId must contain 1..256 bytes"
        );
        ensure!(
            r.workspace.is_absolute() && r.data_dir.is_absolute(),
            "invalidRequest: registration paths must be absolute"
        );
        r.workspace = r.workspace.canonicalize()?;
        r.data_dir = storage::canonical_pending(&r.data_dir)?;
        ensure!(
            r.workspace.is_dir()
                && !r.data_dir.starts_with(&r.workspace)
                && !self.home.starts_with(&r.workspace),
            "invalidRequest: state must be outside workspace"
        );
        self.registry
            .validate_registration(r, &self.registrations())?;
        ensure!(
            !input.bind_existing || input.registration.default_binding,
            "invalidRequest: bindExisting requires defaultBinding"
        );
        let (digest, previous) = self.accepted(
            &input.request_id,
            "projects.register",
            &input,
            &input.registration.project_id,
        )?;
        if let Some(previous) = previous {
            return previous_result(previous);
        }
        let outcome = self.commit_registration(input.registration, input.bind_existing);
        let result = self.finish_mutation(&input.request_id, &digest, outcome);
        self.schedules.wake.notify_one();
        result
    }

    // 单线程 Host 在一个同步临界区内独占登记表。禁止在检查、绑定和发布之间挂起。
    fn commit_registration(&self, r: ProjectRegistration, bind_existing: bool) -> Result<Value> {
        ensure!(
            !matches!(r.source, crate::ProjectSource::InternalGlobal { .. })
                && !r.project_id.starts_with("internal-global:")
                && r.project_id != "global_internal"
                && !r
                    .workspace
                    .starts_with(self.home.join("host/global-schedule-sandbox"))
                && !r
                    .data_dir
                    .starts_with(self.home.join("host/global-schedule-sandbox")),
            "reserved schedule workspace"
        );
        let mut slots = self.slots.borrow_mut();
        self.registry
            .check_registration_reservations(&r, slots.values().map(|s| &s.registration))?;
        for slot in slots.values() {
            let other = &slot.registration;
            if other.project_id == r.project_id {
                if other.workspace != r.workspace
                    || other.data_dir != r.data_dir
                    || other.source != r.source
                {
                    return Err(error(
                        "projectConflict",
                        "projectId already has another binding",
                    ));
                }
                continue;
            }
            if other.data_dir == r.data_dir {
                return Err(error("dataDirConflict", "dataDir already registered"));
            }
            if r.default_binding && other.default_binding && other.workspace == r.workspace {
                return Err(error(
                    "defaultBindingConflict",
                    "workspace already has a default binding",
                ));
            }
        }
        if bind_existing {
            if !r.data_dir.try_exists()? {
                storage::private_dir(&r.data_dir)?;
            }
            areal_local_service::bind_sync(&self.home, &r.workspace, &r.data_dir)?;
        }
        let created = !slots.contains_key(&r.project_id);
        if slots
            .get(&r.project_id)
            .is_none_or(|slot| slot.registration != r)
        {
            if self.stop_admission.inventory_required {
                areal_local_service::inventory::load(&self.home)?;
            }
            areal_local_service::inventory::change(
                &self.home,
                |inv| inv.add(&self.home, &json!(r), true, true),
                || crate::records::write(&self.record_path(&r.project_id), &r),
            )?;
            if let Some(slot) = slots.get_mut(&r.project_id) {
                slot.registration = r.clone();
            } else {
                slots.insert(r.project_id.clone(), Slot::imported(r.clone()));
            }
        }
        drop(slots);
        areal_engine::bind_task_host(&r.data_dir, &self.home);
        self.import_schedules(std::slice::from_ref(&r))?;
        Ok(json!({"registration":r,"created":created}))
    }

    fn finish_mutation(&self, id: &str, digest: &str, outcome: Result<Value>) -> Result<Value> {
        let record = self.receipt(id)?.context("missing accepted operation")?;
        let mut receipt = record.receipt;
        match outcome {
            Ok(result) => {
                receipt["state"] = json!(ReceiptState::Completed);
                receipt["result"] = result.clone();
                self.save(id, digest, &receipt)?;
                self.changed();
                Ok(result)
            }
            Err(e) => {
                // 受理不等于派发。即使错误类型相同，也只能按持久阶段决定是否允许后继。
                let verified_startup_cleanup = receipt["method"] == "project.ensure"
                    && receipt["state"] == json!(ReceiptState::Blocked)
                    && receipt["error"]["code"] == "activationInterrupted";
                let uncertain = if receipt["method"] == "project.ensure" {
                    !verified_startup_cleanup
                        && record.evidence["stage"] != "preparing"
                        && !self.restart_refused(&receipt, &record.evidence)
                } else {
                    e.downcast_ref::<std::io::Error>().is_some()
                };
                receipt["state"] = json!(if uncertain {
                    "admissionUnknown"
                } else {
                    "blocked"
                });
                if !verified_startup_cleanup {
                    receipt["error"] = json!({"code":e.downcast_ref::<wire::Error>().map(|e|e.code).unwrap_or("internalError"),"message":format!("{e:#}")});
                }
                self.save(id, digest, &receipt)?;
                self.changed();
                Err(e)
            }
        }
    }
    async fn ensure(&self, input: Ensure) -> Result<Value> {
        let id = input.project_id.clone();
        let explicit = input.launch_inputs.is_some();
        let result = self.ensure_cause(input, false).await?;
        // A CLI launch may share a GUI registration without owning its schedule
        // configuration. Only wait for preparation if the scheduler can attach.
        let unprepared_gui = explicit
            && self.slots.borrow().get(&id).is_some_and(|slot| {
                matches!(slot.registration.source, crate::ProjectSource::Gui { .. })
            })
            && schedule_connection::inputs(self, &id)?
                .schedule_preparation
                .is_none();
        if let Some(generation) = result["service"]["generation"].as_str()
            && !unprepared_gui
            && !self.schedules.suppressed(&id)
            && !self.schedules.import_blocked(&id)
        {
            self.schedules
                .connections
                .ready(self, &id, generation)
                .await?;
        }
        Ok(result)
    }
    async fn ensure_cause(&self, input: Ensure, scheduled: bool) -> Result<Value> {
        self.ensure_generation(input, scheduled, None).await
    }
    fn install_live_ensure(
        self: &Rc<Self>,
        project_id: &str,
        request_id: &str,
    ) -> Result<LiveEnsureGuard> {
        let mut slots = self.slots.borrow_mut();
        let slot = slots
            .get_mut(project_id)
            .ok_or_else(|| error("projectNotFound", "unknown projectId"))?;
        let (done, _) = watch::channel(false);
        let entry = LiveEnsure {
            request_id: request_id.to_owned(),
            admitted: Rc::new(std::cell::Cell::new(false)),
            done: Rc::new(done),
        };
        slot.live_ensure = Some(entry.clone());
        Ok(LiveEnsureGuard {
            host: self.clone(),
            project_id: project_id.to_owned(),
            entry,
        })
    }
    fn install_scoped_live_ensure(
        &self,
        project_id: &str,
        request_id: &str,
    ) -> Option<ScopedLiveEnsureGuard<'_>> {
        let mut slots = self.slots.borrow_mut();
        let slot = slots.get_mut(project_id)?;
        let (done, _) = watch::channel(false);
        let entry = LiveEnsure {
            request_id: request_id.to_owned(),
            admitted: Rc::new(std::cell::Cell::new(true)),
            done: Rc::new(done),
        };
        slot.live_ensure = Some(entry.clone());
        Some(ScopedLiveEnsureGuard {
            host: self,
            project_id: project_id.to_owned(),
            entry,
        })
    }
    fn install_live_idle_stop(
        &self,
        project_id: &str,
        request_id: &str,
        service_generation: &str,
    ) -> Option<ScopedLiveIdleStopGuard<'_>> {
        let mut slots = self.slots.borrow_mut();
        let slot = slots.get_mut(project_id)?;
        let (done, _) = watch::channel(false);
        let entry = LiveIdleStop {
            request_id: request_id.to_owned(),
            service_generation: service_generation.to_owned(),
            done: Rc::new(done),
        };
        slot.live_idle_stop = Some(entry.clone());
        Some(ScopedLiveIdleStopGuard {
            host: self,
            project_id: project_id.to_owned(),
            entry,
        })
    }
    fn ready_generation(&self, id: &str) -> Option<String> {
        let slots = self.slots.borrow();
        let slot = slots.get(id)?;
        if slot.state != "ready" || slot.uncertain_start {
            return None;
        }
        slot.service
            .as_ref()
            .map(|service| service.identity.generation.clone())
    }
    async fn finish_activation_receipt(
        &self,
        id: &str,
        activation: &str,
        receipt: &Value,
        deadline: tokio::time::Instant,
    ) -> Result<ActivationOutcome> {
        if receipt["state"] == "completed"
            && let Some(generation) = self.ready_generation(id)
        {
            let connected = self
                .schedules
                .connections
                .ready_until(self, id, &generation, deadline)
                .await;
            if connected.is_ok()
                && self.ready_generation(id).as_deref() == Some(generation.as_str())
            {
                return Ok(ActivationOutcome::Ready {
                    service_generation: generation,
                    activation_id: Some(activation.to_owned()),
                });
            }
            return Ok(ActivationOutcome::Pending {
                activation_id: Some(activation.to_owned()),
                reason: "activationIncomplete",
            });
        }
        Ok(if receipt["state"] == "blocked" {
            ActivationOutcome::Blocked {
                activation_id: Some(activation.to_owned()),
                error_code: [
                    "credentialHostRestartRequired",
                    "storageLocked",
                    "storageAuthorizationRequired",
                    "migrationBlocked",
                    "workspaceMissing",
                ]
                .into_iter()
                .find(|code| receipt["error"]["code"].as_str() == Some(*code)),
                reason: "activationIncomplete",
            }
        } else {
            ActivationOutcome::Pending {
                activation_id: Some(activation.to_owned()),
                reason: "activationIncomplete",
            }
        })
    }
    pub(super) async fn wait_live_ensure_if_any(
        &self,
        id: &str,
        deadline: tokio::time::Instant,
    ) -> Result<Option<(String, bool, bool)>> {
        let live = {
            self.slots
                .borrow()
                .get(id)
                .and_then(|slot| slot.live_ensure.clone())
        };
        let Some(live) = live else {
            return Ok(None);
        };
        let finished = wait_watch_true(&live.done, deadline).await;
        let admitted = live.admitted.get() || self.receipt(&live.request_id)?.is_some();
        Ok(Some((live.request_id, finished, admitted)))
    }
    /// 等待已在运行或正在启动的项目建立共享连接；绝不为只读查询唤醒已停止或正在空闲回收的项目。
    pub(super) async fn wait_running_project(
        self: &Rc<Self>,
        id: &str,
        deadline: tokio::time::Instant,
    ) -> Result<bool> {
        if self.schedules.connections.shared_identity(self, id).is_ok() {
            return Ok(true);
        }
        let stopped_or_stopping = || {
            self.slots.borrow().get(id).is_none_or(|slot| {
                slot.live_idle_stop.is_some()
                    || matches!(slot.state.as_str(), "stopping" | "stopped")
            })
        };
        if stopped_or_stopping() {
            return Ok(false);
        }
        if let Some((_, finished, _)) = self.wait_live_ensure_if_any(id, deadline).await?
            && (!finished || stopped_or_stopping())
        {
            return Ok(false);
        }
        let Some(generation) = self.ready_generation(id) else {
            return Ok(false);
        };
        Ok(self
            .schedules
            .connections
            .ready_until(self, id, &generation, deadline)
            .await
            .is_ok()
            && self.ready_generation(id).as_deref() == Some(generation.as_str())
            && !stopped_or_stopping())
    }
    /// 规范普通唤醒入口：合并同项目在途启动、等待已有代际共享连接、并在安全边界内衔接 `ifIdle` 休眠。
    /// 显式恢复调度与崩溃遗留的 UNKNOWN 回执仍严格按原回执语义处理，绝不重放未知启动。
    pub(super) async fn activate_project_normal(
        self: &Rc<Self>,
        id: &str,
        deadline: tokio::time::Instant,
    ) -> Result<ActivationOutcome> {
        worktree_catalog::lifecycle::allow_activation(self, id)?;
        const MAX_ROUNDS: usize = 4;
        for _ in 0..MAX_ROUNDS {
            self.admission()?;
            // 仅对活跃的 `ifIdle` 自动休眠等待交接；调度资源刷新等其他停止不抢占。
            // 先在同步块内拷贝句柄并释放 slots 借用，避免 `if let` 临时 Ref 跨越 `.await`。
            let idle_stop = self.slots.borrow().get(id).and_then(|slot| {
                let stop = slot.live_idle_stop.as_ref()?;
                let same_generation = slot
                    .service
                    .as_ref()
                    .is_none_or(|service| service.identity.generation == stop.service_generation);
                same_generation.then(|| stop.clone())
            });
            if let Some(idle_stop) = idle_stop {
                if !wait_watch_true(&idle_stop.done, deadline).await {
                    return Ok(ActivationOutcome::Pending {
                        activation_id: None,
                        reason: "activationIncomplete",
                    });
                }
                self.admission()?;
                if let Some(receipt) = self.reconcile(&idle_stop.request_id).await?
                    && !ReceiptState::settled(ReceiptState::of(&receipt))
                {
                    return Ok(ActivationOutcome::Pending {
                        activation_id: None,
                        reason: "activationIncomplete",
                    });
                }
                continue;
            }
            if let Some((request_id, finished, admitted)) =
                self.wait_live_ensure_if_any(id, deadline).await?
            {
                if !finished {
                    return Ok(ActivationOutcome::Pending {
                        activation_id: admitted.then_some(request_id),
                        reason: "activationIncomplete",
                    });
                }
                self.admission()?;
                if let Some(record) = self.receipt(&request_id)? {
                    return self
                        .finish_activation_receipt(id, &request_id, &record.receipt, deadline)
                        .await;
                }
                continue;
            }
            if let Some(generation) = self.ready_generation(id) {
                let connected = self
                    .schedules
                    .connections
                    .ready_until(self, id, &generation, deadline)
                    .await;
                if connected.is_ok()
                    && self.ready_generation(id).as_deref() == Some(generation.as_str())
                {
                    return Ok(ActivationOutcome::Ready {
                        service_generation: generation,
                        activation_id: None,
                    });
                }
                let can_handoff = tokio::time::Instant::now() < deadline
                    && self.admission().is_ok()
                    && self.slots.borrow().get(id).is_some_and(|slot| {
                        slot.live_idle_stop.is_some()
                            || slot.state == "stopped"
                            || (slot.state == "ready"
                                && slot.service.as_ref().is_some_and(|service| {
                                    service.identity.generation != generation
                                }))
                    });
                if can_handoff {
                    continue;
                }
                return Ok(ActivationOutcome::Pending {
                    activation_id: None,
                    reason: "activationIncomplete",
                });
            }
            // 启动是 Host 拥有的幂等资源操作。崩溃遗留或无活跃任务的未决回执只核对原 ensure，不重放未知启动。
            for (_, record) in self.pending_operations(id)? {
                if record.receipt["method"] == "project.ensure"
                    && record.receipt["projectId"] == id
                    && !record.settled()
                {
                    let request = record.receipt["requestId"]
                        .as_str()
                        .context("CORE_UNAVAILABLE")?;
                    let receipt = self.reconcile(request).await?.context("CORE_UNAVAILABLE")?;
                    return self
                        .finish_activation_receipt(id, request, &receipt, deadline)
                        .await;
                }
            }
            // 单线程 LocalSet 内同步登记活跃启动，覆盖“等待准入”与“已准入执行”两个阶段，避免并发重复受理。
            let activation = uuid::Uuid::new_v4().to_string();
            let live_guard = self.install_live_ensure(id, &activation)?;
            let live_entry = live_guard.entry.clone();
            let run = self.ensure_from_gateway_tracked(
                Ensure {
                    request_id: activation.clone(),
                    expected_generation: self.identity.generation.clone(),
                    project_id: id.to_owned(),
                    launch_inputs: None,
                    credentials: Default::default(),
                    no_auto_restart: false,
                    resume_scheduling: false,
                },
                Some(live_guard),
            );
            let outcome = match tokio::time::timeout_at(deadline, run).await {
                Ok(result) => result,
                Err(_) => {
                    let admitted =
                        live_entry.admitted.get() || self.receipt(&activation)?.is_some();
                    return Ok(ActivationOutcome::Pending {
                        activation_id: admitted.then_some(activation),
                        reason: "activationIncomplete",
                    });
                }
            };
            if let Some(record) = self.receipt(&activation)? {
                return self
                    .finish_activation_receipt(id, &activation, &record.receipt, deadline)
                    .await;
            }
            outcome?;
            anyhow::bail!("CORE_UNAVAILABLE");
        }
        Ok(ActivationOutcome::Pending {
            activation_id: None,
            reason: "activationIncomplete",
        })
    }
    async fn ensure_from_gateway_tracked(
        self: &Rc<Self>,
        input: Ensure,
        live: Option<LiveEnsureGuard>,
    ) -> Result<Value> {
        let live = match live {
            Some(guard) => Some(guard),
            None => self
                .install_live_ensure(&input.project_id, &input.request_id)
                .ok(),
        };
        let (guard, digest, previous) = self
            .admit_ensure(&input, false, None, live.as_ref().map(|g| &g.entry))
            .await?;
        if let Some(previous) = previous {
            return previous_result(previous);
        }
        // 受理之后由 Host 持有原项目锁、活跃启动登记和回执。Renderer 重载只撤回等待结果的连接。
        let host = self.clone();
        tokio::task::spawn_local(async move {
            let _guard = guard;
            let _live = live;
            host.finish_ensure(&input, false, &digest).await
        })
        .await
        .context("project activation task failed")?
    }
    async fn ensure_generation(
        &self,
        input: Ensure,
        scheduled: bool,
        service_generation: Option<&str>,
    ) -> Result<Value> {
        let (_guard, digest, previous) = self
            .admit_ensure(&input, scheduled, service_generation, None)
            .await?;
        if let Some(previous) = previous {
            return previous_result(previous);
        }
        let _live = self.install_scoped_live_ensure(&input.project_id, &input.request_id);
        self.finish_ensure(&input, scheduled, &digest).await
    }
    async fn admit_ensure(
        &self,
        input: &Ensure,
        scheduled: bool,
        service_generation: Option<&str>,
        live: Option<&LiveEnsure>,
    ) -> Result<(OwnedRwLockWriteGuard<()>, String, Option<Value>)> {
        self.generation(&input.expected_generation)?;
        self.admission()?;
        let guard = self.gate(&input.project_id)?.write_owned().await;
        self.admission()?;
        worktree_catalog::lifecycle::allow_activation(self, &input.project_id)?;
        if let Some(generation) = service_generation {
            let instance = Self::service_id(&self.slots.borrow()[&input.project_id].registration);
            let service = areal_local_service::status(&self.home, &instance).await?;
            ensure!(
                service.identity.generation == generation && service.state == State::Stopped,
                error(
                    "scheduleResourcesChanged",
                    "original Core must be stopped before schedule resources are applied"
                )
            );
        }
        if scheduled && self.schedules.suppressed(&input.project_id) {
            return Err(error(
                "schedulingSuppressed",
                "project scheduling was stopped",
            ));
        }
        // 交互唤醒可以复用暂停调度的连接，但仍须检查保存的启动输入是否已完成迁移。
        if (scheduled || live.is_some()) && self.schedules.known_import_blocked(&input.project_id) {
            return Err(error(
                "scheduleImportUnavailable",
                "legacy scheduling import is unresolved",
            ));
        }
        if scheduled || live.is_some() {
            self.registry.assert_scheduling_available(
                &self.slots.borrow()[&input.project_id].registration,
            )?;
        }
        if self.receipt(&input.request_id)?.is_none() {
            self.reconcile_related_idle_locked(&input.project_id, &input.request_id)
                .await?;
            self.reconcile_pending_blockers_locked(&input.project_id, &input.request_id)
                .await?;
            self.check_pending(
                &input.project_id,
                &input.request_id,
                PendingIntent::Activate,
            )
            .await?;
            self.admission()?;
        }
        let origin = if live.is_some() {
            "activation"
        } else if scheduled {
            "schedule"
        } else if input.resume_scheduling {
            "resume"
        } else {
            "local"
        };
        let (digest, previous) = self.accepted_from(
            &input.request_id,
            "project.ensure",
            input,
            &input.project_id,
            origin,
        )?;
        if let Some(live) = live {
            live.admitted.set(true);
        }
        self.apply_scheduling_intent(&input.request_id)?;
        // 先核对原请求摘要。相同参数才允许在已持有的项目锁内重读和结算。
        let previous = if previous.is_some() {
            let mut op = self
                .receipt(&input.request_id)?
                .context("missing activation receipt")?;
            self.reconcile_ensure_locked(&input.request_id, &mut op)
                .await?;
            Some(op.receipt)
        } else {
            None
        };
        Ok((guard, digest, previous))
    }
    async fn finish_ensure(&self, input: &Ensure, scheduled: bool, digest: &str) -> Result<Value> {
        let result = self.ensure_inner(input).await;
        if let Err(cause) = &result {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            let refused_reuse = slot.state == "ready"
                && slot.service.is_some()
                && cause
                    .downcast_ref::<wire::Error>()
                    .is_some_and(|e| e.code == "configurationConflict");
            if !refused_reuse {
                slot.state = "unavailable".into();
            }
        }
        let result = self.finish_mutation(&input.request_id, digest, result);
        if !scheduled && input.launch_inputs.is_some() {
            self.schedules.wake.notify_one();
        }
        result
    }
    fn begin_project_activation(
        &self,
        project: &str,
        fingerprint: &str,
        current: Option<&Service>,
        model_catalog_managed: bool,
    ) {
        {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(project).unwrap();
            // 重复确认同一已运行服务不能撤销它的共享连接；实际启动和配置变化仍进入 starting。
            let reusing_ready = current.is_some_and(|service| {
                service.state == State::Ready
                    && service.owner.as_ref() == Some(&self.owner())
                    && service.identity.config_fingerprint == fingerprint
                    && slot.state == "ready"
                    && !slot.uncertain_start
                    && slot.writer.is_some()
                    && slot.service.as_ref().is_some_and(|previous| {
                        previous.identity == service.identity && previous.owner == service.owner
                    })
            });
            // 托管模型的同配置复用不会进入模型热更新超时重启；真正启动仍在 before_launch 设置围栏。
            slot.uncertain_start = !reusing_ready || !model_catalog_managed;
            if !reusing_ready {
                slot.idle.reset();
                slot.state = "starting".into();
            }
        }
        self.changed();
    }
    async fn ephemeral_service(
        &self,
        mut inputs: LaunchInputs,
        credentials: BTreeMap<String, String>,
        home: &std::path::Path,
        lifetime: &OwnerLifetime,
    ) -> Result<Service> {
        // The Host chooses both the identity and storage. Never reuse or publish a
        // workspace binding, even when another client has this workspace open.
        let data_dir = home.join("state");
        inputs.options.data_dir = Some(data_dir.clone());
        let registration = ProjectRegistration {
            project_id: uuid::Uuid::new_v4().to_string(),
            workspace: inputs.workspace.clone(),
            data_dir,
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        let input = Ensure {
            no_auto_restart: true,
            resume_scheduling: false,
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: self.identity.generation.clone(),
            project_id: registration.project_id.clone(),
            launch_inputs: Some(inputs),
            credentials,
        };
        self.launch_project(&input, registration, Some((home, lifetime)))
            .await?
            .service
            .context("missing ephemeral service")
    }

    async fn ensure_inner(&self, input: &Ensure) -> Result<Value> {
        self.inventory()?;
        if self.registry.unpublished_reserved(&input.project_id)? {
            return Err(error(
                "migrationBlocked",
                "project is reserved by an unpublished GUI import",
            ));
        }
        let registration = self.slots.borrow()[&input.project_id].registration.clone();
        Ok(serde_json::to_value(
            self.launch_project(input, registration, None).await?,
        )?)
    }

    async fn launch_project(
        &self,
        input: &Ensure,
        registration: ProjectRegistration,
        temporary: Option<(&std::path::Path, &OwnerLifetime)>,
    ) -> Result<OpenResult> {
        let service_home = temporary.map_or(self.home.as_path(), |(home, _)| home);
        // 缺失工作区必须在派发前留下明确拒绝，不能让启动输入读取失败掩盖原原因。
        ensure!(
            registration.workspace.try_exists()?,
            error("workspaceMissing", "registered workspace is missing")
        );
        // 在读取任何槽或更新项目缓存前拒绝冲突，保留运行实例的完整凭据视图。
        let overrides: BTreeMap<_, _> = input
            .credentials
            .iter()
            .filter(|(name, value)| {
                name.starts_with("AREAL_CREDENTIAL_")
                    && !value.trim().is_empty()
                    && value.bytes().all(|b| (0x20..=0x7e).contains(&b))
            })
            .map(|(name, value)| (name.clone(), storage::digest(value.as_bytes())))
            .collect();
        let service_id = Self::service_id(&registration);
        let directory = storage::registry(service_home, &service_id)?;
        let previous = storage::read_optional::<Service>(&directory.join("service.json"))?;
        let current = if let Some(previous) = &previous {
            ensure!(
                previous.identity.data_dir == registration.data_dir
                    && previous.identity.workspace == registration.workspace
                    && previous.identity.service_id == service_id,
                error(
                    "migrationBlocked",
                    "service identity differs from registered project"
                )
            );
            if let Some(Owner::Host {
                host_id,
                generation,
            }) = &previous.owner
            {
                ensure!(
                    host_id == &self.identity.host_id && uuid::Uuid::parse_str(generation).is_ok(),
                    error(
                        "migrationBlocked",
                        "service belongs to another Host identity"
                    )
                );
            }
            Some(
                areal_local_service::activation_status(&self.home, previous, &self.owner())
                    .await
                    .map_err(|cause| {
                        error(
                            "migrationBlocked",
                            format!("cannot inspect existing service {service_id}: {cause:#}"),
                        )
                    })?,
            )
        } else {
            None
        };
        if current.as_ref().is_some_and(|s| s.state == State::Ready)
            && self.slots.borrow()[&input.project_id].active_overrides != overrides
        {
            return Err(error(
                "configurationConflict",
                format!(
                    "{}: credential override changed. Restart the idle service or use a separate data directory.",
                    areal_local_service::CONFIGURATION_CONFLICT
                ),
            ));
        }
        let saved_path = self
            .home
            .join("host/launch")
            .join(storage::digest(input.project_id.as_bytes()))
            .join("inputs.json");
        let (mut inputs, using_saved_inputs) = match &input.launch_inputs {
            Some(v) => (v.clone(), false),
            None => match storage::read_optional(&saved_path)? {
                Some(inputs) => (inputs, true),
                None => (
                    project_inputs::missing_inputs(self, &registration).await?,
                    false,
                ),
            },
        };
        let uses_shared_host_config = self.uses_shared_config(&registration, &inputs);
        if uses_shared_host_config && inputs.config_home.join("config.toml").exists() {
            let (config, _) = areal_config::load_service_config(&areal_config::ConfigInputs {
                cwd: inputs.cwd.clone(),
                homedir: inputs.homedir.clone(),
                config_file: Some(inputs.config_home.join("config.toml")),
                overrides: areal_config::ConfigOverrides {
                    data_dir: Some(registration.data_dir.clone()),
                    ..Default::default()
                },
                ..Default::default()
            })?;
            for name in config.model.api_key_env.iter().chain(
                config
                    .model_catalog
                    .iter()
                    .filter_map(|provider| provider.api_key_env.as_ref()),
            ) {
                if name.starts_with("AREAL_CREDENTIAL_") && !inputs.credential_names.contains(name)
                {
                    inputs.credential_names.push(name.clone());
                }
            }
        } else if matches!(registration.source, crate::ProjectSource::Gui { .. }) {
            let mut cfg_inputs = launch::config_inputs(&self.home, &inputs, &BTreeMap::new());
            cfg_inputs.overrides.data_dir = Some(registration.data_dir.clone());
            if let Ok((config, _)) = areal_config::load_service_config(&cfg_inputs) {
                for name in config.model.api_key_env.iter().chain(
                    config
                        .model_catalog
                        .iter()
                        .filter_map(|provider| provider.api_key_env.as_ref()),
                ) {
                    if name.starts_with("AREAL_CREDENTIAL_")
                        && !inputs.credential_names.contains(name)
                    {
                        inputs.credential_names.push(name.clone());
                    }
                }
            }
        }
        // 外部配置不借用项目凭据。未指定配置文件时，已发布的项目绑定独立于默认配置目录。
        let external_config = !uses_shared_host_config
            && (inputs.config_path.is_some() || inputs.options.config.is_some());
        let bound_source =
            if external_config && matches!(registration.source, crate::ProjectSource::Cli) {
                None
            } else {
                self.registry.credential_source(&registration)?
            };
        let project_bound = bound_source.is_some();
        let credential_source = match bound_source {
            Some(source) => Some(source),
            None => self
                .registry
                .fallback_credential_source(&registration, uses_shared_host_config)?,
        };
        if (uses_shared_host_config
            || matches!(registration.source, crate::ProjectSource::Gui { .. }))
            && let Some(source) = &credential_source
        {
            let network = self.gateway.workbench.model_network(self, source).await?;
            crate::network::apply_model_proxy(network, &mut inputs.environment);
        }
        let environment_credentials = self.gateway.workbench.project_environment_credentials(
            &registration,
            credential_source.as_deref(),
            &mut inputs.credential_names,
        );
        if let Some(source) = &credential_source
            && self.registry.vault.subscription_owner(source)?.is_some()
            && !inputs
                .credential_names
                .iter()
                .any(|name| name == "AREAL_CREDENTIAL_areal_openai")
        {
            inputs
                .credential_names
                .push("AREAL_CREDENTIAL_areal_openai".into());
        }
        launch::validate(&inputs, &registration)?;
        ensure!(
            input
                .credentials
                .keys()
                .all(|k| inputs.credential_names.contains(k)),
            "invalidRequest: credentials must be named by launch inputs"
        );

        let provider_inputs = launch::config_inputs(&self.home, &inputs, &BTreeMap::new());
        let bindings = || {
            if uses_shared_host_config {
                self.registry
                    .provider_bindings(&provider_inputs, credential_source.as_deref())
            } else {
                Ok(Default::default())
            }
        };
        let providers = bindings()?;
        let mut issues = BTreeMap::new();
        let mut deferred_credentials = BTreeSet::new();
        let mut imported_credentials = BTreeMap::new();
        let mut pending_credentials = Vec::new();
        for name in &inputs.credential_names {
            if let Some(slot) = providers.slots.get(name) {
                if !overrides.contains_key(name) {
                    match slot.read(&self.registry.vault).await {
                        Ok(value) => {
                            imported_credentials
                                .insert(name.clone(), value.as_str().map(str::to_owned));
                        }
                        Err(e) => {
                            issues.insert(
                                name.clone(),
                                e.downcast_ref::<wire::Error>()
                                    .map_or("unknown", |e| e.code),
                            );
                        }
                    }
                }
                continue;
            }
            if let Some(reason) = providers.unavailable.get(name) {
                use crate::CredentialBinding::*;
                let code = match reason {
                    TargetChanged => "targetChanged",
                    MultiSourceConflict => "multiSourceConflict",
                    MigrationPending => "migrationPending",
                    InvalidMetadata => "invalidMetadata",
                    MissingEnv => "credentialMissing",
                    NotRequired | Env | VaultBoundUnverified => "unknown",
                };
                issues.insert(name.clone(), code);
                continue;
            }
            if let Some(source) = &credential_source
                && name.starts_with("AREAL_CREDENTIAL_")
            {
                // 项目绑定的缓存仍须跟踪 Vault 更新和撤销，调用方覆盖值仅用于本次启动。
                if !project_bound && overrides.contains_key(name) {
                    continue;
                }
                let credential_slot = crate::vault::Slot::model(source, name);
                if self.registry.vault.slot_in_flight(&credential_slot) {
                    issues.insert(name.clone(), "storageBusy");
                    deferred_credentials.insert(name.clone());
                    continue;
                }
                pending_credentials.push((source.clone(), name.clone()));
            }
        }
        // 多服务凭证并发读取，避免冷启动时受串行 Keychain 往返累加拖慢。
        let credential_results =
            futures_util::future::join_all(pending_credentials.into_iter().map(
                |(source, name)| async move {
                    let outcome = self
                        .registry
                        .credential_for_source_async(&source, &name)
                        .await;
                    (name, outcome)
                },
            ))
            .await;
        for (name, outcome) in credential_results {
            let credential = match outcome {
                Ok(value) => value,
                Err(cause) => {
                    let code = cause
                        .downcast_ref::<wire::Error>()
                        .map_or("unknown", |e| e.code);
                    issues.insert(name.clone(), code);
                    if code == "migrationPending" {
                        deferred_credentials.insert(name);
                        continue;
                    }
                    None
                }
            };
            imported_credentials.insert(name, credential);
        }
        let check_bindings = || -> Result<()> {
            ensure!(
                providers == bindings()?,
                error(
                    "configurationConflict",
                    "provider binding changed during activation"
                )
            );
            Ok(())
        };
        check_bindings()?;
        let mut credentials: BTreeMap<_, _> = {
            let mut slots = self.slots.borrow_mut();
            let mut transient;
            let slot = if temporary.is_some() {
                transient = Slot::imported(registration.clone());
                &mut transient
            } else {
                slots.get_mut(&input.project_id).unwrap()
            };
            for name in std::mem::take(&mut slot.imported_credentials) {
                if deferred_credentials.contains(&name) {
                    slot.imported_credentials.insert(name);
                } else {
                    slot.credentials.remove(&name);
                }
            }
            slot.credentials.extend(
                input
                    .credentials
                    .iter()
                    .filter(|(name, _)| !name.starts_with("AREAL_CREDENTIAL_"))
                    .map(|(name, value)| (name.clone(), value.clone())),
            );
            for (name, value) in imported_credentials {
                if let Some(value) = value {
                    slot.imported_credentials.insert(name.clone());
                    slot.credentials.insert(name, value);
                } else {
                    slot.credentials.remove(&name);
                }
            }
            slot.credentials
                .iter()
                .filter(|(name, _)| !deferred_credentials.contains(*name))
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect()
        };
        for name in overrides.keys() {
            issues.remove(name);
            credentials.insert(name.clone(), input.credentials[name].clone());
        }
        // 在途或迁移中凭据只从本次启动投影暂缓，历史启动不清除缓存或改写原回执。
        inputs
            .credential_names
            .retain(|name| !deferred_credentials.contains(name) || overrides.contains_key(name));
        let stopped = current
            .as_ref()
            .is_none_or(|service| service.state == State::Stopped);
        if temporary.is_none()
            && inputs.schedule_preparation.is_none()
            && (matches!(registration.source, crate::ProjectSource::Gui { .. })
                || uses_shared_host_config)
        {
            // 只有原请求决定启动权限，补全调度描述失败不能拒绝原本合法的启动。
            if let Err(cause) = project_inputs::recover_schedule_preparation(
                self,
                &registration,
                &mut inputs,
                stopped,
                using_saved_inputs,
            )
            .await
            {
                execution_preparation::trace_failure("gui.schedule.recovery", &cause);
            }
            self.admission()?;
        } else if using_saved_inputs && stopped {
            project_inputs::refresh_saved_configuration(self, &registration, &mut inputs).await?;
        }
        // 仅在最后一次校验后注入，不能落进跨连接的槽缓存。
        let live = self.gateway.workbench.project_environment_credentials(
            &registration,
            credential_source.as_deref(),
            &mut Vec::new(),
        );
        for (name, value) in environment_credentials {
            if live.get(&name) == Some(&value)
                && !providers.slots.contains_key(&name)
                && !providers.unavailable.contains_key(&name)
                && !input.credentials.contains_key(&name)
            {
                credentials.insert(name, value);
            }
        }
        let prepare = launch::prepare_activation_task(
            service_home,
            &self.bin,
            &registration,
            &inputs,
            &credentials,
        )?;
        let mut prepared = tokio::task::spawn_blocking(prepare)
            .await
            .context("project launch preparation failed")??;
        #[cfg(test)]
        if let Some(slot) = self.slots.borrow_mut().get_mut(&input.project_id) {
            slot.last_prepared_inputs = Some(prepared.saved.clone());
            slot.last_credential_issues = issues.clone();
        }
        if let Some(context) = prepared.spec.context.as_mut() {
            for (name, code) in issues {
                context.environment.insert(
                    areal_engine::model::credential_issue_key(&name).into(),
                    code.into(),
                );
            }
        }
        prepared.spec.owner = Some(self.owner());
        if let Some((_, lifetime)) = temporary {
            self.admission()?;
            prepared.spec.ephemeral = true;
            let service = areal_local_service::ensure_with_lifetime_checked(
                &prepared.spec,
                lifetime,
                true,
                |_, _| anyhow::bail!("unexpected ephemeral restart"),
                check_bindings,
            )
            .await?;
            return Ok(OpenResult {
                project: ProjectStatus {
                    registration,
                    state: "ready".into(),
                    service: Some(service.clone()),
                    migration: None,
                    uses_shared_model_config: uses_shared_host_config,
                    schedule_activation_suppressed: false,
                    schedule_activation_error: None,
                },
                service: Some(service),
            });
        }
        let launch_generation = uuid::Uuid::new_v4().to_string();
        prepared.spec.launch_grant = Some((input.request_id.clone(), launch_generation.clone()));
        let spec = &prepared.spec;
        // 目标和派发标记必须同一次落盘，且后续启动不能覆盖已经记录的迁移回执。
        let mark_dispatch = |restart: Option<(&Service, &str)>| -> Result<()> {
            let mut target = json!({"continuousLaunch":true,"serviceId":spec.service_id,"fingerprint":spec.fingerprint,"owner":self.owner(),"registration":registration,"previousService":previous,"components":spec.components});
            if let Some((service, request)) = restart {
                ensure!(
                    previous.as_ref().is_some_and(
                        |old| old.identity == service.identity && old.owner == service.owner
                    ),
                    error(
                        "migrationBlocked",
                        "service identity changed before automatic restart"
                    )
                );
                target["restartRequestId"] = json!(request);
            }
            self.mark_ensure_dispatch(input, target)
        };
        if let Some(service) = current
            .as_ref()
            .filter(|s| s.state == State::Ready || s.state == State::Stopping)
        {
            if service.owner.is_none() {
                mark_dispatch(None)?;
                let migration_id = uuid::Uuid::new_v4().to_string();
                let migration = json!({"serviceId":service.identity.service_id,"generation":service.identity.generation,"phase":"draining","requestId":migration_id});
                {
                    let mut slots = self.slots.borrow_mut();
                    let slot = slots.get_mut(&input.project_id).unwrap();
                    slot.migration = Some(migration.clone());
                    slot.service = Some(service.clone());
                    slot.state = "legacyPending".into();
                }
                let mut operation = self.receipt(&input.request_id)?.unwrap();
                operation.receipt["migration"] = migration;
                self.save(&input.request_id, &operation.digest, &operation.receipt)?;
                let stopped = areal_local_service::stop_operation(
                    &self.home,
                    &spec.service_id,
                    &service.identity.generation,
                    &migration_id,
                    false,
                )
                .await?;
                let stopped = self
                    .wait_stop(
                        &spec.service_id,
                        &service.identity.generation,
                        &migration_id,
                        stopped,
                    )
                    .await?;
                let phase = if stopped.state == StopOperationState::Blocked {
                    "legacyPending"
                } else if stopped.state == StopOperationState::Completed {
                    "oldStopped"
                } else {
                    "draining"
                };
                self.slots
                    .borrow_mut()
                    .get_mut(&input.project_id)
                    .unwrap()
                    .migration
                    .as_mut()
                    .unwrap()["phase"] = json!(phase);
                let mut journal = self.receipt(&input.request_id)?.unwrap();
                journal.receipt["migration"]["phase"] = json!(phase);
                journal.receipt["migration"]["receipt"] = serde_json::to_value(&stopped)?;
                self.save(&input.request_id, &journal.digest, &journal.receipt)?;
                if stopped.state != StopOperationState::Completed {
                    let slots = self.slots.borrow();
                    let slot = &slots[&input.project_id];
                    return Ok(OpenResult {
                        project: ProjectStatus {
                            uses_shared_model_config: uses_shared_host_config,
                            schedule_activation_suppressed: self
                                .schedules
                                .suppressed(&input.project_id),
                            schedule_activation_error: self.schedules.error(&input.project_id),
                            registration: registration.clone(),
                            state: "legacyPending".into(),
                            service: None,
                            migration: slot.migration.clone(),
                        },
                        service: None,
                    });
                }
            } else if service.owner.as_ref() != Some(&self.owner()) {
                return Err(error(
                    "migrationBlocked",
                    "previous lifecycle owner has not completed cleanup",
                ));
            }
        }
        self.begin_project_activation(
            &input.project_id,
            &spec.fingerprint,
            current.as_ref(),
            spec.model_catalog_managed,
        );
        let (lifetime, new_writer) = {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            if let Some(lifetime) = &slot.lifetime {
                (lifetime.clone(), false)
            } else {
                let (writer, lifetime) = OwnerLifetime::pair()?;
                let lifetime = Rc::new(lifetime);
                slot.writer = Some(writer);
                slot.lifetime = Some(lifetime.clone());
                (lifetime, true)
            }
        };
        let activation_checked = std::cell::Cell::new(false);
        let inputs_committed = std::cell::Cell::new(false);
        let before_launch = || -> Result<()> {
            check_bindings()?;
            self.slots
                .borrow_mut()
                .get_mut(&input.project_id)
                .unwrap()
                .uncertain_start = true;
            let descriptor: Option<Service> =
                storage::read_optional(&directory.join("service.json"))?;
            ensure!(
                descriptor.as_ref().map(|s| (&s.identity, &s.owner))
                    == previous.as_ref().map(|s| (&s.identity, &s.owner)),
                error(
                    "migrationBlocked",
                    "service identity changed before launch; retry activation"
                )
            );
            // 旧 Core 已停止、即将启动新代际时再落盘 inputs.json，防止换代被拒时覆写仍在运行的旧代际配置。
            mark_dispatch(None)?;
            self.launch_handoff(&input.request_id, &launch_generation, false)?;
            prepared.commit_inputs()?;
            self.launch_handoff(&input.request_id, &launch_generation, true)?;
            self.slots
                .borrow_mut()
                .get_mut(&input.project_id)
                .unwrap()
                .active_overrides = overrides.clone();
            inputs_committed.set(true);
            activation_checked.set(true);
            Ok(())
        };
        let result = areal_local_service::ensure_with_lifetime_checked(
            &prepared.spec,
            &lifetime,
            input.no_auto_restart,
            |service, request| mark_dispatch(Some((service, request))),
            &before_launch,
        )
        .await;
        let startup_cleanup = if result.is_err() {
            if let Some(record) = self.receipt(&input.request_id)? {
                self.verified_startup_cleanup(&record, &input.project_id)?
            } else {
                false
            }
        } else {
            false
        };
        if startup_cleanup {
            let mut record = self
                .receipt(&input.request_id)?
                .context("missing activation receipt after startup cleanup")?;
            record.receipt["state"] = json!(ReceiptState::Blocked);
            record.receipt["error"] = json!({
                "code":"activationInterrupted",
                "message":"Engine failed before project publication; cleanup is confirmed"
            });
            self.save(&input.request_id, &record.digest, &record.receipt)?;
        }
        if startup_cleanup
            && current
                .as_ref()
                .is_none_or(|previous| previous.state != State::Ready)
        {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            slot.uncertain_start = false;
            if new_writer {
                slot.writer = None;
                slot.lifetime = None;
            }
        }
        if !activation_checked.get()
            && !startup_cleanup
            && current
                .as_ref()
                .is_none_or(|previous| previous.state != State::Ready)
        {
            // 只回收本次分配且尚未交给服务的写端。既有服务和任何可能派发的请求继续持有原写端。
            let unused = new_writer
                && result.is_err()
                && self
                    .receipt(&input.request_id)?
                    .is_some_and(|op| op.evidence["stage"] == "preparing" || startup_cleanup);
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            slot.uncertain_start = false;
            if unused {
                slot.writer = None;
                slot.lifetime = None;
            }
        }
        if result.is_err()
            && let Ok(service) =
                areal_local_service::status(&self.home, &prepared.spec.service_id).await
        {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            if service.state == State::Ready
                && slot
                    .service
                    .as_ref()
                    .is_some_and(|previous| previous.identity == service.identity)
            {
                slot.uncertain_start = false;
            }
        }
        let service = result?;
        ensure!(
            service.owner.as_ref() == Some(&self.owner()),
            "invalid Host owner after launch"
        );
        if !inputs_committed.get()
            && service.identity.config_fingerprint == prepared.spec.fingerprint
        {
            mark_dispatch(None)?;
            prepared.commit_inputs()?;
        }
        let project = ProjectStatus {
            uses_shared_model_config: uses_shared_host_config,
            schedule_activation_suppressed: self.schedules.suppressed(&input.project_id),
            schedule_activation_error: self.schedules.error(&input.project_id),
            registration,
            state: "ready".into(),
            service: Some(service.clone()),
            migration: None,
        };
        {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(&input.project_id).unwrap();
            slot.service = Some(service.clone());
            slot.state = "ready".into();
            slot.uncertain_start = false;
            slot.migration = None;
        }
        Ok(OpenResult {
            project,
            service: Some(service),
        })
    }
    // 迁移沿用原停机子请求，只有监督进程的同代回执可以结束排空。
    async fn reconcile_migration_locked(&self, id: &str, record: &mut Operation) -> Result<()> {
        if let Some(migration) = record.receipt.get("migration").cloned()
            && migration["phase"] == "draining"
            && let Some(operation) = areal_local_service::operation(
                &self.home,
                migration["serviceId"]
                    .as_str()
                    .context("migration serviceId")?,
                migration["generation"]
                    .as_str()
                    .context("migration generation")?,
                migration["requestId"]
                    .as_str()
                    .context("migration requestId")?,
            )
            .await?
        {
            record.receipt["migration"]["receipt"] = serde_json::to_value(&operation)?;
            if operation.state == StopOperationState::Completed {
                record.receipt["migration"]["phase"] = json!("oldStopped");
                record.receipt["state"] = json!(ReceiptState::Blocked);
            }
            if operation.state == StopOperationState::Blocked {
                record.receipt["migration"]["phase"] = json!("legacyPending");
                record.receipt["state"] = json!(ReceiptState::Blocked);
            }
            self.save(id, &record.digest, &record.receipt)?;
        }
        Ok(())
    }

    async fn cleanup_proof(&self, service: &Service) -> Result<()> {
        // 历史操作仍须精确回执才能结算，独占锁仅证明下一代可以启动。
        ensure!(service.state == State::Stopped, "service is still draining");
        let directory = storage::registry(&self.home, &service.identity.service_id)?;
        if let Some(proof) =
            storage::read_optional::<storage::CleanupReceipt>(&directory.join("cleanup.json"))?
            && proof.version == VERSION
            && proof.identity == service.identity
            && proof.owner == service.owner
            && proof.cleanup_confirmed
        {
            return Ok(());
        }
        if let Some(proof) =
            storage::read_optional::<storage::CrashReceipt>(&directory.join("crash.json"))?
            && proof.version == VERSION
            && proof.identity == service.identity
            && proof.owner == service.owner
            && proof.cleanup_confirmed
        {
            return Ok(());
        }
        for path in storage::json_records(&directory.join("operations"), false)? {
            let receipt: storage::StopReceipt = storage::read(&path)?;
            if receipt.service.identity == service.identity
                && receipt.service.owner == service.owner
                && receipt.cleanup_confirmed
                && let Some(operation) = areal_local_service::operation(
                    &self.home,
                    &service.identity.service_id,
                    &service.identity.generation,
                    &receipt.operation.request_id,
                )
                .await?
                && operation.state == StopOperationState::Completed
            {
                return Ok(());
            }
        }
        Err(error(
            "migrationBlocked",
            "original generation has no confirmed Runtime cleanup receipt",
        ))
    }
    fn previous_generation_stop(&self, receipt: &Value) -> bool {
        receipt["version"] == VERSION
            && receipt
                .get("method")
                .is_none_or(|method| method == "host.stop")
            && receipt.get("localRelay").is_none_or(Value::is_object)
            && receipt["hostId"] == self.identity.host_id
            && receipt["generation"].as_str().is_some_and(|generation| {
                generation != self.identity.generation && uuid::Uuid::parse_str(generation).is_ok()
            })
            && receipt["requestId"]
                .as_str()
                .is_some_and(|id| wire::request_id(id).is_ok())
            && receipt["projects"].is_array()
            && matches!(receipt["strategy"].as_str(), Some("ifIdle" | "cancel"))
            && ReceiptState::of(receipt).is_some()
    }

    async fn stop_target_superseded(
        &self,
        project_id: &str,
        service_id: &Value,
        generation: Option<&str>,
        allow_stopped: bool,
    ) -> Result<bool> {
        let Some(generation) = generation.filter(|g| uuid::Uuid::parse_str(g).is_ok()) else {
            return Ok(false);
        };
        let Some(registration) = self
            .slots
            .borrow()
            .get(project_id)
            .map(|slot| slot.registration.clone())
        else {
            return Ok(false);
        };
        let instance = Self::service_id(&registration);
        if service_id != &instance {
            return Ok(false);
        }
        let directory = storage::registry(&self.home, &instance)?;
        let service_path = directory.join("service.json");
        if !service_path.try_exists()? {
            return Ok(false);
        }
        let service: Service = storage::read(&service_path)?;
        Ok(service.identity.service_id == instance
            && service.identity.data_dir == registration.data_dir
            && service.identity.workspace == registration.workspace
            && matches!(&service.owner, Some(Owner::Host { host_id, .. }) if host_id == &self.identity.host_id)
            && (service.identity.generation != generation
                || allow_stopped
                    && areal_local_service::activation_status(&self.home, &service, &self.owner())
                        .await?
                        .state
                        == State::Stopped))
    }
    async fn find_pending_blocker(
        &self,
        project_id: &str,
        current: &str,
        intent: PendingIntent<'_>,
    ) -> Result<Option<Value>> {
        for (_, record) in self.pending_operations(project_id)? {
            if matches!(intent, PendingIntent::HostStopLocked(..))
                && (self.retired_global(&record) || self.retired(project_id, &record))
            {
                continue;
            }
            if record.receipt["requestId"] != current
                && let Some(targets) = record.receipt["projects"].as_array()
            {
                if record.receipt["method"] != "host.stop"
                    && !matches!(
                        record.receipt["strategy"].as_str(),
                        Some("ifIdle" | "cancel")
                    )
                {
                    return Ok(Some(
                        json!({"projectId":project_id,"requestId":record.receipt["requestId"],"reason":"unresolved composite operation"}),
                    ));
                }
                let prior_host_generation = record.receipt["generation"]
                    .as_str()
                    .is_some_and(|generation| generation != self.identity.generation);
                // 仅在目标服务已停止或被替换时放行后继，保留原代未结算回执。
                let allow_superseded = matches!(intent, PendingIntent::Activate)
                    || self.previous_generation_stop(&record.receipt)
                    || (prior_host_generation && self.stop_admission.app_run_id.is_some());
                for target in targets {
                    if !self.related_target(project_id, target)
                        || ReceiptState::settled(ReceiptState::of(&target["receipt"]))
                    {
                        continue;
                    }
                    if self.remapped_stop_retired(&record, target)? {
                        continue;
                    }
                    if allow_superseded
                        && self
                            .stop_target_superseded(
                                project_id,
                                &target["serviceId"],
                                target["serviceGeneration"].as_str(),
                                true,
                            )
                            .await?
                    {
                        continue;
                    }
                    return Ok(Some(json!({
                        "projectId": project_id,
                        "requestId": record.receipt["requestId"],
                        "state": record.receipt["state"],
                        "reason": "an earlier Host stop target must be reconciled before changing project lifecycle",
                    })));
                }
            }
            if record.receipt["requestId"] == current || record.receipt["projects"].is_array() {
                continue;
            }
            if record.receipt["projectId"] != project_id
                || record.evidence["schedulingIntentPending"] == true
                || ReceiptState::of(&record.receipt).is_none()
            {
                return Ok(Some(
                    json!({"projectId":project_id,"requestId":record.receipt["requestId"],"reason":"unresolved resource owner or scheduling intent"}),
                ));
            }
            if matches!(
                ReceiptState::of(&record.receipt),
                Some(
                    ReceiptState::AcceptedPending
                        | ReceiptState::AdmissionUnknown
                        | ReceiptState::SettlementIncomplete
                )
            ) {
                if let PendingIntent::HostStopLocked(_, guards) = intent {
                    match self
                        .inactive_ensure(project_id, &record, current, guards)
                        .await?
                    {
                        retirement::Retirement::Verified => continue,
                        retirement::Retirement::Unconfirmed => {
                            return Ok(Some(
                                json!({"projectId":project_id,"requestId":record.receipt["requestId"],"missingProofCategory":"cleanupUnconfirmed"}),
                            ));
                        }
                        retirement::Retirement::Blocked => {}
                    }
                }
                // 显式取消可接管未决轮换。旧轮换仅约束原服务，历史回执留作审计。
                let drain = record.receipt["method"] == "project.runtimeDrain";
                if drain
                    && matches!(
                        intent,
                        PendingIntent::Stop(StopStrategy::Cancel)
                            | PendingIntent::HostStopLocked(StopStrategy::Cancel, _)
                    )
                {
                    continue;
                }
                // A new stop may target a verified successor. Keep the old
                // generation's UNKNOWN receipt and never replay its request.
                let allow_stopped = matches!(intent, PendingIntent::Activate) || drain;
                if (allow_stopped
                    || record
                        .receipt
                        .get("method")
                        .is_none_or(|m| m == "project.stop"))
                    && record.receipt["version"] == VERSION
                    && serde_json::from_value::<StopStrategy>(record.receipt["strategy"].clone())
                        .is_ok()
                    && self
                        .stop_target_superseded(
                            project_id,
                            &record.receipt["serviceId"],
                            record.receipt["serviceGeneration"].as_str(),
                            allow_stopped,
                        )
                        .await?
                {
                    continue;
                }
                return Ok(Some(json!({
                    "projectId": project_id,
                    "requestId": record.receipt["requestId"],
                    "state": record.receipt["state"],
                    "serviceId": record.receipt["serviceId"],
                    "serviceGeneration": record.receipt["serviceGeneration"],
                    "reason": "an earlier project operation must be reconciled before activation",
                })));
            }
            if let Some(migration) = record.receipt.get("migration")
                && migration["phase"] == "draining"
            {
                return Ok(Some(json!({
                    "projectId": project_id,
                    "requestId": record.receipt["requestId"],
                    "state": "draining",
                    "reason": "legacy drain must be reconciled before activation",
                })));
            }
        }
        Ok(None)
    }

    /// 关联项目只有在能够立即取得其写锁且没有活跃 ensure 时才允许结算。
    /// 失败时保持原记录不变，由准入检查返回结构化 blocker。
    async fn reconcile_related_idle_locked(&self, project_id: &str, current: &str) -> Result<()> {
        for (path, mut record) in self.pending_operations(project_id)? {
            if record.settled()
                || record.receipt["requestId"] == current
                || record.receipt["method"] != "project.ensure"
            {
                continue;
            }
            let Some(target) = record.receipt["projectId"].as_str().map(str::to_owned) else {
                continue;
            };
            let Some(id) = record.receipt["requestId"].as_str().map(str::to_owned) else {
                continue;
            };
            if target == project_id || wire::operation_path(&self.home, &id) != path {
                continue;
            }
            let Ok(gate) = self.gate(&target) else {
                continue;
            };
            let Ok(_guard) = gate.try_write_owned() else {
                continue;
            };
            if self
                .slots
                .borrow()
                .get(&target)
                .is_none_or(|slot| slot.live_ensure.is_some())
            {
                continue;
            }
            self.reconcile_ensure_locked(&id, &mut record).await?;
        }
        Ok(())
    }

    async fn reconcile_pending_blockers_all_locked(
        &self,
        projects: &[String],
        current: &str,
    ) -> Result<()> {
        let mut seen = std::collections::BTreeSet::new();
        for project in projects {
            for (path, mut record) in self.pending_operations(project)? {
                let Some(id) = record.receipt["requestId"].as_str().map(str::to_owned) else {
                    continue;
                };
                let target = record.receipt["projectId"].as_str();
                if !seen.insert(id.clone())
                    || id == current
                    || record.settled()
                    || record.receipt["method"] != "project.ensure"
                    || target.is_none_or(|id| !projects.iter().any(|project| project == id))
                    || wire::operation_path(&self.home, &id) != path
                {
                    continue;
                }
                self.reconcile_ensure_locked(&id, &mut record).await?;
            }
        }
        Ok(())
    }
    /// 调用方已持有项目写锁，复用原启动和停止的权威证据，不再次获取项目锁。
    async fn reconcile_pending_blockers_locked(
        &self,
        project_id: &str,
        current: &str,
    ) -> Result<()> {
        self.reconcile_pending_under_gates(project_id, current, false)
            .await
    }

    pub(super) async fn reconcile_pending_under_gates(
        &self,
        project_id: &str,
        current: &str,
        all_locked: bool,
    ) -> Result<()> {
        for (path, mut record) in self.pending_operations(project_id)? {
            if record.settled() || record.receipt["requestId"] == current {
                continue;
            }
            if let Some(targets) = record.receipt["projects"].as_array() {
                for target in targets {
                    if !self.related_target(project_id, target)
                        || ReceiptState::settled(ReceiptState::of(&target["receipt"]))
                    {
                        continue;
                    }
                    // 证据不全时保留阻塞，交给 check_pending 返回原请求编号。
                    if let Err(cause) = self.retire_remapped_stop(
                        (!all_locked).then_some(project_id),
                        current,
                        &record,
                        target,
                    ) {
                        // 错误链可能含原始路径和记录内容，只报告类别和脱敏目标。
                        let code = match cause.downcast_ref::<std::io::Error>().map(|e| e.kind()) {
                            Some(std::io::ErrorKind::WouldBlock) => "remappedStopLockBusy",
                            Some(_) => "remappedStopIoError",
                            None => "remappedStopUnverified",
                        };
                        let reason = cause
                            .downcast_ref::<lifecycle_v2::RemapCheck>()
                            .map_or("registration", |check| check.0);
                        let scope = "host.retireRemappedStop";
                        let resource = target["projectId"].as_str().unwrap_or(project_id);
                        let diag =
                            crate::fault_events::record(code, scope, "project", resource, false);
                        let line = crate::fault_events::format_diagnostic_line(
                            code, scope, "project", resource, &diag,
                        );
                        eprintln!("{line} reason={reason}");
                    }
                }
                continue;
            }
            if record.receipt["projectId"] != project_id {
                continue;
            }
            if record.receipt["method"] == "project.runtimeDrain" {
                self.drain_result(record)?;
                continue;
            }
            if record.receipt["method"] == "project.ensure" {
                if let Some(id) = record.receipt["requestId"].as_str().map(str::to_owned)
                    && wire::operation_path(&self.home, &id) == path
                {
                    self.reconcile_ensure_locked(&id, &mut record).await?;
                }
                continue;
            }
            if !matches!(
                ReceiptState::of(&record.receipt),
                Some(
                    ReceiptState::AcceptedPending
                        | ReceiptState::AdmissionUnknown
                        | ReceiptState::SettlementIncomplete
                )
            ) {
                continue;
            }
            let (Some(req_id), Some(instance), Some(generation)) = (
                record.receipt["requestId"].as_str().map(str::to_owned),
                record.receipt["serviceId"].as_str().map(str::to_owned),
                record.receipt["serviceGeneration"]
                    .as_str()
                    .map(str::to_owned),
            ) else {
                continue;
            };
            let Ok(strategy) =
                serde_json::from_value::<StopStrategy>(record.receipt["strategy"].clone())
            else {
                continue;
            };
            if let Some(op) =
                areal_local_service::operation(&self.home, &instance, &generation, &req_id).await?
                && op.request_id == req_id
                && op.service_id == instance
                && op.generation == generation
                && op.cancel == strategy.cancel()
            {
                record.receipt = stop_receipt(project_id, strategy, &op);
                self.save(&req_id, &record.digest, &record.receipt)?;
            }
        }
        Ok(())
    }
    async fn check_pending(
        &self,
        project_id: &str,
        current: &str,
        intent: PendingIntent<'_>,
    ) -> Result<()> {
        if let Some(blocker) = self
            .find_pending_blocker(project_id, current, intent)
            .await?
        {
            let reason = blocker["reason"]
                .as_str()
                .unwrap_or("an earlier project operation must be reconciled before activation");
            let req = blocker["requestId"].as_str().unwrap_or("unknown");
            return Err(error(
                "admissionUnknown",
                format!("{reason} (project {project_id}, requestId {req})"),
            ));
        }
        Ok(())
    }
    async fn wait_stop(
        &self,
        id: &str,
        generation: &str,
        request: &str,
        mut operation: StopOperation,
    ) -> Result<StopOperation> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(70);
        while operation.state == StopOperationState::AcceptedPending
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if let Some(current) =
                areal_local_service::operation(&self.home, id, generation, request).await?
            {
                operation = current;
            }
        }
        Ok(operation)
    }
    async fn stop_target(
        &self,
        project_id: &str,
        service: &Service,
        request_id: &str,
        strategy: StopStrategy,
    ) -> Value {
        self.slots.borrow_mut().get_mut(project_id).unwrap().state = "stopping".into();
        self.changed();
        self.schedules.connections.changed.notify_waiters();
        let operation = areal_local_service::stop_operation(
            &self.home,
            &service.identity.service_id,
            &service.identity.generation,
            request_id,
            strategy.cancel(),
        )
        .await;
        let operation = match operation {
            Ok(op) => {
                self.wait_stop(
                    &service.identity.service_id,
                    &service.identity.generation,
                    request_id,
                    op,
                )
                .await
            }
            Err(e) => Err(e),
        };
        let receipt = match operation {
            Ok(op)
                if op.request_id == request_id
                    && op.service_id == service.identity.service_id
                    && op.generation == service.identity.generation
                    && op.cancel == strategy.cancel() =>
            {
                stop_receipt(project_id, strategy, &op)
            }
            Ok(_) => {
                json!({"version":VERSION,"requestId":request_id,"projectId":project_id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":strategy,"state":"admissionUnknown"})
            }
            Err(err) if areal_local_service::is_stop_not_dispatched(&err) => {
                json!({"version":VERSION,"requestId":request_id,"projectId":project_id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":strategy,"state":"blocked","message":format!("{err:#}")})
            }
            Err(_) => {
                json!({"version":VERSION,"requestId":request_id,"projectId":project_id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":strategy,"state":"admissionUnknown","message":"Read the original operation to reconcile admission"})
            }
        };
        if ReceiptState::is(&receipt, ReceiptState::Blocked) {
            self.slots.borrow_mut().get_mut(project_id).unwrap().state = "ready".into();
        }
        if ReceiptState::is(&receipt, ReceiptState::Completed) {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(project_id).unwrap();
            slot.writer = None;
            slot.lifetime = None;
            slot.state = "stopped".into();
            slot.service = None;
            slot.active_overrides.clear();
        }
        self.changed();
        self.schedules.connections.changed.notify_waiters();
        receipt
    }
    async fn stop_project(&self, input: Stop) -> Result<Value> {
        self.stop_project_inner(input, None).await
    }
    async fn stop_project_inner(
        &self,
        input: Stop,
        release: Option<tokio::time::Instant>,
    ) -> Result<Value> {
        self.generation(&input.expected_generation)?;
        let id = input
            .project_id
            .as_deref()
            .ok_or_else(|| error("invalidRequest", "projectId required"))?;
        let gate = self.gate(id)?;
        let _guard = gate.write().await;
        if self.receipt(&input.request_id)?.is_some() {
            self.accepted(&input.request_id, "project.stop", &input, id)?;
            self.apply_scheduling_intent(&input.request_id)?;
            drop(_guard);
            return self
                .reconcile(&input.request_id)
                .await?
                .context("missing operation");
        }
        self.admission()?;
        self.reconcile_pending_blockers_locked(id, &input.request_id)
            .await?;
        self.check_pending(id, &input.request_id, PendingIntent::Stop(input.strategy))
            .await?;
        let instance = Self::service_id(&self.slots.borrow()[id].registration);
        let service = areal_local_service::status(&self.home, &instance).await?;
        if input.service_generation.as_deref() != Some(&service.identity.generation) {
            return Err(error("generationMismatch", "service generation changed"));
        }
        self.admission()?;
        let _live_idle_stop = (matches!(input.strategy, StopStrategy::IfIdle)
            && !input.suppress_scheduling)
            .then(|| {
                self.install_live_idle_stop(id, &input.request_id, &service.identity.generation)
            })
            .flatten();
        let already_stopped = service.state == State::Stopped
            && areal_local_service::operation(
                &self.home,
                &service.identity.service_id,
                &service.identity.generation,
                &input.request_id,
            )
            .await?
            .is_none();
        let swarm_busy =
            matches!(input.strategy, StopStrategy::IfIdle) && self.swarm_demand(Some(id))?;
        // 等待项目锁或读取服务状态时，客户端可能已经重连甚至再次断开。
        if let Some(deadline) = release
            && self.release_deadline() != Some(deadline)
        {
            return Err(error("policyWithdrawn", "automatic release withdrawn"));
        }
        let (digest, _) = self.accepted(&input.request_id, "project.stop", &input, id)?;
        self.apply_scheduling_intent(&input.request_id)?;
        if swarm_busy
            || self
                .journal
                .deferred_blocks_stop(Some(id), input.strategy.cancel())
        {
            let message = if swarm_busy {
                "project has active Swarm work"
            } else {
                "project has pending deferred sends"
            };
            let receipt = json!({"version":VERSION,"requestId":input.request_id,"projectId":id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":input.strategy,"state":ReceiptState::Blocked,"message":message});
            self.save(&input.request_id, &digest, &receipt)?;
            return Ok(receipt);
        }
        let pending = json!({"version":VERSION,"requestId":input.request_id,"projectId":id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":input.strategy,"state":"acceptedPending"});
        self.save(&input.request_id, &digest, &pending)?;
        let receipt = if already_stopped {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(id).unwrap();
            slot.writer = None;
            slot.lifetime = None;
            slot.service = None;
            slot.active_overrides.clear();
            slot.state = "stopped".into();
            json!({"version":VERSION,"requestId":input.request_id,"projectId":id,"serviceId":service.identity.service_id,"serviceGeneration":service.identity.generation,"strategy":input.strategy,"state":"completed"})
        } else {
            self.stop_target(id, &service, &input.request_id, input.strategy)
                .await
        };
        self.save(&input.request_id, &digest, &receipt)?;
        Ok(receipt)
    }
    async fn stop_after_owner_exit(&self) -> Result<()> {
        let guard = self.host_stop_gate.lock().await;
        self.drain_global_engines().await;
        if let Some(original) = self.stop.borrow().as_ref().filter(|r| !settled_refusal(r)) {
            ensure!(
                ReceiptState::is(original, ReceiptState::Completed),
                "original Host stop remains unsettled"
            );
            return Ok(());
        }
        let stop = Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: self.identity.generation.clone(),
            strategy: StopStrategy::Cancel,
            suppress_scheduling: true,
            project_id: None,
            service_generation: None,
        };
        let receipt = self.stop_host_locked(stop, guard).await?;
        ensure!(
            ReceiptState::is(&receipt, ReceiptState::Completed),
            "desktop owner cleanup remains unsettled"
        );
        Ok(())
    }
    async fn stop_host(&self, input: Stop) -> Result<Value> {
        let guard = self.host_stop_gate.lock().await;
        self.stop_host_locked(input, guard).await
    }
    async fn stop_host_locked(
        &self,
        input: Stop,
        guard: tokio::sync::MutexGuard<'_, ()>,
    ) -> Result<Value> {
        self.generation(&input.expected_generation)?;
        let reservation = self.reserved_update_stop()?;
        match &reservation {
            updates::UpdateStopReservation::None => {}
            updates::UpdateStopReservation::BlockedUnknown => {
                return Err(error(
                    "stopInProgress",
                    "inspect host update-status and the original request with host operation; do not resubmit apply or stop",
                ));
            }
            updates::UpdateStopReservation::ExistingStop(stop_id) => {
                // 仅允许以可读原 stop ID 进入已有回执的核对路径，绝不可落入 stop_host_new()。
                if input.request_id != *stop_id || self.receipt(&input.request_id)?.is_none() {
                    return Err(error(
                        "stopInProgress",
                        "reconcile the original controlled update before a new stop",
                    ));
                }
            }
        }
        if input.project_id.is_some() || input.service_generation.is_some() {
            return Err(error(
                "invalidRequest",
                "host.stop does not accept project identity",
            ));
        }
        if self.receipt(&input.request_id)?.is_some() {
            self.accepted(&input.request_id, "host.stop", &input, "")?;
            drop(guard);
            return self
                .reconcile(&input.request_id)
                .await?
                .context("missing stop operation");
        }
        self.admission()?;
        let _active = self.stop_admission.begin();
        self.stop_host_new(input).await
    }
    async fn stop_host_new(&self, input: Stop) -> Result<Value> {
        self.verify_stop_coverage()?;
        self.preflight_fences()?;
        self.isolate_deleted()?;
        let projects: Vec<_> = self.slots.borrow().keys().cloned().collect();
        for id in &projects {
            if let Some(blocker) = self
                .find_pending_blocker(id, &input.request_id, PendingIntent::Stop(input.strategy))
                .await?
            {
                let confirmed_cleanup = blocker["requestId"]
                    .as_str()
                    .and_then(|request| self.receipt(request).ok().flatten())
                    .and_then(|record| {
                        let project = record.receipt["projectId"].as_str()?;
                        self.verified_startup_cleanup(&record, project).ok()
                    })
                    .unwrap_or(false);
                if !confirmed_cleanup {
                    // 活跃的激活操作也先记 pending；等原操作释放锁后再区分完成与遗留 UNKNOWN。
                    let _guard = self.gate(id)?.write_owned().await;
                    if let Some(rejection) =
                        self.reject_unsafe_stop_locked(id, &input, None).await?
                    {
                        return Ok(rejection);
                    }
                }
            }
        }
        // 查询失败必须留在准入之前，否则未结算的停机回执会阻断后续请求。
        let swarm_busy =
            matches!(input.strategy, StopStrategy::IfIdle) && self.swarm_blocks_host_stop()?;
        let schedule_busy =
            matches!(input.strategy, StopStrategy::IfIdle) && self.global_schedule_busy()?;
        let (digest, _) = self.accepted(&input.request_id, "host.stop", &input, "")?;
        let mut receipt = json!({"version":VERSION,"requestId":input.request_id,"hostId":self.identity.host_id,"generation":self.identity.generation,"strategy":input.strategy,"state":"acceptedPending","projects":[],"localRelay":{"state":"acceptedPending"}});
        let deferred_busy = self
            .journal
            .deferred_blocks_stop(None, input.strategy.cancel());
        if swarm_busy || schedule_busy || deferred_busy {
            receipt["state"] = json!(ReceiptState::Blocked);
            receipt["hostBlocked"] = json!(true);
            receipt["message"] = json!(if swarm_busy {
                "Host has active Swarm work"
            } else if deferred_busy {
                "Host has pending deferred sends"
            } else if self.schedules.store().is_err() {
                "Host cannot verify idle state while schedules are unavailable"
            } else {
                "Host has an active general task"
            });
            self.save_host_refusal(
                &input.request_id,
                &digest,
                &receipt,
                json!({"activeWork":true}),
            )?;
            return Ok(receipt);
        }
        receipt["preparationPending"] = json!(true);
        self.save_host_stop(&input.request_id, &digest, &receipt)?;
        self.gateway.local_relay.quiesce(true);
        self.changed();
        if matches!(input.strategy, StopStrategy::IfIdle) && self.browsers().blocks_idle_stop() {
            // 浏览器忙态属于 Host 自身的准入边界，不能伪装成某个项目拒绝，
            // 也不能关闭页面或改变现有 cancel 语义。
            receipt
                .as_object_mut()
                .unwrap()
                .remove("preparationPending");
            receipt["state"] = json!(ReceiptState::Blocked);
            receipt["hostBlocked"] = json!(true);
            receipt["message"] = json!(
                "Host has activeBrowserPages; wait for browser activity to finish before restarting"
            );
            self.save_host_refusal(
                &input.request_id,
                &digest,
                &receipt,
                json!({"activeWork":true}),
            )?;
            return Ok(receipt);
        }
        if matches!(input.strategy, StopStrategy::IfIdle) && self.bots.in_flight_commands() > 0 {
            // 此时 Host 已关闭新 bots.command 准入；在触碰任何项目服务之前直接结算为 blocked。
            receipt
                .as_object_mut()
                .unwrap()
                .remove("preparationPending");
            receipt["state"] = json!(ReceiptState::Blocked);
            receipt["hostBlocked"] = json!(true);
            receipt["message"] = json!(
                "Host has in-flight bot commands; wait for them to finish or stop with --cancel"
            );
            self.save_host_refusal(
                &input.request_id,
                &digest,
                &receipt,
                json!({"activeWork":true}),
            )?;
            return Ok(receipt);
        }
        if matches!(input.strategy, StopStrategy::Cancel) {
            self.drain_global_engines().await;
            self.gateway.workbench.windows.cancel_all(self).await;
        }
        let ids: Vec<_> = self.slots.borrow().keys().cloned().collect();
        let mut guards = Vec::new();
        for id in &ids {
            eprintln!("Host stop preparation: acquiring project gate {id}");
            guards.push(self.gate(id)?.write_owned().await);
        }
        self.verify_stop_coverage()?;
        let retirement_guards = retirement::Guards::default();
        eprintln!("Host stop preparation: project gates acquired");
        self.reconcile_pending_blockers_all_locked(&ids, &input.request_id)
            .await?;
        for id in &ids {
            if let Some(rejection) = self
                .reject_unsafe_stop_locked(id, &input, Some(&retirement_guards))
                .await?
            {
                return Ok(rejection);
            }
        }
        let mut services = Vec::new();
        for id in ids {
            eprintln!("Host stop preparation: reading service {id}");
            let instance = Self::service_id(&self.slots.borrow()[&id].registration);
            let path = storage::registry(&self.home, &instance)?.join("service.json");
            // 已持有退役目标的三把锁，不能再通过 status 重入 start.lock。
            if let Some(held) = retirement_guards.locks.borrow().get(&id) {
                held.verify()?;
                continue;
            }
            if self.offline_project(&id).is_some() {
                continue;
            }
            let service = if path.try_exists()? {
                Some(areal_local_service::status(&self.home, &instance).await?)
            } else {
                None
            };
            eprintln!("Host stop preparation: service read {id}");
            if let Some(service) = service {
                if service.state != State::Stopped {
                    receipt["projects"].as_array_mut().unwrap().push(json!({"projectId":id,"serviceId":instance,"serviceGeneration":service.identity.generation,"requestId":uuid::Uuid::new_v4().to_string(),"dispatch":"notStarted"}));
                    services.push(service);
                }
            } else if self.slots.borrow()[&id].writer.is_some() {
                receipt["state"] = json!(ReceiptState::SettlementIncomplete);
                self.save_host_stop(&input.request_id, &digest, &receipt)?;
                return Ok(receipt);
            }
        }
        // 所有项目和写者均已检查。若还要派发服务停止，保留未审计标记，
        // 防止中途失败后的回执查询绕过退役证明直接完成停机。
        let retirement = retirement_guards.first();
        if let Some(audit) = &retirement {
            if services.is_empty() {
                if let Err(cause) = retirement_guards.commit(self) {
                    if cause.downcast_ref::<wire::Error>().is_some() {
                        return Err(cause);
                    }
                    return self.refuse_blocker(
                        audit["registration"]["projectId"]
                            .as_str()
                            .context("missing retirement project")?,
                        &input,
                        audit,
                    );
                }
            } else {
                self.write_operation(
                    &input.request_id,
                    &Operation {
                        digest: digest.clone(),
                        receipt: receipt.clone(),
                        evidence: json!({"retirementPending":retirement_guards.references()}),
                    },
                )?;
            }
        }
        receipt
            .as_object_mut()
            .unwrap()
            .remove("preparationPending");
        self.save_host_stop(&input.request_id, &digest, &receipt)?;
        for (i, service) in services.iter().enumerate() {
            receipt["projects"][i]["dispatch"] = json!("started");
            self.save_host_stop(&input.request_id, &digest, &receipt)?;
            let id = receipt["projects"][i]["projectId"]
                .as_str()
                .unwrap()
                .to_owned();
            let request = receipt["projects"][i]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            receipt["projects"][i]["receipt"] = self
                .stop_target(&id, service, &request, input.strategy)
                .await;
            receipt["state"] = json!(aggregate(&receipt));
            self.save_host_stop(&input.request_id, &digest, &receipt)?;
        }
        if retirement.is_some() && !services.is_empty() && all_projects_completed(&receipt) {
            retirement_guards.commit(self)?;
            self.write_operation(
                &input.request_id,
                &Operation {
                    digest: digest.clone(),
                    receipt: receipt.clone(),
                    evidence: Value::Null,
                },
            )?;
        }
        self.verify_epoch()?;
        self.settle_host_services(&mut receipt).await;
        for held in retirement_guards.locks.borrow().values() {
            held.verify()?;
        }
        receipt["state"] = json!(aggregate(&receipt));
        drop(retirement_guards);
        self.save_host_stop(&input.request_id, &digest, &receipt)?;
        // 仅在所有项目和 Relay 已退出，且本代持有全部独占锁时启动安装退出保护。
        if matches!(input.strategy, StopStrategy::IfIdle)
            && completed_stop(&receipt)
            && !self.stop_admission.fences.borrow().is_empty()
        {
            crate::lifecycle::install::arm(
                &self.home,
                self.recovery.lease.clone(),
                &input.request_id,
                &self.identity,
            );
        }
        Ok(receipt)
    }
    async fn settle_host_services(&self, receipt: &mut Value) {
        if receipt.get("localRelay").is_none()
            || ReceiptState::is(&receipt["localRelay"], ReceiptState::Completed)
        {
            return;
        }
        if receipt["hostId"] != self.identity.host_id
            || receipt["generation"] != self.identity.generation
        {
            receipt["localRelay"]["state"] = json!(ReceiptState::SettlementIncomplete);
            return;
        }
        if !all_projects_completed(receipt) {
            return;
        }
        let workers_stopped = areal_trajectory::stop_workers(&self.home).await.is_ok();
        let relay_stopped = self.gateway.local_relay.stop().await.is_ok();
        receipt["localRelay"]["state"] = json!(if workers_stopped && relay_stopped {
            "completed"
        } else {
            "settlementIncomplete"
        });
    }
    // 在 finish 成功且仍持有命名锁时给原停止回执补充离线退出证据。沿用原操作的保留期。
    fn record_clean_stop_exit(&self) -> Result<()> {
        let stop = self.stop.borrow();
        let Some(stop) = stop.as_ref().filter(|s| {
            completed_stop(s)
                && s["hostId"] == self.identity.host_id
                && s["generation"] == self.identity.generation
        }) else {
            return Ok(());
        };
        let id = stop["requestId"].as_str().context("missing stop id")?;
        let mut operation = self.read_operation(id)?.context("missing stop receipt")?;
        ensure!(operation.receipt == *stop, "stop receipt changed");
        operation.evidence["cleanExit"] = json!({"hostId":self.identity.host_id,"generation":self.identity.generation,"requestId":id});
        self.write_operation(id, &operation)?;
        crate::lifecycle::install::clean_exit(&self.home, id, &self.identity)
    }
    fn save_host_stop(&self, id: &str, digest: &str, receipt: &Value) -> Result<()> {
        self.verify_epoch()?;
        if completed_stop(receipt) {
            self.hold_exit()?;
        }
        if completed_stop(receipt) {
            areal_local_service::inventory::change(
                &self.home,
                |inv| {
                    inv.set_stop(receipt);
                    Ok(())
                },
                || self.save(id, digest, receipt),
            )?;
        } else {
            self.save(id, digest, receipt)?;
        }
        self.publish_host_stop(receipt)
    }
    fn save_host_refusal(
        &self,
        id: &str,
        digest: &str,
        receipt: &Value,
        evidence: Value,
    ) -> Result<()> {
        self.write_operation(
            id,
            &Operation {
                digest: digest.into(),
                receipt: receipt.clone(),
                evidence,
            },
        )?;
        self.publish_host_stop(receipt)
    }
    fn publish_host_stop(&self, receipt: &Value) -> Result<()> {
        if !areal_local_service::inventory::tracked(&self.home)? {
            storage::write(&self.home.join("host/stop.json"), receipt)?;
        }
        let refused = settled_refusal(receipt);
        let previous = self.stop.replace((!refused).then(|| receipt.clone()));
        self.gateway.local_relay.quiesce(!refused);
        if refused
            && previous.is_some()
            && let Some(host) = self
                .gateway
                .deferred_host
                .get()
                .and_then(std::rc::Weak::upgrade)
        {
            host.resume_deferred(None);
        }
        self.changed();
        Ok(())
    }
    async fn reconcile(&self, id: &str) -> Result<Option<Value>> {
        let Some(mut record) = self.receipt(id)? else {
            return Ok(None);
        };
        if record.receipt["method"] == "project.runtimeDrain" {
            return self.drain_result(record).map(Some);
        }
        if record.receipt["method"] == "project.ensure"
            && let Some(project) = record.receipt["projectId"].as_str()
        {
            let live = self
                .slots
                .borrow()
                .get(project)
                .and_then(|slot| slot.live_ensure.clone());
            if let Some(live) = live.filter(|entry| entry.request_id == id && entry.admitted.get())
            {
                wait_watch_true(
                    &live.done,
                    tokio::time::Instant::now() + Duration::from_secs(3),
                )
                .await;
                record = self
                    .receipt(id)?
                    .context("missing live activation receipt")?;
            }
        }
        if record.receipt["preparationInterrupted"] == true && settled_refusal(&record.receipt) {
            return Ok(Some(record.receipt));
        }
        let _host_guard =
            if record.receipt["projects"].is_array() || record.receipt["method"] == "host.stop" {
                match self.host_stop_gate.try_lock() {
                    Ok(guard) => Some(guard),
                    Err(_) => return Ok(Some(record.receipt)),
                }
            } else {
                None
            };
        if record.receipt["preparationPending"] == true {
            // 已获得原停止锁且尚未派发任何目标，原准备已中断；拒绝原请求，不重放停止。
            let strategy = record.receipt["strategy"].clone();
            for target in record.receipt["projects"].as_array_mut().unwrap() {
                ensure!(
                    target["dispatch"] == "notStarted",
                    "stop preparation contains a dispatched target"
                );
                target["receipt"] = json!({"version":VERSION,"requestId":target["requestId"],"projectId":target["projectId"],"serviceId":target["serviceId"],"serviceGeneration":target["serviceGeneration"],"strategy":strategy,"state":"blocked"});
            }
            record.receipt["state"] = json!(ReceiptState::Blocked);
            record.receipt["preparationInterrupted"] = json!(true);
            record
                .receipt
                .as_object_mut()
                .unwrap()
                .remove("preparationPending");
            let current = self
                .stop
                .borrow()
                .as_ref()
                .is_some_and(|stop| stop["requestId"] == id);
            if current {
                self.save_host_stop(id, &record.digest, &record.receipt)?;
            } else {
                self.save(id, &record.digest, &record.receipt)?;
            }
            return Ok(Some(record.receipt));
        }
        let mut project_ids: std::collections::BTreeSet<_> = record.receipt["projectId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .into_iter()
            .chain(
                record.receipt["projects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|target| target["projectId"].as_str()),
            )
            .map(str::to_owned)
            .collect();
        let pending_retirement = record.receipt["projects"].is_array()
            && record.evidence.get("retirementPending").is_some();
        if pending_retirement {
            project_ids.extend(self.slots.borrow().keys().cloned());
        }
        let mut guards = Vec::new();
        let mut observations = Vec::new();
        for project_id in project_ids {
            if let Ok(gate) = self.gate(&project_id) {
                // 激活回执只核对已发布状态与清理证明，与普通状态读者共享；
                // 真正的激活或停止仍持写锁，未退出时不能提前结算。
                if record.receipt["method"] == "project.ensure" {
                    match gate.try_read_owned() {
                        Ok(guard) => observations.push(guard),
                        Err(_) => return Ok(Some(record.receipt)),
                    }
                } else {
                    match gate.try_write_owned() {
                        Ok(guard) => guards.push(guard),
                        Err(_) => return Ok(Some(record.receipt)),
                    }
                }
            }
        }
        if matches!(
            ReceiptState::of(&record.receipt),
            Some(ReceiptState::AcceptedPending | ReceiptState::AdmissionUnknown)
        ) && record.receipt["method"] == "projects.register"
            && let Some(expected) = record.evidence.get("registration")
        {
            let expected: ProjectRegistration = serde_json::from_value(expected.clone())?;
            let binding_confirmed = if record.evidence["bindExisting"] == true {
                let mapping = self.home.join("workspaces").join(format!(
                    "{}.json",
                    storage::digest(expected.workspace.as_os_str().as_encoded_bytes())
                ));
                storage::read_optional::<PathBuf>(&mapping)?.as_ref() == Some(&expected.data_dir)
                    && storage::read_optional::<PathBuf>(
                        &expected.data_dir.join("service-workspace"),
                    )?
                    .as_ref()
                        == Some(&expected.workspace)
            } else {
                true
            };
            if binding_confirmed
                && crate::records::optional::<ProjectRegistration>(
                    &self.record_path(&expected.project_id),
                )?
                .as_ref()
                    == Some(&expected)
            {
                record.receipt["state"] = json!(ReceiptState::Completed);
                record.receipt["result"] =
                    json!({"registration":expected,"created":record.evidence["created"]});
                self.save(id, &record.digest, &record.receipt)?;
            }
        }
        if record.receipt["method"] == "project.ensure" {
            self.reconcile_ensure_locked(id, &mut record).await?;
            return Ok(Some(record.receipt));
        }
        if record.receipt["projects"].is_array() {
            let strategy: StopStrategy =
                serde_json::from_value(record.receipt["strategy"].clone())?;
            if ReceiptState::is(&record.receipt, ReceiptState::Blocked)
                && record.receipt["hostBlocked"] == true
                && record.receipt["projects"]
                    .as_array()
                    .is_some_and(|targets| targets.is_empty())
            {
                return Ok(Some(record.receipt));
            }
            for target in record.receipt["projects"].as_array_mut().unwrap() {
                if target["dispatch"] == "started"
                    && !ReceiptState::settled(ReceiptState::of(&target["receipt"]))
                {
                    let operation = areal_local_service::operation(
                        &self.home,
                        target["serviceId"]
                            .as_str()
                            .context("missing stop service ID")?,
                        target["serviceGeneration"]
                            .as_str()
                            .context("missing stop service generation")?,
                        target["requestId"]
                            .as_str()
                            .context("missing stop request ID")?,
                    )
                    .await?;
                    if let Some(operation) = operation.filter(|op| {
                        op.cancel == strategy.cancel()
                            && target["serviceId"] == op.service_id
                            && target["serviceGeneration"] == op.generation
                            && target["requestId"] == op.request_id
                    }) {
                        target["receipt"] = stop_receipt(
                            target["projectId"]
                                .as_str()
                                .context("missing stop project ID")?,
                            strategy,
                            &operation,
                        );
                    } else {
                        target["receipt"] = json!({"version":VERSION,"requestId":target["requestId"],"projectId":target["projectId"],"serviceId":target["serviceId"],"serviceGeneration":target["serviceGeneration"],"strategy":strategy,"state":"admissionUnknown"});
                    }
                } else if target["dispatch"] == "notStarted"
                    && !ReceiptState::settled(ReceiptState::of(&target["receipt"]))
                {
                    // 已持有 host_stop_gate，原停止循环已退出且该项目从未派发，结算为 blocked 避免永久未决。
                    target["receipt"] = json!({"version":VERSION,"requestId":target["requestId"],"projectId":target["projectId"],"serviceId":target["serviceId"],"serviceGeneration":target["serviceGeneration"],"strategy":strategy,"state":"blocked","message":"Host stop interrupted before dispatching this project"});
                }
            }
            let plan = retirement::Guards::default();
            if pending_retirement
                && self
                    .resume_retirements_locked(&record, id, strategy, &plan)
                    .await?
            {
                record.evidence = Value::Null;
                self.write_operation(id, &record)?;
            }
            if record.evidence.get("retirementPending").is_none() {
                self.settle_host_services(&mut record.receipt).await;
                for held in plan.locks.borrow().values() {
                    held.verify()?;
                }
            }
            if record.receipt["projects"].is_array() {
                record.receipt["state"] = json!(aggregate(&record.receipt));
            }
            let current = self
                .stop
                .borrow()
                .as_ref()
                .is_some_and(|stop| stop["requestId"] == id);
            if current {
                self.save_host_stop(id, &record.digest, &record.receipt)?;
            } else {
                self.save(id, &record.digest, &record.receipt)?;
            }
        } else if let (Some(instance), Some(generation), Some(project)) = (
            record.receipt["serviceId"].as_str(),
            record.receipt["serviceGeneration"].as_str(),
            record.receipt["projectId"].as_str(),
        ) && let Some(operation) =
            areal_local_service::operation(&self.home, instance, generation, id).await?
        {
            let strategy: StopStrategy =
                serde_json::from_value(record.receipt["strategy"].clone())?;
            ensure!(
                operation.cancel == strategy.cancel()
                    && operation.request_id == id
                    && operation.service_id == instance
                    && operation.generation == generation,
                "stop operation tuple mismatch"
            );
            record.receipt = stop_receipt(project, strategy, &operation);
            self.save(id, &record.digest, &record.receipt)?;
        }
        Ok(Some(record.receipt))
    }
}
#[derive(Debug)]
struct StoredRejection(Value);
impl std::fmt::Display for StoredRejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            self.0["message"]
                .as_str()
                .unwrap_or("operation was blocked"),
        )
    }
}
impl std::error::Error for StoredRejection {}
fn previous_result(receipt: Value) -> Result<Value> {
    if ReceiptState::is(&receipt, ReceiptState::Blocked) {
        if receipt["error"]["code"].is_string() && receipt["error"]["message"].is_string() {
            return Err(StoredRejection(receipt["error"].clone()).into());
        }
        return Err(error("operationBlocked", "original operation was blocked"));
    }
    if let Some(result) = receipt.get("result") {
        return Ok(result.clone());
    }
    Err(error(
        "admissionUnknown",
        "operation has no completed result; query host.operation with the original requestId",
    ))
}
fn stop_receipt(project: &str, strategy: StopStrategy, operation: &StopOperation) -> Value {
    let mut value = json!({"version":VERSION,"requestId":operation.request_id,"projectId":project,"serviceId":operation.service_id,"serviceGeneration":operation.generation,"strategy":strategy,"state":operation.state});
    if let Some(message) = &operation.message {
        value["message"] = json!(message);
    }
    if let Some(lifecycle) = &operation.lifecycle {
        value["lifecycle"] = lifecycle.clone();
    }
    value
}
pub fn settled_refusal(receipt: &Value) -> bool {
    let Some(targets) = receipt["projects"].as_array() else {
        return false;
    };
    if ReceiptState::is(receipt, ReceiptState::Blocked)
        && receipt["hostBlocked"] == true
        && targets.is_empty()
    {
        return true;
    }
    if ReceiptState::is(receipt, ReceiptState::Blocked)
        && receipt["preparationInterrupted"] == true
        && targets.iter().all(|target| {
            target["dispatch"] == "notStarted"
                && ReceiptState::is(&target["receipt"], ReceiptState::Blocked)
        })
    {
        return true;
    }
    matches!(
        ReceiptState::of(receipt),
        Some(ReceiptState::Blocked | ReceiptState::Partial)
    ) && targets
        .iter()
        .any(|target| ReceiptState::is(&target["receipt"], ReceiptState::Blocked))
        && targets.iter().all(|target| {
            (target["dispatch"] == "started"
                && ReceiptState::settled(ReceiptState::of(&target["receipt"])))
                || (target["dispatch"] == "notStarted"
                    && ReceiptState::is(&target["receipt"], ReceiptState::Blocked))
        })
}
pub(crate) fn clean_stop_exit(
    home: &std::path::Path,
    host_id: &str,
    generation: &str,
    id: &str,
) -> bool {
    crate::records::read::<Operation>(&wire::operation_path(home, id)).is_ok_and(|op| {
        let stop = &op.receipt;
        valid_stop_pointer(stop)
            && completed_stop(stop)
            && stop["requestId"] == id
            && stop["hostId"] == host_id
            && stop["generation"] == generation
            && op.evidence["cleanExit"]
                == json!({"hostId":host_id,"generation":generation,"requestId":id})
    })
}

fn valid_stop_pointer(stop: &Value) -> bool {
    stop["version"] == VERSION
        && ["requestId", "hostId", "generation"]
            .iter()
            .all(|&key| stop[key].as_str().is_some_and(|s| !s.trim().is_empty()))
        && stop["projects"].is_array()
        && matches!(stop["strategy"].as_str(), Some("cancel" | "ifIdle"))
        && ReceiptState::of(stop).is_some()
}

pub fn completed_stop(receipt: &Value) -> bool {
    receipt["state"] == "completed"
        && receipt["preparationPending"] != true
        && receipt["projects"].as_array().is_some_and(|targets| {
            targets.iter().all(|target| {
                target["dispatch"] == "started"
                    && ["projectId", "serviceId", "serviceGeneration", "requestId"]
                        .iter()
                        .all(|&key| {
                            target[key].is_string() && target[key] == target["receipt"][key]
                        })
                    && target["receipt"]["strategy"] == receipt["strategy"]
            })
        })
        && matches!(aggregate(receipt), ReceiptState::Completed)
}

fn all_projects_completed(receipt: &Value) -> bool {
    receipt["projects"].as_array().is_some_and(|targets| {
        targets
            .iter()
            .all(|t| ReceiptState::is(&t["receipt"], ReceiptState::Completed))
    })
}

fn aggregate(receipt: &Value) -> ReceiptState {
    use ReceiptState::*;
    let targets: Vec<_> = receipt["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| ReceiptState::of(&t["receipt"]))
        .collect();
    let all_completed = targets.iter().all(|state| *state == Some(Completed));
    if all_completed && let Some(relay) = receipt.get("localRelay") {
        return match ReceiptState::of(relay) {
            Some(Completed) => Completed,
            Some(SettlementIncomplete) => SettlementIncomplete,
            _ => AcceptedPending,
        };
    }
    if all_completed {
        return Completed;
    }
    if targets.contains(&Some(Completed)) {
        return Partial;
    }
    [
        AdmissionUnknown,
        SettlementIncomplete,
        AcceptedPending,
        Blocked,
    ]
    .into_iter()
    .find(|state| targets.contains(&Some(*state)))
    .unwrap_or(AcceptedPending)
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;
