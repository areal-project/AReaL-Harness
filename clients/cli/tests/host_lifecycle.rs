//! 使用真正的 CLI、隔离目录和仅提供上一代方法的控制 socket 验证升级边界。
use areal_local_service::storage;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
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
async fn current_host_attaches_with_source_registration_only() {
    detached_host_handshake("0.1.36", "guiSourceV1").await;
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
    storage::write(&dir.join("host.json"), &identity).unwrap();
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
    if source_capability == "guiSourceV1" {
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
    let mut command = host_command(home);
    for key in [
        "AREAL_GUI_USER_DATA",
        "AREAL_CORE_HOME",
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
    ] {
        command.env_remove(key);
    }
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

#[test]
fn host_paths_validates_active_space_without_redirecting_the_cli() {
    let tmp = tempfile::tempdir_in("/tmp").unwrap();
    let root = tmp.path().canonicalize().unwrap();
    storage::write(
        &root.join(".areal-test-space-root.json"),
        &json!({"version":1,"testOnly":true}),
    )
    .unwrap();
    let id = Uuid::new_v4().to_string();
    let source = root.join("original");
    storage::private_dir(&source).unwrap();
    let space = |args: &[&str]| {
        let output = cli_command(&root)
            .env("AREAL_SPACES_TEST_ROOT", &root)
            .arg("space")
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    };
    let path = source.to_str().unwrap();
    space(&[
        "prepare",
        "--request-id",
        &id,
        "--source-profile",
        path,
        "--source-core-home",
        path,
        "--source-host-home",
        path,
    ]);
    space(&["activate", "--space-id", &id]);
    let active = read_paths(default_paths(&root).env("AREAL_SPACES_TEST_ROOT", &root));
    assert_eq!(active["activeSpace"]["spaceId"], id);
    assert_eq!(
        active["activeSpace"]["paths"]["profile"]["source"],
        "activeSpace"
    );
    assert_eq!(active["serviceHome"]["source"], "default");
    assert!(!root.join(".areal").exists());
    let marker = root.join("spaces/active.json");
    storage::write(&marker, &json!({"spaceId":id,"manifestDigest":"stale"})).unwrap();
    assert!(
        !default_paths(&root)
            .env("AREAL_SPACES_TEST_ROOT", &root)
            .output()
            .unwrap()
            .status
            .success()
    );
    let isolated = read_paths(
        host_command(&root)
            .arg("paths")
            .env("AREAL_SPACES_TEST_ROOT", &root),
    );
    assert!(isolated.get("activeSpace").is_none());
    assert!(!root.join("host").exists());
}
