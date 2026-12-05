use super::*;
use areal_protocol::context::{
    ContextBasis, ContextBudget, ContextEstimate, ContextPart, ContextPartKind as Kind,
    ContextScope, ContextUnavailable, ContextUsage, GenerationStats, InstructionAttribution,
};
use sha2::{Digest, Sha256};

fn part(kind: Kind, name: &str, tokens: usize) -> ContextPart {
    ContextPart {
        kind,
        name: name.into(),
        estimated_tokens: tokens as u64,
        children: Vec::new(),
    }
}

pub(crate) struct InstructionText {
    text: String,
    parts: Vec<ContextPart>,
}
impl InstructionText {
    pub(crate) fn new(text: String) -> Self {
        let parts = vec![part(
            Kind::SystemPrompt,
            "基础指令",
            context::text_tokens(&text),
        )];
        Self { text, parts }
    }
    pub(crate) fn push(&mut self, kind: Kind, name: &str, text: &str) {
        let before = context::text_tokens(&self.text);
        self.text.push_str(text);
        self.parts
            .push(part(kind, name, context::text_tokens(&self.text) - before));
    }
    pub(crate) fn finish(self) -> (String, InstructionAttribution) {
        let attribution = InstructionAttribution {
            sha256: format!("{:x}", Sha256::digest(self.text.as_bytes())),
            parts: self.parts,
        };
        (self.text, attribution)
    }
}

fn group(parts: Vec<ContextPart>) -> Vec<ContextPart> {
    let mut groups = BTreeMap::<Kind, BTreeMap<String, u64>>::new();
    for part in parts {
        if part.estimated_tokens > 0 {
            *groups
                .entry(part.kind)
                .or_default()
                .entry(part.name)
                .or_default() += part.estimated_tokens;
        }
    }
    groups
        .into_iter()
        .map(|(kind, entries)| {
            let children: Vec<_> = entries
                .into_iter()
                .map(|(name, tokens)| part(kind, &name, tokens as usize))
                .collect();
            ContextPart {
                kind,
                name: String::new(),
                estimated_tokens: children.iter().map(|part| part.estimated_tokens).sum(),
                children,
            }
        })
        .collect()
}

fn budget(limits: &Limits, model: &dyn Model) -> anyhow::Result<ContextBudget> {
    let resolved = context::ContextBudget::resolve(limits, model)?;
    let capabilities = model.capabilities();
    let metadata = capabilities.context_window;
    Ok(ContextBudget {
        window_tokens: resolved.window,
        output_reserve_tokens: resolved.reserve,
        input_limit_tokens: resolved.input_limit,
        window_source: metadata.as_ref().map(|window| window.source).unwrap_or(
            if capabilities.context_window_tokens.is_some() {
                areal_protocol::context::ContextWindowSource::ModelDefault
            } else {
                areal_protocol::context::ContextWindowSource::Fallback
            },
        ),
        reported_window_tokens: metadata
            .as_ref()
            .and_then(|window| window.reported_window_tokens),
        reported_window_source: metadata
            .as_ref()
            .and_then(|window| window.reported_window_source),
        user_budget_tokens: metadata
            .as_ref()
            .and_then(|window| window.user_budget_tokens),
    })
}

fn basis(
    configuration: &areal_protocol::desktop::EffectiveConfig,
    model: Option<&dyn Model>,
    turn: Option<&Turn>,
) -> ContextBasis {
    ContextBasis {
        provider: configuration
            .model
            .as_ref()
            .map(|model| model.provider_id.clone())
            .unwrap_or_else(|| model.map_or("", Model::provider).into()),
        model: configuration
            .model
            .as_ref()
            .map(|model| model.model_id.clone())
            .unwrap_or_else(|| model.map_or("", Model::name).into()),
        configuration_revision: configuration.revision,
        default_model_revision: configuration.default_model_revision.clone(),
        turn_id: turn.map(|turn| turn.id.clone()),
    }
}

struct ContextHistory {
    messages: Vec<Message>,
    logical: Thread,
}

