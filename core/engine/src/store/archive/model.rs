//! 冷历史的模型视图。缓存只保存不可变分段的可回放副本，原文读取始终校验原分段。
use super::*;
use crate::model::HistoryThinking;
use std::{borrow::Cow, collections::VecDeque};

const CACHE_BYTES: usize = 8 * 1024 * 1024;
// 与单个合法冷分段使用同一上界，不能把重启或 Provider 切换变成无界内存读取。
const VIEW_BYTES: usize = MAX_SEGMENT_BYTES as usize;
// 模型配置接受的最大请求是 128 MiB；仅历史推理本身已经超出该值时，任何完整请求都不能发送。
const MAX_REPLAY_REASONING_BYTES: usize = 128 * 1024 * 1024;
#[derive(Debug, thiserror::Error)]
pub(crate) enum ModelArchiveLimit {
    #[error("archived model metadata exceeds its bounded replay working set")]
    Metadata,
    #[error("archived thinking needs at least {0} request bytes")]
    Reasoning(usize),
}

pub(crate) struct ColdModelView {
    head: Option<String>,
    checkpoint: Option<String>,
    cursor: Option<HistoryArchive>,
    pages: Vec<Arc<ModelPage>>,
    base_bytes: usize,
    thinking_bytes: usize,
}
impl ColdModelView {
    pub(crate) fn matches(&self, thread: &Thread) -> bool {
        self.head.as_deref() == thread.history_archive.as_ref().map(|r| r.head.as_str())
            && self.checkpoint.as_deref()
                == thread
                    .context_checkpoint
                    .as_ref()
                    .map(|c| c.through_item_id.as_str())
    }
    pub(crate) fn apply<'a>(&self, thread: &'a Thread) -> Cow<'a, Thread> {
        if self.pages.is_empty() {
            return Cow::Borrowed(thread);
        }
        let mut view = thread.clone();
        let mut turns = Vec::new();
        for page in self.pages.iter().rev() {
            merge_turns(&mut turns, page.turns.clone());
        }
        merge_turns(&mut turns, std::mem::take(&mut view.turns));
        view.turns = turns;
        view.history_archive = self.cursor.clone();
        Cow::Owned(view)
    }
}

#[derive(Default)]
pub(in crate::store) struct ModelPageCache {
    entries: VecDeque<((String, HistoryThinking), Arc<ModelPage>)>,
    bytes: usize,
}
struct ModelPage {
    previous: Option<HistoryArchive>,
    turns: Vec<Turn>,
    bytes: usize,
    base_bytes: usize,
    thinking_bytes: usize,
}

