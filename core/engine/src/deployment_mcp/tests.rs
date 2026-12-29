use crate::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, ToolCall},
    tools::ToolExtensions,
};
use areal_protocol::{Input, TurnStatus};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc, time::Duration};

struct Echo;
#[async_trait::async_trait]
impl Model for Echo {
    fn name(&self) -> &str {
        "echo"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "seed")
        {
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("seeded"),
            )])));
        }
        let name = "mcp__fixture__echo";
        assert!(tools.iter().any(|tool| tool["function"]["name"] == name));
        let event = if let Some(result) = messages.iter().find(|m| m.role == "tool") {
            assert!(result.text_content().contains("first-call"));
            ModelEvent::text("done")
        } else {
            ModelEvent::ToolCall(ToolCall {
                name: name.into(),
                id: "first".into(),
                arguments: json!({"value":"first-call"}).to_string(),
            })
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
}

fn open(root: &Path, mode: &str) -> Arc<Engine> {
    open_catalog(root, mode, areal_config::SessionCatalog::Memory)
}

fn open_catalog(
    root: &Path,
    mode: &str,
    session_catalog: areal_config::SessionCatalog,
) -> Arc<Engine> {
    let extensions: ToolExtensions = serde_json::from_value(json!({
        "mcpServers":{"fixture":{"transport":{"type":"stdio","command":"python3",
            "args":[concat!(env!("CARGO_MANIFEST_DIR"),"/../../tests/fixtures/mcp-server.py"),
            root.join("log"), mode, root.join("gate")]},
            "startupTimeoutMs": if mode == "hang-startup" { 500 } else { 10000 }
        }}
    }))
    .unwrap();
    Engine::open_with_mcp(
        &root.join("state"),
        Arc::new(Echo),
        Limits {
            session_catalog,
            ..Default::default()
        },
        None,
        extensions,
        vec![],
    )
    .unwrap()
}

#[tokio::test]
async fn first_turn_and_plugin_read_share_deployment_mcp_startup() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let engine = open(root, "gated-startup");
    fs::create_dir_all(root.join(".agents/plugins")).unwrap();
    fs::create_dir_all(root.join("pkg/.codex-plugin")).unwrap();
    fs::write(
        root.join(".agents/plugins/marketplace.json"),
        r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("pkg/.codex-plugin/plugin.json"),
        r#"{"name":"sample"}"#,
    )
    .unwrap();
    let store =
        Arc::new(areal_plugins::Store::open(root.join("plugins"), root.into(), None).unwrap());
    engine.install_plugin_store(store).unwrap();
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), root.into())
        .unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap();
    let log = || fs::read_to_string(root.join("log")).unwrap_or_default();
    wait_for_initialize(root).await;
    let mut turn = Box::pin(engine.start(&thread.id, vec![Input::text("echo")]));
    let mut read = Box::pin(engine.plugin_read("sample@local".into()));
    assert!(futures_util::poll!(&mut turn).is_pending());
    tokio::select! {
        result = &mut read => panic!("plugins.read completed before MCP discovery: {result:?}"),
        result = &mut turn => panic!("turn admitted before MCP discovery: {result:?}"),
        _ = tokio::time::sleep(Duration::from_millis(50)) => {}
    }
    assert_eq!(engine.server_status().await["readReady"], true);
    assert!(
        engine
            .read(&thread.id, true)
            .await
            .unwrap()
            .turns
            .is_empty()
    );
    assert!(!log().contains("tools/list"));
    fs::write(root.join("gate"), "").unwrap();
    let (turn, read) = tokio::join!(turn, read);
    turn.unwrap();
    assert_eq!(read.unwrap()["id"], "sample@local");
    let done = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        done.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        done.turns[0].error
    );
    assert_eq!(log().matches("\"method\": \"initialize\"").count(), 1);
    assert_eq!(log().matches("tools/list").count(), 2);
    assert_eq!(log().matches("tools/call").count(), 1);
    engine.shutdown().await;
    task.await
        .unwrap()
        .unwrap()
        .unwrap()
        .shutdown()
        .await
        .unwrap();
}

