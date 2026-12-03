//! 共享 Host 与离线 `areal doctor` 共用的白名单结构化黑匣子诊断模块。
//!
//! 约束：
//! - 绝不放行自由文本（聊天正文、panic payload 原文、原始用户路径、文件名、凭据、环境变量）。
//! - 完整本机诊断（`diagnostics.collect`）仅允许本机 `local && manage` 授权主体调用；
//!   `diagnostics.healthSummary` 按调用方授权范围裁剪，单项目/只读远程设备绝不观测跨项目或宿主级内部故障。
use crate::{fault_events, service_run::ServiceRun};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    backtrace::Backtrace,
    collections::BTreeSet,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_PANIC_FILES: usize = 20;
const MAX_PANIC_FILE_BYTES: u64 = 64 * 1024;
const MAX_PANIC_FRAMES: usize = 16;

/// 仅对本机 `local && gui_write && manage` 放行的完整诊断采集方法（不在 Remote 公共 `METHODS` 列表内）。
#[allow(dead_code)]
pub(crate) const METHODS: &[&str] = &["diagnostics.collect"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PanicFrame {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#fn: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PanicSummary {
    pub id: String,
    pub timestamp_ms: u64,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    pub frames: Vec<PanicFrame>,
}

#[derive(Clone, Debug)]
pub struct OnlineContext<'a> {
    pub host_id: &'a str,
    pub generation: &'a str,
}

#[derive(Clone)]
struct PanicTarget {
    home: PathBuf,
    role: &'static str,
}

fn panic_target() -> &'static Mutex<Option<PanicTarget>> {
    static TARGET: OnceLock<Mutex<Option<PanicTarget>>> = OnceLock::new();
    TARGET.get_or_init(|| Mutex::new(None))
}

fn panic_hook_installed() -> &'static OnceLock<()> {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    &INSTALLED
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn is_allowed_role(role: &str) -> bool {
    matches!(role, "host" | "cli" | "service-host")
}

/// 将任意源码路径收敛为仓库内可识别的产品相对路径（`core/`、`clients/`、`runtime/`）；
/// 剥离本机绝对路径前缀，非产品路径直接丢弃。
pub(crate) fn normalize_product_path(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\\', "/");
    for marker in ["/core/", "/clients/", "/runtime/"] {
        if let Some(pos) = normalized.find(marker) {
            let rel = &normalized[pos + 1..];
            if !rel.contains("..") && rel.len() <= 240 {
                return Some(rel.to_owned());
            }
        }
    }
    for prefix in ["core/", "clients/", "runtime/"] {
        if normalized.starts_with(prefix) && !normalized.contains("..") && normalized.len() <= 240 {
            return Some(normalized);
        }
    }
    None
}

fn sanitize_fn_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'<' | b'>' | b'-' | b'.'))
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

