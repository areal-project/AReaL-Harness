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
        // Offline recovery can run before the first Host starts and imports V1.
        return storage::json_records(dir, false);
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
    let (host, kind) = location(path.parent().unwrap())?;
    if !host.join("host.db").try_exists()? {
        // Journal snapshots can exceed the 256 KiB service descriptor limit.
        return if kind == "journals/records" {
            storage::read_json(path)
        } else {
            storage::read_optional(path)
        };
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
pub(crate) fn now() -> i64 {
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
    let tx = db.unchecked_transaction()?;
    let modified = store(&tx, kind, name, &bytes, now())?;
    tx.commit()?;
    Ok(modified)
}

pub(crate) fn store(
    db: &Connection,
    kind: &str,
    name: &str,
    bytes: &[u8],
    modified: i64,
) -> Result<i64> {
    // Cache stamps must advance even on the same clock tick or after a clock rollback.
    if kind == "projects" {
        return Ok(db.query_row(
            "INSERT INTO projects VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET
             payload=excluded.payload, modified=MAX(projects.modified + 1, excluded.modified)
             RETURNING modified",
            params![name, bytes, modified],
            |row| row.get(0),
        )?);
    }
    let op = if kind == "operations" {
        // Keep a damaged legacy receipt as evidence. The typed reader must still
        // report a read error rather than treating this request as new.
        serde_json::from_slice::<serde_json::Value>(bytes).ok()
    } else {
        None
    };
    let id = op
        .as_ref()
        .and_then(|v| v["receipt"]["requestId"].as_str())
        .and_then(|s| uuid::Uuid::parse_str(s).ok());
    let digest = op.as_ref().and_then(|v| v["digest"].as_str());
    let principal = id.map(|_| "host");
    let sql = "INSERT INTO host_journal(kind,name,payload,modified,principal_id,command_id,payload_digest)
               VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,name) DO UPDATE SET
               payload=excluded.payload, modified=MAX(host_journal.modified + 1, excluded.modified),
               principal_id=excluded.principal_id, command_id=excluded.command_id,
               payload_digest=excluded.payload_digest
               WHERE host_journal.command_id IS NULL OR
                     (host_journal.command_id=excluded.command_id AND
                      host_journal.payload_digest IS excluded.payload_digest)
               RETURNING modified";
    let modified = db
        .query_row(
            sql,
            params![
                kind,
                name,
                bytes,
                modified,
                principal,
                id.map(|v| v.to_string()),
                digest
            ],
            |row| row.get(0),
        )
        .optional()?
        .context("CONFLICT")?;
    if kind == "journals/records"
        && let Ok(record) = serde_json::from_slice::<serde_json::Value>(bytes)
        && let Some(principal) = record["projectId"]
            .as_str()
            .filter(|s| s.starts_with("workbench-"))
    {
        index_commands(db, principal, &record["snapshot"], modified)?;
    }
    Ok(modified)
}

// A command row indexes its containing snapshot. Only the snapshot contains the actual
// receipt. Reclamation of the snapshot's settled entries also drops their index keys.
fn index_commands(
    db: &Connection,
    principal: &str,
    snapshot: &serde_json::Value,
    modified: i64,
) -> Result<()> {
    let mut insert=db.prepare_cached(
        "INSERT INTO host_journal(kind,name,payload,modified,principal_id,command_id,payload_digest)
         VALUES('command',?1||'/'||?2,x'',?3,?1,?2,?4)
         ON CONFLICT(principal_id,command_id) DO UPDATE SET modified=excluded.modified
         WHERE host_journal.payload_digest IS excluded.payload_digest")?;
    let pending = snapshot["pending"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p["requestId"].as_str()?, &p["result"])));
    let settled = snapshot["outcomes"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, row)| (id.as_str(), row));
    for (id, row) in pending.chain(settled) {
        let Ok(uuid) = uuid::Uuid::parse_str(id) else {
            continue;
        };
        let Some(digest) = row["semanticDigest"].as_str() else {
            continue;
        };
        ensure!(
            insert.execute(params![principal, uuid.to_string(), modified, digest])? == 1,
            "COMMAND_CONFLICT"
        );
    }
    db.execute(
        "DELETE FROM host_journal WHERE kind='command' AND principal_id=? AND modified<>?",
        params![principal, modified],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn writes_return_the_committed_stamp_even_if_time_does_not_advance() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let host = tmp.path().join("host");
        let db = crate::host_db::open(&host)?;
        let future = 4_000_000_000_000_000_000;
        for kind in ["projects", "journals/records", "operations"] {
            let path = host.join(kind).join("x.json");
            store(&db, kind, "x.json", b"{}", future)?;
            store(&db, kind, "x.json", b"{}", future)?;
            assert_eq!(modified(&path)?, Some(future + 1));
            let stamp = put(&path, &json!({"updated": true}))?;
            assert_eq!(stamp, future + 2);
            assert_eq!(modified(&path)?, Some(stamp));
        }
        Ok(())
    }

    #[test]
    fn command_dedup_is_principal_scoped_and_rejects_digest_conflicts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let home = tmp.path();
        let db = crate::host_db::open(&home.join("host"))?;
        let command = uuid::Uuid::new_v4().to_string();
        let save = |owner: &str, digest: &str| {
            let row = json!({"projectId":format!("workbench-{owner}"),"snapshot":{"pending":[{"requestId":command,"result":{"semanticDigest":digest}}]}});
            write(
                &home.join(format!("host/journals/records/{owner}.json")),
                &row,
            )
        };
        // The command index must use the snapshot's clamped stamp for reclamation.
        store(
            &db,
            "journals/records",
            "a.json",
            b"{}",
            4_000_000_000_000_000_000,
        )?;
        save("a", "1")?;
        save("a", "1")?;
        let indexed: i64 = db.query_row(
            "SELECT modified FROM host_journal WHERE kind='command' AND principal_id='workbench-a'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(
            Some(indexed),
            modified(&home.join("host/journals/records/a.json"))?
        );
        save("b", "2")?;
        assert_eq!(save("a", "2").unwrap_err().to_string(), "COMMAND_CONFLICT");
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM host_journal WHERE command_id=?",
                [command],
                |r| r.get::<_, i64>(0)
            )?,
            2
        );
        let saved: serde_json::Value = read(&home.join("host/journals/records/a.json"))?;
        assert_eq!(
            saved["snapshot"]["pending"][0]["result"]["semanticDigest"],
            "1"
        );
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod fixture {
    use super::*;
    pub(crate) fn read(path: &Path) -> Vec<u8> {
        let (db, kind, name) = key(path).unwrap();
        db.query_row(
            "SELECT payload FROM host_journal WHERE kind=? AND name=?",
            [kind, name],
            |r| r.get(0),
        )
        .unwrap()
    }
    pub(crate) fn seed(path: &Path, bytes: &[u8], age: u64) {
        let (db, kind, name) = key(path).unwrap();
        let modified = now() - age as i64 * 1_000_000_000;
        if kind == "operations" {
            // Fault injection must bypass the normal conflict checks.
            db.execute(
                "INSERT OR REPLACE INTO host_journal(kind,name,payload,modified) VALUES(?,?,?,?)",
                params![kind, name, bytes, modified],
            )
            .unwrap();
        } else {
            store(&db, kind, name, bytes, modified).unwrap();
        }
    }
    pub(crate) fn remove(path: &Path) {
        let (db, kind, name) = key(path).unwrap();
        assert_eq!(
            db.execute(
                "DELETE FROM host_journal WHERE kind=? AND name=?",
                [kind, name]
            )
            .unwrap(),
            1
        );
    }
}
