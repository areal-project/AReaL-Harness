//! TUI、CLI 与可信 Desktop Main 共用的本地服务入口。
pub mod deployment;
mod project;
pub use areal_server::port;
pub use project::engine;
mod catalog;
mod client;
pub mod distribution;
pub use catalog::{CatalogTarget, catalog_target, published_catalog_target};
pub mod gui_owner;
pub mod inventory;
pub mod native_process;
pub use gui_owner::{LifetimeWriter, OwnerLifetime};
pub mod retirement;
mod spec;
pub mod storage;

pub use client::{
    CONFIGURATION_CONFLICT, activation_status, bind, bind_sync, capabilities, ensure,
    ensure_with_lifetime, ensure_with_lifetime_checked, ensure_without_restart,
    is_drain_busy_rejection, is_stop_not_dispatched, list, operation, probe, reconnect,
    recover_crashed, restart, rpc, runtime_drain, select, status, status_with_recovery, stop,
    stop_operation, stop_with_generation,
};
pub use spec::{
    DEFAULT_COMMAND_TIMEOUT_MS, DEFAULT_RUNTIME_OUTPUT_BYTES, LaunchContext, LaunchSpec, LocalArgs,
    effective_runtime_output_bytes, parse_agent_profile,
};

/// 冷启动的多层发布各自验证身份。首秒缩短发现延迟，慢启动仍按原频率轮询。
pub fn startup_poll_delay(elapsed: std::time::Duration) -> std::time::Duration {
    std::time::Duration::from_millis(match elapsed.as_millis() {
        0..=10 => 5,
        11..=50 => 10,
        51..=1000 => 20,
        _ => 50,
    })
}

/// 共享 Host 的启动事件格式，只记录阶段、进程与耗时。
pub fn startup_timing(scope: &'static str, elapsed: std::time::Duration) -> serde_json::Value {
    serde_json::json!({
        "event": "startup", "scope": scope, "kind": "finish", "outcome": "ok",
        "pid": std::process::id(), "elapsedMs": elapsed.as_secs_f64() * 1000.0,
    })
}

pub fn raw_home() -> anyhow::Result<std::path::PathBuf> {
    Ok(raw_home_with_source()?.0)
}

pub fn raw_home_with_source() -> anyhow::Result<(std::path::PathBuf, &'static str)> {
    // 服务登记可单独隔离；配置位置继续由 core/config 的 home 规则决定。
    let service_home = std::env::var_os("AREAL_HARNESS_SERVICE_HOME").filter(|v| !v.is_empty());
    if let Some(path) = &service_home {
        anyhow::ensure!(
            std::path::Path::new(path).is_absolute(),
            "AREAL_HARNESS_SERVICE_HOME must be absolute"
        );
        return Ok((path.into(), "AREAL_HARNESS_SERVICE_HOME"));
    }
    if let Some(path) = std::env::var_os("AREAL_HARNESS_HOME").filter(|v| !v.is_empty()) {
        return Ok((path.into(), "AREAL_HARNESS_HOME"));
    }
    Ok((
        std::env::home_dir()
            .ok_or_else(|| anyhow::anyhow!("home unavailable"))?
            .join(".areal"),
        "default",
    ))
}

pub fn home() -> anyhow::Result<std::path::PathBuf> {
    storage::canonical_pending(&raw_home()?)
}

/// 发行包将隔离执行组件放在 libexec；源码构建仍使用同目录的 Cargo 产物。
pub fn runtime_bin_dir(bin_dir: &std::path::Path) -> std::path::PathBuf {
    let internal = bin_dir.join("../libexec/areal");
    if internal.is_dir() {
        internal
    } else {
        bin_dir.to_owned()
    }
}

/// 新 formula 将完整包放在 keg/libexec，早期版本直接安装在 keg 根目录。
pub fn homebrew_keg(bundle: &std::path::Path) -> Option<&std::path::Path> {
    let keg = if bundle.file_name()? == "libexec" {
        bundle.parent()?
    } else {
        bundle
    };
    (keg.parent()?.parent()?.file_name()? == "Cellar").then_some(keg)
}

pub fn cli_entries(prefix: &std::path::Path) -> [std::path::PathBuf; 2] {
    ["bin/areal-harness", "bin/areal"].map(|entry| prefix.join(entry))
}

pub fn cli_version(output: &str) -> Option<&str> {
    output
        .strip_prefix("areal ")
        .or_else(|| output.strip_prefix("areal-harness "))
}
