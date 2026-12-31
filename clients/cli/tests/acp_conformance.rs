//! 真实 `areal` 二进制集成契约测试：`areal acp` 严格 stdout 帧封装、SIGTERM 保持 stdin 打开快速退出与 `areal models --json` 来源隔离。
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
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
            "-B",
            "-c",
            "import signal,subprocess,sys\np=subprocess.Popen(sys.argv[1:])\nsignal.signal(signal.SIGTERM, lambda s,f: p.terminate())\nsignal.signal(signal.SIGINT, lambda s,f: p.send_signal(s))\nrc=p.wait()\nsys.exit(rc if rc >= 0 else 128-rc)",
            env!("CARGO_BIN_EXE_areal"),
        ]);
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(env!("CARGO_BIN_EXE_areal"));

    command
        .current_dir(cwd)
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .env("AREAL_CORE_HOME", home.join("core"))
        .env("AREAL_GUI_USER_DATA", home.join("gui"))
        .env("AREAL_HARNESS_SERVICE_HOME", home)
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
    let alias = root.path().join("alias");
    std::os::unix::fs::symlink(root.path(), &alias).unwrap();
    let data_dir = alias.join("missing/disposable-data");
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
        frames[0]["result"]["authMethods"][0]["env"]["AREAL_HARNESS_SERVICE_HOME"],
        json!(
            root.path()
                .canonicalize()
                .unwrap()
                .join("missing/disposable-data/host-home")
        )
    );
    assert!(!root.path().join("missing").exists());
    assert_eq!(
        frames[0]["result"]["agentInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(
        frames[0]["result"]["agentCapabilities"]["loadSession"],
        true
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

struct Client {
    process: std::process::Child,
    frames: std::sync::mpsc::Receiver<Value>,
}
impl Client {
    fn start(root: &Path, home: &Path, extra: &[&str]) -> Self {
        let mut args = vec!["acp", "--no-session-name"];
        args.extend(extra);
        Self::initialize(spawn_areal(
            root,
            home,
            &args,
            &[("TEST_LOCAL_KEY", "synthetic")],
        ))
    }
    fn initialize(mut process: std::process::Child) -> Self {
        let out = process.stdout.take().unwrap();
        let (tx, frames) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines() {
                if tx
                    .send(serde_json::from_str(&line.unwrap()).unwrap())
                    .is_err()
                {
                    break;
                }
            }
        });
        let mut client = Self { process, frames };
        client.call(1, "initialize", json!({"protocolVersion":1}));
        client
    }
    fn send(&mut self, id: u64, method: &str, params: Value) {
        writeln!(
            self.process.stdin.as_mut().unwrap(),
            "{}",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        )
        .unwrap();
    }
    fn receive(&self, id: u64) -> (Value, Vec<Value>) {
        let mut updates = vec![];
        loop {
            let frame = self
                .frames
                .recv_timeout(Duration::from_secs(35))
                .expect("ACP response");
            if frame["id"] == id {
                return (frame, updates);
            }
            if frame["method"] == "session/update" {
                updates.push(frame["params"]["update"].clone());
            }
        }
    }
    fn call(&mut self, id: u64, method: &str, params: Value) -> (Value, Vec<Value>) {
        self.send(id, method, params);
        let (frame, updates) = self.receive(id);
        assert!(frame.get("result").is_some(), "{method}: {frame}");
        (frame["result"].clone(), updates)
    }
    fn exit(&mut self, signal: Option<i32>) -> String {
        let start = Instant::now();
        if let Some(signal) = signal {
            assert_eq!(unsafe { libc::kill(self.process.id() as _, signal) }, 0);
        } else {
            drop(self.process.stdin.take());
        }
        loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                let mut errors = String::new();
                self.process
                    .stderr
                    .take()
                    .unwrap()
                    .read_to_string(&mut errors)
                    .unwrap();
                assert!(status.success(), "{status} {errors}");
                return errors;
            }
            assert!(start.elapsed() < Duration::from_secs(5), "ACP did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        drop(self.process.stdin.take());
        if self.process.try_wait().unwrap().is_none() {
            unsafe {
                libc::kill(self.process.id() as _, libc::SIGTERM);
            }
            let _ = self.process.wait();
        }
    }
}

