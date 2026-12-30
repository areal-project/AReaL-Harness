//! 同一次核查只向已认证 Host 查询，或独占原目录锁读取操作文件。绝不重发写入。
use super::*;

enum Source<'a> {
    Live(&'a Live),
    Offline(&'a Path, std::fs::File),
}

impl<'a> Source<'a> {
    async fn open(item: &'a Anchor, live: Option<&'a Live>) -> Result<Self> {
        if let Some(live) = live {
            ensure!(item.same_host(live), "Host identity changed");
            return Ok(Self::Live(live));
        }
        let lock = offline_lock(&item.home)?.context("missing Host lock")?;
        ensure!(
            storage::read::<String>(&item.home.join("host/identity.json"))?
                == item.target_host_id.to_string(),
            "Host identity changed"
        );
        Ok(Self::Offline(&item.home, lock))
    }

    async fn read(&self, id: &str) -> Result<Value> {
        wire::request_id(id)?;
        match self {
            Self::Live(live) => Ok(live.client.operation(id).await?.unwrap_or(Value::Null)),
            Self::Offline(home, lock) => {
                storage::check_lock_identity(lock, &home.join("host.lock"))?;
                // 这里只查 Host 操作，不进入 operation_offline 的迁移、日志或凭据后备读取入口。
                let Some(record) =
                    storage::read_optional::<Value>(&wire::operation_path(home, id))?
                else {
                    return Ok(Value::Null);
                };
                let receipt = record["receipt"].clone();
                let snapshot = if receipt["method"] == "host.stop"
                    && !receipt["projects"].is_array()
                    && !areal_local_service::inventory::tracked(home)?
                {
                    storage::read_optional(&home.join("host/stop.json"))?
                } else {
                    None
                };
                Ok(crate::restore_host_stop(receipt, snapshot))
            }
        }
    }
}

fn matches_identity(item: &Anchor, receipt: &Value, id: &str) -> bool {
    receipt["version"] == VERSION
        && receipt["hostId"] == item.target_host_id.to_string()
        && receipt["generation"] == item.target_generation.to_string()
        && receipt["requestId"] == id
}

fn state(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some(
            "acceptedPending"
                | "admissionUnknown"
                | "blocked"
                | "partial"
                | "settlementIncomplete"
                | "completed"
        )
    )
}

fn valid_stop(item: &Anchor, receipt: &Value, id: &str) -> bool {
    matches_identity(item, receipt, id)
        && receipt.get("method").is_none_or(|m| m == "host.stop")
        && receipt["strategy"] == json!(item.strategy)
        && state(&receipt["state"])
        && (receipt["state"] != "completed" || crate::completed_stop(receipt))
        && receipt.get("blocker").is_none_or(|b| {
            receipt["state"] == "blocked"
                && receipt["hostBlocked"] == true
                && receipt["projects"] == json!([])
                && b["blockerRequestId"] != id
                && [
                    "projectId",
                    "method",
                    "blockerRequestId",
                    "generation",
                    "stage",
                ]
                .iter()
                .all(|k| b[*k].as_str().is_some_and(|s| !s.is_empty()))
        })
        && receipt["projects"].as_array().is_some_and(|targets| {
            targets.iter().all(|target| {
                let keys = ["projectId", "serviceId", "serviceGeneration", "requestId"];
                matches!(target["dispatch"].as_str(), Some("started" | "notStarted"))
                    && keys
                        .iter()
                        .all(|key| target[*key].as_str().is_some_and(|s| !s.is_empty()))
                    && target.get("receipt").is_none_or(|r| {
                        r["version"] == VERSION
                            && state(&r["state"])
                            && r["strategy"] == receipt["strategy"]
                            && keys.iter().all(|key| r[*key] == target[*key])
                            && r.get("message").is_none_or(Value::is_string)
                    })
            })
        })
}

fn inspect_blocker(item: &Anchor, b: &mut Value, original: &Value) {
    let method = original.get("method").and_then(Value::as_str).unwrap_or(
        if original["projects"].is_array() {
            "host.stop"
        } else {
            "project.stop"
        },
    );
    if original["version"] != VERSION
        || original["requestId"] != b["blockerRequestId"]
        || b["generation"] == "unknown"
        || original
            .get("generation")
            .unwrap_or(&original["serviceGeneration"])
            != &b["generation"]
        || (method != "project.stop" || original.get("hostId").is_some())
            && original["hostId"] != item.target_host_id.to_string()
        || b["method"] != method
        || !state(&original["state"])
        || if method == "host.stop" {
            !original["projects"]
                .as_array()
                .is_some_and(|p| p.iter().any(|t| t["projectId"] == b["projectId"]))
        } else {
            original["projectId"] != b["projectId"]
        }
    {
        return;
    }
    b["state"] = original["state"].clone();
    b["reason"] = if original["state"] == "blocked" && original["error"]["code"].is_string() {
        original["error"]["code"].clone()
    } else {
        original["state"].clone()
    };
}

