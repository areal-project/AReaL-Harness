use anyhow::{Context, Result, bail};
use areal_protocol::{Item, MediaRef, Thread, ThreadStatus, ToolOutcome, ToolStatus, TurnStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Semaphore;
pub(crate) mod archive;
pub(crate) mod baseline;
#[cfg(test)]
mod contract_tests;
mod lazy;
pub(crate) mod persisted;
mod recovery;
pub(crate) use archive::model::{ColdModelView, ModelArchiveLimit};
pub(crate) use lazy::RestoredSession;

pub(crate) fn fit_history_fragment(
    remaining: &str,
    max_bytes: usize,
    page_for: impl Fn(&str) -> serde_json::Value,
) -> Option<serde_json::Value> {
    let mut low = 0;
    let mut high = remaining.len().min(max_bytes);
    let mut best = None;
    while low <= high {
        let mid = low + (high - low) / 2;
        let mut end = mid;
        while !remaining.is_char_boundary(end) {
            end -= 1;
        }
        let page = page_for(&remaining[..end]);
        if serde_json::to_vec(&page)
            .expect("history page serializes")
            .len()
            <= max_bytes
        {
            if end > 0 || remaining.is_empty() {
                best = Some(page);
            }
            low = mid + 1;
        } else if mid == 0 {
            break;
        } else {
            high = mid - 1;
        }
    }
    best
}

// 持久化版本与服务状态必须一致，避免客户端误判可恢复的数据格式。
pub(crate) const STATE_VERSION: u32 = 17;

#[derive(Clone, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
pub struct Record {
    pub version: u32,
    pub thread: Thread,
}

pub(crate) struct CachedOwnHistoryEntry {
    scope: String,
    entry: serde_json::Value,
    serialized: Arc<str>,
    version: String,
}

pub(crate) struct PendingRepair {
    thread: Thread,
    recovery_events: Vec<usize>,
}

/// 纯只读历史兼容性归一化：仅对空队列残留暂停标志做无损内存归零，不产生 `PendingRepair`、
/// 不递增任何 `revision`、不移除持久化的 `dynamic_tools` 事实、不触发磁盘写入，且对重复调用幂等。
fn normalize_thread_readonly(thread: &mut Thread) {
    if let Some(desktop) = thread.desktop.as_mut() {
        crate::desktop::normalize_empty_queue_pause(desktop);
    }
}

/// 冷启动/延迟物化只读归一化：在 `normalize_thread_readonly` 之上重置跨进程重启后必然失效的
/// 内存瞬态字段；同样零 `PendingRepair`、零 `revision` 变更、零磁盘写入。
fn normalize_restored_readonly(thread: &mut Thread) {
    normalize_thread_readonly(thread);
    thread.status = ThreadStatus::Idle;
    if let Some(goal) = thread.goals.goal.as_mut() {
        goal.active_turn_id = None;
        goal.settling = false;
        goal.waiting_for_input = false;
        goal.waiting_for_agents = false;
        goal.waiting_for_capacity = false;
    }
    if let Some(desktop) = thread.desktop.as_mut()
        && let Some(areal_protocol::desktop::PromptPrediction::Pending {
            source_turn_id,
            configuration_revision,
        }) = desktop.prompt_prediction.clone()
    {
        desktop.prompt_prediction = Some(areal_protocol::desktop::PromptPrediction::Unavailable {
            source_turn_id,
            configuration_revision,
        });
    }
}

fn emit_recovery_events(thread: &Thread, recovery_events: &[usize]) {
    // 这是本次恢复的事件，不继承旧 Trace；只有修复已落盘才发出，普通重开不会重报。
    for &index in recovery_events {
        let turn = &thread.turns[index];
        let outcome = turn.error.as_ref().and_then(|error| error.outcome.as_ref());
        tracing::info!(
            parent: None,
            areal.thread.id = %thread.id, areal.turn.id = %turn.id,
            outcome_code = outcome.map(|o| o.code.as_str()),
            recovery_reason = outcome.and_then(|o| o.details.as_ref()?.get("reason")?.as_str()),
            "recovered durable turn outcome"
        );
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CorruptedSession {
    pub id: String,
    pub reason: String,
}

#[derive(Debug)]
struct HistoryLimitExceeded(String);

impl std::fmt::Display for HistoryLimitExceeded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HistoryLimitExceeded {}

#[derive(Debug)]
struct UnsupportedSessionVersion(String);

impl std::fmt::Display for UnsupportedSessionVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for UnsupportedSessionVersion {}

pub(crate) fn is_fatal_session_load_error(error: &anyhow::Error) -> bool {
    error.downcast_ref::<HistoryLimitExceeded>().is_some()
        || error.downcast_ref::<UnsupportedSessionVersion>().is_some()
}

const MAX_FORK_READ_PERMITS: usize = 2;

pub struct Store {
    root: PathBuf,
    _lock: File,
    io: Arc<Semaphore>,
    #[cfg(test)]
    paused_write: tokio::sync::Notify,
    #[cfg(test)]
    catalog_pause: std::sync::Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    >,
    blob_write: Arc<tokio::sync::Mutex<()>>,
    // 按 thread_id 串行化落盘，防止外层取消丢弃正在 spawn_blocking 写盘的旧 Future 后覆盖更新的终态快照。
    thread_writes: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    fork_reads: Arc<Semaphore>,
    own_history_entry: Arc<std::sync::Mutex<Option<Arc<CachedOwnHistoryEntry>>>>,
    baseline: Arc<baseline::BaselineStore>,
    model_pages: std::sync::Mutex<archive::model::ModelPageCache>,
    lazy: lazy::LazyState,
    corrupted: std::sync::Mutex<std::collections::BTreeMap<String, CorruptedSession>>,
    #[cfg(test)]
    pub(crate) thread_reads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub(crate) blob_reads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub(crate) snapshot_reads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    fork_fault: std::sync::Mutex<Option<ForkFault>>,
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForkFault {
    BeforeSnapshot,
    AfterSnapshot,
    AfterTarget,
    AfterPersistError,
}

impl Store {
    pub fn open(root: &Path) -> Result<Self> {
        std::fs::create_dir_all(root)?;
        let root = root.canonicalize()?;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join("owner.lock"))?;
        // fork 到 exec 的短窗口可继承旧 owner 的文件描述符。仅等待独占锁交接，
        // 不提前读写会话，也不取消或接管仍存活的 Core；其他错误立即返回。
        let handoff = std::time::Instant::now() + std::time::Duration::from_millis(100);
        loop {
            match fs2::FileExt::try_lock_exclusive(&lock) {
                Ok(()) => break,
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && std::time::Instant::now() < handoff =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
                Err(error) => {
                    return Err(error).context("another Core owns the data directory");
                }
            }
        }
        let held = lock.metadata()?;
        let named = std::fs::symlink_metadata(root.join("owner.lock"))?;
        anyhow::ensure!(
            held.is_file()
                && held.uid() == unsafe { libc::geteuid() }
                && held.mode() & 0o022 == 0
                && held.nlink() == 1
                && held.ino() == named.ino()
                && held.dev() == named.dev(),
            "invalid Core Store owner lock"
        );
        // 锁身份确认后先核对顶层会话头。未来版本必须在创建派生目录或清理临时文件前拒绝，
        // 损坏的独立会话仍交给启动容错路径隔离，目录内的非会话 JSON 不参与此检查。
        preflight_session_headers(&root)?;
        std::fs::create_dir_all(root.join("blobs"))?;
        // 独占 Store 后才移除崩溃遗留的原子写临时文件，不能与旧 Core 的写入竞争。
        cleanup_temps(&root)?;
        Ok(Self {
            root,
            _lock: lock,
            io: Arc::new(Semaphore::new(8)),
            #[cfg(test)]
            paused_write: tokio::sync::Notify::new(),
            #[cfg(test)]
            catalog_pause: Default::default(),
            blob_write: Arc::new(tokio::sync::Mutex::new(())),
            thread_writes: Default::default(),
            // 最多同时解析两份 64 MiB 快照；页请求不占满通用 Store 写入容量。
            fork_reads: Arc::new(Semaphore::new(MAX_FORK_READ_PERMITS)),
            own_history_entry: Arc::new(std::sync::Mutex::new(None)),
            baseline: Arc::new(baseline::BaselineStore::default()),
            model_pages: Default::default(),
            lazy: lazy::LazyState::default(),
            corrupted: Default::default(),
            #[cfg(test)]
            thread_reads: Default::default(),
            #[cfg(test)]
            blob_reads: Default::default(),
            #[cfg(test)]
            snapshot_reads: Default::default(),
            #[cfg(test)]
            fork_fault: std::sync::Mutex::new(None),
        })
    }
    #[cfg(test)]
    pub(crate) fn set_fork_fault(&self, fault: ForkFault) {
        *self.fork_fault.lock().unwrap() = Some(fault);
    }
    #[cfg(test)]
    pub(crate) fn check_fork_fault(&self, stage: ForkFault) -> crate::Result<()> {
        let mut fault = self.fork_fault.lock().unwrap();
        if *fault == Some(stage) {
            *fault = None;
            return Err(crate::Error::Storage(
                "injected fork persistence fault".into(),
            ));
        }
        Ok(())
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn active_history_reads(&self) -> usize {
        MAX_FORK_READ_PERMITS.saturating_sub(self.fork_reads.available_permits())
    }

    #[cfg(test)]
    pub(crate) async fn pause_writes(&self) -> tokio::sync::OwnedSemaphorePermit {
        self.io.clone().acquire_many_owned(8).await.unwrap()
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_paused_write(&self) {
        self.paused_write.notified().await;
    }

    pub(crate) fn record_corrupted_session(&self, id: String, reason: String) {
        self.corrupted
            .lock()
            .unwrap()
            .insert(id.clone(), CorruptedSession { id, reason });
    }

    pub(crate) fn corrupted_session(&self, id: &str) -> Option<CorruptedSession> {
        self.corrupted.lock().unwrap().get(id).cloned()
    }

    pub(crate) fn corrupted_sessions(&self) -> Vec<CorruptedSession> {
        self.corrupted.lock().unwrap().values().cloned().collect()
    }

    pub(crate) fn corrupted_session_count(&self) -> usize {
        self.corrupted.lock().unwrap().len()
    }

    #[cfg(test)]
    pub fn load(&self, max_threads: usize, max_bytes: usize) -> Result<Vec<Thread>> {
        let mut threads = Vec::new();
        for entry in std::fs::read_dir(&self.root)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            anyhow::ensure!(
                threads.len() < max_threads,
                "stored thread count exceeds configured limit"
            );
            threads.push(self.load_record(&path, max_bytes, None, false, true)?.0);
        }
        Ok(threads)
    }

    /// 启动容错加载：单个损坏会话原样保留在磁盘并记录诊断，不阻塞其余健康会话启动。
    /// 恢复修复（如 InProgress -> Interrupted）先暂存在内存，待归属链验证通过后再落盘。
    pub(crate) fn load_resilient(
        &self,
        max_threads: usize,
        max_bytes: usize,
    ) -> Result<Vec<RestoredSession>> {
        let mut sessions = Vec::new();
        let mut quarantined = 0usize;
        for entry in std::fs::read_dir(&self.root)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            anyhow::ensure!(
                sessions.len().saturating_add(quarantined) < max_threads,
                "stored thread count exceeds configured limit"
            );
            match self.load_record(&path, max_bytes, None, false, false) {
                Ok((thread, pending_repair)) => {
                    sessions.push(RestoredSession::with_repair(thread, pending_repair));
                }
                Err(error) if is_fatal_session_load_error(&error) => return Err(error),
                Err(error) => {
                    let id = path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("unknown")
                        .to_owned();
                    quarantined += 1;
                    tracing::warn!(
                        target: "areal::persistence",
                        thread_id = %id,
                        "quarantined corrupted session during startup; original bytes preserved"
                    );
                    self.record_corrupted_session(id, format!("{error:#}"));
                }
            }
        }
        Ok(sessions)
    }

    pub(crate) fn persist_repaired_thread(&self, repair: &PendingRepair) -> Result<()> {
        atomic_write(&self.root, &repair.thread)?;
        emit_recovery_events(&repair.thread, &repair.recovery_events);
        Ok(())
    }

    /// 全仓唯一的原始 `Record` 反序列化入口：使用函数内私有 `WireRecord`（生产构建中 `Record`
    /// 不实现 `Deserialize`），从编译期阻止绕过；返回未经破坏性投影的原始持久化事实，供校验、GC 与恢复使用。
    fn decode_raw_record(bytes: &[u8], source_path: Option<&Path>) -> Result<Record> {
        #[derive(Deserialize)]
        struct WireRecord {
            version: u32,
            thread: Thread,
        }
        let raw: WireRecord = match serde_json::from_slice(bytes) {
            Ok(record) => record,
            Err(parse_err) => {
                if let Some(path) = source_path {
                    // 更高版本写入的会话或未知的受限会话角色即使字段结构不兼容，也必须 fail-closed，避免被静默降级为坏会话隔离。
                    #[derive(Deserialize)]
                    struct VersionHeader {
                        version: u32,
                    }
                    if let Ok(header) = serde_json::from_slice::<VersionHeader>(bytes)
                        && header.version > STATE_VERSION
                    {
                        return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                            "unsupported or inconsistent session: {}",
                            path.display()
                        ))));
                    }
                    if let Ok(raw) = serde_json::from_slice::<serde_json::Value>(bytes)
                        && let Some(kind) = raw
                            .pointer("/thread/conversation/kind")
                            .and_then(serde_json::Value::as_str)
                        && !matches!(kind, "fork" | "side")
                    {
                        return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                            "unsupported conversation kind '{kind}': {}",
                            path.display()
                        ))));
                    }
                    return Err(parse_err)
                        .with_context(|| format!("invalid session: {}", path.display()));
                }
                return Err(parse_err.into());
            }
        };
        Ok(Record {
            version: raw.version,
            thread: raw.thread,
        })
    }

    /// 全仓唯一的只读 `Record` 解码与无损兼容性归一化入口。
    /// 仅执行纯内存无损归一化，不产生 `PendingRepair`、不递增任何 `revision`、不写磁盘。
    fn decode_and_normalize_readonly(bytes: &[u8], source_path: Option<&Path>) -> Result<Record> {
        let mut record = Self::decode_raw_record(bytes, source_path)?;
        normalize_thread_readonly(&mut record.thread);
        Ok(record)
    }

    fn load_record(
        &self,
        path: &Path,
        max_bytes: usize,
        mut checksum: Option<&mut String>,
        retain_archived: bool,
        persist_repair: bool,
    ) -> Result<(Thread, Option<PendingRepair>)> {
        if max_bytes > 0 && std::fs::metadata(path)?.len() > max_bytes as u64 {
            return Err(anyhow::Error::new(HistoryLimitExceeded(format!(
                "stored thread exceeds configured history limit: {}",
                path.display()
            ))));
        }
        let bytes = std::fs::read(path)?;
        self.count_parse(bytes.len());
        if let Some(digest) = checksum.as_mut() {
            **digest = format!("{:x}", Sha256::digest(&bytes));
        }
        // 先解码原始持久化事实并在其上完成全部不变量校验（包括 Side ReadOnlyV1 空工具集校验），
        // 再执行崩溃恢复修复与只读归一化，避免破坏性投影掩盖损坏或泄漏进恢复写盘。
        let mut record = Self::decode_raw_record(&bytes, Some(path))?;

        if max_bytes > 0
            && record
                .thread
                .history_archive
                .as_ref()
                .map_or(0, |a| a.bytes)
                .saturating_add(match &record.thread.conversation {
                    Some(areal_protocol::Conversation::Fork { history_seed, .. }) => {
                        history_seed.logical_bytes as u64
                    }
                    Some(areal_protocol::Conversation::Side {
                        reference_snapshot, ..
                    }) => reference_snapshot.logical_bytes as u64,
                    _ => 0,
                })
                .saturating_add(std::fs::metadata(path)?.len())
                > max_bytes as u64
        {
            return Err(anyhow::Error::new(HistoryLimitExceeded(
                "stored thread exceeds configured history limit".into(),
            )));
        }
        if record.version > STATE_VERSION {
            return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                "unsupported or inconsistent session: {}",
                path.display()
            ))));
        }
        if record.version == 0
            || path.file_stem().and_then(|s| s.to_str()) != Some(&record.thread.id)
            || uuid::Uuid::parse_str(&record.thread.id).is_err()
        {
            bail!("unsupported or inconsistent session: {}", path.display());
        }
        if let Some(reference) = &record.thread.history_archive {
            archive::read_segment(&self.root, &reference.head)?;
        }
        if let Some(areal_protocol::Conversation::Fork {
            version,
            origin,
            history_seed,
            ..
        }) = &record.thread.conversation
        {
            if !(*version == 1 && record.version >= 14) {
                return Err(anyhow::Error::new(UnsupportedSessionVersion(
                    "unsupported fork conversation version".into(),
                )));
            }
            anyhow::ensure!(
                origin.snapshot_id == history_seed.snapshot_id,
                "fork snapshot reference mismatch"
            );
            let segment = archive::read_segment(&self.root, &history_seed.snapshot_id)?;
            anyhow::ensure!(
                segment.previous.is_none(),
                "fork snapshot contains archive chain"
            );
            anyhow::ensure!(
                std::fs::metadata(self.root.join("history").join(&history_seed.snapshot_id))?.len()
                    == history_seed.logical_bytes as u64,
                "fork snapshot size mismatch"
            );
            anyhow::ensure!(
                segment.turns.len() == history_seed.turn_count
                    && segment
                        .turns
                        .iter()
                        .map(|turn| turn.items.len())
                        .sum::<usize>()
                        == history_seed.item_count,
                "fork snapshot manifest mismatch"
            );
            anyhow::ensure!(
                segment.source_thread_ids.len() == segment.turns.len()
                    && segment
                        .source_thread_ids
                        .iter()
                        .all(|id| uuid::Uuid::parse_str(id).is_ok()),
                "fork snapshot provenance mismatch"
            );
            if origin.boundary == "after" {
                anyhow::ensure!(
                    segment
                        .turns
                        .last()
                        .is_some_and(|turn| turn.id == origin.source_turn_id),
                    "fork snapshot anchor mismatch"
                );
            }
        }
        if let Some(areal_protocol::Conversation::Side {
            version,
            origin,
            reference_snapshot,
            policy,
            ..
        }) = &record.thread.conversation
        {
            if !(record.version >= 14
                && matches!(
                    (version, policy),
                    (1, areal_protocol::SidePolicy::ReadOnlyV1 { .. })
                        | (2, areal_protocol::SidePolicy::ExecutableV2)
                ))
            {
                return Err(anyhow::Error::new(UnsupportedSessionVersion(
                    "unsupported Side policy".into(),
                )));
            }
            anyhow::ensure!(
                record.thread.parent_thread_id.is_none()
                    && record.thread.session_id == record.thread.id
                    && record.thread.goal_owner.is_none()
                    && record.thread.goals.is_empty(),
                "Side execution authority mismatch"
            );
            if let areal_protocol::SidePolicy::ReadOnlyV1 { workspace_access } = policy {
                anyhow::ensure!(
                    record.thread.dynamic_tools.is_empty(),
                    "legacy Side dynamic tools mismatch"
                );
                anyhow::ensure!(
                    record
                        .thread
                        .desktop
                        .as_ref()
                        .is_some_and(|d| d.queue.items.is_empty()
                            && d.processes.is_empty()
                            && d.configuration.read_only
                            && d.configuration
                                .tool_allowlist
                                .as_ref()
                                .is_some_and(|tools| {
                                    tools.iter().any(|name| name == "side_context_read")
                                        && tools.iter().all(|name| {
                                            matches!(
                                                name.as_str(),
                                                "side_context_read" | "gen_ui_publish"
                                            ) || (*workspace_access
                                                == areal_protocol::SideWorkspaceAccess::ReadOnly
                                                && crate::tools::side_file_tool(
                                                    name,
                                                    &crate::tools::registry::Backend::Builtin,
                                                ))
                                        })
                                })),
                    "Side configuration authority mismatch"
                );
            }
            anyhow::ensure!(
                origin.snapshot_id == reference_snapshot.snapshot_id,
                "Side snapshot reference mismatch"
            );
            let segment = archive::read_segment(&self.root, &reference_snapshot.snapshot_id)?;
            anyhow::ensure!(
                segment.previous.is_none()
                    && segment.turns.len() == reference_snapshot.turn_count
                    && segment.turns.iter().map(|t| t.items.len()).sum::<usize>()
                        == reference_snapshot.item_count
                    && segment.source_thread_ids.len() == segment.turns.len(),
                "Side snapshot manifest mismatch"
            );
            anyhow::ensure!(
                std::fs::metadata(
                    self.root
                        .join("history")
                        .join(&reference_snapshot.snapshot_id)
                )?
                .len()
                    == reference_snapshot.logical_bytes as u64,
                "Side snapshot size mismatch"
            );
        }
        let (repaired, recovery_events) = self.repair_for_recovery(&mut record.thread);
        normalize_restored_readonly(&mut record.thread);
        let pending_repair = if repaired {
            if persist_repair {
                atomic_write(&self.root, &record.thread)?;
                if let Some(digest) = checksum.as_mut() {
                    **digest = format!("{:x}", Sha256::digest(encode(&record.thread)?));
                }
                emit_recovery_events(&record.thread, &recovery_events);
                None
            } else {
                Some(PendingRepair {
                    thread: record.thread.clone(),
                    recovery_events,
                })
            }
        } else {
            None
        };
        if !retain_archived && record.thread.desktop.as_ref().is_some_and(|d| d.archived) {
            record.thread.turns.clear();
            record.thread.context_checkpoint = None;
        }
        Ok((record.thread, pending_repair))
    }

    /// 真正的崩溃恢复修复：仅针对重启时仍在飞行中的 Turn、工具、进程、交互、活跃目标及
    /// 待执行/运行中队列项生成持久化修复；纯只读历史兼容性归一化由 `normalize_thread_readonly` 独立处理。
    fn repair_for_recovery(&self, thread: &mut Thread) -> (bool, Vec<usize>) {
        let mut repaired = false;
        let mut recovery_events = Vec::new();
        let mut unconfirmed_hook_turns = std::collections::HashSet::new();
        if let Some(desktop) = &mut thread.desktop {
            for run in &mut desktop.hook_runs {
                // 独立 hook 的持久准入状态是 running。无所有者的会话 hook 不映射到当前 Turn。
                if run.outcome == "running" {
                    run.outcome = "unknown".into();
                    repaired = true;
                }
                if run.outcome == "unknown"
                    && run.inspection.is_none()
                    && let Some(owner) = &run.turn_id
                {
                    unconfirmed_hook_turns.insert(owner.clone());
                }
            }
        }
        let unconfirmed_process_turns: std::collections::HashSet<_> = thread
            .desktop
            .iter()
            .flat_map(|data| &data.processes)
            .filter(|process| process.lifetime == "turn" && !process.cleanup_confirmed)
            .filter_map(|process| process.turn_id.as_deref())
            .collect();
        if let Some(goal) = &mut thread.goals.goal
            && goal.status == areal_protocol::goals::GoalStatus::Active
        {
            goal.status = areal_protocol::goals::GoalStatus::Paused;
            goal.reason = Some("serverRestarted".into());
            goal.usage.accounting_complete = false;
            goal.report_turn_id = None;
            thread.goals.revision += 1;
            thread.goals.event_sequence += 1;
            repaired = true;
        }
        for (index, turn) in thread.turns.iter_mut().enumerate() {
            let unfinished = turn.status == TurnStatus::InProgress;
            let mut recovered = false;
            let mut issues = crate::outcome::SettlementIssues::default();
            if unfinished {
                turn.status = TurnStatus::Interrupted;
                // 仅给本次恢复的未结算轮写证据；旧终态缺失的原因不能事后推断。
                turn.error = Some(crate::outcome::recovered_interruption());
                let process_unknown = unconfirmed_process_turns.contains(turn.id.as_str())
                    || self.native_process_unconfirmed(turn);
                let hook_unknown = unconfirmed_hook_turns.contains(&turn.id);
                if process_unknown {
                    issues.observe(crate::outcome::SettlementIssue::ProcessUnknown);
                    turn.status = TurnStatus::Failed;
                    turn.error = Some(crate::outcome::infrastructure(
                        "Core recovered an unconfirmed process outcome; inspection is required",
                        "core_recovery",
                        "unknown_process_outcome",
                    ));
                }
                if hook_unknown {
                    issues.observe(crate::outcome::SettlementIssue::HookUnknown);
                    if !process_unknown {
                        turn.status = TurnStatus::Failed;
                        turn.error = Some(crate::outcome::infrastructure(
                            "Core recovered an unconfirmed hook outcome; inspection is required",
                            "core_recovery",
                            "unknown_hook_outcome",
                        ));
                    }
                }
                recovered = true;
                if turn.interruption.is_none() {
                    turn.interruption = Some(areal_protocol::TurnInterruption::CoreRecovery);
                }
                repaired = true;
            }
            // 未完成轮次以及空闲手动压缩残留的 running 轨迹均在恢复时结算为 unknown，不改写已完成轮次终态。
            for activity in &mut turn.trace.activities {
                if activity.status == "running" {
                    activity.status = "unknown".into();
                    repaired = true;
                }
            }
            let interrupted_programs: Vec<String> = turn
                .items
                .iter()
                .filter_map(|item| match item {
                    Item::DynamicToolCall {
                        tool,
                        call_id,
                        execution,
                        ..
                    } if matches!(tool.as_str(), "tool_program" | "edit_files")
                        && execution.outcome == ToolOutcome::Running =>
                    {
                        Some(call_id.clone())
                    }
                    _ => None,
                })
                .collect();
            for item in &mut turn.items {
                if let Item::DynamicToolCall {
                    execution,
                    status,
                    success,
                    content_items,
                    ..
                } = item
                {
                    let mut recovered_plugin = false;
                    if let Some(plugin) = &mut execution.plugin {
                        for operation in &mut plugin.operations {
                            if operation.outcome == ToolOutcome::Running {
                                operation.outcome = ToolOutcome::Unknown;
                                recovered_plugin = true;
                            }
                        }
                    }
                    let mut recovered_hook = false;
                    for hook in &mut execution.hooks {
                        if hook.outcome == ToolOutcome::Running {
                            hook.outcome = ToolOutcome::Unknown;
                            recovered_hook = true;
                        }
                    }
                    let needs_recovery = execution.outcome == ToolOutcome::Running
                        || recovered_hook
                        || recovered_plugin
                        || unfinished && crate::outcome::tool_outcome_unknown(execution);
                    if !needs_recovery {
                        continue;
                    }
                    if execution.outcome == ToolOutcome::Running || recovered_plugin {
                        execution.outcome = ToolOutcome::Unknown;
                        *status = ToolStatus::Failed;
                        *success = Some(false);
                        *content_items = Some(vec![
                            serde_json::json!({"type":"inputText","text":"UNKNOWN: Core restarted before the tool result was confirmed; inspect the workspace; do not replay"}),
                        ]);
                    }
                    let keep_failure = turn.status == TurnStatus::Failed
                        && turn
                            .error
                            .as_ref()
                            .and_then(|e| e.outcome.as_ref())
                            .is_some_and(|outcome| outcome.code != "HARNESS_INTERRUPTED");
                    turn.status = TurnStatus::Failed;
                    if turn.interruption.is_none() {
                        turn.interruption = Some(areal_protocol::TurnInterruption::CoreRecovery);
                    }
                    if !keep_failure {
                        turn.error = Some(crate::outcome::infrastructure(
                            "recovered an UNKNOWN tool outcome; inspection is required",
                            "core_recovery",
                            "unknown_tool_outcome",
                        ));
                    }
                    issues.observe(crate::outcome::SettlementIssue::ToolUnknown);
                    recovered = true;
                    repaired = true;
                }
            }
            for parent in interrupted_programs {
                if let Some(content) = crate::tools::recovered_program_content(&turn.items, &parent)
                    && let Some(Item::DynamicToolCall {tool,content_items,execution,..}) = turn.items.iter_mut().find(|item| matches!(item,Item::DynamicToolCall{call_id,..} if call_id == &parent)) {
                    if tool == "tool_program" {
                        execution.output_projection = crate::tools::recovered_program_projection(&content);
                    }
                    *content_items = Some(content);
                    repaired = true;
                }
            }
            if recovered {
                if unfinished {
                    issues.attach(turn.error.as_mut());
                }
                recovery_events.push(index);
            }
        }
        if let Some(data) = &mut thread.desktop {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs() as i64;
            for process in &mut data.processes {
                if !process.cleanup_confirmed {
                    // 旧代 Runtime 租约已在本代取得 owner.lock 前结束；保留 state/error 供历史审计，
                    // 但结算 cleanup_confirmed，避免不可控的旧代僵尸记录永久卡死 drain/⌘Q 与归档。
                    process.state = "unknown".into();
                    process.cleanup_confirmed = true;
                    process.error =
                        Some("Core restarted; old Runtime resources cannot be recovered".into());
                    repaired = true;
                }
                for input in &mut process.inputs {
                    if input.outcome == "running" {
                        input.outcome = "unknown".into();
                        repaired = true;
                    }
                }
            }
            for interaction in &mut data.interactions {
                if interaction.status == "pending" {
                    if interaction.expires_at <= now {
                        interaction.status = "expired".into();
                        interaction.settlement_reason = Some("timeout".into());
                    } else {
                        interaction.status = "cancelled".into();
                        interaction.settlement_reason = Some("hostRestart".into());
                    }
                    data.interaction_revision += 1;
                    repaired = true;
                }
            }
            // 空队列残留暂停标志已在只读归一化阶段归零；此处仅对真正存在待执行或运行中队列项的会话执行崩溃恢复。
            let has_active_queue_items = data
                .queue
                .items
                .iter()
                .any(|item| matches!(item.status.as_str(), "pending" | "running"));
            if has_active_queue_items {
                let pause_changed = crate::desktop::set_queue_pause(
                    &mut data.queue,
                    Some("Core restarted; inspect execution and explicitly resume".into()),
                );
                let mut running_interrupted = false;
                for item in &mut data.queue.items {
                    if item.status == "running" {
                        item.status = "interrupted".into();
                        running_interrupted = true;
                    }
                }
                if running_interrupted || pause_changed {
                    data.queue.revision += 1;
                    repaired = true;
                }
            }
        }
        (repaired, recovery_events)
    }

    pub(crate) fn read_thread_snapshot_sync(
        &self,
        id: &str,
        maximum_bytes: usize,
        include_history: bool,
    ) -> Result<Thread> {
        Self::read_snapshot_at(&self.root, id, maximum_bytes, include_history)
    }

    pub(crate) fn read_snapshot_at(
        root: &Path,
        id: &str,
        maximum_bytes: usize,
        include_history: bool,
    ) -> Result<Thread> {
        anyhow::ensure!(uuid::Uuid::parse_str(id).is_ok(), "invalid thread ID");
        let path = root.join(format!("{id}.json"));
        anyhow::ensure!(
            std::fs::metadata(&path)?.len() <= maximum_bytes as u64,
            "Thread exceeds snapshot read bound"
        );
        let bytes = std::fs::read(path)?;
        let mut thread = Self::decode_and_normalize_readonly(&bytes, None)?.thread;
        anyhow::ensure!(
            include_history || thread.history_archive.is_none(),
            "Thread requires archived history inspection"
        );
        if include_history {
            archive::hydrate(root, &mut thread)?;
        }
        Ok(thread)
    }

    pub(crate) async fn read_thread_record(&self, id: &str) -> Result<Thread> {
        anyhow::ensure!(uuid::Uuid::parse_str(id).is_ok(), "invalid thread ID");
        let bytes = tokio::fs::read(self.root.join(format!("{id}.json"))).await?;
        Ok(Self::decode_and_normalize_readonly(&bytes, None)?.thread)
    }

    pub(crate) async fn read_thread(&self, id: &str) -> Result<Thread> {
        #[cfg(test)]
        self.thread_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let thread = self.read_thread_record(id).await?;
        self.hydrate(thread).await
    }
    pub(crate) async fn collect_blobs(&self) -> Result<serde_json::Value> {
        let serial = self.blob_write.clone().lock_owned().await;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move||->Result<_>{
            let _serial=serial;let mut keep=std::collections::BTreeSet::<String>::new();
            let mut history = std::collections::BTreeSet::new();
            fn visit(v:&serde_json::Value,keep:&mut std::collections::BTreeSet<String>){match v{serde_json::Value::String(s)=>{if let Some(id)=s.strip_prefix("areal://blob/"){keep.insert(id.into());}},serde_json::Value::Array(v)=>{for x in v{visit(x,keep);}},serde_json::Value::Object(v)=>{for x in v.values(){visit(x,keep);}},_=>{}}}
            for e in std::fs::read_dir(&root)?{let p=e?.path();if p.extension().and_then(|s|s.to_str())==Some("json"){let record=Store::decode_raw_record(&std::fs::read(p)?,None)?;visit(&serde_json::to_value(&record.thread)?,&mut keep);
                archive::visit_segments(&root, record.thread.history_archive, &mut history, |turns| { visit(&serde_json::to_value(turns)?, &mut keep); Ok(()) })?;
                if let Some(areal_protocol::Conversation::Fork { history_seed, .. }) = &record.thread.conversation {
                    history.insert(history_seed.snapshot_id.clone());
                    let turns = archive::read_segment(&root, &history_seed.snapshot_id)?.turns;
                    visit(&serde_json::to_value(turns)?, &mut keep);
                }
                if let Some(areal_protocol::Conversation::Side { reference_snapshot, .. }) = &record.thread.conversation {
                    history.insert(reference_snapshot.snapshot_id.clone());
                    let turns = archive::read_segment(&root, &reference_snapshot.snapshot_id)?.turns;
                    visit(&serde_json::to_value(turns)?, &mut keep);
                }
            }}
            let mut deleted=0;let mut reclaimed=0;let mut retained=0;
            for e in std::fs::read_dir(root.join("blobs"))?{let e=e?;let name=e.file_name().to_string_lossy().into_owned();if name.len()!=64||!name.bytes().all(|c|c.is_ascii_hexdigit())||!e.file_type()?.is_file(){continue;}
if keep.contains(&name){retained+=e.metadata()?.len();}else{reclaimed+=e.metadata()?.len();std::fs::remove_file(e.path())?;deleted+=1;}}
            if root.join("history").exists() {
                for entry in std::fs::read_dir(root.join("history"))? {
                    let entry = entry?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()) && entry.file_type()?.is_file() && !history.contains(&name) {
                        std::fs::remove_file(entry.path())?;
                    }
                }
                File::open(root.join("history"))?.sync_all()?;
            }
            File::open(root.join("blobs"))?.sync_all()?;
            Ok(serde_json::json!({"deletedBlobs":deleted,"reclaimedBytes":reclaimed,"retainedBytes":retained}))
        }).await?
    }

    #[cfg(test)]
    pub(crate) fn pause_next_catalog_write(
        &self,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered, ready) = tokio::sync::oneshot::channel();
        let (release, resume) = tokio::sync::oneshot::channel();
        *self.catalog_pause.lock().unwrap() = Some((entered, resume));
        (ready, release)
    }
    pub(crate) async fn save_metadata(&self, name: &str, value: &impl Serialize) -> Result<()> {
        let bytes = serde_json::to_vec(value)?;
        #[cfg(test)]
        if name == "catalog" {
            let pause = self.catalog_pause.lock().unwrap().take();
            if let Some((entered, resume)) = pause {
                let _ = entered.send(());
                let _ = resume.await;
            }
        }
        let root = self.root.join("desktop");
        let name = name.to_owned();
        tokio::task::spawn_blocking(move || write_metadata(&root, &name, &bytes)).await?
    }
    pub(crate) fn save_metadata_sync(&self, name: &str, value: &impl Serialize) -> Result<()> {
        write_metadata(
            &self.root.join("desktop"),
            name,
            &serde_json::to_vec(value)?,
        )
    }

    fn thread_write_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.thread_writes.lock().unwrap();
        locks
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub(crate) async fn save_encoded(
        &self,
        id: &str,
        bytes: Vec<u8>,
    ) -> Result<Option<baseline::FileStamp>> {
        anyhow::ensure!(
            !self.corrupted.lock().unwrap().contains_key(id),
            "CORRUPTED_SESSION ({id}): refusing to overwrite preserved corrupted session"
        );
        anyhow::ensure!(
            !self.is_deferred(id),
            "unmaterialized history cannot be persisted"
        );
        let serial = self.thread_write_lock(id).lock_owned().await;
        let queued = std::time::Instant::now();
        #[cfg(test)]
        if self.io.available_permits() == 0 {
            self.paused_write.notify_one();
        }
        let permit = self.io.clone().acquire_owned().await?;
        let root = self.root.clone();
        let id = id.to_owned();
        let file_stamp = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _serial = serial;
            tracing::debug!(target: "areal::persistence", thread_id = %id,
                queue_ms = queued.elapsed().as_secs_f64() * 1000.0, "thread write admitted");
            atomic_write_encoded(&root, &id, &bytes)
        })
        .await??;
        #[cfg(test)]
        self.check_fork_fault(ForkFault::AfterPersistError)
            .map_err(|error| anyhow::anyhow!(error.to_string()))?;
        Ok(file_stamp)
    }

    /// 事实落盘成功后更新派生 SQLite 首屏投影；失败只记录日志，绝不反向破坏已提交事实。
    pub(crate) async fn publish_baseline(&self, thread: &Thread, file_stamp: baseline::FileStamp) {
        let slice = Box::new(baseline::tail_clone_for_baseline(thread));
        let root = self.root.clone();
        let baseline = self.baseline.clone();
        let thread_id = slice.thread.id.clone();
        if let Err(error) =
            tokio::task::spawn_blocking(move || baseline.publish_slice(&root, &slice, file_stamp))
                .await
                .map_err(|error| anyhow::anyhow!(error))
                .and_then(|inner| inner)
        {
            tracing::warn!(
                target: "areal::baseline",
                thread_id = %thread_id,
                %error,
                "failed to publish baseline projection; facts remain authoritative"
            );
        }
    }

    pub(crate) async fn read_baseline_for_live(
        &self,
        thread_id: &str,
        expected_tail: Option<baseline::TailSignature>,
    ) -> Option<Arc<baseline::StoredBaseline>> {
        let root = self.root.clone();
        let baseline = self.baseline.clone();
        let id = thread_id.to_owned();
        tokio::task::spawn_blocking(move || {
            baseline.read_for_live(&root, &id, expected_tail.as_ref())
        })
        .await
        .ok()
        .and_then(|res| res.ok())
        .flatten()
    }

    pub(crate) async fn backfill_baseline_one(
        &self,
        thread_id: String,
        max_history_bytes: usize,
    ) -> bool {
        let root = self.root.clone();
        let baseline = self.baseline.clone();
        tokio::task::spawn_blocking(move || {
            baseline
                .backfill_one(&root, &thread_id, max_history_bytes)
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    }

    pub(crate) fn baseline_thread_ids(&self) -> Vec<String> {
        baseline::BaselineStore::list_thread_ids(&self.root)
    }

    pub async fn save_blob(&self, mime_type: String, bytes: Vec<u8>) -> Result<MediaRef> {
        let serial = self.blob_write.clone().lock_owned().await;
        let permit = self.io.clone().acquire_owned().await?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _serial = serial;
            atomic_write_blob(&root, mime_type, bytes)
        })
        .await?
    }

    pub async fn read_blob(&self, id: &str) -> Result<Vec<u8>> {
        #[cfg(test)]
        self.blob_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(tokio::fs::read(self.blob_path(id)?).await?)
    }

    /// Diagnostics are outside replayable thread history and contain no headers.
    pub async fn save_audit(&self, value: serde_json::Value) -> Result<()> {
        let permit = self.io.clone().acquire_owned().await?;
        let directory = self.root.join("audit");
        tokio::task::spawn_blocking(move || -> Result<()> {
            let _permit = permit;
            let _gate = crate::diagnostics::lock(&directory)?;
            crate::diagnostics::atomic_write(
                &directory,
                &directory.join(format!("{}.json", uuid::Uuid::new_v4())),
                &crate::diagnostics::encode(&value),
            )?;
            // 非权威审计按容量回收；锁内完成发布和清理，不能与并发写入竞争。
            crate::diagnostics::prune(
                &directory,
                crate::diagnostics::CORE_AUDIT,
                std::time::SystemTime::now(),
                |_| Ok(false),
            )?;
            Ok(())
        })
        .await??;
        Ok(())
    }

    pub(crate) fn blob_path(&self, id: &str) -> Result<PathBuf> {
        if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            bail!("invalid blob id");
        }
        Ok(self.root.join("blobs").join(id))
    }
}

