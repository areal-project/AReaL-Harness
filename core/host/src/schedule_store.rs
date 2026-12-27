//! Host 持锁期间的定时控制面。
use anyhow::{Result, ensure};
use areal_engine::schedule::{Plan, Recovery};
use areal_protocol::{goals::GoalUsage, tasks::ScheduleV2};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::Mutex,
};
use uuid::Uuid;

mod runs;
pub use runs::{Attempt, Observation};
#[cfg(test)]
mod tests;

pub struct ScheduleStore {
    pub(crate) db: Connection,
    pub(crate) generation: String,
}

/// 由 Host 验权后提供，不允许从请求正文反序列化。
#[derive(Serialize)]
pub struct Scope<'a> {
    pub principal: &'a str,
    pub project: &'a str,
    pub source: &'a str,
    pub registration: &'a str,
    pub source_thread: Option<&'a str>,
}

#[derive(Serialize)]
pub enum Change<'a> {
    Create {
        title: &'a str,
        objective: &'a str,
        schedule: &'a ScheduleV2,
        thread: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<&'a Value>,
    },
    Edit {
        title: &'a str,
        objective: &'a str,
        model: Option<&'a Value>,
        schedule: Option<&'a ScheduleV2>,
    },
    Pause(bool),
    RunNow,
    Stop {
        expected_run: &'a str,
    },
    Delete,
}

impl Change<'_> {
    fn method(&self) -> &'static str {
        match self {
            Self::Create { .. } => "create",
            Self::Edit { .. } => "edit",
            Self::Pause(true) => "pause",
            Self::Pause(false) => "resume",
            Self::RunNow => "runNow",
            Self::Stop { .. } => "stop",
            Self::Delete => "delete",
        }
    }
}

pub(crate) fn commit(tx: Transaction<'_>) -> Result<()> {
    ensure!(tx.execute("UPDATE meta SET value=value+1 WHERE key='global_seq'", [])? == 1);
    tx.commit()?;
    Ok(())
}

#[derive(Debug)]
struct InvalidHeader;
impl std::fmt::Display for InvalidHeader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("invalid schedule database header")
    }
}
impl std::error::Error for InvalidHeader {}

impl ScheduleStore {
    pub(crate) fn corrupt(error: &anyhow::Error) -> bool {
        error.is::<InvalidHeader>()
            || matches!(
                error
                    .downcast_ref::<rusqlite::Error>()
                    .and_then(|e| e.sqlite_error_code()),
                Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
            )
    }
    pub(crate) fn check_headers(host_dir: &Path) -> Result<()> {
        ensure!(
            !host_dir.join("schedule-repair.pending").try_exists()?,
            "unfinished schedule repair"
        );
        // SQLite 即使只执行 PRAGMA 也可能回收旧 WAL，先排除明显损坏的文件头。
        for (name, wal) in [("schedules.db", false), ("schedules.db-wal", true)] {
            let path = host_dir.join(name);
            if path.try_exists()? && path.metadata()?.len() > 0 {
                use std::io::Read;
                let mut header = [0; 32];
                let mut raw = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(path)?;
                ensure!(raw.metadata()?.is_file(), "unsafe schedule database");
                if let Err(error) = raw.read_exact(&mut header) {
                    if error.kind() == std::io::ErrorKind::UnexpectedEof {
                        return Err(InvalidHeader.into());
                    }
                    return Err(error.into());
                }
                ensure!(
                    if wal {
                        matches!(
                            u32::from_be_bytes(header[..4].try_into()?),
                            0x377f0682 | 0x377f0683
                        )
                    } else {
                        header.starts_with(b"SQLite format 3\0")
                    },
                    InvalidHeader
                );
            }
        }
        Ok(())
    }

    // 在计划固定文件证据前检查页结构。只读打开，不创建数据库或执行迁移。
    pub(crate) fn check_before_cutover(host_dir: &Path) -> Result<()> {
        Self::check_files(host_dir)?;
        Self::check_headers(host_dir)?;
        let path = host_dir.join("schedules.db");
        if path.try_exists()? {
            let db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            db.execute_batch("PRAGMA trusted_schema=OFF;")?;
            let result: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
            ensure!(result == "ok", InvalidHeader);
        }
        Ok(())
    }

