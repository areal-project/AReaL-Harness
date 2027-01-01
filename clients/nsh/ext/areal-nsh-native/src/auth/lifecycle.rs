//! 通过同包 CLI 调用 areal_host::lifecycle::execute。开发宿主只附着，普通退出只解绑。
use super::*;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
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

pub(super) fn identify_owner(ep: &mut Value, hello: &Value, managed: Option<bool>) {
    if !hello["appRunId"].is_null() {
        ep["ownerKind"] = json!("external_desktop_owner");
        return;
    }
    // Reuse the authenticated CLI status used for ownership. Never forward the
    // project inventory to the native ticket or infer idle from missing fields.
    let managed = managed.or_else(|| {
        let status = lifecycle(&["status", "--timeout-ms", "4000"]).ok()?;
        let target = &status["target"];
        if ["hostId", "generation", "pid"]
            .iter()
            .any(|key| target[*key] != hello[*key])
        {
            return None;
        }
        ep["idleForUpgrade"] = json!(idle_for_upgrade(&status, hello));
        target["managed"].as_bool()
    });
    ep["ownerKind"] = json!(managed.map(|managed| if managed {
        "managed_service"
    } else {
        "standalone_or_nsh_owned"
    }));
}

fn idle_for_upgrade(status: &Value, hello: &Value) -> bool {
    let activity = &status["activity"];
    status["live"] == true
        && status["observationGeneration"] == hello["generation"]
        && status["livePhase"] == "idle"
        && status["shutdownBlocked"] != true
        && status["blocksLifecycle"] == false
        && status["admission"]["attachable"] == true
        && status["target"]["appRunId"].is_null()
        && activity["complete"] == true
        && activity["totalActiveTasks"] == 0
        && activity["projects"].as_array().is_some_and(|projects| {
            projects.iter().all(|p| {
                p["state"] == "observed"
                    && p["idleAllowed"] == true
                    && [
                        "activeTasks",
                        "activeTurns",
                        "activeGoals",
                        "pendingQueueItems",
                    ]
                    .iter()
                    .all(|key| p[*key] == 0)
            })
        })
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

fn ensure(automatic_upgrade: bool) -> Result<Value> {
    let result = if automatic_upgrade {
        lifecycle(&["ensure-running", "--timeout-ms", "15000"])?
    } else {
        lifecycle(&["ensure-running"])?
    };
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

// 诊断信息使用签名包清单，实际换代仍在 restart 中对可执行文件计算摘要。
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
        Err(_) => ensure(false)?,
    };
    // Only bootstrap may initiate an automatic switch. Ticket refreshes must not
    // loop after a refusal, or stop an attached Host when a turn later completes.
    let first = !*attached;
    set_restart(&mut ep, || {
        if first {
            bundled_digest().ok()
        } else {
            packaged_digest().or_else(|| bundled_digest().ok())
        }
    });
    if first && should_upgrade(&ep) {
        let request = uuid::Uuid::new_v4().to_string();
        let digest = field(&ep, "packagedDigest")?.to_owned();
        ep = match replace_idle(&ep, &request, &digest, true) {
            Ok(Replacement::Attached(next)) => next,
            // A concurrent turn can win the atomic if-idle admission. Reprobe
            // once, never replay an unconfirmed stop or launch a second Host.
            Ok(Replacement::Refused(_)) | Err(_) => control()?,
        };
        set_restart(&mut ep, || Some(digest));
    }
    *attached = true;
    Ok(ep)
}

fn should_upgrade(ep: &Value) -> bool {
    ep["restartAvailable"] == true
        && ep["digestMismatch"] == true
        && ep["idleForUpgrade"] == true
        && ep["shutdownBlocked"] != true
}

fn set_restart(ep: &mut Value, digest: impl FnOnce() -> Option<String>) {
    ep["restartAvailable"] = json!(false);
    ep["digestMismatch"] = json!(false);
    if ep["ownerKind"] == "standalone_or_nsh_owned"
        && supports_stop(&ep["localCapabilities"])
        && let Some(digest) = digest()
    {
        ep["restartAvailable"] = json!(true);
        ep["digestMismatch"] = json!(
            ep["executableDigest"]
                .as_str()
                .is_some_and(|live| !live.is_empty() && live != digest)
        );
        ep["packagedDigest"] = json!(digest);
    }
}

// 原生桥只传白名单字段，保留原停止与阻塞操作各自的身份。
fn refusal_kind(receipt: &Value) -> String {
    stop_diagnostic(receipt).unwrap_or_else(|| {
        // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
        json!({"category":"legacyUnknown","stopId":receipt["requestId"]}).to_string()
    })
}

fn stop_diagnostic(receipt: &Value) -> Option<String> {
    areal_protocol::local::StopDiagnostic::parse(receipt)
        .map(|detail| detail.into_value().to_string())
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
    if !hello_matches(&original, host, generation) {
        return Err("Host changed".into());
    }
    match replace_idle(&original, request, &bundled_digest()?, false)? {
        Replacement::Attached(_) => Ok("completed".into()),
        Replacement::Refused(detail) => Ok(detail),
    }
}

