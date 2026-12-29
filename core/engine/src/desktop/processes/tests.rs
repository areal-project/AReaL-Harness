use super::*;
use areal_runtime_client::Client;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct NoModel;
#[async_trait::async_trait]
impl Model for NoModel {
    fn name(&self) -> &str {
        "resource-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

struct Fixture {
    engine: Arc<Engine>,
    client: Arc<Client>,
    calls: Arc<std::sync::Mutex<Vec<Value>>>,
    task: tokio::task::JoinHandle<()>,
    _directory: tempfile::TempDir,
    root: rt::ScopeInfo,
    command: rt::ScopeInfo,
}

impl Fixture {
    async fn new(uncertain_start: bool) -> Self {
        Self::with_start_barrier(uncertain_start, None).await
    }
    async fn with_start_barrier(
        uncertain_start: bool,
        start_barrier: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    ) -> Self {
        Self::with_rpc_barrier(
            uncertain_start,
            start_barrier.map(|(entered, release)| ("process.start", entered, release)),
        )
        .await
    }
    async fn with_rpc_barrier(
        uncertain_start: bool,
        rpc_barrier: Option<(
            &'static str,
            Arc<tokio::sync::Notify>,
            Arc<tokio::sync::Notify>,
        )>,
    ) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let epoch = uuid::Uuid::new_v4().to_string();
        let root: rt::ScopeInfo = serde_json::from_value(json!({
            "scopeId":format!("{epoch}:scope:{}",uuid::Uuid::new_v4()),
            "parentScopeId":null,"state":"active","owner":{"taskId":"fixture"},
            "readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"deny",
            "limits":{"wallTimeMs":180000,"outputBytes":8388608,"maxProcesses":4},
            "activeProcesses":0,"outputBytes":0,"cleanupError":null
        }))
        .unwrap();
        let mut command = root.clone();
        command.parent_scope_id = Some(root.scope_id.clone());
        command.scope_id = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
        command.limits.wall_time_ms = 60000;
        let (pipe, peer) = tokio::io::duplex(128 * 1024);
        let (read, write) = tokio::io::split(pipe);
        let (peer_read, mut peer_write) = tokio::io::split(peer);
        let calls = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let observed = calls.clone();
        let scopes = [root.clone(), command.clone()];
        let task = tokio::spawn(async move {
            let mut scopes: BTreeMap<_, _> = scopes
                .into_iter()
                .map(|scope| (scope.scope_id.clone(), scope))
                .collect();
            let root = scopes
                .values()
                .find(|scope| scope.parent_scope_id.is_none())
                .unwrap()
                .scope_id
                .clone();
            let mut live = None;
            let mut lines = BufReader::new(peer_read).lines();
            while let Some(line) = lines.next_line().await.unwrap() {
                let request: Value = serde_json::from_str(&line).unwrap();
                observed.lock().unwrap().push(request.clone());
                let params = &request["params"];
                let method = request["method"].as_str().unwrap();
                if let Some((target, entered, release)) = &rpc_barrier
                    && method == *target
                {
                    entered.notify_one();
                    release.notified().await;
                }
                let result = match method {
                    "connection.open" => {
                        json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":epoch,
                        "connectionId":"fixture","rootScopeId":root,"capabilities":{"methods":["fs.execute","scope.check","process.start"],"filesystem":{"writeSerialization":"filePaths"}}})
                    }
                    "scope.check" => json!({"available":true}),
                    "scope.get" | "scope.revoke" | "scope.waitClosed" => {
                        let mut scope = scopes[params["scopeId"].as_str().unwrap()].clone();
                        if method == "scope.waitClosed" {
                            scope.state = rt::ScopeState::Closed;
                        }
                        json!(scope)
                    }
                    "scope.create" => {
                        let mut scope = scopes[params["parentScopeId"].as_str().unwrap()].clone();
                        scope.parent_scope_id = Some(scope.scope_id.clone());
                        scope.scope_id = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
                        scope.owner = serde_json::from_value(params["owner"].clone()).unwrap();
                        scopes.insert(scope.scope_id.clone(), scope.clone());
                        json!(scope)
                    }
                    "process.start" => {
                        if uncertain_start {
                            peer_write.write_all(format!("{}\n",json!({"id":request["id"],"error":{"code":"UNAVAILABLE","message":"start response lost"}})).as_bytes()).await.unwrap();
                            continue;
                        }
                        assert!(
                            params["limits"]["wallTimeMs"]
                                .as_u64()
                                .is_none_or(|timeout| timeout
                                    <= scopes[params["scopeId"].as_str().unwrap()]
                                        .limits
                                        .wall_time_ms)
                        );
                        let id = format!("{epoch}:process:{}", uuid::Uuid::new_v4());
                        if params["argv"][0] == "held-service" {
                            live = Some(json!(id));
                        }
                        json!({"processId":id,"scopeId":params["scopeId"]})
                    }
                    "process.wait" if live.as_ref() == Some(&params["processId"]) => continue,
                    "process.get" if live.as_ref() == Some(&params["processId"]) => {
                        json!({"processId":params["processId"],"scopeId":"fixture","state":"running","sandboxDenied":false})
                    }
                    "process.get" | "process.wait" => {
                        json!({"processId":params["processId"],"scopeId":"fixture","state":"exited","exitCode":1,"signal":null,"sandboxDenied":false,"cleanupError":null})
                    }
                    "output.read" => {
                        use base64::{Engine as _, engine::general_purpose::STANDARD};
                        let output = if params["after"].is_null() {
                            ["xcrun: er", "ror: developer directory unavailable"]
                        } else {
                            ["service ", "stopped"]
                        };
                        let chunks: Vec<_> = output.into_iter().map(|text| json!({"cursor":"1","stream":"stderr","dataBase64":STANDARD.encode(text)})).collect();
                        json!({"chunks":chunks,"nextCursor":"2","gap":false,"truncated":false,"closed":true})
                    }
                    "fs.execute" => {
                        peer_write.write_all(format!("{}\n",json!({"id":request["id"],"error":{"code":"PERMISSION_DENIED","message":"fixture denied write after admission"}})).as_bytes()).await.unwrap();
                        continue;
                    }
                    "connection.close" => json!({"closed":true}),
                    _ => panic!("unexpected method {method}"),
                };
                peer_write
                    .write_all(
                        format!("{}\n", json!({"id":request["id"],"result":result})).as_bytes(),
                    )
                    .await
                    .unwrap();
                if method == "connection.close" {
                    break;
                }
            }
        });
        let client = Client::connect(read, write).await.unwrap();
        let workspace = directory.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let engine = Engine::open_with_runtime(
            &directory.path().join("data"),
            Arc::new(NoModel),
            Limits::default(),
            crate::tools::RuntimeConfig {
                client: client.clone(),
                workspace,
                writable: true,
                command_scope: Some(command.clone()),
                command_scratch: None,
            },
        )
        .unwrap();
        let deployment = directory.path().join("deployment.json");
        std::fs::write(
            &deployment,
            serde_json::to_vec(
                &json!({"profiles":[{"id":"services","revision":"v1","displayName":"Services",
            "instructions":"","allowThreadProcesses":true,"allowConnectionProcesses":true}]}),
            )
            .unwrap(),
        )
        .unwrap();
        engine.install_deployment(&deployment).unwrap();
        Self {
            engine,
            client,
            calls,
            task,
            _directory: directory,
            root,
            command,
        }
    }
    async fn thread(&self) -> Thread {
        let thread = self
            .engine
            .create(
                self._directory
                    .path()
                    .join("workspace")
                    .to_string_lossy()
                    .into_owned(),
            )
            .await
            .unwrap();
        self.engine
            .configure_thread(
                serde_json::from_value(json!({"threadId":thread.id,"expectedRevision":1,
            "agentProfile":{"id":"services","revision":"v1"}}))
                .unwrap(),
            )
            .await
            .unwrap();
        self.engine.read(&thread.id, false).await.unwrap()
    }
    async fn close(self) {
        self.engine.shutdown().await;
        self.client.shutdown().await.unwrap();
        self.task.await.unwrap();
    }
}

