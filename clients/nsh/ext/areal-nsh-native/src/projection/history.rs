mod fragment;
use super::{HistoryPageResponse, PendingHistoryRead, Projection};
use areal_client_core::{ClientEffect, SessionAccess, SessionFreshness, prepend_history_turns};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub source_thread_id: String,
    pub source_turn_id: String,
    pub source_item_id: String,
    pub turn: Value,
    pub item: Value,
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

impl HistoryEntry {
    fn key(&self) -> (&str, &str) {
        (&self.source_turn_id, &self.source_item_id)
    }

    pub(crate) fn valid(&self, thread: &str) -> bool {
        self.source_thread_id == thread
            && !self.source_turn_id.is_empty()
            && !self.source_item_id.is_empty()
            && self.turn["id"] == self.source_turn_id
            && self.item["id"] == self.source_item_id
            && !self.metadata.contains_key("fragment")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryRows {
    Data(Vec<HistoryEntry>),
    Turns(Vec<Value>),
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct HistoryCache {
    pub snapshot_id: Option<String>,
    pub view_generation: u64,
    pub next_cursor: Option<String>,
    pub complete: bool,
    /// 缺口期间只展示新窗口，必须按新游标重读。无游标时应重新打开会话。
    pub gap: bool,
    pub entries: Vec<HistoryEntry>,
    pub fragments: HashMap<(String, String), fragment::FragmentProgress>,
    seen_cursors: HashSet<Option<String>>,
}

fn snapshot_id(snapshot: &Value) -> Option<String> {
    snapshot["history"]["snapshotId"]
        .as_str()
        .map(str::to_owned)
}

fn cursor(snapshot: &Value) -> Option<String> {
    snapshot["history"]["nextCursor"]
        .as_str()
        .map(str::to_owned)
}

// 整轮响应允许空轮，内部用空 item ID 占位，线协议 data 则必须有真实条目身份。
fn flatten(thread: &str, turns: &[Value]) -> Result<Vec<HistoryEntry>, &'static str> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for turn in turns {
        let id = turn["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("invalid_history_turns")?;
        if !seen.insert(id) {
            return Err("invalid_history_turns");
        }
        let mut head = turn.clone();
        let items = head
            .as_object_mut()
            .unwrap()
            .remove("items")
            .unwrap_or(json!([]));
        let items = items.as_array().ok_or("invalid_history_turns")?;
        let mut ids = HashSet::new();
        for item in if items.is_empty() {
            &[Value::Null]
        } else {
            items.as_slice()
        } {
            let item_id = if items.is_empty() {
                ""
            } else {
                item["id"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid_history_turns")?
            };
            if !ids.insert(item_id) {
                return Err("invalid_history_turns");
            }
            entries.push(HistoryEntry {
                source_thread_id: thread.into(),
                source_turn_id: id.into(),
                source_item_id: item_id.into(),
                turn: head.clone(),
                item: item.clone(),
                metadata: Map::from_iter([(
                    "sourceTurnStatus".into(),
                    json!(head["status"].as_str().unwrap_or("")),
                )]),
            });
        }
    }
    Ok(entries)
}

fn live_entries(snapshot: &Value) -> Result<Vec<HistoryEntry>, &'static str> {
    flatten(
        snapshot["thread"]["id"]
            .as_str()
            .ok_or("invalid_history_turns")?,
        snapshot["thread"]["turns"]
            .as_array()
            .ok_or("invalid_history_turns")?,
    )
}

fn grouped(entries: &[HistoryEntry]) -> Vec<Value> {
    let mut turns = Vec::new();
    let mut positions = HashMap::new();
    for entry in entries {
        let index = *positions.entry(&entry.source_turn_id).or_insert_with(|| {
            let mut turn = entry.turn.clone();
            turn["items"] = json!([]);
            turns.push(turn);
            turns.len() - 1
        });
        if !entry.source_item_id.is_empty() {
            turns[index]["items"]
                .as_array_mut()
                .unwrap()
                .push(entry.item.clone());
        }
    }
    turns
}

fn same_semantics(old: &Value, new: &Value) -> bool {
    fn normalized(snapshot: &Value) -> Value {
        let mut turns = snapshot["thread"]["turns"].clone();
        for turn in turns.as_array_mut().into_iter().flatten() {
            for item in turn["items"].as_array_mut().into_iter().flatten() {
                if item["type"] == "historyDeferred" {
                    item.as_object_mut().unwrap().remove("cursor");
                }
            }
        }
        turns
    }
    normalized(old) == normalized(new)
}

impl HistoryCache {
    pub(crate) fn new(snapshot: &Value, access: &SessionAccess, view_generation: u64) -> Self {
        Self {
            snapshot_id: match access {
                SessionAccess::Persisted { snapshot_id } => Some(snapshot_id.clone()),
                SessionAccess::Live => snapshot_id(snapshot),
            },
            view_generation,
            next_cursor: cursor(snapshot),
            complete: snapshot["history"]["complete"].as_bool().unwrap_or(false),
            ..Self::default()
        }
    }

    pub(crate) fn advance(&mut self, old: &Value, new: &Value) {
        let rotated =
            new["history"]["snapshotId"].is_string() && snapshot_id(old) != snapshot_id(new);
        if rotated && same_semantics(old, new) {
            self.rebind(new);
            return;
        }
        let (Ok(previous), Ok(next)) = (live_entries(old), live_entries(new)) else {
            self.mark_gap(new);
            return;
        };
        let old_keys: Vec<_> = previous.iter().map(HistoryEntry::key).collect();
        let new_keys: Vec<_> = next.iter().map(HistoryEntry::key).collect();
        let resident: HashSet<_> = self.entries.iter().map(HistoryEntry::key).collect();
        let live: HashSet<_> = new_keys.iter().copied().collect();
        let start = new_keys
            .first()
            .and_then(|first| old_keys.iter().position(|id| id == first));
        let forward = start.filter(|&i| new_keys.starts_with(&old_keys[i..]));
        let backward = old_keys
            .first()
            .and_then(|first| new_keys.iter().position(|id| id == first))
            .is_some_and(|i| {
                i > 0
                    && new_keys[i..].starts_with(&old_keys)
                    && (new_keys[..i].iter().all(|k| resident.contains(k))
                        || previous.iter().any(|e| e.turn["status"] == "inProgress"))
            });
        // 首部滑出和尾部替换可能同时发生，局部重叠不能证明历史连续。
        // 完整实时窗首项未变且没有历史页时，尾部编辑无需重新订阅。
        let complete_edit = start == Some(0)
            && resident.is_empty()
            && self.complete
            && new["history"]["complete"] == true
            && cursor(new).is_none();
        if (!previous.is_empty() || !resident.is_empty())
            && !self.gap
            && forward.is_none()
            && !backward
            && !complete_edit
        {
            self.mark_gap(new);
            return;
        }
        if self.gap {
            if rotated || cursor(old) != cursor(new) || old_keys != new_keys {
                self.mark_gap(new);
            }
            return;
        }
        if backward && new["history"]["complete"] == true {
            self.entries.clear();
            self.fragments.clear();
            self.complete = true;
            self.next_cursor = None;
        } else {
            // 同一条目回到实时窗后，不允许旧副本在下次滚出时复活。
            self.entries.retain(|entry| !live.contains(&entry.key()));
            self.fragments
                .retain(|(turn, item), _| !live.contains(&(turn.as_str(), item.as_str())));
            if let Some(count) = forward.filter(|&count| count > 0 && cursor(new).is_some()) {
                let slid = &previous[..count];
                let keys: HashSet<_> = slid.iter().map(HistoryEntry::key).collect();
                self.entries.retain(|entry| !keys.contains(&entry.key()));
                self.entries.extend_from_slice(slid);
            }
        }
        if rotated {
            self.rebind(new);
        } else if self.entries.is_empty()
            && self.seen_cursors.is_empty()
            && new["history"].is_object()
        {
            self.next_cursor = cursor(new);
            self.complete = new["history"]["complete"] == true;
        }
    }

    fn rebind(&mut self, new: &Value) {
        self.view_generation += 1;
        self.snapshot_id = snapshot_id(new);
        self.seen_cursors.clear();
        if !self.complete || self.gap {
            self.next_cursor = cursor(new);
        }
    }

    fn mark_gap(&mut self, new: &Value) {
        self.fragments.clear();
        self.gap = true;
        self.complete = false;
        self.rebind(new);
    }
}

impl Projection {
    pub fn projected_snapshot(&self) -> Option<Value> {
        let live = &self.inner.session.as_ref()?.snapshot;
        if self.history.gap || self.history.entries.is_empty() {
            return Some(live.clone());
        }
        prepend_history_turns(live, &grouped(&self.history.entries)).ok()
    }
    pub fn apply_history_page(
        &mut self,
        page: HistoryPageResponse,
    ) -> Result<Vec<ClientEffect>, &'static str> {
        let active = self.inner.session.as_ref().ok_or("no_active_session")?;
        if self.freshness != SessionFreshness::Fresh {
            return Err("session_not_fresh");
        }
        if page.subscription_id != active.identity.subscription_id
            || page.thread_id != active.identity.thread_id
        {
            return Err("stale_subscription_or_thread");
        }
        let cache = &mut self.history;
        if let SessionAccess::Persisted { snapshot_id } = &active.access
            && page.snapshot_id.as_ref() != Some(snapshot_id)
        {
            return Err("snapshot_id_mismatch");
        }
        if cache.snapshot_id.is_some() && page.snapshot_id != cache.snapshot_id {
            return Err("snapshot_id_mismatch");
        }
        if page.view_generation != cache.view_generation {
            return Err("stale_view_generation");
        }
        if cache.seen_cursors.contains(&page.request_cursor) {
            return Err("cursor_already_consumed");
        }
        if page.request_cursor.is_some() && page.next_cursor == page.request_cursor {
            return Err("cursor_did_not_advance");
        }
        if page.next_cursor.is_some() && cache.seen_cursors.contains(&page.next_cursor) {
            return Err("cursor_cycle_detected");
        }
        if page.request_cursor != cache.next_cursor || (cache.gap && page.request_cursor.is_none())
        {
            return Err("unexpected_request_cursor");
        }
        if cache.complete {
            return Err("history_complete");
        }
        if !page.complete && page.next_cursor.is_none() {
            return Err("cursor_did_not_advance");
        }
        let mut entries = match page.rows {
            HistoryRows::Turns(turns) => flatten(&page.thread_id, &turns)?,
            HistoryRows::Data(data) => {
                let mut keys = HashSet::new();
                let mut turns = HashSet::new();
                let mut current = None;
                for entry in &data {
                    let turn = entry.source_turn_id.as_str();
                    if !entry.valid(&page.thread_id)
                        || !keys.insert(entry.key())
                        || (current != Some(turn) && !turns.insert(turn))
                    {
                        return Err("invalid_history_entry");
                    }
                    current = Some(turn);
                }
                data
            }
        };
        let live = live_entries(&active.snapshot)?;
        let previous = if cache.gap {
            &[][..]
        } else {
            cache.entries.as_slice()
        };
        let existing: HashSet<_> = live.iter().chain(previous).map(HistoryEntry::key).collect();
        entries.retain(|entry| !existing.contains(&entry.key()));
        let turns: HashSet<_> = existing.iter().map(|key| key.0).collect();
        let prepended_turns = entries
            .iter()
            .map(|e| e.source_turn_id.as_str())
            .filter(|id| !turns.contains(id))
            .collect::<HashSet<_>>()
            .len();
        if !cache.gap {
            // 跨页补齐靠后轮次时，只把新增条目插在该轮之前，不能把整轮移到缓存最前。
            let mut overlap: HashMap<String, Vec<HistoryEntry>> = HashMap::new();
            let mut merged = Vec::with_capacity(entries.len() + cache.entries.len());
            for entry in entries {
                if turns.contains(entry.source_turn_id.as_str()) {
                    overlap
                        .entry(entry.source_turn_id.clone())
                        .or_default()
                        .push(entry);
                } else {
                    merged.push(entry);
                }
            }
            for entry in cache.entries.drain(..) {
                if let Some(older) = overlap.remove(&entry.source_turn_id) {
                    merged.extend(older);
                }
                merged.push(entry);
            }
            // 与实时窗同轮的更早条目在缓存尾部，按实时轮次顺序补齐。
            for entry in live {
                if let Some(older) = overlap.remove(&entry.source_turn_id) {
                    merged.extend(older);
                }
            }
            entries = merged;
        }
        if cache.snapshot_id.is_none() {
            cache.snapshot_id = page.snapshot_id;
        }
        cache.entries = entries;
        cache.gap = false;
        cache.seen_cursors.insert(page.request_cursor);
        cache.next_cursor = page.next_cursor.clone();
        cache.complete = page.complete;
        Ok(vec![ClientEffect::HistoryPrepended {
            thread_id: page.thread_id,
            prepended_turns,
            next_cursor: page.next_cursor,
            complete: page.complete,
        }])
    }
}

#[test]
fn failed_turn_headers_round_trip_empty_and_identical_input() {
    let turns = json!([
        {"id":"failed","status":"failed","error":{"message":"ResourceExhausted","outcome":{"code":"RUNTIME_SCOPE_EXHAUSTED"}},"items":[{"id":"u","type":"userMessage","content":[{"type":"text","text":"ResourceExhausted"}]}]},
        {"id":"empty","status":"failed","error":{"message":"HARNESS_INTERNAL_ERROR"},"items":[]},
        {"id":"stop","status":"interrupted","error":{"message":"cancelled"},"items":[]}
    ]);
    let entries = flatten("thread", turns.as_array().unwrap()).unwrap();
    assert_eq!(json!(grouped(&entries)), turns);
}
