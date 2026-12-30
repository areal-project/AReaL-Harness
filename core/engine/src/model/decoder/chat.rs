use super::*;

#[derive(Default)]
pub(in crate::model) struct ChatDecoder {
    pub(super) review: ReviewOutput,
    pub(super) goal_partial_usage: Option<Arc<std::sync::atomic::AtomicBool>>,
    pub(super) usage_details: UsageDetails,
    pub(in crate::model) stop_reason: Option<String>,
    pub(in crate::model) truncated: bool,
    final_usage_observed: bool,
    cumulative_usage: Option<ModelUsage>,
    pub(in crate::model) content_bytes: usize,
    pub(super) frames: SseFrames,
    finished: bool,
    pub(super) done: bool,
    pub(super) progress: bool,
    pub(super) pending_error: Option<anyhow::Error>,
    calls: std::collections::BTreeMap<u64, ToolCall>,
    pub(in crate::model) tool_bytes: usize,
    budget: ToolCallBudget,
    gemini: Option<gemini::GeminiCalls>,
    event_number: u64,
    pub(in crate::model) reasoning_bytes: usize,
}

impl ChatDecoder {
    pub(in crate::model) fn has_partial_review_usage(&self) -> bool {
        self.review != ReviewOutput::Unrestricted
            && self.cumulative_usage.is_some()
            && !self.final_usage_observed
    }
    pub(in crate::model) fn new(limits: ToolCallLimits) -> Self {
        Self {
            budget: ToolCallBudget::new(limits),
            ..Self::default()
        }
    }

    pub(in crate::model) fn for_endpoint(limits: ToolCallLimits, endpoint: &str) -> Self {
        Self {
            gemini: gemini::official_chat(endpoint).then(gemini::GeminiCalls::default),
            ..Self::new(limits)
        }
    }

    pub(super) fn complete(&mut self) -> Result<Vec<ModelEvent>> {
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
        if let Some(gemini) = &mut self.gemini {
            gemini.complete(&self.calls, &mut output);
        }
        output.extend(
            std::mem::take(&mut self.calls)
                .into_values()
                .map(ModelEvent::ToolCall),
        );
        self.done = true;
        Ok(output)
    }

    pub(super) fn feed(&mut self, bytes: &[u8]) -> Result<Vec<ModelEvent>> {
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
                    let inferred = self
                        .gemini
                        .as_ref()
                        .and_then(|_| gemini::GeminiCalls::infer_index(fragment, &self.calls));
                    let index = if let Some(index) = inferred {
                        index
                    } else {
                        tool_index(
                            fragment,
                            self.event_number,
                            choice_position,
                            position,
                            self.calls.len(),
                        )?
                    };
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
                    if let Some(gemini) = &mut self.gemini {
                        gemini.observe(index, fragment, existing, &mut parts, &mut self.budget)?;
                    }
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
                    reject
                        || (reason == "tool_calls") != self.calls.is_empty()
                        || (self.gemini.is_some() && reason == "stop"),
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
                    // Gemini 的 stop 无法单独证明分片完整。其他供应商仍由工具层记录参数拒绝回执。
                    if self.gemini.is_some() {
                        anyhow::ensure!(
                            serde_json::from_str::<Value>(&call.arguments)
                                .is_ok_and(|args| args.is_object()),
                            "invalid Gemini tool arguments"
                        );
                    }
                }
                self.finished = true;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
