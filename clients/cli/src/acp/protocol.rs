//! ACP v1 协议映射纯逻辑：握手能力、配置选项、工具/Diff/计划/用量投影与结构化错误分类。
use crate::models::ALL_REASONING_EFFORTS;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

pub const ACP_PROTOCOL_VERSION: u64 = 1;

pub const ERR_PARSE: i64 = -32700;
pub const ERR_INVALID_REQUEST: i64 = -32600;
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL: i64 = -32603;
pub const ERR_AUTH_REQUIRED: i64 = -32000;
pub const ERR_SESSION_ERROR: i64 = -32002;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelChoice {
    pub id: String,
    pub provider_id: Option<String>,
    pub model_id: String,
    pub name: String,
    pub is_default: bool,
    pub available: bool,
    pub reasoning_efforts: Vec<String>,
}

impl ModelChoice {
    pub fn core_model_ref(&self) -> Option<Value> {
        self.provider_id
            .as_ref()
            .filter(|provider| !provider.is_empty())
            .map(|provider| json!({"providerId": provider, "modelId": self.model_id}))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnResolution {
    StopReason(&'static str),
    RpcError {
        code: i64,
        message: String,
        data: Option<Value>,
    },
}

pub fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

pub fn jsonrpc_error(
    id: Value,
    code: i64,
    message: impl Into<String>,
    data: Option<Value>,
) -> Value {
    let mut error = json!({
        "code": code,
        "message": message.into(),
    });
    if let Some(data) = data {
        error["data"] = data;
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": error,
    })
}

pub fn jsonrpc_notification(method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    })
}

pub fn jsonrpc_request(id: Value, method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
}

pub fn initialize_result() -> Value {
    json!({
        "protocolVersion": ACP_PROTOCOL_VERSION,
        "agentInfo": {
            "name": "areal",
            "title": "AReaL Harness",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "agentCapabilities": {
            "loadSession": false,
            "sessionCapabilities": {
                "resume": {},
                "fork": {},
                "close": {},
                "delete": {},
            },
            "promptCapabilities": {
                "image": true,
                "embeddedContext": true,
            },
            "mcpCapabilities": {
                "http": true,
                "sse": false,
            },
        },
    })
}

pub fn available_commands_update(session_id: &str) -> Value {
    session_update(
        session_id,
        json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [
                {
                    "name": "compact",
                    "description": "Compact conversation context to free token budget",
                }
            ],
        }),
    )
}

pub fn session_update(session_id: &str, update: Value) -> Value {
    jsonrpc_notification(
        "session/update",
        json!({
            "sessionId": session_id,
            "update": update,
        }),
    )
}

