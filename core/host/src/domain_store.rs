//! Host-owned additive SQLite domain storage (`C1`) and generated contract directory sync (`G2`).
//! Kept outside `core/host/src/domains/` so thin-gateway domain handlers hold zero direct store/FS handles.

use anyhow::{Context, Result, bail, ensure};
use areal_local_service::storage;
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub struct DomainStore {
    conn: RefCell<Connection>,
}

impl DomainStore {
    pub fn open(home: &Path) -> Result<Self> {
        let host_dir = home.join("host");
        storage::private_dir(&host_dir)?;
        let db_path = host_dir.join("domains.db");
        if db_path.exists() {
            let meta = fs::symlink_metadata(&db_path)?;
            ensure!(
                meta.is_file(),
                "domains.db must be a regular private file, not a symlink or directory"
            );
        }
        let conn = Connection::open(&db_path).context("open host/domains.db")?;
        let _ = fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600));
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS domain_ping_kv (
                 project_id TEXT NOT NULL,
                 item_key TEXT NOT NULL,
                 item_value TEXT NOT NULL,
                 revision INTEGER NOT NULL CHECK (revision >= 1),
                 updated_at_ms INTEGER NOT NULL,
                 PRIMARY KEY (project_id, item_key)
             ) STRICT;",
        )?;
        for suffix in ["-wal", "-shm"] {
            let sidecar = host_dir.join(format!("domains.db{suffix}"));
            if sidecar.is_file() {
                let _ = fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o600));
            }
        }
        Ok(Self {
            conn: RefCell::new(conn),
        })
    }

    pub fn ping_get(&self, project_id: &str, key: &str) -> Result<(Option<String>, u32)> {
        let conn = self.conn.borrow();
        let row: Option<(String, u32)> = conn
            .query_row(
                "SELECT item_value, revision FROM domain_ping_kv WHERE project_id = ?1 AND item_key = ?2",
                params![project_id, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(match row {
            Some((val, rev)) => (Some(val), rev),
            None => (None, 0),
        })
    }

    pub fn ping_set(&self, project_id: &str, key: &str, value: &str) -> Result<u32> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let conn = self.conn.borrow_mut();
        let rev: u32 = conn.query_row(
            "INSERT INTO domain_ping_kv (project_id, item_key, item_value, revision, updated_at_ms)
             VALUES (?1, ?2, ?3, 1, ?4)
             ON CONFLICT(project_id, item_key) DO UPDATE SET
                 item_value = excluded.item_value,
                 revision = domain_ping_kv.revision + 1,
                 updated_at_ms = excluded.updated_at_ms
             RETURNING revision",
            params![project_id, key, value, now_ms],
            |r| r.get(0),
        )?;
        Ok(rev)
    }
}

fn collect_actual_dir(dir: &Path, base: &Path, out: &mut BTreeMap<String, String>) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    ensure!(
        dir.symlink_metadata()?.is_dir(),
        "generated domains path `{}` is not a directory",
        dir.display()
    );
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() {
            bail!(
                "generated domains directory contains unexpected symlink `{}`",
                path.display()
            );
        }
        if meta.is_dir() {
            let mut before = out.len();
            collect_actual_dir(&path, base, out)?;
            if out.len() == before {
                // Record empty nested directory as a stale marker so `--check` catches empty stray dirs too.
                let rel = path
                    .strip_prefix(base)?
                    .to_string_lossy()
                    .replace('\\', "/");
                out.insert(format!("{rel}/"), String::new());
                before += 1;
                let _ = before;
            }
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(base)?
                .to_string_lossy()
                .replace('\\', "/");
            let content = fs::read_to_string(&path)
                .with_context(|| format!("failed reading `{}` as UTF-8", path.display()))?;
            out.insert(rel, content);
        }
    }
    Ok(())
}

/// Generates or `--check`-verifies `clients/nsh/generated/domains/<domain>.ts` for the registered specs.
pub fn sync_domain_contracts_dir(
    specs: &[crate::domains::schema::DomainSpec],
    out_dir: &Path,
    check_only: bool,
) -> Result<Vec<PathBuf>> {
    let expected = crate::domains::codegen::generate_expected_files(specs)?;
    if check_only {
        let mut actual = BTreeMap::new();
        collect_actual_dir(out_dir, out_dir, &mut actual)?;
        crate::domains::codegen::verify_exact_inventory(&expected, &actual)?;
        return Ok(expected.keys().map(|k| out_dir.join(k)).collect());
    }

    fs::create_dir_all(out_dir)?;
    let mut actual = BTreeMap::new();
    collect_actual_dir(out_dir, out_dir, &mut actual)?;
    for rel in actual.keys() {
        if let Some(dir_rel) = rel.strip_suffix('/') {
            let _ = fs::remove_dir_all(out_dir.join(dir_rel));
        } else if !expected.contains_key(rel) {
            fs::remove_file(out_dir.join(rel))?;
        }
    }

    let mut written = Vec::with_capacity(expected.len());
    for (rel, content) in &expected {
        let target = out_dir.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        if actual.get(rel) != Some(content) {
            fs::write(&target, content)?;
        }
        written.push(target);
    }
    Ok(written)
}
