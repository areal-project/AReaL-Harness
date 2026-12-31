use super::{Host, Operation, Stop};
use crate::{ProjectActivity, StopStrategy, VERSION, wire};
use anyhow::{Context, Result, ensure};
use areal_local_service::{native_process::TrustedCommand, storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    request_id: String,
    expected_generation: String,
    action: Action,
    target_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    strategy: Option<StopStrategy>,
}
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Prepare,
    Apply,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    prepare_request_id: String,
    apply_request_id: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    installation: PathBuf,
    entry: PathBuf,
    bundle: PathBuf,
    version: String,
    manifest_digest: String,
    homebrew: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    staged: Option<crate::staged_runtime::Upgrade>,
}

#[path = "upgrade_handoff.rs"]
pub(crate) mod handoff;

pub async fn recover_pointer(home: &Path, kind: &str, confirm: Option<&str>) -> Result<Value> {
    use std::io::Read;
    ensure!(matches!(kind, "stop" | "update"), "invalid pointer kind");
    storage::check_private_dir(home)?;
    let dir = home.join("host");
    storage::check_private_dir(&dir)?;
    let path = dir.join(format!("{kind}.json"));
    let file = storage::open_private(&path, false)?;
    let mut bytes = Vec::new();
    (&file).take(262145).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 262144, "pointer too large");
    let digest = storage::digest(&bytes);
    let parsed = (kind == "update")
        .then(|| serde_json::from_slice::<Pending>(&bytes).ok())
        .flatten();
    let corrupt = if kind == "update" {
        parsed.is_none()
    } else {
        !serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| super::valid_stop_pointer(&v))
    };
    let Some(expected) = confirm else {
        let mut view = json!({"kind":kind,"sha256":digest,"corrupt":corrupt});
        if let Some(pointer) = parsed {
            view["prepareRequestId"] = json!(pointer.prepare_request_id);
            view["applyRequestId"] = json!(pointer.apply_request_id);
            view["recovery"] = json!(if pointer.apply_request_id.is_some() {
                "Inspect the original apply and stop with host operation. Never resubmit an unverified update."
            } else {
                "Only a missing prepare receipt with no apply or stop evidence can be archived offline."
            });
        }
        return Ok(view);
    };
    ensure!(
        (corrupt || parsed.is_some()) && digest == expected,
        "pointer changed or structurally valid"
    );
    let lock = crate::service_run::acquire_host_lock(home, false)
        .await?
        .context("Host is running")?;
    if let Some(pointer) = &parsed {
        wire::request_id(&pointer.prepare_request_id)?;
        ensure!(
            pointer.apply_request_id.is_none()
                && crate::records::optional::<Operation>(&wire::operation_path(
                    home,
                    &pointer.prepare_request_id
                ))?
                .is_none()
                && storage::read_optional::<Value>(&dir.join("stop.json"))?.is_none(),
            "only an orphan prepare pointer without apply or stop can be archived; inspect the original request with host operation"
        );
    }
    verify_lifecycle_ledger(home, parsed.is_some())?;
    storage::check_lock_identity(&lock, &home.join("host.lock"))?;
    storage::check_lock_identity(&file, &path)?;
    ensure!(std::fs::read(&path)? == bytes, "pointer changed");
    let suffix = if corrupt { "corrupt" } else { "orphan" };
    let archive = format!("{kind}.{digest}.{}.{suffix}", uuid::Uuid::new_v4());
    std::fs::rename(&path, dir.join(&archive))?;
    std::fs::File::open(dir)?.sync_all()?;
    Ok(json!({"kind":kind,"sha256":digest,"archived":archive}))
}

fn verify_lifecycle_ledger(home: &Path, prepare_only: bool) -> Result<()> {
    // 即使用户确认也不能掩盖已派发的未结算操作。
    let operations = home.join("host/operations");

    for entry in crate::records::list(&operations)? {
        let op: Operation = crate::records::read(&entry)?;
        if prepare_only {
            ensure!(
                op.receipt.is_object()
                    && op.receipt["requestId"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty() && wire::operation_path(home, id) == entry)
                    && op.receipt["method"]
                        .as_str()
                        .is_some_and(|method| !method.is_empty())
                    && op.receipt["action"] != "apply"
                    && op.receipt["method"] != "host.stop"
                    && !op.receipt["projects"].is_array()
                    && op.evidence["stopDispatch"] != "started",
                "operation ledger cannot exclude apply or stop dispatch"
            );
        }
        if op.receipt["method"] != "host.update"
            && op.receipt["method"] != "host.stop"
            && !op.receipt["projects"].is_array()
        {
            continue;
        }
        ensure!(
            ["hostId", "generation"]
                .iter()
                .all(|&k| op.receipt[k].as_str().is_some_and(|v| !v.is_empty())),
            "missing lifecycle identity"
        );
        let request_id = op.receipt["requestId"].as_str().unwrap_or_default();
        ensure!(
            !request_id.is_empty() && wire::operation_path(home, request_id) == entry,
            "operation identity changed"
        );
        if op.receipt["method"] == "host.update" {
            let action = op.receipt["action"].as_str().unwrap_or_default();
            ensure!(
                is_valid_update_receipt(&op, request_id, action)
                    && (op.settled()
                        || (action == "prepare"
                            && op.receipt["state"] == "prepared"
                            && op.evidence["stopDispatch"] == "notStarted")),
                "unsettled lifecycle operation"
            );
        } else if op.receipt["method"] == "host.stop" || op.receipt["projects"].is_array() {
            ensure!(
                is_valid_stop_receipt(&op, request_id)
                    && super::valid_stop_pointer(&op.receipt)
                    && (super::completed_stop(&op.receipt) || super::settled_refusal(&op.receipt)),
                "unsettled lifecycle operation"
            );
        }
    }
    Ok(())
}

pub(crate) fn verify_ordinary_start(home: &Path) -> Result<()> {
    ensure!(
        crate::ServiceInstallation::status(home)?["installed"] == false,
        "installed service owns Host"
    );
    ensure!(
        !unsettled_update(home)?,
        "cannot exclude a controlled update"
    );
    if let Some(stop) = crate::service_run::last_stop(home)? {
        ensure!(
            super::valid_stop_pointer(&stop)
                && (super::completed_stop(&stop) || super::settled_refusal(&stop))
                && crate::records::read::<Operation>(&wire::operation_path(
                    home,
                    stop["requestId"].as_str().unwrap()
                ))?
                .receipt
                    == stop,
            "unverified stop intent"
        );
    }
    verify_lifecycle_ledger(home, false)
}

fn pending(home: &Path) -> Result<Option<Pending>> {
    storage::read_optional(&home.join("host/update.json"))
}

