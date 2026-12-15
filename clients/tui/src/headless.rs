use crate::{client::Client, safe_text};
use anyhow::{Context, Result, bail};
use areal_protocol::Input;
use areal_protocol::desktop::{MAX_HISTORY_PAGE_BYTES, VersionRef};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    pin::Pin,
    time::Duration,
};

pub(crate) const OPT_OUT_NOTIFICATIONS: &[&str] = &[
    "item/reasoning/textDelta",
    "item/reasoning/summaryTextDelta",
];

pub(crate) type ReconnectFuture<'a> = Pin<Box<dyn Future<Output = Result<Client>> + Send + 'a>>;
pub(crate) type ReconnectFn<'a> = dyn FnMut() -> ReconnectFuture<'a> + Send + 'a;

const MAX_RECONNECT_ATTEMPTS_PER_DROP: usize = 5;
const MAX_TOTAL_RECONNECTS: usize = 32;
const RECONNECT_BACKOFF_MS: [u64; MAX_RECONNECT_ATTEMPTS_PER_DROP] = [100, 250, 500, 1000, 2000];
const RECOVERY_RPC_TIMEOUT: Duration = Duration::from_secs(15);

// 恢复后可能先收到同一 Thread 的其他 Turn 的交互。只暂存“需要重读”的标记，
// 不凭通知猜归属，也不缓存问题正文；由 Core 的 pending 列表和本次回执共同确定目标。
#[derive(Default)]
struct HeadlessInteractions {
    early: bool,
    lookup: Option<(u64, String)>,
    stop_requested_for: Option<String>,
}

impl HeadlessInteractions {
    fn receive(
        &mut self,
        client: &mut Client,
        event: &Value,
        thread: Option<&str>,
        turn: Option<&str>,
    ) -> Result<bool> {
        let Some(thread) = thread else {
            return Ok(false);
        };
        let requested = &event["params"]["interaction"];
        let mut interrupt = false;
        if event["method"] == "areal/interaction/requested"
            && requested["threadId"].as_str() == Some(thread)
            && let Some(candidate) = requested["turnId"].as_str()
        {
            if turn == Some(candidate) {
                interrupt = true;
            } else {
                self.early = true;
            }
        }
        if let Some((id, owner)) = &self.lookup
            && event["id"].as_u64() == Some(*id)
        {
            if turn == Some(owner.as_str()) {
                let list = event["result"]["data"]
                    .as_array()
                    .context("invalid pending interaction list")?;
                interrupt = list.iter().any(|item| {
                    item["threadId"].as_str() == Some(thread)
                        && item["turnId"].as_str() == turn
                        && item["status"] == "pending"
                });
            }
            self.lookup = None;
        }
        let Some(turn) = turn else { return Ok(false) };
        if self.stop_requested_for.as_deref() == Some(turn) {
            return Ok(false);
        }
        if interrupt {
            if client
                .send_if_open("turn/interrupt", json!({"threadId":thread, "turnId":turn}))?
                .is_some()
            {
                self.stop_requested_for = Some(turn.to_owned());
                return Ok(true);
            }
        } else if self.early && self.lookup.is_none() {
            self.early = false;
            self.lookup = client
                .send_if_open("areal/interaction/list", json!({"threadId":thread}))?
                .map(|id| (id, turn.to_owned()));
        }
        Ok(false)
    }
}

