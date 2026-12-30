use super::*;
use std::collections::VecDeque;

mod history;

pub(super) async fn connect(local: &local::Local, include_native_events: bool) -> Result<Rpc> {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut backoff = Duration::from_millis(50);
    let rpc = loop {
        let (endpoint, token) = local.current_endpoint_and_token().await?;
        match Rpc::connect(&endpoint, &token).await {
            Ok(rpc) => break rpc,
            Err(error) if local.is_managed() && std::time::Instant::now() < deadline => {
                let _ = error;
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_millis(250));
            }
            Err(error) => return Err(error),
        }
    };
    let init = if include_native_events {
        json!({"clientInfo":{"name":"areal-claude-cli","version":env!("CARGO_PKG_VERSION")}})
    } else {
        json!({
            "clientInfo":{"name":"areal-claude-cli","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{
                "optOutNotificationMethods":[
                    "item/reasoning/textDelta",
                    "item/reasoning/summaryTextDelta"
                ]
            }
        })
    };
    rpc.call("initialize", init).await?;
    rpc.send(json!({"method":"initialized","params":{}}))
        .await?;
    Ok(rpc)
}

pub(super) struct Baseline {
    pub(super) known: BTreeSet<String>,
    pub(super) active: Option<String>,
    pub(super) events: VecDeque<Value>,
    pub(super) open_interactions: BTreeMap<String, Value>,
}

fn admissions(
    thread: &Value,
    accepted: &BTreeSet<String>,
    queued: &BTreeSet<String>,
) -> Result<(BTreeSet<String>, bool)> {
    let mut known = accepted.clone();
    let mut waiting = false;
    if !queued.is_empty() {
        let queue = thread["desktop"]["queue"]["items"]
            .as_array()
            .context("queue receipt unavailable")?;
        for id in queued {
            let item = queue
                .iter()
                .find(|q| q["id"] == *id)
                .context("accepted queue receipt missing")?;
            if let Some(turn_id) = item["turnId"].as_str() {
                ensure!(
                    matches!(
                        item["status"].as_str(),
                        Some("running" | "completed" | "failed" | "cancelled")
                    ),
                    "accepted input no longer has an independent turn receipt"
                );
                known.insert(turn_id.to_owned());
            } else {
                ensure!(
                    item["status"] == "pending" && thread["desktop"]["queue"]["paused"] != true,
                    "accepted input is no longer scheduled; inspect the durable queue"
                );
                waiting = true;
            }
        }
    }
    Ok((known, waiting))
}

pub(super) fn has_bounded_history(caps: &Value) -> bool {
    caps["features"]["boundedObservation"] == true && caps["features"]["boundedHistory"] == true
}
// Rpc 当前保留完整服务端 JSON 错误。只接受结构化 reason，不能把鉴权/超时等错误当作分页预算不足。
pub(super) fn baseline_budget_error(error: &anyhow::Error) -> bool {
    error
        .to_string()
        .strip_prefix("Core: ")
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .is_some_and(|v| v["data"]["reason"] == "HISTORY_BUDGET_TOO_SMALL")
}
pub(super) fn observation_params(session: &str) -> Value {
    json!({"threadId":session,"mode":"bounded","maxBytes":areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES})
}
pub(super) fn remember_start(anchors: &mut BTreeMap<String, String>, turn: &Value) {
    if let (Some(id), Some(item)) = (turn["id"].as_str(), turn["items"].get(0))
        && item["type"] == "userMessage"
        && let Some(first) = item["id"].as_str()
    {
        anchors
            .entry(id.to_owned())
            .or_insert_with(|| first.to_owned());
    }
}
pub(super) fn complete_hot(turn: &Value, anchor: Option<&String>) -> bool {
    anchor.is_some_and(|id| {
        turn["items"]
            .get(0)
            .is_some_and(|first| first["type"] == "userMessage" && first["id"] == id.as_str())
    })
}

