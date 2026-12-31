//! 使用真正的 CLI、隔离目录和仅提供上一代方法的控制 socket 验证升级边界。
use super::operations;
use areal_local_service::storage;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};
use uuid::Uuid;

fn cli_command(home: &Path) -> Command {
    // 与配置、ACP 测试共用 macOS 启动方式，避免 Rust 直接拉起的新构建在进入 main 前被终止。
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/python3");
        command.args([
            "-I",
            "-c",
            "import subprocess,sys; rc=subprocess.call(sys.argv[1:]); sys.exit(rc if rc >= 0 else 128-rc)",
            env!("CARGO_BIN_EXE_areal"),
        ]);
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(env!("CARGO_BIN_EXE_areal"));
    command
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .env("AREAL_HARNESS_HOME", home)
        .env("AREAL_HARNESS_SERVICE_HOME", home)
        .env("AREAL_GUI_USER_DATA", home.join("profile"))
        .env("AREAL_CORE_HOME", home.join("core"));
    command
}

fn host_command(home: &Path) -> Command {
    let mut command = cli_command(home);
    command.arg("host");
    command
}

fn run(home: &Path, args: &[&str]) -> Value {
    let output = host_command(home)
        .args(args)
        .arg("--json")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn detached_ensure_status_install_and_original_exit_proof() {
    let root = tempfile::tempdir().unwrap();
    let home = &root.path().canonicalize().unwrap().join("home");
    assert_eq!(run(home, &["status"])["state"], "absent");
    assert!(!home.exists());
    let first = run(home, &["ensure-running"]);
    assert_eq!(first["outcome"], "attached", "{first}");
    let again = run(home, &["ensure-running", "--attach-only"]);
    let state = run(home, &["status"]);
    let check = run(
        home,
        &["settle", "--intent", "prepare-install", "--check-only"],
    );
    let id = Uuid::new_v4().to_string();
    let args = ["settle", "--intent", "prepare-install", "--request-id", &id];
    let stopped = run(home, &args);
    assert_eq!(again["target"], first["target"]);
    assert_eq!(state["hostId"], first["hostId"]);
    assert_eq!(state["generation"], first["generation"]);
    assert_eq!(state["activity"]["complete"], true);
    assert_eq!(check["readiness"], "ready", "{check}");
    assert_eq!(stopped["stopped"], true, "{stopped}");
    assert_eq!(stopped["receipt"]["strategy"], "ifIdle");
    assert_eq!(run(home, &args)["receipt"], stopped["receipt"]);
    let original = run(home, &["status"]);
    assert_eq!(original["requestId"], id, "{original}");
    assert_eq!(original["generation"], first["generation"]);
    let archived = run(home, &["status", "--request-id", &id]);
    assert_eq!(archived["stopped"], true, "{archived}");
    assert_eq!(archived["targetGeneration"], first["generation"]);
    assert_eq!(
        run(
            home,
            &[
                "settle",
                "--intent",
                "stop-host",
                "--strategy",
                "cancel",
                "--request-id",
                &id
            ]
        )["code"],
        "LIFECYCLE_REQUEST_CONFLICT"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn previous_host_negotiates_v1_and_timeout_is_never_replayed() {
    detached_host_handshake("0.1.32", "guiImport").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn current_host_attaches_with_native_desktop() {
    detached_host_handshake("0.1.36", "nativeDesktopV2").await;
}

async fn detached_host_handshake(version: &'static str, source_capability: &'static str) {
    let root = tempfile::tempdir().unwrap();
    let home = &root.path().canonicalize().unwrap().join("home");
    let dir = home.join("host");
    storage::private_dir(&dir).unwrap();
    let lock = storage::open_private(&home.join("host.lock"), true).unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    let socket = storage::control_socket(&dir).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
    let host = Uuid::new_v4();
    let generation = Uuid::new_v4();
    let identity = json!({"hostId":host,"generation":generation,"version":1,"pid":std::process::id(),
        "executableVersion":version,"socketPath":socket,"authFile":dir.join("auth.json")});
    let inode = |file: &fs::File| {
        let m = file.metadata().unwrap();
        [m.dev(), m.ino()]
    };
    #[cfg(target_os = "macos")]
    let boot = String::from_utf8(
        Command::new("/usr/sbin/sysctl")
            .args(["-n", "kern.bootsessionuuid"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    #[cfg(not(target_os = "macos"))]
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    storage::write(
        &dir.join("auth-binding.json"),
        &json!({
            "identity":identity,"bootUUID":Uuid::parse_str(boot.trim()).unwrap(),
            "uid":lock.metadata().unwrap().uid(),"lock":inode(&lock),
            "executable":inode(&fs::File::open(std::env::current_exe().unwrap()).unwrap()),
            "tokenDigest":storage::digest(b"fixture")
        }),
    )
    .unwrap();
    storage::write(&dir.join("identity.json"), &host).unwrap();
    storage::write(&dir.join("auth.json"), &"fixture").unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let path = dir.join("lifecycle.json");
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut stream = BufReader::new(stream);
            loop {
                let mut line = String::new();
                if stream.read_line(&mut line).await.unwrap() == 0 {
                    break;
                }
                let req: Value = serde_json::from_str(&line).unwrap();
                let method = req["method"].as_str().unwrap();
                let params = &req["params"];
                let result = match method {
                    "hello" => {
                        assert_eq!(params["authToken"], "fixture");
                        json!({"hostId":host,"generation":generation,"version":1,"protocolMajor":1,
                            "pid":std::process::id(),"executableVersion":version,
                            "capabilities":["runtimeMetadataV1","idleReleaseV1","stopOperations","updates","activity","stopStateV1",
                                "projects",source_capability,"submissionJournal","credentialVault","remoteGatewayV1","scheduledActivation","scheduledPreparation"]})
                    }
                    "host.stopState" => {
                        json!({"hostId":host,"generation":generation,"state":"attachable"})
                    }
                    "host.updateStatus" => json!({"restartPending":false}),
                    "host.status" => {
                        json!({"hostId":host,"generation":generation,"state":"running"})
                    }
                    "host.activity" => json!({"complete":true,"projects":[],"totalActiveTasks":2}),
                    "host.release" => {
                        json!({"requestId":params["requestId"],"generation":generation,"state":"armed"})
                    }
                    "host.operation" => json!({"operation":null}),
                    "host.stop" => {
                        let saved: Value = storage::read(&path).unwrap();
                        assert_eq!(saved[0]["requestId"], params["requestId"]);
                        assert_eq!(saved[0]["targetHostId"], host.to_string());
                        assert_eq!(saved[0]["targetGeneration"], generation.to_string());
                        assert_eq!(saved[0]["intent"], "stop-host");
                        assert_eq!(saved[0]["strategy"], "ifIdle");
                        assert_eq!(params["strategy"], "ifIdle");
                        observed.lock().unwrap().push(method.to_string());
                        let mut eof = String::new();
                        let _ = stream.read_line(&mut eof).await;
                        break;
                    }
                    _ => panic!("unexpected RPC {method}"),
                };
                observed.lock().unwrap().push(method.to_string());
                let response = json!({"version":1,"id":req["id"],"result":result});
                stream
                    .get_mut()
                    .write_all(format!("{response}\n").as_bytes())
                    .await
                    .unwrap();
            }
        }
    });
    let start = run(home, &["ensure-running"]);
    assert_eq!(start["outcome"], "attached", "{start}");
    assert_eq!(start["target"]["version"], version, "{start}");
    assert_eq!(start["target"]["generation"], generation.to_string());
    if source_capability == "nativeDesktopV2" {
        server.abort();
        return;
    }
    let quit = run(home, &["settle", "--intent", "quit-interface"]);
    assert_eq!(quit["outcome"], "released", "{quit}");
    assert_eq!(quit["stopped"], false);
    let install = run(home, &["settle", "--intent", "prepare-install"]);
    assert_eq!(install["blocker"]["reason"], "activeWork", "{install}");
    let id = Uuid::new_v4().to_string();
    let args = [
        "settle",
        "--intent",
        "stop-host",
        "--request-id",
        &id,
        "--timeout-ms",
        "1000",
    ];
    let lost = run(home, &args);
    assert_eq!(lost["outcome"], "UNKNOWN", "{lost}");
    assert_eq!(lost["code"], "TIMEOUT");
    assert_eq!(run(home, &args)["outcome"], "UNKNOWN");
    assert_eq!(run(home, &["status"])["requestId"], id);
    assert_eq!(run(home, &["ensure-running"])["requestId"], id);
    let seen = calls.lock().unwrap();
    assert_eq!(seen.iter().filter(|s| *s == "host.stop").count(), 1);
    assert_eq!(seen.iter().filter(|s| *s == "host.release").count(), 1);
    assert_eq!(seen.iter().filter(|s| *s == "host.operation").count(), 3);
    server.abort();
}

#[test]
fn install_and_quit_reject_cancel_before_discovery() {
    for intent in ["prepare-install", "quit-interface"] {
        let root = tempfile::tempdir().unwrap();
        let output = host_command(&root.path().join("home"))
            .args([
                "settle",
                "--json",
                "--intent",
                intent,
                "--strategy",
                "cancel",
            ])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains("only stop-host"));
        assert!(!root.path().join("home").exists());
    }
}

#[test]
fn runtime_verification_requires_an_install_probe_before_discovery() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    for (intent, extra, code, message) in [
        ("prepare-install", None, 2, "--check-only"),
        (
            "stop-host",
            Some("--check-only"),
            1,
            "check-only requires prepare-install",
        ),
    ] {
        let output = host_command(&home)
            .args(["settle", "--intent", intent, "--verify-runtime", "--json"])
            .args(extra)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code));
        assert!(String::from_utf8_lossy(&output.stderr).contains(message));
        assert!(!home.exists());
    }
}

