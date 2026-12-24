//! 项目级 SQLite 派生首屏读模型。
//! Core 作为唯一写入方在事实提交、归档和后台回填后发布纯历史尾窗投影；
//! Host 以只读 WAL 模式绕过项目生命周期写锁点查首屏，坏库或失配时由 Core 重建、读取方回退原事实路径。
use super::{
    STATE_VERSION, Store,
    archive::own::{
        self, BASELINE_MAX_ITEMS, BaselineBoundary, build_baseline, bytes, stamp_baseline_cursors,
    },
    persisted::canonical_history_workspace,
};
use anyhow::{Context, Result, ensure};
use areal_protocol::{Item, Thread, TurnStatus};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::OpenOptions,
    io::Read,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const APPLICATION_ID: i64 = 0x4152_4c42; // "ARLB"
const SCHEMA_VERSION: i64 = 1;
// v4：对话首屏投影收口辅助表、仅保留待处理交互的轻量引用并规范空活动 turn 头，避免大审批/授权表占满 128 KiB 预算。
const PROJECTION_VERSION: i64 = 4;
pub const BASELINE_MAX_BYTES: usize = 128 * 1024 - 256;
/// Host 默认实时观察预算上限（128 KiB）；超过该值才视为调用方显式要求更大预算，需要重排首屏。
const DEFAULT_LIVE_PAGE_BYTES: usize = 128 * 1024;
const MAX_PAYLOAD_BYTES: usize = 256 * 1024;
const MEM_CACHE_LIMIT: usize = 64;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub(crate) len: u64,
    pub(crate) dev: u64,
    pub(crate) ino: u64,
    pub(crate) mtime: i64,
    pub(crate) mtime_nsec: i64,
    pub(crate) ctime: i64,
    pub(crate) ctime_nsec: i64,
    pub(crate) mode: u32,
}

