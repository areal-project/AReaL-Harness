//! 可选的标准 OTLP Logs 持久发送器；不依赖任何平台或修改 Agent 的执行结果。
pub mod feedback;
mod health;
mod json;
mod lifecycle;
pub use lifecycle::stop_workers;
mod processor;
mod queue;
mod queue_index;
#[cfg(test)]
mod tests;
mod worker;

use anyhow::{Context, Result};
use areal_config::TrajectoryConfig;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub use health::CaptureHealth;
pub use processor::Processor;
pub use worker::credential_headers;
pub use worker::run_worker;

#[derive(Clone, Copy)]
pub struct BuildIdentity {
    pub revision: &'static str,
    pub dirty: &'static str,
}

#[cfg(test)]
const TEST_BUILD: BuildIdentity = BuildIdentity {
    revision: "fixture",
    dirty: "true",
};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}
fn destination(config: &TrajectoryConfig) -> String {
    format!("{:x}", Sha256::digest(config.endpoint.as_bytes()))
}
fn endpoint(config: &TrajectoryConfig) -> Result<url::Url> {
    let mut url =
        url::Url::parse(&config.endpoint).map_err(|_| anyhow::anyhow!("invalid_endpoint"))?;
    anyhow::ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid_endpoint"
    );
    if !url.path().trim_end_matches('/').ends_with("/v1/logs") {
        url.set_path(&format!("{}/v1/logs", url.path().trim_end_matches('/')));
    }
    Ok(url)
}

fn owns_control(config: &TrajectoryConfig, control: &TrajectoryConfig) -> bool {
    control.source_id == config.source_id
        || (control.source_id.is_empty() && destination(config) == destination(control))
}

fn persisted_control(root: &Path) -> Result<Option<TrajectoryConfig>> {
    match std::fs::symlink_metadata(root.join("control.json")) {
        Ok(_) => queue::read(root, "control.json", 16384).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// 写入无秘密的控制快照；运行中的上传器会在下一次发送前重新读取。
/// 不等待网络，不验证远端连通性。停用保留历史和未上传数据。
/// 轨迹导出 worker 启动所需的显式可执行文件与扩展环境变量（例如 Vault 解出的请求头）。
pub type WorkerRuntime<'a> = (
    &'a Path,
    &'a std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
);

pub fn configure(config: &TrajectoryConfig) -> Result<()> {
    configure_inner(config, false, None)
}

pub fn configure_with_runtime(config: &TrajectoryConfig, runtime: WorkerRuntime<'_>) -> Result<()> {
    configure_inner(config, false, Some(runtime))
}

// 后台初始化不能覆盖脚本刚暂停或更新的控制；校验与写入持有同一队列锁。
pub fn configure_on_startup(config: &TrajectoryConfig) -> Result<()> {
    configure_inner(config, true, None)
}

fn same_settings(left: &TrajectoryConfig, right: &TrajectoryConfig) -> bool {
    left.diagnostic() == right.diagnostic()
}

fn source_revision(path: &Path) -> Result<String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok("missing".into()),
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    anyhow::ensure!(metadata.is_file(), "configuration_source_not_regular");
    // 文件被替换或并发增长时也必须有限结束，不能在队列锁内一直追赶 EOF。
    let expected = metadata.len();
    let mut file = file.take(expected.saturating_add(1));
    let mut total = 0_u64;
    let mut hash = Sha256::new();
    let mut buffer = [0; 8192];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        total += read as u64;
        hash.update(&buffer[..read]);
    }
    anyhow::ensure!(total == expected, "configuration_source_changed");
    Ok(format!("{:x}", hash.finalize()))
}

