//! Task catalog and immutable content live in the Host database. The project Store lease
//! serializes publishers. A leaf without a published head is reclaimed by the next GC.
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::{
    collections::BTreeMap,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::{LazyLock, RwLock},
    time::Duration,
};

static HOSTS: LazyLock<RwLock<BTreeMap<PathBuf, PathBuf>>> = LazyLock::new(Default::default);

pub(crate) fn bind(root: &Path, home: &Path) {
    HOSTS.write().unwrap().insert(root.into(), home.into());
}

fn path(root: &Path) -> PathBuf {
    let home = HOSTS
        .read()
        .unwrap()
        .get(root)
        .cloned()
        .or_else(|| {
            if cfg!(test) {
                None
            } else {
                std::env::var_os("AREAL_HARNESS_SERVICE_HOME").map(PathBuf::from)
            }
        })
        .unwrap_or_else(|| root.into());
    home.join("host/host.db")
}

pub(crate) fn connection(root: &Path, write: bool) -> Result<Option<Connection>> {
    let mut path = path(root);
    if path.try_exists()? {
        let parent = path.parent().unwrap();
        ensure!(
            parent.symlink_metadata()?.is_dir(),
            "unsafe task database directory"
        );
        path = parent.canonicalize()?.join("host.db");
    }
    if !path.try_exists()? {
        if !write {
            return Ok(None);
        }
        // Embedded engine without a service owner (e.g. standalone tools).
        ensure!(
            path == root.join("host/host.db"),
            "Host database unavailable"
        );
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root.join("host"))?;
        ensure!(root.join("host").symlink_metadata()?.is_dir());
        drop(
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?,
        );
        path = root.join("host").canonicalize()?.join("host.db");
        let db = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA application_id=0x41524C48;
        CREATE TABLE task_ledger(project BLOB NOT NULL,digest TEXT NOT NULL,payload BLOB NOT NULL,created INTEGER DEFAULT(unixepoch()),PRIMARY KEY(project,digest)) WITHOUT ROWID;")?;
    }
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::from_secs(3))?;
    db.execute_batch("PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;PRAGMA synchronous=NORMAL")?;
    ensure!(
        db.query_row("PRAGMA application_id", [], |r| r.get::<_, i64>(0))? == 0x41524C48,
        "invalid task database"
    );
    Ok(Some(db))
}

pub(crate) fn get(root: &Path, digest: &str, limit: usize) -> Result<Option<Vec<u8>>> {
    let Some(db) = connection(root, false)? else {
        return Ok(None);
    };
    let data=db.query_row("SELECT length(payload), CASE WHEN length(payload)<=?3 THEN payload END FROM task_ledger WHERE project=?1 AND digest=?2",params![root.as_os_str().as_bytes(),digest,limit as i64],|r|r.get::<_,Option<Vec<u8>>>(1)).optional()?;
    data.map(|bytes| bytes.context("task ledger leaf exceeds read limit"))
        .transpose()
}
pub(crate) fn size(root: &Path, digest: &str) -> Result<usize> {
    let db = connection(root, false)?.context("missing task database")?;
    Ok(db.query_row(
        "SELECT length(payload) FROM task_ledger WHERE project=? AND digest=?",
        params![root.as_os_str().as_bytes(), digest],
        |r| r.get::<_, i64>(0),
    )? as usize)
}
pub(crate) fn put(root: &Path, digest: &str, bytes: &[u8]) -> Result<()> {
    let db = connection(root, true)?.unwrap();
    let n = db.execute(
        "INSERT INTO task_ledger(project,digest,payload) VALUES(?1,?2,?3)
        ON CONFLICT(project,digest) DO UPDATE SET payload=excluded.payload,created=unixepoch()
        WHERE ?2='head' OR task_ledger.payload=excluded.payload",
        params![root.as_os_str().as_bytes(), digest, bytes],
    )?;
    ensure!(n == 1, "immutable task ledger conflict");
    Ok(())
}
