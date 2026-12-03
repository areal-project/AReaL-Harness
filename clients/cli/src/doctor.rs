//! 离线与在线通用的本机自检与脱敏诊断导出命令（`areal doctor [--export <path>] [--json]`）。
//! 复用 `areal_host::diagnostics::collect_bundle` 同一套白名单结构化脱敏投影，无 Host 运行时也可排查故障。
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use clap::Args;
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Args)]
pub struct Options {
    /// 覆盖 Host 数据目录（默认读取 AREAL_HARNESS_HOME 或 ~/.areal）。
    #[arg(long)]
    home: Option<PathBuf>,
    /// 以 JSON 格式输出完整白名单脱敏诊断包。
    #[arg(long)]
    json: bool,
    /// 将脱敏诊断包原子导出到指定路径（0600，拒绝符号链接）。
    #[arg(long)]
    export: Option<PathBuf>,
}

fn export_bundle(path: &Path, bundle: &Value) -> Result<()> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        ensure!(
            meta.file_type().is_file(),
            "export destination must be a regular file"
        );
    }
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create parent directory for {}", path.display()))?;
    }
    storage::write(path, bundle)?;
    Ok(())
}

fn format_human_report(bundle: &Value) -> String {
    let mut lines = Vec::new();
    let version = bundle["hostVersion"].as_str().unwrap_or("unknown");
    let os = bundle["os"].as_str().unwrap_or("unknown");
    let arch = bundle["arch"].as_str().unwrap_or("unknown");
    let mode = bundle["mode"].as_str().unwrap_or("offline");
    lines.push(format!(
        "AReaL Doctor ({version} · {os}/{arch} · mode={mode})"
    ));

    let run = &bundle["serviceRun"];
    let crash_count = run["crashCount"].as_u64().unwrap_or(0);
    let crash_loop = run["crashLoopStopped"].as_bool().unwrap_or(false);
    let panics = bundle["panics"].as_array().map(Vec::len).unwrap_or(0);
    let quarantines = bundle["quarantines"]["total"].as_u64().unwrap_or(0);
    lines.push(format!(
        "State: update={} stop={} crashes={} crashLoopStopped={} panics={} quarantined={}",
        bundle["updateState"].as_str().unwrap_or("unknown"),
        bundle["stopState"].as_str().unwrap_or("unknown"),
        crash_count,
        crash_loop,
        panics,
        quarantines
    ));

    if let Some(checks) = bundle["checks"].as_array() {
        lines.push("Checks:".to_owned());
        for check in checks {
            let id = check["id"].as_str().unwrap_or("unknown");
            let status = check["status"].as_str().unwrap_or("unknown");
            let marker = match status {
                "ok" => "[OK]",
                "notConfigured" => "[--]",
                "warn" => "[WARN]",
                _ => "[FAIL]",
            };
            if let Some(code) = check["code"].as_str() {
                lines.push(format!("  {marker} {id}: {code}"));
            } else {
                lines.push(format!("  {marker} {id}"));
            }
        }
    }
    lines.join("\n")
}

pub async fn run(options: Options) -> Result<()> {
    let home = match options.home {
        Some(path) => path,
        None => areal_local_service::raw_home()?,
    };
    let bundle = match areal_host::Client::connect_at(home.clone()).await {
        Ok(client) => client
            .diagnostics_collect()
            .await
            .unwrap_or_else(|_| areal_host::diagnostics::collect_bundle(&home, None)),
        Err(_) => areal_host::diagnostics::collect_bundle(&home, None),
    };
    if let Some(export_path) = &options.export {
        export_bundle(export_path, &bundle)?;
        if !options.json {
            println!("Exported redacted diagnostics to {}", export_path.display());
        }
    }
    if options.json {
        println!("{}", serde_json::to_string_pretty(&bundle)?);
    } else {
        println!("{}", format_human_report(&bundle));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn doctor_offline_bundle_and_export_redact_private_names_and_report_corrupt_state() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        storage::private_dir(&home.join("host/projects")).unwrap();
        storage::private_dir(&home.join("workbench/native")).unwrap();

        std::fs::write(
            home.join("host/projects/confidential-beta-plan.json"),
            b"{broken: confidential-payload-without-keywords}",
        )
        .unwrap();
        std::fs::write(home.join("host/update.json"), b"{corrupt-update}").unwrap();
        storage::write(
            &home.join("workbench/native/library.json"),
            &json!({"settings": {"httpProxyCaCertPath": "/var/tmp/missing-enterprise-ca.pem"}}),
        )
        .unwrap();

        let bundle = areal_host::diagnostics::collect_bundle(&home, None);
        let export_path = root.path().join("out/diag.json");
        export_bundle(&export_path, &bundle).unwrap();

        let exported_text = std::fs::read_to_string(&export_path).unwrap();
        assert!(!exported_text.contains("confidential-beta-plan"));
        assert!(!exported_text.contains("confidential-payload-without-keywords"));
        assert!(!exported_text.contains("missing-enterprise-ca"));

        let human = format_human_report(&bundle);
        assert!(human.contains("mode=offline"));
        assert!(human.contains("update=unknown"));
        assert!(human.contains("caCertMissing"));
        assert!(!human.contains("confidential-beta-plan"));
    }
}
