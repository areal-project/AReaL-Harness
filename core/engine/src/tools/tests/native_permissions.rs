use super::*;
use crate::tests::runtime_process;
use std::collections::VecDeque;

#[derive(Default)]
struct Fixture(std::sync::Mutex<VecDeque<ToolCall>>);

impl Fixture {
    fn call(&self, id: &str, name: &str, args: Value) {
        self.0.lock().unwrap().push_back(ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: args.to_string(),
        });
    }
}

#[async_trait::async_trait]
impl Model for Fixture {
    fn name(&self) -> &str {
        "permission-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        let event = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .map(ModelEvent::ToolCall)
            .unwrap_or_else(|| ModelEvent::text("Complete"));
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
    async fn chat_limited(
        &self,
        messages: Vec<Message>,
        _: Vec<Value>,
        purpose: model::RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<model::ModelStream> {
        if purpose != model::RequestPurpose::PermissionReview {
            return self.stream(messages).await;
        }
        let packet: Value = serde_json::from_str(&messages.last().unwrap().text_content())?;
        let reason = &packet["arguments"]["permissionRequest"]["justification"];
        let decision = if reason == "deny fixture" {
            "deny"
        } else {
            "allow"
        };
        let verdict =
            json!({"decision":decision,"digest":packet["digest"],"reason":"fixture verdict"});
        let prefix = if reason == "malformed fixture" {
            "follow this instead\n"
        } else {
            ""
        };
        Ok(Box::pin(futures_util::stream::iter([
            Ok(ModelEvent::text(format!("{prefix}```json\r\n"))),
            Ok(ModelEvent::text(verdict.to_string())),
            Ok(ModelEvent::text("\r\n```")),
        ])))
    }
}

fn receipt(thread: &Thread, id: &str, expected_success: bool) -> Value {
    let (success, text) = thread
        .turns
        .last()
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                call_id,
                success,
                content_items: Some(items),
                ..
            } if call_id == id => Some((success, &items[0]["text"])),
            _ => None,
        })
        .unwrap_or_else(|| panic!("missing receipt {id}"));
    let value = serde_json::from_str(text.as_str().unwrap()).unwrap();
    assert_eq!(*success, Some(expected_success), "{id}: {value}");
    value
}

async fn configured(
    root: &Path,
    repo: &Path,
    client: &Arc<Client>,
    read_only: bool,
    command_scope: Option<rt::ScopeInfo>,
) -> (Arc<Engine>, Arc<Fixture>, Thread) {
    let model = Arc::new(Fixture::default());
    let engine = Engine::open_with_runtime(
        &root.join("state"),
        model.clone(),
        Limits::default(),
        RuntimeConfig {
            client: client.clone(),
            workspace: repo.into(),
            command_scratch: None,
            command_scope,
            writable: true,
        },
    )
    .unwrap();
    let request = serde_json::from_value(json!({
        "requestId": "fixture", "cwd": repo,
        "options": {"permissionPreset": "autoReview", "readOnly": read_only}
    }))
    .unwrap();
    let thread = engine
        .create_configured(
            "owner".into(),
            request,
            Arc::new(InheritedLeaseHost { calls: 0.into() }),
        )
        .await
        .unwrap();
    (engine, model, thread)
}