fn default_paths(home: &Path) -> Command {
    let mut command = installed(home);
    command.arg("paths");
    command
}

fn read_paths(cmd: &mut Command) -> Value {
    let out = cmd.arg("--json").output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

#[test]
fn host_paths_default_split_and_isolated_homes_are_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let original = read_paths(&mut default_paths(&root));
    for key in ["serviceHome", "configHome"] {
        assert_eq!(
            original[key],
            json!({"path":root.join(".areal"),"source":"default"})
        );
    }
    assert!(original.get("profile").is_none());
    assert_eq!(
        original["core"]["path"],
        json!(
            Path::new(env!("CARGO_BIN_EXE_areal"))
                .canonicalize()
                .unwrap()
        )
    );
    let a = root.join("config");
    let b = root.join("b".repeat(108));
    let split = read_paths(
        default_paths(&root)
            .env("AREAL_HARNESS_HOME", &a)
            .env("AREAL_HARNESS_SERVICE_HOME", &b),
    );
    assert_eq!(
        split["configHome"],
        json!({"path":a,"source":"AREAL_HARNESS_HOME"})
    );
    assert_eq!(
        split["serviceHome"],
        json!({"path":b,"source":"AREAL_HARNESS_SERVICE_HOME"})
    );
    assert_eq!(
        split["socket"]["path"],
        json!(storage::control_socket(&b.join("host")).unwrap())
    );
    let service_only = read_paths(default_paths(&root).env("AREAL_HARNESS_SERVICE_HOME", &b));
    assert_eq!(service_only["configHome"], original["configHome"]);
    let isolated = read_paths(
        host_command(&root)
            .arg("paths")
            .env("AREAL_CORE_BIN", root.join("bin/areal")),
    );
    for (key, name, suffix) in [
        ("profile", "AREAL_GUI_USER_DATA", "profile"),
        ("coreHome", "AREAL_CORE_HOME", "core"),
        ("core", "AREAL_CORE_BIN", "bin/areal"),
        ("runtime", "core", "bin/areal-runtime"),
    ] {
        assert_eq!(
            isolated[key],
            json!({"path":root.join(suffix),"source":name})
        );
    }
    let human = default_paths(&root).output().unwrap();
    assert!(human.status.success());
    assert!(
        String::from_utf8(human.stdout)
            .unwrap()
            .contains("serviceHome\t")
    );
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    let alias = root.join("alias");
    std::os::unix::fs::symlink(&root, &alias).unwrap();
    let canonical =
        read_paths(default_paths(&root).env("AREAL_HARNESS_HOME", alias.join("config")));
    assert_eq!(canonical["serviceHome"]["path"], json!(a));
    assert_eq!(canonical["serviceHome"]["source"], "AREAL_HARNESS_HOME");
    std::os::unix::fs::symlink(&a, root.join("dangling")).unwrap();
    assert!(
        !default_paths(&root)
            .env("AREAL_HARNESS_SERVICE_HOME", root.join("dangling"))
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(!a.exists());
}

fn installed(root: &Path) -> Command {
    let mut command = host_command(root);
    for key in [
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
    ] {
        command.env_remove(key);
    }
    command
}

fn old_catalog(root: &Path) -> std::path::PathBuf {
    root.join(if cfg!(target_os = "macos") {
        "Library/Application Support/AReaL Harness Spaces"
    } else {
        ".local/share/areal-spaces"
    })
}

fn convergence(root: &Path, confirm: bool) -> Value {
    let mut cmd = installed(root);
    cmd.arg("converge-spaces");
    if confirm {
        cmd.arg("--confirm");
    }
    let result = cmd.output().unwrap();
    assert!(result.status.success(), "{result:?}");
    serde_json::from_slice(&result.stdout).unwrap()
}

#[test]
fn default_startup_is_read_only_until_confirmed_and_isolation_bypasses_damaged_pointer() {
    let tmp = tempfile::tempdir_in("/tmp").unwrap();
    let root = tmp.path().canonicalize().unwrap();
    assert_eq!(convergence(&root, false)["status"], "ready");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    let catalog = old_catalog(&root);
    storage::private_dir(&catalog).unwrap();
    let active = catalog.join("active.json");
    for bytes in [
        b"{broken".as_slice(),
        br#"{"spaceId":"old","manifestDigest":"wrong"}"#,
    ] {
        storage::write_bytes(&active, bytes).unwrap();
        assert_eq!(convergence(&root, false)["status"], "repairRequired");
        for args in [
            &["ensure-running", "--json"][..],
            &[
                "settle",
                "--intent",
                "stop-host",
                "--target-version",
                "1.2.3",
                "--target-digest",
                &"a".repeat(64),
            ],
        ] {
            let refused = installed(&root).args(args).output().unwrap();
            assert!(!refused.status.success());
            assert!(String::from_utf8_lossy(&refused.stderr).contains("converge-spaces"));
        }
        assert_eq!(fs::read(&active).unwrap(), bytes);
        assert!(!root.join(".areal").exists());
    }
    for key in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
    ] {
        let out = installed(&root)
            .env(key, root.join("isolated"))
            .arg("converge-spaces")
            .output()
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap()["status"],
            "isolated"
        );
    }
    let split = read_paths(
        default_paths(&root)
            .env("AREAL_HARNESS_HOME", root.join("a"))
            .env("AREAL_HARNESS_SERVICE_HOME", root.join("b")),
    );
    assert_eq!(split["configHome"]["path"], json!(root.join("a")));
    assert_eq!(split["serviceHome"]["path"], json!(root.join("b")));
    assert!(split.get("activeSpace").is_none());
    assert!(!root.join(".areal").exists());
}

