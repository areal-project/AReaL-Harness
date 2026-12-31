//! 共享 Host 与离线 `areal doctor` 共用的白名单结构化黑匣子诊断模块。
//!
//! 约束：
//! - 绝不放行自由文本（聊天正文、panic payload 原文、原始用户路径、文件名、凭据、环境变量）。
//! - 完整本机诊断（`diagnostics.collect`）仅允许本机 `local && manage` 授权主体调用；
//!   `diagnostics.healthSummary` 按调用方授权范围裁剪，单项目/只读远程设备绝不观测跨项目或宿主级内部故障。
//! - 所有磁盘扫描、CA 证书读取与平台工具探测均严格设预算且从 Host `LocalSet` 卸载到阻塞线程池，绝不阻塞事件循环。
use crate::{
    fault_events,
    service_run::{LastExitKind, ServiceRunSnapshot},
};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    backtrace::Backtrace,
    collections::BTreeSet,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX_PANIC_FILES: usize = 20;
const MAX_PANIC_FILE_BYTES: u64 = 64 * 1024;
const MAX_PANIC_FRAMES: usize = 16;
const MAX_SCAN_RECORDS: usize = 256;
const MAX_SCAN_ENTRIES: usize = 1024;
const MAX_PRIVATE_JSON_BYTES: u64 = 256 * 1024;
/// 与 `shell.rs::MAX_LIBRARY_BYTES` 对齐，避免项目/会话较多的合法 `library.json` 被误判损坏。
const MAX_LIBRARY_JSON_BYTES: u64 = 8 * 1024 * 1024;
/// `journal.rs` 使用 `read_large` 读写且软回收阈值为 1 MiB；在有界前提下覆盖合法大体积 journal。
const MAX_JOURNAL_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CA_CERT_BYTES: u64 = 256 * 1024;
const MAX_CONCURRENT_DIAGNOSTICS_TASKS: usize = 4;
const TOOL_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const ASYNC_DIAGNOSTICS_TIMEOUT: Duration = Duration::from_secs(5);

fn diagnostics_concurrency_limiter() -> &'static Arc<tokio::sync::Semaphore> {
    static LIMITER: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    LIMITER.get_or_init(|| {
        Arc::new(tokio::sync::Semaphore::new(
            MAX_CONCURRENT_DIAGNOSTICS_TASKS,
        ))
    })
}

/// 非阻塞有界读取私有 0600 JSON 文件：先用 `symlink_metadata` 过滤非普通文件（FIFO/符号链接/目录），
/// 再以 `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` 打开并校验属主、0600 权限与体积上限，绝不在 FIFO 上永久阻塞工作线程。
/// 仅当 `NotFound` 时返回 `Ok(None)`；权限错误、符号链接、FIFO、超限或坏 JSON 一律返回 `Err`。
fn read_bounded_private_json_optional<T: DeserializeOwned>(
    path: &Path,
    max_bytes: u64,
) -> Result<Option<T>, &'static str> {
    let lmeta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("unreadable"),
    };
    if !lmeta.file_type().is_file() {
        return Err("notRegularFile");
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| "openFailed")?;
    let meta = file.metadata().map_err(|_| "statFailed")?;
    if !meta.file_type().is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || (meta.mode() & 0o7777) != 0o600
    {
        return Err("invalidFilePermissions");
    }
    if meta.len() > max_bytes {
        return Err("fileTooLarge");
    }
    let mut bytes = Vec::with_capacity(meta.len().min(max_bytes) as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "readFailed")?;
    if bytes.len() as u64 > max_bytes {
        return Err("fileTooLarge");
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "invalidJson")
}

/// 流式校验 0600 私有 JSON 文件语法与体积上限，避免为多 MiB 的 commit journal 分配完整 DOM 树。
fn validate_bounded_private_json_file(path: &Path, max_bytes: u64) -> Result<(), &'static str> {
    let lmeta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(_) => return Err("unreadable"),
    };
    if !lmeta.file_type().is_file() {
        return Err("notRegularFile");
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| "openFailed")?;
    let meta = file.metadata().map_err(|_| "statFailed")?;
    if !meta.file_type().is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || (meta.mode() & 0o7777) != 0o600
    {
        return Err("invalidFilePermissions");
    }
    if meta.len() > max_bytes {
        return Err("fileTooLarge");
    }
    let mut limited = file.take(max_bytes + 1);
    let parsed =
        serde_json::from_reader::<_, serde::de::IgnoredAny>(std::io::BufReader::new(&mut limited));
    if limited.limit() == 0 {
        return Err("fileTooLarge");
    }
    parsed.map(|_| ()).map_err(|_| "invalidJson")
}

