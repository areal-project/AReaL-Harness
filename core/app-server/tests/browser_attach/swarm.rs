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
    async fn chat(&self, _: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<AgentStream> {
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

async fn run_wait(status: &str, mid_batch: bool, expected: usize) {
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
    assert!(saved.turns[0].items.iter().any(|item|matches!(item,areal_protocol::Item::DynamicToolCall {tool,success:Some(true),execution,..} if *tool==p["tool"] && execution.backend.as_deref()==Some("swarm"))));
    stop.cancel();
    task.await.unwrap().unwrap();
    engine.shutdown().await;
}
#[tokio::test]
async fn swarm_armed_exits_with_no_extra_model_request() {
    run_wait("armed", false, 1).await;
}
#[tokio::test]
async fn swarm_satisfied_continues_generation() {
    run_wait("satisfied", false, 2).await;
}
#[tokio::test]
async fn swarm_mid_batch_wait_is_not_sent() {
    run_wait("armed", true, 2).await;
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