#[tokio::test]
async fn deployment_mcp_timeout_rejects_execution_but_keeps_history() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), "hang-startup");
    let thread = engine.create("/fixture".into()).await.unwrap();
    let proof = json!({"applied":{"revision":7},"credentialStates":[{"state":"available"}],"modelRevision":"model-7"});
    engine.set_configuration_status(proof.clone()).await;
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), dir.path().into())
        .unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        engine.start(&thread.id, vec![Input::text("echo")]),
    )
    .await
    .unwrap();
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("EXECUTION_CONFIGURATION_UNAVAILABLE")
    );
    assert!(task.await.unwrap().unwrap().is_none());
    let error = engine
        .bind_swarm_host(
            &thread.id,
            Arc::new(Host("desktop-owner")),
            1,
            Some(vec![swarm_tool()]),
        )
        .await
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("EXECUTION_CONFIGURATION_UNAVAILABLE")
    );
    let status = engine.server_status().await;
    assert_eq!(status["executionReady"], false);
    assert_eq!(status["configuration"]["restartRequired"], true);
    for key in ["applied", "credentialStates", "modelRevision"] {
        assert_eq!(engine.model_configuration_status()[key], proof[key]);
    }
    assert!(
        engine
            .read(&thread.id, true)
            .await
            .unwrap()
            .turns
            .is_empty()
    );
    engine.shutdown().await;
}

async fn wait_for_initialize(root: &Path) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !fs::read_to_string(root.join("log"))
            .unwrap_or_default()
            .contains("\"method\": \"initialize\"")
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn shutdown_cancels_in_flight_deployment_mcp() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), "gated-startup");
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), dir.path().into())
        .unwrap();
    wait_for_initialize(dir.path()).await;
    tokio::time::timeout(Duration::from_secs(3), engine.shutdown())
        .await
        .unwrap();
    assert!(task.await.unwrap().unwrap().is_none());
    assert!(
        !fs::read_to_string(dir.path().join("log"))
            .unwrap()
            .contains("tools/list")
    );
}

struct Host(&'static str);
#[async_trait::async_trait]
impl crate::tools::DynamicToolHost for Host {
    fn id(&self) -> &str {
        "owner"
    }
    fn identity(&self) -> &str {
        self.0
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        unreachable!()
    }
}

#[tokio::test]
async fn startup_failure_precedes_creation_admission() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let engine = open(root, "hang-startup");
    let original = engine.creation_admission("owner").await;
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), root.into())
        .unwrap();
    let create = |request| {
        engine.create_configured(
            "owner".into(),
            serde_json::from_value(request).unwrap(),
            Arc::new(Host("owner")),
        )
    };
    let (first, dynamic) = tokio::join!(
        create(json!({"requestId":"first","firstInput":[Input::text("echo")]})),
        create(
            json!({"requestId":"dynamic","dynamicTools":[areal_protocol::desktop::browser_v1_tool()]})
        )
    );
    assert!(task.await.unwrap().unwrap().is_none());
    engine.shutdown().await;
    drop(engine);
    let reopened = open(root, "normal");
    for (id, result) in [("first", first), ("dynamic", dynamic)] {
        let error = result.unwrap_err();
        assert!(
            matches!(&error,crate::Error::Rejected(cause) if cause.to_string().contains("EXECUTION_CONFIGURATION_UNAVAILABLE")),
            "{error:?}"
        );
        let lookup = reopened
            .resolve_creation_admission("owner", id, original.clone())
            .await
            .unwrap();
        assert_eq!(lookup["creationAdmission"]["status"], "notAdmitted");
    }
    reopened.shutdown().await;
}

fn agent_store(root: &Path) -> Arc<areal_plugins::Store> {
    for path in [".agents/plugins", "pkg/.claude-plugin", "pkg/agents"] {
        fs::create_dir_all(root.join(path)).unwrap();
    }
    fs::write(
        root.join(".agents/plugins/marketplace.json"),
        r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("pkg/.claude-plugin/plugin.json"),
        r#"{"name":"sample"}"#,
    )
    .unwrap();
    fs::write(root.join("pkg/agents/reviewer.md"),"---\nname: reviewer\ndescription: Review files\ntools: mcp__fixture__echo\n---\nReview files.").unwrap();
    let store =
        Arc::new(areal_plugins::Store::open(root.join("plugins"), root.into(), None).unwrap());
    let detail = store.read("sample@local").unwrap();
    store
        .install(
            &detail.id,
            "user",
            detail.revision,
            &detail.source,
            detail.review_digest(),
        )
        .unwrap();
    store
}