struct Fixture {
    root: tempfile::TempDir,
    provider: std::net::TcpListener,
}
impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let provider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        fs::create_dir(root.path().join("workspace")).unwrap();
        let home = root.path().join("home");
        fs::create_dir(&home).unwrap();
        fs::write(
            home.join("config.toml"),
            format!(
                r#"schema_version=1
[model]
catalog_version=1
provider="fixture"
name="echo"
[model.providers.fixture]
name="Fixture"
endpoint="http://{}/v1/chat/completions"
protocol="chat-completions"
api_key_env="TEST_LOCAL_KEY"
models=[{{id="echo",display_name="Echo",capabilities={{tools=true,vision=false,reasoning=false}}}}]
"#,
                provider.local_addr().unwrap()
            ),
        )
        .unwrap();
        Self { root, provider }
    }
    fn connect(&self, extra: &[&str]) -> Client {
        Client::start(self.root.path(), &self.root.path().join("home"), extra)
    }
    fn request(&self) -> std::net::TcpStream {
        self.request_with_body().0
    }
    fn request_with_body(&self) -> (std::net::TcpStream, Value) {
        let mut poll = libc::pollfd {
            fd: std::os::fd::AsRawFd::as_raw_fd(&self.provider),
            events: libc::POLLIN,
            revents: 0,
        };
        assert_eq!(
            unsafe { libc::poll(&mut poll, 1, 10000) },
            1,
            "missing provider request"
        );
        let (mut stream, _) = self.provider.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut size = None;
        loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            if line.trim().is_empty() {
                break;
            }
            if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                size = Some(n.trim().parse::<usize>().unwrap());
            }
        }
        let mut body = vec![0; size.unwrap()];
        reader.read_exact(&mut body).unwrap();
        (stream, serde_json::from_slice(&body).unwrap())
    }
    fn answer(stream: std::net::TcpStream, text: &str) {
        Self::chunk(stream, json!({"role":"assistant","content":text}), "stop");
    }
    fn chunk(mut stream: std::net::TcpStream, delta: Value, finish: &str) {
        let line = json!({"id":"test","object":"chat.completion.chunk","model":"echo","choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {line}\n\ndata: [DONE]\n\n").unwrap();
    }
    fn generation(&self) -> Value {
        let output = invoke_areal(
            self.root.path(),
            &self.root.path().join("home"),
            &["host", "status", "--json"],
            None,
            &[],
        );
        let status: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(status["generation"].is_string(), "{status}");
        status["generation"].clone()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for name in ["home", "private/host-home"] {
            let home = self.root.path().join(name);
            if home.join("host.lock").exists()
                && matches!(
                    areal_local_service::storage::available(&home.join("host.lock")),
                    Ok(false)
                )
            {
                let _ = invoke_areal(
                    self.root.path(),
                    &home,
                    &["host", "stop", "--cancel", "--json"],
                    None,
                    &[],
                );
            }
        }
    }
}

