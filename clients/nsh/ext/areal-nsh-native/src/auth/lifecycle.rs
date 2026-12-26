//! 通过同包 CLI 调用 areal_host::lifecycle::execute。开发宿主只附着，普通退出只解绑。
use super::*;
use std::{
    process::{Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

// 附着和换代仍须串行，退出标记不能被 CLI 子进程阻塞。
static ATTACHED: Mutex<bool> = Mutex::new(false);
static QUITTING: AtomicBool = AtomicBool::new(false);

fn cli() -> Result<Command> {
    let exe = env::current_exe()?;
    if !exe.ends_with("Contents/MacOS/AReaLHarnessNSH") {
        return Err("Start Host first".into());
    }
    let resources = exe
        .parent()
        .and_then(Path::parent)
        .ok_or("bundle")?
        .join("Resources");
    let mut cmd = Command::new(resources.join("areal-core/bin/areal"));
    cmd.env_remove("AREAL_NSH_EPHEMERAL")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    Ok(cmd)
}

pub(super) fn owner_kind(hello: &Value, managed: Option<bool>) -> &'static str {
    if !hello["appRunId"].is_null() {
        return "external_desktop_owner";
    }
    // 经 Host 官方 CLI 状态查询归属，不直读 ~/.areal/host/ 私有状态文件。
    let status = || lifecycle(&["status"]).ok()?.get("target")?["managed"].as_bool();
    if managed.or_else(status).unwrap_or(false) {
        "managed_service"
    } else {
        "standalone_or_nsh_owned"
    }
}

fn bundled_digest() -> Result<String> {
    let mut binary = fs::File::open(cli()?.get_program())?;
    let mut digest = Sha256::new();
    std::io::copy(&mut binary, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

pub(super) fn supports_stop(capabilities: &Value) -> bool {
    capabilities
        .as_array()
        .is_some_and(|caps| caps.iter().any(|v| v == "stopOperations"))
}

fn lifecycle(args: &[&str]) -> Result<Value> {
    let out = cli()?.arg("host").args(args).arg("--json").output()?;
    if !out.status.success() {
        return Err("Host lifecycle unavailable".into());
    }
    Ok(serde_json::from_slice(&out.stdout)?)
}

fn ensure() -> Result<Value> {
    let result = lifecycle(&["ensure-running"])?;
    let ep = control_query(None, result["target"]["managed"].as_bool())?;
    if result["outcome"] != "attached"
        || ["hostId", "generation", "pid"]
            .iter()
            .any(|key| ep[*key] != result["target"][*key])
    {
        return Err("Unconfirmed Host identity".into());
    }
    Ok(ep)
}

// 界面升级提示使用签名包清单，实际换代仍在 restart 中对可执行文件计算摘要。
fn packaged_digest() -> Option<String> {
    let path = env::current_exe()
        .ok()?
        .parent()?
        .parent()?
        .join("Resources/build-provenance.json");
    let metadata: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let hash = metadata["sha256"]["areal-core/bin/areal"].as_str()?;
    (hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit())).then(|| hash.into())
}

pub(super) fn endpoint() -> Result<Value> {
    let mut attached = ATTACHED.lock().map_err(|_| "lifecycle")?;
    if QUITTING.load(Ordering::Acquire) {
        return Err("quitting".into());
    }
    let mut ep = match control() {
        Ok(ep) => ep,
        Err(error)
            if *attached
                || !error.downcast_ref::<std::io::Error>().is_some_and(|io| {
                    matches!(
                        io.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    )
                }) =>
        {
            return Err(error);
        }
        Err(_) if QUITTING.load(Ordering::Acquire) => return Err("quitting".into()),
        Err(_) => ensure()?,
    };
    *attached = true;
    ep["restartAvailable"] = json!(false);
    if ep["ownerKind"] == "standalone_or_nsh_owned"
        && supports_stop(&ep["localCapabilities"])
        && let Some(digest) = packaged_digest().or_else(|| bundled_digest().ok())
    {
        ep["restartAvailable"] = json!(true);
        ep["restartRequired"] = json!(ep["executableDigest"] != digest);
    }
    Ok(ep)
}

// 原生桥只传白名单字段，保留原停止与阻塞操作各自的身份。
fn refusal_kind(receipt: &Value) -> String {
    stop_diagnostic(receipt).unwrap_or_else(|| {
        // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
        json!({"category":"legacyUnknown","stopId":receipt["requestId"]}).to_string()
    })
}

fn stop_diagnostic(receipt: &Value) -> Option<String> {
    let d = &receipt["stopDiagnostic"];
    let mut result = json!({"stopId":receipt["requestId"]});
    if matches!(
        d["category"].as_str(),
        Some(
            "activeWork"
                | "unresolvedStartup"
                | "missingCleanupProof"
                | "globalStopPending"
                // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
                | "legacyUnknown"
        )
    ) && ["blockerRequestId", "generation", "method", "phase"]
        .iter()
        .all(|k| field(d, k).is_ok())
    {
        for key in [
            "category",
            "blockerRequestId",
            "projectId",
            "projectLabel",
            "generation",
            "method",
            "phase",
            "missingProofCategory",
        ] {
            if d[key].is_string() {
                result[key] = d[key].clone();
            }
        }
        Some(result.to_string())
    } else {
        None
    }
}

fn restart(request: &str, host: &str, generation: &str) -> Result<String> {
    let _guard = ATTACHED.lock().map_err(|_| "lifecycle")?;
    let original = control()?;
    if QUITTING.load(Ordering::Acquire)
        || original["ownerKind"] != "standalone_or_nsh_owned"
        || !supports_stop(&original["localCapabilities"])
    {
        return Ok("detached".into());
    }
    if original["hostId"] != host || original["generation"] != generation {
        return Err("Host changed".into());
    }
    let result = lifecycle(&[
        "settle",
        "--intent",
        "stop-host",
        "--strategy",
        "if-idle",
        "--request-id",
        request,
        "--expected-host-id",
        host,
        "--expected-generation",
        generation,
    ])?;
    // 共享引擎可能先返回另一个未决请求。绝不将它当作本次停机成功。
    if !stopped(&result, request, host, generation) {
        if let Some(detail) = stop_diagnostic(&result["receipt"]) {
            return Ok(detail);
        }
        if result["outcome"] == "blocked" {
            return Ok(refusal_kind(&result["receipt"]));
        }
        return Err("Unconfirmed stop".into());
    }
    if QUITTING.load(Ordering::Acquire) {
        return Ok("detached".into());
    }
    let ep = ensure()?;
    if ep["hostId"] != host
        || ep["generation"] == generation
        || ep["pid"] == original["pid"]
        || ep["executableDigest"] != bundled_digest()?
        || !supports_stop(&ep["localCapabilities"])
    {
        return Err("Unverified replacement".into());
    }
    Ok("completed".into())
}

fn stopped(result: &Value, request: &str, host: &str, generation: &str) -> bool {
    result["requestId"] == request
        && result["targetHostId"] == host
        && result["targetGeneration"] == generation
        && result["settled"] == true
        && result["stopped"] == true
        && result["outcome"] == "stopped"
}

pub(crate) async fn quit(_request: String) -> bool {
    QUITTING.store(true, Ordering::Release);
    true
}

pub(crate) async fn restart_when_idle(request: String, host: String, generation: String) -> String {
    let (tx, rx) = futures_channel::oneshot::channel();
    thread::spawn(move || {
        let _ =
            tx.send(restart(&request, &host, &generation).unwrap_or_else(|_| "unconfirmed".into()));
    });
    rx.await.unwrap_or_else(|_| "unconfirmed".into())
}

pub(crate) async fn observe(generation: String) -> String {
    let (tx, rx) = futures_channel::oneshot::channel();
    thread::spawn(move || {
        let _ = tx.send(control_query(Some(&generation), None).ok());
    });
    rx.await
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check_isolation() -> Result<()> {
        let home = PathBuf::from(env::var_os("HOME").ok_or("HOME")?).canonicalize()?;
        if !home.starts_with("/private/tmp") || !private(&home.metadata()?) {
            return Err("Private temporary home required".into());
        }
        for name in [
            "AREAL_HARNESS_HOME",
            "AREAL_HARNESS_SERVICE_HOME",
            "AREAL_CORE_HOME",
            "AREAL_GUI_USER_DATA",
        ] {
            let path = PathBuf::from(env::var_os(name).ok_or(name)?);
            if !path.is_absolute() || !path.canonicalize()?.starts_with(&home) {
                return Err("Isolated directories required".into());
            }
        }
        Ok(())
    }
    #[test]
    fn diagnostics_keep_both_ids_and_exclude_raw_messages() {
        for kind in [
            "activeWork",
            "unresolvedStartup",
            "missingCleanupProof",
            "globalStopPending",
            // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
            "legacyUnknown",
        ] {
            let receipt = json!({"requestId":"stop","stopDiagnostic":{"category":kind,"blockerRequestId":"prior","generation":"g","projectId":"p","method":"project.ensure","phase":"dispatchStarted","message":"private"}});
            let result: Value = serde_json::from_str(&refusal_kind(&receipt)).unwrap();
            assert_eq!(result["category"], kind);
            assert_eq!(result["blockerRequestId"], "prior");
            assert_eq!(result["stopId"], "stop");
            assert!(result.get("message").is_none());
        }
        let receipt = json!({"generation":"current","blocker":{"method":"project.ensure","stage":"dispatchStarted","generation":"prior"}});
        assert_eq!(
            serde_json::from_str::<Value>(&refusal_kind(&receipt)).unwrap()["category"],
            // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
            "legacyUnknown"
        );
    }

    #[test]
    fn unknown_and_foreign_results_cannot_launch_a_successor() {
        let result = json!({"requestId":"r", "targetHostId":"h", "targetGeneration":"g", "outcome":"stopped", "settled":true, "stopped":true});
        assert!(stopped(&result, "r", "h", "g"));
        for (key, value) in [
            ("requestId", json!("other")),
            ("targetHostId", json!("other")),
            ("targetGeneration", json!("old")),
            ("settled", json!(false)),
            ("outcome", json!("UNKNOWN")),
            ("stopped", json!(false)),
        ] {
            let mut foreign = result.clone();
            foreign[key] = value;
            assert!(!stopped(&foreign, "r", "h", "g"));
        }
    }

    #[test]
    #[ignore = "requires isolated test bundle and same-version CLI"]
    fn desktop_owner_before_and_after_nsh() {
        check_isolation().unwrap();
        let old = endpoint().unwrap();
        let host = field(&old, "hostId").unwrap();
        let generation = field(&old, "generation").unwrap();
        let request = "21f52ac0-3341-4326-ac50-000000000001";
        assert!(restart(request, host, "stale").is_err());
        assert_eq!(control().unwrap()["generation"], generation);
        assert_eq!(restart(request, host, generation).unwrap(), "completed");
        let next = endpoint().unwrap();
        assert_ne!(next["generation"], generation);
        assert_eq!(next["hostId"], host);
        assert!(stopped(
            &lifecycle(&["status", "--request-id", request]).unwrap(),
            request,
            host,
            generation
        ));
        let result = lifecycle(&[
            "settle",
            "--intent",
            "stop-host",
            "--expected-host-id",
            host,
            "--expected-generation",
            field(&next, "generation").unwrap(),
        ])
        .unwrap();
        assert_eq!(result["stopped"], true);
    }
}
