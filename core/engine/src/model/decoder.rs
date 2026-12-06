//! SSE 分帧、两种模型协议的完整终态校验与用量解析。

use super::*;
mod reasoning;
use reasoning::Update;

#[derive(Debug)]
struct SseFrame {
    event: Option<String>,
    data: String,
}

#[derive(Default)]
struct SseFrames {
    bytes: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    data_bytes: usize,
}

impl SseFrames {
    fn has_partial(&self) -> bool {
        !self.bytes.is_empty() || !self.data.is_empty() || self.event.is_some()
    }

    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<SseFrame>> {
        self.bytes.extend_from_slice(bytes);
        if self.bytes.len() > MAX_SSE_BYTES {
            bail!("model SSE frame exceeds 24 MiB");
        }
        let mut output = Vec::new();
        while let Some(end) = self.bytes.iter().position(|b| *b == b'\n') {
            let line: Vec<_> = self.bytes.drain(..=end).collect();
            let line = std::str::from_utf8(&line)
                .map_err(|_| {
                    anyhow::Error::new(ProviderProtocolError {
                        message: "invalid SSE UTF-8",
                        reason: "invalid_sse_utf8",
                    })
                })?
                .trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                let event = self.event.take();
                if !self.data.is_empty() {
                    output.push(SseFrame {
                        event,
                        data: self.data.join("\n"),
                    });
                    self.data.clear();
                    self.data_bytes = 0;
                }
            } else if let Some(ev) = line.strip_prefix("event:") {
                let ev = ev.strip_prefix(' ').unwrap_or(ev).trim();
                if ev.len() <= 256 {
                    self.event = (!ev.is_empty()).then(|| ev.to_owned());
                }
            } else if let Some(data) = line.strip_prefix("data:") {
                let data = data.strip_prefix(' ').unwrap_or(data);
                self.data_bytes = self.data_bytes.saturating_add(data.len() + 1);
                if self.data_bytes > MAX_SSE_BYTES {
                    bail!("model SSE event exceeds 24 MiB");
                }
                self.data.push(data.to_owned());
            }
        }
        Ok(output)
    }
}

pub(super) enum Decoder {
    Chat(ChatDecoder),
    Responses(ResponsesDecoder),
}

#[derive(Default, PartialEq)]
enum ReviewOutput {
    #[default]
    Unrestricted,
    TextOnly,
    Rejected,
    Filtered,
}

impl ReviewOutput {
    // 仅权限审查使用：一旦拒绝便丢弃后续正文，不缓存工具参数，保留协议终态和用量。
    fn discard(&mut self, non_text: impl FnOnce() -> bool) -> bool {
        if *self == Self::TextOnly && non_text() {
            *self = Self::Rejected;
        }
        matches!(self, Self::Rejected | Self::Filtered)
    }

    fn chat_terminal(&self, reason: &str) -> bool {
        matches!(reason, "length" | "stop" | "tool_calls")
            || (*self != Self::Unrestricted && matches!(reason, "function_call" | "content_filter"))
    }

    fn require_text(&self) -> Result<()> {
        let (message, reason) = match self {
            Self::Filtered => (
                "permission review was filtered by the provider",
                "filtered_permission_review",
            ),
            Self::Rejected => (
                "permission review returned non-text output",
                "unexpected_permission_review_output",
            ),
            _ => return Ok(()),
        };
        Err(ProviderProtocolError { message, reason }.into())
    }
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
        match self {
            Self::Chat(decoder) => decoder.feed(bytes),
            Self::Responses(decoder) => decoder.feed(bytes),
        }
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
pub(super) struct ChatDecoder {
    review: ReviewOutput,
    goal_partial_usage: Option<Arc<std::sync::atomic::AtomicBool>>,
    usage_details: UsageDetails,
    pub(super) stop_reason: Option<String>,
    pub(super) truncated: bool,
    final_usage_observed: bool,
    cumulative_usage: Option<ModelUsage>,
    pub(super) content_bytes: usize,
    frames: SseFrames,
    finished: bool,
    done: bool,
    progress: bool,
    pending_error: Option<anyhow::Error>,
    calls: std::collections::BTreeMap<u64, ToolCall>,
    pub(super) tool_bytes: usize,
    budget: ToolCallBudget,
    event_number: u64,
    pub(super) reasoning_bytes: usize,
}

impl ChatDecoder {
    pub(super) fn has_partial_review_usage(&self) -> bool {
        self.review != ReviewOutput::Unrestricted
            && self.cumulative_usage.is_some()
            && !self.final_usage_observed
    }
    pub(super) fn new(limits: ToolCallLimits) -> Self {
        Self {
            budget: ToolCallBudget::new(limits),
            ..Self::default()
        }
    }