pub fn parse_model_catalog(catalog: &Value) -> Vec<ModelChoice> {
    let Some(entries) = catalog["data"].as_array() else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    // 优先采用带 providerId 的正式目录项，避免旧默认别名与具体供应商重复。
    let has_provider_entries = entries.iter().any(|entry| entry["providerId"].is_string());
    for entry in entries {
        let Some(model_id) = entry["modelId"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let provider_id = entry["providerId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        if provider_id.is_none() && has_provider_entries {
            continue;
        }
        let id = match &provider_id {
            Some(provider) => format!("{provider}:{model_id}"),
            None => format!("default:{model_id}"),
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let name = entry["displayName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(model_id)
            .to_owned();
        let is_default = entry["isDefault"] == true;
        let available = entry["available"] != false;
        let reasoning_efforts = parse_reasoning_efforts(entry);
        result.push(ModelChoice {
            id,
            provider_id,
            model_id: model_id.to_owned(),
            name,
            is_default,
            available,
            reasoning_efforts,
        });
    }
    result
}

fn parse_reasoning_efforts(entry: &Value) -> Vec<String> {
    if entry["capabilities"]["reasoning"] == false {
        return Vec::new();
    }
    if let Some(options) = entry["reasoningEffortOptions"].as_array()
        && !options.is_empty()
    {
        let mut efforts = vec!["default".to_owned()];
        for option in options.iter().filter_map(Value::as_str) {
            if ALL_REASONING_EFFORTS.contains(&option) && !efforts.iter().any(|e| e == option) {
                efforts.push(option.to_owned());
            }
        }
        return efforts;
    }
    ALL_REASONING_EFFORTS
        .iter()
        .map(|effort| (*effort).to_owned())
        .collect()
}

pub fn pick_default_model(
    models: &[ModelChoice],
    last_accepted: Option<&Value>,
    env_model: Option<&str>,
    env_provider: Option<&str>,
) -> Option<ModelChoice> {
    if let Some(requested) = env_model.map(str::trim).filter(|s| !s.is_empty())
        && let Some(found) = find_model(models, requested, env_provider)
    {
        return Some(found.clone());
    }
    if let Some(found) = models.iter().find(|m| m.is_default && m.available) {
        return Some(found.clone());
    }
    if let Some(last) = last_accepted
        && let Some(model_id) = last["modelId"].as_str()
    {
        let provider_id = last["providerId"].as_str();
        if let Some(found) = models.iter().find(|m| {
            m.available && m.model_id == model_id && m.provider_id.as_deref() == provider_id
        }) {
            return Some(found.clone());
        }
    }
    models
        .iter()
        .find(|m| m.available)
        .or_else(|| models.iter().find(|m| m.is_default))
        .or_else(|| models.first())
        .cloned()
}

pub fn find_model<'a>(
    models: &'a [ModelChoice],
    requested: &str,
    provider_hint: Option<&str>,
) -> Option<&'a ModelChoice> {
    if let Some(provider) = provider_hint
        && let Some(found) = models
            .iter()
            .find(|m| m.provider_id.as_deref() == Some(provider) && m.model_id == requested)
    {
        return Some(found);
    }
    models
        .iter()
        .find(|m| {
            m.id == requested
                || format!(
                    "{}/{}",
                    m.provider_id.as_deref().unwrap_or("default"),
                    m.model_id
                ) == requested
        })
        .or_else(|| models.iter().find(|m| m.model_id == requested))
}

pub fn build_config_options(
    models: &[ModelChoice],
    current_model: Option<&str>,
    current_effort: &str,
    current_mode: &str,
) -> Value {
    let model_options: Vec<Value> = models
        .iter()
        .map(|m| {
            let label = match &m.provider_id {
                Some(provider) if !provider.is_empty() && m.name == m.model_id => {
                    format!("{} ({provider})", m.name)
                }
                _ => m.name.clone(),
            };
            json!({
                "value": m.id,
                "name": label,
            })
        })
        .collect();
    let current_model_value = current_model
        .map(str::to_owned)
        .or_else(|| models.first().map(|m| m.id.clone()))
        .unwrap_or_default();

    let effort_values: Vec<&str> = current_model
        .and_then(|id| models.iter().find(|m| m.id == id))
        .filter(|m| !m.reasoning_efforts.is_empty())
        .map(|m| m.reasoning_efforts.iter().map(String::as_str).collect())
        .unwrap_or_else(|| ALL_REASONING_EFFORTS.to_vec());

    let effort_options: Vec<Value> = effort_values
        .iter()
        .map(|effort| {
            json!({
                "value": effort,
                "name": effort_display_name(effort),
            })
        })
        .collect();

    let mode_options = vec![
        json!({"value": "ask", "name": "Ask", "description": "Prompt before running tools"}),
        json!({"value": "auto", "name": "Auto", "description": "Auto-review tool permissions"}),
        json!({"value": "full-access", "name": "Full Access", "description": "Allow workspace tools without prompting"}),
        json!({"value": "plan", "name": "Plan", "description": "Read-only exploration and planning"}),
    ];

    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": current_model_value,
            "options": model_options,
        },
        {
            "id": "reasoning_effort",
            "name": "Reasoning effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": current_effort,
            "options": effort_options,
        },
        {
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "type": "select",
            "currentValue": current_mode,
            "options": mode_options,
        },
    ])
}

pub fn build_models_state(models: &[ModelChoice], current_model: Option<&str>) -> Value {
    let available_models: Vec<Value> = models
        .iter()
        .map(|m| {
            json!({
                "modelId": m.id,
                "name": m.name,
            })
        })
        .collect();
    json!({
        "currentModelId": current_model.unwrap_or(""),
        "availableModels": available_models,
    })
}

fn effort_display_name(effort: &str) -> &'static str {
    match effort {
        "default" => "Default",
        "none" => "None",
        "minimal" => "Minimal",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra High",
        "max" => "Max",
        _ => "Custom",
    }
}

pub fn is_valid_effort(value: &str) -> bool {
    ALL_REASONING_EFFORTS.contains(&value)
}

pub fn is_valid_mode(value: &str) -> bool {
    matches!(value, "ask" | "auto" | "full-access" | "plan")
}

pub fn is_compact_command(blocks: &[Value]) -> bool {
    if blocks.is_empty() {
        return false;
    }
    let mut combined = String::new();
    for block in blocks {
        if block["type"].as_str() != Some("text") {
            return false;
        }
        let Some(text) = block["text"].as_str() else {
            return false;
        };
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(text);
    }
    let trimmed = combined.trim();
    trimmed == "/compact" || trimmed.starts_with("/compact ")
}

