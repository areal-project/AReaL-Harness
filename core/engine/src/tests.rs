use super::*;
mod upload_quota;

#[cfg(all(unix, feature = "native-tests"))]
pub(crate) async fn runtime_process(
    repo: &Path,
    root: &Path,
    extra: &[&str],
) -> (tokio::process::Child, Arc<areal_runtime_client::Client>) {
    use std::process::Stdio;
    let bin = std::path::PathBuf::from(
        std::env::var_os("AREAL_TEST_BIN_DIR").expect("verified Runtime bundle"),
    );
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
        .arg(repo)
        .args(["--sandbox-profile", "full-access"])
        .args(extra)
        .current_dir(repo)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let client = areal_runtime_client::Client::connect(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
    )
    .await
    .unwrap();
    (child, client)
}

#[tokio::test]
async fn fork_settled_failure_and_interruption_preserve_status() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut source = engine.create("/fixture".into()).await.unwrap();
    let failed = id();
    let interrupted = id();
    let active = id();
    for (turn_id, status) in [
        (&failed, TurnStatus::Failed),
        (&interrupted, TurnStatus::Interrupted),
        (&active, TurnStatus::InProgress),
    ] {
        source.turns.push(Turn {
            process_receipts: Vec::new(),
            trace: Default::default(),
            interruption: None,
            continued_from_turn_id: None,
            started_at: None,
            completed_at: None,
            duration_ms: None,
            goal: None,
            configuration: None,
            instruction_snapshot: None,
            instruction_attribution: None,
            generation: None,
            id: turn_id.clone(),
            error: match &status {
                TurnStatus::Failed | TurnStatus::Interrupted => Some(areal_protocol::TurnError {
                    message: format!("fork-error-sentinel-{turn_id}"),
                    outcome: Some(areal_protocol::TurnOutcome {
                        code: format!("fixture-{status:?}"),
                        class: "fixture-terminal".into(),
                        source: "fork-preservation-fixture".into(),
                        details: Some(
                            json!({"sourceTurnId": turn_id, "sentinel": "preserve-error-details"}),
                        ),
                    }),
                }),
                _ => None,
            },
            status,
            usage: None,
            items: vec![Item::UserMessage {
                created_at: None,
                created_at_ms: None,
                id: id(),
                content: vec![Input::text(turn_id)],
            }],
        });
    }
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    let source_id = source.id.clone();
    let request = |key: &str, anchor: &str, boundary: &str| areal_protocol::desktop::ForkThread {
        request_id: key.into(),
        source_thread_id: source_id.clone(),
        anchor: areal_protocol::desktop::ForkAnchor {
            turn_id: anchor.into(),
            boundary: boundary.into(),
        },
        workspace_mode: "sharedCurrent".into(),
        target: None,
    };
    assert!(
        matches!(engine.fork_thread("owner".into(), request("active-after", &active, "after")).await,
        Err(Error::Invalid(reason)) if reason == "TURN_NOT_TERMINAL")
    );
    let fork = engine
        .fork_thread("owner".into(), request("active-before", &active, "before"))
        .await
        .unwrap();
    let Some(areal_protocol::Conversation::Fork { history_seed, .. }) = fork.conversation else {
        panic!("expected fork");
    };
    let (history, _) = engine
        .store
        .read_fork_snapshot_with_sources(&history_seed.snapshot_id)
        .unwrap();
    assert_eq!(
        history.iter().map(|turn| &turn.status).collect::<Vec<_>>(),
        vec![&TurnStatus::Failed, &TurnStatus::Interrupted]
    );
    let retained_source = engine.read(&source.id, true).await.unwrap();
    for (index, turn) in history.iter().enumerate().take(2) {
        let expected = serde_json::to_value(source.turns[index].error.as_ref().unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(turn.error.as_ref().unwrap()).unwrap(),
            expected,
            "fork must preserve the terminal error message, outcome, and details"
        );
        assert_eq!(
            serde_json::to_value(retained_source.turns[index].error.as_ref().unwrap()).unwrap(),
            expected,
            "fork must leave the source terminal error unchanged"
        );
    }
    assert_eq!(retained_source.turns[2].status, TurnStatus::InProgress);
    source.parent_thread_id = Some("delegating-thread".into());
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    assert!(
        matches!(engine.fork_thread("owner".into(), request("worker", &failed, "after")).await,
        Err(Error::Invalid(reason)) if reason == "SOURCE_KIND_UNSUPPORTED")
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn fork_unknown_hook_requires_source_inspection_and_keeps_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut source = engine.create("/fixture".into()).await.unwrap();
    let anchor = id();
    let tool_id = id();
    let tool: Item = serde_json::from_value(json!({
        "type":"dynamicToolCall", "id":tool_id, "tool":"lookup", "callId":"call-1",
        "arguments":{}, "status":"failed", "success":false,
        "contentItems":[{"type":"inputText","text":"result unknown"}],
        "execution":{"runtimeEpoch":"runtime", "scopeId":"scope", "operationId":"operation",
            "outcome":"failed", "hooks":[{"name":"audit","event":"postToolUse",
                "operationId":"hook-operation", "outcome":"unknown"}],
            "plugin":{"pluginId":"fixture", "generation":"1", "scopeId":"scope",
                "operations":[{"operationId":"plugin-operation", "kind":"read", "path":"fixture",
                    "requestSha256":"digest", "outcome":"unknown", "result":null}]}}
    }))
    .unwrap();
    source.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: anchor.clone(),
        status: TurnStatus::Failed,
        error: None,
        usage: None,
        items: vec![
            Item::UserMessage {
                created_at: None,
                created_at_ms: None,
                id: id(),
                content: vec![Input::text("lookup")],
            },
            tool,
        ],
    });
    if let Item::DynamicToolCall { execution, .. } = &mut source.turns[0].items[1] {
        execution.hooks[0].outcome = areal_protocol::ToolOutcome::Running;
    }
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    let source_id = source.id.clone();
    let request = |key: &str| areal_protocol::desktop::ForkThread {
        request_id: key.into(),
        source_thread_id: source_id.clone(),
        anchor: areal_protocol::desktop::ForkAnchor {
            turn_id: anchor.clone(),
            boundary: "after".into(),
        },
        workspace_mode: "sharedCurrent".into(),
        target: None,
    };
    assert!(
        matches!(engine.fork_thread("owner".into(), request("running-hook")).await,
        Err(Error::Invalid(reason)) if reason == "HISTORY_UNRESOLVED")
    );
    if let Item::DynamicToolCall { execution, .. } = &mut source.turns[0].items[1] {
        execution.hooks[0].outcome = areal_protocol::ToolOutcome::Unknown;
    }
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    assert!(
        matches!(engine.fork_thread("owner".into(), request("before-inspect")).await,
        Err(Error::Invalid(reason)) if reason == "HISTORY_UNRESOLVED")
    );
    let cell = engine.raw_cell(&source.id).await.unwrap();
    let mut events = cell.events.subscribe();
    assert!(
        engine
            .acknowledge_tool(source.id.clone(), tool_id.clone(), String::new())
            .await
            .is_err()
    );
    assert!(events.try_recv().is_err());
    engine
        .acknowledge_tool(
            source.id.clone(),
            tool_id,
            "Checked the actual operation and audit hook".into(),
        )
        .await
        .unwrap();
    let event = events
        .try_recv()
        .expect("acknowledgement publishes the updated thread");
    assert_eq!(event["method"], "areal/thread/edited");
    assert_eq!(event["params"]["threadId"], source.id);
    let execution = &event["params"]["thread"]["turns"][0]["items"][1]["execution"];
    assert_eq!(
        execution["inspection"],
        "Checked the actual operation and audit hook"
    );
    assert_eq!(execution["hooks"][0]["outcome"], "unknown");
    let fork = engine
        .fork_thread("owner".into(), request("after-inspect"))
        .await
        .unwrap();
    let Some(areal_protocol::Conversation::Fork { history_seed, .. }) = fork.conversation else {
        panic!("expected fork");
    };
    let (history, _) = engine
        .store
        .read_fork_snapshot_with_sources(&history_seed.snapshot_id)
        .unwrap();
    assert_eq!(history[0].status, TurnStatus::Failed);
    assert!(
        matches!(&history[0].items[1], Item::DynamicToolCall { execution, .. }
        if execution.hooks[0].outcome == areal_protocol::ToolOutcome::Unknown
            && execution.plugin.as_ref().unwrap().operations[0].outcome == areal_protocol::ToolOutcome::Unknown
            && execution.inspection.is_some())
    );
    let mut plugin_only = engine.read(&source.id, true).await.unwrap();
    if let Item::DynamicToolCall { execution, .. } = &mut plugin_only.turns[0].items[1] {
        execution.hooks[0].outcome = areal_protocol::ToolOutcome::Succeeded;
        execution.inspection = None;
    }
    engine.persist(&plugin_only).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = plugin_only;
    assert!(
        matches!(engine.fork_thread("owner".into(), request("plugin-unchecked")).await,
        Err(Error::Invalid(reason)) if reason == "HISTORY_UNRESOLVED")
    );
    engine
        .acknowledge_tool(
            source.id.clone(),
            history[0].items[1].id().into(),
            "Checked original plugin operation".into(),
        )
        .await
        .unwrap();
    let plugin_fork = engine
        .fork_thread("owner".into(), request("plugin-checked"))
        .await
        .unwrap();
    let Some(areal_protocol::Conversation::Fork { history_seed, .. }) = plugin_fork.conversation
    else {
        panic!("expected fork");
    };
    let (plugin_history, _) = engine
        .store
        .read_fork_snapshot_with_sources(&history_seed.snapshot_id)
        .unwrap();
    assert!(
        matches!(&plugin_history[0].items[1], Item::DynamicToolCall { execution, .. }
        if execution.plugin.as_ref().unwrap().operations[0].outcome == areal_protocol::ToolOutcome::Unknown
            && execution.inspection.is_some())
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn fork_creation_faults_recover_only_committed_targets() {
    for (stage, committed) in [
        (store::ForkFault::BeforeSnapshot, false),
        (store::ForkFault::AfterSnapshot, false),
        (store::ForkFault::AfterTarget, true),
        (store::ForkFault::AfterPersistError, true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
        let mut source = engine.create("/fixture".into()).await.unwrap();
        let anchor = id();
        source.turns.push(Turn {
            process_receipts: Vec::new(),
            trace: Default::default(),
            interruption: None,
            continued_from_turn_id: None,
            started_at: None,
            completed_at: None,
            duration_ms: None,
            goal: None,
            configuration: None,
            instruction_snapshot: None,
            instruction_attribution: None,
            generation: None,
            id: anchor.clone(),
            status: TurnStatus::Completed,
            error: None,
            usage: None,
            items: vec![
                Item::UserMessage {
                    created_at: None,
                    created_at_ms: None,
                    id: id(),
                    content: vec![Input::text("known prefix")],
                },
                Item::AgentMessage {
                    created_at: None,
                    created_at_ms: None,
                    completed_at_ms: None,
                    id: id(),
                    phase: None,
                    text: "known answer".into(),
                },
            ],
        });
        // 不相关会话的账本满额不能抢先挡住 Fork 的原键查找。
        let mut desktop = areal_protocol::desktop::DesktopState::default();
        desktop.receipts = (0..1024)
            .map(|index| areal_protocol::desktop::RequestReceipt {
                identity: "other".into(),
                request_id: format!("old-{index}"),
                method: "areal/turn/start".into(),
                digest: "old".into(),
                result: json!({}),
            })
            .collect();
        source.desktop = Some(desktop);
        engine.persist(&source).await.unwrap();
        engine
            .raw_cell(&source.id)
            .await
            .unwrap()
            .state
            .lock()
            .await
            .thread = source.clone();
        engine.store.set_fork_fault(stage);
        let request = areal_protocol::desktop::ForkThread {
            request_id: "stage-key".into(),
            source_thread_id: source.id.clone(),
            anchor: areal_protocol::desktop::ForkAnchor {
                turn_id: anchor,
                boundary: "after".into(),
            },
            workspace_mode: "sharedCurrent".into(),
            target: None,
        };
        let replay = request.clone();
        assert!(matches!(
            engine.fork_thread("owner".into(), request).await,
            Err(Error::Storage(_))
        ));
        let snapshots = std::fs::read_dir(dir.path().join("history"))
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(
            snapshots,
            if stage == store::ForkFault::BeforeSnapshot {
                0
            } else {
                1
            }
        );
        engine.store.collect_blob_files().await.unwrap();
        let retained_snapshots = std::fs::read_dir(dir.path().join("history"))
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(retained_snapshots, usize::from(committed));
        if stage == store::ForkFault::AfterPersistError {
            let receipt = engine.find_request("owner", "stage-key").await.unwrap();
            let target = receipt["data"][0]["result"]["threadId"].as_str().unwrap();
            assert!(matches!(
                engine.start(target, vec![Input::text("must wait")]).await,
                Err(Error::Storage(_))
            ));
        }
        engine.shutdown().await;
        drop(engine);
        let restored = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
        let receipts = restored.find_request("owner", "stage-key").await.unwrap();
        assert_eq!(
            receipts["data"].as_array().unwrap().len(),
            usize::from(committed)
        );
        if committed {
            let target = receipts["data"][0]["result"]["threadId"].as_str().unwrap();
            assert_eq!(
                restored
                    .fork_thread("owner".into(), replay)
                    .await
                    .unwrap()
                    .id,
                target
            );
        }
        let threads = restored.list(None, 100, None).await.unwrap().0;
        assert_eq!(threads.len(), if committed { 2 } else { 1 });
        restored.shutdown().await;
    }
}

struct FileModel;
#[async_trait::async_trait]
impl Model for FileModel {
    fn name(&self) -> &str {
        "file-fixture"
    }
    fn capabilities(&self) -> model::ModelCapabilities {
        model::ModelCapabilities {
            declared: None,
            context_window: None,
            input: vec![
                areal_protocol::Modality::Text,
                areal_protocol::Modality::File,
            ],
            output: vec![areal_protocol::Modality::Text],
            context_window_tokens: None,
            max_output_tokens: None,
            summary_output_tokens: None,
        }
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

#[tokio::test]
async fn inherited_media_survives_release_gc_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(FileModel), Limits::default()).unwrap();
    let mut source = engine.create("/fixture".into()).await.unwrap();
    let media = engine
        .upload_blob(
            source.id.clone(),
            "owner".into(),
            None,
            "text/plain".into(),
            b"inherited original bytes".to_vec(),
        )
        .await
        .unwrap();
    let raw = engine
        .store
        .save_blob(
            "application/json".into(),
            br#"{"original":"tool result"}"#.to_vec(),
        )
        .await
        .unwrap();
    source = engine.read(&source.id, true).await.unwrap();
    let anchor = id();
    source.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: anchor.clone(),
        status: TurnStatus::Completed,
        error: None,
        usage: None,
        items: vec![
            Item::UserMessage {
                created_at: None,
                created_at_ms: None,
                id: id(),
                content: vec![Input::File {
                    url: media.uri.clone(),
                    name: Some("evidence.txt".into()),
                    mime_type: Some("text/plain".into()),
                }],
            },
            serde_json::from_value(json!({"type":"dynamicToolCall","id":id(),"tool":"read",
            "callId":"raw-result","arguments":{},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":"done"}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation",
                "outcome":"succeeded","resultSnapshot":raw}}))
            .unwrap(),
        ],
    });
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    let fork = engine
        .fork_thread(
            "owner".into(),
            areal_protocol::desktop::ForkThread {
                request_id: "media-fork".into(),
                source_thread_id: source.id.clone(),
                anchor: areal_protocol::desktop::ForkAnchor {
                    turn_id: anchor,
                    boundary: "after".into(),
                },
                workspace_mode: "sharedCurrent".into(),
                target: None,
            },
        )
        .await
        .unwrap();
    let target_upload = engine
        .upload_blob(
            fork.id.clone(),
            "owner".into(),
            None,
            "text/plain".into(),
            b"inherited original bytes".to_vec(),
        )
        .await
        .unwrap();
    assert_eq!(target_upload.uri, media.uri);
    assert!(matches!(
        engine
            .release_upload(fork.id.clone(), media.uri.clone())
            .await,
        Err(Error::Invalid(_))
    ));
    assert_eq!(
        engine
            .thread_blob(&fork.id, media.uri.rsplit('/').next().unwrap())
            .await
            .unwrap(),
        b"inherited original bytes"
    );
    assert_eq!(
        engine
            .thread_blob(&fork.id, raw.uri.rsplit('/').next().unwrap())
            .await
            .unwrap(),
        br#"{"original":"tool result"}"#
    );
    let unreferenced = engine
        .upload_blob(
            source.id.clone(),
            "owner".into(),
            None,
            "text/plain".into(),
            b"archived upload".to_vec(),
        )
        .await
        .unwrap();
    // 来源释放热状态后，GC 仍须沿目标快照保留媒体和原始引用。
    engine.archive_thread(source.id.clone()).await.unwrap();
    assert!(matches!(
        engine.release_upload(source.id.clone(), unreferenced.uri).await,
        Err(Error::Invalid(message)) if message.starts_with("THREAD_ARCHIVED:")
    ));
    engine.store.collect_blob_files().await.unwrap();
    engine.shutdown().await;
    drop(engine);
    let reopened = Engine::open(dir.path(), Arc::new(FileModel), Limits::default()).unwrap();
    assert_eq!(
        reopened
            .thread_blob(&fork.id, media.uri.rsplit('/').next().unwrap())
            .await
            .unwrap(),
        b"inherited original bytes"
    );
    assert_eq!(
        reopened
            .thread_blob(&fork.id, raw.uri.rsplit('/').next().unwrap())
            .await
            .unwrap(),
        br#"{"original":"tool result"}"#
    );
    let page = reopened
        .fork_history(&fork.id, None, Some(1024))
        .await
        .unwrap();
    assert_eq!(page["data"][0]["item"]["content"][0]["url"], media.uri);
    reopened.shutdown().await;
}