    fn complete(&mut self) -> Result<Vec<ModelEvent>> {
        // A length finish is a failed inference even after clean HTTP EOF.
        // Hold partial calls while accepting the provider's trailing usage.
        if self.truncated {
            let error = anyhow::Error::new(ModelFailure::Truncated);
            return Err(if self.final_usage_observed {
                error.context(FinalUsageError)
            } else {
                error
            });
        }
        if !self.finished {
            return Err(ModelFailure::Incomplete.into());
        }
        // 干净 EOF 只确认正文结束；早于 finish 的累计快照不能据此成为审查的最终账单。
        if self.has_partial_review_usage()
            && let Some(flag) = &self.goal_partial_usage
        {
            flag.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        self.review.require_text().map_err(|error| {
            if self.final_usage_observed {
                error.context(FinalUsageError)
            } else {
                error
            }
        })?;
        let mut output = Vec::new();
        output.extend(
            std::mem::take(&mut self.calls)
                .into_values()
                .map(ModelEvent::ToolCall),
        );
        self.done = true;
        Ok(output)
    }

    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<ModelEvent>> {
        if let Some(error) = self.pending_error.take() {
            return Err(error);
        }
        let mut output = Vec::new();
        let frames = self.frames.feed(bytes).map_err(|error| {
            if self.truncated {
                anyhow::Error::new(ModelFailure::Truncated)
            } else {
                error
            }
        })?;
        for frame in frames {
            self.event_number = self.event_number.saturating_add(1);
            let result = self
                .decode_event(frame.event.as_deref(), &frame.data, &mut output)
                .map_err(|error| {
                    if self.truncated && !error.is::<FinalUsageError>() {
                        anyhow::Error::new(ModelFailure::Truncated)
                    } else {
                        error
                    }
                });
            match result {
                Ok(()) => {}
                Err(error) if output.is_empty() => return Err(error),
                Err(error) => {
                    self.pending_error = Some(error);
                    break;
                }
            }
        }
        Ok(output)
    }

    fn decode_event(
        &mut self,
        sse_event: Option<&str>,
        data: &str,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        if data == "[DONE]" {
            if StreamError::is_explicit(&Value::Null, sse_event) {
                return Err(StreamError::from_envelope(&Value::Null, sse_event, "error").into());
            }
            output.extend(self.complete()?);
            return Ok(());
        }
        let event: Value = serde_json::from_str(data).map_err(|_| {
            anyhow::Error::new(ProviderProtocolError {
                message: "invalid SSE JSON",
                reason: "invalid_sse_json",
            })
        })?;
        telemetry::response(&event, ModelProtocol::ChatCompletions);
        let usage = parse_usage(event.get("usage"));
        let is_error = StreamError::is_explicit(&event, sse_event)
            || (event["choices"].as_array().is_none_or(Vec::is_empty) && !event["code"].is_null());
        self.usage_details.observe_response_id(event.get("id"));
        if let Some(usage) = usage {
            // Chat 的最终消费必须位于 finish 同帧或其后；中途统计不能解除 UNKNOWN。
            self.final_usage_observed |= self.finished
                || event["choices"].as_array().is_some_and(|choices| {
                    choices.iter().any(|choice| {
                        choice["index"] == 0
                            && choice["finish_reason"]
                                .as_str()
                                .is_some_and(|reason| self.review.chat_terminal(reason))
                    })
                });
            // Chat 流里的 usage 是本次请求累计值；下游账本接收的是增量。
            self.usage_details.observe_snapshot(&event["usage"]);
            let first = self.cumulative_usage.is_none();
            let previous = self.cumulative_usage.get_or_insert_with(Default::default);
            let increment = ModelUsage {
                input_tokens: usage.input_tokens.saturating_sub(previous.input_tokens),
                cached_input_tokens: usage
                    .cached_input_tokens
                    .saturating_sub(previous.cached_input_tokens),
                output_tokens: usage.output_tokens.saturating_sub(previous.output_tokens),
            };
            if first || increment != ModelUsage::default() {
                previous.add_assign(&increment);
                output.push(ModelEvent::Usage(increment));
            }
        }
        // 错误和用量可以同帧；先交付累计用量的增量，但本批缓冲工具绝不能被随后的 [DONE] 放行。
        if is_error {
            return Err(StreamError::from_envelope(&event, sse_event, "error").into());
        }
        let choices = match event.get("choices") {
            Some(Value::Array(choices)) => choices.as_slice(),
            None | Some(Value::Null) if event.get("usage").is_some() => &[],
            _ => bail!("missing stream choices"),
        };
        for (choice_position, choice) in choices.iter().enumerate() {
            if choice["index"].as_u64() != Some(0) {
                bail!("unexpected model choice index");
            }
            let delta = &choice["delta"];
            if self.review != ReviewOutput::Unrestricted
                && choice["finish_reason"] == "content_filter"
            {
                self.review = ReviewOutput::Filtered;
            }
            let reject = self.review.discard(|| {
                (!delta["tool_calls"].is_null()
                    && delta["tool_calls"].as_array().is_none_or(|v| !v.is_empty()))
                    || !delta["function_call"].is_null()
                    || !delta["audio"].is_null()
                    || matches!(
                        choice["finish_reason"].as_str(),
                        Some("tool_calls" | "function_call")
                    )
            });
            let delta = if reject { &Value::Null } else { delta };
            if self.finished {
                for field in ["content", "refusal", "reasoning_content", "reasoning"] {
                    anyhow::ensure!(
                        delta[field].is_null() || delta[field].is_string(),
                        "invalid {field} after completion"
                    );
                }
            }
            if let Some(reasoning) = delta["reasoning_content"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| delta["reasoning"].as_str().filter(|s| !s.is_empty()))
            {
                anyhow::ensure!(!self.finished, "reasoning after completion");
                anyhow::ensure!(
                    self.reasoning_bytes + reasoning.len() <= 1024 * 1024,
                    "reasoning exceeds 1 MiB"
                );
                self.reasoning_bytes += reasoning.len();
                output.push(ModelEvent::reasoning(reasoning));
            }
            if let Some(calls) = delta.get("tool_calls").filter(|v| !v.is_null()) {
                let calls = calls.as_array().context("invalid tool_calls")?;
                if !calls.is_empty() {
                    anyhow::ensure!(!self.finished, "tool data after completion");
                }
                for (position, fragment) in calls.iter().enumerate() {
                    let index = tool_index(
                        fragment,
                        self.event_number,
                        choice_position,
                        position,
                        self.calls.len(),
                    )?;
                    if let Some(kind) = fragment["type"].as_str() {
                        anyhow::ensure!(kind == "function", "unsupported tool type");
                    }
                    let mut parts = [""; 3];
                    for (part, value) in parts.iter_mut().zip([
                        &fragment["id"],
                        &fragment["function"]["name"],
                        &fragment["function"]["arguments"],
                    ]) {
                        if !value.is_null() {
                            *part = value.as_str().context("tool fragment must be a string")?;
                        }
                    }
                    let existing = self.calls.get(&index);
                    if parts.iter().any(|part| !part.is_empty()) {
                        self.progress = true;
                    }
                    let lengths = existing.map_or([0; 3], |call| {
                        [call.id.len(), call.name.len(), call.arguments.len()]
                    });
                    self.budget
                        .reserve(existing.is_none(), lengths, parts.map(str::len))?;
                    self.tool_bytes = self.budget.bytes;
                    let call = self.calls.entry(index).or_insert_with(|| ToolCall {
                        id: String::new(),
                        name: String::new(),
                        arguments: String::new(),
                    });
                    for (field, part) in [&mut call.id, &mut call.name, &mut call.arguments]
                        .into_iter()
                        .zip(parts)
                    {
                        field.push_str(part);
                    }
                }
            }
            // 网关可同时发送空正文和非空 refusal；两者都有文字时仍按原协议优先正文。
            let text = ["content", "refusal"]
                .into_iter()
                .find_map(|field| delta[field].as_str().filter(|s| !s.is_empty()));
            if let Some(text) = text {
                self.content_bytes = self.content_bytes.saturating_add(text.len());
                if self.finished {
                    bail!("text received after model completion");
                }
                output.push(ModelEvent::text(text));
            }
            if let Some(reason) = choice["finish_reason"].as_str() {
                if self.finished {
                    bail!("duplicate model completion");
                }
                self.stop_reason = Some(
                    if reason.len() <= 64
                        && reason
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                    {
                        reason.to_owned()
                    } else {
                        "unrecognized".into()
                    },
                );
                if reason == "length" {
                    self.truncated = true;
                    self.finished = true;
                    // Do not discard usage already parsed from this event or
                    // stop before a separate usage trailer. complete() reports
                    // Truncated without releasing any buffered tool calls.
                    return Ok(());
                }
                if !self.review.chat_terminal(reason) {
                    bail!("model stopped with reason: {reason}");
                }
                anyhow::ensure!(
                    reject || (reason == "tool_calls") != self.calls.is_empty(),
                    "tool calls and finish reason disagree"
                );
                let mut ids = std::collections::HashSet::new();
                for call in self.calls.values() {
                    anyhow::ensure!(
                        !call.id.is_empty()
                            && call.id.len() <= tool_calls::MAX_TOOL_CALL_ID_BYTES
                            && call.id.is_ascii()
                            && ids.insert(&call.id),
                        "invalid or duplicate tool call ID"
                    );
                    anyhow::ensure!(
                        !call.name.is_empty() && call.name.len() <= 128 && call.name.is_ascii(),
                        "invalid tool name"
                    );
                    // A complete transport response can contain invalid model
                    // arguments. The tool layer journals a rejected call and
                    // lets the model correct it; no operation is submitted.
                }
                self.finished = true;
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct ResponsesReasoning {
    stream: reasoning::ReasoningParts,
    added_items: std::collections::BTreeMap<String, Value>,
    added_bytes: usize,
}

#[derive(Default)]
pub(super) struct ResponsesDecoder {
    review: ReviewOutput,
    usage_details: UsageDetails,
    frames: SseFrames,
    audio: String,
    finished: bool,
    done: bool,
    progress: bool,
    contexts: response_output::ResponseOutputs,
    tool_item_ids: std::collections::BTreeMap<String, String>,
    visible: response_output::VisibleOutput,
    shape: ResponseStructure,
    retain_limit: Option<usize>,
    budget: ToolCallBudget,
    reasoning: Box<ResponsesReasoning>,
    pending_error: Option<anyhow::Error>,
}

// 服务端分配的 item id、状态及空数组不证明已经生成内容；不让这些占位项缩短首响等待。
fn nonempty_encrypted_content(item: &Value) -> Option<&Value> {
    item.get("encrypted_content")
        .filter(|v| !v.is_null() && v.as_str() != Some(""))
}

fn item_has_output(item: &Value) -> bool {
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty());
    let parts = |field: &str, kind: &str, text: &str| {
        item[field]
            .as_array()
            .is_some_and(|p| p.iter().any(|v| v["type"] == kind && nonempty(&v[text])))
    };
    match item["type"].as_str() {
        Some("message") => {
            parts("content", "output_text", "text") || parts("content", "refusal", "refusal")
        }
        Some("reasoning") => {
            nonempty(&item["encrypted_content"])
                || parts("summary", "summary_text", "text")
                || parts("content", "reasoning_text", "text")
        }
        Some("function_call") => nonempty(&item["name"]) || nonempty(&item["arguments"]),
        Some("image_generation_call") => nonempty(&item["result"]),
        _ => false,
    }
}

impl ResponsesDecoder {
    fn non_text_item(item: &Value) -> bool {
        match item["type"].as_str() {
            Some("message") => item["content"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|part| !matches!(part["type"].as_str(), Some("output_text" | "refusal")))
            }),
            Some("reasoning") => false,
            _ => true,
        }
    }
    #[cfg(test)]
    pub(super) fn new(limits: ToolCallLimits) -> Self {
        Self::with_retain_limit(limits, MAX_SSE_BYTES)
    }

    pub(super) fn with_retain_limit(limits: ToolCallLimits, retain_limit: usize) -> Self {
        Self {
            budget: ToolCallBudget::new(limits),
            retain_limit: Some(retain_limit),
            ..Self::default()
        }
    }

    fn record_item(
        &mut self,
        item: &Value,
        output_index: Option<u64>,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        let (kind, id, single_limit) = match item["type"].as_str() {
            Some("message") => {
                anyhow::ensure!(
                    item["role"] == "assistant" && item["content"].is_array(),
                    "invalid output message"
                );
                (
                    "message",
                    item["id"].as_str().context("message item missing ID")?,
                    MAX_SSE_BYTES,
                )
            }
            Some("reasoning") => (
                "reasoning",
                item["id"].as_str().context("reasoning item missing ID")?,
                MAX_SSE_BYTES,
            ),
            Some("function_call") => (
                "function_call",
                item["call_id"].as_str().context("missing call ID")?,
                MAX_SSE_BYTES,
            ),
            Some("computer_call" | "custom_tool_call") => bail!("unsupported Responses tool type"),
            _ => return Ok(()),
        };
        let pos = self.contexts.position((kind, id));
        let mut effective_item = std::borrow::Cow::Borrowed(item);
        if kind != "function_call" {
            anyhow::ensure!(!id.is_empty() && id.len() <= 256, "invalid {kind} item ID");
        }
        match kind {
            "message" => {
                if let Some(i) = pos {
                    let old = self.contexts.raw(i);
                    anyhow::ensure!(
                        old["content"] == item["content"],
                        "conflicting message snapshot"
                    );
                    anyhow::ensure!(
                        old["phase"].is_null()
                            || item["phase"].is_null()
                            || old["phase"] == item["phase"],
                        "conflicting message phase"
                    );
                }
            }
            "reasoning" => {
                for field in ["summary", "content"] {
                    anyhow::ensure!(
                        item[field].is_null() || item[field].is_array(),
                        "invalid reasoning snapshot"
                    );
                }
                let staged_added = self.reasoning.added_items.remove(id);
                if let Some(added) = &staged_added {
                    self.reasoning.added_bytes = self
                        .reasoning
                        .added_bytes
                        .saturating_sub(response_output::json_bytes(added).unwrap_or(0));
                }
                if let Some(i) = pos {
                    let old = self.contexts.raw(i);
                    if let (Some(prev), Some(next)) = (
                        nonempty_encrypted_content(old),
                        nonempty_encrypted_content(item),
                    ) && prev != next
                    {
                        tracing::warn!(
                            stage = "confirmed_vs_done",
                            prior_len = prev.as_str().map(str::len).unwrap_or(0),
                            next_len = next.as_str().map(str::len).unwrap_or(0),
                            "conflicting encrypted reasoning snapshot"
                        );
                        return Err(reasoning::conflict_detail(
                            "conflicting encrypted reasoning snapshot",
                        )
                        .into());
                    }
                    for field in ["summary", "content"] {
                        if let (Some(before), Some(after)) =
                            (old[field].as_array(), item[field].as_array())
                        {
                            anyhow::ensure!(
                                after.len() >= before.len()
                                    && before
                                        .iter()
                                        .zip(after)
                                        .all(|(a, b)| a["type"] == b["type"]),
                                reasoning::conflict()
                            );
                        }
                    }
                }
                for (field, rkind, part_type) in [
                    ("summary", ReasoningKind::Summary, "summary_text"),
                    ("content", ReasoningKind::Text, "reasoning_text"),
                ] {
                    if let Some(parts) = item[field].as_array() {
                        anyhow::ensure!(
                            !self
                                .reasoning
                                .stream
                                .items
                                .range(
                                    (id.to_owned(), rkind, parts.len())
                                        ..=(id.to_owned(), rkind, usize::MAX)
                                )
                                .any(|(_, part)| part.has_text()),
                            reasoning::conflict_detail(
                                "streamed reasoning part absent from completed snapshot"
                            )
                        );
                        for (index, part) in parts.iter().enumerate() {
                            if part["type"] == part_type {
                                self.reasoning_part(
                                    id,
                                    rkind,
                                    index,
                                    Update::Full(
                                        part["text"]
                                            .as_str()
                                            .context("reasoning text must be a string")?,
                                    ),
                                    output,
                                )?;
                            } else {
                                anyhow::ensure!(
                                    self.reasoning
                                        .stream
                                        .items
                                        .get(&(id.to_owned(), rkind, index))
                                        .is_none_or(|part| !part.has_text()),
                                    reasoning::conflict()
                                );
                            }
                        }
                    }
                }
                // item.done 或终态确认身份即可保留已见密文；正文的歧义仍交给完整 response 终态。
                // output_item.added 的空串占位或中间密文由已确认快照覆盖，仅在确认快照缺失密文时回退保留。
                if nonempty_encrypted_content(item).is_none()
                    && pos
                        .is_none_or(|i| nonempty_encrypted_content(self.contexts.raw(i)).is_none())
                    && let Some(cipher) = staged_added.as_ref().and_then(nonempty_encrypted_content)
                {
                    effective_item.to_mut()["encrypted_content"] = cipher.clone();
                }
            }
            _ => {
                let name = item["name"].as_str().context("missing function name")?;
                let arguments = item["arguments"]
                    .as_str()
                    .context("missing function arguments")?;
                anyhow::ensure!(!id.is_empty() && id.is_ascii(), "invalid call ID");
                anyhow::ensure!(!name.is_empty() && name.is_ascii(), "invalid function name");
                if let Some(i) = pos {
                    let old = self.contexts.raw(i);
                    anyhow::ensure!(
                        old["name"] == name
                            && old["arguments"] == arguments
                            && (old["id"].is_null()
                                || item["id"].is_null()
                                || old["id"] == item["id"]),
                        "conflicting function call replay"
                    );
                } else {
                    self.budget
                        .reserve(true, [0; 3], [id.len(), name.len(), arguments.len()])?;
                }
                // 同一原生项不能以两个 call_id 授权两次执行；旧端点可不提供该可选标识。
                if let Some(native_id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                    if let Some(prior) = self.tool_item_ids.get(native_id) {
                        anyhow::ensure!(prior == id, "conflicting function call replay");
                    } else {
                        self.shape.entry(native_id)?;
                        self.tool_item_ids
                            .insert(native_id.to_owned(), id.to_owned());
                    }
                }
            }
        }
        let item_ref = effective_item.as_ref();
        let bytes = response_output::json_bytes(item_ref)?;
        anyhow::ensure!(
            bytes <= single_limit,
            "{kind} context exceeds item byte limit"
        );
        let limit = self.retain_limit.unwrap_or(MAX_SSE_BYTES);
        if let Some(i) = pos {
            self.contexts
                .merge(i, item_ref, output_index, limit, single_limit)
        } else {
            self.contexts.insert(
                (kind, id),
                item_ref,
                output_index,
                bytes,
                limit,
                &mut self.shape,
            )
        }
    }

    fn finalize_reasoning(&mut self, item: &mut Value, output: &mut Vec<ModelEvent>) -> Result<()> {
        let id = item["id"]
            .as_str()
            .context("reasoning item missing ID")?
            .to_owned();
        for (field, rkind, part_type) in [
            ("summary", ReasoningKind::Summary, "summary_text"),
            ("content", ReasoningKind::Text, "reasoning_text"),
        ] {
            // 只有最终选出的原生项可回放；中途 item.done 即使确认身份，null 也不裁决待定增量。
            let indices: Vec<_> = self
                .reasoning
                .stream
                .items
                .range((id.to_owned(), rkind, 0)..=(id.to_owned(), rkind, usize::MAX))
                .map(|((_, _, idx), _)| *idx)
                .collect();
            for idx in indices {
                self.reasoning_part(&id, rkind, idx, Update::Finalize, output)?;
            }
            let old = item[field].as_array();
            let mut rebuilt: Option<Vec<Value>> = None;
            for ((_, _, idx), part) in self
                .reasoning
                .stream
                .items
                .range((id.to_owned(), rkind, 0)..=(id.to_owned(), rkind, usize::MAX))
                .filter(|(_, part)| part.confirmed)
            {
                let prior = old.and_then(|parts| parts.get(*idx));
                if let Some(prior) = prior {
                    anyhow::ensure!(prior["type"] == part_type, reasoning::conflict());
                    if prior["text"].as_str() == Some(part.text.as_str()) {
                        continue;
                    }
                }
                let parts = rebuilt.get_or_insert_with(|| old.cloned().unwrap_or_default());
                if parts.len() <= *idx {
                    parts.resize_with(*idx + 1, || json!({"type":part_type,"text":""}));
                }
                parts[*idx]["text"] = json!(part.text);
            }
            if let Some(parts) = rebuilt {
                item[field] = Value::Array(parts);
            }
        }
        Ok(())
    }

    fn complete_response_output(
        &mut self,
        response: &Value,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        let items = response["output"].as_array();
        if let Some(items) = items {
            for item in items {
                self.record_item(item, None, output)?;
            }
        }
        let mut contexts = self.contexts.finish(items);
        let limit = self.retain_limit.unwrap_or(MAX_SSE_BYTES);
        let mut retained = 0;
        for item in &mut contexts {
            if item["type"] == "reasoning" {
                self.finalize_reasoning(item, output)?;
            }
            let bytes = response_output::json_bytes(item)?;
            anyhow::ensure!(
                bytes <= MAX_SSE_BYTES && bytes <= limit.saturating_sub(retained),
                "model response byte limit exceeded"
            );
            retained += bytes;
        }
        let mut calls = Vec::new();
        for item in contexts.iter().filter(|i| i["type"] == "function_call") {
            if !item["status"].is_null() && item["status"] != "completed" {
                return Err(anyhow::Error::new(ModelFailure::Incomplete)
                    .context("completed response contains an unfinished function call"));
            }
            calls.push(ToolCall {
                id: item["call_id"].as_str().unwrap().into(),
                name: item["name"].as_str().unwrap().into(),
                arguments: item["arguments"].as_str().unwrap().into(),
            });
        }
        self.visible.finish(&contexts, output)?;
        // 所有快照、顺序和状态均已确认。中途失败的响应不会提前发出工具调用。
        if !contexts.is_empty() {
            let mut native = json!({"type":"areal_response_output"});
            native["items"] = Value::Array(contexts);
            output.push(ModelEvent::ProviderContext(native));
        }
        output.extend(calls.into_iter().map(ModelEvent::ToolCall));
        Ok(())
    }

    fn stage_added_reasoning(&mut self, item: &Value, output: &mut Vec<ModelEvent>) -> Result<()> {
        if item["type"] != "reasoning" {
            return Ok(());
        }
        for field in ["summary", "content"] {
            anyhow::ensure!(
                item[field].is_null() || item[field].is_array(),
                "invalid reasoning snapshot"
            );
        }
        let Some(id) = item["id"].as_str() else {
            return Ok(());
        };
        anyhow::ensure!(
            !id.is_empty() && id.len() <= 256,
            "invalid reasoning item ID"
        );
        let limit = self.retain_limit.unwrap_or(MAX_SSE_BYTES);
        let bytes = response_output::json_bytes(item)?;
        for kind in [ReasoningKind::Summary, ReasoningKind::Text] {
            let (field, part_type) = reasoning::fields(kind);
            if let Some(parts) = item[field].as_array() {
                for (index, part) in parts
                    .iter()
                    .enumerate()
                    .filter(|(_, p)| p["type"] == part_type)
                {
                    self.reasoning_part(
                        id,
                        kind,
                        index,
                        Update::Added(
                            part["text"]
                                .as_str()
                                .context("reasoning text must be a string")?,
                        ),
                        output,
                    )?;
                }
            }
        }
        match self.reasoning.added_items.entry(id.to_owned()) {
            std::collections::btree_map::Entry::Vacant(entry) => {
                anyhow::ensure!(
                    bytes <= limit.saturating_sub(self.reasoning.added_bytes),
                    "model response byte limit exceeded"
                );
                self.shape.entry(id)?;
                self.reasoning.added_bytes += bytes;
                entry.insert(item.clone());
            }
            std::collections::btree_map::Entry::Occupied(mut entry) => {
                let old_bytes = response_output::json_bytes(entry.get())?;
                let mut updated = entry.get().clone();
                let prev_cipher = nonempty_encrypted_content(&updated);
                let next_cipher = nonempty_encrypted_content(item);
                if let (Some(prev), Some(next)) = (prev_cipher, next_cipher) {
                    if prev != next {
                        tracing::warn!(
                            stage = "added_vs_added",
                            prior_len = prev.as_str().map(str::len).unwrap_or(0),
                            next_len = next.as_str().map(str::len).unwrap_or(0),
                            "conflicting encrypted reasoning snapshot"
                        );
                        return Err(reasoning::conflict_detail(
                            "conflicting encrypted reasoning snapshot",
                        )
                        .into());
                    }
                } else if prev_cipher.is_none()
                    && let Some(next) = next_cipher
                {
                    updated["encrypted_content"] = next.clone();
                }
                for kind in [ReasoningKind::Summary, ReasoningKind::Text] {
                    let (field, _) = reasoning::fields(kind);
                    if item[field].is_array() {
                        reasoning::merge_added_parts(&mut updated[field], &item[field])?;
                    }
                }
                let updated_bytes = response_output::json_bytes(&updated)?;
                let next_total = self
                    .reasoning
                    .added_bytes
                    .saturating_sub(old_bytes)
                    .saturating_add(updated_bytes);
                anyhow::ensure!(next_total <= limit, "model response byte limit exceeded");
                self.reasoning.added_bytes = next_total;
                *entry.get_mut() = updated;
            }
        }
        Ok(())
    }

    fn reasoning_part(
        &mut self,
        item_id: &str,
        kind: ReasoningKind,
        index: usize,
        update: Update<'_>,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        let may_buffer = matches!(update, Update::Delta(s) | Update::Added(s) if !s.is_empty());
        let before = output.len();
        self.reasoning.stream.accept(
            (item_id, kind, index),
            update,
            &mut self.shape,
            self.retain_limit.unwrap_or(MAX_SSE_BYTES),
            output,
        )?;
        // 可见 delta 已是本帧的实质进展；仅为待结算且尚未展示的非空内容补进展信号。
        self.progress |= may_buffer && output.len() == before;
        Ok(())
    }

    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<ModelEvent>> {
        if let Some(error) = self.pending_error.take() {
            return Err(error);
        }
        let mut output = Vec::new();
        for frame in self.frames.feed(bytes)? {
            match self.decode_event(frame.event.as_deref(), &frame.data, &mut output) {
                Ok(()) => {}
                Err(error) if output.is_empty() => return Err(error),
                Err(error) => {
                    self.pending_error = Some(error);
                    break;
                }
            }
            if self.done {
                break;
            }
        }
        Ok(output)
    }

    fn decode_event(
        &mut self,
        sse_event: Option<&str>,
        data: &str,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        if data == "[DONE]" {
            if StreamError::is_explicit(&Value::Null, sse_event) {
                return Err(StreamError::from_envelope(&Value::Null, sse_event, "error").into());
            }
            self.done = self.finished;
            if !self.done {
                return Err(ModelFailure::Incomplete.into());
            }
            return Ok(());
        }
        let event: Value = serde_json::from_str(data).map_err(|_| {
            anyhow::Error::new(ProviderProtocolError {
                message: "invalid Responses SSE JSON",
                reason: "invalid_sse_json",
            })
        })?;
        telemetry::response(&event, ModelProtocol::Responses);
        // 网关可用 HTTP 200 返回不带 response.* 事件 type 或挂在 SSE event 头上的错误封套，先结算可能携带的 usage 再保留结构化分类。
        let event_type = event["type"].as_str().or(sse_event);
        self.usage_details
            .observe_response_id(event["response"].get("id"));
        if matches!(
            event_type,
            Some("response.completed" | "response.failed" | "response.incomplete")
        ) {
            self.usage_details.service_tier = event["response"]["service_tier"]
                .as_str()
                .filter(|tier| {
                    matches!(
                        *tier,
                        "auto" | "default" | "flex" | "priority" | "fast" | "scale" | "ultrafast"
                    )
                })
                .map(str::to_owned);
        }
        if StreamError::is_explicit(&event, sse_event)
            || (!event_type.is_some_and(|t| t.starts_with("response.")) && !event["code"].is_null())
        {
            let kind = match event_type {
                Some("response.failed") => "response.failed",
                Some("response.incomplete") => "response.incomplete",
                _ => "error",
            };
            let usage = [event["response"].get("usage"), event.get("usage")]
                .into_iter()
                .flatten()
                .find_map(|raw| parse_usage(Some(raw)).map(|usage| (raw, usage)));
            let final_usage = usage.is_some()
                && (kind != "error"
                    || (event_type == Some("response.completed")
                        && event["response"]["status"] == "completed"));
            if let Some((raw, usage)) = usage {
                self.usage_details.observe(raw);
                output.push(ModelEvent::Usage(usage));
            }
            let error = anyhow::Error::new(StreamError::from_envelope(&event, sse_event, kind));
            return Err(if final_usage {
                error.context(FinalUsageError)
            } else {
                error
            });
        }
        let kind = event_type.unwrap_or_default();
        if kind != "response.completed"
            && self.review.discard(|| match kind {
                "response.output_item.added" | "response.output_item.done" => {
                    Self::non_text_item(&event["item"])
                }
                _ => {
                    let family = kind
                        .strip_prefix("response.")
                        .and_then(|s| s.split('.').next())
                        .unwrap_or("");
                    family.ends_with("_call")
                        || family.contains("_call_")
                        || matches!(
                            family,
                            "audio"
                                | "output_audio"
                                | "audio_transcript"
                                | "output_audio_transcript"
                        )
                        || (family == "content_part"
                            && !matches!(
                                event["part"]["type"].as_str(),
                                Some("output_text" | "refusal")
                            ))
                }
            })
        {
            return Ok(());
        }
        match kind {
            kind @ ("response.reasoning_summary_text.delta"
            | "response.reasoning_summary_text.done"
            | "response.reasoning_text.delta"
            | "response.reasoning_text.done"
            | "response.reasoning_summary_part.added"
            | "response.reasoning_summary_part.done") => {
                let summary = kind.starts_with("response.reasoning_summary_");
                if kind.contains("_part.") && event["part"]["type"] != "summary_text" {
                    return Ok(());
                }
                let text = if kind.contains("_part.") {
                    &event["part"]["text"]
                } else if !kind.ends_with(".delta") {
                    &event["text"]
                } else {
                    &event["delta"]
                };
                let text = text.as_str().context("reasoning text must be a string")?;
                let update = if kind.ends_with(".added") {
                    Update::Added(text)
                } else if kind.ends_with(".delta") {
                    Update::Delta(text)
                } else {
                    Update::Full(text)
                };
                self.reasoning_part(
                    event["item_id"]
                        .as_str()
                        .context("missing reasoning item ID")?,
                    if summary {
                        ReasoningKind::Summary
                    } else {
                        ReasoningKind::Text
                    },
                    event[if summary {
                        "summary_index"
                    } else {
                        "content_index"
                    }]
                    .as_u64()
                    .and_then(|i| usize::try_from(i).ok())
                    .context("invalid reasoning part index")?,
                    update,
                    output,
                )?;
            }
            "response.output_item.added" => {
                self.progress |= item_has_output(&event["item"]);
                self.stage_added_reasoning(&event["item"], output)?;
                self.visible.output_item(
                    &event["item"],
                    event["output_index"].as_u64(),
                    false,
                    output,
                )?;
            }
            "response.output_text.delta" | "response.refusal.delta" => {
                if event["delta"].as_str().is_some_and(|s| !s.is_empty()) {
                    self.progress = true;
                }
                self.visible.delta(
                    &event,
                    event_type == Some("response.refusal.delta"),
                    self.retain_limit.unwrap_or(MAX_SSE_BYTES),
                    &mut self.shape,
                    output,
                )?;
            }
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                let field = if event_type == Some("response.function_call_arguments.done") {
                    "arguments"
                } else {
                    "delta"
                };
                self.progress |= event[field].as_str().is_some_and(|s| !s.is_empty());
            }
            "response.audio.delta" => {
                if let Some(delta) = event["delta"].as_str() {
                    if !delta.is_empty() {
                        self.progress = true;
                    }
                    self.audio.push_str(delta);
                    if self.audio.len() > MAX_LOCAL_MEDIA_BYTES * 2 {
                        bail!("audio output exceeds encoded size limit");
                    }
                }
            }
            "response.audio.done" => {
                if !self.audio.is_empty() {
                    output.push(ModelEvent::Binary {
                        modality: Modality::Audio,
                        mime_type: "audio/mpeg".into(),
                        data: STANDARD
                            .decode(std::mem::take(&mut self.audio))
                            .context("invalid response audio base64")?,
                    });
                }
            }
            "response.output_item.done" => {
                let item = &event["item"];
                self.record_item(item, event["output_index"].as_u64(), output)?;
                self.visible
                    .output_item(item, event["output_index"].as_u64(), true, output)?;
                self.progress |= item_has_output(item);
                if item["type"] == "image_generation_call"
                    && let Some(result) = item["result"].as_str()
                {
                    output.push(ModelEvent::Binary {
                        modality: Modality::Image,
                        mime_type: "image/png".into(),
                        data: STANDARD
                            .decode(result)
                            .context("invalid generated image base64")?,
                    });
                }
            }
            "response.completed" => {
                self.usage_details
                    .observe_response_id(event["response"].get("id"));
                if event["response"]["status"] != "completed" {
                    bail!("Responses request did not complete successfully");
                }
                let terminal_usage = parse_usage(event["response"].get("usage"));
                if let Some(usage) = &terminal_usage {
                    self.usage_details.observe(&event["response"]["usage"]);
                    output.push(ModelEvent::Usage(usage.clone()));
                }
                self.review.discard(|| {
                    event["response"]["output"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(Self::non_text_item))
                });
                if let Err(error) = self
                    .review
                    .require_text()
                    .and_then(|()| self.complete_response_output(&event["response"], output))
                {
                    // 回放冲突、工具额度和推理快照错误也不能覆盖已经接收的末次 usage。
                    return Err(if terminal_usage.is_some() {
                        error.context(FinalUsageError)
                    } else {
                        error
                    });
                }

                self.finished = true;
                self.done = true;
            }
            _ => {}
        }
        Ok(())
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
mod truncated_usage_tests {
    use super::*;

    #[test]
    fn partial_responses_call_waits_for_terminal_usage_without_becoming_a_tool() {
        for chunk_bytes in [1, 17, usize::MAX] {
            for terminal in ["response.incomplete", "response.completed"] {
                let call = json!({"type":"function_call","id":"item-partial",
                    "call_id":"call-partial","name":"fs_write","status":"incomplete",
                    "arguments":"{\"path\":\"notes/output.txt\""});
                let mut response = json!({"status":"completed","output":[call.clone()],
                    "usage":{"input_tokens":12331,"output_tokens":32000}});
                if terminal == "response.incomplete" {
                    response["status"] = json!("incomplete");
                    response["incomplete_details"] = json!({"reason":"max_output_tokens"});
                }
                let wire = format!(
                    "data: {}\n\ndata: {}\n\n",
                    json!({"type":"response.output_item.done","item":call}),
                    json!({"type":terminal,"response":response})
                );
                let mut decoder = Decoder::Responses(ResponsesDecoder::default());
                let mut events = Vec::new();
                let mut error = None;
                for chunk in wire.as_bytes().chunks(chunk_bytes.min(wire.len())) {
                    match decoder.feed(chunk) {
                        Ok(part) => events.extend(part),
                        Err(err) => {
                            error = Some(err);
                            break;
                        }
                    }
                }
                let error = error.unwrap_or_else(|| decoder.finish().unwrap_err());
                assert!(error.is::<FinalUsageError>());
                assert_eq!(
                    events
                        .iter()
                        .filter(|e| matches!(e, ModelEvent::Usage(_)))
                        .count(),
                    1
                );
                assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(u)
                    if u.input_tokens == 12331 && u.output_tokens == 32000)));
                assert!(!events.iter().any(|e| matches!(e, ModelEvent::ToolCall(_))));
                if terminal == "response.incomplete" {
                    assert_eq!(
                        error
                            .downcast_ref::<StreamError>()
                            .unwrap()
                            .reason
                            .as_deref(),
                        Some("max_output_tokens")
                    );
                } else {
                    assert_eq!(
                        error.downcast_ref::<ModelFailure>(),
                        Some(&ModelFailure::Incomplete)
                    );
                }
            }
        }
    }

