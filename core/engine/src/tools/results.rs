//! 工具结果快照与一次性模型投影。引用只由当前 Thread 的权威调用记录授权。
use super::*;
use registry::ResultViewMode;
use sha2::{Digest, Sha256};

const MAX_SNAPSHOT: usize = areal_protocol::MAX_TOOL_RESULT_BYTES;

pub(super) struct Prepared {
    pub value: Value,
    pub snapshot: Option<areal_protocol::MediaRef>,
    pub metrics: Value,
}

#[derive(Clone, Copy)]
enum ProjectionKind {
    Ordinary,
    Coordination,
    Program,
    ProgramProcessPage,
}

impl Engine {
    pub(crate) async fn read_history(&self, cell: &Cell, args: &Value) -> anyhow::Result<Value> {
        let thread = cell.state.lock().await.thread.clone();
        let Some(item_id) = args["itemId"].as_str() else {
            return self
                .store
                .history_page(
                    &thread,
                    args["before"].as_str().map(str::to_owned),
                    args["limit"].as_u64().unwrap_or(8) as usize,
                )
                .await;
        };
        let item = self
            .store
            .history_item(&thread, item_id)
            .await?
            .context("history item is not in this thread; use agent_read(executionId, offset) for a child handoff, or list this thread's history without itemId")?;
        let text = serde_json::to_string(&item)?;
        let offset = match args["after"].as_str() {
            Some(cursor) => cursor
                .strip_prefix(&format!("{item_id}:"))
                .context("cursor belongs to a different item")?
                .parse()?,
            None => 0,
        };
        let max_bytes = args["maxBytes"].as_u64().unwrap_or(8192) as usize;
        anyhow::ensure!((4..=8192).contains(&max_bytes), "maxBytes must be 4..8192");
        result_page(item_id, &text, offset, max_bytes)
    }

    pub(super) async fn prepare_tool_result(
        &self,
        cell: &Cell,
        item_id: &str,
        name: &str,
        raw: &Value,
        argv: Option<&[String]>,
    ) -> anyhow::Result<Prepared> {
        self.prepare_tool_result_inner(cell, item_id, name, raw, argv, ProjectionKind::Ordinary)
            .await
    }

    pub(super) async fn prepare_coordination_result(
        &self,
        cell: &Cell,
        item_id: &str,
        name: &str,
        raw: &Value,
    ) -> anyhow::Result<Prepared> {
        self.prepare_tool_result_inner(cell, item_id, name, raw, None, ProjectionKind::Coordination)
            .await
    }

    pub(super) async fn prepare_program_result(
        &self,
        cell: &Cell,
        item_id: &str,
        raw: &Value,
    ) -> anyhow::Result<Prepared> {
        self.prepare_tool_result_inner(
            cell,
            item_id,
            "tool_program",
            raw,
            None,
            ProjectionKind::Program,
        )
        .await
    }

    pub(super) async fn prepare_program_process_page(
        &self,
        cell: &Cell,
        item_id: &str,
        name: &str,
        raw: &Value,
    ) -> anyhow::Result<Prepared> {
        self.prepare_tool_result_inner(
            cell,
            item_id,
            name,
            raw,
            None,
            ProjectionKind::ProgramProcessPage,
        )
        .await
    }

