//! 真实 `areal` 二进制集成契约测试：`areal acp` 严格 JSON-RPC stdout 帧封装与 `areal models --json` 只读快速目录。
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

fn invoke_areal(
    cwd: &Path,
    home: &Path,
    args: &[&str],
    stdin_payload: Option<&str>,
    env: &[(&str, &str)],
) -> Output {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/python3");
        command.args([
            "-c",
            "import subprocess,sys; r=subprocess.run(sys.argv[1:]); sys.exit(r.returncode if r.returncode >= 0 else 128-r.returncode)",
            env!("CARGO_BIN_EXE_areal"),
        ]);
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(env!("CARGO_BIN_EXE_areal"));

    let mut child = command
        .current_dir(cwd)
        .env_clear()
        .env("AREAL_HARNESS_HOME", home)
        .envs(env.iter().copied())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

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
                "clientCapabilities": {"elicitation": {"form": {}}}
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
    // 每一行都必须是严格合法的 JSON-RPC 2.0 帧，不能夹杂任何日志或横幅文本。
    let frames: Vec<Value> = lines
        .iter()
        .map(|line| serde_json::from_str(line).expect("non-JSON line on stdout"))
        .collect();

    assert_eq!(frames[0]["jsonrpc"], "2.0");
    assert_eq!(frames[0]["id"], 1);
    assert_eq!(frames[0]["result"]["protocolVersion"], 1);
    assert_eq!(frames[0]["result"]["agentInfo"]["name"], "areal");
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

    // 未配置凭据时 authenticate 返回 -32000 Authentication required
    assert_eq!(frames[1]["id"], 2);
    assert_eq!(frames[1]["error"]["code"], -32000);
    assert_eq!(
        frames[1]["error"]["data"]["code"],
        "authentication_required"
    );

    // 未知方法返回 -32601
    assert_eq!(frames[2]["id"], 3);
    assert_eq!(frames[2]["error"]["code"], -32601);

    // 隔离运行不污染默认 AREAL_HARNESS_HOME
    assert!(
        !home.exists(),
        "acp handshake must not create home directory"
    );
}

#[test]
fn areal_models_json_is_fast_read_only_and_reflects_config_and_vault_slots() {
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

    // 2. 配置目录 + vault-slots 元数据：正确展示可用性与推理档位，且不回显密钥
    fs::create_dir_all(home.join("host/vault-slots")).unwrap();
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
    fs::write(
        home.join("host/vault-slots/slot.json"),
        serde_json::to_vec(&json!({
            "slot": {
                "kind": "providerCredential",
                "sourceId": "default",
                "reference": "AREAL_CREDENTIAL_VAULT_TEST"
            },
            "revision": 1,
            "entryId": "vault-entry-1",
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
    assert_eq!(
        models[0]["reasoningEfforts"],
        json!(["default", "low", "medium", "high"])
    );
    assert_eq!(models[1]["id"], "fixture:plain-model");
    assert_eq!(models[1]["available"], true);
    assert_eq!(models[1]["reasoningEfforts"], json!([]));

    // 3. 非 JSON 表格输出正常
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
