//! Host 最小爆炸路径的结构化故障与隔离事件环形缓冲；仅记录白名单元数据，绝不落原始路径、正文或凭据。
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    path::Path,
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

/// 将任意资源标识收缩为非路径、短长度的白名单标识，防止本机绝对路径或敏感正文进入诊断事件。
pub(crate) fn safe_resource_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "unknown".into();
    }
    let candidate = Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(trimmed);
    let sanitized: String = candidate
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ':'))
        .take(96)
        .collect();
    if sanitized.is_empty() {
        "unknown".into()
    } else {
        sanitized
    }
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
    fn safe_resource_id_strips_parent_paths_and_unsafe_characters() {
        assert_eq!(
            safe_resource_id("/var/tmp/private-repo/host/projects/proj_1.json"),
            "proj_1.json"
        );
        assert_eq!(safe_resource_id("   "), "unknown");
        let id = record(
            "projectRegistrationCorrupt",
            "host.startup",
            "project",
            "/var/tmp/secret/proj-a.json",
            true,
        );
        let events = snapshot();
        let entry = events
            .iter()
            .find(|event| event.diagnostic_id == id)
            .expect("recorded fault event");
        assert_eq!(entry.resource_id, "proj-a.json");
        assert!(entry.quarantined);
    }
}
