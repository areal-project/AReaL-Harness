//! 桌面与命令行共享的生命周期准入。控制协议仍是 v1，N−1 不需要实现新的 RPC。
mod admission;
mod anchor;
pub(crate) mod install;
mod receipt;

use crate::{Client, StopStrategy, VERSION, wire};
use admission::Live;
use anchor::{Anchor, Update, Writer};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Intent {
    QuitInterface,
    StopHost,
    PrepareInstall,
}

#[derive(Clone, Copy, Debug)]
pub enum Command {
    Ensure {
        attach_only: bool,
        automatic: bool,
    },
    Status,
    Settle {
        intent: Intent,
        strategy: StopStrategy,
        check_only: bool,
        verify_runtime: bool,
    },
}

pub struct Request {
    pub command: Command,
    pub profile: Option<PathBuf>,
    pub expected: Option<(Uuid, Uuid)>,
    pub request_id: Option<Uuid>,
    pub update: Option<(String, String)>,
    pub timeout: Duration,
}

#[cfg(test)]
thread_local! {
    pub(crate) static INTERRUPT_HANDOVER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub(crate) static TEST_HANDOVER_LAUNCH_ARGS: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

fn unknown(item: Option<&Anchor>) -> Value {
    item.map_or_else(
        || json!({"outcome":"UNKNOWN","settled":false,"stopped":false}),
        |item| receipt::view(item, &Value::Null, "UNKNOWN"),
    )
}

pub async fn execute(home: &Path, request: Request) -> Value {
    let mut active = None;
    let mut probing = false;
    let mut online = None;
    let result = tokio::time::timeout(
        request.timeout,
        run(home, &request, &mut active, &mut probing, &mut online),
    )
    .await;
    let mut value = match result {
        Ok(Ok(value)) => value,
        error => {
            let mut value = unknown(active.as_ref());
            let code = match error {
                Err(_) => "TIMEOUT",
                Ok(Err(ref e)) => {
                    if e.chain()
                        .any(|cause| cause.to_string() == "inventoryUnverifiable")
                    {
                        "inventoryUnverifiable"
                    } else if let Some(e) = e.downcast_ref::<wire::Error>() {
                        e.code
                    } else if let Some(e) = e.downcast_ref::<crate::client::RemoteError>() {
                        &e.code
                    } else {
                        "LIFECYCLE_INCOMPLETE"
                    }
                }
                _ => unreachable!(),
            };
            // 只允许继续等待尚未发布端点的启动者。未知停机回执和认证失败不能触发重试。
            let starting = code == "TIMEOUT"
                && matches!(request.command, Command::Ensure { .. })
                && active.is_none()
                && request.request_id.is_none()
                && matches!(home.join("host/auth-binding.json").symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
                && matches!(crate::launch_available(home).await, Ok(false));
            value["code"] = json!(if starting { "HOST_STARTING" } else { code });
            if let Some(mut authenticated) = online {
                authenticated
                    .as_object_mut()
                    .unwrap()
                    .extend(value.as_object().unwrap().clone());
                value = authenticated;
            }
            // 只读探测失联允许进入独立的包占用检查，绝不把提交后超时解释为离线。
            if probing && (code == "TIMEOUT" || matches!(&error, Ok(Err(e)) if unreachable(e))) {
                value["readiness"] = json!("offline");
            }
            value
        }
    };
    if matches!(request.command, Command::Status)
        && request.request_id.is_none()
        && value["outcome"] == "UNKNOWN"
        && value["warnings"].is_null()
        && active.is_some()
    {
        value["warnings"] = json!([{"source":"receipt","requestId":value["requestId"]}]);
    }
    if let Some(id) = request.request_id
        && value["requestId"].is_null()
    {
        value["requestId"] = json!(id);
    }
    if value["stopped"].is_null() {
        value["stopped"] = json!(false);
    }
    if value["settled"].is_null() {
        value["settled"] = json!(value["outcome"] != "UNKNOWN");
    }
    value
}

fn unreachable(e: &anyhow::Error) -> bool {
    admission::absent(e)
        || e.downcast_ref::<std::io::Error>().is_some_and(|e| {
            matches!(
                e.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::UnexpectedEof
            )
        })
        || e.is::<tokio::time::error::Elapsed>()
}

async fn connect(home: &Path) -> Result<Option<Live>> {
    match Live::connect(home).await {
        Ok(live) => Ok(Some(live)),
        Err(e) if admission::absent(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

// 普通查询只在内存中合并旧意图，不能等待写锁、删除原件或把异常当作离线。
fn status_history(home: &Path, profile: Option<&Path>) -> Result<Vec<Anchor>, &'static str> {
    let mut items = anchor::pending(home).map_err(|_| "pending")?;
    for item in &items {
        if let Some(saved) = anchor::previous(home, item.request_id).map_err(|_| "previous")?
            && saved != *item
        {
            return Err("previous");
        }
    }
    if let Some(profile) = profile
        && let Some(mut old) =
            anchor::DesktopIntents::open(profile).map_err(|_| "desktopIntents")?
    {
        old.merge(home, &mut items).map_err(|_| "desktopIntents")?;
    }
    Ok(items)
}

async fn run(
    raw: &Path,
    request: &Request,
    active: &mut Option<Anchor>,
    probing: &mut bool,
    online: &mut Option<Value>,
) -> Result<Value> {
    if let Command::Settle {
        intent,
        strategy,
        check_only,
        verify_runtime,
    } = request.command
    {
        ensure!(
            (intent == Intent::StopHost
                || (strategy == StopStrategy::IfIdle && request.update.is_none()))
                && (!check_only || intent == Intent::PrepareInstall)
                && (!verify_runtime || check_only),
            "invalid lifecycle strategy"
        );
    }
    let ensure = matches!(request.command, Command::Ensure { .. });
    let home = if ensure {
        storage::prepare_host_home(raw)?
    } else {
        if raw.try_exists()? {
            storage::check_private_dir(raw)?;
        }
        storage::canonical_pending(raw)?
    };
    if !matches!(
        request.command,
        Command::Status
            | Command::Ensure {
                attach_only: false,
                ..
            }
    ) && areal_local_service::inventory::tracked(&home)?
    {
        areal_local_service::inventory::load(&home)?;
    }
    let host = home.join("host");
    if host.try_exists()? {
        storage::check_private_dir(&host)?;
    }
    let plain = matches!(request.command, Command::Status) && request.request_id.is_none();
    let mut live = None;
    if plain {
        live = connect(&home).await?;
        if live.is_some() {
            *online = Some(status(&home, live.as_ref()).await?);
        }
    }
    let tracked = areal_local_service::inventory::tracked(&home)?;
    let import = request.profile.as_ref().filter(|_| !tracked).filter(|p| {
        !matches!(p.join("host-intents.json").symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    });
    if !plain && !host.try_exists()? && !ensure {
        let old = import
            .map(|p| anchor::DesktopIntents::open(p))
            .transpose()?
            .flatten();
        if old.as_ref().is_none_or(|old| old.pending.is_empty()) {
            if let Some(old) = old {
                old.remove()?;
            }
            return offline_probe(&home, true);
        }
    }
    let read_only = matches!(
        request.command,
        Command::Status
            | Command::Settle {
                check_only: true,
                ..
            }
    );
    let mut writer = None;
    // 旧 Host 的 ensure 仍需归档已核实的待决引用。V2 只按显式请求编号查询。
    let retire_pending = ensure && !tracked && host.join("lifecycle.json").try_exists()?;
    if (!plain && import.is_some()) || (!read_only && (!ensure || retire_pending)) {
        let lock = Writer::acquire(&home).await?;
        if let Some(profile) = import {
            lock.import(profile)?;
        }
        if !read_only {
            writer = Some(lock);
        }
    }
    let pending = if plain {
        match status_history(&home, import.map(PathBuf::as_path)) {
            Ok(items) => items,
            Err(source) => {
                let mut view = online.take().unwrap_or_default();
                view["outcome"] = json!("UNKNOWN");
                view["warnings"] = json!([{"source":source,"code":"LIFECYCLE_INCOMPLETE"}]);
                return Ok(view);
            }
        }
    } else {
        anchor::pending(&home)?
    };
    let requested = if let Some(id) = request.request_id {
        pending
            .iter()
            .find(|p| p.request_id == id)
            .cloned()
            .or(anchor::previous(&home, id)?)
    } else {
        None
    };
    if let Some(item) = &requested
        && let Command::Settle {
            intent, strategy, ..
        } = request.command
    {
        ensure!(
            item.intent == intent
                && item.strategy == strategy
                && item.update.as_ref().map(|u| (&u.version, &u.digest))
                    == request.update.as_ref().map(|(v, d)| (v, d))
                && request
                    .expected
                    .is_none_or(|pair| pair == (item.target_host_id, item.target_generation)),
            wire::error(
                "LIFECYCLE_REQUEST_CONFLICT",
                "request belongs to another lifecycle intent"
            )
        );
    }
    let pending_ids: Vec<_> = pending.iter().map(|item| item.request_id).collect();
    let items = if let Some(item) = requested.clone() {
        vec![item]
    } else if request.request_id.is_some() && matches!(request.command, Command::Status) {
        Vec::new()
    } else {
        pending
    };
    *active = items.first().cloned();
    *probing = active.is_none()
        && matches!(
            request.command,
            Command::Settle {
                intent: Intent::PrepareInstall,
                check_only: true,
                ..
            }
        );
    if !plain {
        live = connect(&home).await?;
    }
    // V2 has no pending list. Only the unacknowledged stop pointer may select a
    // handover for recovery, never an arbitrary historical request.
    let may_launch = matches!(
        request.command,
        Command::Ensure {
            attach_only: false,
            ..
        } | Command::Settle {
            intent: Intent::StopHost,
            strategy: StopStrategy::IfIdle,
            check_only: false,
            ..
        }
    );
    let latched_handover = if tracked
        && may_launch
        && live.is_none()
        && areal_local_service::inventory::load(&home)?.latched()
    {
        anchor::last_stop(&home)?.filter(|item| handover(item).is_some())
    } else {
        None
    };
    // Main 丢失 CLI 最后一次响应时，原停止指针仍能定位已经归档的请求。
    let mut items = items;
    if ensure
        && items.is_empty()
        && let Some(item) = &latched_handover
    {
        items.push(item.clone());
    }
    if items.is_empty()
        && live.is_none()
        && request.request_id.is_none()
        && matches!(
            request.command,
            Command::Status
                | Command::Settle {
                    intent: Intent::StopHost,
                    ..
                }
        )
        && let Some(item) = anchor::last_stop(&home)?
        && request
            .expected
            .is_none_or(|pair| pair == (item.target_host_id, item.target_generation))
    {
        items.push(item);
    }
    let mut last = None;
    for item in &items {
        *active = Some(item.clone());
        let mut result = match receipt::reconcile(item, live.as_ref(), None).await {
            Ok(result) => result,
            Err(e) if matches!(request.command, Command::Status) => {
                let mut result = unknown(Some(item));
                result["code"] = json!(
                    e.downcast_ref::<wire::Error>()
                        .map_or("LIFECYCLE_INCOMPLETE", |e| e.code)
                );
                result
            }
            Err(e) => return Err(e),
        };
        if may_launch
            && live.is_none()
            && (pending_ids.contains(&item.request_id) || latched_handover.as_ref() == Some(item))
            && let Some(update) = stopped_handover(item, &result)
            && request.request_id.is_none_or(|id| id == item.request_id)
            && request
                .expected
                .is_none_or(|pair| pair == (item.target_host_id, item.target_generation))
            && (ensure
                || request
                    .update
                    .as_ref()
                    .is_some_and(|(v, d)| v == &update.version && d == &update.digest))
        {
            if writer.is_none() {
                writer = Some(Writer::acquire(&home).await?);
            }
            complete_first_transition_launch(item, update).await?;
            live = connect(&home).await?;
            result = receipt::reconcile(item, live.as_ref(), None).await?;
            if !ensure && result["settled"] == true {
                writer
                    .as_ref()
                    .context("missing lifecycle writer")?
                    .retire(item)?;
                return Ok(result);
            }
        }
        if ensure
            && live.is_none()
            && (result["resumeControlled"] == true
                || (result["receipt"]["preparationPending"] == true
                    && result["receipt"]["projects"]
                        .as_array()
                        .is_some_and(|ps| ps.iter().all(|p| p["dispatch"] == "notStarted"))))
        {
            // 只恢复未派发的准备或已核验净退出的受控切代，绝不重发写请求。
            live = Some(
                admission::ensure_running(
                    &home,
                    None,
                    matches!(
                        request.command,
                        Command::Ensure {
                            attach_only: true,
                            ..
                        }
                    ),
                )
                .await?,
            );
            result = receipt::reconcile(item, live.as_ref(), None).await?;
        }
        if read_only
            && result["outcome"] == "blocked"
            && matches!(request.command, Command::Settle { .. })
        {
            result["readiness"] = json!("blocked");
            return Ok(result);
        }
        // 原 ID 的未知结论仍可查询；只有已认证后继持有同一份完整清单时才允许新的停机。
        if requested.is_none()
            && result["settled"] != true
            && item.update.is_none()
            && item.intent != Intent::QuitInterface
            && matches!(
                request.command,
                Command::Settle {
                    intent: Intent::StopHost | Intent::PrepareInstall,
                    ..
                }
            )
            && let Some(next) = &live
            && next.client.identity().generation != item.target_generation.to_string()
            && item.same_host(next)
            && let Some(original) = result["receipt"].as_object()
            && original.get("projects").is_some_and(Value::is_array)
            && areal_local_service::inventory::tracked(&home)?
        {
            let inv = areal_local_service::inventory::load(&home)?;
            let _held = inv.hold_all(&home)?;
            if let Some(lock) = &writer {
                lock.retire(item)?;
            }
            continue;
        }
        if result["settled"] == true
            && let Some(lock) = &writer
        {
            lock.retire(item)?;
        }
        // 新确认指向另一代时，原代的完成证明不能当成本次成功。
        if requested.is_none()
            && matches!(request.command, Command::Settle { .. })
            && result["settled"] == true
            && result["outcome"] != "blocked"
            && (request
                .expected
                .is_some_and(|pair| pair != (item.target_host_id, item.target_generation))
                || live.as_ref().is_some_and(|l| {
                    l.client.identity().generation != item.target_generation.to_string()
                })
                || matches!(request.command, Command::Settle { intent, .. } if intent != item.intent))
        {
            continue;
        }
        if result["settled"] != true
            || requested.is_some()
            || (matches!(
                request.command,
                Command::Ensure {
                    automatic: true,
                    ..
                }
            ) && result["stopped"] == true)
            || (matches!(request.command, Command::Settle { .. }) && result["outcome"] != "blocked")
        {
            last = Some(result);
            break;
        }
        if matches!(request.command, Command::Status) {
            last = Some(result);
        }
    }
    if matches!(request.command, Command::Status) {
        // 核对原回执可能一直等到原进程退出。不能再用它的连接补读状态，
        // 也不能把原代的停止证明套用在随后启动的新代上。
        if online.is_none()
            && last.as_ref().is_some_and(|view| {
                view["stopped"] == true
                    && live
                        .as_ref()
                        .is_some_and(|l| view["targetGeneration"] == l.client.identity().generation)
            })
        {
            live = connect(&home).await?;
        }
        let mut status = match online.take() {
            Some(snapshot) => snapshot,
            None => status(&home, live.as_ref()).await?,
        };
        if let Some(view) = last {
            if live.is_none() {
                status["generation"] = view["targetGeneration"].clone();
                status["hostId"] = view["targetHostId"].clone();
            }
            status
                .as_object_mut()
                .unwrap()
                .extend(view.as_object().unwrap().clone());
        } else if request.request_id.is_some() {
            status["outcome"] = json!("UNKNOWN");
            status["settled"] = json!(false);
        }
        return Ok(status);
    }
    if let Some(view) = last {
        return Ok(view);
    }
    *active = None;
    if let Command::Ensure { attach_only, .. } = request.command {
        let live = admission::ensure_running(&home, live, attach_only).await?;
        let mut target = live.target();
        if let Some(executable) = live.runtime().await? {
            target["executable"] = json!(executable);
        }
        return Ok(json!({"live":true,"outcome":"attached","target":target,
            "hostId":live.client.identity().host_id,"generation":live.client.identity().generation}));
    }
    settle(&home, request, live, writer, active, probing).await
}

async fn settle(
    home: &Path,
    request: &Request,
    live: Option<Live>,
    writer: Option<Writer<'_>>,
    active: &mut Option<Anchor>,
    probing: &mut bool,
) -> Result<Value> {
    let Command::Settle {
        intent,
        strategy,
        check_only,
        verify_runtime,
    } = request.command
    else {
        unreachable!()
    };
    let Some(live) = live else {
        return offline_probe(home, true);
    };
    live.expected(&request.expected)?;
    if intent == Intent::PrepareInstall {
        let activity = if live.supports("activity") {
            Some(live.client.activity().await?)
        } else {
            None
        };
        *probing = false;
        let admission = live.lifecycle_admission().await?;
        if admission["attachable"] != true {
            return Ok(
                json!({"readiness":"blocked","outcome":"blocked","blocker":admission["blocker"]}),
            );
        }
        if live.staged()? {
            // 四秒探测只验证对端元数据。完整签名与内容核查属于安装交接。
            if !verify_runtime {
                return Ok(json!({"readiness":"ready","outcome":"external"}));
            }
            let executable = live
                .runtime()
                .await?
                .context("missing runtime executable")?;
            return Ok(
                json!({"readiness":"ready","outcome":"external","stopped":false,
                "runtime":{"executable":executable,"pid":live.client.identity().pid,"generation":live.client.identity().generation}}),
            );
        }
        ensure!(
            live.supports("stopOperations"),
            wire::error("CAPABILITY_UNAVAILABLE", "Host lacks stop capability")
        );
        if let Some(activity) = &activity
            && (!activity.complete
                || activity.total_active_tasks != 0
                || !activity.projects.iter().all(|p| {
                    matches!(
                        p,
                        crate::ProjectActivity::Observed {
                            idle_allowed: true,
                            ..
                        }
                    )
                }))
        {
            return Ok(
                json!({"readiness":"blocked","outcome":"blocked","stopped":false,"blocker":{"reason":"activeWork","activity":activity}}),
            );
        }
        if check_only {
            // 老 Host 缺少活动快照时，只有后续 ifIdle 的原子准入可以证明空闲。
            return Ok(
                json!({"readiness":"ready","outcome":if activity.is_some() {"idle"} else {"ifIdleRequired"},"stopped":false}),
            );
        }
    }
    let writer = writer.context("lifecycle write not admitted")?;
    let id = live.client.identity();
    let request_id = request.request_id.unwrap_or_else(Uuid::new_v4);
    if intent == Intent::QuitInterface && (live.managed || !live.hello["appRunId"].is_null()) {
        return Ok(json!({"stopped":false,"outcome":"detached","settled":true}));
    }
    ensure!(
        live.supports(if intent == Intent::QuitInterface {
            "idleReleaseV1"
        } else {
            "stopOperations"
        }),
        wire::error("CAPABILITY_UNAVAILABLE", "Host lacks lifecycle capability")
    );
    let use_prepare = if let Some((target_ver, target_dig)) = &request.update {
        // Only an explicit unstaged identity permits a first-transition stop.
        // Hosts without this metadata retain their original prepare/apply protocol.
        let prepare = live.staged()? || live.hello["stagedRuntime"] != false;
        if prepare {
            live.attachable().await?;
        } else {
            ensure!(
                strategy == StopStrategy::IfIdle,
                wire::error("invalidUpdateTarget", "first transition requires ifIdle")
            );
            // `C2` Branch 2: Older un-staged app-bundled running Host (`Resources/areal-core/bin/areal`,
            // no `ACTIVE` staged digest, where `host.update prepare` rejects `"unmanaged executable layout"`).
            // Enforce external-owner, version, and staged `payload/areal-core/bin/areal` verification BEFORE issuing stop!
            if let Err(err) = live.attachable_for_first_transition().await {
                if err
                    .downcast_ref::<wire::Error>()
                    .is_some_and(|w| w.code == "invalidUpdateTarget")
                {
                    let mut blocked = json!({
                        "outcome": "blocked",
                        "settled": true,
                        "stopped": false,
                        "code": "invalidUpdateTarget",
                        "blocker": { "reason": if live.managed { "managedService" } else { "externalDesktopOwner" } }
                    });
                    if let Some(req_id) = request.request_id {
                        blocked["requestId"] = json!(req_id);
                    }
                    return Ok(blocked);
                }
                return Err(err);
            }
            if crate::server::updates::compare_versions(
                target_ver,
                &live.client.identity().executable_version,
            )? != std::cmp::Ordering::Greater
            {
                return Err(wire::error(
                    "invalidUpdateTarget",
                    "target version must be strictly newer than running Host",
                ));
            }
            crate::staged_runtime::Upgrade::prepare_first_transition(home, target_ver, target_dig)
                .await
                .map_err(|e| wire::error("invalidUpdateTarget", e.to_string()))?;
        }
        prepare
    } else {
        false
    };
    let update = request.update.as_ref().map(|(version, digest)| Update {
        version: version.clone(),
        digest: digest.clone(),
        prepare_id: Uuid::new_v4(),
        action: if use_prepare {
            "prepare".into()
        } else {
            "handover".into()
        },
    });
    let mut item = Anchor {
        request_id,
        home: home.to_owned(),
        target_host_id: id.host_id.parse()?,
        target_generation: id.generation.parse()?,
        intent,
        strategy,
        pid: id.pid,
        process_instance: anchor::process_instance(id.pid).await?,
        update,
    };
    item.validate(home)?;
    if intent == Intent::QuitInterface {
        writer.remember(&item)?;
        *active = Some(item);
        let response = live
            .client
            .release_when_unused(&request_id.to_string())
            .await?;
        ensure!(
            response["state"] == "armed"
                && response["requestId"] == request_id.to_string()
                && response["generation"] == id.generation,
            "unconfirmed release"
        );
        return Ok(
            json!({"stopped":false,"outcome":"released","requestId":request_id,"settled":true}),
        );
    }
    writer.save(std::slice::from_ref(&item))?;
    *active = Some(item.clone());
    if let Err(e) = item.recheck(&live).await {
        writer.save(&[])?;
        return Err(e);
    }
    let result = dispatch(&writer, &mut item, &live).await;
    *active = Some(item.clone());
    let view = match result {
        Ok(value)
            if item.update.is_none()
                || (item.update.as_ref().is_some_and(|u| u.action == "handover")
                    && crate::settled_refusal(&value)) =>
        {
            receipt::reconcile(&item, Some(&live), Some(value)).await?
        }
        Ok(value) if item.update.as_ref().is_some_and(|u| u.action == "prepare") => {
            receipt::preparation_refusal(&item, &value)
        }
        Err(e)
            if e.downcast_ref::<crate::client::RemoteError>()
                .is_some_and(|e| {
                    matches!(
                        e.code.as_str(),
                        "stopInProgress"
                            | "requestConflict"
                            | "methodNotFound"
                            | "generationMismatch"
                            | "invalidRequest"
                            | "invalidUpdateTarget"
                            | "updateUnavailable"
                            | "admissionUnknown"
                    )
                })
                && live
                    .client
                    .operation(&item.request_id.to_string())
                    .await
                    .is_ok_and(|receipt| receipt.is_none()) =>
        {
            receipt::refusal(&item)
        }
        _ => recover_dispatch(&item).await?,
    };
    if view["settled"] == true {
        writer.retire(&item)?;
    }
    Ok(view)
}

fn handover(item: &Anchor) -> Option<&Update> {
    item.update
        .as_ref()
        .filter(|u| u.action == "handover" && item.strategy == StopStrategy::IfIdle)
}

fn stopped_handover<'a>(item: &'a Anchor, view: &Value) -> Option<&'a Update> {
    handover(item).filter(|_| view["settled"] == false && crate::completed_stop(&view["receipt"]))
}

async fn recover_dispatch(item: &Anchor) -> Result<Value> {
    let mut handover_launched = false;
    loop {
        // 切代中仅等待原回执和后继。断线后绝不重新调用 stop 或 apply。
        let next = Live::connect(&item.home).await.ok();
        let recovered = receipt::reconcile(item, next.as_ref(), None).await;
        if item.update.is_none() && !(next.is_none() && recovered.as_ref().is_err_and(would_block))
        {
            return recovered;
        }
        if let Ok(result) = recovered {
            if result["settled"] == true {
                return Ok(result);
            }
            if !handover_launched && let Some(update) = stopped_handover(item, &result) {
                complete_first_transition_launch(item, update).await?;
                handover_launched = true;
                continue;
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn complete_first_transition_launch(item: &Anchor, update: &Update) -> Result<()> {
    let stop_id = item.request_id.to_string();
    crate::wait_released_for_stop(
        &item.home,
        item.target_generation,
        &item.target_host_id.to_string(),
        Some(&stop_id),
    )
    .await?;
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
    #[cfg(test)]
    if INTERRUPT_HANDOVER.with(|flag| flag.replace(false)) {
        anyhow::bail!("simulated interruption after stop");
    }
    let upgrade = crate::staged_runtime::Upgrade::prepare_first_transition(
        &item.home,
        &update.version,
        &update.digest,
    )
    .await?;
    let Some(lock) = crate::service_run::acquire_host_lock(&item.home, false).await? else {
        // Another caller already acquired `host.lock`; outer `recover_dispatch` will authenticate it.
        return Ok(());
    };
    let staged_exe = upgrade.commit_first_transition(&item.home, &lock)?;
    drop(lock);
    #[cfg(test)]
    if let Some(custom_args) = TEST_HANDOVER_LAUNCH_ARGS.with(|cell| cell.borrow().clone()) {
        let arg_refs: Vec<&str> = custom_args.iter().map(String::as_str).collect();
        let _ = Client::launch_executable_with_args_at(
            item.home.clone(),
            &staged_exe,
            &arg_refs,
            Duration::from_secs(30),
        )
        .await?;
        return Ok(());
    }
    let _ = Client::launch_executable_at(item.home.clone(), &staged_exe, Duration::from_secs(30))
        .await?;
    Ok(())
}

async fn dispatch(writer: &Writer<'_>, item: &mut Anchor, live: &Live) -> Result<Value> {
    let id = item.request_id.to_string();
    let generation = item.target_generation.to_string();
    let Some(update) = &item.update else {
        return live.client.stop(&id, &generation, item.strategy).await;
    };
    if update.action == "handover" {
        return live.client.stop(&id, &generation, item.strategy).await;
    }
    let result = live
        .client
        .prepare_update(&update.prepare_id.to_string(), &generation, &update.version)
        .await?;
    ensure!(
        receipt::matches_preparation(item, update, &result),
        "update preparation unconfirmed"
    );
    if result["state"] == "blocked" {
        return Ok(result);
    }
    let version = update.version.clone();
    item.recheck(live).await?;
    let mut applying = item.clone();
    applying.update.as_mut().unwrap().action = "apply".into();
    writer.save(std::slice::from_ref(&applying))?;
    *item = applying;
    live.client
        .apply_update(&id, &generation, &version, item.strategy)
        .await
}

fn would_block(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::WouldBlock)
}

// 只读探测不能创建命名锁。无锁与锁忙必须区分，后者可能是正在启动的 Host。
fn offline_lock(home: &Path) -> Result<Option<std::fs::File>> {
    let path = home.join("host.lock");
    let lock = match storage::open_private(&path, false) {
        Ok(lock) => lock,
        Err(e)
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    lock.try_lock_exclusive()?;
    storage::check_lock_identity(&lock, &path)?;
    Ok(Some(lock))
}

fn offline_probe(home: &Path, unconfirmed: bool) -> Result<Value> {
    match offline_lock(home) {
        Ok(_lock) => {
            if areal_local_service::inventory::tracked(home)? {
                let inv = areal_local_service::inventory::load(home)?;
                let _fences = inv.hold_all(home)?;
            }
            Ok(absent_status(unconfirmed))
        }
        Err(e) if would_block(&e) => Ok(busy_status()),
        Err(e) => Err(e),
    }
}

fn busy_status() -> Value {
    json!({"outcome":"UNKNOWN","settled":false,"stopped":false,"readiness":"blocked","blocker":{"reason":"hostLockBusy"}})
}

fn absent_status(unconfirmed: bool) -> Value {
    json!({"live":false,"state":"absent","outcome":if unconfirmed {"UNKNOWN"} else {"absent"},
      "settled":false,"stopped":false,"readiness":"offline","activity":null})
}

async fn status(home: &Path, live: Option<&Live>) -> Result<Value> {
    if let Some(live) = live {
        let mut status: Value = live
            .client
            .clone()
            .with_lifecycle_v2()
            .call("host.status", json!({}))
            .await?;
        let id = live.client.identity();
        ensure!(
            status["hostId"] == id.host_id && status["generation"] == id.generation,
            "status target changed"
        );
        status["live"] = json!(true);
        status["settled"] = json!(false);
        status["executableVersion"] = json!(id.executable_version);
        status["target"] = live.target();
        let admission = live.admission().await?;
        status["activity"] = if live.supports("activity") {
            json!(live.client.activity().await?)
        } else {
            Value::Null
        };
        status["outcome"] = json!(if admission["attachable"] == true {
            "running"
        } else {
            "blocked"
        });
        status["blocker"] = admission["blocker"].clone();
        status["admission"] = admission;
        return Ok(status);
    }
    let _lock = match offline_lock(home) {
        Ok(Some(lock)) => lock,
        Ok(None) => return Ok(absent_status(false)),
        Err(e) if would_block(&e) => return Ok(busy_status()),
        Err(e) => return Err(e),
    };
    if !home.join("host/service-run.json").try_exists()?
        && !home.join("host/stop.json").try_exists()?
    {
        return Ok(absent_status(false));
    }
    let mut status = crate::offline_service_status(home)?;
    status["outcome"] = if status["state"] == "unavailable" {
        json!("UNKNOWN")
    } else {
        status["state"].clone()
    };
    status["activity"] = Value::Null;
    Ok(status)
}

// 只供已独占旧空间的离线封存使用。原请求留在原处，不替未知停机生成回执。
pub(crate) fn verify_abandoned_stop(
    home: &Path,
    id: &crate::HostIdentity,
    stop: &Value,
) -> Result<()> {
    let pending =
        status_history(home, None).map_err(|_| anyhow::anyhow!("invalid lifecycle history"))?;
    ensure!(
        pending.is_empty()
            || matches!(pending.as_slice(), [item]
            if item.intent == Intent::StopHost && item.update.is_none()
                && item.pid == id.pid && item.target_host_id.to_string() == id.host_id
                && item.target_generation.to_string() == id.generation
                && item.request_id.to_string() == stop["requestId"]
                && json!(item.strategy) == stop["strategy"]),
        "unresolved lifecycle request"
    );
    Ok(())
}

// Host 启动时可能已移除旧代 stop/update 指针，但桌面仍需核实原请求。
pub(crate) fn protected_operations(home: &Path) -> Result<Vec<String>> {
    let mut ids = Vec::new();
    for item in anchor::pending(home)? {
        let id = item.request_id.to_string();
        if let Some(update) = item.update {
            ids.push(update.prepare_id.to_string());
            if update.action == "apply" {
                let op: Value = crate::records::read(&wire::operation_path(home, &id))?;
                let stop = op["receipt"]["stopRequestId"]
                    .as_str()
                    .context("missing stop reference")?;
                wire::request_id(stop)?;
                ids.push(stop.to_owned());
            }
        }
        ids.push(id);
    }
    Ok(ids)
}

#[cfg(test)]
mod tests;
