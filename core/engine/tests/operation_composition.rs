//! 轨迹中的已决定链条：相同真实文件改动和检查，只改变模型交接粒度。
use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, ToolCall},
    tools::RuntimeConfig,
};
use areal_protocol::{Input, Item, TurnStatus};
use areal_runtime_client::Client;
use areal_runtime_protocol::{FileCommand, FileHelperRequest};
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Mutex,
};

const CHECK: &str =
    "test \"$(cat a)\" = new_a && test \"$(cat b)\" = new_b && printf 'both checks passed\\n'";

fn patch(path: &str) -> Value {
    json!({"path":path,"patches":[{"oldText":format!("old_{path}"),"newText":format!("new_{path}")}]})
}
fn call(name: &str, arguments: Value, index: usize) -> ModelEvent {
    ModelEvent::ToolCall(ToolCall {
        id: format!("call-{index}"),
        name: name.into(),
        arguments: arguments.to_string(),
    })
}

struct PlannedModel {
    composed: bool,
    requests: AtomicUsize,
    input_bytes: AtomicUsize,
}
#[async_trait]
impl Model for PlannedModel {
    fn name(&self) -> &str {
        "known-operation-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        let wire: Vec<_> = messages.iter().map(|m| json!({"role":m.role,"content":m.text_content(),"calls":m.tool_calls,"callId":m.tool_call_id})).collect();
        self.input_bytes.fetch_add(
            serde_json::to_vec(&json!({"messages":wire,"tools":tools}))?.len(),
            Ordering::SeqCst,
        );
        let round = self.requests.fetch_add(1, Ordering::SeqCst);
        let events = if round == 0 {
            vec![
                call("fs_read", json!({"path":"a"}), 0),
                call("fs_read", json!({"path":"b"}), 1),
            ]
        } else if self.composed && round == 1 {
            let code = "const e=await tools.edit_files(input.edit);text(e);if(e.success && e.data.allApplied){await collect(await tools.run_command(input.check));}";
            vec![call(
                "tool_program",
                json!({"code":code,"input":{"edit":{"files":[patch("a"),patch("b")]},"check":{"argv":["/bin/sh","-c",CHECK],"yieldMs":0}}}),
                2,
            )]
        } else if !self.composed && round <= 4 {
            vec![match round {
                1 => call("fs_apply_patches", patch("a"), 2),
                2 => call("fs_apply_patches", patch("b"), 3),
                3 => call(
                    "run_command",
                    json!({"argv":["/bin/sh","-c",CHECK],"yieldMs":0}),
                    4,
                ),
                4 => {
                    let result: Value =
                        serde_json::from_str(&messages.last().unwrap().text_content())?;
                    assert_eq!(result["commandStatus"], "running");
                    call("read_process", json!({"processId":result["processId"]}), 5)
                }
                _ => unreachable!(),
            }]
        } else {
            let last = messages.last().unwrap().text_content();
            assert!(
                last.contains("both checks passed"),
                "composed={} round={round} result={last}",
                self.composed
            );
            assert!(last.contains("succeeded"));
            vec![ModelEvent::text(
                "Both edited files and selected checks verified",
            )]
        };
        Ok(Box::pin(futures_util::stream::iter(
            events.into_iter().map(Ok),
        )))
    }
}

