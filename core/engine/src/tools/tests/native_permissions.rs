use super::*;
use std::{collections::VecDeque, process::Stdio};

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
            command_scope: None,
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
    let bin = bundle();
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = tokio::process::Command::new("/usr/bin/python3");
        command.args(["-I","-S","-c","import subprocess,sys; r=subprocess.run(sys.argv[1:]).returncode; sys.exit(r if r>=0 else 128-r)"]).arg(bin.join("areal-runtime"));
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = tokio::process::Command::new(bin.join("areal-runtime"));
    let mut child = command
        .arg("--workspace")
        .arg(&repo)
        .args(["--sandbox-profile", "full-access"])
        .current_dir(&repo)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let client = Client::connect(child.stdout.take().unwrap(), child.stdin.take().unwrap())
        .await
        .unwrap();
    let (engine, model, thread) = configured(&root, &repo, &client, false).await;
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
    let (engine, model, thread) = configured(&root, &repo, &client, true).await;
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