#[test]
fn convergence_stops_original_generation_seals_all_homes_and_verifies_both_roots() {
    let tmp = tempfile::tempdir_in("/tmp").unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let default = root.join(".areal");
    let old = default.join("spaces/0123456789abcdef");
    let other = default.join("spaces/0123456789abcdee");
    let catalog = old_catalog(&root);
    for dir in [
        &old,
        &other,
        &catalog.join("previous/profile"),
        &catalog.join("previous/workspace"),
    ] {
        storage::private_dir(dir).unwrap();
    }
    let active = catalog.join("active.json");
    storage::write_bytes(&active, b"{corrupt").unwrap();
    storage::write_bytes(
        &catalog.join("previous/profile/settings"),
        b"fixture-sensitive-setting",
    )
    .unwrap();
    storage::write_bytes(&catalog.join("previous/workspace/work"), b"history").unwrap();
    storage::write_bytes(&other.join("tasks"), b"paused UNKNOWN").unwrap();
    storage::write_bytes(&default.join("project"), b"unchanged").unwrap();
    let first = run(&old, &["ensure-running"]);
    assert_eq!(first["outcome"], "attached");
    assert_eq!(convergence(&root, false)["status"], "repairRequired");
    let report = convergence(&root, true);
    assert_eq!(report["status"], "ready");
    assert!(!report.to_string().contains("fixture-sensitive-setting"));
    assert!(!active.exists());
    assert!(!old.join("host/auth-binding.json").exists());
    assert!(!old.join("host/stop.json").exists());
    // 封存完成后锁文件已只读，不能用要求可写锁的在线清单读取入口。
    let inv: Value = storage::read(&old.join("host/inventory-manifest.json")).unwrap();
    let stop = areal_host::operation_offline(&old, inv["completed_stop"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(stop["generation"], first["generation"]);
    assert_eq!(stop["hostId"], first["hostId"]);
    assert!(areal_host::completed_stop(&stop));
    let backup = Path::new(report["backup"].as_str().unwrap());
    storage::check_private_dir(backup).unwrap();
    let bytes = fs::read(backup.join("manifest.json")).unwrap();
    assert_eq!(report["sha256"], storage::digest(&bytes));
    let manifest: Value = serde_json::from_slice(&bytes).unwrap();
    let mut found = Vec::new();
    for entry in manifest["entries"].as_array().unwrap() {
        if let Some(blob) = entry["blob"].as_str() {
            let file = backup.join(blob);
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
            let bytes = fs::read(file).unwrap();
            assert_eq!(entry["sha256"], storage::digest(&bytes));
            if [
                b"{corrupt".as_slice(),
                b"fixture-sensitive-setting",
                b"history",
                b"paused UNKNOWN",
            ]
            .contains(&bytes.as_slice())
            {
                found.push(bytes);
            }
        }
    }
    assert_eq!(found.len(), 4);
    assert_eq!(convergence(&root, true), json!({"status":"ready"}));
    assert_eq!(fs::read(default.join("project")).unwrap(), b"unchanged");
    assert!(!default.join("tasks").exists());
    for home in [&old, &other] {
        assert!(storage::open_private(&home.join("host.lock"), false).is_err());
    }
    let started = installed(&root)
        .args(["ensure-running", "--json"])
        .output()
        .unwrap();
    let next: Value = serde_json::from_slice(&started.stdout).unwrap();
    let stopped = run(&default, &["settle", "--intent", "stop-host"]);
    assert_eq!(stopped["stopped"], true);
    assert_eq!(next["outcome"], "attached");
    assert_ne!(next["hostId"], first["hostId"]);
    assert!(!old.join("host/auth-binding.json").exists());
    let denied = host_command(&old)
        .args(["ensure-running", "--json", "--timeout-ms", "1000"])
        .output()
        .unwrap();
    assert!(
        !denied.status.success()
            || serde_json::from_slice::<Value>(&denied.stdout).unwrap()["outcome"] != "attached"
    );
    assert!(!old.join("host/auth-binding.json").exists());
    storage::private_dir(&default.join("spaces/new")).unwrap();
    assert_eq!(convergence(&root, false)["status"], "repairRequired");
    // 只为回收本次临时夹具恢复写权限。
    for path in [old.join("host"), other] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
}

#[test]
fn managed_default_and_aliases_cannot_bypass_pending_cutover() {
    let tmp = tempfile::tempdir_in("/tmp").unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let default = root.join(".areal");
    let alias = root.join("alias");
    let catalog = old_catalog(&root);
    storage::private_dir(&catalog).unwrap();
    storage::private_dir(&default).unwrap();
    std::os::unix::fs::symlink(&default, &alias).unwrap();
    // 回归时也不能让托管 Host 常驻。拒绝必须来自切换检查，不能把锁忙当成通过。
    let lock = storage::open_private(&default.join("host.lock"), true).unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    let active = catalog.join("active.json");
    for bytes in [b"{broken".as_slice(), br#"{"spaceId":"old"}"#] {
        storage::write_bytes(&active, bytes).unwrap();
        for target in [&default, &alias] {
            let output = installed(&root)
                .env("AREAL_HARNESS_HOME", &default)
                .env("AREAL_HARNESS_SERVICE_HOME", target)
                .args(["run", "--managed"])
                .output()
                .unwrap();
            assert!(!output.status.success(), "{output:?}");
            assert!(String::from_utf8_lossy(&output.stderr).contains("converge-spaces"));
        }
        assert_eq!(fs::read(&active).unwrap(), bytes);
        assert_eq!(fs::read_dir(&default).unwrap().count(), 1);
    }
}

#[test]
fn stage_update_and_empty_overrides_cannot_bypass_pending_cutover() {
    let tmp = tempfile::tempdir_in("/tmp").unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let default = root.join(".areal");
    let catalog = old_catalog(&root);
    storage::private_dir(&catalog).unwrap();
    storage::private_dir(&default).unwrap();
    storage::write_bytes(&catalog.join("active.json"), b"{broken").unwrap();
    let mut gui = installed(&root);
    gui.env("AREAL_GUI_USER_DATA", root.join("profile"))
        .env("AREAL_CORE_HOME", root.join("core"));
    let mut empty = installed(&root);
    for key in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_CORE_USER_HOME",
        "AREAL_CORE_HOME",
        "AREAL_GUI_USER_DATA",
    ] {
        empty.env(key, "");
    }
    for mut command in [installed(&root), gui, empty] {
        let output = command.arg("stage-update").output().unwrap();
        assert!(!output.status.success());
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("converge-spaces"),
            "{output:?}"
        );
    }
    assert_eq!(fs::read_dir(&default).unwrap().count(), 0);
    let isolated = root.join("isolated");
    let started = installed(&root)
        .env("AREAL_HARNESS_HOME", root.join("config"))
        .env("AREAL_HARNESS_SERVICE_HOME", &isolated)
        .args(["ensure-running", "--json"])
        .output()
        .unwrap();
    assert!(started.status.success(), "{started:?}");
    let stopped = run(&isolated, &["settle", "--intent", "stop-host"]);
    assert_eq!(stopped["stopped"], true);
    assert_eq!(
        serde_json::from_slice::<Value>(&started.stdout).unwrap()["outcome"],
        "attached"
    );
    assert_eq!(fs::read_dir(&default).unwrap().count(), 0);
}