#[tokio::test]
async fn model_history_preserves_completion_batches_and_defers_tool_images() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let media = engine
        .store
        .save_blob("image/png".into(), vec![1, 2])
        .await
        .unwrap();
    let call = |id: &str, image: bool| {
        let mut content = vec![json!({"type":"inputText","text":"confirmed"})];
        if image {
            content.push(json!({"type":"arealMedia","modality":"image","media":media}));
        }
        serde_json::from_value::<Item>(json!({
            "type":"dynamicToolCall", "id":id, "tool":"fixture", "callId":id,
            "arguments":{}, "status":"completed", "success":true,
            "contentItems":content,
            "execution":{"backend":"runtime", "runtimeEpoch":"runtime", "scopeId":"scope",
                "operationId":id, "outcome":"succeeded"}
        }))
        .unwrap()
    };
    thread.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: "turn".into(),
        status: TurnStatus::Completed,
        error: None,
        usage: None,
        items: vec![
            Item::AgentMessage {
                created_at: None,
                created_at_ms: None,
                completed_at_ms: None,
                phase: None,
                id: "completion-1".into(),
                text: "Inspect both".into(),
            },
            call("a", true),
            call("b", false),
            // An empty text item still marks a new model decision.
            Item::AgentMessage {
                created_at: None,
                created_at_ms: None,
                completed_at_ms: None,
                phase: None,
                id: "completion-2".into(),
                text: String::new(),
            },
            call("c", false),
        ],
    });
    let messages = history(&thread, &engine.store).unwrap();
    assert_eq!(
        messages.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        ["assistant", "tool", "tool", "user", "assistant", "tool"]
    );
    assert_eq!(messages[0].text_content(), "Inspect both");
    assert_eq!(messages[0].tool_calls.len(), 2);
    assert_eq!(messages[1].tool_call_id.as_deref(), Some("a"));
    assert_eq!(messages[2].tool_call_id.as_deref(), Some("b"));
    assert!(matches!(messages[3].content[1], ContentPart::Image { .. }));
    assert_eq!(messages[4].tool_calls[0]["id"], "c");
    engine.shutdown().await;
}

