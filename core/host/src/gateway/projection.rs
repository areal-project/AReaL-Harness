use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};

pub(super) fn pick(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|field| {
                value
                    .get(*field)
                    .map(|value| ((*field).into(), value.clone()))
            })
            .collect(),
    )
}
fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn prefix(value: &str, maximum: usize) -> &str {
    let mut end = maximum.min(value.len());
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}
fn preview(parts: &[&str], maximum: usize) -> Value {
    let text = parts.join("");
    let fragment = prefix(&text, maximum);
    json!({"preview":fragment,"textBytes":text.len(),"truncated":text.len()>maximum,"bodyDetail":if text.len()>maximum {json!({"state":"unavailable","reason":"desktopRequired"})}else{json!({"state":"inline"})}})
}
pub(super) fn body(item: &Value) -> Option<Value> {
    let mut result = pick(item, &["id", "type"]);
    match item["type"].as_str()? {
        "agentMessage" => result["text"] = item.get("text").cloned().unwrap_or(json!("")),
        "userMessage" => {
            result["content"] = json!(
                rows(&item["content"])
                    .iter()
                    .filter(|part| part["type"] == "text")
                    .map(|part| pick(part, &["type", "text"]))
                    .collect::<Vec<_>>()
            )
        }
        "reasoning" => {
            result["summary"] = item.get("summary").cloned().unwrap_or(json!([]));
            result["content"] = item.get("content").cloned().unwrap_or(json!([]));
        }
        "dynamicToolCall" => {
            result.as_object_mut()?.extend(
                pick(item, &["tool", "arguments", "status", "success"])
                    .as_object()?
                    .clone(),
            );
            result["contentItems"] = json!(
                rows(&item["contentItems"])
                    .iter()
                    .filter(|part| matches!(part["type"].as_str(), Some("inputText" | "text")))
                    .map(|part| pick(part, &["type", "text"]))
                    .collect::<Vec<_>>()
            );
            result["execution"] = pick(
                &item["execution"],
                &[
                    "outcome",
                    "exitCode",
                    "startedAt",
                    "completedAt",
                    "durationMs",
                ],
            );
        }
        _ => return None,
    }
    Some(result)
}
fn item(item: &Value, thread_id: &Value, turn_id: &Value) -> Option<Value> {
    let kind = item["type"].as_str()?;
    if kind == "modelContext" {
        return None;
    }
    let mut result = pick(item, &["id", "type", "phase", "status", "success"]);
    let parts: Vec<&str> = match kind {
        "agentMessage" => vec![item["text"].as_str().unwrap_or_default()],
        "userMessage" => rows(&item["content"])
            .iter()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect(),
        "reasoning" => rows(&item["summary"])
            .iter()
            .chain(rows(&item["content"]))
            .filter_map(Value::as_str)
            .collect(),
        "dynamicToolCall" => rows(&item["contentItems"])
            .iter()
            .filter(|part| matches!(part["type"].as_str(), Some("inputText" | "text")))
            .filter_map(|part| part["text"].as_str())
            .collect(),
        _ => vec![],
    };
    result
        .as_object_mut()?
        .extend(preview(&parts, 1024).as_object()?.clone());
    if kind == "dynamicToolCall" {
        result["tool"] = json!(prefix(item["tool"].as_str().unwrap_or_default(), 200));
        result["executionOutcome"] = item["execution"]["outcome"].clone();
    }
    if let Some(body) = body(item) {
        let encoded = serde_json::to_vec(&body).ok()?;
        if encoded.len() <= 512 {
            result["body"] = body;
            result["bodyDetail"] = json!({"state":"inline"});
        } else {
            result["bodyDetail"] = json!({"state":"available","revision":areal_local_service::storage::digest(&encoded)});
        }
    }
    let media = kind == "agentMedia"
        || (kind == "userMessage"
            && rows(&item["content"])
                .iter()
                .any(|part| part["type"] != "text"))
        || (kind == "dynamicToolCall"
            && rows(&item["contentItems"])
                .iter()
                .any(|part| !matches!(part["type"].as_str(), Some("inputText" | "text"))));
    if media {
        result["mediaUnavailable"] = json!(true);
        result["truncated"] = json!(true);
        if result.get("body").is_none() {
            result["bodyDetail"] = json!({"state":"unavailable","reason":"mediaRequiresDesktop"});
        }
    }
    if result["bodyDetail"]["state"] == "unavailable" {
        result["bodyDetail"]["threadId"] = thread_id.clone();
        result["bodyDetail"]["turnId"] = turn_id.clone();
        result["bodyDetail"]["itemId"] = item["id"].clone();
    }
    Some(result)
}
fn project_turn_trace(turn: &Value) -> Option<Value> {
    let raw = rows(&turn["trace"]["activities"]);
    if raw.is_empty() {
        return None;
    }
    let in_progress = turn["status"].as_str() == Some("inProgress");
    // 仅保留压缩、进行中模型步骤，以及真正经历过重试/耗尽的请求轨迹，避免普通已完成轮次的冗余 model 活动占满远程预算。
    let retry_logical_ids: std::collections::HashSet<&str> = raw
        .iter()
        .filter(|activity| {
            activity["kind"].as_str() == Some("retryWait")
                || activity["retryDisposition"].as_str() == Some("exhausted")
        })
        .filter_map(|activity| activity["logicalId"].as_str())
        .collect();
    let public_activities: Vec<&Value> = raw
        .iter()
        .filter(|activity| {
            let Some(kind) = activity["kind"].as_str() else {
                return false;
            };
            if activity["id"].as_str().is_none() || activity["status"].as_str().is_none() {
                return false;
            }
            match kind {
                "compaction" | "retryWait" => true,
                "model" => {
                    in_progress
                        || activity["logicalId"]
                            .as_str()
                            .is_some_and(|logical| retry_logical_ids.contains(logical))
                }
                _ => false,
            }
        })
        .collect();
    if public_activities.is_empty() {
        return None;
    }
    let mut last_public: Option<&str> = None;
    let mut hidden_anchors = std::collections::HashMap::<&str, Option<&str>>::new();
    for item in rows(&turn["items"]) {
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        if item["type"] == "modelContext" {
            hidden_anchors.insert(id, last_public);
        } else {
            last_public = Some(id);
        }
    }
    let mut projected = Vec::new();
    for activity in public_activities.iter().rev().take(64).rev() {
        let (Some(id), Some(kind), Some(status)) = (
            activity["id"].as_str(),
            activity["kind"].as_str(),
            activity["status"].as_str(),
        ) else {
            continue;
        };
        let mut entry = json!({"id": id, "kind": kind, "status": status});
        if let Some(logical_id) = activity.get("logicalId") {
            entry["logicalId"] = logical_id.clone();
        }
        if let Some(after) = activity.get("afterItemId") {
            entry["afterItemId"] = match after.as_str() {
                Some(after_id) => match hidden_anchors.get(after_id) {
                    Some(Some(public_id)) => json!(public_id),
                    Some(None) => Value::Null,
                    None => json!(after_id),
                },
                None => Value::Null,
            };
        }
        if let Some(delay) = activity.get("retryDelayMs") {
            entry["retryDelayMs"] = delay.clone();
        }
        if let Some(disposition) = activity.get("retryDisposition") {
            entry["retryDisposition"] = disposition.clone();
        }
        projected.push(entry);
    }
    if projected.is_empty() {
        None
    } else {
        Some(json!({"activities": projected}))
    }
}
/// 可选 trace 服从 192 KiB 远程快照总预算：超限时从最旧轮次开始逐轮裁掉可选 trace，确保不因附带轨迹导致原本可打开的会话失败。
fn trim_optional_traces_to_budget(snapshot: &mut Value) -> Result<()> {
    if serde_json::to_vec(snapshot)?.len() <= 192 * 1024 {
        return Ok(());
    }
    let total = snapshot
        .get("turns")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    for index in 0..total {
        let removed = snapshot
            .get_mut("turns")
            .and_then(Value::as_array_mut)
            .and_then(|turns| turns.get_mut(index))
            .and_then(Value::as_object_mut)
            .is_some_and(|obj| obj.remove("trace").is_some());
        if removed && serde_json::to_vec(snapshot)?.len() <= 192 * 1024 {
            return Ok(());
        }
    }
    Ok(())
}
fn turn(turn: &Value, items: Vec<Value>) -> Value {
    let mut result = pick(
        turn,
        &["id", "status", "startedAt", "completedAt", "durationMs"],
    );
    result["items"] = json!(items);
    if turn.get("goal").is_some() {
        result["goal"] = pick(&turn["goal"], &["origin", "sequence"]);
    }
    if let Some(trace) = project_turn_trace(turn) {
        result["trace"] = trace;
    }
    result
}
fn history_cursor(scope: &[String], item: &Value) -> Result<String> {
    let mut parts: Vec<Value> = scope.iter().map(|value| json!(value)).collect();
    parts.push(item["id"].clone());
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&parts)?))
}
pub(super) fn history(
    thread: &Value,
    scope: &[String],
    cursor: Option<&str>,
    limit: usize,
) -> Result<Value> {
    ensure!((1..=100).contains(&limit), "INVALID_PARAMS");
    let rows: Vec<_> = rows(&thread["turns"])
        .iter()
        .flat_map(|turn| {
            rows(&turn["items"])
                .iter()
                .filter(|item| item["type"] != "modelContext")
                .map(move |item| (turn, item))
        })
        .collect();
    let mut end = rows.len();
    if let Some(cursor) = cursor {
        let decoded: Vec<Value> =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(cursor).context("RESYNC_REQUIRED")?)
                .context("RESYNC_REQUIRED")?;
        ensure!(
            decoded.len() == scope.len() + 1
                && scope
                    .iter()
                    .zip(&decoded)
                    .all(|(left, right)| right == left),
            "RESYNC_REQUIRED"
        );
        end = rows
            .iter()
            .position(|(_, item)| item["id"] == decoded[scope.len()])
            .context("RESYNC_REQUIRED")?;
    }
    let start = end.saturating_sub(limit);
    let mut turns: Vec<Value> = vec![];
    for (native_turn, native_item) in &rows[start..end] {
        if turns
            .last()
            .is_none_or(|turn| turn["id"] != native_turn["id"])
        {
            turns.push(turn(native_turn, vec![]));
        }
        if let Some(item) = item(native_item, &thread["id"], &native_turn["id"]) {
            turns.last_mut().unwrap()["items"]
                .as_array_mut()
                .unwrap()
                .push(item);
        }
    }
    Ok(
        json!({"turns":turns,"nextCursor":if start>0 {Some(history_cursor(scope,rows[start].1)?)}else{None},"hasMore":start>0,"truncated":thread.get("historyArchive").is_some_and(|value|!value.is_null()),"unavailable":thread.get("historyArchive").is_some_and(|value|!value.is_null()),"range":"coreAccessible"}),
    )
}
pub(super) fn snapshot(
    thread: &Value,
    ownership: &Value,
    scope: &[String],
    features: &Value,
) -> Result<Value> {
    ensure!(
        thread["id"].as_str() == scope.last().map(String::as_str)
            && matches!(ownership["kind"].as_str(), Some("ordinary" | "task")),
        "RESYNC_REQUIRED"
    );
    let mut page = history(thread, scope, None, 100)?;
    for native in rows(&thread["turns"]).iter().rev().take(100).rev() {
        if rows(&native["items"]).is_empty()
            && !rows(&page["turns"])
                .iter()
                .any(|row| row["id"] == native["id"])
        {
            page["turns"]
                .as_array_mut()
                .unwrap()
                .push(turn(native, vec![]));
        }
    }
    let mut refs = vec![];
    for interaction in rows(&thread["desktop"]["interactions"]) {
        if interaction["status"] != "pending" {
            continue;
        }
        let approval = interaction["kind"] == "approval";
        refs.push(json!({"attentionRef":format!("{}:{}:{}",if approval{"approval"}else{"syncQuestion"},thread["id"].as_str().unwrap_or_default(),interaction["requestId"].as_str().unwrap_or_default()),"kind":if approval{"approval"}else{"syncQuestion"},"threadId":interaction["threadId"],"turnId":interaction["turnId"],"interactionId":interaction["requestId"],"status":interaction["status"],"expiresAt":interaction["expiresAt"],"summary":if approval{"Tool approval required"}else{prefix(interaction["questions"][0]["title"].as_str().unwrap_or("Question requires an answer"),256)}}));
    }
    for native_turn in rows(&thread["turns"]) {
        for item in rows(&native_turn["items"]) {
            if item["type"] == "dynamicToolCall"
                && item["execution"].get("inspection").is_none()
                && (item["execution"]["outcome"] == "unknown"
                    || rows(&item["execution"]["hooks"])
                        .iter()
                        .any(|hook| hook["outcome"] == "unknown"))
            {
                refs.push(json!({"attentionRef":format!("executionUnknown:{}:{}",thread["id"].as_str().unwrap_or_default(),item["id"].as_str().unwrap_or_default()),"kind":"executionUnknown","threadId":thread["id"],"turnId":native_turn["id"],"itemId":item["id"],"status":"pending","summary":"Tool outcome is unknown; inspect on desktop"}));
            }
        }
    }
    for receipt in rows(&thread["desktop"]["receipts"]) {
        if receipt["status"] == "unknown" {
            refs.push(json!({"attentionRef":format!("submissionUnknown:{}:{}",thread["id"].as_str().unwrap_or_default(),receipt["requestId"].as_str().unwrap_or_default()),"kind":"submissionUnknown","threadId":thread["id"],"status":"pending","summary":"Submission outcome is unknown"}));
        }
    }
    let native_config = &thread["desktop"]["configuration"];
    let mut configuration = pick(native_config, &["revision", "readOnly"]);
    if !native_config.is_null() {
        for (name, fields) in [
            ("model", vec!["providerId", "modelId"]),
            ("parameters", vec!["reasoningEffort"]),
            ("profile", vec!["id", "revision", "readOnly"]),
            (
                "options",
                vec![
                    "permissionPreset",
                    "readOnly",
                    "appendInstructions",
                    "approvalTools",
                    "preapprovedTools",
                ],
            ),
            (
                "permissions",
                vec!["resources", "reviewer", "fullAccessAvailable"],
            ),
        ] {
            if native_config.get(name).is_some() {
                configuration[name] = if native_config[name].is_null() {
                    Value::Null
                } else {
                    pick(&native_config[name], &fields)
                };
            }
        }
    }
    let native_goals = &thread["goals"];
    let mut goals = pick(native_goals, &["revision", "eventSequence"]);
    if native_goals.is_null() {
        goals = json!({"revision":0,"eventSequence":0});
    }
    goals["goal"] = if native_goals["goal"].is_object() {
        let mut goal = pick(
            &native_goals["goal"],
            &[
                "id",
                "status",
                "reason",
                "settling",
                "waitingForInput",
                "waitingForAgents",
                "waitingForCapacity",
                "limits",
                "usage",
            ],
        );
        goal["objective"] = json!(prefix(
            native_goals["goal"]["objective"]
                .as_str()
                .unwrap_or_default(),
            4096
        ));
        goal
    } else {
        Value::Null
    };
    let queue = &thread["desktop"]["queue"];
    let queued:Vec<_>=rows(&queue["items"]).iter().filter(|item|item["status"]=="pending").take(128).map(|item|{let input:Vec<&str>=rows(&item["input"]).iter().filter(|part|part["type"]=="text").filter_map(|part|part["text"].as_str()).collect();let text=preview(&input,1024);json!({"id":item["id"],"status":item["status"],"input":[{"type":"text","text":text["preview"]}],"truncated":text["truncated"],"hasAttachments":rows(&item["input"]).iter().any(|part|part["type"]!="text")})}).collect();
    let turns = page["turns"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .take(100)
        .rev()
        .cloned()
        .collect::<Vec<_>>();
    page.as_object_mut().unwrap().remove("turns");
    let mut snapshot = json!({"threadId":thread["id"],"title":prefix(thread["preview"].as_str().unwrap_or_default(),512),"configRevision":native_config["revision"],"configuration":if native_config.is_null(){Value::Null}else{configuration},"goals":goals,"goalControlAllowed":false,"ownership":pick(ownership,&["kind","taskId","runId"]),"activeTurnId":rows(&thread["turns"]).iter().rev().find(|turn|turn["status"]=="inProgress").map(|turn|turn["id"].clone()),"status":thread["status"]["type"].as_str().unwrap_or("unavailable"),"turns":turns,"attentionRefs":refs.iter().take(32).collect::<Vec<_>>(),"attentionComplete":refs.len()<=32,"queue":{"pendingCount":rows(&queue["items"]).iter().filter(|item|item["status"]=="pending").count(),"paused":queue["paused"]==true,"revision":queue.get("revision").cloned().unwrap_or(json!(0)),"complete":rows(&queue["items"]).len()<=128,"items":queued},"history":page,"permissionCapabilities":{"supported":features["permissionPresets"]==true,"fullAccessAvailable":features["permissionFullAccess"]==true}});
    trim_optional_traces_to_budget(&mut snapshot)?;
    ensure!(
        serde_json::to_vec(&snapshot)?.len() <= 192 * 1024,
        "RESOURCE_UNAVAILABLE"
    );
    Ok(snapshot)
}

pub(super) fn with_models(mut snapshot: Value, models: &Value) -> Result<Value> {
    snapshot["models"] = models.clone();
    trim_optional_traces_to_budget(&mut snapshot)?;
    ensure!(
        serde_json::to_vec(&snapshot)?.len() <= 192 * 1024,
        "RESOURCE_UNAVAILABLE"
    );
    Ok(snapshot)
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[test]
    fn session_snapshot_counts_model_catalog_in_its_complete_budget() {
        let scope = vec![
            "project".into(),
            "service".into(),
            "generation".into(),
            "thread".into(),
        ];
        let thread = json!({"id":"thread","turns":[],"desktop":{"configuration":{"revision":1},"queue":{"items":(0..100).map(|index|json!({"id":index.to_string(),"status":"pending","input":[{"type":"text","text":"q".repeat(768)}]})).collect::<Vec<_>>()}}});
        let ownership = json!({"kind":"ordinary"});
        let empty = with_models(
            snapshot(&thread, &ownership, &scope, &json!({})).unwrap(),
            &json!([]),
        )
        .unwrap();
        assert_eq!(empty["models"], json!([]));
        let models = json!([{"providerId":"fixture","modelId":"model","displayName":"m".repeat(120 * 1024)}]);
        assert!(serde_json::to_vec(&models).unwrap().len() < 128 * 1024);
        assert!(serde_json::to_vec(&empty).unwrap().len() < 192 * 1024);
        assert_eq!(
            with_models(empty, &models).unwrap_err().to_string(),
            "RESOURCE_UNAVAILABLE"
        );
    }

    #[test]
    fn remote_session_snapshot_projects_bounded_compaction_trace_and_remaps_model_context() {
        let scope = vec![
            "project".into(),
            "service".into(),
            "generation".into(),
            "thread".into(),
        ];
        let make_thread = |compaction_status: &str| {
            json!({
                "id": "thread",
                "preview": "remote compaction",
                "status": {"type": "active"},
                "turns": [{
                    "id": "turn-1",
                    "status": if compaction_status == "running" { "inProgress" } else { "completed" },
                    "items": [
                        {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "go"}]},
                        {"id": "a1", "type": "agentMessage", "phase": "final_answer", "text": "ok"},
                        {"id": "mc-1", "type": "modelContext", "provider": "responses", "value": {}}
                    ],
                    "trace": {
                        "activities": [{
                            "id": "cmp-1",
                            "kind": "compaction",
                            "status": compaction_status,
                            "afterItemId": "mc-1",
                            "logicalId": null,
                            "error": "internal detail should not leak"
                        }]
                    }
                }],
                "desktop": {"configuration": {"revision": 1}, "queue": {"items": []}}
            })
        };
        let ownership = json!({"kind": "ordinary"});
        for status in ["running", "completed"] {
            let projected = snapshot(&make_thread(status), &ownership, &scope, &json!({})).unwrap();
            let turn = &projected["turns"][0];
            let activity = &turn["trace"]["activities"][0];
            assert_eq!(activity["id"], "cmp-1");
            assert_eq!(activity["kind"], "compaction");
            assert_eq!(activity["status"], status);
            assert_eq!(activity["afterItemId"], "a1");
            assert!(activity.get("error").is_none());
        }
    }

    #[test]
    fn remote_projection_filters_before_capping_and_trims_optional_trace_to_budget() {
        let scope = vec![
            "project".into(),
            "service".into(),
            "generation".into(),
            "thread".into(),
        ];
        let ownership = json!({"kind": "ordinary"});

        // 1. 先过滤公开活动再截断 64 条：1 条 compaction 后跟 65 条 subagentWait 不会被挤掉。
        let mut noisy = vec![json!({
            "id": "cmp-keep",
            "kind": "compaction",
            "status": "completed",
            "afterItemId": "a1"
        })];
        for i in 0..65 {
            noisy.push(json!({
                "id": format!("wait-{i}"),
                "kind": "subagentWait",
                "status": "completed"
            }));
        }
        let noisy_thread = json!({
            "id": "thread",
            "preview": "noisy",
            "status": {"type": "idle"},
            "turns": [{
                "id": "turn-1",
                "status": "completed",
                "items": [{"id": "a1", "type": "agentMessage", "text": "ok"}],
                "trace": {"activities": noisy}
            }],
            "desktop": {"configuration": {"revision": 1}, "queue": {"items": []}}
        });
        let noisy_snap = snapshot(&noisy_thread, &ownership, &scope, &json!({})).unwrap();
        assert_eq!(
            noisy_snap["turns"][0]["trace"]["activities"][0]["id"],
            "cmp-keep"
        );

        // 2. 接近 192 KiB 上限的长会话不会因附带可选 trace 失败，旧轮次 trace 会按预算裁剪。
        let turns: Vec<Value> = (0..50)
            .map(|i| {
                json!({
                    "id": format!("turn-{i}"),
                    "status": "completed",
                    "items": [
                        {"id": format!("u-{i}"), "type": "userMessage", "content": [{"type": "text", "text": "q".repeat(1600)}]},
                        {"id": format!("a-{i}"), "type": "agentMessage", "text": "a".repeat(1600)}
                    ],
                    "trace": {
                        "activities": [{
                            "id": format!("cmp-{i}"),
                            "kind": "compaction",
                            "status": "completed",
                            "afterItemId": format!("a-{i}")
                        }]
                    }
                })
            })
            .collect();
        let big_thread = json!({
            "id": "thread",
            "preview": "big",
            "status": {"type": "idle"},
            "turns": turns,
            "desktop": {"configuration": {"revision": 1}, "queue": {"items": []}}
        });
        let big_snap = snapshot(&big_thread, &ownership, &scope, &json!({})).unwrap();
        assert!(serde_json::to_vec(&big_snap).unwrap().len() <= 192 * 1024);
    }
}
