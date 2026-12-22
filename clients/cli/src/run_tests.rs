use super::*;
use futures_util::{SinkExt, StreamExt};
use std::{os::unix::fs::PermissionsExt, sync::Arc};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message as Wire;

async fn configure_requests(
    supported: bool,
    disable: bool,
    previous: Option<bool>,
    model: Option<&str>,
) -> (Vec<Value>, String) {
    capture_configuration(
        supported,
        disable,
        previous,
        model,
        json!({"options":{}}),
        json!({"tools":[]}),
        &[],
    )
    .await
}

async fn capture_configuration(
    supported: bool,
    disable: bool,
    previous: Option<bool>,
    model: Option<&str>,
    saved: Value,
    inspection: Value,
    flags: &[&str],
) -> (Vec<Value>, String) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
        while let Some(Ok(Wire::Text(text))) = socket.next().await {
            let request: Value = serde_json::from_str(&text).unwrap();
            recorded.lock().await.push(request.clone());
            if request.get("id").is_none() {
                continue;
            }
            let method = request["method"].as_str().unwrap();
            let result = match method {
                "initialize" => json!({}),
                "areal/capabilities" => json!({"features":{"automaticSessionName":supported}}),
                "areal/model/list"
                    if std::env::var("AREAL_TEST_ENDPOINT_MODEL").as_deref() == Ok("default") =>
                {
                    json!({"data":[{"providerId":null,"modelId":"terra","available":true}]})
                }
                "areal/model/list" => json!({"data":[
                    {"providerId":"arena","modelId":"terra"},
                    {"providerId":"other","modelId":"terra"}
                ]}),
                "areal/thread/start" | "areal/thread/observe" | "thread/read" => {
                    let mut config = saved.clone();
                    if let Some(enabled) = previous {
                        config["options"]["automaticSessionName"] = json!(enabled);
                    }
                    config["revision"] = json!(3);
                    json!({"thread":{"id":"session","cwd":"/workspace","desktop":{"configuration":config}}})
                }
                "areal/thread/inspect" => inspection.clone(),
                "areal/profile/list" => json!({"data":[]}),
                "areal/thread/configure" => {
                    // 在读取 stdin/提交 Turn 之前结束夹具，检验真实 RPC 请求而非重复拼装逻辑。
                    socket
                        .send(Wire::Text(
                            json!({"id":request["id"],
                        "error":{"code":-32000,"message":"configuration captured"}})
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                    break;
                }
                _ => panic!("unexpected request {method}"),
            };
            socket
                .send(Wire::Text(
                    json!({"id":request["id"],"result":result})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
        }
    });
    let directory = tempfile::tempdir().unwrap();
    let auth = directory.path().join("auth.json");
    std::fs::write(&auth, br#"{"principals":[{"token":"local-fixture"}]}"#).unwrap();
    std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
    let mut arguments = vec![
        "areal",
        "-p",
        "hello",
        "--endpoint",
        &endpoint,
        "--auth-file",
        auth.to_str().unwrap(),
    ];
    if disable {
        arguments.push("--no-session-name");
    }
    if previous.is_some() {
        arguments.extend(["--resume", "session"]);
    }
    if let Some(model) = model {
        arguments.extend(["--model", model]);
    }
    arguments.extend_from_slice(flags);
    let args = LegacyArgs::try_parse_from(arguments).unwrap().cli;
    let error = tokio::time::timeout(Duration::from_secs(5), execute(&args))
        .await
        .unwrap()
        .unwrap_err()
        .to_string();
    server.abort();
    let _ = server.await;
    let result = requests.lock().await.clone();
    (result, error)
}

#[tokio::test]
async fn naming_choice_reaches_core_and_survives_cli_resume() {
    for (supported, disable, previous, expected) in [
        (false, false, None, None),
        (true, true, None, Some(false)),
        (true, false, Some(false), Some(false)),
        (true, false, Some(true), Some(true)),
        (true, true, Some(true), Some(false)),
    ] {
        let explicit_model = previous.is_none().then_some("arena:terra");
        let (requests, error) =
            configure_requests(supported, disable, previous, explicit_model).await;
        assert!(error.contains("configuration captured"), "{error}");
        let configure = requests
            .iter()
            .find(|r| r["method"] == "areal/thread/configure")
            .unwrap();
        assert_eq!(
            configure["params"]["options"]["automaticSessionName"].as_bool(),
            expected
        );
        assert_eq!(configure["params"]["expectedRevision"], 3);
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "areal/thread/start")
                .count(),
            usize::from(previous.is_none())
        );
    }
}

