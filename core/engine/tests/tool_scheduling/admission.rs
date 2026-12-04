use super::*;

#[path = "command_scopes.rs"]
mod command_scopes;

struct Scenario;
#[async_trait]
impl Model for Scenario {
    fn name(&self) -> &str {
        "approval-admission-test"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
        if messages.iter().any(|m| m.role == "tool") {
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("completed"),
            )])));
        }
        let holders = messages
            .iter()
            .any(|m| m.role == "user" && m.text_content().contains("needs approval"));
        let calls = if holders {
            (0..4)
                .map(|i| call("fs_stat", &format!("approval-{i}")))
                .collect()
        } else {
            vec![call("fs_read", "independent")]
        };
        Ok(Box::pin(futures_util::stream::iter(
            calls.into_iter().map(ModelEvent::ToolCall).map(Ok),
        )))
    }
}

#[tokio::test]
async fn four_pending_approvals_leave_execution_available_to_another_thread() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let mut rt = runtime(&data).await;
    let engine = Engine::open_with_extensions(
        &data,
        Arc::new(Scenario),
        Limits::default(),
        Some(RuntimeConfig {
            client: rt.client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        ToolExtensions {
            policy: ToolPolicy {
                parallel_read_calls: 4,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    engine
        .set_permissions(
            areal_config::PermissionConfig {
                ask: vec!["fs_stat".into()],
                ..Default::default()
            },
            None,
        )
        .unwrap();
    let holding = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    let reading = engine
        .create(workspace.display().to_string())
        .await
        .unwrap();
    let mut events = engine.subscribe(&holding.id).await.unwrap();
    let turn = engine
        .start(&holding.id, vec![Input::text("needs approval")])
        .await
        .unwrap();
    let mut approvals = std::collections::HashSet::new();
    while approvals.len() < 4 {
        let event = bounded(events.recv()).await.unwrap();
        if event["method"] == "areal/interaction/requested" {
            let record = &event["params"]["interaction"];
            assert_eq!(record["status"], "pending");
            approvals.insert(record["requestId"].as_str().unwrap().to_owned());
        }
    }
    assert!(rt.seen.try_recv().is_err());
    engine
        .start(&reading.id, vec![Input::text("read independently")])
        .await
        .unwrap();
    let read = rt.next().await;
    assert!(read.path().ends_with("/independent"));
    read.succeed();
    assert_eq!(
        bounded(engine.wait(&reading.id)).await.unwrap().turns[0].status,
        TurnStatus::Completed
    );
    let facts = engine.interactions(&holding.id).await.unwrap();
    assert_eq!(
        facts["data"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["status"] == "pending")
            .count(),
        4
    );
    engine.interrupt(&holding.id, &turn.id).await.unwrap();
    bounded(engine.wait(&holding.id)).await.unwrap();
    close(engine, rt).await;
}

fn items(thread: &areal_protocol::Thread) -> Vec<(&str, ToolOutcome, Value)> {
    thread.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                tool,
                execution,
                content_items,
                ..
            } => {
                let text = content_items
                    .as_ref()
                    .and_then(|v| v.first())
                    .and_then(|v| v["text"].as_str())
                    .unwrap_or("null");
                Some((
                    tool.as_str(),
                    execution.outcome.clone(),
                    serde_json::from_str(text).unwrap_or(Value::Null),
                ))
            }
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn nested_deadline_distinguishes_an_unobserved_read_from_an_unsettled_write() {
    for write in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let name = if write { "fs_create" } else { "fs_stat" };
        let source = if write {
            "await tools.fs_create({path:'a',text:'data'});"
        } else {
            "await tools.fs_stat({path:'a'});"
        };
        let mut parent = program("");
        parent.arguments = json!({"code":source,"timeoutMs":750}).to_string();
        let (engine, _, mut rt, thread, _) = open(
            dir.path(),
            vec![parent],
            Limits::default(),
            program_policy(),
        )
        .await;
        let pending = rt.next().await;
        assert!(pending.path().ends_with("/a"));
        let done = bounded(engine.wait(&thread)).await.unwrap();
        let facts = items(&done);
        assert_eq!(facts.len(), 2);
        assert_eq!(facts[1].0, name);
        assert_eq!(
            facts[1].1,
            if write {
                ToolOutcome::Unknown
            } else {
                ToolOutcome::Cancelled
            }
        );
        assert_eq!(
            facts[0].1,
            if write {
                ToolOutcome::Unknown
            } else {
                ToolOutcome::Failed
            }
        );
        if !write {
            assert_eq!(
                facts[0].2["programError"]["error"]["code"],
                "RESOURCE_EXHAUSTED"
            );
        }
        drop(pending);
        close(engine, rt).await;
    }
}

#[tokio::test]
async fn repeated_failures_stop_the_turn_with_confirmed_receipts_without_replaying() {
    let dir = tempfile::tempdir().unwrap();
    let (parent, limits) = (
        program("for(let i=0;i<4;i++) tools.fs_stat({path:'a'});"),
        Limits {
            max_repeated_tool_failures: 2,
            ..Default::default()
        },
    );
    let (engine, model, mut rt, thread, _) =
        open(dir.path(), vec![parent], limits, program_policy()).await;
    for _ in 0..2 {
        let pending = rt.next().await;
        pending.release.send(json!({"error":{"code":"INVALID_ARGUMENT","message":"confirmed fixture rejection"}})).unwrap();
    }
    let done = bounded(engine.wait(&thread)).await.unwrap();
    let facts = items(&done);
    assert_eq!(facts.len(), 5);
    assert!(
        facts
            .iter()
            .all(|(_, outcome, _)| *outcome == ToolOutcome::Failed)
    );
    assert_eq!(
        facts[0].2["programError"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    assert_eq!(done.turns[0].status, TurnStatus::Failed);
    assert_eq!(model.requests.load(Ordering::SeqCst), 1);
    assert!(rt.seen.try_recv().is_err());
    close(engine, rt).await;
}
