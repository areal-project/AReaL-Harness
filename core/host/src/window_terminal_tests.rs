use super::*;
use crate::server::{window_terminals::Key, worktree_catalog};

#[derive(Default)]
struct Core {
    processes: RefCell<BTreeMap<String, bool>>,
    receipts: RefCell<BTreeMap<String, Value>>,
    starting: Notify,
    resume: Notify,
    cleaned: Notify,
}
impl Core {
    async fn serve(&self, stream: TcpStream, workspace: PathBuf) {
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut owned = vec![];
        while let Some(Ok(Message::Text(raw))) = socket.next().await {
            let q: Value = serde_json::from_str(&raw).unwrap();
            if q.get("id").is_none() {
                continue;
            }
            let result = match q["method"].as_str().unwrap() {
                "initialize" => json!({}),
                "areal/capabilities" => {
                    json!({"apiVersion":"areal.core.v1","methods":["areal/process/start","areal/process/list","areal/process/get","areal/request/read"],"features":{"connectionProcesses":true,"threadCreationJournal":{"binding":{"identity":"terminal-store","journalEpoch":"epoch","coreInstanceId":"terminal-core"}}},"methodSemantics":{"areal/process/start":{"effect":"mutation","receipt":"thread"}}})
                }
                "thread/read" => {
                    json!({"thread":{"id":"t","sessionId":"t","cwd":workspace,"conversation":{"kind":"ordinary","policy":{"kind":"ordinaryV1"}},"desktop":{"archived":false}}})
                }
                "areal/task/list" => json!({"data":[],"nextCursor":null}),
                "areal/process/start" => {
                    assert_eq!(q["params"]["lifetime"], "connection");
                    let id = q["params"]["requestId"].as_str().unwrap().to_owned();
                    self.processes.borrow_mut().insert(id.clone(), false);
                    owned.push(id.clone());
                    if q["params"]["cols"] == 99 {
                        self.starting.notify_one();
                        self.resume.notified().await;
                    }
                    let result = json!({"id":id,"runtimeEpoch":"runtime","processId":"handle"});
                    let params: areal_protocol::desktop::ProcessStart =
                        serde_json::from_value(q["params"].clone()).unwrap();
                    self.receipts.borrow_mut().insert(id.clone(),json!({"requestId":id,"method":"areal/process/start","threadId":"t","identity":"terminal-store","digest":storage::digest(&serde_json::to_vec(&params).unwrap()),"status":"completed","operation":{"requestId":id,"method":"areal/process/start","target":{"kind":"thread","threadId":"t"}},"result":result}));
                    result
                }
                "areal/process/list" => {
                    json!({"data":self.processes.borrow().iter().map(|(id,clean)|json!({"id":id,"processId":"handle","argv":["/bin/sh"],"inputs":[],"cleanupConfirmed":clean})).collect::<Vec<_>>()})
                }
                "areal/process/get" => json!({"id":q["params"]["id"]}),
                "areal/request/read" => {
                    json!({"data":self.receipts.borrow().get(q["params"]["requestId"].as_str().unwrap()).into_iter().cloned().collect::<Vec<_>>()})
                }
                other => panic!("unexpected RPC {other}"),
            };
            if socket
                .send(Message::Text(
                    json!({"jsonrpc":"2.0","id":q["id"],"result":result})
                        .to_string()
                        .into(),
                ))
                .await
                .is_err()
            {
                break;
            }
        }
        for id in owned {
            self.processes.borrow_mut().insert(id, true);
            self.cleaned.notify_one();
        }
    }
}

