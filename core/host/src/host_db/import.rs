use super::*;
use crate::ProjectRegistration;
use std::os::unix::ffi::OsStrExt;

fn copy_file(src: &Path, dst: &Path) -> Result<()> {
    let m = src.symlink_metadata()?;
    ensure!(
        m.is_file() && m.nlink() == 1 && m.uid() == unsafe { libc::geteuid() },
        "unsafe legacy file"
    );
    storage::private_dir(dst.parent().unwrap())?;
    fs::copy(src, dst)?;
    Ok(())
}
const RECORDS: [&str; 4] = [
    "projects",
    "operations",
    "journals/records",
    "journals/operations",
];

pub(super) fn snapshot(dir: &Path) -> Result<Option<PathBuf>> {
    let mut files = Vec::new();
    for name in ["schedules.db", "domains.db", "swarm.db"] {
        for file in family(&dir.join(name)) {
            if file.try_exists()? {
                files.push(file);
            }
        }
    }
    if dir.join("scheduling.json").try_exists()? {
        files.push(dir.join("scheduling.json"));
    }
    let mut roots = std::collections::BTreeSet::new();
    for kind in RECORDS {
        let folder = dir.join(kind);
        if !folder.try_exists()? {
            continue;
        }
        storage::check_private_dir(&folder)?;
        for file in storage::json_records(&folder, false)? {
            // Legacy scans isolate unsafe entries. Never open a FIFO or follow a link.
            let metadata = file.symlink_metadata()?;
            if !metadata.is_file()
                || metadata.nlink() != 1
                || metadata.uid() != unsafe { libc::geteuid() }
            {
                continue;
            }
            if kind == "projects"
                && let Ok(reg) = storage::read::<ProjectRegistration>(&file)
            {
                roots.insert(reg.data_dir);
            }
            files.push(file);
        }
    }
    if dir.join("imports").try_exists()? || dir.join("cutover-v2.json").try_exists()? {
        let owner = crate::workbench_owner::WorkbenchOwner::reader(dir.parent().unwrap());
        for r in owner.published()? {
            roots.insert(r.data_dir);
        }
    }
    if files.is_empty() && roots.is_empty() {
        return Ok(None);
    }
    let dst = backup(dir, "pre-host-db")?;
    for file in files {
        copy_file(&file, &dst.join(file.strip_prefix(dir)?))?;
    }
    for root in roots {
        let desktop = root.join("desktop");
        let head = desktop.join("task-mode.json");
        if !head.try_exists()? {
            continue;
        }
        ensure!(
            root.is_absolute()
                && root.canonicalize()? == root
                && desktop.symlink_metadata()?.is_dir(),
            "invalid task data directory"
        );
        let project = dst
            .join("tasks")
            .join(storage::digest(root.as_os_str().as_bytes()));
        copy_file(&head, &project.join("head"))?;
        storage::write(&project.join("project.json"), &root)?;
        let leaves = desktop.join("task-ledger");
        if leaves.try_exists()? {
            ensure!(leaves.symlink_metadata()?.is_dir());
            for entry in fs::read_dir(leaves)? {
                let file = entry?;
                if file.file_name().as_bytes().len() == 64
                    && file
                        .file_name()
                        .as_bytes()
                        .iter()
                        .all(u8::is_ascii_hexdigit)
                {
                    copy_file(&file.path(), &project.join(file.file_name()))?;
                }
            }
        }
    }
    Ok(Some(dst))
}

