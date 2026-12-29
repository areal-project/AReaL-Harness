use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const ATTACH: &str = "areal/thread/swarm/attach";
const DETACH: &str = "areal/thread/swarm/detach";
const NAMES: [&str; 4] = ["board_read", "board_post", "swarm_wait", "swarm_manage"];

fn binding(id: &str) -> Value {
    json!({"threadId":id,"tools":NAMES.map(|name|json!({"name":name,"description":name,"inputSchema":{"type":"object"}}))})
}

async fn bind(socket: &mut Socket, id: &str) -> Value {
    let response = call(socket, ATTACH, binding(id)).await;
    assert_eq!(response["result"]["threadId"], id, "{response}");
    response["result"]["hostGeneration"].clone()
}

async fn menu(engine: &Engine, id: &str, expected: &[&str]) {
    let view = engine.inspect(id).await.unwrap();
    let names: Vec<_> = view["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect();
    for name in NAMES {
        assert_eq!(
            names.contains(&name),
            expected.contains(&name),
            "{name} in {names:?}"
        );
    }
}

#[tokio::test]
async fn swarm_binding_is_independent_trusted_revocable_and_fork_safe() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(ModelFixture), Limits::default()).unwrap();
    let id = engine.create("/workspace".into()).await.unwrap().id;
    engine
        .start(&id, vec![Input::text("anchor")])
        .await
        .unwrap();
    let anchor = engine.wait(&id).await.unwrap().turns[0].id.clone();
    let (url, stop, task) = server(engine.clone()).await;
    let mut browser = connected(&url).await;
    let mut host = connected(&url).await;
    let mut other = connected_with(&url, "other-host-test-token-12345678901234").await;
    let attached = call(
        &mut browser,
        "areal/thread/tools/attach",
        attach(&id, "browser", 0),
    )
    .await;
    assert_eq!(attached["result"]["threadId"], id, "{attached}");
    menu(&engine, &id, &[]).await;
    let caps = call(&mut host, "areal/capabilities", json!({})).await;
    let methods = caps["result"]["methods"].as_array().unwrap();
    assert!(methods.contains(&json!("areal/thread/tools/attach")));
    for private in [ATTACH, DETACH] {
        assert!(!methods.contains(&json!(private)));
        assert!(caps["result"]["methodSemantics"].get(private).is_none());
    }
    let old = bind(&mut host, &id).await;
    assert_eq!(
        call(&mut other, ATTACH, binding(&id)).await["error"]["code"],
        -32003
    );
    menu(&engine, &id, &NAMES).await;
    let fork = engine
        .fork_thread(
            "desktop-owner".into(),
            serde_json::from_value(json!({
                "requestId":"fork", "sourceThreadId":id,
                "anchor":{"turnId":anchor,"boundary":"after"}, "workspaceMode":"sharedCurrent"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(fork.dynamic_tools.is_empty());
    menu(&engine, &fork.id, &[]).await;
    bind(&mut host, &fork.id).await;
    menu(&engine, &fork.id, &NAMES[..3]).await;
    let mut replacement = connected(&url).await;
    assert_ne!(bind(&mut replacement, &id).await, old);
    assert!(
        call(&mut host, DETACH, json!({"threadId":id}))
            .await
            .get("error")
            .is_some()
    );
    assert!(
        call(&mut host, ATTACH, binding(&id))
            .await
            .get("error")
            .is_some()
    );
    menu(&engine, &id, &NAMES).await;
    let resumed = call(&mut browser, "thread/resume", json!({"threadId":id})).await;
    assert_eq!(resumed["result"]["thread"]["id"], id);
    engine
        .start(&id, vec![Input::text("browser")])
        .await
        .unwrap();
    let request = approved_browser_call(&mut browser).await;
    assert_eq!(request["params"]["tool"], "browser_v1");
    browser.send(Wire::Text(json!({"id":request["id"],"result":{"success":true,"contentItems":[{"type":"inputText","text":"browser result"}]}}).to_string().into())).await.unwrap();
    let saved = engine.wait(&id).await.unwrap();
    assert_eq!(
        saved.dynamic_tools,
        [areal_protocol::desktop::browser_v1_tool()]
    );
    let update = call(
        &mut browser,
        "areal/thread/tools/set",
        json!({
            "threadId":id,"expectedToolsetRevision":saved.toolset_revision,
            "dynamicTools":[areal_protocol::desktop::browser_v1_tool(),
                {"name":"lookup","description":"lookup","inputSchema":{"type":"object"}}]
        }),
    )
    .await;
    assert_eq!(update["result"]["threadId"], id, "{update}");
    menu(&engine, &id, &NAMES).await;
    let detached = call(&mut replacement, DETACH, json!({"threadId":id})).await;
    assert_eq!(detached["result"]["threadId"], id);
    menu(&engine, &id, &[]).await;
    assert_eq!(
        engine.read(&id, false).await.unwrap().dynamic_tools[1].name,
        "lookup"
    );
    menu(&engine, &fork.id, &NAMES[..3]).await;
    stop.cancel();
    task.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[derive(Clone)]
struct WaitModel(Arc<AtomicUsize>, bool);
#[async_trait]
impl Model for WaitModel {
    fn name(&self) -> &str {
        "swarm-wait-fixture"
    }
    fn configure(
        &self,
        _: &areal_protocol::desktop::ModelParameters,
    ) -> anyhow::Result<Arc<dyn Model>> {
        Ok(Arc::new(self.clone()))
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<AgentStream> {
        let mut events = vec![];
        if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
            for name in NAMES {
                assert_eq!(
                    tools.iter().any(|t| t["function"]["name"] == name),
                    name != "swarm_manage"
                );
            }
            let names = if self.1 {
                vec!["swarm_wait", "board_read"]
            } else {
                vec!["swarm_manage", "swarm_wait"]
            };
            for name in names {
                events.push(Ok(ModelEvent::ToolCall(ToolCall {
                    id: name.into(),
                    name: name.into(),
                    arguments: json!({"condition":"mentions","threadId":"forged"}).to_string(),
                })));
            }
        } else {
            if self.1 {
                let feedback = messages
                    .iter()
                    .find(|m| m.role == "tool" && m.tool_call_id.as_deref() == Some("swarm_wait"))
                    .expect("missing model feedback");
                let result: Value = serde_json::from_str(&feedback.text_content())?;
                assert_eq!(result["error"]["code"], "INVALID_ARGUMENT");
                assert!(
                    result["error"]["message"]
                        .as_str()
                        .unwrap()
                        .starts_with("SWARM_WAIT_MUST_BE_LAST:")
                );
            }
            events.push(Ok(ModelEvent::text("immediate")));
        }
        Ok(Box::pin(futures_util::stream::iter(events)))
    }
}

async fn wait_thread(
    path: &std::path::Path,
    mid_batch: bool,
) -> (Arc<Engine>, String, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let engine = Engine::open(
        path,
        Arc::new(WaitModel(count.clone(), mid_batch)),
        Limits::default(),
    )
    .unwrap();
    let id = engine.create("/workspace".into()).await.unwrap().id;
    engine
        .configure_thread(
            serde_json::from_value(
                json!({"threadId":id,"expectedRevision":1,"options":{"readOnly":true}}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    (engine, id, count)
}

async fn run_wait(status: &str, mid_batch: bool, steer: bool, expected: usize) {
    let dir = tempfile::tempdir().unwrap();
    let (engine, id, count) = wait_thread(dir.path(), mid_batch).await;
    let (url, stop, task) = server(engine.clone()).await;
    let mut host = connected(&url).await;
    let generation = bind(&mut host, &id).await;
    let turn = engine.start(&id, vec![Input::text("wait")]).await.unwrap();
    let request = next(&mut host).await;
    assert_eq!(request["method"], "item/tool/call", "{request}");
    let p = &request["params"];
    assert_eq!(
        p["tool"],
        if mid_batch {
            "board_read"
        } else {
            "swarm_wait"
        }
    );
    assert_eq!(p["arguments"]["threadId"], "forged");
    assert_eq!(p["threadId"], id);
    assert_eq!(p["turnId"], turn.id);
    assert_eq!(p["hostGeneration"], generation);
    if steer {
        engine
            .steer(&id, &turn.id, vec![Input::text("change of plan")])
            .await
            .unwrap();
    }
    host.send(Wire::Text(json!({"id":request["id"],"result":{"success":true,"contentItems":[{"type":"inputText","text":"armed"}],"structuredContent":{"status":status,"waitId":"w1"}}}).to_string().into())).await.unwrap();
    let saved = tokio::time::timeout(Duration::from_secs(5), engine.wait(&id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        saved.turns[0].status,
        areal_protocol::TurnStatus::Completed,
        "{:?}",
        saved.turns[0].error
    );
    assert_eq!(count.load(Ordering::SeqCst), expected);
    if mid_batch {
        assert!(saved.turns[0].items.iter().any(|item| matches!(item,
            areal_protocol::Item::DynamicToolCall { tool, success: Some(false), execution, content_items, .. }
                if tool == "swarm_wait" && execution.outcome == areal_protocol::ToolOutcome::Failed
                    && json!(content_items).to_string().contains("SWARM_WAIT_MUST_BE_LAST")
        )), "missing persisted rejection for mid-batch swarm_wait");
    }
    assert!(saved.turns[0].items.iter().any(|item|matches!(item,areal_protocol::Item::DynamicToolCall {tool,success:Some(true),execution,..} if *tool==p["tool"] && execution.backend.as_deref()==Some("swarm"))));
    stop.cancel();
    task.await.unwrap().unwrap();
    engine.shutdown().await;
}
#[tokio::test]
async fn swarm_armed_exits_with_no_extra_model_request() {
    run_wait("armed", false, false, 1).await;
}
#[tokio::test]
async fn swarm_steer_during_armed_wait_continues_generation() {
    run_wait("armed", false, true, 2).await;
}
#[tokio::test]
async fn swarm_satisfied_continues_generation() {
    run_wait("satisfied", false, false, 2).await;
}
#[tokio::test]
async fn swarm_mid_batch_wait_is_not_sent() {
    run_wait("armed", true, false, 2).await;
}

#[tokio::test]
async fn swarm_revoked_callback_cannot_park_a_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, id, count) = wait_thread(dir.path(), false).await;
    let (url, stop, task) = server(engine.clone()).await;
    let mut host = connected(&url).await;
    bind(&mut host, &id).await;
    engine.start(&id, vec![Input::text("wait")]).await.unwrap();
    let request = next(&mut host).await;
    assert_eq!(request["params"]["tool"], "swarm_wait");
    let detached = call(&mut host, DETACH, json!({"threadId":id})).await;
    assert_eq!(detached["result"]["threadId"], id);
    host.send(Wire::Text(json!({"id":request["id"],"result":{"success":true,"contentItems":[],"structuredContent":{"status":"armed","waitId":"late"}}}).to_string().into())).await.unwrap();
    let saved = tokio::time::timeout(Duration::from_secs(5), engine.wait(&id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.turns[0].status, areal_protocol::TurnStatus::Failed);
    assert!(saved.turns[0].items.iter().any(|item| matches!(item,areal_protocol::Item::DynamicToolCall {tool,execution,..} if tool == "swarm_wait" && execution.outcome == areal_protocol::ToolOutcome::Unknown)));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    menu(&engine, &id, &[]).await;
    stop.cancel();
    task.await.unwrap().unwrap();
    engine.shutdown().await;
}

struct ChildWaitModel {
    release: CancellationToken,
    client_child: bool,
}
#[async_trait]
impl Model for ChildWaitModel {
    fn name(&self) -> &str {
        "swarm-child-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<AgentStream> {
        if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "child")
        {
            self.release.cancelled().await;
            return Ok(Box::pin(futures_util::stream::once(async {
                Ok(ModelEvent::text("child done"))
            })));
        }
        assert!(
            !messages.iter().any(|m| m.role == "tool"),
            "armed wait must not request another round"
        );
        let mut calls = vec![];
        if !self.client_child {
            calls.push((
                "agent_spawn",
                json!({"prompt":"child","intent":"inspect","delivery":"report"}),
            ));
        }
        calls.push(("swarm_wait", json!({})));
        Ok(Box::pin(futures_util::stream::iter(calls.into_iter().map(
            |(name, args)| {
                Ok(ModelEvent::ToolCall(ToolCall {
                    id: name.into(),
                    name: name.into(),
                    arguments: args.to_string(),
                }))
            },
        ))))
    }
}

#[tokio::test]
async fn swarm_armed_wait_settles_native_child_before_sealing() {
    run_child_wait(false).await;
    run_child_wait(true).await;
}

async fn run_child_wait(client_child: bool) {
    let dir = tempfile::tempdir().unwrap();
    let release = CancellationToken::new();
    let engine = Engine::open(
        dir.path(),
        Arc::new(ChildWaitModel {
            release: release.clone(),
            client_child,
        }),
        Limits::default(),
    )
    .unwrap();
    let id = engine.create("/workspace".into()).await.unwrap().id;
    let (url, stop, task) = server(engine.clone()).await;
    let mut host = connected(&url).await;
    bind(&mut host, &id).await;
    engine
        .start(&id, vec![Input::text("parent")])
        .await
        .unwrap();
    let request = next(&mut host).await;
    assert_eq!(request["params"]["tool"], "swarm_wait");
    if client_child {
        engine
            .spawn_child(&id, vec![Input::text("child")])
            .await
            .unwrap();
    }
    let children = engine.list(None, 10, Some(&id)).await.unwrap().0;
    assert_eq!(children.len(), 1);
    host.send(Wire::Text(json!({"id":request["id"],"result":{"success":true,"contentItems":[],"structuredContent":{"status":"armed","waitId":"w1"}}}).to_string().into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let parent = engine.read(&id, true).await.unwrap();
            let turn = &parent.turns[0];
            assert_eq!(
                turn.status,
                areal_protocol::TurnStatus::InProgress,
                "sealed before child completed"
            );
            if turn
                .trace
                .activities
                .iter()
                .any(|a| a.kind == "subagentWait" && a.status == "running")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        release.cancel();
        for thread in [&id, &children[0].id] {
            assert_eq!(
                engine.wait(thread).await.unwrap().turns[0].status,
                areal_protocol::TurnStatus::Completed
            );
        }
    })
    .await
    .unwrap();
    stop.cancel();
    task.await.unwrap().unwrap();
    engine.shutdown().await;
}
