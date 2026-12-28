//! Core service shared by model tools and clients. Executors remain replaceable;
//! no transport, model credentials or Runtime deployment grants enter the plan.
use super::*;
use futures_util::FutureExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, Semaphore, watch};
use tokio_util::task::TaskTracker;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    #[serde(default)]
    pub allowed_writes: Vec<String>,
    #[serde(default)]
    pub allowed_directories: Vec<String>,
    pub checks: Vec<Vec<String>>,
    #[serde(default = "eight")]
    pub workers: usize,
    #[serde(default = "two")]
    pub verifiers: usize,
    #[serde(default = "eight")]
    pub active_groups: usize,
    #[serde(default)]
    pub timeout_seconds: u64,
    #[serde(default = "command_timeout")]
    pub command_timeout_ms: u64,
    #[serde(default)]
    pub max_model_requests: usize,
}
fn eight() -> usize {
    8
}
fn two() -> usize {
    2
}
fn command_timeout() -> u64 {
    300_000
}

impl Policy {
    pub fn validate(&self) -> Result<()> {
        self.validate_mode(true)
    }

    fn validate_mode(&self, strict: bool) -> Result<()> {
        validate_commands(&self.checks, strict)?;
        ensure!(
            serde_json::to_vec(self)?.len() <= 64 * 1024,
            "workgroup policy exceeds 64 KiB"
        );
        ensure!(
            (!strict || !self.allowed_writes.is_empty() || !self.allowed_directories.is_empty())
                && self.allowed_directories.len() <= 64
                && self.allowed_directories.iter().all(|p| tree::valid_path(p))
                && self.allowed_writes.len() <= 1024
                && self.allowed_writes.iter().all(|p| tree::valid_path(p)),
            "invalid policy write scope"
        );
        ensure!(
            (1..=32).contains(&self.workers)
                && (1..=8).contains(&self.verifiers)
                && (1..=64).contains(&self.active_groups)
                && self.timeout_seconds <= 86400
                && (1..=86_400_000).contains(&self.command_timeout_ms)
                && self.max_model_requests <= 10000,
            "invalid workgroup policy limits"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Start {
    pub request_id: String,
    pub plan: Plan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workers: Option<usize>,
    #[serde(default)]
    pub admission: Admission,
}

/// 探针失败只有确认没有遗留 Runtime 资源时才允许创建前改选共享执行。
#[derive(Clone, Debug, thiserror::Error)]
pub enum AvailabilityError {
    #[error("native isolation unavailable: {0}")]
    Unavailable(String),
    #[error("native isolation probe cleanup UNKNOWN: {0}")]
    CleanupUnknown(String),
}

/// Instantiated by the trusted server, never by an agent-provided command.
#[async_trait]
pub trait Factory: Send + Sync + 'static {
    /// 只返回已提交的报告；默认执行器没有交接正文，不把状态标题伪装成报告。
    async fn handoff(
        &self,
        _root: &Path,
        _task: &str,
        _generation: u32,
        _offset: usize,
    ) -> Result<Option<Value>> {
        Ok(None)
    }
    async fn trace(&self, _root: &Path) -> Result<Vec<areal_protocol::Thread>> {
        anyhow::bail!("executor does not expose internal traces")
    }
    async fn trace_result(&self, _root: &Path, _thread: &str, _uri: &str) -> Result<Vec<u8>> {
        anyhow::bail!("executor does not expose original results")
    }
    /// 自定义执行器保留原准入；原生工厂必须覆盖并核验实际隔离环境。
    async fn probe_availability(&self, _root: &Path) -> std::result::Result<(), AvailabilityError> {
        Ok(())
    }
    fn executor(&self, root: &Path, policy: &Policy) -> Result<Arc<dyn Executor>>;
    /// 自定义工厂必须显式接入目标预算，禁止默默绕过计量。
    fn executor_for_goal(
        &self,
        root: &Path,
        policy: &Policy,
        budget: Option<Arc<crate::goals::Budget>>,
    ) -> Result<Arc<dyn Executor>> {
        ensure!(
            budget.is_none(),
            "executor does not support Goal accounting"
        );
        self.executor(root, policy)
    }
}

pub struct NativeFactory {
    pub worker_limits: crate::Limits,
    pub catalog: Option<std::sync::Weak<crate::Engine>>,
    pub model: Arc<dyn crate::model::Model>,
    pub watchdog_disable: bool,
    pub tool_call_limits: crate::model::ToolCallLimits,
    pub runtime: PathBuf,
    pub file_helper: PathBuf,
    pub toolchain: Option<PathBuf>,
}
#[async_trait]
impl Factory for NativeFactory {
    async fn handoff(
        &self,
        root: &Path,
        task: &str,
        generation: u32,
        offset: usize,
    ) -> Result<Option<Value>> {
        let root = root.join("bindings");
        let task = task.to_owned();
        tokio::task::spawn_blocking(move || super::handoff::read(&root, &task, generation, offset))
            .await?
    }
    async fn trace(&self, root: &Path) -> Result<Vec<areal_protocol::Thread>> {
        let root = root.join("bindings");
        let maximum = self.worker_limits.max_history_bytes.max(1024 * 1024);
        tokio::task::spawn_blocking(move || -> Result<_> {
            let mut threads = Vec::new();
            for entry in std::fs::read_dir(root)? {
                let entry = entry?;
                let binding = entry.path().join("binding.json");
                if !binding.is_file() {
                    continue;
                }
                let binding: Value = serde_json::from_slice(&std::fs::read(binding)?)?;
                let id = binding["threadId"]
                    .as_str()
                    .context("worker binding has no thread ID")?;
                let thread = crate::store::Store::read_snapshot_at(
                    &entry.path().join("history"),
                    id,
                    maximum,
                    true,
                )?;
                threads.push(thread);
            }
            threads.sort_by_key(|t| (t.created_at, t.id.clone()));
            Ok(threads)
        })
        .await?
    }
    async fn trace_result(&self, root: &Path, thread: &str, uri: &str) -> Result<Vec<u8>> {
        use sha2::{Digest, Sha256};
        let root = root.join("bindings");
        let thread = thread.to_owned();
        let uri = uri.to_owned();
        let maximum = self.worker_limits.max_history_bytes.max(1024 * 1024);
        tokio::task::spawn_blocking(move || -> Result<_> {
            let blob = uri.strip_prefix("areal://blob/").context("invalid result URI")?;
            ensure!(blob.len() == 64 && blob.bytes().all(|c| c.is_ascii_hexdigit()), "invalid result blob");
            for entry in std::fs::read_dir(root)? {
                let path = entry?.path();
                if !path.join("binding.json").is_file() { continue; }
                let binding: Value = serde_json::from_slice(&std::fs::read(path.join("binding.json"))?)?;
                if binding["threadId"] != thread { continue; }
                let snapshot = crate::store::Store::read_snapshot_at(&path.join("history"), &thread, maximum, true)?;
                ensure!(snapshot.turns.iter().flat_map(|t| &t.items).any(|i| matches!(i, areal_protocol::Item::DynamicToolCall { execution, .. } if execution.result_snapshot.as_ref().is_some_and(|m| m.uri == uri))), "result does not belong to worker history");
                let path = path.join("history/blobs").join(blob);
                ensure!(std::fs::metadata(&path)?.len() <= 32 * 1024 * 1024, "original result exceeds read bound");
                let bytes = std::fs::read(path)?;
                ensure!(format!("{:x}", Sha256::digest(&bytes)) == blob, "result integrity mismatch");
                return Ok(bytes);
            }
            anyhow::bail!("worker result unavailable")
        }).await?
    }
    async fn probe_availability(&self, root: &Path) -> std::result::Result<(), AvailabilityError> {
        native::probe_availability(&self.runtime, &self.file_helper, root).await
    }

    fn executor(&self, root: &Path, policy: &Policy) -> Result<Arc<dyn Executor>> {
        self.executor_for_goal(root, policy, None)
    }
    fn executor_for_goal(
        &self,
        root: &Path,
        policy: &Policy,
        budget: Option<Arc<crate::goals::Budget>>,
    ) -> Result<Arc<dyn Executor>> {
        let capacity = self
            .model
            .load()
            .map_or(policy.workers, |m| m.capacity.min(policy.workers))
            .max(1);
        let selected = self
            .catalog
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .map_or_else(|| self.model.clone(), |engine| engine.default_model());
        let model = native::SharedModel::new(
            budget.map_or_else(|| selected.clone(), |b| b.wrap(selected.clone())),
            capacity,
            policy.max_model_requests,
        )?;
        let mut executor = native::NativeExecutor::new(
            model,
            root.join("bindings"),
            self.runtime.clone(),
            self.file_helper.clone(),
            self.toolchain.clone(),
        )?;
        executor.worker_limits = self.worker_limits.clone();
        executor.catalog = self.catalog.clone();
        // 仅继承可信父 Runtime 的实际网络上限；未绑定宿主的独立执行器继续默认禁网。
        executor.network = if self
            .catalog
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .is_some_and(|engine| engine.sandbox()["networkAccess"] == true)
        {
            areal_runtime_protocol::NetworkRequest::Inherit
        } else {
            areal_runtime_protocol::NetworkRequest::Deny
        };
        executor.watchdog_disable = self.watchdog_disable;
        executor.tool_call_limits = self.tool_call_limits;
        executor.runtime_limits.wall_time_ms = policy.command_timeout_ms;
        Ok(Arc::new(executor))
    }
}

struct Pooled {
    inner: Arc<dyn Executor>,
    workers: Arc<Semaphore>,
    verifiers: Arc<Semaphore>,
}
#[async_trait]
impl Executor for Pooled {
    fn model_load(&self) -> Option<crate::model::ModelLoad> {
        self.inner.model_load()
    }
    async fn attempt(
        &self,
        task: Task,
        generation: u32,
        base: Tree,
        seed: Option<Tree>,
        feedback: String,
        cancel: CancellationToken,
    ) -> Result<Tree> {
        let permit = tokio::select! { biased;
            _ = cancel.cancelled() => anyhow::bail!("cancelled before worker admission"),
            permit = self.workers.acquire() => permit?,
        };
        let result = std::panic::AssertUnwindSafe(
            self.inner
                .attempt(task, generation, base, seed, feedback, cancel),
        )
        .catch_unwind()
        .await
        .unwrap_or_else(|_| Err(CleanupFailure::Worker.into()));
        if result
            .as_ref()
            .is_err_and(|e| e.downcast_ref::<CleanupFailure>().is_some())
        {
            permit.forget();
        }
        result
    }
    async fn verify(
        &self,
        tree: Tree,
        checks: Vec<Vec<String>>,
        cancel: CancellationToken,
    ) -> Result<Check> {
        let permit = tokio::select! { biased;
            _ = cancel.cancelled() => anyhow::bail!("cancelled before verification admission"),
            permit = self.verifiers.acquire() => permit?,
        };
        let result = std::panic::AssertUnwindSafe(self.inner.verify(tree, checks, cancel))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err(CleanupFailure::Verification.into()));
        if result
            .as_ref()
            .is_err_and(|e| e.downcast_ref::<CleanupFailure>().is_some())
        {
            permit.forget();
        }
        result
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
struct Intent {
    owner: String,
    hash: String,
    request: Start,
}
struct Entry {
    trace_started: Option<std::time::Instant>,
    intent: Intent,
    control: Control,
    cancel: CancellationToken,
    // 正常 Turn 收尾会取消执行 token；已完成 patch 仍可在后续 Turn 显式交付。
    delivery_cancel: CancellationToken,
}

impl Entry {
    fn restore(path: &Path) -> Result<Option<Self>> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) => ensure!(metadata.is_dir(), "invalid workgroup store entry"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let bytes = match std::fs::read(path.join("request.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let intent: Intent = serde_json::from_slice(&bytes)?;
        ensure!(
            path.file_name().and_then(|name| name.to_str())
                == Some(Service::request_id(&intent.owner, &intent.request.request_id)?.as_str()),
            "workgroup intent belongs to another directory"
        );
        let (control, _) = Control::new(&Workgroup::inspect(path)?);
        Ok(Some(Self {
            trace_started: None,
            intent,
            control,
            cancel: CancellationToken::new(),
            delivery_cancel: CancellationToken::new(),
        }))
    }
}

struct PendingDirectory {
    path: PathBuf,
    cleanup: bool,
}

impl PendingDirectory {
    fn claim(path: PathBuf) -> Result<Self> {
        std::fs::create_dir(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                anyhow::anyhow!("workgroup directory exists; inspect it, never replay implicitly")
            } else {
                WorkgroupNotStarted(error.into()).into()
            }
        })?;
        Ok(Self {
            path,
            cleanup: true,
        })
    }

    fn persist_intent(mut self, intent: &Intent) -> Result<()> {
        let prepare = || -> Result<_> {
            let mut file = tempfile::NamedTempFile::new_in(&self.path)?;
            serde_json::to_writer(&mut file, intent)?;
            file.as_file().sync_all()?;
            // request.json 所在目录也是新建的；先确保持有它的父目录已持久化这个名字。
            std::fs::File::open(self.path.parent().context("missing workgroup store root")?)?
                .sync_all()?;
            Ok(file)
        };
        let file = prepare().map_err(WorkgroupNotStarted)?;
        // rename 一旦启动就可能已经提交；目录同步或随后登记失败时必须保留原证据。
        self.cleanup = false;
        file.persist(self.path.join("request.json"))?;
        std::fs::File::open(&self.path)?.sync_all()?;
        Ok(())
    }
}

impl Drop for PendingDirectory {
    fn drop(&mut self) {
        // 只回收本次独占创建且尚未尝试提交 intent 的目录。
        if self.cleanup {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

fn prepare_group(
    root: &Path,
    source: &Path,
    plan: Plan,
    authority: Policy,
    strict: bool,
) -> Result<(Workgroup, Tree)> {
    let required = plan
        .tasks
        .iter()
        .flat_map(|task| &task.writes)
        .map(|path| {
            (
                path.clone(),
                tree::File {
                    bytes: Vec::new(),
                    executable: false,
                },
            )
        })
        .collect();
    let base = tree::snapshot_source(source, &required)?;
    let mut group = Workgroup::initialize(root, plan, &base, Strategy::Contract)?;
    group.record.trusted_checks = strict;
    group.record.authorized_directories = authority.allowed_directories;
    group.record.authorized_writes = authority.allowed_writes;
    group.save()?;
    std::fs::write(
        root.join("source-projection.json"),
        serde_json::to_vec_pretty(&json!({
            "version":1,"policy":"tracked, unignored and explicitly declared writable inputs; ignored products are not implicit execution dependencies",
            "files":base.len(),"bytes":base.values().map(|file|file.bytes.len()).sum::<usize>(),
            "tree":tree::digest(&base),"dirtyWorkspacePreserved":true
        }))?,
    )?;
    Ok((group, base))
}

type StartOwners = BTreeMap<String, Vec<Arc<CancellationToken>>>;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct WorkgroupNotStarted(pub anyhow::Error);
#[cfg(test)]
type SnapshotBarrier = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

struct StartingOwner {
    id: String,
    cancel: Arc<CancellationToken>,
    owners: watch::Sender<StartOwners>,
}
impl Drop for StartingOwner {
    fn drop(&mut self) {
        self.owners.send_modify(|owners| {
            let starts = owners.get_mut(&self.id).unwrap();
            starts.retain(|t| !Arc::ptr_eq(t, &self.cancel));
            if starts.is_empty() {
                owners.remove(&self.id);
            }
        });
    }
}

pub struct Service {
    _lock: std::fs::File,
    root: PathBuf,
    workspace: PathBuf,
    policy: Policy,
    strict: bool,
    factory: Arc<dyn Factory>,
    availability:
        std::sync::OnceLock<watch::Receiver<Option<std::result::Result<(), AvailabilityError>>>>,
    entries: Mutex<BTreeMap<String, Entry>>,
    // Serializes creation/retry deduplication only, never execution or waits.
    admission: Mutex<()>,
    workers: Arc<Semaphore>,
    verifiers: Arc<Semaphore>,
    active: Arc<Semaphore>,
    starting: watch::Sender<StartOwners>,
    tasks: TaskTracker,
    stop: CancellationToken,
    #[cfg(test)]
    snapshot_barrier: std::sync::Mutex<Option<SnapshotBarrier>>,
}

impl Service {
    pub fn open(
        root: &Path,
        workspace: &Path,
        policy: Policy,
        factory: Arc<dyn Factory>,
    ) -> Result<Arc<Self>> {
        Self::open_mode(root, workspace, policy, factory, true)
    }

    /// 仅由可信宿主在已有工作区写授权下装配，不将项目自检冒充部署验收。
    pub fn open_automatic(
        root: &Path,
        workspace: &Path,
        factory: Arc<dyn Factory>,
        workers: usize,
    ) -> Result<Arc<Self>> {
        let policy = Policy {
            allowed_writes: vec![],
            allowed_directories: vec![],
            checks: vec![],
            workers: workers.clamp(1, 32),
            verifiers: 2,
            active_groups: 8,
            timeout_seconds: 0,
            command_timeout_ms: command_timeout(),
            max_model_requests: 0,
        };
        Self::open_mode(root, workspace, policy, factory, false)
    }

    fn open_mode(
        root: &Path,
        workspace: &Path,
        policy: Policy,
        factory: Arc<dyn Factory>,
        strict: bool,
    ) -> Result<Arc<Self>> {
        policy.validate_mode(strict)?;
        std::fs::create_dir_all(root)?;
        let root = root.canonicalize()?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join("owner.lock"))?;
        fs2::FileExt::try_lock_exclusive(&lock)
            .context("workgroup service already owned by another process")?;
        let workspace = workspace.canonicalize()?;
        ensure!(
            !root.starts_with(&workspace),
            "workgroup storage must be outside source workspace"
        );
        let mut entries = BTreeMap::new();
        for entry in std::fs::read_dir(&root)? {
            let path = entry?.path();
            if path.file_name().is_some_and(|name| name == "owner.lock") {
                continue;
            }
            ensure!(
                path.is_dir() && !path.is_symlink(),
                "invalid workgroup store entry"
            );
            let id = path
                .file_name()
                .and_then(|n| n.to_str())
                .context("invalid workgroup ID")?
                .to_owned();
            // An interrupted creation with no intent could never launch workers.
            // Check this first: the crash may precede even owner.lock/run.json.
            if let Some(entry) = Entry::restore(&path)? {
                entries.insert(id, entry);
            }
            ensure!(entries.len() <= 1024, "workgroup history capacity exceeded");
        }
        Ok(Arc::new(Self {
            _lock: lock,
            root,
            workspace,
            workers: Arc::new(Semaphore::new(policy.workers)),
            verifiers: Arc::new(Semaphore::new(policy.verifiers)),
            active: Arc::new(Semaphore::new(policy.active_groups)),
            policy,
            strict,
            factory,
            availability: std::sync::OnceLock::new(),
            entries: Mutex::new(entries),
            admission: Mutex::new(()),
            starting: watch::channel(BTreeMap::new()).0,
            tasks: TaskTracker::new(),
            stop: CancellationToken::new(),
            #[cfg(test)]
            snapshot_barrier: Default::default(),
        }))
    }

    pub async fn probe_availability(
        self: &Arc<Self>,
    ) -> std::result::Result<(), AvailabilityError> {
        let admission = self.admission.lock().await;
        if self.stop.is_cancelled() {
            return Err(AvailabilityError::CleanupUnknown(
                "service is stopping".into(),
            ));
        }
        let mut received = self
            .availability
            .get_or_init(|| {
                let (sent, received) = watch::channel(None);
                let service = self.clone();
                // 探针拥有独立的清理寿命；取消一个等待者不会丢掉私有 Runtime。
                self.tasks.spawn(async move {
                    let result = std::panic::AssertUnwindSafe(
                        service.factory.probe_availability(&service.root),
                    )
                    .catch_unwind()
                    .await
                    .unwrap_or_else(|_| {
                        Err(AvailabilityError::CleanupUnknown(
                            "capability probe panicked".into(),
                        ))
                    });
                    sent.send_replace(Some(result));
                });
                received
            })
            .clone();
        drop(admission);
        loop {
            if let Some(result) = received.borrow().clone() {
                return result;
            }
            received.changed().await.map_err(|_| {
                AvailabilityError::CleanupUnknown("capability probe lost its result".into())
            })?;
        }
    }

    pub fn is_strict(&self) -> bool {
        self.strict
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    pub fn request_id(owner: &str, request_id: &str) -> Result<String> {
        Ok(format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(owner, request_id))?)
        ))
    }

    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    pub fn validate_start(&self, request: &Start) -> Result<()> {
        validate(&request.plan)?;
        if self.strict {
            validate_directory_scope(
                &request.plan,
                &self.policy.allowed_writes,
                &self.policy.allowed_directories,
            )?;
        }
        let workers = request.workers.unwrap_or(2.min(self.policy.workers));
        ensure!(
            (1..=self.policy.workers).contains(&workers),
            "workers exceed deployment policy"
        );
        ensure!(
            serde_json::to_vec(request)?.len() <= 256 * 1024,
            "workgroup request exceeds 256 KiB"
        );
        Ok(())
    }

    pub async fn start(
        self: &Arc<Self>,
        owner: String,
        request: Start,
        parent: CancellationToken,
    ) -> Result<Value> {
        self.start_with_goal(owner, request, parent, None).await
    }
    pub(crate) async fn start_with_goal(
        self: &Arc<Self>,
        owner: String,
        request: Start,
        parent: CancellationToken,
        budget: Option<Arc<crate::goals::Budget>>,
    ) -> Result<Value> {
        self.begin_start(owner, request, parent, budget, None).await
    }

    pub(crate) fn pending_starts(&self) -> usize {
        self.starting.borrow().values().map(Vec::len).sum()
    }

    #[cfg(test)]
    pub(super) fn pause_next_snapshot(
        &self,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered, hit) = tokio::sync::oneshot::channel();
        let (release, resumed) = tokio::sync::oneshot::channel();
        *self.snapshot_barrier.lock().unwrap() = Some((entered, resumed));
        (hit, release)
    }

    /// 登记和把租约交给 Service 同步完成；等待方只拥有回执，丢失它不应解锁源工作区。
    pub(crate) fn begin_start(
        self: &Arc<Self>,
        owner: String,
        request: Start,
        parent: CancellationToken,
        budget: Option<Arc<crate::goals::Budget>>,
        workspace: Option<tokio::sync::OwnedRwLockWriteGuard<()>>,
    ) -> impl std::future::Future<Output = Result<Value>> + use<> {
        let service = self.clone();
        let cancel = parent.child_token();
        let token = Arc::new(cancel.clone());
        self.starting
            .send_modify(|owners| owners.entry(owner.clone()).or_default().push(token.clone()));
        let owner_record = StartingOwner {
            id: owner.clone(),
            cancel: token,
            owners: self.starting.clone(),
        };
        let task = self.tasks.spawn(async move {
            let _owner_record = owner_record;
            let _workspace = workspace;
            service.start_inner(owner, request, cancel, budget).await
        });
        async move { task.await? }
    }

    async fn start_inner(
        self: &Arc<Self>,
        owner: String,
        request: Start,
        parent: CancellationToken,
        budget: Option<Arc<crate::goals::Budget>>,
    ) -> Result<Value> {
        let not_started = |e: anyhow::Error| -> anyhow::Error { WorkgroupNotStarted(e).into() };
        if owner.is_empty()
            || owner.len() > 256
            || request.request_id.is_empty()
            || request.request_id.len() > 128
        {
            return Err(not_started(anyhow::anyhow!("invalid owner/request ID")));
        }
        let workers = request.workers.unwrap_or(2.min(self.policy.workers));
        let bytes = serde_json::to_vec(&request).map_err(|e| not_started(e.into()))?;
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let id = Self::request_id(&owner, &request.request_id).map_err(not_started)?;
        let service = self;
        let _admission = service.admission.lock().await;
        let path = service.root.join(&id);
        let restore = || async {
            if !service.entries.lock().await.contains_key(&id) {
                let root = path.clone();
                if let Some(entry) =
                    tokio::task::spawn_blocking(move || Entry::restore(&root)).await??
                {
                    service.entries.lock().await.insert(id.clone(), entry);
                }
            }
            Ok::<(), anyhow::Error>(())
        };
        restore().await?;
        let start = async {
            {
                let entries = service.entries.lock().await;
                if let Some(entry) = entries.get(&id) {
                    ensure!(
                        entry.intent.hash == hash,
                        "request ID reused with different arguments"
                    );
                    return Ok(service.view(&id, &entry.control.read()));
                }
                if service.stop.is_cancelled() || parent.is_cancelled() {
                    return Err(not_started(anyhow::anyhow!(
                        "workgroup service is stopping"
                    )));
                }
                if entries.len() >= 1024 {
                    return Err(not_started(anyhow::anyhow!(
                        "workgroup history capacity exceeded"
                    )));
                }
            }
            self.validate_start(&request).map_err(not_started)?;
            let active = service
                .active
                .clone()
                .try_acquire_owned()
                .context("active workgroup limit reached")
                .map_err(not_started)?;
            let base_root = service.workspace.clone();
            let planned = request.plan.clone();
            let root = path.clone();
            let checks = service.policy.checks.clone();
            let authority = service.policy.clone();
            let strict = service.strict;
            #[cfg(test)]
            let barrier = service.snapshot_barrier.lock().unwrap().take();
            let intent = Intent {
                owner,
                hash,
                request: request.clone(),
            };
            let save_intent = intent.clone();
            let (mut group, base) = tokio::task::spawn_blocking(move || -> Result<_> {
                #[cfg(test)]
                if let Some((entered, resumed)) = barrier {
                    let _ = entered.send(());
                    let _ = resumed.blocking_recv();
                }
                let pending = PendingDirectory::claim(root)?;
                let prepared = prepare_group(&pending.path, &base_root, planned, authority, strict)
                    .map_err(WorkgroupNotStarted)?;
                pending.persist_intent(&save_intent)?;
                Ok(prepared)
            })
            .await??;
            let control = group.control();
            let cancel = parent.child_token();
            // 入账后取消只结算原 ID。零个执行器被启动时不伪造运行中的工作或 UNKNOWN。
            let stopped = service.stop.is_cancelled() || cancel.is_cancelled();
            let executor = if stopped {
                Err(anyhow::anyhow!("workgroup stopped before worker dispatch"))
            } else {
                service
                    .factory
                    .executor_for_goal(&path, &service.policy, budget)
            };
            let inner = match executor {
                Ok(inner) => inner,
                Err(error) => {
                    group.record.status = if stopped { "cancelled" } else { "failed" }.into();
                    group.record.error = Some(bounded(&error.to_string()));
                    group.record.cleanup_confirmed = Some(true);
                    group.save_async().await?;
                    service.entries.lock().await.insert(
                        id.clone(),
                        Entry {
                            trace_started: None,
                            intent,
                            control: control.clone(),
                            cancel,
                            delivery_cancel: CancellationToken::new(),
                        },
                    );
                    return Ok(service.view(&id, &control.read()));
                }
            };
            let executor: Arc<dyn Executor> = Arc::new(Pooled {
                inner,
                workers: service.workers.clone(),
                verifiers: service.verifiers.clone(),
            });
            let options = Options {
                workers,
                admission: request.admission,
                initial_workers: 0,
                timeout: Duration::from_secs(service.policy.timeout_seconds),
                strategy: Strategy::Contract,
                ..Options::default()
            };
            service.entries.lock().await.insert(
                id.clone(),
                Entry {
                    trace_started: Some(std::time::Instant::now()),
                    intent,
                    control: control.clone(),
                    cancel: cancel.clone(),
                    delivery_cancel: CancellationToken::new(),
                },
            );
            let response = service.view(&id, &control.read());
            let service_stop = service.stop.clone();
            service.tasks.spawn(async move {
                // 若在工厂返回与首次调度之间关停，先取消原组再轮询执行。
                let run = group.run(base, executor, checks, options, cancel.clone());
                tokio::pin!(run);
                let result = tokio::select! { biased;
                    _ = service_stop.cancelled() => { cancel.cancel(); run.await }
                    result = &mut run => result,
                };
                let confirmed = result
                    .as_ref()
                    .is_ok_and(|r| r.cleanup_confirmed == Some(true));
                if !confirmed {
                    active.forget();
                }
                if let Err(error) = result {
                    // Storage/panic failures cannot masquerade as a reusable finished group.
                    let mut record = (*control.read()).clone();
                    record.status = "unknown".into();
                    record.error = Some(bounded(&error.to_string()));
                    record.cleanup_confirmed = Some(false);
                    record.revision += 1;
                    control.publish(&record);
                }
            });
            Ok(response)
        };
        let result = std::panic::AssertUnwindSafe(start).catch_unwind().await;
        // 原请求可能已提交；在退出准入门之前发布只读恢复记录，等待方中断也不影响查询。
        if (result.is_err()
            || matches!(&result, Ok(Err(error)) if !error.is::<WorkgroupNotStarted>()))
            && let Err(error) = restore().await
        {
            tracing::warn!(%error, workgroup = %id, "workgroup receipt recovery remains unconfirmed");
        }
        result.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    }

    fn view(&self, id: &str, record: &Record) -> Value {
        let mut projection = json!(record);
        projection.as_object_mut().unwrap().remove("history");
        projection.as_object_mut().unwrap().remove("verifications");
        json!({"id":id, "record":projection, "historyCount":record.history.len(),"verificationCount":record.verifications.len(),
            "recordPath":self.root.join(id).join("run.json"), "candidatePath":self.root.join(id).join("candidate")})
    }

    async fn get(&self, id: &str, owner: Option<&str>) -> Result<(Control, CancellationToken)> {
        let entries = self.entries.lock().await;
        let entry = entries.get(id).context("workgroup not found")?;
        ensure!(
            owner.is_none_or(|o| o == entry.intent.owner),
            "workgroup belongs to another owner"
        );
        Ok((entry.control.clone(), entry.cancel.clone()))
    }
    pub async fn read(&self, id: &str, owner: Option<&str>) -> Result<Value> {
        let record = self.get(id, owner).await?.0.read();
        let mut value = self.view(id, &record);
        value["artifactAvailable"] = json!(self.artifact_available(&record));
        let elapsed = if record.status == "running" {
            self.entries.lock().await.get(id).and_then(|e| {
                e.trace_started
                    .map(|s| s.elapsed().as_millis().min(u64::MAX as u128) as u64)
            })
        } else {
            (record.wall_seconds > 0.0).then_some((record.wall_seconds * 1000.0) as u64)
        };
        value["elapsedMs"] = json!(elapsed);
        Ok(value)
    }

    fn artifact_available(&self, record: &Record) -> bool {
        record.status == "completed"
            && record.cleanup_confirmed == Some(true)
            && (!self.is_strict()
                || record
                    .final_check
                    .as_ref()
                    .is_some_and(|check| check.passed && check.tree_hash == record.head))
    }
    pub(crate) async fn handoff(
        &self,
        id: &str,
        owner: &str,
        offset: usize,
    ) -> Result<Option<Value>> {
        let record = self.get(id, Some(owner)).await?.0.read();
        let task = record.tasks.first().context("execution has no task")?;
        ensure!(
            record.tasks.len() == 1,
            "execution handoff requires one delegated task"
        );
        self.factory
            .handoff(&self.root.join(id), &task.spec.id, task.generation, offset)
            .await
    }
    pub(crate) async fn trace_live(&self, id: &str, owner: &str) -> Result<bool> {
        let (control, _) = self.get(id, Some(owner)).await?;
        let entries = self.entries.lock().await;
        Ok(control.read().status == "running"
            && entries
                .get(id)
                .is_some_and(|entry| entry.trace_started.is_some()))
    }
    pub(crate) async fn trace(&self, id: &str, owner: &str) -> Result<Vec<areal_protocol::Thread>> {
        self.get(id, Some(owner)).await?;
        self.factory.trace(&self.root.join(id)).await
    }
    pub(crate) async fn trace_result(
        &self,
        id: &str,
        owner: &str,
        thread: &str,
        uri: &str,
    ) -> Result<Vec<u8>> {
        self.get(id, Some(owner)).await?;
        self.factory
            .trace_result(&self.root.join(id), thread, uri)
            .await
    }
    pub(super) async fn delivery_journal(&self, id: &str) -> Result<PathBuf> {
        ensure!(
            self.entries.lock().await.contains_key(id),
            "workgroup not found"
        );
        Ok(self.root.join(id).join("delivery.json"))
    }

    pub(super) async fn delivery_bundle(
        &self,
        id: &str,
        expected_head: &str,
        allow_unverified: bool,
    ) -> Result<super::delivery::Bundle> {
        let (record, owner, cancel) = {
            let entries = self.entries.lock().await;
            let entry = entries.get(id).context("workgroup not found")?;
            if self.is_strict() {
                validate_directory_scope(
                    &entry.intent.request.plan,
                    &self.policy.allowed_writes,
                    &self.policy.allowed_directories,
                )?;
            }
            (
                entry.control.read(),
                entry.intent.owner.clone(),
                entry.delivery_cancel.clone(),
            )
        };
        ensure!(
            record.status == "completed" && record.cleanup_confirmed == Some(true),
            "workgroup candidate is not settled"
        );
        ensure!(record.head == expected_head, "workgroup candidate changed");
        let verified = record
            .final_check
            .as_ref()
            .is_some_and(|check| check.passed && check.tree_hash == record.head);
        ensure!(
            verified || (allow_unverified && !self.is_strict()),
            "artifact has not passed final acceptance"
        );
        let root = self.root.join(id);
        let workspace = self.workspace.clone();
        let strict = self.is_strict();
        tokio::task::spawn_blocking(move || -> Result<_> {
            let base = tree::load(
                &root,
                record
                    .history
                    .first()
                    .map_or(&record.head, |attempt| &attempt.base),
            )?;
            let candidate = tree::load(&root, &record.head)?;
            Ok(super::delivery::Bundle {
                owner,
                workspace,
                journal: root.join("delivery.json"),
                base,
                candidate,
                verified,
                strict,
                cancel,
            })
        })
        .await?
    }

    pub(super) async fn verify_delivery(
        &self,
        id: &str,
        candidate: Tree,
        cancel: CancellationToken,
    ) -> Result<Option<Check>> {
        ensure!(
            self.entries.lock().await.contains_key(id),
            "workgroup not found"
        );
        if self.policy.checks.is_empty() {
            ensure!(!self.is_strict(), "strict delivery requires trusted checks");
            return Ok(None);
        }
        // 验证目录属于原组，避免被服务恢复误识别为另一个组；检查只能来自可信 policy。
        let root = self
            .root
            .join(id)
            .join(format!("delivery-verification-{}", uuid::Uuid::new_v4()));
        let factory = self.factory.clone();
        let policy = self.policy.clone();
        let inner = tokio::task::spawn_blocking(move || factory.executor(&root, &policy)).await??;
        let executor = Pooled {
            inner,
            workers: self.workers.clone(),
            verifiers: self.verifiers.clone(),
        };
        Ok(Some(
            executor
                .verify(candidate, self.policy.checks.clone(), cancel)
                .await?,
        ))
    }

    /// 有界读取已结算候选及原始 CAS；自动组未执行可信验收时 verified 保持 false。
    /// 父 Agent 通过此接口读取私有制品，不能获得 worker/storage 路径写权限。
    pub async fn artifact(
        &self,
        id: &str,
        owner: Option<&str>,
        path: Option<String>,
        offset: usize,
    ) -> Result<Value> {
        let record = self.get(id, owner).await?.0.read();
        ensure!(
            self.artifact_available(&record),
            "artifact is not settled or has not passed required final acceptance"
        );
        let root = self.root.join(id);
        let verified = record
            .final_check
            .as_ref()
            .is_some_and(|c| c.passed && c.tree_hash == record.head);
        tokio::task::spawn_blocking(move || -> Result<Value> {
            use base64::{Engine, engine::general_purpose::STANDARD};
            let head = tree::load(&root,&record.head)?;
            let base = tree::load(&root,record.history.first().map_or(&record.head,|a|&a.base))?;
            let changed: BTreeSet<_> = base.keys().chain(head.keys()).filter(|p|base.get(*p)!=head.get(*p)).collect();
            let Some(path)=path else {
                ensure!(offset<=changed.len(),"artifact list offset outside change set");
                let mut used=0;let paths:Vec<_>=changed.iter().skip(offset).take_while(|p|{used+=p.len();used<=6000}).copied().collect();
                return Ok(json!({"head":record.head,"verified":verified,"paths":paths,"nextOffset":offset+paths.len(),"complete":offset+paths.len()==changed.len()}));
            };
            ensure!(tree::valid_path(&path) && changed.contains(&path), "path is not a changed artifact file");
            let before=base.get(&path);let after=head.get(&path);
            let bytes=after.map_or(&[][..],|f|f.bytes.as_slice());
            ensure!(offset<=bytes.len(),"artifact offset outside file");
            let end=(offset+4096).min(bytes.len());let chunk=&bytes[offset..end];
            let hash=|f:&tree::File| format!("{:x}",Sha256::digest(&f.bytes));
            Ok(json!({"head":record.head,"verified":verified,"path":path,"exists":after.is_some(),"baseSha256":before.map(hash),
                "sha256":after.map(hash),"executable":after.map(|f|f.executable),"bytes":bytes.len(),
                "offset":offset,"nextOffset":end,"complete":end==bytes.len(),"dataBase64":STANDARD.encode(chunk),
                "text":std::str::from_utf8(chunk).ok().filter(|text|text.chars().all(|c|!c.is_control()||matches!(c,'\n'|'\r'|'\t')))}))
        }).await?
    }
    pub async fn list(&self) -> Value {
        let entries = self.entries.lock().await;
        json!(
            entries
                .iter()
                .map(|(id, e)| {
                    let r = e.control.read();
                    json!({"id":id,"owner":e.intent.owner,"status":r.status,"revision":r.revision,
                "cleanupConfirmed":r.cleanup_confirmed,"cleanupError":r.cleanup_error,"objective":r.objective.chars().take(128).collect::<String>(),"peakWorkers":r.peak_workers,"head":r.head})
                })
                .collect::<Vec<_>>()
        )
    }
    pub async fn wait(
        &self,
        id: &str,
        owner: Option<&str>,
        after: u64,
        timeout: Duration,
    ) -> Result<Value> {
        ensure!(
            timeout <= Duration::from_secs(60),
            "wait must be at most 60 seconds"
        );
        let control = self.get(id, owner).await?.0;
        Ok(self.view(id, control.wait(after, timeout).await.as_ref()))
    }
    pub async fn cancel(&self, id: &str, owner: Option<&str>) -> Result<Value> {
        let (_, cancel) = self.get(id, owner).await?;
        self.entries
            .lock()
            .await
            .get(id)
            .unwrap()
            .delivery_cancel
            .cancel();
        cancel.cancel();
        self.read(id, owner).await
    }
    pub async fn revise(
        &self,
        id: &str,
        owner: Option<&str>,
        key: String,
        expected: u64,
        plan: Plan,
    ) -> Result<Value> {
        validate_directory_scope(
            &plan,
            &self.policy.allowed_writes,
            &self.policy.allowed_directories,
        )?;
        self.get(id, owner)
            .await?
            .0
            .revise(key, expected, plan)
            .await?;
        self.read(id, owner).await
    }
    pub async fn settle_owner(&self, owner: &str, cancel: bool) -> Result<Vec<Value>> {
        if cancel {
            // 慢准备不得延迟其它已启动兄弟的取消，也不能误伤父 Turn 的 token。
            if let Some(starts) = self.starting.borrow().get(owner) {
                for token in starts {
                    token.cancel();
                }
            }
            for entry in self
                .entries
                .lock()
                .await
                .values()
                .filter(|entry| entry.intent.owner == owner)
            {
                entry.cancel.cancel();
            }
        }
        // 先等原 owner 的准备换成已发布条目或确定失败；不能漏等，也不等其它 Turn 的快照。
        drop(
            self.starting
                .subscribe()
                .wait_for(|counts| !counts.contains_key(owner))
                .await?,
        );
        let targets: Vec<_> = self
            .entries
            .lock()
            .await
            .iter()
            .filter(|(_, e)| e.intent.owner == owner)
            .map(|(id, e)| (id.clone(), e.control.clone(), e.cancel.clone()))
            .collect();
        let mut result = vec![];
        if cancel {
            // Broadcast before any cleanup barrier; one slow group must not
            // delay cancellation or consume model budget in its siblings.
            for (_, _, token) in &targets {
                token.cancel();
            }
        }
        for (id, control, _) in targets {
            loop {
                let record = control.read();
                if record.status != "running" {
                    result.push(self.view(&id, &record));
                    break;
                }
                control.wait(record.revision, Duration::from_secs(60)).await;
            }
        }
        Ok(result)
    }
    pub(crate) fn request_stop(&self) {
        self.stop.cancel();
    }
    pub(crate) async fn wait_settled(&self) {
        let _ = self
            .starting
            .subscribe()
            .wait_for(|counts| counts.is_empty())
            .await;
        let controls: Vec<_> = self
            .entries
            .lock()
            .await
            .values()
            .map(|e| e.control.clone())
            .collect();
        for control in controls {
            loop {
                let record = control.read();
                if record.status != "running" {
                    break;
                }
                control.wait(record.revision, Duration::from_secs(60)).await;
            }
        }
    }
    pub async fn shutdown(&self) {
        self.request_stop();
        let _admission = self.admission.lock().await;
        for entry in self.entries.lock().await.values() {
            entry.cancel.cancel();
        }
        self.tasks.close();
        drop(_admission);
        self.tasks.wait().await;
    }
}