fn request(thread: &Thread, timeout: u64) -> ProcessStart {
    serde_json::from_value(
        json!({"requestId":"service-start","threadId":thread.id,"lifetime":"thread",
        "argv":["fixture-service"],"timeoutMs":timeout}),
    )
    .unwrap()
}

#[tokio::test]
async fn deferred_writer_leaves_resource_gate_free_and_hands_off_to_a_managed_start() {
    let fixture = Fixture::new(false).await;
    let engine = fixture.engine.clone();
    let parent = fixture.thread().await;
    let parent_turn = engine
        .start(&parent.id, vec![Input::text("hold parent")])
        .await
        .unwrap();
    let (child, turn) = engine.spawn_delegated_child(serde_json::from_value(json!({
        "parentThreadId":parent.id,"input":[{"type":"text","text":"hold child"}],"workspaceMode":"sharedWrite"
    })).unwrap(),parent_turn.id.clone(),true,None).await.unwrap();
    let cell = engine.cell(&child.id).await.unwrap();
    let limit = std::time::Duration::from_secs(7);
    tokio::time::timeout(limit, async {
        while cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .unwrap()
            .workspace_version
            .is_none()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("child must start with a versioned, non-exclusive view");
    engine.ensure_turn_scope(&cell, None).await.unwrap();
    let first_reader = engine.workspace_gate.clone().read_owned().await;
    let cancel = cell
        .state
        .lock()
        .await
        .active
        .as_ref()
        .unwrap()
        .cancel
        .clone();
    let operation = {
        let engine = engine.clone();
        let target = cell.clone();
        tokio::spawn(async move {
            engine
                .tool(
                    &target,
                    &cancel,
                    model::ToolCall {
                        id: "first-write".into(),
                        name: "fs_create".into(),
                        arguments: json!({"path":"file","text":"new"}).to_string(),
                    },
                    usize::MAX,
                )
                .await
        })
    };
    // 公平读写锁拒绝新的读者，证明首写已排入工作区队列；这时旧实现还占着资源门。
    tokio::time::timeout(limit, async {
        while engine.workspace_gate.try_read().is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("child write did not wait for workspace ownership");
    assert!(
        cell.resource_gate.try_lock().is_ok(),
        "child writer held the resource gate while waiting for existing workspace readers"
    );
    let managed = {
        let engine = engine.clone();
        let mut req = request(&child, 1000);
        req.lifetime = "turn".into();
        tokio::spawn(async move { engine.process_start("new-start".into(), req).await })
    };
    // 前一个读者释放后，首写先取得 W；它真正让出后，后到的受管进程才可进入。
    drop(first_reader);
    tokio::time::timeout(limit, operation)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|v| v["method"] == "fs.execute")
    );
    engine.yield_settled_workspace_lease(&cell).await;
    let accepted = tokio::time::timeout(limit, managed)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let record = desktop(&engine.read(&child.id, false).await.unwrap())
        .processes
        .pop()
        .unwrap();
    assert_eq!(accepted["id"], record.id);
    assert_eq!(record.turn_id.as_deref(), Some(turn.id.as_str()));
    assert_eq!(record.state, "running");
    engine.interrupt(&child.id, &turn.id).await.unwrap();
    let finished = tokio::time::timeout(limit, engine.wait(&child.id))
        .await
        .unwrap()
        .unwrap();
    assert!(desktop(&finished).processes[0].cleanup_confirmed);
    assert!(
        !fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|rpc| rpc["method"] == "process.wait"
                && rpc["params"]["processId"] == json!(record.process_id))
    );
    engine.interrupt(&parent.id, &parent_turn.id).await.unwrap();
    fixture.close().await;
}

#[tokio::test]
async fn thread_service_uses_desktop_budget_without_relaxing_command_or_task_ancestry() {
    let fixture = Fixture::new(false).await;
    let thread = fixture.thread().await;
    let cell = fixture.engine.cell(&thread.id).await.unwrap();
    assert_eq!(
        fixture
            .engine
            .runtime_process_parent(&cell, false)
            .await
            .unwrap()
            .scope_id,
        fixture.command.scope_id
    );
    assert_eq!(
        fixture
            .engine
            .runtime_process_parent(&cell, true)
            .await
            .unwrap()
            .scope_id,
        fixture.root.scope_id
    );
    let owner = fixture.thread().await;
    cell.state.lock().await.thread.parent_thread_id = Some(owner.id);
    assert_eq!(
        fixture
            .engine
            .runtime_process_parent(&cell, true)
            .await
            .unwrap()
            .scope_id,
        fixture.command.scope_id
    );
    let denied = fixture
        .engine
        .process_start("fixture".into(), request(&thread, 120000))
        .await
        .unwrap_err();
    assert!(denied.to_string().contains("exceeds thread process parent"));
    cell.state.lock().await.thread.parent_thread_id = None;
    let started = fixture
        .engine
        .process_start("fixture".into(), request(&thread, 120000))
        .await
        .unwrap();
    let duplicate = fixture
        .engine
        .process_start("fixture".into(), request(&thread, 120000))
        .await
        .unwrap();
    assert_eq!(started, duplicate);
    assert_eq!(
        fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call["method"] == "process.start")
            .count(),
        1
    );
    fixture
        .engine
        .process_start(
            "fixture".into(),
            ProcessStart {
                request_id: "inherited-budget".into(),
                timeout_ms: None,
                ..request(&thread, 120000)
            },
        )
        .await
        .unwrap();
    fixture.close().await;
}