pub(super) fn reconcile(
    snapshot: &Value,
    session: &str,
    accepted: &BTreeSet<String>,
    queued: &BTreeSet<String>,
    settled: &BTreeSet<String>,
) -> Result<Baseline> {
    let thread = &snapshot["thread"];
    ensure!(
        thread["id"] == session,
        "Core observation belongs to another thread"
    );
    let (known, waiting) = admissions(thread, accepted, queued)?;
    let mut events = VecDeque::new();
    let mut active = None;
    let mut found = BTreeSet::new();
    for t in thread["turns"]
        .as_array()
        .context("turn receipts unavailable")?
    {
        let Some(id) = t["id"]
            .as_str()
            .filter(|id| known.contains(*id) && !settled.contains(*id))
        else {
            continue;
        };
        ensure!(found.insert(id.to_owned()), "duplicate turn receipt");
        match t["status"].as_str() {
            Some("completed" | "failed" | "interrupted") => {
                ensure!(t["items"].is_array(), "turn result unavailable");
                events.push_back(
                    json!({"method":"turn/completed","params":{"threadId":session,"turn":t}}),
                );
            }
            Some("inProgress") => {
                ensure!(
                    active.replace(id.to_owned()).is_none(),
                    "ambiguous active turn"
                );
            }
            _ => bail!("unknown turn status"),
        }
    }
    // 只按本客户端已持有的准入/队列回执对账，不能用最后一轮推测原操作结果。
    ensure!(
        known.difference(settled).all(|id| found.contains(id)) && (!found.is_empty() || waiting),
        "original accepted turn unavailable"
    );
    let mut open_interactions = BTreeMap::new();
    if let Some(items) = thread["desktop"]["interactions"].as_array() {
        for r in items {
            if r["status"] == "pending"
                && r["threadId"] == session
                && r["turnId"]
                    .as_str()
                    .is_some_and(|id| active.as_deref() == Some(id))
            {
                let id = r["requestId"]
                    .as_str()
                    .context("invalid interaction receipt")?;
                open_interactions.insert(id.to_owned(), r.clone());
            }
        }
    }
    Ok(Baseline {
        known,
        active,
        events,
        open_interactions,
    })
}

pub(super) async fn observe(
    local: &local::Local,
    session: &str,
    bounded: bool,
    include_native_events: bool,
) -> Result<(Rpc, Value)> {
    let rpc = connect(local, include_native_events).await?;
    // 订阅与基线在 Core 内原子建立；不接管工具宿主。
    let snapshot = rpc
        .call(
            "areal/thread/observe",
            if bounded {
                observation_params(session)
            } else {
                json!({"threadId":session})
            },
        )
        .await?;
    Ok((rpc, snapshot))
}

pub(super) struct Tracked<'a> {
    pub(super) accepted: &'a BTreeSet<String>,
    pub(super) queued: &'a BTreeSet<String>,
    pub(super) settled: &'a BTreeSet<String>,
    pub(super) anchors: &'a BTreeMap<String, String>,
}
pub(super) async fn recover(
    rpc: &Rpc,
    mut snapshot: Value,
    session: &str,
    tracked: Tracked<'_>,
    native: bool,
    bounded: bool,
) -> Result<Baseline> {
    let Tracked {
        accepted,
        queued,
        settled,
        anchors,
    } = tracked;
    ensure!(
        snapshot["thread"]["id"] == session,
        "Core observation belongs to another thread"
    );
    if bounded {
        let (known, _) = admissions(&snapshot["thread"], accepted, queued)?;
        let wanted = known.difference(settled).cloned().collect();
        let (turns, window) = (
            snapshot["thread"]["turns"].take(),
            snapshot["history"].take(),
        );
        snapshot["thread"]["turns"] = Value::Array(
            history::read(rpc, session, wanted, anchors, native, Some((turns, window))).await?,
        );
    }
    reconcile(&snapshot, session, accepted, queued, settled)
}

