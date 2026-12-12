use super::*;
use reasoning::Update;

#[derive(Default)]
struct ResponsesReasoning {
    stream: reasoning::ReasoningParts,
    added_items: std::collections::BTreeMap<String, Value>,
    added_bytes: usize,
}

#[derive(Default)]
pub(in crate::model) struct ResponsesDecoder {
    pub(super) review: ReviewOutput,
    pub(super) usage_details: UsageDetails,
    frames: SseFrames,
    audio: String,
    finished: bool,
    pub(super) done: bool,
    pub(super) progress: bool,
    contexts: response_output::ResponseOutputs,
    tool_item_ids: std::collections::BTreeMap<String, String>,
    visible: response_output::VisibleOutput,
    shape: ResponseStructure,
    retain_limit: Option<usize>,
    budget: ToolCallBudget,
    reasoning: Box<ResponsesReasoning>,
    pub(super) pending_error: Option<anyhow::Error>,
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
    pub(in crate::model) fn new(limits: ToolCallLimits) -> Self {
        Self::with_retain_limit(limits, MAX_SSE_BYTES)
    }

    pub(in crate::model) fn with_retain_limit(limits: ToolCallLimits, retain_limit: usize) -> Self {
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

    pub(super) fn feed(&mut self, bytes: &[u8]) -> Result<Vec<ModelEvent>> {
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

#[cfg(test)]
mod tests;