    #[test]
    fn partial_responses_call_without_terminal_keeps_usage_unknown() {
        let call = json!({"type":"response.output_item.done","item":{
            "type":"function_call","call_id":"call-partial","name":"fs_write",
            "arguments":"{\"path\":\"notes/output.txt\""}});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        assert!(
            decoder
                .feed(format!("data: {call}\n\n").as_bytes())
                .unwrap()
                .is_empty()
        );
        let error = decoder.finish().unwrap_err();
        assert!(!error.is::<FinalUsageError>());
        assert_eq!(
            error.downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Incomplete)
        );
    }

    #[test]
    fn zero_usage_is_known_but_missing_or_scalar_usage_is_not() {
        assert!(parse_usage(Some(&json!({"input_tokens":0,"output_tokens":0}))).is_some());
        assert!(parse_usage(Some(&json!({"prompt_tokens":0,"completion_tokens":0}))).is_some());
        for value in [json!(0), json!(null), json!({}), json!({"input_tokens":0})] {
            assert!(parse_usage(Some(&value)).is_none());
        }
        for (kind, known) in [("response.failed", true), ("error", false)] {
            let event = json!({"type":kind,"response":{
                "usage":{"input_tokens":0,"output_tokens":0},
                "error":{"code":"server_error"}
            }});
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let events = decoder
                .feed(format!("data: {event}\n\n").as_bytes())
                .unwrap();
            assert!(events.iter().any(
                |e| matches!(e, ModelEvent::Usage(u) if u.input_tokens == 0 && u.output_tokens == 0)
            ));
            assert_eq!(decoder.finish().unwrap_err().is::<FinalUsageError>(), known);
        }
    }