/// 仅从 `Backtrace` 文本提取可识别的产品源码帧（相对路径 + 行号 + 函数名），
/// 剥离所有绝对路径前缀、依赖帧与任何非结构化文本。
pub(crate) fn extract_product_backtrace_frames(backtrace_text: &str) -> Vec<PanicFrame> {
    let mut frames = Vec::new();
    let mut pending_fn: Option<String> = None;
    for raw_line in backtrace_text.lines() {
        if frames.len() >= MAX_PANIC_FRAMES {
            break;
        }
        let line = raw_line.trim();
        if let Some(at_rest) = line.strip_prefix("at ") {
            // 格式：`at /abs/path/core/host/src/server.rs:123:4` 或 `at core/host/src/server.rs:123`
            let mut parts = at_rest.rsplitn(3, ':');
            let last = parts.next();
            let second = parts.next();
            let third = parts.next();
            let (path_str, line_num, col_num) = match (third, second, last) {
                (Some(p), Some(l), Some(c))
                    if l.parse::<u32>().is_ok() && c.parse::<u32>().is_ok() =>
                {
                    (p, l.parse::<u32>().ok(), c.parse::<u32>().ok())
                }
                (None, Some(p), Some(l)) if l.parse::<u32>().is_ok() => {
                    (p, l.parse::<u32>().ok(), None)
                }
                (Some(p), Some(l), Some(c)) if c.parse::<u32>().is_ok() => {
                    // 形如 `path:part:line`
                    let combined = format!("{p}:{l}");
                    if let Some(rel) = normalize_product_path(&combined) {
                        frames.push(PanicFrame {
                            file: rel,
                            line: c.parse::<u32>().ok(),
                            column: None,
                            r#fn: pending_fn.take(),
                        });
                    } else {
                        pending_fn = None;
                    }
                    continue;
                }
                _ => {
                    pending_fn = None;
                    continue;
                }
            };
            if let Some(rel) = normalize_product_path(path_str) {
                frames.push(PanicFrame {
                    file: rel,
                    line: line_num,
                    column: col_num,
                    r#fn: pending_fn.take(),
                });
            } else {
                pending_fn = None;
            }
        } else if let Some((_, after_colon)) = line.split_once(':') {
            // 格式：`   4: areal_host::server::run_local`
            let candidate = after_colon.trim();
            if !candidate.is_empty() && !candidate.contains(' ') {
                pending_fn = sanitize_fn_name(candidate);
            }
        }
    }
    frames
}

/// 生成仅含白名单元数据的 panic 摘要并落盘至 `<home>/diagnostics/panics/`；
/// 绝不接触、落盘或输出 `PanicHookInfo::payload()` 中的自由文本。
pub(crate) fn write_panic_record(
    home: &Path,
    role: &str,
    location: Option<(&str, u32, u32)>,
    backtrace_text: &str,
) -> Option<PanicSummary> {
    let safe_role = if is_allowed_role(role) { role } else { "host" };
    let normalized_location = location.and_then(|(file, line, col)| {
        normalize_product_path(file).map(|rel| format!("{rel}:{line}:{col}"))
    });
    let frames = extract_product_backtrace_frames(backtrace_text);
    let summary = PanicSummary {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp_ms: now_ms(),
        role: safe_role.to_owned(),
        location: normalized_location,
        frames,
    };
    let dir = home.join("diagnostics/panics");
    storage::private_dir(&dir).ok()?;
    let encoded = serde_json::to_vec(&summary).ok()?;
    if encoded.len() as u64 > MAX_PANIC_FILE_BYTES {
        return None;
    }
    let filename = format!("{:016}-{}.json", summary.timestamp_ms, summary.id);
    storage::write(&dir.join(filename), &summary).ok()?;
    prune_panic_records(&dir);
    Some(summary)
}

fn prune_panic_records(dir: &Path) {
    let Ok(mut records) = storage::json_records(dir, true) else {
        return;
    };
    if records.len() <= MAX_PANIC_FILES {
        return;
    }
    records.sort();
    let remove_count = records.len().saturating_sub(MAX_PANIC_FILES);
    for path in records.into_iter().take(remove_count) {
        let _ = std::fs::remove_file(path);
    }
}

/// 安装结构化脱敏 panic hook；仅记录脱敏位置、产品回溯帧与子系统角色，绝不记录 panic 消息正文。
pub fn install_panic_hook(home: PathBuf, role: &'static str) {
    if let Ok(mut guard) = panic_target().lock() {
        *guard = Some(PanicTarget { home, role });
    }
    panic_hook_installed().get_or_init(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let target = panic_target().lock().ok().and_then(|guard| guard.clone());
            if let Some(target) = target {
                let loc = info.location().map(|l| (l.file(), l.line(), l.column()));
                let bt = Backtrace::force_capture().to_string();
                let _ = write_panic_record(&target.home, target.role, loc, &bt);
            }
            previous(info);
        }));
    });
}

