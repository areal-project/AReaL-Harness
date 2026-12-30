//! 已压缩历史按不可变分段追加；先同步分段，再提交引用它的当前状态快照。
use super::*;
use areal_protocol::{HistoryArchive, Turn};
pub(super) mod model;
pub(crate) mod own;
mod usage;

const MAX_SEGMENT_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
pub(super) struct Segment<T = Turn> {
    version: u32,
    pub(super) previous: Option<HistoryArchive>,
    pub(super) turns: Vec<T>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) source_thread_ids: Vec<String>,
}

fn segment_path(root: &Path, digest: &str) -> Result<PathBuf> {
    anyhow::ensure!(
        digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid history segment ID"
    );
    Ok(root.join("history").join(digest))
}

pub(super) fn read_segment(root: &Path, digest: &str) -> Result<Segment> {
    read_segment_as(root, digest)
}

fn read_segment_as<T: serde::de::DeserializeOwned>(
    root: &Path,
    digest: &str,
) -> Result<Segment<T>> {
    let path = segment_path(root, digest)?;
    anyhow::ensure!(
        std::fs::metadata(&path)?.len() <= MAX_SEGMENT_BYTES,
        "history segment exceeds size limit"
    );
    let bytes = std::fs::read(path)?;
    decode_segment(&bytes, digest)
}

pub(super) fn decode_segment<T: serde::de::DeserializeOwned>(
    bytes: &[u8],
    digest: &str,
) -> Result<Segment<T>> {
    anyhow::ensure!(
        format!("{:x}", Sha256::digest(bytes)) == digest,
        "history segment integrity check failed"
    );
    let segment: Segment<T> = serde_json::from_slice(bytes)?;
    anyhow::ensure!(segment.version == 1, "unsupported history segment version");
    Ok(segment)
}

fn check_previous(reference: &HistoryArchive, previous: Option<&HistoryArchive>) -> Result<()> {
    anyhow::ensure!(
        previous.is_none_or(|p| p.bytes < reference.bytes && p.items < reference.items),
        "nondecreasing or cyclic history archive"
    );
    Ok(())
}

fn append_segment(root: &Path, bytes: &[u8]) -> Result<String> {
    use std::io::Write;
    anyhow::ensure!(
        bytes.len() as u64 <= MAX_SEGMENT_BYTES,
        "history segment exceeds size limit"
    );
    let digest = format!("{:x}", Sha256::digest(bytes));
    let path = segment_path(root, &digest)?;
    let directory = root.join("history");
    std::fs::create_dir_all(&directory)?;
    if !path.exists() {
        let mut temporary = tempfile::NamedTempFile::new_in(&directory)?;
        temporary.write_all(bytes)?;
        temporary.as_file().sync_all()?;
        temporary.persist(path)?;
        File::open(&directory)?.sync_all()?;
        File::open(root)?.sync_all()?;
    }
    Ok(digest)
}

pub(super) fn merge_turns(result: &mut Vec<Turn>, turns: Vec<Turn>) {
    for mut turn in turns {
        if let Some(mut previous) = result.pop_if(|old| old.id == turn.id) {
            previous.items.append(&mut turn.items);
            turn.items = previous.items;
        }
        result.push(turn);
    }
}

pub(super) fn hydrate(root: &Path, thread: &mut Thread) -> Result<()> {
    let mut cursor = thread.history_archive.clone();
    let mut segments = Vec::new();
    let mut visited = std::collections::HashSet::new();
    while let Some(reference) = cursor {
        anyhow::ensure!(
            visited.insert(reference.head.clone()),
            "cyclic history archive"
        );
        let segment = read_segment(root, &reference.head)?;
        cursor = segment.previous;
        segments.push(segment.turns);
    }
    let mut turns = Vec::new();
    for segment in segments.into_iter().rev() {
        merge_turns(&mut turns, segment);
    }
    merge_turns(&mut turns, std::mem::take(&mut thread.turns));
    thread.turns = turns;
    thread.history_archive = None;
    Ok(())
}

pub(super) fn visit_segments(
    root: &Path,
    reference: Option<HistoryArchive>,
    seen: &mut std::collections::BTreeSet<String>,
    mut visit: impl FnMut(&[Turn]) -> Result<()>,
) -> Result<()> {
    let mut cursor = reference;
    while let Some(reference) = cursor {
        if !seen.insert(reference.head.clone()) {
            break;
        }
        let segment = read_segment(root, &reference.head)?;
        visit(&segment.turns)?;
        cursor = segment.previous;
    }
    Ok(())
}

struct AcceptedTurnInputs {
    turn_id: String,
    previous: Option<String>,
    found: bool,
    initial_message_is_control: bool,
    messages: Vec<Vec<areal_protocol::Input>>,
    input: Vec<areal_protocol::Input>,
}

impl AcceptedTurnInputs {
    fn new(turn_id: String) -> Self {
        Self {
            turn_id,
            previous: None,
            found: false,
            initial_message_is_control: false,
            messages: Vec::new(),
            input: Vec::new(),
        }
    }

    fn flush(&mut self) {
        if self.initial_message_is_control {
            self.messages.pop();
        }
        self.input.extend(self.messages.drain(..).rev().flatten());
    }

    fn scan(&mut self, turns: &[Turn]) -> bool {
        for turn in turns.iter().rev() {
            if turn.id != self.turn_id && self.found {
                self.flush();
                let Some(previous) = self.previous.take() else {
                    return true;
                };
                self.turn_id = previous;
                self.found = false;
            }
            if turn.id != self.turn_id {
                continue;
            }
            self.found = true;
            self.previous = turn.continued_from_turn_id.clone();
            self.initial_message_is_control = self.previous.is_some()
                || turn
                    .goal
                    .as_ref()
                    .is_some_and(|goal| goal.origin == "continuation");
            for item in turn.items.iter().rev() {
                if let Item::UserMessage { content, .. } = item {
                    self.messages.push(content.clone());
                }
            }
        }
        false
    }

    fn finish(mut self) -> Result<Vec<areal_protocol::Input>> {
        anyhow::ensure!(
            self.found && self.previous.is_none(),
            "accepted input origin is missing"
        );
        self.flush();
        Ok(self.input)
    }
}