pub fn convert_prompt_blocks(blocks: &[Value]) -> Result<Vec<Value>> {
    ensure!(!blocks.is_empty(), "prompt must contain at least one block");
    ensure!(blocks.len() <= 64, "prompt exceeds maximum block count");
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => {
                let text = block["text"].as_str().context("text block missing text")?;
                out.push(json!({"type": "text", "text": text}));
            }
            Some("image") => {
                let (mime, data) = if let (Some(mime), Some(data)) =
                    (block["mimeType"].as_str(), block["data"].as_str())
                {
                    (mime, data)
                } else if block["source"]["type"] == "base64" {
                    let mime = block["source"]["media_type"]
                        .as_str()
                        .context("image block missing media_type")?;
                    let data = block["source"]["data"]
                        .as_str()
                        .context("image block missing data")?;
                    (mime, data)
                } else {
                    bail!("image block requires mimeType and base64 data");
                };
                out.push(json!({
                    "type": "image",
                    "url": format!("data:{mime};base64,{data}"),
                }));
            }
            Some("resource_link") => {
                let uri = block["uri"].as_str().context("resource_link missing uri")?;
                let name = block["name"].as_str().unwrap_or(uri);
                let mut text = format!("Referenced resource: {name} ({uri})");
                if let Some(description) = block["description"].as_str().filter(|s| !s.is_empty()) {
                    text.push_str(&format!("\n{description}"));
                }
                out.push(json!({"type": "text", "text": text}));
            }
            Some("resource") => {
                let resource = &block["resource"];
                let uri = resource["uri"].as_str().unwrap_or("embedded");
                if let Some(text) = resource["text"].as_str() {
                    out.push(json!({
                        "type": "text",
                        "text": format!("<context uri=\"{uri}\">\n{text}\n</context>"),
                    }));
                } else {
                    out.push(json!({
                        "type": "text",
                        "text": format!("Embedded resource: {uri}"),
                    }));
                }
            }
            other => bail!("unsupported prompt block type: {other:?}"),
        }
    }
    Ok(out)
}

pub fn tool_kind(tool_name: &str) -> &'static str {
    let lower = tool_name.to_ascii_lowercase();
    match lower.as_str() {
        "run_command" | "verify_command" | "read_process" | "write_process" | "kill_process"
        | "start_process" | "bash" | "shell" => "execute",
        "fs_read" | "read_file" | "fs_stat" | "fs_list" | "read_tool_result" | "read_history" => {
            "read"
        }
        "fs_create" | "fs_write" | "fs_apply_patches" | "edit_files" | "write_file"
        | "edit_file" => "edit",
        "fs_delete" | "fs_remove" | "delete_file" => "delete",
        "fs_move" | "fs_rename" | "move_file" => "move",
        "grep" | "glob" | "search_files" | "rg" | "find_files" => "search",
        "plan_update" => "think",
        "web_fetch" | "web_search" | "fetch" | "browser_v1" => "fetch",
        _ if lower.contains("fetch") || lower.contains("web") || lower.contains("http") => "fetch",
        _ if lower.contains("search") || lower.contains("grep") || lower.contains("glob") => {
            "search"
        }
        _ => "other",
    }
}

pub fn tool_title(tool_name: &str, args: &Value) -> String {
    match tool_name {
        "run_command" | "verify_command" => {
            if let Some(cmd) = args["command"].as_str().filter(|s| !s.is_empty()) {
                return format!("Run `{}`", truncate_title(cmd, 80));
            }
            if let Some(argv) = args["argv"].as_array() {
                let joined = argv
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                if !joined.is_empty() {
                    return format!("Run `{}`", truncate_title(&joined, 80));
                }
            }
            "Run command".into()
        }
        "fs_read" | "read_file" => args["path"]
            .as_str()
            .map(|p| format!("Read {p}"))
            .unwrap_or_else(|| "Read file".into()),
        "fs_create" => args["path"]
            .as_str()
            .map(|p| format!("Create {p}"))
            .unwrap_or_else(|| "Create file".into()),
        "fs_apply_patches" | "fs_write" => args["path"]
            .as_str()
            .map(|p| format!("Edit {p}"))
            .unwrap_or_else(|| "Edit file".into()),
        "search_files" | "grep" | "glob" => args["pattern"]
            .as_str()
            .or_else(|| args["query"].as_str())
            .map(|q| format!("Search `{}`", truncate_title(q, 60)))
            .unwrap_or_else(|| "Search files".into()),
        other => other.to_owned(),
    }
}

fn truncate_title(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let mut chars = single_line.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else {
        prefix
    }
}

pub fn tool_locations(args: &Value) -> Vec<Value> {
    let mut locations = Vec::new();
    if let Some(path) = args["path"].as_str().filter(|s| !s.is_empty()) {
        let mut loc = json!({"path": path});
        if let Some(line) = args["line"].as_u64().or_else(|| args["startLine"].as_u64()) {
            loc["line"] = json!(line);
        }
        locations.push(loc);
    }
    if let Some(files) = args["files"]
        .as_array()
        .or_else(|| args["edits"].as_array())
    {
        for entry in files {
            if let Some(path) = entry["path"].as_str().filter(|s| !s.is_empty()) {
                locations.push(json!({"path": path}));
            }
        }
    }
    locations
}