fn project_panic_summary(raw: Value) -> Option<PanicSummary> {
    let summary: PanicSummary = serde_json::from_value(raw).ok()?;
    if !is_allowed_role(&summary.role) || uuid::Uuid::parse_str(&summary.id).is_err() {
        return None;
    }
    let location = summary.location.and_then(|loc| {
        let mut parts = loc.rsplitn(3, ':');
        let col = parts.next()?.parse::<u32>().ok()?;
        let line = parts.next()?.parse::<u32>().ok()?;
        let file = normalize_product_path(parts.next()?)?;
        Some(format!("{file}:{line}:{col}"))
    });
    let frames = summary
        .frames
        .into_iter()
        .take(MAX_PANIC_FRAMES)
        .filter_map(|frame| {
            let file = normalize_product_path(&frame.file)?;
            let fn_name = frame.r#fn.as_deref().and_then(sanitize_fn_name);
            Some(PanicFrame {
                file,
                line: frame.line,
                column: frame.column,
                r#fn: fn_name,
            })
        })
        .collect();
    Some(PanicSummary {
        id: summary.id,
        timestamp_ms: summary.timestamp_ms,
        role: summary.role,
        location,
        frames,
    })
}

pub fn read_panic_summaries(home: &Path) -> Vec<PanicSummary> {
    let dir = home.join("diagnostics/panics");
    let Ok(mut paths) = storage::json_records(&dir, false) else {
        return Vec::new();
    };
    paths.sort();
    let mut out = Vec::new();
    for path in paths.into_iter().rev().take(MAX_PANIC_FILES) {
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_PANIC_FILE_BYTES {
            continue;
        }
        let Ok(raw) = storage::read::<Value>(&path) else {
            continue;
        };
        if let Some(projected) = project_panic_summary(raw) {
            out.push(projected);
        }
    }
    out
}

fn count_corrupt_json_records(dir: &Path) -> (u32, bool) {
    if !dir.exists() {
        return (0, false);
    }
    let Ok(paths) = storage::json_records(dir, false) else {
        return (1, true);
    };
    let mut bad = 0u32;
    for path in paths {
        if storage::read::<Value>(&path).is_err() {
            bad = bad.saturating_add(1);
        }
    }
    (bad, false)
}

fn inspect_update_state(home: &Path) -> &'static str {
    let path = home.join("host/update.json");
    if !path.exists() {
        return "none";
    }
    let Ok(raw) = storage::read::<Value>(&path) else {
        return "unknown";
    };
    let Some(prepare_id) = raw["prepareRequestId"].as_str() else {
        return "unknown";
    };
    let apply_id = raw["applyRequestId"].as_str();
    let target_id = apply_id.unwrap_or(prepare_id);
    let Ok(op) = storage::read::<Value>(&crate::wire::operation_path(home, target_id)) else {
        return "unknown";
    };
    let state = op["receipt"]["state"].as_str();
    match (apply_id.is_some(), state) {
        (false, Some("prepared")) => "prepared",
        (_, Some("acceptedPending" | "partial" | "settlementIncomplete")) => "pending",
        (_, Some("completed" | "blocked")) => "none",
        _ => "unknown",
    }
}

fn inspect_stop_state(home: &Path) -> &'static str {
    let path = home.join("host/stop.json");
    if !path.exists() {
        return "none";
    }
    let Ok(raw) = storage::read::<Value>(&path) else {
        return "unknown";
    };
    match raw["state"].as_str() {
        Some("completed") => "completed",
        Some("acceptedPending" | "partial" | "settlementIncomplete") => "pending",
        Some("blocked") => "none",
        _ => "unknown",
    }
}

fn check_home_permissions(home: &Path) -> Value {
    match std::fs::symlink_metadata(home) {
        Ok(meta) => {
            if !meta.file_type().is_dir() {
                return json!({"id": "homePermissions", "status": "error", "code": "homeNotDirectory"});
            }
            if meta.uid() != unsafe { libc::geteuid() } {
                return json!({"id": "homePermissions", "status": "error", "code": "homeOwnerMismatch"});
            }
            if meta.mode() & 0o002 != 0 {
                return json!({"id": "homePermissions", "status": "error", "code": "homeWorldWritable"});
            }
            if meta.mode() & 0o077 != 0 {
                return json!({"id": "homePermissions", "status": "warn", "code": "homePermissionsBroad"});
            }
            json!({"id": "homePermissions", "status": "ok"})
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            json!({"id": "homePermissions", "status": "notConfigured"})
        }
        Err(_) => json!({"id": "homePermissions", "status": "error", "code": "homeUnreadable"}),
    }
}

