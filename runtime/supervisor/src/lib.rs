//! 固定权限入口、ExecutionScope 和任务进程的唯一所有者。
pub mod backend;
#[cfg(unix)]
pub mod browser_policy;
mod filesystem;
mod input;
mod output;
mod policy;
mod writes;

use areal_runtime_protocol::*;
use backend::{Backend, Event, Execution, ScopeAccess};
use futures_util::FutureExt;
use output::Output;
use policy::{Directory, Workspace, denied, invalid, narrow, within};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

#[derive(Clone)]
pub struct Config {
    pub reserved_identity: Option<(uuid::Uuid, uuid::Uuid)>,
    pub workspace: PathBuf,
    /// Explicit deployment-owned scratch, shared across commands, outside repo.
    pub scratch: Option<PathBuf>,
    /// 已在可读范围内的公开输入目录；不额外授予读取权限。
    pub read_only_paths: Vec<PathBuf>,
    pub writable: bool,
    /// 可信部署允许宿主路径；受限子 Scope 仍必须通过 OS 沙箱执行。
    pub full_access: bool,
    pub allow_network: bool,
    /// Allow commands to overlap; overlapping file-helper writes still coordinate by path.
    pub concurrent_writes: bool,
    pub limits: Limits,
    /// 整个部署的累计输出上限，与单个进程输出限制独立；省略保留原合同。
    pub cumulative_output_bytes: Option<u64>,
    pub max_scopes: usize,
    pub max_operations: usize,
    pub output_window_bytes: usize,
    pub cleanup_timeout: Duration,
    pub file_helper: Option<PathBuf>,
    /// 仅注入显式授权的任务客户端，不加入请求、诊断或操作摘要。
    pub task_credential_commands: Vec<PathBuf>,
    pub task_environment: BTreeMap<String, String>,
    pub command_search_path: Option<String>,
    pub unrestricted_command_search_path: Option<String>,
    pub command_environment_notices: Vec<String>,
    pub toolchain_roots: Vec<PathBuf>,
}
impl Config {
    pub fn read_only(workspace: PathBuf) -> Self {
        Self {
            reserved_identity: None,
            workspace,
            scratch: None,
            read_only_paths: Vec::new(),
            writable: false,
            full_access: false,
            allow_network: false,
            concurrent_writes: false,
            limits: Limits::default(),
            cumulative_output_bytes: None,
            max_scopes: 256,
            max_operations: 4096,
            output_window_bytes: MAX_READ_BYTES,
            cleanup_timeout: Duration::from_secs(3),
            file_helper: None,
            task_credential_commands: Vec::new(),
            task_environment: BTreeMap::new(),
            command_search_path: None,
            unrestricted_command_search_path: None,
            command_environment_notices: Vec::new(),
            toolchain_roots: Vec::new(),
        }
    }
}

fn count_scope(totals: &mut [usize; 3], state: ScopeState) {
    totals[match state {
        ScopeState::Active => 0,
        ScopeState::Revoking => 1,
        ScopeState::Closed => 2,
    }] += 1;
}

// Seatbelt matches kernel paths even if a control directory appears after admission.
fn canonicalize_pending(root: &std::path::Path) -> Result<PathBuf> {
    for ancestor in root.ancestors() {
        match ancestor.canonicalize() {
            Ok(mut path) if path.is_dir() => {
                path.extend(root.strip_prefix(ancestor).unwrap().components());
                if path.parent().is_some() {
                    return Ok(path);
                }
                break;
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && ancestor.file_name().is_some()
                    && ancestor
                        .symlink_metadata()
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => {}
            _ => break,
        }
    }
    Err(invalid("unavailable control directory"))
}

fn control_mask(
    mut roots: Vec<PathBuf>,
    plugin_dirs: Vec<PathBuf>,
    reads: &[PathBuf],
) -> Result<backend::ControlMask> {
    if let Some(home) = std::env::home_dir() {
        roots.push(home.join(".areal"));
    }
    for name in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_CORE_HOME",
    ] {
        if let Some(path) = std::env::var_os(name).filter(|v| !v.is_empty()) {
            roots.push(path.into());
        }
    }
    let mut denied = BTreeSet::new();
    for root in roots {
        if !root.is_absolute() || root.parent().is_none() {
            return Err(invalid("invalid control directory"));
        }
        denied.insert(canonicalize_pending(&root)?);
    }
    let mut exceptions = Vec::new();
    for dir in plugin_dirs {
        if !reads.contains(&dir)
            || dir.canonicalize().ok().as_ref() != Some(&dir)
            || denied.iter().any(|root| root.starts_with(&dir))
        {
            return Err(invalid("invalid dedicated plugin directory"));
        }
        if denied.iter().any(|root| dir.starts_with(root)) {
            exceptions.push(dir);
        }
    }
    let mut minimal = Vec::new();
    for root in denied {
        if !within(&root, &minimal) {
            minimal.push(root);
        }
    }
    Ok(backend::ControlMask {
        denied: minimal,
        plugin_dirs: exceptions,
    })
}

struct Scope {
    control_mask: backend::ControlMask,
    extension: bool,
    owner_kind: &'static str,
    executing: usize,
    participant: Option<writes::Participant>,
    info: ScopeInfo,
    reads: Vec<PathBuf>,
    writes: Vec<PathBuf>,
    directories: Vec<Directory>,
}
struct Process {
    file_operation: Option<String>,
    ticket: u64,
    deadline: Instant,
    executing: bool,
    info: ProcessInfo,
    ancestors: Vec<String>,
    cancel: CancellationToken,
    limits: Limits,
    output: Output,
    charge_output: bool,
    accepts_stdin: bool,
}
struct FileHelper {
    operation_id: String,
    executable: PathBuf,
    path: PathBuf,
    writes: bool,
    read_for_history: bool,
}
type Completion = watch::Sender<Option<Result<Value>>>;
type CompletionReceiver = watch::Receiver<Option<Result<Value>>>;
struct Operation {
    digest: [u8; 32],
    info: OperationInfo,
    complete: Completion,
}
#[derive(Default)]
struct Registry {
    writes: writes::Writes,
    waiting: BTreeMap<u64, String>,
    scopes: BTreeMap<String, Scope>,
    processes: BTreeMap<String, Process>,
    operations: BTreeMap<String, Operation>,
    revoked_owners: BTreeSet<String>,
    failure_reason: Option<String>,
    cleanup_failure: Option<String>,
    backend_cleanup_confirmed: bool,
}