    fn check_files(host_dir: &Path) -> Result<()> {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            match host_dir
                .join(format!("schedules.db{suffix}"))
                .symlink_metadata()
            {
                Ok(meta) => ensure!(
                    meta.is_file() && meta.nlink() == 1,
                    "unsafe schedule database"
                ),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    // 旧 Host 异常退出后只读检查，不能启动调度器或创建空库来代替旧状态。
    pub(crate) fn offline_controls(host_dir: &Path) -> Result<String> {
        Self::check_files(host_dir)?;
        let db = Connection::open_with_flags(
            host_dir.join("schedules.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.execute_batch("PRAGMA trusted_schema=OFF;")?;
        let app: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!(
            app == 0x41524C53 && matches!(version, 1 | 2),
            "unsupported schedule database"
        );
        Ok(db.query_row(
            "SELECT value FROM meta WHERE key='controls'
             AND NOT EXISTS(SELECT 1 FROM active_runs)
             AND NOT EXISTS(SELECT 1 FROM project_schedule_controls
                            WHERE pending_request_id IS NOT NULL OR import_blocked != 0)",
            [],
            |r| r.get(0),
        )?)
    }

    pub fn open(host_dir: &Path, generation: String) -> Result<Self> {
        Self::open_mode(host_dir, generation, true)
    }
    pub(crate) fn open_mode(host_dir: &Path, generation: String, create: bool) -> Result<Self> {
        static INIT: Mutex<()> = Mutex::new(());
        Self::open_until(
            host_dir,
            generation,
            &INIT,
            create,
            std::time::Instant::now() + std::time::Duration::from_millis(2400),
        )
    }

    fn open_until(
        host_dir: &Path,
        generation: String,
        mutex: &Mutex<()>,
        create: bool,
        deadline: std::time::Instant,
    ) -> Result<Self> {
        let remaining = || {
            anyhow::Context::context(
                deadline.checked_duration_since(std::time::Instant::now()),
                "schedule startup budget exhausted",
            )
        };
        let wait = || -> Result<()> {
            std::thread::sleep(remaining()?.min(std::time::Duration::from_millis(10)));
            Ok(())
        };
        // 跨进程由 Host 锁互斥。首次切换 WAL 发生在 BEGIN IMMEDIATE 前，
        // 并发升级读锁时 SQLite 可直接返回 BUSY，因此同一 Host 内串行打开直至建表提交。
        let _init = loop {
            match mutex.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => wait()?,
            }
        };
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(host_dir)?;
        ensure!(host_dir.symlink_metadata()?.is_dir());
        fs::set_permissions(host_dir, fs::Permissions::from_mode(0o700))?;
        let path = host_dir.canonicalize()?.join("schedules.db");
        Self::check_files(host_dir)?;
        // 首次切 WAL 会升级 SQLite 锁，不能让两个新连接同时升级。独立文件避免干扰数据库自身的锁。
        let init = areal_local_service::storage::open_private(
            &host_dir.join("schedules.init.lock"),
            true,
        )?;
        loop {
            match fs2::FileExt::try_lock_exclusive(&init) {
                Ok(()) => break,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => wait()?,
                Err(e) => return Err(e.into()),
            }
        }
        areal_local_service::storage::check_lock_identity(
            &init,
            &host_dir.join("schedules.init.lock"),
        )?;
        remaining()?;
        Self::check_headers(host_dir)?;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600)
            .open(&path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        drop(file);
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.busy_timeout(remaining()?)?;
        db.execute_batch(
            "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",
        )?;
        db.busy_timeout(remaining()?)?;
        ensure!(db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))? == "wal");
        db.busy_timeout(remaining()?)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let app: i64 = tx.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if create && app == 0 && version == 0 {
            ensure!(
                tx.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r
                    .get::<_, i64>(0))?
                    == 0,
                "foreign database"
            );
            tx.execute_batch(include_str!("schedule_store/schema.sql"))?;
            tx.execute_batch("PRAGMA application_id=0x41524C53; PRAGMA user_version=1;")?;
        } else {
            ensure!(
                app == 0x41524C53 && matches!(version, 1 | 2),
                "unsupported schedule database"
            );
        }
        tx.busy_timeout(remaining()?)?;
        tx.commit()?;
        remaining()?;
        drop(init);
        Ok(Self { db, generation })
    }