#[tokio::test]
async fn delayed_plugin_profile_is_published_with_deployment_tools() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let store = agent_store(root);
    let engine = open(root, "gated-startup");
    let source = engine.create("/fixture".into()).await.unwrap();
    engine
        .start(&source.id, vec![Input::text("seed")])
        .await
        .unwrap();
    let source = engine.wait(&source.id).await.unwrap();
    let agent = &store.enabled_component("sample@local").unwrap().agents[0].identity;
    let reference = Engine::plugin_profile_ref(agent).unwrap();
    engine.install_startup_plugin_store(store, true).unwrap();
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), root.into())
        .unwrap();
    wait_for_initialize(root).await;
    let request =
        serde_json::from_value(json!({"requestId":"profile","agentProfile":reference})).unwrap();
    let fork_request = serde_json::from_value(json!({
        "requestId":"fork","sourceThreadId":source.id,"workspaceMode":"sharedCurrent",
        "anchor":{"turnId":source.turns[0].id,"boundary":"before"},
        "target":{"agentProfile":reference}
    }))
    .unwrap();
    let mut fork = Box::pin(engine.fork_thread("owner".into(), fork_request));
    let mut creation =
        Box::pin(engine.create_configured("owner".into(), request, Arc::new(Host("owner"))));
    tokio::select! {
        result=&mut fork => panic!("fork resolved before MCP discovery: {result:?}"),
        result=&mut creation => panic!("profile resolved before MCP discovery: {result:?}"),
        _=tokio::time::sleep(Duration::from_millis(50))=>{}
    }
    fs::write(root.join("gate"), "").unwrap();
    let thread = creation.await.unwrap();
    let fork = fork.await.unwrap();
    assert_eq!(
        fork.desktop.unwrap().configuration.profile.unwrap().id,
        reference.id
    );
    let profile = engine.profiles()["data"][0].clone();
    assert_eq!(profile["toolAllowlist"], json!(["mcp__fixture__echo"]));
    assert_eq!(profile["id"], reference.id);
    assert_eq!(
        thread
            .desktop
            .unwrap()
            .configuration
            .profile
            .unwrap()
            .display_name,
        "sample:reviewer"
    );
    engine.shutdown().await;
    task.await
        .unwrap()
        .unwrap()
        .unwrap()
        .shutdown()
        .await
        .unwrap();
}