/// 非阻塞读取 `host/service-run.json` 快照，确保诊断路径绝不阻塞在 FIFO 上且仅接受闭合枚举 `LastExitKind`。
fn read_service_run_nonblocking(home: &Path) -> ServiceRunSnapshot {
    let Ok(Some(raw)) =
        read_bounded_private_json_optional::<Value>(&home.join("host/service-run.json"), 64 * 1024)
    else {
        return ServiceRunSnapshot::default();
    };
    let last_exit_kind = raw
        .get("lastExitKind")
        .and_then(|v| serde_json::from_value::<LastExitKind>(v.clone()).ok());
    let crash_count = raw["crashes"]
        .as_array()
        .map(|items| items.len().min(u32::MAX as usize) as u32)
        .unwrap_or(0);
    ServiceRunSnapshot {
        active: raw["active"].as_bool().unwrap_or(false),
        managed: raw["managed"].as_bool().unwrap_or(false),
        crash_count,
        crash_loop_stopped: raw["crashLoopStopped"].as_bool().unwrap_or(false),
        last_exit_kind,
        last_exit_at_ms: raw["lastExitAtMs"].as_u64(),
    }
}

/// 仅对本机 `local && gui_write && manage` 放行的完整诊断采集方法（不在 Remote 公共 `METHODS` 列表内）。
#[expect(
    dead_code,
    reason = "generate-host-protocol.py 从源码提取本地诊断方法清单"
)]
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

/// 严格校验产品相对源文件路径：
/// 仅允许 `core/`、`clients/`、`runtime/` 开头，只含安全 ASCII 路径字符，以受支持源码后缀结尾，
/// 绝不接受空格、换行、路径穿越或任意用户/自由文本后缀。
pub(crate) fn normalize_product_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\n', '\r', '\0']) {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let rel = ["/core/", "/clients/", "/runtime/"]
        .into_iter()
        .find_map(|marker| normalized.find(marker).map(|pos| &normalized[pos + 1..]))
        .or_else(|| {
            ["core/", "clients/", "runtime/"]
                .into_iter()
                .find(|prefix| normalized.starts_with(prefix))
                .map(|_| normalized.as_str())
        })?;
    if rel.len() > 200 || rel.contains("..") || rel.contains("//") {
        return None;
    }
    if !rel
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'.'))
    {
        return None;
    }
    let valid_ext = [".rs", ".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".py"]
        .into_iter()
        .any(|ext| rel.ends_with(ext));
    if !valid_ext {
        return None;
    }
    Some(rel.to_owned())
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

/// 仅匹配本模块生成的 panic 记录文件名：`<16位数字时间戳>-<36位标准小写连字符 UUID>.json`。
fn is_panic_record_filename(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    let Some((ts, uuid_part)) = stem.split_once('-') else {
        return false;
    };
    ts.len() == 16
        && ts.bytes().all(|b| b.is_ascii_digit())
        && uuid_part.len() == 36
        && uuid::Uuid::parse_str(uuid_part)
            .is_ok_and(|parsed| parsed.hyphenated().to_string() == uuid_part)
}

/// 逐级校验 `<home>/diagnostics` 与 `<home>/diagnostics/panics`，拒绝任一中间层为符号链接。
fn ensure_safe_panic_dir(home: &Path, create: bool) -> Option<PathBuf> {
    let diag_dir = home.join("diagnostics");
    let panics_dir = diag_dir.join("panics");
    if create {
        storage::private_dir(&diag_dir).ok()?;
        storage::private_dir(&panics_dir).ok()?;
        return Some(panics_dir);
    }
    for dir in [&diag_dir, &panics_dir] {
        let meta = std::fs::symlink_metadata(dir).ok()?;
        if !meta.file_type().is_dir()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
        {
            return None;
        }
    }
    Some(panics_dir)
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
    let dir = ensure_safe_panic_dir(home, true)?;
    let encoded = serde_json::to_vec(&summary).ok()?;
    if encoded.len() as u64 > MAX_PANIC_FILE_BYTES {
        return None;
    }
    let filename = format!("{:016}-{}.json", summary.timestamp_ms, summary.id);
    storage::write(&dir.join(filename), &summary).ok()?;
    prune_panic_records(home);
    Some(summary)
}

/// 仅按本模块 panic 文件名白名单裁剪超出 20 条的普通文件，绝不删除目录外或无关文件。
fn prune_panic_records(home: &Path) {
    let Some(dir) = ensure_safe_panic_dir(home, false) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut owned: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_panic_record_filename(name) {
            continue;
        }
        if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file()) {
            owned.push(path);
        }
    }
    if owned.len() <= MAX_PANIC_FILES {
        return;
    }
    owned.sort();
    let remove_count = owned.len().saturating_sub(MAX_PANIC_FILES);
    for path in owned.into_iter().take(remove_count) {
        let _ = std::fs::remove_file(path);
    }
}

