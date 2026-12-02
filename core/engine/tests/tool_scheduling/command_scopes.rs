//! 只扣住目标命令或观察的 output.read，应答由原 scope 的撤销或后续观察释放。
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::atomic::AtomicBool,
};

struct CommandScenario {
    cancel_observation: bool,
    collecting: Arc<AtomicBool>,
}

#[async_trait]
impl Model for CommandScenario {
    fn name(&self) -> &str {
        "nested-command-scope-test"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
        let observations: Vec<_> = messages.iter().filter(|m| m.role == "tool").collect();
        let event = match observations.as_slice() {
            [] => {
                let prefix = "const cmd=(name,yieldMs)=>tools.run_command({argv:[name],yieldMs}); await cmd('quick',5000); await cmd('quick',5000); const a=await cmd('background',0);";
                let wait = if self.cancel_observation {
                    "await tools.read_process({processId:a.data.processId,waitMs:5000});"
                } else {
                    "await cmd('blocked',5000);"
                };
                let mut call = program("");
                call.arguments =
                    json!({"code":format!("{prefix}{wait}"),"timeoutMs":1200}).to_string();
                ModelEvent::ToolCall(call)
            }
            [program_result] => {
                let summary: Value = serde_json::from_str(&program_result.text_content())?;
                let id = summary["children"][2]["processId"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("original process handle missing: {summary}"))?;
                self.collecting.store(true, Ordering::SeqCst);
                ModelEvent::ToolCall(ToolCall {
                    id: "collect-original".into(),
                    name: "read_process".into(),
                    arguments: json!({"processId":id,"waitMs":5000}).to_string(),
                })
            }
            [_, _] => ModelEvent::text("collected original background command"),
            _ => anyhow::bail!("unexpected repeated model call"),
        };
        Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
    }
}

#[derive(Default)]
struct Trace {
    launches: Vec<(String, String)>,
    early_revokes: Vec<String>,
    blocked_polls: usize,
}
struct Process {
    scope: String,
    name: String,
}
impl Process {
    fn closed(&self, revoked: &BTreeSet<String>, collecting: bool) -> bool {
        self.name == "quick"
            || revoked.contains(&self.scope)
            || self.name == "background" && collecting
    }
}