    #[test]
    fn local_budget_rejection_is_known_zero_usage_and_agent_limit() {
        let event = json!({"type":"response.failed","response":{
            "status":"failed","output":[],
            "usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0},
            "error":{"code":"budget_exhausted","type":"budget_exhausted"}
        }});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let events = decoder
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens == 0 && u.output_tokens == 0)
        );
        let error = decoder.finish().unwrap_err();
        assert!(error.is::<FinalUsageError>());
        let outcome = terminal_outcome(&error).unwrap();
        assert_eq!(outcome.code, "MODEL_SHARED_BUDGET_EXHAUSTED");
        assert_eq!(outcome.class, "agent");
    }

    #[test]
    fn final_usage_marker_requires_terminal_framing() {
        for (tail, known) in [("data: [DONE]\n\n", true), ("", true), ("data: {", false)] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            let wire = concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20}}\n\n"
            ).to_owned() + tail;
            let events = decoder.feed(wire.as_bytes()).unwrap();
            assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(_))));
            let error = decoder.finish().unwrap_err();
            assert_eq!(error.is::<FinalUsageError>(), known);
        }
    }

    #[test]
    fn responses_final_usage_marker_excludes_generic_errors_and_missing_usage() {
        for kind in ["response.failed", "response.incomplete", "error"] {
            for with_usage in [false, true] {
                let mut decoder = Decoder::Responses(ResponsesDecoder::default());
                let mut event = json!({"type":kind, "response":{"error":{"code":"server_error"}}});
                if with_usage {
                    event["response"]["usage"] = json!({"input_tokens":10,"output_tokens":20});
                }
                let result = decoder.feed(format!("data: {event}\n\n").as_bytes());
                let error = if with_usage {
                    assert!(
                        result
                            .unwrap()
                            .iter()
                            .any(|event| matches!(event, ModelEvent::Usage(_)))
                    );
                    decoder.finish().unwrap_err()
                } else {
                    result.unwrap_err()
                };
                assert_eq!(error.is::<FinalUsageError>(), with_usage && kind != "error");
                assert!(error.downcast_ref::<StreamError>().is_some());
            }
        }
    }

    #[test]
    fn chat_cumulative_usage_counts_each_request_once_even_with_duplicate_trailers() {
        let mut d = Decoder::Chat(ChatDecoder::default());
        let mut total = ModelUsage::default();
        for value in [
            json!({"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":1}}),
            json!({"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens":2}}),
            json!({"choices":[],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens":2}}),
        ] {
            for event in d.feed(format!("data: {value}\n\n").as_bytes()).unwrap() {
                if let ModelEvent::Usage(u) = event {
                    total.add_assign(&u);
                }
            }
        }
        d.finish().unwrap();
        assert_eq!(
            (
                total.input_tokens,
                total.cached_input_tokens,
                total.output_tokens
            ),
            (100, 80, 2)
        );
        assert_eq!(d.usage_details()["cachedInputTokens"], 80);
    }

    #[test]
    fn intermediate_usage_before_length_is_not_final_consumption() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        decoder.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":1}}\n\n").unwrap();
        let error = decoder.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n").unwrap_err();
        assert!(!error.is::<FinalUsageError>());
        assert_eq!(
            error.downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Truncated)
        );
    }

    #[test]
    fn optional_counters_preserve_unknown_and_both_wire_formats() {
        let mut details = UsageDetails::default();
        details.observe(&json!({"prompt_tokens_details":{"cached_tokens":12},"completion_tokens_details":{"reasoning_tokens":3}}));
        assert_eq!((details.cached, details.reasoning), (Some(12), Some(3)));
        details.observe(&json!({"input_tokens_details":{"cached_tokens":8},"output_tokens_details":{"reasoning_tokens":2}}));
        assert_eq!((details.cached, details.reasoning), (Some(20), Some(5)));
        details.observe(&json!({}));
        assert_eq!((details.cached, details.reasoning), (None, None));
    }

    #[test]
    fn malformed_or_partial_usage_tail_preserves_truncated_reason_and_known_usage() {
        for tail in [
            b"data: not-json\n\n".as_slice(),
            b"data: {\"usage\":".as_slice(),
        ] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            let prefix = concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}\n\n"
            );
            let events = decoder.feed(prefix.as_bytes()).unwrap();
            assert!(
                matches!(events.as_slice(), [ModelEvent::Usage(usage)] if usage.input_tokens == 7 && usage.output_tokens == 3)
            );
            if let Err(error) = decoder.feed(tail) {
                assert_eq!(
                    error.downcast_ref::<ModelFailure>(),
                    Some(&ModelFailure::Truncated)
                );
            }
            assert_eq!(
                decoder.finish().unwrap_err().downcast_ref::<ModelFailure>(),
                Some(&ModelFailure::Truncated)
            );
            assert!(
                matches!(decoder, Decoder::Chat(ref chat) if chat.stop_reason.as_deref() == Some("length"))
            );
        }
    }

    #[test]
    fn chat_trailing_empty_fields_succeed_while_nonempty_post_completion_fails() {
        let mut ok = Decoder::Chat(ChatDecoder::default());
        for frame in [
            json!({"choices":[{"index":0,"delta":{"reasoning_content":"plan"},"finish_reason":null}]}),
            json!({"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}),
            json!({"choices":[{"index":0,"delta":{"content":"","reasoning_content":"","tool_calls":[]},"finish_reason":null}],"usage":{"prompt_tokens":9,"completion_tokens":3}}),
        ] {
            ok.feed(format!("data: {frame}\n\n").as_bytes()).unwrap();
        }
        ok.feed(b"data: [DONE]\n\n").unwrap();
        assert!(ok.done());

        for (bad_delta, expected) in [
            (
                json!({"reasoning_content":"late"}),
                "reasoning after completion",
            ),
            (
                json!({"content":"","refusal":"late","reasoning_content":"","tool_calls":[]}),
                "text received after model completion",
            ),
            (
                json!({"reasoning_content":["late"]}),
                "invalid reasoning_content after completion",
            ),
            (
                json!({"content":"","refusal":{"text":"late"}}),
                "invalid refusal after completion",
            ),
            (
                json!({"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]}),
                "tool data after completion",
            ),
            (json!({"tool_calls":"bad"}), "invalid tool_calls"),
        ] {
            let mut d = Decoder::Chat(ChatDecoder::default());
            d.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n")
                .unwrap();
            let err = d
                .feed(
                    format!(
                        "data: {}\n\n",
                        json!({"choices":[{"index":0,"delta":bad_delta,"finish_reason":null}]})
                    )
                    .as_bytes(),
                )
                .unwrap_err();
            assert!(
                format!("{err:#}").contains(expected),
                "expected {expected}, got {err:#}"
            );
        }
    }

    #[test]
    fn chat_text_prefers_nonempty_content_then_refusal() {
        for (content, expected) in [("", "refused"), ("answer", "answer")] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            let frame = json!({"choices":[{"index":0,"delta":{"content":content,"refusal":"refused"},"finish_reason":"stop"}]});
            let events = decoder
                .feed(format!("data: {frame}\n\n").as_bytes())
                .unwrap();
            assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(text)] if text == expected));
            decoder.finish().unwrap();
        }
    }

    #[test]
    fn responses_late_empty_part_added_and_non_summary_parts_do_not_conflict() {
        let mut d = Decoder::Responses(ResponsesDecoder::default());
        for frame in [
            json!({"type":"response.reasoning_summary_text.delta","item_id":"rs_1","summary_index":0,"delta":"step 1"}),
            json!({"type":"response.reasoning_summary_part.added","item_id":"rs_1","summary_index":0,"part":{"type":"summary_text","text":""}}),
            json!({"type":"response.reasoning_summary_part.added","item_id":"rs_1","summary_index":1,"part":{"type":"other_part"}}),
            json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"step 1"}]}]}}),
        ] {
            d.feed(format!("data: {frame}\n\n").as_bytes()).unwrap();
        }
        assert!(d.done());

        let mut conflict = Decoder::Responses(ResponsesDecoder::default());
        conflict
            .feed(b"data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"summary_index\":0,\"delta\":\"step 1\"}\n\n")
            .unwrap();
        let err = conflict
            .feed(b"data: {\"type\":\"response.reasoning_summary_part.done\",\"item_id\":\"rs_1\",\"summary_index\":0,\"part\":{\"type\":\"summary_text\",\"text\":\"different\"}}\n\n")
            .unwrap_err();
        assert!(format!("{err:#}").contains("conflicting reasoning snapshot"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upstream_error_categories_survive_without_echoing_sensitive_text() {
        let mut chat = Decoder::Chat(ChatDecoder::default());
        let data = format!(
            "data: {}\n\n",
            json!({"error":{
                "code":"context_length_exceeded","type":"invalid_request_error",
                "message":"Bearer secret-api-key; private prompt", "request_id":"secret-api-key"
            }})
        );
        let error = chat.feed(data.as_bytes()).unwrap_err().to_string();
        assert!(error.contains("context_length_exceeded"));
        assert!(error.contains("invalid_request_error"));
        assert!(!error.contains("secret-api-key"));
        assert!(!error.contains("private prompt"));
        for event in [
            json!({"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"secret-api-key"}}}),
            json!({"type":"error","code":"rate_limit_exceeded","message":"secret-api-key"}),
            json!({"type":"response.incomplete","response":{"error":null,"incomplete_details":{"reason":"max_output_tokens"}}}),
        ] {
            let expected = event["response"]["error"]["code"]
                .as_str()
                .or_else(|| event["code"].as_str())
                .or_else(|| event["response"]["incomplete_details"]["reason"].as_str())
                .unwrap();
            let error = ResponsesDecoder::default()
                .feed(format!("data: {event}\n\n").as_bytes())
                .unwrap_err()
                .to_string();
            assert!(error.contains(expected), "{error}");
            assert!(!error.contains("secret-api-key"));
        }
        let error = StreamError::from_value(
            &json!({"code":"secret-api-key","type":"private prompt","message":"secret"}),
            "error",
        )
        .to_string();
        assert!(!error.contains("secret"));
        assert!(!error.contains("private"));
    }

    #[test]
    fn untyped_responses_error_preserves_category_and_private_detail() {
        for (kind, retry) in [("api_error", true), ("authentication_error", false)] {
            let event = json!({"error":{"type":kind,"message":"private-provider-detail"}});
            let error = ResponsesDecoder::default()
                .feed(format!("data: {event}\n\n").as_bytes())
                .unwrap_err();
            assert_eq!(is_network_error(&error), retry);
            let detail = error.downcast_ref::<StreamError>().unwrap();
            assert_eq!(detail.error_type.as_deref(), Some(kind));
            assert!(
                detail
                    .private_detail
                    .0
                    .to_string()
                    .contains("private-provider-detail")
            );
            assert!(
                !serde_json::to_string(detail)
                    .unwrap()
                    .contains("private-provider-detail")
            );
            assert!(!error.to_string().contains("private-provider-detail"));
        }
    }

    #[test]
    fn response_error_framing_keeps_known_usage_separate_from_confirmed_final_usage() {
        for (header, status, final_usage) in [
            ("message", Value::Null, false),
            ("response.failed", json!("failed"), true),
            ("response.completed", json!("completed"), true),
            ("response.completed", json!("in_progress"), false),
        ] {
            let event = json!({"response":{"status":status,"error":{"code":"invalid_api_key","type":"server_error"},
                "usage":{"input_tokens":8,"output_tokens":3}}});
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let events = decoder
                .feed(format!("event: {header}\ndata: {event}\n\n").as_bytes())
                .unwrap();
            assert!(
                matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens==8 && u.output_tokens==3)
            );
            let err = decoder.finish().unwrap_err();
            assert!(!is_network_error(&err));
            assert_eq!(err.is::<FinalUsageError>(), final_usage);
            assert_eq!(
                terminal_outcome(&err).unwrap().details.unwrap()["code"],
                "invalid_api_key"
            );
        }
    }

    #[test]
    fn mixed_and_untyped_error_envelopes_cannot_release_a_completion() {
        for (body, label) in [
            (
                json!({"incomplete_details":{"reason":"max_output_tokens"}}),
                Some("max_output_tokens"),
            ),
            (
                json!({"type":"server_error","response":{"error":{"code":"unauthorized"}}}),
                Some("unauthorized"),
            ),
            (json!({"type":"server_error","error":{"code":73}}), None),
            (json!({"code":{"private":"not a known code"}}), None),
        ] {
            for mut decoder in [
                Decoder::Chat(ChatDecoder::default()),
                Decoder::Responses(ResponsesDecoder::default()),
            ] {
                let mut frame = body.clone();
                frame["usage"] = json!({"input_tokens":7,"output_tokens":1});
                let events = decoder.feed(response_frame(frame).as_bytes()).unwrap();
                assert!(
                    matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens == 7 && u.output_tokens == 1)
                );
                let err = decoder.finish().unwrap_err();
                assert!(!is_network_error(&err));
                assert!(!err.is::<FinalUsageError>());
                if let Some(label) = label {
                    assert!(err.to_string().contains(label));
                }
            }
        }
    }

    #[test]
    fn watchdog_classifies_sse_network_errors_without_retrying_permanent_failures() {
        for (value, retry) in [
            (json!({"code":"rate_limit_exceeded"}), true),
            (json!({"type":"rate_limit_error"}), true),
            (json!({"type":"server_error"}), true),
            (json!({"type":"api_error"}), true),
            (json!({"type":"overloaded_error"}), true),
            (
                json!({"code":"server_is_overloaded","type":"service_unavailable_error"}),
                true,
            ),
            (json!({"code":"server_is_overloaded"}), true),
            (json!({"type":"service_unavailable_error"}), true),
            (
                json!({"code":"insufficient_quota","type":"service_unavailable_error"}),
                false,
            ),
            (
                json!({"code":"insufficient_quota","type":"server_error"}),
                false,
            ),
            (json!({"type":"authentication_error"}), false),
            (json!({"code":"invalid_api_key"}), false),
            (json!({"type":"permission_error"}), false),
            (json!({"type":"invalid_request_error"}), false),
            (json!({"code":"context_length_exceeded"}), false),
            (json!({"reason":"max_output_tokens"}), false),
            (
                json!({"message":"connection error in untrusted text"}),
                false,
            ),
        ] {
            for mut decoder in [
                Decoder::Chat(ChatDecoder::default()),
                Decoder::Responses(ResponsesDecoder::default()),
            ] {
                let event = json!({"type":"error", "error":value});
                let error = decoder
                    .feed(format!("data: {event}\n\n").as_bytes())
                    .unwrap_err();
                assert_eq!(is_network_error(&error), retry, "{value}");
            }
        }
        let error = ResponsesDecoder::default()
            .feed(b"data: [DONE]\n\n")
            .unwrap_err();
        assert!(is_network_error(&error));
    }

    #[test]
    fn a_late_upstream_error_preserves_classification_and_never_releases_tools() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let input = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"x\",\"function\":{\"name\":\"fs_write\",\"arguments\":\"{}\"}}]}}]}\n\n",
            "data: {\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"secret\"}}\n\n"
        );
        let events = decoder.feed(input.as_bytes()).unwrap();
        assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(_)]));
        let error = decoder.finish().unwrap_err();
        assert!(is_network_error(&error));
        let error = error.to_string();
        assert!(error.contains("rate_limit_exceeded"));
        assert!(!error.contains("secret"));
    }

    #[test]
    fn response_error_diagnostics_keep_event_kind_and_bound_provider_labels() {
        for kind in ["response.failed", "response.incomplete", "error"] {
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let event = json!({"type":kind,"error":null,"response":{"error":{
                "code":"x".repeat(65),"type":"unsafe\nprivate-input","message":"fixture-secret"
            }}});
            let error = decoder
                .feed(format!("data: {event}\n\n").as_bytes())
                .unwrap_err();
            let detail =
                serde_json::to_value(error.downcast_ref::<StreamError>().unwrap()).unwrap();
            assert_eq!(detail["eventType"], kind);
            assert_eq!(detail["errorShape"], "object");
            assert!(detail["code"].is_null() && detail["errorType"].is_null());
            assert!(!detail.to_string().contains("fixture-secret"));
        }
    }

    #[test]
    fn tool_markup_in_content_stays_text_even_when_native_calls_are_present() {
        let text = "<think>notes</think><tool_call><function=fs_write><parameter=path>marker</parameter></function></tool_call>";
        for native in [false, true] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            let mut delta = json!({"content":text});
            if native {
                delta["tool_calls"] = json!([{"index":0,"id":"native-call",
                    "type":"function","function":{"name":"fs_stat","arguments":"{}"}}]);
            }
            let event = json!({"choices":[{"index":0,"delta":delta,
                "finish_reason":if native {"tool_calls"} else {"stop"}}]});
            let events = decoder
                .feed(format!("data: {event}\n\ndata: [DONE]\n\n").as_bytes())
                .unwrap();
            let visible: String = events
                .iter()
                .filter_map(|event| match event {
                    ModelEvent::TextDelta(text) => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(visible, text);
            let calls: Vec<_> = events
                .iter()
                .filter_map(|event| match event {
                    ModelEvent::ToolCall(call) => Some(call),
                    _ => None,
                })
                .collect();
            assert_eq!(calls.len(), usize::from(native));
            assert!(
                calls
                    .iter()
                    .all(|call| call.id == "native-call" && call.name == "fs_stat")
            );
        }
    }

    #[test]
    fn chat_reasoning_is_preserved_separately_from_visible_text() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let bytes = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"inspect \"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"then test\",\"content\":\"done\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let events = decoder.feed(bytes.as_bytes()).unwrap();
        assert!(
            events
                .iter()
                .any(|e| matches!(e, ModelEvent::TextDelta(text) if text == "done"))
        );
        assert_eq!(
            events
                .iter()
                .filter_map(|e| match e {
                    ModelEvent::ReasoningDelta { delta, .. } => Some(delta.as_str()),
                    _ => None,
                })
                .collect::<String>(),
            "inspect then test"
        );
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ModelEvent::ProviderContext(_)))
        );
    }

    #[test]
    fn reasoning_is_emitted_before_completion_across_utf8_frame_boundaries() {
        let frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"思考🙂\",\"content\":null}}]}\n\n";
        for split in 0..=frame.len() {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            let mut events = decoder.feed(&frame.as_bytes()[..split]).unwrap();
            events.extend(decoder.feed(&frame.as_bytes()[split..]).unwrap());
            assert_eq!(events, vec![ModelEvent::reasoning("思考🙂")]);
            assert!(!decoder.done());
        }
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let empty =
            b"data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"\"}}]}\n\n";
        assert!(decoder.feed(empty).unwrap().is_empty());
    }

    fn response_frame(value: Value) -> String {
        format!("data: {value}\n\n")
    }

    #[test]
    fn responses_reasoning_keeps_items_parts_and_kinds_without_repeating_snapshots() {
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let item = json!({"type":"reasoning","id":"rs1","summary":[{"type":"summary_text","text":"检查依赖"},{"type":"summary_text","text":"再验证"}],"content":[{"type":"reasoning_text","text":"raw text"}],"encrypted_content":"private-opaque"});
        let frames = [
            json!({"type":"response.reasoning_summary_part.added","item_id":"rs1","summary_index":0,"part":{"type":"summary_text","text":""}}),
            json!({"type":"response.reasoning_summary_text.delta","item_id":"rs1","summary_index":0,"delta":"检查"}),
            json!({"type":"response.reasoning_summary_text.done","item_id":"rs1","summary_index":0,"text":"检查依赖"}),
            json!({"type":"response.reasoning_summary_part.done","item_id":"rs1","summary_index":0,"part":{"type":"summary_text","text":"检查依赖"}}),
            json!({"type":"response.reasoning_text.delta","item_id":"rs1","content_index":0,"delta":"raw "}),
            json!({"type":"response.reasoning_text.done","item_id":"rs1","content_index":0,"text":"raw text"}),
            json!({"type":"response.output_item.done","item":item}),
            json!({"type":"response.completed","response":{"status":"completed","output":[item, {"type":"reasoning","id":"rs2","summary":[{"type":"summary_text","text":"第二项"}]}]}}),
        ];
        let mut parts = std::collections::BTreeMap::<_, String>::new();
        let mut contexts = Vec::new();
        for (n, frame) in frames.into_iter().enumerate() {
            let bytes = response_frame(frame);
            let mut events = Vec::new();
            // 每字节分包覆盖非 ASCII 字符；分帧完成前不产生语义增量。
            for byte in bytes.bytes() {
                events.extend(decoder.feed(&[byte]).unwrap());
            }
            if n == 1 {
                assert!(
                    matches!(events.as_slice(), [ModelEvent::ReasoningDelta { delta, .. }] if delta == "检查")
                );
            }
            for event in events {
                match event {
                    ModelEvent::ReasoningDelta {
                        item_id,
                        kind,
                        index,
                        delta,
                    } => parts
                        .entry((item_id, kind, index))
                        .or_default()
                        .push_str(&delta),
                    ModelEvent::ProviderContext(context) => contexts.push(context),
                    _ => panic!("unexpected reasoning event"),
                }
            }
        }
        assert_eq!(parts.len(), 4);
        assert_eq!(
            parts[&("rs1".into(), ReasoningKind::Summary, 0)],
            "检查依赖"
        );
        assert_eq!(parts[&("rs1".into(), ReasoningKind::Summary, 1)], "再验证");
        assert_eq!(parts[&("rs1".into(), ReasoningKind::Text, 0)], "raw text");
        assert_eq!(parts[&("rs2".into(), ReasoningKind::Summary, 0)], "第二项");
        assert_eq!(contexts.len(), 1);
        assert_eq!(contexts[0]["items"].as_array().unwrap().len(), 2);
        assert_eq!(contexts[0]["items"][0], item);
        assert!(decoder.done());
    }

    #[test]
    fn responses_opaque_reasoning_is_context_only_and_failure_keeps_emitted_prefix() {
        let opaque =
            json!({"type":"reasoning","id":"opaque","summary":[],"encrypted_content":"private"});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        assert!(
            decoder
                .feed(
                    response_frame(json!({"type":"response.output_item.done","item":opaque}))
                        .as_bytes()
                )
                .unwrap()
                .is_empty()
        );
        let events = decoder.feed(response_frame(json!({"type":"response.completed","response":{"status":"completed","output":[opaque]}})).as_bytes()).unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::ProviderContext(v)] if v["items"] == json!([opaque]))
        );

        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let frames = response_frame(
            json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"partial"}),
        ) + &response_frame(
            json!({"type":"response.failed","response":{"error":{"code":"server_error"}}}),
        );
        let events = decoder.feed(frames.as_bytes()).unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::ReasoningDelta {delta,..}] if delta == "partial")
        );
        assert!(decoder.finish().is_err());
    }

    #[test]
    fn responses_reasoning_rejects_conflicts_and_unbounded_indices() {
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        decoder.feed(response_frame(json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"prefix"})).as_bytes()).unwrap();
        assert!(decoder.feed(response_frame(json!({"type":"response.reasoning_summary_text.done","item_id":"r","summary_index":0,"text":"different"})).as_bytes()).is_err());
        for index in [
            json!(-1),
            json!(usize::MAX / 2),
            json!(u64::MAX),
            json!(null),
        ] {
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            assert!(decoder.feed(response_frame(json!({"type":"response.reasoning_text.delta","item_id":"r","content_index":index,"delta":"x"})).as_bytes()).is_err());
        }
    }

    #[test]
    fn progressive_added_snapshots_do_not_repeat_or_replace_the_same_part() {
        let added = |s: &str| {
            json!({"type":"response.output_item.added","item":{
            "type":"reasoning","id":"r","summary":[{"type":"summary_text","text":s}]}})
        };
        let delta = |s: &str| json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":s});
        let completed = json!({"type":"response.completed","response":{"status":"completed","output":[
            {"type":"reasoning","id":"r","summary":null}]}});
        let mut d = Decoder::Responses(ResponsesDecoder::default());
        for f in [added("A"), delta("B"), added("AB"), delta("C")] {
            assert!(d.feed(response_frame(f).as_bytes()).unwrap().is_empty());
        }
        let out = d.feed(response_frame(completed).as_bytes()).unwrap();
        assert!(out.iter().any(|e| matches!(e, ModelEvent::ProviderContext(ctx) if ctx["items"][0]["summary"][0]["text"]=="ABC")));
        let mut d = Decoder::Responses(ResponsesDecoder::default());
        d.feed(response_frame(added("one")).as_bytes()).unwrap();
        let err = d.feed(response_frame(added("two")).as_bytes()).unwrap_err();
        assert_eq!(terminal_outcome(&err).unwrap().source, "provider_stream");
        assert!(!is_network_error(&err));
        let mut d = Decoder::Responses(ResponsesDecoder::default());
        for cipher in ["one", "two"] {
            let mut frame = added("A");
            frame["item"]["encrypted_content"] = json!(cipher);
            let outcome = d.feed(response_frame(frame).as_bytes());
            if cipher == "one" {
                assert!(outcome.unwrap().is_empty());
            } else {
                assert_eq!(
                    terminal_outcome(&outcome.unwrap_err()).unwrap().source,
                    "provider_stream"
                );
            }
        }
    }

    #[test]
    fn item_done_without_text_waits_for_the_actual_final_snapshot() {
        let added = json!({"type":"response.output_item.added","output_index":0,"item":{
            "type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"A"}]}});
        let delta = json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"ABA"});
        let item = |summary: Value| json!({"type":"reasoning","id":"r","summary":summary});
        let opened =
            json!({"type":"response.output_item.done","output_index":0,"item":item(Value::Null)});
        let text = |events: &[ModelEvent]| {
            events
                .iter()
                .filter_map(|e| match e {
                    ModelEvent::ReasoningDelta { delta, .. } => Some(delta.as_str()),
                    _ => None,
                })
                .collect::<String>()
        };
        for expected in ["ABA", "AABA"] {
            let mut d = Decoder::Responses(ResponsesDecoder::default());
            let mut events = Vec::new();
            for frame in [&added, &delta, &opened] {
                events.extend(d.feed(response_frame(frame.clone()).as_bytes()).unwrap());
            }
            let visible = text(&events);
            assert!("ABA".starts_with(&visible) && "AABA".starts_with(&visible));
            let terminal = item(json!([{"type":"summary_text","text":expected}]));
            let frame = json!({"type":"response.completed","response":{"status":"completed","output":[terminal]}});
            events.extend(d.feed(response_frame(frame).as_bytes()).unwrap());
            assert!(d.finish().unwrap().is_empty());
            assert_eq!(text(&events), expected);
            assert!(
                events
                    .iter()
                    .any(|e| matches!(e,ModelEvent::ProviderContext(v) if v["items"][0]==terminal))
            );
        }
    }

    #[test]
    fn completed_part_text_checks_prior_deltas_before_releasing_a_tool() {
        let call = json!({"type":"function_call","id":"tool","call_id":"call","name":"echo","arguments":"{}","status":"completed"});
        let reasoning = |summary: Value| json!({"type":"reasoning","id":"r","summary":summary});
        for wrapper in [false, true] {
            for done in ["A", "AX"] {
                let complete = if wrapper {
                    json!({"type":"response.reasoning_summary_part.done","item_id":"r","summary_index":0,
                        "part":{"type":"summary_text","text":done}})
                } else {
                    json!({"type":"response.reasoning_summary_text.done","item_id":"r","summary_index":0,"text":done})
                };
                let frames = [
                    json!({"type":"response.output_item.done","output_index":1,"item":call}),
                    json!({"type":"response.output_item.added","output_index":0,"item":reasoning(json!([{"type":"summary_text","text":"A"}]))}),
                    json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"X"}),
                    complete,
                    json!({"type":"response.completed","response":{"status":"completed","output":[reasoning(Value::Null),call]}}),
                ];
                let mut decoder = Decoder::Responses(ResponsesDecoder::default());
                let mut events = Vec::new();
                let result = frames
                    .into_iter()
                    .try_for_each(|f| -> anyhow::Result<()> {
                        events.extend(decoder.feed(response_frame(f).as_bytes())?);
                        if let Some(err) = decoder.take_pending_error() {
                            return Err(err);
                        }
                        Ok(())
                    })
                    .and_then(|()| decoder.finish());
                let dispatched = events
                    .iter()
                    .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                    .count();
                if done == "A" {
                    assert_eq!(
                        terminal_outcome(&result.unwrap_err()).unwrap().source,
                        "provider_stream"
                    );
                    assert_eq!(dispatched, 0);
                } else {
                    assert!(result.unwrap().is_empty());
                    assert_eq!(dispatched, 1);
                    assert!(events.iter().any(|e| matches!(e,ModelEvent::ProviderContext(v) if v["items"][0]["summary"][0]["text"]=="AX")));
                }
            }
        }
    }

    #[test]
    fn incompatible_restream_preserves_terminal_usage_without_dispatching_the_staged_tool() {
        let call = json!({"type":"function_call","id":"tool","call_id":"call","name":"echo","arguments":"{}","status":"completed"});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let mut seen = Vec::new();
        for frame in [
            json!({"type":"response.output_item.done","output_index":1,"item":call}),
            json!({"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"First confirmed"}]}}),
            json!({"type":"response.reasoning_summary_part.added","item_id":"r","summary_index":0,"part":{"type":"summary_text","text":"First "}}),
            json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"absent from the confirmed reasoning"}),
            json!({"type":"response.completed","response":{"status":"completed","output":[
                {"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"First confirmed part"}]},call
            ],"usage":{"input_tokens":5,"output_tokens":2}}}),
        ] {
            seen.extend(decoder.feed(response_frame(frame).as_bytes()).unwrap());
        }
        let err = decoder.finish().unwrap_err();
        assert_eq!(terminal_outcome(&err).unwrap().source, "provider_stream");
        assert!(seen.iter().any(
            |e| matches!(e, ModelEvent::Usage(u) if u.input_tokens == 5 && u.output_tokens == 2)
        ));
        assert!(
            !seen
                .iter()
                .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
        );
    }

    #[test]
    fn responses_final_reasoning_and_usage_survive_a_tool_budget_error() {
        let mut decoder = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits {
            require_call: false,
            max_calls: 0,
            ..ToolCallLimits::default()
        }));
        let events = decoder.feed(response_frame(json!({
            "type":"response.completed",
            "response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3},"output":[
                {"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"checked"}]},
                {"type":"function_call","call_id":"c","name":"test","arguments":"{}"}
            ]}
        })).as_bytes()).unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::Usage(usage), ModelEvent::ReasoningDelta {delta, ..}] if usage.input_tokens == 7 && usage.output_tokens == 3 && delta == "checked")
        );
        assert_eq!(
            tool_error_detail(&decoder.take_pending_error().unwrap()).unwrap()["budget"],
            "calls"
        );
        assert!(!decoder.done());
    }

    #[test]
    fn typed_truncation_survives_prior_events_without_releasing_partial_tools() {
        let bytes = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"working\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"x\",\"function\":{\"name\":\"run_command\",\"arguments\":\"{\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n"
        );
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let events = decoder.feed(bytes.as_bytes()).unwrap();
        assert!(events.iter().all(|e| !matches!(e, ModelEvent::ToolCall(_))));
        assert_eq!(
            decoder.finish().unwrap_err().downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Truncated)
        );
        assert_eq!(
            decoder
                .feed(b"data: [DONE]\n\n")
                .unwrap_err()
                .downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Truncated)
        );
        let mut incomplete = Decoder::Chat(ChatDecoder::default());
        assert_eq!(
            incomplete
                .finish()
                .unwrap_err()
                .downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Incomplete)
        );
    }

    #[test]
    fn tool_fragments_are_emitted_only_after_verified_completion() {
        let mut decoder = ChatDecoder::default();
        let mut events = Vec::new();
        for delta in [
            json!({"tool_calls":[{"index":0,"id":"call_","type":"function","function":{"name":"fs_","arguments":"{\"path\":"}}]}),
            json!({"tool_calls":[{"index":0,"id":"1","function":{"name":"stat","arguments":"\"workspace://repo\"}"}}]}),
        ] {
            for byte in format!(
                "data: {}\n\n",
                json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
            )
            .bytes()
            {
                events.extend(decoder.feed(&[byte]).unwrap());
            }
        }
        assert!(events.is_empty());
        assert!(decoder.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n").unwrap().is_empty());
        let events = decoder.feed(b"data: [DONE]\n\n").unwrap();
        let ModelEvent::ToolCall(call) = events.into_iter().next().unwrap() else {
            panic!("missing tool")
        };
        assert_eq!(call.id, "call_1");
        assert_eq!(call.name, "fs_stat");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&call.arguments).unwrap()["path"],
            "workspace://repo"
        );
    }
    #[test]
    fn truncated_or_inconsistent_tool_completions_do_not_release_calls() {
        for reason in ["stop", "length"] {
            let mut decoder = ChatDecoder::default();
            let input = format!(
                "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{"}}]}}]}),
                json!({"choices":[{"index":0,"delta":{},"finish_reason":reason}]})
            );
            assert!(decoder.feed(input.as_bytes()).is_err());
            assert!(Decoder::Chat(decoder).finish().is_err());
        }
    }
    #[test]
    fn completed_invalid_arguments_reach_the_tool_rejection_boundary() {
        let mut decoder = ChatDecoder::default();
        let input = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{"}}]}}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]})
        );
        let events = decoder.feed(input.as_bytes()).unwrap();
        assert!(matches!(&events[..], [ModelEvent::ToolCall(call)] if call.arguments == "{"));
        assert!(Decoder::Chat(decoder).finish().is_ok());
    }
    #[test]
    fn chat_sse_accepts_byte_split_utf8_and_crlf() {
        let input = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"你好\"},\"finish_reason\":null}]}\r\n\r\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        let mut decoder = ChatDecoder::default();
        let mut text = String::new();
        for byte in input.bytes() {
            for event in decoder.feed(&[byte]).unwrap() {
                if let ModelEvent::TextDelta(delta) = event {
                    text.push_str(&delta);
                }
            }
        }
        assert_eq!(text, "你好");
        assert!(decoder.done);
    }

    #[test]
    fn responses_sse_emits_text_media_and_usage() {
        let image = STANDARD.encode(b"png");
        let input = format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}}\n\ndata: {{\"type\":\"response.output_item.done\",\"item\":{{\"type\":\"image_generation_call\",\"result\":\"{image}\"}}}}\n\ndata: {{\"type\":\"response.completed\",\"response\":{{\"status\":\"completed\",\"usage\":{{\"input_tokens\":3,\"output_tokens\":2}}}}}}\n\n"
        );
        let events = ResponsesDecoder::default().feed(input.as_bytes()).unwrap();
        assert!(matches!(&events[0], ModelEvent::TextDelta(v) if v == "hello"));
        assert!(matches!(&events[1], ModelEvent::Binary { data, .. } if data == b"png"));
        assert!(matches!(&events[2], ModelEvent::Usage(v) if v.input_tokens == 3));
    }

    #[test]
    fn responses_never_release_tools_from_incomplete_or_failed_streams() {
        let call = json!({"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_test","name":"fs_write","arguments":"{}"}});
        for end in ["response.failed", "response.incomplete", "error"] {
            let mut decoder = ResponsesDecoder::default();
            assert!(
                decoder
                    .feed(format!("data: {call}\n\n").as_bytes())
                    .unwrap()
                    .is_empty()
            );
            assert!(
                decoder
                    .feed(format!("data: {}\n\n", json!({"type":end})).as_bytes())
                    .is_err()
            );
        }
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        assert!(
            decoder
                .feed(format!("data: {call}\n\n").as_bytes())
                .unwrap()
                .is_empty()
        );
        assert!(decoder.finish().is_err());
    }

    #[test]
    fn done_without_finish_is_not_success() {
        assert!(ChatDecoder::default().feed(b"data: [DONE]\n\n").is_err());
    }

    #[test]
    fn clean_eof_releases_validated_tools_once_and_preserves_usage() {
        for done_marker in [true, false] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            for event in [
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{}"}}]}}]}),
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
            ] {
                assert!(
                    decoder
                        .feed(format!("data: {event}\n\n").as_bytes())
                        .unwrap()
                        .is_empty()
                );
            }
            assert!(!decoder.done());
            let usage = decoder.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\n").unwrap();
            assert!(
                matches!(usage.as_slice(), [ModelEvent::Usage(v)] if v.input_tokens == 5 && v.output_tokens == 2)
            );
            let calls = if done_marker {
                decoder.feed(b"data: [DONE]\n\n").unwrap()
            } else {
                decoder.finish().unwrap()
            };
            assert!(
                matches!(calls.as_slice(), [ModelEvent::ToolCall(call)] if call.id == "call" && call.name == "fs_stat" && call.arguments == "{}")
            );
            assert!(decoder.done());
            assert!(decoder.finish().unwrap().is_empty());
        }
    }

    #[test]
    fn clean_eof_rejects_missing_finish_and_partial_sse_after_finish() {
        let finish =
            b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
        assert!(Decoder::Chat(ChatDecoder::default()).finish().is_err());
        for tail in [
            &b"data: {\"choices\":[],\"usage\":"[..],
            &b"data: {\"error\":{}}\n"[..],
            &b"data: [DONE]\n"[..],
            &b"data: "[..],
        ] {
            let mut decoder = Decoder::Chat(ChatDecoder::default());
            decoder.feed(finish).unwrap();
            decoder.feed(tail).unwrap();
            assert!(decoder.finish().is_err());
            assert!(!decoder.done());
        }
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        decoder.feed(&finish[..finish.len() - 1]).unwrap();
        assert!(decoder.finish().is_err());
    }

    #[test]
    fn clean_eof_does_not_hide_pending_error_after_finish() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let events = decoder.feed(concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"prefix\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"error\":{\"message\":\"late error\"}}\n\n"
        ).as_bytes()).unwrap();
        assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(text)] if text == "prefix"));
        assert!(
            decoder
                .finish()
                .unwrap_err()
                .to_string()
                .contains("streaming error")
        );
    }

    #[test]
    fn empty_data_lines_cannot_bypass_the_event_budget() {
        let mut frames = SseFrames {
            data_bytes: MAX_SSE_BYTES,
            ..Default::default()
        };
        assert!(
            frames
                .feed(b"data:\n")
                .unwrap_err()
                .to_string()
                .contains("exceeds 24 MiB")
        );
    }
}