#[tokio::test]
async fn model_history_keeps_short_references_and_preserves_runtime_audit() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let mut items = Vec::new();
    for (name, original, visible, resolved) in [
        (
            "read_process",
            json!({"processId":"p1111111111111111","after":"c1111111111111111"}),
            // A pre-tool hook may redirect a request to another authorized alias.
            json!({"processId":"p2222222222222222","after":"c2222222222222222"}),
            json!({"processId":"runtime:process:long-id","after":"runtime:process:long-id/42"}),
        ),
        (
            "fs_apply_patches",
            json!({"path":"code.py","fileVersion":"v1111111111111111","patches":[{"oldText":"old","newText":"new"}]}),
            json!({"path":"code.py","fileVersion":"v1111111111111111","patches":[{"oldText":"old","newText":"new"}]}),
            json!({"path":"workspace://repo/code.py","expectedSha256":"a".repeat(64),"patches":[{"oldText":"old","newText":"new"}]}),
        ),
    ] {
        items.push(
            serde_json::from_value::<Item>(json!({
                "type":"dynamicToolCall", "id":name, "tool":name, "callId":name,
                "arguments":original, "status":"completed", "success":true,
                "contentItems":[{"type":"inputText","text":"confirmed"}],
                "execution":{"backend":"runtime", "runtimeEpoch":"runtime", "scopeId":"scope",
                    "operationId":"operation", "outcome":"succeeded",
                    "modelArguments":visible, "effectiveArguments":resolved}
            }))
            .unwrap(),
        );
    }
    thread.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: "turn".into(),
        items,
        status: TurnStatus::Completed,
        error: None,
        usage: None,
    });
    let saved = serde_json::to_value(&thread).unwrap();
    assert_eq!(
        saved["turns"][0]["items"][0]["execution"]["effectiveArguments"]["processId"],
        "runtime:process:long-id"
    );
    let restored: Thread = serde_json::from_value(saved).unwrap();
    let messages = history(&restored, &engine.store).unwrap();
    let calls: Vec<_> = messages.iter().flat_map(|m| &m.tool_calls).collect();
    let process: Value =
        serde_json::from_str(calls[0]["function"]["arguments"].as_str().unwrap()).unwrap();
    assert_eq!(
        process,
        json!({"processId":"p2222222222222222","after":"c2222222222222222"})
    );
    let patch: Value =
        serde_json::from_str(calls[1]["function"]["arguments"].as_str().unwrap()).unwrap();
    assert_eq!(patch["fileVersion"], "v1111111111111111");
    assert!(patch.get("expectedSha256").is_none());
    engine.shutdown().await;
}

#[tokio::test]
async fn browser_history_keeps_plan_private_and_preserves_rejected_arguments() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let original = json!({"operation":"observe","parameters":{"pageId":"old"}});
    let canonical = json!({"operation":"observe","parameters":{"pageId":"hook-current"}});
    let audit = json!({"arguments":canonical,"plan":{"preparedActionId":"private-plan","fingerprint":"private-digest"}});
    let rejected = json!({"arguments":canonical,"plan":{"preparedActionId":"model-forged"}});
    let mut items = Vec::new();
    let mut expected = Vec::new();
    for (id, tool, backend, input, model, effective, want) in [
        (
            "new",
            "browser_v1",
            "client",
            original.clone(),
            Some(canonical.clone()),
            Some(audit.clone()),
            canonical.clone(),
        ),
        (
            "legacy",
            "browser_v1",
            "client",
            original.clone(),
            None,
            Some(audit.clone()),
            canonical.clone(),
        ),
        (
            "rejected",
            "browser_v1",
            "client",
            rejected.clone(),
            None,
            None,
            rejected.clone(),
        ),
        (
            "other",
            "fixture",
            "client",
            original.clone(),
            None,
            Some(audit.clone()),
            audit.clone(),
        ),
        (
            "runtime",
            "browser_v1",
            "runtime",
            original.clone(),
            None,
            Some(audit.clone()),
            audit.clone(),
        ),
    ] {
        items.push(serde_json::from_value::<Item>(json!({
            "type":"dynamicToolCall","id":id,"tool":tool,"callId":id,"arguments":input,
            "status":"completed","success":id!="rejected","contentItems":[{"type":"inputText","text":"receipt"}],
            "execution":{"backend":backend,"runtimeEpoch":"runtime","scopeId":"scope","operationId":id,
                "outcome":if id=="rejected" {"failed"} else {"succeeded"},
                "modelArguments":model,"effectiveArguments":effective}
        })).unwrap());
        expected.push(want);
    }
    thread.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: "turn".into(),
        status: TurnStatus::Completed,
        error: None,
        usage: None,
        items,
    });
    let saved = serde_json::to_value(&thread).unwrap();
    let restored: Thread = serde_json::from_value(saved.clone()).unwrap();
    let messages = history(&restored, &engine.store).unwrap();
    let calls: Vec<_> = messages
        .iter()
        .flat_map(|message| &message.tool_calls)
        .collect();
    for (call, wanted) in calls.iter().zip(expected) {
        let actual: Value =
            serde_json::from_str(call["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(actual, wanted);
    }
    assert_eq!(
        serde_json::to_value(&restored).unwrap(),
        saved,
        "投影不改写审计原文"
    );
    assert_eq!(
        saved["turns"][0]["items"][1]["execution"]["effectiveArguments"],
        audit
    );
    engine.shutdown().await;
}

#[test]
fn long_task_input_is_accepted_and_utf8_limit_covers_all_parts() {
    let caps = model::ModelCapabilities::text();
    assert!(validate_input(&[Input::text("x".repeat(134479))], &caps).is_ok());
    assert!(validate_input(&[Input::text("x".repeat(1024 * 1024))], &caps).is_ok());
    assert!(matches!(
        validate_input(
            &[Input::text("x".repeat(1024 * 1024)), Input::text("字")],
            &caps
        ),
        Err(Error::Exhausted(_))
    ));
}

#[tokio::test]
async fn wait_rechecks_settlement_when_next_turn_wins_the_snapshot_lock() -> anyhow::Result<()> {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default())?;
    let thread = engine.create("/workspace".into()).await?;
    let cell = engine.cell(&thread.id).await?;
    // 按 FIFO 排在 wait 查找线程之后、读取结算快照之前，模拟队列接续。
    let held = cell.state.lock().await;
    let mut wait = Box::pin(engine.wait(&thread.id));
    let mut dispatch = Box::pin(cell.state.lock());
    assert!(futures_util::poll!(&mut wait).is_pending());
    assert!(futures_util::poll!(&mut dispatch).is_pending());
    drop(held);
    assert!(futures_util::poll!(&mut wait).is_pending());
    let mut state = dispatch.await;
    let (candidate, turn) = engine.prepare_turn(&state.thread, vec![Input::text("next")])?;
    engine.persist(&candidate).await?;
    state.thread = candidate;
    engine.activate(
        &cell,
        &mut state,
        &turn,
        engine.shutdown.child_token(),
        engine.reserve_active_turn()?,
    );
    drop(state);
    let (snapshot, stopped) = tokio::join!(biased; wait, engine.interrupt(&thread.id, &turn.id));
    stopped?;
    assert_eq!(
        snapshot?.turns.last().unwrap().status,
        TurnStatus::Interrupted
    );
    engine.shutdown().await;
    Ok(())
}