pub(crate) fn format_panic_stderr_line(role: &str, diagnostic_id: &str) -> String {
    let safe_role = if is_allowed_role(role) { role } else { "host" };
    fault_events::format_diagnostic_line(
        "processPanic",
        "host.panic",
        "panic",
        safe_role,
        diagnostic_id,
    )
}

/// 尽力向 stderr 写入脱敏后的单行 panic 摘要；写入失败（例如磁盘满 ENOSPC 或管道关闭 EPIPE）必须静默吞掉，
/// 绝不能像 `eprintln!` 那样在 panic 处理期间二次 panic 导致进程 abort。
fn write_panic_stderr_best_effort(writer: &mut impl Write, role: &str, diag_id: &str) {
    let line = format!(
        "{} {}\n",
        crate::log_timestamp(),
        format_panic_stderr_line(role, diag_id)
    );
    let _ = writer.write_all(line.as_bytes());
}

/// 安装结构化脱敏 panic hook；仅记录脱敏位置、产品回溯帧与子系统角色，
/// 并在 stderr 仅输出白名单结构化故障行，绝不调用默认 hook 将 panic payload 原文写进 `host.log`。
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
                let diag_id = write_panic_record(&target.home, target.role, loc, &bt)
                    .map(|summary| summary.id)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let mut stderr = std::io::stderr();
                write_panic_stderr_best_effort(&mut stderr, target.role, &diag_id);
            } else {
                previous(info);
            }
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
    let Some(dir) = ensure_safe_panic_dir(home, false) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .take(MAX_SCAN_ENTRIES)
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(is_panic_record_filename)
        })
        .collect();
    paths.sort();
    let mut out = Vec::new();
    for path in paths.into_iter().rev().take(MAX_PANIC_FILES) {
        let Ok(Some(raw)) =
            read_bounded_private_json_optional::<Value>(&path, MAX_PANIC_FILE_BYTES)
        else {
            continue;
        };
        if let Some(projected) = project_panic_summary(raw) {
            out.push(projected);
        }
    }
    out
}

/// 流式有界扫描目录内的 `.json` 记录：不整目录收集排序，先限总条目与记录数，
/// 并用非阻塞流式校验器读取，防止 FIFO、超大目录或大体积 journal 拖死诊断线程池。
fn count_corrupt_json_records(dir: &Path) -> (u32, bool) {
    count_corrupt_json_records_with_limit(dir, MAX_PRIVATE_JSON_BYTES)
}

fn count_corrupt_json_records_with_limit(dir: &Path, max_bytes: u64) -> (u32, bool) {
    let storage = if dir.ends_with("host/journals/records") {
        dir.ancestors()
            .nth(2)
            .map(|host| (host, "journals/records"))
    } else if dir.ends_with("host/operations") {
        dir.parent().map(|host| (host, "operations"))
    } else if dir.ends_with("host/projects") {
        dir.parent().map(|host| (host, "projects"))
    } else {
        None
    };
    if let Some((host, kind)) = storage
        && host.join("host.db").exists()
    {
        let result = (|| -> anyhow::Result<u32> {
            storage::check_private_dir(host)?;
            let db = rusqlite::Connection::open_with_flags(
                host.canonicalize()?.join("host.db"),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                    | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            db.busy_timeout(std::time::Duration::from_millis(250))?;
            let query = if kind == "projects" {
                "SELECT payload FROM projects WHERE ?1='projects' LIMIT ?2"
            } else {
                "SELECT payload FROM host_journal WHERE kind=?1 LIMIT ?2"
            };
            let sql = format!(
                "SELECT count(*) FROM ({query}) WHERE CASE WHEN length(payload)>?3 THEN 1 ELSE NOT json_valid(CAST(payload AS TEXT)) END"
            );
            Ok(db.query_row(
                &sql,
                rusqlite::params![kind, MAX_SCAN_RECORDS as i64, i64::try_from(max_bytes)?],
                |row| row.get(0),
            )?)
        })();
        return result.map(|bad| (bad, false)).unwrap_or((1, true));
    }
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_dir() => {}
        Ok(_) => return (1, true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (0, false),
        Err(_) => return (1, true),
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (1, true);
    };
    let mut bad = 0u32;
    let mut inspected_records = 0usize;
    for entry in entries.take(MAX_SCAN_ENTRIES) {
        if inspected_records >= MAX_SCAN_RECORDS {
            break;
        }
        let Ok(entry) = entry else {
            bad = bad.saturating_add(1);
            continue;
        };
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with(".tmp") {
            continue;
        }
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        inspected_records += 1;
        if validate_bounded_private_json_file(&path, max_bytes).is_err() {
            bad = bad.saturating_add(1);
        }
    }
    (bad, false)
}

fn inspect_update_state(home: &Path) -> &'static str {
    let path = home.join("host/update.json");
    let raw = match read_bounded_private_json_optional::<Value>(&path, MAX_PRIVATE_JSON_BYTES) {
        Ok(None) => return "none",
        Ok(Some(value)) => value,
        Err(_) => return "unknown",
    };
    let Some(prepare_id) = raw["prepareRequestId"]
        .as_str()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
    else {
        return "unknown";
    };
    let (target_id, expected_action) = match raw.get("applyRequestId") {
        None | Some(Value::Null) => (prepare_id, "prepare"),
        Some(Value::String(id)) if uuid::Uuid::parse_str(id).is_ok() => (id.as_str(), "apply"),
        Some(_) => return "unknown",
    };
    let Ok(Some(op)) =
        crate::records::optional::<Value>(&crate::wire::operation_path(home, target_id))
    else {
        return "unknown";
    };
    if op["digest"].as_str().is_none_or(|d| d.is_empty())
        || !crate::server::updates::is_valid_update_receipt_value(
            &op["receipt"],
            target_id,
            expected_action,
        )
    {
        return "unknown";
    }
    match (expected_action, op["receipt"]["state"].as_str()) {
        ("prepare", Some("prepared")) => "prepared",
        (_, Some("acceptedPending" | "partial" | "settlementIncomplete")) => "pending",
        (_, Some("completed" | "blocked")) => "none",
        _ => "unknown",
    }
}