#[test]
fn acp_shared_peer_finishes_during_eof_then_load_replays_and_resume_is_silent() {
    let fixture = Fixture::new();
    let cwd = fixture.root.path().join("workspace");
    let mut a = fixture.connect(&[]);
    let sid = a
        .call(2, "session/new", json!({"cwd":cwd,"mcpServers":[]}))
        .0["sessionId"]
        .clone();
    let generation = fixture.generation();
    let prompt = |text: &str| json!({"sessionId":sid,"prompt":[{"type":"text","text":text}]});
    let open = json!({"sessionId":sid,"cwd":cwd,"mcpServers":[]});
    a.send(3, "session/prompt", prompt("first"));
    Fixture::chunk(
        fixture.request(),
        json!({"role":"assistant","content":"checking plan","tool_calls":[{"index":0,"type":"function","id":"read-plan","function":{"name":"plan_read","arguments":"{}"}}]}),
        "tool_calls",
    );
    Fixture::answer(fixture.request(), "one");
    let (done, live) = a.receive(3);
    assert_eq!(done["result"]["stopReason"], "end_turn");
    let output = live
        .iter()
        .find(|u| u["sessionUpdate"] == "tool_call_update" && u["toolCallId"] == "read-plan")
        .unwrap();
    assert_eq!(output["status"], "completed", "{output}");
    assert!(!output["rawOutput"].is_null());
    let mut b = fixture.connect(&[]);
    let (_, updates) = b.call(2, "session/resume", open.clone());
    assert!(updates.is_empty());
    b.send(3, "session/prompt", prompt("second"));
    let stream = fixture.request();
    a.exit(None);
    Fixture::answer(stream, "two");
    let reply = b.receive(3).0;
    assert_eq!(reply["result"]["stopReason"], "end_turn", "{reply}");
    assert_eq!(fixture.generation(), generation);
    b.exit(Some(libc::SIGTERM));
    let mut c = fixture.connect(&[]);
    let (_, updates) = c.call(2, "session/load", open.clone());
    let history: Vec<_> = updates
        .iter()
        .map(|u| {
            (
                u["sessionUpdate"].as_str().unwrap(),
                u["content"]["text"]
                    .as_str()
                    .or_else(|| u["toolCallId"].as_str())
                    .unwrap(),
            )
        })
        .collect();
    assert_eq!(
        history,
        [
            ("user_message_chunk", "first"),
            ("agent_message_chunk", "checking plan"),
            ("tool_call", "read-plan"),
            ("tool_call_update", "read-plan"),
            ("agent_message_chunk", "one"),
            ("user_message_chunk", "second"),
            ("agent_message_chunk", "two")
        ]
    );
    assert_eq!(updates[3]["rawOutput"], output["rawOutput"]);
    let (_, mut warm) = c.call(6, "session/load", open);
    warm.retain(|u| u["sessionUpdate"] != "available_commands_update");
    assert_eq!(warm, updates);
    let (fork, _) = c.call(
        4,
        "session/fork",
        json!({"cwd":cwd,"sessionId":sid,"mcpServers":[]}),
    );
    let fork_id = &fork["sessionId"];
    assert_ne!(fork_id, &sid);
    let (_, inherited) = c.call(
        5,
        "session/load",
        json!({"cwd":cwd,"sessionId":fork_id,"mcpServers":[]}),
    );
    let inherited: Vec<_> = inherited
        .into_iter()
        .filter(|v| v["sessionUpdate"] != "available_commands_update")
        .collect();
    assert_eq!(inherited, updates);
    c.send(3, "session/prompt", prompt("cancel this turn"));
    let _held = fixture.request();
    c.exit(Some(libc::SIGINT));
    assert_eq!(fixture.generation(), generation);
}

