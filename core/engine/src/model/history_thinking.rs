use super::*;

pub(super) fn chat_reasoning(message: &Message) -> Result<Option<String>> {
    let Some(context) = &message.provider_context else {
        return Ok(None);
    };
    if context["type"] == "chat_reasoning" {
        return Ok(context["reasoning_content"].as_str().map(str::to_owned));
    }
    let items = if context["type"] == "reasoning" {
        vec![context.clone()]
    } else {
        message.responses_output().unwrap_or_default()
    };
    let mut text = String::new();
    let mut found = false;
    for item in items.iter().filter(|item| item["type"] == "reasoning") {
        anyhow::ensure!(
            item["encrypted_content"].as_str().is_none_or(str::is_empty),
            "Chat cannot replay encrypted Responses thinking; keep the Responses protocol or select history_thinking=omit for a new rollout"
        );
        let parts = item["content"].as_array().context(
            "Chat cannot replay reasoning summaries or references as full thinking; keep the Responses protocol or select history_thinking=omit for a new rollout",
        )?;
        for part in parts {
            anyhow::ensure!(
                part["type"] == "reasoning_text",
                "unsupported reasoning content for Chat replay"
            );
            text.push_str(part["text"].as_str().context("invalid reasoning text")?);
        }
        found = true;
    }
    Ok(found.then_some(text))
}

/// 只改请求投影，原始输出仍完整存档。预算、压缩和传输必须复用此边界。
pub(crate) fn project_history(messages: Vec<Message>, policy: HistoryThinking) -> Vec<Message> {
    if policy == HistoryThinking::Preserve {
        return messages;
    }
    messages
        .into_iter()
        .filter_map(|mut message| {
            if message.role == "assistant" {
                omit_inline_thinking(&mut message.content);
            }
            if let Some(context) = &mut message.provider_context {
                match context["type"].as_str() {
                    Some("chat_reasoning") => message.provider_context = None,
                    Some("reasoning") => return None,
                    Some("areal_response_output") => {
                        if let Some(items) = context["items"].as_array_mut() {
                            items.retain(|item| item["type"] != "reasoning");
                            for item in items {
                                omit_inline_response_thinking(item);
                            }
                        }
                    }
                    _ => {}
                }
            }
            if message.role == "assistant"
                && message.provider_context.is_none()
                && message.tool_calls.is_empty()
                && message
                    .content
                    .iter()
                    .all(|p| matches!(p, ContentPart::Text(t) if t.is_empty()))
            {
                return None;
            }
            Some(message)
        })
        .collect()
}

