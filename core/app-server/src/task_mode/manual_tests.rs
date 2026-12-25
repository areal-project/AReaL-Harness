use super::*;
use areal_engine::model::{Message, Model, ModelEvent, ModelStream, RequestPurpose, ToolCall};

struct Complete;
#[async_trait::async_trait]
impl Model for Complete {
    fn name(&self) -> &str {
        "manual-run-fixture"
    }
    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.chat_limited(messages, vec![], RequestPurpose::Solve, None)
            .await
    }
    async fn chat_limited(
        &self,
        messages: Vec<Message>,
        _: Vec<Value>,
        _: RequestPurpose,
        _: Option<u64>,
    ) -> anyhow::Result<ModelStream> {
        let view: Value = messages
            .iter()
            .rev()
            .find_map(|m| {
                m.text_content()
                    .split("Current authoritative goal: ")
                    .nth(1)
                    .and_then(|text| serde_json::from_str(text).ok())
            })
            .unwrap();
        let event = if view["goal"]["report"]["status"] == "complete" {
            ModelEvent::TextDelta("manual fixture complete".into())
        } else {
            ModelEvent::ToolCall(ToolCall { id: uuid::Uuid::new_v4().to_string(), name: "goal_update".into(), arguments: json!({"expectedRevision":view["revision"],"status":"complete","summary":"manual fixture report","evidence":["deterministic model"],"remaining":[]}).to_string() })
        };
        Ok(Box::pin(futures_util::stream::iter(vec![
            Ok(event),
            Ok(ModelEvent::Usage(areal_protocol::ModelUsage {
                input_tokens: 50_000,
                cached_input_tokens: 0,
                output_tokens: 50_000,
            })),
        ])))
    }
}
fn connect(
    principal: Arc<auth::Principal>,
) -> (Connection, connection_transport::OutboundReceiver) {
    let (tx, rx) = connection_transport::outbound_channel(128);
    let stop = ConnectionStop::new();
    let tool_host =
        dynamic_tools::ToolHost::authenticated(tx.clone(), stop.clone(), principal.id.clone());
    (
        Connection {
            configuration: None,
            experimental_api: false,
            principal,
            tool_host,
            initialized: true,
            ready: true,
            owner_subscription: None,
            subscriptions: HashMap::new(),
            suppressed: HashSet::new(),
            tx,
            process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
            stop,
            tasks: TaskTracker::new(),
            delivery: Arc::new(Mutex::new(())),
            rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
        },
        rx,
    )
}
fn open(path: &std::path::Path) -> Arc<Engine> {
    Engine::open(
        path,
        Arc::new(Complete),
        areal_engine::Limits {
            max_threads: 300,
            ..Default::default()
        },
    )
    .unwrap()
}
#[tokio::test]
async fn desktop_tool_readiness_requires_unrestricted_manage_and_tools_and_fixed_bundles() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path());
    let owner = auth::Principal::embedded();
    let request = json!({"bundles":["areal.browser.v1"]});
    for denied in [auth::Permission::Manage, auth::Permission::Tools] {
        let mut principal = (*owner).clone();
        principal.permissions.remove(&denied);
        let (mut conn, _rx) = connect(Arc::new(principal));
        assert_eq!(
            conn.dispatch(&engine, "areal/task/tools/ready", request.clone())
                .await
                .unwrap_err()
                .code,
            -32003
        );
        conn.stop.token.cancel();
    }
    let (mut scoped, _rx) = connect(Arc::new(auth::Principal {
        thread_ids: Some(Default::default()),
        ..(*owner).clone()
    }));
    assert_eq!(
        scoped
            .dispatch(&engine, "areal/task/tools/ready", request.clone())
            .await
            .unwrap_err()
            .code,
        -32003
    );
    scoped.stop.token.cancel();
    let (mut conn, _rx) = connect(owner.clone());
    for invalid in [
        json!({}),
        json!({"bundles":["other"]}),
        json!({"bundles":["areal.computer.v1"]}),
        json!({"bundles":[],"hostId":"forged"}),
        json!({"bundles":["areal.browser.v1","areal.browser.v1"]}),
    ] {
        assert_eq!(
            conn.dispatch(&engine, "areal/task/tools/ready", invalid)
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }
    assert_eq!(
        conn.dispatch(&engine, "areal/task/tools/ready", request.clone())
            .await
            .unwrap(),
        json!({"ready":true})
    );
    assert_eq!(
        conn.dispatch(&engine, "areal/task/tools/ready", request.clone())
            .await
            .unwrap(),
        json!({"ready":true})
    );
    let (mut successor, _rx) = connect(owner);
    assert_eq!(
        successor
            .dispatch(&engine, "areal/task/tools/ready", request.clone())
            .await
            .unwrap_err()
            .code,
        -32009
    );
    conn.stop.token.cancel();
    assert_eq!(
        successor
            .dispatch(&engine, "areal/task/tools/ready", request)
            .await
            .unwrap(),
        json!({"ready":true})
    );
    assert_eq!(
        successor
            .dispatch(&engine, "areal/task/tools/ready", json!({"bundles":[]}))
            .await
            .unwrap(),
        json!({"ready":true})
    );
    successor.stop.token.cancel();
    engine.shutdown().await;
}
