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

pub(crate) fn project(root: &Path) -> PathBuf {
    root.canonicalize().unwrap_or_else(|_| root.into())
}

pub(crate) fn bind(root: &Path, home: &Path) {
    HOSTS.write().unwrap().insert(project(root), home.into());
}

fn unbound_path(
    root: &Path,
    service: Option<PathBuf>,
    harness: Option<PathBuf>,
    user: Option<PathBuf>,
) -> Result<PathBuf> {
    if let Some(home) = service.filter(|p| !p.as_os_str().is_empty()) {
        ensure!(
            home.is_absolute(),
            "AREAL_HARNESS_SERVICE_HOME must be absolute"
        );
        return Ok(home.join("host/host.db"));
    }
    if let Some(home) = harness
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| user.map(|p| p.join(".areal")))
    {
        let path = home.join("host/host.db");
        if path.try_exists()? {
            return Ok(path);
        }
    }
    Ok(root.join("host/host.db"))
}

fn path(root: &Path) -> Result<PathBuf> {
    if let Some(home) = HOSTS.read().unwrap().get(&project(root)) {
        return Ok(home.join("host/host.db"));
    }
    if cfg!(test) {
        return Ok(root.join("host/host.db"));
    }
    unbound_path(
        root,
        std::env::var_os("AREAL_HARNESS_SERVICE_HOME").map(Into::into),
        std::env::var_os("AREAL_HARNESS_HOME").map(Into::into),
        std::env::home_dir(),
    )
}

pub(crate) fn connection(root: &Path, write: bool) -> Result<Option<Connection>> {
    let mut path = path(root)?;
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
    let data=db.query_row("SELECT length(payload), CASE WHEN length(payload)<=?3 THEN payload END FROM task_ledger WHERE project=?1 AND digest=?2",params![project(root).as_os_str().as_bytes(),digest,limit as i64],|r|r.get::<_,Option<Vec<u8>>>(1)).optional()?;
    data.map(|bytes| bytes.context("task ledger leaf exceeds read limit"))
        .transpose()
}
pub(crate) fn size(root: &Path, digest: &str) -> Result<usize> {
    let db = connection(root, false)?.context("missing task database")?;
    Ok(db.query_row(
        "SELECT length(payload) FROM task_ledger WHERE project=? AND digest=?",
        params![project(root).as_os_str().as_bytes(), digest],
        |r| r.get::<_, i64>(0),
    )? as usize)
}
pub(crate) fn put(root: &Path, digest: &str, bytes: &[u8]) -> Result<()> {
    let db = connection(root, true)?.unwrap();
    let n = db.execute(
        "INSERT INTO task_ledger(project,digest,payload) VALUES(?1,?2,?3)
        ON CONFLICT(project,digest) DO UPDATE SET payload=excluded.payload,created=unixepoch()
        WHERE ?2='head' OR task_ledger.payload=excluded.payload",
        params![project(root).as_os_str().as_bytes(), digest, bytes],
    )?;
    ensure!(n == 1, "immutable task ledger conflict");
    Ok(())
}

#[test]
fn unset_service_home_and_symlinked_project_share_the_host_ledger() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let user = tmp.path().canonicalize()?;
    let root = user.join("project");
    std::fs::create_dir(&root)?;
    let alias = user.join("alias");
    std::os::unix::fs::symlink(&root, &alias)?;
    let home = user.join(".areal");
    assert_eq!(
        unbound_path(&root, None, None, Some(user.clone()))?,
        root.join("host/host.db")
    );
    connection(&home, true)?;
    let host_db = home.join("host/host.db");
    assert_eq!(unbound_path(&root, None, None, Some(user))?, host_db);
    assert_eq!(
        unbound_path(&root, None, Some(home.clone()), None)?,
        host_db
    );
    bind(&alias, &home);
    put(&alias, "head", b"one")?;
    assert_eq!(size(&root, "head")?, 3);
    put(&root, "head", b"two")?;
    assert_eq!(get(&alias, "head", 3)?.unwrap(), b"two");
    assert!(!root.join("host/host.db").exists());
    Ok(())
}
