//! SSE 分帧、两种模型协议的完整终态校验与用量解析。

use super::*;

mod chat;
mod reasoning;
mod responses;
mod review_output;
mod sse;

pub(super) use chat::ChatDecoder;
pub(super) use responses::ResponsesDecoder;
use review_output::ReviewOutput;
use sse::SseFrames;

pub(super) enum Decoder {
    Chat(ChatDecoder),
    Responses(ResponsesDecoder),
}

impl Decoder {
    pub(super) fn for_purpose(mut self, purpose: RequestPurpose) -> Self {
        if purpose == RequestPurpose::PermissionReview {
            match &mut self {
                Self::Chat(d) => {
                    d.review = ReviewOutput::TextOnly;
                    d.goal_partial_usage = GOAL_REQUEST.try_with(Clone::clone).ok();
                }
                Self::Responses(d) => d.review = ReviewOutput::TextOnly,
            }
        }
        self
    }

    pub(super) fn usage_details(&self) -> Value {
        let details = match self {
            Self::Chat(d) => &d.usage_details,
            Self::Responses(d) => &d.usage_details,
        };
        let mut value =
            json!({"cachedInputTokens":details.cached,"reasoningTokens":details.reasoning});
        if let Some(id) = &details.response_id {
            value["providerResponseId"] = json!(id);
        }
        if let Some(tokens) = details.cache_write {
            value["cacheWriteTokens"] = json!(tokens);
        }
        if let Some(tier) = &details.service_tier {
            value["serviceTier"] = json!(tier);
        }
        value
    }
    pub(super) fn feed(&mut self, bytes: &[u8]) -> Result<Vec<ModelEvent>> {
        let events = match self {
            Self::Chat(decoder) => decoder.feed(bytes)?,
            Self::Responses(decoder) => decoder.feed(bytes)?,
        };
        Ok(coalesce_batch(events))
    }
    pub(super) fn finish(&mut self) -> Result<Vec<ModelEvent>> {
        if let Some(error) = self.take_pending_error() {
            return Err(error);
        }
        if self.done() {
            return Ok(Vec::new());
        }
        if let Self::Chat(decoder) = self {
            // Called only on clean HTTP EOF, never on a transport error. A
            // finish reason is sufficient without [DONE], but a partial SSE
            // event (including a trailing usage/error event) is not success.
            if decoder.frames.has_partial() {
                return Err(if decoder.truncated {
                    ModelFailure::Truncated
                } else {
                    ModelFailure::Incomplete
                }
                .into());
            }
            return decoder.complete();
        }
        Err(ModelFailure::Incomplete.into())
    }
    pub(super) fn take_pending_error(&mut self) -> Option<anyhow::Error> {
        match self {
            Self::Chat(d) => d.pending_error.take(),
            Self::Responses(d) => d.pending_error.take(),
        }
    }
    pub(super) fn done(&self) -> bool {
        match self {
            Self::Chat(decoder) => decoder.done,
            Self::Responses(decoder) => decoder.done,
        }
    }
    pub(super) fn take_progress(&mut self) -> bool {
        match self {
            Self::Chat(decoder) => std::mem::take(&mut decoder.progress),
            Self::Responses(decoder) => std::mem::take(&mut decoder.progress),
        }
    }
}

#[derive(Default)]
struct UsageDetails {
    seen: bool,
    cached: Option<u64>,
    reasoning: Option<u64>,
    response_id: Option<String>,
    cache_write: Option<u64>,
    service_tier: Option<String>,
}

impl UsageDetails {
    fn observe_response_id(&mut self, value: Option<&Value>) {
        // 只记录可用于供应商排障的规范 ID，不复制任意响应文本或认证字段。
        if let Some(id) = value.and_then(Value::as_str).filter(|id| {
            id.len() <= 128
                && (id.starts_with("resp_") || id.starts_with("chatcmpl-"))
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }) {
            self.response_id = Some(id.to_owned());
        }
    }
    fn observe_snapshot(&mut self, value: &Value) {
        let mut current = Self::default();
        current.observe(value);
        // 未报告的可选详情在此次快照中仍是未知；相同累计统计不重复相加。
        self.cached = current.cached.map(|v| v.max(self.cached.unwrap_or(0)));
        self.cache_write = current
            .cache_write
            .map(|v| v.max(self.cache_write.unwrap_or(0)));
        self.reasoning = current
            .reasoning
            .map(|v| v.max(self.reasoning.unwrap_or(0)));
        self.seen = true;
    }