#[test]
fn convergence_recovers_dead_default_host_blocked_by_superseded_dispatch() -> anyhow::Result<()> {
    use fs2::FileExt;
    let tmp = tempfile::tempdir_in("/tmp")?;
    let root = tmp.path().canonicalize()?;
    let home = root.join(".areal");
    let host = home.join("host");
    // 用真实 Host 初始化登记、调度库和锁，再还原旧版拒绝停机后异常退出的磁盘状态。
    let first = run(&home, &["ensure-running"]);
    let host_id = &first["hostId"];
    let clean = run(
        &home,
        &[
            "settle",
            "--intent",
            "stop-host",
            "--request-id",
            &Uuid::new_v4().to_string(),
        ],
    );
    assert_eq!(clean["stopped"], true);
    // 复原清单引入之前的旧版安装，不能把随后写入的旧注册混入当前代的已提交清单。
    storage::open_private(&host.join("lifecycle.lock"), true)?;
    fs::remove_file(host.join("inventory-manifest.json"))?;
    fs::remove_file(home.join("inventory-head.json"))?;
    storage::open_private(&home.join("host.lock"), false)?.set_len(0)?;
    let old = home.join("spaces/legacy");
    let catalog = old_catalog(&root);
    let data = home.join("state");
    let workspace = root.join("workspace");
    let instance = &storage::digest(data.as_os_str().as_encoded_bytes())[..24];
    let registry = storage::registry(&home, instance)?;
    for dir in [&old, &catalog, &data, &workspace, &registry] {
        storage::private_dir(dir)?;
    }
    storage::write(&catalog.join("active.json"), &json!({"spaceId":"legacy"}))?;
    for path in [
        data.join("owner.lock"),
        data.join("service.lock"),
        registry.join("start.lock"),
    ] {
        storage::open_private(&path, true)?;
    }
    let generation = Uuid::new_v4();
    let dispatch = Uuid::new_v4();
    let stop = Uuid::new_v4();
    let previous_host = Uuid::new_v4();
    let project = json!({"projectId":"p","workspace":workspace,"dataDir":data,"source":{"kind":"cli"},"defaultBinding":false});
    operations::open(&home)?.execute(
        "INSERT INTO projects(name,payload,modified) VALUES(?,?,0)",
        rusqlite::params![
            format!("{}.json", storage::digest(b"p")),
            serde_json::to_vec(&project)?
        ],
    )?;
    // P0.1b 核对旧版离线归档策略时同步处理此 V1 夹具。
    storage::write(
        &host.join("host.json"),
        &json!({"version":1,"hostId":host_id,"generation":generation,
        "socketPath":storage::control_socket(&host)?,"authFile":host.join("auth.json"),"pid":i32::MAX,"executableVersion":"0.1.36"}),
    )?;
    storage::write(
        &host.join("service-run.json"),
        &json!({"active":true,"managed":false,"pid":i32::MAX,"crashes":[],"crashLoopStopped":false}),
    )?;
    let service: areal_protocol::service::Service = serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":instance,"generation":Uuid::new_v4(),"workspace":workspace,"dataDir":data,
        "owner":{"kind":"host","hostId":host_id,"generation":generation},"configFingerprint":"fixture",
        "endpoint":"","webUrl":"","authFile":registry.join("auth.json"),"logFile":registry.join("log"),
        "hostPid":1,"corePid":1,"state":"stopped"}))?;
    storage::write(&registry.join("service.json"), &service)?;
    let publish = |owner: Uuid, previous: Value| -> anyhow::Result<()> {
        let refusal = json!({"version":1,"requestId":stop,"hostId":host_id,"generation":generation,"strategy":"ifIdle",
            "state":"blocked","hostBlocked":true,"projects":[],"localRelay":{"state":"blocked"},
            "blocker":{"projectId":"p","method":"project.ensure","stage":"dispatchStarted","generation":owner,"blockerRequestId":dispatch}});
        storage::write(&host.join("stop.json"), &refusal)?;
        operations::seed(
            &home,
            &stop.to_string(),
            &json!({"digest":"fixture","receipt":refusal}),
        )?;
        operations::seed(
            &home,
            &dispatch.to_string(),
            &json!({"digest":"fixture","receipt":{"version":1,"requestId":dispatch,
            "method":"project.ensure","projectId":"p","hostId":host_id,"generation":owner,"state":"admissionUnknown"},
            "evidence":{"registration":project,"serviceId":instance,"fingerprint":"requested","stage":"dispatchStarted",
            "owner":{"kind":"host","hostId":host_id,"generation":owner},"previousService":previous}}),
        )
    };
    let blocked = || -> anyhow::Result<()> {
        assert!(
            !installed(&root)
                .args(["converge-spaces", "--confirm"])
                .output()?
                .status
                .success()
        );
        assert!(catalog.join("active.json").exists());
        assert!(!home.join("spaces-retired.json").exists());
        Ok(())
    };
    publish(previous_host, Value::Null)?;
    assert_eq!(convergence(&root, false)["status"], "repairRequired");
    blocked()?;
    storage::write(
        &registry.join("cleanup.json"),
        &storage::CleanupReceipt {
            version: 1,
            identity: service.identity.clone(),
            owner: service.owner.clone(),
            components: Default::default(),
            cleanup_confirmed: true,
        },
    )?;
    publish(generation, Value::Null)?;
    blocked()?;
    publish(previous_host, json!(service))?;
    blocked()?;
    publish(previous_host, Value::Null)?;
    for path in [
        home.join("host.lock"),
        host.join("lifecycle.lock"),
        data.join("owner.lock"),
    ] {
        let lock = storage::open_private(&path, false)?;
        lock.try_lock_exclusive()?;
        blocked()?;
    }
    let mut anchor = json!([{"requestId":Uuid::new_v4(),"home":home,"targetHostId":host_id,
        "targetGeneration":generation,"pid":i32::MAX,"processInstance":format!("{}@fixture",i32::MAX),
        "intent":"stop-host","strategy":"ifIdle"}]);
    storage::write(&host.join("lifecycle.json"), &anchor)?;
    blocked()?;
    anchor[0]["requestId"] = json!(stop);
    storage::write(&host.join("lifecycle.json"), &anchor)?;
    let extra = Uuid::new_v4();
    let mut current: Value = operations::read(&home, &dispatch.to_string())?;
    current["receipt"]["generation"] = json!(generation);
    current["evidence"]["owner"]["generation"] = json!(generation);
    current["receipt"]["requestId"] = json!(extra);
    operations::seed(&home, &extra.to_string(), &current)?;
    blocked()?;
    assert_eq!(
        operations::open(&home)?.execute(
            "DELETE FROM host_journal WHERE kind='operations' AND command_id=?",
            [extra.to_string()],
        )?,
        1
    );
    let original = operations::bytes(&home, &dispatch.to_string())?.unwrap();
    let refusal = operations::bytes(&home, &stop.to_string())?.unwrap();
    let report = convergence(&root, true);
    assert_eq!(report["status"], "ready");
    let manifest: Value =
        storage::read(&Path::new(report["backup"].as_str().unwrap()).join("manifest.json"))?;
    assert_eq!(manifest["abandonedHosts"][0]["requestId"], json!(stop));
    assert_eq!(
        manifest["abandonedHosts"][0]["dispatches"][0]["requestId"],
        json!(dispatch)
    );
    assert_eq!(
        operations::bytes(&home, &dispatch.to_string())?.unwrap(),
        original
    );
    assert_eq!(
        operations::bytes(&home, &stop.to_string())?.unwrap(),
        refusal
    );
    assert_eq!(convergence(&root, true), json!({"status":"ready"}));
    let next = installed(&root)
        .args(["ensure-running", "--json"])
        .output()?;
    assert!(next.status.success(), "{next:?}");
    let next: Value = serde_json::from_slice(&next.stdout)?;
    let stopped = run(
        &home,
        &[
            "settle",
            "--intent",
            "stop-host",
            "--request-id",
            &Uuid::new_v4().to_string(),
        ],
    );
    assert_eq!(next["hostId"], *host_id);
    assert_ne!(next["generation"], json!(generation));
    assert_eq!(stopped["stopped"], true, "{stopped}");
    fs::set_permissions(old, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[test]
fn offline_cutover_requires_confirmation_and_never_starts_host() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap().join("home");
    let core = home.join("core");
    storage::private_dir(&core).unwrap();
    storage::write(&core.join("library.json"), &json!({"setting":true})).unwrap();
    let listed = run(&home, &["cutover-workbench", "--list"]);
    assert!(
        listed["sources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["root"] == json!(core))
    );
    assert!(!home.join("host.lock").exists());
    let path = core.to_str().unwrap();
    for args in [
        vec!["--source", path],
        vec!["--confirm"],
        vec!["--source", "unknown", "--confirm"],
    ] {
        assert!(
            !host_command(&home)
                .arg("cutover-workbench")
                .args(args)
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    assert!(!home.join("host/cutover-plan-v2.json").exists());
    let result = run(&home, &["cutover-workbench", "--source", path, "--confirm"]);
    assert_eq!(result["phase"], "committed");
    assert!(!home.join("host/auth-binding.json").exists());
    assert!(core.join("library.json").exists());
}

#[test]
fn native_cutover_isolates_home_and_canonicalizes_profile() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().canonicalize().unwrap();
    let link = root.join("tmp");
    std::os::unix::fs::symlink(&root, &link).unwrap();
    let profile = root.join("selected");
    let fake = root.join("user");
    for dir in [
        profile.clone(),
        fake.join("Library/Application Support/AReaL Harness GUI"),
    ] {
        let core = dir.join("areal-core");
        storage::private_dir(&core).unwrap();
        storage::write(&core.join("library.json"), &json!({"settings":{}})).unwrap();
    }
    let home = link.join("isolated");
    storage::private_dir(&root.join("isolated")).unwrap();
    let invoke = |args: &[&str]| {
        let output = host_command(&home)
            .env("HOME", &fake)
            .env_remove("AREAL_CORE_HOME")
            .env_remove("AREAL_GUI_USER_DATA")
            .arg("cutover-workbench")
            .args(args)
            .arg("--json")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    assert_eq!(invoke(&["--list"])["sources"], json!([]));
    let result = invoke(&[
        "--source",
        link.join("selected").to_str().unwrap(),
        "--confirm",
    ]);
    assert_eq!(result["phase"], "committed");
    assert_eq!(result["projects"], 0);
    assert!(root.join("isolated/host/host.db").is_file());
    assert!(!home.join("workbench/native/library.json").exists());
    assert_eq!(
        storage::read::<Value>(&profile.join("areal-core/library.json")).unwrap(),
        json!({"settings":{}})
    );
    assert!(!fake.join(".areal/host/host.db").exists());
}