pub(super) async fn completed_turn(
    rpc: &Rpc,
    session: &str,
    turn: &str,
    anchors: &BTreeMap<String, String>,
    native: bool,
    bounded: bool,
) -> Result<Value> {
    if bounded {
        let mut turns = history::read(
            rpc,
            session,
            BTreeSet::from([turn.to_owned()]),
            anchors,
            native,
            None,
        )
        .await?;
        let result = turns.pop().context("original turn receipt missing")?;
        ensure!(
            result["id"] == turn
                && matches!(
                    result["status"].as_str(),
                    Some("completed" | "failed" | "interrupted")
                ),
            "original turn is not settled"
        );
        return Ok(result);
    }
    // 旧 Core 没有有界历史能力，只能读取其完整原轮回执；超限时仍保留 UNKNOWN。
    let snapshot = rpc
        .call(
            "thread/read",
            json!({"threadId":session,"includeTurns":true}),
        )
        .await?;
    let result = reconcile(
        &snapshot,
        session,
        &BTreeSet::from([turn.to_owned()]),
        &BTreeSet::new(),
        &BTreeSet::new(),
    )?;
    let event = result
        .events
        .into_iter()
        .next()
        .context("original turn is not settled")?;
    Ok(event["params"]["turn"].clone())
}

fn retryable_completion_read_error(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    text.starts_with("Core RPC ")
        || text.starts_with("Core response deadline")
        || text == "history snapshot changed"
        || text
            .strip_prefix("Core: ")
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .is_some_and(|v| v["data"]["reason"] == "HISTORY_CURSOR_STALE")
}

#[expect(
    clippy::too_many_arguments,
    reason = "重新观察需保留原轮次锚点和累计重连预算"
)]
pub(super) async fn completed_turn_with_reobserve(
    rpc: &mut Rpc,
    local: &local::Local,
    session: &str,
    turn: &str,
    anchors: &BTreeMap<String, String>,
    native: bool,
    bounded: bool,
    total_reconnects: &mut u8,
) -> Result<Value> {
    match completed_turn(rpc, session, turn, anchors, native, bounded).await {
        Ok(receipt) => Ok(receipt),
        Err(first_error)
            if *total_reconnects < 32 && retryable_completion_read_error(&first_error) =>
        {
            *total_reconnects += 1;
            let (new_rpc, snapshot) = tokio::time::timeout(
                Duration::from_secs(10),
                observe(local, session, bounded, native),
            )
            .await
            .with_context(|| {
                format!(
                    "Core observation timed out after completion read disconnect ({first_error:#})"
                )
            })?
            .with_context(|| {
                format!("Core reconnect failed after completion read disconnect ({first_error:#})")
            })?;
            ensure!(
                snapshot["thread"]["id"] == session,
                "Core observation belongs to another thread"
            );
            let receipt = completed_turn(&new_rpc, session, turn, anchors, native, bounded).await?;
            *rpc = new_rpc;
            Ok(receipt)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_only_admitted_turns_and_keeps_unknown() {
        let accepted = BTreeSet::from(["a".into()]);
        let queued = BTreeSet::from(["q1".into()]);
        let snapshot = json!({"thread":{"id":"t","turns":[{"id":"other","status":"completed","items":[]},{"id":"a","status":"completed","items":[]},{"id":"b","status":"inProgress"}],"desktop":{"queue":{"items":[{"id":"q1","turnId":"b","status":"running"}]}}}});
        let res = reconcile(&snapshot, "t", &accepted, &queued, &BTreeSet::new()).unwrap();
        assert_eq!(res.events.len(), 1);
        assert_eq!(res.events[0]["params"]["turn"]["id"], "a");
        assert_eq!(res.active.as_deref(), Some("b"));
        assert!(reconcile(&snapshot, "wrong", &accepted, &queued, &BTreeSet::new()).is_err());
        assert!(
            reconcile(
                &snapshot,
                "t",
                &BTreeSet::from(["missing".into()]),
                &queued,
                &BTreeSet::new()
            )
            .is_err()
        );
        let res = reconcile(&snapshot, "t", &accepted, &queued, &accepted).unwrap();
        assert!(res.events.is_empty());
        let mut steered = snapshot;
        steered["thread"]["desktop"]["queue"]["items"][0]["status"] = json!("steered");
        assert!(reconcile(&steered, "t", &accepted, &queued, &BTreeSet::new()).is_err());
    }
}

#[cfg(test)]
#[path = "recovery/history_tests.rs"]
mod history_tests;