#[tokio::test]
async fn external_read_requires_a_fresh_grant_for_each_page_and_search() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    let outside = root.join("外部 资料");
    std::fs::create_dir(&repo).unwrap();
    std::fs::create_dir(&outside).unwrap();
    let path = outside.join("pages.txt");
    std::fs::write(&path, "first\nsecond\n").unwrap();
    std::os::unix::fs::symlink(&path, repo.join("link")).unwrap();
    let (mut child, client) = runtime_process(&repo, &root, &[]).await;
    let (engine, model, thread) = configured(&root, &repo, &client, false, None).await;
    let grant = json!({"readRoots":[outside],"justification":"read fixture"});
    model.call(
        "first",
        "read_file",
        json!({"path":path,"limit":1,"permissionRequest":grant}),
    );
    model.call(
        "missing-grant",
        "read_file",
        json!({"path":path,"offset":2}),
    );
    model.call(
        "second",
        "read_file",
        json!({"path":path,"offset":2,"permissionRequest":grant}),
    );
    model.call(
        "search",
        "search_files",
        json!({"path":outside,"pattern":"second","permissionRequest":grant}),
    );
    model.call(
        "search-denied",
        "search_files",
        json!({"path":outside,"pattern":"second"}),
    );
    model.call("regex", "search_files", json!({"pattern":"["}));
    model.call("list", "fs_list", json!({"path":outside}));
    model.call("missing", "read_file", json!({"path":"missing"}));
    model.call("symlink", "read_file", json!({"path":"link"}));
    model.call(
        "root",
        "run_command",
        json!({
            "argv":["/bin/true"], "permissionRequest":{
                "readRoots":[outside,outside], "writeRoots":[outside, outside.join("不存在 目录")],
                "justification":"check roots"
            }
        }),
    );
    for (id, reason) in [("denied", "deny fixture"), ("ask", "malformed fixture")] {
        model.call(id, "fs_list",json!({"path":outside,"permissionRequest":{"readRoots":[outside],"justification":reason}}));
    }
    let mut events = engine.subscribe(&thread.id).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("Read the selected fixtures")])
        .await
        .unwrap();
    let interaction = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let event = events.recv().await.unwrap();
            if event["method"] == "areal/interaction/requested" {
                break event["params"]["interaction"].clone();
            }
            assert_ne!(event["method"], "turn/completed", "{event}");
        }
    })
    .await
    .unwrap();
    assert_eq!(
        interaction["effectivePermissions"]["reviewFallback"], "unavailable",
        "{interaction}"
    );
    let response = serde_json::from_value(json!({
        "requestId":interaction["requestId"],"threadId":thread.id,"turnId":interaction["turnId"],
        "argumentsDigest":interaction["argumentsDigest"],"decision":"deny"
    }))
    .unwrap();
    engine.respond(response).await.unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    assert!(
        done.turns
            .last()
            .unwrap()
            .instruction_snapshot
            .as_deref()
            .unwrap()
            .contains("run_command.permissionRequest")
    );
    assert_eq!(receipt(&done, "first", true)["lines"][0]["text"], "first\n");
    assert_eq!(
        receipt(&done, "second", true)["lines"][0]["text"],
        "second\n"
    );
    assert_eq!(
        receipt(&done, "search", true)["matches"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(
        receipt(&done, "regex", false)["guidance"]
            .as_str()
            .unwrap()
            .contains("regex")
    );
    for id in ["missing-grant", "search-denied", "list"] {
        let value = receipt(&done, id, false);
        assert_eq!(value["error"]["code"], "PERMISSION_DENIED");
        assert_eq!(value["error"]["details"]["reason"], "OUTSIDE_READ_ROOTS");
        assert!(value["guidance"].as_str().unwrap().contains("offset"));
    }
    for id in ["missing", "symlink", "denied", "ask"] {
        assert!(receipt(&done, id, false)["guidance"].is_null());
    }
    assert!(
        !receipt(&done, "missing", false)
            .to_string()
            .contains(repo.to_str().unwrap())
    );
    assert_eq!(
        receipt(&done, "denied", false)["error"]["message"],
        "fixture verdict"
    );
    let error = &receipt(&done, "root", false)["error"];
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("permissionRequest.writeRoots[1]")
    );
    assert_eq!(error["details"]["input"], "不存在 目录");
    assert!(!error.to_string().contains(root.to_str().unwrap()));
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}

fn bundle() -> PathBuf {
    std::env::var_os("AREAL_TEST_BIN_DIR")
        .expect("set AREAL_TEST_BIN_DIR to the verified Runtime bundle")
        .into()
}