fn check_host_lock(home: &Path) -> Value {
    let path = home.join("host.lock");
    if !path.exists() {
        return json!({"id": "hostLock", "status": "ok", "code": "notLocked"});
    }
    let Ok(file) = std::fs::OpenOptions::new().read(true).open(&path) else {
        return json!({"id": "hostLock", "status": "warn", "code": "lockUnreadable"});
    };
    match file.try_lock_exclusive() {
        Ok(()) => {
            let _ = file.unlock();
            json!({"id": "hostLock", "status": "ok", "code": "lockFree"})
        }
        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
            json!({"id": "hostLock", "status": "ok", "code": "lockHeld"})
        }
        Err(_) => json!({"id": "hostLock", "status": "warn", "code": "lockCheckFailed"}),
    }
}

fn check_library_and_network(home: &Path) -> (Value, Value, u32) {
    let library_path = home.join("workbench/native/library.json");
    if !library_path.exists() {
        return (
            json!({"id": "libraryConfig", "status": "notConfigured"}),
            json!({"id": "proxyCaCert", "status": "notConfigured"}),
            0,
        );
    }
    let Ok(doc) = storage::read::<Value>(&library_path) else {
        return (
            json!({"id": "libraryConfig", "status": "error", "code": "libraryJsonCorrupt"}),
            json!({"id": "proxyCaCert", "status": "warn", "code": "configUnreadable"}),
            1,
        );
    };
    let ca_check = match doc["settings"]["httpProxyCaCertPath"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => json!({"id": "proxyCaCert", "status": "notConfigured"}),
        Some(ca_path) => match std::fs::read(ca_path) {
            Ok(bytes)
                if bytes
                    .windows(b"BEGIN CERTIFICATE".len())
                    .any(|w| w == b"BEGIN CERTIFICATE") =>
            {
                json!({"id": "proxyCaCert", "status": "ok"})
            }
            Ok(_) => json!({"id": "proxyCaCert", "status": "error", "code": "caCertInvalid"}),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                json!({"id": "proxyCaCert", "status": "error", "code": "caCertMissing"})
            }
            Err(_) => json!({"id": "proxyCaCert", "status": "error", "code": "caCertUnreadable"}),
        },
    };
    (json!({"id": "libraryConfig", "status": "ok"}), ca_check, 0)
}

fn check_bots_config(home: &Path) -> (Value, u32) {
    let mut bad = 0u32;
    let mut any = false;
    for rel in ["bots/gateway.json", "bots/gateway-credentials.json"] {
        let path = home.join(rel);
        if path.exists() {
            any = true;
            if storage::read::<Value>(&path).is_err() {
                bad = bad.saturating_add(1);
            }
        }
    }
    if bad > 0 {
        (
            json!({"id": "botsConfig", "status": "error", "code": "botsConfigCorrupt"}),
            bad,
        )
    } else if any {
        (json!({"id": "botsConfig", "status": "ok"}), 0)
    } else {
        (json!({"id": "botsConfig", "status": "notConfigured"}), 0)
    }
}

