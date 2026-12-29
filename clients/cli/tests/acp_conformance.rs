//! 真实 `areal` 二进制集成契约测试：`areal acp` 严格 stdout 帧封装、SIGTERM 保持 stdin 打开快速退出与 `areal models --json` 来源隔离。
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

fn spawn_areal(
    cwd: &Path,
    home: &Path,
    args: &[&str],
    env: &[(&str, &str)],
) -> std::process::Child {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/python3");
        command.args([
            "-c",
            "import signal,subprocess,sys\np=subprocess.Popen(sys.argv[1:])\nsignal.signal(signal.SIGTERM, lambda s,f: p.terminate())\nrc=p.wait()\nsys.exit(rc if rc >= 0 else 128-rc)",
            env!("CARGO_BIN_EXE_areal"),
        ]);
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(env!("CARGO_BIN_EXE_areal"));

    command
        .current_dir(cwd)
        .env_clear()
        .env("AREAL_HARNESS_HOME", home)
        .envs(env.iter().copied())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn invoke_areal(
    cwd: &Path,
    home: &Path,
    args: &[&str],
    stdin_payload: Option<&str>,
    env: &[(&str, &str)],
) -> Output {
    let mut child = spawn_areal(cwd, home, args, env);
    if let Some(payload) = stdin_payload {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.as_bytes())
            .unwrap();
    } else {
        drop(child.stdin.take());
    }
    child.wait_with_output().unwrap()
}

#[test]
fn acp_initialize_framing_has_zero_non_json_bytes_on_stdout() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let data_dir = root.path().join("disposable-data");
    let requests = [
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {"_meta":{"terminal-auth":true},"elicitation": {"form": {}}}
            }
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "authenticate",
            "params": {}
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "unknown/method",
            "params": {}
        }),
    ]
    .iter()
    .map(|v| format!("{v}\n"))
    .collect::<String>();

    let output = invoke_areal(
        root.path(),
        &home,
        &[
            "acp",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--no-session-name",
        ],
        Some(&requests),
        &[],
    );
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).expect("stdout must be UTF-8");
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 3, "unexpected stdout lines: {stdout}");
    let frames: Vec<Value> = lines
        .iter()
        .map(|line| serde_json::from_str(line).expect("non-JSON line on stdout"))
        .collect();

    assert_eq!(frames[0]["jsonrpc"], "2.0");
    assert_eq!(frames[0]["id"], 1);
    assert_eq!(frames[0]["result"]["protocolVersion"], 1);
    assert_eq!(frames[0]["result"]["agentInfo"]["name"], "areal");
    assert_eq!(frames[0]["result"]["authMethods"][0]["type"], "terminal");
    assert_eq!(
        frames[0]["result"]["agentInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["loadSession"],
        false
    );
    assert!(frames[0]["result"]["agentCapabilities"]["sessionCapabilities"]["resume"].is_object());
    assert!(frames[0]["result"]["agentCapabilities"]["sessionCapabilities"]["fork"].is_object());
    assert!(frames[0]["result"]["agentCapabilities"]["sessionCapabilities"]["close"].is_object());
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["promptCapabilities"]["image"],
        true
    );
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["promptCapabilities"]["embeddedContext"],
        true
    );
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["mcpCapabilities"]["http"],
        true
    );
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["mcpCapabilities"]["sse"],
        false
    );

    assert_eq!(frames[1]["id"], 2);
    assert_eq!(frames[1]["error"]["code"], -32000);
    assert_eq!(
        frames[1]["error"]["data"]["code"],
        "authentication_required"
    );

    assert_eq!(frames[2]["id"], 3);
    assert_eq!(frames[2]["error"]["code"], -32601);

    assert!(
        !home.exists(),
        "acp handshake must not create home directory"
    );
}

#[test]
fn acp_exits_promptly_on_sigterm_while_parent_holds_stdin_open() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let mut child = spawn_areal(root.path(), &home, &["acp", "--no-session-name"], &[]);
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);

    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}})
    )
    .unwrap();
    stdin.flush().unwrap();

    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let init: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(init["result"]["protocolVersion"], 1);

    // 刻意保持 stdin 写端打开，然后发送 SIGTERM；进程必须在 2 秒内干净退出而不能被阻塞 stdin 卡死。
    let pid = child.id() as libc::pid_t;
    let rc = unsafe { libc::kill(pid, libc::SIGTERM) };
    assert_eq!(rc, 0, "failed to send SIGTERM");

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut exited = None;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().unwrap() {
            exited = Some(status);
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    // 先断言在 stdin 仍保持打开时已退出，最后再 drop(stdin)。
    let status = exited.unwrap_or_else(|| {
        let _ = child.kill();
        let _ = child.wait();
        panic!("areal acp hung on SIGTERM while stdin pipe remained open");
    });
    assert!(status.success(), "expected exit 0 on SIGTERM, got {status}");
    drop(stdin);
}