fn inspect_stop_state(home: &Path) -> &'static str {
    let path = home.join("host/stop.json");
    let raw = match read_bounded_private_json_optional::<Value>(&path, MAX_PRIVATE_JSON_BYTES) {
        Ok(None) => return "none",
        Ok(Some(value)) => value,
        Err(_) => return "unknown",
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
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(&path)
    else {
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

/// 非阻塞有界读取 CA 证书（拒绝 FIFO/设备文件与 >256 KiB 文件），绝不拖死诊断线程。
fn read_bounded_ca_file(path: &str) -> Result<Vec<u8>, &'static str> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                "caCertMissing"
            } else {
                "caCertUnreadable"
            }
        })?;
    let meta = file.metadata().map_err(|_| "caCertUnreadable")?;
    if !meta.file_type().is_file() {
        return Err("caCertUnreadable");
    }
    if meta.len() > MAX_CA_CERT_BYTES {
        return Err("caCertInvalid");
    }
    let mut buf = Vec::with_capacity(meta.len().min(MAX_CA_CERT_BYTES) as usize);
    file.take(MAX_CA_CERT_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "caCertUnreadable")?;
    if buf.len() as u64 > MAX_CA_CERT_BYTES {
        return Err("caCertInvalid");
    }
    Ok(buf)
}

fn check_library_and_network(home: &Path, check_ca: bool) -> (Value, Value, u32) {
    let library_path = home.join("workbench/native/library.json");
    let doc =
        match read_bounded_private_json_optional::<Value>(&library_path, MAX_LIBRARY_JSON_BYTES) {
            Ok(None) => {
                return (
                    json!({"id": "libraryConfig", "status": "notConfigured"}),
                    json!({"id": "proxyCaCert", "status": "notConfigured"}),
                    0,
                );
            }
            Ok(Some(value)) => value,
            Err(_) => {
                return (
                    json!({"id": "libraryConfig", "status": "error", "code": "libraryJsonCorrupt"}),
                    json!({"id": "proxyCaCert", "status": "warn", "code": "configUnreadable"}),
                    1,
                );
            }
        };
    if !check_ca {
        return (
            json!({"id": "libraryConfig", "status": "ok"}),
            json!({"id": "proxyCaCert", "status": "notConfigured"}),
            0,
        );
    }
    let ca_check = match doc["settings"]["httpProxyCaCertPath"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => json!({"id": "proxyCaCert", "status": "notConfigured"}),
        Some(ca_path) => match read_bounded_ca_file(ca_path) {
            Ok(bytes)
                if bytes
                    .windows(b"BEGIN CERTIFICATE".len())
                    .any(|w| w == b"BEGIN CERTIFICATE") =>
            {
                json!({"id": "proxyCaCert", "status": "ok"})
            }
            Ok(_) => json!({"id": "proxyCaCert", "status": "error", "code": "caCertInvalid"}),
            Err(code) => json!({"id": "proxyCaCert", "status": "error", "code": code}),
        },
    };
    (json!({"id": "libraryConfig", "status": "ok"}), ca_check, 0)
}

