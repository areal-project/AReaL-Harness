use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use thiserror::Error;

/// 会话补丁或快照校验错误。
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum PatchError {
    #[error("invalid conversation snapshot: {0}")]
    InvalidSnapshot(&'static str),
    #[error("invalid conversation patch: {0}")]
    InvalidPatch(&'static str),
    #[error("duplicate entry id `{0}`")]
    DuplicateId(String),
    #[error("missing ordered entry id `{0}`")]
    MissingOrderedId(String),
}

/// 一次增量补丁中实际发生变更的 `(turn_id, item_id)` 坐标，供 FFI/WASM 按批增量通知 UI。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedItem {
    pub turn_id: String,
    pub item_id: String,
}

/// 补丁应用结果：返回更新后的快照与本批变化的 Item 坐标。
#[derive(Debug, Clone, PartialEq)]
pub struct PatchOutcome {
    pub snapshot: Value,
    pub changed_items: Vec<ChangedItem>,
}

fn as_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn validate_nodes(values: &[Value]) -> Result<Vec<(String, Value)>, PatchError> {
    let mut seen = HashSet::with_capacity(values.len());
    let mut out = Vec::with_capacity(values.len());
    for entry in values {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(PatchError::InvalidSnapshot("node missing string id"))?;
        if !seen.insert(id.to_owned()) {
            return Err(PatchError::DuplicateId(id.to_owned()));
        }
        out.push((id.to_owned(), entry.clone()));
    }
    Ok(out)
}

fn apply_order(
    entries: HashMap<String, Value>,
    fallback_order: Vec<String>,
    explicit_order: Option<&Value>,
) -> Result<Vec<Value>, PatchError> {
    match explicit_order {
        None => {
            let mut result = Vec::with_capacity(entries.len());
            let mut remaining = entries;
            for id in fallback_order {
                if let Some(value) = remaining.remove(&id) {
                    result.push(value);
                }
            }
            for (_, value) in remaining {
                result.push(value);
            }
            Ok(result)
        }
        Some(order_value) => {
            let order = order_value
                .as_array()
                .ok_or(PatchError::InvalidPatch("order must be an array"))?;
            let mut seen = HashSet::with_capacity(order.len());
            let mut result = Vec::with_capacity(order.len());
            for item in order {
                let id = item
                    .as_str()
                    .ok_or(PatchError::InvalidPatch("order id must be a string"))?;
                if !seen.insert(id) {
                    return Err(PatchError::DuplicateId(id.to_owned()));
                }
                let node = entries
                    .get(id)
                    .ok_or_else(|| PatchError::MissingOrderedId(id.to_owned()))?;
                result.push(node.clone());
            }
            Ok(result)
        }
    }
}

/// 将 Host 推送的 `session.updated` 补丁合并到当前有界会话快照中。
/// 与 `clients/gui/packages/client/src/read-state.ts` 保持同一不变量，并显式返回变化的 Item 列表。
pub fn apply_conversation_patch(
    snapshot: &Value,
    patch: &Value,
) -> Result<PatchOutcome, PatchError> {
    let snap_obj = as_object(snapshot).ok_or(PatchError::InvalidSnapshot("root must be object"))?;
    let thread_obj = snap_obj
        .get("thread")
        .and_then(as_object)
        .ok_or(PatchError::InvalidSnapshot("missing thread object"))?;
    let thread_id = thread_obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or(PatchError::InvalidSnapshot("missing thread.id"))?;
    let old_turns_arr = thread_obj
        .get("turns")
        .and_then(Value::as_array)
        .ok_or(PatchError::InvalidSnapshot("missing thread.turns array"))?;

    let patch_obj = as_object(patch).ok_or(PatchError::InvalidPatch("patch must be object"))?;
    let patch_turns = patch_obj
        .get("turns")
        .and_then(Value::as_array)
        .ok_or(PatchError::InvalidPatch("patch.turns must be array"))?;

    let old_turns = validate_nodes(old_turns_arr)?;
    let mut turn_order: Vec<String> = old_turns.iter().map(|(id, _)| id.clone()).collect();
    let mut turns: HashMap<String, Value> = old_turns.into_iter().collect();
    let mut changed_items = Vec::new();

    for turn_patch in patch_turns {
        let turn_patch_obj =
            as_object(turn_patch).ok_or(PatchError::InvalidPatch("turn patch must be object"))?;
        let turn_id = turn_patch_obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or(PatchError::InvalidPatch("turn patch missing id"))?;
        let patch_items = turn_patch_obj
            .get("items")
            .and_then(Value::as_array)
            .ok_or(PatchError::InvalidPatch("turn patch missing items array"))?;

        let head = turn_patch_obj.get("head");
        if let Some(h) = head {
            let h_id = h.get("id").and_then(Value::as_str);
            if h_id != Some(turn_id) {
                return Err(PatchError::InvalidPatch("turn head id mismatch"));
            }
        }

        let existing = turns.get(turn_id);
        if existing.is_none() && (head.is_none() || turn_patch_obj.get("order").is_none()) {
            return Err(PatchError::InvalidPatch(
                "new turn requires both head and order",
            ));
        }

        let old_items_slice: &[Value] = existing
            .and_then(|t| t.get("items"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let old_items = validate_nodes(old_items_slice)?;
        let mut item_order: Vec<String> = old_items.iter().map(|(id, _)| id.clone()).collect();
        let mut items: HashMap<String, Value> = old_items.into_iter().collect();

        for item_patch in patch_items {
            let item_patch_obj = as_object(item_patch)
                .ok_or(PatchError::InvalidPatch("item patch must be object"))?;
            let item_id = item_patch_obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or(PatchError::InvalidPatch("item patch missing id"))?;
            let has_value = item_patch_obj.get("value");
            let has_append = item_patch_obj.get("textAppend");
            match (has_value, has_append) {
                (Some(item_value), None) => {
                    if item_value.get("id").and_then(Value::as_str) != Some(item_id) {
                        return Err(PatchError::InvalidPatch("item patch value.id mismatch"));
                    }
                    if !items.contains_key(item_id) {
                        item_order.push(item_id.to_owned());
                    }
                    items.insert(item_id.to_owned(), item_value.clone());
                }
                (None, Some(append_val)) => {
                    let suffix = append_val.as_str().ok_or(PatchError::InvalidPatch(
                        "item patch textAppend must be string",
                    ))?;
                    let existing_item = items
                        .get_mut(item_id)
                        .and_then(Value::as_object_mut)
                        .ok_or(PatchError::InvalidPatch("textAppend target item missing"))?;
                    let current_text = existing_item.get("text").and_then(Value::as_str).ok_or(
                        PatchError::InvalidPatch("textAppend target text must be string"),
                    )?;
                    let mut next_text = String::with_capacity(current_text.len() + suffix.len());
                    next_text.push_str(current_text);
                    next_text.push_str(suffix);
                    existing_item.insert("text".to_owned(), Value::String(next_text));
                }
                _ => {
                    return Err(PatchError::InvalidPatch(
                        "item patch must provide exactly one of value or textAppend",
                    ));
                }
            }
            changed_items.push(ChangedItem {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
            });
        }

        let ordered_items = apply_order(items, item_order, turn_patch_obj.get("order"))?;
        let mut base_turn = match (head, existing) {
            (Some(h), _) => h
                .as_object()
                .cloned()
                .ok_or(PatchError::InvalidPatch("turn head must be object"))?,
            (None, Some(old)) => old
                .as_object()
                .cloned()
                .ok_or(PatchError::InvalidSnapshot("turn must be object"))?,
            (None, None) => unreachable!("checked above"),
        };
        base_turn.insert("id".to_owned(), Value::String(turn_id.to_owned()));
        base_turn.insert("items".to_owned(), Value::Array(ordered_items));

        if !turns.contains_key(turn_id) {
            turn_order.push(turn_id.to_owned());
        }
        turns.insert(turn_id.to_owned(), Value::Object(base_turn));
    }

    let ordered_turns = apply_order(turns, turn_order, patch_obj.get("order"))?;

    let mut next_root = if let Some(head) = patch_obj.get("head") {
        let head_obj =
            as_object(head).ok_or(PatchError::InvalidPatch("patch.head must be object"))?;
        let head_thread = head_obj
            .get("thread")
            .and_then(as_object)
            .ok_or(PatchError::InvalidPatch("patch.head.thread must be object"))?;
        if head_thread.get("id").and_then(Value::as_str) != Some(thread_id) {
            return Err(PatchError::InvalidPatch("patch.head.thread.id mismatch"));
        }
        head_obj.clone()
    } else {
        snap_obj.clone()
    };

    let mut next_thread = next_root
        .get("thread")
        .and_then(as_object)
        .cloned()
        .ok_or(PatchError::InvalidSnapshot("next thread missing"))?;
    next_thread.insert("turns".to_owned(), Value::Array(ordered_turns));
    next_root.insert("thread".to_owned(), Value::Object(next_thread));

    Ok(PatchOutcome {
        snapshot: Value::Object(next_root),
        changed_items,
    })
}

/// 高频流式原地合并快路径：当补丁仅对现有 Turn/Item 追加 `textAppend` 且不改写头部或排序时，
/// 先做全量校验再原地 `String::push_str`，避免 1,500+ Turn 会话每次流式分片整表克隆；
/// 任何结构变更或非纯追加补丁自动回退到全量 `apply_conversation_patch`。
pub fn apply_conversation_patch_in_place(
    snapshot: &mut Value,
    patch: &Value,
) -> Result<Vec<ChangedItem>, PatchError> {
    if let Some(changed) = try_apply_text_append_in_place(snapshot, patch)? {
        return Ok(changed);
    }
    let outcome = apply_conversation_patch(snapshot, patch)?;
    *snapshot = outcome.snapshot;
    Ok(outcome.changed_items)
}

fn try_apply_text_append_in_place(
    snapshot: &mut Value,
    patch: &Value,
) -> Result<Option<Vec<ChangedItem>>, PatchError> {
    let Some(patch_obj) = as_object(patch) else {
        return Ok(None);
    };
    if patch_obj.get("order").is_some() {
        return Ok(None);
    }
    let Some(patch_turns) = patch_obj.get("turns").and_then(Value::as_array) else {
        return Ok(None);
    };
    let Some(root_obj) = snapshot.as_object() else {
        return Ok(None);
    };
    let Some(thread_obj) = root_obj.get("thread").and_then(Value::as_object) else {
        return Ok(None);
    };
    let Some(thread_id) = thread_obj.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    // 兼容 Host 流式补丁携带 `head`（例如每次递增 `updatedAt`）：只允许 `head.thread.id` 一致时原地更新。
    if let Some(head) = patch_obj.get("head") {
        let Some(head_obj) = as_object(head) else {
            return Ok(None);
        };
        let Some(head_thread) = head_obj.get("thread").and_then(as_object) else {
            return Ok(None);
        };
        if head_thread.get("id").and_then(Value::as_str) != Some(thread_id) {
            return Ok(None);
        }
    }
    let Some(turns) = thread_obj.get("turns").and_then(Value::as_array) else {
        return Ok(None);
    };

    // 与完整合并路径保持一致：若基线含重复 Turn ID，则退回完整合并显式报错。
    let mut seen_turn_ids = HashSet::with_capacity(turns.len());
    for turn in turns {
        let Some(id) = turn
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        if !seen_turn_ids.insert(id) {
            return Ok(None);
        }
    }

    // 阶段 1：只读定位并全量校验，确保非法补丁在写入前原子中止。
    let mut ops: Vec<(usize, usize, String, String, String)> = Vec::new();
    for turn_patch in patch_turns {
        let Some(turn_patch_obj) = as_object(turn_patch) else {
            return Ok(None);
        };
        if turn_patch_obj.get("head").is_some() || turn_patch_obj.get("order").is_some() {
            return Ok(None);
        }
        let Some(turn_id) = turn_patch_obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let Some(patch_items) = turn_patch_obj.get("items").and_then(Value::as_array) else {
            return Ok(None);
        };
        // 反向查找：流式更新几乎总是命中最后一个活跃 Turn，均摊 O(1)。
        let Some(turn_idx) = turns
            .iter()
            .rposition(|t| t.get("id").and_then(Value::as_str) == Some(turn_id))
        else {
            return Ok(None);
        };
        let Some(items) = turns[turn_idx].get("items").and_then(Value::as_array) else {
            return Ok(None);
        };
        // 目标 Turn 内 Item ID 也必须唯一，防止与完整合并语义不一致。
        let mut seen_item_ids = HashSet::with_capacity(items.len());
        for item in items {
            let Some(id) = item
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Ok(None);
            };
            if !seen_item_ids.insert(id) {
                return Ok(None);
            }
        }

        for item_patch in patch_items {
            let Some(item_patch_obj) = as_object(item_patch) else {
                return Ok(None);
            };
            if item_patch_obj.get("value").is_some() {
                return Ok(None);
            }
            let Some(item_id) = item_patch_obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Ok(None);
            };
            let Some(suffix) = item_patch_obj.get("textAppend").and_then(Value::as_str) else {
                return Ok(None);
            };
            let Some(item_idx) = items
                .iter()
                .rposition(|it| it.get("id").and_then(Value::as_str) == Some(item_id))
            else {
                return Ok(None);
            };
            if items[item_idx]
                .get("text")
                .and_then(Value::as_str)
                .is_none()
            {
                return Ok(None);
            }
            ops.push((
                turn_idx,
                item_idx,
                turn_id.to_owned(),
                item_id.to_owned(),
                suffix.to_owned(),
            ));
        }
    }

    // 阶段 2：原地更新头部元信息（若有）并零克隆原地追加。
    if let Some(head) = patch_obj.get("head") {
        let turns = snapshot["thread"]["turns"].take();
        *snapshot = head.clone();
        snapshot["thread"]["turns"] = turns;
    }

    let Some(turns_mut) = snapshot
        .as_object_mut()
        .and_then(|root| root.get_mut("thread"))
        .and_then(Value::as_object_mut)
        .and_then(|thread| thread.get_mut("turns"))
        .and_then(Value::as_array_mut)
    else {
        return Ok(None);
    };

    let mut changed_items = Vec::with_capacity(ops.len());
    for (turn_idx, item_idx, turn_id, item_id, suffix) in ops {
        if let Some(Value::String(text)) = turns_mut[turn_idx]
            .get_mut("items")
            .and_then(Value::as_array_mut)
            .and_then(|items| items.get_mut(item_idx))
            .and_then(Value::as_object_mut)
            .and_then(|item| item.get_mut("text"))
        {
            text.push_str(&suffix);
        }
        changed_items.push(ChangedItem { turn_id, item_id });
    }
    Ok(Some(changed_items))
}

/// 将更早的历史分页前置合并到当前快照中，按 `turn.id` 去重，保证零丢重。
pub fn prepend_history_turns(snapshot: &Value, older_turns: &[Value]) -> Result<Value, PatchError> {
    let mut root = as_object(snapshot)
        .cloned()
        .ok_or(PatchError::InvalidSnapshot("root must be object"))?;
    let mut thread = root
        .get("thread")
        .and_then(as_object)
        .cloned()
        .ok_or(PatchError::InvalidSnapshot("missing thread object"))?;
    let current_turns = thread
        .get("turns")
        .and_then(Value::as_array)
        .ok_or(PatchError::InvalidSnapshot("missing thread.turns array"))?;

    let validated_older = validate_nodes(older_turns)?;
    let validated_current = validate_nodes(current_turns)?;

    let current_ids: HashSet<&str> = validated_current
        .iter()
        .map(|(id, _)| id.as_str())
        .collect();
    let mut older_overlapping: HashMap<String, Value> = HashMap::new();
    let mut merged = Vec::with_capacity(validated_older.len() + validated_current.len());

    // 只有页内新出现的更早轮次排在已显示轮次之前；已显示轮次保持原顺序，避免补全靠后轮次时发生乱序。
    for (id, older) in validated_older {
        if current_ids.contains(id.as_str()) {
            older_overlapping.insert(id, older);
        } else {
            merged.push(older);
        }
    }
    for (id, mut current) in validated_current {
        if let Some(older) = older_overlapping.remove(&id) {
            // 同一轮可跨页。重叠条目与轮头始终采用当前快照，保留实时追加。
            if let (Some(prior), Some(live)) =
                (older["items"].as_array(), current["items"].as_array())
            {
                let live = validate_nodes(live)?;
                let live_ids: HashSet<_> = live.iter().map(|(id, _)| id.as_str()).collect();
                let mut items: Vec<_> = validate_nodes(prior)?
                    .into_iter()
                    .filter(|(id, _)| !live_ids.contains(id.as_str()))
                    .map(|(_, item)| item)
                    .collect();
                items.extend(live.into_iter().map(|(_, item)| item));
                current["items"] = Value::Array(items);
            }
        }
        merged.push(current);
    }
    thread.insert("turns".to_owned(), Value::Array(merged));
    root.insert("thread".to_owned(), Value::Object(thread));
    Ok(Value::Object(root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prepend_history_keeps_existing_turn_order_when_supplementing_later_split_turn() {
        let snapshot = json!({
            "thread": {
                "id": "thread-1",
                "turns": [
                    {"id": "turn-1", "status": "completed", "items": [{"id": "i1", "text": "one"}]},
                    {"id": "turn-2", "status": "inProgress", "items": [{"id": "i2-b", "text": "live"}]}
                ]
            }
        });
        let older = vec![
            json!({"id": "turn-0", "status": "completed", "items": [{"id": "i0", "text": "zero"}]}),
            json!({"id": "turn-2", "status": "running", "items": [{"id": "i2-a", "text": "earlier"}, {"id": "i2-b", "text": "stale"}]}),
        ];
        let merged = prepend_history_turns(&snapshot, &older).unwrap();
        let turns = merged["thread"]["turns"].as_array().unwrap();
        let ids: Vec<&str> = turns.iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["turn-0", "turn-1", "turn-2"]);
        assert_eq!(turns[2]["status"], "inProgress");
        assert_eq!(
            turns[2]["items"],
            json!([{"id": "i2-a", "text": "earlier"}, {"id": "i2-b", "text": "live"}])
        );
    }
}