fn phase(state: &Value) -> Value {
    if state.is_null() || state == "admissionUnknown" {
        json!("admissionUnconfirmed")
    } else {
        state.clone()
    }
}

pub(super) fn view(item: &Anchor, receipt: &Value, outcome: &str) -> Value {
    let targets: Vec<_> = receipt["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|t| {
            let mut target =
                json!({"projectId":t["projectId"],"phase":phase(&t["receipt"]["state"])});
            if t["receipt"]["message"].is_string() {
                target["message"] = t["receipt"]["message"].clone();
            }
            target
        })
        .collect();
    let mut operation = json!({"requestId":item.request_id,"kind":"stopHost","phase":phase(&receipt["state"]),"targets":targets});
    if let Some(blocker) = receipt.get("blocker") {
        operation["blocker"] = blocker.clone();
        operation["blocker"]["reason"] = json!(if blocker["stage"] == "preparing" {
            "preparing"
        } else {
            "admissionUnknown"
        });
    }
    json!({"requestId":item.request_id,"targetHostId":item.target_host_id,"targetGeneration":item.target_generation,
        "intent":item.intent,"strategy":item.strategy,"outcome":outcome,"stopped":outcome=="stopped",
        "settled":matches!(outcome,"stopped"|"restarted"|"blocked"|"released"),
        "operation":operation,"receipt":receipt})
}

pub(super) fn matches_preparation(item: &Anchor, update: &Update, op: &Value) -> bool {
    matches_identity(item, op, &update.prepare_id.to_string())
        && op["method"] == "host.update"
        && op["action"] == "prepare"
        && op["targetVersion"] == update.version
        && matches!(op["state"].as_str(), Some("prepared" | "blocked"))
}

pub(super) fn preparation_refusal(item: &Anchor, receipt: &Value) -> Value {
    let mut result = refusal(item);
    result["receipt"] = receipt.clone();
    if let Some(blocker) = receipt.get("blocker") {
        result["blocker"] = blocker.clone();
    }
    result
}

