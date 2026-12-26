use super::*;

// 与原回执在同一个原子文件中提交，避免主操作与旁记录的崩溃窗口。
pub(in crate::server) fn tombstone(op: &Operation) -> Result<Value> {
    let r = &op.receipt;
    let mut targets = Vec::new();
    for t in r["projects"].as_array().context("missing stop targets")? {
        let reply = &t["receipt"];
        let verified = t["dispatch"] == "started" && ReceiptState::settled(ReceiptState::of(reply));
        if verified {
            ensure!(
                ["projectId", "serviceId", "serviceGeneration", "requestId"]
                    .iter()
                    .all(|k| t[*k].is_string() && t[*k] == reply[*k])
                    && reply["strategy"] == r["strategy"],
                "stop child identity changed"
            );
        }
        let phase = match t["dispatch"].as_str() {
            Some("notStarted") => "undispatched",
            Some("started") if verified => "replied",
            Some("started") => "dispatched",
            _ => anyhow::bail!("unknown stop dispatch"),
        };
        targets.push(json!({"project_id":t["projectId"],"service_id":t["serviceId"],
            "service_generation":t["serviceGeneration"],"child_request_id":t["requestId"],"strategy":r["strategy"],
            "dispatch_phase":phase,"verified_reply":verified.then_some(reply)}));
    }
    Ok(
        json!({"parent_request_id":r["requestId"],"method":"host.stop","strategy":r["strategy"],
        "input_digest":op.digest,"boot_uuid":r["generation"],"targets":targets,
        "preparation":{"pending":r["preparationPending"]==true,"interrupted":r["preparationInterrupted"]==true},
        "relay":r["localRelay"],"outcome":if completed_stop(r) {"completed"} else if proven_refusal(r) {"refused"} else {"unknown_historical"}}),
    )
}
pub(in crate::server) fn validate(op: &Operation) -> Result<()> {
    if let Some(saved) = op.evidence.get("stopTombstone") {
        ensure!(*saved == tombstone(op)?, "stop tombstone mismatch");
    }
    Ok(())
}
