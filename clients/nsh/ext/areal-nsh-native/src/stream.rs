//! 每行是一轮（保留空轮及其状态），纯后缀只作用于该轮末项。
//! 其他条目改写返回整轮，桌面状态占用独立的保留键。
use super::projection::{CommitDelta, CommitRow, Projection, TextSuffix};
use areal_client_core::{ClientEffect, SessionEvent};
use serde_json::{Value, json};
use std::collections::HashSet;

pub fn state(core: &Projection) -> Value {
    let Some(session) = &core.session else {
        return Value::Null;
    };
    let cache = &core.history;
    json!({"viewGeneration":cache.view_generation,"subscriptionGeneration":core.subscription_generation(),
        "snapshotId":cache.snapshot_id,"nextCursor":cache.next_cursor,"complete":cache.complete,"gap":cache.gap,
        "sequence":session.identity.sequence})
}

fn suffixes(snapshot: &Value, patch: &Value) -> Option<Vec<TextSuffix>> {
    if patch.get("order").is_some() {
        return None;
    }
    let mut out = vec![];
    for t in patch["turns"].as_array()? {
        if t.get("order").is_some() || t.get("head").is_some() {
            return None;
        }
        let turn = snapshot["thread"]["turns"]
            .as_array()?
            .iter()
            .rev()
            .find(|x| x["id"] == t["id"])?;
        for item in t["items"].as_array()? {
            if turn["items"].as_array()?.last()?["id"] != item["id"] {
                return None;
            }
            out.push(TextSuffix {
                row_key: format!("t:{}", t["id"].as_str()?),
                suffix: item["textAppend"].as_str()?.into(),
            });
        }
    }
    Some(out)
}

pub fn apply(core: &mut Projection, event: SessionEvent) -> Result<String, String> {
    let active = core.session.as_ref().ok_or("No session")?;
    let live = &active.snapshot;
    let (suffix, changed, ordered, desktop_changed) = match &event {
        SessionEvent::Updated { patch, .. } => {
            let desktop = patch
                .get("head")
                .is_some_and(|head| head["thread"]["desktop"] != live["thread"]["desktop"]);
            let changed: HashSet<String> = patch["turns"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t["id"].as_str().map(str::to_owned))
                .collect();
            let ordered = patch.get("order").is_some()
                || live["thread"]["turns"].as_array().is_none_or(|turns| {
                    changed
                        .iter()
                        .any(|id| !turns.iter().any(|t| t["id"] == *id))
                });
            (suffixes(live, patch), changed, ordered, desktop)
        }
        _ => (None, HashSet::new(), true, true),
    };
    let prior = core.history.view_generation;
    let effects = core.apply_event(event);
    let gap = core.history.gap && prior != core.history.view_generation;
    let replace_all = gap
        || effects
            .iter()
            .any(|effect| matches!(effect, ClientEffect::SnapshotReplaced { .. }));
    let ordered = ordered || replace_all;
    let mut batch = vec![];
    let accepted = effects.iter().any(|e| {
        matches!(
            e,
            ClientEffect::ItemsChanged { .. } | ClientEffect::SnapshotReplaced { .. }
        )
    });
    if accepted {
        let session = core.session.as_ref().unwrap();
        let live = &session.snapshot;
        let desktop = &live["thread"]["desktop"];
        let mut delta = CommitDelta {
            subscription_generation: core.subscription_generation(),
            sequence: session.identity.sequence,
            structural_change: ordered,
            row_order: vec![],
            deleted_row_keys: vec![],
            replaced_rows: vec![],
            text_suffixes: vec![],
            approvals: None,
        };
        if desktop_changed {
            delta.approvals = Some(
                desktop["interactions"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default(),
            );
            delta.replaced_rows.push(CommitRow {
                row_key: "desktop".into(),
                value: desktop.clone(),
            });
        }
        if let Some(suffix) = suffix.filter(|_| !ordered) {
            delta.text_suffixes = suffix;
        } else {
            // 仅结构帧或同轮跨页补全才需要拼合历史。
            let projected;
            let snapshot = if ordered
                || core
                    .history
                    .entries
                    .iter()
                    .any(|e| changed.contains(&e.source_turn_id))
            {
                projected = core.projected_snapshot().ok_or("Invalid projection")?;
                &projected
            } else {
                live
            };
            let turns = snapshot["thread"]["turns"]
                .as_array()
                .ok_or("Invalid turns")?;
            if ordered {
                delta.row_order.push("desktop".into());
            }
            for turn in turns {
                let id = turn["id"].as_str().ok_or("Invalid turn")?;
                let key = format!("t:{id}");
                if ordered {
                    delta.row_order.push(key.clone());
                }
                if replace_all || changed.contains(id) || (ordered && !core.has_commit_row(&key)) {
                    delta.replaced_rows.push(CommitRow {
                        row_key: key,
                        value: turn.clone(),
                    });
                }
            }
            if ordered {
                delta.deleted_row_keys = core.removed_commit_rows(&delta.row_order);
            }
        }
        batch = core.enqueue_commit(delta)?;
    }
    let mut effects = json!(effects);
    if gap {
        let cache = &core.history;
        effects.as_array_mut().unwrap().push(json!({"kind":"historyRefetchRequired","threadId":core.session.as_ref().unwrap().identity.thread_id,"viewGeneration":cache.view_generation,"snapshotId":cache.snapshot_id,"nextCursor":cache.next_cursor}));
    }
    Ok(
        json!({"effects":effects,"batch":batch,"accepted":accepted,"history":state(core)})
            .to_string(),
    )
}