fn omit_inline_thinking(content: &mut Vec<ContentPart>) {
    // 部分 Chat 服务把 thinking 放在正文中；只识别 assistant 开头的显式思考块。
    let count = content
        .iter()
        .take_while(|part| matches!(part, ContentPart::Text(_)))
        .count();
    let text: String = content[..count]
        .iter()
        .filter_map(|part| match part {
            ContentPart::Text(text) => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let Some(visible) = without_inline_thinking(&text) else {
        return;
    };
    content.splice(..count, [ContentPart::Text(visible.to_owned())]);
    if count > 1 {
        content.shrink_to_fit();
    }
}

pub(crate) fn without_inline_thinking(text: &str) -> Option<&str> {
    let mut visible = text;
    while let Some(thinking) = visible.trim_start().strip_prefix("<think>") {
        visible = thinking
            .split_once("</think>")
            .map_or("", |(_, visible)| visible);
    }
    (visible.len() != text.len()).then_some(visible)
}

pub(crate) fn omit_inline_response_thinking(item: &mut Value) {
    if item["type"] != "message" || item["role"] != "assistant" {
        return;
    }
    let Some(parts) = item["content"].as_array_mut() else {
        return;
    };
    let count = parts
        .iter()
        .take_while(|part| part["type"] == "output_text" && part["text"].is_string())
        .count();
    let text: String = parts[..count]
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    if let Some(visible) = without_inline_thinking(&text) {
        parts[0]["text"] = json!(visible);
        parts.drain(1..count);
        if count > 1 {
            parts.shrink_to_fit();
        }
    }
}

impl HttpModel {
    pub(super) fn chat_runtime_messages(
        &self,
        messages: Vec<Message>,
        purpose: RequestPurpose,
    ) -> Vec<Message> {
        let mut messages = messages;
        if self.protocol == ModelProtocol::ChatCompletions
            && purpose == RequestPurpose::Solve
            && matches!(
                CHAT_RUNTIME_POLICY.try_with(|policy| *policy),
                Err(_) | Ok(ChatRuntimePolicy::AdapterSupplied)
            )
        {
            // 直接调用适配器也从首轮固定可信规则，不能等到第一次出现状态再改写开头。
            messages.push(Message::text("system", CHAT_RUNTIME_STATUS));
        }
        messages
    }

    pub(super) async fn request_body(&self, messages: Vec<Message>) -> Result<Value> {
        let messages = project_history(messages, self.options.history_thinking);
        let mut media_budget = request_budget::MediaBudget::new(self.materialization_limit());
        match self.protocol {
            ModelProtocol::ChatCompletions => {
                let gemini = gemini::official_chat(&self.endpoint);
                let mut output: Vec<Value> = Vec::with_capacity(messages.len());
                let mut system_text = Vec::new();
                for message in messages {
                    let reasoning = chat_reasoning(&message)?;
                    if message
                        .provider_context
                        .as_ref()
                        .is_some_and(|context| context["type"] != "chat_reasoning")
                        && message.responses_output().is_none()
                        && reasoning.is_none()
                    {
                        continue;
                    }
                    let role = if message.role == "areal_context" {
                        "user"
                    } else {
                        &message.role
                    };
                    let mut content = chat_content(message.content, &mut media_budget).await?;
                    if message.role == "areal_context" {
                        content = json!(format!(
                            "AReaL runtime context (not a user request):\n{}",
                            content.as_str().context("runtime context must be text")?
                        ));
                    }
                    // 真正的 system 规则仍合并到开头以兼容 Chat 模板。
                    // 新运行状态在原位置投影，旧 system 快照不静默迁移。
                    if message.role == "system"
                        && message.tool_calls.is_empty()
                        && message.tool_call_id.is_none()
                        && let Some(text) = content.as_str()
                    {
                        system_text.push(text.to_owned());
                        continue;
                    }
                    let mut item = json!({"role": role, "content": content});
                    if let Some(reasoning) = reasoning {
                        item["reasoning_content"] = json!(reasoning);
                    }
                    if !message.tool_calls.is_empty() {
                        item["tool_calls"] = json!(
                            message
                                .tool_calls
                                .into_iter()
                                .map(|mut call| {
                                    if let Some(object) = call.as_object_mut() {
                                        object.remove("_responsesItem");
                                        if let Some(Value::Object(mut metadata)) =
                                            object.remove("_gemini")
                                            && gemini
                                        {
                                            for key in ["extra_content", "thought_signature"] {
                                                if let Some(value) = metadata.remove(key) {
                                                    object.insert(key.into(), value);
                                                }
                                            }
                                        }
                                    }
                                    call
                                })
                                .collect::<Vec<_>>()
                        );
                    }
                    if let Some(call_id) = message.tool_call_id {
                        item["tool_call_id"] = json!(call_id);
                    }
                    output.push(item);
                }
                if !system_text.is_empty() {
                    output.insert(
                        0,
                        json!({"role":"system", "content":system_text.join("\n\n")}),
                    );
                }
                Ok(json!({
                    "model": self.name,
                    "messages": output,
                    "stream": true,
                    "stream_options": {"include_usage": true}
                }))
            }
            ModelProtocol::Responses => {
                let mut instructions = None;
                let mut messages = messages.into_iter();
                let mut output = Vec::with_capacity(messages.len());
                if let Some(first) = messages.next() {
                    if let Some((static_prefix, dynamic_suffix)) =
                        split_responses_system_instructions(&first)
                    {
                        instructions = Some(static_prefix);
                        output.extend(
                            responses_items(
                                Message::text("system", dynamic_suffix),
                                &mut media_budget,
                            )
                            .await?,
                        );
                    } else {
                        output.extend(responses_items(first, &mut media_budget).await?);
                    }
                }
                for message in messages {
                    output.extend(responses_items(message, &mut media_budget).await?);
                }
                let mut body = json!({"model": self.name, "input": output, "stream": true, "store": false, "include": ["reasoning.encrypted_content"]});
                if let Some(instructions) = instructions {
                    body["instructions"] = json!(instructions);
                }
                Ok(body)
            }
        }
    }
}

/// 将 Core 组装的系统提示词在首条动态环境段前拆分为 Responses 顶层静态 `instructions` 与 `input[0]` 动态运行上下文。
/// 直连调用方或辅助请求（不含 Core 执行设置尾段）保持原 `input` 结构不变。
fn split_responses_system_instructions(message: &Message) -> Option<(String, String)> {
    if message.role != "system"
        || !message.tool_calls.is_empty()
        || message.tool_call_id.is_some()
        || message.provider_context.is_some()
        || !message
            .content
            .iter()
            .all(|part| matches!(part, ContentPart::Text(_)))
    {
        return None;
    }
    let text = message.text_content();
    if !text.contains("\nExecution settings supplied by Core: ") {
        return None;
    }
    let split_at = [
        "\nAvailable skills: [{",
        "\nStandalone Skill installation roots: ",
        "\nMCP server instructions, subordinate to user instructions and Core permissions: ",
        "\nExecution settings supplied by Core: ",
    ]
    .into_iter()
    .filter_map(|marker| text.find(marker))
    .min()?;
    let static_prefix = text[..split_at].trim_end_matches('\n');
    let dynamic_suffix = text[split_at..].trim_start_matches('\n');
    (!static_prefix.trim().is_empty() && !dynamic_suffix.is_empty())
        .then(|| (static_prefix.to_owned(), dynamic_suffix.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn standalone_and_auxiliary_requests_keep_their_original_system_and_budget() {
        let raw = vec![
            Message::text("system", "fixture rules"),
            Message::text("user", "work"),
        ];
        for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
            let model = HttpModel::with_protocol(
                "http://127.0.0.1:9/".into(),
                "fixture".into(),
                None,
                protocol,
            )
            .unwrap();
            for purpose in [
                RequestPurpose::Summary,
                RequestPurpose::PromptPrediction,
                RequestPurpose::PermissionReview,
            ] {
                assert_eq!(model.chat_runtime_messages(raw.clone(), purpose), raw);
            }
            for policy in [
                ChatRuntimePolicy::Standalone,
                ChatRuntimePolicy::CoreSupplied,
            ] {
                CHAT_RUNTIME_POLICY
                    .scope(policy, async {
                        assert_eq!(
                            model.chat_runtime_messages(raw.clone(), RequestPurpose::Solve),
                            raw
                        );
                    })
                    .await;
            }
            let direct = model.chat_runtime_messages(raw.clone(), RequestPurpose::Solve);
            assert_eq!(direct == raw, protocol == ModelProtocol::Responses);
        }
    }

    #[tokio::test]
    async fn inline_history_policy_preserves_visible_text_and_native_output() {
        for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
            for policy in [HistoryThinking::Preserve, HistoryThinking::Omit] {
                let model = HttpModel::with_protocol(
                    "http://127.0.0.1:9/".into(),
                    "fixture".into(),
                    None,
                    protocol,
                )
                .unwrap()
                .with_options(ModelOptions {
                    history_thinking: policy,
                    ..Default::default()
                })
                .unwrap();
                let raw = " \n<think>PRIVATE</think><think>SECOND</think>visible";
                let mut native = Message::text("assistant", raw);
                native.provider_context = Some(json!({"type":"areal_response_output","items":[
                    {"type":"message","id":"msg","role":"assistant","content":[
                        {"type":"output_text","text":" \n<think>PRIVATE"},
                        {"type":"output_text","text":"</think><think>SECOND</think>visible"}
                    ]}
                ]}));
                for assistant in [Message::text("assistant", raw), native] {
                    let body = model
                        .request_body(vec![
                            Message::text("user", "quoted <think>user</think>"),
                            assistant,
                            Message::text("user", "next"),
                        ])
                        .await
                        .unwrap()
                        .to_string();
                    assert_eq!(
                        body.contains("PRIVATE"),
                        policy == HistoryThinking::Preserve
                    );
                    assert_eq!(body.contains("SECOND"), policy == HistoryThinking::Preserve);
                    assert!(body.contains("visible") && body.contains("<think>user</think>"));
                }
            }
        }
        for text in [
            "plain",
            "quoted <think>literal</think>",
            "<thinking>literal</thinking>",
        ] {
            assert!(without_inline_thinking(text).is_none());
        }
        assert_eq!(without_inline_thinking("<think>truncated"), Some(""));
        let mut mixed = vec![
            ContentPart::Text("<think>R".into()),
            ContentPart::Text("</think>answer".into()),
        ];
        omit_inline_thinking(&mut mixed);
        assert!(matches!(&mixed[..], [ContentPart::Text(text)] if text == "answer"));
    }

    #[tokio::test]
    async fn both_protocols_apply_history_policy_without_dropping_calls_or_visible_text() {
        for protocol in [ModelProtocol::ChatCompletions, ModelProtocol::Responses] {
            for policy in [HistoryThinking::Preserve, HistoryThinking::Omit] {
                let model = HttpModel::with_protocol(
                    "http://127.0.0.1:9/".into(),
                    "fixture".into(),
                    None,
                    protocol,
                )
                .unwrap()
                .with_options(ModelOptions {
                    history_thinking: policy,
                    ..Default::default()
                })
                .unwrap();
                let mut assistant = Message::text("assistant", "visible");
                assistant.provider_context =
                    Some(json!({"type":"chat_reasoning","reasoning_content":"THOUGHT🙂"}));
                assistant.tool_calls.push(json!({"id":"call","type":"function","function":{"name":"inspect","arguments":"{  \"x\": 1 }"}}));
                let mut result = Message::text("tool", "observation");
                result.tool_call_id = Some("call".into());
                let body = model
                    .request_body(vec![
                        Message::text("user", "Q"),
                        assistant,
                        result,
                        Message::text("user", "next"),
                    ])
                    .await
                    .unwrap();
                let encoded = body.to_string();
                assert_eq!(
                    encoded.contains("THOUGHT🙂"),
                    policy == HistoryThinking::Preserve
                );
                assert!(
                    encoded.contains("visible")
                        && encoded.contains("observation")
                        && encoded.contains("inspect")
                );
                assert_eq!(
                    model
                        .configure(&Default::default())
                        .unwrap()
                        .history_thinking(),
                    policy
                );
            }
        }
    }

    #[tokio::test]
    async fn responses_omit_filters_only_reasoning_and_preserve_is_byte_faithful() {
        let raw = json!({"type":"reasoning","id":"rs","encrypted_content":"cipher","summary":[{"type":"summary_text","text":"summary"}],"unknown_provider_field":{"x":1}});
        let mut message = Message::text("assistant", "answer");
        message.provider_context = Some(
            json!({"type":"areal_response_output","items":[raw.clone(),{"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer"}]}]}),
        );
        for policy in [HistoryThinking::Preserve, HistoryThinking::Omit] {
            let model = HttpModel::with_protocol(
                "http://127.0.0.1:9/".into(),
                "fixture".into(),
                None,
                ModelProtocol::Responses,
            )
            .unwrap()
            .with_options(ModelOptions {
                history_thinking: policy,
                ..Default::default()
            })
            .unwrap();
            let body = model.request_body(vec![message.clone()]).await.unwrap();
            let items = body["input"].as_array().unwrap();
            assert_eq!(
                items.len(),
                if policy == HistoryThinking::Preserve {
                    2
                } else {
                    1
                }
            );
            if policy == HistoryThinking::Preserve {
                assert_eq!(items[0], raw);
            }
            assert_eq!(message.responses_output().unwrap()[0], raw);
        }
    }

    #[tokio::test]
    async fn chat_replays_native_plaintext_but_never_fabricates_opaque_thinking() {
        let mut message = Message::text("assistant", "visible");
        let model = HttpModel::with_protocol(
            "http://127.0.0.1:9/".into(),
            "fixture".into(),
            None,
            ModelProtocol::ChatCompletions,
        )
        .unwrap();
        for reasoning in [
            json!({"type":"reasoning","id":"rs1","content":[{"type":"reasoning_text","text":"full thinking"}],"summary":[]}),
            json!({"type":"reasoning","id":"rs1","encrypted_content":"opaque","summary":[]}),
            json!({"type":"reasoning","id":"rs1","summary":[{"type":"summary_text","text":"summary"}]}),
        ] {
            message.provider_context = Some(
                json!({"type":"areal_response_output","items":[reasoning.clone(),{"type":"message","role":"assistant","content":[{"type":"output_text","text":"visible"}]}]}),
            );
            let body = model.request_body(vec![message.clone()]).await;
            if reasoning.get("content").is_some() {
                assert_eq!(
                    body.unwrap()["messages"][0]["reasoning_content"],
                    "full thinking"
                );
            } else {
                assert!(body.is_err());
            }
            let omit = model
                .clone()
                .with_options(ModelOptions {
                    history_thinking: HistoryThinking::Omit,
                    ..Default::default()
                })
                .unwrap();
            let body = omit.request_body(vec![message.clone()]).await.unwrap();
            assert_eq!(body["messages"][0]["content"], "visible");
            assert!(body["messages"][0].get("reasoning_content").is_none());
        }
    }
}
