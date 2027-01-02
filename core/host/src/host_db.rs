//! Host owns publication. Readers only see the completed database after rename.
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::{
    fs::{self, File},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
mod import;
pub mod offline;

const READ: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_NOFOLLOW);

fn connect(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;",
    )?;
    Ok(db)
}

fn verify_files(path: &Path, activating: bool) -> Result<()> {
    for file in family(path) {
        match file.symlink_metadata() {
            Ok(m) => {
                ensure!(
                    m.is_file() && m.nlink() == 1 && m.uid() == unsafe { libc::geteuid() },
                    "unsafe Host database"
                );
                if activating && m.mode() & 0o7777 != 0o600 {
                    let handle = File::options()
                        .read(true)
                        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                        .open(&file)?;
                    let current = handle.metadata()?;
                    ensure!(
                        current.ino() == m.ino() && current.dev() == m.dev(),
                        "Host database changed"
                    );
                    handle.set_permissions(fs::Permissions::from_mode(0o600))?;
                } else {
                    ensure!(m.mode() & 0o7177 == 0, "unsafe Host database permissions");
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
pub(crate) fn open(dir: &Path) -> Result<Connection> {
    let path = dir.join("host.db");
    verify_files(&path, false)?;
    #[cfg(test)]
    if !path.try_exists()? {
        static INIT: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = INIT.lock().unwrap();
        if !path.try_exists()? {
            storage::private_dir(dir)?;
            stage(&dir.canonicalize()?, None, None)?;
        }
    }
    storage::check_private_dir(dir)?;
    let path = dir.canonicalize()?.join("host.db");
    let db = if dir.metadata()?.mode() & 0o200 == 0 {
        // Sealed homes cannot create WAL sidecars. Only read a complete checkpoint.
        for suffix in ["db-wal", "db-journal"] {
            ensure!(
                !path.with_extension(suffix).try_exists()?,
                "uncheckpointed sealed Host"
            );
        }
        let mut uri =
            url::Url::from_file_path(&path).map_err(|_| anyhow::anyhow!("invalid Host path"))?;
        uri.set_query(Some("immutable=1"));
        let db = Connection::open_with_flags(uri.as_str(), READ | OpenFlags::SQLITE_OPEN_URI)?;
        db.execute_batch("PRAGMA trusted_schema=OFF")?;
        db
    } else {
        connect(&path)?
    };
    ensure!(completed(&db)?, "incomplete host.db");
    Ok(db)
}
pub(crate) fn domain(dir: &Path, name: &str) -> Result<Connection> {
    let db = open(dir)?;
    let failed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM degraded WHERE domain=?)",
        [name],
        |r| r.get(0),
    )?;
    ensure!(!failed, "{name} Degraded");
    Ok(db)
}
fn completed(db: &Connection) -> Result<bool> {
    let app: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    ensure!(app == 0x41524C48 || app == 0, "foreign host.db");
    if db
        .query_row(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cutover_state'",
            [],
            |_| Ok(()),
        )
        .optional()?
        .is_none()
    {
        return Ok(false);
    }
    Ok(app == 0x41524C48
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM cutover_state WHERE completed=1)",
            [],
            |r| r.get(0),
        )?)
}
fn family(path: &Path) -> [PathBuf; 4] {
    ["", "-wal", "-shm", "-journal"].map(|suffix| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        name.into()
    })
}
fn backup(dir: &Path, prefix: &str) -> Result<PathBuf> {
    let path = dir.join("backups").join(format!(
        "{prefix}-{}-{}",
        chrono::Utc::now().timestamp_millis(),
        uuid::Uuid::new_v4()
    ));
    storage::private_dir(&dir.join("backups"))?;
    storage::private_dir(&path)?;
    Ok(path)
}