    pub fn demand(&self) -> Result<(i64, bool)> {
        Ok(self.db.query_row(
            "SELECT CAST(value AS INTEGER),
        EXISTS(SELECT 1 FROM eligible_tasks WHERE paused=0 AND next_run_at_s IS NOT NULL)
        OR EXISTS(SELECT 1 FROM active_runs)
        OR EXISTS(SELECT 1 FROM project_schedule_controls WHERE pending_request_id IS NOT NULL)
        FROM meta WHERE key='global_seq'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn write(
        &mut self,
        scope: &Scope<'_>,
        task: &str,
        request: &str,
        expected: i64,
        change: Change<'_>,
        now_ms: i64,
    ) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revision=tx.query_row("SELECT revision,owner_principal=?2 AND logical_project_id IS nullif(?3,'') AND source_id=?4
          AND execution_registration_id=?5 AND source_thread_id IS ?6,delete_requested_at_ms IS NOT NULL
          FROM scheduled_tasks WHERE task_id=?1",params![task,scope.principal,scope.project,scope.source,scope.registration,scope.source_thread],
          |r|Ok((r.get::<_,i64>(0)?,r.get::<_,bool>(1)?,r.get::<_,bool>(2)?))).optional()?;
        ensure!(
            revision.map_or(
                matches!(change, Change::Create { .. }),
                |(_, allowed, _)| allowed
            ),
            "unauthorized"
        );
        let method = change.method();
        let digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(scope, task, expected, &change))?)
        );
        if let Some((old,result))=tx.query_row("SELECT params_digest,result_json FROM schedule_write_receipts WHERE principal=? AND method=? AND request_id=?",
            [scope.principal,method,request],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? {
            ensure!(old==digest,"COMMAND_CONFLICT");
            return Ok(serde_json::from_str(&result)?)
        }
        let now = now_ms.div_euclid(1000);
        let result = if revision.map_or(0, |r| r.0) != expected
            || revision.is_some_and(|r| r.2)
            || (revision.is_some() && matches!(change, Change::Create { .. }))
        {
            json!({"error":"revisionConflict"})
        } else {
            let mut result = json!({"revision":expected+1});
            match change {
                Change::Create {
                    title, objective, ..
                }
                | Change::Edit {
                    title, objective, ..
                } if title.trim().is_empty() || objective.trim().is_empty() => {
                    result = json!({"error":"invalidTask"});
                }
                Change::Create {
                    title,
                    objective,
                    schedule,
                    thread,
                    model,
                } => {
                    ensure!(
                        !scope.project.is_empty() || thread.is_none(),
                        "global thread binding forbidden"
                    );
                    let next = Plan::versioned(schedule)?.next(now, &mut vec![])?;
                    if !scope.project.is_empty() {
                        tx.execute("INSERT INTO project_schedule_controls(project_id,updated_at_ms) VALUES(?,?) ON CONFLICT(project_id) DO NOTHING",params![scope.project,now_ms])?;
                    }
                    tx.execute("INSERT INTO scheduled_tasks(task_id,owner_principal,source_id,scope_kind,logical_project_id,execution_registration_id,source_thread_id,
                    title,objective,schedule_json,next_run_at_s,created_at_ms,updated_at_ms,delivery_mode,bound_thread_id,model_json)
                    VALUES(?,?,?,?,nullif(?,''),?,?,?,?,?,?,?,?,?,?,?)",params![task,scope.principal,scope.source,if scope.project.is_empty(){"global_internal"}else{"project"},scope.project,scope.registration,scope.source_thread,
                    title,objective,serde_json::to_string(schedule)?,next,now_ms,now_ms,if thread.is_some(){"thread"}else{"new_thread"},thread,model.map(Value::to_string)])?;
                    tx.execute(
                        "INSERT INTO task_usage_totals(task_id,updated_at_ms) VALUES(?,?)",
                        params![task, now_ms],
                    )?;
                }
                Change::Edit {
                    title,
                    objective,
                    model,
                    schedule,
                } => {
                    if let Some(schedule) = schedule {
                        let watermark=tx.query_row("SELECT last_decided_through_s FROM schedule_watermarks WHERE task_id=?",[task],|r|r.get(0)).optional()?.flatten();
                        let next = Plan::versioned(schedule)?.reschedule(now, watermark)?;
                        tx.execute("UPDATE scheduled_tasks SET schedule_json=?,next_run_at_s=? WHERE task_id=?",params![serde_json::to_string(schedule)?,next,task])?;
                    }
                    tx.execute("UPDATE scheduled_tasks SET title=?,objective=?,model_json=coalesce(?,model_json) WHERE task_id=?",params![title,objective,model.map(Value::to_string),task])?;
                }
                Change::Pause(paused) => {
                    tx.execute(
                        "UPDATE scheduled_tasks SET paused=? WHERE task_id=?",
                        params![paused, task],
                    )?;
                }
                Change::RunNow => {
                    result = if runs::active(&tx, task)?.is_some() {
                        json!({"error":"activeRunExists"})
                    } else if tx.query_row(
                        "SELECT remaining_budget<=0 FROM task_budgets WHERE task_id=?",
                        [task],
                        |r| r.get::<_, bool>(0),
                    )? {
                        json!({"error":"budgetExhausted"})
                    } else if !runs::eligible(&tx, task)? {
                        json!({"error":"blocked"})
                    } else {
                        json!({"revision":expected+1,"runId":runs::insert(&tx,task,&self.generation,now_ms,None,"pending")?})
                    };
                }
                Change::Stop { expected_run } => {
                    if !runs::cancel(&tx, task, expected_run, request, now_ms)? {
                        result = json!({"error":"runConflict"});
                    }
                }
                Change::Delete => {
                    if let Some((id, _)) = runs::active(&tx, task)? {
                        runs::cancel(&tx, task, &id, request, now_ms)?;
                    }
                    tx.execute(
                        "UPDATE scheduled_tasks SET delete_requested_at_ms=? WHERE task_id=?",
                        params![now_ms, task],
                    )?;
                    runs::finish_delete(&tx, task, now_ms)?;
                }
            }
            if revision.is_some() && result.get("error").is_none() {
                tx.execute("UPDATE scheduled_tasks SET revision=revision+1,updated_at_ms=? WHERE task_id=?",params![now_ms,task])?;
            }
            result
        };
        tx.execute(
            "INSERT INTO schedule_write_receipts VALUES(?,?,?,?,?,?,?,?)",
            params![
                scope.principal,
                method,
                request,
                digest,
                task,
                if result.get("error").is_some() {
                    "rejected"
                } else {
                    "completed"
                },
                result.to_string(),
                now_ms
            ],
        )?;
        commit(tx)?;
        Ok(result)
    }
}