pub struct Supervisor {
    config: Config,
    workspace: Workspace,
    read_only_directories: Vec<Directory>,
    epoch: String,
    root: String,
    connection: String,
    registry: Mutex<Registry>,
    updates: watch::Sender<u64>,
    backend: Arc<dyn Backend>,
    tasks: TaskTracker,
}
impl Supervisor {
    pub fn new(config: Config, backend: Arc<dyn Backend>) -> Result<Arc<Self>> {
        if config
            .cumulative_output_bytes
            .is_some_and(|n| n == 0 || n < config.limits.output_bytes)
            || config.limits.wall_time_ms == 0
            || config.max_scopes == 0
            || config.max_operations == 0
            || config.output_window_bytes == 0
            || config.output_window_bytes > 8 * 1024 * 1024
            || config.cleanup_timeout.is_zero()
        {
            return Err(invalid("invalid Runtime deployment limits"));
        }
        let mut workspace = Workspace::new(&config.workspace)?;
        workspace.full_access = config.full_access;
        if let Some(path) = &config.scratch {
            workspace.set_scratch(path)?;
        }
        let (epoch, root) = config
            .reserved_identity
            .unwrap_or_else(|| (uuid::Uuid::new_v4(), uuid::Uuid::new_v4()));
        let epoch = epoch.to_string();
        let root = format!("{epoch}:scope:{root}");
        let mut reads = if config.full_access {
            vec![PathBuf::from("/")]
        } else {
            vec![workspace.root.clone()]
        };
        if let Some(root) = workspace.scratch_root() {
            reads.push(root.clone());
        }
        if config.read_only_paths.len() > 16 {
            return Err(invalid("at most 16 read-only input directories"));
        }
        let mut read_only_directories = Vec::new();
        for path in &config.read_only_paths {
            if !within(path, &reads) || reads.iter().any(|root| root.starts_with(path)) {
                return Err(invalid("read-only inputs must be below a readable root"));
            }
            read_only_directories.push(Directory::bind(path)?);
        }
        let writes = if config.writable {
            reads.clone()
        } else {
            workspace.scratch_root().cloned().into_iter().collect()
        };
        let mut registry = Registry::default();
        registry.scopes.insert(
            root.clone(),
            Scope {
                executing: 0,
                participant: None,
                control_mask: Default::default(),
                extension: false,
                owner_kind: "root",
                directories: bind_directories(&reads, &writes)?,
                info: ScopeInfo {
                    scope_id: root.clone(),
                    parent_scope_id: None,
                    state: ScopeState::Active,
                    owner: Owner {
                        task_id: "connection".into(),
                        plugin_instance_id: None,
                    },
                    read_roots: reads.iter().map(|p| workspace.uri(p)).collect(),
                    write_roots: writes.iter().map(|p| workspace.uri(p)).collect(),
                    network: if config.allow_network {
                        NetworkRequest::Inherit
                    } else {
                        NetworkRequest::Deny
                    },
                    limits: Limits {
                        output_bytes: config
                            .cumulative_output_bytes
                            .unwrap_or(config.limits.output_bytes),
                        ..config.limits.clone()
                    },
                    active_processes: 0,
                    output_bytes: 0,
                    cleanup_error: None,
                },
                reads,
                writes,
            },
        );
        Ok(Arc::new(Self {
            read_only_directories,
            config,
            workspace,
            epoch,
            root,
            connection: uuid::Uuid::new_v4().to_string(),
            registry: Mutex::new(registry),
            updates: watch::channel(0).0,
            backend,
            tasks: TaskTracker::new(),
        }))
    }
    pub fn connection_info(&self) -> ConnectionInfo {
        let restricted = self.backend.check_scope(
            ScopeAccess::Restricted,
            !self.config.read_only_paths.is_empty(),
        );
        let mut info = ConnectionInfo {
            protocol_version: VERSION.into(),
            runtime_epoch: self.epoch.clone(),
            connection_id: self.connection.clone(),
            root_scope_id: self.root.clone(),
            capabilities: json!({
                "transport": "privateStdio", "authentication": "inheritedPipe", "reconnect": false,
                "failureIsolationV1":true,"runtimeImageViewsV1":self.config.file_helper.is_some(),
                "scopeSource": true, "processReadPathPrecheck": true, "sandbox": self.backend.sandbox_profile(), "restrictedScopeIsolation": self.backend.restricted_scope_isolation() && restricted.is_ok(), "processCleanup": "executorManagedProcesses",
                "processTreeCleanupVerified": false, "coreHostIsolated": false,
                "directoryObjectIsolation": false, "sandboxDenialAttribution": false,
                "processLimits": self.config.limits,
                "fullAccess":self.config.full_access,"readOnlyPaths":self.config.read_only_paths.iter().map(|p| self.workspace.uri(p)).collect::<Vec<_>>(),"rootNetwork": if self.config.allow_network { NetworkRequest::Inherit } else { NetworkRequest::Deny },
                "methods": ["runtime.status", "connection.open", "connection.close", "scope.check", "scope.create", "scope.createParticipant", "scope.get", "scope.revoke",
                    "scope.waitClosed", "owner.revoke", "process.start", "process.startQueued", "process.get", "process.terminate", "process.wait", "output.read", "operation.get"]
            }),
        };
        info.capabilities["restrictedScopes"] = match restricted {
            Ok(()) => json!({"available":true}),
            Err(error) => json!({"available":false,"error":error}),
        };
        info.capabilities["commandEnvironment"] = json!({"path":self.config.command_search_path,
            "unrestrictedPath":self.config.unrestricted_command_search_path,
            "notices":self.config.command_environment_notices,
            "readOnlyToolchains":self.config.toolchain_roots,"inheritsCredentials":false});
        if self.config.file_helper.is_some() {
            info.capabilities["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("fs.execute"));
            info.capabilities["filesystem"] = json!({"maxChunkBytes":MAX_FILE_CHUNK,"maxEditFileBytes":MAX_EDIT_FILE,"symlinks":"reject","writeSerialization":if self.config.concurrent_writes { "filePaths" } else { "conflictingPaths" },"externalConcurrentCAS":false,"artifactDelivery":true,"search":"scopedNativeV1"});
        }
        if let Some(helper) = &self.config.file_helper {
            info.capabilities["builtinTools"] = json!({"searchFiles":{"path":helper,"version":1}});
        }
        if self.backend.supports_input() {
            info.capabilities["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("process.write"));
            info.capabilities["processInput"] = json!({"stdin":true,"tty":true,"resize":false,"closeStdin":false,"maxBytes":MAX_FILE_CHUNK});
        }
        if self.backend.supports_terminal_control() {
            info.capabilities["methods"]
                .as_array_mut()
                .unwrap()
                .extend([json!("process.resize"), json!("process.closeStdin")]);
            info.capabilities["processInput"]["resize"] = json!(true);
            info.capabilities["processInput"]["closeStdin"] = json!(true);
            info.capabilities["processInput"]["ptyEof"] = json!("canonicalVEOF");
        }
        info
    }
    fn scope_summary(&self, state: &Registry) -> Vec<Value> {
        // 留出每种来源一个汇总桶，溢出也不丢失撤权中的资源。
        let mut buckets = BTreeMap::new();
        for scope in state.scopes.values() {
            let owner = &scope.info.owner;
            let id = owner.plugin_instance_id.as_ref().unwrap_or(&owner.task_id);
            let hash = |id: &str| {
                format!(
                    "{:x}",
                    Sha256::digest(format!("{}:{}:{id}", self.epoch, scope.owner_kind))
                )[..12]
                    .to_owned()
            };
            let mut key = (scope.owner_kind, hash(id));
            if buckets.len() >= 11 && !buckets.contains_key(&key) {
                key.1 = hash("");
            }
            count_scope(buckets.entry(key).or_default(), scope.info.state);
        }
        buckets.into_iter().map(|((kind,hash),[active,revoking,closed])|json!({
            "ownerKind":kind,"ownerHash":hash,"activeCount":active,"revokingCount":revoking,"retainedClosedCount":closed
        })).collect()
    }
    pub fn status(&self) -> Value {
        let state = self.registry.lock().unwrap();
        let recovery = state.failure_reason.as_ref().map(|reason| json!({
            "state": if state.backend_cleanup_confirmed { "restartRequired" } else { "inspectionRequired" },
            "reason": reason, "cleanupConfirmed": state.backend_cleanup_confirmed, "cleanupFailure": state.cleanup_failure,
            "processes": state.processes.values().filter(|p| !p.info.cleanup_confirmed).take(16).map(|p| &p.info).collect::<Vec<_>>(),
            "unconfirmedProcesses": state.processes.values().filter(|p| !p.info.cleanup_confirmed).count()
        }));
        // 累计输出同样只在 epoch 结束时返还，不能等下一次工具调用才发现已耗尽。
        let root = &state.scopes[&self.root].info;
        let output_rotation =
            u128::from(root.output_bytes) * 5 >= u128::from(root.limits.output_bytes) * 4;
        json!({"scopeSummary":self.scope_summary(&state),"rotationRecommended":state.scopes.len()*5>=self.config.max_scopes*4||state.operations.len()*5>=self.config.max_operations*4||output_rotation,"runtimeEpoch":self.epoch,"scopes":{"used":state.scopes.len(),"limit":self.config.max_scopes},
            "admissionOpen":state.scopes[&self.root].info.state == ScopeState::Active,"recovery":recovery,
            "operations":{"used":state.operations.len(),"limit":self.config.max_operations},
            "activeProcesses":root.active_processes,"executingProcesses":state.scopes[&self.root].executing,
            "queuedProcesses":state.waiting.len(),
            "outputBytes":{"used":state.scopes[&self.root].info.output_bytes,"limit":state.scopes[&self.root].info.limits.output_bytes}})
    }
    fn check_handle(&self, value: &str, kind: &str) -> Result<()> {
        let prefix = format!("{}:{kind}:", self.epoch);
        if value
            .strip_prefix(&prefix)
            .and_then(|s| uuid::Uuid::parse_str(s).ok())
            .is_none()
        {
            return Err(Error::new(
                ErrorCode::StaleHandle,
                "handle or operation belongs to another runtime epoch or kind",
            ));
        }
        Ok(())
    }
    fn changed(&self) {
        self.updates
            .send_modify(|version| *version = version.wrapping_add(1));
    }
    fn validate_operation(&self, operation_id: &str) -> Result<()> {
        self.check_handle(operation_id, "op")
    }

    pub fn scope(&self, scope_id: &str) -> Result<ScopeInfo> {
        self.check_handle(scope_id, "scope")?;
        self.registry
            .lock()
            .unwrap()
            .scopes
            .get(scope_id)
            .map(|s| s.info.clone())
            .ok_or_else(not_found)
    }
    pub fn process(&self, process_id: &str) -> Result<ProcessInfo> {
        self.check_handle(process_id, "process")?;
        self.registry
            .lock()
            .unwrap()
            .processes
            .get(process_id)
            .map(|p| p.info.clone())
            .ok_or_else(not_found)
    }
    pub fn operation(&self, operation_id: &str) -> Result<OperationInfo> {
        self.validate_operation(operation_id)?;
        self.registry
            .lock()
            .unwrap()
            .operations
            .get(operation_id)
            .map(|o| o.info.clone())
            .ok_or_else(not_found)
    }

    pub fn create_participant_scope(&self, request: CreateParticipantScope) -> Result<ScopeInfo> {
        // The connection root is an epoch-bound capability, never owner metadata.
        if request.authority_scope_id != self.connection_info().root_scope_id {
            return Err(denied(
                "participant admission requires this connection root",
            ));
        }
        let digest = digest("scope.createParticipant", &request)?;
        self.create_scope_inner(request.scope, Some(request.participation), None, digest)
    }

    pub fn check_scope(&self, request: CheckScope) -> Result<ScopeCheck> {
        let (reads, writes, network) = {
            let state = self.registry.lock().unwrap();
            ensure_active(state.scopes.get(&self.root).unwrap())?;
            self.validate_paths(&state, &request.parent_scope_id)?;
            let parent = state
                .scopes
                .get(&request.parent_scope_id)
                .ok_or_else(not_found)?;
            ensure_active(parent)?;
            let reads = self.workspace.roots(
                "readRoots",
                &request.permissions.read_roots,
                &parent.reads,
            )?;
            let writes = self.workspace.roots(
                "writeRoots",
                &request.permissions.write_roots,
                &parent.writes,
            )?;
            if writes.iter().any(|path| !within(path, &reads)) {
                return Err(denied(
                    "write roots must also be included in child read roots",
                ));
            }
            let network = match request.permissions.network {
                NetworkRequest::Deny => NetworkRequest::Deny,
                NetworkRequest::Inherit => parent.info.network,
            };
            (reads, writes, network)
        };
        // 预检可能执行可信沙箱探针，不持全局登记锁，也不创建 Scope/操作/任务进程。
        self.backend.check_scope(
            self.scope_access(&reads, &writes, network),
            !self.config.read_only_paths.is_empty(),
        )?;
        Ok(ScopeCheck { available: true })
    }

    fn scope_access(
        &self,
        reads: &[PathBuf],
        writes: &[PathBuf],
        network: NetworkRequest,
    ) -> ScopeAccess {
        if self.config.full_access
            && reads.iter().any(|p| p == std::path::Path::new("/"))
            && writes.iter().any(|p| p == std::path::Path::new("/"))
            && network == NetworkRequest::Inherit
        {
            ScopeAccess::Unrestricted
        } else {
            ScopeAccess::Restricted
        }
    }

    pub fn create_scope(&self, request: CreateScope) -> Result<ScopeInfo> {
        self.create_owned_scope(None, request)
    }
    pub fn create_owned_scope(
        &self,
        source: Option<ScopeSource>,
        request: CreateScope,
    ) -> Result<ScopeInfo> {
        let digest = digest("scope.create", &(source, &request))?;
        self.create_scope_inner(request, None, source, digest)
    }
    fn create_scope_inner(
        &self,
        request: CreateScope,
        role: Option<ScopeParticipation>,
        source: Option<ScopeSource>,
        digest: [u8; 32],
    ) -> Result<ScopeInfo> {
        self.validate_operation(&request.operation_id)?;
        self.check_handle(&request.parent_scope_id, "scope")?;
        if request.owner.task_id.is_empty()
            || request.owner.task_id.len() > 256
            || request
                .owner
                .plugin_instance_id
                .as_ref()
                .is_some_and(|id| id.is_empty() || id.len() > 256)
        {
            return Err(invalid("owner identifiers must contain 1..256 bytes"));
        }
        let mut state = self.registry.lock().unwrap();
        if let Some(old) = replay(&state, &request.operation_id, digest)? {
            return decode(
                old.borrow()
                    .clone()
                    .expect("scope creation is synchronous")?,
            );
        }
        self.admit_operation(&state)?;
        if request
            .owner
            .plugin_instance_id
            .as_ref()
            .is_some_and(|id| state.revoked_owners.contains(id))
        {
            return Err(Error::new(
                ErrorCode::ScopeClosed,
                "plugin instance was revoked; use a new generation identity",
            ));
        }
        self.validate_paths(&state, &request.parent_scope_id)?;
        if state.scopes.len() >= self.config.max_scopes {
            let mut totals = [0; 3];
            for scope in state.scopes.values() {
                count_scope(&mut totals, scope.info.state);
            }
            let [active, revoking, closed] = totals;
            let mut error =
                exhausted("scope capacity reached; restart the attached runtime after draining");
            error.details = Some(
                json!({"reason":"scopeCapacityReached","runtimeEpoch":self.epoch,
                "scopes":{"used":state.scopes.len(),"limit":self.config.max_scopes,"active":active,"revoking":revoking,"retainedClosed":closed},
                "rotationRecommended":true,"admissionOpen":state.scopes[&self.root].info.state==ScopeState::Active}),
            );
            return Err(error);
        }
        let parent = state
            .scopes
            .get(&request.parent_scope_id)
            .ok_or_else(not_found)?;
        ensure_active(parent)?;
        let reads =
            self.workspace
                .roots("readRoots", &request.permissions.read_roots, &parent.reads)?;
        let writes = self.workspace.roots(
            "writeRoots",
            &request.permissions.write_roots,
            &parent.writes,
        )?;
        if writes.iter().any(|path| !within(path, &reads)) {
            return Err(denied(
                "write roots must also be included in child read roots",
            ));
        }
        let limits = narrow(&parent.info.limits, &request.limits)?;
        let scope_id = handle(&self.epoch, "scope");
        let mut mask = parent.control_mask.clone();
        let mut extension = parent.extension;
        let role = match role {
            Some(ScopeParticipation::Extension {
                hook_task_scope_id,
                control_roots,
                plugin_dirs,
            }) => {
                if extension
                    || control_roots.is_empty()
                    || request.owner.plugin_instance_id.is_none()
                {
                    return Err(invalid("invalid extension scope"));
                }
                mask = control_mask(control_roots, plugin_dirs, &reads)?;
                extension = true;
                hook_task_scope_id.map(|task_scope_id| ScopeParticipation::Hook { task_scope_id })
            }
            Some(hook @ ScopeParticipation::Hook { .. }) if !extension => {
                mask = control_mask(Vec::new(), Vec::new(), &reads)?;
                extension = true;
                Some(hook)
            }
            other => other,
        };
        let participant = match role {
            Some(ScopeParticipation::Extension { .. }) => unreachable!(),
            None => parent.participant.clone(),
            Some(ScopeParticipation::Task {
                admission_window_ms,
            }) => {
                if parent.participant.is_some()
                    || admission_window_ms == 0
                    || admission_window_ms > 60_000
                    || admission_window_ms > limits.wall_time_ms
                {
                    return Err(denied(
                        "task group requires an ungrouped parent and a bounded admission window",
                    ));
                }
                Some(writes::Participant {
                    task: scope_id.clone(),
                    hook: false,
                    window: Duration::from_millis(admission_window_ms),
                })
            }
            Some(ScopeParticipation::Hook { task_scope_id }) => {
                let binding = parent
                    .participant
                    .as_ref()
                    .filter(|p| p.task == task_scope_id)
                    .ok_or_else(|| denied("hook parent must belong to the admitted task scope"))?;
                ensure_active(state.scopes.get(&task_scope_id).ok_or_else(not_found)?)?;
                Some(writes::Participant {
                    hook: true,
                    ..binding.clone()
                })
            }
        };
        let info = ScopeInfo {
            scope_id: scope_id.clone(),
            parent_scope_id: Some(request.parent_scope_id),
            state: ScopeState::Active,
            owner: request.owner,
            read_roots: reads.iter().map(|p| self.workspace.uri(p)).collect(),
            write_roots: writes.iter().map(|p| self.workspace.uri(p)).collect(),
            network: match request.permissions.network {
                NetworkRequest::Deny => NetworkRequest::Deny,
                NetworkRequest::Inherit => parent.info.network,
            },
            limits,
            active_processes: 0,
            output_bytes: 0,
            cleanup_error: None,
        };
        let directories = bind_directories(&reads, &writes)?;
        self.backend.check_scope(
            if extension {
                ScopeAccess::Restricted
            } else {
                self.scope_access(&reads, &writes, info.network)
            },
            !self.config.read_only_paths.is_empty(),
        )?;
        state.scopes.insert(
            scope_id,
            Scope {
                executing: 0,
                participant,
                control_mask: mask,
                extension,
                owner_kind: if info.owner.plugin_instance_id.is_some() {
                    "plugin"
                } else {
                    match source {
                        Some(ScopeSource::Turn) => "turn",
                        Some(ScopeSource::Terminal) => "terminal",
                        None => "unknown",
                    }
                },
                info: info.clone(),
                reads,
                writes,
                directories,
            },
        );
        let operation = new_operation(request.operation_id.clone(), digest);
        state
            .operations
            .insert(request.operation_id.clone(), operation);
        complete_operation(
            &mut state,
            &request.operation_id,
            Ok(json!(info)),
            OperationState::Succeeded,
        );
        self.changed();
        Ok(info)
    }
    fn admit_operation(&self, state: &Registry) -> Result<()> {
        ensure_active(state.scopes.get(&self.root).unwrap())?;
        if state.operations.len() >= self.config.max_operations {
            return Err(exhausted(
                "operation retention capacity reached; existing keys remain queryable",
            ));
        }
        Ok(())
    }

    fn validate_paths(&self, state: &Registry, scope_id: &str) -> Result<()> {
        self.workspace.validate()?;
        for directory in &self.read_only_directories {
            directory.validate()?;
        }
        if !state.scopes.contains_key(scope_id) {
            return Err(not_found());
        }
        for id in ancestors(state, scope_id) {
            for directory in &state.scopes[&id].directories {
                directory.validate()?;
            }
        }
        Ok(())
    }

    pub async fn start(self: &Arc<Self>, request: StartProcess) -> Result<ProcessRef> {
        let completion =
            self.admit_process(&mut self.registry.lock().unwrap(), &request, None, false)?;
        process_result(completion).await
    }

    /// 等待和执行使用同一份操作回执；丢弃调用方后由 Supervisor 继续结算。
    pub async fn start_queued(self: &Arc<Self>, request: StartProcess) -> Result<ProcessRef> {
        let completion =
            self.admit_process(&mut self.registry.lock().unwrap(), &request, None, true)?;
        process_result(completion).await
    }

    fn admit_process(
        self: &Arc<Self>,
        state: &mut Registry,
        request: &StartProcess,
        helper: Option<&FileHelper>,
        wait_for_capacity: bool,
    ) -> Result<CompletionReceiver> {
        self.validate_operation(&request.operation_id)?;
        self.check_handle(&request.scope_id, "scope")?;
        let digest = if helper.is_some() {
            digest_bounded("process.start", request, 2 * MAX_FRAME_BYTES + 4096)?
        } else {
            digest(
                if wait_for_capacity {
                    "process.startQueued"
                } else {
                    "process.start"
                },
                request,
            )?
        };
        if let Some(existing) = replay(state, &request.operation_id, digest)? {
            return Ok(existing);
        }
        self.admit_operation(state)?;
        validate_process(
            request,
            state
                .scopes
                .get(&request.scope_id)
                .is_some_and(|scope| scope.extension && scope.participant.is_none()),
        )?;
        ensure_active(state.scopes.get(&request.scope_id).ok_or_else(not_found)?)?;
        let result = self.register_process(state, request, helper, digest, wait_for_capacity);
        // 显式排队入口已经受理，准入阶段确定的拒绝也必须按原键留存。
        if let Err(error) = &result
            && wait_for_capacity
            && helper.is_none()
        {
            state.operations.insert(
                request.operation_id.clone(),
                new_operation(request.operation_id.clone(), digest),
            );
            complete_operation(
                state,
                &request.operation_id,
                Err(error.clone()),
                OperationState::Failed,
            );
        }
        result
    }

    fn output_exhaustion(&self, state: &Registry, ancestors: &[String]) -> Option<Error> {
        // 祖先列表以根结尾；多个预算同时耗尽时报告影响范围最大的一个。
        let scope = ancestors
            .iter()
            .rev()
            .map(|id| &state.scopes[id].info)
            .find(|scope| scope.output_bytes >= scope.limits.output_bytes)?;
        let root = scope.scope_id == self.root;
        let mut error = exhausted("ancestor cumulative output budget exhausted");
        error.details = Some(json!({
            "reason": if root { "RUNTIME_CUMULATIVE_OUTPUT_EXHAUSTED" } else { "SCOPE_CUMULATIVE_OUTPUT_EXHAUSTED" },
            "rootExhausted":root, "resource":"outputBytes", "used":scope.output_bytes,
            "limit":scope.limits.output_bytes, "runtimeEpoch":self.epoch
        }));
        Some(error)
    }

    fn register_process(
        self: &Arc<Self>,
        state: &mut Registry,
        request: &StartProcess,
        helper: Option<&FileHelper>,
        digest: [u8; 32],
        wait_for_capacity: bool,
    ) -> Result<CompletionReceiver> {
        if (request.tty || request.pipe_stdin) && !self.backend.supports_input() {
            return Err(Error::new(
                ErrorCode::Unsupported,
                "backend does not support stdin or TTY",
            ));
        }
        self.validate_paths(state, &request.scope_id)?;
        let cwd = self.workspace.resolve(&request.cwd)?;
        let scope = state.scopes.get(&request.scope_id).ok_or_else(not_found)?;
        ensure_active(scope)?;
        if let Some(uri) = &request.required_read_path {
            filesystem::covering_root(&self.workspace.file_path(uri)?, &scope.reads, false)?;
        }
        if !within(&cwd, &scope.reads) {
            return Err(denied("cwd is outside scope read roots"));
        }
        // Match the sandbox's explicitly restored package/data directories.
        // Resolve aliases before checking the mask, even with a host-wide read grant.
        if within(&cwd, &scope.control_mask.denied)
            && !within(&cwd, &scope.control_mask.plugin_dirs)
        {
            return Err(denied("cwd is inside a masked control directory"));
        }
        let charge_output = !helper.is_some_and(|helper| helper.read_for_history);
        let mut ceiling = scope.info.limits.clone();
        ceiling.output_bytes = if charge_output {
            ceiling.output_bytes.min(self.config.limits.output_bytes)
        } else {
            filesystem::MAX_HELPER_RESPONSE_BYTES as u64
        };
        let limits = narrow(&ceiling, &request.limits)?;
        let deadline = Instant::now() + Duration::from_millis(limits.wall_time_ms);
        let task_program = (helper.is_none()
            && !self.config.task_credential_commands.is_empty()
            && PathBuf::from(&request.argv[0]).is_absolute())
        .then(|| std::fs::canonicalize(&request.argv[0]).ok())
        .flatten()
        .filter(|path| self.config.task_credential_commands.contains(path));
        // 凭据接收方由可信部署固定；只开放该可执行文件，不放宽所在目录。
        let trusted_executable = helper
            .map(|helper| helper.executable.clone())
            .or_else(|| task_program.clone());
        let scope_access = if scope.extension {
            ScopeAccess::Restricted
        } else {
            self.scope_access(&scope.reads, &scope.writes, scope.info.network)
        };
        let mut execution = Execution {
            process_id: handle(&self.epoch, "process"),
            argv: request.argv.clone(),
            cwd,
            env: request.env.clone(),
            read_roots: scope.reads.clone(),
            write_roots: scope.writes.clone(),
            read_only_paths: self.config.read_only_paths.clone(),
            scope_access,
            control_mask: scope.control_mask.clone(),
            trusted_executable,
            builtin_executables: self.config.file_helper.iter().cloned().collect(),
            toolchain_roots: self.config.toolchain_roots.clone(),
            tty: request.tty,
            pipe_stdin: request.pipe_stdin,
            detach: request.detach,
            network: scope.info.network,
        };
        if request.detach && (request.tty || request.pipe_stdin) {
            return Err(invalid(
                "detached processes cannot allocate a PTY or keep stdin open",
            ));
        }
        if let Some(program) = task_program {
            // 使用已验证的目标执行，避免再次通过调用方的软链接解析。
            execution.argv[0] = program.to_string_lossy().into_owned();
            // Package scopes and their descendants never inherit provider secrets.
            if !ancestors(state, &request.scope_id)
                .iter()
                .any(|id| state.scopes[id].info.owner.plugin_instance_id.is_some())
            {
                execution.env.extend(self.config.task_environment.clone());
            }
        }
        if helper.is_some_and(|helper| !helper.writes) {
            execution.write_roots.clear();
        }
        let unrestricted_environment = !scope.extension
            && self.config.full_access
            && execution.read_only_paths.is_empty()
            && execution
                .write_roots
                .iter()
                .any(|p| p == std::path::Path::new("/"))
            && execution.network == NetworkRequest::Inherit;
        if request.detach && !unrestricted_environment {
            return Err(denied(
                "detached background services require unrestricted full-access permissions",
            ));
        }
        if unrestricted_environment {
            // 只有未收窄的宿主执行复用登录会话的 SSH agent；不继承 token 或私钥。
            // 固定只读输入也会启用 native 沙箱，不能因此泄漏宿主 HOME 或认证 socket。
            for name in [
                "PATH",
                "HOME",
                "TMPDIR",
                "LANG",
                "LC_ALL",
                "TERM",
                "SSH_AUTH_SOCK",
            ] {
                if name == "PATH" && self.config.command_search_path.is_some() {
                    continue;
                }
                if let Ok(value) = std::env::var(name) {
                    execution.env.entry(name.into()).or_insert(value);
                }
            }
            for (name, value) in areal_runtime_host_tools::deployment_environment()
                .into_iter()
                .chain(areal_runtime_host_tools::network_environment())
                .chain(areal_runtime_host_tools::unrestricted_runtime_environment())
            {
                if let Some(value) = value.to_str() {
                    execution
                        .env
                        .entry(name)
                        .or_insert_with(|| value.to_owned());
                }
            }
        }
        execution.env.entry("PATH".into()).or_insert_with(|| {
            (if unrestricted_environment {
                self.config
                    .unrestricted_command_search_path
                    .as_ref()
                    .or(self.config.command_search_path.as_ref())
            } else {
                self.config.command_search_path.as_ref()
            })
            .cloned()
            .unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".into())
        });
        if !execution.env.contains_key("HOME") {
            // 受限进程不能依赖系统账户查询；HOME 只指向已获授权的目录。
            // 优先使用 Core 的每线程 scratch，不导入宿主 home、配置或凭据。
            let home = execution
                .env
                .get("TMPDIR")
                .map(PathBuf::from)
                .or_else(|| {
                    let scratch = self.workspace.scratch_root()?;
                    if within(scratch, &scope.reads) {
                        Some(scratch.clone())
                    } else {
                        scope
                            .writes
                            .iter()
                            .chain(&scope.reads)
                            .find(|path| path.starts_with(scratch))
                            .cloned()
                    }
                })
                .filter(|path| path.is_absolute())
                .and_then(|path| path.canonicalize().ok())
                .filter(|path| path.is_dir() && within(path, &scope.reads))
                .unwrap_or_else(|| execution.cwd.clone());
            let home = home.to_string_lossy().into_owned();
            execution
                .env
                .entry("TMPDIR".into())
                .or_insert_with(|| home.clone());
            execution.env.insert("HOME".into(), home);
        }
        let write_paths = if execution.write_roots.is_empty()
            || (self.config.concurrent_writes && helper.is_none() && scope.participant.is_none())
        {
            Vec::new()
        } else if let Some(helper) = helper {
            vec![helper.path.clone()]
        } else {
            execution.write_roots.clone()
        };
        let participant = scope.participant.clone();
        let ancestors = ancestors(state, &request.scope_id);
        let mut at_capacity = false;
        for ancestor in &ancestors {
            let scope = &state.scopes[ancestor];
            ensure_active(scope)?;
            at_capacity |= scope.executing >= scope.info.limits.max_processes;
        }
        if charge_output && let Some(error) = self.output_exhaustion(state, &ancestors) {
            return Err(error);
        }
        if limits.max_processes == 0 || limits.output_bytes == 0 {
            return Err(exhausted("process budget is zero"));
        }
        if at_capacity && !wait_for_capacity {
            return Err(exhausted("ancestor process budget exhausted"));
        }
        let output = Output::new(self.config.output_window_bytes)?;
        let ticket = state
            .writes
            .register(&self.workspace.root, write_paths, participant);
        state.waiting.insert(ticket, execution.process_id.clone());
        for ancestor in &ancestors {
            state
                .scopes
                .get_mut(ancestor)
                .unwrap()
                .info
                .active_processes += 1;
        }
        let process_id = execution.process_id.clone();
        let cancel = CancellationToken::new();
        state.processes.insert(
            process_id.clone(),
            Process {
                file_operation: helper.map(|h| h.operation_id.clone()),
                deadline,
                ticket,
                executing: false,
                info: ProcessInfo {
                    process_id: process_id.clone(),
                    scope_id: request.scope_id.clone(),
                    state: ProcessState::Starting,
                    exit_code: None,
                    signal: None,
                    sandbox_denied: false,
                    stop_reason: None,
                    cleanup_error: None,
                    cleanup_confirmed: false,
                    background_descendants_signalled: false,
                    failure_reason: None,
                },
                ancestors,
                cancel,
                limits,
                output,
                charge_output,
                accepts_stdin: request.tty || request.pipe_stdin,
            },
        );
        let operation = new_operation(request.operation_id.clone(), digest);
        let receiver = operation.complete.subscribe();
        state
            .operations
            .insert(request.operation_id.clone(), operation);
        schedule_waiters(state);
        // 在同一个准入临界区登记资源和任务。调用方丢弃 future 不会丢掉创建任务。
        let runtime = self.clone();
        let operation_id = request.operation_id.clone();
        self.tasks.spawn(async move {
            let result = std::panic::AssertUnwindSafe(runtime.run(&operation_id, execution))
                .catch_unwind()
                .await;
            if result.is_err() {
                runtime.unknown(&process_id, &operation_id, "execution supervisor panicked");
                runtime.fence_backend().await;
            }
        });
        self.changed();
        Ok(receiver)
    }

    async fn run(self: &Arc<Self>, operation_id: &str, execution: Execution) {
        let process_id = execution.process_id.clone();
        let (cancel, deadline) = {
            let state = self.registry.lock().unwrap();
            let process = &state.processes[&process_id];
            (process.cancel.clone(), process.deadline)
        };
        // 只在写路径与全部祖先的名额同时可用时执行，不把排队对象当成运行中的名额。
        let mut updates = self.updates.subscribe();
        loop {
            updates.borrow_and_update();
            let admission = {
                let mut state = self.registry.lock().unwrap();
                let process = &state.processes[&process_id];
                if cancel.is_cancelled() {
                    Err(Error::new(
                        ErrorCode::ScopeClosed,
                        "cancelled before backend admission",
                    ))
                } else if Instant::now() >= deadline {
                    Err(exhausted("process admission deadline exceeded"))
                } else if process.charge_output
                    && let Some(error) = self.output_exhaustion(&state, &process.ancestors)
                {
                    Err(error)
                } else if process.executing {
                    let scope = process.info.scope_id.clone();
                    let file_operation = process.file_operation.clone();
                    self.validate_paths(&state, &scope).map(|()| {
                        for id in std::iter::once(operation_id).chain(file_operation.as_deref()) {
                            state.operations.get_mut(id).unwrap().info.state =
                                OperationState::Running;
                        }
                        None
                    })
                } else {
                    Ok(Some(
                        state
                            .writes
                            .wake_at(process.ticket)
                            .unwrap_or(deadline)
                            .min(deadline),
                    ))
                }
            };
            match admission {
                Ok(None) => break,
                Err(error) => {
                    let status = if error.code == ErrorCode::ScopeClosed {
                        OperationState::Cancelled
                    } else {
                        OperationState::Failed
                    };
                    self.start_failed(&process_id, operation_id, error, status);
                    return;
                }
                Ok(Some(wake)) => {
                    tokio::select! { biased;
                        _ = cancel.cancelled() => {},
                        _ = tokio::time::sleep_until(wake) => {
                            if wake < deadline {
                                schedule_waiters(&mut self.registry.lock().unwrap());
                                self.changed();
                            }
                        },
                        _ = updates.changed() => {},
                    }
                }
            }
        }
        let started = tokio::time::timeout_at(
            deadline.min(tokio::time::Instant::now() + Duration::from_secs(5)),
            self.backend.start(execution),
        )
        .await;
        let mut events = match started {
            Ok(Ok(events)) => events,
            Ok(Err(error))
                if !matches!(
                    error.code,
                    ErrorCode::Unavailable | ErrorCode::CleanupFailed
                ) =>
            {
                self.start_failed(&process_id, operation_id, error, OperationState::Failed);
                return;
            }
            other => {
                let reason = match other {
                    Ok(Err(error)) => format!("backend start outcome is unknown: {error}"),
                    Err(_) => "backend start outcome is unknown: startup deadline exceeded".into(),
                    Ok(Ok(_)) => unreachable!(),
                };
                self.unknown(&process_id, operation_id, &reason);
                self.fence_backend().await;
                return;
            }
        };
        {
            let mut state = self.registry.lock().unwrap();
            let process = state.processes.get_mut(&process_id).unwrap();
            process.info.state = ProcessState::Running;
            let result = ProcessRef {
                process_id: process_id.clone(),
                scope_id: process.info.scope_id.clone(),
            };
            complete_operation(
                &mut state,
                operation_id,
                Ok(json!(result)),
                OperationState::Succeeded,
            );
            self.changed();
        }
        let mut stopping = false;
        let mut cleanup_deadline = deadline;
        let mut termination = None;
        let mut exited = false;
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled(), if !stopping => {
                    stopping = true;
                    cleanup_deadline = tokio::time::Instant::now() + self.config.cleanup_timeout;
                    let backend = self.backend.clone(); let id = process_id.clone();
                    termination = Some(Box::pin(async move { backend.terminate(&id).await }));
                }
                _ = tokio::time::sleep_until(deadline), if !stopping => {
                    self.stop(&process_id, "wallTimeMs exceeded").expect("owned process");
                }
                _ = tokio::time::sleep_until(cleanup_deadline), if stopping => {
                    self.unknown(&process_id, operation_id, "executor cleanup timed out");
                    self.fence_backend().await;
                    return;
                }
                result = async { termination.as_mut().unwrap().await }, if termination.is_some() => {
                    termination = None;
                    if result.is_err() {
                        self.unknown(&process_id, operation_id, "executor termination could not be confirmed");
                        self.fence_backend().await;
                        return;
                    }
                }
                event = events.recv() => match event {
                    Some(Event::Output(stream, bytes)) => self.append(&process_id, stream, &bytes),
                    Some(Event::Failed { error, cleanup_confirmed }) => {
                        let reason = format!("executor failed: {error}");
                        if cleanup_confirmed {
                            self.execution_unknown(&process_id, operation_id, &reason);
                        } else {
                            self.unknown(&process_id, operation_id, &reason);
                            self.fence_backend().await;
                        }
                        return;
                    }
                    Some(Event::Exited { exit_code, signal, sandbox_denied, background_descendants_signalled }) if !exited => {
                        exited = true;
                        let mut state = self.registry.lock().unwrap();
                        let process = state.processes.get_mut(&process_id).unwrap();
                        process.info.background_descendants_signalled = background_descendants_signalled;
                        process.info.exit_code = exit_code; process.info.signal = signal.map(|n| n.to_string()); process.info.sandbox_denied = sandbox_denied;
                    }
                    Some(Event::Closed) if exited => { self.finished(&process_id); return; }
                    _ => {
                        self.unknown(&process_id, operation_id, "executor output/exit stream was lost or violated ordering");
                        self.fence_backend().await;
                        return;
                    }
                }
            }
        }
    }
    fn append(&self, process_id: &str, stream: OutputStream, bytes: &[u8]) {
        let mut state = self.registry.lock().unwrap();
        let process = &state.processes[process_id];
        let owners = process.ancestors.clone();
        let mut allowed = process
            .limits
            .output_bytes
            .saturating_sub(process.output.end);
        if process.charge_output {
            for owner in &owners {
                let scope = &state.scopes[owner].info;
                allowed = allowed.min(scope.limits.output_bytes.saturating_sub(scope.output_bytes));
            }
        }
        let accepted = (bytes.len() as u64).min(allowed) as usize;
        if process.charge_output {
            for owner in &owners {
                state.scopes.get_mut(owner).unwrap().info.output_bytes += accepted as u64;
            }
        }
        let process = state.processes.get_mut(process_id).unwrap();
        if let Err(error) = process.output.append(stream, &bytes[..accepted]) {
            process.output.truncated = true;
            process.info.stop_reason.get_or_insert(error.message);
            process.cancel.cancel();
        }
        if accepted < bytes.len() {
            process.output.truncated = true;
            process
                .info
                .stop_reason
                .get_or_insert_with(|| "outputBytes exceeded".into());
            process.cancel.cancel();
        }
        self.changed();
    }
    fn finished(&self, process_id: &str) {
        let mut state = self.registry.lock().unwrap();
        release_process(&mut state, process_id);
        self.changed();
    }
    fn start_failed(
        &self,
        process_id: &str,
        operation_id: &str,
        error: Error,
        status: OperationState,
    ) {
        let mut state = self.registry.lock().unwrap();
        state
            .processes
            .get_mut(process_id)
            .unwrap()
            .info
            .stop_reason = Some(error.message.clone());
        complete_operation(&mut state, operation_id, Err(error), status);
        release_process(&mut state, process_id);
        self.changed();
    }
    fn unknown(&self, process_id: &str, operation_id: &str, reason: &str) {
        // Cleanup uncertainty never releases path ownership to another execution.
        let mut state = self.registry.lock().unwrap();
        let process = state.processes.get_mut(process_id).unwrap();
        process.info.state = ProcessState::Unknown;
        process.info.cleanup_error = Some(reason.into());
        process.info.failure_reason = Some(reason.into());
        process.output.close();
        process.output.truncated = true;
        let owners = process.ancestors.clone();
        for owner in owners {
            state.scopes.get_mut(&owner).unwrap().info.cleanup_error = Some(reason.into());
        }
        if matches!(
            state.operations[operation_id].info.state,
            OperationState::Accepted | OperationState::Running
        ) {
            complete_operation(
                &mut state,
                operation_id,
                Err(unavailable(reason)),
                OperationState::Unknown,
            );
        }
        // 丢失后端事实时封闭整个连接；不释放未知资源的名额、不伪造 CLOSED。
        state.failure_reason.get_or_insert_with(|| reason.into());
        state.backend_cleanup_confirmed = false;
        revoke_locked(&mut state, &self.root);
        self.changed();
    }