enum Replacement {
    Attached(Value),
    Refused(String),
}

// The caller holds ATTACHED. The CLI fences the exact generation and checks
// for active work again under the Host admission lock before stopping it.
fn replace_idle(
    original: &Value,
    request: &str,
    digest: &str,
    automatic_upgrade: bool,
) -> Result<Replacement> {
    let host = field(original, "hostId")?;
    let generation = field(original, "generation")?;
    if QUITTING.load(Ordering::Acquire) {
        return Ok(Replacement::Refused("detached".into()));
    }
    let result = lifecycle(&[
        "settle",
        "--timeout-ms",
        if automatic_upgrade { "10000" } else { "20000" },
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
            return Ok(Replacement::Refused(detail));
        }
        if result["outcome"] == "blocked" {
            return Ok(Replacement::Refused(refusal_kind(&result["receipt"])));
        }
        return Err("Unconfirmed stop".into());
    }
    if QUITTING.load(Ordering::Acquire) {
        return Ok(Replacement::Refused("detached".into()));
    }
    let ep = ensure(automatic_upgrade)?;
    if ep["hostId"] != host
        || ep["generation"] == generation
        || ep["pid"] == original["pid"]
        || ep["executableDigest"] != digest
        || !supports_stop(&ep["localCapabilities"])
    {
        return Err("Unverified replacement".into());
    }
    Ok(Replacement::Attached(ep))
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

    #[test]
    fn same_version_upgrade_requires_observed_idle_and_a_different_digest() {
        let mut ep = json!({"ownerKind":"standalone_or_nsh_owned", "localCapabilities":["stopOperations"],
            "generation":"g", "executableVersion":"0.1.45", "executableDigest":"host"});
        let status = json!({"live":true,"observationGeneration":"g","livePhase":"idle","blocksLifecycle":false,
            "admission":{"attachable":true},"activity":{"complete":true,"totalActiveTasks":0,"projects":[{
                "state":"observed","idleAllowed":true,"activeTurns":0,"activeTasks":0,"activeGoals":0,"pendingQueueItems":0}]}});
        ep["idleForUpgrade"] = json!(idle_for_upgrade(&status, &ep));
        set_restart(&mut ep, || Some("packaged".into()));
        assert!(should_upgrade(&ep));
        for (path, value) in [
            ("/livePhase", json!("running")),
            ("/blocksLifecycle", json!(true)),
            ("/observationGeneration", json!("previous")),
            ("/admission/attachable", json!(false)),
            ("/activity/complete", json!(false)),
            ("/activity/projects/0/activeTurns", json!(1)),
            ("/activity/projects/0/idleAllowed", json!(false)),
            ("/activity/projects", Value::Null),
        ] {
            let mut busy = status.clone();
            *busy.pointer_mut(path).unwrap() = value;
            let mut attached = ep.clone();
            attached["idleForUpgrade"] = json!(idle_for_upgrade(&busy, &ep));
            assert!(!should_upgrade(&attached), "{path}");
            assert_eq!(attached["restartAvailable"], true);
            assert_eq!(attached["digestMismatch"], true);
        }
        for (key, value) in [
            ("shutdownBlocked", json!(true)),
            ("ownerKind", json!("managed_service")),
            ("ownerKind", json!("external_desktop_owner")),
            ("executableDigest", json!("packaged")),
            ("executableDigest", json!("")),
            ("localCapabilities", json!([])),
        ] {
            let mut blocked = ep.clone();
            blocked[key] = value;
            set_restart(&mut blocked, || Some("packaged".into()));
            assert!(!should_upgrade(&blocked), "{key}");
        }
    }

    fn check_isolation() -> Result<()> {
        let home = PathBuf::from(env::var_os("HOME").ok_or("HOME")?).canonicalize()?;
        if !home.starts_with("/private/tmp") || !uds_blocking::is_private(&home.metadata()?) {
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
        let previous = control().ok();
        let old = endpoint().unwrap();
        if let Some(previous) = previous {
            assert_eq!(old["hostId"], previous["hostId"]);
            assert_eq!(old["executableDigest"], bundled_digest().unwrap());
            assert_eq!(old["digestMismatch"], false);
            assert_eq!(
                old["generation"] != previous["generation"],
                old["executableDigest"] != previous["executableDigest"]
            );
        }
        // 真实 Host 已完成初始化，模拟升级前遗留的目录权限并重新探测同一代。
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let home = PathBuf::from(env::var_os("AREAL_HARNESS_SERVICE_HOME").unwrap());
        let dir = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&home)
            .unwrap();
        dir.set_permissions(fs::Permissions::from_mode(0o755))
            .unwrap();
        assert_eq!(control().unwrap()["generation"], old["generation"]);
        assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o7777, 0o700);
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