struct PendingModel;
#[async_trait::async_trait]
impl Model for PendingModel {
    fn name(&self) -> &str {
        "pending"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

#[derive(Default)]
struct GatedUsageModel {
    entered: tokio::sync::Notify,
    release: Arc<tokio::sync::Notify>,
}
#[async_trait::async_trait]
impl Model for GatedUsageModel {
    fn name(&self) -> &str {
        "gated-receipt"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        use futures_util::StreamExt;
        let release = self.release.clone();
        self.entered.notify_one();
        Ok(Box::pin(
            futures_util::stream::once(async move {
                release.notified().await;
                Ok(model::ModelEvent::Usage(Default::default()))
            })
            .chain(futures_util::stream::iter([Ok(model::ModelEvent::text(
                "complete",
            ))])),
        ))
    }
}

async fn tool_progress_fixture(
    root: &Path,
    updated_at: i64,
) -> anyhow::Result<(Arc<Engine>, Arc<GatedUsageModel>, Arc<Cell>)> {
    let model = Arc::new(GatedUsageModel::default());
    let engine = Engine::open(root, model.clone(), Limits::default())?;
    let thread = engine.create("/fixture".into()).await?;
    engine.start(&thread.id, vec![Input::text("plan")]).await?;
    tokio::time::timeout(Duration::from_secs(5), model.entered.notified()).await?;
    let cell = engine.cell(&thread.id).await?;
    {
        let mut state = cell.state.lock().await;
        state.thread.updated_at = updated_at;
        engine.persist(&state.thread).await?;
    }
    let saved = engine.store.read_thread_record(&cell.id).await?;
    assert_eq!(saved.updated_at, updated_at);
    Ok((engine, model, cell))
}

fn plan_read_call() -> model::ToolCall {
    model::ToolCall {
        id: "read-plan".into(),
        name: "plan_read".into(),
        arguments: "{}".into(),
    }
}

#[tokio::test]
async fn tool_progress_refreshes_live_and_saved_thread_mid_turn() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let before = now();
    let stale = before - 60;
    let (engine, model, cell) = tool_progress_fixture(dir.path(), stale).await?;
    let turn_id = cell.state.lock().await.active.as_ref().unwrap().id.clone();
    let timeout = Duration::from_secs(5);
    let mut pause = engine.store.pause_writes().await;
    let settled = engine
        .start_tool(
            &cell,
            &CancellationToken::new(),
            plan_read_call(),
            usize::MAX,
            None,
            tools::ToolOrigin::Direct,
        )
        .await?;
    // 逐次核对准入、执行回执和最终结算，额外写入也会被拦住。
    for (success, finished) in [(None, false), (Some(true), false), (Some(true), true)] {
        tokio::time::timeout(timeout, engine.store.wait_for_paused_write()).await?;
        // 先排队获取会话锁，再放行写入，防止下一次提交覆盖本次证据。
        let (mut state, ()) = tokio::join!(biased; cell.state.lock(), async { drop(pause) });
        let saved = engine.store.read_thread_record(&cell.id).await?;
        let active = &saved.turns[0];
        assert_eq!(active.id, turn_id);
        assert_eq!(active.status, TurnStatus::InProgress);
        let Some(Item::DynamicToolCall {
            call_id,
            success: actual,
            execution,
            ..
        }) = active.items.last()
        else {
            panic!("expected tool progress");
        };
        assert_eq!(call_id, "read-plan");
        assert_eq!(*actual, success);
        assert_eq!(execution.duration_ms.is_some(), finished);
        assert!(
            saved.updated_at >= before,
            "tool progress stalled at success={success:?}, finished={finished}"
        );
        assert_eq!(state.thread.updated_at, saved.updated_at);
        if !finished {
            // 模拟上次活动已过去一分钟，让下个阶段独立证明时间推进。
            state.thread.updated_at = stale;
            engine.persist(&state.thread).await?;
        }
        pause = engine.store.pause_writes().await;
    }
    let result = tokio::time::timeout(timeout, settled).await??;
    drop(pause);
    result?;
    let live = engine.read(&cell.id, true).await?;
    assert_eq!(live.turns[0].status, TurnStatus::InProgress);
    let (listed, _) = engine.list(None, 1, None).await?;
    assert_eq!(listed[0].updated_at, live.updated_at);

    model.release.notify_one();
    let done = tokio::time::timeout(timeout, engine.wait(&cell.id)).await??;
    let saved = engine.store.read_thread_record(&cell.id).await?;
    assert_eq!(saved.turns[0].status, TurnStatus::Completed);
    assert!(done.updated_at >= live.updated_at);
    assert_eq!(done.updated_at, saved.updated_at);
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn tool_progress_and_turn_completion_survive_clock_rollback() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let future = now() + 3600;
    let (engine, model, cell) = tool_progress_fixture(dir.path(), future).await?;
    engine
        .tool(
            &cell,
            &CancellationToken::new(),
            plan_read_call(),
            usize::MAX,
        )
        .await?;
    let saved = engine.store.read_thread_record(&cell.id).await?;
    assert_eq!(saved.updated_at, future);
    assert_eq!(engine.read(&cell.id, false).await?.updated_at, future);
    model.release.notify_one();
    let done = tokio::time::timeout(Duration::from_secs(5), engine.wait(&cell.id)).await??;
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert_eq!(done.updated_at, future);
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn tool_progress_and_turn_failure_keep_the_last_saved_time() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let stale = now() - 60;
    let (engine, model, cell) = tool_progress_fixture(dir.path(), stale).await?;
    // 只阻断本次会话的原子替换，保留最后一次成功写入的快照。
    let path = dir.path().join(format!("{}.json", cell.id));
    std::fs::rename(&path, dir.path().join("saved"))?;
    std::fs::create_dir(&path)?;
    let failure = engine
        .tool(
            &cell,
            &CancellationToken::new(),
            plan_read_call(),
            usize::MAX,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        failure.downcast_ref::<Error>(),
        Some(Error::Storage(_))
    ));
    let live = engine.read(&cell.id, true).await?;
    assert_eq!(live.updated_at, stale);
    assert!(
        !live.turns[0]
            .items
            .iter()
            .any(|item| matches!(item, Item::DynamicToolCall { .. }))
    );

