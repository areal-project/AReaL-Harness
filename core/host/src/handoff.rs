//! 桌面交接。准备与附着各有独立的持久提交点，锁内不等待远端响应。
pub(crate) mod snapshot;
pub(crate) mod unattended;
use snapshot::Snapshot;
pub(crate) use unattended::{
    finish_stop, mark_started, register_snapshot, reserves_release, startup_target,
};
mod store;
use crate::{Client, HostIdentity, StopStrategy};
use anyhow::{Context, Result, bail, ensure};
use areal_local_service::storage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use store::*;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub host_id: Uuid,
    pub generation: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    build_identity: String,
    strategy: Option<StopStrategy>,
    #[serde(default)]
    allow_deferred: bool,
    #[serde(default)]
    reconcile_only: bool,
    expected_target: Option<Target>,
    stopped_generation: Option<Target>,
    source: Option<Value>,
}
type Completion = areal_protocol::host::LocalHandoffCompleteParams;
fn text<'handoff>(v: &'handoff Value, k: &str) -> Result<&'handoff str> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing {k}"))
}
fn target(v: &HostIdentity) -> Result<Target> {
    Ok(Target {
        host_id: v.host_id.parse()?,
        generation: v.generation.parse()?,
    })
}
fn stop_pointer(home: &Path) -> Result<Option<Value>> {
    storage::read_optional(&home.join("host/stop.json"))
}
fn check_disk_target(home: &Path, observed: &Target) -> Result<()> {
    ensure!(
        !crate::server::updates::desktop_stop_reserved(home)?,
        "HOST_STOP_UNSETTLED"
    );
    let identity: HostIdentity = storage::read(&home.join("host/host.json"))?;
    ensure!(target(&identity)? == *observed, "HOST_IDENTITY_CHANGED");
    if let Some(stop) = stop_pointer(home)? {
        let who: Target = serde_json::from_value(stop.clone())?;
        ensure!(
            who != *observed || crate::server::settled_refusal(&stop),
            "HOST_STOP_UNSETTLED"
        );
    }
    Ok(())
}
pub(crate) fn commit_attachment(
    home: &Path,
    identity: &HostIdentity,
    input: &Completion,
    attachable: impl FnOnce() -> Result<bool>,
) -> Result<()> {
    let _lock = lock(home)?;
    ensure!(
        identity.host_id == input.host_id && identity.generation == input.generation,
        "HOST_IDENTITY_CHANGED"
    );
    ensure!(attachable()?, "HOST_STOP_UNSETTLED");
    let id = input.handoff_id.parse()?;
    let mut state = load(home)?;
    if state.active.is_none()
        && state.attached.as_ref().is_some_and(|b| {
            b.handoff_id == Some(id) && b.generation.to_string() == input.generation
        })
    {
        return Ok(());
    }
    let handoff = state.active.take().context("missing active handoff")?;
    ensure!(
        handoff.request_id == id
            && handoff.phase == Phase::AwaitingDesktopAttach
            && handoff.successor == Some(target(identity)?)
            && identity.executable_digest.as_ref() == Some(&handoff.target_digest),
        "DESKTOP_HANDOFF_CHANGED"
    );
    let proof = handoff
        .proof()
        .or_else(|| state.attached.and_then(|b| b.settled_handoff));
    state.attached = Some(Build {
        generation: input.generation.parse()?,
        identity: handoff.target_identity,
        handoff_id: Some(id),
        settled_handoff: proof,
    });
    state.intent = Intent::Attach;
    save(home, &state)
}
fn ready(handoff: &Active, observed: &Target, ledger: &Ledger) -> Value {
    json!({"status":"readyToAttach","runningBinary":ledger.current.as_ref().map(|s|s.exe(&ledger.home)),"hostId":observed.host_id,"generation":observed.generation,"targetDigest":handoff.target_digest,"targetIdentity":handoff.target_identity,"handoffId":handoff.request_id,"settledHandoff":handoff.proof().or_else(||ledger.attached.as_ref().and_then(|b|b.settled_handoff.clone()))})
}
fn pending(reason: &str, proof: Option<Proof>, receipt: Option<&Value>) -> Value {
    let projects = receipt.and_then(|r| r["projects"].as_array());
    let evidence: Vec<_> = projects
        .into_iter()
        .flatten()
        .take(12)
        .map(|item| {
            json!({
                "projectId":item["projectId"], "requestId":item["requestId"],
                "dispatch":item["dispatch"], "state":item["receipt"]["state"]
            })
        })
        .collect();
    json!({"status":"reconcile","reason":reason,"operation":proof,"projects":evidence,"totalProjects":projects.map(Vec::len)})
}
pub fn retryable_idle_refusal(receipt: &Value) -> bool {
    receipt["strategy"] == "ifIdle"
        && receipt["state"] == "blocked"
        && (receipt["hostBlocked"] == true || receipt["preparationInterrupted"] == true)
        && receipt["projects"]
            .as_array()
            .is_some_and(|targets| targets.iter().all(|p| p["receipt"]["state"] == "blocked"))
        && crate::settled_refusal(receipt)
}
fn receipt_state<'handoff>(r: &'handoff Value, handoff: &Active) -> Result<&'handoff str> {
    let proof = handoff.proof().context("missing original stop")?;
    ensure!(
        r["version"] == 1
            && serde_json::from_value::<Proof>(r.clone())? == proof
            && r["strategy"] == serde_json::to_value(handoff.strategy)?,
        "original stop receipt mismatch"
    );
    let state = text(r, "state")?;
    let valid = |s: &str| {
        matches!(
            s,
            "completed"
                | "acceptedPending"
                | "blocked"
                | "settlementIncomplete"
                | "admissionUnknown"
                | "partial"
        )
    };
    ensure!(valid(state), "invalid original stop state");
    for p in r["projects"].as_array().context("missing stop targets")? {
        for k in ["projectId", "serviceId", "serviceGeneration", "requestId"] {
            ensure!(text(p, k)?.len() <= 256, "invalid stop target identity");
        }
        ensure!(
            matches!(p["dispatch"].as_str(), Some("started" | "notStarted")),
            "invalid stop dispatch"
        );
        if let Some(child) = p.get("receipt") {
            ensure!(
                child["version"] == 1
                    && valid(text(child, "state")?)
                    && child["strategy"] == r["strategy"]
                    && ["projectId", "serviceId", "serviceGeneration", "requestId"]
                        .iter()
                        .all(|k| child[k] == p[k]),
                "invalid child stop receipt"
            );
        }
        ensure!(
            state != "completed"
                || (p["dispatch"] == "started" && p["receipt"]["state"] == "completed"),
            "incomplete child stop proof"
        );
    }
    Ok(state)
}
fn offline_error(e: &anyhow::Error) -> bool {
    e.downcast_ref::<std::io::Error>().is_some_and(|e| {
        matches!(
            e.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
        )
    })
}
fn transient_teardown_error(e: &anyhow::Error) -> bool {
    e.downcast_ref::<std::io::Error>().is_some_and(|e| {
        matches!(
            e.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::UnexpectedEof
        )
    }) || {
        let msg = format!("{e:#}");
        msg.contains("Host closed handshake") || msg.contains("Host generation changed")
    }
}
async fn discover(home: &Path) -> Result<Option<Client>> {
    match Client::connect_at(home.into()).await {
        Ok(client) => Ok(Some(client)),
        Err(e) if offline_error(&e) => Ok(None),
        Err(e) => Err(e),
    }
}
async fn state(client: &Client, observed: &Target, hello: &Value) -> Result<String> {
    if has(hello, "stopStateV1") {
        let r: Value = client.call("host.stopState", json!({})).await?;
        ensure!(
            serde_json::from_value::<Target>(r.clone())? == *observed,
            "HOST_IDENTITY_CHANGED"
        );
        let state = text(&r, "state")?;
        ensure!(
            matches!(state, "attachable" | "stopping" | "unsettled"),
            "invalid Host stop state"
        );
        return Ok(state.into());
    }
    let status = client.status().await?;
    ensure!(
        status.host_id == observed.host_id.to_string()
            && status.generation == observed.generation.to_string(),
        "HOST_IDENTITY_CHANGED"
    );
    Ok(if status.state == "running"
        && !status.stop_intent
        && !status.restart_pending
        && check_disk_target(client.home(), observed).is_ok()
    {
        "attachable"
    } else {
        "unsettled"
    }
    .into())
}
fn has(hello: &Value, cap: &str) -> bool {
    hello["capabilities"]
        .as_array()
        .is_some_and(|list| list.iter().any(|v| v == cap))
}
async fn defer(
    client: &Client,
    observed: &Target,
    hello: &Value,
    options: &Options,
    digest: &str,
    kind: &str,
    reason: &str,
) -> Result<Option<Value>> {
    let Some(source) = options.source.as_ref().filter(|_| options.allow_deferred) else {
        return Ok(None);
    };
    if ![
        "stopOperations",
        "scheduledActivation",
        "scheduledPreparation",
        "guiImport",
    ]
    .iter()
    .all(|client| has(hello, client))
    {
        return Ok(None);
    }
    let backend: Value = client.call("backend.status", json!({})).await?;
    let source: Value = client.call("gui.source", json!({"source":source})).await?;
    if backend["owned"] != false
        || text(&source, "sourceId").is_err()
        || source["migration"]["state"] != "completed"
    {
        return Ok(None);
    }
    let admission = state(client, observed, hello).await?;
    if admission != "attachable" {
        return update_blocker(client.home(), &admission).map(Some);
    }
    Ok(Some(
        json!({"status":"deferredAttach","hostId":observed.host_id,"generation":observed.generation,"targetDigest":digest,"kind":kind,"reason":reason}),
    ))
}
fn decision(observed: &Target) -> Value {
    json!({"status":"decision","reason":"activeTasks","expectedTarget":observed})
}
fn update_blocker(home: &Path, reason: &str) -> Result<Value> {
    let mut result = pending(reason, None, None);
    if let Some(p) = storage::read_optional::<Value>(&home.join("host/update.json"))?
        && let Some(id) = p["applyRequestId"].as_str()
    {
        let update_id: Uuid = id.parse()?;
        let record = storage::read_optional::<Value>(&crate::wire::operation_path(home, id))?
            .unwrap_or_default();
        result["updateRequestId"] = json!(update_id);
        if record["receipt"]["requestId"] == id && record["receipt"]["method"] == "host.update" {
            result["stopRequestId"] = json!(
                record["receipt"]["stopRequestId"]
                    .as_str()
                    .and_then(|s| s.parse::<Uuid>().ok())
            );
        }
    } else if let Some(r) = stop_pointer(home)? {
        result["operation"] = serde_json::to_value(serde_json::from_value::<Proof>(r)?)?;
    }
    Ok(result)
}
fn offline_decision(proof: &Proof) -> Value {
    json!({"status":"decision","reason":"offlineUnconfirmed","handoff":proof})
}
fn original_disk(home: &Path, id: Uuid) -> Result<Option<Value>> {
    let key = id.to_string();
    let op: Option<Value> = storage::read_optional(&crate::wire::operation_path(home, &key))?;
    if let Some(op) = op.as_ref()
        && op["receipt"]["projects"].is_array()
    {
        return Ok(Some(op["receipt"].clone()));
    }
    let snapshot = stop_pointer(home)?.filter(|s| s["requestId"] == key);
    Ok(match op {
        Some(op) => Some(crate::restore_host_stop(op["receipt"].clone(), snapshot)),
        None => snapshot,
    })
}
fn offline_block(home: &Path, handoff: &Active, receipt: Option<&Value>) -> Result<Value> {
    let proof = handoff.proof().context("missing original stop")?;
    // 旧桌面留下的孤立引用可由用户在离线双锁内解除。当前协议的未知准入只允许核对。
    let old = storage::read::<Value>(&home.join("host/desktop-upgrade.json"))?["version"] == 1;
    if (old && receipt.is_none()) || receipt.is_some_and(crate::server::settled_refusal) {
        return Ok(offline_decision(&proof));
    }
    Ok(pending(
        receipt
            .and_then(|v| v["state"].as_str())
            .unwrap_or("admissionUnknown"),
        Some(proof),
        receipt,
    ))
}
async fn reconcile_stop(
    home: &Path,
    ledger: &Ledger,
    handoff: &mut Active,
    live: Option<&Client>,
    options: &Options,
    digest: &str,
) -> Result<Option<Value>> {
    let id = handoff
        .stop_request_id
        .context("missing original stop ID")?;
    let r = if let Some(client) = live {
        client.operation(&id.to_string()).await.ok().flatten()
    } else {
        None
    };
    let receipt = match r {
        Some(r) => Some(r),
        None => original_disk(home, id)?,
    };
    let phase = receipt
        .as_ref()
        .map(|r| receipt_state(r, handoff))
        .transpose()?
        .unwrap_or("admissionUnknown");
    if phase == "completed"
        || (receipt.is_none()
            && ledger
                .attached
                .as_ref()
                .and_then(|b| b.settled_handoff.as_ref())
                == handoff.proof().as_ref())
    {
        handoff.phase = Phase::Starting;
        replace(home, ledger, Some(handoff.clone()), None)?;
        return Ok(None);
    }
    let Some(client) = live else {
        if let Some(r) = &receipt
            && r["preparationPending"] == true
            && phase == "acceptedPending"
            && r["projects"]
                .as_array()
                .is_some_and(|p| p.iter().all(|p| p["dispatch"] == "notStarted"))
            && !crate::server::updates::desktop_stop_reserved(home)?
            && stop_pointer(home)?
                .as_ref()
                .is_some_and(|s| s["requestId"] == id.to_string())
            && host_lock(home)?.is_some()
        {
            Client::connect_or_start_at(home.into()).await?;
            return Ok(None);
        }
        if host_lock(home)?.is_none() {
            return Ok(Some(pending(phase, handoff.proof(), receipt.as_ref())));
        }
        return offline_block(home, handoff, receipt.as_ref()).map(Some);
    };
    let observed = target(client.identity())?;
    if observed.host_id == handoff.original_host_id
        && observed != handoff.original()
        && receipt.as_ref().is_some_and(|r| {
            r["preparationInterrupted"] == true && crate::server::settled_refusal(r)
        })
    {
        replace(home, ledger, None, Some(&observed))?;
        return Ok(None);
    }
    let (_, hello) = client.handshake().await?;
    let admission = state(client, &observed, &hello).await?;
    if admission != "attachable" {
        let mut blocker = update_blocker(home, &admission)?;
        blocker["blockingOperation"] = blocker["operation"].take();
        let original = pending(phase, handoff.proof(), receipt.as_ref());
        for field in ["reason", "operation", "projects", "totalProjects"] {
            blocker[field] = original[field].clone();
        }
        blocker["admission"] = json!(admission);
        return Ok(Some(blocker));
    }
    if observed == handoff.original() {
        check_version(&hello)?;
        let refused = receipt.as_ref().is_some_and(crate::server::settled_refusal);
        if refused && handoff.strategy == StopStrategy::IfIdle {
            replace(home, ledger, None, Some(&observed))?;
        }
        let kind = if refused { "busy" } else { "unresolved" };
        if let Some(result) = defer(client, &observed, &hello, options, digest, kind, phase).await?
        {
            return Ok(Some(result));
        }
        if refused && handoff.strategy == StopStrategy::IfIdle {
            return Ok(Some(decision(&observed)));
        }
    }
    Ok(Some(pending(phase, handoff.proof(), receipt.as_ref())))
}
fn offline_stop_blocker(home: &Path, ledger: &Ledger, options: &Options) -> Result<Option<Value>> {
    if let Some(proof) = &ledger.stopped
        && ledger.intent == Intent::StayStopped
        && options.reconcile_only
        && options.stopped_generation.as_ref() != Some(&proof.host)
    {
        return Ok(Some(pending("stayStopped", Some(proof.clone()), None)));
    }
    if let Some(stop) = stop_pointer(home)?
        && !crate::server::settled_refusal(&stop)
    {
        if stop["state"] != "completed" {
            return update_blocker(home, "unsettled").map(Some);
        }
        let stopped: Target = serde_json::from_value(stop.clone())?;
        let original = ledger.active.as_ref().and_then(Active::proof);
        let authorized = original
            .is_some_and(|p| p.host == stopped && stop["requestId"] == p.request_id.to_string());
        let release = storage::read_optional::<Value>(&home.join("host/release.json"))?;
        let idle = release.as_ref().is_some_and(|r| {
            r["stopRequestId"] == stop["requestId"] && r["generation"] == stop["generation"]
        });
        let run = storage::read_optional::<Value>(&home.join("host/service-run.json"))?;
        let acknowledged = run.is_some_and(|r| r["acknowledgedStopRequestId"] == stop["requestId"]);
        if options.reconcile_only
            && !(authorized
                || options.stopped_generation.as_ref() == Some(&stopped)
                || idle
                || acknowledged)
        {
            if ledger.active.is_none() {
                let _guard = lock(home)?;
                let mut saved = load(home)?;
                ensure!(
                    &saved == ledger && stop_pointer(home)?.as_ref() == Some(&stop),
                    "DESKTOP_HANDOFF_CHANGED"
                );
                saved.intent = Intent::StayStopped;
                saved.stopped = Some(serde_json::from_value(stop.clone())?);
                save(home, &saved)?;
            }
            return update_blocker(home, "stayStopped").map(Some);
        }
    }

    Ok(None)
}
async fn advance(home: &Path, options: &Options) -> Result<Value> {
    ensure!(
        !options.build_identity.is_empty() && options.build_identity.len() <= 256,
        "invalid build identity"
    );
    let digest =
        tokio::task::spawn_blocking(|| storage::file_digest(&std::env::current_exe()?)).await??;
    let snapshot = Snapshot::current(home, &std::env::current_exe()?.canonicalize()?)?;
    let strategy = options.strategy.unwrap_or(StopStrategy::IfIdle);
    loop {
        let ledger = load(home)?;
        let mut active = ledger.active.clone();
        let expecting_exit = active.is_some() || options.stopped_generation.is_some();
        let live = match discover(home).await {
            Ok(live) => live,
            Err(e) if expecting_exit && transient_teardown_error(&e) => {
                // 旧代 Host 正在退出关 socket 时可能中断握手；按总期限重试等待退出收敛，绝不提前中止交接。
                tokio::time::sleep(Duration::from_millis(80)).await;
                continue;
            }
            Err(e) => return Err(e),
        };
        if let Some(reason) = active.as_ref().and_then(|a| a.failure.as_ref()) {
            return Ok(pending(
                reason,
                active.as_ref().and_then(Active::proof),
                None,
            ));
        }
        if let Some(handoff) = &active
            && handoff.snapshot.is_some()
            && handoff.phase != Phase::WaitingForIdle
        {
            if handoff.phase == Phase::Stopping
                && original_disk(
                    home,
                    handoff.stop_request_id.context("missing original stop")?,
                )?
                .as_ref()
                .is_none_or(|r| r["state"] != "completed")
            {
                return Ok(pending("originalStopPending", handoff.proof(), None));
            }
            if live.is_none() && host_lock(home)?.is_some() {
                // 原 stop 已完成，恢复只启动受锁入口，由它核对干净退出与冻结目标。
                Client::connect_or_start_at(home.into()).await?;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
            continue;
        }
        if let Some(handoff) = &mut active
            && handoff.phase == Phase::Stopping
        {
            if let Some(mut result) =
                reconcile_stop(home, &ledger, handoff, live.as_ref(), options, &digest).await?
            {
                result["handoffId"] = json!(handoff.request_id);
                return Ok(result);
            }
            continue;
        }
        if live.is_none() {
            ensure!(
                options.expected_target.is_none() || active.is_some(),
                "HOST_IDENTITY_CHANGED"
            );
            if crate::server::updates::desktop_stop_reserved(home)? {
                return update_blocker(home, "unsettled");
            }
            if host_lock(home)?.is_none() {
                if active.is_some() || options.stopped_generation.is_some() {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    continue;
                }
                bail!("DESKTOP_HANDOFF_HOST_ALIVE");
            }
            if let Some(blocker) = offline_stop_blocker(home, &ledger, options)? {
                return Ok(blocker);
            }
            let _ = Client::connect_or_start_at(home.into())
                .await
                .context("DESKTOP_HANDOFF_START_FAILED")?;
            // 新启动的快照 Host 在发布 host.json 前会登记 ledger.current；重新进入循环读取最新账本，不放松并发 CAS。
            continue;
        }
        let client = live.context("missing Host connection")?;
        let observed = target(client.identity())?;
        if options.stopped_generation.as_ref() == Some(&observed)
            || active.as_ref().is_some_and(|handoff| {
                handoff.phase == Phase::Starting && handoff.original() == observed
            })
        {
            tokio::time::sleep(Duration::from_millis(80)).await;
            continue;
        }
        if let Some(expected) = &options.expected_target
            && active.is_none()
        {
            ensure!(*expected == observed, "HOST_IDENTITY_CHANGED");
        }
        let (_, hello) = match client.handshake().await {
            Ok(result) => result,
            Err(e) if expecting_exit && transient_teardown_error(&e) => {
                tokio::time::sleep(Duration::from_millis(80)).await;
                continue;
            }
            Err(e) => return Err(e),
        };
        check_version(&hello)?;
        let stop_state = state(&client, &observed, &hello).await?;
        if stop_state != "attachable" {
            return update_blocker(home, &stop_state);
        }
        ensure!(has(&hello, "stopOperations"), "DESKTOP_HANDOFF_CAPABILITY");
        if active.as_ref().is_some_and(|a| a.snapshot.is_some()) && snapshot.is_none() {
            return Ok(pending("waitingForIdle", None, None));
        }
        let packaged = snapshot.as_ref().filter(|_| has(&hello, "idleHandoffV1"));
        let same = hello["executableDigest"] == digest
            && snapshot
                .as_ref()
                .is_none_or(|s| hello["backendIdentity"] == s.backend);
        if let Some(s) = packaged
            && (!same
                || active
                    .as_ref()
                    .is_some_and(|a| a.phase == Phase::WaitingForIdle))
            && active
                .as_ref()
                .is_none_or(|a| a.phase == Phase::WaitingForIdle)
        {
            if active.as_ref().is_none_or(|a| {
                a.snapshot.as_ref() != Some(s)
                    || (a.strategy != strategy && strategy == StopStrategy::Cancel)
            }) {
                let _: Value = client.call("host.handoffWait", json!({"hostId":observed.host_id,"generation":observed.generation,"snapshotId":s.id,"strategy":strategy})).await?;
            }
            if let Some(mut deferred) = defer(
                &client,
                &observed,
                &hello,
                options,
                &digest,
                "busy",
                "waitingForIdle",
            )
            .await?
            {
                deferred["hostManaged"] = json!(true);
                deferred["runningBinary"] = json!(ledger.current.as_ref().map(|s| s.exe(home)));
                if same {
                    continue;
                }
                return Ok(deferred);
            }
            if !options.allow_deferred
                && !client.activity().await?.is_idle()
                && strategy == StopStrategy::IfIdle
            {
                return Ok(decision(&observed));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        }
        let reuse = if same {
            let backend: Value = client.call("backend.status", json!({})).await?;
            backend["owned"] == false
                && (packaged.is_some()
                    || ledger.attached.as_ref().is_none_or(|b| {
                        b.generation != observed.generation || b.identity == options.build_identity
                    }))
        } else {
            false
        };
        if reuse
            && packaged.is_some()
            && active.is_none()
            && let Some(attached) = &ledger.attached
            && attached.generation == observed.generation
            && attached.identity == options.build_identity
            && let Some(id) = attached.handoff_id
        {
            return Ok(
                json!({"status":"readyToAttach","runningBinary":ledger.current.as_ref().map(|s|s.exe(home)),"hostId":observed.host_id,"generation":observed.generation,"targetDigest":digest,"targetIdentity":attached.identity,"handoffId":id,"settledHandoff":attached.settled_handoff}),
            );
        }
        if let Some(handoff) = &active {
            ensure!(
                handoff.original_host_id == observed.host_id,
                "HOST_IDENTITY_CHANGED"
            );
            if handoff.target_digest != digest
                || handoff.target_identity != options.build_identity
                || !reuse
            {
                // 已结算的原停止不能授权替换另一个构建，重新从当前身份准入。
                replace(home, &ledger, None, Some(&observed))?;
                continue;
            }
            if handoff.phase == Phase::AwaitingDesktopAttach
                && handoff.successor.as_ref() == Some(&observed)
            {
                return Ok(ready(handoff, &observed, &ledger));
            }
        }
        let mut handoff = active.unwrap_or_else(|| Active {
            request_id: Uuid::new_v4(),
            stop_request_id: None,
            original_host_id: observed.host_id,
            original_generation: observed.generation,
            strategy,
            target_digest: digest.clone(),
            target_identity: options.build_identity.clone(),
            phase: Phase::Stopping,
            successor: None,
            snapshot: None,
            failure: None,
            starts: 0,
        });
        if reuse {
            ensure!(
                ["scheduledActivation", "scheduledPreparation"]
                    .iter()
                    .all(|cap| has(&hello, cap)),
                "DESKTOP_HANDOFF_CAPABILITY"
            );
            handoff.phase = Phase::AwaitingDesktopAttach;
            handoff.successor = Some(observed.clone());
            replace(home, &ledger, Some(handoff.clone()), Some(&observed))?;
            return Ok(ready(&handoff, &observed, &ledger));
        }
        if options.reconcile_only || strategy == StopStrategy::IfIdle {
            let idle = if !options.reconcile_only && has(&hello, "activity") {
                client.activity().await.is_ok_and(|r| r.is_idle())
            } else {
                false
            };
            if !idle {
                if let Some(result) = defer(
                    &client,
                    &observed,
                    &hello,
                    options,
                    &digest,
                    "busy",
                    "activeTasks",
                )
                .await?
                {
                    return Ok(result);
                }
                return Ok(decision(&observed));
            }
        }
        let verified =
            tokio::task::spawn_blocking(|| storage::file_digest(&std::env::current_exe()?))
                .await??;
        ensure!(
            verified == digest,
            "target executable changed during handoff"
        );
        let id = Uuid::new_v4();
        handoff.stop_request_id = Some(id);
        replace(home, &ledger, Some(handoff), Some(&observed))?;
        // 只有本次成功写入意图的调用有派发权。丢回复或进程退出后只读原 ID。
        let _response = client
            .stop(&id.to_string(), &observed.generation.to_string(), strategy)
            .await;
    }
}
fn check_version(hello: &Value) -> Result<()> {
    ensure!(
        !crate::server::updates::compare_versions(
            text(hello, "executableVersion")?,
            env!("CARGO_PKG_VERSION")
        )?
        .is_gt(),
        "DESKTOP_HANDOFF_DOWNGRADE"
    );
    Ok(())
}
fn offline(home: &Path, expected: Option<&Proof>) -> Result<Value> {
    let _guard = lock(home)?;
    let Some(_dead) = host_lock(home)? else {
        return Ok(if expected.is_some() {
            failure("DESKTOP_HANDOFF_HOST_ALIVE", "Host still holds its lock")
        } else {
            json!({"status":"online"})
        });
    };
    let mut ledger = load(home)?;
    let Some(handoff) = ledger
        .active
        .as_ref()
        .filter(|handoff| handoff.phase == Phase::Stopping)
    else {
        return Ok(json!({"status":"none"}));
    };
    let proof = handoff.proof().context("missing original stop")?;
    let receipt = original_disk(home, proof.request_id)?;
    if let Some(r) = &receipt {
        receipt_state(r, handoff)?;
    }
    if receipt.as_ref().is_some_and(|r| r["state"] == "completed") {
        ensure!(expected.is_none(), "DESKTOP_HANDOFF_CHANGED");
        return Ok(json!({"status":"none"}));
    }
    let result = offline_block(home, handoff, receipt.as_ref())?;
    if let Some(expected) = expected {
        ensure!(
            *expected == proof && result["status"] == "decision",
            "DESKTOP_HANDOFF_CHANGED"
        );
        ledger.active = None;
        ledger.intent = Intent::Attach;
        save(home, &ledger)?;
        return Ok(json!({"status":"cleared"}));
    }
    Ok(result)
}
pub fn clear_offline_desktop_handoff(
    home: &Path,
    request_id: &str,
    host_id: &str,
    generation: &str,
) -> Result<Value> {
    let home = storage::prepare_host_home(home)?;
    storage::private_dir(&home.join("host"))?;
    let expected = Proof {
        request_id: request_id.parse()?,
        host: Target {
            host_id: host_id.parse()?,
            generation: generation.parse()?,
        },
    };
    match offline(&home, Some(&expected)) {
        Ok(result) if result["status"] == "cleared" => Ok(json!({"cleared":true})),
        Ok(result) => Ok(
            json!({"cleared":false,"code":result["code"].as_str().unwrap_or("DESKTOP_HANDOFF_CHANGED")}),
        ),
        Err(e)
            if matches!(
                e.to_string().as_str(),
                "DESKTOP_HANDOFF_LOCKED" | "DESKTOP_HANDOFF_CHANGED"
            ) =>
        {
            Ok(json!({"cleared":false,"code":"DESKTOP_HANDOFF_CHANGED"}))
        }
        Err(e) => Err(e),
    }
}
pub(crate) fn protected_stop(home: &Path) -> Result<Option<Uuid>> {
    if !home.join("host/desktop-upgrade.json").try_exists()? {
        return Ok(None);
    }
    Ok(load(home)?
        .active
        .and_then(|handoff| handoff.stop_request_id))
}
fn failure(code: &str, message: &str) -> Value {
    json!({"status":"error","code":code,"message":message.chars().take(512).collect::<String>()})
}
pub async fn execute(action: &str, input: Value, deadline_ms: u64) -> Value {
    let run = async {
        let home = storage::prepare_host_home(&areal_local_service::raw_home()?)?;
        storage::private_dir(&home.join("host"))?;
        match action {
            "publish-snapshot" => {
                let snapshot = tokio::task::spawn_blocking({
                    let home = home.clone();
                    move || snapshot::publish(&home, &std::env::current_exe()?)
                })
                .await??;
                Ok(json!({"binary":snapshot.exe(&home),"buildIdentity":snapshot.backend}))
            }
            "advance" => advance(&home, &serde_json::from_value(input)?).await,
            "complete" => {
                let client = Client::connect_at(home).await?;
                let _: Value = client.call("host.handoffComplete", input).await?;
                Ok(json!({"status":"completed"}))
            }
            "inspect-attach" => {
                let observed: Target = serde_json::from_value(input)?;
                let client = Client::connect_at(home.clone()).await?;
                ensure!(
                    target(client.identity())? == observed,
                    "HOST_IDENTITY_CHANGED"
                );
                let (_, hello) = client.handshake().await?;
                Ok(
                    json!({"hostId":observed.host_id,"generation":observed.generation,"state":state(&client,&observed,&hello).await?}),
                )
            }
            "inspect-offline" => offline(&home, None),
            "clear-offline" => offline(&home, Some(&serde_json::from_value(input)?)),
            _ => bail!("unknown desktop handoff action"),
        }
    };
    match tokio::time::timeout(Duration::from_millis(deadline_ms.clamp(1, 120_000)), run).await {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => {
            let message = format!("{e:#}");
            let code = [
                "DESKTOP_HANDOFF_HOST_ALIVE",
                "DESKTOP_HANDOFF_CHANGED",
                "DESKTOP_HANDOFF_LOCKED",
                "HOST_IDENTITY_CHANGED",
                "HOST_STOP_IN_PROGRESS",
                "HOST_STOP_UNSETTLED",
                "DESKTOP_HANDOFF_START_FAILED",
                "DESKTOP_HANDOFF_DOWNGRADE",
                "DESKTOP_HANDOFF_CAPABILITY",
            ]
            .into_iter()
            .find(|s| message.contains(s))
            .unwrap_or("DESKTOP_HANDOFF_PRECONDITION");
            failure(code, &message)
        }
        Err(_) => {
            if let Some(active) = areal_local_service::home()
                .ok()
                .and_then(|home| load(&home).ok())
                .and_then(|l| l.active)
                && active.phase == Phase::Stopping
            {
                return pending("admissionUnknown", active.proof(), None);
            }
            failure(
                "DESKTOP_HANDOFF_DEADLINE",
                "deadline elapsed; reconcile the original handoff",
            )
        }
    }
}
#[cfg(test)]
mod tests;