impl FileStamp {
    fn from_meta(meta: &std::fs::Metadata) -> Result<Self> {
        ensure!(meta.is_file(), "baseline source must be a regular file");
        ensure!(meta.nlink() == 1, "baseline source must have one link");
        ensure!(
            meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
            "untrusted baseline source file"
        );
        Ok(Self {
            len: meta.len(),
            dev: meta.dev(),
            ino: meta.ino(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
            mode: meta.mode(),
        })
    }

    pub(crate) fn from_file(file: &std::fs::File) -> Result<Self> {
        Self::from_meta(&file.metadata()?)
    }

    pub(crate) fn read(path: &Path) -> Result<Self> {
        Self::from_meta(&std::fs::symlink_metadata(path)?)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct TailSignature {
    pub(crate) turn_count: usize,
    pub(crate) last_turn_id: Option<String>,
    pub(crate) last_turn_status: Option<String>,
    pub(crate) last_item_id: Option<String>,
    pub(crate) last_item_count: usize,
    pub(crate) updated_at: i64,
    pub(crate) archived: bool,
    pub(crate) archive_head: Option<String>,
}

impl TailSignature {
    pub(crate) fn of(thread: &Thread) -> Self {
        let last_turn = thread.turns.last();
        let last_item = last_turn.and_then(|turn| turn.items.last());
        let last_turn_status = last_turn.map(|turn| match turn.status {
            TurnStatus::Completed => "completed".into(),
            TurnStatus::InProgress => "inProgress".into(),
            TurnStatus::Interrupted => "interrupted".into(),
            TurnStatus::Failed => "failed".into(),
        });
        Self {
            turn_count: thread.turns.len(),
            last_turn_id: last_turn.map(|turn| turn.id.clone()),
            last_turn_status,
            last_item_id: last_item.map(|item| item.id().to_owned()),
            last_item_count: last_turn.map_or(0, |turn| turn.items.len()),
            updated_at: thread.updated_at,
            archived: thread.desktop.as_ref().is_some_and(|d| d.archived),
            archive_head: thread
                .history_archive
                .as_ref()
                .map(|archive| archive.head.clone()),
        }
    }
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct StoredBaseline {
    pub(crate) thread_id: String,
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) file_stamp: FileStamp,
    pub(crate) archive_head: Option<String>,
    pub(crate) content_revision: String,
    pub(crate) tail_signature: TailSignature,
    pub(crate) boundary: BaselineBoundary,
    pub(crate) payload: Value,
    pub(crate) payload_bytes: usize,
}

#[derive(Default)]
struct MemBaselineCache {
    entries: HashMap<String, Arc<StoredBaseline>>,
    order: VecDeque<String>,
}

impl MemBaselineCache {
    fn get(&mut self, id: &str) -> Option<Arc<StoredBaseline>> {
        let entry = self.entries.get(id).cloned()?;
        if let Some(pos) = self.order.iter().position(|key| key == id) {
            self.order.remove(pos);
        }
        self.order.push_back(id.to_owned());
        Some(entry)
    }
    fn insert(&mut self, id: String, value: Arc<StoredBaseline>) {
        if let Some(pos) = self.order.iter().position(|key| key == &id) {
            self.order.remove(pos);
        }
        self.entries.insert(id.clone(), value);
        self.order.push_back(id);
        while self.entries.len() > MEM_CACHE_LIMIT {
            if let Some(victim) = self.order.pop_front() {
                self.entries.remove(&victim);
            } else {
                break;
            }
        }
    }
    #[allow(dead_code)]
    fn remove(&mut self, id: &str) {
        self.entries.remove(id);
        if let Some(pos) = self.order.iter().position(|key| key == id) {
            self.order.remove(pos);
        }
    }
    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }
}

#[derive(Default)]
pub(crate) struct BaselineStore {
    writer: Mutex<Option<Connection>>,
    mem: Mutex<MemBaselineCache>,
}

#[derive(Debug)]
struct InvalidBaselineCache(&'static str);

impl std::fmt::Display for InvalidBaselineCache {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}

impl std::error::Error for InvalidBaselineCache {}

fn disposable(error: &anyhow::Error) -> bool {
    error.downcast_ref::<InvalidBaselineCache>().is_some()
        || error.downcast_ref::<serde_json::Error>().is_some()
        || error.downcast_ref::<rusqlite::Error>().is_some_and(|e| {
            matches!(
                e,
                rusqlite::Error::SqliteFailure(code, _)
                    if matches!(
                        code.code,
                        ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase
                    )
            )
        })
}

fn safe_owned_file(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(meta.is_file(), "baseline file must be a regular file");
            ensure!(meta.nlink() == 1, "baseline file must have one link");
            ensure!(
                meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
                "untrusted baseline file permissions"
            );
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn safe_owned_dir(path: &Path) -> Result<PathBuf> {
    let meta = std::fs::symlink_metadata(path)?;
    ensure!(meta.is_dir(), "baseline directory must be a directory");
    ensure!(
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
        "untrusted baseline directory permissions"
    );
    Ok(path.canonicalize()?)
}

fn ensure_baseline_dir(root: &Path) -> Result<PathBuf> {
    let directory = root.join("baselines");
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    if let Err(error) = builder.create(&directory) {
        ensure!(
            error.kind() == std::io::ErrorKind::AlreadyExists,
            "baseline directory unavailable: {error}"
        );
    }
    safe_owned_dir(&directory)
}

fn db_path(baseline_dir: &Path) -> PathBuf {
    baseline_dir.join("baseline.sqlite3")
}

fn check_sidecars(path: &Path) -> Result<()> {
    safe_owned_file(path)?;
    for suffix in ["sqlite3-wal", "sqlite3-shm"] {
        safe_owned_file(&path.with_extension(suffix))?;
    }
    Ok(())
}

fn quarantine_db(root: &Path) -> Result<()> {
    let directory = safe_owned_dir(&root.join("baselines"))?;
    let destination = directory.join(format!("rejected-baseline-{}", uuid::Uuid::new_v4()));
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    builder.create(&destination)?;
    for name in [
        "baseline.sqlite3",
        "baseline.sqlite3-wal",
        "baseline.sqlite3-shm",
    ] {
        let path = directory.join(name);
        safe_owned_file(&path)?;
        if path.exists() {
            std::fs::rename(&path, destination.join(name))?;
        }
    }
    Ok(())
}

fn open_writer(root: &Path) -> Result<Connection> {
    let directory = ensure_baseline_dir(root)?;
    let path = db_path(&directory);
    check_sidecars(&path)?;
    let existing = path.exists();
    if !existing {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true).mode(0o600);
        options.open(&path)?;
    }
    let mut connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(std::time::Duration::from_millis(50))?;
    connection.pragma_update(None, "trusted_schema", false)?;
    if existing {
        let application: i64 =
            connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version == 0 && application == APPLICATION_ID {
            anyhow::bail!(InvalidBaselineCache("incomplete baseline cache init"));
        }
        if version == 0 && application == 0 {
            let entries: i64 =
                connection.query_row("SELECT COUNT(*) FROM sqlite_schema", [], |row| row.get(0))?;
            ensure!(
                entries != 0,
                InvalidBaselineCache("empty baseline cache init")
            );
        }
        ensure!(
            application == APPLICATION_ID,
            InvalidBaselineCache("baseline cache identity mismatch")
        );
        ensure!(
            version == SCHEMA_VERSION,
            InvalidBaselineCache("unsupported baseline cache schema")
        );
        let header: Option<(String, i64)> = connection
            .query_row(
                "SELECT store_instance, projection_version FROM header WHERE singleton = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|_| anyhow::anyhow!(InvalidBaselineCache("baseline header schema missing")))?;
        let Some((instance, projection_version)) = header else {
            anyhow::bail!(InvalidBaselineCache("baseline header row missing"));
        };
        ensure!(
            !instance.is_empty() && projection_version == PROJECTION_VERSION,
            InvalidBaselineCache("baseline header mismatch")
        );
        connection
            .prepare(
                "SELECT thread_id, session_id, workspace, file_stamp, archive_head,
                        content_revision, tail_signature, boundary, updated_at, payload
                 FROM baseline LIMIT 0",
            )
            .map_err(|_| anyhow::anyhow!(InvalidBaselineCache("baseline table schema invalid")))?;
    }
    connection.execute_batch(
        "PRAGMA trusted_schema=OFF;
         PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA cache_size=-2048;",
    )?;
    if !existing {
        let store_instance = uuid::Uuid::new_v4().to_string();
        let tx = connection.transaction()?;
        tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        tx.execute_batch(
            "CREATE TABLE header (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
                store_instance TEXT NOT NULL,
                projection_version INTEGER NOT NULL
             );
             CREATE TABLE baseline (
                thread_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                workspace TEXT NOT NULL,
                file_stamp TEXT NOT NULL,
                archive_head TEXT,
                content_revision TEXT NOT NULL,
                tail_signature TEXT NOT NULL,
                boundary TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                payload TEXT NOT NULL
             ) WITHOUT ROWID;
             PRAGMA user_version=1;",
        )?;
        tx.execute(
            "INSERT INTO header(singleton, store_instance, projection_version) VALUES(1, ?1, ?2)",
            params![store_instance, PROJECTION_VERSION],
        )?;
        tx.commit()?;
    }
    Ok(connection)
}

fn open_reader(root: &Path) -> Result<Option<Connection>> {
    let baseline_dir = root.join("baselines");
    if !baseline_dir.exists() {
        return Ok(None);
    }
    let directory = safe_owned_dir(&baseline_dir)?;
    let path = db_path(&directory);
    if !path.exists() {
        return Ok(None);
    }
    check_sidecars(&path)?;
    let connection = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(std::time::Duration::from_millis(20))?;
    connection.pragma_update(None, "trusted_schema", false)?;
    connection.pragma_update(None, "query_only", true)?;
    let application: i64 =
        connection.pragma_query_value(None, "application_id", |row| row.get(0))?;
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if application != APPLICATION_ID || version != SCHEMA_VERSION {
        return Ok(None);
    }
    let header: Option<(String, i64)> = connection
        .query_row(
            "SELECT store_instance, projection_version FROM header WHERE singleton = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((instance, projection_version)) = header else {
        return Ok(None);
    };
    if instance.is_empty() || projection_version != PROJECTION_VERSION {
        return Ok(None);
    }
    Ok(Some(connection))
}

struct BaselineRowColumns {
    session_id: String,
    workspace: String,
    stamp_json: String,
    archive_head: Option<String>,
    content_revision: String,
    tail_json: String,
    boundary_json: String,
    payload_json: String,
}

fn query_row(connection: &Connection, thread_id: &str) -> Result<Option<StoredBaseline>> {
    let row = connection
        .query_row(
            "SELECT session_id, workspace, file_stamp, archive_head, content_revision,
                    tail_signature, boundary, payload
             FROM baseline WHERE thread_id = ?1",
            [thread_id],
            |row| {
                Ok(BaselineRowColumns {
                    session_id: row.get(0)?,
                    workspace: row.get(1)?,
                    stamp_json: row.get(2)?,
                    archive_head: row.get(3)?,
                    content_revision: row.get(4)?,
                    tail_json: row.get(5)?,
                    boundary_json: row.get(6)?,
                    payload_json: row.get(7)?,
                })
            },
        )
        .optional()?;
    let Some(BaselineRowColumns {
        session_id,
        workspace,
        stamp_json,
        archive_head,
        content_revision,
        tail_json,
        boundary_json,
        payload_json,
    }) = row
    else {
        return Ok(None);
    };
    ensure!(
        payload_json.len() <= MAX_PAYLOAD_BYTES,
        InvalidBaselineCache("baseline payload exceeds bound")
    );
    let file_stamp: FileStamp = serde_json::from_str(&stamp_json)?;
    let tail_signature: TailSignature = serde_json::from_str(&tail_json)?;
    let boundary: BaselineBoundary = serde_json::from_str(&boundary_json)?;
    let payload: Value = serde_json::from_str(&payload_json)?;
    Ok(Some(StoredBaseline {
        thread_id: thread_id.to_owned(),
        session_id,
        workspace,
        file_stamp,
        archive_head,
        content_revision,
        tail_signature,
        boundary,
        payload,
        payload_bytes: payload_json.len(),
    }))
}

fn compute_content_revision(
    file_stamp: &FileStamp,
    archive_head: Option<&str>,
    payload_json: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_vec(&(file_stamp, archive_head)).unwrap());
    hasher.update(payload_json.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn write_row(
    connection: &mut Connection,
    stored: &StoredBaseline,
    payload_json: &str,
) -> Result<()> {
    let stamp_json = serde_json::to_string(&stored.file_stamp)?;
    let tail_json = serde_json::to_string(&stored.tail_signature)?;
    let boundary_json = serde_json::to_string(&stored.boundary)?;
    let tx = connection.transaction()?;
    tx.execute(
        "INSERT INTO baseline(
            thread_id, session_id, workspace, file_stamp, archive_head,
            content_revision, tail_signature, boundary, updated_at, payload
         ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(thread_id) DO UPDATE SET
            session_id = excluded.session_id,
            workspace = excluded.workspace,
            file_stamp = excluded.file_stamp,
            archive_head = excluded.archive_head,
            content_revision = excluded.content_revision,
            tail_signature = excluded.tail_signature,
            boundary = excluded.boundary,
            updated_at = excluded.updated_at,
            payload = excluded.payload",
        params![
            stored.thread_id,
            stored.session_id,
            stored.workspace,
            stamp_json,
            stored.archive_head,
            stored.content_revision,
            tail_json,
            boundary_json,
            stored.tail_signature.updated_at,
            payload_json,
        ],
    )?;
    tx.commit()?;
    Ok(())
}

/// 裁剪后的尾窗发布输入：显式记录是否截断了更早的热回合及切片外是否仍有历史。
pub(crate) struct BaselineSlice {
    pub(crate) thread: Thread,
    pub(crate) tail_signature: TailSignature,
    pub(crate) precomputed_bounds: Option<(Option<String>, Option<String>)>,
    pub(crate) clipped_hot_turns: bool,
    pub(crate) has_older_outside_slice: bool,
}

impl BaselineStore {
    fn with_writer<T>(
        &self,
        root: &Path,
        mut run: impl FnMut(&mut Connection) -> Result<T>,
    ) -> Result<T> {
        let mut guard = self.writer.lock().unwrap();
        if guard.is_none() {
            match open_writer(root) {
                Ok(conn) => *guard = Some(conn),
                Err(error) if disposable(&error) => {
                    quarantine_db(root)?;
                    *guard = Some(open_writer(root)?);
                }
                Err(error) => return Err(error),
            }
        }
        match run(guard.as_mut().unwrap()) {
            Ok(value) => Ok(value),
            Err(error) if disposable(&error) => {
                *guard = None;
                self.mem.lock().unwrap().clear();
                quarantine_db(root)?;
                *guard = Some(open_writer(root)?);
                run(guard.as_mut().unwrap())
            }
            Err(error) => Err(error),
        }
    }

    #[cfg(test)]
    pub(crate) fn publish(&self, root: &Path, thread: &Thread) -> Result<bool> {
        let path = root.join(format!("{}.json", thread.id));
        let expected_stamp = FileStamp::read(&path)?;
        let slice = tail_clone_for_baseline(thread);
        self.publish_slice(root, &slice, expected_stamp)
    }

    /// 以与原始字节绑定的 `expected_stamp` 发布投影；写入锁内复验当前磁盘 stamp，
    /// 防止迟到的后台回填或并发旧写把旧正文标成最新 stamp 覆盖更新的发布。
    pub(crate) fn publish_slice(
        &self,
        root: &Path,
        slice: &BaselineSlice,
        expected_stamp: FileStamp,
    ) -> Result<bool> {
        let path = root.join(format!("{}.json", slice.thread.id));
        let (payload, boundary) = build_baseline(
            root,
            &slice.thread,
            BASELINE_MAX_BYTES,
            Some(BASELINE_MAX_ITEMS),
            slice.precomputed_bounds.clone(),
            slice.clipped_hot_turns,
            slice.has_older_outside_slice,
        )
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
        let payload_json = serde_json::to_string(&payload)?;
        ensure!(
            payload_json.len() <= MAX_PAYLOAD_BYTES,
            "baseline payload exceeds maximum bound"
        );
        let archive_head = slice
            .thread
            .history_archive
            .as_ref()
            .map(|archive| archive.head.clone());
        let content_revision =
            compute_content_revision(&expected_stamp, archive_head.as_deref(), &payload_json);
        let stored = Arc::new(StoredBaseline {
            thread_id: slice.thread.id.clone(),
            session_id: slice.thread.session_id.clone(),
            workspace: slice.thread.cwd.clone(),
            file_stamp: expected_stamp.clone(),
            archive_head,
            content_revision,
            tail_signature: slice.tail_signature.clone(),
            boundary,
            payload,
            payload_bytes: payload_json.len(),
        });
        let thread_id = slice.thread.id.clone();
        self.with_writer(root, |conn| {
            let current_stamp = match FileStamp::read(&path) {
                Ok(stamp) => stamp,
                Err(_) => return Ok(false),
            };
            if current_stamp != expected_stamp {
                return Ok(false);
            }
            write_row(conn, &stored, &payload_json)?;
            self.mem
                .lock()
                .unwrap()
                .insert(thread_id.clone(), stored.clone());
            Ok(true)
        })
    }

    #[allow(dead_code)]
    pub(crate) fn remove(&self, root: &Path, thread_id: &str) -> Result<()> {
        let path = root.join("baselines").join("baseline.sqlite3");
        if !path.exists() {
            self.mem.lock().unwrap().remove(thread_id);
            return Ok(());
        }
        self.with_writer(root, |conn| {
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM baseline WHERE thread_id = ?1", [thread_id])?;
            tx.commit()?;
            self.mem.lock().unwrap().remove(thread_id);
            Ok(())
        })
    }

    /// 供 Core 在线只读加速：若内存或 SQLite 投影与磁盘 file_stamp 及内存尾部签名完全一致，直接返回。
    pub(crate) fn read_for_live(
        &self,
        root: &Path,
        thread_id: &str,
        expected_tail: Option<&TailSignature>,
    ) -> Result<Option<Arc<StoredBaseline>>> {
        let path = root.join(format!("{thread_id}.json"));
        let current_stamp = match FileStamp::read(&path) {
            Ok(stamp) => stamp,
            Err(_) => return Ok(None),
        };
        if let Some(cached) = self.mem.lock().unwrap().get(thread_id)
            && cached.file_stamp == current_stamp
            && expected_tail.is_none_or(|tail| tail == &cached.tail_signature)
        {
            return Ok(Some(cached));
        }
        let row = match open_reader(root)? {
            Some(conn) => query_row(&conn, thread_id)?,
            None => None,
        };
        let Some(stored) = row else {
            return Ok(None);
        };
        if stored.file_stamp != current_stamp {
            return Ok(None);
        }
        if expected_tail.is_some_and(|tail| tail != &stored.tail_signature) {
            return Ok(None);
        }
        if let Some(head) = &stored.archive_head
            && !validate_archive_head(root, head)
        {
            return Ok(None);
        }
        let arc = Arc::new(stored);
        self.mem
            .lock()
            .unwrap()
            .insert(thread_id.to_owned(), arc.clone());
        Ok(Some(arc))
    }

    /// 可续跑后台回填单条旧会话：file_stamp 已一致时 O(1) 跳过，否则解析并以原始 stamp 补写投影。
    pub(crate) fn backfill_one(
        &self,
        root: &Path,
        thread_id: &str,
        max_history_bytes: usize,
    ) -> Result<bool> {
        self.backfill_one_with_hook(root, thread_id, max_history_bytes, || {})
    }

    fn backfill_one_with_hook(
        &self,
        root: &Path,
        thread_id: &str,
        max_history_bytes: usize,
        after_parse: impl FnOnce(),
    ) -> Result<bool> {
        ensure!(
            uuid::Uuid::parse_str(thread_id).is_ok(),
            "invalid thread ID"
        );
        let path = root.join(format!("{thread_id}.json"));
        let stamp = match FileStamp::read(&path) {
            Ok(stamp) => stamp,
            Err(_) => return Ok(false),
        };
        if max_history_bytes > 0 && stamp.len > max_history_bytes as u64 {
            return Ok(false);
        }
        let existing_match = self
            .with_writer(root, |conn| {
                let saved: Option<String> = conn
                    .query_row(
                        "SELECT file_stamp FROM baseline WHERE thread_id = ?1",
                        [thread_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                Ok(saved
                    .and_then(|json| serde_json::from_str::<FileStamp>(&json).ok())
                    .is_some_and(|saved_stamp| saved_stamp == stamp))
            })
            .unwrap_or(false);
        if existing_match {
            return Ok(false);
        }
        let raw = std::fs::read(&path)?;
        if FileStamp::read(&path).ok().as_ref() != Some(&stamp) {
            return Ok(false);
        }
        let record = Store::decode_and_normalize_readonly(&raw, None)?;
        if !(1..=STATE_VERSION).contains(&record.version) || record.thread.id != thread_id {
            return Ok(false);
        }
        after_parse();
        let slice = tail_clone_for_baseline(&record.thread);
        self.publish_slice(root, &slice, stamp)
    }

    pub(crate) fn list_thread_ids(root: &Path) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(root) else {
            return Vec::new();
        };
        let mut ids = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(text) = name.to_str() else {
                continue;
            };
            let Some(stem) = text.strip_suffix(".json") else {
                continue;
            };
            if uuid::Uuid::parse_str(stem).is_ok() {
                ids.push(stem.to_owned());
            }
        }
        ids
    }
}

fn validate_archive_head(root: &Path, head: &str) -> bool {
    if head.len() != 64 || !head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return false;
    }
    let path = root.join("history").join(head);
    path.exists() && safe_owned_file(&path).is_ok()
}

/// 供 Host 以只读 WAL 模式直接消费的派生首屏投影（不获取 Core 事实写锁）。
pub struct PersistedBaseline {
    stored: StoredBaseline,
    fresh: bool,
}

impl PersistedBaseline {
    /// 只读查询已发布的 SQLite 首屏投影。
    /// - 源文件被删除时返回 Err("PERSISTED_HISTORY_UNAVAILABLE")，绝不从缓存复活已删除会话；
    /// - 数据库缺失、损坏或干净停机后源文件发生变动（`allow_stale == false`）时返回 `Ok(None)`，由调用方回退原事实读取；
    /// - 项目处于 `starting`/`stopping` 过渡期（`allow_stale == true`）且归属核验通过时，允许返回已确认归属的上一份只读首屏。
    pub fn read_readonly(
        data_dir: &Path,
        workspace: &Path,
        thread_id: &str,
        allow_stale: bool,
    ) -> Result<Option<Self>> {
        ensure!(
            uuid::Uuid::parse_str(thread_id).is_ok(),
            "invalid thread ID"
        );
        let canonical_root = match safe_owned_dir(data_dir) {
            Ok(root) if root == data_dir => root,
            _ => return Ok(None),
        };
        let _ = canonical_root;
        let thread_path = data_dir.join(format!("{thread_id}.json"));
        let current_stamp = match FileStamp::read(&thread_path) {
            Ok(stamp) => stamp,
            Err(error) => {
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                {
                    anyhow::bail!("PERSISTED_HISTORY_UNAVAILABLE");
                }
                // 不符合基线单链接等前提的文件（例如同用户硬链接备份）优雅回退到原加锁事实读取器。
                return Ok(None);
            }
        };
        let connection = match open_reader(data_dir) {
            Ok(Some(conn)) => conn,
            Ok(None) => return Ok(None),
            Err(_) => return Ok(None),
        };
        let stored = match query_row(&connection, thread_id) {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(None),
            Err(_) => return Ok(None),
        };
        // 稳态下先判定缓存行是否已过期：过期行可能记录旧工作区，应回退原加锁读取器按当前 JSON 核验归属。
        let fresh = stored.file_stamp == current_stamp;
        if !fresh && !allow_stale {
            return Ok(None);
        }
        let workspace_matches = canonical_history_workspace(Path::new(&stored.workspace))
            .is_ok_and(|stored_ws| stored_ws == workspace);
        if !workspace_matches {
            if fresh {
                anyhow::bail!("PERSISTED_HISTORY_IDENTITY_MISMATCH");
            }
            return Ok(None);
        }
        if let Some(head) = &stored.archive_head
            && !validate_archive_head(data_dir, head)
        {
            return Ok(None);
        }
        Ok(Some(Self { stored, fresh }))
    }

    pub fn snapshot_id(&self) -> &str {
        &self.stored.content_revision
    }

    pub fn is_fresh(&self) -> bool {
        self.fresh
    }

    pub fn thread_id(&self) -> &str {
        &self.stored.thread_id
    }

    /// 核对磁盘上的线程事实与归档头是否仍与本基线完全一致；用于 Host 懒加载全文翻页前防止版本混拼。
    pub fn matches_current_source(&self, data_dir: &Path) -> Result<bool> {
        let thread_path = data_dir.join(format!("{}.json", self.stored.thread_id));
        let current_stamp = match FileStamp::read(&thread_path) {
            Ok(stamp) => stamp,
            Err(_) => return Ok(false),
        };
        if current_stamp != self.stored.file_stamp {
            return Ok(false);
        }
        if let Some(head) = &self.stored.archive_head
            && !validate_archive_head(data_dir, head)
        {
            return Ok(false);
        }
        Ok(true)
    }

    /// 现签本次订阅的 wire cursor 并核对字节上限；若超出调用方自定义上限返回 `Ok(None)` 交由慢路径重排。
    pub fn materialize_snapshot(&self, max_bytes: usize) -> crate::Result<Option<Value>> {
        let mut value = self.stored.payload.clone();
        stamp_baseline_cursors(
            &mut value,
            &self.stored.boundary,
            &self.stored.content_revision,
            &self.stored.thread_id,
            &self.stored.session_id,
        );
        if bytes(&value) > max_bytes {
            return Ok(None);
        }
        Ok(Some(value))
    }

    pub fn blob(&self, root: &Path, uri: &str) -> Result<Vec<u8>> {
        let digest = uri
            .strip_prefix("areal://blob/")
            .context("invalid blob URI")?;
        ensure!(
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "invalid blob digest"
        );
        let relative = PathBuf::from("blobs").join(digest);
        let path = root.join(&relative);
        let parent = path.parent().context("blob parent missing")?;
        ensure!(
            root.canonicalize()? == root && parent.canonicalize()? == parent,
            "blob path changed"
        );
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file()
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.mode() & 0o022 == 0
                && meta.len() <= 16 * 1024 * 1024,
            "untrusted or oversized blob"
        );
        let mut out = Vec::new();
        (&mut file)
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut out)?;
        ensure!(
            out.len() <= 16 * 1024 * 1024 && format!("{:x}", Sha256::digest(&out)) == digest,
            "blob integrity check failed"
        );
        Ok(out)
    }
}

/// 供 Core 在线观察使用：把预计算纯历史尾窗与当前实时元数据、ownership 合并，并按本次 principal 现签游标。
pub(crate) fn materialize_for_live(
    stored: &StoredBaseline,
    mut envelope: Value,
    live_metadata: &Thread,
    ownership: Value,
    identity: &str,
    max_bytes: usize,
) -> Option<Value> {
    let mut turns = stored.payload["thread"]["turns"].clone();
    let deferred_dynamic_tool_count = stored.payload["thread"]
        .get("deferredDynamicToolCount")
        .cloned();
    // 仅当调用方显式给出大于默认 128 KiB（含 RPC 外壳预留）的预算，
    // 且预计算尾窗曾裁剪 turns、延迟 dynamicTools 或因字节预算折叠普通条目时，才回退重排。
    if max_bytes > DEFAULT_LIVE_PAGE_BYTES
        && (deferred_dynamic_tool_count.is_some()
            || !stored.boundary.complete
            || stored.boundary.has_budget_deferred_item)
    {
        return None;
    }
    let stored_archive = stored.payload["thread"].get("historyArchive").cloned();
    let stored_checkpoint = stored.payload["thread"].get("contextCheckpoint").cloned();
    envelope["cwd"] = serde_json::json!(live_metadata.cwd);
    envelope["thread"] = serde_json::json!(live_metadata);
    envelope["thread"]["turns"] = turns.take();
    if live_metadata.history_archive.is_none()
        && let Some(archive) = stored_archive
        && !archive.is_null()
    {
        envelope["thread"]["historyArchive"] = archive;
    }
    if live_metadata.context_checkpoint.is_none()
        && let Some(checkpoint) = stored_checkpoint
        && !checkpoint.is_null()
    {
        envelope["thread"]["contextCheckpoint"] = checkpoint;
    }
    if let Some(count) = deferred_dynamic_tool_count
        && let Some(obj) = envelope["thread"].as_object_mut()
    {
        obj.remove("dynamicTools");
        obj.insert("deferredDynamicToolCount".into(), count);
    }
    envelope["ownership"] = ownership;
    own::stamp_baseline_cursors(
        &mut envelope,
        &stored.boundary,
        identity,
        &stored.thread_id,
        &stored.session_id,
    );
    if bytes(&envelope) > max_bytes {
        return None;
    }
    Some(envelope)
}

/// 仅克隆构建 128 KiB 尾窗所需的尾部 turns，避免每次 persist 深拷贝千轮长会话。
/// 按可见条目计数（排除 ModelContext）并显式记录切片外是否仍有更早历史，防止裁剪误标 complete=true 或跳过未读热回合。
pub(crate) fn tail_clone_for_baseline(thread: &Thread) -> BaselineSlice {
    let tail_signature = TailSignature::of(thread);
    let mut keep_turns = 0usize;
    let mut collected_visible = 0usize;
    let mut has_sealed = false;
    let visible_window = BASELINE_MAX_ITEMS + 2;
    for turn in thread.turns.iter().rev() {
        keep_turns += 1;
        for item in &turn.items {
            if !matches!(item, Item::ModelContext { .. }) {
                collected_visible += 1;
            }
            if own::sealed_item(turn, item) {
                has_sealed = true;
            }
        }
        if collected_visible >= visible_window && keep_turns >= 2 && has_sealed {
            break;
        }
    }
    let mut slim = own::thread_metadata_for_conversation(thread, true);
    let start = thread.turns.len().saturating_sub(keep_turns);
    slim.turns = thread.turns[start..].to_vec();
    let clipped_hot_turns = start > 0;
    let (precomputed_bounds, has_older_outside_slice) = if clipped_hot_turns {
        let older_visible = thread.history_archive.is_some()
            || thread.turns[..start].iter().any(|turn| {
                turn.items
                    .iter()
                    .any(|item| !matches!(item, Item::ModelContext { .. }))
            });
        (Some(own::hot_bounds(thread)), older_visible)
    } else {
        (None, false)
    };
    BaselineSlice {
        thread: slim,
        tail_signature,
        precomputed_bounds,
        clipped_hot_turns,
        has_older_outside_slice,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    fn write_fixture_thread(root: &Path, workspace: &Path, id: &str, text: &str) -> Thread {
        let record = json!({
            "version": STATE_VERSION,
            "thread": {
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "fixture",
                "modelProvider": "fixture",
                "createdAt": 1,
                "updatedAt": 2,
                "status": { "type": "idle" },
                "cwd": workspace,
                "cliVersion": "fixture",
                "source": "appServer",
                "ephemeral": false,
                "turns": [{
                    "id": "turn-1",
                    "status": "completed",
                    "items": [
                        { "type": "userMessage", "id": "u-1", "content": [{ "type": "text", "text": "hello" }] },
                        { "type": "agentMessage", "id": "a-1", "text": text }
                    ]
                }]
            }
        });
        let path = root.join(format!("{id}.json"));
        let bytes = serde_json::to_vec(&record).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        serde_json::from_value(record["thread"].clone()).unwrap()
    }

    #[test]
    fn baseline_publish_readonly_hit_and_invalidation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let thread = write_fixture_thread(&root, &workspace, &id, "initial reply");

        let store = BaselineStore::default();
        store.publish(&root, &thread).unwrap();

        let read = PersistedBaseline::read_readonly(&root, &workspace, &id, false)
            .unwrap()
            .expect("baseline must hit");
        assert!(read.is_fresh());
        let snap = read
            .materialize_snapshot(BASELINE_MAX_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(snap["thread"]["id"], id);
        assert_eq!(
            snap["thread"]["turns"][0]["items"][1]["text"],
            "initial reply"
        );
        assert_eq!(snap["history"]["complete"], true);

        // 错误 workspace 必须被拒绝
        let other_ws = root.join("other");
        std::fs::create_dir(&other_ws).unwrap();
        assert!(PersistedBaseline::read_readonly(&root, &other_ws, &id, false).is_err());

        // 源文件被修改后：allow_stale=false 返回 None 回退慢路径；allow_stale=true 可返回旧基线且标记 stale
        write_fixture_thread(
            &root,
            &workspace,
            &id,
            "updated reply with different length",
        );
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_none()
        );
        let stale = PersistedBaseline::read_readonly(&root, &workspace, &id, true)
            .unwrap()
            .expect("allow_stale should return verified previous baseline");
        assert!(!stale.is_fresh());

        // 源文件删除后绝不从 SQLite 复活
        std::fs::remove_file(root.join(format!("{id}.json"))).unwrap();
        assert!(PersistedBaseline::read_readonly(&root, &workspace, &id, true).is_err());
    }

    #[test]
    fn baseline_corrupt_db_is_quarantined_and_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let thread = write_fixture_thread(&root, &workspace, &id, "hello");

        let baseline_dir = root.join("baselines");
        std::fs::create_dir(&baseline_dir).unwrap();
        std::fs::set_permissions(&baseline_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let db = baseline_dir.join("baseline.sqlite3");
        std::fs::write(&db, b"not a valid sqlite database").unwrap();
        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o600)).unwrap();