pub(crate) fn activate(home: &Path, lock: &File) -> Result<bool> {
    storage::check_lock_identity(lock, &home.join("host.lock"))?;
    fs2::FileExt::try_lock_exclusive(lock)?;
    let dir = home.join("host");
    storage::private_dir(&dir)?;
    let dir = dir.canonicalize()?;
    let path = dir.join("host.db");
    verify_files(&path, true)?;
    let mut recovered = false;
    let mut recovery_backup = None;
    if path.try_exists()? {
        let probe = (|| {
            let db = Connection::open_with_flags(&path, READ)?;
            db.busy_timeout(Duration::from_secs(3))?;
            db.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()))?;
            completed(&db)
        })();
        match probe {
            Ok(true) => {
                let db = connect(&path)?;
                db.execute_batch(include_str!("host_db/worktrees.sql"))?;
                db.execute_batch(include_str!("host_db/credentials.sql"))?;
                // A damaged schedule schema must reach the domain checks without
                // aborting Host startup. Upgrade intact legacy tables under host.lock.
                if db
                    .prepare(
                        "SELECT m.key,m.value,t.task_id,r.run_id FROM meta m,
                         scheduled_tasks t,scheduled_task_runs r LIMIT 0",
                    )
                    .is_ok()
                {
                    migrate_schedules_v2(&db)?;
                }
                return Ok(false);
            }
            Ok(false) => (),
            Err(e)
                if matches!(
                    e.downcast_ref::<rusqlite::Error>()
                        .and_then(rusqlite::Error::sqlite_error_code),
                    Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
                ) =>
            {
                recovered = true
            }
            Err(e) => return Err(e),
        }
        let dst = backup(&dir, if recovered { "corrupt" } else { "incomplete" })?;
        if recovered {
            recovery_backup = Some(dst.clone());
        }
        for file in family(&path) {
            if file.try_exists()? {
                // Keep the corrupt predecessor in place until publication. If killed while
                // staging, restart still sees corruption and never reimports stale legacy jobs.
                fs::copy(&file, dst.join(file.file_name().unwrap()))?;
            }
        }
    }
    // A corrupt predecessor must never reactivate jobs from an older cold snapshot.
    if let Some(backup) = recovery_backup {
        areal_local_service::inventory::replace_corrupt_host_db(home, lock, |stop| {
            stage(&dir, None, Some((&backup, stop)))
        })?;
    } else {
        let source = import::snapshot(&dir)?;
        stage(&dir, source.as_deref(), None)?;
    }
    Ok(recovered)
}