async fn fixture(collecting: Arc<AtomicBool>) -> (Arc<Client>, tokio::task::JoinHandle<Trace>) {
    let (pipe, peer) = tokio::io::duplex(128 * 1024);
    let (read, write) = tokio::io::split(pipe);
    let (peer_read, mut peer_write) = tokio::io::split(peer);
    let task = tokio::spawn(async move {
        let epoch = uuid::Uuid::new_v4().to_string();
        let root = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
        let mut processes = BTreeMap::<String, Process>::new();
        let mut scopes = BTreeMap::<String, Value>::new();
        let mut revoked = BTreeSet::new();
        let mut held = Vec::<(String, Value)>::new();
        let mut trace = Trace::default();
        let scope = |id: &str, parent: Value, owner: Value| json!({"scopeId":id,"parentScopeId":parent,"state":"active","owner":owner,"readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"deny","limits":{"wallTimeMs":30000,"outputBytes":8388608,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null});
        scopes.insert(
            root.clone(),
            scope(&root, Value::Null, json!({"taskId":"fixture"})),
        );
        let page = |id: &str, closed: bool| json!({"chunks":[],"nextCursor":format!("{id}/0"),"gap":false,"truncated":false,"closed":closed});
        let mut lines = BufReader::new(peer_read).lines();
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let collecting = collecting.load(Ordering::SeqCst);
            let method = req["method"].as_str().unwrap();
            let params = &req["params"];
            let get = |key: &str| params[key].as_str().unwrap();
            let result = match method {
                "connection.open" => {
                    json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":epoch,"connectionId":"fixture","rootScopeId":root,"capabilities":{"methods":["scope.check","fs.execute"]}})
                }
                "scope.check" => json!({"available":true}),
                "scope.get" => scopes[get("scopeId")].clone(),
                "scope.create" => {
                    let id = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
                    let info = scope(
                        &id,
                        params["parentScopeId"].clone(),
                        params["owner"].clone(),
                    );
                    scopes.insert(id, info.clone());
                    info
                }
                "scope.revoke" | "scope.waitClosed" => {
                    let id = get("scopeId");
                    revoked.insert(id.to_string());
                    if !collecting && method == "scope.revoke" {
                        trace.early_revokes.push(id.to_string());
                    }
                    let mut info = scopes[id].clone();
                    info["state"] = json!("closed");
                    info
                }
                "process.start" => {
                    let id = format!("{epoch}:process:{}", uuid::Uuid::new_v4());
                    let scope = get("scopeId");
                    let name = params["argv"][0].as_str().unwrap();
                    assert!(!revoked.contains(scope), "tried to run in revoked scope");
                    processes.insert(
                        id.clone(),
                        Process {
                            scope: scope.into(),
                            name: name.into(),
                        },
                    );
                    trace.launches.push((name.to_string(), scope.to_string()));
                    json!({"processId":id,"scopeId":scope})
                }
                "process.get" => {
                    let id = get("processId");
                    let p = &processes[id];
                    let closed = p.closed(&revoked, collecting);
                    let stopped = revoked.contains(&p.scope);
                    json!({"processId":id,"scopeId":p.scope,"state":if closed{"exited"}else{"running"},"exitCode":(closed&&!stopped).then_some(0),"signal":stopped.then_some("15"),"stopReason":stopped.then_some("scope revoked"),"sandboxDenied":false,"cleanupError":null,"cleanupConfirmed":closed})
                }
                "output.read" => {
                    let id = get("processId");
                    let p = &processes[id];
                    let closed = p.closed(&revoked, collecting);
                    if !closed && params["waitMs"].as_u64().unwrap() > 0 {
                        trace.blocked_polls += 1;
                        held.push((id.to_string(), req["id"].clone()));
                        continue;
                    }
                    page(id, closed)
                }
                "connection.close" => json!({"closed":true}),
                _ => panic!("unexpected {method}"),
            };
            let mut responses = vec![json!({"id":req["id"],"result":result})];
            held.retain(|(id, request)| {
                if !processes[id].closed(&revoked, collecting) {
                    return true;
                }
                responses.push(json!({"id":request,"result":page(id,true)}));
                false
            });
            for row in responses {
                peer_write
                    .write_all(format!("{row}\n").as_bytes())
                    .await
                    .unwrap();
            }
            if method == "connection.close" {
                break;
            }
        }
        assert!(held.is_empty());
        trace
    });
    (Client::connect(read, write).await.unwrap(), task)
}

#[tokio::test]
async fn nested_command_and_observation_deadlines_preserve_sibling_and_reuse_only_idle_scopes() {
    for cancel_observation in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let collecting = Arc::new(AtomicBool::new(false));
        let (client, task) = fixture(collecting.clone()).await;
        let model = Arc::new(CommandScenario {
            cancel_observation,
            collecting,
        });
        let mut policy = program_policy();
        policy.policy.programmatic_tools_only = false;
        let engine = Engine::open_with_extensions(
            &dir.path().join("data"),
            model,
            Limits::default(),
            Some(RuntimeConfig {
                client: client.clone(),
                workspace: workspace.clone(),
                writable: true,
                command_scope: None,
                command_scratch: None,
            }),
            policy,
        )
        .unwrap();
        let thread = engine
            .create(workspace.to_string_lossy().into())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("run commands")])
            .await
            .unwrap();
        let done = bounded(engine.wait(&thread.id)).await.unwrap();
        let facts = items(&done);
        assert_eq!(done.turns[0].status, TurnStatus::Completed);
        assert_eq!(facts.len(), 6, "{facts:?}");
        assert_eq!(facts[0].1, ToolOutcome::Failed);
        assert_eq!(
            facts[0].2["programError"]["error"]["code"],
            "RESOURCE_EXHAUSTED"
        );
        assert!(facts[1..4].iter().all(|c| c.1 == ToolOutcome::Succeeded));
        assert_eq!(facts[3].2["commandStatus"], "running");
        if cancel_observation {
            assert_eq!(
                (facts[4].0, &facts[4].1),
                ("read_process", &ToolOutcome::Cancelled)
            );
        } else {
            assert_eq!(facts[4].2["commandStatus"], "terminated");
            assert_eq!(facts[4].1, ToolOutcome::Failed);
        }
        assert_eq!(
            (facts[5].0, &facts[5].1),
            ("read_process", &ToolOutcome::Succeeded)
        );
        assert_eq!(facts[5].2["exitCode"], 0);
        assert_eq!(facts[3].2["processId"], facts[5].2["processId"]);
        engine.shutdown().await;
        client.shutdown().await.unwrap();
        let trace = bounded(task).await.unwrap();
        assert!(
            trace.blocked_polls > 0,
            "deadline did not hit the selected process"
        );
        let launched: Vec<_> = trace
            .launches
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(launched[..3], ["quick", "quick", "background"]);
        let shared = &trace.launches[0].1;
        assert!(
            trace.launches[1..3]
                .iter()
                .all(|(_, scope)| scope == shared)
        );
        if cancel_observation {
            assert_eq!(launched.len(), 3);
            assert!(trace.early_revokes.is_empty());
        } else {
            assert_eq!(launched[3..], ["blocked"]);
            let private = &trace.launches[3].1;
            assert_ne!(private, shared);
            assert_eq!(
                trace.early_revokes.as_slice(),
                std::slice::from_ref(private)
            );
        }
    }
}
