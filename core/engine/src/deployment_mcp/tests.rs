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
        Limits::default(),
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
    let status = engine.server_status().await;
    assert_eq!(status["executionReady"], false);
    assert_eq!(status["configuration"]["restartRequired"], true);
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