fn configure_inner(
    config: &TrajectoryConfig,
    startup: bool,
    runtime: Option<WorkerRuntime<'_>>,
) -> Result<()> {
    if !config.enabled && !config.spool_dir.exists() {
        return Ok(());
    }
    let root = &config.spool_dir;
    queue::directory(root)?;
    {
        let _lock = queue::lock(root, ".queue.lock", true)?;
        if startup && let Some(path) = &config.source_file {
            let revision = source_revision(path)?;
            anyhow::ensure!(
                revision == config.source_revision,
                "configuration_snapshot_expired"
            );
        }
        let previous = persisted_control(root)?;
        if let Some(control) = &previous {
            anyhow::ensure!(
                owns_control(config, control),
                "spool_configuration_conflict"
            );
            anyhow::ensure!(
                !startup
                    || control.source_revision != config.source_revision
                    || same_settings(config, control),
                "configuration_control_changed"
            );
        }
        let mut totals = queue::stats(root);
        if previous
            .as_ref()
            .is_some_and(|control| destination(control) != destination(config))
        {
            // 先固定旧统计归属，再发布新地址；两次写之间崩溃也不能把旧退避归给新后端。
            queue::save_stats(root, &totals)?;
        }
        queue::atomic(root, "control.json", &serde_json::to_vec(config)?)?;
        queue::bind_destination(&mut totals, &destination(config));
        queue::reconcile(config, &mut totals)?;
        queue::save_stats(root, &totals)?;
    }
    if config.enabled && endpoint(config).is_ok() {
        ensure_worker_with_runtime(root, !startup, runtime)?;
    }
    Ok(())
}

// 探测也会短暂持有排他租约，必须与真正的领取串行，否则会误报存活或让新 worker 退出。
// 仅在探测和领取期间持有这把锁，不跨越启动等待或网络请求。
fn worker_running(root: &Path) -> bool {
    if !root.join(".worker.lock").exists() {
        return false;
    }
    let Ok(Some(_probe)) = queue::lock(root, ".worker-probe.lock", true) else {
        return false;
    };
    let lease = queue::lock(root, ".worker.lock", false);
    matches!(lease, Ok(None))
}

fn startup_error(
    status: Option<std::process::ExitStatus>,
    stderr: &std::fs::File,
) -> anyhow::Error {
    use std::os::unix::{fs::FileExt, process::ExitStatusExt};
    let mut tail = [0; 2048];
    let offset = stderr
        .metadata()
        .map_or(0, |m| m.len().saturating_sub(tail.len() as u64));
    let count = stderr.read_at(&mut tail, offset).unwrap_or_default();
    let text = String::from_utf8_lossy(&tail[..count]);
    let Some(status) = status else {
        return anyhow::anyhow!(
            "trajectory worker startup timed out (stderr={:?})",
            text.trim()
        );
    };
    let code = status.code();
    let signal = status.signal();
    anyhow::anyhow!(
        "trajectory worker exited before startup (exitCode={code:?}, signal={signal:?}, stderr={:?})",
        text.trim()
    )
}

fn ensure_worker(root: &Path, explicit: bool) -> Result<()> {
    ensure_worker_with_runtime(root, explicit, None)
}