fn preflight_session_headers(root: &Path) -> Result<()> {
    #[derive(Deserialize)]
    struct VersionHeader {
        version: u32,
    }
    #[derive(Deserialize)]
    struct ConversationHeader {
        kind: String,
    }
    #[derive(Deserialize)]
    struct ThreadHeader {
        #[serde(default)]
        conversation: Option<ConversationHeader>,
    }
    #[derive(Deserialize)]
    struct SessionHeader {
        version: u32,
        thread: ThreadHeader,
    }

    for entry in std::fs::read_dir(root)? {
        let path = entry?.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
            continue;
        }
        let bytes = std::fs::read(&path)?;
        let version = serde_json::from_slice::<VersionHeader>(&bytes).ok();
        if version
            .as_ref()
            .is_some_and(|header| header.version > STATE_VERSION)
        {
            return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                "unsupported or inconsistent session: {}",
                path.display()
            ))));
        }
        match serde_json::from_slice::<SessionHeader>(&bytes) {
            Ok(header) => {
                if let Some(conversation) = header.thread.conversation
                    && !matches!(conversation.kind.as_str(), "fork" | "side")
                {
                    return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                        "unsupported conversation kind '{}': {}",
                        conversation.kind,
                        path.display()
                    ))));
                }
                if header.version > STATE_VERSION {
                    return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                        "unsupported or inconsistent session: {}",
                        path.display()
                    ))));
                }
            }
            Err(_) => {
                // 保持 decode_raw_record 的已有隔离语义：只有能明确识别的未知会话角色才升级为
                // 致命不兼容，其他损坏记录继续由 load_resilient/load_catalog 原样隔离。
                if let Ok(raw) = serde_json::from_slice::<serde_json::Value>(&bytes)
                    && let Some(kind) = raw
                        .pointer("/thread/conversation/kind")
                        .and_then(serde_json::Value::as_str)
                    && !matches!(kind, "fork" | "side")
                {
                    return Err(anyhow::Error::new(UnsupportedSessionVersion(format!(
                        "unsupported conversation kind '{kind}': {}",
                        path.display()
                    ))));
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn encode(thread: &Thread) -> Result<Vec<u8>> {
    #[derive(Serialize)]
    struct BorrowedRecord<'a> {
        version: u32,
        thread: &'a Thread,
    }
    Ok(serde_json::to_vec(&BorrowedRecord {
        version: STATE_VERSION,
        thread,
    })?)
}

fn atomic_write(root: &Path, thread: &Thread) -> Result<()> {
    atomic_write_encoded(root, &thread.id, &encode(thread)?)?;
    Ok(())
}

#[cfg(test)]
type AtomicPersistHook = Box<dyn FnOnce(&Path) + Send>;

#[cfg(test)]
static AFTER_ATOMIC_PERSIST_HOOKS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<PathBuf, AtomicPersistHook>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

fn atomic_write_encoded(
    root: &Path,
    id: &str,
    bytes: &[u8],
) -> Result<Option<baseline::FileStamp>> {
    use std::io::Write;
    let started = std::time::Instant::now();
    let path = root.join(format!("{id}.json"));
    let mut file = tempfile::NamedTempFile::new_in(root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(bytes)?;
    file.flush()?;
    let write_ms = started.elapsed().as_secs_f64() * 1000.0;
    let syncing = std::time::Instant::now();
    file.as_file().sync_all()?;
    let persisted = file.persist(&path)?;
    #[cfg(unix)]
    File::open(root)?.sync_all()?;
    #[cfg(test)]
    {
        if let Some(hook) = AFTER_ATOMIC_PERSIST_HOOKS.lock().unwrap().remove(&path) {
            hook(&path);
        }
    }
    // 事实已原子落盘并完成目录 sync；派生基线所需 FileStamp 不可用时（例如并发硬链接备份使 nlink > 1）
    // 绝不把已持久化的写入失败成 Error::Storage，跳过本次基线发布即可。
    let stamp = baseline::FileStamp::from_file(&persisted).ok();
    tracing::debug!(target: "areal::persistence", thread_id = %id, bytes = bytes.len(),
        write_ms, sync_ms = syncing.elapsed().as_secs_f64() * 1000.0, "thread durably committed");
    Ok(stamp)
}

fn atomic_write_blob(root: &Path, mime_type: String, bytes: Vec<u8>) -> Result<MediaRef> {
    use std::io::Write;
    let id = format!("{:x}", Sha256::digest(&bytes));
    let directory = root.join("blobs");
    let path = directory.join(&id);
    if !path.exists() {
        let mut file = tempfile::Builder::new()
            .prefix(&format!("{id}."))
            .suffix(".tmp")
            .tempfile_in(&directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(&bytes)?;
        file.flush()?;
        file.as_file().sync_all()?;
        if path.exists() {
            drop(file);
        } else {
            file.persist(&path)?;
        }
        #[cfg(unix)]
        File::open(&directory)?.sync_all()?;
    }
    Ok(MediaRef {
        uri: format!("areal://blob/{id}"),
        mime_type,
        size_bytes: bytes.len() as u64,
    })
}

fn cleanup_temps(root: &Path) -> Result<()> {
    for relative in [
        "",
        "blobs",
        "history",
        "goals",
        "goals/requests",
        "desktop",
        "security",
    ] {
        // 逐级检查，避免 goals 是符号链接时经由 goals/requests 清理外部目录。
        let mut current = root.to_path_buf();
        let mut safe = true;
        for component in Path::new(relative).components() {
            current.push(component);
            if !std::fs::symlink_metadata(&current)
                .is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
            {
                safe = false;
                break;
            }
        }
        if !safe {
            continue;
        }
        let directory = root.join(relative);
        let metadata = match std::fs::symlink_metadata(&directory) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            continue;
        }
        for entry in std::fs::read_dir(directory)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let blob_temp = relative == "blobs"
                && name.ends_with(".tmp")
                && name
                    .split('.')
                    .next()
                    .is_some_and(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()));
            if entry.file_type()?.is_file() && (name.starts_with(".tmp") || blob_temp) {
                std::fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

pub(crate) fn write_immutable(root: &Path, bytes: &[u8]) -> Result<String> {
    let digest = write_immutable_staged(root, bytes)?;
    File::open(root)?.sync_all()?;
    if let Some(parent) = root.parent() {
        File::open(parent)?.sync_all()?;
        if let Some(grandparent) = parent.parent() {
            File::open(grandparent)?.sync_all()?;
        }
    }
    Ok(digest)
}

pub(crate) fn write_immutable_staged(root: &Path, bytes: &[u8]) -> Result<String> {
    use std::io::Write;
    std::fs::create_dir_all(root)?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    let path = root.join(&digest);
    if path.exists() {
        anyhow::ensure!(
            std::fs::read(&path)? == bytes,
            "immutable metadata checksum mismatch"
        );
        File::open(&path)?.sync_all()?;
    } else {
        let mut file = tempfile::NamedTempFile::new_in(root)?;
        file.write_all(bytes)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(&path)?;
    }
    Ok(digest)
}

pub(crate) fn write_metadata(root: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    write_metadata_after_replace(root, name, bytes, || Ok(()))
}

pub(crate) fn stage_metadata(root: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile> {
    use std::io::Write;
    std::fs::create_dir_all(root)?;
    let mut file = tempfile::NamedTempFile::new_in(root)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    Ok(file)
}

pub(crate) fn write_metadata_after_replace(
    root: &Path,
    name: &str,
    bytes: &[u8],
    after_replace: impl FnOnce() -> Result<()>,
) -> Result<()> {
    stage_metadata(root, bytes)?.persist(root.join(format!("{name}.json")))?;
    after_replace()?;
    #[cfg(unix)]
    File::open(root)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reload_settles_pending_interactions_by_deadline_once() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let interaction = |request_id: &str, kind: &str, expires_at| {
            serde_json::json!({
                "requestId": request_id, "threadId": id, "turnId": "turn", "callId": request_id,
                "kind": kind, "status": "pending", "expiresAt": expires_at, "questions": if kind == "question" { serde_json::json!([{"id":"q","title":"Question","options":[],"allowFreeText":true}]) } else { serde_json::json!([]) },
                "tool": if kind == "approval" { serde_json::json!("run_command") } else { serde_json::Value::Null },
                "effectiveArguments": null, "argumentsDigest": null, "response": null
            })
        };
        let mut desktop =
            serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
        desktop["interactions"] = serde_json::json!([
            interaction("expired", "approval", now - 1),
            interaction("approval", "approval", now + 3600),
            interaction("question", "question", now + 3600)
        ]);
        let thread = serde_json::json!({
            "id": id, "sessionId": id, "parentThreadId": null, "preview": "interactions",
            "modelProvider": "test", "createdAt": 0, "updatedAt": 0,
            "status": {"type":"idle"}, "cwd": "/tmp", "cliVersion":"test",
            "source":"appServer", "ephemeral":false, "turns":[], "desktop":desktop
        });
        let path = directory.path().join(format!("{id}.json"));
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({"version":STATE_VERSION,"thread":thread}))
                .unwrap(),
        )
        .unwrap();
        let first = {
            let store = Store::open(directory.path()).unwrap();
            store.load(10, 1024 * 1024).unwrap().remove(0)
        };
        let first_desktop = first.desktop.unwrap();
        let first_revision = first_desktop.interaction_revision;
        let interactions = &first_desktop.interactions;
        assert_eq!(interactions[0].status, "expired");
        assert_eq!(
            interactions[0].settlement_reason.as_deref(),
            Some("timeout")
        );
        assert_eq!(interactions[1].status, "cancelled");
        assert_eq!(
            interactions[1].settlement_reason.as_deref(),
            Some("hostRestart")
        );
        assert_eq!(interactions[2].status, "cancelled");
        assert_eq!(
            interactions[2].settlement_reason.as_deref(),
            Some("hostRestart")
        );
        let bytes = std::fs::read(&path).unwrap();
        let second = {
            let store = Store::open(directory.path()).unwrap();
            store.load(10, 1024 * 1024).unwrap().remove(0)
        };
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(second.desktop.unwrap().interaction_revision, first_revision);
    }

    #[test]
    fn recovery_observes_only_new_repairs_after_their_durable_write() {
        use tracing_subscriber::{Layer, layer::Context, prelude::*};
        #[derive(Clone)]
        struct WhenWritten(
            std::path::PathBuf,
            std::sync::Arc<std::sync::atomic::AtomicUsize>,
        );
        impl<S: tracing::Subscriber> Layer<S> for WhenWritten {
            fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
                if event.metadata().fields().field("recovery_reason").is_none() {
                    return;
                }
                let durable: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(&self.0).unwrap()).unwrap();
                assert_eq!(durable["thread"]["turns"][0]["status"], "interrupted");
                assert_eq!(
                    durable["thread"]["turns"][0]["error"]["outcome"]["details"]["reason"],
                    "unfinished_turn_on_recovery"
                );
                self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = directory.path().join(format!("{id}.json"));
        let thread = serde_json::json!({"id":id,"sessionId":id,"parentThreadId":null,"preview":"test","modelProvider":"test","createdAt":0,"updatedAt":0,"status":{"type":"active","activeFlags":[]},"cwd":"/tmp","cliVersion":"test","source":"appServer","ephemeral":false,"turns":[{"id":"unfinished","status":"inProgress","items":[],"error":null},{"id":"historical","status":"interrupted","items":[],"error":null}]});
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({"version":STATE_VERSION,"thread":thread}))
                .unwrap(),
        )
        .unwrap();
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let _trace = crate::trajectory::test_support::capture(
            tracing_subscriber::registry().with(WhenWritten(path, count.clone())),
        );
        for _ in 0..2 {
            let store = Store::open(directory.path()).unwrap();
            let threads = store.load(10, 1024 * 1024).unwrap();
            assert!(
                threads[0].turns[1].error.is_none(),
                "do not backfill historical causes"
            );
        }
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn owner_handoff_waits_for_inherited_pre_exec_descriptor() {
        use std::io::{Read, Write};
        use std::os::fd::FromRawFd;
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut ready = [0; 2];
        let mut release = [0; 2];
        // 子进程只调用 async-signal-safe 系统调用，不运行 Rust 析构或分配器。
        let child = unsafe {
            assert_eq!(libc::pipe(ready.as_mut_ptr()), 0);
            assert_eq!(libc::pipe(release.as_mut_ptr()), 0);
            let child = libc::fork();
            if child == 0 {
                libc::close(ready[0]);
                libc::close(release[1]);
                let byte = 1u8;
                if libc::write(ready[1], (&byte as *const u8).cast(), 1) != 1 {
                    libc::_exit(91);
                }
                let mut byte = 0u8;
                if libc::read(release[0], (&mut byte as *mut u8).cast(), 1) != 1 {
                    libc::_exit(92);
                }
                libc::_exit(0);
            }
            child
        };
        assert!(child > 0);
        unsafe {
            libc::close(ready[1]);
            libc::close(release[0]);
        }
        let mut entered = unsafe { File::from_raw_fd(ready[0]) };
        entered.read_exact(&mut [0]).unwrap();
        drop(entered);
        drop(store);
        let released = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            let mut release = unsafe { File::from_raw_fd(release[1]) };
            release.write_all(&[1]).unwrap();
            let mut status = 0;
            assert_eq!(unsafe { libc::waitpid(child, &mut status, 0) }, child);
            assert_eq!(status, 0);
        });
        let replacement = Store::open(directory.path());
        released.join().unwrap();
        assert!(replacement.is_ok(), "{:#?}", replacement.err());
    }

    #[test]
    fn owner_handoff_never_cleans_an_active_owners_pending_write() {
        let directory = tempfile::tempdir().unwrap();
        let owner = Store::open(directory.path()).unwrap();
        let pending = directory.path().join(".tmp-owned-write");
        std::fs::write(&pending, b"pending").unwrap();
        assert!(Store::open(directory.path()).is_err());
        assert_eq!(std::fs::read(&pending).unwrap(), b"pending");
        drop(owner);
        let _replacement = Store::open(directory.path()).unwrap();
        assert!(!pending.exists());
    }

    #[test]
    fn future_session_header_is_rejected_before_cleanup() {
        for (record, reason) in [
            (
                serde_json::json!({"version": STATE_VERSION + 1, "thread": false}),
                "unsupported or inconsistent session",
            ),
            (
                serde_json::json!({"version": STATE_VERSION, "thread": {"conversation": {"kind": "restricted"}}}),
                "unsupported conversation kind",
            ),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path();
            let path = root.join(format!("{}.json", uuid::Uuid::new_v4()));
            let bytes = serde_json::to_vec(&record).unwrap();
            std::fs::write(&path, &bytes).unwrap();
            let sentinel = root.join(".tmp-future-session");
            std::fs::write(&sentinel, b"keep").unwrap();

            let result = Store::open(root);
            assert!(!root.join("blobs").exists());
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            let error = result.err().expect("unsupported header admitted");
            assert!(error.is::<UnsupportedSessionVersion>() && error.to_string().contains(reason));
        }
    }

    #[test]
    fn connection_owner_format_reads_previous_versions_and_writes_v17() {
        for version in 1..=STATE_VERSION {
            let directory = tempfile::tempdir().unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let mut process = serde_json::json!({"id":"process","runtimeEpoch":"epoch","scopeOperationId":"scope-op","scopeId":"scope","operationId":"start-op","processId":"native","lifetime":"thread","turnId":null,"owner":"fixture","argv":["shell"],"state":"closed","cleanupConfirmed":true,"error":null,"inputs":[]});
            if version == 17 {
                process["lifetime"] = serde_json::json!("connection");
                process["connectionId"] = serde_json::json!("server-generated");
            }
            let mut desktop =
                serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
            desktop["processes"] = serde_json::json!([process]);
            let thread = serde_json::json!({"id":id,"sessionId":id,"parentThreadId":null,"preview":"resource","modelProvider":"test","createdAt":0,"updatedAt":0,"status":{"type":"idle"},"cwd":"/tmp","cliVersion":"test","source":"appServer","ephemeral":false,"turns":[],"desktop":desktop});
            let path = directory.path().join(format!("{id}.json"));
            std::fs::write(
                &path,
                serde_json::to_vec(&serde_json::json!({"version":version,"thread":thread}))
                    .unwrap(),
            )
            .unwrap();
            let store = Store::open(directory.path()).unwrap();
            let threads = store.load(10, 1024 * 1024).unwrap();
            let process = &threads[0].desktop.as_ref().unwrap().processes[0];
            assert_eq!(
                process.connection_id.as_deref(),
                (version == 17).then_some("server-generated")
            );
            let encoded: serde_json::Value =
                serde_json::from_slice(&encode(&threads[0]).unwrap()).unwrap();
            assert_eq!(encoded["version"], 17);
        }
    }

    #[test]
    fn recovered_plugin_operations_preserve_facts_and_block_replay() {
        for outcome in ["running", "succeeded"] {
            let directory = tempfile::tempdir().unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let operation = |outcome| serde_json::json!({"operationId":format!("op-{outcome}"),"kind":"write","path":"workspace://repo/src/a","requestSha256":"digest","outcome":outcome,"result":null});
            let execution = serde_json::json!({"backend":"plugin","runtimeEpoch":"epoch","scopeId":"turn-scope","operationId":"call-op","outcome":outcome,
                "plugin":{"pluginId":"editor","generation":"editor:1","scopeId":"call-scope","operations":[operation("succeeded"),operation("running")]}});
            let item = serde_json::json!({"type":"dynamicToolCall","id":"item","callId":"call","tool":"editor","arguments":{},"status":"completed","success":true,"contentItems":[],"execution":execution});
            let turn =
                serde_json::json!({"id":"turn","status":"completed","error":null,"items":[item]});
            let thread = serde_json::json!({"id":id,"sessionId":id,"parentThreadId":null,"preview":"plugin","modelProvider":"test","createdAt":0,"updatedAt":0,"status":{"type":"idle"},"cwd":"/tmp","cliVersion":"test","source":"appServer","ephemeral":false,"turns":[turn]});
            let record = serde_json::json!({"version":5,"thread":thread});
            let file = directory.path().join(format!("{id}.json"));
            std::fs::write(&file, serde_json::to_vec(&record).unwrap()).unwrap();
            let store = Store::open(directory.path()).unwrap();
            let threads = store.load(10, 1024 * 1024).unwrap();
            assert_eq!(threads[0].turns[0].status, TurnStatus::Failed);
            let Item::DynamicToolCall {
                execution, success, ..
            } = &threads[0].turns[0].items[0]
            else {
                panic!()
            };
            assert_eq!(execution.outcome, ToolOutcome::Unknown);
            assert_eq!(*success, Some(false));
            let operations = &execution.plugin.as_ref().unwrap().operations;
            assert_eq!(operations[0].outcome, ToolOutcome::Succeeded);
            assert_eq!(operations[1].outcome, ToolOutcome::Unknown);
            let stored: serde_json::Value =
                serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
            assert_eq!(
                stored["thread"]["turns"][0]["items"][0]["execution"]["outcome"],
                "unknown"
            );
        }
    }

    #[tokio::test]
    async fn concurrent_identical_blobs_are_content_addressed() {
        let directory = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(directory.path()).unwrap());
        let first = store.save_blob("image/png".into(), b"same".to_vec());
        let second = store.save_blob("image/png".into(), b"same".to_vec());
        let (first, second) = tokio::join!(first, second);
        let first = first.unwrap();
        let second = second.unwrap();
        assert_eq!(first.uri, second.uri);
        let id = first.uri.strip_prefix("areal://blob/").unwrap();
        assert_eq!(store.read_blob(id).await.unwrap(), b"same");
        assert!(
            std::fs::read_dir(directory.path().join("blobs"))
                .unwrap()
                .all(|entry| !entry.unwrap().path().to_string_lossy().ends_with(".tmp"))
        );
    }
    #[test]
    fn recovered_program_preserves_completed_and_unknown_children_without_forged_calls() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let execution = |operation: &str, outcome: &str, parent: Option<&str>| {
            serde_json::json!({
                "runtimeEpoch":"epoch","scopeId":"scope","operationId":operation,
                "outcome":outcome,"parentCallId":parent
            })
        };
        let parent = serde_json::json!({"type":"dynamicToolCall","id":"parent-item","callId":"parent-call",
            "tool":"tool_program","arguments":{"code":"await tools.fs_create({path:\"first\",text:\"x\"});await tools.fs_create({path:\"second\",text:\"x\"});"},"status":"inProgress","success":null,"contentItems":null,
            "execution":execution("parent-op","running",None::<&str>)});
        let child = |number: usize, outcome: &str| {
            serde_json::json!({
                "type":"dynamicToolCall","id":format!("child-item-{number}"),"callId":format!("child-call-{number}"),
                "tool":"fs_create","arguments":{"path":format!("file-{number}")},
                "status":if outcome=="running" {"inProgress"} else {"completed"},
                "success":if outcome=="running" {serde_json::Value::Null} else {serde_json::json!(true)},
                "contentItems":[{"type":"inputText","text":format!("confirmed-effect-{number}")}],
                "execution":execution("child-op",outcome,Some("parent-call"))
            })
        };
        let mut items = vec![parent, child(0, "succeeded"), child(1, "running")];
        for n in 2..42 {
            let mut failed = child(n, "failed");
            failed["status"] = serde_json::json!("failed");
            failed["success"] = serde_json::json!(false);
            failed["contentItems"][0]["text"] = serde_json::json!(serde_json::json!({"error":{"code":"FAILED","message":"original diagnostic ".repeat(60)}}).to_string());
            items.push(failed);
        }
        let turn = serde_json::json!({"id":"turn","status":"inProgress","items":items});
        let thread = serde_json::json!({"id":id,"sessionId":id,"parentThreadId":null,"preview":"program",
            "modelProvider":"test","createdAt":0,"updatedAt":0,"status":{"type":"idle"},"cwd":"/tmp",
            "cliVersion":"test","source":"appServer","ephemeral":false,"turns":[turn]});
        let record = serde_json::json!({"version":5,"thread":thread});
        std::fs::write(
            directory.path().join(format!("{id}.json")),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let store = Store::open(directory.path()).unwrap();
        let threads = store.load(10, 1024 * 1024).unwrap();
        assert_eq!(threads[0].turns[0].status, TurnStatus::Failed);
        let messages = crate::history::history(&threads[0], &store).unwrap();
        let results: Vec<_> = messages
            .iter()
            .filter(|message| message.role == "tool")
            .collect();
        assert_eq!(results.len(), 1);
        assert_eq!(
            messages
                .iter()
                .flat_map(|message| &message.tool_calls)
                .count(),
            1
        );
        let text = results[0].text_content();
        assert!(
            text.contains("child-item-0") && text.contains("succeeded"),
            "completed child receipt disappeared from recovered model context"
        );
        assert!(text.contains("child-call-1") && text.contains("UNKNOWN"));
        assert!(!text.contains("confirmed-effect-1"));
        assert!(!text.contains("never-started"));
        assert!(text.contains("child-item-41") && text.contains("receiptTruncated"));
        let Item::DynamicToolCall {
            content_items: Some(parts),
            execution,
            ..
        } = &threads[0].turns[0].items[0]
        else {
            panic!("missing recovered parent")
        };
        assert!(serde_json::to_vec(parts).unwrap().len() > 19_500);
        assert!(execution.result_snapshot.is_none());
        assert!(
            execution.output_projection.as_ref().unwrap()["displayedBytes"]
                .as_u64()
                .unwrap()
                <= 19_500
        );
        let again = store.load(10, 1024 * 1024).unwrap();
        let again = crate::history::history(&again[0], &store).unwrap();
        assert_eq!(
            again
                .iter()
                .find(|message| message.role == "tool")
                .unwrap()
                .text_content(),
            text
        );
    }
    #[test]
    fn crash_temps_require_store_ownership_and_preserve_authority() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let store = Store::open(root).unwrap();
        let staging = root.join(".tmpcrashed");
        std::fs::write(&staging, b"partial").unwrap();
        assert!(Store::open(root).is_err());
        assert!(staging.exists());
        drop(store);
        std::fs::write(root.join("goal.json"), b"keep").unwrap();
        std::fs::create_dir_all(root.join("goals/requests")).unwrap();
        std::fs::write(root.join("goals/requests/.tmpcrashed"), b"partial").unwrap();
        let _store = Store::open(root).unwrap();
        assert!(!staging.exists() && !root.join("goals/requests/.tmpcrashed").exists());
        assert!(root.join("goal.json").exists());
    }

    #[test]
    fn crash_cleanup_does_not_follow_parent_symlinks() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(outside.path().join("requests")).unwrap();
        let sentinel = outside.path().join("requests/.tmpkeep");
        std::fs::write(&sentinel, b"keep").unwrap();
        std::os::unix::fs::symlink(outside.path(), directory.path().join("goals")).unwrap();
        cleanup_temps(directory.path()).unwrap();
        assert!(sentinel.exists());
    }

    #[test]
    fn recovery_settles_orphaned_running_compaction_on_completed_turn() {
        let directory = tempfile::tempdir().unwrap();
        let id = "01955555-5555-7555-8555-555555555555";
        let turn = serde_json::json!({
            "id": "turn-1",
            "status": "completed",
            "items": [
                {"type": "userMessage", "id": "u1", "content": [{"type": "text", "text": "hi"}]},
                {"type": "agentMessage", "id": "a1", "text": "hello", "phase": "final_answer"}
            ],
            "trace": {
                "activities": [{
                    "id": "compact-1",
                    "kind": "compaction",
                    "label": "上下文压缩",
                    "afterItemId": "a1",
                    "startedAtMs": 1000,
                    "status": "running"
                }]
            }
        });
        let thread = serde_json::json!({
            "id": id,
            "sessionId": id,
            "parentThreadId": null,
            "preview": "hi",
            "modelProvider": "test",
            "createdAt": 0,
            "updatedAt": 0,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "test",
            "source": "appServer",
            "ephemeral": false,
            "turns": [turn]
        });
        let record = serde_json::json!({"version": 5, "thread": thread});
        std::fs::write(
            directory.path().join(format!("{id}.json")),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let store = Store::open(directory.path()).unwrap();
        let threads = store.load(10, 1024 * 1024).unwrap();
        assert_eq!(threads[0].turns[0].status, TurnStatus::Completed);
        assert!(threads[0].turns[0].interruption.is_none());
        assert_eq!(threads[0].turns[0].trace.activities[0].status, "unknown");
    }

    #[test]
    fn readonly_reload_normalizes_stale_empty_queue_pause_without_rewriting_disk() {
        for items in [
            serde_json::json!([]),
            serde_json::json!([{
                "id": "done-1",
                "input": [{"type": "text", "text": "completed"}],
                "configuration": {"revision": 1},
                "submittedBy": "owner",
                "status": "completed",
                "turnId": "turn-1"
            }]),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let path = directory.path().join(format!("{id}.json"));
            let mut desktop =
                serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
            desktop["queue"] = serde_json::json!({
                "revision": 3,
                "paused": true,
                "pauseReason": "serverDraining",
                "items": items
            });
            let thread = serde_json::json!({
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "stale empty queue pause",
                "modelProvider": "test",
                "createdAt": 1,
                "updatedAt": 1,
                "status": {"type": "idle"},
                "cwd": "/tmp",
                "cliVersion": "0.1.4",
                "source": "cli",
                "ephemeral": false,
                "turns": [],
                "desktop": desktop
            });
            let original_bytes = serde_json::to_vec_pretty(&serde_json::json!({
                "version": 14,
                "thread": thread
            }))
            .unwrap();
            std::fs::write(&path, &original_bytes).unwrap();

            let store = Store::open(directory.path()).unwrap();
            let resilient = store.load_resilient(10, 1024 * 1024).unwrap();
            assert_eq!(resilient.len(), 1);
            assert!(resilient[0].pending_repair.is_none());
            let loaded_resilient = resilient.into_iter().next().unwrap().into_thread().unwrap();
            let queue = &loaded_resilient.desktop.as_ref().unwrap().queue;
            assert!(!queue.paused);
            assert!(queue.pause_reason.is_none());
            assert_eq!(queue.revision, 3);
            assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

            let eager = store.load(10, 1024 * 1024).unwrap();
            assert_eq!(eager.len(), 1);
            let queue = &eager[0].desktop.as_ref().unwrap().queue;
            assert!(!queue.paused);
            assert!(queue.pause_reason.is_none());
            assert_eq!(queue.revision, 3);
            assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
        }
    }

    #[test]
    fn reload_with_pending_or_running_queue_items_still_repairs_and_persists() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = directory.path().join(format!("{id}.json"));
        let mut desktop =
            serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
        desktop["queue"] = serde_json::json!({
            "revision": 2,
            "paused": false,
            "pauseReason": null,
            "items": [
                {
                    "id": "q-running",
                    "input": [{"type": "text", "text": "in flight"}],
                    "configuration": {"revision": 1},
                    "submittedBy": "owner",
                    "status": "running",
                    "turnId": "turn-1"
                },
                {
                    "id": "q-pending",
                    "input": [{"type": "text", "text": "waiting"}],
                    "configuration": {"revision": 1},
                    "submittedBy": "owner",
                    "status": "pending",
                    "turnId": null
                }
            ]
        });
        let thread = serde_json::json!({
            "id": id,
            "sessionId": id,
            "parentThreadId": null,
            "preview": "active queue recovery",
            "modelProvider": "test",
            "createdAt": 1,
            "updatedAt": 1,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "cli",
            "ephemeral": false,
            "turns": [],
            "desktop": desktop
        });
        let original_bytes = serde_json::to_vec(&serde_json::json!({
            "version": 14,
            "thread": thread
        }))
        .unwrap();
        std::fs::write(&path, &original_bytes).unwrap();

        let store = Store::open(directory.path()).unwrap();
        let resilient = store.load_resilient(10, 1024 * 1024).unwrap();
        assert_eq!(resilient.len(), 1);
        assert!(resilient[0].pending_repair.is_some());
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

        let eager = store.load(10, 1024 * 1024).unwrap();
        let queue = &eager[0].desktop.as_ref().unwrap().queue;
        assert!(queue.paused);
        assert_eq!(
            queue.pause_reason.as_deref(),
            Some("Core restarted; inspect execution and explicitly resume")
        );
        assert_eq!(queue.revision, 3);
        assert_eq!(queue.items[0].status, "interrupted");
        assert_eq!(queue.items[1].status, "pending");

        let persisted_bytes = std::fs::read(&path).unwrap();
        assert_ne!(persisted_bytes, original_bytes);
        let persisted: Record = serde_json::from_slice(&persisted_bytes).unwrap();
        let persisted_queue = &persisted.thread.desktop.as_ref().unwrap().queue;
        assert!(persisted_queue.paused);
        assert_eq!(persisted_queue.revision, 3);
        assert_eq!(persisted_queue.items[0].status, "interrupted");
        assert_eq!(persisted_queue.items[1].status, "pending");
    }

    #[tokio::test]
    async fn store_readonly_readers_normalize_stale_empty_queue_pause_without_rewriting_disk() {
        for items in [
            serde_json::json!([]),
            serde_json::json!([{
                "id": "q-done",
                "input": [{"type": "text", "text": "done"}],
                "configuration": {"revision": 1},
                "submittedBy": "owner",
                "status": "completed",
                "turnId": "turn-1"
            }]),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let path = directory.path().join(format!("{id}.json"));
            let mut desktop =
                serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
            desktop["archived"] = serde_json::json!(true);
            desktop["queue"] = serde_json::json!({
                "revision": 3,
                "paused": true,
                "pauseReason": "serverDraining",
                "items": items
            });
            let thread = serde_json::json!({
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "stale empty queue pause on direct read",
                "modelProvider": "test",
                "createdAt": 1,
                "updatedAt": 1,
                "status": {"type": "idle"},
                "cwd": "/tmp",
                "cliVersion": "0.1.4",
                "source": "cli",
                "ephemeral": false,
                "turns": [],
                "desktop": desktop
            });
            let original_bytes = serde_json::to_vec_pretty(&serde_json::json!({
                "version": 14,
                "thread": thread
            }))
            .unwrap();
            std::fs::write(&path, &original_bytes).unwrap();

            let store = Store::open(directory.path()).unwrap();
            for loaded in [
                store.read_thread(&id).await.unwrap(),
                store.read_thread_record(&id).await.unwrap(),
                store
                    .read_thread_snapshot_sync(&id, 1024 * 1024, true)
                    .unwrap(),
            ] {
                let queue = &loaded.desktop.as_ref().unwrap().queue;
                assert!(!queue.paused);
                assert!(queue.pause_reason.is_none());
                assert_eq!(queue.revision, 3);
                assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
            }
        }
    }
}
