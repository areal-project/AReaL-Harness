//! Inject and inspect lifecycle evidence independently of the Host implementation.
use anyhow::Result;
use areal_local_service::storage;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Serialize, de::DeserializeOwned};
use std::{path::Path, time::SystemTime};

fn key(request: &str) -> String {
    format!("{}.json", storage::digest(request.as_bytes()))
}

pub fn open(home: &Path) -> Result<Connection> {
    Ok(Connection::open_with_flags(
        home.join("host/host.db"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?)
}

pub fn seed(home: &Path, request: &str, op: &impl Serialize) -> Result<()> {
    let modified = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_nanos() as i64;
    let bytes = serde_json::to_vec(op)?;
    let value: serde_json::Value = serde_json::from_slice(&bytes)?;
    assert_eq!(value["receipt"]["requestId"], request);
    open(home)?.execute(
        "INSERT OR REPLACE INTO host_journal(kind,name,payload,modified,principal_id,command_id,payload_digest)
        VALUES('operations',?,?,?,'host',?,?)",
        params![key(request), bytes, modified, request, value["digest"].as_str()],
    )?;
    Ok(())
}

pub fn bytes(home: &Path, request: &str) -> Result<Option<Vec<u8>>> {
    Ok(open(home)?
        .query_row(
            "SELECT payload FROM host_journal WHERE kind='operations' AND name=?",
            [key(request)],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn read<T: DeserializeOwned>(home: &Path, request: &str) -> Result<T> {
    let bytes = bytes(home, request)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    Ok(serde_json::from_slice(&bytes)?)
}