#[test]
fn acp_private_load_replays_and_continues_across_processes_with_symlinked_parent() {
    let fixture = Fixture::new();
    let root = fixture.root.path();
    let alias = root.join("alias");
    std::os::unix::fs::symlink(root, &alias).unwrap();
    let dir = alias.join("private");
    let args = ["--data-dir", dir.to_str().unwrap()];
    let cwd = root.join("workspace");
    let mut first = fixture.connect(&args);
    let sid = first
        .call(2, "session/new", json!({"cwd":cwd,"mcpServers":[]}))
        .0["sessionId"]
        .clone();
    let prompt = |text: &str| json!({"sessionId":sid,"prompt":[{"type":"text","text":text}]});
    let open = json!({"sessionId":sid,"cwd":cwd,"mcpServers":[]});
    let release = |mut client: Client| {
        assert_eq!(client.exit(None), "");
        assert!(!dir.join("acp-host-unresolved.json").exists());
        assert!(areal_local_service::storage::available(&dir.join("host-home/host.lock")).unwrap());
    };
    first.send(3, "session/prompt", prompt("remember violet"));
    Fixture::answer(fixture.request(), "saved violet");
    assert_eq!(first.receive(3).0["result"]["stopReason"], "end_turn");
    release(first);

    let mut loaded = fixture.connect(&args);
    let (_, replay) = loaded.call(2, "session/load", open.clone());
    assert_eq!(replay.len(), 2);
    assert_eq!(replay[0]["sessionUpdate"], "user_message_chunk");
    assert_eq!(replay[0]["content"]["text"], "remember violet");
    assert_eq!(replay[1]["sessionUpdate"], "agent_message_chunk");
    assert_eq!(replay[1]["content"]["text"], "saved violet");
    loaded.send(3, "session/prompt", prompt("which color?"));
    let (stream, body) = fixture.request_with_body();
    let messages = body["messages"].as_array().unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m["role"] == "user" && m["content"].to_string().contains("remember violet"))
    );
    assert!(
        messages
            .iter()
            .any(|m| m["role"] == "assistant" && m["content"].to_string().contains("saved violet"))
    );
    Fixture::answer(stream, "violet");
    assert_eq!(loaded.receive(3).0["result"]["stopReason"], "end_turn");
    release(loaded);

    let mut resumed = fixture.connect(&args);
    let (_, updates) = resumed.call(2, "session/resume", open);
    assert!(updates.is_empty(), "{updates:?}");
    release(resumed);
}

#[test]
fn acp_private_lease_release_and_shared_home_alias_refusal() {
    let fixture = Fixture::new();
    let root = fixture.root.path();
    let dir = root.join("private");
    let params = json!({"cwd":root.join("workspace"),"mcpServers":[]});
    let mut private = fixture.connect(&["--data-dir", dir.to_str().unwrap()]);
    private.call(2, "session/new", params.clone());
    let lock = fs::File::open(dir.join("acp-host.lock")).unwrap();
    assert!(fs2::FileExt::try_lock_exclusive(&lock).is_err());
    private.exit(Some(libc::SIGTERM));
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    assert!(!dir.join("acp-host-unresolved.json").exists());
    assert!(areal_local_service::storage::available(&dir.join("host-home/host.lock")).unwrap());
    let mut shared = fixture.connect(&[]);
    shared.call(2, "session/new", params.clone());
    let generation = fixture.generation();
    let mut alias = Client::start(
        root,
        &root.join("home"),
        &["--data-dir", root.to_str().unwrap()],
    );
    std::os::unix::fs::symlink(root.join("home"), root.join("host-home")).unwrap();
    alias.send(2, "session/new", params);
    let rejected = alias.receive(2).0;
    assert!(
        rejected["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("aliases")),
        "{rejected}"
    );
    alias.exit(None);
    assert_eq!(generation, fixture.generation());
    shared.exit(None);
}

#[test]
fn acp_eof_with_unread_stdout_is_bounded_and_reports_incomplete_delivery() {
    let root = tempfile::tempdir().unwrap();
    let mut child = spawn_areal(root.path(), &root.path().join("home"), &["acp"], &[]);
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}})
    )
    .unwrap();
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    assert!(line.contains("protocolVersion"));
    // 大 ID 原样回显，单个响应超过管道容量。保持读端存活且不消费。
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":"x".repeat(2*1024*1024),"method":"unknown"})
    )
    .unwrap();
    let start = Instant::now();
    drop(input);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            assert!(!status.success());
            break;
        }
        if start.elapsed() >= Duration::from_secs(5) {
            drop(output);
            let _ = child.wait();
            panic!("blocked ACP stdout stalled exit");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut reason = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut reason)
        .unwrap();
    assert!(reason.contains("stdout drain"), "{reason}");
}