        // Host 只读路径遇到坏库优雅返回 None
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_none()
        );

        // Core 写入路径隔离坏库并重建
        let store = BaselineStore::default();
        store.publish(&root, &thread).unwrap();
        assert!(
            std::fs::read_dir(&baseline_dir)
                .unwrap()
                .flatten()
                .any(|entry| entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("rejected-baseline-"))
        );
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn baseline_backfill_populates_missing_and_skips_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        write_fixture_thread(&root, &workspace, &id, "old session");

        let store = BaselineStore::default();
        assert!(store.backfill_one(&root, &id, 0).unwrap());
        assert!(!store.backfill_one(&root, &id, 0).unwrap());
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn baseline_late_backfill_cannot_overwrite_newer_publish() {
        use std::sync::{Arc, Barrier};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        write_fixture_thread(&root, &workspace, &id, "v1 stale body");

        let store = Arc::new(BaselineStore::default());
        let parsed_v1 = Arc::new(Barrier::new(2));
        let committed_v2 = Arc::new(Barrier::new(2));

        let backfill_store = store.clone();
        let backfill_root = root.clone();
        let backfill_id = id.clone();
        let parsed_v1_bg = parsed_v1.clone();
        let committed_v2_bg = committed_v2.clone();
        let handle = std::thread::spawn(move || {
            backfill_store.backfill_one_with_hook(&backfill_root, &backfill_id, 0, move || {
                parsed_v1_bg.wait();
                committed_v2_bg.wait();
            })
        });

        // 等待后台回填完成 V1 读取与反序列化，再落盘并发布 V2。
        parsed_v1.wait();
        let v2_thread = write_fixture_thread(&root, &workspace, &id, "v2 fresh authoritative body");
        assert!(store.publish(&root, &v2_thread).unwrap());
        committed_v2.wait();

        // 迟到的 V1 回填必须放弃写入，不能用 V2 的 stamp 覆盖成 V1 正文。
        assert!(!handle.join().unwrap().unwrap());

        let readonly = PersistedBaseline::read_readonly(&root, &workspace, &id, false)
            .unwrap()
            .expect("SQLite baseline must remain fresh for V2");
        assert!(readonly.is_fresh());
        let snap = readonly
            .materialize_snapshot(BASELINE_MAX_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(
            snap["thread"]["turns"][0]["items"][1]["text"],
            "v2 fresh authoritative body"
        );

        let live = store
            .read_for_live(&root, &id, Some(&TailSignature::of(&v2_thread)))
            .unwrap()
            .expect("in-memory baseline must remain V2");
        assert_eq!(
            live.payload["thread"]["turns"][0]["items"][1]["text"],
            "v2 fresh authoritative body"
        );
    }

    #[test]
    fn baseline_tail_slice_with_model_context_and_archive_pages_completely() {
        for with_archive in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
            let workspace = root.join("ws");
            std::fs::create_dir(&workspace).unwrap();
            let id = uuid::Uuid::new_v4().to_string();

            let make_turn = |idx: usize| -> Value {
                json!({
                    "id": format!("turn-{idx}"),
                    "status": "completed",
                    "items": [
                        { "type": "userMessage", "id": format!("u-{idx}"), "content": [{ "type": "text", "text": format!("q{idx}") }] },
                        { "type": "modelContext", "id": format!("mc-{idx}"), "value": { "kind": "note", "idx": idx } },
                        { "type": "agentMessage", "id": format!("a-{idx}"), "text": format!("a{idx}") }
                    ]
                })
            };

            let mut expected_ids = Vec::new();
            let mut archive_ref = Value::Null;
            if with_archive {
                let archived_turns: Vec<Value> = (0..12).map(make_turn).collect();
                for idx in 0..12 {
                    expected_ids.push(format!("u-{idx}"));
                    expected_ids.push(format!("a-{idx}"));
                }
                let segment = json!({
                    "version": 1,
                    "previous": null,
                    "turns": archived_turns,
                });
                let seg_bytes = serde_json::to_vec(&segment).unwrap();
                let digest = format!("{:x}", Sha256::digest(&seg_bytes));
                let history_dir = root.join("history");
                std::fs::create_dir_all(&history_dir).unwrap();
                std::fs::set_permissions(&history_dir, std::fs::Permissions::from_mode(0o700))
                    .unwrap();
                let seg_path = history_dir.join(&digest);
                std::fs::write(&seg_path, &seg_bytes).unwrap();
                std::fs::set_permissions(&seg_path, std::fs::Permissions::from_mode(0o600))
                    .unwrap();
                archive_ref = json!({
                    "head": digest,
                    "throughItemId": "a-11",
                    "completedTurns": 12,
                    "items": 36,
                    "bytes": seg_bytes.len(),
                });
            }

            // 160 个短回合（每回合含 User + ModelContext + Agent），裁剪必须按可见条目计数并保留续读游标。
            let hot_start = if with_archive { 12 } else { 0 };
            let hot_turns: Vec<Value> = (hot_start..hot_start + 160).map(make_turn).collect();
            for idx in hot_start..hot_start + 160 {
                expected_ids.push(format!("u-{idx}"));
                expected_ids.push(format!("a-{idx}"));
            }

            let record = json!({
                "version": STATE_VERSION,
                "thread": {
                    "id": id,
                    "sessionId": id,
                    "parentThreadId": null,
                    "preview": "long-short-turns",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "appServer",
                    "ephemeral": false,
                    "historyArchive": archive_ref,
                    "turns": hot_turns
                }
            });
            let path = root.join(format!("{id}.json"));
            std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            let full_thread: Thread = serde_json::from_value(record["thread"].clone()).unwrap();

            let store = BaselineStore::default();
            assert!(store.publish(&root, &full_thread).unwrap());

            let readonly = PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .expect("baseline must hit");
            let snap = readonly
                .materialize_snapshot(BASELINE_MAX_BYTES)
                .unwrap()
                .expect("baseline must fit budget");
            assert_eq!(
                snap["history"]["complete"], false,
                "with_archive={with_archive}: clipped thread must not be marked complete"
            );
            let mut next_cursor = snap["history"]["nextCursor"]
                .as_str()
                .map(str::to_owned)
                .expect("clipped thread must provide nextCursor");

            // 收集首屏可见条目 ID（正序：旧 → 新）
            let mut chunks: Vec<Vec<String>> = Vec::new();
            let mut first_ids = Vec::new();
            for turn in snap["thread"]["turns"].as_array().unwrap() {
                for item in turn["items"].as_array().unwrap() {
                    first_ids.push(item["id"].as_str().unwrap().to_owned());
                }
            }
            chunks.push(first_ids);

            // 从首屏 nextCursor 连续翻页到 complete=true
            let cached_entry = std::sync::Mutex::new(None);
            loop {
                let page = own::page(
                    &root,
                    &full_thread,
                    readonly.snapshot_id(),
                    Some(next_cursor),
                    BASELINE_MAX_BYTES,
                    None,
                    None,
                    true,
                    &cached_entry,
                )
                .unwrap();
                let page_ids: Vec<String> = page["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| entry["sourceItemId"].as_str().unwrap().to_owned())
                    .collect();
                assert!(!page_ids.is_empty());
                chunks.push(page_ids);
                if page["complete"].as_bool().unwrap() {
                    assert!(page["nextCursor"].is_null());
                    break;
                }
                next_cursor = page["nextCursor"].as_str().unwrap().to_owned();
            }

            // 拼接成从旧到新的完整列表并校验 ID、顺序与唯一性
            let mut actual_ids = Vec::new();
            for chunk in chunks.into_iter().rev() {
                actual_ids.extend(chunk);
            }
            let unique: std::collections::HashSet<&str> =
                actual_ids.iter().map(String::as_str).collect();
            assert_eq!(
                unique.len(),
                actual_ids.len(),
                "with_archive={with_archive}: duplicate items found across baseline + pages"
            );
            assert_eq!(
                actual_ids, expected_ids,
                "with_archive={with_archive}: paged history must match authoritative thread"
            );
        }
    }

    #[test]
    fn baseline_missing_header_row_is_quarantined_and_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let thread = write_fixture_thread(&root, &workspace, &id, "initial");

        // 先正常建库，再删除 header 行模拟保留了 application_id/user_version 的半损坏库
        let store = BaselineStore::default();
        assert!(store.publish(&root, &thread).unwrap());
        let db = root.join("baselines").join("baseline.sqlite3");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute("DELETE FROM header", []).unwrap();
        }
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_none()
        );

        // 新写实例打开该半损坏库时必须隔离重建，随后只读命中
        let fresh_store = BaselineStore::default();
        assert!(fresh_store.publish(&root, &thread).unwrap());
        assert!(
            std::fs::read_dir(root.join("baselines"))
                .unwrap()
                .flatten()
                .any(|entry| entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("rejected-baseline-"))
        );
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn baseline_in_progress_turn_truncation_keeps_next_cursor_with_none_before() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();

        // 进行中回合含 70 KiB 用户消息（已封存，即 upper）和 70 KiB 助手消息（未封存），
        // 外加一个更早的已完成回合：首屏只能装下未封存助手消息，next_before 为 None，但 complete 必须为 false。
        let large_user = format!("USER-70K-{}", "u".repeat(70 * 1024));
        let large_agent = format!("AGENT-70K-{}", "a".repeat(70 * 1024));
        let record = json!({
            "version": STATE_VERSION,
            "thread": {
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "in-progress-large",
                "modelProvider": "fixture",
                "createdAt": 1,
                "updatedAt": 2,
                "status": { "type": "idle" },
                "cwd": workspace,
                "cliVersion": "fixture",
                "source": "appServer",
                "ephemeral": false,
                "turns": [
                    {
                        "id": "turn-0",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-0", "content": [{ "type": "text", "text": "earlier question" }] },
                            { "type": "agentMessage", "id": "a-0", "text": "earlier answer" }
                        ]
                    },
                    {
                        "id": "turn-1",
                        "status": "inProgress",
                        "items": [
                            { "type": "userMessage", "id": "u-1", "content": [{ "type": "text", "text": large_user }] },
                            { "type": "agentMessage", "id": "a-1", "text": large_agent }
                        ]
                    }
                ]
            }
        });
        let path = root.join(format!("{id}.json"));
        std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let full_thread: Thread = serde_json::from_value(record["thread"].clone()).unwrap();

        let store = BaselineStore::default();
        assert!(store.publish(&root, &full_thread).unwrap());

        let readonly = PersistedBaseline::read_readonly(&root, &workspace, &id, false)
            .unwrap()
            .expect("baseline must hit");
        let snap = readonly
            .materialize_snapshot(BASELINE_MAX_BYTES)
            .unwrap()
            .expect("baseline must fit budget");
        assert_eq!(snap["history"]["complete"], false);
        let next_cursor = snap["history"]["nextCursor"]
            .as_str()
            .expect("in-progress truncation must emit nextCursor even when next_before is None")
            .to_owned();
        // 首屏仅保留未封存的 a-1
        assert_eq!(snap["thread"]["turns"].as_array().unwrap().len(), 1);
        assert_eq!(snap["thread"]["turns"][0]["items"][0]["id"], "a-1");

        // 使用返回的游标翻页必须读回原 70 KiB 用户消息 u-1 及更早回合 u-0 / a-0
        let cached_entry = std::sync::Mutex::new(None);
        let mut cursor = Some(next_cursor);
        let mut older_ids = Vec::new();
        while let Some(current) = cursor {
            let page = own::page(
                &root,
                &full_thread,
                readonly.snapshot_id(),
                Some(current),
                BASELINE_MAX_BYTES,
                None,
                None,
                true,
                &cached_entry,
            )
            .unwrap();
            for entry in page["data"].as_array().unwrap() {
                older_ids.push(entry["sourceItemId"].as_str().unwrap().to_owned());
            }
            if page["complete"].as_bool().unwrap() {
                cursor = None;
            } else {
                cursor = page["nextCursor"].as_str().map(str::to_owned);
            }
        }
        assert_eq!(older_ids, vec!["u-0", "a-0", "u-1"]);
    }

    #[tokio::test]
    async fn live_default_128k_request_hits_sqlite_baseline_for_multipage_thread() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();

        // 构造 6 个 ~32 KiB 回合（有下一页）
        let filler = "z".repeat(32 * 1024);
        let turns: Vec<Value> = (0..6)
            .map(|idx| {
                json!({
                    "id": format!("turn-{idx}"),
                    "status": "completed",
                    "items": [
                        { "type": "userMessage", "id": format!("u-{idx}"), "content": [{ "type": "text", "text": format!("q-{idx}") }] },
                        { "type": "agentMessage", "id": format!("a-{idx}"), "text": format!("body-{idx}-{filler}") }
                    ]
                })
            })
            .collect();
        let record = json!({
            "version": STATE_VERSION,
            "thread": {
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "multipage-live",
                "modelProvider": "fixture",
                "createdAt": 1,
                "updatedAt": 2,
                "status": { "type": "idle" },
                "cwd": workspace,
                "cliVersion": "fixture",
                "source": "appServer",
                "ephemeral": false,
                "turns": turns
            }
        });
        let path = root.join(format!("{id}.json"));
        std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let full_thread: Thread = serde_json::from_value(record["thread"].clone()).unwrap();

        // 先建 SQLite baseline，再以 SqliteLazy 懒目录模式打开 Engine 使会话保持 dormant（未水合全文）。
        BaselineStore::default()
            .publish(&root, &full_thread)
            .unwrap();
        let limits = crate::Limits {
            session_catalog: crate::SessionCatalog::SqliteLazy,
            ..Default::default()
        };
        let engine =
            crate::Engine::open(&root, Arc::new(crate::model::UnconfiguredModel), limits).unwrap();
        assert!(
            !engine.lookup_cell(&id).await.unwrap().state.is_loaded(),
            "thread should start dormant in SqliteLazy catalog mode"
        );
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);

        // 模拟默认 Host 128 KiB 实时观察扣除约 25 字节 RPC 外壳后的预算（131047 > BASELINE_MAX_BYTES）
        const HOST_DEFAULT_LIVE_BUDGET: usize = 128 * 1024 - 25;
        let (snap, _events) = engine
            .snapshot_and_subscribe_bounded(
                &id,
                "host-1",
                None,
                HOST_DEFAULT_LIVE_BUDGET,
                json!({}),
                true,
            )
            .await
            .unwrap();
        assert!(
            !engine.lookup_cell(&id).await.unwrap().state.is_loaded(),
            "default 128 KiB live request must hit sqlite_baseline without hydrating raw_cell"
        );
        assert_eq!(
            engine.store.loading_metrics()["historyMaterializations"],
            0,
            "default 128 KiB live request must not materialize full history"
        );
        assert!(bytes(&snap) <= HOST_DEFAULT_LIVE_BUDGET);
        assert_eq!(snap["history"]["complete"], false);
        let next_cursor = snap["history"]["nextCursor"]
            .as_str()
            .expect("multipage live baseline must provide nextCursor")
            .to_owned();

        // 游标继续翻页必须成功读回更早回合
        let page = engine
            .own_history("host-1", &id, Some(next_cursor), 128 * 1024)
            .await
            .unwrap();
        assert!(
            !page["data"].as_array().unwrap().is_empty(),
            "live baseline cursor must continue paging older history"
        );
        engine.shutdown().await;
    }

    #[test]
    fn baseline_hard_linked_thread_file_falls_back_instead_of_failing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let thread = write_fixture_thread(&root, &workspace, &id, "hardlinked body");
        BaselineStore::default().publish(&root, &thread).unwrap();

        // 同用户创建硬链接备份（nlink == 2）：基线探测必须返回 Ok(None) 交由原读取器决定，而非报错阻断。
        let backup = root.join("backup.json.bak");
        std::fs::hard_link(root.join(format!("{id}.json")), &backup).unwrap();
        assert!(
            PersistedBaseline::read_readonly(&root, &workspace, &id, false)
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn live_larger_budget_inlines_budget_deferred_message_while_default_128k_uses_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();

        // 单条 160 KiB 的 agentMessage：128 KiB 基线会将其折叠为 historyDeferred，但 complete 仍为 true。
        let big_body = format!("LARGE-160K-{}", "m".repeat(160 * 1024));
        let thread = write_fixture_thread(&root, &workspace, &id, &big_body);
        BaselineStore::default().publish(&root, &thread).unwrap();

        let limits = crate::Limits {
            session_catalog: crate::SessionCatalog::SqliteLazy,
            ..Default::default()
        };
        let engine =
            crate::Engine::open(&root, Arc::new(crate::model::UnconfiguredModel), limits).unwrap();

        // 默认 128 KiB 请求命中 SQLite baseline（不水合全文），返回 historyDeferred 占位项。
        let (default_snap, _ev1) = engine
            .snapshot_and_subscribe_bounded(&id, "host-1", None, 128 * 1024 - 25, json!({}), true)
            .await
            .unwrap();
        assert!(!engine.lookup_cell(&id).await.unwrap().state.is_loaded());
        assert_eq!(
            default_snap["thread"]["turns"][0]["items"][1]["type"],
            "historyDeferred"
        );
        assert_eq!(default_snap["history"]["complete"], true);

        // 显式给出 256 KiB 预算时必须回退重排并内联 160 KiB 原文。
        let (roomy_snap, _ev2) = engine
            .snapshot_and_subscribe_bounded(&id, "host-2", None, 256 * 1024, json!({}), true)
            .await
            .unwrap();
        assert_eq!(
            roomy_snap["thread"]["turns"][0]["items"][1]["type"],
            "agentMessage"
        );
        assert_eq!(
            roomy_snap["thread"]["turns"][0]["items"][1]["text"],
            big_body
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn persist_succeeds_and_skips_baseline_when_concurrent_hard_link_created_after_rename() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let workspace = root.join("ws");
        std::fs::create_dir(&workspace).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        // 先落盘 V1，随后用待测 save_encoded 写入内容不同的 V2，确保读回结果证明本次提交生效。
        let mut v2_thread = write_fixture_thread(&root, &workspace, &id, "v1 old body");
        if let Item::AgentMessage { text, .. } = &mut v2_thread.turns[0].items[1] {
            *text = "v2 newly persisted body".to_owned();
        }
        let encoded = super::super::encode(&v2_thread).unwrap();

        let store = super::super::Store::open(&root).unwrap();
        let target_path = root.join(format!("{id}.json"));
        let backup = root.join("concurrent-hardlink.bak");
        let backup_for_hook = backup.clone();
        super::super::AFTER_ATOMIC_PERSIST_HOOKS
            .lock()
            .unwrap()
            .insert(
                target_path,
                Box::new(move |path| {
                    std::fs::hard_link(path, &backup_for_hook).unwrap();
                }),
            );

        // 原子替换后、取 FileStamp 前出现并发硬链接（nlink == 2）：落盘写入必须成功并返回 None 跳过基线发布。
        let stamp = store.save_encoded(&id, encoded).await.unwrap();
        assert!(stamp.is_none());
        assert!(backup.exists());

        let loaded = store.read_thread(&id).await.unwrap();
        assert_eq!(
            serde_json::to_value(&loaded.turns[0].items[1]).unwrap()["text"],
            "v2 newly persisted body"
        );
    }

    #[test]
    fn baseline_stale_row_with_old_workspace_falls_back_to_current_json() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let ws_a = root.join("ws-a");
        let ws_b = root.join("ws-b");
        std::fs::create_dir(&ws_a).unwrap();
        std::fs::create_dir(&ws_b).unwrap();
        let id = uuid::Uuid::new_v4().to_string();

        // 先为旧工作区 A 发布 SQLite 行，随后当前 JSON 恢复为工作区 B（不同内容与 file_stamp）。
        let thread_a = write_fixture_thread(&root, &ws_a, &id, "old workspace a");
        BaselineStore::default().publish(&root, &thread_a).unwrap();
        write_fixture_thread(&root, &ws_b, &id, "restored workspace b with new length");

        // 过期 SQLite 行记录旧工作区 A，但当前 JSON 属于工作区 B：
        // 必须返回 Ok(None) 回退事实读取器，而不能直接报 PERSISTED_HISTORY_IDENTITY_MISMATCH 阻断回退。
        assert!(
            PersistedBaseline::read_readonly(&root, &ws_b, &id, false)
                .unwrap()
                .is_none()
        );
        assert!(
            PersistedBaseline::read_readonly(&root, &ws_b, &id, true)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn baseline_v1_is_invalidated_and_archived_live_fast_path_restores_checkpoint() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let ws = root.join("ws");
        std::fs::create_dir(&ws).unwrap();
        let id = uuid::Uuid::new_v4().to_string();

        let mut thread = write_fixture_thread(&root, &ws, &id, "archived fork");
        thread.context_checkpoint = Some(areal_protocol::ContextCheckpoint {
            through_item_id: "parent-a1".into(),
            summary: "big summary".into(),
            compactions: 1,
            total_duration_ms: 120,
            usage: Default::default(),
            retained_inputs: None,
            app_reference_seen: None,
            evidence: vec!["ev".into()],
            dehydrated_tool_media: Vec::new(),
        });
        let baseline_store = BaselineStore::default();
        baseline_store.publish(&root, &thread).unwrap();

        // 模拟归档后驻留线程已清空 context_checkpoint；在线首屏快路径必须从 SQLite 投影补回轻量 checkpoint。
        let stored = baseline_store
            .read_for_live(&root, &id, None)
            .unwrap()
            .expect("baseline should hit");
        let mut archived_live = thread.clone();
        archived_live.turns.clear();
        archived_live.context_checkpoint = None;
        let materialized = materialize_for_live(
            &stored,
            serde_json::json!({}),
            &archived_live,
            serde_json::json!({"kind": "ordinary"}),
            "test",
            DEFAULT_LIVE_PAGE_BYTES,
        )
        .expect("fast path should materialize");
        assert_eq!(
            materialized["thread"]["contextCheckpoint"]["compactions"],
            1
        );
        assert_eq!(
            materialized["thread"]["contextCheckpoint"]["throughItemId"],
            "parent-a1"
        );
        assert_eq!(materialized["thread"]["contextCheckpoint"]["summary"], "");

        // 模拟升级前遗留的旧版本 projection_version（v1 / v2）SQLite 头：只读首屏必须视为失效并回退重算。
        let db = root.join("baselines").join("baseline.sqlite3");
        for stale_version in [1_i64, PROJECTION_VERSION - 1] {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute(
                "UPDATE header SET projection_version = ?1 WHERE singleton = 1",
                params![stale_version],
            )
            .unwrap();
            drop(conn);
            assert!(
                PersistedBaseline::read_readonly(&root, &ws, &id, false)
                    .unwrap()
                    .is_none()
            );
        }
    }
}
