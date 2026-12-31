use super::*;
use crate::rpc::Rpc;
use anyhow::{Context, bail};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{BufRead, IsTerminal, Read, Write},
    time::Duration,
};
use tokio::sync::mpsc;
#[cfg(test)]
#[path = "run_tests.rs"]
mod tests;

mod recovery;

pub fn emit(value: &Value) -> Result<()> {
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, value)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

pub fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

pub fn format_utc_iso_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn stamp_event_at(mut value: Value, ms: i64) -> Value {
    if let Some(map) = value.as_object_mut() {
        map.entry("timestamp_ms").or_insert_with(|| json!(ms));
        map.entry("timestamp")
            .or_insert_with(|| json!(format_utc_iso_ms(ms)));
    }
    value
}

pub fn emit_event(value: Value) -> Result<()> {
    emit(&stamp_event_at(value, now_unix_ms()))
}

fn emit_event_at(value: Value, ms: Option<i64>) -> Result<()> {
    emit(&stamp_event_at(value, ms.unwrap_or_else(now_unix_ms)))
}
fn terminal_subtype(success: bool, error: &Value) -> &'static str {
    if success {
        return "success";
    }
    if error["outcome"]["code"] == "AGENT_MAX_TURNS_EXCEEDED" {
        "error_max_turns"
    } else {
        "error_during_execution"
    }
}

fn canonical_hyphenated_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

fn prompt_has_session_reference(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut offset = 0;
    while offset + 2 < bytes.len() {
        if bytes[offset] == b'\\' {
            offset += 2;
            continue;
        }
        if !bytes[offset..].starts_with(b"[#") || offset > 0 && bytes[offset - 1] == b'!' {
            offset += 1;
            continue;
        }
        let start = offset;
        offset += 2;
        while offset < bytes.len() {
            match bytes[offset] {
                b'\\' => offset += 2,
                b'[' | b'\n' | b'\r' | b']' => break,
                _ => offset += 1,
            }
        }
        if offset > start + 2 && offset < bytes.len() && bytes[offset..].starts_with(b"](#sess_") {
            let id_start = offset + 8;
            let id_end = id_start + 36;
            if bytes.get(id_end) == Some(&b')')
                && text
                    .get(id_start..id_end)
                    .is_some_and(canonical_hyphenated_uuid)
            {
                return true;
            }
        }
        offset = offset.max(start + 1);
    }
    false
}

fn extract_tool_names(list: &Value) -> Result<Vec<String>> {
    list.as_array()
        .context("missing tools")?
        .iter()
        .map(|tool| {
            tool["function"]["name"]
                .as_str()
                .map(str::to_owned)
                .context("invalid inspected tool name")
        })
        .collect()
}

fn inspection_tool_names(inspection: &Value) -> Result<Vec<String>> {
    extract_tool_names(&inspection["tools"])
}

fn init_visible_tool_names(
    inspection: &Value,
    interactive_stream: bool,
    prompt: Option<&str>,
) -> Result<Vec<String>> {
    let source = if !interactive_stream && inspection.get("headlessTools").is_some() {
        &inspection["headlessTools"]
    } else {
        &inspection["tools"]
    };
    let mut visible = extract_tool_names(source)?;
    if !interactive_stream
        && prompt.is_some_and(prompt_has_session_reference)
        && inspection["authorizedToolNames"]
            .as_array()
            .is_some_and(|names| {
                names
                    .iter()
                    .any(|n| n.as_str() == Some("read_conversation_context"))
            })
        && !visible.iter().any(|n| n == "read_conversation_context")
    {
        visible.push("read_conversation_context".into());
    }
    visible.sort();
    visible.dedup();
    Ok(visible)
}