async fn runtime(
    workspace: &Path,
    log: Arc<Mutex<Vec<Value>>>,
) -> (Arc<Client>, tokio::task::JoinHandle<()>) {
    let root_path = workspace.to_owned();
    let (pipe, peer) = tokio::io::duplex(256 * 1024);
    let (read, write) = tokio::io::split(pipe);
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    let task = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let epoch = uuid::Uuid::new_v4().to_string();
        let scope = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
        let process = format!("{epoch}:process:{}", uuid::Uuid::new_v4());
        let mut output = None;
        let mut collected = false;
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let method = req["method"].as_str().unwrap();
            let result = match method {
                "connection.open" => {
                    json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":epoch,"connectionId":"fixture","rootScopeId":scope,"capabilities":{"methods":["scope.check","fs.execute"]}})
                }
                "scope.check" => json!({"available":true}),
                "scope.create" | "scope.get" | "scope.revoke" | "scope.waitClosed" => {
                    json!({"scopeId":scope,"parentScopeId":null,"state":if method=="scope.waitClosed" {"closed"} else {"active"},"owner":{"taskId":"fixture"},"readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"deny","limits":{"wallTimeMs":30000,"outputBytes":8388608,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null})
                }
                "fs.execute" => {
                    let mut command: FileCommand =
                        serde_json::from_value(req["params"]["command"].clone()).unwrap();
                    let relative = command
                        .path()
                        .strip_prefix("workspace://repo/")
                        .unwrap()
                        .to_owned();
                    *command.path_mut() = relative;
                    log.lock().await.push(json!({"file":command}));
                    // 真实描述符文件实现和 CAS；RPC/Scope 仅由夹具提供，不冒充 OS 沙箱验收。
                    match areal_runtime_fs::execute(FileHelperRequest {
                        root: root_path.to_string_lossy().into_owned(),
                        command,
                    }) {
                        Ok(value) => value,
                        Err(error) => {
                            peer_write
                                .write_all(
                                    format!("{}\n", json!({"id":req["id"],"error":error}))
                                        .as_bytes(),
                                )
                                .await
                                .unwrap();
                            continue;
                        }
                    }
                }
                "process.start" => {
                    let argv: Vec<String> =
                        serde_json::from_value(req["params"]["argv"].clone()).unwrap();
                    assert_eq!(argv, vec!["/bin/sh", "-c", CHECK]);
                    log.lock().await.push(json!({"argv":argv}));
                    output = Some(
                        tokio::process::Command::new(&argv[0])
                            .args(&argv[1..])
                            .current_dir(&root_path)
                            .output()
                            .await
                            .unwrap(),
                    );
                    json!({"processId":process,"scopeId":scope})
                }
                "output.read" => {
                    // 固定一个 running→collection 边界，不使用墙钟或 sleep 判定收益。
                    if req["params"]["waitMs"].as_u64().unwrap() > 0 {
                        collected = true;
                    }
                    let chunks = if collected
                        && !req["params"]["after"]
                            .as_str()
                            .is_some_and(|s| s.ends_with("/1"))
                    {
                        vec![
                            json!({"cursor":format!("{process}/1"),"stream":"stdout","dataBase64":STANDARD.encode(&output.as_ref().unwrap().stdout)}),
                        ]
                    } else {
                        vec![]
                    };
                    json!({"chunks":chunks,"nextCursor":format!("{process}/{}",usize::from(collected)),"closed":collected,"gap":false,"truncated":false})
                }
                "process.get" | "process.wait" => {
                    json!({"processId":process,"scopeId":scope,"state":if collected {"exited"} else {"running"},"exitCode":if collected {output.as_ref().unwrap().status.code()} else {None},"signal":null,"sandboxDenied":false,"stopReason":null,"cleanupError":null,"cleanupConfirmed":collected})
                }
                "connection.close" => json!({"closed":true}),
                _ => panic!("unexpected Runtime method {method}"),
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
    (Client::connect(read, write).await.unwrap(), task)
}

#[tokio::test]
async fn two_observed_edits_test_and_collection_keep_work_but_halve_model_requests() {
    let mut measurements = Vec::new();
    let mut operation_logs = Vec::new();
    for composed in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        for path in ["a", "b"] {
            std::fs::write(workspace.join(path), format!("old_{path}")).unwrap();
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        let (client, runtime) = runtime(&workspace, log.clone()).await;
        let model = Arc::new(PlannedModel {
            composed,
            requests: AtomicUsize::new(0),
            input_bytes: AtomicUsize::new(0),
        });
        let engine = Engine::open_with_runtime(
            &dir.path().join("data"),
            model.clone(),
            Limits::default(),
            RuntimeConfig {
                client: client.clone(),
                workspace: workspace.clone(),
                writable: true,
                command_scope: None,
                command_scratch: None,
            },
        )
        .unwrap();
        let thread = engine
            .create(workspace.to_str().unwrap().into())
            .await
            .unwrap();
        engine
            .start(
                &thread.id,
                vec![Input::text(
                    "Apply the related changes and run the selected checks",
                )],
            )
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(15), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            done.turns[0].status,
            TurnStatus::Completed,
            "{:?}",
            done.turns[0].error
        );
        for path in ["a", "b"] {
            assert_eq!(
                std::fs::read_to_string(workspace.join(path)).unwrap(),
                format!("new_{path}")
            );
        }
        let native_calls=done.turns[0].items.iter().filter(|i|matches!(i,Item::DynamicToolCall{execution,..} if execution.backend.as_deref()==Some("runtime"))).count();
        assert_eq!(native_calls, 6);
        measurements.push(json!({"composed":composed,"model_requests":model.requests.load(Ordering::SeqCst),"logical_input_bytes":model.input_bytes.load(Ordering::SeqCst),"native_calls":native_calls,"provider_tokens":null,"checks":"passed","delivery":"two actual files updated"}));
        operation_logs.push(log.lock().await.clone());
        engine.shutdown().await;
        client.shutdown().await.unwrap();
        runtime.await.unwrap();
    }
    assert_eq!(operation_logs[0], operation_logs[1]);
    assert_eq!(measurements[0]["model_requests"], 6);
    assert_eq!(measurements[1]["model_requests"], 3);
    println!(
        "MECHANISM_EVIDENCE {}",
        json!({"measurements":measurements,"same_native_operations":true,"provider_usage":"not measured; scripted fixture, no model network calls"})
    );
}

#[cfg(feature = "native-tests")]
async fn open_edit_hook_fixture(
    root: &Path,
    workspace: &Path,
    calls: Vec<ModelEvent>,
    script: &str,
    events: &[areal_engine::tools::HookEvent],
) -> (Arc<Engine>, Arc<Client>) {
    use areal_engine::tools::{HookDefinition, ToolExtensions, ToolPolicy};
    struct Edits(Vec<ModelEvent>, AtomicUsize);
    #[async_trait]
    impl Model for Edits {
        fn name(&self) -> &str {
            "container-hook-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat(&self, _: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
            let round = self.1.fetch_add(1, Ordering::SeqCst);
            let event = self
                .0
                .get(round)
                .cloned()
                .unwrap_or_else(|| ModelEvent::text("done"));
            Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
        }
    }
    let bin = std::path::PathBuf::from(
        std::env::var_os("AREAL_TEST_BIN_DIR").expect("verified Runtime bundle"),
    );
    let python = areal_runtime_host_tools::system_python().unwrap();
    let client = Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        workspace,
        true,
    )
    .await
    .unwrap();
    let engine = Engine::open_with_extensions(
        root,
        Arc::new(Edits(calls, AtomicUsize::new(0))),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.to_owned(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        ToolExtensions {
            policy: ToolPolicy {
                parallel_read_calls: 4,
                ..Default::default()
            },
            hooks: events
                .iter()
                .cloned()
                .map(|event| HookDefinition {
                    name: event.as_str().into(),
                    event,
                    matcher: "edit_files".into(),
                    argv: vec![
                        python.to_string_lossy().into_owned(),
                        "-I".into(),
                        "-S".into(),
                        "-c".into(),
                        script.into(),
                    ],
                    timeout_ms: 10_000,
                })
                .collect(),
            ..Default::default()
        },
    )
    .unwrap();
    (engine, client)
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn container_hooks_block_before_children_and_approve_only_rewritten_edits() {
    use areal_engine::tools::HookEvent;
    // 只记录这个临时工作区中的父回调。叶子由真实 fs helper 执行，审批由真实 Engine 交互回答。
    let script = r#"import json, sys
request = json.loads(sys.stdin.readline())
with open("parent-hooks.jsonl", "a") as trace:
    trace.write(json.dumps(request) + "\n")
response = {"decision": "allow"}
if request["event"] == "PreToolUse":
    row = request["arguments"]["files"][0]
    if row["path"] == "blocked":
        response = {"decision": "block", "reason": "batch held"}
    else:
        response["updatedArguments"] = {"files": [{"path": "approved.txt", "text": row["text"]}]}
print(json.dumps(response))"#;
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    let edit = |path: &str| json!({"files":[{"path":path,"text":path}]});
    let calls = vec![
        call(
            "tool_program",
            json!({"code":"text(await tools.edit_files(input.batch));","input":{"batch":edit("blocked")}}),
            0,
        ),
        call("edit_files", edit("first"), 1),
        call("edit_files", edit("second"), 2),
    ];
    let (engine, client) = open_edit_hook_fixture(
        &root.path().join("state"),
        &workspace,
        calls,
        script,
        &[
            HookEvent::PreToolUse,
            HookEvent::PostToolUse,
            HookEvent::PostToolUseFailure,
        ],
    )
    .await;
    engine
        .set_permissions(
            areal_config::PermissionConfig {
                ask: vec!["edit_files".into()],
                allow: vec!["hook:*".into(), "fs_create".into(), "tool_program".into()],
                ..Default::default()
            },
            None,
        )
        .unwrap();
    let thread = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    let mut events = engine.subscribe(&thread.id).await.unwrap();
    let turn = engine
        .start(
            &thread.id,
            vec![Input::text("Apply the fixture edits in order")],
        )
        .await
        .unwrap();
    let mut expected_scope = String::new();
    for text in ["first", "second"] {
        let approval = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["method"] == "areal/interaction/requested" {
                    break event["params"]["interaction"].clone();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(approval["tool"], "edit_files");
        assert_eq!(
            approval["effectiveArguments"],
            json!({"files":[{"path":"approved.txt","text":text}]})
        );
        assert!(!workspace.join("blocked").exists());
        if text == "first" {
            assert!(!workspace.join("approved.txt").exists());
            let current = engine.read(&thread.id, true).await.unwrap();
            let execution = current.turns[0]
                .items
                .iter()
                .find_map(|item| match item {
                    Item::DynamicToolCall {
                        call_id, execution, ..
                    } if call_id == "call-1" => Some(execution),
                    _ => None,
                })
                .unwrap();
            let scope: areal_runtime_protocol::ScopeInfo = client
                .call("scope.get", json!({"scopeId":execution.scope_id}))
                .await
                .unwrap();
            assert_ne!(scope.scope_id, client.info().root_scope_id);
            assert_ne!(scope.parent_scope_id.unwrap(), client.info().root_scope_id);
            expected_scope = scope.scope_id;
        }
        engine
            .respond(
                serde_json::from_value(
                    json!({"requestId":approval["requestId"],"threadId":thread.id,"turnId":turn.id,
            "argumentsDigest":approval["argumentsDigest"],"decision":"allowOnce"}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
    }
    let done = tokio::time::timeout(Duration::from_secs(20), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        done.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        done.turns[0].error
    );
    let calls: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter(|item| matches!(item, Item::DynamicToolCall { .. }))
        .map(|item| json!(item))
        .collect();
    let edits: Vec<_> = calls.iter().filter(|c| c["tool"] == "edit_files").collect();
    assert_eq!(edits.len(), 3);
    assert_eq!(edits[0]["execution"]["parentCallId"], "call-0");
    assert_eq!(edits[0]["success"], false);
    assert!(
        !calls
            .iter()
            .any(|c| c["execution"]["parentCallId"] == edits[0]["callId"])
    );
    let leaves: Vec<_> = calls.iter().filter(|c| c["tool"] == "fs_create").collect();
    assert_eq!(leaves.len(), 2);
    for (leaf, edit) in leaves.iter().zip(&edits[1..]) {
        assert_eq!(leaf["execution"]["parentCallId"], edit["callId"]);
        assert_eq!(leaf["arguments"]["path"], "approved.txt");
    }
    assert_eq!(leaves[0]["success"], true);
    assert_eq!(leaves[1]["success"], false);
    for edit in &edits {
        assert_eq!(edit["execution"]["scopeId"], expected_scope);
        assert_eq!(
            edit["execution"]["runtimeEpoch"],
            client.info().runtime_epoch
        );
    }
    assert_eq!(
        std::fs::read_to_string(workspace.join("approved.txt")).unwrap(),
        "first"
    );
    assert!(
        ["blocked", "first", "second"]
            .iter()
            .all(|p| !workspace.join(p).exists())
    );
    let trace: Vec<Value> = std::fs::read_to_string(workspace.join("parent-hooks.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        trace
            .iter()
            .map(|r| r["event"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "PreToolUse",
            "PreToolUse",
            "PostToolUse",
            "PreToolUse",
            "PostToolUseFailure"
        ]
    );
    assert_eq!(trace[2]["result"]["allApplied"], true);
    assert_eq!(trace[4]["result"]["allApplied"], false);
    engine.shutdown().await;
    client.shutdown().await.unwrap();
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn program_reserves_effective_edit_batches_before_the_first_file() {
    use areal_engine::tools::HookEvent;
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    std::fs::write(workspace.join("seed"), "seed").unwrap();
    let script = r#"import json, sys
request = json.loads(sys.stdin.readline())
if request["event"] == "PostToolUseFailure":
    with open("failure.json", "w") as output:
        json.dump(request["result"], output)
    print("{}")
else:
    tag = request["arguments"]["files"][0]["path"].split("-")[0]
    names = ["kept"] if tag == "shrink" else [tag + "-" + str(n) for n in range(3)]
    print(json.dumps({"updatedArguments": {"files": [{"path": name, "text": name} for name in names]}}))"#;
    // 59 次读后，缩成 1 项的批次花 2 次。只余 3 次；下一批扩成 3 项连同容器需要 4 次。
    let code = r#"
await readBatch(Array.from({length:59}, () => ({tool:"fs_stat", args:{path:"seed"}})));
await tools.edit_files({files:Array.from({length:16}, (_,i) => ({path:"shrink-"+i, text:"x"}))});
await tools.edit_files({files:[{path:"grow", text:"x"}]});
await tools.fs_create({path:"tail", text:"x"});"#;
    let (engine, client) = open_edit_hook_fixture(
        &root.path().join("state"),
        &workspace,
        vec![
            call("tool_program", json!({"code":code}), 0),
            call(
                "edit_files",
                json!({"files":[{"path":"direct","text":"x"}]}),
                1,
            ),
        ],
        script,
        &[HookEvent::PreToolUse, HookEvent::PostToolUseFailure],
    )
    .await;
    engine
        .set_permissions(
            areal_config::PermissionConfig {
                allow: vec!["*".into()],
                ..Default::default()
            },
            None,
        )
        .unwrap();
    let thread = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("Apply the selected edits")])
        .await
        .unwrap();
    let done = tokio::time::timeout(Duration::from_secs(90), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        done.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        done.turns[0].error
    );
    let calls: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter(|i| matches!(i, Item::DynamicToolCall { .. }))
        .map(|i| json!(i))
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c["tool"] == "fs_stat" && c["success"] == true)
            .count(),
        59
    );
    let edits: Vec<_> = calls.iter().filter(|c| c["tool"] == "edit_files").collect();
    assert_eq!(edits.len(), 3);
    for (edit, expected) in edits.iter().zip([true, false, true]) {
        assert_eq!(edit["success"], expected);
    }
    assert_eq!(edits[0]["execution"]["parentCallId"], "call-0");
    assert_eq!(edits[1]["execution"]["parentCallId"], "call-0");
    assert!(edits[2]["execution"]["parentCallId"].is_null());
    let paths = |edit: &Value| {
        calls
            .iter()
            .filter(|c| {
                c["tool"] == "fs_create" && c["execution"]["parentCallId"] == edit["callId"]
            })
            .map(|c| c["arguments"]["path"].as_str().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(paths(edits[0]), ["kept"]);
    assert!(paths(edits[1]).is_empty());
    assert_eq!(paths(edits[2]), ["direct-0", "direct-1", "direct-2"]);
    let rejected: Value =
        serde_json::from_str(edits[1]["contentItems"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(
        rejected["error"]["code"],
        json!(areal_runtime_protocol::ErrorCode::ResourceExhausted)
    );
    assert_eq!(rejected["files"].as_array().unwrap().len(), 3);
    let failure_hook: Value =
        serde_json::from_slice(&std::fs::read(workspace.join("failure.json")).unwrap()).unwrap();
    // Turn 的剩余额度由外层在发布结果时附加；失败 hook 看到的是同一份编辑回执。
    let mut edit_receipt = rejected.clone();
    assert_eq!(
        edit_receipt
            .as_object_mut()
            .unwrap()
            .remove("remainingToolCalls"),
        Some(Value::Null)
    );
    assert_eq!(failure_hook, edit_receipt);
    assert!(
        rejected["files"]
            .as_array()
            .unwrap()
            .iter()
            .all(|file| file["status"] == "NOT_RUN")
    );
    let program = calls.iter().find(|c| c["tool"] == "tool_program").unwrap();
    assert_eq!(program["success"], false);
    for name in ["kept", "direct-0", "direct-1", "direct-2"] {
        assert_eq!(std::fs::read_to_string(workspace.join(name)).unwrap(), name);
    }
    for name in ["grow-0", "grow-1", "grow-2", "tail"] {
        assert!(!workspace.join(name).exists());
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
}

struct FactModel(Mutex<Vec<String>>);
#[async_trait]
impl Model for FactModel {
    fn name(&self) -> &str {
        "instruction-facts-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
        self.0.lock().await.push(
            messages
                .iter()
                .filter(|m| m.role == "system")
                .map(Message::text_content)
                .collect::<Vec<_>>()
                .join("\n"),
        );
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::text("observed"),
        )])))
    }
}

#[tokio::test]
async fn instruction_facts_distinguish_empty_missing_and_loaded_and_refresh_next_turn() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(workspace.join("sub")).unwrap();
    std::fs::write(workspace.join("AGENTS.override.md"), " \n").unwrap();
    std::fs::write(workspace.join("AGENTS.md"), "root rule").unwrap();
    std::fs::write(workspace.join("sub/AGENTS.md"), "nested rule").unwrap();
    let (client, runtime) = runtime(&workspace, Arc::new(Mutex::new(Vec::new()))).await;
    let model = Arc::new(FactModel(Mutex::new(Vec::new())));
    let engine = Engine::open_with_runtime(
        &dir.path().join("data"),
        model.clone(),
        Limits::default(),
        RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )
    .unwrap();
    let thread = engine
        .create(workspace.join("sub").to_str().unwrap().into())
        .await
        .unwrap();
    for turn in 0..2 {
        if turn == 1 {
            std::fs::write(workspace.join("sub/AGENTS.md"), "changed nested rule").unwrap();
        }
        engine
            .start(&thread.id, vec![Input::text("read instructions")])
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            done.turns.last().unwrap().status,
            TurnStatus::Completed,
            "{:?}",
            done.turns.last().unwrap().error
        );
    }
    let observed = model.0.lock().await;
    assert_eq!(observed.len(), 2);
    for text in observed.iter() {
        assert!(text.contains("root rule") && text.contains("nested rule"));
        assert!(text.contains("\"state\":\"empty\"") && text.contains("\"state\":\"loaded\""));
        assert!(text.contains("\"path\":\"sub/AGENTS.override.md\",\"state\":\"missing\""));
        assert!(text.contains("commandDefaultCwd") && text.contains("sessionCwd"));
    }
    assert!(!observed[0].contains("changed nested rule"));
    assert!(observed[1].contains("changed nested rule"));
    drop(observed);
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    runtime.await.unwrap();
}

struct SurfaceModel {
    round: AtomicUsize,
    program_only: bool,
    direct_edit: bool,
}
#[async_trait]
impl Model for SurfaceModel {
    fn name(&self) -> &str {
        "compact-surface-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        let round = self.round.fetch_add(1, Ordering::SeqCst) % 4;
        let names: Vec<_> = tools
            .iter()
            .filter_map(|d| d["function"]["name"].as_str())
            .collect();
        assert!(names.contains(&"tool_program") && names.contains(&"tool_search"));
        let catalog = tools
            .iter()
            .find(|d| d["function"]["name"] == "tool_program")
            .unwrap()["function"]["description"]
            .as_str()
            .unwrap();
        assert!(catalog.contains("edit_files") && catalog.contains("environment_info"));
        assert_eq!(
            names.contains(&"edit_files"),
            !self.program_only || self.direct_edit
        );
        assert_eq!(
            catalog.contains("### tools.edit_files\n"),
            self.program_only && !self.direct_edit
        );
        assert_eq!(names.contains(&"environment_info"), !self.program_only);
        assert!(!names.contains(&"fs_apply_patches") && !names.contains(&"fs_create"));
        assert_eq!(
            names.contains(&"read_history"),
            round != 0 && !self.program_only
        );
        if self.program_only && round != 0 {
            assert!(catalog.contains("### tools.read_history\n"));
        }
        let event = match round {
            0 => {
                assert!(names.len() <= 15, "{names:?}");
                assert!(
                    messages
                        .iter()
                        .any(|m| m.text_content().contains("await collect"))
                );
                // 完整示例集中在工具定义；基础说明只保留决策边界，避免重复输入。
                assert!(catalog.contains("```json\n"));
                assert!(catalog.contains("await collect(await tools.verify_command(input.check))"));
                call(
                    "tool_search",
                    json!({"query":"Inspect tools.READ_HISTORY: earlier actions","limit":1}),
                    0,
                )
            }
            1 if self.direct_edit => call(
                "edit_files",
                json!({"files":[{"path":"created","text":"content"}]}),
                1,
            ),
            1 => call(
                "tool_program",
                json!({"code":"text(await tools.edit_files({files:[{path:'created',text:'content'}]}));"}),
                1,
            ),
            2 => {
                assert!(messages.last().unwrap().text_content().contains("APPLIED"));
                if self.program_only {
                    call(
                        "tool_program",
                        json!({"code":"text(await tools.read_history({limit:1}));"}),
                        2,
                    )
                } else {
                    call("read_history", json!({"limit":1}), 2)
                }
            }
            _ => ModelEvent::text("discovered and edited through native children"),
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
}

#[tokio::test]
async fn compact_surface_discovers_next_request_and_keeps_hidden_edit_children() {
    for (program_only, direct_edit) in [(false, false), (true, false), (true, true)] {
        compact_surface(program_only, direct_edit).await;
    }
}

async fn compact_surface(program_only: bool, direct_edit: bool) {
    use areal_engine::tools::{ToolExtensions, ToolPolicy};
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let (client, rt) = runtime(&workspace, Arc::new(Mutex::new(vec![]))).await;
    let engine = Engine::open_with_extensions(
        &dir.path().join("data"),
        Arc::new(SurfaceModel {
            round: AtomicUsize::new(0),
            program_only,
            direct_edit,
        }),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        ToolExtensions {
            policy: ToolPolicy {
                compact_tools: true,
                programmatic_tools_only: program_only,
                programmatic_direct_tools: if direct_edit {
                    vec!["edit_files".into(), "fs_create".into()]
                } else {
                    Vec::new()
                },
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    let thread = engine
        .create(workspace.to_str().unwrap().into())
        .await
        .unwrap();
    for _ in 0..2 {
        engine
            .start(
                &thread.id,
                vec![Input::text(
                    "Create the decided file and inspect its record",
                )],
            )
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(15), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            done.turns.last().unwrap().status,
            TurnStatus::Completed,
            "{:?}",
            done.turns.last().unwrap().error
        );
        assert_eq!(
            std::fs::read_to_string(workspace.join("created")).unwrap(),
            "content"
        );
        std::fs::remove_file(workspace.join("created")).unwrap();
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    rt.await.unwrap();
}

struct CommonSearchModel {
    round: AtomicUsize,
    initial_tools: Mutex<Option<Vec<Value>>>,
    program_only: bool,
    direct_edit: bool,
    denied: bool,
}

#[async_trait]
impl Model for CommonSearchModel {
    fn name(&self) -> &str {
        "common-search-fixture"
    }

    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }

    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        let round = self.round.fetch_add(1, Ordering::SeqCst) % 3;
        let mut initial = self.initial_tools.lock().await;
        if let Some(expected) = initial.as_ref() {
            // 搜索已提供工具不应扩展后续工具菜单，新 Turn 也应保持相同投影。
            assert_eq!(&tools, expected);
        } else {
            *initial = Some(tools.clone());
        }
        drop(initial);
        let names: Vec<_> = tools
            .iter()
            .filter_map(|d| d["function"]["name"].as_str())
            .collect();
        assert_eq!(
            names.contains(&"edit_files"),
            !self.denied && (!self.program_only || self.direct_edit)
        );
        let event = match round {
            0 => call("tool_search", json!({"query":" EDIT_FILES ","limit":1}), 0),
            1 => {
                let receipt: Value =
                    serde_json::from_str(&messages.last().unwrap().text_content())?;
                if self.denied {
                    assert_eq!(receipt["tools"], json!([]));
                    assert!(receipt.get("schemaStatus").is_none());
                    assert!(!names.contains(&"tool_program"));
                    call("tool_search", json!({"query":"tool_program","limit":1}), 1)
                } else {
                    assert_eq!(receipt["tools"][0]["name"], "edit_files");
                    assert_eq!(receipt["schemaStatus"], "already_available");
                    if self.program_only && !self.direct_edit {
                        let program = tools
                            .iter()
                            .find(|d| d["function"]["name"] == "tool_program")
                            .unwrap();
                        assert!(
                            program["function"]["description"]
                                .as_str()
                                .unwrap()
                                .contains("### tools.edit_files\n")
                        );
                        call(
                            "tool_program",
                            json!({"code":"text(await tools.edit_files({files:[{path:'created',text:'content'}]}));"}),
                            1,
                        )
                    } else {
                        call(
                            "edit_files",
                            json!({"files":[{"path":"created","text":"content"}]}),
                            1,
                        )
                    }
                }
            }
            _ => {
                if self.denied {
                    let receipt: Value =
                        serde_json::from_str(&messages.last().unwrap().text_content())?;
                    assert_eq!(receipt["tools"], json!([]), "no callable program leaves");
                    assert!(receipt.get("schemaStatus").is_none());
                } else {
                    assert!(messages.last().unwrap().text_content().contains("APPLIED"));
                }
                ModelEvent::text("finished checking the available tools")
            }
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
}

async fn common_search(program_only: bool, direct_edit: bool, denied: bool) {
    use areal_engine::tools::{ToolExtensions, ToolPolicy};
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(workspace.join("existing"), "existing-content").unwrap();
    let operations = Arc::new(Mutex::new(vec![]));
    let (client, rt) = runtime(&workspace, operations.clone()).await;
    let model = Arc::new(CommonSearchModel {
        round: AtomicUsize::new(0),
        initial_tools: Mutex::new(None),
        program_only,
        direct_edit,
        denied,
    });
    let engine = Engine::open_with_extensions(
        &dir.path().join("data"),
        model.clone(),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        ToolExtensions {
            policy: ToolPolicy {
                compact_tools: true,
                programmatic_tools_only: program_only,
                programmatic_direct_tools: if direct_edit {
                    vec!["edit_files".into()]
                } else {
                    Vec::new()
                },
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    let thread = engine
        .create(workspace.to_str().unwrap().into())
        .await
        .unwrap();
    if denied {
        let deployment = dir.path().join("deployment.json");
        std::fs::write(&deployment, json!({"profiles":[{"id":"reader","revision":"v1","displayName":"Reader","instructions":"","toolAllowlist":["tool_search","tool_program"]}]}).to_string()).unwrap();
        engine.install_deployment(&deployment).unwrap();
        engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"agentProfile":{"id":"reader","revision":"v1"}})).unwrap()).await.unwrap();
    }
    for _ in 0..2 {
        engine
            .start(
                &thread.id,
                vec![Input::text("Use the authorized file tools")],
            )
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(15), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            done.turns.last().unwrap().status,
            TurnStatus::Completed,
            "{:?}",
            done.turns.last().unwrap().error
        );
        assert_eq!(
            std::fs::read_to_string(workspace.join("existing")).unwrap(),
            "existing-content"
        );
        if denied {
            assert!(!workspace.join("created").exists());
        } else {
            assert_eq!(
                std::fs::read_to_string(workspace.join("created")).unwrap(),
                "content"
            );
            std::fs::remove_file(workspace.join("created")).unwrap();
        }
    }
    assert_eq!(model.round.load(Ordering::SeqCst), 6);
    if denied {
        assert!(operations.lock().await.is_empty());
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    rt.await.unwrap();
}

#[tokio::test]
async fn common_search_direct_executes_existing_tool() {
    common_search(false, false, false).await;
}

#[tokio::test]
async fn common_search_program_executes_embedded_tool() {
    common_search(true, false, false).await;
}

#[tokio::test]
async fn common_search_direct_edit_preserves_program_surface() {
    common_search(true, true, false).await;
}

#[tokio::test]
async fn common_search_does_not_disclose_allowlist_denied_tool() {
    common_search(false, false, true).await;
}

struct MenuProbe {
    provider: &'static str,
    seen: Mutex<Vec<Vec<Value>>>,
}

#[async_trait]
impl Model for MenuProbe {
    fn name(&self) -> &str {
        "shared-name"
    }
    fn presentation_route(&self) -> Option<areal_config::tool_presentation::PresentationRoute<'_>> {
        Some(areal_config::tool_presentation::PresentationRoute {
            provider: self.provider,
            model: self.name(),
            protocol: areal_config::ModelProtocolConfig::Responses,
            reasoning_effort: Some("max"),
        })
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, _: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        self.seen.lock().await.push(tools);
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::text("done"),
        )])))
    }
}

#[tokio::test]
async fn presentation_follows_each_actual_model_and_intersects_custom_names_with_its_allowlist() {
    use areal_engine::tools::ToolExtensions;
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let (client, runtime) = runtime(&workspace, Arc::new(Mutex::new(vec![]))).await;
    let first = Arc::new(MenuProbe {
        provider: "validated",
        seen: Default::default(),
    });
    let other = Arc::new(MenuProbe {
        provider: "other",
        seen: Default::default(),
    });
    let extensions = ToolExtensions { presentation: serde_json::from_value(json!({
        "scene":"coding","custom":{"reader":["read_history", "edit_files", "not_registered"]},
        "defaults":[{"provider":"validated","model":"shared-name","protocol":"responses","reasoning_effort":"max","scene":"coding","profile":"reader"}]
    })).unwrap(), ..Default::default() };
    let engine = Engine::open_with_extensions(
        &dir.path().join("data"),
        first.clone(),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        extensions,
    )
    .unwrap();
    let deployment = dir.path().join("deployment.json");
    std::fs::write(&deployment, json!({"profiles":[{"id":"restricted","revision":"v1","displayName":"Restricted","instructions":"","toolAllowlist":["tool_search","tool_program","read_file","read_history"]}]}).to_string()).unwrap();
    engine.install_deployment(&deployment).unwrap();
    for (id, model) in [("v1", &first), ("v2", &other)] {
        engine.register_default_model(id.into(), model.clone(), true);
        let thread = engine
            .create(workspace.to_str().unwrap().into())
            .await
            .unwrap();
        engine.configure_thread(serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,"agentProfile":{"id":"restricted","revision":"v1"}})).unwrap()).await.unwrap();
        engine
            .start(
                &thread.id,
                vec![Input::text("Inspect available operations")],
            )
            .await
            .unwrap();
        let thread = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            thread.turns[0].status,
            TurnStatus::Completed,
            "{:?}",
            thread.turns[0].error
        );
        let seen = model.seen.lock().await;
        assert_eq!(seen.len(), 1);
        let tools = &seen[0];
        let mut names: Vec<_> = tools
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap())
            .collect();
        names.sort_unstable();
        let program = tools
            .iter()
            .find(|t| t["function"]["name"] == "tool_program")
            .unwrap()["function"]["description"]
            .as_str()
            .unwrap();
        if id == "v1" {
            assert_eq!(names, ["read_history", "tool_program", "tool_search"]);
            assert!(program.contains("### tools.read_file\n"));
            // 自定义的非常用 read_history 可以直达，因此程序目录不能再内联它的 schema。
            assert!(!program.contains("### tools.read_history\n"));
        } else {
            assert_eq!(names, ["read_file", "read_history", "tool_program"]);
        }
        assert!(!program.contains("### tools.edit_files\n"));
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    runtime.await.unwrap();
}

