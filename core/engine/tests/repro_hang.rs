use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, ToolCall},
    tools::RuntimeConfig,
};
use areal_protocol::{Input, TurnStatus};
use areal_runtime_client::Client;
use areal_runtime_protocol::{FileCommand, FileHelperRequest};
use async_trait::async_trait;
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
    sync::mpsc,
};

struct FiveChildModel(AtomicUsize);

#[async_trait]
impl Model for FiveChildModel {
    fn name(&self) -> &str {
        "repro-hang-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
        let _ = self.0.fetch_add(1, Ordering::SeqCst);
        let text_all: String = messages.iter().map(Message::text_content).collect();
        let is_child = text_all.contains("CHILD_TASK_");
        let has_tool_result = messages.iter().any(|m| m.role == "tool");
        if is_child {
            if !has_tool_result {
                let code = "const r = await Promise.all(input.paths.map(p => tools.fs_list({path: p}))); r.forEach(text);";
                let args = json!({
                    "code": code,
                    "input": {"paths": ["src/lib", "src/components", "src/scripts", "src/data"]},
                    "timeoutMs": 5000
                });
                return Ok(Box::pin(futures_util::stream::iter([Ok(
                    ModelEvent::ToolCall(ToolCall {
                        id: format!("c-{}", uuid::Uuid::new_v4()),
                        name: "tool_program".into(),
                        arguments: args.to_string(),
                    }),
                )])));
            }
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("CHILD_DONE"),
            )])));
        }
        if !has_tool_result {
            let calls: Vec<_> = (0..5)
                .map(|i| {
                    Ok(ModelEvent::ToolCall(ToolCall {
                        id: format!("p-{i}"),
                        name: "agent_spawn".into(),
                        arguments: json!({
                            "intent": "inspect",
                            "delivery": "report",
                            "prompt": format!("CHILD_TASK_{i}")
                        })
                        .to_string(),
                    }))
                })
                .collect();
            return Ok(Box::pin(futures_util::stream::iter(calls)));
        }
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::text("PARENT_DONE"),
        )])))
    }
}

struct ContentionModel {
    fs_started: Arc<tokio::sync::Semaphore>,
}

#[async_trait]
impl Model for ContentionModel {
    fn name(&self) -> &str {
        "repro-contention-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
        let text_all: String = messages.iter().map(Message::text_content).collect();
        if messages.iter().any(|m| m.role == "tool") {
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("DONE"),
            )])));
        }
        let (name, args) = if text_all.contains("SHORT_TIMEOUT") {
            // 占用满后触发较短 timeoutMs，验证 start_nested_tool 等待许可期间仍按期超时。
            self.fs_started.acquire_many(4).await.unwrap().forget();
            (
                "tool_program",
                json!({
                    "code": "return await tools.fs_list({path: 'src/lib'});",
                    "input": {},
                    "timeoutMs": 60
                }),
            )
        } else {
            ("fs_list", json!({"path": "src/lib"}))
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::ToolCall(ToolCall {
                id: format!("c-{}", uuid::Uuid::new_v4()),
                name: name.into(),
                arguments: args.to_string(),
            }),
        )])))
    }
}

