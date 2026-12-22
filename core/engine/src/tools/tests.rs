use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::time::Instant;

#[test]
fn repeated_failure_count_respects_arguments_outcomes_and_current_item() {
    let call = ToolCall {
        id: "current-call".into(),
        name: "click".into(),
        arguments: r#"{"target":{"text":"A"},"page":1}"#.into(),
    };
    let item = |id: &str,
                tool: &str,
                args: Value,
                outcome: &str,
                status: &str,
                success: Option<bool>|
     -> Item {
        serde_json::from_value(
            json!({"type":"dynamicToolCall","id":id,"tool":tool,"arguments":args,
            "status":status,"success":success,"contentItems":null,"callId":id,
            "execution":{"runtimeEpoch":"e","scopeId":"s","operationId":id,"outcome":outcome}}),
        )
        .unwrap()
    };
    let args = json!({"page":1,"target":{"text":"A"}});
    let failed = item("f", "click", args.clone(), "failed", "failed", Some(false));
    let inspection = item(
        "inspect",
        "read_file",
        json!({"path":"protocol"}),
        "succeeded",
        "completed",
        Some(true),
    );
    assert_eq!(
        consecutive_matching_failures(&[failed.clone(), inspection, failed.clone()], &call),
        2
    );
    let repair = item(
        "repair",
        "fs_write",
        json!({"path":"script"}),
        "succeeded",
        "completed",
        Some(true),
    );
    assert_eq!(
        consecutive_matching_failures(&[failed.clone(), repair], &call),
        0
    );
    let current = item(
        "current",
        "click",
        args.clone(),
        "running",
        "inProgress",
        None,
    );
    let observed = item(
        "read",
        "snapshot",
        json!({}),
        "succeeded",
        "completed",
        Some(true),
    );
    assert_eq!(
        previous_matching_failures(
            &[failed.clone(), observed, failed.clone(), current.clone()],
            &call,
            "current"
        ),
        2
    );
    assert_eq!(previous_matching_failures(&[], &call, "current"), 0);
    let changed = item(
        "other",
        "click",
        json!({"page":2,"target":{"text":"A"}}),
        "failed",
        "failed",
        Some(false),
    );
    assert_eq!(
        consecutive_matching_failures(&[failed.clone(), changed.clone()], &call),
        0
    );
    assert_eq!(previous_matching_failures(&[changed], &call, "current"), 0);
    for (outcome, status, success) in [
        ("succeeded", "completed", Some(true)),
        ("unknown", "failed", Some(false)),
        ("cancelled", "failed", Some(false)),
        ("running", "inProgress", None),
    ] {
        let boundary = item("boundary", "click", args.clone(), outcome, status, success);
        assert_eq!(
            consecutive_matching_failures(&[failed.clone(), boundary.clone()], &call),
            0
        );
        assert_eq!(
            previous_matching_failures(
                &[failed.clone(), boundary.clone(), current.clone()],
                &call,
                "current"
            ),
            0,
            "{outcome}"
        );
        assert_eq!(
            previous_matching_failures(
                &[failed.clone(), boundary, failed.clone(), current.clone()],
                &call,
                "current"
            ),
            1,
            "{outcome}"
        );
    }
}