async fn window(f: &Fixture, profile: &Path, client: &str, epoch: u64) -> ClientSocket {
    let ticket = f
        .host
        .loopback
        .ticket(LocalWebTicketParams {
            origin: ELECTRON_ORIGIN.into(),
            expected_generation: f.host.identity.generation.clone(),
            profile: Some(profile.display().to_string()),
            client_instance_id: Some(client.into()),
            window_epoch: Some(epoch),
        })
        .unwrap();
    let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
    let mut greeting = hello(&ticket);
    greeting["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1"]);
    write(&mut socket, greeting).await;
    assert!(read(&mut socket).await["result"].is_object());
    socket
}
fn start(alias: &str, id: &str, cols: u32) -> Value {
    json!({"version":1,"method":"manage.command","id":id,"commandId":uuid::Uuid::new_v4(),"params":{"guiOwned":true,"operation":"processStart","threadId":"t","projectId":alias,"requestId":id,"tty":true,"argv":["/bin/sh"],"cols":cols,"rows":24,"lifetime":"thread"}})
}
#[tokio::test(flavor = "current_thread")]
async fn ticket_window_reconnect_grace_expiry_and_concurrent_start_settlement() {
    tokio::task::LocalSet::new()
        .run_until(check_windows())
        .await;
}
async fn check_windows() {
    let mut f = Fixture::start().await;
    let (workspace, profile, source, alias) = gui_project(&f).await;
    let host = f.host.clone();
    let registration = worktree_catalog::project(&host, &source, &alias).unwrap();
    let id = &registration.project_id;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service = areal_protocol::service::Service {
        identity: areal_protocol::service::Identity {
            protocol_version: 1,
            service_id: "terminal-core".into(),
            generation: "generation".into(),
            workspace: workspace.clone(),
            data_dir: registration.data_dir.clone(),
            config_fingerprint: "fixture".into(),
        },
        owner: Some(host.owner()),
        endpoint: format!("ws://{}/", listener.local_addr().unwrap()),
        web_url: String::new(),
        auth_file: host.home.join("core-auth.json"),
        log_file: host.home.join("core.log"),
        host_pid: 1,
        core_pid: 2,
        state: areal_protocol::service::State::Ready,
    };
    storage::write(
        &service.auth_file,
        &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]}),
    )
    .unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut(id).unwrap();
        slot.state = "ready".into();
        slot.service = Some(service.clone());
    }
    let core = Rc::new(Core::default());
    let server = core.clone();
    f.tasks.spawn_local(async move {
        let mut tasks = JoinSet::new();
        while let Ok((stream, _)) = listener.accept().await {
            let core = server.clone();
            let workspace = workspace.clone();
            tasks.spawn_local(async move { core.serve(stream, workspace).await });
        }
    });
    let close = host
        .schedules
        .connections
        .connect_test_core(host.clone(), id, service)
        .await
        .unwrap();
    let client = uuid::Uuid::new_v4().to_string();
    let registry = &host.gateway.workbench.windows;
    let key = |epoch| Key::new(&client, epoch).unwrap();
    let mut first = window(&f, &profile, &client, 1).await;
    let original = uuid::Uuid::new_v4().to_string();
    let mut forged = start(&alias, &original, 80);
    forged["params"]["windowEpoch"] = json!(2);
    write(&mut first, forged).await;
    assert!(read(&mut first).await["error"].is_object());
    write(&mut first, start(&alias, &original, 80)).await;
    let reply = read(&mut first).await;
    assert_eq!(reply["result"]["receipt"]["id"], original, "{reply}");
    registry.reconnect_grace_ms.set(Some(150));
    drop(first);
    let mut resumed = window(&f, &profile, &client, 1).await;
    let mut next = window(&f, &profile, &client, 2).await;
    let second = uuid::Uuid::new_v4().to_string();
    write(&mut next, start(&alias, &second, 80)).await;
    let reply = read(&mut next).await;
    assert_eq!(reply["result"]["receipt"]["id"], second, "{reply}");
    tokio::time::sleep(Duration::from_millis(170)).await;
    assert!(!core.processes.borrow()[&original]);
    let lookup = json!({"version":1,"method":"manage.read","id":"recover","params":{"operation":"processSubmission","guiOwned":true,"projectId":alias,"threadId":"t","requestId":original}});
    write(&mut next, lookup.clone()).await;
    assert!(read(&mut next).await["error"].is_object());
    write(&mut resumed, lookup).await;
    let reply = read(&mut resumed).await;
    assert_eq!(reply["result"]["result"]["id"], original, "{reply}");
    registry.reconnect_grace_ms.set(Some(5));
    drop(resumed);
    tokio::time::timeout(Duration::from_secs(2), core.cleaned.notified())
        .await
        .unwrap();
    assert!(core.processes.borrow()[&original]);
    assert!(registry.settle(&host, key(1)).await.unwrap()["cleanupConfirmed"] == true);
    assert!(!core.processes.borrow()[&second]);
    let third = uuid::Uuid::new_v4().to_string();
    write(&mut next, start(&alias, &third, 99)).await;
    tokio::time::timeout(Duration::from_secs(2), core.starting.notified())
        .await
        .unwrap();
    let start = Instant::now();
    let settle = registry.settle(&host, key(2));
    tokio::pin!(settle);
    tokio::select! {biased;_=&mut settle=>panic!("start barrier bypassed"),_=tokio::task::yield_now()=>{}}
    core.resume.notify_one();
    let receipt = settle.await.unwrap();
    assert_eq!(receipt["cleanupConfirmed"], true, "{receipt}");
    assert_eq!(receipt["terminals"], 2);
    assert!(start.elapsed() < Duration::from_secs(1));
    assert!(core.processes.borrow().values().all(|v| *v));
    assert_eq!(registry.settle(&host, key(2)).await.unwrap(), receipt);
    close();
}