impl Store {
    pub(crate) async fn write_fork_snapshot(
        &self,
        turns: Vec<Turn>,
        source_thread_ids: Vec<String>,
        max_bytes: usize,
    ) -> Result<(String, usize)> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            anyhow::ensure!(
                turns.len() == source_thread_ids.len(),
                "fork snapshot provenance mismatch"
            );
            let bytes = serde_json::to_vec(&Segment {
                version: 1,
                previous: None,
                turns,
                source_thread_ids,
            })?;
            let size = bytes.len();
            anyhow::ensure!(size <= max_bytes, "fork snapshot exceeds history limit");
            Ok((append_segment(&root, &bytes)?, size))
        })
        .await?
    }

    pub(crate) fn read_fork_snapshot(&self, snapshot_id: &str) -> Result<Vec<Turn>> {
        #[cfg(test)]
        self.snapshot_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let segment = read_segment(&self.root, snapshot_id)?;
        anyhow::ensure!(
            segment.previous.is_none(),
            "fork snapshot contains archive chain"
        );
        anyhow::ensure!(
            segment.source_thread_ids.len() == segment.turns.len(),
            "fork snapshot provenance mismatch"
        );
        Ok(segment.turns)
    }
    pub(crate) fn read_fork_snapshot_with_sources(
        &self,
        snapshot_id: &str,
    ) -> Result<(Vec<Turn>, Vec<String>)> {
        #[cfg(test)]
        self.snapshot_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let segment = read_segment(&self.root, snapshot_id)?;
        anyhow::ensure!(
            segment.previous.is_none(),
            "fork snapshot contains archive chain"
        );
        anyhow::ensure!(
            segment.source_thread_ids.len() == segment.turns.len(),
            "fork snapshot provenance mismatch"
        );
        Ok((segment.turns, segment.source_thread_ids))
    }
    pub(crate) async fn fork_snapshot_page<T, F>(
        &self,
        snapshot: String,
        page: F,
    ) -> crate::Result<T>
    where
        T: Send + 'static,
        F: FnOnce(Vec<Turn>, Vec<String>) -> crate::Result<T> + Send + 'static,
    {
        let permit = self
            .fork_reads
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| crate::Error::Storage(e.to_string()))?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let segment =
                read_segment(&root, &snapshot).map_err(|e| crate::Error::Storage(e.to_string()))?;
            if segment.previous.is_some() || segment.source_thread_ids.len() != segment.turns.len()
            {
                return Err(crate::Error::Storage(
                    "fork snapshot provenance mismatch".into(),
                ));
            }
            page(segment.turns, segment.source_thread_ids)
        })
        .await
        .map_err(|e| crate::Error::Storage(e.to_string()))?
    }
    pub(crate) async fn history_page(
        &self,
        thread: &Thread,
        before: Option<String>,
        limit: usize,
    ) -> Result<serde_json::Value> {
        anyhow::ensure!(
            (1..=16).contains(&limit),
            "history page limit must be 1..16"
        );
        let root = self.root.clone();
        let turns = thread.turns.clone();
        let mut cursor = thread.history_archive.clone();
        tokio::task::spawn_blocking(move || {
            let mut entries = Vec::new();
            let mut found = before.is_none();
            let mut scan = |turns: &[Turn]| -> Result<bool> {
                for turn in turns.iter().rev() {
                    for item in turn.items.iter().rev() {
                        if !found { found = before.as_deref() == Some(item.id()); continue; }
                        let value = serde_json::to_value(item)?;
                        let text = serde_json::to_string(item)?;
                        entries.push(serde_json::json!({"itemId":item.id(),"turnId":turn.id,"type":value["type"],"preview":crate::tools::prefix(&text,384)}));
                        if entries.len() > limit { return Ok(true); }
                    }
                }
                Ok(false)
            };
            let mut done = scan(&turns)?;
            let mut visited = std::collections::HashSet::new();
            while !done {
                let Some(reference) = cursor else { break; };
                anyhow::ensure!(visited.insert(reference.head.clone()), "cyclic history archive");
                let segment = read_segment(&root, &reference.head)?;
                done = scan(&segment.turns)?;
                cursor = segment.previous;
            }
            anyhow::ensure!(found, "history cursor is not in this thread");
            let more = entries.len() > limit;
            entries.truncate(limit);
            let next = more.then(|| entries.last().unwrap()["itemId"].clone());
            Ok(serde_json::json!({"items":entries,"nextBefore":next,"order":"newestFirst"}))
        }).await?
    }

    pub(crate) async fn hydrate(&self, mut thread: Thread) -> Result<Thread> {
        if thread.history_archive.is_none() {
            return Ok(thread);
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            hydrate(&root, &mut thread)?;
            Ok(thread)
        })
        .await?
    }

    pub(crate) async fn archive_prefix(&self, thread: &mut Thread, count: usize) -> Result<()> {
        if count == 0 {
            return Ok(());
        }
        let mut remaining = count;
        let mut prefix = Vec::new();
        let mut tail = Vec::new();
        let last = thread.turns.len().saturating_sub(1);
        let mut removed_turns = 0;
        for (index, turn) in thread.turns.iter().enumerate() {
            if remaining == 0 {
                tail.push(turn.clone());
                continue;
            }
            let take = remaining.min(turn.items.len());
            if take > 0 || turn.items.is_empty() {
                let mut part = turn.clone();
                part.items.truncate(take);
                // 未知副作用仍需人工核验，不能被摘要和冷历史隐藏。
                anyhow::ensure!(!part.items.iter().any(|item| matches!(item, Item::DynamicToolCall { execution, .. }
                    if execution.outcome == ToolOutcome::Running || execution.hooks.iter().any(|h| h.outcome == ToolOutcome::Running) || (execution.inspection.is_none() && (execution.outcome == ToolOutcome::Unknown || execution.hooks.iter().any(|h| h.outcome == ToolOutcome::Unknown))))), "unresolved tool cannot be archived");
                prefix.push(part);
                remaining -= take;
            }
            if take < turn.items.len() || index == last {
                let mut part = turn.clone();
                part.items = part.items.into_iter().skip(take).collect();
                tail.push(part);
            } else {
                removed_turns += 1;
            }
        }
        anyhow::ensure!(
            remaining == 0,
            "history archive boundary exceeds current items"
        );
        let through_item_id = prefix
            .last()
            .and_then(|turn| turn.items.last())
            .context("empty archive prefix")?
            .id()
            .to_owned();
        let previous = thread.history_archive.clone();
        let bytes = serde_json::to_vec(&Segment {
            version: 1,
            previous: previous.clone(),
            turns: prefix,
            source_thread_ids: Vec::new(),
        })?;
        let size = bytes.len() as u64;
        let root = self.root.clone();
        let head = tokio::task::spawn_blocking(move || append_segment(&root, &bytes)).await??;
        thread.history_archive = Some(HistoryArchive {
            head,
            through_item_id,
            completed_turns: previous.as_ref().map_or(0, |p| p.completed_turns) + removed_turns,
            items: previous.as_ref().map_or(0, |p| p.items) + count as u64,
            bytes: previous.as_ref().map_or(0, |p| p.bytes) + size,
        });
        thread.turns = tail;
        Ok(())
    }

    pub(crate) async fn accepted_turn_inputs(
        &self,
        thread: &Thread,
    ) -> Result<Vec<areal_protocol::Input>> {
        let Some(current) = thread.turns.last() else {
            return Ok(Vec::new());
        };
        let mut accepted = AcceptedTurnInputs::new(current.id.clone());
        if accepted.scan(&thread.turns) || thread.history_archive.is_none() {
            return accepted.finish();
        }
        let mut cursor = thread.history_archive.clone();
        let root = self.root.clone();
        let permit = self.fork_reads.clone().acquire_owned().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut seen = std::collections::HashSet::new();
            while let Some(reference) = cursor {
                anyhow::ensure!(
                    seen.insert(reference.head.clone()),
                    "cyclic history archive"
                );
                let segment = read_segment(&root, &reference.head)?;
                if accepted.scan(&segment.turns) {
                    break;
                }
                cursor = segment.previous;
            }
            accepted.finish()
        })
        .await?
    }

    pub(crate) async fn history_item(&self, thread: &Thread, id: &str) -> Result<Option<Item>> {
        if let Some(history_seed) = thread.model_history_seed()
            && let Some(item) = self
                .read_fork_snapshot(&history_seed.snapshot_id)?
                .into_iter()
                .flat_map(|turn| turn.items.into_iter())
                .find(|item| item.id() == id)
        {
            return Ok(Some(item));
        }
        if let Some(item) = thread
            .turns
            .iter()
            .flat_map(|t| &t.items)
            .find(|item| item.id() == id)
        {
            return Ok(Some(item.clone()));
        }
        let root = self.root.clone();
        let id = id.to_owned();
        let mut cursor = thread.history_archive.clone();
        tokio::task::spawn_blocking(move || {
            let mut visited = std::collections::HashSet::new();
            while let Some(reference) = cursor {
                anyhow::ensure!(
                    visited.insert(reference.head.clone()),
                    "cyclic history archive"
                );
                let segment = read_segment(&root, &reference.head)?;
                if let Some(item) = segment
                    .turns
                    .into_iter()
                    .flat_map(|t| t.items)
                    .find(|item| item.id() == id)
                {
                    return Ok(Some(item));
                }
                cursor = segment.previous;
            }
            Ok(None)
        })
        .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn thread() -> Thread {
        let id = uuid::Uuid::new_v4().to_string();
        serde_json::from_value(json!({
            "id":id,"sessionId":id,"preview":"archive fixture","modelProvider":"fixture",
            "createdAt":1,"updatedAt":1,"status":{"type":"idle"},"cwd":"/fixture",
            "cliVersion":"test","source":"appServer","ephemeral":false,"turns":[]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn cold_rollover_keeps_model_prefix_and_originals_across_restart_and_policy_switch() {
        use crate::model::{HistoryThinking, project_history};
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut raw = thread();
        let r = "private synthetic content ".repeat(1024);
        let opaque = "fixture-only ciphertext";
        raw.turns.push(serde_json::from_value(json!({"id":"one","status":"completed","items":[
            {"type":"userMessage","id":"initial","content":[{"type":"text","text":"base requirement"}]},
            {"type":"modelContext","id":"rc0","value":{"type":"areal_request_context","messages":[{"role":"areal_context","text":"fixed snapshot"}]}},
            {"type":"agentMessage","id":"a","text":"visible"},
            {"type":"modelContext","id":"rs","value":{"type":"areal_response_output","items":[{"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":r}],"encrypted_content":opaque},{"type":"message","id":"msg","role":"assistant","content":[{"type":"output_text","text":"visible"}]}],"visibleMessageId":"a"}},
            {"type":"userMessage","id":"u2","content":[{"type":"text","text":"correction"}]},
            {"type":"agentMessage","id":"a2","text":"answer"},
            {"type":"modelContext","id":"rc","value":{"type":"chat_reasoning","reasoning_content":r}},
            {"type":"userMessage","id":"u3","content":[{"type":"text","text":"continue"}]}
        ]})).unwrap());
        let project = |snapshot: &Thread, store: &Store, policy| {
            let view = store.model_thread(snapshot, policy).unwrap();
            project_history(
                crate::history::history_with_tool_sources(view.as_ref(), store, None, None)
                    .unwrap(),
                policy,
            )
        };
        let expected_raw = serde_json::to_value(&raw).unwrap();
        let mut hot = raw.clone();
        store.archive_prefix(&mut hot, 4).await.unwrap();
        store.archive_prefix(&mut hot, 3).await.unwrap();
        store
            .save_encoded(&hot.id, encode(&hot).unwrap())
            .await
            .unwrap();
        drop(store);
        let store = Store::open(directory.path()).unwrap();
        let mut restored = store.read_thread_record(&hot.id).await.unwrap();
        assert!(restored.context_checkpoint.is_none());
        for policy in [
            HistoryThinking::Omit,
            HistoryThinking::Preserve,
            HistoryThinking::Omit,
        ] {
            assert_eq!(
                project(&restored, &store, policy),
                project(&raw, &store, policy)
            );
        }
        assert_eq!(
            serde_json::to_value(store.read_thread(&hot.id).await.unwrap()).unwrap(),
            expected_raw
        );
        let original = store.history_page(&restored, None, 16).await.unwrap();
        assert!(
            original["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["itemId"] == "rs")
        );
        let checkpoint=serde_json::from_value(json!({"throughItemId":"rs","summary":"real semantic checkpoint","compactions":1,"retainedInputs":[],"appReferenceSeen":false})).unwrap();
        restored.context_checkpoint = Some(checkpoint);
        raw.context_checkpoint = restored.context_checkpoint.clone();
        for policy in [HistoryThinking::Omit, HistoryThinking::Preserve] {
            assert_eq!(
                project(&restored, &store, policy),
                project(&raw, &store, policy)
            );
        }
        let compaction_source = store
            .context_source(restored, HistoryThinking::Omit)
            .unwrap();
        let restored_inputs = compaction_source
            .context_checkpoint
            .unwrap()
            .retained_inputs
            .unwrap();
        assert_eq!(
            restored_inputs
                .iter()
                .map(|i| i.item_id.as_str())
                .collect::<Vec<_>>(),
            ["initial"]
        );
    }

    #[tokio::test]
    async fn compaction_rereads_local_originals_in_order_without_turning_continuation_into_a_request()
     {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let mut hot = thread();
        let user = |id: &str| json!({"type":"userMessage","id":id,"content":[{"type":"text","text":format!("original {id}")}]});
        hot.turns.push(
            serde_json::from_value(
                json!({"id":"one","status":"completed","items":[user("objective"),user("later")]}),
            )
            .unwrap(),
        );
        hot.turns.push(serde_json::from_value(json!({"id":"two","status":"completed","goal":{"goalId":"goal","sequence":2,"origin":"continuation","predecessorTurnId":"one"},"items":[user("automatic control"),user("actual correction"),{"type":"agentMessage","id":"answer","text":"verified"}]})).unwrap());
        store.archive_prefix(&mut hot, 3).await.unwrap();
        store.archive_prefix(&mut hot, 1).await.unwrap();
        hot.context_checkpoint=Some(serde_json::from_value(json!({"throughItemId":"actual correction","summary":"existing","compactions":1,
            "retainedInputs":[{"itemId":"fork-source","content":[{"type":"text","text":"frozen source"}]},{"itemId":"actual correction","content":[{"type":"text","text":"older sparse copy"}]}]})).unwrap());
        let view = store
            .context_source(hot, crate::model::HistoryThinking::Omit)
            .unwrap();
        let rows = view.context_checkpoint.unwrap().retained_inputs.unwrap();
        assert_eq!(
            rows.iter().map(|i| i.item_id.as_str()).collect::<Vec<_>>(),
            ["fork-source", "objective", "later", "actual correction"]
        );
        assert!(
            matches!(&rows[3].content[0],areal_protocol::Input::Text{text,..} if text=="original actual correction")
        );
    }

    #[tokio::test]
    async fn own_usage_streams_latest_turn_receipts_across_pages_and_checks_original_hashes() {
        use areal_protocol::{ModelUsage, context::GenerationStats};
        let dir = tempfile::tempdir().unwrap();
        let engine = crate::Engine::open(
            dir.path(),
            Arc::new(crate::model::UnconfiguredModel),
            crate::Limits::default(),
        )
        .unwrap();
        let store = &engine.store;
        let mut hot = thread();
        let usage = |tokens| {
            Some(ModelUsage {
                input_tokens: tokens,
                cached_input_tokens: tokens / 2,
                output_tokens: tokens / 4,
            })
        };
        let generation = |output, duration, measured, unmeasured, known, missing| {
            Some(GenerationStats {
                output_tokens: output,
                duration_ms: duration,
                measured_requests: measured,
                unmeasured_requests: unmeasured,
                usage_requests: known,
                missing_usage_requests: missing,
            })
        };
        for (id, items, bill, stats) in [
            ("unknown", 1, None, generation(0, 0, 0, 1, 0, 2)),
            (
                "settled-cold",
                3,
                usage(400),
                generation(400, 400, 40, 40, 40, 40),
            ),
            (
                "changed-hot",
                3,
                usage(800),
                generation(800, 800, 80, 80, 80, 80),
            ),
            ("missing-generation", 1, usage(8), None),
        ] {
            let rows = (0..items).map(|i| json!({"type":"agentMessage","id":format!("{id}_{i}"),"text":"record body"})).collect::<Vec<_>>();
            let mut turn: Turn =
                serde_json::from_value(json!({"id":id,"status":"completed","items":rows})).unwrap();
            turn.usage = bill;
            turn.generation = stats;
            hot.turns.push(turn);
        }
        store.archive_prefix(&mut hot, 2).await.unwrap();
        let first = hot.history_archive.as_ref().unwrap().head.clone();
        assert_eq!(hot.turns[0].id, "settled-cold");
        hot.turns[0].usage = usage(12);
        hot.turns[0].generation = generation(3, 7, 1, 0, 1, 1);
        store.archive_prefix(&mut hot, 3).await.unwrap();
        assert_eq!(hot.turns[0].id, "changed-hot");
        store.archive_prefix(&mut hot, 1).await.unwrap();
        hot.turns[0].usage = usage(28);
        hot.turns[0].generation = generation(7, 20, 2, 1, 2, 0);
        let actual = engine.session_usage(&hot).await.unwrap();
        let full = store.hydrate(hot.clone()).await.unwrap();
        {
            let _occupied = store.fork_reads.clone().try_acquire_many_owned(2).unwrap();
            let via_full = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                engine.session_usage(&full),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(actual, via_full);
        }
        assert_eq!(
            actual,
            json!({"scope":"ownTurns","knownTurns":3,"unknownTurns":1,"partialTurns":2,
            "usage":{"inputTokens":48,"cachedInputTokens":24,"outputTokens":12},
            "generation":{"outputTokens":10,"durationMs":27,"measuredRequests":3,"unmeasuredRequests":2,"usageRequests":3,"missingUsageRequests":3}})
        );
        hot.turns[0].usage = None;
        hot.turns[0].generation = None;
        let latest = engine.session_usage(&hot).await.unwrap();
        assert_eq!(
            latest,
            engine
                .session_usage(&store.hydrate(hot.clone()).await.unwrap())
                .await
                .unwrap()
        );
        assert_eq!(
            (
                latest["knownTurns"].as_u64(),
                latest["unknownTurns"].as_u64()
            ),
            (Some(2), Some(2))
        );
        assert_eq!(latest["usage"]["inputTokens"], 20);
        // 只改变被忽略的空白，业务字段仍可解析，但整段 SHA 必须失败。
        std::io::Write::write_all(
            &mut OpenOptions::new()
                .append(true)
                .open(store.root().join("history").join(first))
                .unwrap(),
            b"\n",
        )
        .unwrap();
        assert!(
            engine
                .session_usage(&hot)
                .await
                .unwrap_err()
                .to_string()
                .contains("integrity check failed")
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn segments_restore_split_turns_page_originals_and_keep_blobs() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let blob = store
            .save_blob("text/plain".into(), b"original evidence".to_vec())
            .await
            .unwrap();
        let mut hot = thread();
        for n in 0..3 {
            hot.turns.push(serde_json::from_value(json!({"id":format!("turn{n}"),"status":"completed","items":[
                {"type":"userMessage","id":format!("user{n}"),"content":[{"type":"text","text":format!("original {n}")}]},
                {"type":"modelContext","id":format!("context{n}"),"value":{"reference":blob.uri}},
                {"type":"agentMessage","id":format!("answer{n}"),"text":"recorded"}
            ]})).unwrap());
        }
        let original = serde_json::to_value(&hot).unwrap();
        store.archive_prefix(&mut hot, 2).await.unwrap();
        store.archive_prefix(&mut hot, 5).await.unwrap();
        assert_eq!(hot.turns.len(), 1);
        assert_eq!(hot.turns[0].items.len(), 2);
        assert_eq!(hot.history_archive.as_ref().unwrap().items, 7);
        store
            .save_encoded(&hot.id, encode(&hot).unwrap())
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(store.read_thread(&hot.id).await.unwrap()).unwrap(),
            original
        );
        let mut cursor = None;
        let mut ids = Vec::new();
        loop {
            let page = store.history_page(&hot, cursor, 2).await.unwrap();
            ids.extend(
                page["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|i| i["itemId"].as_str().unwrap().to_owned()),
            );
            cursor = page["nextBefore"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(
            ids,
            [
                "answer2", "context2", "user2", "answer1", "context1", "user1", "answer0",
                "context0", "user0"
            ]
        );
        assert!(store.history_item(&hot, "user0").await.unwrap().is_some());
        assert!(
            store
                .history_item(&thread(), "user0")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .history_page(&hot, Some("foreign".into()), 2)
                .await
                .is_err()
        );
        store.collect_blob_files().await.unwrap();
        assert!(
            directory
                .path()
                .join("blobs")
                .join(blob.uri.rsplit('/').next().unwrap())
                .exists()
        );
        drop(store);
        let store = Store::open(directory.path()).unwrap();
        let restored = store.load(1, 0).unwrap().pop().unwrap();
        assert_eq!(
            serde_json::to_value(store.hydrate(restored).await.unwrap()).unwrap(),
            original
        );
        let head = hot.history_archive.as_ref().unwrap().head.clone();
        std::fs::write(directory.path().join("history").join(head), b"corrupt").unwrap();
        assert!(store.load(1, 0).is_err());
    }

    #[tokio::test]
    async fn unresolved_effects_cannot_move_out_of_hot_state() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        for outcome in ["running", "unknown"] {
            let mut hot = thread();
            hot.turns.push(serde_json::from_value(json!({"id":"turn","status":"failed","items":[
                {"type":"dynamicToolCall","id":"tool","tool":"write","arguments":{},"callId":"call","status":"completed",
                    "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation","outcome":outcome}}
            ]})).unwrap());
            assert!(store.archive_prefix(&mut hot, 1).await.is_err());
            assert!(hot.history_archive.is_none());
            assert_eq!(hot.turns[0].items.len(), 1);
        }
    }
    #[tokio::test]
    async fn snapshot_pages_bound_blocking_work_without_blocking_control() {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(root.path()).unwrap());
        let (snapshot, _) = store
            .write_fork_snapshot(vec![], vec![], 1024)
            .await
            .unwrap();
        let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut tasks = Vec::new();
        for index in 0..3 {
            let store = store.clone();
            let snapshot = snapshot.clone();
            let gate = gate.clone();
            let entered_tx = entered_tx.clone();
            tasks.push(tokio::spawn(async move {
                store
                    .fork_snapshot_page(snapshot, move |_, _| {
                        entered_tx.send(index).unwrap();
                        let (lock, ready) = &*gate;
                        let mut released = lock.lock().unwrap();
                        while !*released {
                            released = ready.wait(released).unwrap();
                        }
                        Ok(index)
                    })
                    .await
            }));
        }
        let mut cancelled = usize::MAX;
        let observed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            cancelled = entered_rx.recv().await.unwrap();
            entered_rx.recv().await.unwrap();
            // 接收任务取消不能提前释放仍在运行的 blocking 工作所持名额。
            tasks[cancelled].abort();
            tokio::time::timeout(std::time::Duration::from_millis(100), entered_rx.recv())
                .await
                .is_err()
        })
        .await;
        // 无论断言结果如何先释放本测试拥有的 blocking 任务。
        let (lock, ready) = &*gate;
        *lock.lock().unwrap() = true;
        ready.notify_all();
        for (index, task) in tasks.into_iter().enumerate() {
            let result = task.await;
            if index == cancelled {
                assert!(result.unwrap_err().is_cancelled());
            } else {
                result.unwrap().unwrap();
            }
        }
        assert!(
            observed.unwrap_or(false),
            "snapshot reads must leave the async executor responsive and admit at most two blocking jobs"
        );
    }

    #[tokio::test]
    async fn split_turn_cold_rollover_projects_settled_turn_status_in_own_history_and_observe() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut hot = thread();
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "split-turn",
                "status": "inProgress",
                "items": [
                    {"type": "userMessage", "id": "u0", "content": [{"type": "text", "text": "check"}]},
                    {"type": "agentMessage", "id": "a0", "text": "reading"},
                    {
                        "type": "dynamicToolCall",
                        "id": "t0",
                        "callId": "c0",
                        "tool": "read_file",
                        "arguments": {"path": "notes.txt"},
                        "status": "completed",
                        "success": true,
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op0", "outcome": "succeeded"},
                        "contentItems": [{"type": "inputText", "text": "x".repeat(2048)}]
                    },
                    {"type": "agentMessage", "id": "a1", "text": "done"}
                ]
            }))
            .unwrap(),
        );
        // 模拟运行中热记录滚动：前 3 项落入冷段时 Turn 仍为 inProgress，随后本轮正常结束。
        store.archive_prefix(&mut hot, 3).await.unwrap();
        hot.turns[0].status = areal_protocol::TurnStatus::Completed;
        hot.turns[0].completed_at = Some(42);
        hot.turns[0].usage = Some(areal_protocol::ModelUsage {
            input_tokens: 100,
            cached_input_tokens: 80,
            output_tokens: 10,
        });

        let own = store
            .own_history_page(hot.clone(), "owner".into(), None, 65536, None, None, false)
            .await
            .unwrap();
        let rows = own["data"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert!(
            rows.iter()
                .all(|row| row["sourceTurnStatus"] == "completed")
        );
        assert_eq!(rows[0]["turn"]["status"], "completed");
        assert_eq!(rows[0]["turn"]["usage"]["inputTokens"], 100);

        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        let observed = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                None,
                65536,
                Some(envelope),
                None,
                true,
            )
            .await
            .unwrap();
        let turns = observed["thread"]["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0]["status"], "completed");
        assert_eq!(turns[0]["items"][2]["type"], "historyDeferred");

        // 即使冷滚动带走了最后一项且热尾部随后以空 items 结算，只读观察仍须看到终态。
        let mut empty_tail = hot;
        store.archive_prefix(&mut empty_tail, 1).await.unwrap();
        assert!(empty_tail.turns[0].items.is_empty());
        empty_tail.turns[0].status = areal_protocol::TurnStatus::Interrupted;
        empty_tail.turns[0].error = Some(areal_protocol::TurnError {
            message: "interrupted after rollover".into(),
            outcome: None,
        });
        let settled = store
            .own_history_page(
                empty_tail.clone(),
                "owner".into(),
                None,
                65536,
                None,
                None,
                false,
            )
            .await
            .unwrap();
        assert!(
            settled["data"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["sourceTurnStatus"] == "interrupted")
        );
        // 后续轮次使唯一的终态头也进入冷段；它只属于原轮，不能套到相邻轮次。
        empty_tail.turns.push(
            serde_json::from_value(json!({
                "id": "later", "status": "completed",
                "items": [
                    {"type":"userMessage","id":"u1","content":[]},
                    {"type":"agentMessage","id":"a2","text":"later reply"}
                ]
            }))
            .unwrap(),
        );
        store.archive_prefix(&mut empty_tail, 1).await.unwrap();
        let both = store
            .own_history_page(empty_tail, "owner".into(), None, 65536, None, None, false)
            .await
            .unwrap();
        let rows = both["data"].as_array().unwrap();
        assert_eq!(rows.len(), 6);
        assert_eq!(
            rows[0]["turn"]["error"]["message"],
            "interrupted after rollover"
        );
        assert_eq!(rows[0]["turn"]["completedAt"], 42);
        assert_eq!(rows[0]["turn"]["usage"]["cachedInputTokens"], 80);
        assert!(
            rows[..4]
                .iter()
                .all(|row| row["sourceTurnStatus"] == "interrupted")
        );
        assert!(
            rows[4..]
                .iter()
                .all(|row| row["sourceTurnStatus"] == "completed")
        );
        assert!(rows[4]["turn"]["error"].is_null());
    }

    #[tokio::test]
    async fn conversation_observation_keeps_scheduled_task_cards_inline() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut hot = thread();
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "turn-1",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "id": "u0", "content": []},
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-read",
                        "callId": "c-read",
                        "tool": "fs_read",
                        "arguments": {"path": "README.md"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "hello"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op0", "outcome": "succeeded"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-create",
                        "callId": "c-create",
                        "tool": "scheduled_task_create",
                        "arguments": {"objective": "daily check"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "{\"task\":{\"id\":\"task-1\",\"mode\":\"scheduled\",\"objective\":\"daily check\"},\"receipt\":{\"requestId\":\"req-1\",\"method\":\"areal/task/create\"}}"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op1", "outcome": "succeeded"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-update",
                        "callId": "c-update",
                        "tool": "scheduled_task_update",
                        "arguments": {"taskId": "task-1"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "{\"task\":{\"id\":\"task-1\",\"mode\":\"scheduled\",\"objective\":\"daily check\"},\"receipt\":{\"requestId\":\"req-2\",\"method\":\"areal/task/update\"}}"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op2", "outcome": "succeeded"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-control",
                        "callId": "c-control",
                        "tool": "scheduled_task_control",
                        "arguments": {"taskId": "task-1"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "{\"task\":{\"id\":\"task-1\",\"mode\":\"scheduled\",\"objective\":\"daily check\"},\"receipt\":{\"requestId\":\"req-3\",\"method\":\"areal/task/pause\"}}"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op3", "outcome": "succeeded"}
                    },
                    {"type": "agentMessage", "id": "a0", "text": "saved"}
                ]
            }))
            .unwrap(),
        );
        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        let observed = store
            .own_history_page(hot, "owner".into(), None, 65536, Some(envelope), None, true)
            .await
            .unwrap();
        let items = observed["thread"]["turns"][0]["items"].as_array().unwrap();
        assert_eq!(items[1]["type"], "historyDeferred");
        assert_eq!(items[2]["type"], "dynamicToolCall");
        assert_eq!(items[2]["tool"], "scheduled_task_create");
        assert_eq!(items[3]["type"], "dynamicToolCall");
        assert_eq!(items[3]["tool"], "scheduled_task_update");
        assert_eq!(items[4]["type"], "dynamicToolCall");
        assert_eq!(items[4]["tool"], "scheduled_task_control");
    }

    #[tokio::test]
    async fn conversation_observation_defers_overflowing_unsealed_in_progress_items() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut hot = thread();
        // 复现真实故障：进行中回合内父子并发 tool call（edit_files + fs_create）各自小于 128 KiB，
        // 但二者加上会话元数据超过 128 KiB 页面预算；均未封存，不能因无法在未封存条目间分页而返回 HISTORY_BUDGET_TOO_SMALL。
        let edit_payload = "e".repeat(52 * 1024);
        let create_payload = "c".repeat(90 * 1024);
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "turn-active",
                "status": "inProgress",
                "items": [
                    {"type": "userMessage", "id": "u0", "content": [{"type": "text", "text": "build popup book"}]},
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-done",
                        "callId": "call-done",
                        "tool": "fs_create",
                        "arguments": {"path": "index.html"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "ok"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op0", "outcome": "succeeded"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-parent",
                        "callId": "call-parent",
                        "tool": "edit_files",
                        "arguments": {"path": "scene.js", "content": edit_payload},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op1", "outcome": "running", "startedAtMs": 1000, "backend": "native"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-child",
                        "callId": "call-child",
                        "tool": "fs_create",
                        "arguments": {"path": "scene.js", "content": create_payload},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op2", "outcome": "running", "startedAtMs": 2000, "backend": "runtime"}
                    }
                ]
            }))
            .unwrap(),
        );
        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        let budget = 128 * 1024;
        let observed = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                None,
                budget,
                Some(envelope),
                None,
                true,
            )
            .await
            .expect("concurrent in-progress items exceeding page budget must still be observable");
        assert!(serde_json::to_vec(&observed).unwrap().len() <= budget);
        let items = observed["thread"]["turns"][0]["items"].as_array().unwrap();
        // 两个未封存的进行中工具调用必须都保留在首屏中（不可丢失），体积超限时最大项折叠为带预览的 historyDeferred。
        assert!(items.iter().any(|item| item["id"] == "tc-parent"));
        let child = items.iter().find(|item| item["id"] == "tc-child").unwrap();
        assert_eq!(child["type"], "historyDeferred");
        assert_eq!(child["originalType"], "dynamicToolCall");
        assert_eq!(child["preview"]["tool"], "fs_create");
        assert_eq!(child["preview"]["status"], "inProgress");
        assert_eq!(child["preview"]["arguments"]["path"], "scene.js");

        // 折叠后的未封存条目必须支持通过 fragment cursor 按原样读回完整正文。
        let fragment_cursor = child["cursor"].as_str().unwrap().to_owned();
        let mut cursor = Some(fragment_cursor);
        let mut assembled = String::new();
        while let Some(next) = cursor {
            let page = store
                .own_history_page(
                    hot.clone(),
                    "owner".into(),
                    Some(next),
                    budget,
                    None,
                    None,
                    true,
                )
                .await
                .unwrap();
            let frag = &page["data"][0]["fragment"];
            assembled.push_str(frag["text"].as_str().unwrap());
            cursor = page["nextCursor"].as_str().map(str::to_owned);
        }
        let decoded: serde_json::Value = serde_json::from_str(&assembled).unwrap();
        assert_eq!(decoded["item"]["id"], "tc-child");
        assert_eq!(decoded["item"]["arguments"]["content"], create_payload);
    }

    #[tokio::test]
    async fn unsealed_prefix_overflow_paginates_older_sealed_items_and_strips_preview_when_tight() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        let mut hot = thread();
        let sealed_blob_a = "s".repeat(12 * 1024);
        let sealed_blob_b = "t".repeat(12 * 1024);
        let msg_blob = "m".repeat(12 * 1024);
        let tool_a_blob = "a".repeat(12 * 1024);
        let tool_b_blob = "b".repeat(12 * 1024);
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "turn-0",
                "status": "completed",
                "items": [
                    {"type": "userMessage", "id": "u-old", "content": [{"type": "text", "text": sealed_blob_a}]},
                    {"type": "agentMessage", "id": "a-old", "text": sealed_blob_b}
                ]
            }))
            .unwrap(),
        );
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "turn-1",
                "status": "inProgress",
                "items": [
                    {"type": "userMessage", "id": "u-active", "content": [{"type": "text", "text": "active prompt"}]},
                    {"type": "agentMessage", "id": "a-live", "text": msg_blob},
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-live-a",
                        "callId": "call-a",
                        "tool": "edit_files",
                        "arguments": {"path": "a.js", "content": tool_a_blob},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op-a", "outcome": "running"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-live-b",
                        "callId": "call-b",
                        "tool": "fs_create",
                        "arguments": {"path": "b.js", "content": tool_b_blob},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op-b", "outcome": "running"}
                    }
                ]
            }))
            .unwrap(),
        );
        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        // 预算足够容纳单个未封存项，但不足以容纳 3 个未封存项合集，也不足以放进旧的已封存项。
        let budget = 20 * 1024;
        let observed = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                None,
                budget,
                Some(envelope.clone()),
                None,
                true,
            )
            .await
            .expect("multi-item unsealed prefix must shrink and paginate cleanly");
        assert!(serde_json::to_vec(&observed).unwrap().len() <= budget);
        let first_page_ids: Vec<&str> = observed["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        for unsealed_id in ["a-live", "tc-live-a", "tc-live-b"] {
            assert!(
                first_page_ids.contains(&unsealed_id),
                "unsealed item {unsealed_id} must stay in page 0: {first_page_ids:?}"
            );
        }
        // 沿 nextCursor 续读剩余全部已封存历史，不得丢失也不得重复。
        let mut cursor = observed["history"]["nextCursor"]
            .as_str()
            .map(str::to_owned);
        assert!(
            cursor.is_some(),
            "older sealed items must be paginated via nextCursor"
        );
        let mut seen: Vec<String> = first_page_ids.iter().map(|s| (*s).to_owned()).collect();
        while let Some(next) = cursor {
            let page = store
                .own_history_page(
                    hot.clone(),
                    "owner".into(),
                    Some(next),
                    budget,
                    None,
                    None,
                    true,
                )
                .await
                .unwrap();
            assert!(serde_json::to_vec(&page).unwrap().len() <= budget);
            for row in page["data"].as_array().unwrap() {
                let id = row["sourceItemId"].as_str().unwrap().to_owned();
                assert!(!seen.contains(&id), "duplicate item across pages: {id}");
                seen.push(id);
            }
            cursor = page["nextCursor"].as_str().map(str::to_owned);
        }
        for expected in [
            "u-old",
            "a-old",
            "u-active",
            "a-live",
            "tc-live-a",
            "tc-live-b",
        ] {
            assert!(
                seen.iter().any(|id| id == expected),
                "missing {expected} in {seen:?}"
            );
        }

        // bounded 模式（conversation = false）同样不得报错，且不附带 preview。
        let bounded = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                None,
                budget,
                Some(envelope.clone()),
                None,
                false,
            )
            .await
            .unwrap();
        for item in bounded["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
        {
            if item["type"] == "historyDeferred" {
                assert!(item.get("preview").is_none());
            }
        }

        // 极限预算：3 个带 preview 的 historyDeferred 放不下，剥离 preview 后可成功返回。
        let long_path = "p".repeat(500);
        let mut tight = thread();
        tight.turns.push(
            serde_json::from_value(json!({
                "id": "turn-tight",
                "status": "inProgress",
                "items": [
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-tight-1",
                        "callId": "c1",
                        "tool": "fs_create",
                        "arguments": {"path": long_path, "content": "x".repeat(4000)},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op1", "outcome": "running"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-tight-2",
                        "callId": "c2",
                        "tool": "fs_create",
                        "arguments": {"path": long_path, "content": "y".repeat(4000)},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op2", "outcome": "running"}
                    },
                    {
                        "type": "dynamicToolCall",
                        "id": "tc-tight-3",
                        "callId": "c3",
                        "tool": "fs_create",
                        "arguments": {"path": long_path, "content": "z".repeat(4000)},
                        "status": "inProgress",
                        "contentItems": [],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op3", "outcome": "running"}
                    }
                ]
            }))
            .unwrap(),
        );
        let mut tight_envelope = json!({"thread": tight});
        tight_envelope["thread"]["turns"] = json!([]);
        let envelope_bytes = serde_json::to_vec(&tight_envelope).unwrap().len();
        // 给足够容纳 3 个裸 historyDeferred 但放不下 3 个带 500B path preview 的预算。
        let tight_budget = envelope_bytes + 3200;
        let shrunk = store
            .own_history_page(
                tight,
                "owner".into(),
                None,
                tight_budget,
                Some(tight_envelope),
                None,
                true,
            )
            .await
            .expect("tight budget must fall back to stripping preview on unsealed deferred items");
        assert!(serde_json::to_vec(&shrunk).unwrap().len() <= tight_budget);
        let shrunk_items = shrunk["thread"]["turns"][0]["items"].as_array().unwrap();
        assert_eq!(shrunk_items.len(), 3);
        assert!(
            shrunk_items
                .iter()
                .all(|item| item["type"] == "historyDeferred")
        );
        assert!(
            shrunk_items
                .iter()
                .any(|item| item.get("preview").is_none())
        );
    }

    #[tokio::test]
    async fn deferred_fs_stat_preview_preserves_structured_error_code_only() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let mut hot = thread();
        let long_message = format!(
            "filesystem operation failed: No such file or directory ({})",
            "x".repeat(40 * 1024)
        );
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "turn-1",
                "status": "completed",
                "items": [
                    {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "check"}]},
                    {
                        "id": "stat-missing",
                        "type": "dynamicToolCall",
                        "callId": "call-missing",
                        "tool": "fs_stat",
                        "arguments": {"path": "src/AGENTS.md"},
                        "status": "failed",
                        "success": false,
                        "contentItems": [{
                            "type": "inputText",
                            "text": json!({
                                "error": {
                                    "code": "NOT_FOUND",
                                    "message": long_message
                                },
                                "turnElapsedSeconds": 13
                            }).to_string()
                        }],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op1", "outcome": "failed"}
                    },
                    {
                        "id": "stat-ok",
                        "type": "dynamicToolCall",
                        "callId": "call-ok",
                        "tool": "fs_stat",
                        "arguments": {"path": "src/math.ts"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "{\"exists\":true}"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op2", "outcome": "succeeded"}
                    },
                    {"id": "a1", "type": "agentMessage", "text": "done"}
                ]
            }))
            .unwrap(),
        );
        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        let observed = store
            .own_history_page(
                hot,
                "owner".into(),
                None,
                32 * 1024,
                Some(envelope),
                None,
                true,
            )
            .await
            .unwrap();
        let items = observed["thread"]["turns"][0]["items"].as_array().unwrap();
        let missing = items
            .iter()
            .find(|item| item["id"] == "stat-missing")
            .unwrap();
        assert_eq!(missing["type"], "historyDeferred");
        assert_eq!(missing["preview"]["tool"], "fs_stat");
        assert_eq!(missing["preview"]["success"], false);
        let text = missing["preview"]["contentItems"][0]["text"]
            .as_str()
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed, json!({"error": {"code": "NOT_FOUND"}}));

        let ok = items.iter().find(|item| item["id"] == "stat-ok").unwrap();
        assert_eq!(ok["type"], "historyDeferred");
        assert!(ok["preview"]["contentItems"].is_null());
    }

    #[tokio::test]
    async fn conversation_page_trims_bulk_model_trace_while_preserving_compaction_retry_and_execution_trace()
     {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let mut hot = thread();
        let mut activities = Vec::new();
        for index in 0..450 {
            activities.push(json!({
                "id": format!("model-{index}"),
                "kind": "model",
                "label": "qwen38-individual-rl-multiview107-r5-s9-mtp",
                "callId": null,
                "logicalId": format!("logical-{index}"),
                "afterItemId": "tool-ok",
                "startedAtMs": 1_796_362_700_000_u64 + index as u64 * 1000,
                "completedAtMs": 1_796_362_700_500_u64 + index as u64 * 1000,
                "durationMs": 500,
                "firstContentMs": 100,
                "usage": {"inputTokens": 90000, "cachedInputTokens": 80000, "outputTokens": 500},
                "status": "completed",
                "error": null
            }));
        }
        activities.push(json!({
            "id": "approval-1",
            "kind": "approvalWait",
            "label": "等待用户响应",
            "afterItemId": "tool-ok",
            "startedAtMs": 1_796_363_000_000_u64,
            "completedAtMs": 1_796_363_005_000_u64,
            "durationMs": 5000,
            "status": "completed"
        }));
        activities.push(json!({
            "id": "compact-1",
            "kind": "compaction",
            "label": "上下文压缩",
            "afterItemId": "tool-ok",
            "startedAtMs": 1_796_363_100_000_u64,
            "completedAtMs": 1_796_363_120_000_u64,
            "durationMs": 20000,
            "status": "completed"
        }));
        activities.push(json!({
            "id": "retry-wait-1",
            "kind": "retryWait",
            "label": "等待重试",
            "logicalId": "logical-retry",
            "afterItemId": "tool-ok",
            "startedAtMs": 1_796_363_200_000_u64,
            "completedAtMs": 1_796_363_202_000_u64,
            "durationMs": 2000,
            "retryDelayMs": 2000,
            "status": "completed"
        }));
        activities.push(json!({
            "id": "retry-model-1",
            "kind": "model",
            "label": "qwen38-individual-rl-multiview107-r5-s9-mtp",
            "logicalId": "logical-retry",
            "afterItemId": "tool-ok",
            "startedAtMs": 1_796_363_202_000_u64,
            "completedAtMs": 1_796_363_205_000_u64,
            "durationMs": 3000,
            "status": "completed"
        }));
        hot.turns.clear();
        hot.turns.push(
            serde_json::from_value(json!({
                "id": "long-turn",
                "status": "interrupted",
                "startedAt": 1_796_362_700,
                "completedAt": 1_796_368_437,
                "durationMs": 5_737_370,
                "trace": {
                    "startedAtMs": 1_796_362_700_000_u64,
                    "queuedAtMs": 1_796_362_699_900_u64,
                    "queueDurationMs": 100,
                    "activities": activities
                },
                "items": [
                    {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "go"}]},
                    {
                        "id": "tool-ok",
                        "type": "dynamicToolCall",
                        "callId": "call-ok",
                        "tool": "read_file",
                        "arguments": {"path": "README.md"},
                        "status": "completed",
                        "success": true,
                        "contentItems": [{"type": "inputText", "text": "hello world"}],
                        "execution": {"runtimeEpoch": "e", "scopeId": "s", "operationId": "op1", "outcome": "succeeded"}
                    },
                    {"id": "c1", "type": "agentMessage", "phase": "commentary", "text": "progress"}
                ]
            }))
            .unwrap(),
        );
        let mut envelope = json!({"thread": hot});
        envelope["thread"]["turns"] = json!([]);
        let budget = 128 * 1024;
        assert!(
            serde_json::to_vec(&hot.turns[0].trace.activities)
                .unwrap()
                .len()
                > budget
        );
        let observed = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                None,
                budget,
                Some(envelope),
                None,
                true,
            )
            .await
            .expect("trimmed conversation must fit the first page");
        assert!(serde_json::to_vec(&observed).unwrap().len() <= budget);
        let projected = observed["thread"]["turns"][0]["trace"]["activities"]
            .as_array()
            .unwrap();
        let kept: Vec<&str> = projected
            .iter()
            .map(|activity| activity["id"].as_str().unwrap())
            .collect();
        // 重试虽已完成却没有用量，历史上下文仍需最后一次有用量的请求。
        assert_eq!(
            kept,
            ["model-449", "compact-1", "retry-wait-1", "retry-model-1"]
        );
        assert_eq!(projected[0]["usage"]["inputTokens"], 90000);
        assert_eq!(projected[0]["usage"]["outputTokens"], 500);
        assert!(projected[3]["usage"].is_null());

        // 展开被折叠的 tool-ok 分片详情仍能命中同一 version，不触发 HISTORY_ITEM_CHANGED。
        let deferred = observed["thread"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "tool-ok" && item["type"] == "historyDeferred")
            .unwrap();
        let detail = store
            .own_history_page(
                hot.clone(),
                "owner".into(),
                Some(deferred["cursor"].as_str().unwrap().into()),
                budget,
                None,
                None,
                false,
            )
            .await
            .expect("deferred tool fragment read must match version");
        assert_eq!(detail["data"][0]["sourceItemId"], "tool-ok");

        // 执行轨迹视图（conversation=false）继续保留完整的原始 trace 活动。
        let trace_page = store
            .own_history_page(hot, "owner".into(), None, 512 * 1024, None, None, false)
            .await
            .unwrap();
        assert_eq!(
            trace_page["data"][0]["turn"]["trace"]["activities"]
                .as_array()
                .unwrap()
                .len(),
            454
        );
    }
}