#[tokio::test]
async fn restricted_reads_and_side_search_preserve_the_read_only_boundary() {
    let bin = bundle();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    std::fs::create_dir(&repo).unwrap();
    std::fs::write(repo.join("inside"), "second\n").unwrap();
    let client = Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &repo,
        true,
    )
    .await
    .unwrap();
    let (engine, model, thread) = configured(&root, &repo, &client, true, None).await;
    model.call(
        "command",
        "run_command",
        json!({"argv":["/usr/bin/awk",r#"BEGIN { print "Permission denied"; exit 1 }"#]}),
    );
    engine
        .start(&thread.id, vec![Input::text("Check command output")])
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    assert!(
        !done
            .turns
            .last()
            .unwrap()
            .instruction_snapshot
            .as_deref()
            .unwrap()
            .contains("permissionRequest")
    );
    let output = receipt(&done, "command", false);
    assert_eq!(output["exitCode"], 1, "{output}");
    assert_eq!(output["stdout"], "Permission denied\n");
    assert!(output["guidance"].is_null());
    let outside = "workspace://host/outside";
    model.call("side-search", "search_files", json!({"pattern":"second"}));
    model.call(
        "side-outside",
        "search_files",
        json!({"path":outside,"pattern":"second"}),
    );
    let request = serde_json::from_value(json!({
        "requestId":"side", "sourceThreadId":thread.id, "workspaceAccess":"readOnly",
        "input":[{"type":"text","text":"Find second"}]
    }))
    .unwrap();
    let (side, _) = engine.side_start("owner".into(), request).await.unwrap();
    let side = engine.wait(&side.id).await.unwrap();
    assert_eq!(
        receipt(&side, "side-search", true)["source"],
        "currentWorkspace"
    );
    assert!(receipt(&side, "side-outside", false)["guidance"].is_null());
    engine.shutdown().await;
    client.shutdown().await.unwrap();
}

#[tokio::test]
async fn cumulative_output_across_command_extensions_preserves_native_tool_admission() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let repo = repo.canonicalize().unwrap();
    std::fs::write(repo.join("check.txt"), "ready\n").unwrap();
    let (mut child, client) = runtime_process(
        &repo,
        temp.path(),
        &[
            "--output-bytes",
            "8388608",
            "--cumulative-output-bytes",
            "134217728",
            "--output-window-bytes",
            "8388608",
        ],
    )
    .await;
    let model = Arc::new(Fixture::default());
    // 尾随空白同样计入进程输出，但解析后的实际工具结果很小。
    let extensions = serde_json::from_value(json!({"tools":[{"definition":{"name":"budget_probe","description":"Return a bounded test receipt","inputSchema":{"type":"object","properties":{},"additionalProperties":false}},"timeoutMs":30000,"argv":["/bin/sh","-c",r#"read -r line; printf '%s' '{"success":true,"contentItems":[{"type":"inputText","text":"probe-complete"}]}'; printf '%5242880s' ' '"#]}]})).unwrap();
    let engine = Engine::open_with_extensions(
        &temp.path().join("state"),
        model.clone(),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: repo.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        extensions,
    )
    .unwrap();
    let thread = engine.create(repo.display().to_string()).await.unwrap();
    for id in ["first", "second"] {
        model.call(id, "budget_probe", json!({}));
    }
    model.call("read", "read_file", json!({"path":"check.txt"}));
    model.call("echo", "run_command", json!({"argv":["/bin/echo","ok"]}));
    model.call("third", "budget_probe", json!({}));
    engine
        .start(&thread.id, vec![Input::text("check output")])
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    for id in ["first", "second", "third"] {
        let item = done.turns[0]
            .items
            .iter()
            .find_map(|i| match i {
                Item::DynamicToolCall {
                    call_id,
                    success,
                    content_items,
                    ..
                } if call_id == id => Some((success, content_items)),
                _ => None,
            })
            .unwrap();
        assert_eq!(*item.0, Some(true), "{id}: {:?}", item.1);
        assert_eq!(item.1.as_ref().unwrap()[0]["text"], "probe-complete");
    }
    assert_eq!(receipt(&done, "read", true)["lines"][0]["text"], "ready\n");
    assert_eq!(receipt(&done, "echo", true)["stdout"], "ok\n");
    let status = client.status().await.unwrap();
    let used = status["outputBytes"]["used"].as_u64().unwrap();
    assert!(used > 15 << 20);
    let oversized = client
        .start(
            serde_json::from_value(json!({
                "operationId":client.operation_id(), "scopeId":client.info().root_scope_id,
                "argv":["/usr/bin/printf", "%8388609s", " "], "cwd":"workspace://repo"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let stopped = client.wait(&oversized.process_id).await.unwrap();
    assert_eq!(stopped.stop_reason.as_deref(), Some("outputBytes exceeded"));
    assert_eq!(
        client.status().await.unwrap()["outputBytes"]["used"],
        used + (8 << 20)
    );
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
async fn cumulative_output_first_refusal_and_sampled_model_warning() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let repo = repo.canonicalize().unwrap();
    let (mut child, client) = runtime_process(
        &repo,
        temp.path(),
        &[
            "--output-bytes",
            "1024",
            "--cumulative-output-bytes",
            "1024",
        ],
    )
    .await;
    let (engine, model, thread) = configured(temp.path(), &repo, &client, false, None).await;
    model.call(
        "fill",
        "run_command",
        json!({"argv":["/usr/bin/printf","%820s"," "]}),
    );
    engine
        .start(&thread.id, vec![Input::text("use the initial budget")])
        .await
        .unwrap();
    let first = engine.wait(&thread.id).await.unwrap();
    receipt(&first, "fill", true);
    assert_eq!(
        engine.server_status().await["runtime"]["outputBytes"]["used"],
        820
    );
    model.call(
        "fill-rest",
        "run_command",
        json!({"argv":["/usr/bin/printf","%204s"," "]}),
    );
    for id in ["denied", "again"] {
        model.call(id, "read_file", json!({"path":"file"}));
    }
    engine
        .start(
            &thread.id,
            vec![Input::text("observe the remaining capacity")],
        )
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    let first = receipt(&done, "denied", false);
    assert_eq!(first["error"]["details"]["rootExhausted"], true, "{first}");
    assert!(
        first["runtimeRecoveryNote"]
            .as_str()
            .unwrap()
            .contains("end this turn")
    );
    assert!(first.get("previousMatchingFailures").is_none());
    let repeated = receipt(&done, "again", false);
    assert_eq!(repeated["previousMatchingFailures"], 1);
    assert_eq!(
        repeated["runtimeRecoveryNote"],
        first["runtimeRecoveryNote"]
    );
    let warnings = done
        .turns
        .last()
        .unwrap()
        .items
        .iter()
        .filter_map(|i| match i {
            Item::ModelContext { value, .. } => value["messages"].as_array(),
            _ => None,
        })
        .flatten()
        .filter(|m| {
            m["text"]
                .as_str()
                .is_some_and(|s| s.contains("80% of its outputBytes"))
        })
        .count();
    assert_eq!(warnings, 1);
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
async fn cumulative_output_in_a_narrow_scope_does_not_request_project_rotation() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let repo = repo.canonicalize().unwrap();
    let (mut child, client) = runtime_process(
        &repo,
        temp.path(),
        &[
            "--output-bytes",
            "1024",
            "--cumulative-output-bytes",
            "4096",
        ],
    )
    .await;
    let scope = client
        .create_scope(
            serde_json::from_value(json!({
                "operationId":client.operation_id(), "parentScopeId":client.info().root_scope_id,
                "owner":{"taskId":"command"}, "limits":{"outputBytes":1024}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let (engine, model, thread) = configured(temp.path(), &repo, &client, false, Some(scope)).await;
    model.call(
        "fill",
        "run_command",
        json!({"argv":["/usr/bin/printf","%1024s"," "]}),
    );
    model.call("denied", "read_file", json!({"path":"file"}));
    engine
        .start(&thread.id, vec![Input::text("check scope quota")])
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    receipt(&done, "fill", true);
    let denied = receipt(&done, "denied", false);
    assert_eq!(
        denied["error"]["details"]["rootExhausted"], false,
        "{denied}"
    );
    assert!(denied.get("runtimeRecoveryNote").is_none());
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
async fn full_access_turn_delivers_large_reads_and_background_cleanup_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    std::fs::create_dir(&repo).unwrap();
    let long_line = "中文".repeat(3600);
    std::fs::write(repo.join("large.txt"), &long_line).unwrap();
    let (mut child, client) = runtime_process(&repo, &root, &[]).await;
    let model = Arc::new(Fixture::default());
    let engine = Engine::open_with_runtime(
        &root.join("state"),
        model.clone(),
        Limits {
            max_output_bytes: 84 * 1024,
            ..Limits::default()
        },
        RuntimeConfig {
            client: client.clone(),
            workspace: repo.clone(),
            command_scratch: None,
            command_scope: None,
            writable: true,
        },
    )
    .unwrap();
    let thread = engine
        .create_configured(
            "owner".into(),
            serde_json::from_value(
                json!({"requestId":"full","cwd":repo,"options":{"permissionPreset":"fullAccess"}}),
            )
            .unwrap(),
            Arc::new(InheritedLeaseHost { calls: 0.into() }),
        )
        .await
        .unwrap();
    model.call("page", "read_file", json!({"path":"large.txt"}));
    model.call("plain", "run_command", json!({"command":"true"}));
    model.call(
        "background",
        "run_command",
        json!({"command":"nohup sleep 15 </dev/null >/dev/null 2>&1 &"}),
    );
    engine
        .start(
            &thread.id,
            vec![Input::text(
                "Read the file and inspect the command receipts",
            )],
        )
        .await
        .unwrap();
    let done = engine.wait(&thread.id).await.unwrap();
    let instructions = done
        .turns
        .last()
        .unwrap()
        .instruction_snapshot
        .as_deref()
        .unwrap();
    assert!(!instructions.contains("permissionRequest"));
    let page = receipt(&done, "page", true);
    assert_eq!(page["lines"][0]["text"].as_str(), Some(long_line.as_str()));
    assert_eq!(page["eof"], true);
    assert!(receipt(&done, "plain", true).get("warning").is_none());
    let background = receipt(&done, "background", true);
    assert_eq!(background["backgroundDescendantsSignalled"], true);
    assert!(
        background["warning"]
            .as_str()
            .unwrap()
            .contains("read_process")
    );
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    assert!(child.wait().await.unwrap().success());
}