// Only called by the lock owner, after importing the fixed-width legacy tables.
fn migrate_schedules_v2(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    migrate_schedule_tables(&tx)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn migrate_schedule_tables(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let version: Option<String> = tx
        .query_row(
            "SELECT value FROM meta WHERE key='schedules_feature_version'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if version.as_deref().unwrap_or("0").parse::<u32>()? < 2 {
        tx.execute_batch(include_str!("schedule_store/v2.sql"))?;
        tx.execute(
            "INSERT OR REPLACE INTO meta VALUES('schedules_feature_version','2')",
            [],
        )?;
    }
    Ok(())
}

fn stage(dir: &Path, source: Option<&Path>, recovery: Option<(&Path, Option<&str>)>) -> Result<()> {
    let path = dir.join("host.db.tmp");
    for file in family(&path) {
        if file.try_exists()? {
            fs::remove_file(file)?;
        }
    }
    drop(storage::open_private(&path, true)?);
    {
        let db = connect(&path)?;
        db.execute_batch("PRAGMA journal_mode=WAL;")?;
        db.execute_batch(include_str!("host_db/schema.sql"))?;
        db.execute_batch(include_str!("schedule_store/schema.sql"))?;
        db.execute_batch(include_str!("swarm/schema.sql"))?;
        db.execute_batch(include_str!("host_db/domains.sql"))?;
        db.execute_batch(include_str!("host_db/worktrees.sql"))?;
        db.execute_batch(include_str!("host_db/credentials.sql"))?;
        if let Some(src) = source {
            import::load(&db, src)?;
        }
        db.execute_batch("CREATE TABLE IF NOT EXISTS nsh_browser(key TEXT PRIMARY KEY,payload BLOB NOT NULL) STRICT")?;
        migrate_schedules_v2(&db)?;
        if let Some((backup, stop)) = recovery {
            let now = chrono::Utc::now();
            if let Some(id) = stop {
                // Restore only the verified stop latch, without a replayable digest or clean-exit proof.
                let op = serde_json::json!({"digest":"recovered-stop","receipt":{
                    "method":"host.stop","requestId":id,"state":"completed","strategy":"ifIdle","projects":[]
                }});
                let name = format!("{}.json", storage::digest(id.as_bytes()));
                crate::records::store(
                    &db,
                    "operations",
                    &name,
                    &serde_json::to_vec(&op)?,
                    now.timestamp_nanos_opt().unwrap_or_default(),
                )?;
            }
            // No job is eligible until the user explicitly creates a new one. The recovery
            // notice also prevents re-importing stale schedules from project catalogues.
            let metadata =
                serde_json::json!({"backupPath":backup,"recoveredAt":now.timestamp_millis()});
            db.execute(
                "INSERT INTO meta VALUES('schedulesRecovery',?)",
                [metadata.to_string()],
            )?;
        }
        db.execute(
            "INSERT INTO cutover_state VALUES(1,?)",
            [recovery.is_some()],
        )?;
        ensure!(
            db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r
                .get::<_, i64>(0))?
                == 0,
            "busy checkpoint"
        );
    }
    ensure!(!path.with_extension("tmp-wal").try_exists()?);
    ensure!(
        completed(&Connection::open_with_flags(&path, READ)?)?,
        "staged host.db incomplete"
    );
    for side in family(&path).iter().skip(1) {
        if side.try_exists()? {
            fs::remove_file(side)?;
        }
    }
    File::open(&path)?.sync_all()?;
    for side in family(&dir.join("host.db")).iter().skip(1) {
        if side.try_exists()? {
            fs::remove_file(side)?;
        }
    }
    fs::rename(&path, dir.join("host.db"))?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

// Only the schema catalog itself determines whether the entire database is unrecoverable.
// A missing table or malformed domain payload must never trigger a database replacement.
pub(crate) fn check_domains(dir: &Path) -> Result<Vec<String>> {
    let db = open(dir)?;
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM degraded WHERE reason='invalid domain data'",
        [],
    )?;
    for (domain, probe) in [
        (
            "schedules",
            "SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE NOT json_valid(schedule_json) OR paused NOT IN(0,1) OR (model_json IS NOT NULL AND NOT json_valid(model_json))) OR EXISTS(SELECT 1 FROM scheduled_task_runs WHERE NOT json_valid(frozen_params_json))",
        ),
        (
            "swarm",
            // Swarm writes the plan as bounded plain text, including the empty plan.
            "SELECT EXISTS(SELECT 1 FROM swarms WHERE typeof(plan_json)!='text' OR length(CAST(plan_json AS BLOB))>32768) OR EXISTS(SELECT 1 FROM swarm_waits WHERE NOT json_valid(targets_json))
                OR EXISTS(SELECT 1 FROM swarm_members WHERE NOT json_valid(capabilities_json)
                    OR (worktree_ref_json IS NOT NULL AND NOT json_valid(worktree_ref_json))
                    OR (desired_model_json IS NOT NULL AND NOT json_valid(desired_model_json))
                    OR (effective_model_json IS NOT NULL AND NOT json_valid(effective_model_json))
                    OR (context_usage_json IS NOT NULL AND NOT json_valid(context_usage_json)))
                OR EXISTS(SELECT 1 FROM swarm_messages WHERE NOT json_valid(mentions_json) OR NOT json_valid(attachments_json))",
        ),
        (
            "bookmarks",
            "SELECT EXISTS(SELECT 1 FROM domain_bookmarks WHERE revision<1 OR revision>4294967295 OR (line_number IS NOT NULL AND line_number<1)) OR EXISTS(SELECT 1 FROM domain_bookmark_revisions WHERE revision<1)",
        ),
    ] {
        if !matches!(tx.query_row(probe, [], |r| r.get::<_, bool>(0)), Ok(false)) {
            tx.execute(
                "INSERT OR IGNORE INTO degraded VALUES(?,'invalid domain data')",
                [domain],
            )?;
        }
    }
    let failed = tx
        .prepare("SELECT domain FROM degraded WHERE domain!='schedules' ORDER BY domain")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    tx.commit()?;
    Ok(failed)
}

#[cfg(test)]
mod tests;