pub fn tool_call_started_update(session_id: &str, item: &Value) -> Value {
    let tool = item["tool"].as_str().unwrap_or("tool");
    let call_id = item["callId"]
        .as_str()
        .or_else(|| item["id"].as_str())
        .unwrap_or("");
    let args = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let kind = tool_kind(tool);
    let title = tool_title(tool, &args);
    let locations = tool_locations(&args);
    let mut update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": call_id,
        "title": title,
        "kind": kind,
        "status": "in_progress",
        "rawInput": args,
    });
    if !locations.is_empty() {
        update["locations"] = json!(locations);
    }
    session_update(session_id, update)
}

pub fn tool_call_completed_update(session_id: &str, item: &Value) -> Value {
    let tool = item["tool"].as_str().unwrap_or("tool");
    let call_id = item["callId"]
        .as_str()
        .or_else(|| item["id"].as_str())
        .unwrap_or("");
    let args = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let kind = tool_kind(tool);
    let title = tool_title(tool, &args);
    let status = if item["success"] == true {
        "completed"
    } else {
        "failed"
    };
    let (raw_output, text_output) = extract_tool_output(tool, kind, item);
    let mut content = build_tool_diff_content(tool, &args);
    if content.is_empty()
        && let Some(text) = text_output
        && !text.is_empty()
    {
        content.push(json!({
            "type": "content",
            "content": {
                "type": "text",
                "text": text,
            }
        }));
    }
    let locations = tool_locations(&args);
    let mut update = json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": call_id,
        "title": title,
        "kind": kind,
        "status": status,
        "rawInput": args,
        "rawOutput": raw_output,
    });
    if !content.is_empty() {
        update["content"] = json!(content);
    }
    if !locations.is_empty() {
        update["locations"] = json!(locations);
    }
    session_update(session_id, update)
}

fn extract_tool_output(tool: &str, kind: &str, item: &Value) -> (Value, Option<String>) {
    let texts: Vec<&str> = item["contentItems"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            if entry["type"] == "inputText" {
                entry["text"].as_str()
            } else {
                None
            }
        })
        .collect();
    let joined = texts.join("\n");
    let parsed_json = texts
        .first()
        .and_then(|first| serde_json::from_str::<Value>(first).ok());

    if kind == "execute" || tool == "run_command" {
        if let Some(obj) = parsed_json.as_ref().and_then(Value::as_object) {
            let stdout = obj
                .get("stdout")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let stderr = obj
                .get("stderr")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let exit_code = obj
                .get("exitCode")
                .or_else(|| obj.get("exit_code"))
                .and_then(Value::as_i64)
                .unwrap_or(if item["success"] == true { 0 } else { 1 });
            let normalized = json!({
                "stdout": stdout,
                "stderr": stderr,
                "exitCode": exit_code,
            });
            let preview = if !stdout.is_empty() && !stderr.is_empty() {
                format!("{stdout}\n{stderr}")
            } else if !stdout.is_empty() {
                stdout
            } else if !stderr.is_empty() {
                stderr
            } else {
                joined.clone()
            };
            return (normalized, Some(preview));
        }
        let exit_code = if item["success"] == true { 0 } else { 1 };
        return (
            json!({
                "stdout": if item["success"] == true { joined.as_str() } else { "" },
                "stderr": if item["success"] == true { "" } else { joined.as_str() },
                "exitCode": exit_code,
            }),
            Some(joined),
        );
    }

    if let Some(parsed) = parsed_json {
        return (parsed, Some(joined));
    }
    (json!(joined), Some(joined))
}

fn build_tool_diff_content(tool: &str, args: &Value) -> Vec<Value> {
    let mut diffs = Vec::new();
    match tool {
        "fs_create" => {
            if let Some(path) = args["path"].as_str() {
                let new_text = args["text"]
                    .as_str()
                    .or_else(|| args["content"].as_str())
                    .unwrap_or("");
                diffs.push(json!({
                    "type": "diff",
                    "path": path,
                    "oldText": Value::Null,
                    "newText": new_text,
                }));
            }
        }
        "fs_write" => {
            if let Some(path) = args["path"].as_str() {
                let new_text = args["text"]
                    .as_str()
                    .or_else(|| args["content"].as_str())
                    .unwrap_or("");
                diffs.push(json!({
                    "type": "diff",
                    "path": path,
                    "oldText": "",
                    "newText": new_text,
                }));
            }
        }
        "fs_apply_patches" => {
            if let (Some(path), Some(patches)) = (args["path"].as_str(), args["patches"].as_array())
            {
                for patch in patches {
                    let old_text = patch["oldText"].as_str().unwrap_or("");
                    let new_text = patch["newText"].as_str().unwrap_or("");
                    diffs.push(json!({
                        "type": "diff",
                        "path": path,
                        "oldText": old_text,
                        "newText": new_text,
                    }));
                }
            }
        }
        "edit_files" => {
            if let Some(files) = args["files"]
                .as_array()
                .or_else(|| args["edits"].as_array())
            {
                for entry in files {
                    let Some(path) = entry["path"].as_str() else {
                        continue;
                    };
                    if let Some(patches) = entry["patches"].as_array() {
                        for patch in patches {
                            diffs.push(json!({
                                "type": "diff",
                                "path": path,
                                "oldText": patch["oldText"].as_str().unwrap_or(""),
                                "newText": patch["newText"].as_str().unwrap_or(""),
                            }));
                        }
                    } else if let Some(text) =
                        entry["text"].as_str().or_else(|| entry["content"].as_str())
                    {
                        let old_text = if entry["replace"] == true {
                            json!("")
                        } else {
                            Value::Null
                        };
                        diffs.push(json!({
                            "type": "diff",
                            "path": path,
                            "oldText": old_text,
                            "newText": text,
                        }));
                    }
                }
            }
        }
        _ => {}
    }
    diffs
}