// 只有更新结算方移除指针。准备和明确未派发的拒绝均不保留停止权。
fn inactive_pointer(home: &Path, pending: &Pending) -> bool {
    let (id, action) = match &pending.apply_request_id {
        Some(id) => (id, "apply"),
        None => (&pending.prepare_request_id, "prepare"),
    };
    let Ok(record) = crate::records::read::<Operation>(&wire::operation_path(home, id)) else {
        return false;
    };
    if id.is_empty() || !is_valid_update_receipt(&record, id, action) {
        return false;
    }
    let state = record.receipt["state"].as_str();
    if state == Some("completed") {
        return true;
    }
    if record.evidence["stopDispatch"] == "notStarted" {
        return state == Some("blocked") || (action == "prepare" && state == Some("prepared"));
    }
    if action == "apply"
        && state == Some("blocked")
        && record.evidence["stopDispatch"] == "started"
        && let Some(stop_id) = record.receipt["stopRequestId"].as_str()
        && let Ok(stop) = crate::records::read::<Operation>(&wire::operation_path(home, stop_id))
    {
        return is_valid_stop_receipt(&stop, stop_id)
            && super::valid_stop_pointer(&stop.receipt)
            && stop.receipt["hostId"] == record.receipt["hostId"]
            && stop.receipt["generation"] == record.receipt["generation"]
            && (super::settled_refusal(&stop.receipt) || super::completed_stop(&stop.receipt));
    }
    false
}
// 只释放新操作的准入；不结算原 apply，也不改变已提交的受控换代。
fn historical_record(home: &Path, generation: Option<&str>) -> Result<bool> {
    if !areal_local_service::inventory::tracked(home)? {
        return Ok(false);
    }
    let Ok(Some(p)) = pending(home) else {
        return Ok(false);
    };
    let (id, action) = p
        .apply_request_id
        .as_ref()
        .map_or((&p.prepare_request_id, "prepare"), |id| (id, "apply"));
    let Ok(op) = crate::records::read::<Operation>(&wire::operation_path(home, id)) else {
        return Ok(false);
    };
    let r = &op.receipt;
    let Some(old) = r["generation"].as_str() else {
        return Ok(false);
    };
    if !is_valid_update_receipt(&op, id, action)
        || uuid::Uuid::parse_str(old).is_err()
        || generation == Some(old)
        || r["hostId"] != storage::read::<String>(&home.join("host/identity.json"))?
        || !matches!(
            r["state"].as_str(),
            Some("admissionUnknown" | "acceptedPending" | "settlementIncomplete" | "partial")
        )
    {
        return Ok(false);
    }
    if op.evidence["stopDispatch"] == "started" {
        let Some(stop_id) = r["stopRequestId"].as_str() else {
            return Ok(false);
        };
        let Ok(stop) = crate::records::read::<Operation>(&wire::operation_path(home, stop_id))
        else {
            return Ok(false);
        };
        if !matching_stop(&op, &stop, stop_id) {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn historical_locked(home: &Path, lease: &std::fs::File) -> Result<bool> {
    storage::check_lock_identity(lease, &home.join("host.lock"))?;
    Ok(historical_record(home, None)?
        && areal_local_service::inventory::load(home)?
            .hold_all(home)
            .is_ok())
}

pub(crate) fn unsettled_update(home: &Path) -> Result<bool> {
    if historical_record(home, None)? {
        use fs2::FileExt;
        let lock = storage::open_private(&home.join("host.lock"), false)?;
        if lock.try_lock_exclusive().is_ok() && historical_locked(home, &lock)? {
            return Ok(false);
        }
    }
    match pending(home) {
        Ok(None) => Ok(false),
        Ok(Some(pointer)) => Ok(!inactive_pointer(home, &pointer)),
        Err(_) => Ok(true),
    }
}

pub(crate) fn restart_pending(home: &Path) -> Result<bool> {
    let pending = match pending(home) {
        Ok(Some(pending)) => pending,
        Ok(None) => return Ok(false),
        Err(_) => {
            // host/update.json 损坏时保守保留 restart_pending=true，不崩溃离线状态查询。
            crate::fault_events::record_and_log(
                "updatePointerCorrupt",
                "host.updates",
                "update",
                "update.json",
                true,
            );
            return Ok(true);
        }
    };
    let expected_action = if pending.apply_request_id.is_some() {
        "apply"
    } else {
        "prepare"
    };
    let id = pending
        .apply_request_id
        .as_ref()
        .unwrap_or(&pending.prepare_request_id);
    let record: Operation = match crate::records::read(&wire::operation_path(home, id)) {
        Ok(record) if is_valid_update_receipt(&record, id, expected_action) => record,
        _ => {
            // 更新回执缺失、不可解析或结构损坏时保留 UNKNOWN，不静默清除待重启标志也不崩溃离线查询。
            crate::fault_events::record_and_log(
                "updateReceiptUnreadable",
                "host.updates",
                "update",
                id,
                true,
            );
            return Ok(true);
        }
    };
    match needs_restart(&record.receipt, env!("CARGO_PKG_VERSION")) {
        Ok(needed) => Ok(needed),
        Err(_) => {
            crate::fault_events::record_and_log(
                "updateReceiptUnreadable",
                "host.updates",
                "update",
                id,
                true,
            );
            Ok(true)
        }
    }
}

/// 校验更新回执 JSON 对象满足必需字段（对象、requestId、method、action 与按动作区分的已定义状态），
/// 供更新状态机与诊断模块共享同一权威判定，防止结构损坏的回执绕过 UNKNOWN 保护。
pub(crate) fn is_valid_update_receipt_value(
    receipt: &Value,
    expected_id: &str,
    expected_action: &str,
) -> bool {
    let valid_state = match expected_action {
        "prepare" => matches!(
            receipt["state"].as_str(),
            Some("acceptedPending" | "prepared" | "completed" | "blocked" | "admissionUnknown")
        ),
        "apply" => matches!(
            receipt["state"].as_str(),
            Some(
                "acceptedPending"
                    | "completed"
                    | "blocked"
                    | "partial"
                    | "settlementIncomplete"
                    | "admissionUnknown"
            )
        ),
        _ => false,
    };
    receipt.is_object()
        && receipt["requestId"].as_str() == Some(expected_id)
        && receipt["method"].as_str() == Some("host.update")
        && receipt["action"].as_str() == Some(expected_action)
        && valid_state
}

fn is_valid_update_receipt(record: &Operation, expected_id: &str, expected_action: &str) -> bool {
    is_valid_update_receipt_value(&record.receipt, expected_id, expected_action)
}

/// v1 初始记录带 method，正式停止回执以 projects 和目标身份识别，不能向严格解码器增发字段。
fn is_valid_stop_receipt(record: &Operation, expected_id: &str) -> bool {
    record.receipt.is_object()
        && record.receipt["requestId"].as_str() == Some(expected_id)
        && (record.receipt["method"] == "host.stop"
            || (record.receipt.get("method").is_none()
                && record.receipt["projects"].is_array()
                && record.receipt["version"] == VERSION
                && record.receipt["generation"].is_string()
                && record.receipt["hostId"].is_string()
                && matches!(
                    record.receipt["strategy"].as_str(),
                    Some("cancel" | "ifIdle")
                )))
        && matches!(
            record.receipt["state"].as_str(),
            Some(
                "acceptedPending"
                    | "completed"
                    | "blocked"
                    | "partial"
                    | "settlementIncomplete"
                    | "admissionUnknown"
            )
        )
}

pub(super) struct ProtectedUpdateRefs {
    pub ids: BTreeSet<String>,
    /// 仅当 `host/update.json` 与其引用的整条更新/停止证据链均可解析且完整时为 `true`；
    /// 为 `false` 时 GC 必须暂停裁剪 `host/operations/`，绝不误删未知引用的回执。
    pub complete: bool,
}

/// 收集当前 `host/update.json` 引用的全部受保护操作 ID（prepare、apply 及关联 stopRequestId），
/// 并严格按所有者类型校验引用完整性，确保 24h 过期操作裁剪绝不提前删除仍在使用的更新或关联停止回执。
pub(super) fn protected_update_operation_ids(home: &Path) -> ProtectedUpdateRefs {
    let mut ids = BTreeSet::new();
    let pending = match pending(home) {
        Ok(Some(pending)) => pending,
        Ok(None) => {
            return ProtectedUpdateRefs {
                ids,
                complete: true,
            };
        }
        Err(_) => {
            crate::fault_events::record_and_log(
                "updatePointerCorrupt",
                "host.gc",
                "update",
                "update.json",
                true,
            );
            return ProtectedUpdateRefs {
                ids,
                complete: false,
            };
        }
    };
    ids.insert(pending.prepare_request_id.clone());
    let mut complete =
        crate::records::read::<Operation>(&wire::operation_path(home, &pending.prepare_request_id))
            .is_ok_and(|op| is_valid_update_receipt(&op, &pending.prepare_request_id, "prepare"));
    if let Some(apply_id) = &pending.apply_request_id {
        ids.insert(apply_id.clone());
        match crate::records::read::<Operation>(&wire::operation_path(home, apply_id)) {
            Ok(record) if is_valid_update_receipt(&record, apply_id, "apply") => {
                if let Some(stop_id) = record.receipt["stopRequestId"].as_str() {
                    ids.insert(stop_id.to_owned());
                    if record.evidence["stopDispatch"] == "started" {
                        complete &=
                            crate::records::read::<Operation>(&wire::operation_path(home, stop_id))
                                .is_ok_and(|stop| matching_stop(&record, &stop, stop_id));
                    }
                } else if record.evidence["stopDispatch"] == "started" {
                    // stop 已派发但 apply 回执缺少 stopRequestId，无法穷举受保护的停止回执。
                    complete = false;
                }
            }
            _ => {
                // apply 回执缺失、不可读或结构损坏时无法解析关联的 stopRequestId，必须暂停 operations GC。
                complete = false;
            }
        }
    }
    ProtectedUpdateRefs { ids, complete }
}

fn matching_stop(apply: &Operation, stop: &Operation, id: &str) -> bool {
    is_valid_stop_receipt(stop, id)
        && ["hostId", "generation"].iter().all(|&key| {
            apply.receipt[key]
                .as_str()
                .is_some_and(|value| !value.trim().is_empty())
                && apply.receipt[key] == stop.receipt[key]
        })
}

fn reservation(
    home: &Path,
    receipt: impl Fn(&str) -> Result<Option<Operation>>,
) -> Result<UpdateStopReservation> {
    let pending = match pending(home) {
        Ok(Some(pending)) => pending,
        Ok(None) => return Ok(UpdateStopReservation::None),
        Err(_) => {
            // 指针文件损坏时冻结冲突更新与停止，绝不放行任何 ID 进入新建停止。
            return Ok(UpdateStopReservation::BlockedUnknown);
        }
    };
    let Some(id) = pending.apply_request_id else {
        // prepare-only 指针仍须核验原 prepare 回执结构有效，防止回执缺失或结构损坏时被静默覆盖。
        return match receipt(&pending.prepare_request_id) {
            Ok(Some(record))
                if is_valid_update_receipt(&record, &pending.prepare_request_id, "prepare") =>
            {
                Ok(UpdateStopReservation::None)
            }
            Ok(_) | Err(_) => Ok(UpdateStopReservation::BlockedUnknown),
        };
    };
    let record = match receipt(&id) {
        Ok(Some(record)) if is_valid_update_receipt(&record, &id, "apply") => record,
        Ok(_) | Err(_) => {
            // 原 apply 回执缺失、损坏或结构不合法时严格冻结冲突更新/停止，绝不放行给 stop_host_new()。
            return Ok(UpdateStopReservation::BlockedUnknown);
        }
    };
    if record.receipt["state"] == "completed"
        || (record.receipt["state"] == "blocked" && record.evidence["stopDispatch"] == "notStarted")
    {
        return Ok(UpdateStopReservation::None);
    }
    let Some(stop_id) = record.receipt["stopRequestId"].as_str() else {
        return Ok(UpdateStopReservation::BlockedUnknown);
    };
    // 仅当关联 stop 回执本身存在且结构合法时，才允许以该 stop ID 进入原回执核对路径。
    match receipt(stop_id) {
        Ok(Some(stop_rec)) if matching_stop(&record, &stop_rec, stop_id) => {
            if record.receipt["state"] == "blocked"
                && super::valid_stop_pointer(&stop_rec.receipt)
                && (super::completed_stop(&stop_rec.receipt)
                    || super::settled_refusal(&stop_rec.receipt))
            {
                return Ok(UpdateStopReservation::None);
            }
            Ok(UpdateStopReservation::ExistingStop(stop_id.to_owned()))
        }
        Ok(_) | Err(_) => Ok(UpdateStopReservation::BlockedUnknown),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum UpdateStopReservation {
    /// 无未决更新占用，允许新更新与新停止。
    None,
    /// 存在可读且磁盘落盘的关联 stop 回执：仅允许以该 stop ID 进入原回执核对路径，绝不可落入新建停止。
    ExistingStop(String),
    /// 更新指针或关联回执缺失/损坏（UNKNOWN）：严格冻结一切冲突更新与停止准入。
    BlockedUnknown,
}

fn needs_restart(receipt: &Value, running: &str) -> Result<bool> {
    Ok(receipt["state"] != "completed"
        && compare_versions(
            receipt["targetVersion"]
                .as_str()
                .context("missing update target version")?,
            running,
        )? == std::cmp::Ordering::Greater)
}

fn valid_version(version: &str) -> bool {
    release_order(version).is_ok()
}

// 与统一发版脚本一致：只接受 X.Y.Z 和 X.Y.Z-beta.N，正式版排在同号 beta 之后。
fn release_order(version: &str) -> Result<(u64, u64, u64, bool, u64)> {
    let number = |part: &str| -> Result<u64> {
        ensure!(
            !part.is_empty()
                && part.bytes().all(|c| c.is_ascii_digit())
                && (part == "0" || !part.starts_with('0')),
            "invalid release version: {version}"
        );
        Ok(part.parse()?)
    };
    let (base, beta) = match version.split_once("-beta.") {
        Some((base, beta)) => {
            let beta = number(beta)?;
            ensure!(beta > 0, "invalid beta version: {version}");
            (base, Some(beta))
        }
        None => (version, None),
    };
    let parts: Vec<_> = base.split('.').collect();
    ensure!(parts.len() == 3, "invalid release version: {version}");
    Ok((
        number(parts[0])?,
        number(parts[1])?,
        number(parts[2])?,
        beta.is_none(),
        beta.unwrap_or(0),
    ))
}

pub(crate) fn compare_versions(left: &str, right: &str) -> Result<std::cmp::Ordering> {
    Ok(release_order(left)?.cmp(&release_order(right)?))
}

fn require_upgrade(target: &str, running: &str) -> Result<()> {
    ensure!(
        compare_versions(target, running)? == std::cmp::Ordering::Greater,
        "target {target} must be newer than running Host {running}; downgrades and same-version switches are not supported"
    );
    Ok(())
}

fn layout(executable: &Path, version: &str) -> Result<Target> {
    ensure!(valid_version(version), "invalid target version");
    let executable = executable.canonicalize()?;
    let bin = executable.parent().context("missing binary directory")?;
    ensure!(
        bin.file_name().is_some_and(|v| v == "bin"),
        "source builds have no installed update target"
    );
    let current = bin.parent().context("missing bundle directory")?;
    let brew = areal_local_service::homebrew_keg(current);
    let (installation, entry, bundle, homebrew) = if let Some(keg) = brew {
        let formula = keg.parent().unwrap();
        let name = formula
            .file_name()
            .and_then(|v| v.to_str())
            .context("invalid formula")?;
        ensure!(
            matches!(name, "areal" | "areal-beta"),
            "unsupported formula"
        );
        let prefix = formula
            .parent()
            .unwrap()
            .parent()
            .context("missing brew prefix")?;
        let entry = areal_local_service::cli_entries(&prefix.join("opt").join(name))
            .into_iter()
            .find(|path| path.is_file())
            .context("missing Homebrew CLI entry")?;
        let resolved = entry.canonicalize()?;
        let bundle = resolved
            .parent()
            .and_then(Path::parent)
            .context("missing target keg")?
            .to_owned();
        let target_keg =
            areal_local_service::homebrew_keg(&bundle).context("invalid target keg")?;
        ensure!(
            target_keg.parent() == Some(formula) && resolved == bundle.join("bin/areal"),
            "entry changed installation"
        );
        let receipt = |root: &Path| -> Result<Value> {
            Ok(serde_json::from_slice(&std::fs::read(
                root.join("INSTALL_RECEIPT.json"),
            )?)?)
        };
        let old = receipt(keg)?;
        let new = receipt(target_keg)?;
        ensure!(
            old["source"]["tap"].as_str().is_some_and(|v| !v.is_empty())
                && old["source"]["tap"] == new["source"]["tap"],
            "formula source changed"
        );
        ensure!(
            new["source"]["versions"]["stable"] == version
                && version.contains("-beta.") == (name == "areal-beta"),
            "formula version or channel changed"
        );
        (formula.to_owned(), entry, bundle, true)
    } else {
        let versions = current.parent().context("missing version directory")?;
        ensure!(
            versions.file_name().is_some_and(|v| v == "areal")
                && versions
                    .parent()
                    .is_some_and(|p| p.file_name().is_some_and(|v| v == "lib")),
            "unmanaged executable layout"
        );
        let prefix = versions
            .parent()
            .and_then(Path::parent)
            .context("missing installer prefix")?;
        let suffix = if cfg!(target_os = "macos") {
            "macos-arm64"
        } else {
            "linux-x86_64"
        };
        ensure!(
            current
                .file_name()
                .is_some_and(|v| v == format!("{}-{suffix}", env!("CARGO_PKG_VERSION")).as_str()),
            "unmanaged version directory"
        );
        let bundle = versions.join(format!("{version}-{suffix}"));
        let entry = areal_local_service::cli_entries(prefix)
            .into_iter()
            .find(|entry| {
                entry.is_symlink()
                    && entry
                        .canonicalize()
                        .is_ok_and(|path| path == bundle.join("bin/areal"))
            })
            .context("stable entry must already point to the requested installed target")?;
        (prefix.to_owned(), entry, bundle, false)
    };
    ensure!(
        (homebrew || entry.is_symlink()) && entry.canonicalize()? == bundle.join("bin/areal"),
        "stable entry must already point to the requested installed target"
    );
    let bundle = bundle.canonicalize()?;
    let manifest_digest = storage::digest(&std::fs::read(bundle.join("manifest.json"))?);
    let target = Target {
        installation,
        entry,
        bundle,
        version: version.to_owned(),
        manifest_digest,
        homebrew,
        staged: None,
    };
    target.verify()?;
    Ok(target)
}

impl Target {
    fn executable(&self) -> PathBuf {
        self.bundle.join("bin/areal")
    }
    fn verify(&self) -> Result<()> {
        self.verified_manifest().map(drop)
    }
    fn verified_manifest(&self) -> Result<Value> {
        if let Some(staged) = &self.staged {
            return staged.verified_core(&self.executable(), &self.version);
        }
        ensure!(
            (self.homebrew || self.entry.is_symlink())
                && self.entry.canonicalize()? == self.executable(),
            "stable entry changed after preparation"
        );
        ensure!(
            self.bundle.canonicalize()? == self.bundle,
            "bundle path changed"
        );
        let bytes = std::fs::read(self.bundle.join("manifest.json"))?;
        ensure!(
            storage::digest(&bytes) == self.manifest_digest,
            "manifest changed after preparation"
        );
        let manifest: Value = serde_json::from_slice(&bytes)?;
        let platform = if cfg!(target_os = "macos") {
            "darwin/arm64"
        } else {
            "linux/x86_64"
        };
        ensure!(
            matches!(manifest["manifestVersion"].as_u64(), Some(1 | 2))
                && manifest["productVersion"] == format!("areal {}", self.version)
                && manifest["platform"] == platform,
            "manifest version or platform mismatch"
        );
        self.check_manifest(&manifest)?;
        let expected = manifest["files"]
            .as_object()
            .context("missing bundle inventory")?;
        self.check_files(expected)?;
        Ok(manifest)
    }
    fn check_manifest(&self, manifest: &Value) -> Result<()> {
        if manifest["manifestVersion"] == 2 {
            let identity = &manifest["coreBuild"];
            ensure!(
                identity["inputHash"]
                    .as_str()
                    .is_some_and(|v| v.len() == 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
                    && ["sourceRevision", "apiVersion", "stateVersion"]
                        .iter()
                        .all(|k| identity[k] == manifest[k])
                    && matches!(identity["workingTree"].as_str(), Some("true" | "false"))
                    && (identity["workingTree"] == "true") == (manifest["workingTree"] == true),
                "Core build identity does not match manifest"
            );
        } else {
            ensure!(self.staged.is_none(), "missing signed Core build identity");
        }
        Ok(())
    }
    fn check_files(&self, expected: &serde_json::Map<String, Value>) -> Result<()> {
        for required in [
            "bin/areal",
            "libexec/areal/areal-runtime",
            "libexec/areal/areal-runtime-fs",
            "LICENSE",
        ] {
            ensure!(
                expected.contains_key(required),
                "incomplete bundle: {required}"
            );
        }
        if cfg!(target_os = "linux") {
            ensure!(
                expected.contains_key("libexec/areal/areal-runtime-reaper"),
                "missing runtime reaper"
            );
        }
        let mut actual = BTreeSet::new();
        inventory(&self.bundle, &self.bundle, &mut actual, self.homebrew)?;
        ensure!(
            actual == expected.keys().cloned().collect(),
            "bundle file inventory mismatch"
        );
        for (name, hash) in expected {
            let path = Path::new(name);
            ensure!(
                !name.contains('\\')
                    && !path.is_absolute()
                    && path
                        .components()
                        .all(|v| matches!(v, std::path::Component::Normal(_))),
                "unsafe inventory path"
            );
            ensure!(
                hash.as_str()
                    == Some(storage::digest(&std::fs::read(self.bundle.join(path))?).as_str()),
                "bundle checksum mismatch: {name}"
            );
        }
        Ok(())
    }
    fn reader_version(&self) -> Result<u64> {
        let manifest = self.verified_manifest()?;
        if self.staged.is_some() {
            self.check_manifest(&manifest)?;
        }
        manifest["stateVersion"]
            .as_u64()
            .filter(|v| (1..=u64::from(u32::MAX)).contains(v))
            .context("missing or invalid target stateVersion")
    }
    async fn check_program(&self) -> Result<Option<String>> {
        #[cfg(test)]
        if self.staged.is_some()
            && std::env::var_os("AREAL_TEST_STAGED_HOST_ENTRY").as_deref()
                == Some(std::ffi::OsStr::new("1"))
        {
            return Ok(None);
        }
        let mut command = TrustedCommand::persistent(&self.executable())?;
        command.arg("--version");
        let output = command.output(Duration::from_secs(30)).await?;
        ensure!(
            output.status.success()
                && areal_local_service::cli_version(std::str::from_utf8(&output.stdout)?.trim())
                    == Some(self.version.as_str()),
            "installed executable version mismatch"
        );
        if self.staged.is_some() {
            // 暂存清单已在启动探针前验证，apply 还会按原摘要重新验证。
            return Ok(None);
        }
        // 安装目录没有独立的清单签名。只为与目标二进制自报构建一致的清单摘要留下证明。
        let mut command = TrustedCommand::persistent(&self.executable())?;
        command.arg("build-info");
        let info = command.output(Duration::from_secs(30)).await?;
        let manifest = self.verified_manifest()?;
        let verified = info.status.success()
            && serde_json::from_slice::<Value>(&info.stdout).is_ok_and(|build| {
                build["stateVersion"] == manifest["stateVersion"]
                    && (manifest["manifestVersion"] == 1 || build == manifest["coreBuild"])
            });
        Ok(verified.then(|| self.manifest_digest.clone()))
    }
}

fn inventory(
    root: &Path,
    directory: &Path,
    files: &mut BTreeSet<String>,
    homebrew: bool,
) -> Result<()> {
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        let relative = path
            .strip_prefix(root)?
            .to_str()
            .context("non-UTF8 inventory path")?
            .to_owned();
        let meta = std::fs::symlink_metadata(&path)?;
        ensure!(
            !meta.file_type().is_symlink(),
            "bundle contains symlink: {relative}"
        );
        if homebrew
            && (relative == ".brew"
                || relative == "INSTALL_RECEIPT.json"
                || relative == "sbom.spdx.json")
        {
            continue;
        }
        if meta.is_dir() {
            inventory(root, &path, files, homebrew)?;
        } else {
            ensure!(meta.is_file(), "unsupported bundle member");
            if relative != "manifest.json" {
                files.insert(relative);
            }
        }
    }
    Ok(())
}

fn store_error(error: anyhow::Error) -> anyhow::Error {
    if error.is::<wire::Error>() {
        error
    } else {
        wire::error("invalidUpdateTarget", error.to_string())
    }
}

impl Host {
    fn check_stores(&self, reader: u64, fenced: bool) -> Result<Vec<std::fs::File>> {
        use std::{
            fs,
            io::{ErrorKind, Read},
            os::unix::fs::OpenOptionsExt,
        };
        // 沿用 Core 离线持久会话的读取上限；超限不能按损坏记录放行。
        const MAX_BYTES: u64 = 64 << 20;
        #[derive(Deserialize)]
        struct Header {
            version: u64,
        }

        // slots 包含导入和休眠登记。另查磁盘上的直接登记、工作区绑定和未加载的默认目录。
        let registered: BTreeSet<_> = self
            .registrations()
            .into_iter()
            .map(|r| r.data_dir)
            .collect();
        let mut roots = registered.clone();
        for path in crate::records::list(&self.home.join("host/projects"))? {
            roots.insert(crate::records::read::<crate::ProjectRegistration>(&path)?.data_dir);
        }
        for path in storage::json_records(&self.home.join("workspaces"), false)? {
            roots.insert(storage::read::<PathBuf>(&path)?);
        }
        roots.insert(self.home.join("state"));
        let mut parents = BTreeSet::from([
            self.home.join("projects"),
            self.home.join("instances"),
            self.home.join("workbench/native"),
        ]);
        parents.extend(self.registry.power_sources()?.into_values());
        for parent in parents {
            let entries = match fs::read_dir(&parent) {
                Ok(entries) => entries,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            for entry in entries {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    roots.insert(entry.path().join("state"));
                }
            }
        }
        let mut locks = Vec::new();
        for root in roots {
            ensure!(root.is_absolute(), "invalid project Store root");
            if !root.try_exists()? {
                continue;
            }
            ensure!(root.canonicalize()? == root, "project Store path changed");
            // 已登记项目由 inventory 持锁。额外发现的离线 Store 只打开原锁，绝不创建或清理文件。
            if !registered.contains(&root) {
                let path = root.join("owner.lock");
                if !path.try_exists()? {
                    ensure!(
                        storage::json_records(&root, false)?.is_empty(),
                        wire::error("storageMissing", "offline Store has no owner.lock")
                    );
                    continue;
                }
                let lock = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(&path)?;
                let probe = if fenced {
                    fs2::FileExt::try_lock_exclusive(&lock)
                } else {
                    fs2::FileExt::try_lock_shared(&lock)
                };
                if let Err(e) = probe {
                    ensure!(
                        e.kind() != ErrorKind::WouldBlock,
                        wire::error("storageBusy", "offline Store is in use")
                    );
                    return Err(e.into());
                }
                storage::check_lock_identity(&lock, &path)?;
                locks.push(lock);
            }
            for path in storage::json_records(&root, false)? {
                // 与 Store 的损坏记录隔离一致。只读取顶层版本，正文及嵌套版本不参与判断。
                let Ok(file) = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(path)
                else {
                    continue;
                };
                let meta = file.metadata()?;
                if !meta.is_file() {
                    continue;
                }
                ensure!(
                    meta.len() <= MAX_BYTES,
                    "project session exceeds read limit"
                );
                if let Ok(Header { version }) =
                    serde_json::from_reader(std::io::BufReader::new(file.take(MAX_BYTES)))
                {
                    ensure!(
                        version <= reader,
                        "project session version {version} exceeds target stateVersion {reader}"
                    );
                }
            }
        }
        Ok(locks)
    }

    pub(super) fn update_status(&self) -> Result<Value> {
        let pending = match pending(&self.home) {
            Ok(Some(pending)) => pending,
            Ok(None) => {
                return Ok(
                    json!({"restartPending":false,"targetVersion":null,"prepareRequestId":null,"operation":null}),
                );
            }
            Err(_) => {
                return Ok(json!({
                    "restartPending": true,
                    "targetVersion": null,
                    "prepareRequestId": null,
                    "operation": {
                        "version": VERSION,
                        "requestId": "corrupt-update-pointer",
                        "method": "host.update",
                        "hostId": self.identity.host_id,
                        "generation": self.identity.generation,
                        "state": "admissionUnknown",
                        "message": "Update pointer host/update.json is unreadable; conflicting updates blocked until reconciled.",
                    }
                }));
            }
        };
        let id = pending
            .apply_request_id
            .as_ref()
            .unwrap_or(&pending.prepare_request_id);
        let expected_action = if pending.apply_request_id.is_some() {
            "apply"
        } else {
            "prepare"
        };
        let record = match self.receipt(id) {
            Ok(Some(record)) if is_valid_update_receipt(&record, id, expected_action) => record,
            Ok(_) | Err(_) => {
                // 回执缺失、不可读或结构损坏时保留原 ID 与 admissionUnknown，不崩溃状态查询也不静默清除指针。
                return Ok(json!({
                    "restartPending": true,
                    "targetVersion": null,
                    "prepareRequestId": pending.prepare_request_id,
                    "operation": {
                        "version": VERSION,
                        "requestId": id,
                        "method": "host.update",
                        "hostId": self.identity.host_id,
                        "generation": self.identity.generation,
                        "action": expected_action,
                        "state": "admissionUnknown",
                        "message": "Inspect this requestId with host operation. If only prepare is missing, diagnose offline with host recover-pointer update. Do not resubmit apply or stop.",
                    }
                }));
            }
        };
        let mut operation = record.receipt.clone();
        if pending.apply_request_id.is_some()
            && operation["state"] != "completed"
            && record.evidence["stopDispatch"] == "started"
        {
            let stop_evidence_missing = match operation["stopRequestId"].as_str() {
                Some(stop_id) => !matches!(
                    self.receipt(stop_id),
                    Ok(Some(stop_rec)) if matching_stop(&record, &stop_rec, stop_id)
                ),
                None => true,
            };
            if stop_evidence_missing {
                // apply 已派发停止但关联 stop 回执缺失或损坏：对外明确投影 admissionUnknown。
                operation["state"] = json!("admissionUnknown");
                operation["message"] = json!(
                    "Cannot verify the original stop. Inspect stopRequestId with host operation and restore the matching receipt before retrying recovery. Do not resubmit apply or stop."
                );
                return Ok(json!({
                    "restartPending": true,
                    "targetVersion": operation["targetVersion"],
                    "prepareRequestId": pending.prepare_request_id,
                    "operation": operation,
                }));
            }
        }
        Ok(
            json!({"restartPending":needs_restart(&operation, &self.identity.executable_version).unwrap_or(true),"targetVersion":operation["targetVersion"],"prepareRequestId":pending.prepare_request_id,"operation":operation}),
        )
    }

    pub(super) fn refresh_update_stop_reservation(&self) {
        self.stop_admission.update_reserved.set(!matches!(
            self.reserved_update_stop(),
            Ok(UpdateStopReservation::None)
        ));
    }

    pub(super) fn reserved_update_stop(&self) -> Result<UpdateStopReservation> {
        if historical_record(&self.home, Some(&self.identity.generation))?
            && self.verify_live_owners().is_ok()
        {
            return Ok(UpdateStopReservation::None);
        }
        reservation(&self.home, |id| self.receipt(id))
    }

    pub(super) async fn update(&self, input: Request) -> Result<Value> {
        let result = self.update_inner(input).await;
        self.refresh_update_stop_reservation();
        result
    }

    async fn update_inner(&self, input: Request) -> Result<Value> {
        self.generation(&input.expected_generation)?;
        wire::request_id(&input.request_id)?;
        let digest = storage::digest(&serde_json::to_vec(
            &json!({"method":"host.update","params":input}),
        )?);
        if let Some(record) = self.receipt(&input.request_id)? {
            ensure!(
                record.digest == digest,
                wire::error(
                    "requestConflict",
                    "requestId already binds another operation"
                )
            );
            return self.reconcile_update(&input.request_id).await;
        }
        ensure!(
            self.client_operation(&input.request_id)?.is_none(),
            wire::error("requestConflict", "requestId belongs to another operation")
        );
        let _guard = self.host_stop_gate.lock().await;
        if let Some(record) = self.receipt(&input.request_id)? {
            ensure!(
                record.digest == digest,
                wire::error(
                    "requestConflict",
                    "requestId already binds another operation"
                )
            );
            drop(_guard);
            return self.reconcile_update(&input.request_id).await;
        }
        ensure!(
            self.client_operation(&input.request_id)?.is_none(),
            wire::error("requestConflict", "requestId belongs to another operation")
        );
        self.admission()?;
        require_upgrade(&input.target_version, &self.identity.executable_version)
            .map_err(|e| wire::error("invalidUpdateTarget", e.to_string()))?;
        ensure!(
            self.stop_admission.app_run_id.is_none() || !matches!(input.action, Action::Apply),
            wire::error("invalidUpdateTarget", "restart Desktop to update this Host")
        );
        ensure!(
            matches!(self.reserved_update_stop()?, UpdateStopReservation::None),
            wire::error(
                "stopInProgress",
                "inspect host update-status and the original request with host operation before any new intent"
            )
        );
        let _active = matches!(input.action, Action::Apply).then(|| self.stop_admission.begin());
        let mut receipt = json!({"version":VERSION,"requestId":input.request_id,"method":"host.update","hostId":self.identity.host_id,"generation":self.identity.generation,"targetVersion":input.target_version,"action":input.action,"state":"acceptedPending"});
        let mut verified_build = None;
        let mut reader = None;
        let target = match input.action {
            Action::Prepare => {
                ensure!(
                    input.strategy.is_none(),
                    wire::error("invalidRequest", "prepare does not accept a stop strategy")
                );
                let target = if crate::staged_runtime::digest().is_some() {
                    let staged =
                        crate::staged_runtime::Upgrade::load(&self.home, &input.target_version)
                            .await
                            .map_err(|e| wire::error("updateUnavailable", e.to_string()))?;
                    let entry = staged.executable();
                    let bundle = entry
                        .ancestors()
                        .nth(2)
                        .context("invalid runtime")?
                        .to_owned();
                    Target {
                        installation: bundle.clone(),
                        entry,
                        bundle,
                        version: input.target_version.clone(),
                        manifest_digest: String::new(),
                        homebrew: false,
                        staged: Some(staged),
                    }
                } else {
                    layout(&self.bin.join("areal"), &input.target_version)
                        .map_err(|e| wire::error("updateUnavailable", e.to_string()))?
                };
                if target.staged.is_some() {
                    target
                        .verify()
                        .map_err(|e| wire::error("invalidUpdateTarget", e.to_string()))?;
                }
                verified_build = target
                    .check_program()
                    .await
                    .map_err(|e| wire::error("invalidUpdateTarget", e.to_string()))?;
                target
            }
            Action::Apply => {
                ensure!(
                    input.strategy.is_some(),
                    wire::error("invalidRequest", "apply requires an explicit strategy")
                );
                if matches!(input.strategy, Some(StopStrategy::IfIdle)) {
                    // 在写入 apply 预约前拒绝已知忙态，停止门内还会复核。
                    self.registry.vault.idle()?;
                }
                let pending = pending(&self.home)?.context(wire::error(
                    "updateUnavailable",
                    "prepare an installed target first",
                ))?;
                let prepared = self
                    .receipt(&pending.prepare_request_id)?
                    .context("missing preparation")?;
                ensure!(
                    prepared.receipt["state"] == "prepared"
                        && prepared.receipt["targetVersion"] == input.target_version,
                    wire::error(
                        "invalidUpdateTarget",
                        "target does not match original preparation"
                    )
                );
                let target: Target = serde_json::from_value(prepared.evidence["target"].clone())?;
                ensure!(
                    target.version == input.target_version
                        && (target.staged.is_some()
                            || prepared.evidence["verifiedBuild"] == target.manifest_digest),
                    wire::error("invalidUpdateTarget", "missing verified target build-info")
                );
                let version = target
                    .reader_version()
                    .map_err(|e| wire::error("invalidUpdateTarget", e.to_string()))?;
                self.check_stores(version, false).map_err(store_error)?;
                reader = Some(version);
                target
            }
        };
        let stop_id = uuid::Uuid::new_v4().to_string();
        ensure!(
            self.receipt(&input.request_id)?.is_none()
                && self.client_operation(&input.request_id)?.is_none(),
            wire::error(
                "requestConflict",
                "requestId was admitted while verifying the installed target"
            )
        );
        if matches!(input.action, Action::Apply) {
            receipt["stopRequestId"] = json!(stop_id);
        }
        self.write_operation(
            &input.request_id,
            &Operation {
                digest: digest.clone(),
                receipt: receipt.clone(),
                evidence: json!({"target":target,"stopDispatch":"notStarted","verifiedBuild":verified_build}),
            },
        )?;
        match input.action {
            Action::Prepare => {
                storage::write(
                    &self.home.join("host/update.json"),
                    &Pending {
                        prepare_request_id: input.request_id.clone(),
                        apply_request_id: None,
                    },
                )?;
                receipt["state"] = json!("prepared");
                self.save(&input.request_id, &digest, &receipt)?;
            }
            Action::Apply => {
                let strategy = input.strategy.unwrap();
                if !strategy.cancel() {
                    let activity = self.activity().await;
                    if !activity.complete
                        || activity.total_active_tasks != 0
                        || activity.projects.iter().any(|p| {
                            !matches!(
                                p,
                                ProjectActivity::Observed {
                                    idle_allowed: true,
                                    ..
                                }
                            )
                        })
                    {
                        receipt["state"] = json!("blocked");
                        receipt["message"] =
                            json!("Host has active or unavailable work; no stop was admitted");
                        self.save(&input.request_id, &digest, &receipt)?;
                        self.changed();
                        return Ok(receipt);
                    }
                    // activity 会让出执行权，预约停止前重新枚举期间写入或新登记的项目。
                    if let Err(error) =
                        self.check_stores(reader.context("missing target version")?, false)
                    {
                        receipt["state"] = json!("blocked");
                        receipt["message"] = json!(error.to_string());
                        self.save(&input.request_id, &digest, &receipt)?;
                        self.changed();
                        return Err(store_error(error));
                    }
                }
                // 活动探测让出执行权时仍可进入凭据读取。两种策略都须在预约前复核，
                // 此处到 stop_host_new 的同步预检之间不能再让出执行权。
                if let Err(busy) = self.registry.vault.idle() {
                    receipt["state"] = json!("blocked");
                    receipt["message"] = json!(busy.to_string());
                    self.save(&input.request_id, &digest, &receipt)?;
                    self.changed();
                    return Err(busy);
                }
                let mut pending = pending(&self.home)?.context("missing preparation")?;
                pending.apply_request_id = Some(input.request_id.clone());
                self.stop_admission.update_reserved.set(true);
                storage::write(&self.home.join("host/update.json"), &pending)?;
                let mut operation = self
                    .receipt(&input.request_id)?
                    .context("missing original update")?;
                operation.evidence["stopDispatch"] = json!("started");
                self.write_operation(&input.request_id, &operation)?;
                match self
                    .stop_host_new(Stop {
                        request_id: stop_id,
                        expected_generation: self.identity.generation.clone(),
                        strategy,
                        suppress_scheduling: true,
                        project_id: None,
                        service_generation: None,
                    })
                    .await
                {
                    Ok(stop) => {
                        receipt["state"] = json!(if stop["state"] == "completed" {
                            "acceptedPending"
                        } else {
                            stop["state"].as_str().unwrap_or("admissionUnknown")
                        });
                    }
                    Err(e) => {
                        receipt["state"] = json!("admissionUnknown");
                        receipt["message"] = json!(e.to_string());
                    }
                }
                self.save(&input.request_id, &digest, &receipt)?;
            }
        }
        self.changed();
        Ok(receipt)
    }

    pub(super) async fn reconcile_update(&self, id: &str) -> Result<Value> {
        let result = self.reconcile_update_inner(id).await;
        self.refresh_update_stop_reservation();
        result
    }

    async fn reconcile_update_inner(&self, id: &str) -> Result<Value> {
        let mut record = self.receipt(id)?.context("missing update receipt")?;
        if record.receipt["action"] == "prepare"
            && matches!(
                record.receipt["state"].as_str(),
                Some("acceptedPending" | "prepared")
            )
        {
            let Ok(_guard) = self.host_stop_gate.try_lock() else {
                return Ok(record.receipt);
            };
            record = self
                .receipt(id)?
                .context("missing original preparation after gate")?;
            if record.receipt["action"] != "prepare"
                || !matches!(
                    record.receipt["state"].as_str(),
                    Some("acceptedPending" | "prepared")
                )
            {
                return Ok(record.receipt);
            }
            let was_prepared = record.receipt["state"] == "prepared";
            let registration = (|| -> Result<bool> {
                let current = pending(&self.home)?;
                if let Some(current) = current {
                    return Ok(current.prepare_request_id == id);
                }
                let target: Target = serde_json::from_value(record.evidence["target"].clone())?;
                target.verify()?;
                storage::write(
                    &self.home.join("host/update.json"),
                    &Pending {
                        prepare_request_id: id.into(),
                        apply_request_id: None,
                    },
                )?;
                Ok(true)
            })();
            match registration {
                Ok(true) => {
                    record.receipt["state"] = json!("prepared");
                    record.receipt.as_object_mut().unwrap().remove("message");
                    self.save(id, &record.digest, &record.receipt)?;
                    self.changed();
                }
                Ok(false) => {
                    if !was_prepared {
                        record.receipt["state"] = json!("blocked");
                        record.receipt["message"] = json!(
                            "Another preparation is registered; original preparation was not committed"
                        );
                        self.save(id, &record.digest, &record.receipt)?;
                        self.changed();
                    }
                }
                Err(e) => {
                    if !was_prepared {
                        record.receipt["state"] = json!("acceptedPending");
                    }
                    record.receipt["message"] = json!(format!(
                        "Original preparation registration is unconfirmed: {e}"
                    ));
                }
            }
            return Ok(record.receipt);
        }
        if record.receipt["action"] == "apply"
            && record.receipt["state"] == "acceptedPending"
            && record.evidence["stopDispatch"] == "notStarted"
        {
            let Ok(_guard) = self.host_stop_gate.try_lock() else {
                return Ok(record.receipt);
            };
            record = self
                .receipt(id)?
                .context("missing original apply after gate")?;
            if record.receipt["action"] != "apply"
                || record.receipt["state"] != "acceptedPending"
                || record.evidence["stopDispatch"] != "notStarted"
            {
                return Ok(record.receipt);
            }
            record.receipt["state"] = json!("blocked");
            record.receipt["message"] =
                json!("Original apply ended before stop dispatch; no stop was submitted");
            self.save(id, &record.digest, &record.receipt)?;
            self.changed();
            return Ok(record.receipt);
        }
        if record.receipt["action"] == "apply"
            && !matches!(
                record.receipt["state"].as_str(),
                Some("completed" | "blocked")
            )
            && record.evidence["stopDispatch"] == "started"
        {
            let stop_id = record.receipt["stopRequestId"]
                .as_str()
                .context("missing original stop identity")?
                .to_owned();
            ensure!(
                is_valid_update_receipt(&record, id, "apply")
                    && self
                        .receipt(&stop_id)?
                        .is_some_and(|stop| matching_stop(&record, &stop, &stop_id)),
                "unverified original update stop; inspect stopRequestId with host operation"
            );
            let stop = self.reconcile(&stop_id).await?;
            if let Some(stop) = stop {
                record.receipt["state"] = json!(if stop["state"] == "completed" {
                    "acceptedPending"
                } else {
                    stop["state"].as_str().unwrap_or("admissionUnknown")
                });
                self.save(id, &record.digest, &record.receipt)?;
                if stop["state"] == "completed"
                    && stop["hostId"] == self.identity.host_id
                    && stop["generation"] == self.identity.generation
                    && self
                        .stop
                        .borrow()
                        .as_ref()
                        .is_some_and(|s| s["requestId"] == stop_id)
                {
                    self.exit.notify_one();
                }
            }
        }
        Ok(record.receipt)
    }

    pub(super) fn settle_update_start(
        &self,
        transition: Option<&handoff::Transition>,
    ) -> Result<()> {
        let update_pointer = self.home.join("host/update.json");
        let pending = match pending(&self.home) {
            Ok(Some(pending)) => pending,
            Ok(None) => return Ok(()),
            Err(_) => {
                // 指针文件损坏时允许 Host 正常启动服务健康项目，同时保留损坏文件以阻断冲突更新。
                crate::fault_events::record_and_log(
                    "updatePointerCorrupt",
                    "host.startup",
                    "update",
                    "update.json",
                    true,
                );
                return Ok(());
            }
        };
        if inactive_pointer(&self.home, &pending) {
            std::fs::remove_file(&update_pointer)?;
            return Ok(());
        }
        let Some(id) = pending.apply_request_id else {
            // prepare-only 指针：仅当回执结构合法且目标版本已不高于当前运行版本（已证明无需再重启）时才清除。
            if let Ok(Some(prepared)) = self.receipt(&pending.prepare_request_id)
                && is_valid_update_receipt(&prepared, &pending.prepare_request_id, "prepare")
                && matches!(
                    needs_restart(&prepared.receipt, &self.identity.executable_version),
                    Ok(false)
                )
            {
                let _ = std::fs::remove_file(&update_pointer);
            }
            return Ok(());
        };
        let mut record = match self.receipt(&id) {
            Ok(Some(record)) if is_valid_update_receipt(&record, &id, "apply") => record,
            _ => {
                // 回执缺失、不可读或结构损坏（如仅含 {"state":"completed"} 缺身份字段）：
                // 绝不崩溃 Host 启动，也绝不清除 host/update.json，保留 UNKNOWN 阻止冲突更新/停止。
                crate::fault_events::record_and_log(
                    "updateReceiptUnreadable",
                    "host.startup",
                    "update",
                    &id,
                    true,
                );
                return Ok(());
            }
        };
        let Some(transition) = transition else {
            return Ok(());
        };
        let executable = std::env::current_exe()?.canonicalize()?;
        ensure!(record.evidence["stopDispatch"] == "started");
        let Ok(target) = serde_json::from_value::<Target>(record.evidence["target"].clone()) else {
            crate::fault_events::record_and_log(
                "updateTargetUnreadable",
                "host.startup",
                "update",
                &id,
                true,
            );
            return Ok(());
        };
        let Some(stop_id) = record.receipt["stopRequestId"].as_str() else {
            crate::fault_events::record_and_log(
                "updateStopIdMissing",
                "host.startup",
                "update",
                &id,
                true,
            );
            return Ok(());
        };
        let stop = match self.receipt(stop_id) {
            Ok(stop) => stop,
            Err(_) => {
                crate::fault_events::record_and_log(
                    "updateStopReceiptUnreadable",
                    "host.startup",
                    "update",
                    stop_id,
                    true,
                );
                return Ok(());
            }
        };
        if protected_update_operation_ids(&self.home).complete
            && stop.is_some_and(|s| {
                is_valid_stop_receipt(&s, stop_id)
                    && super::completed_stop(&s.receipt)
                    && s.receipt["hostId"] == record.receipt["hostId"]
                    && s.receipt["generation"] == record.receipt["generation"]
            })
            && record.receipt["hostId"] == self.identity.host_id
            && record.receipt["generation"] != self.identity.generation
            && self.identity.executable_version == target.version
            && executable == target.executable()
            && target.verify().is_ok()
        {
            let stop_id = stop_id.to_owned();
            transition.consume(self, &mut record, &target, &executable)?;
            crate::service_run::ServiceRun::acknowledge_upgrade(&self.home, &stop_id)?;
            let _ = std::fs::remove_file(&update_pointer);
        } else {
            anyhow::bail!("upgrade successor not verified")
        }
        Ok(())
    }

    pub(super) fn exec_update(&self, managed: bool) -> Result<()> {
        let pending = match pending(&self.home) {
            Ok(Some(pending)) => pending,
            Ok(None) => return Ok(()),
            Err(_) => {
                // 损坏的 update.json 已在启动期保留为 UNKNOWN，关闭 Host 时不阻止正常退出，也不执行切换。
                crate::fault_events::record_and_log(
                    "updatePointerCorrupt",
                    "host.shutdown",
                    "update",
                    "update.json",
                    true,
                );
                return Ok(());
            }
        };
        let Some(id) = pending.apply_request_id else {
            return Ok(());
        };
        let mut record = match self.receipt(&id) {
            Ok(Some(record)) => record,
            Ok(None) | Err(_) => {
                crate::fault_events::record_and_log(
                    "updateReceiptUnreadable",
                    "host.shutdown",
                    "update",
                    &id,
                    true,
                );
                return Ok(());
            }
        };
        if matches!(
            record.receipt["state"].as_str(),
            Some("completed" | "blocked")
        ) || record.evidence["stopDispatch"] != "started"
        {
            return Ok(());
        }
        // 退出可能由正常停机以外的路径触发。断链时不得借退出执行换代。
        if !protected_update_operation_ids(&self.home).complete {
            return Ok(());
        }
        let stop_id = record.receipt["stopRequestId"]
            .as_str()
            .context("missing original stop identity")?
            .to_owned();
        let stop = self.stop.borrow().clone();
        if !is_valid_update_receipt(&record, &id, "apply")
            || record.receipt["state"] != "acceptedPending"
            || !stop.is_some_and(|s| {
                s["requestId"] == stop_id
                    && super::completed_stop(&s)
                    && s["hostId"] == record.receipt["hostId"]
                    && s["generation"] == record.receipt["generation"]
                    && s["generation"] == self.identity.generation
                    && s["hostId"] == self.identity.host_id
                    && self.receipt(&stop_id).is_ok_and(|op| {
                        op.is_some_and(|op| is_valid_stop_receipt(&op, &stop_id) && op.receipt == s)
                    })
            })
        {
            return Ok(());
        }
        let target: Target = serde_json::from_value(record.evidence["target"].clone())?;
        if let Err(e) = require_upgrade(&target.version, &self.identity.executable_version)
            .and_then(|()| target.verify())
        {
            record.receipt["state"] = json!("blocked");
            record.receipt["message"] = json!(format!(
                "Prepared target unavailable; original stop retained: {e}"
            ));
            self.save(&id, &record.digest, &record.receipt)?;
            return Ok(());
        }
        ensure!(
            super::clean_stop_exit(
                &self.home,
                &self.identity.host_id,
                &self.identity.generation,
                &stop_id
            ),
            "missing clean exit"
        );
        let prepared = self
            .receipt(&pending.prepare_request_id)?
            .context("missing preparation")?;
        ensure!(
            prepared.receipt["state"] == "prepared"
                && prepared.evidence["target"] == record.evidence["target"]
                && ["hostId", "generation", "targetVersion"]
                    .iter()
                    .all(|k| prepared.receipt[*k] == record.receipt[*k])
                && target.version == record.receipt["targetVersion"],
            "preparation changed"
        );
        let transition = match handoff::Transition::prepare(self, &id, &target, managed) {
            Err(e) if e.is::<wire::Error>() => {
                record.receipt["state"] = json!("blocked");
                record.receipt["message"] = json!(format!("Original stop retained: {e}"));
                return self.save(&id, &record.digest, &record.receipt);
            }
            other => other?,
        };
        record.evidence["upgradeTransition"] = json!(transition);
        self.write_operation(&id, &record)?;
        let lock = self.recovery.lease.upgrade().context("missing Host lock")?;
        // 直到后继通过全部核验才确认门闩。exec 失败或此前崩溃均不需要回写旧状态。
        let error = transition.exec(&self.home, &target, &lock).unwrap_err();
        record
            .evidence
            .as_object_mut()
            .context("missing upgrade evidence")?
            .remove("upgradeTransition");
        record.receipt["state"] = json!("blocked");
        record.receipt["message"] = json!(format!(
            "Controlled exec failed; original stop retained: {error}"
        ));
        self.write_operation(&id, &record)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[tokio::test]
    async fn corrupt_pointer_recovery_binds_digest_and_requires_exclusive_lock() {
        let root = tempfile::tempdir().unwrap();
        let home = &root.path().join("home");
        storage::private_dir(&home.join("host/operations")).unwrap();
        for kind in ["stop", "update"] {
            let path = home.join(format!("host/{kind}.json"));
            storage::write_bytes(&path, b"{").unwrap();
            let diagnosis = recover_pointer(home, kind, None).await.unwrap();
            let hash = diagnosis["sha256"].as_str();
            assert!(recover_pointer(home, kind, Some("stale")).await.is_err());
            let lock = crate::service_run::acquire_host_lock(home, false)
                .await
                .unwrap()
                .unwrap();
            assert!(recover_pointer(home, kind, hash).await.is_err());
            drop(lock);
            let unresolved = wire::operation_path(home, "unresolved");
            storage::write(
                &unresolved,
                &Operation {
                    digest: "test".into(),
                    receipt: json!({"method":"host.stop","state":"admissionUnknown"}),
                    evidence: Value::Null,
                },
            )
            .unwrap();
            assert!(recover_pointer(home, kind, hash).await.is_err());
            assert!(path.exists());
            std::fs::remove_file(unresolved).unwrap();
            let result = recover_pointer(home, kind, hash).await.unwrap();
            assert!(!path.exists());
            assert_eq!(
                std::fs::read(home.join("host").join(result["archived"].as_str().unwrap()))
                    .unwrap(),
                b"{"
            );
        }
    }

    #[tokio::test]
    async fn orphan_prepare_pointer_requires_offline_proof_and_no_dispatch() -> Result<()> {
        let root = tempfile::tempdir()?;
        let home = &root.path().join("home");
        storage::private_dir(&home.join("host/operations"))?;
        let pointer = home.join("host/update.json");
        let prepare = uuid::Uuid::new_v4().to_string();
        storage::write(&pointer, &json!({"prepareRequestId":prepare}))?;
        let original = std::fs::read(&pointer)?;
        let digest = storage::digest(&original);
        let confirm = || recover_pointer(home, "update", Some(&digest));
        let lock = crate::service_run::acquire_host_lock(home, false)
            .await?
            .unwrap();
        assert!(confirm().await.is_err());
        drop(lock);
        assert!(
            recover_pointer(home, "update", Some("stale"))
                .await
                .is_err()
        );
        let apply = uuid::Uuid::new_v4().to_string();
        let op = wire::operation_path(home, &apply);
        storage::write(
            &op,
            &Operation {
                digest: "test".into(),
                receipt: json!({
            "requestId":apply,"method":"host.update","action":"apply","state":"acceptedPending",
            "hostId":"fixture","generation":"old"}),
                evidence: json!({"stopDispatch":"started"}),
            },
        )?;
        assert!(confirm().await.is_err());
        assert_eq!(std::fs::read(&pointer)?, original);
        std::fs::remove_file(op)?;
        let result = confirm().await?;
        assert_eq!(
            std::fs::read(home.join("host").join(result["archived"].as_str().unwrap()))?,
            original
        );
        assert!(!pointer.exists());
        assert!(storage::json_records(&home.join("host/operations"), false)?.is_empty());
        Ok(())
    }

    #[test]
    fn updates_only_admit_strictly_newer_semver_targets() {
        let versions = [
            "0.1.8",
            "0.1.18",
            "0.1.19-beta.1",
            "0.1.19-beta.2",
            "0.1.19",
        ];
        for (i, running) in versions.iter().enumerate() {
            for (j, target) in versions.iter().enumerate() {
                assert_eq!(
                    require_upgrade(target, running).is_ok(),
                    j > i,
                    "{running} -> {target}"
                );
            }
        }
        for invalid in [
            "",
            "fixture",
            "0.1",
            "0.1.19-beta.0",
            "0.1.19-beta.01",
            "0.01.19",
            "0.1.19-test.1",
            "0.1.19+build",
        ] {
            assert!(require_upgrade(invalid, "0.1.18").is_err(), "{invalid}");
            assert!(require_upgrade("0.1.19", invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn updates_ignore_stale_pending_targets_after_a_newer_host_starts() {
        let root = tempfile::tempdir().unwrap();
        let host = root.path().join("host");
        storage::private_dir(&host).unwrap();
        storage::private_dir(&host.join("operations")).unwrap();
        for target in [
            "0.1.8",
            "0.1.18",
            "0.1.19-beta.1",
            env!("CARGO_PKG_VERSION"),
        ] {
            storage::write(
                &wire::operation_path(root.path(), "prepare"),
                &Operation {
                    digest: "fixture".into(),
                    receipt: json!({
                        "requestId": "prepare",
                        "method": "host.update",
                        "action": "prepare",
                        "state": "prepared",
                        "targetVersion": target
                    }),
                    evidence: Value::Null,
                },
            )
            .unwrap();
            storage::write(
                &host.join("update.json"),
                &Pending {
                    prepare_request_id: "prepare".into(),
                    apply_request_id: None,
                },
            )
            .unwrap();
            assert!(!restart_pending(root.path()).unwrap(), "{target}");
            assert!(unsettled_update(root.path()).unwrap());
            assert!(crate::staged_runtime::eligible(root.path()).is_err());
        }
        storage::write(
            &wire::operation_path(root.path(), "prepare"),
            &Operation {
                digest: "fixture".into(),
                receipt: json!({
                    "requestId": "prepare",
                    "method": "host.update",
                    "action": "prepare",
                    "state": "prepared",
                    "targetVersion": "9.0.0"
                }),
                evidence: Value::Null,
            },
        )
        .unwrap();
        assert!(restart_pending(root.path()).unwrap());
    }

    pub(super) fn write_target_bundle(bundle: &Path) {
        let mut names = vec![
            "bin/areal",
            "libexec/areal/areal-runtime",
            "libexec/areal/areal-runtime-fs",
            "LICENSE",
        ];
        if cfg!(target_os = "linux") {
            names.push("libexec/areal/areal-runtime-reaper");
        }
        let mut files = serde_json::Map::new();
        for name in names {
            let path = bundle.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, name).unwrap();
            files.insert(name.into(), json!(storage::digest(name.as_bytes())));
        }
        std::fs::write(bundle.join("manifest.json"), serde_json::to_vec(&json!({"manifestVersion":1,"stateVersion":41,"productVersion":"areal 9.0.0","platform":if cfg!(target_os="macos") {"darwin/arm64"} else {"linux/x86_64"},"files":files})).unwrap()).unwrap();
    }

    #[test]
    fn homebrew_upgrade_keeps_receipts_at_keg_root_and_verifies_private_bundle() {
        let root = tempfile::tempdir().unwrap();
        let prefix = root.path().canonicalize().unwrap();
        let current = prefix.join("Cellar/areal/1.0.0");
        let keg = prefix.join("Cellar/areal/9.0.0");
        let bundle = keg.join("libexec");
        let exe = current.join("bin/areal");
        std::fs::create_dir_all(current.join("bin")).unwrap();
        std::fs::write(&exe, "old").unwrap();
        write_target_bundle(&bundle);
        std::fs::create_dir(keg.join("bin")).unwrap();
        symlink(bundle.join("bin/areal"), keg.join("bin/areal-harness")).unwrap();
        std::fs::create_dir(prefix.join("opt")).unwrap();
        symlink(&keg, prefix.join("opt/areal")).unwrap();
        let receipt =
            |tap: &str| json!({"source":{"tap":tap,"versions":{"stable":"9.0.0"}}}).to_string();
        std::fs::write(
            current.join("INSTALL_RECEIPT.json"),
            receipt("custom/release"),
        )
        .unwrap();
        std::fs::write(keg.join("INSTALL_RECEIPT.json"), receipt("custom/release")).unwrap();
        let target = layout(&exe, "9.0.0").unwrap();
        assert_eq!(target.entry, prefix.join("opt/areal/bin/areal-harness"));
        assert_eq!(target.bundle, bundle);
        std::fs::write(keg.join("INSTALL_RECEIPT.json"), receipt("other/tap")).unwrap();
        assert!(layout(&exe, "9.0.0").is_err());
    }

    #[test]
    fn prepared_inventory_rejects_entry_switch_and_changed_runtime() {
        let root = tempfile::tempdir().unwrap();
        let prefix = root.path().canonicalize().unwrap();
        let suffix = if cfg!(target_os = "macos") {
            "macos-arm64"
        } else {
            "linux-x86_64"
        };
        let current = prefix.join(format!("lib/areal/{}-{suffix}", env!("CARGO_PKG_VERSION")));
        let bundle = prefix.join(format!("lib/areal/9.0.0-{suffix}"));
        std::fs::create_dir_all(current.join("bin")).unwrap();
        std::fs::write(current.join("bin/areal"), "old-fixture").unwrap();
        write_target_bundle(&bundle);
        std::fs::create_dir(prefix.join("bin")).unwrap();
        let old = prefix.join("bin/areal");
        symlink(bundle.join("bin/areal"), &old).unwrap();
        assert_eq!(
            layout(&current.join("bin/areal"), "9.0.0").unwrap().entry,
            old
        );
        let entry = prefix.join("bin/areal-harness");
        std::fs::rename(&old, &entry).unwrap();
        let target = layout(&current.join("bin/areal"), "9.0.0").unwrap();
        target.verify().unwrap();
        std::fs::remove_file(&entry).unwrap();
        symlink(current.join("bin/areal"), &entry).unwrap();
        assert!(
            target
                .verify()
                .unwrap_err()
                .to_string()
                .contains("stable entry changed")
        );
        std::fs::remove_file(&entry).unwrap();
        symlink(bundle.join("bin/areal"), &entry).unwrap();
        std::fs::write(bundle.join("libexec/areal/areal-runtime"), "changed").unwrap();
        assert!(
            target
                .verify()
                .unwrap_err()
                .to_string()
                .contains("checksum mismatch")
        );
    }

    #[test]
    fn source_layout_and_absent_state_never_create_update_state() {
        let root = tempfile::tempdir().unwrap();
        assert!(!restart_pending(root.path()).unwrap());
        let executable = root.path().join("areal");
        std::fs::write(&executable, "unmanaged").unwrap();
        assert!(layout(&executable, "9.0.0").is_err());
        assert!(!root.path().join("host").exists());
    }
}

#[cfg(test)]
#[path = "updates_recovery_tests.rs"]
mod recovery_tests;