fn names(values: &[String]) -> Vec<String> {
    values
        .iter()
        .flat_map(|s| s.split([',', ' ']))
        .filter(|s| !s.is_empty())
        .map(|s| {
            match s {
                "AskUserQuestion" => "ask_user_question",
                "Bash" => "run_command",
                "Read" => "fs_read",
                "Write" => "fs_create",
                "Edit" => "fs_apply_patches",
                "TodoWrite" => "plan_update",
                "Task" => "agent_spawn",
                _ => s,
            }
            .into()
        })
        .collect()
}
fn stdin(args: &Cli) -> mpsc::Receiver<Result<Value>> {
    let (tx, rx) = mpsc::channel(32);
    let format = args.input_format.clone();
    let prompt = args.prompt.clone();
    let terminal = std::io::stdin().is_terminal();
    std::thread::spawn(move || {
        let input = std::io::stdin();
        let mut input = input.lock();
        if format == "text" {
            let mut text = prompt.unwrap_or_default();
            if !terminal {
                let mut buffer = String::new();
                let result = (&mut input)
                    .take(1024 * 1024 + 1)
                    .read_to_string(&mut buffer);
                if let Err(e) = result {
                    let _ = tx.blocking_send(Err(e.into()));
                    return;
                }
                if buffer.len() > 1024 * 1024 {
                    let _ = tx.blocking_send(Err(anyhow::anyhow!("stdin exceeds 1 MiB")));
                    return;
                }
                if !text.is_empty() && !buffer.is_empty() {
                    text.push('\n');
                }
                text.push_str(&buffer);
            }
            let _=tx.blocking_send(Ok(json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":text}]}})));
            return;
        }
        if let Some(prompt) = prompt
            && tx.blocking_send(Ok(json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":prompt}]}}))).is_err(){return;}
        loop {
            let mut line = Vec::new();
            match (&mut input)
                .take(1024 * 1024 + 1)
                .read_until(b'\n', &mut line)
            {
                Ok(0) => break,
                Ok(_) => {
                    if line.len() > 1024 * 1024 {
                        let _ = tx.blocking_send(Err(anyhow::anyhow!("JSONL frame exceeds 1 MiB")));
                        break;
                    }
                    if tx
                        .blocking_send(serde_json::from_slice(&line).map_err(Into::into))
                        .is_err()
                    {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.blocking_send(Err(e.into()));
                    break;
                }
            }
        }
    });
    rx
}
fn input(value: &Value, session: &str) -> Result<Value> {
    ensure!(
        value["type"] == "user" && value["message"]["role"] == "user",
        "expected user message"
    );
    if let Some(id) = value.get("session_id").and_then(Value::as_str) {
        ensure!(
            id.is_empty() || id == session,
            "message session_id mismatch"
        );
    }
    ensure!(
        value.get("parent_tool_use_id").is_none_or(Value::is_null),
        "child tool input is not a user request"
    );
    let content = &value["message"]["content"];
    let blocks = if let Some(text) = content.as_str() {
        vec![json!({"type":"text","text":text})]
    } else {
        content
            .as_array()
            .context("message.content must be text or an array")?
            .clone()
    };
    ensure!(
        !blocks.is_empty() && blocks.len() <= 32,
        "invalid user message size"
    );
    Ok(Value::Array(
        blocks
            .into_iter()
            .map(|b| match b["type"].as_str() {
                Some("text") => {
                    ensure!(b["text"].is_string(), "invalid text block");
                    Ok(json!({"type":"text","text":b["text"]}))
                }
                Some("image") => {
                    let s = &b["source"];
                    ensure!(
                        s["type"] == "base64",
                        "only inline base64 image input supported"
                    );
                    let mime = s["media_type"].as_str().context("image MIME required")?;
                    let bytes = s["data"].as_str().context("image data required")?;
                    Ok(json!({"type":"image","url":format!("data:{mime};base64,{bytes}")}))
                }
                _ => bail!("unsupported user content block"),
            })
            .collect::<Result<Vec<_>>>()?,
    ))
}
pub async fn execute(args: &Cli) -> Result<i32> {
    ensure!(
        !args.include_native_events || args.output_format == "stream-json",
        "--include-native-events requires --output-format stream-json"
    );
    ensure!(
        args.resume.is_none() || args.agent.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    ensure!(
        !args.include_partial_messages || args.output_format == "stream-json",
        "partial messages require stream-json output"
    );
    ensure!(
        args.max_turns.is_none_or(|n| n > 0 && n <= 1024),
        "max-turns must be 1..1024"
    );
    if let Some(effort) = &args.effort {
        ensure!(
            [
                "default", "none", "minimal", "low", "medium", "high", "xhigh", "max"
            ]
            .contains(&effort.as_str()),
            "unsupported effort"
        );
    }
    if !args.ephemeral {
        return execute_on(args, None).await;
    }
    // A run must never register a temporary project in the user's Host.
    let root = tempfile::Builder::new().prefix("areal-exec-").tempdir()?;
    let host = areal_host::Client::connect_or_start_at(root.path().canonicalize()?).await?;
    let result = execute_on(args, Some(&host)).await;
    if let Err(error) = stop_temporary_host(&host).await {
        let path = root.keep();
        return Err(error.context(format!(
            "Temporary Host shutdown unconfirmed at {}",
            path.display()
        )));
    }
    root.close()?;
    result
}

async fn stop_temporary_host(host: &areal_host::Client) -> Result<()> {
    let identity = host.identity();
    let request = key();
    let receipt = host
        .stop(
            &request,
            &identity.generation,
            areal_host::StopStrategy::Cancel,
        )
        .await?;
    ensure!(
        areal_host::completed_stop(&receipt),
        "temporary Host stop incomplete"
    );
    areal_host::wait_released_for_stop(
        host.home(),
        identity.generation.parse()?,
        &identity.host_id,
        Some(&request),
    )
    .await
}

async fn execute_on(args: &Cli, private: Option<&areal_host::Client>) -> Result<i32> {
    let local = local::Local::start(args, private).await?;
    let (code, results) = execute_connected(args, &local).await?;
    for value in results {
        output_result(args, &value)?;
    }
    Ok(code)
}
fn output_result(args: &Cli, result: &Value) -> Result<()> {
    if args.output_format == "text" {
        let mut out = std::io::stdout().lock();
        if let Some(text) = result["result"].as_str() {
            writeln!(out, "{text}")?;
        } else if let Some(errors) = result["errors"].as_array() {
            for error in errors.iter().filter_map(Value::as_str) {
                writeln!(out, "{error}")?;
            }
        }
        out.flush()?;
        Ok(())
    } else {
        emit_event(result.clone())
    }
}
async fn execute_connected(args: &Cli, local: &local::Local) -> Result<(i32, Vec<Value>)> {
    let mut rpc = recovery::connect(local, args.include_native_events).await?;
    let result = execute_session(args, local, &mut rpc).await;
    rpc.close().await;
    result.map_err(exec_error)
}

fn exec_error(cause: anyhow::Error) -> anyhow::Error {
    if let Some(raw) = cause.to_string().strip_prefix("Core: ")
        && let Ok(error) = serde_json::from_str::<Value>(raw)
        && matches!(
            error["data"]["reason"].as_str(),
            Some("CREDENTIAL_UNAVAILABLE" | "MODEL_CREDENTIAL_UNAVAILABLE")
        )
        && let Some(message) = error["message"].as_str()
    {
        return anyhow::anyhow!(
            "{message} Alternatively, choose another model with --model <provider>:<model>."
        );
    }
    cause
}

fn format_model_choice(model: &Value) -> String {
    let model_id = model["modelId"].as_str().unwrap_or("");
    match model["providerId"].as_str() {
        Some(provider) if !provider.is_empty() => format!("{provider}:{model_id}"),
        _ => format!("default:{model_id}"),
    }
}

fn requested_exec_model(
    flag: Option<&str>,
    resuming: bool,
    env: impl Fn(&str) -> Option<String>,
) -> Option<(String, Option<String>)> {
    if let Some(name) = flag {
        return Some((name.into(), None));
    }
    if resuming {
        return None;
    }
    let setting = |key| {
        env(key)
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    };
    let name = setting("AREAL_HARNESS_MODEL").or_else(|| setting("AREAL_MODEL"))?;
    Some((name, setting("AREAL_HARNESS_MODEL_PROVIDER")))
}

fn resolve_exec_model(
    requested: Option<&str>,
    provider: Option<&str>,
    entries: &[Value],
) -> Result<Option<Value>> {
    let candidates = areal_protocol::desktop::model_candidates(entries);
    if let Some(name) = requested {
        let mut matches: Vec<_> = entries
            .iter()
            .filter(|row| {
                let row_provider = row["providerId"].as_str().unwrap_or("default");
                let Some(id) = row["modelId"].as_str() else {
                    return false;
                };
                provider.is_none_or(|p| p == row_provider)
                    && ((provider.is_some() && id == name)
                        || format!("{row_provider}:{id}") == name
                        || format!("{row_provider}/{id}") == name)
            })
            .collect();
        if matches.is_empty() && provider.is_none() {
            matches = candidates.filter(|row| row["modelId"] == name).collect();
        }
        ensure!(
            matches.len() == 1,
            "model must identify exactly one configured API model"
        );
        return Ok(Some(matches[0].clone()));
    }
    let available: Vec<_> = candidates.filter(|m| m["available"] != false).collect();
    if available.len() == 1 {
        return Ok(Some(available[0].clone()));
    }
    if available.len() > 1 {
        let choices = available
            .iter()
            .map(|m| format_model_choice(m))
            .collect::<Vec<_>>()
            .join(", ");
        bail!(
            "multiple models are available ({choices}); specify one with --model <provider>:<model> or AREAL_HARNESS_MODEL"
        );
    }
    // 仅在没有可用候选时交由 Core 对默认项给出准确的准入错误。
    if let Some(row) = areal_protocol::desktop::model_candidates(entries)
        .find(|row| row["isDefault"] == true && row["available"] == false)
    {
        return Ok(Some(row.clone()));
    }
    if !entries.is_empty() {
        bail!("no available model in catalog; check provider credentials or specify --model");
    }
    Ok(None)
}

async fn execute_session(
    args: &Cli,
    local: &local::Local,
    rpc: &mut Rpc,
) -> Result<(i32, Vec<Value>)> {
    let capabilities = rpc
        .call("areal/capabilities", json!({"apiVersion":"areal.core.v1"}))
        .await?;
    ensure!(
        !args.no_session_name || capabilities["features"]["automaticSessionName"] == true,
        "Core does not support --no-session-name; upgrade Core before submitting the task"
    );
    let mut profile = local.profile.clone();
    // 唯一 Profile 自动绑定；多个候选沿用服务端默认值，不替调用方猜选。
    if args.endpoint.is_some() && args.resume.is_none() && profile.is_none() {
        let catalog = rpc.call("areal/profile/list", json!({})).await?;
        let profiles = catalog["data"]
            .as_array()
            .context("invalid profile catalog")?;
        if let [entry] = profiles.as_slice() {
            profile = Some(json!({"id":entry["id"],"revision":entry["revision"]}));
        }
    }
    let requested = requested_exec_model(args.model.as_deref(), args.resume.is_some(), |key| {
        std::env::var(key).ok()
    });
    let selected_model = if requested.is_some() || args.resume.is_none() {
        let catalog = rpc.call("areal/model/list", json!({})).await?;
        let entries = catalog["data"]
            .as_array()
            .context("invalid model catalog")?;
        resolve_exec_model(
            requested.as_ref().map(|(name, _)| name.as_str()),
            requested
                .as_ref()
                .and_then(|(_, provider)| provider.as_deref()),
            entries,
        )?
    } else {
        None
    };
    let model_reference = selected_model
        .as_ref()
        .filter(|model| model["providerId"].is_string())
        .map(|model| json!({"providerId":model["providerId"],"modelId":model["modelId"]}));
    let thread = if let Some(id) = &args.resume {
        // 旧 Core 通过 turn/start 订阅事件；只读恢复避免接管桌面工具宿主。
        if resume_method(&capabilities) == "areal/thread/observe" {
            let mut params = recovery::observation_params(id);
            if capabilities["features"]["conversationObservation"] == true {
                params["mode"] = json!("conversation");
            }
            match rpc.call("areal/thread/observe", params).await {
                Err(error) if recovery::baseline_budget_error(&error) => {
                    rpc.call("thread/read", json!({"threadId":id,"includeTurns":false}))
                        .await
                }
                result => result,
            }
        } else {
            rpc.call("thread/read", json!({"threadId":id,"includeTurns":false}))
                .await
        }
    } else {
        rpc.call(
            "areal/thread/start",
            // 显式模型参与创建预检，不能先依赖可能尚未装配的默认供应商。
            json!({"requestId":key(),"agentProfile":profile,"model":model_reference}),
        )
        .await
    };
    let thread = match thread {
        Ok(value) => value,
        Err(cause) => {
            // 配置拒绝使服务仍可读历史，但可能缺少执行用 Profile；此时优先报告既有的拒绝原因。
            if let Ok(Ok(status)) = tokio::time::timeout(
                Duration::from_secs(2),
                rpc.call("areal/server/status", json!({})),
            )
            .await
                && status["executionReady"] == false
                && let Some(reason) = status["configuration"]["error"].as_str()
            {
                bail!(
                    "Core execution unavailable: {reason}. Check the deployment and run areal config validate with the same configuration."
                );
            }
            return Err(cause);
        }
    };
    let session = thread["thread"]["id"]
        .as_str()
        .context("Core did not return a thread")?
        .to_owned();
    local.record(
        &session,
        thread["thread"]["cwd"]
            .as_str()
            .context("missing thread workspace")?,
    )?;
    let config = thread["thread"]["desktop"]["configuration"].clone();
    let inspection = rpc
        .call("areal/thread/inspect", json!({"threadId":session}))
        .await?;
    // 新 Core 区分授权目录与模型展示。旧 Core 只能沿用其既有 inspect 结果，不能猜测更多权限。
    let inventory = inspection
        .get("authorizedToolNames")
        .map(|names| {
            serde_json::from_value::<Vec<String>>(names.clone())
                .context("invalid authorized tool names")
        })
        .transpose()?;
    // 过渡：到 0.2.0 删仅凭旧 Core 的 tools 视图推导授权名的分支。
    let needs_inspected_allowlist = inventory.is_none();
    let previous_allowlist = config
        .get("toolAllowlist")
        .filter(|value| !value.is_null())
        .or_else(|| {
            config["options"]
                .get("toolAllowlist")
                .filter(|value| !value.is_null())
        })
        .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
        .transpose()?;
    let mut available = match inventory {
        Some(names) => names,
        None => inspection_tool_names(&inspection)?,
    };
    if let Some(previous) = previous_allowlist.as_ref() {
        available.retain(|name| previous.contains(name));
    }
    available.sort();
    available.dedup();
    let denied = names(&args.disallowed_tools);
    let allowed = names(&args.allowed_tools);
    for name in denied.iter().chain(&allowed) {
        ensure!(available.contains(name), "unknown tool rule {name}");
    }
    let mut visible = if let Some(tools) = &args.tools {
        if tools == "default" {
            available.clone()
        } else {
            names(std::slice::from_ref(tools))
        }
    } else {
        available.clone()
    };
    for name in &visible {
        ensure!(available.contains(name), "unknown visible tool {name}");
    }
    visible.retain(|n| !denied.contains(n));
    let bypass = args.dangerously_skip_permissions || args.permission_mode == "bypassPermissions";
    let approvals = if bypass || matches!(args.permission_mode.as_str(), "plan" | "inherit") {
        vec![]
    } else {
        vec!["*".to_owned()]
    };
    let mut approved = allowed;
    if args.permission_mode == "acceptEdits" {
        approved.extend(["fs_create".into(), "fs_apply_patches".into()]);
    }
    let system = if let Some(path) = &args.system_prompt_file {
        Some(read_text(path)?)
    } else {
        args.system_prompt.clone()
    };
    let append = if let Some(path) = &args.append_system_prompt_file {
        read_text(path)?
    } else {
        args.append_system_prompt.clone().unwrap_or_default()
    };
    let explicit_filter =
        args.tools.as_deref().is_some_and(|t| t != "default") || !denied.is_empty();
    let tool_allowlist = if needs_inspected_allowlist || explicit_filter {
        Some(visible)
    } else {
        previous_allowlist
    };
    let resumed = args.resume.is_some();
    let mut options = if resumed && config["options"].is_object() {
        config["options"].clone()
    } else {
        json!({})
    };
    options["toolAllowlist"] = json!(tool_allowlist);
    options["readOnly"] = json!(
        args.permission_mode == "plan"
            || (resumed && (config["readOnly"] == true || options["readOnly"] == true))
    );
    if !resumed || system.is_some() {
        options["systemPrompt"] = json!(system);
    }
    if !resumed || args.append_system_prompt.is_some() || args.append_system_prompt_file.is_some() {
        options["appendInstructions"] = json!(append);
    }
    if !resumed || args.max_turns.is_some() {
        options["maxModelRounds"] = json!(args.max_turns);
    }
    if !resumed || bypass || args.permission_mode != "inherit" {
        options["approvalTools"] = json!(approvals);
        options["preapprovedTools"] = json!(approved);
    } else if !approved.is_empty() {
        let old = options["preapprovedTools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str);
        approved.extend(old.map(str::to_owned));
        approved.sort();
        approved.dedup();
        options["preapprovedTools"] = json!(approved);
    }
    if args.no_session_name {
        options["automaticSessionName"] = json!(false);
    } else if let Some(enabled) = config["options"]["automaticSessionName"].as_bool() {
        options["automaticSessionName"] = json!(enabled);
    }
    let mut configure = json!({"threadId":session,"expectedRevision":config["revision"].as_u64().unwrap_or(1),"options":options});
    // 恢复只沿用已授权的连接进程能力，不能用新生成的 CLI Profile 覆盖旧拒绝。
    if let Some(profile) = &local.profile
        && !(resumed
            && args.allow_write
            && args.permission_mode != "plan"
            && (config["profile"]["allowConnectionProcesses"] != true
                || configure["options"]["readOnly"] == true))
    {
        configure["agentProfile"] = profile.clone();
    }
    if let Some(effort) = &args.effort {
        configure["parameters"] = json!({"reasoningEffort":effort});
    }
    if selected_model.is_some() {
        if let Some(model) = model_reference {
            configure["model"] = model;
        } else {
            ensure!(
                config["model"].is_null(),
                "cannot reset a provider selection with the default alias"
            );
        }
    }
    let effective = rpc.call("areal/thread/configure", configure).await?;
    let model = if let Some(model) = effective["model"]["modelId"].as_str() {
        model.to_owned()
    } else {
        let catalog = rpc.call("areal/model/list", json!({})).await?;
        catalog["data"]
            .as_array()
            .and_then(|models| models.iter().find(|m| m["providerId"].is_null()))
            .and_then(|m| m["modelId"].as_str())
            .context("default API model unavailable")?
            .to_owned()
    };
    let interactive_stream = args.input_format == "stream-json"
        && args.output_format == "stream-json"
        && args.permission_mode != "dontAsk";
    if args.output_format == "stream-json" {
        // --model / --effort 的修改已生效；无头执行直接投影 headlessTools，确保 system/init 与实际模型请求工具集一致且不改写持久会话模式。
        let updated = rpc
            .call("areal/thread/inspect", json!({"threadId":session}))
            .await?;
        let visible =
            init_visible_tool_names(&updated, interactive_stream, args.prompt.as_deref())?;
        emit_event(
            json!({"type":"system","subtype":"init","session_id":session,"uuid":key(),"cwd":thread["thread"]["cwd"],"model":model,"tools":visible,"permissionMode":if args.dangerously_skip_permissions{"bypassPermissions"}else if args.permission_mode=="inherit" {thread["permissionMode"].as_str().unwrap_or("YOLO")} else{args.permission_mode.as_str()}}),
        )?;
    }
    let mut input_rx = stdin(args);
    let mut eof = false;
    let mut outstanding = 0usize;
    let mut terminal_results = Vec::new();
    let mut accepted = BTreeSet::<String>::new();
    let mut queued = BTreeSet::<String>::new();
    let mut active = None::<String>;
    let mut pending = BTreeMap::<String, Value>::new();
    let mut started = BTreeMap::new();
    let mut failed = false;
    let bounded = recovery::has_bounded_history(&capabilities);
    let mut anchors = BTreeMap::<String, String>::new();
    let mut terminating = false;
    let mut settled = BTreeSet::<String>::new();
    let mut recovered = std::collections::VecDeque::new();
    let mut reconnects = 0u8;
    let mut total_reconnects = 0u8;
    let mut interrupted_streams = BTreeSet::<String>::new();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    loop {
        tokio::select! {biased;
                 _=term.recv(),if !terminating=>{terminating=true;failed=true;if let Some(turn)=&active{rpc.call("turn/interrupt",json!({"threadId":session,"turnId":turn})).await?;}else{break;}}
                 _=interrupt.recv(),if !terminating=>{terminating=true;failed=true;if let Some(turn)=&active{rpc.call("turn/interrupt",json!({"threadId":session,"turnId":turn})).await?;}else{break;}}
                 incoming=input_rx.recv(),if !eof&&!terminating=>{
                  let Some(value)=incoming else{eof=true;if outstanding==0{ensure!(!accepted.is_empty(),"no input supplied");break;}
        if !pending.is_empty(){failed=true;if let Some(turn)=&active{rpc.call("turn/interrupt",json!({"threadId":session,"turnId":turn})).await?;}}continue;};
                  let value=value?;
                  if value["type"]=="control_response"{
                   let response=&value["response"];let id=response["request_id"].as_str().context("control response request_id missing")?;let request=pending.remove(id).context("unknown or already answered control request")?;
                   ensure!(response["subtype"]=="success","control response must be success");let payload=&response["response"];let mut answer=json!({"threadId":session,"turnId":request["turnId"],"requestId":id});
                   if request["kind"]=="approval" {let original=&request["effectiveArguments"];ensure!(payload.get("updatedInput").is_none_or(|v|v==original),"updatedInput changed; approval must bind original arguments");answer["decision"]=json!(if payload["behavior"]=="allow"{"allowOnce"}else{"deny"});answer["argumentsDigest"]=request["argumentsDigest"].clone();}
                   else{answer["answers"]=payload["updatedInput"]["answers"].clone();ensure!(answer["answers"].is_object(),"AskUserQuestion requires explicit answers");}
                   rpc.call("areal/interaction/respond",answer).await?;continue;
                  }
                  if value["type"]=="control_request"&&value["request"]["subtype"]=="interrupt" {ensure!(value["request_id"].as_str().is_some_and(|id|!id.is_empty()),"control request_id required");if let Some(turn)=&active{rpc.call("turn/interrupt",json!({"threadId":session,"turnId":turn})).await?;}
        if args.output_format=="stream-json"{emit_event(json!({"type":"control_response","response":{"subtype":"success","request_id":value["request_id"],"response":{}}}))?;}continue;}
                  ensure!(outstanding<32,"CLI input queue capacity reached");let content=input(&value,&session)?;let request=value.get("uuid").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(key);
                  let method=if outstanding>0{"areal/turn/enqueue"}else{"areal/turn/start"};let result=rpc.call(method,json!({"requestId":request,"threadId":session,"input":content,"expectedConfigRevision":effective["revision"],"interactionMode":if !eof && interactive_stream {"interactive"} else {"headless"}})).await?;
                  if let Some(turn)=result["turn"]["id"].as_str(){recovery::remember_start(&mut anchors,&result["turn"]);if accepted.insert(turn.into()){outstanding+=1;started.insert(turn.to_owned(),std::time::Instant::now());}active=Some(turn.into());}else{let id=result["queueItemId"].as_str().context("missing queue receipt")?;if queued.insert(id.into()){outstanding+=1;}}
                 }
                 event=async { if let Some(e)=recovered.pop_front() {Some((e,true))} else {rpc.events.recv().await.map(|e|(e,false))} }=>{
                  let Some((event,from_snapshot))=event else {
                    let cause = rpc.disconnect_reason().await;
                    ensure!(outstanding>0 && reconnects<3 && total_reconnects<32, "Core event stream disconnected ({cause}); original turn result is UNKNOWN");
                    reconnects+=1;
                    total_reconnects+=1;
                    let (new_rpc, snapshot)=tokio::time::timeout(Duration::from_secs(10), recovery::observe(local,&session,bounded,args.include_native_events)).await
                        .context("Core observation timed out; original turn result is UNKNOWN")?
                        .with_context(||format!("Core event stream disconnected ({cause}); original turn result is UNKNOWN"))?;
                    let baseline=recovery::recover(&new_rpc,snapshot,&session,recovery::Tracked{accepted:&accepted,queued:&queued,settled:&settled,anchors:&anchors},args.include_native_events,bounded).await
                        .context("Core receipts could not be reconciled; original turn result is UNKNOWN")?;
                    *rpc=new_rpc;accepted=baseline.known;active=baseline.active;recovered=baseline.events;
                    if let Some(turn) = &active {interrupted_streams.insert(turn.clone());}
                    pending.retain(|id,old| baseline.open_interactions.get(id)==Some(old));
                    for (id,request) in baseline.open_interactions {if !pending.contains_key(&id){recovered.push_back(json!({"method":"areal/interaction/requested","params":{"interaction":request}}));}}
                    if args.output_format=="stream-json" {emit_event(json!({"type":"system","subtype":"stream_reconnected","session_id":session,"uuid":key(),"missed_events":true}))?;}
                    continue;
                  };
                  if !from_snapshot { reconnects = 0; }
                  let p=&event["params"];let method=event["method"].as_str().unwrap_or("");
                  let core_event_ms = p.get("startedAtMs").and_then(Value::as_i64)
                      .or_else(|| p.get("completedAtMs").and_then(Value::as_i64))
                      .or_else(|| p["turn"]["trace"]["completedAtMs"].as_i64())
                      .or_else(|| p["turn"]["trace"]["startedAtMs"].as_i64())
                      .or_else(|| p["activity"]["completedAtMs"].as_i64())
                      .or_else(|| p["activity"]["startedAtMs"].as_i64());
                  if args.include_native_events && !from_snapshot && event.get("id").is_none() { emit_event_at(json!({"type":"areal_event","event":event}), core_event_ms)?; }
                  if event.get("id").is_some(){rpc.send(json!({"id":event["id"],"error":{"code":-32601,"message":"CLI has no ambient tool host"}})).await?;continue;}
                  if method=="areal/interaction/requested" {let r=&p["interaction"];if r["threadId"]!=session||r["turnId"].as_str().is_none_or(|id| !accepted.contains(id)||settled.contains(id)){continue;}let id=r["requestId"].as_str().context("invalid interaction")?.to_owned(); if pending.get(&id)==Some(r){continue;}
                   if eof||args.input_format!="stream-json"||args.output_format!="stream-json"||args.permission_mode=="dontAsk"{failed=true;rpc.call("turn/interrupt",json!({"threadId":session,"turnId":r["turnId"]})).await?;continue;}
                   emit_event(json!({"type":"control_request","request_id":id,"request":{"subtype":"can_use_tool","tool_name":if r["kind"]=="question"{json!("AskUserQuestion")}else{r["tool"].clone()},"input":if r["kind"]=="question"{json!({"questions":r["questions"]})}else{r["effectiveArguments"].clone()},"tool_use_id":r["callId"]}}))?;pending.insert(id,r.clone());continue;
                  }
                  if p["threadId"]!=session{continue;}
                  let turn=p["turnId"].as_str().or_else(||p["turn"]["id"].as_str()).unwrap_or("");
                  if method=="turn/started"&&!accepted.contains(turn)&&!queued.is_empty(){let q=rpc.call("areal/queue/list",json!({"threadId":session})).await?;if q["items"].as_array().unwrap().iter().any(|i|i["turnId"]==turn&&queued.contains(i["id"].as_str().unwrap_or(""))){accepted.insert(turn.into());started.insert(turn.into(),std::time::Instant::now());active=Some(turn.into());}}
                  if !accepted.contains(turn)||settled.contains(turn){continue;}
                  if method=="turn/started"{recovery::remember_start(&mut anchors,&p["turn"]);}
                  let item=&p["item"];let stream=args.output_format=="stream-json";
                  if method=="item/started"&&item["type"]=="agentMessage"&&stream&&args.include_partial_messages{emit_event_at(json!({"type":"stream_event","uuid":key(),"session_id":session,"parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":item["id"],"type":"message","role":"assistant","model":model,"content":[]}}}), core_event_ms)?;emit_event_at(json!({"type":"stream_event","uuid":key(),"session_id":session,"parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}), core_event_ms)?;}
                  if method=="item/agentMessage/delta"&&stream&&args.include_partial_messages{emit_event(json!({"type":"stream_event","uuid":key(),"session_id":session,"parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":p["delta"]}}}))?;}
                  if method=="item/started"&&item["type"]=="dynamicToolCall"&&stream&&args.verbose{emit_event_at(json!({"type":"assistant","uuid":item["id"],"session_id":session,"parent_tool_use_id":null,"message":{"id":item["id"],"type":"message","role":"assistant","model":model,"content":[{"type":"tool_use","id":item["callId"],"name":item["tool"],"input":item["arguments"]}]}}), item["execution"]["startedAtMs"].as_i64().or(core_event_ms))?;}
                  if method=="item/completed"&&item["type"]=="agentMessage"{
                   let msg_completed_ms = item["completedAtMs"].as_i64().or(core_event_ms);
                   if stream&&args.include_partial_messages{for e in [json!({"type":"content_block_stop","index":0}),json!({"type":"message_stop"})]{emit_event_at(json!({"type":"stream_event","uuid":key(),"session_id":session,"parent_tool_use_id":null,"event":e}), msg_completed_ms)?;}}
        if stream&&args.verbose{emit_event_at(json!({"type":"assistant","uuid":item["id"],"session_id":session,"parent_tool_use_id":null,"message":{"id":item["id"],"type":"message","role":"assistant","model":model,"content":[{"type":"text","text":item["text"]}]}}), msg_completed_ms)?;}}
                  if method=="item/completed"&&item["type"]=="dynamicToolCall"&&stream&&args.verbose{let contents=item["contentItems"].as_array().map(|items|items.iter().map(|c|{if c["type"]=="inputText"{json!({"type":"text","text":c["text"]})}else{json!({"type":"text","text":if args.include_native_events {"Media retained in native Core event"} else {"UNSUPPORTED_CLI_MEDIA: read media through authenticated Core API"}})}}).collect::<Vec<_>>()).unwrap_or_default();emit_event_at(json!({"type":"user","uuid":key(),"session_id":session,"parent_tool_use_id":null,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":item["callId"],"is_error":item["success"]!=true,"content":contents}]}}), item["execution"]["completedAtMs"].as_i64().or(core_event_ms))?;}
                  if method=="turn/completed"{
                   let after_gap=interrupted_streams.remove(turn);
                   let receipt;
                   // 原始用户项仍在热尾首位，才证明完成通知含整轮；事件可能重复、被撤销或完全没送达。
                   let t=if !from_snapshot && (after_gap || !recovery::complete_hot(&p["turn"],anchors.get(turn))) {
                       receipt=recovery::completed_turn_with_reobserve(rpc,local,&session,turn,&anchors,args.include_native_events,bounded,&mut total_reconnects).await.context("Original turn receipt is unavailable; result is UNKNOWN")?; &receipt
                   } else {&p["turn"]};settled.insert(turn.to_owned());anchors.remove(turn);
                   let items=t["items"].as_array().context("Core receipt has no turn items")?;
                   let rounds=items.iter().filter(|i|i["type"]=="agentMessage").count();
                   if !args.include_native_events && items.iter().any(|i|i["type"]=="dynamicToolCall" && i["contentItems"].as_array().is_some_and(|c|c.iter().any(|e|e["type"]!="inputText"))) {failed=true;}
                   let success=t["status"]=="completed"&&!failed;failed|=!success;outstanding=outstanding.saturating_sub(1);
                   if active.as_deref()==Some(turn){active=None;}pending.retain(|_,request|request["turnId"]!=turn);
                   let text=turn_result_text(t);
                   let subtype=terminal_subtype(success, &t["error"]);
                   let turn_started_ms = t["trace"]["startedAtMs"]
                       .as_i64()
                       .or_else(|| t["startedAt"].as_i64().map(|s| s.saturating_mul(1000)));
                   let recorded_completed_ms = t["trace"]["completedAtMs"].as_i64().or_else(|| {
                       t["completedAt"]
                           .as_i64()
                           .map(|s| s.saturating_mul(1000))
                           .filter(|ms| *ms >= turn_started_ms.unwrap_or(i64::MIN))
                   });
                   let envelope_completed_ms = recorded_completed_ms
                       .or_else(|| (!from_snapshot).then(now_unix_ms))
                       .or(turn_started_ms)
                       .unwrap_or_else(now_unix_ms);
                   let mut result=stamp_event_at(json!({"type":"result","subtype":subtype,"is_error":!success,"session_id":session,"uuid":key(),"duration_ms":t["durationMs"].as_u64().or_else(||started.get(turn).map(|v|v.elapsed().as_millis() as u64)),"num_turns":rounds,"stop_reason":null}), envelope_completed_ms);
                   if let Some(started_ms) = turn_started_ms { result["started_at_ms"] = json!(started_ms); }
                   if let Some(completed_ms) = recorded_completed_ms.or_else(|| (!from_snapshot).then_some(envelope_completed_ms)) { result["completed_at_ms"] = json!(completed_ms); }
                   if success {result["result"]=json!(text);} else {result["errors"]=json!([t["error"]["message"].as_str().unwrap_or(if t["status"]=="interrupted"{"Turn interrupted"}else{"Turn failed or output could not be represented"})]);}
                   if !t["error"].is_null(){result["error"]=t["error"].clone();}
                   if !t["usage"].is_null(){let u=&t["usage"];result["usage"]=json!({"input_tokens":u["inputTokens"],"output_tokens":u["outputTokens"],"cache_read_input_tokens":u["cachedInputTokens"]});}
                   if failed||terminating||outstanding==0{
                    terminal_results.push(result);
                    if outstanding>0 {
                     let q=rpc.call("areal/queue/list",json!({"threadId":session})).await?;
                     for entry in q["items"].as_array().context("invalid queue snapshot")? {
                      if queued.contains(entry["id"].as_str().unwrap_or(""))&&entry["status"]!="completed"&&entry["turnId"]!=turn {
                       let err_ms = now_unix_ms();
                       terminal_results.push(stamp_event_at(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":session,"uuid":key(),"errors":["Accepted input remains in the durable queue; inspect before resuming"],"num_turns":0,"stop_reason":null,"completed_at_ms":err_ms}), err_ms));
                      }
                     }
                    }
                    break;
                   }
                   output_result(args,&result)?;
                  }
                 }
                 _=tokio::time::sleep(Duration::from_secs(30)),if !pending.is_empty()=>{failed=true;if let Some(turn)=&active{rpc.call("turn/interrupt",json!({"threadId":session,"turnId":turn})).await?;}}
                }
    }
    Ok((if failed { 1 } else { 0 }, terminal_results))
}

fn turn_result_text(turn: &Value) -> String {
    turn["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["type"] == "agentMessage")
        .filter_map(|i| i["text"].as_str())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn resume_method(capabilities: &Value) -> &'static str {
    if recovery::has_bounded_history(capabilities)
        && capabilities["methods"]
            .as_array()
            .is_some_and(|methods| methods.iter().any(|m| m == "areal/thread/observe"))
    {
        "areal/thread/observe"
    } else {
        "thread/read"
    }
}

#[cfg(test)]
mod resume_compatibility {
    use super::*;
    #[test]
    fn legacy_resume_does_not_claim_desktop_tool_host() {
        assert_eq!(
            resume_method(&json!({"methods":["thread/read", "thread/resume", "areal/turn/start"]})),
            "thread/read"
        );
        assert_eq!(
            resume_method(
                &json!({"methods":["areal/thread/observe", "thread/read"],"features":{"boundedObservation":true,"boundedHistory":true}})
            ),
            "areal/thread/observe"
        );
    }

    #[test]
    fn turn_result_omits_empty_tool_round_placeholders() {
        let turn = json!({
            "items": [
                {"type": "agentMessage", "text": ""},
                {"type": "dynamicToolCall", "tool": "read_file"},
                {"type": "agentMessage", "text": ""},
                {"type": "agentMessage", "text": "Done."}
            ]
        });
        assert_eq!(turn_result_text(&turn), "Done.");
    }
}