pub(super) async fn reconcile(
    item: &Anchor,
    live: Option<&Live>,
    direct: Option<Value>,
) -> Result<Value> {
    let id = item.request_id.to_string();
    let source = Source::open(item, live).await?;
    let op = match direct {
        Some(value) => value,
        None => source.read(&id).await?,
    };
    let mut stop_id = id.clone();
    let mut rejected = false;
    let receipt = if let Some(update) = &item.update {
        if update.action == "handover" {
            // `C2` Branch 2: first-transition launcher handover of an older un-staged running Host.
            // `item.request_id` directly names the generation-bound `host.stop` operation.
            if op.is_null() {
                if let Some(live) = live
                    && live.client.identity().generation == item.target_generation.to_string()
                {
                    ensure!(
                        live.stop_state().await? == "attachable",
                        "handover stop unconfirmed"
                    );
                    return Ok(refusal(item));
                }
                return Ok(view(item, &Value::Null, "UNKNOWN"));
            }
            ensure!(
                valid_stop(item, &op, &id),
                wire::error("LIFECYCLE_RECEIPT_INVALID", "invalid original stop receipt")
            );
            if crate::settled_refusal(&op) {
                let mut result = view(item, &op, "blocked");
                if let Some(blocker) = op["blocker"]["blockerRequestId"].as_str()
                    && let Ok(original) = source.read(blocker).await
                {
                    inspect_blocker(item, &mut result["operation"]["blocker"], &original);
                }
                return Ok(result);
            }
            if !crate::completed_stop(&op) {
                return Ok(view(item, &op, "UNKNOWN"));
            }
            // Exact stop receipt is completed. Wait until a verified staged successor generation is live;
            // while offline (between `host.lock` release and successor launch), report `handoverReady`
            // (`settled == false`) so `recover_dispatch` performs the staged launch.
            let Some(next) = live.filter(|l| {
                l.client.identity().generation != item.target_generation.to_string()
            }) else {
                let mut pending_view = view(item, &op, "UNKNOWN");
                pending_view["handoverStopCompleted"] = json!(true);
                return Ok(pending_view);
            };
            ensure!(
                next.client.identity().generation != item.target_generation.to_string()
                    && next.hello["runtimeVersion"] == update.version
                    && next.hello["bundleDigest"] == update.digest
                    && next.hello["stagedRuntime"] == true
                    && next.hello["executableVersion"] == update.version
                    && next.hello["executableDigest"].is_string()
                    && next.supports("runtimeMetadataV1"),
                "unverified upgrade successor"
            );
            next.attachable().await?;
            return Ok(view(item, &op, "restarted"));
        }
        if op.is_null() && update.action == "prepare" {
            let result = source.read(&update.prepare_id.to_string()).await?;
            // apply 前必须先持久化阶段。原代仍在线且没有回执时，还须确认停止门未关闭。
            if matches_preparation(item, update, &result) {
                return Ok(preparation_refusal(item, &result));
            }
            ensure!(result.is_null(), "preparation mismatch");
            if let Some(live) = live
                && live.client.identity().generation == item.target_generation.to_string()
            {
                ensure!(
                    live.stop_state().await? == "attachable",
                    "preparation unconfirmed"
                );
            }
            return Ok(refusal(item));
        }
        ensure!(
            matches_identity(item, &op, &id)
                && op["method"] == "host.update"
                && op["action"] == "apply"
                && op["targetVersion"] == update.version,
            "unconfirmed original update"
        );
        stop_id = op["stopRequestId"]
            .as_str()
            .context("missing update stop")?
            .to_owned();
        let original = source.read(&stop_id).await?;
        rejected = op["state"] == "blocked";
        if rejected && original.is_null() {
            return Ok(refusal(item));
        }
        if original["state"] == "completed" && !rejected {
            if live.is_none() && op["state"] == "acceptedPending" {
                return Ok(view(item, &original, "UNKNOWN"));
            }
            let next = live.context("missing successor")?;
            ensure!(
                op["state"] == "completed"
                    && next.client.identity().generation != item.target_generation.to_string()
                    && next.hello["runtimeVersion"] == update.version
                    && next.hello["bundleDigest"] == update.digest
                    && next.hello["stagedRuntime"] == true
                    && next.hello["executableVersion"] == update.version
                    && next.hello["executableDigest"].is_string()
                    && next.supports("runtimeMetadataV1"),
                "unverified upgrade successor"
            );
            next.attachable().await?;
        }
        original
    } else if item.intent == Intent::QuitInterface {
        ensure!(
            matches_identity(item, &op, &id)
                && op["method"] == "host.release"
                && op["state"] == "completed",
            "release unconfirmed"
        );
        return Ok(json!({"requestId":id,"outcome":"released","settled":true,"stopped":false}));
    } else {
        op
    };
    ensure!(
        valid_stop(item, &receipt, &stop_id),
        wire::error("LIFECYCLE_RECEIPT_INVALID", "invalid original stop receipt")
    );
    if crate::settled_refusal(&receipt) {
        let mut result = view(item, &receipt, "blocked");
        if let Some(blocker) = receipt["blocker"]["blockerRequestId"].as_str()
            && let Ok(original) = source.read(blocker).await
        {
            inspect_blocker(item, &mut result["operation"]["blocker"], &original);
        }
        return Ok(result);
    }
    if !crate::completed_stop(&receipt) {
        return Ok(view(item, &receipt, "UNKNOWN"));
    }
    drop(source);
    // 同 PID 只有已认证的新代 exec 才能证明原实例不再运行。
    let same_pid = item.update.is_some()
        && !rejected
        && live.is_some_and(|l| l.client.identity().pid == item.pid);
    crate::wait_released_for_stop(
        &item.home,
        item.target_generation,
        &item.target_host_id.to_string(),
        Some(&stop_id),
    )
    .await
    .or_else(|error| install::released(item).map_err(|_| error))?;
    if !same_pid {
        loop {
            if unsafe { libc::kill(item.pid as i32, 0) } == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                break;
            }
            if let Ok(instance) = anchor::process_instance(item.pid).await
                && instance != item.process_instance
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    if rejected {
        return Ok(refusal(item));
    }
    Ok(view(
        item,
        &receipt,
        if item.update.is_some() {
            "restarted"
        } else {
            "stopped"
        },
    ))
}

pub(super) fn refusal(item: &Anchor) -> Value {
    let mut result = view(item, &Value::Null, "blocked");
    result["operation"]["phase"] = json!("blocked");
    result
}