fn omit_thinking(turns: &mut [Turn]) {
    for item in turns.iter_mut().flat_map(|turn| &mut turn.items) {
        match item {
            Item::AgentMessage { text, .. } => {
                if let Some(visible) = crate::model::without_inline_thinking(text) {
                    *text = visible.to_owned();
                }
            }
            Item::Reasoning {
                content, summary, ..
            } => {
                *content = Vec::new();
                *summary = Vec::new();
            }
            Item::ModelContext { value, .. } => match value["type"].as_str() {
                Some("chat_reasoning" | "reasoning") => {
                    let kind = value["type"].take();
                    *value = serde_json::json!({"type":kind});
                }
                Some("areal_response_output") => {
                    if let Some(items) = value["items"].as_array_mut() {
                        items.retain(|item| item["type"] != "reasoning");
                        items.shrink_to_fit();
                        for item in items {
                            crate::model::omit_inline_response_thinking(item);
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
}

fn normalize_model_turns(turns: &mut [Turn], policy: HistoryThinking) {
    if policy == HistoryThinking::Omit {
        omit_thinking(turns);
        return;
    }
    // Responses 原生输出是该轮回放的唯一来源。展示摘要从来不用于历史推理回放。
    for turn in turns {
        let mut native = std::collections::HashSet::new();
        let mut current = None;
        for item in &turn.items {
            match item {
                Item::AgentMessage { id, .. } => current = Some(id),
                Item::ModelContext { value, .. } if value["type"] == "areal_response_output" => {
                    if let Some(id) = current {
                        native.insert(id.clone());
                    }
                }
                _ => {}
            }
        }
        let mut native_completion = false;
        for item in &mut turn.items {
            match item {
                Item::AgentMessage { id, .. } => native_completion = native.contains(id),
                Item::Reasoning {
                    summary, content, ..
                } => {
                    *summary = Vec::new();
                    if native_completion {
                        *content = Vec::new();
                    } else if content.len() > 1 {
                        let joined = content.concat();
                        *content = if joined.is_empty() {
                            Vec::new()
                        } else {
                            vec![joined]
                        };
                    }
                }
                Item::ModelContext { value, .. } if value["type"] == "chat_reasoning" => {
                    let text = value["reasoning_content"].take();
                    *value = if !native_completion && text.as_str().is_some_and(|s| !s.is_empty()) {
                        serde_json::json!({"type":"chat_reasoning","reasoning_content":text})
                    } else {
                        serde_json::json!({"type":"chat_reasoning"})
                    };
                }
                _ => {}
            }
        }
    }
}

fn replay_cost(turns: &[Turn], policy: HistoryThinking, bytes: usize) -> Result<(usize, usize)> {
    if policy == HistoryThinking::Omit {
        return Ok((bytes.saturating_add(256), 0));
    }
    let mut base = turns.to_vec();
    omit_thinking(&mut base);
    let base_bytes = serde_json::to_vec(&base)?.len();
    drop(base);
    let canonical = turns
        .iter()
        .flat_map(|t| &t.items)
        .filter_map(|item| {
            if let Item::ModelContext { value, .. } = item
                && value["type"] == "areal_response_output"
            {
                value["visibleMessageId"].as_str()
            } else {
                None
            }
        })
        .collect::<std::collections::HashSet<_>>();
    let inline_bytes = |text: &str| {
        crate::model::without_inline_thinking(text).map_or(0, |visible| text.len() - visible.len())
    };
    let mut thinking_bytes = 0usize;
    for item in turns.iter().flat_map(|turn| &turn.items) {
        let size = match item {
            Item::AgentMessage { id, text, .. } if !canonical.contains(id.as_str()) => {
                inline_bytes(text)
            }
            Item::Reasoning { content, .. } => content.iter().map(String::len).sum(),
            Item::ModelContext { value, .. } if value["type"] == "chat_reasoning" => {
                value["reasoning_content"].as_str().map_or(0, str::len)
            }
            Item::ModelContext { value, .. } if value["type"] == "reasoning" => {
                serde_json::to_vec(value)?.len()
            }
            Item::ModelContext { value, .. } if value["type"] == "areal_response_output" => {
                value["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|i| {
                        if i["type"] == "reasoning" {
                            i.to_string().len()
                        } else if i["type"] == "message" && i["role"] == "assistant" {
                            let text: String = i["content"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .take_while(|p| p["type"] == "output_text" && p["text"].is_string())
                                .filter_map(|p| p["text"].as_str())
                                .collect();
                            inline_bytes(&text)
                        } else {
                            0
                        }
                    })
                    .sum()
            }
            _ => 0,
        };
        thinking_bytes = thinking_bytes.saturating_add(size);
    }
    Ok((base_bytes.saturating_add(256), thinking_bytes))
}

impl Store {
    pub(crate) async fn model_page_permit(&self) -> Result<tokio::sync::OwnedSemaphorePermit> {
        Ok(self.fork_reads.clone().acquire_owned().await?)
    }
    fn model_page(&self, head: &str, policy: HistoryThinking) -> Result<Arc<ModelPage>> {
        {
            let mut cache = self.model_pages.lock().unwrap();
            if let Some(i) = cache
                .entries
                .iter()
                .position(|((key, kind), _)| key == head && *kind == policy)
            {
                let entry = cache.entries.remove(i).unwrap();
                let page = entry.1.clone();
                cache.entries.push_back(entry);
                return Ok(page);
            }
        }
        let Segment {
            mut turns,
            previous,
            ..
        } = read_segment(&self.root, head)?;
        normalize_model_turns(&mut turns, policy);
        let bytes = serde_json::to_vec(&turns)?.len();
        let (base_bytes, thinking_bytes) = replay_cost(&turns, policy, bytes)?;
        let bytes = bytes.saturating_add(256);
        let page = Arc::new(ModelPage {
            base_bytes,
            thinking_bytes,
            turns,
            previous,
            bytes,
        });
        if bytes <= CACHE_BYTES {
            let mut cache = self.model_pages.lock().unwrap();
            if !cache
                .entries
                .iter()
                .any(|((key, kind), _)| key == head && *kind == policy)
            {
                while cache.bytes + bytes > CACHE_BYTES {
                    let removed = cache.entries.pop_front().unwrap();
                    cache.bytes -= removed.1.bytes;
                }
                cache
                    .entries
                    .push_back(((head.to_owned(), policy), page.clone()));
                cache.bytes += bytes;
            }
        }
        Ok(page)
    }

    pub(crate) fn prepare_model_pages(
        &self,
        thread: &Thread,
        policy: HistoryThinking,
    ) -> Result<ColdModelView> {
        let checkpoint = thread
            .context_checkpoint
            .as_ref()
            .map(|c| c.through_item_id.as_str());
        let mut result = ColdModelView {
            head: thread.history_archive.as_ref().map(|r| r.head.clone()),
            checkpoint: checkpoint.map(str::to_owned),
            cursor: thread.history_archive.clone(),
            pages: Vec::new(),
            base_bytes: 0,
            thinking_bytes: 0,
        };
        if checkpoint.is_some_and(|id| {
            thread
                .turns
                .iter()
                .flat_map(|t| &t.items)
                .any(|item| item.id() == id)
        }) {
            return Ok(result);
        }
        while let Some(reference) = &result.cursor {
            if checkpoint == Some(reference.through_item_id.as_str()) {
                break;
            }
            let page = self.model_page(&reference.head, policy)?;
            check_previous(reference, page.previous.as_ref())?;
            result.base_bytes = result.base_bytes.saturating_add(page.base_bytes);
            result.thinking_bytes = result.thinking_bytes.saturating_add(page.thinking_bytes);
            anyhow::ensure!(result.base_bytes <= VIEW_BYTES, ModelArchiveLimit::Metadata);
            anyhow::ensure!(
                result.thinking_bytes <= MAX_REPLAY_REASONING_BYTES,
                ModelArchiveLimit::Reasoning(result.thinking_bytes)
            );
            let contains_checkpoint = checkpoint.is_some_and(|id| {
                page.turns
                    .iter()
                    .flat_map(|t| &t.items)
                    .any(|item| item.id() == id)
            });
            result.cursor = page.previous.clone();
            result.pages.push(page);
            if contains_checkpoint {
                result.cursor = None;
                break;
            }
        }
        Ok(result)
    }

    pub(crate) fn can_page_model_prefix(
        &self,
        thread: &Thread,
        cut: usize,
        policy: HistoryThinking,
        pages: &ColdModelView,
    ) -> Result<bool> {
        let mut left = cut;
        let mut prefix = Vec::new();
        for turn in &thread.turns {
            if left == 0 {
                break;
            }
            let mut slice = turn.clone();
            slice.items.truncate(left);
            left -= slice.items.len();
            prefix.push(slice);
        }
        // 不发布超过既有单段保护的原始数据；投影视图也预留自己的有界工作集。
        let segment = Segment {
            version: 1,
            previous: thread.history_archive.clone(),
            turns: prefix,
            source_thread_ids: vec![],
        };
        if serde_json::to_vec(&segment)?.len() as u64 > MAX_SEGMENT_BYTES {
            return Ok(false);
        }
        let mut prefix = segment.turns;
        normalize_model_turns(&mut prefix, policy);
        let (base, thinking) = replay_cost(&prefix, policy, serde_json::to_vec(&prefix)?.len())?;
        Ok(pages.base_bytes.saturating_add(base) <= VIEW_BYTES
            && pages.thinking_bytes.saturating_add(thinking) <= MAX_REPLAY_REASONING_BYTES)
    }

    /// 真正压缩会再次选择旧用户原文。按页查找它们，不把已由检查点覆盖的工具与推理载回。
    pub(crate) fn context_source(&self, thread: Thread, policy: HistoryThinking) -> Result<Thread> {
        let mut result = self.model_thread(&thread, policy)?.into_owned();
        let Some(checkpoint) = result.context_checkpoint.as_mut() else {
            return Ok(result);
        };
        let boundary = &checkpoint.through_item_id;
        let mut before = thread
            .turns
            .iter()
            .flat_map(|t| &t.items)
            .any(|i| i.id() == boundary);
        let mut cursor = thread.history_archive.clone();
        let retained = checkpoint.retained_inputs.take().unwrap_or_default();
        let was_retained = retained
            .iter()
            .map(|r| r.item_id.as_str())
            .collect::<std::collections::HashSet<_>>();
        let mut originals = Vec::new();
        let mut first_extra = None;
        let mut optional = 0usize;
        let mut accept = |input: areal_protocol::ContextInput| -> Result<()> {
            let bytes = serde_json::to_vec(&input)?.len();
            // 先前明确保留的输入及最初真实请求不能被用于重选的临时预算挤掉。
            if was_retained.contains(input.item_id.as_str())
                || optional.saturating_add(bytes) <= VIEW_BYTES
            {
                if !was_retained.contains(input.item_id.as_str()) {
                    optional = optional.saturating_add(bytes);
                }
                originals.push(input);
                first_extra = None;
            } else {
                first_extra = Some(input);
            }
            Ok(())
        };
        let mut turn_id = None;
        let mut continuation = false;
        let mut pending = None;
        while let Some(reference) = cursor {
            let page = read_segment(&self.root, &reference.head)?;
            check_previous(&reference, page.previous.as_ref())?;
            cursor = page.previous;
            for turn in page.turns.into_iter().rev() {
                for item in turn.items.into_iter().rev() {
                    let same = turn_id.as_ref() == Some(&turn.id);
                    if let Some(input) = pending.take()
                        && (same || !continuation)
                    {
                        accept(input)?;
                    }
                    if !same {
                        turn_id = Some(turn.id.clone());
                        continuation = turn
                            .goal
                            .as_ref()
                            .is_some_and(|g| g.origin == "continuation");
                    }
                    if item.id() == boundary {
                        before = true;
                    }
                    if before && let Item::UserMessage { id, content, .. } = item {
                        pending = Some(areal_protocol::ContextInput {
                            item_id: id,
                            content,
                        });
                    }
                }
            }
        }
        if let Some(input) = pending
            && !continuation
        {
            accept(input)?
        }
        if let Some(first) = first_extra {
            originals.push(first);
        }
        originals.reverse();
        let ids = originals
            .iter()
            .map(|input| input.item_id.as_str())
            .collect::<std::collections::HashSet<_>>();
        // 剩下的是继承来源或尚位于本地热历史的记录；后者由 checkpoint_inputs 按原 Item 位置替换。
        let mut missing = retained
            .into_iter()
            .filter(|input| !ids.contains(input.item_id.as_str()))
            .collect::<Vec<_>>();
        missing.extend(originals);
        checkpoint.retained_inputs = Some(missing);
        Ok(result)
    }

    /// 只展开模型检查点之后的冷前缀；已有语义检查点和 Fork 来源仍归原投影处理。
    pub(crate) fn model_thread<'a>(
        &self,
        thread: &'a Thread,
        policy: HistoryThinking,
    ) -> Result<Cow<'a, Thread>> {
        Ok(self.prepare_model_pages(thread, policy)?.apply(thread))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projection_releases_removed_arrays_and_uses_exact_inline_boundaries() {
        let mut turn: Turn =
            serde_json::from_value(json!({"id":"turn","status":"completed","items":[]})).unwrap();
        let texts = || vec!["sample".to_owned(); 2048];
        turn.items.push(Item::Reasoning {
            created_at_ms: None,
            completed_at_ms: None,
            id: "thought".into(),
            summary: texts(),
            content: texts(),
        });
        turn.items.push(
            serde_json::from_value(
                json!({"type":"agentMessage","id":"a","text":"<think>priv</think>visible"}),
            )
            .unwrap(),
        );
        let mut parts = Vec::with_capacity(4096);
        parts.push(json!({"type":"output_text","text":"<thi"}));
        parts.push(json!({"type":"output_text","text":"nk>priv</thi"}));
        parts.push(json!({"type":"output_text","text":"nk>shown"}));
        parts.push(json!({"type":"refusal","refusal":"keep"}));
        parts.push(json!({"type":"output_text","text":"<think>later literal</think>"}));
        let mut rows = vec![json!({"type":"reasoning","id":"rs"}); 2048];
        rows.push(json!({"type":"message","role":"assistant","content":parts}));
        turn.items.push(Item::ModelContext {
            id: "native".into(),
            value: json!({"type":"areal_response_output","items":rows,"visibleMessageId":"a"}),
        });
        let mut keep = turn.clone();
        normalize_model_turns(std::slice::from_mut(&mut keep), HistoryThinking::Preserve);
        if let Item::Reasoning {
            summary, content, ..
        } = &keep.items[0]
        {
            assert_eq!(summary.capacity(), 0);
            assert_eq!(content, &[texts().concat()]);
            assert!(content.capacity() <= 1);
        } else {
            panic!()
        }
        normalize_model_turns(std::slice::from_mut(&mut turn), HistoryThinking::Omit);
        if let Item::Reasoning {
            summary, content, ..
        } = &turn.items[0]
        {
            assert_eq!(summary.capacity(), 0);
            assert_eq!(content.capacity(), 0);
        } else {
            panic!()
        }
        assert!(matches!(&turn.items[1],Item::AgentMessage{text,..} if text=="visible"));
        if let Item::ModelContext { value, .. } = &turn.items[2] {
            let rows = value["items"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows.capacity(), 1);
            let parts = rows[0]["content"].as_array().unwrap();
            assert_eq!(parts.capacity(), parts.len());
            assert_eq!(parts[0]["text"], "shown");
            assert_eq!(parts[1]["refusal"], "keep");
            assert_eq!(parts[2]["text"], "<think>later literal</think>");
        } else {
            panic!()
        }
        let (base, thinking) =
            replay_cost(std::slice::from_ref(&keep), HistoryThinking::Preserve, 0).unwrap();
        assert!(thinking >= 2048 * "sample".len());
        assert!(base < 2048);
    }
}