fn known(value: &Value, allowed: &[&'static str]) -> &'static str {
    allowed
        .iter()
        .copied()
        .find(|s| Some(*s) == value.as_str())
        .unwrap_or("unknown")
}

fn turn_failure(turn: &Value) -> String {
    let outcome = &turn["error"]["outcome"];
    let status = known(&turn["status"], &["failed", "interrupted"]);
    let code = known(
        &outcome["code"],
        &[
            "HARNESS_INTERRUPTED",
            "HARNESS_INTERNAL_ERROR",
            "AGENT_MAX_TURNS_EXCEEDED",
            "AGENT_RUN_TIMEOUT",
            "GOAL_PROGRESS_UNREPORTED",
            "GOAL_TOKEN_BUDGET",
            "LLM_CONTEXT_WINDOW_EXCEEDED",
            "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED",
            "LLM_RESPONSE_FAILED",
            "LLM_RESPONSE_TIMEOUT",
            "MODEL_PARAMETER_UNSUPPORTED",
            "MODEL_REQUEST_TOO_LARGE",
            "MODEL_SHARED_BUDGET_EXHAUSTED",
        ],
    );
    let mut message = format!("turn ended: {status}; outcome={code}");
    if let Some(reason) = areal_protocol::diagnostic_turn_reason(&outcome["details"]["reason"]) {
        message.push_str(&format!("; reason={reason}"));
    }
    if let Some(status) = outcome["details"]["httpStatus"]
        .as_u64()
        .filter(|s| (100..=599).contains(s))
    {
        message.push_str(&format!("; HTTP {status}"));
    }
    message
}

fn collect_agent_delta(
    item_id: Option<&str>,
    delta: &str,
    printed: &mut HashMap<String, usize>,
) -> String {
    if let Some(id) = item_id.filter(|id| !id.is_empty()) {
        *printed.entry(id.to_owned()).or_default() += delta.len();
    }
    if delta.is_empty() {
        String::new()
    } else {
        safe_text(delta)
    }
}

fn print_agent_delta(
    item_id: Option<&str>,
    delta: &str,
    printed: &mut HashMap<String, usize>,
) -> Result<()> {
    let chunk = collect_agent_delta(item_id, delta, printed);
    if !chunk.is_empty() {
        use std::io::Write;
        print!("{chunk}");
        std::io::stdout().flush()?;
    }
    Ok(())
}

fn collect_snapshot_turn_messages(turn: &Value, printed: &mut HashMap<String, usize>) -> String {
    let mut out = String::new();
    let Some(items) = turn["items"].as_array() else {
        return out;
    };
    for item in items {
        if item["type"] != "agentMessage" {
            continue;
        }
        let Some(text) = item["text"].as_str() else {
            continue;
        };
        let item_id = item["id"].as_str().unwrap_or("");
        let mut already = if item_id.is_empty() {
            0
        } else {
            printed.get(item_id).copied().unwrap_or(0)
        };
        if text.len() > already {
            while already < text.len() && !text.is_char_boundary(already) {
                already += 1;
            }
            if already < text.len() {
                out.push_str(&safe_text(&text[already..]));
            }
        }
        if !item_id.is_empty() {
            printed.insert(item_id.to_owned(), text.len().max(already));
        }
    }
    out
}

fn flush_snapshot_turn_messages(turn: &Value, printed: &mut HashMap<String, usize>) -> Result<()> {
    let missed = collect_snapshot_turn_messages(turn, printed);
    if !missed.is_empty() {
        use std::io::Write;
        print!("{missed}");
        std::io::stdout().flush()?;
    }
    Ok(())
}

async fn recovery_rpc(
    client: &mut Client,
    buffered: &mut VecDeque<Value>,
    method: &str,
    params: Value,
) -> Result<std::result::Result<Value, Value>> {
    let id = client.send(method, params)?;
    tokio::time::timeout(RECOVERY_RPC_TIMEOUT, async {
        loop {
            let event = client.recv().await?;
            if event.get("method").is_none() && event["id"].as_u64() == Some(id) {
                if let Some(error) = event.get("error") {
                    return Ok::<_, anyhow::Error>(Err(error.clone()));
                }
                return Ok(Ok(event["result"].clone()));
            }
            buffered.push_back(event);
        }
    })
    .await
    .with_context(|| format!("timed out waiting for {method} during stream recovery"))?
}

async fn observe_thread_for_recovery(
    client: &mut Client,
    buffered: &mut VecDeque<Value>,
    thread_id: &str,
) -> Result<Option<Value>> {
    // 优先使用无分页原子 observe（客户端与 Core 均支持 64 MiB 响应上限），确保快照与实时 delta 严格无缝衔接，
    // 避免有界分页截断 70k+ token 长 Turn 正文；仅在历史超过 64 MiB 返回 RESPONSE_TOO_LARGE 时降级到 bounded。
    match recovery_rpc(
        client,
        buffered,
        "areal/thread/observe",
        json!({"threadId":thread_id}),
    )
    .await?
    {
        Ok(snapshot) => Ok(Some(snapshot)),
        Err(error)
            if error["code"].as_i64() == Some(-32001)
                && error["data"]["reason"].as_str() == Some("RESPONSE_TOO_LARGE") =>
        {
            buffered.clear();
            match recovery_rpc(
                client,
                buffered,
                "areal/thread/observe",
                json!({"threadId":thread_id,"mode":"bounded","maxBytes":MAX_HISTORY_PAGE_BYTES}),
            )
            .await?
            {
                Ok(snapshot) => Ok(Some(snapshot)),
                Err(_) => Ok(None),
            }
        }
        Err(_) => Ok(None),
    }
}

async fn recover_turn_observation(
    client: &mut Client,
    reconnect: &mut ReconnectFn<'_>,
    (thread_id, turn_request_id): (&str, &str),
    target_turn: &mut Option<String>,
    interactions: &mut HeadlessInteractions,
    printed: &mut HashMap<String, usize>,
    buffered: &mut VecDeque<Value>,
) -> bool {
    // 观察连接掉线绝不重放写请求；只通过原 requestId 准入回执与原子 observe 快照恢复本轮监听。
    for delay_ms in RECONNECT_BACKOFF_MS {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        let Ok(mut next) = reconnect().await else {
            continue;
        };
        let mut next_buffered = VecDeque::new();
        let resolved_turn = if let Some(turn_id) = target_turn.clone() {
            Some(turn_id)
        } else {
            match recovery_rpc(
                &mut next,
                &mut next_buffered,
                "areal/request/read",
                json!({"threadId":thread_id,"requestId":turn_request_id}),
            )
            .await
            {
                Ok(Ok(receipts)) => {
                    let found = receipts["data"].as_array().and_then(|rows| {
                        rows.iter().find_map(|row| {
                            (row["method"] == "areal/turn/start"
                                && row["requestId"].as_str() == Some(turn_request_id))
                            .then(|| {
                                row["result"]["turnId"]
                                    .as_str()
                                    .or_else(|| row["result"]["turn"]["id"].as_str())
                                    .map(str::to_owned)
                            })
                            .flatten()
                        })
                    });
                    if found.is_none() {
                        next.close().await;
                        return false;
                    }
                    found
                }
                Ok(Err(_)) => {
                    next.close().await;
                    return false;
                }
                Err(_) => {
                    next.close().await;
                    continue;
                }
            }
        };
        let Some(turn_id) = resolved_turn else {
            next.close().await;
            return false;
        };
        next_buffered.clear();
        let snapshot =
            match observe_thread_for_recovery(&mut next, &mut next_buffered, thread_id).await {
                Ok(Some(snapshot)) => snapshot,
                Ok(None) => {
                    next.close().await;
                    return false;
                }
                Err(_) => {
                    next.close().await;
                    continue;
                }
            };
        if snapshot["thread"]["id"].as_str() != Some(thread_id) {
            next.close().await;
            return false;
        }
        let mut matched_turn = snapshot["thread"]["turns"]
            .as_array()
            .and_then(|turns| turns.iter().find(|t| t["id"].as_str() == Some(&turn_id)))
            .cloned();
        if matched_turn.is_none()
            && let Ok(Ok(full)) = recovery_rpc(
                &mut next,
                &mut next_buffered,
                "thread/read",
                json!({"threadId":thread_id,"includeTurns":true}),
            )
            .await
        {
            // thread/read 响应返回前到达的流式增量已包含在 full 快照内，剔除以防二次重印。
            next_buffered.retain(|ev| ev["method"] != "item/agentMessage/delta");
            matched_turn = full["thread"]["turns"]
                .as_array()
                .and_then(|turns| turns.iter().find(|t| t["id"].as_str() == Some(&turn_id)))
                .cloned();
        }
        let Some(turn) = matched_turn else {
            next.close().await;
            return false;
        };
        if flush_snapshot_turn_messages(&turn, printed).is_err() {
            next.close().await;
            return false;
        }
        *target_turn = Some(turn_id.clone());
        interactions.lookup = None;
        match turn["status"].as_str() {
            Some("completed" | "failed" | "interrupted") => {
                next_buffered.push_front(json!({
                    "method":"turn/completed",
                    "params":{"threadId":thread_id,"turn":turn}
                }));
            }
            Some("inProgress") => {
                let has_pending = snapshot["thread"]["desktop"]["interactions"]
                    .as_array()
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item["threadId"].as_str() == Some(thread_id)
                                && item["turnId"].as_str() == Some(&turn_id)
                                && item["status"] == "pending"
                        })
                    });
                if has_pending {
                    next_buffered.push_front(json!({
                        "method":"areal/interaction/requested",
                        "params":{"interaction":{"threadId":thread_id,"turnId":turn_id,"status":"pending"}}
                    }));
                } else {
                    interactions.early = true;
                }
            }
            _ => {
                next.close().await;
                return false;
            }
        }
        *buffered = next_buffered;
        std::mem::replace(client, next).close().await;
        return true;
    }
    false
}

