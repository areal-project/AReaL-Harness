use super::*;
use std::collections::VecDeque;

pub(super) async fn connect(local: &local::Local) -> Result<Rpc> {
    let rpc = Rpc::connect(&local.endpoint, &local.token).await?;
    rpc.call(
        "initialize",
        json!({"clientInfo":{"name":"areal-claude-cli","version":env!("CARGO_PKG_VERSION")}}),
    )
    .await?;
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

pub(super) async fn observe(local: &local::Local, session: &str) -> Result<(Rpc, Value)> {
    let rpc = connect(local).await?;
    // 在一次 Core 操作中同时建立订阅和完整基线；不调用 resume，也不接管工具宿主。
    let snapshot = rpc
        .call("areal/thread/observe", json!({"threadId":session}))
        .await?;
    Ok((rpc, snapshot))
}

// 断流时仍运行的轮可能有冷页；迟到的完成通知只含热后缀，必须读全原轮再投影结果。
pub(super) async fn completed_turn(rpc: &Rpc, session: &str, turn: &str) -> Result<Value> {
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