#[tokio::test]
async fn oversize_service_is_rejected_before_receipt_and_uncertain_start_is_not_replayed() {
    for uncertain in [false, true] {
        let fixture = Fixture::new(uncertain).await;
        let thread = fixture.thread().await;
        let too_long = fixture
            .engine
            .process_start("fixture".into(), request(&thread, 180001))
            .await
            .unwrap_err();
        assert!(
            too_long
                .to_string()
                .contains("exceeds thread process parent")
        );
        let data = desktop(&fixture.engine.read(&thread.id, false).await.unwrap());
        assert!(data.processes.is_empty() && data.receipts.is_empty());
        let started = fixture
            .engine
            .process_start("fixture".into(), request(&thread, 120000))
            .await;
        assert_eq!(started.is_err(), uncertain);
        let duplicate = fixture
            .engine
            .process_start("fixture".into(), request(&thread, 120000))
            .await
            .unwrap();
        assert!(duplicate["id"].is_string());
        assert_eq!(
            fixture
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|call| call["method"] == "process.start")
                .count(),
            1
        );
        fixture.close().await;
    }
}

#[test]
fn command_scope_with_additional_restrictions_cannot_be_bypassed() {
    let root: rt::ScopeInfo=serde_json::from_value(json!({"scopeId":"root","parentScopeId":null,"state":"active",
        "owner":{"taskId":"fixture"},"readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"inherit",
        "limits":{"wallTimeMs":180000,"outputBytes":8000,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null})).unwrap();
    let mut command = root.clone();
    command.parent_scope_id = Some(root.scope_id.clone());
    command.limits.wall_time_ms = 60000;
    assert!(command_budget_only(&command, &root));
    let mut narrowed = command.clone();
    narrowed.write_roots.clear();
    assert!(!command_budget_only(&narrowed, &root));
    narrowed = command.clone();
    narrowed.read_roots.clear();
    assert!(!command_budget_only(&narrowed, &root));
    narrowed = command.clone();
    narrowed.network = rt::NetworkRequest::Deny;
    assert!(!command_budget_only(&narrowed, &root));
    narrowed = command.clone();
    narrowed.limits.output_bytes = 1;
    assert!(!command_budget_only(&narrowed, &root));
    narrowed = command.clone();
    narrowed.limits.max_processes = 1;
    assert!(!command_budget_only(&narrowed, &root));
    narrowed = command.clone();
    narrowed.parent_scope_id = Some("another-task".into());
    assert!(!command_budget_only(&narrowed, &root));
}

#[tokio::test]
async fn connection_process_requires_context_profile_and_original_budget() {
    let fixture = Fixture::new(false).await;
    let thread = fixture.thread().await;
    let mut request = request(&thread, 60000);
    request.lifetime = "connection".into();
    assert!(
        fixture
            .engine
            .process_start("fixture".into(), request.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("authenticated connection")
    );
    let connection = ProcessConnection::new(CancellationToken::new());
    let cell = fixture.engine.cell(&thread.id).await.unwrap();
    cell.state
        .lock()
        .await
        .thread
        .desktop
        .as_mut()
        .unwrap()
        .configuration
        .profile
        .as_mut()
        .unwrap()
        .allow_connection_processes = false;
    let denied = fixture
        .engine
        .process_start_on_connection("fixture".into(), request.clone(), connection.clone())
        .await
        .unwrap_err();
    assert!(matches!(denied, Error::Rejected(_)), "{denied}");
    assert!(
        denied
            .to_string()
            .contains("profile does not authorize connection")
    );
    cell.state
        .lock()
        .await
        .thread
        .desktop
        .as_mut()
        .unwrap()
        .configuration
        .profile
        .as_mut()
        .unwrap()
        .allow_connection_processes = true;
    request.timeout_ms = Some(60001);
    assert!(
        fixture
            .engine
            .process_start_on_connection("fixture".into(), request.clone(), connection.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("exceeds connection process parent")
    );
    assert!(
        desktop(&fixture.engine.read(&thread.id, false).await.unwrap())
            .processes
            .is_empty()
    );
    request.timeout_ms = Some(60000);
    let started = fixture
        .engine
        .process_start_on_connection("fixture".into(), request.clone(), connection.clone())
        .await
        .unwrap();
    fixture
        .engine
        .close_connection_processes(connection)
        .await
        .unwrap();
    let successor = ProcessConnection::new(CancellationToken::new());
    let original = fixture
        .engine
        .process_start_on_connection("fixture".into(), request, successor.clone())
        .await
        .unwrap();
    assert_eq!(original, started);
    let record = desktop(&fixture.engine.read(&thread.id, false).await.unwrap())
        .processes
        .pop()
        .unwrap();
    assert_eq!(record.state, "closed");
    assert!(record.cleanup_confirmed);
    assert_ne!(record.connection_id.as_deref(), Some(successor.id.as_str()));
    assert_eq!(
        fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call["method"] == "process.start")
            .count(),
        1
    );
    fixture.close().await;
}

#[tokio::test]
async fn disconnected_connection_cannot_admit_queued_process() {
    let fixture = Fixture::new(false).await;
    let thread = fixture.thread().await;
    let workspace = fixture.engine.workspace_gate.clone().write_owned().await;
    let token = CancellationToken::new();
    let connection = ProcessConnection::new(token.clone());
    let engine = fixture.engine.clone();
    let mut request = request(&thread, 60000);
    request.lifetime = "connection".into();
    let lease = connection.clone();
    let start = tokio::spawn(async move {
        engine
            .process_start_on_connection("fixture".into(), request, lease)
            .await
    });
    fixture
        .engine
        .close_connection_processes(connection)
        .await
        .unwrap();
    drop(workspace);
    assert!(matches!(start.await.unwrap(), Err(Error::Closed)));
    assert!(
        desktop(&fixture.engine.read(&thread.id, false).await.unwrap())
            .processes
            .is_empty()
    );
    assert!(
        !fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call["method"] == "process.start")
    );
    fixture.close().await;
}

#[tokio::test]
async fn disconnect_waits_for_accepted_start_and_preserves_thread_process() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let fixture =
        Fixture::with_start_barrier(false, Some((entered.clone(), release.clone()))).await;
    let thread = fixture.thread().await;
    let token = CancellationToken::new();
    let connection = ProcessConnection::new(token.clone());
    let engine = fixture.engine.clone();
    let mut connected = request(&thread, 60000);
    connected.lifetime = "connection".into();
    let lease = connection.clone();
    let start = tokio::spawn(async move {
        engine
            .process_start_on_connection("fixture".into(), connected, lease)
            .await
    });
    entered.notified().await;
    start.abort();
    assert!(start.await.unwrap_err().is_cancelled());
    token.cancel();
    let engine = fixture.engine.clone();
    let cleanup = tokio::spawn(async move { engine.close_connection_processes(connection).await });
    release.notify_one();
    tokio::time::timeout(std::time::Duration::from_secs(5), cleanup)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let records = desktop(&fixture.engine.read(&thread.id, false).await.unwrap()).processes;
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].state, "closed");
    assert!(records[0].cleanup_confirmed);
    let engine = fixture.engine.clone();
    let mut ordinary = request(&thread, 60000);
    ordinary.request_id = "ordinary-thread-process".into();
    let start = tokio::spawn(async move { engine.process_start("fixture".into(), ordinary).await });
    entered.notified().await;
    release.notify_one();
    let ordinary = start.await.unwrap().unwrap();
    fixture
        .engine
        .close_connection_processes(ProcessConnection::new(CancellationToken::new()))
        .await
        .unwrap();
    let records = desktop(&fixture.engine.read(&thread.id, false).await.unwrap()).processes;
    let record = records
        .iter()
        .find(|record| Some(record.id.as_str()) == ordinary["id"].as_str())
        .unwrap();
    assert_eq!(record.lifetime, "thread");
    assert!(!record.cleanup_confirmed);
    fixture.close().await;
}