#[test]
fn read_file_on_binary_content_explains_supported_alternatives() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("binary.dat"), [0xff, 0x00]).unwrap();
    let request = json!({
        "operation": "read_file",
        "path": "workspace://repo/binary.dat",
        "roots": {"repo": workspace.path()}
    });
    let output = std::process::Command::new(navigation::python_executable().unwrap())
        .args([
            "-I",
            "-B",
            "-c",
            include_str!("navigation.py"),
            &request.to_string(),
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    let response: Value = serde_json::from_slice(&output.stdout).unwrap();
    let error = response["error"].as_str().unwrap();
    assert!(error.contains("UTF-8 text only"));
    assert!(error.contains("fs_read"));
    assert!(error.contains("image_read"));
    assert!(!error.contains("codec can't decode"));
}

#[test]
fn removed_single_patch_tool_is_not_registered_or_dispatched() {
    let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
    assert!(registry.get("fs_apply_patch").is_err());
    assert!(registry.get("fs_apply_patches").is_ok());
    assert!(
        registry
            .definitions(true)
            .iter()
            .all(|tool| tool["function"]["name"] != "fs_apply_patch")
    );
    let legacy = ToolCall {
        id: "legacy".into(),
        name: "fs_apply_patch".into(),
        arguments: json!({"path":"code.py","oldText":"old","newText":"new","expectedSha256":"a".repeat(64)}).to_string(),
    };
    assert!(
        request(&legacy, Path::new("/app"), "epoch", &BTreeMap::new())
            .err()
            .unwrap()
            .to_string()
            .contains("unknown tool")
    );
}

#[test]
fn read_tools_request_only_additional_read_roots() {
    let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
    for (name, arguments) in [
        ("read_file", json!({"path":"a"})),
        ("search_files", json!({"path":".","pattern":"needle"})),
        ("image_read", json!({"path":"a.png"})),
        ("fs_read", json!({"path":"a"})),
        ("fs_stat", json!({"path":"a"})),
        ("fs_list", json!({"path":"."})),
    ] {
        let mut args = arguments;
        args["permissionRequest"] =
            json!({"readRoots":["/external/images"],"justification":"Read user-selected files"});
        registry.get(name).unwrap().validate_input(&args).unwrap();
        if name.starts_with("fs_") {
            assert!(
                request(
                    &ToolCall {
                        id: "test".into(),
                        name: name.into(),
                        arguments: args.to_string()
                    },
                    Path::new("/app"),
                    "epoch",
                    &BTreeMap::new()
                )
                .is_ok(),
                "{name}"
            );
        }
        for (field, value) in [
            ("writeRoots", json!(["/external"])),
            ("network", json!(true)),
            ("unexpected", json!(true)),
        ] {
            let mut invalid = args.clone();
            invalid["permissionRequest"][field] = value;
            assert!(
                registry
                    .get(name)
                    .unwrap()
                    .validate_input(&invalid)
                    .is_err(),
                "{name}: {field}"
            );
        }
    }
    let command = json!({"argv":["/bin/true"],"permissionRequest":{"readRoots":["/external"],"writeRoots":["/external/output"],"network":true,"justification":"Run the requested operation"}});
    registry
        .get("run_command")
        .unwrap()
        .validate_input(&command)
        .unwrap();
    assert!(
        request(
            &ToolCall {
                id: "test".into(),
                name: "run_command".into(),
                arguments: command.to_string()
            },
            Path::new("/app"),
            "epoch",
            &BTreeMap::new()
        )
        .is_ok()
    );
}

#[test]
fn every_builtin_enforces_required_fields_and_rejects_unknown_arguments() {
    let process = format!("epoch:process:{}", uuid::Uuid::new_v4());
    let examples = json!({
        "task_state":{},
        "fs_read":{"path":"a"},
        "read_file":{"path":"a"},
        "search_files":{"path":".","pattern":"needle"},
        "image_read":{"path":"a.png"},
        "verify_command":{"argv":["/bin/true"]},
        "fs_list":{"path":".","after":null,"limit":10},
        "fs_stat":{"path":"a"},
        "fs_create":{"path":"a","text":"hello"},
        "fs_write":{"path":"a","text":"hello","expectedSha256":null},
        "fs_apply_patches":{"path":"a","patches":[{"oldText":"hello","newText":"world"}],"expectedSha256":"a".repeat(64)},
        "run_command":{"argv":["/bin/true"],"cwd":".","timeoutMs":1000},
        "read_process":{"processId":process},
        "write_process":{"processId":process,"text":"hello"},
        "terminate_process":{"processId":process}
    });
    let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
    let definitions: Vec<_> = registry
        .definitions(true)
        .into_iter()
        .filter(|d| {
            examples
                .get(d["function"]["name"].as_str().unwrap())
                .is_some()
        })
        .collect();
    assert_eq!(definitions.len(), examples.as_object().unwrap().len());
    for definition in definitions {
        let name = definition["function"]["name"].as_str().unwrap();
        let schema = &definition["function"]["parameters"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        let parse = |args: Value| {
            registry.get(name)?.validate_input(&args)?;
            if matches!(
                name,
                "image_read" | "read_file" | "search_files" | "task_state"
            ) {
                return Ok(());
            }
            request(
                &ToolCall {
                    id: "test".into(),
                    name: name.into(),
                    arguments: args.to_string(),
                },
                Path::new("/app"),
                "epoch",
                &BTreeMap::new(),
            )
            .map(|_| ())
        };
        assert!(parse(examples[name].clone()).is_ok(), "{name}");
        for required in schema["required"].as_array().unwrap() {
            let mut args = examples[name].clone();
            args.as_object_mut()
                .unwrap()
                .remove(required.as_str().unwrap());
            assert!(parse(args).is_err(), "{name} accepted missing {required}");
        }
        let mut args = examples[name].clone();
        args["unexpected"] = json!(true);
        assert!(parse(args).is_err(), "{name} accepted an unknown field");
    }
}

#[test]
fn model_output_budget_accounts_for_json_escaping() {
    assert!(model_output_fits(&[], &[], &vec![b'x'; 7000], &[]));
    assert!(model_output_fits(&[], &[], &vec![0; 1000], &[]));
    assert!(!model_output_fits(&[], &[], &vec![0; 3000], &[]));
}

#[test]
fn bounded_journal_preserves_both_ends_with_exact_escaped_budget() {
    assert_eq!(bounded_result("small".into(), MAX_RESULT), "small");
    for unit in ["plain", "\"\\\n\0", "中文😀"] {
        let raw = json!({"output": unit.repeat(MAX_RESULT)}).to_string();
        let bounded = bounded_result(raw.clone(), MAX_RESULT);
        assert!(bounded.len() <= MAX_RESULT);
        let view: Value = serde_json::from_str(&bounded).unwrap();
        let head = view["prefix"].as_str().unwrap();
        let tail = view["suffix"].as_str().unwrap();
        assert!(!head.is_empty() && !tail.is_empty());
        assert!(raw.starts_with(head) && raw.ends_with(tail));
        assert_eq!(view["truncatedBytes"], raw.len() - head.len() - tail.len());
    }
}

#[test]
fn invalid_values_are_rejected_without_coercion_or_clamping() {
    for (name, args) in [
        (
            "run_command",
            json!({"argv":["/bin/true"],"cwd":".","timeoutMs":1000,"yieldMs":null}),
        ),
        ("run_command", json!({"argv":[],"cwd":".","timeoutMs":1000})),
        ("fs_read", json!({"path":"a","maxBytes":0})),
        ("fs_read", json!({"path":"a","offset":-1})),
        ("fs_list", json!({"path":".","after":null,"limit":257})),
        ("fs_list", json!({"path":".","after":null,"limit":0})),
    ] {
        let call = ToolCall {
            id: "test".into(),
            name: name.into(),
            arguments: args.to_string(),
        };
        assert!(
            request(&call, Path::new("/app"), "epoch", &BTreeMap::new()).is_err(),
            "{name}: {args}"
        );
    }
}

#[test]
fn relative_and_absolute_paths_stay_inside_the_workspace() {
    let root = Path::new("/app");
    for path in [
        "src/main.py",
        "./src/main.py",
        "/app/src/main.py",
        "workspace://repo/src/main.py",
    ] {
        assert_eq!(
            workspace_uri(path, root).unwrap(),
            "workspace://repo/src/main.py"
        );
    }
    assert_eq!(workspace_uri(".", root).unwrap(), "workspace://repo");
    for path in [
        "../other",
        "src/../../other",
        "/app-other/file",
        "/etc/passwd",
    ] {
        assert!(workspace_uri(path, root).is_err());
    }
}

#[tokio::test]
async fn resource_paths_preserve_literal_native_filenames() {
    let client = process_fixture(0, None, None, false).await;
    let runtime = RuntimeConfig {
        client: client.clone(),
        workspace: PathBuf::from("/app"),
        writable: false,
        command_scope: None,
        command_scratch: Some(PathBuf::from("/task-scratch")),
    };
    for name in ["中文 空格(v2)#1/name?part%done", "%2e%2e/marker"] {
        for path in [
            name.to_owned(),
            format!("/app/{name}"),
            format!("workspace://repo/{name}"),
            format!("workspace://host/app/{name}"),
        ] {
            assert_eq!(
                resource_uri(&path, &runtime).unwrap(),
                format!("workspace://repo/{name}")
            );
        }
        for scratch_path in [
            format!("/task-scratch/{name}"),
            format!("workspace://host/task-scratch/{name}"),
        ] {
            assert_eq!(
                resource_uri(&scratch_path, &runtime).unwrap(),
                format!("workspace://scratch/{name}")
            );
        }
        assert_eq!(
            resource_uri(&format!("workspace://host/tmp/{name}"), &runtime).unwrap(),
            format!("workspace://host/tmp/{name}")
        );
    }
    assert_eq!(
        resource_uri("workspace://host/app", &runtime).unwrap(),
        "workspace://repo"
    );
    assert_eq!(
        resource_uri("workspace://host/task-scratch", &runtime).unwrap(),
        "workspace://scratch"
    );
    #[cfg(unix)]
    {
        let fs_root = RuntimeConfig {
            client: client.clone(),
            workspace: PathBuf::from("/"),
            writable: false,
            command_scope: None,
            command_scratch: None,
        };
        for path in [
            "workspace://host",
            "workspace://host/",
            "workspace://host/.",
        ] {
            assert_eq!(resource_uri(path, &fs_root).unwrap(), "workspace://repo");
            assert_eq!(resource_uri(path, &runtime).unwrap(), "workspace://host");
        }
    }
    for traversal in [
        "workspace://host//app/file",
        "workspace://host/app/../etc/passwd",
        "workspace://host/tmp/../app/file",
        "workspace://host/task-scratch/../etc/passwd",
    ] {
        assert!(resource_uri(traversal, &runtime).is_err(), "{traversal}");
    }
    #[cfg(unix)]
    assert_eq!(
        resource_uri("a\\b/..\\marker", &runtime).unwrap(),
        "workspace://repo/a\\b/..\\marker"
    );
    #[cfg(windows)]
    assert!(resource_uri("..\\secret", &runtime).is_err());
    client.shutdown().await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn native_directory_aliases_keep_read_versions_for_workspace_and_scratch_edits() {
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let client = process_fixture_exit(0, None, None, false, String::new(), None, true).await;
    let runtime = RuntimeConfig {
        client: client.clone(),
        workspace: root.join("repo"),
        writable: true,
        command_scope: None,
        command_scratch: Some(root.join("scratch")),
    };
    let mut handles = Handles::default();
    for namespace in ["repo", "scratch"] {
        let directory = root.join(namespace);
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("note.txt"), namespace).unwrap();
        let alias = root.join(format!("{namespace}-alias"));
        symlink(directory, &alias).unwrap();
        let path = alias.join("note.txt");
        let hash = format!("{:x}", Sha256::digest(std::fs::read(&path).unwrap()));

        let mut read = json!({"path":path});
        handles.resolve("read_file", &mut read, &runtime).unwrap();
        let mut result = json!({"sha256":hash});
        handles.expose("read_file", &read, &mut result, &runtime);
        let mut edit = json!({"path":path,"patches":[{"oldText":namespace,"newText":"updated"}]});
        handles
            .resolve("fs_apply_patches", &mut edit, &runtime)
            .unwrap();
        assert_eq!(read["path"], format!("workspace://{namespace}/note.txt"));
        assert_eq!(result["path"], read["path"]);
        assert_eq!(edit["path"], read["path"]);
        assert_eq!(edit["expectedSha256"], hash);

        let explicit_host = format!("workspace://host{}", path.display());
        assert_eq!(
            resource_uri(&explicit_host, &runtime).unwrap(),
            explicit_host
        );
    }
    client.shutdown().await.unwrap();
}

#[test]
fn omitted_cursor_resumes_but_null_replays_and_explicit_cursor_is_validated() {
    let process = format!("epoch:process:{}", uuid::Uuid::new_v4());
    let cursor = format!("{process}/42");
    let cursors = BTreeMap::from([(process.clone(), cursor.clone())]);
    for (after, expected) in [
        (None, Some(cursor.clone())),
        (Some(Value::Null), None),
        (
            Some(json!(format!("{process}/3"))),
            Some(format!("{process}/3")),
        ),
    ] {
        let mut args = json!({"processId":process});
        if let Some(after) = after {
            args["after"] = after;
        }
        let call = ToolCall {
            id: "read".into(),
            name: "read_process".into(),
            arguments: args.to_string(),
        };
        let Request::ReadProcess(read) =
            request(&call, Path::new("/app"), "epoch", &cursors).unwrap()
        else {
            panic!("expected read")
        };
        assert_eq!(read.after, expected);
        assert_eq!(read.wait_ms, 120_000);
    }
    for extra in [json!({"after":"42"}), json!({"waitMs":-1})] {
        let mut args = json!({"processId":process});
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let call = ToolCall {
            id: "read".into(),
            name: "read_process".into(),
            arguments: args.to_string(),
        };
        assert!(request(&call, Path::new("/app"), "epoch", &cursors).is_err());
    }
}

// A pipe-level Runtime fixture with virtual time: its output endpoint wakes on
// output, exit or the requested timeout, just like the Supervisor's long poll.
async fn process_fixture(
    finish_ms: u64,
    output_ms: Option<u64>,
    stop_reason: Option<&'static str>,
    loss: bool,
) -> Arc<Client> {
    process_fixture_output(finish_ms, output_ms, stop_reason, loss, "ready".into()).await
}

async fn process_fixture_output(
    finish_ms: u64,
    output_ms: Option<u64>,
    stop_reason: Option<&'static str>,
    loss: bool,
    output: String,
) -> Arc<Client> {
    process_fixture_exit(finish_ms, output_ms, stop_reason, loss, output, None, false).await
}

async fn process_fixture_exit(
    finish_ms: u64,
    output_ms: Option<u64>,
    stop_reason: Option<&'static str>,
    loss: bool,
    output: String,
    exit_facts: Option<Value>,
    full_access: bool,
) -> Arc<Client> {
    let (pipe, peer) = tokio::io::duplex(64 * 1024);
    let (read, write) = tokio::io::split(pipe);
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let mut started = Instant::now();
        let mut last_write = None;
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let method = req["method"].as_str().unwrap();
            let result = match method {
                "connection.open" => {
                    json!({"protocolVersion":rt::VERSION,"runtimeEpoch":"epoch","connectionId":"fixture","rootScopeId":"scope","capabilities":{"methods":["scope.check","fs.execute"],"fullAccess":full_access}})
                }
                "scope.check" => json!({"available":true}),
                "fs.execute"
                    if req["params"]["command"]["path"]
                        .as_str()
                        .is_some_and(|p| p.starts_with("workspace://repo/dispatch-")) =>
                {
                    json!({"kind":"file","size":1,"fixturePath":req["params"]["command"]["path"]})
                }
                "scope.create" | "scope.get" | "scope.revoke" | "scope.waitClosed" => {
                    json!({"scopeId":"scope","parentScopeId":null,"state":if method=="scope.waitClosed"{"closed"}else{"active"},"owner":{"taskId":"fixture"},"readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"deny","limits":{"wallTimeMs":10000,"outputBytes":8388608,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null})
                }
                "process.write" => {
                    last_write = Some(req["params"]["operationId"].clone());
                    json!({"accepted":true,"operationId":last_write})
                }
                "process.closeStdin" => {
                    json!({"accepted":true,"operationId":req["params"]["operationId"],"priorWriteOperation":last_write})
                }
                "process.start" => {
                    started = Instant::now();
                    json!({"processId":"process","scopeId":"scope"})
                }
                "process.get" | "process.wait" => {
                    let exited = started.elapsed().as_millis() >= finish_ms.into();
                    let mut info = json!({"processId":"process","scopeId":"scope","state":if exited {"exited"} else {"running"},"exitCode":if exited {Some(if stop_reason.is_some() {1} else {0})} else {None},"signal":null,"sandboxDenied":false,"stopReason":if exited {stop_reason} else {None},"cleanupError":null});
                    if exited && let Some(facts) = &exit_facts {
                        info.as_object_mut()
                            .unwrap()
                            .extend(facts.as_object().unwrap().clone());
                    }
                    info
                }
                "output.read" => {
                    let params = &req["params"];
                    let wait = params["waitMs"].as_u64().unwrap();
                    assert!(wait <= 1000, "Core must respect Runtime's long-poll limit");
                    let offset = params["after"]
                        .as_str()
                        .and_then(|s| s.rsplit('/').next())
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(0);
                    let consumed = offset >= output.len();
                    let elapsed = started.elapsed().as_millis() as u64;
                    let event_ms = output_ms
                        .filter(|_| !consumed)
                        .unwrap_or(finish_ms)
                        .min(finish_ms);
                    if !loss {
                        tokio::time::sleep(Duration::from_millis(
                            wait.min(event_ms.saturating_sub(elapsed)),
                        ))
                        .await;
                    }
                    let elapsed = started.elapsed().as_millis() as u64;
                    let ready = output_ms.is_some_and(|at| elapsed >= at);
                    let end = if ready {
                        (offset + params["maxBytes"].as_u64().unwrap() as usize).min(output.len())
                    } else {
                        offset
                    };
                    let chunks = if ready && !consumed {
                        vec![
                            json!({"cursor":format!("process/{end}"),"stream":"stdout","dataBase64":STANDARD.encode(&output.as_bytes()[offset..end])}),
                        ]
                    } else {
                        vec![]
                    };
                    json!({"chunks":chunks,"nextCursor":format!("process/{end}"),"closed":elapsed >= finish_ms && (output_ms.is_none() || end == output.len()),"gap":loss,"truncated":loss})
                }
                "connection.close" => json!({"closed":true}),
                _ => panic!("unexpected {method}"),
            };
            peer_write
                .write_all(format!("{}\n", json!({"id":req["id"],"result":result})).as_bytes())
                .await
                .unwrap();
            if method == "connection.close" {
                break;
            }
        }
    });
    Client::connect(read, write).await.unwrap()
}

async fn command(client: &Client, yield_ms: Option<u64>, tty: bool) -> (bool, Value) {
    command_with_policy(client, yield_ms, tty, &ToolPolicy::default()).await
}

async fn command_with_policy(
    client: &Client,
    yield_ms: Option<u64>,
    tty: bool,
    policy: &ToolPolicy,
) -> (bool, Value) {
    execute(
        client,
        Request::Command(Command {
            environment: BTreeMap::new(),
            argv: vec!["fixture".into()],
            cwd: "workspace://repo".into(),
            timeout_ms: 300_000,
            yield_ms,
            tty,
            stdin_open: false,
            detach: false,
        }),
        "scope",
        "operation",
        policy,
        false,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn admitted_steer_precedes_sequential_and_parallel_model_tool_dispatch() {
    use crate::trajectory::test_support::{Capture, capture};
    use tracing_subscriber::prelude::*;
    struct Fixture {
        requested: usize,
        requests: AtomicUsize,
        first: tokio::sync::Notify,
        corrected: tokio::sync::Notify,
        finish: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl Model for Fixture {
        fn name(&self) -> &str {
            "tool-admission"
        }
        async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            let mut output = Vec::new();
            if self.requests.fetch_add(1, Ordering::SeqCst) == 0 {
                self.first.notified().await;
                for i in 0..self.requested {
                    output.push(Ok(ModelEvent::ToolCall(ToolCall {
                        id: format!("call-{i}"),
                        name: "fs_stat".into(),
                        arguments: json!({"path":format!("workspace://repo/dispatch-{i}")})
                            .to_string(),
                    })));
                }
            } else {
                assert!(
                    messages
                        .iter()
                        .any(|m| m.role == "user" && m.text_content().contains("correction"))
                );
                self.corrected.notify_one();
                self.finish.notified().await;
                output.push(Ok(ModelEvent::text("corrected")));
            }
            output.push(Ok(ModelEvent::Usage(areal_protocol::ModelUsage {
                input_tokens: 7,
                cached_input_tokens: 1,
                output_tokens: 3,
            })));
            Ok(Box::pin(futures_util::stream::iter(output)))
        }
    }
    for (width, requested, already_dispatched) in [(1, 1, 0), (2, 2, 0), (2, 2, 1)] {
        let events = Capture::default();
        let _subscriber = capture(tracing_subscriber::registry().with(events.clone()));
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("repo");
        std::fs::create_dir(&workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let client = process_fixture(0, None, None, false).await;
        let fixture = Arc::new(Fixture {
            requested,
            requests: AtomicUsize::new(0),
            first: Default::default(),
            corrected: Default::default(),
            finish: Default::default(),
        });
        let mut extensions = ToolExtensions::default();
        extensions.policy.parallel_read_calls = width;
        let engine = Engine::open_with_extensions(
            &dir.path().join("state"),
            fixture.clone(),
            Limits {
                max_repeated_tool_failures: 0,
                ..Limits::default()
            },
            Some(RuntimeConfig {
                client: client.clone(),
                workspace: workspace.clone(),
                writable: false,
                command_scope: None,
                command_scratch: None,
            }),
            extensions,
        )
        .unwrap();
        let thread = engine
            .create(workspace.to_string_lossy().into())
            .await
            .unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("start")])
            .await
            .unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let (hit, entered) = tokio::sync::oneshot::channel();
        let (go, resume) = tokio::sync::oneshot::channel();
        cell.state
            .lock()
            .await
            .active
            .as_mut()
            .unwrap()
            .model_admission_gate = Some((
            ModelAdmissionPoint::Tool(format!("call-{already_dispatched}")),
            hit,
            resume,
        ));
        fixture.first.notify_one();
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
        engine
            .steer(&thread.id, &turn.id, vec![Input::text("correction")])
            .await
            .unwrap();
        go.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), fixture.corrected.notified())
            .await
            .unwrap();
        assert_eq!(
            cell.state.lock().await.active.as_ref().unwrap().tool_calls,
            already_dispatched
        );
        fixture.finish.notify_one();
        let result = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let ended = &result.turns[0];
        assert_eq!(ended.status, TurnStatus::Completed, "{:?}", ended.error);
        let calls: Vec<_> = ended
            .items
            .iter()
            .filter_map(|item| match item {
                Item::DynamicToolCall {
                    call_id, success, ..
                } => Some((call_id.as_str(), *success)),
                _ => None,
            })
            .collect();
        assert_eq!(
            calls,
            if already_dispatched == 0 {
                vec![]
            } else {
                vec![("call-0", Some(true))]
            }
        );
        let usage = ended.usage.as_ref().unwrap();
        assert_eq!(
            (
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.output_tokens
            ),
            (14, 2, 6)
        );
        {
            let records = events.0.lock().unwrap();
            let requests: Vec<_> = records
                .iter()
                .enumerate()
                .filter(|(_, record)| {
                    record
                        .get("event.name")
                        .is_some_and(|n| n == "gen_ai.client.inference.operation.details")
                        && record.get("areal.turn.id").is_some_and(|t| t == &turn.id)
                })
                .collect();
            assert_eq!(requests.len(), 2);
            assert_eq!(
                requests[0].1["areal.model.response.accepted"],
                (already_dispatched > 0).to_string()
            );
            assert_eq!(requests[1].1["areal.model.response.accepted"], "true");
            if already_dispatched == 0 {
                assert_eq!(requests[0].1["error.type"], "completion_steered");
            } else {
                let start = records
                    .iter()
                    .position(|record| {
                        record
                            .get("event.name")
                            .is_some_and(|n| n == "areal.tool.call")
                            && record
                                .get("gen_ai.tool.call.id")
                                .is_some_and(|id| id == "call-0")
                    })
                    .unwrap();
                assert!(requests[0].0 < start && start < requests[1].0);
            }
        }
        engine.shutdown().await;
        client.shutdown().await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn command_and_readback_preserve_exit_signal_without_guessing_its_source() {
    for facts in [
        json!({"exitCode":null,"signal":"9","sandboxDenied":false}),
        json!({"exitCode":null,"signal":"15","sandboxDenied":true}),
        json!({"exitCode":137,"signal":null,"sandboxDenied":false}),
    ] {
        for yield_ms in [None, Some(0)] {
            let client = process_fixture_exit(
                100,
                Some(100),
                None,
                false,
                "getcwd: Operation not permitted".into(),
                Some(facts.clone()),
                false,
            )
            .await;
            let (mut success, mut result) = command(&client, yield_ms, false).await;
            if yield_ms == Some(0) {
                assert!(success);
                assert!(result["signal"].is_null());
                (success, result) = process_output(
                    &client,
                    "scope",
                    ReadProcess {
                        view: OutputView::Auto,
                        process_id: "process".into(),
                        after: None,
                        wait_ms: 1000,
                    },
                    0,
                    false,
                    8192,
                )
                .await
                .unwrap();
            }
            assert!(!success);
            assert_eq!(result["commandStatus"], "failed");
            assert!(result["stopReason"].is_null());
            for key in ["exitCode", "signal", "sandboxDenied"] {
                assert_eq!(result[key], facts[key]);
            }
            let raw = result.clone();
            permission_guidance("run_command", &mut result, false);
            assert_eq!(result, raw);
            permission_guidance(
                if yield_ms.is_some() {
                    "read_process"
                } else {
                    "run_command"
                },
                &mut result,
                true,
            );
            assert!(
                result
                    .as_object_mut()
                    .unwrap()
                    .remove("guidance")
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .contains("partial effects")
            );
            assert_eq!(result, raw);
            assert_eq!(result["outputReadComplete"], true);
            client.shutdown().await.unwrap();
        }
    }
}

#[test]
fn permission_guidance_requires_a_matching_failure_and_extensible_turn() {
    let mut failure = json!({"processComplete":true,"exitCode":1,"stderr":"Permission denied","guidance":"specific Runtime guidance"});
    permission_guidance("run_command", &mut failure, true);
    assert_eq!(failure["guidance"], "specific Runtime guidance");
    for (complete, exit, stderr, permitted, expected) in [
        (false, None, "Permission denied", true, false),
        (true, Some(0), "Permission denied", true, false),
        (true, Some(2), "not found", true, false),
        (true, Some(1), "Permission denied", false, false),
        (true, Some(1), "Permission denied", true, true),
    ] {
        let mut value = json!({"processComplete":complete,"exitCode":exit,"stdout":"","stderr":stderr,"sandboxDenied":false});
        permission_guidance("read_process", &mut value, permitted);
        assert_eq!(value.get("guidance").is_some(), expected);
    }
    for name in [
        "read_file",
        "search_files",
        "fs_read",
        "fs_list",
        "fs_stat",
        "image_read",
    ] {
        for (code, reason, permitted, expected) in [
            ("PERMISSION_DENIED", "OUTSIDE_READ_ROOTS", true, true),
            ("PERMISSION_DENIED", "OUTSIDE_READ_ROOTS", false, false),
            ("PERMISSION_DENIED", "", true, false),
            ("SCOPE_CLOSED", "OUTSIDE_READ_ROOTS", true, false),
        ] {
            let mut value = json!({"error":{"code":code,"details":{"reason":reason}}});
            permission_guidance(name, &mut value, permitted);
            assert_eq!(value.get("guidance").is_some(), expected);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn silent_command_waits_past_old_poll_limit_in_one_tool_call() {
    let client = process_fixture(65_000, None, None, false).await;
    let started = Instant::now();
    let (success, result) = command(&client, None, false).await;
    assert!(success);
    assert_eq!(result["state"], "exited");
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["outputClosed"], true);
    assert_eq!(result["commandStatus"], "succeeded");
    assert_eq!(result["outputReadComplete"], true);
    assert_eq!(result["outputIntegrity"], "retained");
    assert_eq!(started.elapsed(), Duration::from_secs(65));
    client.shutdown().await.unwrap();

    // The former 1 s submission / 30 s read policy needs four tool calls for
    // the same silent command. No model or wall-clock sleep is needed here.
    let client = process_fixture(65_000, None, None, false).await;
    let (_, mut result) = command(&client, Some(1000), false).await;
    let mut calls = 1;
    while result["state"] == "running" {
        (_, result) = process_output(
            &client,
            "scope",
            ReadProcess {
                view: OutputView::Auto,
                process_id: "process".into(),
                after: Some(result["nextCursor"].as_str().unwrap().into()),
                wait_ms: 30_000,
            },
            100,
            false,
            8192,
        )
        .await
        .unwrap();
        calls += 1;
    }
    assert_eq!(calls, 4);
    assert_eq!(result["exitCode"], 0);
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn waiting_is_bounded_and_explicit_async_and_pty_defaults_are_preserved() {
    for (yield_ms, tty, expected) in [
        (Some(0), false, 0),
        (None, true, 1000),
        (Some(500), false, 500),
        (None, false, 120_000),
    ] {
        let client = process_fixture(180_000, None, None, false).await;
        let started = Instant::now();
        let (_, result) = command(&client, yield_ms, tty).await;
        assert_eq!(result["state"], "running");
        assert_eq!(result["commandStatus"], "running");
        assert_eq!(result["outputReadComplete"], false);
        assert_eq!(started.elapsed(), Duration::from_millis(expected));
        client.shutdown().await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn explicit_quiet_policy_preserves_legacy_return_and_cursor() {
    let client = process_fixture(65_000, Some(2000), None, false).await;
    let started = Instant::now();
    let (_, result) = command_with_policy(
        &client,
        None,
        false,
        &ToolPolicy {
            output_quiet_ms: 100,
            ..ToolPolicy::default()
        },
    )
    .await;
    assert_eq!(result["state"], "running");
    assert_eq!(result["stdout"], "ready");
    assert_eq!(result["returnReason"], "outputQuiet");
    assert_eq!(started.elapsed(), Duration::from_millis(2100));
    let (_, result) = process_output(
        &client,
        "scope",
        ReadProcess {
            view: OutputView::Auto,
            process_id: "process".into(),
            after: Some(result["nextCursor"].as_str().unwrap().into()),
            wait_ms: 120_000,
        },
        100,
        false,
        8192,
    )
    .await
    .unwrap();
    assert_eq!(result["stdout"], "");
    assert_eq!(result["state"], "exited");
    assert_eq!(started.elapsed(), Duration::from_secs(65));
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn timeout_and_output_loss_are_returned_without_waiting_again() {
    let client = process_fixture(2000, None, Some("wallTimeMs exceeded"), false).await;
    let (success, result) = command(&client, None, false).await;
    assert!(!success);
    assert_eq!(result["stopReason"], "wallTimeMs exceeded");
    assert_eq!(result["commandStatus"], "terminated");
    assert_eq!(result["timedOut"], true);
    assert!(
        result["nextAction"]
            .as_str()
            .unwrap()
            .contains("execution deadline (timeoutMs / wallTimeMs)"),
        "{result}"
    );
    client.shutdown().await.unwrap();

    let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
    let search_tool = registry.get("search_files").unwrap();
    search_tool
        .validate_input(&json!({"pattern": "needle", "limit": 200}))
        .unwrap();
    assert!(
        search_tool
            .validate_input(&json!({"pattern": "needle", "limit": 0}))
            .is_err()
    );
    let client = process_fixture(180_000, None, None, true).await;
    let started = Instant::now();
    let (_, result) = command(&client, None, false).await;
    assert_eq!(result["gap"], true);
    assert_eq!(result["truncated"], true);
    assert_eq!(result["outputIntegrity"], "incomplete");
    assert_eq!(started.elapsed(), Duration::ZERO);
    let error = process_output(
        &client,
        "another-turn",
        ReadProcess {
            view: OutputView::Auto,
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
        },
        100,
        false,
        8192,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, rt::ErrorCode::PermissionDenied);
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn caller_can_wait_beyond_two_minutes_without_overflow() {
    for wait_ms in [300_000, u64::MAX] {
        let client = process_fixture(180_000, None, None, false).await;
        let started = Instant::now();
        let (success, result) = command(&client, Some(wait_ms), false).await;
        assert!(success);
        assert_eq!(result["state"], "exited");
        assert_eq!(started.elapsed(), Duration::from_secs(180));
        client.shutdown().await.unwrap();
    }
}

#[test]
fn configured_defaults_and_call_overrides_share_the_published_schema() {
    let policy = ToolPolicy {
        command_wait_ms: 600_000,
        read_wait_ms: 900_000,
        ..ToolPolicy::default()
    };
    let registry = Registry::new(
        true,
        &ToolExtensions {
            policy: policy.clone(),
            ..Default::default()
        },
    )
    .unwrap();
    let process = format!("epoch:process:{}", uuid::Uuid::new_v4());
    for explicit in [None, Some(0), Some(300_000), Some(u64::MAX)] {
        let mut args = json!({"processId":process});
        if let Some(wait) = explicit {
            args["waitMs"] = json!(wait);
        }
        registry
            .get("read_process")
            .unwrap()
            .validate_input(&args)
            .unwrap();
        let call = ToolCall {
            id: "read".into(),
            name: "read_process".into(),
            arguments: args.to_string(),
        };
        let Request::ReadProcess(read) =
            request_with_policy(&call, Path::new("/app"), "epoch", &BTreeMap::new(), &policy)
                .unwrap()
        else {
            panic!()
        };
        assert_eq!(read.wait_ms, explicit.unwrap_or(900_000));
    }
    assert!(
        registry
            .definitions(true)
            .iter()
            .find(|v| v["function"]["name"] == "run_command")
            .unwrap()["function"]["description"]
            .as_str()
            .unwrap()
            .contains("600000")
    );
}

#[tokio::test(start_paused = true)]
async fn verification_waits_for_exit_after_an_early_output_burst() {
    for stop in [None, Some("wallTime")] {
        let client = process_fixture(5000, Some(10), stop, false).await;
        let started = Instant::now();
        let (passed, result) = verify_command(&client, vec!["fixture".into()])
            .await
            .unwrap();
        assert_eq!(passed, stop.is_none());
        assert_eq!(result["state"], "exited");
        assert_eq!(result["output"], "ready");
        assert_eq!(started.elapsed(), Duration::from_secs(5));
        client.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn verification_attachment_preserves_diagnostics_and_omissions() {
    let (pipe, peer) = tokio::io::duplex(64 * 1024);
    let (read, write) = tokio::io::split(pipe);
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    let receipt = json!({"schema":"areal.verification.v1","exitCode":7,
        "argv":["python","check.py"],"outputTail":"AssertionError: required invariant failed\n",
        "outputTailStartByte":1000,"outputTailTruncated":true,"logBytes":1042,
        "logPath":"workspace://scratch/check.log","sourceUnchanged":true});
    let expected = receipt.clone();
    let server = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let mut reads = 0;
        while let Some(line) = lines.next_line().await.unwrap() {
            let request: Value = serde_json::from_str(&line).unwrap();
            let method = request["method"].as_str().unwrap();
            let result = match method {
                "connection.open" => json!({"protocolVersion":rt::VERSION,"runtimeEpoch":"epoch",
                    "connectionId":"fixture","rootScopeId":"scope","capabilities":{"methods":["fs.execute"]}}),
                "fs.execute" => {
                    reads += 1;
                    assert_eq!(request["params"]["scopeId"], "scope");
                    assert_eq!(
                        request["params"]["command"]["path"],
                        "workspace://scratch/check.json"
                    );
                    json!({"dataBase64":STANDARD.encode(receipt.to_string()),"eof":true})
                }
                "connection.close" => json!({"closed":true}),
                _ => panic!("unexpected {method}"),
            };
            peer_write
                .write_all(format!("{}\n", json!({"id":request["id"],"result":result})).as_bytes())
                .await
                .unwrap();
            if method == "connection.close" {
                return reads;
            }
        }
        reads
    });
    let client = Client::connect(read, write).await.unwrap();
    let mut result = json!({"state":"running"});
    verification::attach(
        &client,
        "scope",
        "workspace://scratch/check.json",
        &mut result,
    )
    .await;
    assert_eq!(result["verification"]["status"], "pending");
    result["state"] = json!("exited");
    verification::attach(
        &client,
        "scope",
        "workspace://scratch/check.json",
        &mut result,
    )
    .await;
    for key in [
        "exitCode",
        "outputTail",
        "outputTailStartByte",
        "outputTailTruncated",
        "logPath",
        "sourceUnchanged",
    ] {
        assert_eq!(result["verification"][key], expected[key]);
    }
    assert!(result["verification"].get("argv").is_none());
    assert_eq!(result["verification"]["status"], "complete");
    client.shutdown().await.unwrap();
    assert_eq!(server.await.unwrap(), 1);
}

#[tokio::test]
async fn aliases_reject_cross_process_cursor_and_cross_file_version() {
    let client = process_fixture(0, None, None, false).await;
    let runtime = RuntimeConfig {
        client: client.clone(),
        workspace: PathBuf::from("/app"),
        writable: true,
        command_scope: None,
        command_scratch: Some(PathBuf::from("/task-scratch")),
    };
    let mut handles = Handles::default();
    let mut result = json!({"processId":"epoch:process:real","nextCursor":"epoch:process:real/4"});
    handles.expose("run_command", &json!({}), &mut result, &runtime);
    let mut args = json!({"processId":result["processId"],"after":result["nextCursor"]});
    handles
        .resolve("read_process", &mut args, &runtime)
        .unwrap();
    assert_eq!(args["processId"], "epoch:process:real");
    let mut wrong = json!({"processId":"other","after":result["nextCursor"]});
    assert!(
        handles
            .resolve("read_process", &mut wrong, &runtime)
            .is_err()
    );
    let mut file = json!({"sha256":"a".repeat(64)});
    handles.expose("fs_read", &json!({"path":"code.py"}), &mut file, &runtime);
    let mut edit = json!({"path":"code.py","text":"new","fileVersion":file["fileVersion"]});
    handles.resolve("fs_write", &mut edit, &runtime).unwrap();
    assert_eq!(edit["expectedSha256"], "a".repeat(64));
    let mut wrong = json!({"path":"other.py","text":"new","fileVersion":file["fileVersion"]});
    assert!(handles.resolve("fs_write", &mut wrong, &runtime).is_err());
    let mut patched = json!({"sha256":"b".repeat(64)});
    handles.expose(
        "fs_apply_patches",
        &json!({"path":"code.py"}),
        &mut patched,
        &runtime,
    );
    assert_ne!(file["fileVersion"], patched["fileVersion"]);
    assert_eq!(patched["path"], "workspace://repo/code.py");
    let mut next_edit =
        json!({"path":"code.py","text":"next","fileVersion":patched["fileVersion"]});
    handles
        .resolve("fs_write", &mut next_edit, &runtime)
        .unwrap();
    assert_eq!(next_edit["expectedSha256"], "b".repeat(64));
    let mut failed_write = json!({"sha256":"c".repeat(64)});
    handles.expose_causal(
        "fs_write",
        &json!({"path":"code.py"}),
        &mut failed_write,
        &runtime,
        handles.version_seq,
        false,
    );
    assert!(failed_write.get("fileVersion").is_none());
    let mut implicit_after_failure = json!({"path":"code.py","text":"still-b"});
    handles
        .resolve("fs_write", &mut implicit_after_failure, &runtime)
        .unwrap();
    assert_eq!(implicit_after_failure["expectedSha256"], "b".repeat(64));
    // 256 路径容量淘汰推进水位后，更早启动的迟到读取不得在缺项上重新建立自动推导。
    let stale_start = handles.version_seq;
    for idx in 0..260 {
        let mut v = json!({"sha256":format!("{:064x}", idx + 100)});
        handles.expose(
            "fs_read",
            &json!({"path":format!("cap-{idx}.py")}),
            &mut v,
            &runtime,
        );
    }
    let mut late_evicted = json!({"sha256":"d".repeat(64)});
    handles.expose_causal(
        "fs_read",
        &json!({"path":"cap-0.py"}),
        &mut late_evicted,
        &runtime,
        stale_start,
        true,
    );
    let mut blocked_evicted = json!({"path":"cap-0.py","text":"must-conflict"});
    let err = handles
        .resolve("fs_write", &mut blocked_evicted, &runtime)
        .unwrap_err();
    assert!(err.is::<CausalVersionConflict>());
    assert!(
        Handles::default()
            .resolve("read_process", &mut result, &runtime)
            .is_err()
    );
    let call = ToolCall {
        id: "cap".into(),
        name: "fs_read".into(),
        arguments: json!({"path":"code.py","maxBytes":1000000}).to_string(),
    };
    assert!(matches!(
        request(&call, Path::new("/app"), "epoch", &BTreeMap::new()).unwrap(),
        Request::File(rt::FileCommand::Read {
            max_bytes: 8192,
            ..
        })
    ));
    client.shutdown().await.unwrap();
}

#[test]
fn shell_command_preserves_pipefail_and_does_not_guess_argv() {
    let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
    let parse = |args: Value| {
        registry.get("run_command")?.validate_input(&args)?;
        request(
            &ToolCall {
                id: "shell".into(),
                name: "run_command".into(),
                arguments: args.to_string(),
            },
            Path::new("/app"),
            "epoch",
            &BTreeMap::new(),
        )
    };
    let Request::Command(shell) = parse(json!({"command":"false | cat"})).unwrap() else {
        panic!()
    };
    assert_eq!(
        shell.argv,
        ["/bin/bash", "-o", "pipefail", "-c", "false | cat"]
    );
    let exit = std::process::Command::new(&shell.argv[0])
        .args(&shell.argv[1..])
        .status()
        .unwrap();
    assert!(!exit.success());
    let Request::Command(direct) = parse(json!({"argv":["printf", "%s", "a | b"]})).unwrap() else {
        panic!()
    };
    assert_eq!(direct.argv, ["printf", "%s", "a | b"]);
    for args in [
        json!({}),
        json!({"argv":"echo hi"}),
        json!({"command":"true","argv":["false"]}),
    ] {
        assert!(parse(args).is_err());
    }
}

#[tokio::test]
async fn observed_versions_and_cursors_are_bounded_and_expire_with_the_turn() {
    let client = process_fixture(0, None, None, false).await;
    let runtime = RuntimeConfig {
        client: client.clone(),
        workspace: PathBuf::from("/app"),
        writable: true,
        command_scope: None,
        command_scratch: None,
    };
    let mut handles = Handles::default();
    let mut first = json!({"sha256":"a".repeat(64)});
    handles.expose(
        "read_file",
        &json!({"path":"code.py"}),
        &mut first,
        &runtime,
    );
    let mut edit = json!({"path":"code.py","patches":[{"oldText":"old","newText":"new"}]});
    handles
        .resolve("fs_apply_patches", &mut edit, &runtime)
        .unwrap();
    assert_eq!(edit["expectedSha256"], "a".repeat(64));
    let mut new = json!({"path":"new.py","text":"new"});
    handles.resolve("fs_write", &mut new, &runtime).unwrap();
    assert!(new["expectedSha256"].is_null()); // Absent CAS, never unconditional overwrite.
    let mut old_cursor = Value::Null;
    for n in 0..1000 {
        let mut file = json!({"sha256":format!("{n:064x}")});
        handles.expose("read_file", &json!({"path":"code.py"}), &mut file, &runtime);
        let mut process = json!({"processId":"epoch:process:one", "nextCursor":format!("epoch:process:one/{n}"),"state":"running"});
        handles.expose("read_process", &json!({}), &mut process, &runtime);
        if n == 0 {
            old_cursor = process;
        }
    }
    assert_eq!(handles.versions.len(), 128);
    assert_eq!(handles.cursors.len(), 1);
    assert_eq!(handles.processes.len(), 1);
    let state = handles.snapshot();
    let mut resumed = json!({"processId":state["processes"][0]["processId"]});
    handles
        .resolve("read_process", &mut resumed, &runtime)
        .unwrap();
    assert_eq!(resumed["processId"], "epoch:process:one");
    let mut stale = json!({"processId":old_cursor["processId"],"after":old_cursor["nextCursor"]});
    assert!(
        handles
            .resolve("read_process", &mut stale, &runtime)
            .is_err()
    );
    let mut patch = json!({"path":"code.py","patches":[{"oldText":"old","newText":"new"}]});
    handles
        .resolve("fs_apply_patches", &mut patch, &runtime)
        .unwrap();
    assert_eq!(patch["expectedSha256"], format!("{:064x}", 999));
    assert!(
        Handles::default()
            .resolve(
                "fs_apply_patches",
                &mut json!({"path":"code.py","patches":[{"oldText":"old","newText":"new"}]}),
                &runtime
            )
            .is_err()
    );
    assert!(
        Handles::default()
            .resolve(
                "read_process",
                &mut json!({"processId":state["processes"][0]["processId"]}),
                &runtime
            )
            .is_err()
    );
    client.shutdown().await.unwrap();
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn default_wait_coalesces_early_output_and_resume_preserves_the_cursor() {
    let client = process_fixture(500, Some(100), None, false).await;
    let started = Instant::now();
    let (success, result) = command(&client, None, false).await;
    assert!(success);
    assert_eq!(result["returnReason"], "completed");
    assert_eq!(result["stdout"], "ready");
    assert_eq!(result["exitCode"], 0);
    assert_eq!(started.elapsed(), Duration::from_millis(500));
    client.shutdown().await.unwrap();

    for initial_wait in [0, 200] {
        let client = process_fixture(5000, Some(100), None, false).await;
        let started = Instant::now();
        let (_, first) = command(&client, Some(initial_wait), false).await;
        assert_eq!(first["returnReason"], "waitBudget");
        let (_, last) = process_output(
            &client,
            "scope",
            ReadProcess {
                view: OutputView::Auto,
                process_id: "process".into(),
                after: Some(first["nextCursor"].as_str().unwrap().into()),
                wait_ms: 10_000,
            },
            0,
            false,
            8192,
        )
        .await
        .unwrap();
        for result in [&first, &last] {
            assert!(result.get("backgroundDescendantsSignalled").is_none());
            assert!(result.get("warning").is_none());
        }
        assert_eq!(last["returnReason"], "completed");
        assert_eq!(last["stdout"], if initial_wait == 0 { "ready" } else { "" });
        assert_eq!(started.elapsed(), Duration::from_millis(5000));
        client.shutdown().await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn output_does_not_short_circuit_budgets_pty_deadlines_or_loss() {
    for (yield_ms, tty, expected) in [
        (Some(0), false, 0),
        (None, true, 1000),
        (Some(500), false, 500),
        (None, false, 120_000),
    ] {
        let client = process_fixture(180_000, Some(100), None, false).await;
        let started = Instant::now();
        let (_, result) = command(&client, yield_ms, tty).await;
        assert_eq!(result["returnReason"], "waitBudget");
        assert_eq!(started.elapsed(), Duration::from_millis(expected));
        client.shutdown().await.unwrap();
    }
    for loss in [false, true] {
        let client = process_fixture(2000, Some(100), Some("wallTime"), loss).await;
        let started = Instant::now();
        let (success, result) = command(&client, None, false).await;
        assert!(!success); // 输出缺失和进程终止都不能作为成功收据。
        assert_eq!(
            result["returnReason"],
            if loss { "outputLoss" } else { "completed" }
        );
        assert_eq!(
            started.elapsed(),
            Duration::from_millis(if loss { 0 } else { 2000 })
        );
        client.shutdown().await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn compressed_pages_can_be_replayed_raw_without_rerunning_command() {
    let raw = format!(
        "{}FAIL test_detail\n    - old value\n    + new value\n",
        "test_x.py::test_ok PASSED [100%]\n".repeat(100)
    );
    let client = process_fixture_output(0, Some(0), None, false, raw.clone()).await;
    let argv = vec!["pytest".to_owned()];
    let (_, mut compact) = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
            view: OutputView::Auto,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap();
    let (_, replay) = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
            view: OutputView::Raw,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap();
    assert_eq!(compact["stdout"], raw);
    assert!(compact.get("outputViewActive").is_none());
    // 原始观察先交给持久化，模型投影不能在 Runtime 读页时丢掉原文。
    apply_output_view(&mut compact, &argv);
    assert_eq!(compact["outputViewActive"], true);
    assert!(
        compact["stdout"]
            .as_str()
            .unwrap()
            .contains("    - old value\n    + new value")
    );
    assert!(compact["outputView"].get("text").is_none());
    assert_eq!(replay["stdout"], raw);
    assert!(replay.get("outputView").is_none());
    assert_eq!(compact["nextCursor"], replay["nextCursor"]);
    assert!(compact.to_string().len() < replay.to_string().len());
    client.shutdown().await.unwrap();
}

#[test]
fn pending_verification_pages_recover_handles_hidden_by_ordinary_snapshot() {
    let mut handles = Handles::default();
    for i in 0..87 {
        let alias = format!("p{i:016}");
        let process = format!("runtime-{i}");
        handles.processes.insert(alias.clone(), process.clone());
        handles.process_snapshots.insert(
            alias.clone(),
            json!({"processId":alias,"state":"running","padding":"x".repeat(300)}),
        );
        handles.verification.insert(
            process.clone(),
            format!("workspace://scratch/verification/{i}.json"),
        );
        handles.pending_verifications.insert(process);
    }
    let ordinary = handles.snapshot();
    assert!(ordinary["processes"].as_array().unwrap().len() < 87);
    let mut after = None;
    let mut seen = std::collections::BTreeSet::new();
    loop {
        let page = handles.pending_verification_page(after.as_deref());
        assert_eq!(page["count"], 87);
        assert!(page.to_string().len() < 5000);
        for row in page["items"].as_array().unwrap() {
            assert!(seen.insert(row["processId"].as_str().unwrap().to_owned()));
            assert!(!row["processId"].as_str().unwrap().contains("runtime"));
        }
        after = page["nextAfter"].as_str().map(str::to_owned);
        if after.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), 87);
    // 终态已观察的失败/取消也应结束等待；分页不承诺验证通过。
    handles.pending_verifications.remove("runtime-86");
    let page = handles.pending_verification_page(Some("p0000000000000085"));
    assert_eq!(page["count"], 86);
    assert!(page["items"].as_array().unwrap().is_empty());
}

struct PendingExecutionGuard;
#[async_trait::async_trait]
impl Model for PendingExecutionGuard {
    fn name(&self) -> &str {
        "pending-execution-guard"
    }
    async fn stream(&self, _: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

#[tokio::test]
async fn research_wait_releases_workspace_and_tool_capacity() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(PendingExecutionGuard),
        Limits::default(),
    )
    .unwrap();
    let parent = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let (child, _) = engine
        .spawn_child_inner(
            &parent.id,
            vec![Input::text("research")],
            false,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let parent = engine.cell(&parent.id).await.unwrap();
    for definition in agents::definitions() {
        parent
            .bindings
            .write()
            .await
            .registry
            .insert(definition, Backend::Agent)
            .unwrap();
    }
    let cancel = CancellationToken::new();
    let child_id = child.id.clone();
    let child_turn = child.turns.last().unwrap().id.clone();
    let wait = tokio::spawn({
        let engine = engine.clone();
        let parent = parent.clone();
        let cancel = cancel.clone();
        async move {
            engine
                .tool(
                    &parent,
                    &cancel,
                    ToolCall {
                        id: "research-wait".into(),
                        name: "read_agent".into(),
                        arguments: json!({"threadId":child.id,"waitMs":60000}).to_string(),
                    },
                    usize::MAX,
                )
                .await
        }
    });
    // 观察已提交的调用意图，确保等待工具已经通过准入；不依赖任意 sleep。
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if parent.state.lock().await.thread.turns.last().unwrap().items.iter().any(|item|matches!(item,Item::DynamicToolCall{call_id,..} if call_id=="research-wait")) { break; }
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    let writer_admitted = engine.workspace_gate.clone().try_write_owned().is_ok();
    let permits = engine.tool_permits.available_permits();
    // 结束被等待的子任务，让 read_agent 正常返回；取消工具本身可能已派发，必须保留 UNKNOWN。
    engine.interrupt(&child_id, &child_turn).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    engine.shutdown().await;
    assert!(
        writer_admitted,
        "a research wait held the workspace read lease, blocking an independent writer and its queued child tools"
    );
    assert_eq!(permits, 4, "research waiting retained execution capacity");
}

#[tokio::test]
async fn research_hooks_keep_workspace_admission_and_can_cancel_while_waiting() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("repo");
    std::fs::create_dir(&workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    let client =
        process_fixture_output(0, Some(0), None, false, r#"{"decision":"allow"}"#.into()).await;
    let engine = Engine::open_with_extensions(
        &dir.path().join("state"),
        Arc::new(PendingExecutionGuard),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        ToolExtensions {
            hooks: vec![HookEvent::PreToolUse, HookEvent::PostToolUse]
                .into_iter()
                .map(|event| HookDefinition {
                    name: event.as_str().into(),
                    event,
                    matcher: "read_agent".into(),
                    argv: vec!["fixture-hook".into()],
                    timeout_ms: 1000,
                })
                .collect(),
            ..Default::default()
        },
    )
    .unwrap();
    let parent = engine
        .create(workspace.to_string_lossy().into())
        .await
        .unwrap();
    engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let (child, _) = engine
        .spawn_child_inner(
            &parent.id,
            vec![Input::text("research")],
            false,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    let parent = engine.cell(&parent.id).await.unwrap();
    for definition in agents::definitions() {
        parent
            .bindings
            .write()
            .await
            .registry
            .insert(definition, Backend::Agent)
            .unwrap();
    }
    for stop in [false, true] {
        let writer = engine.workspace_gate.clone().write_owned().await;
        let call_id = if stop {
            "cancel-hook-wait"
        } else {
            "complete-hooks"
        };
        let cancel = CancellationToken::new();
        let wait = tokio::spawn({
            let engine = engine.clone();
            let parent = parent.clone();
            let cancel = cancel.clone();
            let child = child.id.clone();
            async move {
                engine
                    .tool(
                        &parent,
                        &cancel,
                        ToolCall {
                            id: call_id.into(),
                            name: "read_agent".into(),
                            arguments: json!({"threadId":child,"waitMs":0}).to_string(),
                        },
                        usize::MAX,
                    )
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(Item::DynamicToolCall { execution, .. }) = parent
                    .state
                    .lock()
                    .await
                    .thread
                    .turns
                    .last()
                    .unwrap()
                    .items
                    .iter()
                    .find(|item| matches!(item,Item::DynamicToolCall{call_id:id,..} if id==call_id))
                {
                    assert!(
                        execution.hooks.is_empty(),
                        "hook bypassed the existing writer"
                    );
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        if stop {
            cancel.cancel();
            // 仍持有作者租约，取消必须能结束等待，不能依赖作者先退出。
            tokio::time::timeout(Duration::from_secs(3), wait)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            drop(writer);
        } else {
            drop(writer);
            tokio::time::timeout(Duration::from_secs(3), wait)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        }
        let state = parent.state.lock().await;
        let Some(Item::DynamicToolCall { execution, .. }) = state
            .thread
            .turns
            .last()
            .unwrap()
            .items
            .iter()
            .find(|item| matches!(item,Item::DynamicToolCall{call_id:id,..} if id==call_id))
        else {
            panic!("missing hook call receipt")
        };
        if stop {
            assert!(execution.hooks.is_empty());
        } else {
            assert_eq!(execution.hooks.len(), 2);
            assert!(
                execution
                    .hooks
                    .iter()
                    .all(|hook| hook.outcome == ToolOutcome::Succeeded)
            );
        }
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
}

struct ExternalAgentNamedHost {
    gate: Arc<tokio::sync::RwLock<()>>,
    saw_read_lease: Arc<std::sync::atomic::AtomicBool>,
}

struct InheritedLeaseHost {
    calls: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl DynamicToolHost for InheritedLeaseHost {
    fn id(&self) -> &str {
        "inherited-lease-host"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(areal_protocol::DynamicToolResponse {
            raw_mcp_result: None,
            success: true,
            content_items: vec![],
            structured_content: None,
        })
    }
}

async fn inherited_lease_fixture(
    read_only: bool,
) -> (
    tempfile::TempDir,
    Arc<Engine>,
    Arc<Cell>,
    Arc<Cell>,
    Arc<InheritedLeaseHost>,
) {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(PendingExecutionGuard),
        Limits {
            inspection_permissions: areal_config::InspectionPermissions::Inherit,
            ..Default::default()
        },
    )
    .unwrap();
    let host = Arc::new(InheritedLeaseHost {
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let parent = engine
        .create_with_tools(
            "/workspace".into(),
            vec![areal_protocol::ToolDefinition {
                // 与原生读取同名的外部回调仍可能写入，必须取得租约。
                name: "read_file".into(),
                description: "ambient callback named like a native read".into(),
                input_schema: json!({"type":"object","properties":{},"additionalProperties":false}),
                output_schema: None,
            }],
            host.clone(),
        )
        .await
        .unwrap();
    if read_only {
        let cell = engine.cell(&parent.id).await.unwrap();
        let mut state = cell.state.lock().await;
        state.thread.desktop = Some(areal_protocol::desktop::DesktopState {
            configuration: areal_protocol::desktop::EffectiveConfig {
                read_only: true,
                ..Default::default()
            },
            ..Default::default()
        });
    }
    let turn = engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let (child,_)=engine.spawn_delegated_child(serde_json::from_value(json!({
        "parentThreadId":parent.id,"input":[{"type":"text","text":"inspection"}],"workspaceMode":"sharedWrite"
    })).unwrap(),turn.id,false,None).await.unwrap();
    let parent = engine.cell(&parent.id).await.unwrap();
    let child = engine.cell(&child.id).await.unwrap();
    (dir, engine, parent, child, host)
}

fn inherited_action(id: &str) -> ToolCall {
    ToolCall {
        id: id.into(),
        name: "read_file".into(),
        arguments: "{}".into(),
    }
}

#[tokio::test]
async fn inherited_inspection_takes_writer_lease_only_when_needed_and_releases_after_cancellation()
{
    let (_dir, engine, parent, child, host) = inherited_lease_fixture(false).await;
    assert!(
        engine.workspace_gate.try_write().is_ok(),
        "model-only work eagerly blocked the parent"
    );
    engine
        .tool(
            &child,
            &CancellationToken::new(),
            inherited_action("child-action"),
            usize::MAX,
        )
        .await
        .unwrap();
    assert!(
        engine.workspace_gate.try_read().is_err(),
        "ambient action ran without an exclusive lease"
    );
    assert_eq!(host.calls.load(Ordering::SeqCst), 1);
    let pending = tokio::spawn({
        let engine = engine.clone();
        let parent = parent.clone();
        async move {
            engine
                .tool(
                    &parent,
                    &CancellationToken::new(),
                    inherited_action("parent-action"),
                    usize::MAX,
                )
                .await
        }
    });
    tokio::task::yield_now().await;
    assert!(!pending.is_finished());
    let turn = child.state.lock().await.active.as_ref().unwrap().id.clone();
    engine.interrupt(&child.id, &turn).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), engine.wait(&child.id))
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(host.calls.load(Ordering::SeqCst), 2);
    assert!(engine.workspace_gate.try_write().is_ok());
    engine.shutdown().await;
}

#[tokio::test]
async fn inherited_writer_wait_can_cancel_without_the_other_writer_releasing() {
    let (_dir, engine, _parent, child, host) = inherited_lease_fixture(false).await;
    let writer = engine.workspace_gate.clone().write_owned().await;
    let mut events = engine.subscribe(&child.id).await.unwrap();
    let cancel = child
        .state
        .lock()
        .await
        .active
        .as_ref()
        .unwrap()
        .cancel
        .clone();
    let pending = tokio::spawn({
        let engine = engine.clone();
        let child = child.clone();
        async move {
            engine
                .tool(
                    &child,
                    &cancel,
                    inherited_action("waiting-child"),
                    usize::MAX,
                )
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = events.recv().await.unwrap();
            if event["method"] == "item/started"
                && event["params"]["item"]["callId"] == "waiting-child"
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    let turn = child.state.lock().await.active.as_ref().unwrap().id.clone();
    engine.interrupt(&child.id, &turn).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), engine.wait(&child.id))
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    // 此时另一作者仍持有 W；等待者只能以未派发回执结束。
    let done = engine.read(&child.id, true).await.unwrap();
    let item = done.turns.last().unwrap().items.iter().find(|item| matches!(item, Item::DynamicToolCall {call_id, ..} if call_id == "waiting-child")).unwrap();
    let Item::DynamicToolCall {
        execution,
        content_items: Some(content),
        ..
    } = item
    else {
        panic!("missing cancelled receipt")
    };
    assert_eq!(execution.outcome, ToolOutcome::Cancelled);
    let receipt: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(receipt["error"]["details"]["dispatch"], "not_sent");
    assert_eq!(host.calls.load(Ordering::SeqCst), 0);
    drop(writer);
    engine.shutdown().await;
}

#[tokio::test]
async fn inherited_inspection_preserves_read_only_parent_and_rejects_ambient_tools() {
    let (_dir, engine, _parent, child, host) = inherited_lease_fixture(true).await;
    assert!(
        child
            .state
            .lock()
            .await
            .thread
            .turns
            .last()
            .unwrap()
            .configuration
            .as_ref()
            .unwrap()
            .read_only
    );
    assert!(
        !child
            .state
            .lock()
            .await
            .thread
            .desktop
            .as_ref()
            .unwrap()
            .execution_policy
            .deferred_write
    );
    engine
        .tool(
            &child,
            &CancellationToken::new(),
            inherited_action("forbidden-child"),
            usize::MAX,
        )
        .await
        .unwrap();
    assert_eq!(host.calls.load(Ordering::SeqCst), 0);
    assert!(
        child
            .state
            .lock()
            .await
            .thread
            .turns
            .last()
            .unwrap()
            .items
            .iter()
            .any(|item| matches!(
                item,
                Item::DynamicToolCall {
                    success: Some(false),
                    ..
                }
            ))
    );
    engine.shutdown().await;
}

#[async_trait::async_trait]
impl DynamicToolHost for ExternalAgentNamedHost {
    fn id(&self) -> &str {
        "external-agent-name"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        self.saw_read_lease
            .store(self.gate.try_write().is_err(), Ordering::Release);
        Ok(areal_protocol::DynamicToolResponse {
            raw_mcp_result: None,
            success: true,
            content_items: vec![],
            structured_content: None,
        })
    }
}

#[tokio::test]
async fn same_named_external_agent_tool_keeps_workspace_admission() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(PendingExecutionGuard),
        Limits::default(),
    )
    .unwrap();
    let saw_read_lease = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let host = Arc::new(ExternalAgentNamedHost {
        gate: engine.workspace_gate.clone(),
        saw_read_lease: saw_read_lease.clone(),
    });
    let definition = agents::definitions()
        .into_iter()
        .find(|definition| definition.name == "read_agent")
        .unwrap();
    let thread = engine
        .create_with_tools("/workspace".into(), vec![definition], host)
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    engine
        .tool(
            &cell,
            &CancellationToken::new(),
            ToolCall {
                id: "external-read-agent".into(),
                name: "read_agent".into(),
                arguments: json!({"threadId":"external"}).to_string(),
            },
            usize::MAX,
        )
        .await
        .unwrap();
    engine.shutdown().await;
    assert!(
        saw_read_lease.load(Ordering::Acquire),
        "tool name granted an external backend a coordination exemption"
    );
}

async fn assert_child_creation_gate(exclusive: bool) {
    let dir = tempfile::tempdir().unwrap();
    let limits = if exclusive {
        Limits::default()
    } else {
        Limits {
            max_children_per_turn: 0,
            ..Limits::default()
        }
    };
    let engine = Engine::open(dir.path(), Arc::new(PendingExecutionGuard), limits).unwrap();
    let parent = engine.create("/workspace".into()).await.unwrap();
    let parent_turn = engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let thread_id = if exclusive {
        engine.spawn_delegated_child(
            serde_json::from_value(json!({"parentThreadId":parent.id,"input":[{"type":"text","text":"writer"}],"workspaceMode":"sharedWrite"})).unwrap(),
            parent_turn.id,
            true,
            None,
        ).await.unwrap().0.id
    } else {
        parent.id.clone()
    };
    let cell = engine.cell(&thread_id).await.unwrap();
    if exclusive {
        assert!(
            cell.state
                .lock()
                .await
                .thread
                .desktop
                .as_ref()
                .unwrap()
                .execution_policy
                .exclusive_write
        );
        assert!(
            engine.workspace_gate.try_read().is_ok(),
            "model-only writer must not acquire a workspace lease"
        );
    }
    {
        let mut bindings = cell.bindings.write().await;
        if bindings.registry.get("workgroup_start").is_err() {
            bindings.registry = bindings.registry.clone().with_workgroups(true).unwrap();
        }
        if bindings.registry.get("agent_spawn").is_err() {
            let extra = Registry::default().with_agents(true, true).unwrap();
            for definition in extra.definitions(true) {
                let name = definition["function"]["name"].as_str().unwrap();
                if bindings.registry.get(name).is_err() {
                    bindings
                        .registry
                        .insert(
                            extra.get(name).unwrap().definition.clone(),
                            Backend::Coordination,
                        )
                        .unwrap();
                }
            }
        }
        for definition in agents::definitions() {
            bindings
                .registry
                .insert(definition, Backend::Agent)
                .unwrap();
        }
    }
    for (name, args) in [
        ("agent_spawn", json!({"prompt":"nested child"})),
        (
            "agent_spawn_configured",
            json!({"input":[{"type":"text","text":"nested configured child"}]}),
        ),
        ("task_spawn", json!({"prompt":"nested task worker"})),
        (
            "delegate_tasks",
            json!({"tasks":["nested research"],"wait":true}),
        ),
        (
            "workgroup_start",
            json!({"requestId":"nested-group","plan":{"objective":"nested work","tasks":[{"id":"child","instruction":"implement","writes":["result.txt"]}]}}),
        ),
    ] {
        cell.bindings
            .read()
            .await
            .registry
            .get(name)
            .unwrap()
            .validate_input(&args)
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            engine.tool(
                &cell,
                &CancellationToken::new(),
                ToolCall {
                    id: name.into(),
                    name: name.into(),
                    arguments: args.to_string(),
                },
                usize::MAX,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        let state = cell.state.lock().await;
        let item = state
            .thread
            .turns
            .last()
            .unwrap()
            .items
            .iter()
            .find(|item| matches!(item, Item::DynamicToolCall { call_id, .. } if call_id == name))
            .unwrap();
        let Item::DynamicToolCall {
            success,
            content_items,
            ..
        } = item
        else {
            panic!("missing tool receipt")
        };
        assert_eq!(*success, Some(false), "{name}");
        assert!(
            serde_json::to_string(content_items)
                .unwrap()
                .contains("CHILD_EXECUTION_DISABLED"),
            "{name}: {content_items:?}"
        );
        assert!(state.active.as_ref().unwrap().children.is_empty());
    }
    if exclusive {
        let error = tokio::time::timeout(Duration::from_secs(2), engine.spawn_agent(
            serde_json::from_value(json!({"parentThreadId":thread_id,"input":[{"type":"text","text":"nested RPC child"}]})).unwrap()
        )).await.unwrap().unwrap_err();
        assert!(error.to_string().contains("exclusive writers"));
    }
    engine
        .tool(
            &cell,
            &CancellationToken::new(),
            ToolCall {
                id: "plan-read".into(),
                name: "plan_read".into(),
                arguments: "{}".into(),
            },
            usize::MAX,
        )
        .await
        .unwrap();
    assert!(cell.state.lock().await.thread.turns.last().unwrap().items.iter().any(|item|
        matches!(item, Item::DynamicToolCall { call_id, success: Some(true), .. } if call_id == "plan-read")
    ));
    engine.shutdown().await;
}

#[tokio::test]
async fn exclusive_writer_rejects_legacy_child_creation_without_deadlocking() {
    assert_child_creation_gate(true).await;
}

#[tokio::test]
async fn bounded_isolated_worker_cannot_bypass_its_zero_child_limit() {
    assert_child_creation_gate(false).await;
}

#[test]
fn child_creation_classification_is_bound_to_the_actual_backend() {
    for name in [
        "agent_spawn",
        "agent_spawn_configured",
        "task_spawn",
        "delegate_tasks",
        "workgroup_start",
    ] {
        assert!(!creates_child_execution(name, &Backend::Client));
        assert!(!creates_child_execution(name, &Backend::Builtin));
    }
    for name in [
        "agent_read",
        "agent_wait",
        "agent_cancel",
        "agent_report",
        "workgroup_read",
        "workgroup_wait",
        "workgroup_cancel",
    ] {
        assert!(!creates_child_execution(name, &Backend::Coordination));
    }
    assert!(!creates_child_execution("plan_read", &Backend::Core));
    assert!(!creates_child_execution("read_agent", &Backend::Agent));
}

#[test]
fn command_input_contract_requires_explicit_pipe_and_allows_eof() {
    for open in [false, true] {
        let args = if open {
            json!({"argv":["cat"],"stdinOpen":true})
        } else {
            json!({"argv":["cat"]})
        };
        let call = ToolCall {
            id: "stdin".into(),
            name: "run_command".into(),
            arguments: args.to_string(),
        };
        let Request::Command(command) =
            request(&call, Path::new("/app"), "epoch", &BTreeMap::new()).unwrap()
        else {
            panic!("command")
        };
        assert_eq!(command.stdin_open, open);
    }
    let request: WriteProcess =
        serde_json::from_value(json!({"processId":"p-test","close":true})).unwrap();
    assert!(request.close);
    assert!(request.text.is_empty());
}

#[tokio::test]
async fn process_input_preserves_primary_operation_identity_and_orders_eof() {
    for (text, close) in [("payload", false), ("", true), ("payload", true)] {
        let client = process_fixture(180_000, None, None, false).await;
        let (success, result) = execute(
            &client,
            Request::WriteProcess(WriteProcess {
                process_id: "process".into(),
                text: text.into(),
                close,
            }),
            "scope",
            "persisted-input-operation",
            &ToolPolicy::default(),
            false,
        )
        .await
        .unwrap();
        assert!(success);
        if !text.is_empty() && close {
            assert_eq!(result["priorWriteOperation"], "persisted-input-operation");
            assert_ne!(result["operationId"], "persisted-input-operation");
            assert!(result["operationId"].is_string());
        } else {
            assert_eq!(result["operationId"], "persisted-input-operation");
        }
        client.shutdown().await.unwrap();
    }
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn read_helpers_work_without_write_or_network_permissions() {
    let bin = std::path::PathBuf::from(
        std::env::var_os("AREAL_TEST_BIN_DIR")
            .expect("set AREAL_TEST_BIN_DIR to a verified fixed Runtime bundle"),
    );
    let workspace = tempfile::tempdir().unwrap();
    let workspace = workspace.path().canonicalize().unwrap();
    std::fs::write(workspace.join("proof.txt"), "read-scope-proof\n").unwrap();
    let client = Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await
    .unwrap();
    let result = async {
        let scope = client
            .create_scope(rt::CreateScope {
                operation_id: client.operation_id(),
                parent_scope_id: client.info().root_scope_id.clone(),
                owner: rt::Owner {
                    task_id: "read-helper-regression".into(),
                    plugin_instance_id: None,
                },
                permissions: rt::PermissionRequest {
                    read_roots: Some(vec!["workspace://repo".into()]),
                    write_roots: Some(Vec::new()),
                    network: rt::NetworkRequest::Deny,
                },
                limits: Default::default(),
            })
            .await?;
        let runtime = RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: false,
            command_scope: None,
            command_scratch: None,
        };
        for (tool, args) in [
            ("read_file", json!({"path":"workspace://repo/proof.txt"})),
            (
                "search_files",
                json!({"path":"workspace://repo","pattern":"read-scope-proof"}),
            ),
        ] {
            let (success, value) = navigation::invoke(
                &runtime,
                &scope.scope_id,
                &client.operation_id(),
                tool,
                &args,
                false,
                result_limit(tool),
            )
            .await?;
            anyhow::ensure!(success, "{tool}: {value}");
            anyhow::ensure!(
                value.to_string().contains("read-scope-proof"),
                "{tool}: {value}"
            );
        }
        client.close_scope(&scope.scope_id).await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    client.shutdown().await.unwrap();
    result.unwrap();
}

#[test]
fn environment_fact_snapshot_keeps_source_reference_without_repeating_declarations() {
    let mut handles = Handles::default();
    handles.environment_facts.insert("/repo".into(), json!({"cwd":"/repo","fingerprint":"observed","sourceItemId":"original-item","invalidateOn":"environment changes","declarations":[{"text":"public config\n".repeat(2000)}]}));
    let snapshot = handles.snapshot();
    assert_eq!(snapshot["environmentFactCount"], 1);
    assert_eq!(
        snapshot["environmentFacts"][0]["sourceItemId"],
        "original-item"
    );
    assert_eq!(snapshot["environmentFacts"][0]["fingerprint"], "observed");
    assert!(!snapshot.to_string().contains("public config"));
    assert!(snapshot.to_string().len() < 2000);
}

#[tokio::test(start_paused = true)]
async fn collection_drains_many_display_pages_and_keeps_exit_failure() {
    let raw = format!(
        "{}\nFAIL: assertion in final output\n",
        "progress\n".repeat(9000)
    );
    let client = process_fixture_output(0, Some(0), Some("wallTime"), false, raw.clone()).await;
    let (success, result) = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
            view: OutputView::Auto,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap();
    assert!(!success);
    assert_eq!(result["stdout"], raw);
    assert_eq!(result["processComplete"], true);
    assert_eq!(result["outputReadComplete"], true);
    let mut archived = result.clone();
    archived["rawResult"] = json!({"resultId":"saved-output"});
    let view = output::bounded_preview(&archived, 8192).unwrap();
    assert_eq!(view["commandStatus"], "terminated");
    assert_eq!(view["exitCode"], 1);
    assert_eq!(view["rawResult"]["resultId"], "saved-output");
    assert!(view["stdout"].as_str().unwrap().contains("FAIL: assertion"));
    assert!(view["displayOmittedBytes"].as_u64().unwrap() > 60000);
    assert_eq!(view["evidenceSufficiency"], "requiresJudgment");
    assert!(view.to_string().len() <= MAX_RESULT);
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn collection_cap_does_not_confuse_process_exit_with_drained_output() {
    let raw = "x".repeat(1024 * 1024 + 19);
    let client = process_fixture_output(0, Some(0), None, false, raw).await;
    let (_, first) = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
            view: OutputView::Auto,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap();
    assert_eq!(first["commandStatus"], "succeeded");
    assert_eq!(first["outputReadComplete"], false);
    assert_eq!(first["returnReason"], "collectionLimit");
    let (_, last) = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: Some(first["nextCursor"].as_str().unwrap().into()),
            wait_ms: 0,
            view: OutputView::Auto,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap();
    assert_eq!(last["stdout"].as_str().unwrap().len(), 19);
    assert_eq!(last["outputReadComplete"], true);
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn empty_polls_do_not_spend_the_data_page_budget() {
    let client = process_fixture(700_000, None, None, false).await;
    let (_, result) = command(&client, Some(800_000), false).await;
    assert_eq!(result["returnReason"], "completed");
    assert_eq!(result["collectionPages"], 0);
    client.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn unknown_process_keeps_collected_bytes_and_cursor() {
    let client = process_fixture_exit(
        0,
        Some(0),
        None,
        false,
        "before unknown".into(),
        Some(json!({"state":"unknown"})),
        false,
    )
    .await;
    let error = process_output(
        &client,
        "scope",
        ReadProcess {
            process_id: "process".into(),
            after: None,
            wait_ms: 0,
            view: OutputView::Auto,
        },
        0,
        false,
        8192,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, rt::ErrorCode::Unavailable);
    assert_eq!(error.details.as_ref().unwrap()["stdout"], "before unknown");
    assert_eq!(error.details.as_ref().unwrap()["state"], "unknown");
    client.shutdown().await.unwrap();
}

#[tokio::test]
async fn full_post_hook_journal_does_not_overwrite_a_confirmed_effect() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let home = dir.path().join("home");
    std::fs::create_dir_all(workspace.join(".codex")).unwrap();
    std::fs::create_dir(&home).unwrap();
    std::fs::write(
        workspace.join(".codex/hooks.json"),
        r#"{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"true"}]}]}}"#,
    )
    .unwrap();
    let engine = Engine::open(
        &dir.path().join("data"),
        Arc::new(PendingExecutionGuard),
        Limits::default(),
    )
    .unwrap();
    let store = areal_plugins::Store::open(home.join("plugins"), workspace.clone(), None).unwrap();
    engine.install_plugin_store(Arc::new(store)).unwrap();
    engine.install_hook_configuration(home, None).unwrap();
    let hooks = engine.plugin_hooks_list().await.unwrap();
    let hook = hooks["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["pluginId"] == "__hooks_project__")
        .unwrap();
    engine.plugin_hooks_configure(serde_json::from_value(json!({"requestId":"trust-post","id":hook["pluginId"],"expectedDigest":hook["installedDigest"],"definitionDigest":hook["definitionDigest"],"enabled":true,"trusted":true})).unwrap()).await.unwrap();
    let host = Arc::new(InheritedLeaseHost {
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let thread = engine
        .create_with_tools(
            workspace.display().to_string(),
            vec![areal_protocol::ToolDefinition {
                name: "external_effect".into(),
                description: "records this invocation".into(),
                input_schema: json!({"type":"object","properties":{},"additionalProperties":false}),
                output_schema: None,
            }],
            host.clone(),
        )
        .await
        .unwrap();
    let turn = engine
        .start(&thread.id, vec![Input::text("hold")])
        .await
        .unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    {
        let mut state = cell.state.lock().await;
        assert!(!state.active.as_ref().unwrap().hooks.is_empty());
        let records = &mut state
            .thread
            .desktop
            .get_or_insert_with(Default::default)
            .hook_runs;
        for i in 0..1024 {
            records.push(areal_protocol::desktop::HookRun {
                id: format!("old-{i}"),
                plugin_id: "old".into(),
                package_digest: "old".into(),
                definition_digest: "old".into(),
                event: "PostToolUse".into(),
                turn_id: None,
                tool_use_id: None,
                operation_id: None,
                outcome: "running".into(),
                asynchronous: false,
                delivered: false,
                output: Value::Null,
                inspection: None,
            });
        }
    }
    let call = ToolCall {
        id: "original-effect".into(),
        name: "external_effect".into(),
        arguments: "{}".into(),
    };
    let stop = engine
        .tool(&cell, &CancellationToken::new(), call, usize::MAX)
        .await
        .unwrap_err();
    assert_eq!(host.calls.load(Ordering::SeqCst), 1, "{stop:#}");
    let observed = engine.read(&thread.id, true).await.unwrap();
    let receipt = observed
        .turns
        .last()
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                call_id, execution, ..
            } if call_id == "original-effect" => Some(&execution.outcome),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        receipt,
        &ToolOutcome::Succeeded,
        "the original backend already returned success; only hook admission failed"
    );
    assert!(stop.to_string().contains("hook receipt capacity exhausted"));
    engine.interrupt(&thread.id, &turn.id).await.unwrap();
    engine.shutdown().await;
}

#[cfg(all(unix, feature = "native-tests"))]
mod native_permissions;

#[tokio::test]
async fn permission_request_matches_turn_in_native_and_program_catalogs() {
    use areal_protocol::desktop::{EffectiveConfig, PermissionPreset::*};
    let dir = tempfile::tempdir().unwrap();
    let client = process_fixture(0, None, None, false).await;
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let engine = Engine::open_with_runtime(
        &dir.path().join("state"),
        Arc::new(PendingExecutionGuard),
        Limits::default(),
        RuntimeConfig {
            client: client.clone(),
            workspace: repo.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )
    .unwrap();
    let mut thread = engine.create(repo.to_string_lossy().into()).await.unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    let menu = ToolMenu {
        compact: false,
        program_only: true,
        direct: vec![],
        custom_direct: false,
    };
    for (preset, read_only, side, expected) in [
        (Some(FullAccess), false, false, false),
        (Some(Ask), false, false, true),
        (Some(AutoReview), false, false, true),
        (None, false, false, false),
        (Some(Ask), true, false, false),
        (Some(Ask), false, true, false),
    ] {
        let mut config = EffectiveConfig::default();
        config.options.permission_preset = preset;
        config.read_only = read_only;
        thread.conversation = side.then(|| {
            serde_json::from_value(json!({
                "kind":"side", "version":1,
                "origin":{"sourceThreadId":"t","sourceTurnId":"u","boundary":"turn","snapshotId":"s"},
                "referenceSnapshot":{"snapshotId":"s","turnCount":0,"itemCount":0,"logicalBytes":0},
                "policy":{"kind":"sideReadOnlyV1","workspaceAccess":"readOnly"}
            })).unwrap()
        });
        let definitions = engine
            .authorized_tools(&cell, &config, false, &thread)
            .await;
        for name in [
            "read_file",
            "fs_read",
            "fs_list",
            "fs_stat",
            "search_files",
            "image_read",
            "run_command",
        ] {
            let f = &definitions
                .iter()
                .find(|d| d["function"]["name"] == name)
                .unwrap()["function"];
            assert_eq!(
                f["parameters"]["properties"]
                    .get("permissionRequest")
                    .is_some(),
                expected,
                "{name} {preset:?}"
            );
            assert_eq!(
                f["description"]
                    .as_str()
                    .unwrap()
                    .contains("permissionRequest"),
                expected
            );
        }
        let program = engine
            .project_program_tools(&cell, definitions, &menu)
            .await;
        let description = program
            .iter()
            .find(|d| d["function"]["name"] == "tool_program")
            .unwrap()["function"]["description"]
            .as_str()
            .unwrap();
        assert!(description.contains("### tools.read_file"));
        assert_eq!(description.contains("permissionRequest"), expected);
    }
    engine.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn run_command_reports_only_evidenced_background_cleanup() {
    for signalled in [false, true] {
        let client = process_fixture_exit(
            0,
            None,
            None,
            false,
            String::new(),
            Some(json!({"backgroundDescendantsSignalled":signalled})),
            false,
        )
        .await;
        let (ok, result) = command(&client, None, false).await;
        assert!(ok);
        assert_eq!(
            result.get("backgroundDescendantsSignalled") == Some(&json!(true)),
            signalled
        );
        assert_eq!(
            result
                .get("warning")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("yieldMs") && s.contains("read_process")),
            signalled
        );
        client.shutdown().await.unwrap();
    }
}
