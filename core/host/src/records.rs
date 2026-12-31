//! Logical record keys keep the V1 filename digest. No record is materialized on disk.
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn location(dir: &Path) -> Result<(&Path, &'static str)> {
    for kind in [
        "journals/operations",
        "journals/records",
        "operations",
        "projects",
    ] {
        if dir.ends_with(kind) {
            let host = dir
                .ancestors()
                .nth(Path::new(kind).components().count())
                .unwrap();
            ensure!(host.ends_with("host"), "invalid Host record directory");
            return Ok((host, kind));
        }
    }
    anyhow::bail!("invalid Host record directory")
}

fn key(path: &Path) -> Result<(Connection, &'static str, &str)> {
    let (host, kind) = location(path.parent().context("invalid record path")?)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("invalid record key")?;
    Ok((crate::host_db::open(host)?, kind, name))
}
pub(crate) fn list(dir: &Path) -> Result<Vec<PathBuf>> {
    let (host, kind) = location(dir)?;
    if !host.join("host.db").try_exists()? {
        return Ok(Vec::new());
    }
    let db = crate::host_db::open(host)?;
    let mut stmt = db.prepare(if kind == "projects" {
        "SELECT name FROM projects WHERE ?1='projects' ORDER BY name"
    } else {
        "SELECT name FROM host_journal WHERE kind=?1 ORDER BY name"
    })?;
    stmt.query_map([kind], |r| r.get::<_, String>(0))?
        .map(|name| {
            let name = name?;
            ensure!(
                name.ends_with(".json") && !name.contains('/'),
                "invalid Host record key"
            );
            Ok(dir.join(name))
        })
        .collect()
}
pub(crate) fn optional<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    let (host, _) = location(path.parent().unwrap())?;
    if !host.join("host.db").try_exists()? {
        return Ok(None);
    }
    let (db, kind, name) = key(path)?;
    let sql = if kind == "projects" {
        "SELECT payload FROM projects WHERE ?1='projects' AND name=?2"
    } else {
        "SELECT payload FROM host_journal WHERE kind=?1 AND name=?2"
    };
    db.query_row(sql, [kind, name], |r| r.get::<_, Vec<u8>>(0))
        .optional()?
        .map(|b| Ok(serde_json::from_slice(&b)?))
        .transpose()
}
pub(crate) fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    optional(path)?.ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound).into())
}
pub(crate) fn modified(path: &Path) -> Result<Option<i64>> {
    let (db, kind, name) = key(path)?;
    let sql = if kind == "projects" {
        "SELECT modified FROM projects WHERE ?1='projects' AND name=?2"
    } else {
        "SELECT modified FROM host_journal WHERE kind=?1 AND name=?2"
    };
    Ok(db.query_row(sql, [kind, name], |r| r.get(0)).optional()?)
}
pub(crate) fn time(ns: i64) -> SystemTime {
    UNIX_EPOCH + Duration::from_nanos(ns.max(0) as u64)
}
pub(crate) fn revision(dir: &Path) -> Result<(i64, i64)> {
    let (host, kind) = location(dir)?;
    let db = crate::host_db::open(host)?;
    Ok(db.query_row(
        "SELECT count(*),coalesce(max(modified),0) FROM host_journal WHERE kind=?",
        [kind],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}
pub(crate) fn purge(path: &Path) -> Result<()> {
    let (db, kind, name) = key(path)?;
    db.execute(
        "DELETE FROM host_journal WHERE kind=? AND name=? AND modified<?",
        params![
            kind,
            name,
            now() - storage::SETTLED_RECEIPT_RETENTION.as_nanos() as i64
        ],
    )?;
    Ok(())
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as i64
}

pub(crate) fn write(path: &Path, v: &impl Serialize) -> Result<()> {
    put(path, v).map(|_| ())
}
pub(crate) fn put(path: &Path, v: &impl Serialize) -> Result<i64> {
    let (db, kind, name) = key(path)?;
    let bytes = serde_json::to_vec(v)?;
    let modified = now();
    if kind == "projects" {
        db.execute("INSERT INTO projects VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET payload=excluded.payload,modified=excluded.modified",params![name,bytes,modified])?;
    } else {
        let op = if kind == "operations" {
            Some(serde_json::from_slice::<serde_json::Value>(&bytes)?)
        } else {
            None
        };
        let id = op
            .as_ref()
            .and_then(|v| v["receipt"]["requestId"].as_str())
            .and_then(|s| uuid::Uuid::parse_str(s).ok());
        let digest = op.as_ref().and_then(|v| v["digest"].as_str());
        let principal = id.map(|_| "host");
        let changed=db.execute("INSERT INTO host_journal(kind,name,payload,modified,principal_id,command_id,payload_digest)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,name) DO UPDATE SET payload=excluded.payload,modified=excluded.modified,
            principal_id=excluded.principal_id,command_id=excluded.command_id,payload_digest=excluded.payload_digest
            WHERE host_journal.command_id IS NULL OR (host_journal.command_id=excluded.command_id AND host_journal.payload_digest IS excluded.payload_digest)",
            params![kind,name,bytes,modified,principal,id.map(|v|v.to_string()),digest])?;
        ensure!(changed == 1, "CONFLICT");
    }
    Ok(modified)
}
