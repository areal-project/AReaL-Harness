//! 离线诊断不连接 SQLite，避免恢复 WAL 时改写原件。
use super::*;
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    time::Instant,
};

const DB: &[&str] = &["host.db", "host.db-wal", "host.db-shm", "host.db-journal"];
fn files(scope: &str) -> Result<&'static [&'static str]> {
    match scope {
        "db" => Ok(DB),
        "browser-grants" => Ok(&["browser-grants.json"]),
        "endpoint" => Ok(&["endpoint.json"]),
        _ => anyhow::bail!("unsupported repair scope"),
    }
}

fn snapshot(
    dir: &Path,
    scope: &str,
    backup: Option<&Path>,
    deadline: Option<Instant>,
) -> Result<Option<String>> {
    let mut hash = Sha256::new();
    let mut any = false;
    let mut buf = vec![0; 64 * 1024];
    for &name in files(scope)? {
        let path = dir.join(name);
        let mut source = match storage::open_private(&path, false) {
            Ok(f) => f,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        };
        storage::check_lock_identity(&source, &path)?;
        let len = source.metadata()?.len();
        any = true;
        hash.update(name.as_bytes());
        hash.update(len.to_be_bytes());
        let mut copy = backup
            .map(|d| storage::open_private(&d.join(name), true))
            .transpose()?;
        let mut size = 0;
        loop {
            ensure!(
                deadline.is_none_or(|d| Instant::now() < d),
                "probe budget exhausted"
            );
            let n = source.read(&mut buf)?;
            if n == 0 {
                break;
            }
            size += n as u64;
            hash.update(&buf[..n]);
            if let Some(file) = &mut copy {
                file.write_all(&buf[..n])?;
            }
        }
        ensure!(size == len, "file changed during snapshot");
        storage::check_lock_identity(&source, &path)?;
        if let Some(file) = copy {
            file.sync_all()?;
        }
    }
    Ok(any.then(|| format!("{:x}", hash.finalize())))
}

fn exclusive(home: &Path) -> Result<File> {
    let path = home.join("host.lock");
    let lock = storage::open_private(&path, false)?;
    lock.try_lock_exclusive().context("Host is running")?;
    storage::check_lock_identity(&lock, &path)?;
    Ok(lock)
}
pub fn offline_status(home: &Path, request: Option<uuid::Uuid>) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_millis(3500);
    let mut result = json!({"offline":true,"livePhase":"idle","blockScope":"host_shutdown","blocksLifecycle":true,"operationOutcome":"unknown_historical","scopes":{}});
    let Ok(inv) = inventory::load(home) else {
        result["inventoryUnverifiable"] = json!(true);
        return Ok(result);
    };
    result["publicationGeneration"] = json!(inv.publication_generation);
    result["managedStop"] = json!(inv.latched());
    let Ok(_lock) = exclusive(home) else {
        result["livePhase"] = json!("running");
        return Ok(result);
    };
    let fences = inv.hold_all(home);
    if fences.is_ok() {
        result["blockScope"] = json!("none");
        result["blocksLifecycle"] = json!(false);
    } else {
        result["livePhase"] = json!("partial_live");
    }
    if let Some(request) = request {
        let id = request.to_string();
        let op: Option<Operation> = crate::records::optional(&wire::operation_path(home, &id))?;
        if let Some(op) = op {
            ensure!(op.receipt["requestId"] == id);
            validate(&op)?;
            if completed_stop(&op.receipt)
                || (!op.receipt["projects"].is_array() && op.receipt["state"] == "completed")
            {
                result["operationOutcome"] = json!("completed");
            } else if proven_refusal(&op.receipt)
                || (!op.receipt["projects"].is_array() && op.receipt["state"] == "blocked")
            {
                result["operationOutcome"] = json!("refused");
            }
            result["operation"] = op.receipt;
        }
    }
    for scope in ["db", "browser-grants", "endpoint"] {
        match snapshot(&home.join("host"), scope, None, Some(deadline)) {
            Ok(Some(sha)) => result["scopes"][scope] = json!({"sha256":sha}),
            Ok(None) => (),
            Err(_) => result["scopes"][scope] = json!({"unavailable":true}),
        }
    }
    Ok(result)
}