pub(crate) struct ContextReading {
    pub(crate) messages: Vec<Message>,
    pub(crate) usage: ContextUsage,
    pub(crate) estimated_input_tokens: Option<u64>,
    pub(crate) output_limit_tokens: Option<usize>,
}

impl Engine {
    async fn context_history(
        self: &Arc<Self>,
        thread: Thread,
        policy: model::HistoryThinking,
    ) -> anyhow::Result<ContextHistory> {
        let engine = self.clone();
        // 普通热会话不占冷读槽，不能让短请求排在其他会话的长归档或 Fork 读取后面。
        let permit = if thread.history_archive.is_some() || thread.conversation.is_some() {
            Some(self.store.model_page_permit().await?)
        } else {
            None
        };
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let view = engine.store.model_thread(&thread, policy)?;
            let messages = model::project_history(
                crate::history::history_with_tool_sources(&view, &engine.store, None, None)?,
                policy,
            );
            let logical = if view.model_history_seed().is_some() {
                crate::history::logical_history(&view, &engine.store)?
            } else {
                match view {
                    std::borrow::Cow::Owned(view) => view,
                    std::borrow::Cow::Borrowed(_) => thread,
                }
            };
            Ok(ContextHistory { messages, logical })
        })
        .await?
    }

    pub(crate) fn context_configuration(
        &self,
        thread: &Thread,
        active: bool,
    ) -> areal_protocol::desktop::EffectiveConfig {
        if active {
            thread
                .turns
                .last()
                .and_then(|turn| turn.configuration.clone())
                .unwrap_or_default()
        } else {
            self.next_request_configuration(
                thread
                    .desktop
                    .as_ref()
                    .map(|desktop| desktop.configuration.clone())
                    .or_else(|| {
                        thread
                            .turns
                            .last()
                            .and_then(|turn| turn.configuration.clone())
                    })
                    .unwrap_or_default(),
            )
        }
    }

    fn context_estimate(
        &self,
        history: &ContextHistory,
        prefix: &[Message],
        messages: &[Message],
        schemas: &[Value],
        registry: Option<&tools::Registry>,
    ) -> anyhow::Result<ContextEstimate> {
        let logical = &history.logical;
        let attachments: Vec<_> = logical
            .turns
            .iter()
            .flat_map(|turn| &turn.items)
            .filter_map(|item| match item {
                Item::UserMessage { content, .. }
                    if content
                        .iter()
                        .any(|input| !matches!(input, Input::Text { .. })) =>
                {
                    Some(
                        content
                            .iter()
                            .map(|input| {
                                crate::history::uploaded_content(input, logical, &self.store)
                            })
                            .collect::<anyhow::Result<Vec<_>>>(),
                    )
                }
                _ => None,
            })
            .collect::<anyhow::Result<_>>()?;
        let instruction = logical
            .turns
            .last()
            .filter(|turn| turn.instruction_snapshot.is_some());
        let summary = logical
            .context_checkpoint
            .as_ref()
            .map(crate::history::summary_message);
        let mut parts = vec![part(Kind::Other, "请求封套", 512)];
        let recorded = std::ptr::eq(messages, history.messages.as_slice());
        for (message, recorded) in prefix
            .iter()
            .map(|m| (m, false))
            .chain(messages.iter().map(|m| (m, recorded)))
        {
            if let Some(output) = message.responses_output() {
                // 与实际 Responses 投影同一计量边界，不再重复统计 Chat 兼容正文和调用。
                parts.push(part(Kind::Other, "消息封套", 16));
                for item in output {
                    let (kind, name) = match item["type"].as_str() {
                        Some("message") => (Kind::Conversation, "原始助手消息"),
                        Some("function_call") => (Kind::Conversation, "工具调用参数"),
                        _ => (Kind::Other, "供应商上下文"),
                    };
                    parts.push(part(kind, name, context::text_tokens(&item.to_string())));
                }
                continue;
            }
            let text = message.text_content();
            let cost = context::text_tokens(&text);
            let preserved = recorded || history.messages.contains(message);
            let instruction = instruction.filter(|turn| {
                message.role == "system"
                    && turn.instruction_snapshot.as_deref() == Some(text.as_str())
            });
            if let Some(turn) = instruction {
                if let Some(attribution) =
                    turn.instruction_attribution.as_ref().filter(|attribution| {
                        attribution.sha256 == format!("{:x}", Sha256::digest(text.as_bytes()))
                            && attribution
                                .parts
                                .iter()
                                .map(|part| part.estimated_tokens)
                                .sum::<u64>()
                                == cost as u64
                    })
                {
                    parts.extend(attribution.parts.iter().cloned());
                } else {
                    parts.push(part(Kind::Other, "未分类指令", cost));
                }
            } else if summary.as_ref() == Some(message) {
                parts.push(part(Kind::Summary, "压缩摘要", cost));
            } else if preserved && message.role == "tool" {
                let mut sources = logical
                    .turns
                    .iter()
                    .flat_map(|turn| &turn.items)
                    .filter_map(|item| match item {
                        Item::DynamicToolCall {
                            call_id,
                            tool,
                            success,
                            arguments,
                            ..
                        } if Some(call_id) == message.tool_call_id.as_ref() => {
                            Some((tool.as_str(), arguments, success))
                        }
                        _ => None,
                    });
                let source = sources.next();
                if sources.next().is_some() {
                    parts.push(part(Kind::Other, "无法唯一归属的工具返回", cost));
                } else if let Some((name, arguments, success)) = source {
                    if matches!(name, "skill_resource_read" | "skill_load")
                        && *success == Some(true)
                        && registry
                            .and_then(|registry| registry.get(name).ok())
                            .is_some_and(|tool| matches!(tool.backend, tools::Backend::Core))
                    {
                        parts.push(part(
                            Kind::Skills,
                            arguments["skill"]["id"].as_str().unwrap_or("已读取技能"),
                            cost,
                        ));
                    } else {
                        parts.push(part(Kind::ToolResults, name, cost));
                    }
                } else {
                    parts.push(part(Kind::Other, "未分类工具返回", cost));
                }
            } else if preserved && matches!(message.role.as_str(), "user" | "assistant") {
                parts.push(part(
                    Kind::Conversation,
                    if message.role == "user" {
                        "用户消息"
                    } else {
                        "助手消息"
                    },
                    cost,
                ));
            } else {
                parts.push(part(Kind::Other, "其他上下文", cost));
            }
            parts.push(part(Kind::Other, "消息封套", 16));
            for call in &message.tool_calls {
                parts.push(part(
                    Kind::Conversation,
                    "工具调用参数",
                    context::text_tokens(&context::wire_call(call).to_string()),
                ));
            }
            if let Some(value) = &message.provider_context {
                parts.push(part(
                    Kind::Other,
                    "供应商上下文",
                    context::text_tokens(&value.to_string()),
                ));
            }
            for content in &message.content {
                if !matches!(content, ContentPart::Text(_)) {
                    parts.push(part(
                        if preserved
                            && message.role == "user"
                            && attachments.contains(&message.content)
                        {
                            Kind::Attachments
                        } else if preserved && message.role == "tool" {
                            Kind::ToolResults
                        } else {
                            Kind::Other
                        },
                        "媒体",
                        4096,
                    ));
                }
            }
        }
        let mut encoded = String::from("[");
        parts.push(part(
            Kind::Other,
            "工具封套",
            context::text_tokens(&encoded),
        ));
        for (index, schema) in schemas.iter().enumerate() {
            if index > 0 {
                let before = context::text_tokens(&encoded);
                encoded.push(',');
                parts.push(part(
                    Kind::Other,
                    "工具封套",
                    context::text_tokens(&encoded) - before,
                ));
            }
            let name = schema["function"]["name"].as_str().unwrap_or("");
            let category = match registry
                .and_then(|registry| registry.get(name).ok())
                .map(|tool| tool.backend.clone())
            {
                Some(tools::Backend::Command(_)) => "CLI",
                Some(tools::Backend::Mcp(_)) => "MCP",
                Some(
                    tools::Backend::Builtin
                    | tools::Backend::Core
                    | tools::Backend::Agent
                    | tools::Backend::Coordination,
                ) => "内置",
                _ => "其他",
            };
            let before = context::text_tokens(&encoded);
            encoded.push_str(&serde_json::to_string(schema)?);
            parts.push(part(
                Kind::ToolDefinitions,
                &format!("{category} · {name}"),
                context::text_tokens(&encoded) - before,
            ));
        }
        let before = context::text_tokens(&encoded);
        encoded.push(']');
        parts.push(part(
            Kind::Other,
            "工具封套",
            context::text_tokens(&encoded) - before,
        ));
        let parts = group(parts);
        let tokens = context::estimate_tokens(prefix)
            .saturating_add(context::request_tokens(messages, schemas)?)
            as u64;
        anyhow::ensure!(
            parts.iter().map(|part| part.estimated_tokens).sum::<u64>() == tokens,
            "context attribution does not match request estimate"
        );
        Ok(ContextEstimate { tokens, parts })
    }

    pub(crate) async fn publish_context_usage(
        self: &Arc<Self>,
        cell: &Cell,
        messages: &[Message],
        schemas: &[Value],
        configuration: &areal_protocol::desktop::EffectiveConfig,
        model: &dyn Model,
    ) -> anyhow::Result<()> {
        let (thread, owner, registry) = {
            let state = cell.state.lock().await;
            let active = state
                .active
                .as_ref()
                .context("active context owner missing")?;
            (
                state.thread.clone(),
                active.id.clone(),
                active.registry.as_ref().ok().cloned(),
            )
        };
        let basis = basis(configuration, Some(model), thread.turns.last());
        let history = self
            .context_history(thread, model.history_thinking())
            .await?;
        let estimate =
            self.context_estimate(&history, &[], messages, schemas, registry.as_ref())?;
        let mut state = cell.state.lock().await;
        let active = state
            .active
            .as_mut()
            .filter(|active| active.id == owner)
            .context("active context owner changed")?;
        active.context_sequence += 1;
        active.context_usage = Some(ContextUsage::Ready {
            basis,
            budget: budget(&self.limits, model)?,
            scope: ContextScope::AssembledRequest {
                sequence: active.context_sequence,
            },
            estimate,
        });
        Ok(())
    }

    pub(crate) async fn context_reading(
        self: &Arc<Self>,
        cell: &Cell,
        thread: &Thread,
        active: Option<(Arc<dyn Model>, Option<ContextUsage>)>,
    ) -> anyhow::Result<ContextReading> {
        let is_active = active.is_some();
        let configuration = self.context_configuration(thread, is_active);
        let (model, reading) = match active {
            Some((model, reading)) => (Some(model), reading),
            None => (self.configured_model(&configuration).ok(), None),
        };
        let basis = basis(&configuration, model.as_deref(), thread.turns.last());
        let policy = model
            .as_deref()
            .map_or(model::HistoryThinking::Omit, Model::history_thinking);
        let history = self.context_history(thread.clone(), policy).await?;
        let output_limit_tokens = model
            .as_ref()
            .and_then(|m| m.capabilities().max_output_tokens);
        let finish = |messages, usage, estimated_input_tokens| ContextReading {
            messages,
            usage,
            estimated_input_tokens,
            output_limit_tokens,
        };
        let Some(model) = model else {
            return Ok(finish(
                history.messages,
                ContextUsage::Unavailable {
                    basis,
                    budget: None,
                    reason: ContextUnavailable::ModelUnavailable,
                },
                None,
            ));
        };
        let budget = budget(&self.limits, model.as_ref())?;
        if is_active && reading.is_none() {
            return Ok(finish(
                history.messages,
                ContextUsage::Unavailable {
                    basis,
                    budget: Some(budget),
                    reason: ContextUnavailable::AwaitingRequest,
                },
                None,
            ));
        }
        let logical = &history.logical;
        let basis_changed = || {
            if let Some(instructions) = logical
                .turns
                .last()
                .filter(|turn| turn.configuration.is_none())
                .and_then(|turn| turn.instruction_snapshot.as_deref())
            {
                // 无 Runtime 的普通 headless Chat 可只保存这一条常量，不需要臆造旧配置。
                return !(thread.desktop.is_none()
                    && self.runtime.is_none()
                    && !thread.is_read_only_side()
                    && model.replay_protocol() == Some(model::ModelProtocol::ChatCompletions)
                    && instructions == model::CHAT_RUNTIME_STATUS);
            }
            if let Some(previous) = logical
                .turns
                .last()
                .and_then(|turn| turn.configuration.as_ref())
            {
                let mut current = self.freeze_configuration(configuration.clone());
                current.revision = previous.revision;
                let mut previous = previous.clone();
                for value in [&mut current, &mut previous] {
                    value.context_window = None;
                    value.parameters.context_window_tokens = None;
                    if let Some(provider) = &mut value.provider {
                        provider.context_source = None;
                        provider.parameters.context_window_tokens = None;
                        for parameters in provider.model_parameters.values_mut() {
                            parameters.context_window_tokens = None;
                        }
                        provider
                            .model_parameters
                            .retain(|_, parameters| *parameters != Default::default());
                    }
                }
                return current != previous;
            }
            false
        };
        if !is_active && basis_changed() {
            return Ok(finish(
                history.messages,
                ContextUsage::Unavailable {
                    basis,
                    budget: Some(budget),
                    reason: ContextUnavailable::InstructionBasisChanged,
                },
                None,
            ));
        }
        let schemas = self
            .visible_tools(cell, &configuration, thread.desktop.is_some(), thread)
            .await;
        let prefix = self.request_prefix(
            cell,
            &configuration,
            logical
                .turns
                .last()
                .and_then(|turn| turn.instruction_snapshot.as_deref()),
        );
        if let Some(usage) = reading {
            // 运行读数绑定最后一次已组装请求；旧 budget 仍表示同一模型的已记录历史。
            let tokens = matches!(usage, ContextUsage::Ready { .. })
                .then(|| context::request_tokens(&prefix, &schemas))
                .transpose()?
                .map(|overhead| {
                    context::estimate_tokens(&history.messages).saturating_add(overhead) as u64
                });
            return Ok(finish(history.messages, usage, tokens));
        }
        let registry = self.managed_registry(thread, cell.research).ok();
        let estimate = self.context_estimate(
            &history,
            &prefix,
            &history.messages,
            &schemas,
            registry.as_ref(),
        )?;
        let tokens = estimate.tokens;
        Ok(finish(
            history.messages,
            ContextUsage::Ready {
                basis,
                budget,
                scope: ContextScope::RecordedHistory,
                estimate,
            },
            Some(tokens),
        ))
    }

    pub(crate) async fn session_usage(&self, thread: &Thread) -> anyhow::Result<Value> {
        let totals = self
            .store
            .fold_own_turn_usage(thread, SessionUsage::add)
            .await?;
        Ok(json!({
            "usage":(totals.known > 0).then_some(totals.usage), "generation":totals.generation,
            "knownTurns":totals.known, "unknownTurns":totals.unknown, "partialTurns":totals.partial,
            "scope":"ownTurns",
        }))
    }
}

#[derive(Default)]
struct SessionUsage {
    usage: areal_protocol::ModelUsage,
    generation: GenerationStats,
    known: u64,
    unknown: u64,
    partial: u64,
}

impl SessionUsage {
    fn add(
        &mut self,
        usage: Option<&areal_protocol::ModelUsage>,
        generation: Option<&GenerationStats>,
    ) {
        if let Some(usage) = usage {
            self.usage.add_assign(usage);
            self.known += 1;
            if generation.is_none_or(|g| g.missing_usage_requests > 0) {
                self.partial += 1;
            }
        } else {
            self.unknown += 1;
        }
        if let Some(source) = generation {
            let g = &mut self.generation;
            g.output_tokens = g.output_tokens.saturating_add(source.output_tokens);
            g.duration_ms = g.duration_ms.saturating_add(source.duration_ms);
            g.measured_requests = g.measured_requests.saturating_add(source.measured_requests);
            g.unmeasured_requests = g
                .unmeasured_requests
                .saturating_add(source.unmeasured_requests);
            g.usage_requests = g.usage_requests.saturating_add(source.usage_requests);
            g.missing_usage_requests = g
                .missing_usage_requests
                .saturating_add(source.missing_usage_requests);
        }
    }
}