#[test]
fn terminal_setup_accepts_appended_and_replacement_args_and_saves_only_a_reference() {
    for args in [&["acp", "--setup"][..], &["--setup"][..]] {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let input = "local\nhttps://example.org/v1/chat/completions\nfixture\nTEST_MODEL_KEY\n";
        let env = &[("TEST_MODEL_KEY", "synthetic-model-credential")];
        let output = invoke_areal(root.path(), &home, args, Some(input), env);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stop = invoke_areal(
            root.path(),
            &home,
            &["host", "stop", "--cancel", "--json"],
            None,
            &[],
        );
        assert!(
            stop.status.success(),
            "{}",
            String::from_utf8_lossy(&stop.stderr)
        );
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(config.contains("TEST_MODEL_KEY"));
        assert!(!config.contains("synthetic-model-credential"));
        let result = invoke_areal(root.path(), &home, &["models", "--json"], None, env);
        let models: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(models["defaultModel"], "local:fixture");
        assert_eq!(models["models"][0]["available"], true);
    }
}

#[test]
fn task_credentials_require_an_exclusive_acp_home() {
    let root = tempfile::tempdir().unwrap();
    let result = invoke_areal(
        root.path(),
        root.path(),
        &["acp", "--task-credential-command", "/opt/bin/task"],
        None,
        &[],
    );
    assert_eq!(result.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&result.stderr).contains("--data-dir"));
}

#[test]
fn areal_models_json_is_read_only_and_source_aware() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");

    // 1. 空目录：不创建任何文件且返回合法 JSON
    let empty_out = invoke_areal(root.path(), &home, &["models", "--json"], None, &[]);
    assert!(
        empty_out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&empty_out.stderr)
    );
    assert!(!home.exists(), "areal models must never create home dir");
    let empty_json: Value = serde_json::from_slice(&empty_out.stdout).unwrap();
    assert!(empty_json["defaultModel"].is_null());
    assert_eq!(empty_json["models"], json!([]));

    // 2. 配置目录 + 唯一就绪来源 + vault-slots 元数据
    fs::create_dir_all(home.join("host/vault-slots")).unwrap();
    let request = uuid::Uuid::new_v4().to_string();
    let source = uuid::Uuid::new_v4().to_string();
    let dir = home.join("host/imports").join(&request);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("record.json"),json!({
        "requestId":request,"sourceId":source,"phase":"registered",
        "source":{"profile":"/profile","coreHome":"/core","legacyServiceHome":"/legacy"},
        "manifestDigest":"","bindings":[],"originals":[],"secrets":[],"vaultReceipts":[],"fences":[],"blockers":[]
    }).to_string()).unwrap();
    let config_text = r#"
schema_version = 1
[model]
catalog_version = 1
provider = "fixture"
name = "fast-model"