pub fn plan_update(session_id: &str, plan: &Value) -> Value {
    let entries: Vec<Value> = plan["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|step| {
            let status = match step["status"].as_str().unwrap_or("pending") {
                "in_progress" | "inProgress" | "running" => "in_progress",
                "completed" | "done" => "completed",
                _ => "pending",
            };
            json!({
                "content": step["text"].as_str().unwrap_or(""),
                "priority": "medium",
                "status": status,
            })
        })
        .collect();
    session_update(
        session_id,
        json!({
            "sessionUpdate": "plan",
            "entries": entries,
        }),
    )
}

pub fn usage_update(session_id: &str, used: u64, size: u64) -> Value {
    session_update(
        session_id,
        json!({
            "sessionUpdate": "usage_update",
            "used": used,
            "size": size,
        }),
    )
}

pub fn compaction_update(session_id: &str, params: &Value) -> Value {
    let mut update = json!({
        "sessionUpdate": "compaction_update",
        "status": "completed",
    });
    if let Some(before) = params["beforeBytes"].as_u64() {
        update["beforeBytes"] = json!(before);
    }
    if let Some(after) = params["afterBytes"].as_u64() {
        update["afterBytes"] = json!(after);
    }
    if let Some(duration) = params["durationMs"].as_u64() {
        update["durationMs"] = json!(duration);
    }
    session_update(session_id, update)
}