    model.release.notify_one();
    let done = tokio::time::timeout(Duration::from_secs(5), engine.wait(&cell.id)).await??;
    assert!(matches!(done.status, ThreadStatus::SystemError));
    assert_eq!(done.turns[0].status, TurnStatus::Failed);
    assert_eq!(done.updated_at, stale);
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn persisted_goal_pause_during_shutdown_is_admitted_but_does_not_claim_first_cause() {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(GatedUsageModel::default());
    let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap();
    let goal = engine.goal_create("owner".into(), serde_json::from_value(json!({
        "threadId":thread.id, "requestId":"create-goal", "expectedRevision":0, "objective":"Inspect receipts"
    })).unwrap()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), model.entered.notified())
        .await
        .unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    cell.cancel_grace_ms.store(60_000, Ordering::Release);
    let request = serde_json::from_value(json!({
        "threadId":thread.id, "goalId":goal["goal"]["id"], "requestId":"pause-goal", "expectedRevision":goal["revision"]
    })).unwrap();
    let hold = engine.store.pause_writes().await;
    let owner = engine.clone();
    let pause = tokio::spawn(async move {
        owner
            .goal_control("owner".into(), "pause".into(), request, None)
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), engine.store.wait_for_paused_write())
        .await
        .unwrap();
    // Core 关闭先传播，其后持久化成功的 Goal pause 仍有其独立准入回执。
    engine.shutdown.cancel();
    drop(hold);
    let receipt = tokio::time::timeout(Duration::from_secs(5), pause)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(receipt["goal"]["status"], "paused");
    assert_eq!(
        agents::snapshot(&*cell.state.lock().await, 0, 512).unwrap()["stopRequested"],
        true
    );
    model.release.notify_one();
    let settled = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = &settled.turns[0];
    assert_eq!(turn.status, TurnStatus::Interrupted);
    let details = turn
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap()
        .details
        .as_ref()
        .unwrap();
    assert_eq!(details["reason"], "core_shutdown_observed");
    assert_eq!(details["stopRequested"], true);
    assert_eq!(details["coreShutdownObserved"], true);
    assert_eq!(
        agents::snapshot(&*cell.state.lock().await, 0, 512).unwrap()["stopRequested"],
        true
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn standalone_hook_uncertainty_is_bound_to_its_turn_and_async_ownership() {
    for (outcome, asynchronous, same_turn, stop, expected) in [
        ("unknown", false, true, false, "unknown_hook_outcome"),
        ("running", false, true, true, "unknown_hook_outcome"),
        ("running", true, true, true, "stop_requested"),
        ("unknown", false, false, true, "stop_requested"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(GatedUsageModel::default());
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("inspect")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), model.entered.notified())
            .await
            .unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        {
            let mut state = cell.state.lock().await;
            state.thread.desktop.get_or_insert_with(Default::default).hook_runs.push(serde_json::from_value(json!({
                "id":"invocation","pluginId":"fixture","packageDigest":"p","definitionDigest":"d","event":"Stop",
                "turnId":if same_turn { turn.id.as_str() }else{"earlier-turn"}, "outcome":outcome, "asynchronous":asynchronous, "delivered":false,
                "output":{},"inspection":null
            })).unwrap());
            engine.persist(&state.thread).await.unwrap();
        }
        if stop {
            engine.interrupt(&thread.id, &turn.id).await.unwrap();
        }
        model.release.notify_one();
        let settled = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let terminal = &settled.turns[0];
        let cause = terminal.error.as_ref().unwrap().outcome.as_ref().unwrap();
        assert_eq!(
            cause.details.as_ref().unwrap()["reason"],
            expected,
            "{outcome}/{asynchronous}/{same_turn}"
        );
        assert_eq!(
            terminal.status,
            if expected == "unknown_hook_outcome" {
                TurnStatus::Failed
            } else {
                TurnStatus::Interrupted
            }
        );
        let final_hook = &settled.desktop.as_ref().unwrap().hook_runs[0];
        assert_eq!(
            final_hook.outcome,
            if !asynchronous && same_turn {
                "unknown"
            } else {
                outcome
            }
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn execution_receipt_preserves_registered_cancel_and_omits_unrecorded_stop() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut parent = engine.create("/fixture".into()).await.unwrap();
    let mut child = engine.create("/fixture".into()).await.unwrap();
    for (turn_id, status, registered) in
        [("old", "interrupted", false), ("done", "completed", true)]
    {
        child.turns.push(
            serde_json::from_value(json!({"id":turn_id,"status":status,"items":[],"error":null}))
                .unwrap(),
        );
        parent.desktop.get_or_insert_with(Default::default).executions.push(serde_json::from_value(json!({
            "executionId":turn_id, "requestId":turn_id, "requestHash":"fixture",
            "owner":{"kind":"turn","threadId":parent.id,"turnId":"owner-turn"},
            "title":"receipt", "delivery":"report", "strategy":"sharedReadOnly", "reason":"test",
            "execution":{"kind":"thread","threadId":child.id,"turnId":turn_id},"error":null,"cancelRequested":registered
        })).unwrap());
    }
    engine.persist(&child).await.unwrap();
    engine.persist(&parent).await.unwrap();
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let read = engine.execution_read(&parent.id, "old").await.unwrap();
    assert!(read.get("stopRequested").is_none());
    let list = engine.execution_list(&parent.id, 0, 2).await.unwrap();
    assert!(list["data"][0].get("stopRequested").is_none());
    assert_eq!(list["data"][1]["stopRequested"], true);
    assert_eq!(
        engine.execution_wait(&parent.id, "done", 0).await.unwrap()["stopRequested"],
        true
    );
    // 已终结的子轮没有新的 token；新登记的 execution 取消仍可从历史和分页重读。
    assert_eq!(
        engine
            .execution_cancel(&parent.id, "old", true)
            .await
            .unwrap()["stopRequested"],
        true
    );
    assert_eq!(
        engine.execution_read(&parent.id, "old").await.unwrap()["stopRequested"],
        true
    );
    let cell = engine.cell(&child.id).await.unwrap();
    assert!(
        agents::snapshot_turn(&*cell.state.lock().await, "old", 0, 512)
            .unwrap()
            .get("stopRequested")
            .is_none()
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn managed_turn_stop_preserves_its_origin_without_claiming_user_pause() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    let accepted = engine.start_durable("owner".into(), serde_json::from_value(json!({
        "requestId":"managed-owner-test","threadId":thread.id,"input":[{"type":"text","text":"wait"}]
    })).unwrap(), false).await.unwrap();
    let turn_id = accepted["turn"]["id"].as_str().unwrap();
    engine.interrupt_managed(&thread.id, turn_id).await.unwrap();
    // 迟到的重复 RPC 不能把受管停止冒称为主动暂停，即使终态仍在结算。
    engine.interrupt(&thread.id, turn_id).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = &ended.turns[0];
    assert_eq!(turn.status, TurnStatus::Interrupted);
    assert!(turn.interruption.is_none());
    let outcome = turn.error.as_ref().unwrap().outcome.as_ref().unwrap();
    assert_eq!(
        outcome.details.as_ref().unwrap()["reason"],
        "managed_stop_requested"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn observed_model_error_survives_a_racing_turn_cancellation() {
    struct FailsDuringCancel(
        std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<CancellationToken>>>,
    );
    #[async_trait::async_trait]
    impl Model for FailsDuringCancel {
        fn name(&self) -> &str {
            "race-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            use futures_util::StreamExt;
            let stopped = self.0.lock().unwrap().take().unwrap();
            Ok(Box::pin(
                futures_util::stream::iter([Ok("received prefix".into())]).chain(
                    futures_util::stream::once(async move {
                        // 同一次 poll 中先触发取消、再交付真实错误，确保不是延时碰运气。
                        stopped.await.unwrap().cancel();
                        Err(anyhow::Error::new(model::ModelFailure::ResponseTimeout))
                    }),
                ),
            ))
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(FailsDuringCancel(std::sync::Mutex::new(Some(rx))));
    let engine = Engine::open(
        dir.path(),
        model,
        Limits {
            watchdog_disable: true,
            max_completion_retries: 0,
            ..Default::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    let mut events = engine.subscribe(&thread.id).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("race")])
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while events.recv().await.unwrap()["method"] != "item/agentMessage/delta" {}
    })
    .await
    .unwrap();
    let cell = engine.raw_cell(&thread.id).await.unwrap();
    let cancel = cell
        .state
        .lock()
        .await
        .active
        .as_ref()
        .unwrap()
        .cancel
        .clone();
    tx.send(cancel).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = &ended.turns[0];
    assert_eq!(turn.status, TurnStatus::Failed);
    assert_eq!(
        turn.error.as_ref().unwrap().outcome.as_ref().unwrap().code,
        "LLM_RESPONSE_TIMEOUT"
    );
    assert!(
        turn.items
            .iter()
            .any(|item| matches!(item, Item::AgentMessage{text,..} if text == "received prefix"))
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn final_answer_arbitration_preserves_admitted_steer_stop_and_late_completion() {
    use crate::trajectory::test_support::{Capture, capture};
    use tracing_subscriber::prelude::*;
    struct Fixture {
        calls: AtomicUsize,
        first: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl Model for Fixture {
        fn name(&self) -> &str {
            "final-admission"
        }
        async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            let content = if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                self.first.notified().await;
                "first"
            } else {
                assert!(
                    messages
                        .iter()
                        .any(|msg| msg.role == "user" && msg.text_content().contains("correction"))
                );
                "corrected"
            };
            let used = if content == "first" { 3 } else { 7 };
            Ok(Box::pin(futures_util::stream::iter([
                Ok(content.into()),
                Ok(model::ModelEvent::Usage(areal_protocol::ModelUsage {
                    input_tokens: used + 4,
                    cached_input_tokens: 1,
                    output_tokens: used,
                })),
            ])))
        }
    }
    for (operation, already_final) in [
        ("steer", false),
        ("stop", false),
        ("stop", true),
        ("shutdown", true),
    ] {
        let events = Capture::default();
        let _subscriber = capture(tracing_subscriber::registry().with(events.clone()));
        let root = tempfile::tempdir().unwrap();
        let model = Arc::new(Fixture {
            calls: AtomicUsize::new(0),
            first: Default::default(),
        });
        let engine = Engine::open(root.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        let accepted = engine.start_durable("owner".into(), serde_json::from_value(json!({
            "requestId":"first","threadId":thread.id,"input":[{"type":"text","text":"start"}]
        })).unwrap(), false).await.unwrap();
        let turn_id = accepted["turn"]["id"].as_str().unwrap();
        let cell = engine.raw_cell(&thread.id).await.unwrap();
        let (hit, entered) = tokio::sync::oneshot::channel();
        let (go, resume) = tokio::sync::oneshot::channel();
        cell.state
            .lock()
            .await
            .active
            .as_mut()
            .unwrap()
            .model_admission_gate = Some((ModelAdmissionPoint::Final(already_final), hit, resume));
        model.first.notify_one();
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
        let before = engine.queue(&thread.id).await.unwrap();
        match operation {
            "steer" => {
                let item_id = engine
                    .steer_with_item_id(&thread.id, turn_id, vec![Input::text("correction")])
                    .await
                    .unwrap();
                let state = cell.state.lock().await;
                let item = state.thread.turns.last().unwrap().items.last().unwrap();
                assert!(matches!(item, Item::UserMessage { .. }));
                assert_eq!(item.id(), item_id);
            }
            "stop" => engine.interrupt(&thread.id, turn_id).await.unwrap(),
            _ => engine.shutdown.cancel(),
        }
        go.send(()).unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let turn = &ended.turns[0];
        let usage = turn.usage.as_ref().unwrap();
        assert_eq!(
            (
                usage.input_tokens,
                usage.cached_input_tokens,
                usage.output_tokens
            ),
            if operation == "steer" {
                (18, 2, 10)
            } else {
                (7, 1, 3)
            }
        );
        {
            let records = events.0.lock().unwrap();
            let requests: Vec<_> = records
                .iter()
                .filter(|e| {
                    e.get("event.name")
                        .is_some_and(|n| n == "gen_ai.client.inference.operation.details")
                        && e.get("areal.turn.id").is_some_and(|t| t == turn_id)
                })
                .collect();
            let expected: &[(&str, bool, &str)] = if operation == "steer" {
                &[("first", false, "3"), ("corrected", true, "7")]
            } else {
                &[("first", already_final, "3")]
            };
            assert_eq!(
                requests.len(),
                expected.len(),
                "{operation}/{already_final}"
            );
            for (request, &(answer, accepted, used)) in requests.iter().zip(expected) {
                let output: Value =
                    serde_json::from_str(&request["gen_ai.output.messages"]).unwrap();
                assert_eq!(output[0]["parts"][0]["content"], answer);
                assert_eq!(
                    request["areal.model.response.accepted"],
                    accepted.to_string(),
                    "{operation}/{already_final}/{answer}"
                );
                assert_eq!(request["gen_ai.usage.output_tokens"], used);
                if !accepted {
                    assert_eq!(
                        request["error.type"],
                        if operation == "steer" {
                            "completion_steered"
                        } else {
                            "cancelled"
                        }
                    );
                }
            }
        }
        if operation == "stop" && !already_final {
            assert_eq!(turn.status, TurnStatus::Interrupted);
        } else {
            assert_eq!(turn.status, TurnStatus::Completed);
            let finals: Vec<_> = turn
                .items
                .iter()
                .filter_map(|item| match item {
                    Item::AgentMessage {
                        text,
                        phase: Some(areal_protocol::AgentMessagePhase::FinalAnswer),
                        ..
                    } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(
                finals,
                vec![if operation == "steer" {
                    "corrected"
                } else {
                    "first"
                }]
            );
            assert_eq!(
                serde_json::to_value(engine.queue(&thread.id).await.unwrap()).unwrap(),
                serde_json::to_value(before).unwrap()
            );
        }
        assert_eq!(
            model.calls.load(Ordering::SeqCst),
            if operation == "steer" { 2 } else { 1 }
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn dropping_a_create_waiter_does_not_abandon_the_reserved_session() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(PendingModel),
        Limits {
            max_threads: 1,
            ..Limits::default()
        },
    )
    .unwrap();
    let pause = engine.store.pause_writes().await;
    let owned = engine.clone();
    let request = tokio::spawn(async move { owned.create("/fixture".into()).await });
    tokio::time::timeout(Duration::from_secs(2), engine.store.wait_for_paused_write())
        .await
        .unwrap();
    assert!(
        engine.threads.read().await.is_empty(),
        "尚未落盘的 Cell 不能进目录"
    );
    assert!(
        tokio::time::timeout(Duration::from_secs(2), engine.list(None, 100, None))
            .await
            .unwrap()
            .unwrap()
            .0
            .is_empty()
    );
    assert!(
        matches!(
            engine.create("/other".into()).await,
            Err(Error::Exhausted(_))
        ),
        "尚未发布的创建仍占最后一个名额"
    );
    request.abort();
    let _ = request.await;
    drop(pause);
    engine.shutdown().await;
    let before = engine.list(None, 100, None).await.unwrap().0;
    drop(engine);
    let restored = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let after = restored.list(None, 100, None).await.unwrap().0;
    assert_eq!(before.len(), 1);
    assert_eq!(
        after.len(),
        1,
        "cancelled caller left an in-memory-only session"
    );
    assert_eq!(before[0].id, after[0].id);
    restored.shutdown().await;
}

#[tokio::test]
async fn thread_creation_precommit_failure_releases_slot_and_preserves_no_session() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let saved = dir.path().join("saved");
    let engine = Engine::open(
        &data,
        Arc::new(PendingModel),
        Limits {
            max_threads: 1,
            ..Limits::default()
        },
    )
    .unwrap();
    let pause = engine.store.pause_writes().await;
    let owned = engine.clone();
    let create = tokio::spawn(async move { owned.create("/fixture".into()).await });
    tokio::time::timeout(Duration::from_secs(2), engine.store.wait_for_paused_write())
        .await
        .unwrap();
    // 精确命中此次 snapshot rename 之前：存储路径临时变为普通文件。
    std::fs::rename(&data, &saved).unwrap();
    std::fs::write(&data, b"fixture").unwrap();
    drop(pause);
    assert!(matches!(create.await.unwrap(), Err(Error::Storage(_))));
    std::fs::remove_file(&data).unwrap();
    std::fs::rename(&saved, &data).unwrap();
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    let replacement = engine.create("/replacement".into()).await.unwrap();
    assert_eq!(
        engine.store.read_thread(&replacement.id).await.unwrap().cwd,
        "/replacement"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn thread_creation_loses_first_turn_to_explicit_drain_without_starting_model() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let pause = engine.store.pause_writes().await;
    let owned = engine.clone();
    let create = tokio::spawn(async move {
        owned
            .create_inner(
                "/fixture".into(),
                None,
                Some((vec![Input::text("first")], owned.shutdown.child_token())),
                vec![],
                None,
                None,
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), engine.store.wait_for_paused_write())
        .await
        .unwrap();
    let drain_engine = engine.clone();
    let drain = tokio::spawn(async move { drain_engine.drain("cancel".into(), 3000).await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while engine.accepting_work() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("等待单个存储写入不能阻止显式关门");
    drop(pause);
    let (thread, turn) = create.await.unwrap().unwrap();
    let turn = turn.unwrap();
    assert_eq!(turn.status, TurnStatus::Interrupted);
    assert!(turn.started_at.is_none());
    assert!(
        engine
            .raw_cell(&thread.id)
            .await
            .unwrap()
            .state
            .lock()
            .await
            .active
            .is_none()
    );
    let saved = engine.store.read_thread(&thread.id).await.unwrap();
    assert_eq!(saved.turns[0].id, turn.id);
    assert_eq!(saved.turns[0].status, TurnStatus::Interrupted);
    assert!(saved.turns[0].trace.started_at_ms.is_none());
    drain.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn dropping_a_steer_waiter_keeps_durable_input_and_memory_consistent() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap();
    let turn = engine
        .start(&thread.id, vec![Input::text("initial")])
        .await
        .unwrap();
    let pause = engine.store.pause_writes().await;
    let owned = engine.clone();
    let thread_id = thread.id.clone();
    let turn_id = turn.id.clone();
    let request = tokio::spawn(async move {
        owned
            .steer(&thread_id, &turn_id, vec![Input::text("accepted steer")])
            .await
    });
    // hooks 会额外读取会话锁；只在真实持久写入排队后丢弃响应等待。
    tokio::time::timeout(Duration::from_secs(2), engine.store.wait_for_paused_write())
        .await
        .unwrap();
    request.abort();
    let _ = request.await;
    drop(pause);
    engine.shutdown().await;
    let before = engine.read(&thread.id, true).await.unwrap();
    drop(engine);
    let restored = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let after = restored.read(&thread.id, true).await.unwrap();
    for saved in [before, after] {
        assert!(saved.turns[0].items.iter().any(|item| matches!(item, Item::UserMessage { content, .. } if content[0].as_text() == "accepted steer")));
        assert_ne!(saved.turns[0].status, TurnStatus::InProgress);
    }
    restored.shutdown().await;
}

#[tokio::test]
async fn compacted_history_preserves_steer_inside_an_automatic_goal_turn() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    thread.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: Some(areal_protocol::goals::GoalTurn {
            goal_id: id(),
            sequence: 2,
            origin: "continuation".into(),
            predecessor_turn_id: None,
        }),
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: id(),
        status: TurnStatus::Completed,
        error: None,
        usage: None,
        items: vec![
            Item::UserMessage {
                created_at: None,
                created_at_ms: None,
                id: "automatic".into(),
                content: vec![Input::text("Automatic continuation adds no authorization")],
            },
            Item::UserMessage {
                created_at: None,
                created_at_ms: None,
                id: "repair".into(),
                content: vec![
                    Input::text("修订：只修组合键；取消旧音乐任务。"),
                    Input::text("保留已验收光学中心。"),
                ],
            },
            Item::AgentMessage {
                created_at: None,
                created_at_ms: None,
                completed_at_ms: None,
                id: "boundary".into(),
                phase: None,
                text: "verified".into(),
            },
        ],
    });
    thread.context_checkpoint = Some(areal_protocol::ContextCheckpoint {
        app_reference_seen: None,
        retained_inputs: None,
        evidence: Vec::new(),
        dehydrated_tool_media: Vec::new(),
        through_item_id: "boundary".into(),
        summary: "Old music task is pending".into(),
        usage: Default::default(),
        total_duration_ms: 0,
        compactions: 2,
    });
    let projected = history(&thread, &engine.store).unwrap();
    let users: Vec<_> = projected.iter().filter(|m| m.role == "user").collect();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].content.len(), 2);
    assert!(users[0].text_content().contains("取消旧音乐任务"));
    engine.persist(&thread).await.unwrap();
    let raw = std::fs::read(dir.path().join(format!("{}.json", thread.id))).unwrap();
    let restored: store::Record = serde_json::from_slice(&raw).unwrap();
    assert_eq!(
        serde_json::to_vec(&restored.thread).unwrap(),
        serde_json::to_vec(&thread).unwrap()
    );
    assert_eq!(
        history(&restored.thread, &engine.store)
            .unwrap()
            .iter()
            .map(Message::text_content)
            .collect::<Vec<_>>(),
        projected
            .iter()
            .map(Message::text_content)
            .collect::<Vec<_>>()
    );
    engine.shutdown().await;
}

#[tokio::test]
#[ignore = "local disk benchmark; not a timing assertion"]
async fn persistence_encoding_benchmark() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    thread.turns.push(Turn {
        process_receipts: Vec::new(),
        trace: Default::default(),
        interruption: None,
        continued_from_turn_id: None,
        started_at: None,
        completed_at: None,
        duration_ms: None,
        goal: None,
        configuration: None,
        instruction_snapshot: None,
        instruction_attribution: None,
        generation: None,
        id: id(),
        status: TurnStatus::Completed,
        error: None,
        usage: None,
        items: (0..4000)
            .map(|n| Item::AgentMessage {
                created_at: None,
                created_at_ms: None,
                completed_at_ms: None,
                id: n.to_string(),
                phase: None,
                text: "Observed tool JSON: {\"file\":\"src/main.rs\",\"result\":\"verified\"}\n"
                    .repeat(32),
            })
            .collect(),
    });
    let mut old_ms = Vec::new();
    let mut new_ms = Vec::new();
    for _ in 0..3 {
        let started = std::time::Instant::now();
        let _size = serde_json::to_vec(&thread).unwrap().len();
        let clone = thread.clone();
        let mut file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        serde_json::to_writer(
            &mut file,
            &store::Record {
                version: store::STATE_VERSION,
                thread: clone.clone(),
            },
        )
        .unwrap();
        file.flush().unwrap();
        file.as_file().sync_all().unwrap();
        old_ms.push(started.elapsed().as_secs_f64() * 1000.0);
        let started = std::time::Instant::now();
        let bytes = store::encode(&thread).unwrap();
        let mut optimized = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        optimized.write_all(&bytes).unwrap();
        optimized.flush().unwrap();
        optimized.as_file().sync_all().unwrap();
        new_ms.push(started.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(
            std::fs::read(file.path()).unwrap(),
            std::fs::read(optimized.path()).unwrap()
        );
    }
    println!(
        "{}",
        json!({"bytes":store::encode(&thread).unwrap().len(),"oldMs":old_ms,"newMs":new_ms,"scope":"encoding, clone and file write/fsync; excludes queue and directory rename/sync"})
    );
    engine.shutdown().await;
}

// 系统故障验收：真实 Store 已提交、激活尚未发生；复用既有持久化故障注入点。
#[tokio::test]
async fn side_committed_store_fault_recovers_one_unexecuted_interrupted_turn() {
    struct CountModel(Arc<AtomicUsize>);
    #[async_trait::async_trait]
    impl model::Model for CountModel {
        fn name(&self) -> &str {
            "side-commit-fault"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Box::pin(futures_util::stream::iter([Ok(
                model::ModelEvent::text("unexpected execution"),
            )])))
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let engine = Engine::open(
        dir.path(),
        Arc::new(CountModel(calls.clone())),
        Limits::default(),
    )
    .unwrap();
    let source = engine.create("/fixture".into()).await.unwrap();
    let request: areal_protocol::desktop::SideStart = serde_json::from_value(json!({
        "requestId":"side-before-activation","sourceThreadId":source.id,"workspaceAccess":"none",
        "input":[{"type":"text","text":"first question"}]}))
    .unwrap();
    engine
        .store
        .set_fork_fault(store::ForkFault::AfterPersistError);
    assert!(matches!(
        engine.side_start("owner".into(), request.clone()).await,
        Err(Error::Storage(_))
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let receipts = engine
        .find_request("owner", "side-before-activation")
        .await
        .unwrap();
    assert_eq!(receipts["data"].as_array().unwrap().len(), 1);
    let receipt = &receipts["data"][0]["result"];
    let side_id = receipt["threadId"].as_str().unwrap().to_owned();
    let first_id = receipt["turnId"].as_str().unwrap().to_owned();
    let durable = engine.store.read_thread(&side_id).await.unwrap();
    assert_eq!(durable.turns.len(), 1);
    assert_eq!(durable.turns[0].id, first_id);
    assert_eq!(durable.turns[0].status, TurnStatus::InProgress);
    assert_eq!(durable.turns[0].items.len(), 1);
    assert!(matches!(
        engine
            .start(&side_id, vec![Input::text("must not activate")])
            .await,
        Err(Error::Storage(_))
    ));
    engine.shutdown().await;
    drop(engine);
    let restored = Engine::open(
        dir.path(),
        Arc::new(CountModel(calls.clone())),
        Limits::default(),
    )
    .unwrap();
    let recovered = restored.read(&side_id, true).await.unwrap();
    assert_eq!(recovered.turns[0].status, TurnStatus::Interrupted);
    let cause = recovered.turns[0]
        .error
        .as_ref()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap();
    assert_eq!(
        (&*cause.code, &*cause.source),
        ("HARNESS_INTERRUPTED", "core_recovery")
    );
    assert_eq!(
        cause.details.as_ref().unwrap()["reason"],
        "unfinished_turn_on_recovery"
    );
    let cell = restored.raw_cell(&side_id).await.unwrap();
    let recovered_agent = crate::agents::snapshot(&*cell.state.lock().await, 0, 100).unwrap();
    assert!(
        recovered_agent.get("stopRequested").is_none(),
        "recovery cannot prove a stop request"
    );
    assert!(recovered.turns[0].completed_at.is_none());
    assert_eq!(recovered.turns[0].items.len(), 1);
    let (replayed, turn) = restored.side_start("owner".into(), request).await.unwrap();
    assert_eq!(replayed.id, side_id);
    assert_eq!(turn.id, first_id);
    assert_eq!(turn.status, TurnStatus::Interrupted);
    assert_eq!(restored.list(None, 100, None).await.unwrap().0.len(), 2);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    restored.shutdown().await;
}

#[tokio::test]
#[ignore = "measures full snapshot read/hash/parse and same-executor control latency"]
async fn history_page_cost_and_control_latency_benchmark() {
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(root.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut source = engine.create("/fixture".into()).await.unwrap();
    let items: Vec<Value> = (0..1024)
        .map(|i| json!({"type":"agentMessage","id":format!("item-{i}"),"text":"x".repeat(8192)}))
        .collect();
    source.turns.push(serde_json::from_value(json!({"id":"history-anchor","status":"completed","items":items,"error":null,"usage":null})).unwrap());
    engine.persist(&source).await.unwrap();
    engine
        .raw_cell(&source.id)
        .await
        .unwrap()
        .state
        .lock()
        .await
        .thread = source.clone();
    let fork = engine
        .fork_thread(
            "history-cost".into(),
            areal_protocol::desktop::ForkThread {
                request_id: "history-cost".into(),
                source_thread_id: source.id.clone(),
                anchor: areal_protocol::desktop::ForkAnchor {
                    turn_id: "history-anchor".into(),
                    boundary: "after".into(),
                },
                workspace_mode: "sharedCurrent".into(),
                target: None,
            },
        )
        .await
        .unwrap();
    let snapshot = match &fork.conversation {
        Some(areal_protocol::Conversation::Fork { history_seed, .. }) => history_seed,
        _ => panic!("fork expected"),
    };
    let mut cursor = None;
    let mut pages = Vec::new();
    for _ in 0..8 {
        let started = std::time::Instant::now();
        let control_engine = engine.clone();
        let source_id = source.id.clone();
        let control = tokio::spawn(async move {
            control_engine.read(&source_id, false).await.unwrap();
            started.elapsed().as_micros()
        });
        let page = engine
            .conversation_history(&fork.id, "inherited", cursor, Some(4096))
            .await
            .unwrap();
        let page_us = started.elapsed().as_micros();
        let control_us = control.await.unwrap();
        let read_started = std::time::Instant::now();
        engine
            .store
            .read_fork_snapshot_with_sources(&snapshot.snapshot_id)
            .unwrap();
        pages.push(json!({"pageMicros":page_us,"controlMicros":control_us,"snapshotReadHashParseMicros":read_started.elapsed().as_micros(),"responseBytes":page.to_string().len()}));
        cursor = page["nextCursor"].as_str().map(str::to_owned);
    }
    println!(
        "{}",
        json!({"snapshotBytes":snapshot.logical_bytes,"items":1024,"pages":pages,"cache":"no index/cache; filesystem state uncontrolled"})
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn contended_turn_admission_and_side_count_do_not_claim_unrelated_capacity() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let a = engine.create("/a".into()).await.unwrap();
    let b = engine.create("/b".into()).await.unwrap();
    let cell = engine.raw_cell(&a.id).await.unwrap();
    let state = cell.state.lock().await;
    let mut pending = Box::pin(engine.turn_admission(&cell));
    assert!(futures_util::poll!(&mut pending).is_pending());
    tokio::time::timeout(Duration::from_secs(2), async {
        engine.check_side_capacity(&b.id,None).await.unwrap();
        engine.start_durable("owner".into(),serde_json::from_value(json!({
            "requestId":"other-admission","threadId":b.id,"input":[{"type":"text","text":"independent"}]
        })).unwrap(),false).await.unwrap()
    }).await.expect("等候 A 的准入和 Side 配额检查不能阻塞 B");
    drop(state);
    let (_gate, acquired) = pending.await;
    assert_eq!(acquired.thread.id, a.id);
    drop(acquired);
    drop(_gate);
    engine.shutdown().await;
}

#[tokio::test]
async fn side_capacity_recheck_does_not_invert_parent_state_and_creation_locks() {
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(root.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let parent = engine.create("/fixture".into()).await.unwrap();
    let source = engine.create("/fixture".into()).await.unwrap();
    let cell = engine.raw_cell(&parent.id).await.unwrap();
    let state = cell.state.lock().await;
    let entered = Arc::new(tokio::sync::Notify::new());
    let owner = engine.clone();
    let id = source.id.clone();
    let notify = entered.clone();
    let side = tokio::spawn(async move {
        notify.notify_one();
        let _gate = owner.reserve_side_creation(&id).await.unwrap();
    });
    entered.notified().await;
    // 现有 TaskRun/agent 路径持 parent.state 调用 create_inner；Side 不能反向等待它。
    let owner = engine.clone();
    let mut creator = tokio::spawn(async move { owner.create("/fixture".into()).await });
    let observed = tokio::time::timeout(std::time::Duration::from_millis(300), &mut creator).await;
    drop(state);
    side.await.unwrap();
    if observed.is_err() {
        creator.await.unwrap().unwrap();
    }
    engine.shutdown().await;
    assert!(
        observed.is_ok_and(|result| result.is_ok_and(|created| created.is_ok())),
        "Side capacity inspection inverted parent-state/create admission lock order"
    );
}

#[tokio::test]
async fn canonical_responses_history_survives_restart_and_projects_hook_and_unknown_once() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(PendingModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let reasoning = json!({"type":"reasoning","id":"rs","summary":[],"encrypted_content":"opaque"});
    let message = json!({"type":"message","id":"msg","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Inspect"}]});
    let raw_call = |id: &str| json!({"type":"function_call","id":format!("item-{id}"),"call_id":id,"name":"read_file","arguments":"{ \"path\": \"x\" }"});
    let raw = json!([
        reasoning,
        message,
        raw_call("a"),
        raw_call("b"),
        raw_call("undispatched")
    ]);
    let tool = |id: &str, outcome: &str, content: Value| {
        json!({
            "type":"dynamicToolCall","id":format!("tool-{id}"),"tool":"read_file","callId":id,
            "arguments":{"path":"x"},"status":"completed","success":outcome=="succeeded","contentItems":content,
        "execution":{"backend":"runtime","runtimeEpoch":"epoch","scopeId":"scope","operationId":format!("operation-{id}"),"outcome":outcome,"originalArguments":"{ \"path\": \"x\" }",
                "modelArguments":if id=="a" {json!({"path":"y"})}else{json!({"path":"x"})}}
        })
    };
    let turn:Turn=serde_json::from_value(json!({"id":"turn","status":"completed","items":[
        {"type":"agentMessage","id":"visible","phase":"commentary","text":"Inspect"},
        {"type":"modelContext","id":"canonical","value":{"type":"areal_response_output","visibleMessageId":"visible","items":raw}},
        tool("a","succeeded",json!([{"type":"inputText","text":"actual y bytes"}])),
        tool("b","unknown",Value::Null)
    ]})).unwrap();
    thread.turns.push(turn);
    let restored: Thread = serde_json::from_slice(&serde_json::to_vec(&thread).unwrap()).unwrap();
    let messages = history(&restored, &engine.store).unwrap();
    assert_eq!(
        messages.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        ["assistant", "tool", "tool"]
    );
    assert_eq!(
        messages
            .iter()
            .filter(|m| m.text_content() == "Inspect")
            .count(),
        1
    );
    let output = messages[0].responses_output().unwrap();
    assert_eq!(output.len(), 4);
    assert_eq!(output[0], reasoning);
    assert_eq!(output[1], message);
    assert_eq!(output[2]["arguments"], "{\"path\":\"y\"}");
    assert_eq!(output[3], raw_call("b"));
    assert_eq!(messages[1].text_content(), "actual y bytes");
    assert!(messages[2].text_content().starts_with("UNKNOWN:"));
    assert_eq!(messages[2].tool_call_id.as_deref(), Some("b"));
    assert_eq!(
        serde_json::to_value(&restored.turns[0].items[0]).unwrap(),
        serde_json::to_value(&thread.turns[0].items[0]).unwrap()
    );
    engine.shutdown().await;
}