#[test]
fn acp_private_startup_survives_open_cancellation() {
    let fixture = Fixture::new();
    let root = fixture.root.path();
    let dir = root.join("private");
    let home = dir.join("host-home");
    let mut acp = fixture.connect(&["--data-dir", dir.to_str().unwrap()]);
    acp.send(2, "session/new", json!({"cwd":root.join("workspace")}));
    // 仅暂停本次新建目录中已持锁、尚未发布描述符的 Host。
    let start = Instant::now();
    let pid = loop {
        if let Ok(run) =
            areal_local_service::storage::read::<Value>(&home.join("host/service-run.json"))
            && run["active"] == true
            && let Some(pid) = run["pid"].as_i64()
        {
            break i32::try_from(pid).unwrap();
        }
        assert!(start.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(1));
    };
    assert!(pid > 1 && !home.join("host/auth.json").exists());
    assert_eq!(unsafe { libc::kill(pid, libc::SIGSTOP) }, 0);
    let start = Instant::now();
    drop(acp.process.stdin.take());
    // 跨过 opens 的两秒取消点，恢复前记录租约状态，避免断言失败留下暂停进程。
    std::thread::sleep(Duration::from_millis(2200));
    let held = areal_local_service::storage::available(&dir.join("acp-host.lock"));
    let pending = fs::read(dir.join("acp-host-unresolved.json"));
    assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0);
    if matches!(held, Ok(true)) {
        // 失败路径也要等到测试夹具可以按目录清理泄漏的 Host。
        while !home.join("host/auth-binding.json").exists()
            && start.elapsed() < Duration::from_secs(15)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    acp.exit(None);
    assert!(!held.unwrap(), "startup lost ACP ownership");
    let pending: Value = serde_json::from_slice(&pending.unwrap()).unwrap();
    assert_eq!(pending["state"], "launchPending");
    assert!(!dir.join("sessions").exists());
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(!dir.join("acp-host-unresolved.json").exists());
    assert!(areal_local_service::storage::available(&home.join("host.lock")).unwrap());
    assert!(areal_local_service::storage::available(&dir.join("acp-host.lock")).unwrap());
    let run: Value =
        areal_local_service::storage::read(&home.join("host/service-run.json")).unwrap();
    assert_eq!(run["active"], false);
    assert!(run["lastCleanExitGeneration"].is_string());
    let stop = areal_host::operation_offline(&home, pending["requestId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(stop["generation"], run["lastCleanExitGeneration"]);
    assert_eq!(stop["state"], "completed");
}

#[test]
fn acp_private_offline_recovery_requires_original_stop_receipt() {
    let fixture = Fixture::new();
    let root = fixture.root.path();
    let dir = root.join("private");
    let marker_path = dir.join("acp-host-unresolved.json");
    let args = ["--data-dir", dir.to_str().unwrap()];
    let params = json!({"cwd":root.join("workspace")});
    let mut first = fixture.connect(&args);
    // 启动前的路径错误有明确结果，修正后同一客户端应能重试。
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("host-home"), b"invalid directory").unwrap();
    first.send(2, "session/new", params.clone());
    assert!(first.receive(2).0["error"].is_object());
    assert!(!marker_path.exists());
    fs::remove_file(dir.join("host-home")).unwrap();
    first.call(3, "session/new", params.clone());
    let mut marker: Value = serde_json::from_slice(&fs::read(&marker_path).unwrap()).unwrap();
    first.exit(None);
    let generation = marker["generation"].clone();
    marker["state"] = json!("releaseUnconfirmed");
    let mut missing = marker.clone();
    missing["requestId"] = json!(uuid::Uuid::new_v4());
    fs::write(&marker_path, missing.to_string()).unwrap();
    let mut refused = fixture.connect(&args);
    refused.send(2, "session/new", params.clone());
    let error = refused.receive(2).0;
    assert_eq!(
        error["error"]["message"],
        "previous ACP Host stop remains unresolved"
    );
    refused.exit(None);
    assert_eq!(
        fs::read_to_string(&marker_path).unwrap(),
        missing.to_string()
    );
    assert!(areal_local_service::storage::available(&dir.join("host-home/host.lock")).unwrap());
    fs::write(&marker_path, marker.to_string()).unwrap();

    // 原停止回执有效，但清单被换成指向相同内容的符号链接，仍须拒绝接管。
    let manifest = dir.join("host-home/host/inventory-manifest.json");
    let original = root.join("original-manifest.json");
    fs::rename(&manifest, &original).unwrap();
    std::os::unix::fs::symlink(&original, &manifest).unwrap();
    let mut untrusted = fixture.connect(&args);
    untrusted.send(2, "session/new", params.clone());
    let rejected = untrusted.receive(2).0;
    assert!(
        rejected["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("inventoryUnverifiable")),
        "{rejected}"
    );
    untrusted.exit(None);
    assert_eq!(
        fs::read_to_string(&marker_path).unwrap(),
        marker.to_string()
    );
    fs::rename(original, manifest).unwrap();

    let mut recovered = Client::initialize(spawn_areal(
        root,
        &root.join("home"),
        &[
            "acp",
            args[0],
            args[1],
            "--config",
            root.join("home/config.toml").to_str().unwrap(),
        ],
        &[("AREAL_HARNESS_HOME", ""), ("TEST_LOCAL_KEY", "synthetic")],
    ));
    recovered.call(2, "session/new", params);
    let next: Value = serde_json::from_slice(&fs::read(&marker_path).unwrap()).unwrap();
    assert_eq!(next["state"], "taskActive");
    assert_ne!(next["generation"], generation);
    recovered.exit(None);
    assert!(!marker_path.exists());
}

#[test]
fn acp_private_recovery_refuses_unowned_successor_and_foreign_registration() {
    let fixture = Fixture::new();
    let root = fixture.root.path();
    let dir = root.join("private");
    let home = dir.join("host-home");
    let path = dir.join("acp-host-unresolved.json");
    areal_local_service::storage::prepare_host_home(&home).unwrap();
    fs::copy(root.join("home/config.toml"), home.join("config.toml")).unwrap();
    let params = json!({"cwd":root.join("workspace")});
    let mut foreign = Client::start(root, &home, &[]);
    foreign.call(2, "session/new", params.clone());
    let generation = || {
        let status = invoke_areal(root, &home, &["host", "status", "--json"], None, &[]);
        serde_json::from_slice::<Value>(&status.stdout).unwrap()["generation"].clone()
    };
    let live = generation();
    assert!(live.is_string());
    for (prior, reason) in [
        (None, "without ACP ownership"),
        (Some(json!(uuid::Uuid::new_v4())), "successor Host"),
        (Some(live.clone()), "foreign registrations"),
    ] {
        if let Some(prior) = prior {
            fs::write(&path,json!({"state":"taskActive","generation":prior,"requestId":uuid::Uuid::new_v4(),"message":""}).to_string()).unwrap();
        }
        let mut acp = fixture.connect(&["--data-dir", dir.to_str().unwrap()]);
        acp.send(2, "session/new", params.clone());
        let error = acp.receive(2).0;
        assert!(
            error["error"]["message"]
                .as_str()
                .is_some_and(|m| m.contains(reason)),
            "{error}"
        );
        acp.exit(None);
        assert_eq!(generation(), live);
    }
    foreign.exit(None);
}

#[tokio::test]
async fn ephemeral_exec_and_tui_share_host_without_registering_or_retaining_state() {
    let fixture = Fixture::new();
    let home = fixture.root.path().join("home");
    let workspace = fixture.root.path().join("workspace");
    let env = &[("TEST_LOCAL_KEY", "synthetic")];
    fs::remove_file(home.join("config.toml")).unwrap();
    let setup = invoke_areal(
        &workspace,
        &home,
        &["--setup"],
        Some(&format!(
            "local\nhttp://{}/v1/chat/completions\necho\nTEST_LOCAL_KEY\n",
            fixture.provider.local_addr().unwrap()
        )),
        env,
    );
    assert!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let host = areal_host::Client::connect_at(home.canonicalize().unwrap())
        .await
        .unwrap();
    let streams = || {
        fs::read_dir(&home)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("stream-"))
            .map(|entry| entry.path())
            .collect::<Vec<_>>()
    };
    let dropped = host
        .ephemeral_stream(|stage| {
            fs::write(stage.join("deployment.json"), b"{}")?;
            anyhow::bail!("client closed during staging")
        })
        .await;
    assert!(dropped.is_err());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !streams().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(streams().is_empty());
    for args in [
        &["exec", "--ephemeral", "--no-session-name", "hello"][..],
        &["-p", "hello", "--ephemeral", "--no-session-name"],
        &["--ephemeral", "--prompt", "hello", "--no-session-name"],
    ] {
        let mut child = spawn_areal(&workspace, &home, args, env);
        drop(child.stdin.take());
        let request = fixture.request();
        let active = streams();
        assert_eq!(active.len(), 1);
        assert!(active[0].join("state/service.lock").exists());
        assert!(!active[0].join("host.lock").exists());
        let status = host.status().await.unwrap();
        assert_eq!(status.generation, host.identity().generation);
        assert!(status.projects.is_empty());
        Fixture::answer(request, "temporary");
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(out.stdout, b"temporary\n");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !streams().is_empty() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(streams().is_empty());
        assert!(host.status().await.unwrap().projects.is_empty());
        assert!(!home.join("cli").exists());
    }
}

#[tokio::test]
async fn exec_and_tui_stream_on_one_host_and_reject_stale_project_generation() {
    let fixture = Fixture::new();
    let home = fixture.root.path().join("home");
    let mut generation = None;
    for args in [
        ["exec", "--no-session-name", "hello"],
        ["--prompt", "hello", "--no-session-name"],
    ] {
        let mut child = spawn_areal(
            &fixture.root.path().join("workspace"),
            &home,
            &args,
            &[("TEST_LOCAL_KEY", "synthetic")],
        );
        drop(child.stdin.take());
        Fixture::answer(fixture.request(), "streamed");
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(out.stdout, b"streamed\n");
        let current = fixture.generation();
        assert_eq!(*generation.get_or_insert(current.clone()), current);
    }
    let host = areal_host::Client::connect_at(home.canonicalize().unwrap())
        .await
        .unwrap();
    let projects = host.status().await.unwrap().projects;
    assert_eq!(projects.len(), 2);
    for project in projects {
        let id = &project.registration.project_id;
        let mut identity = project.service.unwrap().identity;
        let stream = host.project_stream(id, &identity).await.unwrap();
        // The listener is atomically renamed after bind. Its peer address
        // may still contain the staging name, so verify the serving process.
        assert_eq!(
            stream.get_ref().get_ref().peer_cred().unwrap().pid(),
            Some(host.identity().pid as i32)
        );
        drop(stream);
        identity.generation = uuid::Uuid::new_v4().to_string();
        assert!(host.project_stream(id, &identity).await.is_err());
    }
}

#[tokio::test]
async fn explicit_endpoint_disconnect_never_starts_a_local_host() {
    use futures_util::StreamExt;
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let home = fixture.root.path().join("home");
    let auth = home.join("external.json");
    fs::write(
        &auth,
        json!({"principals":[{"token":"fixture"}]}).to_string(),
    )
    .unwrap();
    fs::set_permissions(&auth, fs::Permissions::from_mode(0o600)).unwrap();
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}", socket.local_addr().unwrap());
    for mode in ["exec", "--prompt"] {
        let mut child = spawn_areal(
            &fixture.root.path().join("workspace"),
            &home,
            &[
                mode,
                "hello",
                "--endpoint",
                &endpoint,
                "--auth-file",
                auth.to_str().unwrap(),
            ],
            &[],
        );
        drop(child.stdin.take());
        tokio::time::timeout(Duration::from_secs(10), async {
            let (tcp, _) = socket.accept().await.unwrap();
            let mut peer = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let message = peer.next().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(request["method"], "initialize");
            peer.close(None).await.unwrap();
        })
        .await
        .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success());
        assert!(!String::from_utf8_lossy(&out.stderr).contains("Usage:"));
        assert!(!home.join("host.lock").exists());
        assert!(!home.join("cli").exists());
    }
}