    fn execution_unknown(&self, process_id: &str, operation_id: &str, reason: &str) {
        let mut state = self.registry.lock().unwrap();
        let process = state.processes.get_mut(process_id).unwrap();
        process.info.state = ProcessState::Unknown;
        process.info.failure_reason = Some(reason.into());
        process.output.truncated = true;
        let scope = process.info.scope_id.clone();
        if matches!(
            state.operations[operation_id].info.state,
            OperationState::Accepted | OperationState::Running
        ) {
            complete_operation(
                &mut state,
                operation_id,
                Err(unavailable(reason)),
                OperationState::Unknown,
            );
        }
        // 后端已证明资源清理，仅隔离本执行所属的 Scope；UNKNOWN 历史不改写、不重放。
        release_process(&mut state, process_id);
        if scope != self.root {
            revoke_locked(&mut state, &scope);
        }
        self.changed();
    }

    async fn fence_backend(&self) {
        let result =
            tokio::time::timeout(self.config.cleanup_timeout, self.backend.shutdown()).await;
        if matches!(result, Ok(Ok(()))) {
            let mut state = self.registry.lock().unwrap();
            state.backend_cleanup_confirmed = true;
            state.cleanup_failure = None;
            let unknown: Vec<_> = state
                .processes
                .iter()
                .filter(|(_, p)| p.info.state == ProcessState::Unknown)
                .map(|(id, _)| id.clone())
                .collect();
            for id in unknown {
                state.processes.get_mut(&id).unwrap().info.cleanup_error = None;
                release_process(&mut state, &id);
            }
            for scope in state.scopes.values_mut() {
                scope.info.cleanup_error = None;
            }
            close_empty_scopes(&mut state);
            self.changed();
        } else {
            let mut state = self.registry.lock().unwrap();
            state.cleanup_failure = Some(match result {
                Ok(Err(error)) => error.to_string(),
                Err(_) => "backend shutdown cleanup deadline exceeded".into(),
                Ok(Ok(())) => unreachable!(),
            });
            self.changed();
        }
    }