#[tokio::test]
async fn failed_startup_leaves_plugin_store_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("pkg/skills/check")).unwrap();
    fs::write(
        root.join("pkg/skills/check/SKILL.md"),
        "---\nname: check\ndescription: Check files\n---\nCheck files.",
    )
    .unwrap();
    let store = agent_store(root);
    let detail = store.read("sample@local").unwrap();
    let engine = open(root, "hang-startup");
    engine.install_plugin_store(store.clone()).unwrap();
    let revision = store.list().unwrap().revision;
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), root.into())
        .unwrap();
    let component = areal_plugins::PluginComponentId::Skill {
        id: detail.skills[0].id.clone(),
    };
    let (component, plugin) = tokio::join!(
        engine.plugin_component_configure(
            detail.id.clone(),
            component,
            false,
            revision,
            detail.review_digest().into(),
        ),
        engine.plugin_configure("sample@local".into(), "user".into(), false, revision)
    );
    for error in [component.unwrap_err(), plugin.unwrap_err()] {
        assert!(
            error
                .to_string()
                .contains("EXECUTION_CONFIGURATION_UNAVAILABLE"),
            "{error}"
        );
    }
    assert!(task.await.unwrap().unwrap().is_none());
    assert_eq!(store.list().unwrap().revision, revision);
    store.enabled_component("sample@local").unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn execution_entry_points_wait_for_deployment_before_admission() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), "hang-startup");
    let task = engine
        .prewarm_deployment_mcp(std::env::vars_os().collect(), dir.path().into())
        .unwrap();
    let group_request = serde_json::from_value(json!({
        "requestId":"group",
        "plan":{"objective":"fixture","tasks":[{"id":"one","instruction":"run","writes":[]}]}
    }))
    .unwrap();
    let workflow_ref = serde_json::from_value(json!({"id":"flow","revision":"v1"})).unwrap();
    let task_request = serde_json::from_value(json!({
        "requestId":"background","mode":"background","objective":"run"
    }))
    .unwrap();
    let (group, workflow, background) = tokio::join!(
        engine.start_workgroup("owner".into(), group_request, engine.shutdown.child_token()),
        engine.start_workflow(
            "owner".into(),
            workflow_ref,
            "workflow".into(),
            None,
            Default::default()
        ),
        engine.task_create("owner".into(), task_request)
    );
    assert!(task.await.unwrap().unwrap().is_none());
    for error in [
        group.unwrap_err().to_string(),
        workflow.unwrap_err().to_string(),
        background.unwrap_err().to_string(),
    ] {
        assert!(
            error.contains("EXECUTION_CONFIGURATION_UNAVAILABLE"),
            "{error}"
        );
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn restored_created_and_forked_threads_gain_deployment_tools() {
    use areal_config::SessionCatalog;
    for catalog in [SessionCatalog::Memory, SessionCatalog::MemoryLazy] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let seed = open(root, "normal");
        let restored = seed.create("/fixture".into()).await.unwrap();
        seed.start(&restored.id, vec![Input::text("seed")])
            .await
            .unwrap();
        let source = seed.wait(&restored.id).await.unwrap();
        seed.shutdown().await;
        drop(seed);
        let engine = open_catalog(root, "gated-startup", catalog);
        let task = engine
            .prewarm_deployment_mcp(std::env::vars_os().collect(), root.into())
            .unwrap();
        wait_for_initialize(root).await;
        let created = engine.create("/fixture".into()).await.unwrap();
        let request = serde_json::from_value(json!({
            "requestId":"fork","sourceThreadId":source.id,
            "anchor":{"turnId":source.turns[0].id,"boundary":"after"},"workspaceMode":"sharedCurrent"
        })).unwrap();
        let fork = engine.fork_thread("owner".into(), request).await.unwrap();
        fs::write(root.join("gate"), "").unwrap();
        engine.wait_for_deployment_mcp().await.unwrap();
        for thread in [restored, created, fork] {
            if thread.id != source.id {
                let view = engine.inspect(&thread.id).await.unwrap();
                assert!(
                    view["authorizedToolNames"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("mcp__fixture__echo"))
                );
            }
            let request = areal_protocol::desktop::AttachBrowserTools {
                request_id: format!("attach-{}", thread.id),
                thread_id: thread.id.clone(),
                expected_toolset_revision: thread.toolset_revision,
                bundle_id: areal_protocol::desktop::BROWSER_V1_BUNDLE.into(),
            };
            engine
                .attach_browser_tools("owner".into(), request, Arc::new(Host("owner")))
                .await
                .unwrap();
            let cell = engine.cell(&thread.id).await.unwrap();
            assert!(
                cell.bindings
                    .read()
                    .await
                    .registry
                    .get("mcp__fixture__echo")
                    .is_ok()
            );
            let view = engine.inspect(&thread.id).await.unwrap();
            assert!(
                view["authorizedToolNames"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("mcp__fixture__echo"))
            );
        }
        engine.shutdown().await;
        task.await
            .unwrap()
            .unwrap()
            .unwrap()
            .shutdown()
            .await
            .unwrap();
    }
}

fn swarm_tool() -> areal_protocol::ToolDefinition {
    serde_json::from_value(
        json!({"name":"swarm_manage","description":"manage","inputSchema":{"type":"object"}}),
    )
    .unwrap()
}

#[tokio::test]
async fn swarm_permission_tracks_bound_generation_even_with_nested_tool_argument() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), "normal");
    let thread = engine.create("/fixture".into()).await.unwrap();
    engine
        .bind_swarm_host(
            &thread.id,
            Arc::new(Host("desktop-owner")),
            1,
            Some(vec![swarm_tool()]),
        )
        .await
        .unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    assert_eq!(
        engine
            .permission_identity(&cell, "swarm_manage", &json!({"tool":"read_file"}))
            .await,
        (Some("owner".into()), true)
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn swarm_menu_follows_registry_precedence_after_reload() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path(), "normal");
    let thread = engine.create("/fixture".into()).await.unwrap();
    engine
        .bind_swarm_host(
            &thread.id,
            Arc::new(Host("desktop-owner")),
            1,
            Some(vec![swarm_tool()]),
        )
        .await
        .unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    let mut replacement = swarm_tool();
    replacement.description = "replacement".into();
    cell.bindings
        .write()
        .await
        .registry
        .insert(replacement, crate::tools::Backend::Client)
        .unwrap();
    let view = engine.inspect(&thread.id).await.unwrap();
    let descriptions: Vec<_> = view["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|tool| tool["function"]["name"] == "swarm_manage")
        .map(|tool| &tool["function"]["description"])
        .collect();
    assert_eq!(descriptions, ["replacement"]);
    engine.shutdown().await;
}
