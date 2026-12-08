use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use thiserror::Error;

/// 与 Host `shell.subscribe` / `shell.updated` 对齐的壳层订阅代际标识。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSubscriptionIdentity {
    pub connection_id: String,
    pub gateway_generation: String,
    pub subscription_id: String,
    pub sequence: u64,
}

impl ShellSubscriptionIdentity {
    pub fn matches_stream(&self, other: &Self) -> bool {
        self.connection_id == other.connection_id
            && self.gateway_generation == other.gateway_generation
            && self.subscription_id == other.subscription_id
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellView {
    pub projects: Vec<Value>,
    pub navigation: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyedDelta {
    pub upsert: Vec<Value>,
    pub remove: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellDelta {
    pub projects: KeyedDelta,
    pub navigation: KeyedDelta,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ShellError {
    #[error("missing required string key '{key}' in shell entry")]
    MissingKey { key: &'static str },
    #[error("duplicate shell identity '{id}' for '{key}'")]
    DuplicateIdentity { key: &'static str, id: String },
    #[error("shell subscription not installed")]
    NotInstalled,
    #[error("stale or foreign shell stream identity")]
    StaleStream,
    #[error("shell sequence gap: expected {expected}, got {actual}")]
    SequenceGap { expected: u64, actual: u64 },
}

/// 纯 Rust 壳层读状态机：统一承载多项目列表、线程摘要与导航元数据，供桌面 NSH 与移动端复用。
#[derive(Debug, Default, Clone, PartialEq)]
pub struct ShellState {
    pub stale: bool,
    pub identity: Option<ShellSubscriptionIdentity>,
    pub view: Option<ShellView>,
}

impl ShellState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn install_snapshot(
        &mut self,
        identity: ShellSubscriptionIdentity,
        view: ShellView,
    ) -> Result<(), ShellError> {
        validate_unique_keys(&view.projects, "projectId")?;
        validate_unique_keys(&view.navigation, "sourceId")?;
        self.stale = false;
        self.identity = Some(identity);
        self.view = Some(view);
        Ok(())
    }

    /// 返回 true 时由调用方重新订阅；新快照安装前保留上次可显示的数据。
    pub fn invalidate(&mut self, incoming: &ShellSubscriptionIdentity) -> Result<bool, ShellError> {
        let current = self.identity.as_ref().ok_or(ShellError::NotInstalled)?;
        if !current.matches_stream(incoming) {
            return Err(ShellError::StaleStream);
        }
        if self.stale || incoming.sequence <= current.sequence {
            return Ok(false);
        }
        self.stale = true;
        Ok(true)
    }

    /// 按连接/代际/序号严格合入 `shell.updated` 增量；旧代际或重复序号安全忽略，缺口显式报错触发重订。
    pub fn apply_delta(
        &mut self,
        incoming: ShellSubscriptionIdentity,
        delta: ShellDelta,
    ) -> Result<bool, ShellError> {
        let current_identity = self.identity.as_ref().ok_or(ShellError::NotInstalled)?;
        if !current_identity.matches_stream(&incoming) {
            return Err(ShellError::StaleStream);
        }
        if self.stale || incoming.sequence <= current_identity.sequence {
            return Ok(false);
        }
        let expected = current_identity.sequence.saturating_add(1);
        if incoming.sequence > expected {
            self.stale = true;
            return Err(ShellError::SequenceGap {
                expected,
                actual: incoming.sequence,
            });
        }

        validate_unique_keys(&delta.projects.upsert, "projectId")
            .and_then(|()| validate_unique_keys(&delta.navigation.upsert, "sourceId"))
            .inspect_err(|_| self.stale = true)?;

        let current_view = self.view.as_ref().ok_or(ShellError::NotInstalled)?;
        let projects = apply_keyed_delta(
            &current_view.projects,
            &delta.projects.upsert,
            &delta.projects.remove,
            "projectId",
        )?;
        let navigation = apply_keyed_delta(
            &current_view.navigation,
            &delta.navigation.upsert,
            &delta.navigation.remove,
            "sourceId",
        )?;

        self.view = Some(ShellView {
            projects,
            navigation,
        });
        if let Some(id) = self.identity.as_mut() {
            id.sequence = incoming.sequence;
        }
        Ok(true)
    }
}

fn entry_key<'a>(entry: &'a Value, key: &'static str) -> Result<&'a str, ShellError> {
    entry
        .as_object()
        .and_then(|obj| obj.get(key))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(ShellError::MissingKey { key })
}

fn validate_unique_keys(entries: &[Value], key: &'static str) -> Result<(), ShellError> {
    let mut seen = HashSet::with_capacity(entries.len());
    for entry in entries {
        let id = entry_key(entry, key)?;
        if !seen.insert(id) {
            return Err(ShellError::DuplicateIdentity {
                key,
                id: id.to_owned(),
            });
        }
    }
    Ok(())
}

fn apply_keyed_delta(
    existing: &[Value],
    upsert: &[Value],
    remove: &[String],
    key: &'static str,
) -> Result<Vec<Value>, ShellError> {
    let removed: HashSet<&str> = remove.iter().map(String::as_str).collect();
    let mut updates: HashMap<&str, Value> = HashMap::with_capacity(upsert.len());
    let mut upsert_order: Vec<&str> = Vec::with_capacity(upsert.len());
    for item in upsert {
        let id = entry_key(item, key)?;
        updates.insert(id, item.clone());
        upsert_order.push(id);
    }

    let mut result = Vec::with_capacity(existing.len() + upsert.len());
    for item in existing {
        let id = entry_key(item, key)?;
        if removed.contains(id) {
            continue;
        }
        if let Some(replacement) = updates.remove(id) {
            result.push(replacement);
        } else {
            result.push(item.clone());
        }
    }
    for id in upsert_order {
        if let Some(added) = updates.remove(id) {
            result.push(added);
        }
    }
    Ok(result)
}