    async fn prepare_tool_result_inner(
        &self,
        cell: &Cell,
        item_id: &str,
        name: &str,
        raw: &Value,
        argv: Option<&[String]>,
        projection: ProjectionKind,
    ) -> anyhow::Result<Prepared> {
        let coordination = matches!(projection, ProjectionKind::Coordination);
        let program = matches!(projection, ProjectionKind::Program);
        let started = std::time::Instant::now();
        let policy = &self.extensions.policy.result_views;
        // 程序子调用返回给解释器的必须是稳定机器结果；展示压缩仅作用于面向模型的顶层或选定转发输出。
        let program_child = matches!(projection, ProjectionKind::ProgramProcessPage) || {
            let state = cell.state.lock().await;
            state.thread.turns.last().is_some_and(|turn| {
                turn.items.iter().any(|item| {
                    matches!(item,
                    Item::DynamicToolCall { id, execution, .. }
                    if id == item_id && execution.parent_call_id.is_some())
                })
            })
        };
        struct SelectedNativePart {
            index: usize,
            tool: Option<String>,
            argv: Option<Vec<String>>,
            observation_key: Option<String>,
            process_view: Option<Value>,
        }
        let mut selected_parts = Vec::new();
        let clean_raw = if program {
            let mut cleaned = raw.clone();
            if let Some(parts) = cleaned["contentItems"].as_array_mut() {
                for (index, part) in parts.iter_mut().enumerate() {
                    let Some(obj) = part.as_object_mut() else {
                        continue;
                    };
                    let tool = obj
                        .remove("nativeTool")
                        .and_then(|v| v.as_str().map(str::to_owned));
                    let argv = obj
                        .remove("nativeArgv")
                        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
                    let key = obj
                        .remove("nativeObservationKey")
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .filter(|_| policy.repeated_observations);
                    if tool.is_some() || argv.is_some() || key.is_some() {
                        let process_view = matches!(
                            tool.as_deref(),
                            Some("run_command" | "verify_command" | "read_process")
                        )
                        .then(|| {
                            let selected: Value =
                                serde_json::from_str(obj.get("text")?.as_str()?).ok()?;
                            let mut data = selected.get("data")?.clone();
                            if let Some(argv) = argv.as_deref() {
                                apply_output_view(&mut data, argv);
                            }
                            verification_view(&mut data);
                            super::compact_settled_command_metadata(&mut data);
                            (data != selected["data"]).then_some(data)
                        })
                        .flatten();
                        selected_parts.push(SelectedNativePart {
                            index,
                            tool,
                            argv,
                            observation_key: key,
                            process_view,
                        });
                    }
                }
            }
            std::borrow::Cow::Owned(cleaned)
        } else {
            std::borrow::Cow::Borrowed(raw)
        };
        let raw = clean_raw.as_ref();
        let bytes = serde_json::to_vec(raw)?;
        let machine_process = matches!(projection, ProjectionKind::ProgramProcessPage)
            && bytes.len() <= MAX_PROGRAM_PROCESS_PAGE;
        // 无损行格式在首次记录时确定，历史回放不重写旧 provider 上下文。
        let mut baseline = if coordination && name.starts_with("agent_") {
            crate::agents::model_execution_view(raw.clone())
        } else if name == "read_file" && policy.file_lines && !program_child {
            crate::history::compact_file_text(&raw.to_string())
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_else(|| raw.clone())
        } else {
            raw.clone()
        };
        if raw.get("mcpResult").is_some() {
            crate::desktop::mcp_interactions::strip_meta(&mut baseline);
        }
        let file_compacted = name == "read_file" && !program_child && baseline != *raw;
        let identity_compacted = coordination && baseline != *raw;
        if !program_child && let Some(argv) = argv {
            apply_output_view(&mut baseline, argv);
        }
        let before_verification = baseline.clone();
        if !program_child {
            verification_view(&mut baseline);
        }
        let verification_only = before_verification == *raw && baseline != before_verification;
        let candidate = if policy.mode == ResultViewMode::Off || program_child {
            None
        } else if name == "search_files" && policy.search_groups {
            search_groups(raw)
        } else if argv.is_some_and(|v| output::classify(v).is_some()) && policy.repeat_lines {
            repeat_lines(raw)
        } else {
            None
        };
        let observation_key = (policy.repeated_observations && !program_child)
            .then(|| observation_key(name, raw))
            .flatten();
        let selected_view_needs_snapshot = selected_parts.iter().any(|meta| {
            if meta.observation_key.is_some() || meta.process_view.is_some() {
                return true;
            }
            let Some(selected) = baseline["contentItems"][meta.index]["text"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
            else {
                return false;
            };
            let data = &selected["data"];
            (meta.tool.as_deref() == Some("read_file")
                && policy.file_lines
                && crate::history::compact_file_text(&data.to_string()).is_some())
                || (policy.mode != ResultViewMode::Off
                    && ((meta.tool.as_deref() == Some("search_files")
                        && policy.search_groups
                        && search_groups(data).is_some())
                        || (meta
                            .argv
                            .as_deref()
                            .is_some_and(|v| output::classify(v).is_some())
                            && policy.repeat_lines
                            && repeat_lines(data).is_some())))
        });
        let limit = result_limit(name);
        let projection_snapshot = observation_key.is_some()
            || selected_view_needs_snapshot
            || raw.get("mcpResult").is_some()
            || bytes.len() > limit
            || baseline != *raw
            || candidate.is_some();
        let needs_snapshot = projection_snapshot
            || (self.limits.context_compaction_enabled
                && self.limits.context_auto_compaction
                && self.limits.context_observation_tokens > 0
                && bytes.len() > 2048);
        let readback_allowed = {
            let state = cell.state.lock().await;
            state
                .thread
                .turns
                .last()
                .and_then(|t| t.configuration.as_ref())
                .and_then(|c| c.tool_allowlist.as_ref())
                .is_none_or(|names| names.iter().any(|n| n == "read_tool_result"))
        };
        let mut reason = "passthrough";
        let snapshot = if needs_snapshot && !machine_process && name != "read_tool_result" {
            if !readback_allowed && raw.get("mcpResult").is_none() {
                reason = "retrievalDisabled";
                None
            } else if bytes.len() > MAX_SNAPSHOT {
                reason = "snapshotQuota";
                None
            } else {
                match self
                    .store
                    .save_blob("application/json".into(), bytes.clone())
                    .await
                {
                    Ok(reference) => Some(reference),
                    Err(_) => {
                        reason = "snapshotUnavailable";
                        None
                    }
                }
            }
        } else {
            None
        };
        let reference = snapshot.as_ref().map(|s| {
            json!({
                "resultId":item_id,"bytes":s.size_bytes,"format":"json",
                "scope":"this tool result only; unobserved process bytes are not included",
                "readback":"read_tool_result(resultId, after=null); follow nextCursor"
            })
        });
        let mut value = baseline;
        // 折叠必须有持久原文；写入失败只退回有界原文，不重跑原来的操作。
        if snapshot.is_none() && value != *raw && raw.get("mcpResult").is_none() {
            value = raw.clone();
        }
        // 观察候选需要留存原文，但未变且未超限的结果无需增加模型侧回取包装。
        // 候选随后与实际发送的基线比较，不能靠先扩大基线满足净节省门槛。
        if (value != *raw || bytes.len() > limit || raw.get("mcpResult").is_some())
            && !program
            && !verification_only
            && let Some(reference) = &reference
        {
            if !value.is_object() {
                value = json!({"result":value});
            }
            value["rawResult"] = reference.clone();
            if value.get("outputView").is_some() {
                value["outputView"]["rawReadback"] = json!(format!(
                    "read_tool_result with resultId={item_id}; follow nextCursor"
                ));
            }
        }
        let mut candidate_bytes = None;
        let mut kind = if machine_process {
            "native-process-page-v1"
        } else if identity_compacted {
            "coordination-v2"
        } else if verification_only && snapshot.is_some() {
            reason = "losslessDuplicateFacts";
            "verification-receipt-v1"
        } else if file_compacted && snapshot.is_some() {
            "file-lines-v1"
        } else {
            "none"
        };
        if file_compacted && snapshot.is_some() {
            // 文件行压缩的门槛也包含回取引用；短片段可能被固定元数据抵消收益。
            if value.to_string().len() + 128 < bytes.len() {
                reason = "lossless";
            } else {
                value = raw.clone();
                kind = "none";
                reason = "noNetSaving";
            }
        }
        if let Some((format, mut proposed)) = candidate {
            kind = format;
            proposed["rawResult"] = reference.clone().unwrap_or(Value::Null);
            let encoded = proposed.to_string();
            candidate_bytes = Some(encoded.len());
            let baseline = value.to_string();
            if snapshot.is_some() && worthwhile(&baseline, &encoded) {
                if policy.mode == ResultViewMode::On {
                    value = proposed;
                    reason = "applied";
                } else {
                    reason = "observe";
                }
            } else if snapshot.is_some() {
                reason = "noNetSaving";
            }
        }
        if let Some(key) = observation_key
            && snapshot.is_some()
        {
            let mut state = cell.state.lock().await;
            if let Some(active) = state.active.as_mut() {
                if let Some(previous) = active.observation_results.get(&key)
                    && previous != item_id
                {
                    let proposed = repeated_observation(raw, previous, reference.as_ref().unwrap());
                    if worthwhile(&value.to_string(), &proposed.to_string()) {
                        value = proposed;
                        kind = "repeated-observation-v1";
                        reason = "applied";
                    }
                } else if !active.observation_results.contains_key(&key) {
                    if active.observation_results.len() >= 128 {
                        active.observation_results.clear();
                    }
                    active.observation_results.insert(key, item_id.into());
                }
            }
        }
        let mut observed_selections = Vec::new();
        if let Some(reference) = &reference
            && !selected_parts.is_empty()
        {
            // 只复制本次要比较的身份；解析和编码选定文本时不占用 Turn 的状态锁。
            let previous_selections = {
                let state = cell.state.lock().await;
                state.active.as_ref().map(|active| {
                    selected_parts
                        .iter()
                        .filter_map(|part| {
                            let key = part.observation_key.as_ref()?;
                            Some((key.clone(), active.observation_results.get(key)?.clone()))
                        })
                        .collect::<BTreeMap<_, _>>()
                })
            };
            for meta in selected_parts {
                let part = &mut value["contentItems"][meta.index];
                if let Some(mut selected) = part["text"]
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                {
                    let mut changed = false;
                    if let Some(key) = &meta.observation_key
                        && let Some(previous) = previous_selections
                            .as_ref()
                            .and_then(|observations| observations.get(key))
                            .filter(|p| *p != item_id)
                    {
                        let proposed = repeated_observation(&selected["data"], previous, reference);
                        if worthwhile(&selected["data"].to_string(), &proposed.to_string()) {
                            selected["data"] = proposed;
                            changed = true;
                        }
                    }
                    if !changed
                        && meta.tool.as_deref() == Some("read_file")
                        && policy.file_lines
                        && let Some(mut file_view) =
                            crate::history::compact_file_text(&selected["data"].to_string())
                                .and_then(|v| serde_json::from_str::<Value>(&v).ok())
                    {
                        file_view["rawResult"] = reference.clone();
                        if file_view.to_string().len() + 128 < selected["data"].to_string().len() {
                            selected["data"] = file_view;
                            changed = true;
                        }
                    }
                    if !changed {
                        let view_candidate = if policy.mode == ResultViewMode::Off {
                            None
                        } else if meta.tool.as_deref() == Some("search_files")
                            && policy.search_groups
                        {
                            search_groups(&selected["data"])
                        } else if meta
                            .argv
                            .as_deref()
                            .is_some_and(|v| output::classify(v).is_some())
                            && policy.repeat_lines
                        {
                            repeat_lines(&selected["data"])
                        } else {
                            None
                        };
                        if let Some(mut view) = meta.process_view {
                            if view.get("outputView").is_some() {
                                view["rawResult"] = reference.clone();
                                view["outputView"]["rawReadback"] = json!(format!(
                                    "read_tool_result with resultId={item_id}; follow nextCursor"
                                ));
                            }
                            if view.to_string().len() < selected["data"].to_string().len() {
                                selected["data"] = view;
                                changed = true;
                            }
                        }
                        if let Some((_, mut proposed)) = view_candidate {
                            proposed["rawResult"] = reference.clone();
                            if worthwhile(&selected["data"].to_string(), &proposed.to_string())
                                && policy.mode == ResultViewMode::On
                            {
                                selected["data"] = proposed;
                                changed = true;
                            }
                        }
                    }
                    if changed {
                        part["text"] = json!(selected.to_string());
                    }
                }
                if let Some(key) = meta.observation_key
                    && previous_selections.is_some()
                {
                    observed_selections.push((key, part["text"].clone()));
                }
            }
        }
        if coordination
            && snapshot.is_some()
            && value.to_string().len() > MAX_RESULT
            && let Some(preview) = coordination_handoff_preview(&value)
        {
            // 只缩短可按字节回取的正文，不能让通用头尾截断破坏整批回执的状态与游标。
            value = preview;
            kind = "coordination-v2-preview-v1";
            reason = "pagedHandoffPreview";
        }
        if !machine_process
            && raw.get("processId").is_some()
            && (value.to_string().len() > MAX_RESULT
                || value["stdout"].as_str().map_or(0, str::len)
                    + value["stderr"].as_str().map_or(0, str::len)
                    + value["verification"]["outputTail"]
                        .as_str()
                        .map_or(0, str::len)
                    > raw["outputPageBytes"].as_u64().unwrap_or(8192) as usize)
        {
            // 已收集区间先保存，再缩短显示。保存失败仍可从 Runtime 原游标回取，不重放进程。
            if snapshot.is_none() {
                value["rawResult"] = json!({"processId":raw["processId"],"after":raw["collectedFromCursor"],"view":"raw",
                    "readback":"read_process with this processId, after and view=raw; follow nextCursor",
                    "scope":"Runtime process lifetime; durable snapshot unavailable"});
            }
            if let Some(preview) = output::bounded_preview(
                &value,
                raw["outputPageBytes"].as_u64().unwrap_or(8192) as usize,
            ) {
                value = preview;
                kind = "process-collected-preview-v1";
                reason = "boundedDisplayWithRawEvidence";
            }
        }
        if value.to_string().len() > limit && !program && !machine_process {
            // 先装入可信回取引用，再分配头尾预算；不能让通用截断删掉回取入口。
            let full = value.to_string();
            value = bounded_snapshot(&full, reference.clone());
        }
        let mut journal_original = None;
        if program {
            // 解释器选择输出与强制回执各有独立上限，父子文本都计入同一总预算。
            // 不能用普通头尾截断删除中间子调用的 UNKNOWN 或未完成进程事实。
            let preview_applied = if let Some(parts) = value["contentItems"].as_array()
                && let Some(preview) = program_preview(parts, reference.as_ref())
            {
                let original = std::mem::replace(&mut value, json!({"contentItems":preview}));
                if reference.is_some() {
                    kind = "native-program-preview-v3";
                    reason = "archivedProgramResult";
                } else {
                    // 不可回取时，原始回执留在日志；模型按已固定的版本展示，不杜撰快照引用。
                    journal_original = Some(original);
                    kind = JOURNAL_PROGRAM_PREVIEW;
                    reason = "originalRetainedInHistory";
                }
                true
            } else {
                kind = "native-program-selected-v1";
                reason = "boundedSelectedOutputAndReceipts";
                false
            };
            // 只有未触发整体预览截断且最终完整展示的选定观察才登记为已见。
            if !preview_applied && let Some(parts) = value["contentItems"].as_array() {
                let mut state = cell.state.lock().await;
                if let Some(active) = state.active.as_mut() {
                    for (key, text) in observed_selections {
                        if parts.iter().any(|p| p["text"] == text)
                            && !active.observation_results.contains_key(&key)
                        {
                            if active.observation_results.len() >= 128 {
                                active.observation_results.clear();
                            }
                            active.observation_results.insert(key, item_id.into());
                        }
                    }
                }
            }
        }
        // 程序失败时归档还含一份外层 error；只有送入模型的 contentItems 计入展示预算。
        let displayed = if program {
            json!({"contentItems":extensions::content_items(&value)}).to_string()
        } else {
            value.to_string()
        };
        let displayed_bytes = displayed.len();
        let displayed_tokens = context::text_tokens(&displayed);
        let storage_bytes = snapshot.as_ref().map_or(0, |s| s.size_bytes);
        Ok(Prepared {
            value: journal_original.unwrap_or(value),
            snapshot,
            metrics: json!({
                "version":1,"mode":policy.mode,"transform":kind,"reason":reason,
                "rawBytes":bytes.len(),"displayedBytes":displayed_bytes,
                "candidateBytes":candidate_bytes,"estimatedRawTokens":context::text_tokens(&String::from_utf8_lossy(&bytes)),
                "storageBytes":storage_bytes,
                "estimatedDisplayedTokens":displayed_tokens,
                "durationMicros":started.elapsed().as_micros() as u64
            }),
        })
    }

    pub(crate) async fn read_tool_result(
        &self,
        cell: &Cell,
        args: &Value,
    ) -> anyhow::Result<Value> {
        let result_id = args["resultId"].as_str().context("resultId required")?;
        let thread = cell.state.lock().await.thread.clone();
        let snapshot = match self.store.history_item(&thread, result_id).await? {
            Some(Item::DynamicToolCall { execution, .. }) => execution.result_snapshot,
            _ => None,
        }.context("original result unavailable in this thread; do not rerun an effectful tool to recover it")?;
        let digest = snapshot
            .uri
            .strip_prefix("areal://blob/")
            .context("invalid result snapshot")?;
        anyhow::ensure!(
            snapshot.size_bytes <= MAX_SNAPSHOT as u64,
            "snapshot exceeds size limit"
        );
        let bytes = self.store.read_blob(digest).await?;
        anyhow::ensure!(
            bytes.len() as u64 == snapshot.size_bytes
                && format!("{:x}", Sha256::digest(&bytes)) == digest,
            "result snapshot failed integrity verification"
        );
        let mut text = String::from_utf8(bytes)?;
        if let Ok(mut value) = serde_json::from_str::<Value>(&text)
            && value.get("mcpResult").is_some()
        {
            crate::desktop::mcp_interactions::strip_meta(&mut value);
            text = serde_json::to_string(&value)?;
        }
        let offset = match args.get("after").filter(|v| !v.is_null()) {
            Some(cursor) => cursor
                .as_str()
                .context("invalid cursor")?
                .strip_prefix(&format!("{result_id}:"))
                .context("cursor belongs to a different result")?
                .parse::<usize>()?,
            None => 0,
        };
        let max_bytes = args["maxBytes"].as_u64().unwrap_or(8192) as usize;
        anyhow::ensure!((4..=8192).contains(&max_bytes), "maxBytes must be 4..8192");
        result_page(result_id, &text, offset, max_bytes)
    }
}

fn verification_view(value: &mut Value) {
    let receipt = &value["verification"];
    if value["state"] != "exited"
        || receipt["status"] != "complete"
        || receipt["schema"] != "areal.verification.v1"
        || !receipt["receiptPath"].is_string()
        || !receipt["logPath"].is_string()
    {
        return;
    }
    // 只去除 helper 的完全重复定位通知，未知 stdout、stderr、失败尾部和绑定事实均保留。
    let notice = value["stdout"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let expected = json!({"receiptPath":receipt["receiptPath"],"logPath":receipt["logPath"],
        "exitCode":receipt["exitCode"],"sourceUnchanged":receipt["sourceUnchanged"]});
    if notice.as_ref() == Some(&expected) {
        value["stdout"] = json!("");
    }
    let receipt = &mut value["verification"];
    if receipt["sourceUnchanged"] == true
        && receipt.get("sourceBefore").is_some()
        && receipt["sourceBefore"] == receipt["sourceAfter"]
    {
        receipt.as_object_mut().unwrap().remove("sourceAfter");
    }
}

const MIN_SHORTENED_PROGRAM_TEXT: usize = 96;

fn shorten_program_text(text: &str, budget: usize) -> String {
    if text.len() <= budget {
        return text.to_owned();
    }
    if let Ok(mut parsed) = serde_json::from_str::<Value>(text)
        && parsed.get("itemId").is_some()
        && parsed["data"].is_object()
    {
        for step in [budget.saturating_sub(128), budget / 2, 256, 64] {
            let mut candidate = parsed.clone();
            if let Some(data) = candidate["data"].as_object_mut() {
                for (field, tail_heavy) in [
                    ("stdout", true),
                    ("stderr", true),
                    ("source", false),
                    ("text", false),
                ] {
                    if let Some(body) = data.get(field).and_then(Value::as_str).map(str::to_owned)
                        && body.len() > step
                    {
                        let head_cap = if tail_heavy { step / 4 } else { step * 3 / 4 };
                        let tail_cap = step.saturating_sub(head_cap);
                        let head = super::prefix(&body, head_cap);
                        let tail = super::suffix(&body, tail_cap);
                        data.insert(
                            field.into(),
                            json!(format!("{head}\n[preview shortened]\n{tail}")),
                        );
                    }
                }
            }
            let encoded = candidate.to_string();
            if encoded.len() <= budget {
                return encoded;
            }
            parsed = candidate;
        }
    }
    let inner = budget.saturating_sub(24);
    let head = super::prefix(text, inner * 3 / 4);
    let tail = super::suffix(text, inner.saturating_sub(inner * 3 / 4));
    let candidate = format!("{head}\n[preview shortened]\n{tail}");
    if candidate.len() < text.len() && (!head.is_empty() || !tail.is_empty()) {
        candidate
    } else {
        text.to_owned()
    }
}

const PROGRAM_PREVIEW_BYTES: usize = 19_500;
const JOURNAL_PROGRAM_PREVIEW: &str = "native-program-history-preview-v1";

pub(crate) fn journal_program_preview(
    parts: &[Value],
    projection: Option<&Value>,
) -> Option<Vec<Value>> {
    (projection?["transform"] == JOURNAL_PROGRAM_PREVIEW)
        .then(|| program_preview(parts, None))
        .flatten()
}

pub(crate) fn recovered_program_projection(parts: &[Value]) -> Option<Value> {
    let preview = program_preview(parts, None)?;
    Some(
        json!({"version":1,"transform":JOURNAL_PROGRAM_PREVIEW,"reason":"recoveredOriginalRetainedInHistory",
        "rawBytes":program_envelope_bytes(parts),"displayedBytes":program_envelope_bytes(&preview),"storageBytes":0}),
    )
}

fn program_envelope_bytes(parts: &[Value]) -> usize {
    r#"{"contentItems":[]}"#.len()
        + parts.len().saturating_sub(1)
        + parts.iter().map(|p| p.to_string().len()).sum::<usize>()
}

fn short_diagnostic(value: &mut Value, limit: usize) {
    if let Some(s) = value.as_str() {
        if s.len() > limit {
            *value = json!(format!("{}…{}", prefix(s, limit / 2), suffix(s, limit / 2)));
        }
    } else if value.to_string().len() > limit
        && let Some(fields) = value.as_object_mut()
    {
        // 原生错误按 code/message 给出诊断；可变大小的 details 可从持久原文核对。
        fields.retain(|k, _| matches!(k.as_str(), "code" | "message" | "error"));
        for (k, diagnostic) in fields {
            short_diagnostic(diagnostic, if k == "code" { limit.max(64) } else { limit });
        }
    }
}

fn program_receipt_preview(original: &Value, budget: usize) -> Option<Value> {
    if original.to_string().len() <= budget {
        return Some(original.clone());
    }
    let original: Value = serde_json::from_str(original["text"].as_str()?).ok()?;
    let wrap = |value: &Value| json!({"type":"inputText","text":value.to_string()});
    for limit in [8192, 2048, 512, 128, 32, 0] {
        let mut receipt = original.clone();
        for key in ["error", "programError", "guidance", "note"] {
            if let Some(v) = receipt.get_mut(key) {
                short_diagnostic(v, limit);
            }
        }
        let Some(children) = receipt.get_mut("children").and_then(Value::as_array_mut) else {
            let wrapped = wrap(&receipt);
            if wrapped.to_string().len() <= budget {
                return Some(wrapped);
            }
            continue;
        };
        for child in children.iter_mut() {
            for key in ["error", "guidance"] {
                if let Some(v) = child.get_mut(key) {
                    short_diagnostic(v, limit);
                }
            }
            // stopReason 有时是 Runtime 的 I/O 诊断正文；保留停止事实及原因首尾，避免挤掉其他子进程。
            if let Some(reason) = child.get_mut("stopReason") {
                short_diagnostic(reason, limit.max(32));
            }
        }
        let wrapped = wrap(&receipt);
        if wrapped.to_string().len() <= budget {
            return Some(wrapped);
        }
        // 64 项进程的重复字段名本身就可能超限；共用列名保留每项身份、状态及游标。
        let children = receipt["children"].as_array().unwrap();
        let keys = children
            .iter()
            .filter_map(Value::as_object)
            .flat_map(|c| c.keys())
            .collect::<std::collections::BTreeSet<_>>();
        let (constants, fields): (Vec<_>, Vec<_>) = keys.into_iter().partition(|key| {
            children
                .first()
                .and_then(|child| child.get(key.as_str()))
                .is_some_and(|first| {
                    children
                        .iter()
                        .all(|child| child.get(key.as_str()) == Some(first))
                })
        });
        let defaults = Value::Object(
            constants
                .into_iter()
                .map(|k| (k.clone(), children[0][k].clone()))
                .collect(),
        );
        let rows: Vec<Vec<&Value>> = children
            .iter()
            .map(|c| fields.iter().map(|k| &c[k.as_str()]).collect())
            .collect();
        let rows = json!(rows);
        receipt["childFields"] = json!(fields);
        receipt["childDefaults"] = defaults;
        receipt["children"] = rows;
        let wrapped = wrap(&receipt);
        if wrapped.to_string().len() <= budget {
            return Some(wrapped);
        }
    }
    None
}

fn program_preview(parts: &[Value], reference: Option<&Value>) -> Option<Vec<Value>> {
    let first = parts.first()?;
    let selected_bytes: usize = parts
        .iter()
        .skip(1)
        .filter_map(|part| part["text"].as_str())
        .map(str::len)
        .sum();
    if selected_bytes <= MAX_RESULT && program_envelope_bytes(parts) <= PROGRAM_PREVIEW_BYTES {
        return None;
    }
    let optional_indices: Vec<usize> = parts
        .iter()
        .enumerate()
        .filter_map(|(i, p)| (i > 0 && p["text"].is_string()).then_some(i))
        .collect();
    let mut media_indices: Vec<usize> = parts
        .iter()
        .enumerate()
        .skip(1)
        .filter_map(|(i, p)| (!p["text"].is_string()).then_some(i))
        .collect();
    let media_count = media_indices.len();
    let make_footer = |receipt_short: bool,
                       selected_short: bool,
                       omitted: usize,
                       omitted_media: usize| {
        let mut footer = json!({});
        if receipt_short {
            footer["receiptTruncated"] = json!(true);
        }
        if selected_short {
            footer["selectedOutputTruncated"] = json!(true);
            footer["selectedOutputBytes"] = json!(selected_bytes);
        }
        if omitted > 0 {
            footer["omittedItems"] = json!(omitted);
        }
        if omitted_media > 0 {
            footer["omittedMediaItems"] = json!(omitted_media);
        }
        if let Some(reference) = reference {
            footer["rawResult"] = reference.clone();
            footer["note"] = json!(
                "Read the full original with read_tool_result; do not repeat completed effects."
            );
        } else {
            footer["note"] = json!(
                "The full original is retained in thread history. Direct result readback is unavailable; do not repeat completed effects."
            );
        }
        json!({"type":"inputText","text":footer.to_string()})
    };
    // 媒体在日志中是有界的真实 Blob 引用（最多四次选择，每次最多三帧），不占用文本正文的配额。
    let receipt = loop {
        let reserve_footer = make_footer(
            true,
            !optional_indices.is_empty(),
            optional_indices.len(),
            media_count - media_indices.len(),
        );
        let base_bytes = program_envelope_bytes(&[reserve_footer])
            + media_indices
                .iter()
                .map(|i| parts[*i].to_string().len() + 1)
                .sum::<usize>()
            + 1;
        let receipt_budget = PROGRAM_PREVIEW_BYTES.saturating_sub(base_bytes);
        if let Some(receipt) = program_receipt_preview(first, receipt_budget) {
            break receipt;
        }
        // 畸形或未归档的媒体可能超出引用预算，只移除最大的异常项，保留其余真实图片。
        if let Some((pos, _)) = media_indices
            .iter()
            .enumerate()
            .max_by_key(|(_, i)| parts[**i].to_string().len())
        {
            media_indices.remove(pos);
        } else {
            // 非标准或损坏的超长记录不能伪装成完整回执；新执行的有界原生身份可由上述列式回执完整表示。
            break json!({"type":"inputText","text":"Original receipt exceeds the display budget. Execution status is not established by this preview."});
        }
    };
    let receipt_short = receipt != *first;
    let omitted_media = media_count - media_indices.len();
    let mandatory_only = {
        let mut body = vec![receipt.clone()];
        body.extend(media_indices.iter().map(|i| parts[*i].clone()));
        body.push(make_footer(
            receipt_short,
            !optional_indices.is_empty(),
            optional_indices.len(),
            omitted_media,
        ));
        body
    };
    let available = PROGRAM_PREVIEW_BYTES.saturating_sub(program_envelope_bytes(&mandatory_only));
    // 交替累加首尾段最小有效字节：短段必须完整保留正文，长段至少保证有意义的首尾正文配额，中间段合并进一条省略说明与 omittedItems。
    let n_opt = optional_indices.len();
    let mut max_viable = 0usize;
    let mut used_min = 0usize;
    let viable_budget = available.saturating_sub(140);
    for step in 0..n_opt {
        let pos = if step % 2 == 0 {
            step / 2
        } else {
            n_opt - 1 - step / 2
        };
        let demand = parts[optional_indices[pos]]["text"]
            .as_str()
            .unwrap_or_default()
            .len();
        let min_item = 36usize.saturating_add(demand.min(MIN_SHORTENED_PROGRAM_TEXT));
        if used_min.saturating_add(min_item) > viable_budget {
            break;
        }
        used_min += min_item;
        max_viable += 1;
    }
    if max_viable == 0 && n_opt > 0 && available >= 96 {
        max_viable = 1;
    }
    let mut candidate_caps = Vec::new();
    for cap in [
        max_viable,
        max_viable * 7 / 8,
        max_viable * 3 / 4,
        max_viable / 2,
        64.min(max_viable),
        32.min(max_viable),
        16.min(max_viable),
        8.min(max_viable),
        4.min(max_viable),
        2.min(max_viable),
        1.min(max_viable),
        0,
    ] {
        if candidate_caps.last() != Some(&cap) {
            candidate_caps.push(cap);
        }
    }
    for cap_items in candidate_caps {
        if cap_items == 0 {
            return Some(mandatory_only);
        }
        let (head_n, tail_n) = if cap_items >= n_opt {
            (n_opt, 0)
        } else {
            let h = cap_items.div_ceil(2);
            (h, cap_items - h)
        };
        let last_head_index = (head_n > 0).then(|| optional_indices[head_n - 1]);
        let kept_set: std::collections::HashSet<usize> = if cap_items >= n_opt {
            optional_indices.iter().copied().collect()
        } else {
            optional_indices[..head_n]
                .iter()
                .chain(&optional_indices[n_opt - tail_n..])
                .copied()
                .collect()
        };
        let omitted = n_opt.saturating_sub(kept_set.len());
        let middle_note = (omitted > 0 && head_n > 0 && tail_n > 0).then(|| {
            json!({
                "type": "inputText",
                "text": format!("[... {omitted} middle text items omitted; see footer ...]")
            })
        });
        let middle_cost = middle_note.as_ref().map_or(0, |v| v.to_string().len() + 2);
        let kept_demands: Vec<usize> = optional_indices
            .iter()
            .filter(|idx| kept_set.contains(idx))
            .map(|&idx| parts[idx]["text"].as_str().unwrap_or_default().len())
            .collect();
        let wrapper_cost = kept_demands
            .len()
            .saturating_mul(38)
            .saturating_add(middle_cost);
        let text_pool = available.saturating_sub(wrapper_cost).min(MAX_RESULT);
        let totals: &[usize] = if cap_items == 1 {
            &[
                text_pool,
                text_pool * 3 / 4,
                text_pool / 2,
                256.min(text_pool),
                96.min(text_pool),
            ]
        } else {
            &[
                text_pool,
                text_pool * 7 / 8,
                text_pool * 3 / 4,
                text_pool / 2,
            ]
        };
        for &total in totals {
            let budgets = output::fair_budgets(total, &kept_demands);
            // 超过 1 段时禁止把已选段的配额压低到无法保留有效正文的空壳占位符；宁可减少保留段数合并入 omittedItems。
            if cap_items > 1
                && kept_demands.iter().zip(&budgets).any(|(&demand, &budget)| {
                    demand > budget && budget < MIN_SHORTENED_PROGRAM_TEXT
                })
            {
                continue;
            }
            let mut budget_iter = budgets.into_iter();
            let mut selected_short = omitted > 0;
            let mut preview = Vec::with_capacity(kept_set.len() + 5);
            for (index, part) in parts.iter().enumerate() {
                if index == 0 {
                    preview.push(receipt.clone());
                    continue;
                }
                if !part["text"].is_string() {
                    if media_indices.binary_search(&index).is_ok() {
                        preview.push(part.clone());
                    }
                    continue;
                }
                if !kept_set.contains(&index) {
                    continue;
                }
                let text = part["text"].as_str().unwrap_or_default();
                let budget = budget_iter.next().unwrap_or(0);
                let mut selected = part.clone();
                let body = shorten_program_text(text, budget);
                selected_short |= body != text;
                selected["text"] = json!(body);
                preview.push(selected);
                if Some(index) == last_head_index
                    && let Some(note) = &middle_note
                {
                    preview.push(note.clone());
                }
            }
            preview.push(make_footer(
                receipt_short,
                selected_short,
                omitted,
                omitted_media,
            ));
            if program_envelope_bytes(&preview) <= PROGRAM_PREVIEW_BYTES {
                return Some(preview);
            }
        }
    }
    Some(mandatory_only)
}

fn coordination_handoff_preview(value: &Value) -> Option<Value> {
    let mut preview = value.clone();
    for limit in [2048, 1024, 512, 256, 128, 64, 0] {
        for key in ["completed", "pending", "agents"] {
            if let Some(rows) = preview.get_mut(key).and_then(Value::as_array_mut) {
                for row in rows {
                    let (Some(text), Some(offset)) = (row["text"].as_str(), row["offset"].as_u64())
                    else {
                        continue;
                    };
                    let short = prefix(text, limit);
                    if short.len() < text.len() {
                        let next = offset.checked_add(short.len() as u64)?;
                        let short = short.to_owned();
                        row["text"] = json!(short);
                        row["nextOffset"] = json!(next);
                    }
                }
            }
        }
        if preview.to_string().len() <= MAX_RESULT {
            return Some(preview);
        }
    }
    // 元数据本身仍超限时保留原有有界原文回取，不丢状态字段或伪造完整交接。
    None
}

fn result_page(id: &str, text: &str, offset: usize, max_bytes: usize) -> anyhow::Result<Value> {
    anyhow::ensure!(
        offset <= text.len() && text.is_char_boundary(offset),
        "cursor is outside a UTF-8 result boundary"
    );
    let mut end = offset.saturating_add(max_bytes).min(text.len());
    loop {
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let value = json!({"resultId":id,"encoding":"utf8","text":&text[offset..end],
            "bytes":end-offset,"totalBytes":text.len(),"eof":end==text.len(),
            "nextCursor":if end<text.len(){Some(format!("{id}:{end}"))}else{None},
            "historicalSnapshot":true});
        if value.to_string().len() <= MAX_RESULT - 1024 {
            return Ok(value);
        }
        anyhow::ensure!(end > offset + 4, "result page metadata exceeds budget");
        end = offset + (end - offset) / 2;
    }
}

fn bounded_snapshot(text: &str, reference: Option<Value>) -> Value {
    let mut half = MAX_RESULT / 3;
    loop {
        let head = prefix(text, half);
        let tail = suffix(text, half);
        let value = json!({"truncated":true,"prefix":head,"suffix":tail,
            "truncatedBytes":text.len()-head.len()-tail.len(),"rawResult":reference,
            "rawAvailable":reference.is_some()});
        if value.to_string().len() <= MAX_RESULT {
            return value;
        }
        half /= 2;
    }
}

fn worthwhile(raw: &str, candidate: &str) -> bool {
    candidate.len() + 256 <= raw.len()
        && candidate.len() * 100 <= raw.len() * 85
        && context::text_tokens(candidate) <= context::text_tokens(raw)
}

fn search_groups(raw: &Value) -> Option<(&'static str, Value)> {
    let rows = raw["matches"].as_array()?;
    let mut groups: Vec<Value> = Vec::new();
    for row in rows {
        if row.as_object()?.len() != 4
            || !row["path"].is_string()
            || !row["text"].is_string()
            || !row["line"].is_u64()
            || !matches!(row["kind"].as_str(), Some("match" | "context"))
        {
            return None;
        }
        if groups.last().is_none_or(|g| g["path"] != row["path"]) {
            groups.push(json!({"path":row["path"],"rows":[]}));
        }
        groups.last_mut()?["rows"].as_array_mut()?.push(json!([
            row["line"],
            row["kind"],
            row["text"]
        ]));
    }
    let decoded: Vec<Value> = groups
        .iter()
        .flat_map(|g| {
            g["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| json!({"path":g["path"],"line":r[0],"kind":r[1],"text":r[2]}))
        })
        .collect();
    if decoded != *rows {
        return None;
    }
    let mut value = raw.clone();
    value.as_object_mut()?.remove("matches");
    value["matchGroups"] = json!(groups);
    value["resultView"] = json!({"format":"search-groups-v1","rowFields":["line","kind","text"],"allReturnedMatchesPreserved":true});
    worthwhile(&raw.to_string(), &value.to_string()).then_some(("search-groups-v1", value))
}

fn repeat_lines(raw: &Value) -> Option<(&'static str, Value)> {
    if raw["gap"] != false || raw["truncated"] != false {
        return None;
    }
    let mut value = raw.clone();
    let mut changed = false;
    for stream in ["stdout", "stderr"] {
        let text = raw[stream].as_str()?;
        let mut runs: Vec<(usize, &str)> = Vec::new();
        for line in text.split_inclusive('\n') {
            if let Some((count, previous)) = runs.last_mut()
                && *previous == line
            {
                *count += 1;
            } else {
                runs.push((1, line));
            }
        }
        if !runs.iter().any(|(count, _)| *count > 1) {
            continue;
        }
        let decoded: String = runs
            .iter()
            .map(|(count, line)| line.repeat(*count))
            .collect();
        if decoded != text {
            return None;
        }
        let encoded = json!(runs);
        if encoded.to_string().len() >= text.len() {
            continue;
        }
        value.as_object_mut()?.remove(stream);
        value[format!("{stream}Runs")] = encoded;
        changed = true;
    }
    value["resultView"] = json!({"format":"repeat-lines-v1","runFields":["repeat","text"],"restore":"concatenate each text repeated repeat times, in order; streams remain separate"});
    (changed && worthwhile(&raw.to_string(), &value.to_string()))
        .then_some(("repeat-lines-v1", value))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoModel;
    #[async_trait::async_trait]
    impl Model for NoModel {
        fn name(&self) -> &str {
            "no-model"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            unreachable!()
        }
    }

    #[test]
    fn handoff_previews_preserve_offsets_pending_failures_and_metadata_overflow() {
        let text = "失败限制与未完成检查\n".repeat(1000);
        let raw = json!({"completed":[{"text":text,"offset":9,"status":"failed","error":"verification failed"}],
            "pending":[{"text":text,"offset":6,"status":"running","resourcesReleased":false}],
            "allSettled":false,"nextAfter":{"completed":"unchanged-version"}});
        let preview = coordination_handoff_preview(&raw).unwrap();
        for key in ["completed", "pending"] {
            let row = &preview[key][0];
            assert_eq!(row["status"], raw[key][0]["status"]);
            assert_eq!(row["offset"], raw[key][0]["offset"]);
            assert_eq!(
                row["nextOffset"].as_u64(),
                Some(row["offset"].as_u64().unwrap() + row["text"].as_str().unwrap().len() as u64)
            );
        }
        assert_eq!(
            preview["completed"][0]["error"],
            raw["completed"][0]["error"]
        );
        assert_eq!(preview["pending"][0]["resourcesReleased"], false);
        assert_eq!(preview["allSettled"], false);
        assert_eq!(preview["nextAfter"], raw["nextAfter"]);
        let mut overflow = raw;
        overflow["unresolvedMetadata"] = json!("must retain".repeat(MAX_RESULT));
        assert!(coordination_handoff_preview(&overflow).is_none());
    }

    #[tokio::test]
    async fn oversized_coordination_batch_retains_structured_receipts_and_full_readback() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let reports: Vec<_> = (0..3).map(|index| json!({
            "executionId":format!("execution-{index}"),"threadId":format!("child-{index}"),
            "turnId":"child-turn","status":if index==2 {"cancelled"} else {"completed"},
            "settled":true,"resourcesReleased":true,"sourceItemId":format!("report-{index}"),
            "text":"检查与限制\n".repeat(1200),"textBytes":19200,"offset":0,"nextOffset":null,
            "delivery":{"status":"notRequired"},"verification":{"status":"unknown"}
        })).collect();
        let raw = json!({"completed":reports,"pending":[],"allSettled":true,
            "nextAfter":{"execution-0":"version-0","execution-1":"version-1","execution-2":"version-2"}});
        let prepared = engine
            .prepare_coordination_result(&cell, "batch-call", "agent_wait_any", &raw)
            .await
            .unwrap();
        assert!(prepared.value.to_string().len() <= MAX_RESULT);
        assert!(
            prepared.value.get("prefix").is_none(),
            "a batch must not become partial JSON strings"
        );
        assert_eq!(prepared.value["nextAfter"], raw["nextAfter"]);
        assert_eq!(prepared.value["allSettled"], true);
        for (index, report) in prepared.value["completed"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
        {
            let original = &raw["completed"][index];
            for field in [
                "executionId",
                "sourceItemId",
                "status",
                "settled",
                "resourcesReleased",
                "delivery",
                "verification",
                "textBytes",
            ] {
                assert_eq!(report[field], original[field], "{field}");
            }
            let text = report["text"].as_str().unwrap();
            assert!(!text.is_empty());
            assert!(original["text"].as_str().unwrap().starts_with(text));
            assert_eq!(report["nextOffset"].as_u64(), Some(text.len() as u64));
        }
        let turn:Turn=serde_json::from_value(json!({"id":"turn","status":"completed","items":[{
            "type":"dynamicToolCall","id":"batch-call","tool":"agent_wait_any","callId":"call","arguments":{},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":prepared.value.to_string()}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"succeeded","resultSnapshot":prepared.snapshot}
        }]})).unwrap();
        cell.state.lock().await.thread.turns.push(turn);
        let mut args = json!({"resultId":"batch-call"});
        let mut full = String::new();
        loop {
            let page = engine.read_tool_result(&cell, &args).await.unwrap();
            full.push_str(page["text"].as_str().unwrap());
            if page["eof"] == true {
                break;
            }
            args["after"] = page["nextCursor"].clone();
        }
        assert_eq!(serde_json::from_str::<Value>(&full).unwrap(), raw);
        let small = json!({"completed":[{"executionId":"one","offset":4,"text":"ok","nextOffset":null}],"pending":[]});
        let direct = engine
            .prepare_coordination_result(&cell, "small", "agent_wait_any", &small)
            .await
            .unwrap();
        assert_eq!(direct.value, small);
        engine.shutdown().await;
    }

    #[tokio::test]
    #[ignore = "通过 tests/perf/result_view_report.py --replay 显式回放本地原文"]
    async fn replay_saved_originals() {
        let input = std::env::var("AREAL_RESULT_REPLAY_INPUT").unwrap();
        let output = std::env::var("AREAL_RESULT_REPLAY_OUTPUT").unwrap();
        let records: Vec<Value> = serde_json::from_slice(&std::fs::read(input).unwrap()).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let mut extensions = ToolExtensions::default();
        extensions.policy.result_views.mode = std::env::var("AREAL_RESULT_REPLAY_MODE")
            .ok()
            .map(|mode| serde_json::from_value(json!(mode)).unwrap())
            .unwrap_or(ResultViewMode::On);
        let engine = Engine::open_with_extensions(
            directory.path(),
            Arc::new(NoModel),
            Limits::default(),
            None,
            extensions,
        )
        .unwrap();
        let thread = engine.create("/replay".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut measurements = Vec::new();
        for record in records {
            let argv: Option<Vec<String>> = serde_json::from_value(record["argv"].clone()).unwrap();
            let prepared = engine
                .prepare_tool_result(
                    &cell,
                    record["id"].as_str().unwrap(),
                    record["tool"].as_str().unwrap(),
                    &record["raw"],
                    argv.as_deref(),
                )
                .await
                .unwrap();
            if let Some(snapshot) = &prepared.snapshot {
                let digest = snapshot.uri.strip_prefix("areal://blob/").unwrap();
                let bytes = engine.store.read_blob(digest).await.unwrap();
                assert_eq!(bytes, serde_json::to_vec(&record["raw"]).unwrap());
            }
            measurements.push(
                json!({"id":record["id"],"tool":record["tool"],"projection":prepared.metrics,
                    "value":prepared.value,"snapshotVerified":prepared.snapshot.is_some()}),
            );
        }
        std::fs::write(output, serde_json::to_vec_pretty(&measurements).unwrap()).unwrap();
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn program_preview_retains_all_child_facts_images_and_exact_original_readback() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let receipts = json!({"children":[
            {"itemId":"one","outcome":"succeeded"},
            {"itemId":"middle","outcome":"unknown","processId":"process","commandStatus":"running","outputReadComplete":false},
            {"itemId":"last","outcome":"failed"}
        ]});
        let raw = json!({"contentItems":[
            {"type":"inputText","text":receipts.to_string()},
            {"type":"inputText","text":"原始观察😀".repeat(6000)},
            {"type":"inputImage","imageUrl":"data:image/png;base64,evidence"},
            {"type":"inputText","text":"last selected evidence"}
        ]});
        let prepared = engine
            .prepare_program_result(&cell, "program-item", &raw)
            .await
            .unwrap();
        assert_eq!(prepared.value["contentItems"][0], raw["contentItems"][0]);
        assert_eq!(prepared.value["contentItems"][2], raw["contentItems"][2]);
        assert_eq!(prepared.value["contentItems"][3], raw["contentItems"][3]);
        assert!(prepared.value.to_string().len() < 20000);
        assert!(
            prepared
                .value
                .to_string()
                .contains("selectedOutputTruncated")
        );
        assert_eq!(prepared.metrics["transform"], "native-program-preview-v3");
        let turn: Turn = serde_json::from_value(json!({"id":"turn","status":"completed","items":[{
            "type":"dynamicToolCall","id":"program-item","tool":"tool_program","callId":"parent","arguments":{},"status":"completed","success":false,
            "contentItems":prepared.value["contentItems"],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"failed","resultSnapshot":prepared.snapshot}
        }]})).unwrap();
        cell.state.lock().await.thread.turns.push(turn);
        let mut args = json!({"resultId":"program-item","maxBytes":997});
        let mut full = String::new();
        loop {
            let page = engine.read_tool_result(&cell, &args).await.unwrap();
            full.push_str(page["text"].as_str().unwrap());
            if page["eof"] == true {
                break;
            }
            args["after"] = page["nextCursor"].clone();
        }
        assert_eq!(serde_json::from_str::<Value>(&full).unwrap(), raw);
        // 禁止回取时不创建一个无法兑现的缩略引用，也不伪造重新执行。
        cell.state
            .lock()
            .await
            .thread
            .turns
            .last_mut()
            .unwrap()
            .configuration
            .get_or_insert_with(Default::default)
            .tool_allowlist = Some(vec!["tool_program".into(), "fs_stat".into()]);
        let unshortened = engine
            .prepare_program_result(&cell, "unretrievable", &raw)
            .await
            .unwrap();
        assert_eq!(unshortened.value, raw);
        assert!(unshortened.snapshot.is_none());
        let failure = json!({"error":{"code":"INVALID_ARGUMENT","message":"e".repeat(12_000)}});
        let reported = json!({"programError":failure,"children":[]});
        let original = json!({"error":failure["error"],"contentItems":[{"type":"inputText","text":reported.to_string()}]});
        let small_view = engine
            .prepare_program_result(&cell, "fatal", &original)
            .await
            .unwrap();
        let actual = json!({"contentItems":small_view.value["contentItems"]}).to_string();
        assert!(
            original.to_string().len() > PROGRAM_PREVIEW_BYTES
                && actual.len() < PROGRAM_PREVIEW_BYTES
        );
        assert_eq!(small_view.metrics["displayedBytes"], actual.len());
        assert_eq!(
            small_view.metrics["estimatedDisplayedTokens"],
            context::text_tokens(&actual)
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn program_preview_bounds_total_serialized_bytes_across_many_short_text_observations() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut content_items = vec![
            json!({"type":"inputText","text":json!({"children":[{"itemId":"c1","outcome":"succeeded"}]}).to_string()}),
            json!({"type":"inputText","text":"x".repeat(32768)}),
        ];
        for i in 0..1600 {
            content_items.push(json!({"type":"inputText","text":format!("obs-{i}")}));
        }
        let raw = json!({"contentItems": content_items});
        let prepared = engine
            .prepare_program_result(&cell, "many-segments", &raw)
            .await
            .unwrap();
        let encoded_len = prepared.value.to_string().len();
        assert!(
            encoded_len <= 19_500,
            "program_preview exceeded target budget: {encoded_len} bytes"
        );
        let footer_text = prepared.value["contentItems"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["text"]
            .as_str()
            .unwrap();
        let footer_json: Value = serde_json::from_str(footer_text).unwrap();
        assert!(footer_json["omittedItems"].as_u64().unwrap_or(0) > 0);
        assert!(prepared.snapshot.is_some());
        engine.shutdown().await;
    }

    #[test]
    fn program_preview_bounds_receipt_diagnostics_without_claiming_selected_output_was_lost() {
        let diagnostic = format!("FIRST {} LAST", "\"\\\n中文".repeat(5000));
        let receipt =
            json!({"programCompleted":false,"error":diagnostic,"children":[],"executed":0});
        let parts = vec![json!({"type":"inputText","text":receipt.to_string()})];
        let reference = json!({"resultId":"program"});
        for source in [None, Some(&reference)] {
            let preview = program_preview(&parts, source).unwrap();
            assert!(json!({"contentItems":preview}).to_string().len() <= 19_500);
            let first: Value = serde_json::from_str(preview[0]["text"].as_str().unwrap()).unwrap();
            let display = first["error"].as_str().unwrap();
            assert!(
                display.starts_with("FIRST") && display.ends_with("LAST") && display != diagnostic
            );
            assert_eq!(first["executed"], 0);
            assert_eq!(first["programCompleted"], false);
            let footer: Value =
                serde_json::from_str(preview.last().unwrap()["text"].as_str().unwrap()).unwrap();
            assert_eq!(footer["receiptTruncated"], true);
            assert!(
                footer.get("selectedOutputTruncated").is_none()
                    && footer.get("omittedItems").is_none()
            );
            assert_eq!(footer.get("rawResult"), source);
        }
    }

    #[test]
    fn program_preview_preserves_every_child_process_and_media_reference_with_large_errors() {
        let children: Vec<_> = (0..64).map(|i| json!({
            "itemId":format!("{i:036}"), "callId":format!("{:036}",i+64),"tool":"verify_command",
            "success":i % 2 == 0, "outcome": if i % 2 == 0 {"succeeded"} else {"unknown"},
            "processId":format!("p{i:016x}"),"commandStatus":"running","processComplete":false,
            "stopReason":format!("START {i} {} END {i}", "diagnostic ".repeat(100)), "outputIntegrity":"retained","outputReadComplete":false,"nextCursor":format!("c{i:016x}"),"exitCode":null,
            "error":{"code":"UNAVAILABLE","message":"诊断\n".repeat(100)},"guidance":"诊断\n".repeat(100)
        })).collect();
        let pending: Vec<_> = children.iter().map(|c| c["processId"].clone()).collect();
        let receipt = json!({"children":children,"programCompleted":false,"executed":64,"pendingProcesses":pending});
        let mut parts = vec![json!({"type":"inputText","text":receipt.to_string()})];
        for i in 0..12 {
            parts.push(json!({"type":"arealMedia","modality":"image","media":{"uri":format!("areal://blob/{i:064x}"),"mimeType":"image/png","sizeBytes":1024}}));
        }
        let preview = program_preview(&parts, Some(&json!({"resultId":"parent"}))).unwrap();
        assert!(json!({"contentItems":preview}).to_string().len() <= 19_500);
        assert_eq!(&preview[1..13], &parts[1..]);
        let first: Value = serde_json::from_str(preview[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(first["executed"], 64);
        assert_eq!(first["pendingProcesses"], receipt["pendingProcesses"]);
        let rows = first["children"].as_array().unwrap();
        assert_eq!(rows.len(), children.len());
        let fields = first["childFields"].as_array().unwrap();
        for (row, child) in rows.iter().zip(children) {
            let mut restored = first["childDefaults"].clone();
            for (key, value) in fields.iter().zip(row.as_array().unwrap()) {
                restored[key.as_str().unwrap()] = value.clone();
            }
            for (key, value) in child.as_object().unwrap() {
                if key == "error" {
                    assert_eq!(restored[key]["code"], value["code"]);
                } else if key == "stopReason" {
                    let reason = restored[key].as_str().unwrap();
                    let full = value.as_str().unwrap();
                    assert!(
                        reason.len() < full.len()
                            && reason.starts_with(&full[..10])
                            && reason.ends_with(&full[full.len() - 10..])
                    );
                } else if key != "guidance" {
                    assert_eq!(restored[key], *value, "{key}");
                }
            }
        }
    }

    #[test]
    fn program_preview_marks_malformed_oversized_media_and_keeps_other_references() {
        let first = json!({"type":"inputText","text":r#"{"executed":1,"children":[]}"#});
        let valid = json!({"type":"arealMedia","modality":"image","media":{"uri":format!("areal://blob/{}", "a".repeat(64)),"mimeType":"image/png","sizeBytes":30}});
        let invalid = json!({"type":"inputImage","imageUrl":"x".repeat(30_000)});
        let preview = program_preview(&[first.clone(), invalid, valid.clone()], None).unwrap();
        assert_eq!(&preview[..2], &[first, valid]);
        let footer: Value = serde_json::from_str(preview[2]["text"].as_str().unwrap()).unwrap();
        assert_eq!(footer["omittedMediaItems"], 1);
        assert!(
            footer.get("selectedOutputTruncated").is_none() && footer.get("rawResult").is_none()
        );
        assert!(json!({"contentItems":preview}).to_string().len() <= 19_500);
    }

    #[tokio::test]
    async fn program_process_page_uses_a_separate_bounded_native_route() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut raw = json!({"processId":"process","stdout":"actual page","verification":{"sourceBefore":"v".repeat(24*1024)}});
        let native = engine
            .prepare_program_process_page(&cell, "n", "verify_command", &raw)
            .await
            .unwrap();
        assert_eq!(native.value, raw);
        let foreign = engine
            .prepare_tool_result(&cell, "f", "extension", &raw, None)
            .await
            .unwrap();
        assert_ne!(foreign.value, raw);
        assert!(foreign.value.to_string().len() <= MAX_RESULT);
        let facts =
            json!({"receiptPath":"receipt","logPath":"log","exitCode":0,"sourceUnchanged":true});
        let verified = json!({"processId":"p","state":"exited","stdout":facts.to_string(),
            "verification":{"status":"complete","schema":"areal.verification.v1","receiptPath":"receipt",
            "logPath":"log","exitCode":0,"sourceUnchanged":true,"sourceBefore":"same","sourceAfter":"same"}});
        let page = engine
            .prepare_program_process_page(&cell, "v", "verify_command", &verified)
            .await
            .unwrap();
        assert_eq!(page.value, verified);
        let selected = json!({"itemId":"v","data":verified}).to_string();
        let parent = json!({"contentItems":[{"type":"inputText","text":"{}"},
            {"type":"inputText","text":selected,"nativeTool":"verify_command"}]});
        let view = engine
            .prepare_program_result(&cell, "parent", &parent)
            .await
            .unwrap();
        assert!(view.snapshot.is_some());
        let forwarded: Value =
            serde_json::from_str(view.value["contentItems"][1]["text"].as_str().unwrap()).unwrap();
        assert_eq!(forwarded["data"]["stdout"], "");
        assert_eq!(forwarded["data"]["verification"]["sourceBefore"], "same");
        assert!(
            forwarded["data"]["verification"]
                .get("sourceAfter")
                .is_none()
        );
        raw["verification"]["sourceBefore"] = json!("\n".repeat(MAX_PROGRAM_PROCESS_PAGE));
        let oversize = engine
            .prepare_program_process_page(&cell, "large", "verify_command", &raw)
            .await
            .unwrap();
        assert!(oversize.value.to_string().len() <= MAX_RESULT);
        engine.shutdown().await;
    }

    #[test]
    fn grouping_keeps_unique_middle_evidence_and_order() {
        let rows: Vec<Value> = (1..=80).map(|line|json!({"path":"src/a/very/long/path/configuration.rs","line":line,"kind":"match","text":if line==41 {"the selected value is violet"} else {"value = red"}})).collect();
        let raw = json!({"matches":rows,"limited":true,"guidance":"narrow path"});
        let (_, view) = search_groups(&raw).unwrap();
        assert_eq!(
            view["matchGroups"][0]["rows"][40],
            json!([41, "match", "the selected value is violet"])
        );
        assert_eq!(view["limited"], true);
        assert_eq!(view["matchGroups"][0]["rows"].as_array().unwrap().len(), 80);
        let mut extended = raw;
        extended["matches"][0]["unexpected"] = json!("must not disappear");
        assert!(search_groups(&extended).is_none());
        assert!(search_groups(&json!({"stdout":"12:30:20 log"})).is_none());
    }

    #[test]
    fn exact_runs_preserve_marker_like_text_unicode_and_last_line() {
        let raw = json!({"stdout":format!("{}{}","重复 [repeat: 100] ⇢\n".repeat(200),"literal without newline"),"stderr":"\u{1b}[31mFAIL\u{1b}[0m\n    - old\n    + new\n","gap":false,"truncated":false});
        let (_, view) = repeat_lines(&raw).unwrap();
        let restored: String = view["stdoutRuns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                r[1].as_str()
                    .unwrap()
                    .repeat(r[0].as_u64().unwrap() as usize)
            })
            .collect();
        assert_eq!(restored, raw["stdout"]);
        assert_eq!(view["stderr"], raw["stderr"]);
        let mut incomplete = raw;
        incomplete["gap"] = json!(true);
        assert!(repeat_lines(&incomplete).is_none());
    }

    #[test]
    fn pages_fit_final_json_budget_and_restore_every_byte() {
        let text = format!("{}tail", "\"\\\u{1}中文🙂\n".repeat(5000));
        let mut offset = 0;
        let mut restored = String::new();
        loop {
            let page = result_page("result", &text, offset, 8192).unwrap();
            assert!(page.to_string().len() <= MAX_RESULT - 1024);
            assert!(page["bytes"].as_u64().unwrap() <= 8192);
            restored.push_str(page["text"].as_str().unwrap());
            if page["eof"] == true {
                break;
            }
            let next: usize = page["nextCursor"]
                .as_str()
                .unwrap()
                .strip_prefix("result:")
                .unwrap()
                .parse()
                .unwrap();
            assert!(next > offset);
            offset = next;
        }
        assert_eq!(restored, text);
        assert!(result_page("r", "中文", 1, 8192).is_err());
    }

    #[tokio::test]
    async fn modes_measure_without_rewriting_and_failure_keeps_bounded_original() {
        let rows:Vec<Value>=(0..60).map(|line|json!({"path":"src/a/long/configuration/path/repeated.rs","line":line,"kind":"match","text":"keep every value"})).collect();
        let raw = json!({"matches":rows,"limited":false});
        for mode in [
            ResultViewMode::Off,
            ResultViewMode::Observe,
            ResultViewMode::On,
        ] {
            let directory = tempfile::tempdir().unwrap();
            let mut extensions = ToolExtensions::default();
            extensions.policy.result_views.mode = mode;
            let engine = Engine::open_with_extensions(
                directory.path(),
                Arc::new(NoModel),
                Limits::default(),
                None,
                extensions,
            )
            .unwrap();
            let thread = engine.create("/fixture".into()).await.unwrap();
            let cell = engine.cell(&thread.id).await.unwrap();
            let prepared = engine
                .prepare_tool_result(&cell, "call", "search_files", &raw, None)
                .await
                .unwrap();
            if mode == ResultViewMode::On {
                assert_eq!(prepared.metrics["reason"], "applied");
                assert!(prepared.value["matchGroups"].is_array());
                assert!(prepared.value.to_string().len() < raw.to_string().len());
            } else {
                assert_eq!(prepared.value["matches"], raw["matches"]);
                assert_eq!(prepared.value, raw, "未应用候选时不向模型增加回取包装");
                assert_eq!(
                    prepared.metrics["reason"],
                    if mode == ResultViewMode::Off {
                        "passthrough"
                    } else {
                        "observe"
                    }
                );
            }
            std::fs::rename(
                directory.path().join("blobs"),
                directory.path().join("saved-blobs"),
            )
            .unwrap();
            std::fs::write(directory.path().join("blobs"), b"storage failure").unwrap();
            let large = json!("x".repeat(MAX_RESULT * 2));
            let fallback = engine
                .prepare_tool_result(&cell, "other", "fixture", &large, None)
                .await
                .unwrap();
            assert!(fallback.snapshot.is_none());
            assert_eq!(fallback.metrics["reason"], "snapshotUnavailable");
            assert_eq!(fallback.value["rawAvailable"], false);
            assert!(fallback.value.to_string().len() <= MAX_RESULT);
            engine.shutdown().await;
        }
    }

    #[tokio::test]
    async fn candidate_savings_use_the_unwrapped_baseline() {
        let directory = tempfile::tempdir().unwrap();
        let mut extensions = ToolExtensions::default();
        extensions.policy.result_views.mode = ResultViewMode::On;
        let engine = Engine::open_with_extensions(
            directory.path(),
            Arc::new(NoModel),
            Limits::default(),
            None,
            extensions,
        )
        .unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        for count in [4, 5, 6, 7, 8, 16, 80] {
            let raw = json!({"matches":(1..=count).map(|n|json!({"path":"src/components/serialization/nested/configuration/reader.rs","line":n,"kind":"match","text":"关键值\n"})).collect::<Vec<_>>(),"limited":false});
            let prepared = engine
                .prepare_tool_result(
                    &cell,
                    "search-call-with-a-realistic-identifier",
                    "search_files",
                    &raw,
                    None,
                )
                .await
                .unwrap();
            println!(
                "search rows={count} raw={} displayed={} reason={}",
                raw.to_string().len(),
                prepared.value.to_string().len(),
                prepared.metrics["reason"]
            );
            if prepared.value != raw {
                assert!(
                    worthwhile(&raw.to_string(), &prepared.value.to_string()),
                    "最终候选必须对原始结果满足净节省门槛"
                );
            }
        }
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn file_projection_counts_retrieval_metadata_in_savings() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        for count in [9, 12, 16, 32, 80] {
            let raw = json!({"path":"src/配置.rs","fileVersion":"observed-handle",
                "lines":(1..=count).map(|n|json!({"number":n,"text":"value = '中文';\n"})).collect::<Vec<_>>()});
            let prepared = engine
                .prepare_tool_result(
                    &cell,
                    "file-call-with-a-realistic-identifier",
                    "read_file",
                    &raw,
                    None,
                )
                .await
                .unwrap();
            let raw_bytes = raw.to_string().len();
            let displayed_bytes = prepared.value.to_string().len();
            println!("file lines={count} raw={raw_bytes} displayed={displayed_bytes}");
            if prepared.value != raw {
                assert!(
                    displayed_bytes + 128 < raw_bytes,
                    "回取元数据也必须计入文件行视图的净节省: {displayed_bytes} vs {raw_bytes}"
                );
                assert_eq!(prepared.value["fileVersion"], raw["fileVersion"]);
                assert!(prepared.snapshot.is_some());
            }
        }
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn large_read_page_preserves_continuation_in_model_result() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let raw = json!({"lines":[{"number":1,"column":1,"complete":false,"text":"中".repeat(9000)}],"sha256":"a".repeat(64),"nextRead":{"offset":1,"column":9001},"eof":false});
        let prepared = engine
            .prepare_tool_result(&cell, "page", "read_file", &raw, None)
            .await
            .unwrap();
        assert_eq!(prepared.value["lines"], raw["lines"]);
        assert_eq!(prepared.value["nextRead"], raw["nextRead"]);
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn file_projection_preserves_original_and_can_be_disabled() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let raw = json!({"path":"src/a.js","sha256":"observed","fileVersion":"edit-handle","lines":(1..=80).map(|n|json!({"number":n,"text":format!("const x{n} = '中文';\n")})).collect::<Vec<_>>()});
        let prepared = engine
            .prepare_tool_result(&cell, "file-call", "read_file", &raw, None)
            .await
            .unwrap();
        assert_eq!(prepared.metrics["reason"], "lossless");
        assert_eq!(prepared.value["fileVersion"], "edit-handle");
        assert!(prepared.value.to_string().len() < raw.to_string().len());
        let turn: Turn = serde_json::from_value(json!({"id":"turn","status":"completed","items":[{
            "type":"dynamicToolCall","id":"file-call","tool":"read_file","callId":"call","arguments":{},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":prepared.value.to_string()}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"succeeded","resultSnapshot":prepared.snapshot}
        }]})).unwrap();
        cell.state.lock().await.thread.turns.push(turn);
        let page = engine
            .read_tool_result(&cell, &json!({"resultId":"file-call"}))
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(page["text"].as_str().unwrap()).unwrap(),
            raw
        );
        engine.shutdown().await;
        let mut extensions = ToolExtensions::default();
        extensions.policy.result_views.file_lines = false;
        let other = tempfile::tempdir().unwrap();
        let engine = Engine::open_with_extensions(
            other.path(),
            Arc::new(NoModel),
            Limits::default(),
            None,
            extensions,
        )
        .unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let prepared = engine
            .prepare_tool_result(
                &engine.cell(&thread.id).await.unwrap(),
                "file",
                "read_file",
                &raw,
                None,
            )
            .await
            .unwrap();
        assert_eq!(prepared.value, raw);
        assert!(prepared.snapshot.is_none());
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn quota_failures_never_publish_a_retrieval_reference() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let large = json!({"text":"x".repeat(MAX_SNAPSHOT)});
        let prepared = engine
            .prepare_tool_result(&cell, "oversize", "fixture", &large, None)
            .await
            .unwrap();
        assert_eq!(prepared.metrics["reason"], "snapshotQuota");
        assert_eq!(prepared.value["rawAvailable"], false);
        assert!(prepared.snapshot.is_none());
        let turn:Turn=serde_json::from_value(json!({"id":"turn","status":"completed","items":[{
            "type":"dynamicToolCall","id":"old","tool":"fixture","callId":"call","arguments":{},"status":"completed","success":true,
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"succeeded","resultSnapshot":{"uri":"areal://blob/old","mimeType":"application/json","sizeBytes":32 * 1024 * 1024}}
        }]})).unwrap();
        cell.state.lock().await.thread.turns.push(turn);
        let scalar = json!("large scalar ".repeat(2000));
        let prepared = engine
            .prepare_tool_result(&cell, "new", "fixture", &scalar, None)
            .await
            .unwrap();
        assert!(prepared.snapshot.is_some());
        // 历史快照总量不构成隐式累计预算。
        let replaced = engine
            .prepare_tool_result(&cell, "old", "fixture", &scalar, None)
            .await
            .unwrap();
        assert!(replaced.snapshot.is_some());
        assert_eq!(replaced.value["rawAvailable"], true);
        cell.state.lock().await.thread.turns[0].configuration =
            Some(areal_protocol::desktop::EffectiveConfig {
                tool_allowlist: Some(vec!["fixture".into()]),
                ..Default::default()
            });
        let hidden = engine
            .prepare_tool_result(&cell, "blocked", "fixture", &scalar, None)
            .await
            .unwrap();
        assert_eq!(hidden.metrics["reason"], "retrievalDisabled");
        assert_eq!(hidden.value["rawAvailable"], false);
        assert!(hidden.snapshot.is_none());
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn original_survives_restart_and_gc_but_not_cross_thread_access() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let other = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let raw = json!({"text":format!("{}needle{}","a".repeat(20000),"z".repeat(20000)),"sha256":"old-file-version"});
        let prepared = engine
            .prepare_tool_result(&cell, "saved-call", "mcp_fixture", &raw, None)
            .await
            .unwrap();
        assert_eq!(prepared.value["rawAvailable"], true);
        let snapshot = prepared.snapshot.unwrap();
        let turn:Turn=serde_json::from_value(json!({"id":"turn","status":"completed","items":[{
            "type":"dynamicToolCall","id":"saved-call","tool":"mcp_fixture","callId":"call","arguments":{},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":prepared.value.to_string()}],
            "execution":{"runtimeEpoch":"old-epoch","scopeId":"old-scope","operationId":"op","outcome":"succeeded","resultSnapshot":snapshot}
        }]})).unwrap();
        {
            let mut state = cell.state.lock().await;
            state.thread.turns.push(turn);
            engine.persist(&state.thread).await.unwrap();
        }
        assert!(
            engine
                .read_tool_result(
                    &engine.cell(&other.id).await.unwrap(),
                    &json!({"resultId":"saved-call"})
                )
                .await
                .is_err()
        );
        assert!(
            engine
                .read_tool_result(&cell, &json!({"resultId":"saved-call","after":"other:0"}))
                .await
                .is_err()
        );
        engine.shutdown().await;
        drop(cell);
        drop(engine);
        let engine = Engine::open(directory.path(), Arc::new(NoModel), Limits::default()).unwrap();
        engine.store.collect_blob_files().await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut args = json!({"resultId":"saved-call"});
        let mut collected = String::new();
        loop {
            let page = engine.read_tool_result(&cell, &args).await.unwrap();
            collected.push_str(page["text"].as_str().unwrap());
            if page["eof"] == true {
                break;
            }
            args["after"] = page["nextCursor"].clone();
        }
        assert_eq!(serde_json::from_str::<Value>(&collected).unwrap(), raw);
        assert!(cell.state.lock().await.active.is_none());
        let path = engine
            .store
            .blob_path(snapshot.uri.strip_prefix("areal://blob/").unwrap())
            .unwrap();
        std::fs::write(path, b"corrupt").unwrap();
        assert!(
            engine
                .read_tool_result(&cell, &json!({"resultId":"saved-call"}))
                .await
                .is_err()
        );
        engine.shutdown().await;
    }
}

// 必须先执行只读操作再比较；不省略 I/O、不复用旧版本、不折叠错误或进程输出。
fn repeated_observation(raw: &Value, previous: &str, reference: &Value) -> Value {
    let mut proposed = raw.clone();
    if let Some(object) = proposed.as_object_mut() {
        for field in [
            "lines",
            "source",
            "text",
            "declarations",
            "absentDeclarations",
            "executables",
            "discovery",
        ] {
            object.remove(field);
        }
    }
    proposed["unchangedObservation"] = json!({"previousResultId":previous,"basis":"fresh observation matched exactly; current versions and pagination retained"});
    proposed["rawResult"] = reference.clone();
    proposed
}

pub(super) fn observation_key(name: &str, raw: &Value) -> Option<String> {
    if raw.get("error").is_some() || raw.to_string().len() < 1024 {
        return None;
    }
    let canonical = crate::history::compact_file_text(&raw.to_string())
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| raw.clone());
    let raw = &canonical;
    let body = match name {
        "read_file"
            if raw["sha256"].is_string()
                && (raw["lines"].is_array() || raw["source"].is_string()) =>
        {
            json!({"path":raw["path"],"sha256":raw["sha256"],"offset":raw["offset"],"lines":raw["lines"],"source":raw["source"],"firstLine":raw["firstLine"],"lineCount":raw["lineCount"],"nextLine":raw["nextLine"],"nextColumn":raw["nextColumn"],"nextRead":raw["nextRead"],"eof":raw["eof"],"truncated":raw["truncated"]})
        }
        "environment_info" if raw["fingerprint"].is_string() => {
            json!({"fingerprint":raw["fingerprint"]})
        }
        _ => return None,
    };
    Some(format!("{name}:{:x}", Sha256::digest(body.to_string())))
}

#[cfg(test)]
mod observation_tests {
    use super::*;
    #[test]
    fn verification_projection_only_removes_exact_duplicate_facts() {
        let receipt = json!({"status":"complete","schema":"areal.verification.v1",
            "receiptPath":"receipt.json","logPath":"log","exitCode":7,"sourceUnchanged":true,
            "sourceBefore":"hash","sourceAfter":"hash","outputTail":"AssertionError: failed",
            "environment":{"commandDigest":"command"}});
        let notice = json!({"receiptPath":"receipt.json","logPath":"log","exitCode":7,"sourceUnchanged":true}).to_string();
        let original = json!({"state":"exited","stdout":notice,"stderr":"diagnostic","exitCode":7,"verification":receipt});
        let mut value = original.clone();
        verification_view(&mut value);
        assert_eq!(value["stdout"], "");
        assert_eq!(value["stderr"], "diagnostic");
        assert_eq!(value["exitCode"], 7);
        assert_eq!(
            value["verification"]["outputTail"],
            "AssertionError: failed"
        );
        assert_eq!(
            value["verification"]["environment"],
            original["verification"]["environment"]
        );
        assert!(value["verification"].get("sourceAfter").is_none());
        for status in ["pending", "unavailable"] {
            let mut value = original.clone();
            value["verification"]["status"] = json!(status);
            let before = value.clone();
            verification_view(&mut value);
            assert_eq!(value, before);
        }
        let mut value = original.clone();
        value["stdout"] = json!("unexpected output\n");
        value["verification"]["sourceAfter"] = json!("changed");
        verification_view(&mut value);
        assert_eq!(value["stdout"], "unexpected output\n");
        assert_eq!(value["verification"]["sourceAfter"], "changed");
    }

    #[test]
    fn repeated_observation_key_is_content_and_range_bound_but_preserves_new_versions() {
        let mut value = json!({"path":"workspace://repo/a", "sha256":"a", "fileVersion":"v1", "offset":1,"nextLine":2,"eof":true,"lines":[{"number":1,"text":"x".repeat(1600)}]});
        let key = observation_key("read_file", &value).unwrap();
        value["fileVersion"] = json!("v2");
        assert_eq!(observation_key("read_file", &value).unwrap(), key);
        for (field, next) in [
            ("sha256", json!("b")),
            ("offset", json!(2)),
            ("path", json!("workspace://repo/b")),
        ] {
            let mut changed = value.clone();
            changed[field] = next;
            assert_ne!(observation_key("read_file", &changed).unwrap(), key);
        }
        value["error"] = json!("permission denied");
        assert!(observation_key("read_file", &value).is_none());
        assert!(observation_key("run_command", &value).is_none());
    }
}

#[cfg(test)]
mod repeated_projection_tests {
    use super::*;
    struct PendingModel(Arc<tokio::sync::Notify>);
    #[async_trait::async_trait]
    impl Model for PendingModel {
        fn name(&self) -> &str {
            "pending-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            self.0.notify_one();
            Ok(Box::pin(futures_util::stream::pending()))
        }
    }
    #[tokio::test]
    async fn selected_program_observations_fold_only_after_complete_model_display() {
        let directory = tempfile::tempdir().unwrap();
        let mut extensions = ToolExtensions::default();
        extensions.policy.result_views.repeated_observations = true;
        let entered = Arc::new(tokio::sync::Notify::new());
        let engine = Engine::open_with_extensions(
            directory.path(),
            Arc::new(PendingModel(entered.clone())),
            Limits::default(),
            None,
            extensions,
        )
        .unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("observe")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let data = json!({"fingerprint":"env","declarations":[{"text":"source".repeat(600)}]});
        let key = observation_key("environment_info", &data).unwrap();
        let selected = json!({"type":"inputText","nativeObservationKey":key,"text":json!({"itemId":"child","data":data}).to_string()});
        let receipt =
            json!({"type":"inputText","text":"{\"children\":[],\"programCompleted\":true}"});
        let raw = json!({"contentItems":[receipt, selected]});
        let first = engine
            .prepare_program_result(&cell, "parent-1", &raw)
            .await
            .unwrap();
        assert!(!first.value.to_string().contains("nativeObservationKey"));
        assert!(!first.value.to_string().contains("unchangedObservation"));
        let second = engine
            .prepare_program_result(&cell, "parent-2", &raw)
            .await
            .unwrap();
        let view: Value =
            serde_json::from_str(second.value["contentItems"][1]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(
            view["data"]["unchangedObservation"]["previousResultId"],
            "parent-1"
        );
        assert_eq!(view["data"]["rawResult"]["resultId"], "parent-2");
        assert!(second.snapshot.is_some());
        assert_eq!(
            first.value["contentItems"][1]["text"],
            raw["contentItems"][1]["text"]
        );
        // 完整保存但未展示的选定观察不能让下轮正文被错误折叠。
        cell.state
            .lock()
            .await
            .active
            .as_mut()
            .unwrap()
            .observation_results
            .clear();
        let large = json!({"contentItems":[raw["contentItems"][0],{"type":"inputText","text":"x".repeat(MAX_RESULT + 1)},raw["contentItems"][1]]});
        let preview = engine
            .prepare_program_result(&cell, "truncated", &large)
            .await
            .unwrap();
        assert!(
            preview
                .value
                .to_string()
                .contains("selectedOutputTruncated")
        );
        assert!(
            cell.state
                .lock()
                .await
                .active
                .as_ref()
                .unwrap()
                .observation_results
                .is_empty()
        );
        let after = engine
            .prepare_program_result(&cell, "after-truncation", &raw)
            .await
            .unwrap();
        assert!(!after.value.to_string().contains("unchangedObservation"));
        engine.shutdown().await;
    }
    #[tokio::test]
    async fn repeated_read_retains_new_version_and_retrievable_full_observation() {
        let directory = tempfile::tempdir().unwrap();
        let mut extensions = ToolExtensions::default();
        extensions.policy.result_views.repeated_observations = true;
        let entered = Arc::new(tokio::sync::Notify::new());
        let engine = Engine::open_with_extensions(
            directory.path(),
            Arc::new(PendingModel(entered.clone())),
            Limits::default(),
            None,
            extensions,
        )
        .unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("observe")])
            .await
            .unwrap();
        // 先让模型进入等待，避免 fixture 改写历史触发并发请求组装的重启清空。
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut raw = json!({"path":"workspace://repo/a","sha256":"same","fileVersion":"first", "offset":1,"nextLine":51,"eof":true,"lines":(1..=50).map(|n|json!({"number":n,"text":"a sufficiently long line of unchanged source text\n"})).collect::<Vec<_>>()});
        let child: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"program-only","tool":"read_file","callId":"program-only","arguments":{},"status":"completed","success":true,"execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation","outcome":"succeeded","parentCallId":"parent"}})).unwrap();
        cell.state
            .lock()
            .await
            .thread
            .turns
            .last_mut()
            .unwrap()
            .items
            .push(child);
        for _ in 0..2 {
            let child = engine
                .prepare_tool_result(&cell, "program-only", "read_file", &raw, None)
                .await
                .unwrap();
            assert!(child.value.get("unchangedObservation").is_none());
        }
        let first = engine
            .prepare_tool_result(&cell, "first", "read_file", &raw, None)
            .await
            .unwrap();
        assert!(first.value.get("unchangedObservation").is_none());
        // 同一调用会先提交事实再处理后置 hook；投影重入不能把首个结果折叠成自己。
        let first_again = engine
            .prepare_tool_result(&cell, "first", "read_file", &raw, None)
            .await
            .unwrap();
        assert_eq!(first_again.value, first.value);
        raw["fileVersion"] = json!("fresh-version");
        let second = engine
            .prepare_tool_result(&cell, "second", "read_file", &raw, None)
            .await
            .unwrap();
        assert_eq!(second.value["fileVersion"], "fresh-version");
        assert_eq!(second.value["nextLine"], 51);
        assert_eq!(
            second.value["unchangedObservation"]["previousResultId"],
            "first"
        );
        assert!(second.value.to_string().len() < first.value.to_string().len());
        let item: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"second","tool":"read_file","callId":"second","arguments":{},"status":"completed","success":true,"contentItems":[{"type":"inputText","text":second.value.to_string()}],"execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation","outcome":"succeeded","resultSnapshot":second.snapshot}})).unwrap();
        cell.state
            .lock()
            .await
            .thread
            .turns
            .last_mut()
            .unwrap()
            .items
            .push(item);
        let page = engine
            .read_tool_result(&cell, &json!({"resultId":"second"}))
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(page["text"].as_str().unwrap()).unwrap(),
            raw
        );
        raw["sha256"] = json!("changed");
        assert!(
            engine
                .prepare_tool_result(&cell, "third", "read_file", &raw, None)
                .await
                .unwrap()
                .value
                .get("unchangedObservation")
                .is_none()
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn tool_program_selected_settled_command_compacts_boilerplate_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let entered = Arc::new(tokio::sync::Notify::new());
        let engine = Engine::open(
            dir.path(),
            Arc::new(PendingModel(entered.clone())),
            Limits::default(),
        )
        .unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("observe")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let settled_data = json!({
            "processId": "p-settled",
            "state": "exited",
            "returnReason": "completed",
            "exitCode": 0,
            "signal": null,
            "sandboxDenied": false,
            "stopReason": null,
            "stdout": "all passed\n",
            "stderr": "",
            "stdoutBytes": 11,
            "stderrBytes": 0,
            "outputPageBytes": 8192,
            "nextCursor": "c1",
            "outputClosed": true,
            "gap": false,
            "truncated": false,
            "commandStatus": "succeeded",
            "cleanupConfirmed": true,
            "processComplete": true,
            "outputReadComplete": true,
            "collectedFromCursor": null,
            "collectionLimitBytes": 1048576,
            "collectionPages": 1,
            "evidenceStatus": "collected",
            "outputIntegrity": "retained",
            "nextAction": "Retained output has been read to its end.",
            "requestedOutputView": "auto",
            "effectiveTimeoutMs": 600000,
            "stdinMode": "closed"
        });
        let raw = json!({
            "completed": true,
            "children": [{"itemId": "child-1", "tool": "run_command", "status": "completed", "success": true}],
            "contentItems": [{
                "type": "inputText",
                "nativeTool": "run_command",
                "text": json!({"itemId": "child-1", "data": settled_data}).to_string()
            }]
        });
        let prepared = engine
            .prepare_program_result(&cell, "prog-1", &raw)
            .await
            .unwrap();
        let selected: Value =
            serde_json::from_str(prepared.value["contentItems"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(selected["data"]["stdout"], "all passed\n");
        assert_eq!(selected["data"]["exitCode"], 0);
        assert!(selected["data"].get("collectionLimitBytes").is_none());
        assert!(selected["data"].get("nextAction").is_none());
        assert!(selected["data"].get("effectiveTimeoutMs").is_none());
        assert!(selected["data"].get("stdoutBytes").is_none());
        let item: Item = serde_json::from_value(json!({
            "type": "dynamicToolCall",
            "id": "prog-1",
            "tool": "tool_program",
            "callId": "prog-1",
            "arguments": {},
            "status": "completed",
            "success": true,
            "contentItems": [{"type": "inputText", "text": prepared.value.to_string()}],
            "execution": {
                "runtimeEpoch": "epoch",
                "scopeId": "scope",
                "operationId": "operation",
                "outcome": "succeeded",
                "resultSnapshot": prepared.snapshot
            }
        }))
        .unwrap();
        cell.state
            .lock()
            .await
            .thread
            .turns
            .last_mut()
            .unwrap()
            .items
            .push(item);
        let page = engine
            .read_tool_result(&cell, &json!({"resultId": "prog-1"}))
            .await
            .unwrap();
        let saved: Value = serde_json::from_str(page["text"].as_str().unwrap()).unwrap();
        let saved_selected: Value =
            serde_json::from_str(saved["contentItems"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(saved_selected["data"]["collectionLimitBytes"], 1048576);
        engine.shutdown().await;
    }
}