#[cfg(test)]
pub(crate) async fn run(
    client: &mut Client,
    resume: Option<String>,
    input: Vec<Input>,
) -> Result<()> {
    run_with_profile(client, resume, input, None, false).await
}

#[cfg(test)]
pub(crate) async fn run_with_profile(
    client: &mut Client,
    resume: Option<String>,
    input: Vec<Input>,
    agent_profile: Option<VersionRef>,
    no_session_name: bool,
) -> Result<()> {
    run_with_profile_and_reconnect(client, resume, input, agent_profile, no_session_name, None)
        .await
}

pub(crate) async fn run_with_profile_and_reconnect(
    client: &mut Client,
    resume: Option<String>,
    input: Vec<Input>,
    agent_profile: Option<VersionRef>,
    no_session_name: bool,
    mut reconnect: Option<&mut ReconnectFn<'_>>,
) -> Result<()> {
    anyhow::ensure!(
        resume.is_none() || agent_profile.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    if no_session_name {
        // 能力检查先于会话创建；旧 Core 不能静默忽略显式选项。
        let capability = client.send("areal/capabilities", json!({}))?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let event = client.recv().await?;
                if event["id"] == capability {
                    anyhow::ensure!(
                        event["result"]["features"]["automaticSessionName"] == true,
                        "Core does not support --no-session-name; upgrade Core before submitting the task"
                    );
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await
        .context("timed out checking automatic session naming support")??;
    }
    let mut open_id = Some(match resume {
        Some(id) => client.send("areal/thread/observe", json!({"threadId":id}))?,
        None => match agent_profile {
            Some(profile) => client.send(
                "areal/thread/start",
                json!({"requestId":crate::goal_request_id(),"agentProfile":profile}),
            )?,
            None => client.send("thread/start", json!({}))?,
        },
    });
    let mut target_thread = None;
    let mut start_id = None;
    let mut turn_submitted = false;
    let mut start_request_id = None::<String>;
    let mut configure_id = None;
    let mut config_revision = None;
    let mut target_turn = None;
    let mut interactions = HeadlessInteractions::default();
    let mut printed_bytes = HashMap::<String, usize>::new();
    let mut buffered = VecDeque::<Value>::new();
    let mut total_reconnects = 0usize;
    loop {
        // Core owns the configured Turn and stream deadlines, including long tasks.
        let event = if let Some(queued) = buffered.pop_front() {
            queued
        } else {
            match client.recv().await {
                Ok(event) => event,
                Err(error) if turn_submitted => {
                    if total_reconnects < MAX_TOTAL_RECONNECTS
                        && let (Some(reconnect_fn), Some(thread_id), Some(req_id)) = (
                            reconnect.as_deref_mut(),
                            target_thread.as_deref(),
                            start_request_id.as_deref(),
                        )
                        && recover_turn_observation(
                            client,
                            reconnect_fn,
                            (thread_id, req_id),
                            &mut target_turn,
                            &mut interactions,
                            &mut printed_bytes,
                            &mut buffered,
                        )
                        .await
                    {
                        total_reconnects += 1;
                        open_id = None;
                        configure_id = None;
                        start_id = None;
                        continue;
                    }
                    bail!("{error}; turn outcome unknown; inspect the session before retrying")
                }
                Err(error) => return Err(error.into()),
            }
        };
        if let Some(error) = event.get("error") {
            bail!("{}", error["message"]);
        }
        let mut ready_to_start = false;
        if open_id.is_some() && event["id"].as_u64() == open_id {
            open_id = None;
            let thread = &event["result"]["thread"];
            let thread_id = thread["id"]
                .as_str()
                .context("missing thread id")?
                .to_owned();
            eprintln!("Thread: {thread_id}");
            if no_session_name {
                let config = &thread["desktop"]["configuration"];
                let revision = if config.is_null() {
                    areal_protocol::desktop::EffectiveConfig::default().revision
                } else {
                    config["revision"]
                        .as_u64()
                        .context("missing configuration revision")?
                };
                config_revision = Some(revision);
                if config["options"]["automaticSessionName"] != false {
                    // options 是完整替换；只改命名选择，保留已有权限与工具限制。
                    let mut options = if config["options"].is_null() {
                        json!({})
                    } else {
                        config["options"].clone()
                    };
                    options["automaticSessionName"] = json!(false);
                    configure_id = Some(client.send(
                        "areal/thread/configure",
                        json!({"requestId":crate::goal_request_id(),"threadId":thread_id,"expectedRevision":revision,"options":options}),
                    )?);
                } else {
                    ready_to_start = true;
                }
            } else {
                ready_to_start = true;
            }
            target_thread = Some(thread_id);
        }
        if configure_id.is_some() && event["id"].as_u64() == configure_id {
            configure_id = None;
            config_revision = Some(
                event["result"]["revision"]
                    .as_u64()
                    .context("missing configuration revision")?,
            );
            ready_to_start = true;
        }
        if ready_to_start {
            let req_id = crate::goal_request_id();
            let mut params = json!({"requestId":req_id,"threadId":target_thread,"input":input,"interactionMode":"headless"});
            if let Some(revision) = config_revision {
                // 配置被其他客户端改动时由 Core 拒绝本次提交，不自行重试。
                params["expectedConfigRevision"] = json!(revision);
            }
            start_request_id = Some(req_id);
            start_id = Some(client.send("areal/turn/start", params)?);
            turn_submitted = true;
        }
        if start_id.is_some() && event["id"].as_u64() == start_id {
            start_id = None;
            target_turn = Some(
                event["result"]["turn"]["id"]
                    .as_str()
                    .context("missing turn id")?
                    .to_owned(),
            );
        }
        if turn_submitted {
            interactions.receive(
                client,
                &event,
                target_thread.as_deref(),
                target_turn.as_deref(),
            )?;
        }
        // resume 可以交付旧 Turn 的增量；只接受本次 start 响应确定的 Turn。
        let event_turn = event["params"]["turnId"]
            .as_str()
            .or_else(|| event["params"]["turn"]["id"].as_str());
        if target_turn.is_none()
            || event["params"]["threadId"].as_str() != target_thread.as_deref()
            || event_turn != target_turn.as_deref()
        {
            continue;
        }
        if event["method"] == "item/agentMessage/delta" {
            print_agent_delta(
                event["params"]["itemId"].as_str(),
                event["params"]["delta"].as_str().unwrap_or(""),
                &mut printed_bytes,
            )?;
        }
        if event["method"] == "areal/item/agentMedia/available" {
            println!(
                "\nMedia: {}",
                event["params"]["item"]["media"]["uri"]
                    .as_str()
                    .unwrap_or("unavailable")
            );
        }
        if event["method"] == "turn/completed" {
            println!();
            let turn = &event["params"]["turn"];
            if turn["status"] != "completed" {
                let failure = turn_failure(turn);
                if interactions.stop_requested_for.as_deref() == target_turn.as_deref()
                    && turn["status"] == "interrupted"
                {
                    // 请求入队不等于 Core 因它停止；保留本次 Turn 的权威原因。
                    bail!(
                        "{failure}; an interaction required input and this client requested a stop. Use interactive TUI/Web if input is still needed."
                    );
                }
                bail!("{failure}");
            }
            return Ok(());
        }
    }
}

async fn recover_goal_observation(
    client: &mut Client,
    reconnect: &mut ReconnectFn<'_>,
    (thread_id, create_request_id): (&str, &str),
    goal_id: &mut Option<String>,
    get_id: &mut Option<u64>,
    (interactions, baseline_turns, printed): (
        &mut HeadlessInteractions,
        &HashSet<String>,
        &mut HashMap<String, usize>,
    ),
    buffered: &mut VecDeque<Value>,
) -> bool {
    for delay_ms in RECONNECT_BACKOFF_MS {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        let Ok(mut next) = reconnect().await else {
            continue;
        };
        let mut next_buffered = VecDeque::new();
        let resolved_goal = if let Some(id) = goal_id.clone() {
            Some(id)
        } else {
            match recovery_rpc(
                &mut next,
                &mut next_buffered,
                "areal/request/read",
                json!({"threadId":thread_id,"requestId":create_request_id}),
            )
            .await
            {
                Ok(Ok(receipts)) => {
                    let found = receipts["data"].as_array().and_then(|rows| {
                        rows.iter().find_map(|row| {
                            (row["method"] == "areal/goal/create"
                                && row["requestId"].as_str() == Some(create_request_id))
                            .then(|| {
                                row["result"]["goal"]["id"]
                                    .as_str()
                                    .or_else(|| row["result"]["goalId"].as_str())
                                    .map(str::to_owned)
                            })
                            .flatten()
                        })
                    });
                    if found.is_none() {
                        next.close().await;
                        return false;
                    }
                    found
                }
                Ok(Err(_)) => {
                    next.close().await;
                    return false;
                }
                Err(_) => {
                    next.close().await;
                    continue;
                }
            }
        };
        let Some(expected_goal_id) = resolved_goal else {
            next.close().await;
            return false;
        };
        next_buffered.clear();
        let snapshot = match observe_thread_for_recovery(&mut next, &mut next_buffered, thread_id)
            .await
        {
            Ok(Some(snapshot)) if snapshot["thread"]["id"].as_str() == Some(thread_id) => snapshot,
            Ok(_) => {
                next.close().await;
                return false;
            }
            Err(_) => {
                next.close().await;
                continue;
            }
        };
        if let Some(turns) = snapshot["thread"]["turns"].as_array() {
            for turn in turns {
                if turn["id"]
                    .as_str()
                    .is_some_and(|id| !baseline_turns.contains(id))
                    && flush_snapshot_turn_messages(turn, printed).is_err()
                {
                    next.close().await;
                    return false;
                }
            }
        }
        let goal_view = match recovery_rpc(
            &mut next,
            &mut next_buffered,
            "areal/goal/get",
            json!({"threadId":thread_id}),
        )
        .await
        {
            Ok(Ok(view)) => view,
            Ok(Err(_)) => {
                next.close().await;
                return false;
            }
            Err(_) => {
                next.close().await;
                continue;
            }
        };
        *goal_id = Some(expected_goal_id.clone());
        *get_id = None;
        interactions.lookup = None;
        if goal_view["goal"].is_null() {
            next_buffered.push_front(json!({
                "method":"areal/goal/cleared",
                "params":{"threadId":thread_id,"goalId":expected_goal_id}
            }));
        } else if goal_view["goal"]["id"].as_str() == Some(&expected_goal_id) {
            if goal_view["goal"]["activeTurnId"].is_string() {
                interactions.early = true;
            }
            next_buffered.push_front(json!({
                "method":"areal/goal/updated",
                "params":goal_view
            }));
        } else {
            next.close().await;
            return false;
        }
        *buffered = next_buffered;
        std::mem::replace(client, next).close().await;
        return true;
    }
    false
}

#[cfg(test)]
pub(crate) async fn goal_with_profile(
    client: &mut Client,
    resume: Option<String>,
    objective: String,
    token_budget: Option<u64>,
    agent_profile: Option<VersionRef>,
) -> Result<()> {
    goal_with_profile_and_reconnect(client, resume, objective, token_budget, agent_profile, None)
        .await
}

pub(crate) async fn goal_with_profile_and_reconnect(
    client: &mut Client,
    resume: Option<String>,
    objective: String,
    token_budget: Option<u64>,
    agent_profile: Option<VersionRef>,
    mut reconnect: Option<&mut ReconnectFn<'_>>,
) -> Result<()> {
    anyhow::ensure!(
        resume.is_none() || agent_profile.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    let mut start = Some(match resume {
        Some(id) => client.send("areal/thread/observe", json!({"threadId":id}))?,
        None => match agent_profile {
            Some(profile) => client.send(
                "areal/thread/start",
                json!({"requestId":crate::goal_request_id(),"agentProfile":profile}),
            )?,
            None => client.send("thread/start", json!({}))?,
        },
    });
    let mut thread_id = None;
    let mut create = None;
    let mut goal_submitted = false;
    let mut create_request_id = None::<String>;
    let mut get = None;
    let mut goal_id = None;
    let mut active_turn = None;
    let mut sequence = 0;
    let mut interactions = HeadlessInteractions::default();
    let mut baseline_turns = HashSet::<String>::new();
    let mut printed_bytes = HashMap::<String, usize>::new();
    let mut buffered = VecDeque::<Value>::new();
    let mut total_reconnects = 0usize;
    loop {
        let event = if let Some(queued) = buffered.pop_front() {
            queued
        } else {
            match client.recv().await {
                Ok(event) => event,
                Err(error) if goal_submitted => {
                    if total_reconnects < MAX_TOTAL_RECONNECTS
                        && let (Some(reconnect_fn), Some(tid), Some(req_id)) = (
                            reconnect.as_deref_mut(),
                            thread_id.as_deref(),
                            create_request_id.as_deref(),
                        )
                        && recover_goal_observation(
                            client,
                            reconnect_fn,
                            (tid, req_id),
                            &mut goal_id,
                            &mut get,
                            (&mut interactions, &baseline_turns, &mut printed_bytes),
                            &mut buffered,
                        )
                        .await
                    {
                        total_reconnects += 1;
                        start = None;
                        create = None;
                        continue;
                    }
                    bail!("{error}; goal outcome unknown; inspect the Goal before retrying")
                }
                Err(error) => return Err(error.into()),
            }
        };
        if let Some(error) = event.get("error") {
            bail!("{}", error["message"]);
        }
        if start.is_some() && event["id"].as_u64() == start {
            start = None;
            let thread = &event["result"]["thread"];
            if let Some(turns) = thread["turns"].as_array() {
                for turn in turns {
                    if let Some(tid) = turn["id"].as_str() {
                        baseline_turns.insert(tid.to_owned());
                    }
                }
            }
            let id = thread["id"]
                .as_str()
                .context("missing thread id")?
                .to_owned();
            eprintln!("Thread: {id}");
            let req_id = crate::goal_request_id();
            create_request_id = Some(req_id.clone());
            create = Some(client.send("areal/goal/create",json!({"threadId":id,"requestId":req_id,"expectedRevision":thread["goals"]["revision"].as_u64().unwrap_or(0),"objective":objective.clone(),"tokenBudget":token_budget,"interactionMode":"headless"}))?);
            goal_submitted = true;
            thread_id = Some(id);
        }
        let created = create.is_some() && event["id"].as_u64() == create;
        if created {
            create = None;
            goal_id = Some(
                event["result"]["goal"]["id"]
                    .as_str()
                    .context("missing Goal id")?
                    .to_owned(),
            );
            get = client.send_if_open("areal/goal/get", json!({"threadId":thread_id}))?;
        }
        let fetched = get.is_some() && event["id"].as_u64() == get;
        if fetched {
            get = None;
        }
        let view = if fetched || created {
            &event["result"]
        } else {
            &event["params"]
        };
        let is_goal_view = (fetched || created || event["method"] == "areal/goal/updated")
            && thread_id.is_some()
            && view["threadId"].as_str() == thread_id.as_deref()
            && goal_id.is_some()
            && view["goal"]["id"].as_str() == goal_id.as_deref();
        if is_goal_view {
            let next = view["eventSequence"].as_u64().unwrap_or(0);
            if next < sequence {
                continue;
            }
            sequence = next;
            active_turn = view["goal"]["activeTurnId"].as_str().map(str::to_owned);
        }
        if goal_submitted
            && interactions.receive(client, &event, thread_id.as_deref(), active_turn.as_deref())?
        {
            eprintln!("Interaction required; interrupting. Resume with interactive TUI/Web.");
        }
        if view["threadId"].as_str() != thread_id.as_deref() {
            continue;
        }
        if event["method"] == "areal/goal/cleared" && view["goalId"].as_str() == goal_id.as_deref()
        {
            bail!("goal was cleared by another client");
        }
        if event["method"] == "item/agentMessage/delta" {
            print_agent_delta(
                view["itemId"].as_str(),
                view["delta"].as_str().unwrap_or(""),
                &mut printed_bytes,
            )?;
        }
        if is_goal_view
            && view["goal"]["status"] != "active"
            && view["goal"]["activeTurnId"].is_null()
        {
            if view["goal"]["status"] == "completed" {
                println!("\nGoal: {}", view["goal"]);
                return Ok(());
            }
            let status = known(
                &view["goal"]["status"],
                &["paused", "blocked", "budgetLimited", "failed"],
            );
            let reason = known(
                &view["goal"]["reason"],
                &[
                    "user",
                    "usageUnknown",
                    "progressUnreported",
                    "goalBudget",
                    "GOAL_TOKEN_BUDGET",
                    "GOAL_TIME_BUDGET",
                ],
            );
            bail!("goal stopped: {status}; reason={reason}");
        }
    }
}

#[cfg(test)]
mod interaction_identity_tests;
#[cfg(test)]
mod tests;