pub fn permission_request_params(session_id: &str, interaction: &Value) -> Value {
    let tool = interaction["tool"].as_str().unwrap_or("tool");
    let args = interaction
        .get("effectiveArguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let kind = tool_kind(tool);
    let title = tool_title(tool, &args);
    let locations = tool_locations(&args);
    let mut tool_call = json!({
        "toolCallId": interaction["callId"].as_str().unwrap_or(""),
        "title": title,
        "kind": kind,
        "status": "pending",
        "rawInput": args,
    });
    if !locations.is_empty() {
        tool_call["locations"] = json!(locations);
    }
    json!({
        "sessionId": session_id,
        "toolCall": tool_call,
        "options": [
            {
                "optionId": "allow_once",
                "name": "Allow once",
                "kind": "allow_once",
            },
            {
                "optionId": "allow_always",
                "name": "Allow for session",
                "kind": "allow_always",
            },
            {
                "optionId": "reject_once",
                "name": "Reject",
                "kind": "reject_once",
            },
        ],
    })
}

pub fn elicitation_request_params(session_id: &str, interaction: &Value) -> Value {
    let questions = interaction["questions"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut properties = Map::new();
    let mut required = Vec::new();
    let mut first_title = None;
    for question in &questions {
        let Some(id) = question["id"].as_str() else {
            continue;
        };
        let title = question["title"].as_str().unwrap_or(id);
        if first_title.is_none() {
            first_title = Some(title.to_owned());
        }
        let mut field = json!({
            "type": "string",
            "title": title,
        });
        let options: Vec<String> = question["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let allow_free_text = question["allowFreeText"].as_bool().unwrap_or(true);
        if !options.is_empty() && !allow_free_text {
            field["enum"] = json!(options);
        } else if !options.is_empty() {
            field["description"] = json!(format!("Suggested options: {}", options.join(", ")));
        }
        properties.insert(id.to_owned(), field);
        required.push(json!(id));
    }
    let message = first_title.unwrap_or_else(|| "Additional input required".to_owned());
    json!({
        "sessionId": session_id,
        "mode": "form",
        "message": message,
        "requestedSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        },
    })
}

pub fn extract_elicitation_answers(result: &Value, questions: &[Value]) -> Option<Value> {
    if let Some(action) = result["action"].as_str()
        && action != "accept"
    {
        return None;
    }
    let content = result.get("content").and_then(Value::as_object)?;
    let mut answers = Map::new();
    for question in questions {
        let id = question["id"].as_str()?;
        let value = content.get(id)?;
        let text = match value {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            other => other.to_string(),
        };
        answers.insert(id.to_owned(), json!(text));
    }
    Some(Value::Object(answers))
}

pub fn classify_turn_completion(turn: &Value, cancel_requested: bool) -> TurnResolution {
    let status = turn["status"].as_str().unwrap_or("");
    if status == "completed" {
        return TurnResolution::StopReason("end_turn");
    }
    let error = &turn["error"];
    let outcome = &error["outcome"];
    let outcome_code = outcome["code"].as_str().unwrap_or("");
    let details = &outcome["details"];

    if cancel_requested || status == "interrupted" || outcome_code == "HARNESS_INTERRUPTED" {
        return TurnResolution::StopReason("cancelled");
    }
    if outcome_code == "AGENT_MAX_TURNS_EXCEEDED" {
        return TurnResolution::StopReason("max_turn_requests");
    }
    if outcome_code == "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED" {
        return TurnResolution::StopReason("max_tokens");
    }

    let message = error["message"]
        .as_str()
        .unwrap_or("Turn execution failed")
        .to_owned();
    let labels = extract_error_labels(details);
    let http_status = details["httpStatus"].as_u64();

    if labels
        .iter()
        .any(|l| matches!(l.as_str(), "content_policy_violation" | "content_filter"))
    {
        return TurnResolution::StopReason("refusal");
    }

    if is_auth_error(outcome_code, http_status, &labels, &message) {
        return TurnResolution::RpcError {
            code: ERR_AUTH_REQUIRED,
            message: "Authentication required".into(),
            data: Some(json!({
                "code": "authentication_required",
                "detail": message,
            })),
        };
    }

    // 先检查永久配额/账单拒绝（部分上游会返回 HTTP 429 + insufficient_quota），避免误判为可重试限流。
    if is_permanent_quota_error(outcome_code, &labels, &message) {
        return TurnResolution::RpcError {
            code: ERR_INTERNAL,
            message,
            data: Some(json!({
                "code": "insufficient_quota",
                "permanent": true,
            })),
        };
    }

    if is_rate_limit_error(http_status, &labels, &message) {
        let mut data = json!({
            "code": "rate_limit_exceeded",
            "permanent": false,
        });
        if let Some(retry_after_ms) = extract_retry_after_ms(details) {
            data["retryAfterMs"] = json!(retry_after_ms);
        }
        return TurnResolution::RpcError {
            code: ERR_INTERNAL,
            message,
            data: Some(data),
        };
    }

    let fallback_code = if outcome_code.is_empty() {
        "execution_error"
    } else {
        outcome_code
    };
    TurnResolution::RpcError {
        code: ERR_INTERNAL,
        message,
        data: Some(json!({
            "code": fallback_code,
            "permanent": false,
        })),
    }
}

pub fn classify_core_error(error_text: &str) -> (i64, String, Option<Value>) {
    let lower = error_text.to_ascii_lowercase();
    if is_auth_error("", None, &[], error_text)
        || lower.contains("default api model unavailable")
        || lower.contains("no configured model")
        || lower.contains("no available model")
        || lower.contains("model is not configured")
    {
        return (
            ERR_AUTH_REQUIRED,
            "Authentication required".into(),
            Some(json!({
                "code": "authentication_required",
                "detail": error_text,
            })),
        );
    }
    if is_permanent_quota_error("", &[], error_text) {
        return (
            ERR_INTERNAL,
            error_text.to_owned(),
            Some(json!({
                "code": "insufficient_quota",
                "permanent": true,
            })),
        );
    }
    if is_rate_limit_error(None, &[], error_text) {
        return (
            ERR_INTERNAL,
            error_text.to_owned(),
            Some(json!({
                "code": "rate_limit_exceeded",
                "permanent": false,
            })),
        );
    }
    (ERR_INTERNAL, error_text.to_owned(), None)
}

fn extract_error_labels(details: &Value) -> Vec<String> {
    ["code", "errorType", "reason"]
        .into_iter()
        .filter_map(|field| details.get(field).and_then(Value::as_str))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

fn is_auth_error(
    outcome_code: &str,
    http_status: Option<u64>,
    labels: &[String],
    message: &str,
) -> bool {
    if outcome_code == "MODEL_CREDENTIAL_UNAVAILABLE" {
        return true;
    }
    if matches!(http_status, Some(401 | 403)) {
        return true;
    }
    if labels.iter().any(|l| {
        matches!(
            l.as_str(),
            "authentication_error"
                | "invalid_api_key"
                | "unauthorized"
                | "unauthenticated"
                | "forbidden"
                | "permission_error"
                | "permission_denied"
                | "access_denied"
        )
    }) {
        return true;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("model_credential_unavailable")
        || lower.contains("authentication_error")
        || lower.contains("invalid_api_key")
        || lower.contains("http 401")
        || lower.contains("http 403")
        || lower.contains("status 401")
        || lower.contains("status 403")
        || lower.contains("missing api key")
        || lower.contains("credential unavailable")
}

fn is_permanent_quota_error(outcome_code: &str, labels: &[String], message: &str) -> bool {
    if outcome_code == "MODEL_SHARED_BUDGET_EXHAUSTED" {
        return true;
    }
    if labels.iter().any(|l| {
        matches!(
            l.as_str(),
            "insufficient_quota"
                | "billing_hard_limit_reached"
                | "quota_exceeded"
                | "budget_exhausted"
                | "billing_not_active"
        )
    }) {
        return true;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("insufficient_quota")
        || lower.contains("billing_hard_limit_reached")
        || lower.contains("billing_not_active")
}

fn is_rate_limit_error(http_status: Option<u64>, labels: &[String], message: &str) -> bool {
    if http_status == Some(429) {
        return true;
    }
    if labels.iter().any(|l| {
        matches!(
            l.as_str(),
            "rate_limit_exceeded"
                | "rate_limit_error"
                | "rate_limited"
                | "rate_limit"
                | "too_many_requests"
                | "tpm_limit_exceeded"
                | "rpm_limit_exceeded"
                | "concurrency_limit_exceeded"
        )
    }) {
        return true;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("rate_limit_exceeded")
        || lower.contains("too_many_requests")
        || lower.contains("rate_limited")
        || lower.contains("rate limited")
        || lower.contains("http 429")
        || lower.contains("status 429")
}

fn extract_retry_after_ms(details: &Value) -> Option<u64> {
    details
        .get("retryAfterMs")
        .or_else(|| details.get("retry_after_ms"))
        .and_then(Value::as_u64)
        .or_else(|| {
            details
                .get("retryAfter")
                .or_else(|| details.get("retry_after"))
                .and_then(Value::as_u64)
                .map(|secs| secs.saturating_mul(1000))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_picks_default_then_last_accepted_then_first_available_model() {
        let catalog = json!({
            "data": [
                {"providerId": "p1", "modelId": "m1", "displayName": "M1", "isDefault": false, "available": true},
                {"providerId": "p2", "modelId": "m2", "displayName": "M2", "isDefault": true, "available": true},
            ],
            "lastAcceptedModel": {"providerId": "p1", "modelId": "m1"}
        });
        let models = parse_model_catalog(&catalog);
        assert_eq!(models.len(), 2);
        let picked =
            pick_default_model(&models, Some(&catalog["lastAcceptedModel"]), None, None).unwrap();
        assert_eq!(picked.id, "p2:m2");

        // 无显式默认时按 lastAcceptedModel，再回落到第一个可用模型。
        let no_default = json!({
            "data": [
                {"providerId": "p1", "modelId": "m1", "isDefault": false, "available": true},
                {"providerId": "p2", "modelId": "m2", "isDefault": false, "available": true},
            ]
        });
        let models = parse_model_catalog(&no_default);
        let picked = pick_default_model(
            &models,
            Some(&json!({"providerId": "p2", "modelId": "m2"})),
            None,
            None,
        )
        .unwrap();
        assert_eq!(picked.id, "p2:m2");
        let picked = pick_default_model(&models, None, None, None).unwrap();
        assert_eq!(picked.id, "p1:m1");
    }

    #[test]
    fn normalizes_tool_kinds_execute_output_and_diffs() {
        assert_eq!(tool_kind("run_command"), "execute");
        assert_eq!(tool_kind("fs_read"), "read");
        assert_eq!(tool_kind("fs_create"), "edit");
        assert_eq!(tool_kind("fs_apply_patches"), "edit");
        assert_eq!(tool_kind("grep"), "search");
        assert_eq!(tool_kind("glob"), "search");
        assert_eq!(tool_kind("web_fetch"), "fetch");
        assert_eq!(tool_kind("unknown_custom"), "other");

        let cmd_item = json!({
            "type": "dynamicToolCall",
            "callId": "call-1",
            "tool": "run_command",
            "arguments": {"command": "echo hi"},
            "success": true,
            "contentItems": [{"type": "inputText", "text": "{\"stdout\":\"hi\\n\",\"stderr\":\"\",\"exitCode\":0}"}]
        });
        let update = tool_call_completed_update("sess-1", &cmd_item);
        assert_eq!(update["params"]["update"]["kind"], "execute");
        assert_eq!(update["params"]["update"]["status"], "completed");
        assert_eq!(update["params"]["update"]["rawOutput"]["exitCode"], 0);
        assert_eq!(update["params"]["update"]["rawOutput"]["stdout"], "hi\n");

        let create_item = json!({
            "type": "dynamicToolCall",
            "callId": "call-2",
            "tool": "fs_create",
            "arguments": {"path": "hello.txt", "text": "hello world\n"},
            "success": true,
            "contentItems": [{"type": "inputText", "text": "{\"created\":true}"}]
        });
        let create_update = tool_call_completed_update("sess-1", &create_item);
        assert_eq!(
            create_update["params"]["update"]["content"][0]["type"],
            "diff"
        );
        assert!(create_update["params"]["update"]["content"][0]["oldText"].is_null());
        assert_eq!(
            create_update["params"]["update"]["content"][0]["newText"],
            "hello world\n"
        );

        let patch_item = json!({
            "type": "dynamicToolCall",
            "callId": "call-3",
            "tool": "fs_apply_patches",
            "arguments": {
                "path": "hello.txt",
                "patches": [{"oldText": "world", "newText": "acp"}]
            },
            "success": true,
            "contentItems": [{"type": "inputText", "text": "{\"applied\":1}"}]
        });
        let patch_update = tool_call_completed_update("sess-1", &patch_item);
        assert_eq!(
            patch_update["params"]["update"]["content"][0]["type"],
            "diff"
        );
        assert_eq!(
            patch_update["params"]["update"]["content"][0]["oldText"],
            "world"
        );
        assert_eq!(
            patch_update["params"]["update"]["content"][0]["newText"],
            "acp"
        );
    }

    #[test]
    fn classifies_auth_rate_limit_quota_and_stop_reasons() {
        let auth = classify_turn_completion(
            &json!({
                "status": "failed",
                "error": {
                    "message": "MODEL_CREDENTIAL_UNAVAILABLE: missing key",
                    "outcome": {"code": "MODEL_CREDENTIAL_UNAVAILABLE", "details": {}}
                }
            }),
            false,
        );
        assert_eq!(
            auth,
            TurnResolution::RpcError {
                code: ERR_AUTH_REQUIRED,
                message: "Authentication required".into(),
                data: Some(json!({
                    "code": "authentication_required",
                    "detail": "MODEL_CREDENTIAL_UNAVAILABLE: missing key"
                })),
            }
        );

        let rate_limit = classify_turn_completion(
            &json!({
                "status": "failed",
                "error": {
                    "message": "Rate limited by provider",
                    "outcome": {
                        "code": "LLM_RESPONSE_FAILED",
                        "details": {"reason": "rate_limited", "httpStatus": 429, "retryAfterMs": 1500}
                    }
                }
            }),
            false,
        );
        assert_eq!(
            rate_limit,
            TurnResolution::RpcError {
                code: ERR_INTERNAL,
                message: "Rate limited by provider".into(),
                data: Some(json!({
                    "code": "rate_limit_exceeded",
                    "permanent": false,
                    "retryAfterMs": 1500,
                })),
            }
        );

        let quota = classify_turn_completion(
            &json!({
                "status": "failed",
                "error": {
                    "message": "You exceeded your current quota",
                    "outcome": {
                        "code": "LLM_RESPONSE_FAILED",
                        "details": {"code": "insufficient_quota", "httpStatus": 429}
                    }
                }
            }),
            false,
        );
        assert_eq!(
            quota,
            TurnResolution::RpcError {
                code: ERR_INTERNAL,
                message: "You exceeded your current quota".into(),
                data: Some(json!({
                    "code": "insufficient_quota",
                    "permanent": true,
                })),
            }
        );

        assert_eq!(
            classify_turn_completion(
                &json!({
                    "status": "failed",
                    "error": {"message": "max turns", "outcome": {"code": "AGENT_MAX_TURNS_EXCEEDED"}}
                }),
                false,
            ),
            TurnResolution::StopReason("max_turn_requests")
        );
        assert_eq!(
            classify_turn_completion(
                &json!({
                    "status": "failed",
                    "error": {"message": "max tokens", "outcome": {"code": "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED"}}
                }),
                false,
            ),
            TurnResolution::StopReason("max_tokens")
        );
    }

    #[test]
    fn converts_prompt_blocks_and_detects_compact_command() {
        assert!(is_compact_command(&[
            json!({"type": "text", "text": "  /compact  "})
        ]));
        assert!(!is_compact_command(&[
            json!({"type": "text", "text": "/compactly"})
        ]));

        let blocks = convert_prompt_blocks(&[
            json!({"type": "text", "text": "hello"}),
            json!({"type": "image", "mimeType": "image/png", "data": "AAAA"}),
            json!({"type": "resource_link", "uri": "file:///a.rs", "name": "a.rs"}),
            json!({"type": "resource", "resource": {"uri": "file:///b.rs", "text": "fn main() {}"}}),
        ])
        .unwrap();
        assert_eq!(blocks.len(), 4);
        assert_eq!(blocks[1]["url"], "data:image/png;base64,AAAA");
        assert!(blocks[2]["text"].as_str().unwrap().contains("a.rs"));
        assert!(blocks[3]["text"].as_str().unwrap().contains("fn main()"));
    }
}