#[tokio::test]
async fn unsupported_core_rejects_opt_out_before_session_or_task_mutation() {
    let (requests, error) = configure_requests(false, true, None, None).await;
    assert!(
        error.contains("Core does not support --no-session-name"),
        "{error}"
    );
    assert!(requests.iter().all(|r| matches!(
        r["method"].as_str(),
        Some("initialize" | "initialized" | "areal/capabilities")
    )));
}

#[tokio::test]
async fn explicit_provider_model_is_resolved_before_creation_and_applied_on_resume() {
    for previous in [None, Some(false)] {
        let (requests, error) =
            configure_requests(true, false, previous, Some("arena:terra")).await;
        assert!(error.contains("configuration captured"), "{error}");
        let expected = json!({"providerId":"arena","modelId":"terra"});
        let configure = requests
            .iter()
            .find(|r| r["method"] == "areal/thread/configure")
            .unwrap();
        assert_eq!(configure["params"]["model"], expected);
        if previous.is_none() {
            let catalog = requests
                .iter()
                .position(|r| r["method"] == "areal/model/list")
                .unwrap();
            let start = requests
                .iter()
                .position(|r| r["method"] == "areal/thread/start")
                .unwrap();
            assert!(catalog < start);
            assert_eq!(requests[start]["params"]["model"], expected);
        } else {
            assert!(requests.iter().all(|r| r["method"] != "areal/thread/start"));
        }
    }
}

#[tokio::test]
async fn ambiguous_model_is_rejected_before_creating_a_session() {
    let (requests, error) = configure_requests(true, false, None, Some("terra")).await;
    assert!(
        error.contains("model must identify exactly one configured API model"),
        "{error}"
    );
    assert!(requests.iter().all(|r| r["method"] != "areal/thread/start"));
}

#[tokio::test]
async fn multiple_models_without_explicit_flag_fail_before_creating_session() {
    let (requests, error) = configure_requests(true, false, None, None).await;
    assert!(
        error.contains("multiple models are available")
            && error.contains("arena:terra")
            && error.contains("other:terra"),
        "{error}"
    );
    assert!(requests.iter().all(|r| r["method"] != "areal/thread/start"));
}

#[test]
fn resolve_exec_model_selects_sole_available_model_and_accepts_slash_syntax() {
    let single = vec![
        json!({"providerId": "arena", "modelId": "terra", "available": true}),
        json!({"providerId": "disabled", "modelId": "other", "available": false}),
    ];
    let selected = resolve_exec_model(None, None, &single).unwrap().unwrap();
    assert_eq!(selected["providerId"], "arena");
    assert_eq!(selected["modelId"], "terra");

    let multi = vec![
        json!({"providerId": "arena", "modelId": "terra", "available": true}),
        json!({"providerId": "other", "modelId": "terra", "available": true}),
    ];
    let via_slash = resolve_exec_model(Some("other/terra"), None, &multi)
        .unwrap()
        .unwrap();
    assert_eq!(via_slash["providerId"], "other");
    let env = |key: &str| {
        Some(
            match key {
                "AREAL_HARNESS_MODEL" => "terra",
                "AREAL_MODEL" => "ignored",
                "AREAL_HARNESS_MODEL_PROVIDER" => "other",
                _ => return None,
            }
            .to_owned(),
        )
    };
    assert!(requested_exec_model(None, true, env).is_none());
    let (name, provider) = requested_exec_model(None, false, env).unwrap();
    assert_eq!(
        resolve_exec_model(Some(&name), provider.as_deref(), &multi).unwrap(),
        Some(multi[1].clone())
    );
    let alias = json!({"providerId":null,"modelId":"terra"});
    assert_eq!(
        resolve_exec_model(Some("terra"), Some("default"), std::slice::from_ref(&alias))
            .unwrap()
            .as_ref(),
        Some(&alias)
    );
    let mut named_default = single[0].clone();
    named_default["isDefault"] = json!(true);
    let aliases = [alias.clone(), named_default.clone()];
    for requested in [None, Some("terra")] {
        assert_eq!(
            resolve_exec_model(requested, None, &aliases)
                .unwrap()
                .as_ref(),
            Some(&named_default)
        );
    }
    assert_eq!(
        resolve_exec_model(Some("default:terra"), None, &aliases)
            .unwrap()
            .as_ref(),
        Some(&alias)
    );
    let independent = [alias.clone(), multi[1].clone()];
    let choices = resolve_exec_model(None, None, &independent)
        .unwrap_err()
        .to_string();
    assert!(
        choices.contains("default:terra") && choices.contains("other:terra"),
        "{choices}"
    );
    assert!(resolve_exec_model(Some("terra"), None, &independent).is_err());
    for row in &independent {
        assert_eq!(
            resolve_exec_model(Some(&format_model_choice(row)), None, &independent)
                .unwrap()
                .as_ref(),
            Some(row)
        );
    }
    let mut with_alias = multi.clone();
    with_alias.push(alias);
    for row in &multi {
        assert_eq!(
            resolve_exec_model(Some(&format_model_choice(row)), None, &with_alias)
                .unwrap()
                .as_ref(),
            Some(row)
        );
    }
    let err = resolve_exec_model(None, None, &multi)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("arena:terra") && err.contains("other:terra"),
        "{err}"
    );
}

