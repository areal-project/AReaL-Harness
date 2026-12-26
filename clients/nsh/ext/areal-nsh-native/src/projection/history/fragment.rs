use super::HistoryEntry;
use super::{PendingHistoryRead, Projection, SessionFreshness};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFragmentPage {
    pub snapshot_id: String,
    pub next_cursor: Option<String>,
    pub complete: bool,
    pub data: Vec<FragmentEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentEntry {
    pub source_thread_id: String,
    pub source_turn_id: String,
    pub source_item_id: String,
    pub fragment: HistoryFragment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFragment {
    pub version: String,
    pub text: String,
    pub offset_utf8: usize,
    pub next_offset_utf8: usize,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FragmentProgress {
    pub version: String,
    pub next_cursor: String,
    pub text: String,
    seen: HashSet<String>,
}

impl Projection {
    /// 条目分片有独立的游标链，不能推进整页的 nextCursor。
    pub fn apply_history_fragment(
        &mut self,
        pending: &PendingHistoryRead,
        page: HistoryFragmentPage,
    ) -> Result<(), &'static str> {
        let active = self.inner.session.as_ref().ok_or("no_active_session")?;
        let cache = &mut self.history;
        if self.inner.freshness != SessionFreshness::Fresh
            || cache.gap
            || !active.identity.matches_stream(&pending.identity)
            || pending.view_generation != cache.view_generation
            || pending.snapshot_id != cache.snapshot_id
            || pending.snapshot_id.as_ref() != Some(&page.snapshot_id)
        {
            return Err("stale_fragment");
        }
        let first = page.data.first().ok_or("empty_fragment")?;
        let key = (first.source_turn_id.clone(), first.source_item_id.clone());
        let entry = cache
            .entries
            .iter_mut()
            .find(|e| {
                e.source_turn_id == key.0
                    && e.source_item_id == key.1
                    && e.item["type"] == "historyDeferred"
            })
            .ok_or("missing_deferred_item")?;
        let mut progress = match cache.fragments.get(&key) {
            Some(state) => state.clone(),
            None => FragmentProgress {
                version: entry.item["version"]
                    .as_str()
                    .ok_or("missing_version")?
                    .to_owned(),
                next_cursor: entry.item["cursor"]
                    .as_str()
                    .ok_or("missing_cursor")?
                    .to_owned(),
                text: String::new(),
                seen: HashSet::new(),
            },
        };
        if pending.request_cursor.as_ref() != Some(&progress.next_cursor)
            || !progress.seen.insert(progress.next_cursor.clone())
        {
            return Err("unexpected_fragment_cursor");
        }
        for row in page.data {
            let part = row.fragment;
            if row.source_thread_id != entry.source_thread_id
                || row.source_turn_id != key.0
                || row.source_item_id != key.1
                || part.version != progress.version
                || entry.item["version"] != part.version
                || entry.item["totalBytes"] != part.total_bytes
                || part.offset_utf8 != progress.text.len()
                || part.text.len() != part.next_offset_utf8.saturating_sub(part.offset_utf8)
                || part.text.is_empty()
                || part.next_offset_utf8 > part.total_bytes
            {
                return Err("invalid_fragment");
            }
            progress.text.push_str(&part.text);
        }
        if page.complete {
            if entry.item["totalBytes"] != progress.text.len() || page.next_cursor.is_some() {
                return Err("invalid_fragment_length");
            }
            let body: HistoryEntry =
                serde_json::from_str(&progress.text).map_err(|_| "invalid_fragment_body")?;
            if !body.valid(&entry.source_thread_id)
                || body.key() != entry.key()
                || body.item["type"] == "historyDeferred"
            {
                return Err("invalid_fragment_identity");
            }
            entry.item = body.item;
            cache.fragments.remove(&key);
        } else {
            progress.next_cursor = page
                .next_cursor
                .filter(|c| !c.is_empty() && !progress.seen.contains(c))
                .ok_or("fragment_cursor_cycle")?;
            cache.fragments.insert(key, progress);
        }
        Ok(())
    }
}