async fn mock_runtime(
    workspace: &Path,
    fs_delay: Duration,
    fs_started: Option<Arc<tokio::sync::Semaphore>>,
) -> (Arc<Client>, tokio::task::JoinHandle<()>) {
    let root_path = workspace.to_owned();
    let (pipe, peer) = tokio::io::duplex(256 * 1024);
    let (read, write) = tokio::io::split(pipe);
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    let task = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let epoch = uuid::Uuid::new_v4().to_string();
        let root_scope = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let writer = tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if peer_write.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let method = req["method"].as_str().unwrap().to_owned();
            let close = method == "connection.close";
            let id = req["id"].clone();
            let epoch = epoch.clone();
            let root_scope = root_scope.clone();
            let root_path = root_path.clone();
            let tx = tx.clone();
            let fs_started = fs_started.clone();
            tokio::spawn(async move {
                let result = match method.as_str() {
                    "connection.open" => json!({
                        "protocolVersion": "areal.runtime.v0",
                        "runtimeEpoch": epoch,
                        "connectionId": "fixture",
                        "rootScopeId": root_scope,
                        "capabilities": {
                            "methods": ["scope.check", "fs.execute", "scope.create", "scope.createParticipant", "scope.revoke", "scope.waitClosed", "scope.get"],
                            "restrictedScopes": {"available": true},
                            "filesystem": {"artifactDelivery": true}
                        }
                    }),
                    "scope.check" => json!({"available": true}),
                    "scope.create"
                    | "scope.createParticipant"
                    | "scope.get"
                    | "scope.revoke"
                    | "scope.waitClosed" => {
                        let sid = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
                        json!({
                            "scopeId": sid,
                            "parentScopeId": null,
                            "state": if method == "scope.waitClosed" { "closed" } else { "active" },
                            "owner": {"taskId": "fixture"},
                            "readRoots": ["workspace://repo"],
                            "writeRoots": ["workspace://repo"],
                            "network": "deny",
                            "limits": {"wallTimeMs": 300000, "outputBytes": 8388608, "maxProcesses": 4},
                            "activeProcesses": 0,
                            "outputBytes": 0,
                            "cleanupError": null
                        })
                    }
                    "fs.execute" => {
                        if let Some(sem) = &fs_started {
                            sem.add_permits(1);
                        }
                        tokio::time::sleep(fs_delay).await;
                        let mut command: FileCommand =
                            serde_json::from_value(req["params"]["command"].clone()).unwrap();
                        let relative = command
                            .path()
                            .strip_prefix("workspace://repo/")
                            .unwrap()
                            .to_owned();
                        *command.path_mut() = relative;
                        areal_runtime_fs::execute(FileHelperRequest {
                            root: root_path.to_string_lossy().into_owned(),
                            command,
                        })
                        .unwrap()
                    }
                    "connection.close" => json!({"closed": true}),
                    other => panic!("unexpected Runtime method {other}"),
                };
                let _ = tx.send(format!("{}\n", json!({"id": id, "result": result})));
            });
            if close {
                break;
            }
        }
        drop(tx);
        let _ = writer.await;
    });
    (Client::connect(read, write).await.unwrap(), task)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn five_children_parallel_fs_list_in_program_completes() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    for sub in ["src/lib", "src/components", "src/scripts", "src/data"] {
        std::fs::create_dir_all(workspace.join(sub)).unwrap();
        for j in 0..10 {
            std::fs::write(
                workspace.join(sub).join(format!("f{j}.ts")),
                "export const v = 1;\n",
            )
            .unwrap();
        }
    }
    let (client, runtime) = mock_runtime(&workspace, Duration::from_millis(20), None).await;
    let model = Arc::new(FiveChildModel(AtomicUsize::new(0)));
    let limits = Limits {
        max_children_per_turn: 96,
        max_agent_depth: 12,
        max_active_turns: 384,
        ..Limits::default()
    };
    let engine = Engine::open_with_runtime(
        &dir.path().join("data"),
        model,
        limits,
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
        .start(&thread.id, vec![Input::text("go")])
        .await
        .unwrap();
    let done = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .expect("five children parallel fs_list hung")
        .unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    runtime.await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn program_deadline_fires_while_tool_permits_saturated() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(workspace.join("src/lib")).unwrap();
    std::fs::write(workspace.join("src/lib/a.ts"), "export const v = 1;\n").unwrap();
    let fs_started = Arc::new(tokio::sync::Semaphore::new(0));
    let (client, runtime) = mock_runtime(
        &workspace,
        Duration::from_millis(1500),
        Some(fs_started.clone()),
    )
    .await;
    let model = Arc::new(ContentionModel { fs_started });
    let engine = Engine::open_with_runtime(
        &dir.path().join("data"),
        model,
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
    let mut blockers = Vec::new();
    for _ in 0..4 {
        let t = engine
            .create(workspace.to_str().unwrap().into())
            .await
            .unwrap();
        engine
            .start(&t.id, vec![Input::text("hold")])
            .await
            .unwrap();
        blockers.push(t.id);
    }
    let victim = engine
        .create(workspace.to_str().unwrap().into())
        .await
        .unwrap();
    engine
        .start(&victim.id, vec![Input::text("SHORT_TIMEOUT")])
        .await
        .unwrap();
    let started = std::time::Instant::now();
    let done = tokio::time::timeout(Duration::from_millis(1000), engine.wait(&victim.id))
        .await
        .expect("program deadline ignored while tool_permits saturated")
        .unwrap();
    assert!(started.elapsed() < Duration::from_millis(1000));
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let failed = done.turns[0]
        .items
        .iter()
        .any(|i| matches!(i, areal_protocol::Item::DynamicToolCall { tool, success: Some(false), .. } if tool == "tool_program"));
    assert!(failed, "expected tool_program deadline failure receipt");
    for id in blockers {
        let done = tokio::time::timeout(Duration::from_secs(3), engine.wait(&id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Completed);
    }
    engine.shutdown().await;
    client.shutdown().await.unwrap();
    runtime.await.unwrap();
}