#[test]
fn old_managed_process_and_profile_keep_default_connection_permissions() {
    let mut profile: Value = serde_json::to_value(AgentProfile {
        allow_plugin_skills: false,
        id: "old".into(),
        revision: "v1".into(),
        display_name: "Old".into(),
        instructions: String::new(),
        skills: vec![],
        tool_allowlist: None,
        model: None,
        required_modalities: vec![],
        read_only: false,
        approval_tools: vec![],
        allow_thread_processes: true,
        allow_connection_processes: false,
        workflow: None,
    })
    .unwrap();
    assert!(profile.get("allowConnectionProcesses").is_none());
    let decoded: AgentProfile = serde_json::from_value(profile.take()).unwrap();
    assert!(!decoded.allow_connection_processes);
    let old:ManagedProcess=serde_json::from_value(json!({"id":"old","runtimeEpoch":"epoch","scopeOperationId":"scope-op","scopeId":null,"operationId":"start-op","processId":null,"lifetime":"thread","turnId":null,"owner":"fixture","argv":["old"],"state":"unknown","cleanupConfirmed":false,"error":null,"inputs":[]})).unwrap();
    assert_eq!(old.connection_id, None);
    assert!(
        serde_json::to_value(old)
            .unwrap()
            .get("connectionId")
            .is_none()
    );
    assert!(serde_json::from_value::<ProcessStart>(json!({"threadId":"thread","requestId":"request","lifetime":"connection","connectionId":"client-chosen","argv":["shell"]})).is_err());
}