fn check_bots_config(home: &Path) -> (Value, u32) {
    let mut bad = 0u32;
    let mut any = false;
    for rel in ["bots/gateway.json", "bots/gateway-credentials.json"] {
        let path = home.join(rel);
        match read_bounded_private_json_optional::<Value>(&path, MAX_PRIVATE_JSON_BYTES) {
            Ok(None) => {}
            Ok(Some(_)) => {
                any = true;
            }
            Err(_) => {
                any = true;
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

/// 带硬超时的平台工具探测：超时立即强杀并 `wait()` 回收子进程，绝不永久挂死采集。
fn command_available(program: &str, args: &[&str]) -> bool {
    let Ok(mut child) = Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + TOOL_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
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
    let service_run = read_service_run_nonblocking(home);
    let update_state = inspect_update_state(home);
    let stop_state = inspect_stop_state(home);
    let (bad_projects, projects_dir_bad) = count_corrupt_json_records(&home.join("host/projects"));
    let (bad_journals, journals_dir_bad) = count_corrupt_json_records_with_limit(
        &home.join("host/journals/records"),
        MAX_JOURNAL_JSON_BYTES,
    );
    let (bad_operations, ops_dir_bad) = count_corrupt_json_records(&home.join("host/operations"));
    let (bad_vault_ops, vault_dir_bad) =
        count_corrupt_json_records(&home.join("host/vault-operations"));
    let (bad_sub_ops, sub_dir_bad) =
        count_corrupt_json_records(&home.join("host/subscription-operations"));
    let (lib_check, ca_check, bad_library) = check_library_and_network(home, true);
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
        service_run_value["lastExitKind"] = json!(kind.as_str());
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

fn degraded_collect_bundle_fallback(
    fallback_online: Option<(String, String)>,
    code: &'static str,
) -> Value {
    let mut degraded = json!({
        "schemaVersion": 1,
        "collectedAtMs": now_ms(),
        "mode": if fallback_online.is_some() { "online" } else { "offline" },
        "hostVersion": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "serviceRun": {
            "active": true,
            "managed": false,
            "crashCount": 0,
            "crashLoopStopped": false,
        },
        "updateState": "unknown",
        "stopState": "unknown",
        "quarantines": {
            "total": 0,
            "projectRegistrations": 0,
            "journals": 0,
            "operations": 0,
            "vaultOperations": 0,
            "subscriptionOperations": 0,
            "other": 0,
        },
        "faultEvents": fault_events::snapshot(),
        "panics": [],
        "checks": [{"id": "diagnosticsCollect", "status": "warn", "code": code}],
    });
    if let Some((host_id, generation)) = fallback_online {
        degraded["hostId"] = json!(host_id);
        degraded["generation"] = json!(generation);
    }
    degraded
}

/// 在独立阻塞线程池执行完整诊断采集并加并发上限与硬超时，绝不阻塞 Host `LocalSet` 主事件循环或耗尽阻塞池。
pub(crate) async fn collect_bundle_async(home: PathBuf, online: Option<(String, String)>) -> Value {
    let fallback_online = online.clone();
    let Ok(permit) = diagnostics_concurrency_limiter()
        .clone()
        .try_acquire_owned()
    else {
        return degraded_collect_bundle_fallback(fallback_online, "diagnosticsBusy");
    };
    match tokio::time::timeout(
        ASYNC_DIAGNOSTICS_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let ctx = online.as_ref().map(|(host_id, generation)| OnlineContext {
                host_id,
                generation,
            });
            collect_bundle(&home, ctx)
        }),
    )
    .await
    {
        Ok(Ok(bundle)) => bundle,
        _ => degraded_collect_bundle_fallback(fallback_online, "diagnosticsTimeout"),
    }
}

/// 面向本机 `local && manage` 主体的健康摘要（供顶部一次性轻召回条消费；不读外部 CA 路径）。
pub fn health_summary_local(home: &Path, degraded_project_aliases: Vec<String>) -> Value {
    let fault_quarantines = fault_events::snapshot()
        .into_iter()
        .filter(|e| e.quarantined)
        .count()
        .min(u32::MAX as usize) as u32;
    health_summary_local_with_fault_quarantines(home, degraded_project_aliases, fault_quarantines)
}

fn health_summary_local_with_fault_quarantines(
    home: &Path,
    degraded_project_aliases: Vec<String>,
    fault_quarantines: u32,
) -> Value {
    let service_run = read_service_run_nonblocking(home);
    let panics = read_panic_summaries(home);
    let recent_panic_count = panics.len().min(u32::MAX as usize) as u32;
    let update_unknown = inspect_update_state(home) == "unknown";
    let stop_unknown = inspect_stop_state(home) == "unknown";

    let (bad_projects, _) = count_corrupt_json_records(&home.join("host/projects"));
    let (bad_journals, _) = count_corrupt_json_records_with_limit(
        &home.join("host/journals/records"),
        MAX_JOURNAL_JSON_BYTES,
    );
    let (bad_ops, _) = count_corrupt_json_records(&home.join("host/operations"));
    let (bad_vault, _) = count_corrupt_json_records(&home.join("host/vault-operations"));
    let (bad_sub, _) = count_corrupt_json_records(&home.join("host/subscription-operations"));
    let (_, _, bad_lib) = check_library_and_network(home, false);
    let (_, bad_bots) = check_bots_config(home);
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

/// 健康检查超时或并发池繁忙时的降级摘要：绝不把未完成的检查伪报为健康，明确标记 degraded 与召回原因。
fn health_summary_incomplete_fallback(
    fallback_projects: Vec<String>,
    reason: &'static str,
) -> Value {
    let mut reasons = BTreeSet::new();
    reasons.insert(reason);
    if !fallback_projects.is_empty() {
        reasons.insert("projectDegraded");
    }
    let reasons_vec: Vec<&str> = reasons.into_iter().collect();
    let seed = json!(["local-incomplete", reasons_vec, fallback_projects.len()]);
    let signal_digest = storage::digest(seed.to_string().as_bytes())[..16].to_owned();
    json!({
        "schemaVersion": 1,
        "scope": "local",
        "degraded": true,
        "shouldPromptRecall": true,
        "recentPanicCount": 0,
        "recentCrashCount": 0,
        "crashLoopStopped": false,
        "quarantinedCount": 0,
        "updateUnknown": true,
        "stopUnknown": true,
        "affectedProjectCount": fallback_projects.len().min(u32::MAX as usize) as u32,
        "authorizedDegradedProjects": fallback_projects,
        "degradedReasons": reasons_vec,
        "signalDigest": signal_digest,
    })
}

/// 在独立阻塞线程池计算本机健康摘要并加并发上限与硬超时，绝不阻塞 Host `LocalSet` 主事件循环。
pub(crate) async fn health_summary_local_async(
    home: PathBuf,
    degraded_project_aliases: Vec<String>,
) -> Value {
    let fallback_projects = degraded_project_aliases.clone();
    let Ok(permit) = diagnostics_concurrency_limiter()
        .clone()
        .try_acquire_owned()
    else {
        return health_summary_incomplete_fallback(fallback_projects, "healthCheckBusy");
    };
    match tokio::time::timeout(
        ASYNC_DIAGNOSTICS_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            health_summary_local(&home, degraded_project_aliases)
        }),
    )
    .await
    {
        Ok(Ok(summary)) => summary,
        _ => health_summary_incomplete_fallback(fallback_projects, "healthCheckTimeout"),
    }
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
    let run = read_service_run_nonblocking(home);
    if run.crash_loop_stopped {
        codes.push("crashLoopStopped".to_owned());
    } else if let Some(kind) = run.last_exit_kind {
        codes.push(format!("lastExit={}", kind.as_str()));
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
    use std::os::unix::fs::symlink;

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

        // 严格拒绝含空格、换行、非源码扩展名或私有自由文本后缀的伪造产品路径。
        assert!(normalize_product_path("core/host/src/my secret chat.rs").is_none());
        assert!(normalize_product_path("core/host/src/line1\nline2.rs").is_none());
        assert!(normalize_product_path("core/host/src/customer-notes.txt").is_none());

        // stderr 故障行仅输出结构化字段，绝不含原始 panic payload。
        let stderr_line = format_panic_stderr_line("host", &summary.id);
        assert!(stderr_line.contains("code=processPanic"));
        assert!(stderr_line.contains(&summary.id));

        let loaded = read_panic_summaries(home);
        assert_eq!(loaded.len(), 1);
        let serialized = serde_json::to_string(&loaded).unwrap();
        assert!(!serialized.contains("private-checkout-acme"));
        assert!(!serialized.contains("/rustc/"));
        assert!(!serialized.contains("third_party"));
    }

    #[test]
    fn panic_recorder_rejects_symlink_ancestor_and_preserves_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("outside");
        storage::private_dir(&outside.join("panics")).unwrap();
        let sentinel = outside.join("panics/keep-me.json");
        std::fs::write(&sentinel, b"{}").unwrap();

        let home_with_symlink = root.path().join("home-sym");
        storage::private_dir(&home_with_symlink).unwrap();
        symlink(&outside, home_with_symlink.join("diagnostics")).unwrap();

        // 中间目录 diagnostics 为符号链接时必须拒绝写入与清理，不得触碰链接目标内文件。
        assert!(write_panic_record(&home_with_symlink, "host", None, "").is_none());
        assert!(sentinel.exists());

        // 正常目录内：超过 20 条仅裁剪本模块命名格式（16 位数字 + 36 位标准连字符 UUID）的 panic 文件，
        // 绝不删除无关 .json、无连字符 UUID 文件或 .tmp 文件。
        let home = root.path().join("home-clean");
        storage::private_dir(&home).unwrap();
        let panics_dir = ensure_safe_panic_dir(&home, true).unwrap();
        let unrelated_json = panics_dir.join("unrelated.json");
        let compact_uuid_json =
            panics_dir.join("0000000000000001-11111111222243338444555555555555.json");
        let unrelated_tmp = panics_dir.join(".tmp-keep");
        std::fs::write(&unrelated_json, b"{}").unwrap();
        std::fs::write(&compact_uuid_json, b"{}").unwrap();
        std::fs::write(&unrelated_tmp, b"x").unwrap();
        for _ in 0..22 {
            assert!(write_panic_record(&home, "host", None, "").is_some());
        }
        assert!(unrelated_json.exists());
        assert!(compact_uuid_json.exists());
        assert!(unrelated_tmp.exists());
        assert_eq!(read_panic_summaries(&home).len(), MAX_PANIC_FILES);
    }

    #[test]
    fn panic_stderr_writer_ignores_io_errors_without_double_panicking() {
        struct FailingWriter;
        impl Write for FailingWriter {
            fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "disk full or closed pipe",
                ))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut failing = FailingWriter;
        // 即使 stderr 返回 I/O 错误，也绝不二次 panic。
        write_panic_stderr_best_effort(
            &mut failing,
            "host",
            "11111111-2222-4333-8444-555555555555",
        );

        let mut ok_buf = Vec::new();
        write_panic_stderr_best_effort(&mut ok_buf, "host", "11111111-2222-4333-8444-555555555555");
        let line = String::from_utf8(ok_buf).unwrap();
        assert!(line.contains("code=processPanic"));
        assert!(line.ends_with('\n'));
    }

    #[test]
    fn diagnostics_scanning_does_not_block_on_fifo_and_timeout_summary_stays_degraded() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        storage::private_dir(&home.join("host/operations")).unwrap();
        let fifo_path = home.join("host/operations/blocking-fifo.json");
        let c_fifo = std::ffi::CString::new(fifo_path.as_os_str().as_encoded_bytes()).unwrap();
        let rc = unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) };
        assert_eq!(rc, 0, "mkfifo failed");

        let started = Instant::now();
        let (bad_ops, dir_bad) = count_corrupt_json_records(&home.join("host/operations"));
        assert!(!dir_bad);
        assert_eq!(bad_ops, 1);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "FIFO scan must not block"
        );

        let health = health_summary_local(home, vec![]);
        assert_eq!(health["degraded"], true);
        assert_eq!(health["quarantinedCount"], 1);

        // 健康摘要超时兜底必须保持 degraded=true 与明确原因，绝不能伪报健康。
        let timeout_fallback = health_summary_incomplete_fallback(vec![], "healthCheckTimeout");
        assert_eq!(timeout_fallback["degraded"], true);
        assert_eq!(timeout_fallback["shouldPromptRecall"], true);
        assert_eq!(timeout_fallback["updateUnknown"], true);
        assert_eq!(timeout_fallback["stopUnknown"], true);
        assert_eq!(
            timeout_fallback["degradedReasons"],
            json!(["healthCheckTimeout"])
        );
        assert!(timeout_fallback["signalDigest"].as_str().is_some());

        // P2 #1 回归：内容合法但权限为 0700（非严格 0600）的私有 JSON 必须被诊断读取器拒绝并计入损坏。
        use std::os::unix::fs::PermissionsExt;
        let exec_json = home.join("host/operations/valid-but-0700.json");
        std::fs::write(&exec_json, b"{\"ok\":true}").unwrap();
        std::fs::set_permissions(&exec_json, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            read_bounded_private_json_optional::<Value>(&exec_json, MAX_PRIVATE_JSON_BYTES),
            Err("invalidFilePermissions")
        );
        let (bad_ops_after_perm, _) = count_corrupt_json_records(&home.join("host/operations"));
        assert_eq!(bad_ops_after_perm, 2);

        // P1 #6 回归：缺少 requestId/method/action 的更新回执即使 state=completed 也必须判为 unknown。
        let req_id = "11111111222243338444555555555555";
        storage::write(
            &home.join("host/update.json"),
            &json!({"prepareRequestId": req_id}),
        )
        .unwrap();
        crate::records::write(
            &crate::wire::operation_path(home, req_id),
            &json!({"digest": "d", "receipt": {"state": "completed"}}),
        )
        .unwrap();
        assert_eq!(inspect_update_state(home), "unknown");

        // 合法完整 prepare 回执（含无连字符 UUID）必须识别为 prepared。
        crate::records::write(
            &crate::wire::operation_path(home, req_id),
            &json!({
                "digest": "d",
                "receipt": {
                    "requestId": req_id,
                    "method": "host.update",
                    "action": "prepare",
                    "state": "prepared"
                }
            }),
        )
        .unwrap();
        assert_eq!(inspect_update_state(home), "prepared");
    }

    #[test]
    fn collect_bundle_rejects_free_text_last_exit_kind_and_redacts_private_filenames() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        storage::private_dir(&home.join("host/projects")).unwrap();
        storage::private_dir(&home.join("host/journals/records")).unwrap();
        storage::private_dir(&home.join("workbench/native")).unwrap();

        // 伪造带自由文本的 lastExitKind 绝不能进入诊断包或启动提示。
        storage::write(
            &home.join("host/service-run.json"),
            &json!({
                "active": false,
                "managed": false,
                "pid": 1,
                "acknowledgedStopRequestId": null,
                "crashes": [],
                "crashLoopStopped": false,
                "lastExitKind": "secret-free-text-payload"
            }),
        )
        .unwrap();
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
        assert!(!serialized.contains("secret-free-text-payload"));
        assert!(!serialized.contains("customer-alpha-roadmap"));
        assert!(!serialized.contains("merger valuation"));
        assert!(!serialized.contains("nonexistent-corp-ca-alpha"));

        let hint = launch_failure_hint(home);
        assert!(!hint.contains("secret-free-text-payload"));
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

    #[test]
    fn large_valid_commit_journal_and_library_do_not_trigger_false_corruption_or_recall() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        storage::private_dir(&home.join("host/journals/records")).unwrap();
        storage::private_dir(&home.join("workbench/native")).unwrap();

        // 超过 256 KiB 但合法的 commit journal 与 library.json 绝不能被误判为损坏并弹出召回提示。
        let big_payload = "x".repeat(600 * 1024);
        storage::write(
            &home.join("host/journals/records/project-large.json"),
            &json!({
                "projectId": "proj-1",
                "revision": 12,
                "initialDigest": "abc",
                "snapshot": { "version": 1, "pending": [], "outcomes": { "op-1": { "blob": big_payload } } },
                "lastOperation": null
            }),
        )
        .unwrap();
        storage::write(
            &home.join("workbench/native/library.json"),
            &json!({
                "projects": {},
                "threads": { "t-1": { "title": "large-library", "meta": big_payload } },
                "settings": {}
            }),
        )
        .unwrap();

        let bundle = collect_bundle(home, None);
        assert_eq!(bundle["quarantines"]["journals"], 0);
        assert_eq!(bundle["quarantines"]["total"], 0);
        assert!(
            bundle["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["id"] == "commitJournals" && c["status"] == "ok")
        );
        assert!(
            bundle["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["id"] == "libraryConfig" && c["status"] == "ok")
        );

        // 并行单测共享进程全局 fault_events 环，本用例聚焦当前 home 的磁盘 journal 与 library.json 判定。
        let health = health_summary_local_with_fault_quarantines(home, vec![], 0);
        assert_eq!(health["degraded"], false);
        assert_eq!(health["shouldPromptRecall"], false);
        assert_eq!(health["quarantinedCount"], 0);

        // 真正损坏的 journal 仍必须检出并触发召回。
        use std::os::unix::fs::PermissionsExt;
        let corrupt = home.join("host/journals/records/project-corrupt.json");
        std::fs::write(&corrupt, b"{truncated-journal").unwrap();
        std::fs::set_permissions(&corrupt, std::fs::Permissions::from_mode(0o600)).unwrap();

        let health_after = health_summary_local_with_fault_quarantines(home, vec![], 0);
        assert_eq!(health_after["degraded"], true);
        assert_eq!(health_after["shouldPromptRecall"], true);
        assert_eq!(health_after["quarantinedCount"], 1);
    }
}