    fn stop(&self, process_id: &str, reason: &str) -> Result<()> {
        self.check_handle(process_id, "process")?;
        let mut state = self.registry.lock().unwrap();
        let process = state.processes.get_mut(process_id).ok_or_else(not_found)?;
        if matches!(
            process.info.state,
            ProcessState::Starting | ProcessState::Running
        ) {
            process
                .info
                .stop_reason
                .get_or_insert_with(|| reason.into());
            process.cancel.cancel();
        }
        Ok(())
    }
    pub fn terminate(&self, process_id: &str) -> Result<()> {
        self.stop(process_id, "process terminated")
    }
    pub fn revoke(&self, scope_id: &str) -> Result<ScopeInfo> {
        self.check_handle(scope_id, "scope")?;
        let mut state = self.registry.lock().unwrap();
        if !state.scopes.contains_key(scope_id) {
            return Err(not_found());
        }
        revoke_locked(&mut state, scope_id);
        self.changed();
        Ok(state.scopes[scope_id].info.clone())
    }
    /// Owner identity includes the plugin generation. Revocation is permanent
    /// for this epoch, including when no scope has been created yet.
    pub fn revoke_owner(&self, request: RevokeOwner) -> Result<OwnerRevocation> {
        let owner = request.plugin_instance_id;
        if owner.is_empty() || owner.len() > 256 {
            return Err(invalid("owner identifiers must contain 1..256 bytes"));
        }
        let mut state = self.registry.lock().unwrap();
        if !state.revoked_owners.contains(&owner)
            && state.revoked_owners.len() >= self.config.max_scopes
        {
            return Err(exhausted("owner revocation retention capacity reached"));
        }
        state.revoked_owners.insert(owner.clone());
        let scope_ids: Vec<String> = state
            .scopes
            .iter()
            .filter(|(_, scope)| scope.info.owner.plugin_instance_id.as_ref() == Some(&owner))
            .map(|(id, _)| id.clone())
            .collect();
        for id in &scope_ids {
            revoke_locked(&mut state, id);
        }
        self.changed();
        Ok(OwnerRevocation {
            plugin_instance_id: owner,
            scope_ids,
        })
    }
    pub async fn wait_closed(&self, scope_id: &str) -> Result<ScopeInfo> {
        let mut updates = self.updates.subscribe();
        loop {
            let scope = self.scope(scope_id)?;
            if let Some(error) = &scope.cleanup_error {
                return Err(Error::new(ErrorCode::CleanupFailed, error));
            }
            if scope.state == ScopeState::Closed {
                return Ok(scope);
            }
            if scope.state == ScopeState::Active {
                return Err(invalid("revoke the scope before waiting for closure"));
            }
            updates
                .changed()
                .await
                .map_err(|_| unavailable("runtime stopped"))?;
        }
    }
    pub async fn wait_process(&self, process_id: &str) -> Result<ProcessInfo> {
        let mut updates = self.updates.subscribe();
        loop {
            let process = self.process(process_id)?;
            if process.state == ProcessState::Unknown {
                return Err(Error::new(
                    ErrorCode::CleanupFailed,
                    process
                        .failure_reason
                        .or(process.cleanup_error)
                        .unwrap_or_else(|| "process outcome or cleanup is unknown".into()),
                ));
            }
            if process.state == ProcessState::Exited {
                return Ok(process);
            }
            updates
                .changed()
                .await
                .map_err(|_| unavailable("runtime stopped"))?;
        }
    }
    pub async fn output(&self, request: ReadOutput) -> Result<OutputPage> {
        self.check_handle(&request.process_id, "process")?;
        if request.max_bytes == 0 || request.max_bytes > MAX_READ_BYTES || request.wait_ms > 1000 {
            return Err(invalid("maxBytes must be 1..65536 and waitMs at most 1000"));
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(request.wait_ms);
        let mut updates = self.updates.subscribe();
        loop {
            let page = {
                let state = self.registry.lock().unwrap();
                state
                    .processes
                    .get(&request.process_id)
                    .ok_or_else(not_found)?
                    .output
                    .page(
                        &request.process_id,
                        request.after.as_deref(),
                        request.max_bytes,
                    )?
            };
            if !page.chunks.is_empty()
                || page.closed
                || page.gap
                || page.truncated
                || tokio::time::Instant::now() >= deadline
            {
                return Ok(page);
            }
            tokio::select! { _ = tokio::time::sleep_until(deadline) => {}, _ = updates.changed() => {} }
        }
    }
    /// 关闭准入并确认任务资源清理；装配宿主随后关闭执行后端。
    pub async fn drain(&self) -> Result<()> {
        self.revoke(&self.root)?;
        self.tasks.close();
        self.tasks.wait().await;
        self.wait_closed(&self.root).await?;
        Ok(())
    }

    /// 独立使用 Supervisor 时，同时收尾任务资源与执行后端。
    pub async fn shutdown(&self) -> Result<()> {
        let clean = self.drain().await;
        let backend = self.backend.shutdown().await;
        clean?;
        backend
    }
}

fn handle(epoch: &str, kind: &str) -> String {
    format!("{epoch}:{kind}:{}", uuid::Uuid::new_v4())
}
fn bind_directories(reads: &[PathBuf], writes: &[PathBuf]) -> Result<Vec<Directory>> {
    reads
        .iter()
        .chain(writes)
        .map(|path| Directory::bind(path))
        .collect()
}
fn not_found() -> Error {
    Error::new(
        ErrorCode::NotFound,
        "resource or retained operation not found",
    )
}
fn unavailable(message: &str) -> Error {
    Error::new(ErrorCode::Unavailable, message)
}
fn exhausted(message: &str) -> Error {
    Error::new(ErrorCode::ResourceExhausted, message)
}
async fn process_result(mut completion: CompletionReceiver) -> Result<ProcessRef> {
    loop {
        if let Some(result) = completion.borrow().clone() {
            return decode(result?);
        }
        completion
            .changed()
            .await
            .map_err(|_| unavailable("process result channel closed"))?;
    }
}
fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value)
        .map_err(|_| unavailable("stored operation result is inconsistent"))
}
fn digest(method: &str, value: &impl serde::Serialize) -> Result<[u8; 32]> {
    // Binary input expands in base64; keep room for the RPC frame while
    // accepting the protocol's complete 64 KiB raw-byte chunk.
    let limit = if matches!(method, "fs.execute" | "process.write") {
        MAX_FRAME_BYTES - 4096
    } else {
        64 * 1024
    };
    digest_bounded(method, value, limit)
}
fn digest_bounded(method: &str, value: &impl serde::Serialize, limit: usize) -> Result<[u8; 32]> {
    let bytes = serde_json::to_vec(&(method, value)).map_err(|_| invalid("invalid operation"))?;
    if bytes.len() > limit {
        return Err(invalid("operation payload exceeds its encoded byte limit"));
    }
    Ok(Sha256::digest(bytes).into())
}
fn new_operation(id: String, digest: [u8; 32]) -> Operation {
    Operation {
        digest,
        info: OperationInfo {
            operation_id: id,
            state: OperationState::Accepted,
            result: None,
            error: None,
        },
        complete: watch::channel(None).0,
    }
}
fn replay(state: &Registry, id: &str, digest: [u8; 32]) -> Result<Option<CompletionReceiver>> {
    match state.operations.get(id) {
        None => Ok(None),
        Some(old) if old.digest == digest => Ok(Some(old.complete.subscribe())),
        Some(_) => Err(Error::new(
            ErrorCode::Conflict,
            "operationId was already used for a different request",
        )),
    }
}
fn complete_operation(
    state: &mut Registry,
    id: &str,
    result: Result<Value>,
    status: OperationState,
) {
    let operation = state.operations.get_mut(id).unwrap();
    operation.info.state = status;
    match &result {
        Ok(value) => operation.info.result = Some(value.clone()),
        Err(error) => operation.info.error = Some(error.clone()),
    }
    operation.complete.send_replace(Some(result));
}
fn ensure_active(scope: &Scope) -> Result<()> {
    if scope.info.state != ScopeState::Active {
        Err(Error::new(
            ErrorCode::ScopeClosed,
            "scope admission is closed",
        ))
    } else {
        Ok(())
    }
}
fn ancestors(state: &Registry, scope_id: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut next = Some(scope_id);
    while let Some(id) = next {
        ids.push(id.into());
        next = state.scopes[id].info.parent_scope_id.as_deref();
    }
    ids
}
// 保留与后端执行分离的等待集合。按受理顺序挑选可运行者，冲突的早到写由路径队列保护；
// 同时修改路径租约和所有祖先的执行计数，任何一项不可用都不持有半份资源。
fn schedule_waiters(state: &mut Registry) {
    let now = Instant::now();
    state.writes.refresh(now);
    state.waiting.retain(|ticket, id| {
        let process = state.processes.get_mut(id).unwrap();
        if process.cancel.is_cancelled()
            || now >= process.deadline
            || process.ancestors.iter().any(|id| {
                let scope = &state.scopes[id];
                scope.info.state != ScopeState::Active
                    || scope.executing >= scope.info.limits.max_processes
                    || (process.charge_output
                        && scope.info.output_bytes >= scope.info.limits.output_bytes)
            })
            || !state.writes.try_start(*ticket, now)
        {
            return true;
        }
        for ancestor in &process.ancestors {
            state.scopes.get_mut(ancestor).unwrap().executing += 1;
        }
        process.executing = true;
        false
    });
}
fn close_empty_scopes(state: &mut Registry) {
    for scope in state.scopes.values_mut() {
        if scope.info.state == ScopeState::Revoking
            && scope.info.active_processes == 0
            && scope.info.cleanup_error.is_none()
        {
            scope.info.state = ScopeState::Closed;
        }
    }
}
fn revoke_locked(state: &mut Registry, scope_id: &str) {
    let owned: Vec<_> = state
        .scopes
        .keys()
        .filter(|id| ancestors(state, id).iter().any(|p| p == scope_id))
        .cloned()
        .collect();
    for id in &owned {
        let scope = state.scopes.get_mut(id).unwrap();
        if scope.info.state == ScopeState::Active {
            scope.info.state = ScopeState::Revoking;
        }
    }
    for process in state.processes.values_mut() {
        if owned.contains(&process.info.scope_id)
            && matches!(
                process.info.state,
                ProcessState::Starting | ProcessState::Running
            )
        {
            process
                .info
                .stop_reason
                .get_or_insert_with(|| "scope revoked".into());
            process.cancel.cancel();
        }
    }
    close_empty_scopes(state);
}
fn release_process(state: &mut Registry, process_id: &str) {
    let process = state.processes.get_mut(process_id).unwrap();
    if process.info.cleanup_confirmed {
        return;
    }
    if process.info.state != ProcessState::Unknown {
        process.info.state = ProcessState::Exited;
    }
    process.info.cleanup_confirmed = true;
    process.output.close();
    let ticket = process.ticket;
    for owner in &process.ancestors {
        let scope = state.scopes.get_mut(owner).unwrap();
        scope.info.active_processes -= 1;
        if process.executing {
            scope.executing -= 1;
        }
    }
    process.executing = false;
    state.waiting.remove(&ticket);
    state.writes.remove(ticket);
    close_empty_scopes(state);
    schedule_waiters(state);
}
fn validate_process(request: &StartProcess, extension_env: bool) -> Result<()> {
    if request.limits.max_processes.is_some() {
        return Err(Error::new(
            ErrorCode::Unsupported,
            "maxProcesses applies to scopes, not individual processes",
        ));
    }
    if request.argv.is_empty()
        || request.argv.len() > 256
        || request.argv[0].is_empty()
        || request.argv.iter().any(|arg| arg.contains('\0'))
    {
        return Err(invalid("argv must contain 1..256 arguments without NUL"));
    }
    for (key, value) in &request.env {
        if ["LD_", "DYLD_", "_RLD_", "BASH_FUNC_"]
            .iter()
            .any(|prefix| key.starts_with(prefix))
            || matches!(
                key.as_str(),
                "GCONV_PATH"
                    | "GETCONF_DIR"
                    | "GLIBC_TUNABLES"
                    | "HOSTALIASES"
                    | "LOCPATH"
                    | "MALLOC_TRACE"
                    | "NIS_PATH"
                    | "NLSPATH"
                    | "RESOLV_HOST_CONF"
                    | "RES_OPTIONS"
                    | "BASH_ENV"
                    | "ENV"
                    | "CDPATH"
                    | "GLOBIGNORE"
                    | "IFS"
            )
        {
            return Err(denied("unsafe process environment variable"));
        }
        if !extension_env
            && ![
                "PATH",
                "LANG",
                "LC_ALL",
                "TERM",
                "CI",
                "RUST_BACKTRACE",
                "TMPDIR",
                "PYTHONDONTWRITEBYTECODE",
                "PLUGIN_ROOT",
                "PLUGIN_DATA",
                "CLAUDE_PLUGIN_ROOT",
                "CLAUDE_PLUGIN_DATA",
            ]
            .contains(&key.as_str())
        {
            return Err(denied(
                "environment variable is not in the deployment allowlist",
            ));
        }
        if key.is_empty() || key.contains(['=', '\0']) || value.contains('\0') || value.len() > 4096
        {
            return Err(invalid("invalid environment value"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_environment_rejects_loader_libc_and_shell_overrides() {
        let mut request: StartProcess = serde_json::from_value(json!({
            "operationId":"test", "scopeId":"extension", "argv":["fixture"],
            "cwd":"workspace://repo", "env":{"MCP_OPTION":"ok"}
        }))
        .unwrap();
        validate_process(&request, true).unwrap();
        for key in [
            "LD_PRELOAD",
            "LD_AUDIT",
            "DYLD_INSERT_LIBRARIES",
            "_RLD_LIST",
            "GCONV_PATH",
            "GETCONF_DIR",
            "GLIBC_TUNABLES",
            "HOSTALIASES",
            "LOCPATH",
            "MALLOC_TRACE",
            "NIS_PATH",
            "NLSPATH",
            "RESOLV_HOST_CONF",
            "RES_OPTIONS",
            "BASH_ENV",
            "ENV",
            "CDPATH",
            "GLOBIGNORE",
            "BASH_FUNC_test%%",
            "IFS",
        ] {
            request.env.insert(key.into(), "fixture".into());
            assert_eq!(
                validate_process(&request, true).unwrap_err().code,
                ErrorCode::PermissionDenied,
                "{key}"
            );
            request.env.remove(key);
        }
    }

    #[cfg(unix)]
    #[test]
    fn pending_control_directory_resolves_existing_ancestors_and_rejects_dangling_links() {
        let temp = tempfile::tempdir().unwrap();
        let alias = temp.path().join("alias");
        std::os::unix::fs::symlink(temp.path(), &alias).unwrap();
        assert_eq!(
            canonicalize_pending(&alias.join("pending/control")).unwrap(),
            temp.path().canonicalize().unwrap().join("pending/control")
        );
        let dangling = temp.path().join("dangling");
        std::os::unix::fs::symlink(temp.path().join("missing"), &dangling).unwrap();
        assert!(canonicalize_pending(&dangling).is_err());
        assert!(canonicalize_pending(&dangling.join("control")).is_err());
    }
}