    fn observe(&mut self, value: &Value) {
        // 缺失的可选计数保留 unknown；不改变现有预算使用的 ModelUsage。
        let cached = value
            .get("input_tokens_details")
            .or_else(|| value.get("prompt_tokens_details"))
            .and_then(|v| v["cached_tokens"].as_u64())
            .or_else(|| value.get("prompt_cache_hit_tokens").and_then(Value::as_u64));
        let cache_write = value
            .get("input_tokens_details")
            .or_else(|| value.get("prompt_tokens_details"))
            .and_then(|v| v.get("cache_write_tokens"))
            .and_then(Value::as_u64);
        let reasoning = value
            .get("output_tokens_details")
            .or_else(|| value.get("completion_tokens_details"))
            .and_then(|v| v["reasoning_tokens"].as_u64());
        if self.seen {
            self.cache_write = self
                .cache_write
                .zip(cache_write)
                .map(|(a, b)| a.saturating_add(b));
            self.cached = self.cached.zip(cached).map(|(a, b)| a.saturating_add(b));
            self.reasoning = self
                .reasoning
                .zip(reasoning)
                .map(|(a, b)| a.saturating_add(b));
        } else {
            self.cached = cached;
            self.cache_write = cache_write;
            self.reasoning = reasoning;
        }
        self.seen = true;
    }
}

const MAX_COALESCED_DELTA_BYTES: usize = 256 * 1024;

fn coalesce_batch(events: Vec<ModelEvent>) -> Vec<ModelEvent> {
    if events.len() <= 1 {
        return events;
    }
    // 单次网络读块内合并同源流式增量与累计用量增量，降低高并发下广播队列突发压力且不改变跨事件边界。
    let mut out: Vec<ModelEvent> = Vec::with_capacity(events.len());
    let mut usage_index: Option<usize> = None;
    for event in events {
        match event {
            ModelEvent::Usage(usage) => {
                if let Some(idx) = usage_index
                    && let Some(ModelEvent::Usage(existing)) = out.get_mut(idx)
                {
                    existing.add_assign(&usage);
                } else {
                    usage_index = Some(out.len());
                    out.push(ModelEvent::Usage(usage));
                }
            }
            ModelEvent::ReasoningDelta {
                item_id,
                kind,
                index,
                delta,
            } => {
                if let Some(ModelEvent::ReasoningDelta {
                    item_id: prev_id,
                    kind: prev_kind,
                    index: prev_index,
                    delta: prev_delta,
                }) = out.last_mut()
                    && *prev_id == item_id
                    && *prev_kind == kind
                    && *prev_index == index
                    && prev_delta.len().saturating_add(delta.len()) <= MAX_COALESCED_DELTA_BYTES
                {
                    prev_delta.push_str(&delta);
                } else {
                    out.push(ModelEvent::ReasoningDelta {
                        item_id,
                        kind,
                        index,
                        delta,
                    });
                }
            }
            ModelEvent::TextDelta(text) => {
                if let Some(ModelEvent::TextDelta(prev)) = out.last_mut()
                    && prev.len().saturating_add(text.len()) <= MAX_COALESCED_DELTA_BYTES
                {
                    prev.push_str(&text);
                } else {
                    out.push(ModelEvent::TextDelta(text));
                }
            }
            other => {
                usage_index = None;
                out.push(other);
            }
        }
    }
    out
}

fn parse_usage(value: Option<&Value>) -> Option<ModelUsage> {
    let value = value?.as_object()?;
    Some(ModelUsage {
        input_tokens: value
            .get("input_tokens")
            .or_else(|| value.get("prompt_tokens"))?
            .as_u64()?,
        cached_input_tokens: value
            .get("input_tokens_details")
            .or_else(|| value.get("prompt_tokens_details"))
            .and_then(|v| v.get("cached_tokens"))
            .and_then(Value::as_u64)
            .or_else(|| value.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
            .unwrap_or(0),
        output_tokens: value
            .get("output_tokens")
            .or_else(|| value.get("completion_tokens"))?
            .as_u64()?,
    })
}

#[cfg(test)]
mod tests;