fn command_available(program: &str, args: &[&str]) -> bool {
    Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn check_platform_prerequisites() -> Vec<Value> {
    let mut checks = Vec::new();
    let git_ok = command_available("git", &["--version"]);
    checks.push(if git_ok {
        json!({"id": "toolGit", "status": "ok"})
    } else {
        json!({"id": "toolGit", "status": "warn", "code": "gitMissing"})
    });
    #[cfg(target_os = "macos")]
    {
        let python_ok = command_available("python3", &["--version"]);
        checks.push(if python_ok {
            json!({"id": "toolPython3", "status": "ok"})
        } else {
            json!({"id": "toolPython3", "status": "warn", "code": "python3Missing"})
        });
        let clt_ok = command_available("xcode-select", &["-p"]);
        checks.push(if clt_ok {
            json!({"id": "macosCommandLineTools", "status": "ok"})
        } else {
            json!({"id": "macosCommandLineTools", "status": "warn", "code": "cltMissing"})
        });
    }
    #[cfg(target_os = "linux")]
    {
        let bwrap_ok = command_available("bwrap", &["--version"]);
        checks.push(if bwrap_ok {
            json!({"id": "linuxBwrap", "status": "ok"})
        } else {
            json!({"id": "linuxBwrap", "status": "warn", "code": "bwrapMissing"})
        });
    }
    checks
}

/// 采集白名单结构化脱敏诊断包；供在线 `diagnostics.collect` 与离线 `areal doctor` 共用。
pub fn collect_bundle(home: &Path, online: Option<OnlineContext<'_>>) -> Value {
    let service_run = ServiceRun::read_snapshot(home)
        .ok()
        .flatten()
        .unwrap_or_default();
    let update_state = inspect_update_state(home);
    let stop_state = inspect_stop_state(home);
    let (bad_projects, projects_dir_bad) = count_corrupt_json_records(&home.join("host/projects"));
    let (bad_journals, journals_dir_bad) =
        count_corrupt_json_records(&home.join("host/journals/records"));
    let (bad_operations, ops_dir_bad) = count_corrupt_json_records(&home.join("host/operations"));
    let (bad_vault_ops, vault_dir_bad) =
        count_corrupt_json_records(&home.join("host/vault-operations"));
    let (bad_sub_ops, sub_dir_bad) =
        count_corrupt_json_records(&home.join("host/subscription-operations"));
    let (lib_check, ca_check, bad_library) = check_library_and_network(home);
    let (bots_check, bad_bots) = check_bots_config(home);
    let other_bad = bad_library
        .saturating_add(bad_bots)
        .saturating_add(u32::from(update_state == "unknown"))
        .saturating_add(u32::from(stop_state == "unknown"));
    let total_quarantines = bad_projects
        .saturating_add(bad_journals)
        .saturating_add(bad_operations)
        .saturating_add(bad_vault_ops)
        .saturating_add(bad_sub_ops)
        .saturating_add(other_bad);

    let mut checks = vec![
        check_home_permissions(home),
        check_host_lock(home),
        if update_state == "unknown" {
            json!({"id": "updatePointer", "status": "error", "code": "updateStateUnknown"})
        } else {
            json!({"id": "updatePointer", "status": "ok"})
        },
        if stop_state == "unknown" {
            json!({"id": "stopState", "status": "error", "code": "stopStateUnknown"})
        } else {
            json!({"id": "stopState", "status": "ok"})
        },
        if bad_projects > 0 || projects_dir_bad {
            json!({"id": "projectRegistrations", "status": "error", "code": "projectRegistrationsCorrupt"})
        } else {
            json!({"id": "projectRegistrations", "status": "ok"})
        },
        if bad_journals > 0 || journals_dir_bad {
            json!({"id": "commitJournals", "status": "error", "code": "commitJournalsCorrupt"})
        } else {
            json!({"id": "commitJournals", "status": "ok"})
        },
        if bad_operations > 0
            || ops_dir_bad
            || bad_vault_ops > 0
            || vault_dir_bad
            || bad_sub_ops > 0
            || sub_dir_bad
        {
            json!({"id": "operationReceipts", "status": "error", "code": "operationReceiptsCorrupt"})
        } else {
            json!({"id": "operationReceipts", "status": "ok"})
        },
        lib_check,
        ca_check,
        bots_check,
    ];
    checks.extend(check_platform_prerequisites());

    let mut service_run_value = json!({
        "active": service_run.active,
        "managed": service_run.managed,
        "crashCount": service_run.crash_count,
        "crashLoopStopped": service_run.crash_loop_stopped,
    });
    if let Some(kind) = service_run.last_exit_kind {
        service_run_value["lastExitKind"] = json!(kind);
    }
    if let Some(at) = service_run.last_exit_at_ms {
        service_run_value["lastExitAtMs"] = json!(at);
    }

    let fault_events = if online.is_some() {
        fault_events::snapshot()
    } else {
        Vec::new()
    };
    let panics = read_panic_summaries(home);

    let mut bundle = json!({
        "schemaVersion": 1,
        "collectedAtMs": now_ms(),
        "mode": if online.is_some() { "online" } else { "offline" },
        "hostVersion": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "serviceRun": service_run_value,
        "updateState": update_state,
        "stopState": stop_state,
        "quarantines": {
            "total": total_quarantines,
            "projectRegistrations": bad_projects,
            "journals": bad_journals,
            "operations": bad_operations,
            "vaultOperations": bad_vault_ops,
            "subscriptionOperations": bad_sub_ops,
            "other": other_bad,
        },
        "faultEvents": fault_events,
        "panics": panics,
        "checks": checks,
    });
    if let Some(ctx) = online {
        bundle["hostId"] = json!(ctx.host_id);
        bundle["generation"] = json!(ctx.generation);
    }
    bundle
}

/// 面向本机 `local && manage` 主体的健康摘要（供顶部一次性轻召回条消费）。
pub fn health_summary_local(home: &Path, degraded_project_aliases: Vec<String>) -> Value {
    let service_run = ServiceRun::read_snapshot(home)
        .ok()
        .flatten()
        .unwrap_or_default();
    let panics = read_panic_summaries(home);
    let recent_panic_count = panics.len().min(u32::MAX as usize) as u32;
    let update_unknown = inspect_update_state(home) == "unknown";
    let stop_unknown = inspect_stop_state(home) == "unknown";

    let (bad_projects, _) = count_corrupt_json_records(&home.join("host/projects"));
    let (bad_journals, _) = count_corrupt_json_records(&home.join("host/journals/records"));
    let (bad_ops, _) = count_corrupt_json_records(&home.join("host/operations"));
    let (bad_vault, _) = count_corrupt_json_records(&home.join("host/vault-operations"));
    let (bad_sub, _) = count_corrupt_json_records(&home.join("host/subscription-operations"));
    let (_, _, bad_lib) = check_library_and_network(home);
    let (_, bad_bots) = check_bots_config(home);
    let fault_quarantines = fault_events::snapshot()
        .into_iter()
        .filter(|e| e.quarantined)
        .count()
        .min(u32::MAX as usize) as u32;
    let quarantined_count = bad_projects
        .saturating_add(bad_journals)
        .saturating_add(bad_ops)
        .saturating_add(bad_vault)
        .saturating_add(bad_sub)
        .saturating_add(bad_lib)
        .saturating_add(bad_bots)
        .max(fault_quarantines);

    let mut reasons = BTreeSet::new();
    if recent_panic_count > 0 {
        reasons.insert("hostPanic");
    }
    if service_run.crash_loop_stopped {
        reasons.insert("crashLoopStopped");
    } else if service_run.crash_count > 0 {
        reasons.insert("hostUnexpectedRestart");
    }
    if quarantined_count > 0 {
        reasons.insert("quarantinedRecords");
    }
    if update_unknown {
        reasons.insert("updateStateUnknown");
    }
    if stop_unknown {
        reasons.insert("stopStateUnknown");
    }
    if !degraded_project_aliases.is_empty() {
        reasons.insert("projectDegraded");
    }

    let degraded = !reasons.is_empty();
    let should_prompt_recall = recent_panic_count > 0
        || service_run.crash_loop_stopped
        || service_run.crash_count > 0
        || quarantined_count > 0
        || update_unknown
        || stop_unknown;
    let reasons_vec: Vec<&str> = reasons.into_iter().collect();
    let latest_panic_id = panics.first().map(|p| p.id.as_str()).unwrap_or("");
    let signal_digest = degraded.then(|| {
        let seed = json!([
            "local",
            reasons_vec,
            latest_panic_id,
            service_run.crash_count,
            service_run.crash_loop_stopped,
            quarantined_count,
            update_unknown,
            stop_unknown,
            degraded_project_aliases.len()
        ]);
        storage::digest(seed.to_string().as_bytes())[..16].to_owned()
    });

    let mut result = json!({
        "schemaVersion": 1,
        "scope": "local",
        "degraded": degraded,
        "shouldPromptRecall": should_prompt_recall,
        "recentPanicCount": recent_panic_count,
        "recentCrashCount": service_run.crash_count,
        "crashLoopStopped": service_run.crash_loop_stopped,
        "quarantinedCount": quarantined_count,
        "updateUnknown": update_unknown,
        "stopUnknown": stop_unknown,
        "affectedProjectCount": degraded_project_aliases.len().min(u32::MAX as usize) as u32,
        "authorizedDegradedProjects": degraded_project_aliases,
        "degradedReasons": reasons_vec,
    });
    if let Some(digest) = signal_digest {
        result["signalDigest"] = json!(digest);
    }
    result
}

/// 面向 Remote / Mobile 或 observe-only 调用方的受限健康摘要：
/// 仅包含调用方已获授权项目的降级别名，绝不暴露跨项目隔离、宿主级崩溃或更新状态。
pub fn health_summary_project_scoped(authorized_degraded_aliases: Vec<String>) -> Value {
    let mut unique: Vec<String> = authorized_degraded_aliases
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    unique.truncate(256);
    let affected = unique.len().min(u32::MAX as usize) as u32;
    let degraded = affected > 0;
    let reasons: Vec<&str> = if degraded {
        vec!["projectDegraded"]
    } else {
        Vec::new()
    };
    let signal_digest = degraded.then(|| {
        let seed = json!(["project-scoped", &unique]);
        storage::digest(seed.to_string().as_bytes())[..16].to_owned()
    });
    let mut result = json!({
        "schemaVersion": 1,
        "scope": "project-scoped",
        "degraded": degraded,
        "shouldPromptRecall": false,
        "recentPanicCount": 0,
        "recentCrashCount": 0,
        "crashLoopStopped": false,
        "quarantinedCount": 0,
        "updateUnknown": false,
        "stopUnknown": false,
        "affectedProjectCount": affected,
        "authorizedDegradedProjects": unique,
        "degradedReasons": reasons,
    });
    if let Some(digest) = signal_digest {
        result["signalDigest"] = json!(digest);
    }
    result
}

/// 为 `Client::connect_or_start_at` 启动失败提供脱敏结构化线索（绝不回显原始日志正文）。
pub(crate) fn launch_failure_hint(home: &Path) -> String {
    let mut codes = Vec::new();
    if let Ok(Some(run)) = ServiceRun::read_snapshot(home) {
        if run.crash_loop_stopped {
            codes.push("crashLoopStopped".to_owned());
        } else if let Some(kind) = run.last_exit_kind {
            codes.push(format!("lastExit={kind}"));
        }
    }
    if let Some(latest_panic) = read_panic_summaries(home).first() {
        codes.push(format!("panicId={}", latest_panic.id));
    }
    if inspect_update_state(home) == "unknown" {
        codes.push("updateState=unknown".to_owned());
    }
    if inspect_stop_state(home) == "unknown" {
        codes.push("stopState=unknown".to_owned());
    }
    if codes.is_empty() {
        "check host.log or run `areal doctor`".to_owned()
    } else {
        format!(
            "cause={} (check host.log or run `areal doctor`)",
            codes.join(",")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panic_record_strips_machine_paths_and_excludes_free_text_payload() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let fake_bt = "\
   0: std::panicking::begin_panic_handler
             at /rustc/abc123/library/std/src/panicking.rs:665:5
   1: areal_host::server::dispatch
             at /var/tmp/private-checkout-acme/core/host/src/server.rs:2048:17
   2: areal_cli::doctor::run
             at /var/tmp/private-checkout-acme/clients/cli/src/doctor.rs:42:9
   3: third_party::dep::fn_call
             at /var/tmp/cargo/registry/src/foo-1.0/src/lib.rs:99:1
";
        let summary = write_panic_record(
            home,
            "host",
            Some((
                "/var/tmp/private-checkout-acme/core/host/src/updates.rs",
                312,
                5,
            )),
            fake_bt,
        )
        .expect("panic record written");
        assert_eq!(
            summary.location.as_deref(),
            Some("core/host/src/updates.rs:312:5")
        );
        assert_eq!(summary.frames.len(), 2);
        assert_eq!(summary.frames[0].file, "core/host/src/server.rs");
        assert_eq!(summary.frames[0].line, Some(2048));
        assert_eq!(
            summary.frames[0].r#fn.as_deref(),
            Some("areal_host::server::dispatch")
        );
        assert_eq!(summary.frames[1].file, "clients/cli/src/doctor.rs");

        // 读回并校验：绝不包含机器路径前缀或非产品帧。
        let loaded = read_panic_summaries(home);
        assert_eq!(loaded.len(), 1);
        let serialized = serde_json::to_string(&loaded).unwrap();
        assert!(!serialized.contains("private-checkout-acme"));
        assert!(!serialized.contains("/rustc/"));
        assert!(!serialized.contains("third_party"));
    }

    #[test]
    fn collect_bundle_redacts_private_filenames_and_detects_corrupt_state_offline() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        storage::private_dir(&home.join("host/projects")).unwrap();
        storage::private_dir(&home.join("host/journals/records")).unwrap();
        storage::private_dir(&home.join("workbench/native")).unwrap();

        // 注入含无关键字敏感文本的坏文件（项目注册、library.json、update.json）。
        std::fs::write(
            home.join("host/projects/customer-alpha-roadmap.json"),
            b"{broken body: merger valuation 42M}",
        )
        .unwrap();
        std::fs::write(home.join("host/update.json"), b"{corrupt-update-pointer}").unwrap();
        storage::write(
            &home.join("workbench/native/library.json"),
            &json!({"settings": {"httpProxyCaCertPath": "/var/tmp/nonexistent-corp-ca-alpha.pem"}}),
        )
        .unwrap();

        let bundle = collect_bundle(home, None);
        assert_eq!(bundle["mode"], "offline");
        assert_eq!(bundle["updateState"], "unknown");
        assert_eq!(bundle["quarantines"]["projectRegistrations"], 1);
        assert!(
            bundle["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["id"] == "proxyCaCert" && c["code"] == "caCertMissing")
        );

        let serialized = serde_json::to_string(&bundle).unwrap();
        assert!(!serialized.contains("customer-alpha-roadmap"));
        assert!(!serialized.contains("merger valuation"));
        assert!(!serialized.contains("nonexistent-corp-ca-alpha"));
    }

    #[test]
    fn project_scoped_health_summary_never_exposes_host_wide_or_unauthorized_signals() {
        let scoped = health_summary_project_scoped(vec!["proj-a".into(), "proj-a".into()]);
        assert_eq!(scoped["scope"], "project-scoped");
        assert_eq!(scoped["degraded"], true);
        assert_eq!(scoped["shouldPromptRecall"], false);
        assert_eq!(scoped["recentPanicCount"], 0);
        assert_eq!(scoped["recentCrashCount"], 0);
        assert_eq!(scoped["quarantinedCount"], 0);
        assert_eq!(scoped["updateUnknown"], false);
        assert_eq!(scoped["stopUnknown"], false);
        assert_eq!(scoped["affectedProjectCount"], 1);
        assert_eq!(scoped["authorizedDegradedProjects"], json!(["proj-a"]));
    }
}