fn ensure_worker_with_runtime(
    root: &Path,
    explicit: bool,
    runtime: Option<WorkerRuntime<'_>>,
) -> Result<()> {
    if cfg!(test) && runtime.is_none() {
        return Ok(());
    }
    use std::{
        os::unix::process::CommandExt,
        process::{Command, Stdio},
    };
    // 自动调用仅来自采集后台；等待正在交接的启动/退出，不能丢掉最后一次唤醒。
    let _spawn = queue::lock(root, ".spawn.lock", true)?;
    if !queue::read::<TrajectoryConfig>(root, "control.json", 16384).is_ok_and(|c| c.enabled) {
        return Ok(());
    }
    if worker_running(root) {
        return Ok(());
    }
    if !explicit
        && queue::read::<u64>(root, "spawned_at.json", 128)
            .is_ok_and(|t| now().saturating_sub(t) < 5000)
    {
        return Ok(());
    }
    {
        let _queue = queue::lock(root, ".queue.lock", true)?;
        queue::atomic(root, "spawned_at.json", &serde_json::to_vec(&now())?)?;
    }
    let exe = match runtime {
        Some((binary, _)) => binary.to_path_buf(),
        None => std::env::current_exe()?,
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        // 与可信 launcher 保持相同的 macOS 启动路径；Python 持有实际 Rust 子进程。
        let mut c = Command::new("/usr/bin/python3");
        c.args([
            "-I",
            "-S",
            "-c",
            r#"import fcntl,signal,subprocess,sys,tempfile
signal.signal(signal.SIGTERM, lambda *_: None)
with tempfile.NamedTemporaryFile(dir=sys.argv[1], prefix="wrapper-") as lease:
    fcntl.lockf(lease, fcntl.LOCK_EX)
    p=subprocess.run(sys.argv[2:])
    sys.exit(p.returncode if p.returncode>=0 else 128-p.returncode)"#,
        ])
        .arg(lifecycle::registry(runtime)?)
        .arg(&exe);
        c
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(&exe);
    if let Some((_, env)) = runtime {
        command.envs(env);
    }
    // 匿名文件不阻塞子进程，也不要求短命的启动者在退出后继续读取管道。
    let stderr = tempfile::tempfile()?;
    command
        .arg("trajectory-worker")
        .arg("--spool-dir")
        .arg(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr.try_clone()?);
    // 上传器不能继承 Core 的会话/生命周期；关闭终端或独占 launcher 不终止它。
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn().context("cannot start trajectory worker")?;
    // 本地 lease 握手不等待网络；启动锁覆盖子进程初始化，避免并发显式重试重复创建。
    let started = std::time::Instant::now();
    while !worker_running(root) {
        if let Some(status) = child.try_wait()? {
            return Err(startup_error(Some(status), &stderr));
        }
        if started.elapsed() >= std::time::Duration::from_secs(5) {
            // 子进程已 setsid；macOS 的 Python 中转和实际 worker 属于同一独立进程组。
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Err(startup_error(None, &stderr));
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    // 仍在同一宿主存活期间主动回收子进程；Core 退出后由系统收养。
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 状态只输出有界元数据；不读取轨迹正文或凭据。
pub fn status(config: &TrajectoryConfig) -> Result<Value> {
    let root = &config.spool_dir;
    let control = persisted_control(root)?;
    let conflict = control
        .as_ref()
        .is_some_and(|control| !owns_control(config, control));
    let records = if !conflict && root.exists() {
        queue::records(root, config.max_disk_bytes)?
    } else {
        Vec::new()
    };
    let mut totals = if conflict {
        queue::Statistics::default()
    } else {
        queue::stats(root)
    };
    queue::recover_statistics(&records, &mut totals);
    let bytes: u64 = records
        .iter()
        .map(|r| {
            serde_json::to_vec(r).map_or(0, |b| b.len() as u64)
                + if r.payload_present { r.bytes as u64 } else { 0 }
        })
        .sum();
    let count = |state: &str| records.iter().filter(|r| r.status == state).count();
    let invalid = config.enabled && endpoint(config).is_err();
    let mismatch = control
        .as_ref()
        .is_some_and(|control| !same_settings(config, control));
    let running = !conflict && worker_running(root);
    let error = if conflict {
        Some("spool_configuration_conflict".to_string())
    } else if mismatch {
        Some("configuration_not_applied".to_string())
    } else if invalid {
        Some("invalid_endpoint".to_string())
    } else if let Some(error) = health::error(config) {
        Some(error.to_string())
    } else if config.enabled && !running && count("pending") + count("uploading") > 0 {
        Some("worker_not_running".to_string())
    } else {
        totals.last_error.clone()
    };
    let recent = records.iter().rev().take(100).collect::<Vec<_>>();
    let mut model_calls = 0usize;
    let mut total_duration = Some(0.0_f64);
    let mut maximum_duration = 0.0_f64;
    // 与下方记录列表采用同一有限窗口，只读元数据；旧记录不扫描正文补值。
    for duration in recent.iter().filter_map(|r| {
        (r.event_name == "gen_ai.client.inference.operation.details")
            .then_some(r.model_call_duration_ms)
            .flatten()
            .filter(|n| n.is_finite() && *n >= 0.0)
    }) {
        model_calls += 1;
        total_duration = total_duration.and_then(|total| {
            let sum = total + duration;
            sum.is_finite().then_some(sum)
        });
        maximum_duration = maximum_duration.max(duration);
    }
    let total_duration = (model_calls > 0).then_some(total_duration).flatten();
    let model_call_summary = json!({
        "scope": "recent_records", "record_limit": 100, "records_considered": recent.len(),
        "model_calls": model_calls, "total_duration_ms": total_duration,
        "mean_duration_ms": total_duration.map(|total| total / model_calls as f64),
        "max_duration_ms": (model_calls > 0).then_some(maximum_duration)
    });
    Ok(json!({
        "enabled": config.enabled, "state": if conflict || mismatch {"degraded"} else if !config.enabled {"disabled"} else if invalid {"invalid"} else if error.is_some() || count("failed") > 0 {"degraded"} else {"ready"},
        "endpoint": config.diagnostic()["endpoint"], "spool_dir": root, "worker_running": running,
        "queue": {"pending":count("pending"),"uploading":count("uploading"),"failed":count("failed"),
            "uploaded":totals.uploaded,"evicted":totals.evicted,"bytes":bytes,"max_bytes":config.max_disk_bytes,
            "dropped_memory":totals.dropped_memory,"dropped_oversize":totals.dropped_oversize},
        "last_error":error,"last_success_at":totals.last_success_at,
        "records":recent.iter().map(|r|json!({"id":r.id,"status":r.status,"created_at":r.created_at,
            "uploaded_at":r.uploaded_at,"attempts":r.attempts,"next_attempt_at":r.next_attempt_at,
            "bytes":r.bytes,"error":r.error,"turn_id":r.turn_id,"event_name":r.event_name,"model_name":r.model_name,
            "harness_version":r.harness_version,"occurred_at":r.occurred_at,"execution_duration_ms":r.execution_duration_ms,
            "model_call_duration_ms":r.model_call_duration_ms})).collect::<Vec<_>>(),
        "model_call_summary":model_call_summary,
        "limits":{"max_retries":config.max_retries,"upload_interval_ms":config.upload_interval_ms,"max_memory_bytes":config.max_memory_bytes}
    }))
}

pub fn retry_failed(config: &TrajectoryConfig) -> Result<Value> {
    requeue_failed(config, true, None)
}

pub fn retry_failed_with_runtime(
    config: &TrajectoryConfig,
    runtime: WorkerRuntime<'_>,
) -> Result<Value> {
    requeue_failed(config, true, Some(runtime))
}

/// 用户重新开启时补传仍保留的失败副本；不缩短接收端已要求的等待时间。
pub fn resume_retained(config: &TrajectoryConfig) -> Result<Value> {
    requeue_failed(config, false, None)
}

pub fn resume_retained_with_runtime(
    config: &TrajectoryConfig,
    runtime: WorkerRuntime<'_>,
) -> Result<Value> {
    requeue_failed(config, false, Some(runtime))
}

fn requeue_failed(
    config: &TrajectoryConfig,
    reset_backoff: bool,
    runtime: Option<WorkerRuntime<'_>>,
) -> Result<Value> {
    if !config.spool_dir.exists() {
        return status(config);
    }
    {
        let _lock = queue::lock(&config.spool_dir, ".queue.lock", true)?;
        let control: TrajectoryConfig = queue::read(&config.spool_dir, "control.json", 16384)?;
        anyhow::ensure!(
            owns_control(config, &control),
            "spool_configuration_conflict"
        );
        let mut totals = queue::stats(&config.spool_dir);
        for mut record in queue::records(&config.spool_dir, config.max_disk_bytes)? {
            if record.status == "failed"
                && record.payload_present
                && record.destination == destination(config)
            {
                record.status = "pending".into();
                record.attempts = 0;
                record.next_attempt_at =
                    (!reset_backoff && totals.not_before > now()).then_some(totals.not_before);
                record.error = None;
                queue::save(&config.spool_dir, &record)?;
            }
        }
        if reset_backoff {
            totals.not_before = 0;
            totals.consecutive_failures = 0;
        }
        totals.last_error = None;
        queue::save_stats(&config.spool_dir, &totals)?;
    }
    configure_inner(config, false, runtime)?;
    status(config)
}
