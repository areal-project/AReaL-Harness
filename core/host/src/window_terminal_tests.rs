use super::*;
use crate::server::{window_terminals::Key, worktree_catalog};

#[derive(Default)]
struct Core {
    failures: RefCell<BTreeMap<String, Value>>,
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
            let failure = q["params"]["requestId"]
                .as_str()
                .and_then(|id| self.failures.borrow_mut().remove(id));
            if let Some(error) = failure {
                if q["method"] == "areal/process/start" {
                    assert_eq!(q["params"]["lifetime"], "connection");
                } else {
                    assert!(matches!(
                        q["method"].as_str(),
                        Some("areal/thread/fork" | "areal/side/close")
                    ));
                }
                socket
                    .send(Message::Text(
                        json!({"id":q["id"],"error":error}).to_string().into(),
                    ))
                    .await
                    .unwrap();
                continue;
            }
            let result = match q["method"].as_str().unwrap() {
                "initialize" => json!({}),
                "areal/capabilities" => {
                    json!({"apiVersion":"areal.core.v1","methods":["areal/side/close","areal/thread/fork","areal/process/start","areal/process/terminate","areal/process/list","areal/process/get","areal/request/read"],"features":{"connectionProcesses":true,"threadCreationJournal":{"binding":{"identity":"terminal-store","journalEpoch":"epoch","coreInstanceId":"terminal-core"}}},"methodSemantics":{"areal/side/close":{"effect":"mutation","receipt":"thread"},"areal/thread/fork":{"effect":"mutation","receipt":"thread"},"areal/process/terminate":{"effect":"mutation","receipt":"thread"},"areal/process/start":{"effect":"mutation","receipt":"thread"}}})
                }
                "areal/side/close" => {
                    json!({"threadId":q["params"]["threadId"], "requestId":q["params"]["requestId"], "cleanupConfirmed":true})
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
                "areal/process/terminate" => {
                    let id = q["params"]["id"].as_str().unwrap();
                    assert!(owned.iter().any(|process| process == id));
                    self.processes.borrow_mut().insert(id.into(), true);
                    json!({"accepted":true,"operationId":"terminated"})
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
    let project=f.host.slots.borrow().values().find(|slot|matches!(&slot.registration.source,crate::ProjectSource::Gui{profile:p,..} if p==profile)).unwrap().registration.project_id.clone();
    f.host.gateway.workbench.desktop.connect("window-parent");
    let ticket=serde_json::from_value(crate::server::native_desktop::request(&f.host,"window-parent","web.ticket",json!({
        "ownerNonce":"window-parent","expectedGeneration":f.host.identity.generation,
        "origin":ELECTRON_ORIGIN,"clientInstanceId":client,"windowEpoch":epoch,"projectId":project
    }),&mut None).await.unwrap()).unwrap();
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
// 同时覆盖当前租约持有人和试图跨窗口接管的连接。
async fn assert_desktop_process_routes_forbidden(
    socket: &mut ClientSocket,
    alias: &str,
    original: &str,
) {
    for op in [
        "processes",
        "process",
        "processWait",
        "processOutput",
        "processSubmission",
        "processWrite",
        "processResize",
        "processCloseStdin",
        "processTerminate",
        "processStart",
    ] {
        let mut request = json!({"projectId":alias,"threadId":"t","operation":op,"requestId":uuid::Uuid::new_v4()});
        if op == "processStart" {
            request["tty"] = json!(true);
            request["terminal"] = json!(true);
        } else {
            request["id"] = json!(original);
        }
        write(socket,json!({"version":1,"id":"bypass","method":"desktop.command","params":{"command":"manage","request":request}})).await;
        let reply = read(socket).await;
        assert_eq!(reply["error"]["code"], "FORBIDDEN", "{op}: {reply}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_command_forbids_all_process_operations_even_for_current_window() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::start().await;
        let (_, profile, _, alias) = project_inputs(&f).await;
        let mut socket = window(&f, &profile, &uuid::Uuid::new_v4().to_string(), 1).await;
        assert_desktop_process_routes_forbidden(
            &mut socket,
            &alias,
            &uuid::Uuid::new_v4().to_string(),
        )
        .await;
    }))
    .await;
}
#[tokio::test(flavor = "current_thread")]
async fn ticket_window_reconnect_grace_expiry_and_concurrent_start_settlement() {
    Box::pin(tokio::task::LocalSet::new().run_until(check_windows(false))).await;
}
#[tokio::test(flavor = "current_thread")]
async fn native_v2_window_lifecycle_and_project_scope() {
    Box::pin(tokio::task::LocalSet::new().run_until(check_windows(true))).await;
}
struct ConnectedCore {
    fixture: Fixture,
    profile: PathBuf,
    alias: String,
    source: String,
    project: String,
    core: Rc<Core>,
    close: Box<dyn Fn()>,
}

async fn connected_core() -> ConnectedCore {
    let mut f = Fixture::start().await;
    let (workspace, profile, source, alias) = project_inputs(&f).await;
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
        .connect_test_core(host.clone(), id, service.clone())
        .await
        .unwrap();
    ConnectedCore {
        fixture: f,
        profile,
        alias,
        source,
        project: id.clone(),
        core,
        close,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn side_close_preserves_public_errors_without_confirming_conflicts_or_duplicates() {
    use crate::server::workbench_submissions::{CoreRejection, submit_shared};

    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let ConnectedCore { fixture: f, project, alias, core, close, .. } = connected_core().await;
        for (reason, message, public) in [
            ("REQUEST_REJECTED", "THREAD_ARCHIVED", Some("THREAD_ARCHIVED")),
            ("REQUEST_REJECTED", "THREAD_ARCHIVED: private detail", Some("THREAD_ARCHIVED")),
            ("SIDE_POLICY_VIOLATION", "private detail", Some("SIDE_POLICY_VIOLATION")),
            ("REQUEST_CONFLICT", "conflict", None),
            ("duplicate", "请求标识已使用", None),
        ] {
            let id = uuid::Uuid::new_v4().to_string();
            let params = json!({"threadId":"t","requestId":id});
            let request = json!({"method":"desktop.command","params":{"command":"side",
                "request":{"operation":"close","projectId":alias,"threadId":"t","requestId":id}}});
            let submit = || submit_shared(&f.host, &project, "areal/side/close", params.clone(), true);
            if reason == "duplicate" {
                assert_eq!(submit().await.unwrap()["cleanupConfirmed"], true);
            } else {
                core.failures.borrow_mut().insert(id.clone(), json!({"code":-32602,"message":message,
                    "data":{"reason":reason,"outcome":{"kind":"rejected"},"recovery":{"kind":"none"}}}));
            }
            let error = submit().await.unwrap_err();
            assert!(core.failures.borrow().is_empty());
            let value = loopback_error(&request, &error);
            assert_eq!(value["code"], "COMMAND_FAILED", "{value}");
            if let Some(public) = public {
                assert_eq!(value["message"], public, "{value}");
                assert_eq!(error.to_string(), format!("COMMAND_FAILED: {message}"));
                assert_eq!(value["reason"], public);
                assert_eq!(value["submissionUnknown"], false);
                assert_eq!(value["commandId"], id);
            } else {
                assert!(value["message"].as_str().unwrap().contains(message), "{value}");
                assert!(error.downcast_ref::<CoreRejection>().is_none());
                assert!(value.get("submissionUnknown").is_none());
            }
        }
        close();
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_core_rejection_fork_requires_proof() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        for kind in ["rejected", "unconfirmed", "admitted", "noMutation", "foreign"] {
            let ConnectedCore { fixture: f, profile, alias, core, close, .. } = connected_core().await;
            let mut socket = window(&f, &profile, &uuid::Uuid::new_v4().to_string(), 1).await;
            let id = uuid::Uuid::new_v4().to_string();
            let definite = matches!(kind, "rejected" | "noMutation");
            let mut data = json!({"reason":"MODEL_CONTEXT_INCOMPATIBLE","outcome":{"kind":kind},
                "recovery":{"kind":if definite {"none"} else {"queryOriginal"}}});
            if kind == "foreign" {
                data["outcome"]["kind"] = json!("rejected");
                data["recovery"]["kind"] = json!("none");
                data["requestId"] = json!(uuid::Uuid::new_v4());
            }
            core.failures.borrow_mut().insert(id.clone(), json!({"code":-32010,"message":"private details","data":data}));
            let request = json!({"version":1,"id":"fork","method":"desktop.command",
                "params":{"command":"fork","request":{"projectId":alias,"sourceThreadId":"t",
                "requestId":id,"workspaceMode":"sharedCurrent","anchor":{"turnId":"turn","boundary":"after"}}}});
            write(&mut socket,request.clone()).await;
            let reply = read(&mut socket).await;
            assert!(core.failures.borrow().is_empty(),"{reply}");
            let error = &reply["error"];
            if definite {
                assert_eq!(error["code"],"COMMAND_FAILED","{reply}");
                assert_eq!(error["submissionUnknown"],false,"{reply}");
                assert_eq!(error["admissionState"],"rejected");
                assert_eq!(error["commandId"],id);
                assert_eq!(error["reason"],"MODEL_CONTEXT_INCOMPATIBLE");
                assert_eq!(error["message"],error["reason"]);
            } else {
                assert_eq!(error["code"],"SUBMISSION_UNKNOWN","{reply}");
                assert!(error.get("submissionUnknown").is_none());
            }
            let dropped = loopback_error(&request, &wire::error("COMMAND_FAILED", "connection lost"));
            assert!(dropped.get("submissionUnknown").is_none());
            close();
        }
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_core_rejection_terminal_profile_is_definitive() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let ConnectedCore { fixture: f, profile, alias, core, close, .. } = connected_core().await;
        let mut socket = window(&f, &profile, &uuid::Uuid::new_v4().to_string(), 1).await;
        let id = uuid::Uuid::new_v4().to_string();
        core.failures.borrow_mut().insert(id.clone(), json!({"code":-32602,
            "message":"profile does not authorize connection resources",
            "data":{"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}}}));
        let request = start(&alias, &id, 80);
        for _ in 0..2 {
            write(&mut socket,request.clone()).await;
            let reply = read(&mut socket).await;
            assert!(core.failures.borrow().is_empty(),"{reply}");
            assert!(core.processes.borrow().is_empty());
            assert_eq!(reply["error"]["code"],"COMMAND_FAILED","{reply}");
            assert_eq!(reply["error"]["submissionUnknown"],false);
            assert_eq!(reply["error"]["commandId"],request["commandId"]);
            assert_eq!(reply["error"]["reason"],"connectionProcessesDisabled","{reply}");
        }
        close();
    })).await;
}

async fn pending_send(host: &Host, project: &str, thread: &str) -> Value {
    let send = || {
        json!({"method":"areal/turn/submit","operationId":uuid::Uuid::new_v4(),
        "params":{"threadId":thread},"remote":{"method":"session.send","commandId":uuid::Uuid::new_v4()}})
    };
    let pending = send();
    host.journal
        .native_admit(project, pending.clone(), true)
        .await
        .unwrap();
    let error = host
        .journal
        .native_admit(project, send(), true)
        .await
        .unwrap_err();
    assert!(error.is::<crate::journal::PendingTarget>(), "{error}");
    pending
}

async fn check_windows(native: bool) {
    let ConnectedCore {
        fixture: f,
        profile,
        alias,
        source,
        project,
        core,
        close,
    } = connected_core().await;
    let host = f.host.clone();
    let id = &project;
    let service = host.slots.borrow()[id].service.clone().unwrap();
    let client = uuid::Uuid::new_v4().to_string();
    let registry = &host.gateway.workbench.windows;
    let key = |epoch| Key::new(&client, epoch).unwrap();
    if native {
        check_native_windows(&host, &core, id, &alias).await;
        close();
        return;
    }
    let mut first = window(&f, &profile, &client, 1).await;
    let pending = pending_send(&host, id, "t").await;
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
    assert_desktop_process_routes_forbidden(&mut next, &alias, &original).await;
    let mut unbound = start(&alias, &uuid::Uuid::new_v4().to_string(), 80);
    unbound["params"].as_object_mut().unwrap().remove("argv");
    unbound["params"]["guiOwned"] = json!(false);
    unbound["params"]["terminal"] = json!(true);
    write(&mut next, unbound).await;
    assert_eq!(read(&mut next).await["error"]["code"], "FORBIDDEN");
    assert_eq!(core.processes.borrow().len(), 1);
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
    assert_eq!(core.processes.borrow().len(), 2);
    host.journal
        .native_finish(id, &pending, None)
        .await
        .unwrap();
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
    let began = Instant::now();
    // 宽限清理先等到写锁，显式关闭排在其后。两者都须确认关闭且旧身份不可再绑定。
    let grace = registry.finish(&host, key(2), false);
    tokio::pin!(grace);
    tokio::select! {biased;_=&mut grace=>panic!("start barrier bypassed"),_=tokio::task::yield_now()=>{}}
    let settle = registry.settle(&host, key(2));
    tokio::pin!(settle);
    tokio::select! {biased;_=&mut settle=>panic!("start barrier bypassed"),_=tokio::task::yield_now()=>{}}
    core.resume.notify_one();
    let (expired, settled) = tokio::join!(grace, settle);
    let receipt = settled.unwrap();
    assert_eq!(expired.unwrap(), receipt);
    assert!(registry.bind(key(2), source.clone(), "late").is_err());
    assert_eq!(receipt["cleanupConfirmed"], true, "{receipt}");
    assert_eq!(receipt["terminals"], 2);
    assert!(began.elapsed() < Duration::from_secs(1));
    assert!(core.processes.borrow().values().all(|v| *v));
    assert_eq!(registry.settle(&host, key(2)).await.unwrap(), receipt);
    // 派发前拒绝和已确认终止均不再占用退出屏障。
    let mut third_window = window(&f, &profile, &client, 3).await;
    let mut invalid = start(&alias, &uuid::Uuid::new_v4().to_string(), 80);
    invalid["params"].as_object_mut().unwrap().remove("argv");
    invalid["params"]["tty"] = json!(false);
    invalid["params"]["terminal"] = json!(true);
    write(&mut third_window, invalid).await;
    assert!(read(&mut third_window).await["error"].is_object());
    let target = uuid::Uuid::new_v4().to_string();
    write(&mut third_window, start(&alias, &target, 80)).await;
    assert_eq!(
        read(&mut third_window).await["result"]["receipt"]["id"],
        target
    );
    write(&mut third_window, json!({"version":1,"method":"manage.command","id":"terminate","commandId":uuid::Uuid::new_v4(),"params":{"guiOwned":true,"operation":"processTerminate","threadId":"t","projectId":alias,"requestId":uuid::Uuid::new_v4(),"id":target}})).await;
    let reply = read(&mut third_window).await;
    assert_eq!(reply["result"]["receipt"]["accepted"], true, "{reply}");
    assert_eq!(
        registry.settle(&host, key(3)).await.unwrap()["terminals"],
        0
    );

    let mut fourth = window(&f, &profile, &client, 4).await;
    let before = uuid::Uuid::new_v4().to_string();
    write(&mut fourth, start(&alias, &before, 80)).await;
    assert_eq!(read(&mut fourth).await["result"]["receipt"]["id"], before);
    close();
    let mut replacement = service;
    replacement.identity.generation = "replacement".into();
    host.slots.borrow_mut().get_mut(id).unwrap().service = Some(replacement.clone());
    let close = host
        .schedules
        .connections
        .connect_test_core(host.clone(), id, replacement)
        .await
        .unwrap();
    let after = uuid::Uuid::new_v4().to_string();
    write(&mut fourth, start(&alias, &after, 80)).await;
    let reply = read(&mut fourth).await;
    assert_eq!(reply["result"]["receipt"]["id"], after, "{reply}");
    // 暂时断开共享观察不能证明退出，宽限期核对失败后仍可用原票据身份重连。
    close();
    assert_eq!(
        registry.finish(&host, key(4), false).await.unwrap()["cleanupConfirmed"],
        false
    );
    let _reconnected = window(&f, &profile, &client, 4).await;
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut(id).unwrap();
        slot.writer = None;
        slot.lifetime = None;
        slot.service = None;
        slot.state = "stopped".into();
    }
    assert_eq!(
        registry.settle(&host, key(4)).await.unwrap()["cleanupConfirmed"],
        true
    );
}

async fn native_window(control: &mut Control, host: &Host, mut params: Value) -> ClientSocket {
    params["origin"] = json!(NSH_ORIGIN);
    let issued = v2_call(control, host, "web.ticket", params).await;
    assert!(
        issued["result"]["ticket"].is_string(),
        "{:?}",
        issued["error"]
    );
    browser_socket(&serde_json::from_value(issued["result"].clone()).unwrap()).await
}
async fn check_native_windows(host: &Rc<Host>, core: &Core, id: &str, alias: &str) {
    let (mut a, nonce) = v2_parent(host).await;
    let (mut b, other) = v2_parent(host).await;
    let client = uuid::Uuid::new_v4();
    let target = |epoch| json!({"ownerNonce":nonce,"clientInstanceId":client,"windowEpoch":epoch,"projectId":id});
    let mut first = native_window(&mut a, host, target(1)).await;
    let mut foreign = target(1);
    foreign["ownerNonce"] = json!(other);
    let settle = "terminals.settle";
    for args in [
        target(2),
        json!({"ownerNonce":nonce,"clientInstanceId":client,"windowEpoch":1,"projectId":"other"}),
    ] {
        assert_eq!(
            v2_call(&mut a, host, settle, args).await["error"]["code"],
            "FORBIDDEN"
        );
    }
    assert_eq!(
        v2_call(&mut b, host, settle, foreign.clone()).await["error"]["code"],
        "FORBIDDEN"
    );
    foreign["origin"] = json!(NSH_ORIGIN);
    assert_eq!(
        v2_call(&mut b, host, "web.ticket", foreign).await["error"]["code"],
        "FORBIDDEN"
    );
    let original = uuid::Uuid::new_v4().to_string();
    write(&mut first, start(alias, &original, 80)).await;
    let reply = read(&mut first).await;
    assert_eq!(reply["result"]["receipt"]["id"], original, "{reply}");
    let mut resumed = native_window(&mut a, host, target(1)).await;
    let mut next = native_window(&mut a, host, target(2)).await;
    let lookup = json!({"version":1,"method":"manage.read","id":"lookup","params":{"operation":"processSubmission","guiOwned":true,"projectId":alias,"threadId":"t","requestId":original}});
    for socket in [&mut first, &mut next] {
        write(socket, lookup.clone()).await;
        let reply = read(socket).await;
        assert_eq!(reply["error"]["code"], "FORBIDDEN", "{reply}");
    }
    write(&mut resumed, lookup).await;
    assert_eq!(read(&mut resumed).await["result"]["result"]["id"], original);
    let resolve = v2_call(
        &mut a,
        host,
        "workspace.resolve",
        json!({"projectId":id,"threadId":"t"}),
    )
    .await;
    assert_eq!(resolve["result"]["executionProjectId"], id, "{resolve}");
    let result = v2_call(&mut a, host, settle, target(1)).await;
    assert_eq!(result["result"]["cleanupConfirmed"], true, "{result}");
    assert!(core.processes.borrow()[&original]);
    assert_eq!(
        v2_call(&mut a, host, settle, target(1)).await["error"]["code"],
        "FORBIDDEN"
    );
    let second = uuid::Uuid::new_v4().to_string();
    write(&mut next, start(alias, &second, 80)).await;
    assert_eq!(read(&mut next).await["result"]["receipt"]["id"], second);
    let registry = &host.gateway.workbench.windows;
    registry.reconnect_grace_ms.set(Some(5));
    drop(a);
    closed(&mut next).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !core.processes.borrow()[&second] {
            core.cleaned.notified().await;
        }
    })
    .await
    .unwrap();
    registry.reconnect_grace_ms.set(None);
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实嵌入式 Engine，需 AREAL_RUNTIME_BIN 指向与 fs、reaper 同目录的 Runtime"]
async fn embedded_window_terminal_start_write_output_and_settle() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(exercise_embedded_terminal())).await
}

async fn exercise_embedded_terminal() -> Result<()> {
    use base64::engine::general_purpose::STANDARD;
    let mut f = Fixture::start().await;
    let host = &f.host;
    f.tasks
        .spawn_local(crate::server::schedule_connection::run(host.clone()));
    let exe = PathBuf::from(std::env::var("AREAL_RUNTIME_BIN")?);
    let bin = exe.parent().unwrap();
    for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
        std::fs::copy(bin.join(name), host.bin.join(name))
            .with_context(|| format!("missing {name}"))?;
    }
    // LaunchSpec 仍校验 CLI 指纹；不可执行的占位文件也能保证只通过 EnginePort 启动项目。
    std::fs::write(host.bin.join("areal"), b"embedded")?;
    let workspace = host.home.join("workspace");
    for path in [
        &workspace,
        &host.home.join("host/projects"),
        &host.home.join("workbench/native"),
    ] {
        storage::private_dir(path)?;
    }
    std::fs::write(
        host.home.join("config.toml"),
        r#"schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://127.0.0.1:9"
"#,
    )?;
    let source = host.registry.native_owner()?.unwrap();
    host.gateway.workbench.restore_source(host)?;
    let added = worktree_catalog::add_project(host, &source, json!({"root":workspace})).await?;
    let project = added["projectId"].as_str().unwrap().to_owned();
    crate::server::session_commands::ensure_project(host, &project)
        .await
        .context("activate embedded project")?;
    let service = host.slots.borrow()[&project].service.clone().unwrap();
    areal_local_service::engine(&service)?;
    let inputs = crate::server::schedule_connection::inputs(host, &project)?;
    assert!(inputs.options.allow_concurrent_writes);
    let profile = crate::launch::remote_profile(&inputs)?.context("missing desktop profile")?;
    let deployment: Value = storage::read(inputs.deployment_path.as_ref().unwrap())?;
    assert!(
        deployment["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == profile.id
                && p["revision"] == profile.revision
                && p["allowConnectionProcesses"] == true)
    );
    let created = areal_local_service::rpc(&service,"areal/thread/start",json!({
            "requestId":uuid::Uuid::new_v4(),"cwd":workspace,"agentProfile":profile,"options":{"permissionPreset":"fullAccess"}
    })).await?;
    let thread = created["thread"]["id"].as_str().context("missing thread")?;
    let _pending = pending_send(host, &project, thread).await;
    let (mut control, nonce) = v2_parent(host).await;
    let target = json!({"ownerNonce":nonce,"clientInstanceId":uuid::Uuid::new_v4(),"windowEpoch":1,"projectId":project});
    let mut socket = native_window(&mut control, host, target.clone()).await;
    let command = |mut params: Value| {
        let id = uuid::Uuid::new_v4();
        params["requestId"] = json!(id);
        params["guiOwned"] = json!(true);
        params["projectId"] = json!(project);
        params["threadId"] = json!(thread);
        json!({"version":1,"method":"manage.command","id":id,"commandId":id,"params":params})
    };
    write(
        &mut socket,
        command(json!({"operation":"processStart","terminal":true,"tty":true})),
    )
    .await;
    let start = read(&mut socket).await;
    assert!(start["result"]["receipt"]["id"].is_string(), "{start}");
    let id = &start["result"]["receipt"]["id"];
    // 输入不包含期望输出，避免把 PTY 回显当成 shell 已执行。
    write(&mut socket,command(json!({"operation":"processWrite","id":id,"dataBase64":STANDARD.encode("printf 'embedded-%s\\n' pty-ok\n")}))).await;
    let written = read(&mut socket).await;
    assert_eq!(written["result"]["receipt"]["accepted"], true, "{written}");
    let mut params = json!({"operation":"processOutput","guiOwned":true,"threadId":thread,"projectId":project,"id":id,"maxBytes":32768,"waitMs":500});
    let mut output = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            write(
                &mut socket,
                json!({"version":1,"id":"output","method":"manage.read","params":params}),
            )
            .await;
            let page = read(&mut socket).await;
            let result = &page["result"];
            for chunk in result["chunks"].as_array().context("missing chunks")? {
                output.extend(STANDARD.decode(chunk["dataBase64"].as_str().unwrap())?);
            }
            if String::from_utf8_lossy(&output).contains("embedded-pty-ok") {
                break;
            }
            params["after"] = result["nextCursor"].clone();
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let settled = v2_call(&mut control, host, "terminals.settle", target).await;
    assert_eq!(settled["result"]["cleanupConfirmed"], true, "{settled}");
    assert_eq!(settled["result"]["terminals"], 1);
    areal_local_service::stop_with_generation(
        &host.home,
        &service.identity.service_id,
        true,
        &service.identity.generation,
    )
    .await?;
    Ok(())
}
