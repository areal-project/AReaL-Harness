//! Host 最小爆炸路径的结构化故障与隔离事件环形缓冲；仅记录白名单元数据，绝不落原始路径、文件名、正文或凭据。
use areal_local_service::storage;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_FAULT_EVENTS: usize = 256;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FaultEvent {
    pub diagnostic_id: String,
    pub timestamp_ms: u64,
    pub code: String,
    pub scope: String,
    pub resource_kind: String,
    pub resource_id: String,
    pub quarantined: bool,
}

fn ring() -> &'static Mutex<VecDeque<FaultEvent>> {
    static RING: OnceLock<Mutex<VecDeque<FaultEvent>>> = OnceLock::new();
    RING.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_FAULT_EVENTS)))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// 多条目目录与共享凭据不能先移走原文件。先原子发布只读快照，再由原写者更新引用。
pub(crate) fn backup_corrupt_config(path: &std::path::Path, bytes: &[u8]) -> anyhow::Result<()> {
    backup_at(path, bytes, now_ms())
}

fn backup_at(path: &std::path::Path, bytes: &[u8], mut stamp: u64) -> anyhow::Result<()> {
    use anyhow::Context;
    use std::{io::Write, os::unix::fs::PermissionsExt};
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("invalid backup name")?;
    let parent = path.parent().context("missing backup parent")?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    loop {
        let backup = path.with_file_name(format!("{name}.corrupt.{stamp}.bak"));
        match file.persist_noclobber(backup) {
            Ok(_) => break,
            Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                file = err.file;
                stamp += 1;
            }
            Err(err) => return Err(err.into()),
        }
    }
    std::fs::File::open(parent)?.sync_all()?;
    Ok(())
}

fn is_fixed_allowlisted_resource(candidate: &str) -> bool {
    matches!(
        candidate,
        "unknown"
            | "update.json"
            | "stop.json"
            | "library.json"
            | "gateway.json"
            | "gateway-credentials.json"
            | "analytics.json"
            | "control.sock"
            | "loopback"
            | "direct"
            | "subscription-proxy"
            | "restore"
            | "close"
            | "credential-io"
    )
}

fn is_opaque_identifier(candidate: &str) -> bool {
    if uuid::Uuid::parse_str(candidate).is_ok() {
        return true;
    }
    // 64 位小写 hex 摘要（不携带原始语义文本）
    candidate.len() == 64
        && candidate
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 将资源标识严格归一化为固定白名单、不透明 UUID/SHA256，或短哈希摘要；
/// 任何用户文件名、项目名或路径均绝不以明文进入诊断环或 stderr。
pub(crate) fn safe_resource_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "unknown".into();
    }
    if is_fixed_allowlisted_resource(trimmed) || is_opaque_identifier(trimmed) {
        return trimmed.to_owned();
    }
    let digest = storage::digest(trimmed.as_bytes());
    format!("id:{}", &digest[..16])
}

/// 生成不含原始路径与反序列化正文的结构化故障日志行，供隔离分支统一输出到 stderr。
pub(crate) fn format_diagnostic_line(
    code: &str,
    scope: &str,
    resource_kind: &str,
    resource_id: &str,
    diagnostic_id: &str,
) -> String {
    let safe_res = safe_resource_id(resource_id);
    format!(
        "areal-host: fault code={code} scope={scope} kind={resource_kind} resource={safe_res} diag={diagnostic_id}"
    )
}

pub(crate) fn record(
    code: &str,
    scope: &str,
    resource_kind: &str,
    resource_id: &str,
    quarantined: bool,
) -> String {
    let diagnostic_id = uuid::Uuid::new_v4().to_string();
    let event = FaultEvent {
        diagnostic_id: diagnostic_id.clone(),
        timestamp_ms: now_ms(),
        code: code.to_owned(),
        scope: scope.to_owned(),
        resource_kind: resource_kind.to_owned(),
        resource_id: safe_resource_id(resource_id),
        quarantined,
    };
    if let Ok(mut guard) = ring().lock() {
        if guard.len() >= MAX_FAULT_EVENTS {
            guard.pop_front();
        }
        guard.push_back(event);
    }
    diagnostic_id
}

/// 同一份只读快照的重复查询不应挤掉其他故障。
pub(crate) fn report_once(code: &str, scope: &str, kind: &str, id: &str) {
    if ring().lock().is_ok_and(|events| {
        events.iter().any(|e| {
            e.code == code
                && e.scope == scope
                && e.resource_kind == kind
                && e.resource_id == id
                && !e.quarantined
        })
    }) {
        return;
    }
    record_and_log(code, scope, kind, id, false);
}

pub(crate) fn record_and_log(
    code: &str,
    scope: &str,
    resource_kind: &str,
    resource_id: &str,
    quarantined: bool,
) -> String {
    let diag = record(code, scope, resource_kind, resource_id, quarantined);
    eprintln!(
        "{}",
        format_diagnostic_line(code, scope, resource_kind, resource_id, &diag)
    );
    diag
}

#[allow(dead_code)]
pub(crate) fn snapshot() -> Vec<FaultEvent> {
    ring()
        .lock()
        .map(|guard| guard.iter().cloned().collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_v17_backup_never_replaces_a_file_or_dangling_symlink() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("config.json");
        let backup = |stamp| root.path().join(format!("config.json.corrupt.{stamp}.bak"));
        std::fs::write(backup(10), b"first").unwrap();
        symlink("missing", backup(11)).unwrap();
        backup_at(&path, b"second", 10).unwrap();
        assert_eq!(std::fs::read(backup(10)).unwrap(), b"first");
        assert!(backup(11).is_symlink());
        assert_eq!(std::fs::read(backup(12)).unwrap(), b"second");
        assert_eq!(
            std::fs::metadata(backup(12)).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn safe_resource_id_hashes_arbitrary_filenames_and_preserves_allowlisted_tokens() {
        assert_eq!(safe_resource_id("update.json"), "update.json");
        assert_eq!(safe_resource_id("   "), "unknown");
        let uuid = "11111111-2222-4333-8444-555555555555";
        assert_eq!(safe_resource_id(uuid), uuid);

        // 任意带业务/客户名的文件名绝不原样落入事件或日志行。
        let private_name = "/var/tmp/private-repo/host/projects/secret-customer-acme.json";
        let hashed = safe_resource_id(private_name);
        assert!(hashed.starts_with("id:"));
        assert!(!hashed.contains("secret"));
        assert!(!hashed.contains("acme"));

        let id = record(
            "projectRegistrationCorrupt",
            "host.startup",
            "project",
            private_name,
            true,
        );
        let events = snapshot();
        let entry = events
            .iter()
            .find(|event| event.diagnostic_id == id)
            .expect("recorded fault event");
        assert_eq!(entry.resource_id, hashed);
        assert!(entry.quarantined);

        let line = format_diagnostic_line(
            "projectRegistrationCorrupt",
            "host.startup",
            "project",
            private_name,
            &id,
        );
        assert!(!line.contains("secret-customer-acme"));
        assert!(!line.contains("/var/tmp"));
        assert!(line.contains("code=projectRegistrationCorrupt"));
    }
}