[model.providers.fixture]
name = "Fixture Provider"
endpoint = "http://127.0.0.1:9/v1/chat/completions"
protocol = "chat-completions"
api_key_env = "AREAL_CREDENTIAL_VAULT_TEST"
models = [
  { id = "fast-model", display_name = "Fast Model", capabilities = { tools = true, vision = true, reasoning = true, reasoning_effort_options = ["low", "medium", "high"] } },
  { id = "plain-model", display_name = "Plain Model", capabilities = { tools = true, vision = false, reasoning = false } }
]
"#;
    fs::write(home.join("config.toml"), config_text).unwrap();
    let slot = format!(
        r#"{{"kind":"providerCredential","sourceId":"{source}","reference":"AREAL_CREDENTIAL_VAULT_TEST"}}"#
    );
    let digest = areal_local_service::storage::digest(slot.as_bytes());
    fs::write(
        home.join(format!("host/vault-slots/{digest}.json")),
        serde_json::to_vec(&json!({
            "slot": {
                "kind": "providerCredential",
                "sourceId": source,
                "reference": "AREAL_CREDENTIAL_VAULT_TEST"
            },
            "revision": 1,
            "entryId": uuid::Uuid::new_v4().to_string(),
            "receipt": null
        }))
        .unwrap(),
    )
    .unwrap();

    let out = invoke_areal(root.path(), &home, &["models", "--json"], None, &[]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(parsed["defaultModel"], "fixture:fast-model");
    let models = parsed["models"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["id"], "fixture:fast-model");
    assert_eq!(models[0]["providerId"], "fixture");
    assert_eq!(models[0]["name"], "Fast Model");
    assert_eq!(models[0]["available"], true);
    assert_eq!(models[0]["credentialBinding"], "vault_bound_unverified");
    assert_eq!(
        models[0]["reasoningEfforts"],
        json!(["default", "low", "medium", "high"])
    );
    assert_eq!(models[1]["id"], "fixture:plain-model");
    assert_eq!(models[1]["available"], true);
    assert_eq!(models[1]["reasoningEfforts"], json!([]));

    // 3. 外部 --config 不能误认共享保险库槽位
    let external_cfg = root.path().join("external-config.toml");
    fs::write(&external_cfg, config_text).unwrap();
    let ext_out = invoke_areal(
        root.path(),
        &home,
        &[
            "models",
            "--json",
            "--config",
            external_cfg.to_str().unwrap(),
        ],
        None,
        &[],
    );
    assert!(ext_out.status.success());
    let ext_parsed: Value = serde_json::from_slice(&ext_out.stdout).unwrap();
    assert_eq!(ext_parsed["models"][0]["available"], false);

    // 4. 非 JSON 表格输出正常
    let table_out = invoke_areal(root.path(), &home, &["models"], None, &[]);
    assert!(table_out.status.success());
    let table = String::from_utf8(table_out.stdout).unwrap();
    assert!(table.contains("fixture:fast-model"));
    assert!(table.contains("Fast Model"));
}

#[test]
fn help_exposes_acp_and_models_subcommands() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    for args in [vec!["acp", "--help"], vec!["models", "--help"]] {
        let out = invoke_areal(root.path(), &home, &args, None, &[]);
        assert!(
            out.status.success(),
            "{args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    assert!(!home.exists());
}

fn local_setup_without_vault(external: bool) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let home = root.join("home");
    let config = if external {
        root.join("external.toml")
    } else {
        home.join("config.toml")
    };
    let args = if external {
        fs::write(&config, "schema_version=1\n").unwrap();
        &["setup", "--config", "external.toml"][..]
    } else {
        &["acp", "--data-dir", "state", "--setup"][..]
    };
    let env = &[("TEST_LOCAL_KEY", "synthetic-env-only")];
    let result = invoke_areal(
        root,
        &home,
        args,
        Some("local\nhttps://example.org/v1/chat/completions\nfixture\nTEST_LOCAL_KEY\n"),
        env,
    );
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let saved = fs::read_to_string(config).unwrap();
    assert!(saved.contains("TEST_LOCAL_KEY") && !saved.contains("synthetic-env-only"));
    assert!(!home.join("host").exists() && !root.join("state").exists());
    if external {
        assert!(!home.exists());
    }
}

#[test]
fn setup_r1_external_config_env_only() {
    local_setup_without_vault(true);
}
#[test]
fn setup_r1_acp_isolated_env_only() {
    local_setup_without_vault(false);
}

#[test]
fn setup_r1_external_vault_refused_before_prompt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let home = root.join("home");
    fs::write(root.join("external.toml"), "schema_version=1\n").unwrap();
    let result = invoke_areal(
        root,
        &home,
        &[
            "setup",
            "--config",
            "external.toml",
            "--save-key-env",
            "TEST_LOCAL_KEY",
            "--provider",
            "fixture",
            "--model",
            "test",
            "--endpoint",
            "https://example.org/v1/chat/completions",
        ],
        None,
        &[],
    );
    let text = String::from_utf8_lossy(&result.stderr);
    assert!(
        !result.status.success()
            && text.contains("shared config.toml")
            && !text.contains("New provider ID"),
        "{text}"
    );
    assert!(!home.exists());
}

#[test]
fn acp_accepts_static_approval_modes_only() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    for mode in ["ask", "allow", "reject", "unknown"] {
        let out = invoke_areal(
            root.path(),
            &home,
            &["acp", &format!("--approval-mode={mode}")],
            None,
            &[],
        );
        assert_eq!(
            out.status.success(),
            mode != "unknown",
            "{mode}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