#[cfg(test)]
mod tool_call_tests {
    use super::*;

    fn frame(value: Value) -> String {
        format!("data: {value}\n\n")
    }
    fn delta(calls: Value) -> Value {
        json!({"choices":[{"index":0,"delta":{"tool_calls":calls}}]})
    }
    fn fragment(index: u64, id: &str, arguments: &str) -> Value {
        json!({"index":index,"id":id,"function":{"name":"test","arguments":arguments}})
    }

    #[test]
    fn invalid_indices_keep_typed_diagnostics_and_usage_across_frames_and_eof() {
        let secret = "secret-api-key-image-prompt".repeat(1000);
        for (fragment, reason, kind) in [
            (json!({}), "missing", "missing"),
            (json!({"index":null}), "null", "null"),
            (json!({"index":secret}), "wrong_type", "string"),
            (json!({"index":true}), "wrong_type", "boolean"),
            (json!({"index":[]}), "wrong_type", "array"),
            (json!({"index":{}}), "wrong_type", "object"),
            (json!({"index":-1}), "negative", "number"),
            (json!({"index":1.5}), "non_integer", "number"),
            (json!({"index":1.0}), "non_integer", "number"),
            (json!({"index":1e30}), "out_of_range", "number"),
            (json!(secret), "fragment_not_object", "missing"),
            (Value::Null, "fragment_not_object", "missing"),
        ] {
            for prefix in [false, true] {
                for same_chunk in [false, true] {
                    for eof in [false, true] {
                        let mut decoder = Decoder::Chat(ChatDecoder::default());
                        let previous = if prefix {
                            frame(
                                json!({"choices":[{"index":0,"delta":{"content":"partial","tool_calls":[{"index":100,"id":"good","function":{"name":"test","arguments":"{}"}}]}}]}),
                            )
                        } else {
                            String::new()
                        };
                        let mut bad = delta(json!([fragment.clone()]));
                        bad["usage"] = json!({"prompt_tokens":7,"completion_tokens":3});
                        let bad = frame(bad);
                        let mut output = Vec::new();
                        if same_chunk {
                            output.extend(decoder.feed((previous + &bad).as_bytes()).unwrap());
                        } else {
                            output.extend(decoder.feed(previous.as_bytes()).unwrap());
                            output.extend(decoder.feed(bad.as_bytes()).unwrap());
                        }
                        let error = if eof {
                            decoder.finish()
                        } else {
                            decoder.feed(b"data: [DONE]\n\n")
                        }
                        .unwrap_err();
                        assert!(error.downcast_ref::<ToolCallIndexError>().is_some());
                        assert!(!is_network_error(&error));
                        let detail = tool_error_detail(&error).unwrap();
                        assert_eq!(detail["reason"], reason);
                        assert_eq!(detail["indexType"], kind);
                        assert_eq!(detail["eventNumber"], 1 + u64::from(prefix));
                        assert_eq!(detail["callCount"], usize::from(prefix));
                        assert_eq!(detail["path"], "choices[0].delta.tool_calls[0].index");
                        assert!(detail.to_string().len() < 1024);
                        assert!(!format!("{error:?}{detail}").contains("secret-api"));
                        assert_eq!(
                            output
                                .iter()
                                .filter(|e| matches!(e, ModelEvent::Usage(_)))
                                .count(),
                            1
                        );
                        assert!(output.iter().all(|e| !matches!(e, ModelEvent::ToolCall(_))));
                    }
                }
            }
        }
    }

