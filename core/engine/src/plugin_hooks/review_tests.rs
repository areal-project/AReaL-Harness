//! Shared-store revocation must reach frozen hooks without a directory refresh.
use super::*;
use crate::model::{Message, Model, ModelEvent, ModelStream};

pub(crate) struct Fixture;
#[async_trait::async_trait]
impl Model for Fixture {
    fn name(&self) -> &str {
        "fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        Ok(Box::pin(futures_util::stream::iter(vec![Ok(
            ModelEvent::text("done"),
        )])))
    }
}

#[tokio::test]
async fn peer_disable_revokes_frozen_hook_and_background_invocation() {
    let workspace = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let root = workspace.path();
    std::fs::create_dir_all(root.join(".agents/plugins")).unwrap();
    std::fs::create_dir_all(root.join("pkg/.codex-plugin")).unwrap();
    std::fs::write(
        root.join(".agents/plugins/marketplace.json"),
        r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#,
    )
    .unwrap();
    std::fs::write(root.join("pkg/.codex-plugin/plugin.json"), r#"{"name":"sample","hooks":{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"true"}]}]}}}"#).unwrap();
    let store = Arc::new(
        areal_plugins::Store::open(home.path().join("plugins"), root.into(), None).unwrap(),
    );
    let d = store.read("sample@local").unwrap();
    store
        .install(&d.id, "user", d.revision, &d.source, &d.source_digest)
        .unwrap();
    let engine = Engine::open(data.path(), Arc::new(Fixture), Limits::default()).unwrap();
    engine.install_plugin_store(store.clone()).unwrap();
    let row = engine.plugin_hooks_list().await.unwrap()["data"][0].clone();
    engine.plugin_hooks_configure(serde_json::from_value(json!({"requestId":"trust-review","id":d.id,"expectedDigest":row["installedDigest"],"definitionDigest":row["definitionDigest"],"enabled":true,"trusted":true})).unwrap()).await.unwrap();
    let thread = engine.create(root.to_string_lossy().into()).await.unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    let hook = engine.frozen_plugin_hooks(&thread).pop().unwrap();
    ensure_current(&engine, &cell, &hook).await.unwrap();
    // 目录摘要未变时，执行前的独立撤权也必须可在重新启用后恢复。
    store
        .configure(&d.id, "user", false, store.list().unwrap().revision)
        .unwrap();
    assert!(ensure_current(&engine, &cell, &hook).await.is_err());
    // 停用后仍允许管理已安装的 Hook 信任，授权本身不能恢复执行资格。
    engine
        .plugin_hooks_configure(
            serde_json::from_value(json!({
                "requestId":"review-disabled","id":d.id,"expectedDigest":row["installedDigest"],
                "definitionDigest":row["definitionDigest"],"enabled":true,"trusted":true
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(ensure_current(&engine, &cell, &hook).await.is_err());
    store
        .configure(&d.id, "user", true, store.list().unwrap().revision)
        .unwrap();
    engine.refresh_plugins().await.unwrap();
    ensure_current(&engine, &cell, &hook).await.unwrap();
    let cancel = CancellationToken::new();
    engine.plugin_hooks.invocations.lock().unwrap().insert(
        "owned-background".into(),
        (d.id.clone(), true, cancel.clone()),
    );
    // Updating to a package with no hooks must not erase the ownership of an
    // already admitted invocation from the old revision.
    std::fs::write(
        root.join("pkg/.codex-plugin/plugin.json"),
        r#"{"name":"sample"}"#,
    )
    .unwrap();
    let replacement = store.read(&d.id).unwrap();
    store
        .install(
            &d.id,
            "user",
            replacement.revision,
            &replacement.source,
            &replacement.source_digest,
        )
        .unwrap();
    engine.refresh_plugins().await.unwrap();
    assert!(engine.plugin_hooks.plans.read().unwrap().is_empty());
    ensure_current(&engine, &cell, &hook).await.unwrap();
    let peer = areal_plugins::Store::open(home.path().join("plugins"), root.into(), None).unwrap();
    peer.configure(&d.id, "user", false, peer.list().unwrap().revision)
        .unwrap();
    let denied = ensure_current(&engine, &cell, &hook).await.is_err();
    let cancelled = tokio::time::timeout(Duration::from_secs(2), cancel.cancelled())
        .await
        .is_ok();
    engine.shutdown().await;
    assert!(denied, "peer disable still admits a frozen command hook");
    assert!(
        cancelled,
        "idle background hook did not receive peer revocation"
    );
}

struct LeaseFixture(tokio::sync::Semaphore);
#[async_trait::async_trait]
impl Model for LeaseFixture {
    fn name(&self) -> &str {
        "hook-lease-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.0.add_permits(1);
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

#[tokio::test]
async fn inherited_inspection_with_frozen_hooks_admits_writer_before_sampling() {
    let workspace = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let root = workspace.path();
    std::fs::create_dir_all(root.join(".agents/plugins")).unwrap();
    std::fs::create_dir_all(root.join("pkg/.codex-plugin")).unwrap();
    std::fs::write(
        root.join(".agents/plugins/marketplace.json"),
        r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#,
    )
    .unwrap();
    // 即使工具只读，冻结的生命周期 hook 也可能写入；不能先无锁采样再等第一个工具。
    std::fs::write(root.join("pkg/.codex-plugin/plugin.json"),
        r#"{"name":"sample","hooks":{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"true"}]}]}}}"#).unwrap();
    let store = Arc::new(
        areal_plugins::Store::open(home.path().join("plugins"), root.into(), None).unwrap(),
    );
    let descriptor = store.read("sample@local").unwrap();
    store
        .install(
            &descriptor.id,
            "user",
            descriptor.revision,
            &descriptor.source,
            &descriptor.source_digest,
        )
        .unwrap();
    let model = Arc::new(LeaseFixture(tokio::sync::Semaphore::new(0)));
    let engine = Engine::open(
        data.path(),
        model.clone(),
        Limits {
            inspection_permissions: areal_config::InspectionPermissions::Inherit,
            ..Default::default()
        },
    )
    .unwrap();
    engine.install_plugin_store(store).unwrap();
    let row = engine.plugin_hooks_list().await.unwrap()["data"][0].clone();
    engine.plugin_hooks_configure(serde_json::from_value(json!({
        "requestId":"trust-lease","id":descriptor.id,"expectedDigest":row["installedDigest"],
        "definitionDigest":row["definitionDigest"],"enabled":true,"trusted":true
    })).unwrap()).await.unwrap();
    let parent = engine.create(root.to_string_lossy().into()).await.unwrap();
    let turn = engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    model.0.acquire().await.unwrap().forget();
    let writer = engine.workspace_gate.clone().write_owned().await;
    let (child,child_turn) = engine.spawn_delegated_child(serde_json::from_value(json!({
        "parentThreadId":parent.id,"input":[{"type":"text","text":"inspect"}],"workspaceMode":"sharedWrite"
    })).unwrap(),turn.id.clone(),false,None).await.unwrap();
    let cell = engine.raw_cell(&child.id).await.unwrap();
    assert!(
        !cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .hooks
            .is_empty()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), model.0.acquire())
            .await
            .is_err(),
        "hook-bearing inspector sampled while another writer owned the workspace"
    );
    drop(writer);
    tokio::time::timeout(Duration::from_secs(3), model.0.acquire())
        .await
        .unwrap()
        .unwrap()
        .forget();
    assert!(
        engine.workspace_gate.try_read().is_err(),
        "frozen hooks did not retain exclusive admission"
    );
    engine.interrupt(&child.id, &child_turn.id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), engine.wait(&child.id))
        .await
        .unwrap()
        .unwrap();
    assert!(
        engine.workspace_gate.try_write().is_ok(),
        "cancelled hook-bearing inspector retained the lease"
    );
    engine.interrupt(&parent.id, &turn.id).await.unwrap();
    engine.shutdown().await;
}

async fn trust_project_hook(engine: &Arc<Engine>, workspace: &Path, home: &Path, hooks: Value) {
    std::fs::create_dir_all(workspace.join(".codex")).unwrap();
    std::fs::write(workspace.join(".codex/hooks.json"), hooks.to_string()).unwrap();
    std::fs::create_dir_all(home).unwrap();
    let store = areal_plugins::Store::open(home.join("plugins"), workspace.into(), None).unwrap();
    engine.install_plugin_store(Arc::new(store)).unwrap();
    engine
        .install_hook_configuration(home.into(), None)
        .unwrap();
    let listed = engine.plugin_hooks_list().await.unwrap();
    let row = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["pluginId"] == "__hooks_project__")
        .unwrap();
    engine.plugin_hooks_configure(serde_json::from_value(json!({
        "requestId":"trust-project-hook","id":row["pluginId"],"expectedDigest":row["installedDigest"],
        "definitionDigest":row["definitionDigest"],"enabled":true,"trusted":true
    })).unwrap()).await.unwrap();
}

#[cfg(all(unix, feature = "native-tests"))]
#[tokio::test]
async fn cumulative_output_does_not_inflate_hook_process_requests() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let repo = temp.path().join("work");
    std::fs::create_dir(&repo)?;
    let repo = repo.canonicalize()?;
    let (mut child, client) = crate::tests::runtime_process(
        &repo,
        temp.path(),
        &[
            "--output-bytes",
            "4096",
            "--cumulative-output-bytes",
            "134217728",
        ],
    )
    .await;
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        Arc::new(Fixture),
        Limits::default(),
        crate::tools::RuntimeConfig {
            client: client.clone(),
            workspace: repo.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    trust_project_hook(&engine,&repo,&temp.path().join("home"),json!({"hooks":{"Stop":[{"hooks":[{"type":"command","command":"cat >/dev/null; printf done > hook-result"}]}]}})).await;
    let thread = engine.create(repo.display().to_string()).await?;
    engine
        .start(&thread.id, vec![Input::text("finish")])
        .await?;
    let done = engine.wait(&thread.id).await?;
    let runs = &done.desktop.unwrap().hook_runs;
    assert!(
        runs.iter()
            .any(|r| r.event == "Stop" && r.outcome == "succeeded"),
        "{runs:?}"
    );
    assert_eq!(std::fs::read(repo.join("hook-result"))?, b"done");
    engine.shutdown().await;
    client.shutdown().await?;
    assert!(child.wait().await?.success());
    Ok(())
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn hard_denied_core_containers_do_not_admit_reviewed_plugin_hooks() -> anyhow::Result<()> {
    let bin =
        PathBuf::from(std::env::var_os("AREAL_TEST_BIN_DIR").expect("verified native binaries"))
            .canonicalize()?;
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("work");
    std::fs::create_dir(&workspace)?;
    let workspace = workspace.canonicalize()?;
    let client = areal_runtime_client::Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await?;
    let model = Arc::new(LeaseFixture(tokio::sync::Semaphore::new(0)));
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        model.clone(),
        Limits::default(),
        crate::tools::RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    engine.set_permissions(
        areal_config::PermissionConfig {
            deny: ["tool_search", "edit_files", "tool_program"]
                .map(str::to_owned)
                .into(),
            allow: vec!["plan_read".into()],
            ..Default::default()
        },
        None,
    )?;
    // 仅配置经过审阅的插件 hook。用权威调用记录计数，命令本身没有副作用。
    trust_project_hook(
        &engine,
        &workspace,
        &temp.path().join("home"),
        json!({"hooks":{
            "PreToolUse":[{"hooks":[{"type":"command","command":"true"}]}]
        }}),
    )
    .await;
    let thread = engine.create(workspace.display().to_string()).await?;
    let turn = engine.start(&thread.id, vec![Input::text("hold")]).await?;
    model.0.acquire().await?.forget();
    let cell = engine.cell(&thread.id).await?;
    for (name, args) in [
        ("plan_read", json!({})),
        ("tool_search", json!({"query":"plan"})),
        (
            "edit_files",
            json!({"files":[{"path":"unused.txt","text":"unused"}]}),
        ),
        ("tool_program", json!({"code":"return;"})),
    ] {
        engine
            .tool(
                &cell,
                &CancellationToken::new(),
                crate::model::ToolCall {
                    id: name.into(),
                    name: name.into(),
                    arguments: args.to_string(),
                },
                usize::MAX,
            )
            .await?;
    }
    let snapshot = engine.read(&thread.id, true).await?;
    engine.interrupt(&thread.id, &turn.id).await?;
    engine.shutdown().await;
    client.shutdown().await?;
    let runs = &snapshot.desktop.as_ref().unwrap().hook_runs;
    let ids: Vec<_> = runs
        .iter()
        .filter(|r| r.event == "PreToolUse")
        .map(|r| (r.tool_use_id.as_deref(), r.outcome.as_str()))
        .collect();
    assert_eq!(ids, [(Some("plan_read"), "succeeded")]);
    for name in ["plan_read", "tool_search", "edit_files", "tool_program"] {
        let (success, content) = snapshot.turns[0]
            .items
            .iter()
            .find_map(|item| match item {
                Item::DynamicToolCall {
                    call_id,
                    success,
                    content_items,
                    ..
                } if call_id == name => Some((success, content_items)),
                _ => None,
            })
            .unwrap();
        assert_eq!(*success, Some(name == "plan_read"), "{name}");
        if name != "plan_read" {
            assert!(
                serde_json::to_string(content)?.contains("tool denied by permissions.deny"),
                "{name}: {content:?}"
            );
        }
    }
    assert!(!workspace.join("unused.txt").exists());
    Ok(())
}

#[tokio::test]
async fn archive_freezes_only_its_thread_while_snapshot_owns_workspace() {
    closing_during_snapshot(false).await;
}
#[tokio::test]
async fn drain_releases_admission_before_waiting_for_session_end() {
    closing_during_snapshot(true).await;
}
async fn closing_during_snapshot(drain: bool) {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("work");
    std::fs::create_dir(&workspace).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    let engine = Engine::open(
        &temp.path().join("data"),
        Arc::new(Fixture),
        Limits::default(),
    )
    .unwrap();
    trust_project_hook(
        &engine,
        &workspace,
        &temp.path().join("home"),
        json!({"hooks":{"SessionEnd":[{"hooks":[{"type":"command","command":"true"}]}]}}),
    )
    .await;
    let closing = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    let witness = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    engine
        .start(&closing.id, vec![Input::text("prepare close")])
        .await
        .unwrap();
    engine.wait(&closing.id).await.unwrap();
    let snapshot = engine
        .workspace_snapshot_guard(&CancellationToken::new())
        .await
        .unwrap();
    let e = engine.clone();
    let id = closing.id.clone();
    let ending = tokio::spawn(async move {
        if drain {
            e.drain("cancel".into(), 30_000).await
        } else {
            e.archive_thread(id).await
        }
    });
    let limit = Duration::from_secs(5);
    tokio::time::timeout(limit, async {
        loop {
            if engine
                .read(&closing.id, false)
                .await
                .unwrap()
                .desktop
                .unwrap()
                .hook_runs
                .iter()
                .any(|run| run.event == "SessionEnd" && run.outcome == "running")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("SessionEnd was not durably admitted");
    // 持快照锁的请求需要生命周期门；此时同一 Thread 须拒绝，而无关 Thread 可正常跑完。
    let result = tokio::time::timeout(limit, engine.start(&closing.id, vec![Input::text("late")]))
        .await
        .unwrap();
    assert!(result.is_err());
    let side_request =
        serde_json::from_value(json!({"requestId":"late-side","sourceThreadId":closing.id,
        "workspaceAccess":"none","input":[{"type":"text","text":"late"}]}))
        .unwrap();
    let side = tokio::time::timeout(limit, engine.side_start("owner".into(), side_request))
        .await
        .unwrap();
    assert!(if drain {
        matches!(side, Err(Error::Closed))
    } else {
        matches!(side, Err(Error::Conflict))
    });
    let other = tokio::time::timeout(limit, engine.start(&witness.id, vec![Input::text("other")]))
        .await
        .unwrap();
    if drain {
        assert!(other.is_err() && !engine.accepting_work());
        assert!(
            engine
                .read(&witness.id, true)
                .await
                .unwrap()
                .turns
                .is_empty()
        );
    } else {
        other.unwrap();
        assert_eq!(
            engine.wait(&witness.id).await.unwrap().turns[0].status,
            TurnStatus::Completed
        );
    }
    drop(snapshot);
    let status = tokio::time::timeout(limit, ending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(status[if drain { "restartSafe" } else { "archived" }], true);
    assert_eq!(engine.read(&closing.id, true).await.unwrap().turns.len(), 1);
    engine.shutdown().await;
}

#[cfg(feature = "native-tests")]
struct Delivery;
#[cfg(feature = "native-tests")]
#[async_trait::async_trait]
impl Model for Delivery {
    fn name(&self) -> &str {
        "hook-handoff"
    }
    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "parent-hold")
        {
            return Ok(Box::pin(futures_util::stream::pending()));
        }
        let event = if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "new owner")
            && !messages.iter().any(|m| m.role == "tool")
        {
            ModelEvent::ToolCall(crate::model::ToolCall{id:"new-owner-write".into(),name:"fs_write".into(),
                    arguments:json!({"path":"final.txt","expectedSha256":format!("{:x}",Sha256::digest(b"old-owner")),"text":"new-owner"}).to_string()})
        } else {
            ModelEvent::text("done")
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn shared_child_settles_its_async_hook_before_workspace_handoff() -> anyhow::Result<()> {
    child_hook_handoff(false).await
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn parent_stop_after_child_final_answer_cancels_only_the_hook() -> anyhow::Result<()> {
    child_hook_handoff(true).await
}

#[cfg(feature = "native-tests")]
async fn child_hook_handoff(stop_parent: bool) -> anyhow::Result<()> {
    let bin =
        PathBuf::from(std::env::var_os("AREAL_TEST_BIN_DIR").expect("verified native binaries"))
            .canonicalize()?;
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("work");
    std::fs::create_dir(&workspace)?;
    let workspace = workspace.canonicalize()?;
    let client = areal_runtime_client::Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await?;
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        Arc::new(Delivery),
        Limits::default(),
        crate::tools::RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    trust_project_hook(&engine,&workspace,&temp.path().join("home"),json!({"hooks":{
        "SubagentStop":[{"hooks":[{"type":"command","async":true,"timeout":20,
            "command":"cat >/dev/null; : > entered; while test ! -f release; do sleep .05; done; printf old-owner > final.txt"}]}]
    }})).await;
    let result=async {
        let parent=engine.create(workspace.display().to_string()).await?;
        let parent_turn=engine.start(&parent.id,vec![Input::text("parent-hold")]).await?;
        let record=engine.delegate(serde_json::from_value(json!({"requestId":"lease-test","parentThreadId":parent.id,
            "input":[{"type":"text","text":"child"}],"intent":"modify","delivery":"changes","writes":["final.txt"],"requiresCurrentEnvironment":true}))?).await?;
        let thread=record["threadId"].as_str().unwrap();
        let execution=record["executionId"].as_str().unwrap();
        let mut events=engine.subscribe(thread).await?;
        tokio::time::timeout(Duration::from_secs(7),async {
            while !workspace.join("entered").exists(){tokio::time::sleep(Duration::from_millis(10)).await;}
            loop {
                let child=engine.read(thread, true).await?;
                if child.turns[0].items.iter().any(|i|matches!(i, Item::AgentMessage {phase:Some(areal_protocol::AgentMessagePhase::FinalAnswer),..})) {
                    break;
                }
                events.recv().await?;
            }
            Ok::<_, anyhow::Error>(())
        }).await??;
        let before=engine.execution_read(&parent.id,execution).await?;
        anyhow::ensure!(before["settled"]==false && before["resourcesReleased"]==false,"owner released before hook exited: {before}");
        if stop_parent {
            engine.interrupt(&parent.id,&parent_turn.id).await?;
            let child=tokio::time::timeout(Duration::from_secs(8),engine.wait(thread)).await??;
            let turn=&child.turns[0];
            anyhow::ensure!(turn.status==TurnStatus::Completed && turn.error.is_none(), "accepted answer: {:?} {:?}", turn.status, turn.error);
            anyhow::ensure!(child.desktop.unwrap().hook_runs.iter().any(|r|r.event=="SubagentStop" && r.outcome=="cancelled"));
            let after=engine.execution_read(&parent.id,execution).await?;
            anyhow::ensure!(after["settled"]==true && after["resourcesReleased"]==true && after["status"]=="completed","{after}");
            anyhow::ensure!(!workspace.join("final.txt").exists());
            return Ok(());
        }
        let next=engine.create(workspace.display().to_string()).await?;
        engine.start(&next.id,vec![Input::text("new owner")]).await?;
        std::fs::write(workspace.join("release"),b"go")?;
        let child=tokio::time::timeout(Duration::from_secs(8),engine.wait(thread)).await??;
        let after=engine.execution_read(&parent.id,execution).await?;
        anyhow::ensure!(after["resourcesReleased"]==true && after["status"]=="completed","{after}");
        anyhow::ensure!(child.desktop.unwrap().hook_runs.iter().any(|r|r.event=="SubagentStop" && r.outcome=="succeeded"));
        let done=tokio::time::timeout(Duration::from_secs(8),engine.wait(&next.id)).await??;
        anyhow::ensure!(done.turns[0].items.iter().any(|i|matches!(i,Item::DynamicToolCall{call_id,success:Some(true),..} if call_id=="new-owner-write")),"new owner write failed: {:?}",done.turns[0].items);
        anyhow::ensure!(std::fs::read(workspace.join("final.txt"))? == b"new-owner");
        engine.interrupt(&parent.id,&parent_turn.id).await?;
        Ok::<_,anyhow::Error>(())
    }.await;
    std::fs::write(workspace.join("release"), b"cleanup")?;
    engine.shutdown().await;
    client.shutdown().await?;
    result
}

#[cfg(feature = "native-tests")]
#[tokio::test]
async fn unknown_hook_start_holds_workspace_until_original_receipt_is_inspected()
-> anyhow::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let bin =
        PathBuf::from(std::env::var_os("AREAL_TEST_BIN_DIR").expect("verified native binaries"))
            .canonicalize()?;
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("work");
    std::fs::create_dir(&workspace)?;
    let workspace = workspace.canonicalize()?;
    let native = areal_runtime_client::Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await?;
    let (core, peer) = tokio::io::duplex(256 * 1024);
    let (input, output) = tokio::io::split(core);
    let (requests, mut replies) = tokio::io::split(peer);
    let started = Arc::new(std::sync::Mutex::new(Vec::new()));
    let receipts = started.clone();
    let upstream = native.clone();
    let proxy = tokio::spawn(async move {
        let mut lines = BufReader::new(requests).lines();
        while let Some(line) = lines.next_line().await? {
            let rpc: Value = serde_json::from_str(&line)?;
            let method = rpc["method"].as_str().unwrap();
            let p = rpc["params"].clone();
            let result = match method {
                "connection.open" => Ok(serde_json::to_value(upstream.info())?),
                "connection.close" => Ok(json!({"closed":true})),
                _ => upstream.call::<_, Value>(method, &p).await,
            };
            // 确认为本次 hook 已在真实 Runtime 启动后，仅丢弃这一笔启动的成功回执。
            let reply = if method == "process.start"
                && p["argv"].as_array().is_some_and(|args| {
                    args.iter()
                        .any(|a| a.as_str().is_some_and(|s| s.contains("lost-hook-reply")))
                }) {
                let actual = result?;
                receipts
                    .lock()
                    .unwrap()
                    .push((p["operationId"].clone(), actual));
                json!({"id":rpc["id"],"error":{"code":"UNAVAILABLE","message":"hook start reply lost"}})
            } else {
                match result {
                    Ok(v) => json!({"id":rpc["id"],"result":v}),
                    Err(e) => json!({"id":rpc["id"],"error":e}),
                }
            };
            replies.write_all(format!("{reply}\n").as_bytes()).await?;
            if method == "connection.close" {
                break;
            }
        }
        Ok::<_, anyhow::Error>(())
    });
    let client = areal_runtime_client::Client::connect(input, output).await?;
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        Arc::new(Delivery),
        Limits::default(),
        crate::tools::RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    trust_project_hook(&engine,&workspace,&temp.path().join("home"),json!({"hooks":{
        "SubagentStop":[{"hooks":[{"type":"command","async":true,"command":"printf lost-hook-reply > original-file"}]}]
    }})).await;
    let result=async{
        let parent=engine.create(workspace.display().to_string()).await?;
        let parent_turn=engine.start(&parent.id,vec![Input::text("parent-hold")]).await?;
        let r=engine.delegate(serde_json::from_value(json!({"requestId":"unknown-origin","parentThreadId":parent.id,
            "input":[{"type":"text","text":"child"}],"intent":"modify","delivery":"changes","writes":["original-file"],"requiresCurrentEnvironment":true}))?).await?;
        let thread=r["threadId"].as_str().unwrap();
        let execution=r["executionId"].as_str().unwrap();
        let done=tokio::time::timeout(Duration::from_secs(10),engine.wait(thread)).await??;
        let run=done.desktop.unwrap().hook_runs.into_iter().find(|h|h.event=="SubagentStop").unwrap();
        anyhow::ensure!(run.outcome=="unknown" && run.inspection.is_none());
        let originals=started.lock().unwrap().clone();
        anyhow::ensure!(originals.len()==1 && run.operation_id.as_deref()==originals[0].0.as_str());
        let closed:areal_runtime_protocol::ScopeInfo=native.call("scope.get",json!({"scopeId":originals[0].1["scopeId"]})).await?;
        anyhow::ensure!(closed.state==areal_runtime_protocol::ScopeState::Closed && closed.active_processes==0);
        let before=engine.execution_read(&parent.id,execution).await?;
        anyhow::ensure!(before["settled"]==true && before["status"]=="failed" && before["resourcesReleased"]==false,"{before}");
        anyhow::ensure!(engine.workspace_gate.try_read().is_err(),"old writer's lease was released");
        engine.hook_acknowledge(serde_json::from_value(json!({"requestId":"inspect-original","threadId":thread,"invocationId":run.id,"inspection":"checked original process and workspace"}))?).await?;
        let after=engine.execution_read(&parent.id,execution).await?;
        anyhow::ensure!(after["resourcesReleased"]==true && after["status"]=="failed","{after}");
        anyhow::ensure!(engine.workspace_gate.try_read().is_ok(),"old lease still held after inspection");
        anyhow::ensure!(started.lock().unwrap().len()==1);
        engine.interrupt(&parent.id,&parent_turn.id).await?;
        Ok::<_,anyhow::Error>(())
    }.await;
    engine.shutdown().await;
    client.shutdown().await?;
    proxy.await??;
    native.shutdown().await?;
    result
}