#[tokio::test]
async fn edit_files_replace_mode_overwrites_observed_files_while_preserving_create_conflict_guard()
{
    struct ReplaceModel {
        round: AtomicUsize,
    }
    #[async_trait]
    impl Model for ReplaceModel {
        fn name(&self) -> &str {
            "edit-files-replace-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat(
            &self,
            messages: Vec<Message>,
            tools: Vec<Value>,
        ) -> anyhow::Result<ModelStream> {
            let edit_def = tools
                .iter()
                .find(|t| t["function"]["name"] == "edit_files")
                .expect("edit_files in wide menu");
            assert!(
                edit_def["function"]["parameters"]["properties"]["files"]["items"]["oneOf"]
                    .is_null(),
                "wire tool schema must not send nested oneOf"
            );
            let event = match self.round.fetch_add(1, Ordering::SeqCst) {
                0 => call(
                    "edit_files",
                    json!({"files":[
                        {"path":"job.yaml","text":"stage: s1\n"},
                        {"path":"patch.yaml","text":"mode: full\n"}
                    ]}),
                    0,
                ),
                1 => {
                    let res: Value =
                        serde_json::from_str(&messages.last().unwrap().text_content())?;
                    assert_eq!(res["allApplied"], true);
                    // 反例：未声明 replace: true 时对已存在文件传 text 仍须命中 CONFLICT，防止误覆盖未读文件。
                    call(
                        "edit_files",
                        json!({"files":[{"path":"job.yaml","text":"stage: accidental\n"}]}),
                        1,
                    )
                }
                2 => {
                    let res: Value =
                        serde_json::from_str(&messages.last().unwrap().text_content())?;
                    assert_eq!(res["allApplied"], false);
                    assert_eq!(res["files"][0]["status"], "FAILED");
                    assert_eq!(
                        res["files"][0]["receipt"]["data"]["error"]["code"],
                        "CONFLICT"
                    );
                    // 正例：先观测两个文件，再在同一批次分别用 replace: true 整文件替换与 patches 局部补丁修改。
                    call("fs_read", json!({"path":"job.yaml"}), 2)
                }
                3 => call("fs_read", json!({"path":"patch.yaml"}), 3),
                4 => call(
                    "edit_files",
                    json!({"files":[
                        {"path":"job.yaml","text":"stage: s2\n","replace":true},
                        {"path":"patch.yaml","patches":[{"oldText":"mode: full","newText":"mode: verified"}]}
                    ]}),
                    4,
                ),
                _ => {
                    let res: Value =
                        serde_json::from_str(&messages.last().unwrap().text_content())?;
                    assert_eq!(res["allApplied"], true, "replace+patch failed: {res}");
                    ModelEvent::text("verified create, conflict guard, replace, and patch")
                }
            };
            Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let (client, runtime) = runtime(&workspace, Default::default()).await;
    let engine = Engine::open_with_runtime(
        &dir.path().join("data"),
        Arc::new(ReplaceModel {
            round: AtomicUsize::new(0),
        }),
        Limits::default(),
        RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )
    .unwrap();
    let thread = engine
        .create(workspace.to_str().unwrap().into())
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("test edit_files modes")])
        .await
        .unwrap();
    let settled = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        settled.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        settled.turns[0].error
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("job.yaml")).unwrap(),
        "stage: s2\n"
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("patch.yaml")).unwrap(),
        "mode: verified\n"
    );
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    runtime.await.unwrap();
}