#[test]
fn explicit_provider_selects_original_catalog_row_even_with_default_alias() {
    let alias = json!({"providerId":null,"modelId":"terra","available":true});
    let named = json!({"providerId":"arena","modelId":"terra","isDefault":true,"available":true});
    let entries = [alias.clone(), named.clone()];
    for (flag, expected) in [
        (None, &alias),
        (Some("default:terra"), &alias),
        (Some("default/terra"), &alias),
        (Some("arena:terra"), &named),
        (Some("arena/terra"), &named),
    ] {
        let (name, provider) = requested_exec_model(flag, false, |key| match key {
            "AREAL_HARNESS_MODEL" => Some("terra".into()),
            "AREAL_HARNESS_MODEL_PROVIDER" => Some("default".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(
            resolve_exec_model(Some(&name), provider.as_deref(), &entries)
                .unwrap()
                .as_ref(),
            Some(expected)
        );
    }
}

#[tokio::test]
async fn model_and_effort_changes_never_freeze_a_projected_menu_as_an_allowlist() {
    // 模拟旧模型可见菜单与同一会话的授权目录不同。只切换模型/强度不应写目录快照。
    let projected = json!({"tools":[{"function":{"name":"read_file"}}],"authorizedToolNames":["read_file","tool_search"]});
    let fresh = json!({"options":{}});
    let mut legacy = projected.clone();
    legacy
        .as_object_mut()
        .unwrap()
        .remove("authorizedToolNames");
    for (inspection, flags, expected) in [
        (&projected, vec!["--effort", "high"], Value::Null),
        (&legacy, vec!["--effort", "high"], json!(["read_file"])),
        (
            &projected,
            vec!["--tools", "tool_search", "--effort", "high"],
            json!(["tool_search"]),
        ),
        (
            &projected,
            vec![
                "--disallowedTools",
                "tool_search,read_file",
                "--effort",
                "high",
            ],
            json!([]),
        ),
    ] {
        let (requests, error) = capture_configuration(
            true,
            false,
            None,
            Some("arena:terra"),
            fresh.clone(),
            inspection.clone(),
            &flags,
        )
        .await;
        assert!(error.contains("configuration captured"), "{error}");
        let request = &requests
            .iter()
            .find(|r| r["method"] == "areal/thread/configure")
            .unwrap()["params"];
        assert_eq!(request["model"]["providerId"], "arena");
        assert_eq!(request["parameters"]["reasoningEffort"], "high");
        assert_eq!(request["options"]["toolAllowlist"], expected);
    }
}

#[tokio::test]
async fn resume_keeps_stored_authorization_while_changing_route_or_narrowing_filters() {
    let saved = json!({"readOnly":true, "toolAllowlist":["read_file"], "options":{"toolAllowlist":["read_file"],
        "systemPrompt":"fixed","permissionPreset":"autoReview","approvalTools":["*"],"preapprovedTools":[],
        "maxModelRounds":4}});
    // 即使对端诊断返回过宽的目录，显式工具选择也不能超出这条恢复会话原有边界。
    let inspection =
        json!({"tools":[],"authorizedToolNames":["read_file","edit_files","tool_search"]});
    for (flags, expected) in [
        (
            vec!["--effort", "max", "--tools", "default"],
            Some(json!(["read_file"])),
        ),
        (vec!["--disallowedTools", "read_file"], Some(json!([]))),
        (vec!["--tools", "edit_files"], None),
        (vec!["--allowedTools", "edit_files"], None),
    ] {
        let (requests, error) = capture_configuration(
            true,
            false,
            Some(false),
            Some("arena:terra"),
            saved.clone(),
            inspection.clone(),
            &flags,
        )
        .await;
        let configure = requests
            .iter()
            .find(|r| r["method"] == "areal/thread/configure");
        let Some(expected) = expected else {
            assert!(configure.is_none() && error.contains("unknown"), "{error}");
            continue;
        };
        assert!(error.contains("configuration captured"), "{error}");
        let options = &configure.unwrap()["params"]["options"];
        assert_eq!(options["toolAllowlist"], expected);
        assert_eq!(options["readOnly"], true);
        for field in [
            "systemPrompt",
            "permissionPreset",
            "approvalTools",
            "preapprovedTools",
            "maxModelRounds",
        ] {
            assert_eq!(options[field], saved["options"][field]);
        }
    }
}

#[test]
fn terminal_subtype_takes_typed_max_turns_over_dynamic_message() {
    assert_eq!(
        terminal_subtype(
            false,
            &json!({"message":"customized", "outcome":{"code":"AGENT_MAX_TURNS_EXCEEDED"}})
        ),
        "error_max_turns"
    );
    assert_eq!(
        terminal_subtype(
            false,
            &json!({"message":"mentions MAX_MODEL_ROUNDS", "outcome":{"code":"HARNESS_INTERRUPTED"}})
        ),
        "error_during_execution"
    );
    assert_eq!(
        terminal_subtype(false, &json!({"message":"MAX_MODEL_ROUNDS"})),
        "error_during_execution"
    );
}

#[tokio::test]
async fn endpoint_uses_cli_environment_model_in_start_and_configure() {
    // 独立进程持有这组环境，避免影响并行执行的其他 CLI 测试。
    if std::env::var_os("AREAL_TEST_ENDPOINT_MODEL").is_none() {
        let executable = std::env::current_exe().unwrap();
        #[cfg(target_os = "macos")]
        let mut child = {
            // 与 CLI 集成测试共用 macOS 启动方式，确保新构建的测试程序进入 main。
            let mut child = std::process::Command::new("/usr/bin/python3");
            child
                .args([
                    "-c",
                    "import subprocess, sys; sys.exit(subprocess.call(sys.argv[1:]))",
                ])
                .arg(executable);
            child
        };
        #[cfg(not(target_os = "macos"))]
        let mut child = std::process::Command::new(executable);
        child
            .args([
                "--exact",
                "run::tests::endpoint_uses_cli_environment_model_in_start_and_configure",
            ])
            .env("AREAL_HARNESS_MODEL", "terra")
            .env("AREAL_MODEL", "ignored");
        for (mode, provider) in [
            ("named", Some("other")),
            ("default", None),
            ("default", Some("default")),
        ] {
            child.env("AREAL_TEST_ENDPOINT_MODEL", mode);
            if let Some(provider) = provider {
                child.env("AREAL_HARNESS_MODEL_PROVIDER", provider);
            } else {
                child.env_remove("AREAL_HARNESS_MODEL_PROVIDER");
            }
            let status = child.status().unwrap();
            assert!(
                status.success(),
                "{mode} endpoint fixture with provider {provider:?} exited with {status}"
            );
        }
        return;
    }
    let (requests, error) = configure_requests(true, false, None, None).await;
    assert!(error.contains("configuration captured"), "{error}");
    let expected = if std::env::var("AREAL_TEST_ENDPOINT_MODEL").unwrap() == "default" {
        Value::Null
    } else {
        json!({"providerId":"other","modelId":"terra"})
    };
    for method in ["areal/thread/start", "areal/thread/configure"] {
        let sent = requests.iter().find(|r| r["method"] == method).unwrap();
        assert_eq!(sent["params"]["model"], expected);
    }
}

#[test]
fn format_utc_iso_ms_and_stamp_event_preserve_exact_millisecond_boundaries() {
    assert_eq!(format_utc_iso_ms(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        format_utc_iso_ms(1_709_251_199_987),
        "2024-02-29T23:59:59.987Z"
    );
    assert_eq!(
        format_utc_iso_ms(1_796_632_902_045),
        "2026-12-07T08:41:42.045Z"
    );
    assert_eq!(format_utc_iso_ms(-1), "1969-12-31T23:59:59.999Z");

    let frame = stamp_event_at(
        json!({"type": "assistant", "session_id": "s1"}),
        1_796_632_902_045,
    );
    assert_eq!(frame["timestamp_ms"], 1_796_632_902_045_i64);
    assert_eq!(frame["timestamp"], "2026-12-07T08:41:42.045Z");
    assert_eq!(frame["type"], "assistant");

    // 显式时间戳不会被重复覆盖。
    let restamped = stamp_event_at(frame.clone(), 1_800_000_000_000);
    assert_eq!(restamped, frame);
}

#[test]
fn stream_json_init_tools_align_with_headless_or_interactive_turn_mode() {
    let tool = |name: &str| json!({"type":"function","function":{"name":name}});
    let inspection = json!({
        "tools": [
            tool("run_command"),
            tool("ask_user_question"),
            tool("scheduled_task_list"),
            tool("read_conversation_context"),
        ],
        "headlessTools": [
            tool("run_command"),
        ],
        "authorizedToolNames": [
            "run_command",
            "ask_user_question",
            "scheduled_task_list",
            "read_conversation_context",
        ],
    });

    assert_eq!(
        init_visible_tool_names(&inspection, false, Some("run tests")).unwrap(),
        vec!["run_command"]
    );
    assert_eq!(
        init_visible_tool_names(
            &inspection,
            false,
            Some("check [#Prior](#sess_01234567-89ab-cdef-0123-456789abcdef)"),
        )
        .unwrap(),
        vec!["read_conversation_context", "run_command"]
    );
    assert_eq!(
        init_visible_tool_names(&inspection, true, None).unwrap(),
        vec![
            "ask_user_question",
            "read_conversation_context",
            "run_command",
            "scheduled_task_list",
        ]
    );
}

#[test]
fn unavailable_default_reaches_credential_admission() {
    let failed = json!({"providerId":"local","modelId":"alpha","isDefault":true,"available":false,"credentialState":"unavailable"});
    assert_eq!(
        resolve_exec_model(None, None, std::slice::from_ref(&failed)).unwrap(),
        Some(failed.clone())
    );
    let healthy = json!({"providerId":"other","modelId":"beta","available":true});
    let entries = [failed.clone(), healthy.clone()];
    assert_eq!(
        resolve_exec_model(Some("other:beta"), None, &entries).unwrap(),
        Some(healthy)
    );
    assert_eq!(
        resolve_exec_model(Some("local:alpha"), None, &entries).unwrap(),
        Some(failed)
    );
}

#[test]
fn exec_renders_credential_errors_only() {
    for reason in ["CREDENTIAL_UNAVAILABLE", "MODEL_CREDENTIAL_UNAVAILABLE"] {
        let error =
            json!({"code":-32000,"message":"Export SYNTHETIC_KEY","data":{"reason":reason}});
        let rendered = exec_error(anyhow::anyhow!("Core: {error}")).to_string();
        assert!(rendered.starts_with("Export SYNTHETIC_KEY"));
        assert!(rendered.contains("--model <provider>:<model>"));
        assert!(!rendered.contains("Core:"));
    }
    for text in [
        "Core: malformed",
        r#"Core: {"message":"CREDENTIAL_UNAVAILABLE","data":{"reason":"OTHER"}}"#,
    ] {
        assert_eq!(exec_error(anyhow::anyhow!("{text}")).to_string(), text);
    }
}