pub fn repair(home: &Path, scope: &str, expect: &str, confirm: bool) -> Result<Value> {
    ensure!(
        confirm && expect.len() == 64 && expect.bytes().all(|b| b.is_ascii_hexdigit()),
        "repair requires --confirm and --expect SHA256"
    );
    repair_locked(home, scope, expect, &exclusive(home)?, false)
}

fn repair_locked(
    home: &Path,
    scope: &str,
    expect: &str,
    owner: &File,
    automatic: bool,
) -> Result<Value> {
    storage::check_lock_identity(owner, &home.join("host.lock"))?;
    owner.try_lock_exclusive()?;
    let inventory = inventory::load(home)?;
    let _fences = inventory.hold_all(home)?;
    let projects = inventory.project_ids().collect();
    repair_files(
        home,
        scope,
        expect,
        automatic,
        inventory.publication_generation,
        projects,
        || {
            ensure!(inventory::load(home)? == inventory, "inventory changed");
            storage::check_lock_identity(owner, &home.join("host.lock"))
        },
    )
}

fn repair_files(
    home: &Path,
    scope: &str,
    expect: &str,
    automatic: bool,
    generation: u64,
    ids: Vec<&str>,
    verify: impl Fn() -> Result<()>,
) -> Result<Value> {
    verify()?;
    let dir = home.join("host");
    ensure!(
        snapshot(&dir, scope, None, None)?.as_deref() == Some(expect),
        "repair digest mismatch"
    );
    let backup = if automatic {
        super::recovery::begin(home, "schedules")?
    } else {
        dir.join(format!("repair-{}", uuid::Uuid::new_v4()))
    };
    storage::private_dir(&backup)?;
    ensure!(
        snapshot(&dir, scope, Some(&backup), None)?.as_deref() == Some(expect),
        "scope changed"
    );
    storage::write(
        &backup.join("evidence.json"),
        &json!({"scope":scope,"sha256":expect,"publicationGeneration":generation}),
    )?;
    File::open(&dir)?.sync_all()?;
    ensure!(
        snapshot(&dir, scope, None, None)?.as_deref() == Some(expect),
        "scope changed before repair"
    );
    verify()?;
    if scope == "db" {
        let mut db = crate::host_db::open(&dir)?;
        db.execute_batch("PRAGMA foreign_keys=OFF")?;
        let tx = db.transaction()?;
        // Reset only the scheduling schema, preserving all other Host domains.
        let schema = include_str!("../schedule_store/schema.sql");
        for line in schema.lines().rev() {
            for kind in ["TABLE", "VIEW"] {
                if let Some(name) = line
                    .strip_prefix(&format!("CREATE {kind} "))
                    .and_then(|s| s.split_whitespace().next())
                {
                    tx.execute_batch(&format!("DROP {kind} IF EXISTS {name}"))?;
                }
            }
        }
        tx.execute_batch(schema)?;
        tx.execute("DELETE FROM degraded WHERE domain='schedules'", [])?;
        let projects = ids
            .into_iter()
            .map(|id| (id, json!({"suppressed":true})))
            .collect::<BTreeMap<_, _>>();
        tx.execute(
            "INSERT INTO meta VALUES('controls',?)",
            [json!({"projects":projects,"importedSources":[]}).to_string()],
        )?;
        for id in projects.keys() {
            tx.execute(
                "INSERT INTO project_schedule_controls VALUES(?,1,0,NULL,0)",
                [id],
            )?;
        }
        tx.execute("INSERT INTO meta VALUES('schedulesReset','1')", [])?;
        tx.commit()?;
    } else {
        std::fs::remove_file(dir.join(files(scope)?[0]))?;
    }
    File::open(&dir)?.sync_all()?;
    Ok(json!({"repaired":scope,"backup":backup,"sha256":expect,"schedulesReset":scope=="db"}))
}