#[tokio::test]
async fn disconnect_during_parent_resolution_rejects_before_persistent_admission() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let fixture =
        Fixture::with_rpc_barrier(false, Some(("scope.get", entered.clone(), release.clone())))
            .await;
    let thread = fixture.thread().await;
    let token = CancellationToken::new();
    let connection = ProcessConnection::new(token.clone());
    let engine = fixture.engine.clone();
    let mut request = request(&thread, 60000);
    request.lifetime = "connection".into();
    let lease = connection.clone();
    let start = tokio::spawn(async move {
        engine
            .process_start_on_connection("fixture".into(), request, lease)
            .await
    });
    entered.notified().await;
    token.cancel();
    let engine = fixture.engine.clone();
    let cleanup = tokio::spawn(async move { engine.close_connection_processes(connection).await });
    release.notify_one();
    assert!(matches!(start.await.unwrap(), Err(Error::Closed)));
    cleanup.await.unwrap().unwrap();
    let data = desktop(&fixture.engine.read(&thread.id, false).await.unwrap());
    assert!(data.processes.is_empty() && data.receipts.is_empty());
    assert!(
        !fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call["method"] == "scope.create" || call["method"] == "process.start")
    );
    fixture.close().await;
}

#[tokio::test]
async fn development_service_inspect_guides_only_observed_shim_failures() {
    let fixture = Fixture::new(false).await;
    let thread = fixture.thread().await;
    let cell = fixture.engine.cell(&thread.id).await.unwrap();
    let cancel = CancellationToken::new();
    let process = fixture
        .engine
        .core_tool(
            &cell,
            "turn",
            "start",
            "development_service_start",
            &json!({"argv":["python3","serve.py"]}),
            &cancel,
        )
        .await
        .unwrap();
    let mut args = json!({"id":process["process"]["id"]});
    for diagnostic in [true, false] {
        let result = fixture
            .engine
            .core_tool(
                &cell,
                "turn",
                "inspect",
                "development_service_inspect",
                &args,
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(result["output"]["closed"], true);
        assert_eq!(result["runtime"]["sandboxDenied"], false);
        assert_eq!(
            result["guidance"]
                .as_str()
                .is_some_and(|g| g.contains("python3") && g.contains("PATH")),
            diagnostic
        );
        args["after"] = result["output"]["nextCursor"].clone();
    }
    fixture.close().await;
}

#[tokio::test]
async fn connection_process_access_is_fenced_even_before_start_reply() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let fixture =
        Fixture::with_start_barrier(false, Some((entered.clone(), release.clone()))).await;
    let thread = fixture.thread().await;
    let owner = ProcessConnection::new(CancellationToken::new());
    let other = ProcessConnection::new(CancellationToken::new());
    let mut input = request(&thread, 60000);
    input.lifetime = "connection".into();
    let engine = fixture.engine.clone();
    let lease = owner.clone();
    let start = tokio::spawn(async move {
        engine
            .process_start_on_connection("fixture".into(), input, lease)
            .await
    });
    entered.notified().await;
    let engine = &fixture.engine;
    let id = engine.processes(&thread.id).await.unwrap()["data"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let denied =
        |result: Result<Value>| assert!(result.unwrap_err().to_string().contains("FORBIDDEN"));
    denied(engine.process_get(Some(&other), &thread.id, &id).await);
    denied(engine.process_get(None, &thread.id, &id).await);
    denied(
        engine
            .process_read(Some(&other), &thread.id, &id, None, 16, 0)
            .await,
    );
    denied(engine.process_wait(&other, &thread.id, &id, 0).await);
    release.notify_one();
    assert_eq!(start.await.unwrap().unwrap()["id"], id);
    assert!(
        engine
            .managed_process(Some(&owner), &thread.id, &id)
            .await
            .is_ok()
    );
    for action in ["write", "resize", "closeStdin", "terminate"] {
        denied(
            engine
                .process_control(
                    ("fixture".into(), other.clone()),
                    thread.id.clone(),
                    id.clone(),
                    uuid::Uuid::new_v4().to_string(),
                    action.into(),
                    json!({"cols":80,"rows":24,"dataBase64":"YQ=="}),
                )
                .await,
        );
    }
    engine.close_connection_processes(owner).await.unwrap();
    fixture.close().await;
}

#[tokio::test]
async fn swarm_live_process_summary_is_thread_scoped_and_exit_invalidates() {
    let fixture = Fixture::new(false).await;
    let engine = &fixture.engine;
    let a = fixture.thread().await;
    let b = fixture.thread().await;
    let mut events = engine.subscribe(&a.id).await.unwrap();
    let owner = ProcessConnection::new(CancellationToken::new());
    let mut short = request(&a, 60000);
    short.lifetime = "connection".into();
    let started = engine
        .process_start_on_connection("owner".into(), short, owner.clone())
        .await
        .unwrap();
    let mut held = request(&b, 60000);
    held.argv = vec!["held-service".into()];
    engine.process_start("owner".into(), held).await.unwrap();
    let id = started["id"].as_str().unwrap();
    assert_eq!(
        engine.process_get(Some(&owner), &a.id, id).await.unwrap()["runtime"]["state"],
        "exited"
    );
    assert_eq!(
        engine.processes(&a.id).await.unwrap()["data"][0]["state"],
        "running"
    );
    for (thread, count) in [(&a, 0), (&b, 1)] {
        let view = engine.inspect(&thread.id).await.unwrap();
        assert_eq!(view["activeManagedProcessCount"], count);
        assert_eq!(view["hasLiveManagedProcesses"], count > 0);
    }
    let notice = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event["method"] == "areal/process/updated" && event["params"]["liveChanged"] == true
            {
                break event;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(notice["params"]["threadId"], a.id);
    assert_eq!(notice["params"]["process"]["id"], id);
    assert!(
        engine
            .process_read(None, &a.id, id, None, 16, 0)
            .await
            .unwrap_err()
            .to_string()
            .contains("FORBIDDEN")
    );
    assert!(
        !fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call["method"] == "output.read")
    );
    fixture.close().await;
}