pub(super) fn load(db: &Connection, src: &Path) -> Result<()> {
    for (domain, tables) in [
        ("schedules", include_str!("../schedule_store/schema.sql")),
        ("domains", include_str!("domains.sql")),
    ] {
        let file = src.join(format!("{domain}.db"));
        if !file.try_exists()? {
            continue;
        }
        // ATTACH can recover or checkpoint a WAL. Keep the cold snapshot byte-for-byte
        // intact and allow SQLite to recover only a disposable copy.
        let work = tempfile::tempdir_in(src.parent().unwrap())?;
        for member in family(&file) {
            if member.try_exists()? {
                fs::copy(&member, work.path().join(member.file_name().unwrap()))?;
            }
        }
        let working_copy = work.path().join(file.file_name().unwrap());
        let result = load_sqlite(db, &working_copy, domain, tables);
        if let Err(error) = result {
            if matches!(
                error
                    .downcast_ref::<rusqlite::Error>()
                    .and_then(|e| e.sqlite_error_code()),
                Some(
                    rusqlite::ErrorCode::DiskFull
                        | rusqlite::ErrorCode::SystemIoFailure
                        | rusqlite::ErrorCode::DatabaseBusy
                )
            ) {
                return Err(error);
            }
            db.execute(
                "INSERT INTO degraded VALUES(?, 'legacy import failed')",
                [domain],
            )?;
        }
    }
    let tx = db.unchecked_transaction()?;
    if src.join("scheduling.json").try_exists()? {
        tx.execute(
            "INSERT OR IGNORE INTO meta VALUES('controls',?)",
            [fs::read_to_string(src.join("scheduling.json"))?],
        )?;
    }
    for kind in RECORDS {
        let folder = src.join(kind);
        if !folder.try_exists()? {
            continue;
        }
        for file in storage::json_records(&folder, false)? {
            let name = file
                .file_name()
                .unwrap()
                .to_str()
                .context("invalid legacy filename")?;
            let bytes = fs::read(&file)?;
            let modified = file.metadata()?.mtime() * 1_000_000_000 + file.metadata()?.mtime_nsec();
            crate::records::store(&tx, kind, name, &bytes, modified)?;
        }
    }
    let tasks = src.join("tasks");
    if tasks.try_exists()? {
        for dir in fs::read_dir(tasks)? {
            let path = dir?.path();
            let root: PathBuf = storage::read(&path.join("project.json"))?;
            for file in fs::read_dir(path)? {
                let entry = file?;
                if entry.file_name() == "project.json" {
                    continue;
                }
                tx.execute(
                    "INSERT INTO task_ledger(project,digest,payload) VALUES(?,?,?)",
                    params![
                        root.as_os_str().as_bytes(),
                        entry.file_name().to_str(),
                        fs::read(entry.path())?
                    ],
                )?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

fn load_sqlite(db: &Connection, path: &Path, domain: &str, schema: &str) -> Result<()> {
    // Read only known columns/tables. Never run DDL supplied by the legacy database.
    db.execute(
        "ATTACH DATABASE ? AS legacy",
        [path.to_str().context("invalid backup path")?],
    )?;
    let result = (|| -> Result<()> {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
        if domain == "schedules" {
            let version: i64 = tx.query_row("PRAGMA legacy.user_version", [], |r| r.get(0))?;
            ensure!(
                matches!(version, 1 | 2)
                    && tx.query_row("PRAGMA legacy.application_id", [], |r| r.get::<_, i64>(0))?
                        == 0x41524C53
            );
            tx.execute("DELETE FROM meta", [])?;
        }
        for table in schema
            .lines()
            .filter_map(|line| line.strip_prefix("CREATE TABLE "))
            .filter_map(|line| line.split_whitespace().next())
        {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM legacy.sqlite_schema WHERE type='table' AND name=?)",
                [table],
                |r| r.get(0),
            )?;
            if !exists && domain == "domains" {
                continue;
            }
            ensure!(exists, "missing schedule table");
            tx.execute(
                &format!("INSERT INTO main.{table} SELECT * FROM legacy.{table}"),
                [],
            )?;
        }
        if domain=="domains" && tx.query_row("SELECT EXISTS(SELECT 1 FROM legacy.sqlite_schema WHERE type='table' AND name='nsh_browser')",[],|r|r.get::<_,bool>(0))? {
            // Historical metadata only. Live browser view and capture grants are connection scoped.
            tx.execute_batch("CREATE TABLE main.nsh_browser AS SELECT * FROM legacy.nsh_browser")?;
        }
        tx.commit()?;
        Ok(())
    })();
    db.execute_batch("DETACH DATABASE legacy")?;
    result
}