    #[test]
    fn sparse_interleaved_calls_over_sixteen_and_over_64k_keep_identity() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let arguments = json!({"text":"x".repeat(40 * 1024)}).to_string();
        for n in 0..17 {
            let index = if n == 16 { u64::MAX } else { 100 + n };
            let start = frame(delta(json!([fragment(index, &format!("call{n}"), "{")])));
            assert!(decoder.feed(start.as_bytes()).unwrap().is_empty());
        }
        for n in (0..17).rev() {
            let index = if n == 16 { u64::MAX } else { 100 + n };
            let tail = if n < 2 { &arguments[1..] } else { "}" };
            let bytes = frame(delta(
                json!([{"index":index,"function":{"arguments":tail}}]),
            ));
            for chunk in bytes.as_bytes().chunks(509) {
                assert!(decoder.feed(chunk).unwrap().is_empty());
            }
        }
        assert!(
            decoder
                .feed(
                    frame(json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}))
                        .as_bytes()
                )
                .unwrap()
                .is_empty()
        );
        let events = decoder.finish().unwrap();
        assert_eq!(events.len(), 17);
        for (n, event) in events.into_iter().enumerate() {
            let ModelEvent::ToolCall(call) = event else {
                panic!()
            };
            assert_eq!(call.id, format!("call{n}"));
            assert_eq!(call.name, "test");
            assert_eq!(
                call.arguments,
                if n < 2 { arguments.as_str() } else { "{}" }
            );
        }
    }

    #[test]
    fn protocols_share_budget_boundaries_and_responses_do_not_charge_repeated_items() {
        for size in [MAX_TOOL_ARGUMENT_BYTES, MAX_TOOL_ARGUMENT_BYTES + 1] {
            let arguments = json!({"text":"x".repeat(size - 11)}).to_string();
            assert_eq!(arguments.len(), size);
            for max_calls in [0, 1] {
                for max_buffer_bytes in [size + 4, size + 5] {
                    for chat in [false, true] {
                        let limits = ToolCallLimits {
                            require_call: false,
                            max_calls,
                            max_buffer_bytes,
                        };
                        let mut decoder = if chat {
                            Decoder::Chat(ChatDecoder::new(limits))
                        } else {
                            Decoder::Responses(ResponsesDecoder::new(limits))
                        };
                        let item = json!({"type":"function_call","call_id":"c","name":"test","arguments":arguments});
                        let bytes = if chat {
                            frame(delta(json!([fragment(100, "c", &arguments)])))
                                + &frame(
                                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                                )
                                + "data: [DONE]\n\n"
                        } else {
                            frame(json!({"type":"response.output_item.done","item":item}))
                                + &frame(
                                    json!({"type":"response.completed","response":{"status":"completed","output":[item]}}),
                                )
                        };
                        let expected = if max_calls == 0 {
                            Some("calls")
                        } else if size > MAX_TOOL_ARGUMENT_BYTES {
                            Some("argument_bytes")
                        } else if max_buffer_bytes < size + 5 {
                            Some("buffer_bytes")
                        } else {
                            None
                        };
                        match (decoder.feed(bytes.as_bytes()), expected) {
                            (Ok(events), None) => assert_eq!(
                                events
                                    .iter()
                                    .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                                    .count(),
                                1
                            ),
                            (Err(error), Some(kind)) => {
                                assert_eq!(tool_error_detail(&error).unwrap()["budget"], kind);
                                assert!(!is_network_error(&error));
                            }
                            (result, expected) => panic!("{result:?} != {expected:?}"),
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod cache_diagnostic_tests {
    use super::*;

    #[test]
    fn service_tier_records_only_exact_terminal_response_labels() {
        for tier in [
            "auto",
            "default",
            "flex",
            "priority",
            "fast",
            "scale",
            "ultrafast",
        ] {
            for terminal in [
                "response.completed",
                "response.failed",
                "response.incomplete",
            ] {
                let mut decoder = Decoder::Responses(ResponsesDecoder::default());
                let mut response = json!({"type":terminal,"response":{
                    "status":terminal.strip_prefix("response.").unwrap(), "service_tier":tier
                }});
                match terminal {
                    "response.failed" => {
                        response["response"]["error"] = json!({"code":"server_error"})
                    }
                    "response.incomplete" => {
                        response["response"]["incomplete_details"] =
                            json!({"reason":"max_output_tokens"})
                    }
                    _ => {}
                }
                let result = decoder.feed(format!("data: {response}\n\n").as_bytes());
                assert_eq!(result.is_ok(), terminal == "response.completed");
                assert_eq!(decoder.usage_details()["serviceTier"], tier, "{terminal}");
            }
        }
    }

    #[test]
    fn service_tier_omits_missing_unsafe_and_nonterminal_response_values() {
        for tier in [
            None,
            Some(Value::Null),
            Some(json!("")),
            Some(json!("PRIORITY")),
            Some(json!(" priority ")),
            Some(json!("Bearer fixture-secret")),
            Some(json!("unknown")),
            Some(json!(42)),
            Some(json!({"service_tier":"priority"})),
            Some(json!(["priority"])),
        ] {
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            decoder.feed(b"data: {\"type\":\"response.created\",\"response\":{\"service_tier\":\"priority\"}}\n\n").unwrap();
            assert!(decoder.usage_details().get("serviceTier").is_none());
            let mut response =
                json!({"type":"response.completed","response":{"status":"completed"}});
            if let Some(tier) = tier {
                response["response"]["service_tier"] = tier;
            }
            decoder
                .feed(format!("data: {response}\n\n").as_bytes())
                .unwrap();
            assert!(decoder.usage_details().get("serviceTier").is_none());
        }
    }

    #[test]
    fn response_ids_are_bounded_and_missing_cache_writes_remain_unknown() {
        let mut details = UsageDetails::default();
        details.observe_response_id(Some(&json!("resp_valid-123")));
        assert_eq!(details.response_id.as_deref(), Some("resp_valid-123"));
        details.observe_response_id(Some(&json!("Bearer secret")));
        assert_eq!(details.response_id.as_deref(), Some("resp_valid-123"));
        details
            .observe(&json!({"input_tokens_details":{"cached_tokens":32,"cache_write_tokens":64}}));
        assert_eq!(details.cache_write, Some(64));
        details.observe(&json!({"input_tokens_details":{"cached_tokens":16}}));
        assert_eq!(details.cache_write, None);
        assert_eq!(details.cached, Some(48));
    }

    #[test]
    fn gateway_variants_preserve_tool_identity_cache_metrics_and_normalized_reasoning() {
        let mut chat = Decoder::Chat(ChatDecoder::new(ToolCallLimits::default()));
        let wire = [
            json!({"choices":[{"index":0,"delta":{"reasoning":"step 1"}}]}),
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ab","type":"function","function":{"name":"fn","arguments":"{"}}]}}]}),
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ab","function":{"name":"fn","arguments":"}"}}]},"finish_reason":"tool_calls"}]}),
            json!({"usage":{"prompt_tokens":120,"completion_tokens":15,"prompt_cache_hit_tokens":96}}),
        ]
        .map(|f| format!("data: {f}\n\n"))
        .join("")
            + "data: [DONE]\n\n";
        let events = chat.feed(wire.as_bytes()).unwrap();
        assert!(
            events.iter().any(
                |e| matches!(e, ModelEvent::ReasoningDelta { delta, .. } if delta == "step 1")
            )
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, ModelEvent::Usage(u) if u.cached_input_tokens == 96))
        );
        let call = events
            .iter()
            .find_map(|e| match e {
                ModelEvent::ToolCall(call) => Some(call),
                _ => None,
            })
            .unwrap();
        assert_eq!(call.id, "abab");
        assert_eq!(call.name, "fnfn");
        assert_eq!(call.arguments, "{}");

        let mut responses = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
        let large_encrypted = "e".repeat(300 * 1024);
        let resp_wire = [
            json!({
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "type": "reasoning",
                    "id": "rs_prior",
                    "summary": [{"type": "summary_text", "text": "prior summary"}],
                    "encrypted_content": "enc_prior"
                }
            }),
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_large_1",
                    "status": "completed",
                    "output": [
                        {"type": "reasoning", "id": "rs_prior", "summary": null, "encrypted_content": "enc_prior"},
                        {"type": "reasoning", "id": "rs_large", "summary": null, "encrypted_content": large_encrypted},
                        {"type": "message", "id": "msg_1", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}
                    ],
                    "usage": {"input_tokens": 10, "output_tokens": 2}
                }
            }),
        ]
        .map(|f| format!("data: {f}\n\n"))
        .join("")
            + "data: [DONE]\n\n";
        let resp_events = responses.feed(resp_wire.as_bytes()).unwrap();
        let ctx = resp_events
            .iter()
            .find_map(|e| match e {
                ModelEvent::ProviderContext(ctx) => Some(ctx),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            ctx["items"][0]["summary"],
            json!([{"type": "summary_text", "text": "prior summary"}])
        );
        assert_eq!(ctx["items"][1]["summary"], json!([]));
    }

    #[test]
    fn reasoning_added_empty_or_interim_encrypted_content_defers_to_confirmed_snapshot() {
        for (added_cipher, done_cipher, completed_cipher, expected) in [
            (
                json!(""),
                json!("opaque-final"),
                json!("opaque-final"),
                "opaque-final",
            ),
            (
                json!("opaque-interim"),
                json!("opaque-final"),
                json!("opaque-final"),
                "opaque-final",
            ),
            (
                json!("opaque-from-added"),
                json!(""),
                json!(""),
                "opaque-from-added",
            ),
            (json!(""), json!("opaque-done"), json!(""), "opaque-done"),
        ] {
            let mut d = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
            let wire = [
                json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {
                        "type": "reasoning",
                        "id": "rs_1",
                        "summary": [],
                        "encrypted_content": added_cipher
                    }
                }),
                json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "type": "reasoning",
                        "id": "rs_1",
                        "summary": [{"type": "summary_text", "text": "done summary"}],
                        "encrypted_content": done_cipher
                    }
                }),
                json!({
                    "type": "response.completed",
                    "response": {
                        "id": "resp_1",
                        "status": "completed",
                        "output": [
                            {
                                "type": "reasoning",
                                "id": "rs_1",
                                "summary": [{"type": "summary_text", "text": "done summary"}],
                                "encrypted_content": completed_cipher
                            },
                            {
                                "type": "message",
                                "id": "msg_1",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "ok"}]
                            }
                        ],
                        "usage": {"input_tokens": 10, "output_tokens": 2}
                    }
                }),
            ]
            .map(|f| format!("data: {f}\n\n"))
            .join("")
                + "data: [DONE]\n\n";
            let events = d.feed(wire.as_bytes()).unwrap();
            assert!(d.finish().unwrap().is_empty());
            let ctx = events
                .iter()
                .find_map(|e| match e {
                    ModelEvent::ProviderContext(ctx) => Some(ctx),
                    _ => None,
                })
                .unwrap();
            assert_eq!(ctx["items"][0]["encrypted_content"], json!(expected));
        }

        // 两个已确认快照给出不同非空密文时，仍必须按冲突拒绝。
        let mut d = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
        let conflict_wire = [
            json!({
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "one"}
            }),
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_2",
                    "status": "completed",
                    "output": [
                        {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "two"}
                    ],
                    "usage": {"input_tokens": 10, "output_tokens": 2}
                }
            }),
        ]
        .map(|f| format!("data: {f}\n\n"))
        .join("");
        let events = d.feed(conflict_wire.as_bytes()).unwrap();
        assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(_))));
        let err = d.take_pending_error().unwrap();
        assert_eq!(
            terminal_outcome(&err).unwrap().details.unwrap()["reason"],
            json!("conflicting_reasoning_snapshot")
        );
    }
}
