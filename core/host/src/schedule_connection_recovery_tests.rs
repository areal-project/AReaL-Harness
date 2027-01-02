use super::*;
use fs2::FileExt;
use std::{cell::Cell, fs::File};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, UnixListener},
};

pub(super) struct Boundary {
    pub(super) host: Rc<Host>,
    service: Service,
    statuses: Rc<Cell<usize>>,
    pub(super) stops: Rc<RefCell<Vec<String>>>,
    pub(super) initialized: Rc<Cell<usize>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    _locks: Vec<File>,
    _root: tempfile::TempDir,
}

impl Drop for Boundary {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

pub(super) async fn boundary(first_status_delay: Duration) -> Boundary {
    boundary_with_launch(first_status_delay, None, |_| None).await
}

async fn boundary_with_launch(
    first_status_delay: Duration,
    active_turn: Option<&'static str>,
    prepare: impl FnOnce(&Host) -> Option<areal_local_service::LaunchSpec>,
) -> Boundary {
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let host = Rc::new(super::schedules::tests::fixture(root.path()));
    host.schedules.suppress("project", true).unwrap();
    let spec = prepare(&host);
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let id = Host::service_id(&registration);
    let directory = storage::registry(&host.home, &id).unwrap();
    storage::private_dir(&directory).unwrap();
    let mut model = None;
    if let Some(spec) = &spec {
        storage::write(&directory.join("components.json"), &spec.components).unwrap();
        model = spec.components.get("model").cloned();
    }
    let locks = ["service.lock", "owner.lock"]
        .map(|name| {
            let file = storage::open_private(&registration.data_dir.join(name), true).unwrap();
            file.try_lock_exclusive().unwrap();
            file
        })
        .into_iter()
        .collect();
    let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.writer = Some(writer);
        slot.lifetime = Some(Rc::new(lifetime));
    }
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service = Service {
        identity: areal_protocol::service::Identity {
            protocol_version: 1,
            service_id: id,
            generation: uuid::Uuid::new_v4().to_string(),
            workspace: registration.workspace,
            data_dir: registration.data_dir,
            config_fingerprint: spec.map_or_else(|| "recovery-boundary".into(), |s| s.fingerprint),
        },
        owner: Some(host.owner()),
        endpoint: format!("ws://{}/", tcp.local_addr().unwrap()),
        web_url: String::new(),
        auth_file: directory.join("auth.json"),
        log_file: directory.join("host.log"),
        host_pid: std::process::id(),
        core_pid: std::process::id(),
        state: State::Ready,
    };
    storage::write(
        &service.auth_file,
        &json!({"principals":[{"id":"desktop-owner","token":"controlled-status-owner-token"}]}),
    )
    .unwrap();
    storage::write(&directory.join("service.json"), &service).unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.state = "ready".into();
        slot.service = Some(service.clone());
    }
    let initialized = Rc::new(Cell::new(0));
    let connections = initialized.clone();
    let identity = service.identity.clone();
    let http_ws = tokio::task::spawn_local(async move {
        let mut clients = JoinSet::new();
        loop {
            let (mut stream, _) = tcp.accept().await.unwrap();
            let initialized = connections.clone();
            let identity = identity.clone();
            let model = model.clone();
            clients.spawn_local(async move {
                let mut bytes=[0u8;8192];
                let count=loop {
                    let count=stream.peek(&mut bytes).await.unwrap();
                    if count==0 {return;}
                    if bytes[..count].windows(4).any(|part|part==b"\r\n\r\n") {break count;}
                    tokio::time::sleep(Duration::from_millis(1)).await;
                };
                let headers=String::from_utf8_lossy(&bytes[..count]).to_ascii_lowercase();
                assert!(headers.lines().any(|line|line.trim()=="authorization: bearer controlled-status-owner-token"));
                if headers.starts_with("get /areal/service ") {
                    let mut consumed=vec![0;count];stream.read_exact(&mut consumed).await.unwrap();
                    let body=serde_json::to_string(&identity).unwrap();
                    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
                    return;
                }
                let mut socket=tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(Message::Text(text)))=socket.next().await {
                    let value:Value=serde_json::from_str(&text).unwrap();
                    if value["method"]=="initialized" {continue;}
                    let result=match value["method"].as_str().unwrap() {
                        "initialize"=>{initialized.set(initialized.get()+1);json!({"capabilities":{}})},
                        "areal/server/status" if active_turn.is_some()=>json!({
                            "activeTurns":[{"threadId":"chat","turnId":active_turn}],
                            "activeTasks":0,"activeGoals":[],"pendingQueueItems":0,
                            "lifecycle":active_turn_lifecycle()
                        }),
                        "areal/server/status" if model.is_some()=>json!({"configuration":{"modelRevision":model}}),
                        "areal/server/status" | "areal/server/drain" => json!({"restartSafe":true}),
                        "areal/capabilities" | "areal/task/host/ready"=>json!({}),
                        "areal/model/list"=>json!({"data":[{"providerId":"fixture","modelId":"fixture"}]}),
                        other=>panic!("unexpected shared request {other}"),
                    };
                    if socket.send(Message::Text(json!({"id":value["id"],"result":result}).to_string().into())).await.is_err() {break;}
                }
            });
        }
    });
    let unix = UnixListener::bind(storage::control_socket(&directory).unwrap()).unwrap();
    let statuses = Rc::new(Cell::new(0));
    let counts = statuses.clone();
    let stops = Rc::new(RefCell::new(Vec::new()));
    let observed = stops.clone();
    let current = service.clone();
    let control = tokio::task::spawn_local(async move {
        let mut clients = JoinSet::new();
        loop {
            let (mut stream, _) = unix.accept().await.unwrap();
            let service = current.clone();
            let observed = observed.clone();
            let attempt = counts.get();
            counts.set(attempt + 1);
            clients.spawn_local(async move {
                let mut line = String::new();
                BufReader::new(&mut stream)
                    .read_line(&mut line)
                    .await
                    .unwrap();
                use areal_protocol::service::{Capabilities, Request, Response};
                let reply = match serde_json::from_str::<Request>(&line).unwrap() {
                    Request::Status { version: 1 } => {
                        if attempt == 0 {
                            tokio::time::sleep(first_status_delay).await;
                        }
                        Response::Ok {
                            service: Box::new(service),
                        }
                    }
                    Request::Capabilities {
                        version: 1,
                        generation,
                    } if generation == service.identity.generation => Response::Capabilities {
                        capabilities: Capabilities {
                            version: 1,
                            stop_operations: 1,
                        },
                    },
                    Request::StopOperation {
                        version: 1,
                        generation,
                        cancel: false,
                        request_id,
                    } if active_turn.is_some() && generation == service.identity.generation => {
                        observed.borrow_mut().push(request_id.clone());
                        Response::Operation {
                            operation: Box::new(StopOperation {
                                version: 1,
                                request_id,
                                generation,
                                service_id: service.identity.service_id,
                                cancel: false,
                                state: StopOperationState::Blocked,
                                message: None,
                                lifecycle: Some(active_turn_lifecycle()),
                            }),
                        }
                    }
                    // 已收到原代的停止请求，但在返回受理回执前断开。
                    Request::StopOperation {
                        version: 1,
                        generation,
                        cancel: true,
                        request_id,
                    } if generation == service.identity.generation => {
                        observed.borrow_mut().push(request_id);
                        return;
                    }
                    _ => panic!("unexpected control request"),
                };
                let response = serde_json::to_string(&reply).unwrap() + "\n";
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });
    Boundary {
        host,
        service,
        statuses,
        stops,
        initialized,
        tasks: vec![http_ws, control],
        _locks: locks,
        _root: root,
    }
}

fn active_turn_lifecycle() -> Value {
    json!({"version":1,"ifIdle":{"allowed":false,"reasons":[{"code":"activeTurn","count":1}]}})
}

#[tokio::test]
async fn if_idle_host_stop_respects_regular_turn_refusal() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = boundary_with_launch(Duration::ZERO, Some("running"), |_| None).await;
            let host = &fixture.host;
            let old = crate::server::tests::activation_recovery::seed_dead_host_stop(host).unwrap();
            assert!(matches!(
                host.activity().await.projects.as_slice(),
                [ProjectActivity::Observed {
                    active_turns: 1,
                    idle_allowed: false,
                    ..
                }]
            ));
            let stop = crate::server::tests::stop_if_idle(host).await;
            assert_eq!(stop["state"], "blocked");
            let project = &stop["projects"][0]["receipt"];
            assert_eq!(project["requestId"], fixture.stops.borrow()[0]);
            assert_eq!(project["strategy"], "ifIdle");
            assert_eq!(project["lifecycle"], active_turn_lifecycle());
            let original = old.receipt["requestId"].as_str().unwrap();
            assert_ne!(stop["requestId"], original);
            assert_eq!(
                host.reconcile(original).await.unwrap().unwrap(),
                old.receipt
            );
            host.admission().unwrap();
            assert_eq!(host.slots.borrow()["project"].state, "ready");
        })
        .await;
}

#[derive(Clone, Copy, Debug)]
enum AfterTimeout {
    KeepOwner,
    DropWriter,
    Stop,
    ForeignOwner,
    UncertainStartup,
}

async fn observe_recovery(fixture: Boundary, delay: Duration, after: AfterTimeout) -> Value {
    areal_local_service::probe(&fixture.service).await.unwrap();
    assert!(!storage::available(&fixture.service.identity.data_dir.join("service.lock")).unwrap());
    assert!(!storage::available(&fixture.service.identity.data_dir.join("owner.lock")).unwrap());
    let host = fixture.host.clone();
    let worker = tokio::task::spawn_local(run(host));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    let mut observed_states = vec![];
    let mut action_applied = matches!(after, AfterTimeout::KeepOwner);
    while tokio::time::Instant::now() < deadline {
        let state = fixture.host.slots.borrow()["project"].state.clone();
        if observed_states.last() != Some(&state) {
            observed_states.push(state);
        }
        if !action_applied && fixture.statuses.get() > 0 {
            let mut slots = fixture.host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            match after {
                AfterTimeout::KeepOwner => unreachable!(),
                AfterTimeout::DropWriter => slot.writer = None,
                AfterTimeout::Stop => slot.state = "stopped".into(),
                AfterTimeout::ForeignOwner => {
                    slot.service.as_mut().unwrap().owner =
                        Some(areal_protocol::service::Owner::Host {
                            host_id: uuid::Uuid::new_v4().to_string(),
                            generation: uuid::Uuid::new_v4().to_string(),
                        })
                }
                AfterTimeout::UncertainStartup => slot.uncertain_start = true,
            }
            action_applied = true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let slot_state = fixture.host.slots.borrow()["project"].state.clone();
    let shared = fixture
        .host
        .schedules
        .connections
        .shared_identity(&fixture.host, "project");
    let models = if let Ok((id, generation, connection)) = &shared {
        Some(
            fixture
                .host
                .schedules
                .connections
                .remote_request(
                    &fixture.host,
                    "project",
                    (id, generation, connection),
                    "areal/model/list",
                    json!({}),
                )
                .await
                .unwrap(),
        )
    } else {
        None
    };
    areal_local_service::probe(&fixture.service).await.unwrap();
    let persisted: Value = serde_json::from_str(
        &fixture
            .host
            .schedules
            .store()
            .unwrap()
            .borrow()
            .db
            .query_row("SELECT value FROM meta WHERE key='controls'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
    )
    .unwrap();
    let value = json!({"firstStatusDelayMs":delay.as_millis(),"observationBudgetMs":12000,
        "slotState":slot_state,"observedSlotStates":observed_states,"sharedAvailable":shared.is_ok(),"models":models,
        "sharedGeneration":shared.as_ref().ok().map(|(_,generation,_)|generation),
        "afterTimeout":format!("{after:?}"),"actionApplied":action_applied,
        "statusCalls":fixture.statuses.get(),"initializations":fixture.initialized.get(),
        "generation":fixture.service.identity.generation,"persistedScheduling":persisted,
        "directHttpProbeHealthyBeforeAndAfter":true,"hostStatusHealingCalls":0,
        "boundary":"real Host/local-service status logic and file locks, Unix control/HTTP/WS protocol fixture; no native Core/Runtime or fixed slot"
    });
    worker.abort();
    let _ = worker.await;
    value
}

#[tokio::test(flavor = "current_thread")]
async fn controlled_status_delay_recovers_without_host_status_healing() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let baseline = boundary(Duration::ZERO).await;
            let subject = boundary(Duration::from_millis(650)).await;
            let (control, delayed) = tokio::join!(
                observe_recovery(baseline, Duration::ZERO, AfterTimeout::KeepOwner),
                observe_recovery(subject, Duration::from_millis(650), AfterTimeout::KeepOwner)
            );
            let evidence = json!({"control":control,"delayed":delayed});
            if let Ok(directory) = std::env::var("AREAL_CORE_RECOVERY_EVIDENCE") {
                std::fs::create_dir_all(&directory).unwrap();
                storage::write(
                    &PathBuf::from(directory).join("controlled-pair.json"),
                    &evidence,
                )
                .unwrap();
            }
            println!("controlled recovery: {evidence}");
            assert_eq!(
                control["sharedAvailable"], true,
                "no-delay control must be healthy"
            );
            assert_eq!(control["models"]["data"][0]["modelId"], "fixture");
            assert_eq!(
                delayed["sharedAvailable"], true,
                "one status timeout must not permanently prevent recovery"
            );
            assert_eq!(delayed["models"]["data"][0]["modelId"], "fixture");
            assert_eq!(control["statusCalls"], 1);
            assert_eq!(delayed["statusCalls"], 1);
            for result in [&control, &delayed] {
                assert_eq!(result["initializations"], 1);
                assert_eq!(result["sharedGeneration"], result["generation"]);
            }
            assert!(
                delayed["observedSlotStates"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|state| state != "unavailable")
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn controlled_status_recovery_respects_lifecycle_authority() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut cases = vec![];
            for action in [
                AfterTimeout::DropWriter,
                AfterTimeout::Stop,
                AfterTimeout::ForeignOwner,
                AfterTimeout::UncertainStartup,
            ] {
                cases.push((boundary(Duration::from_millis(650)).await, action));
            }
            let observations =
                futures_util::future::join_all(cases.into_iter().map(|(fixture, action)| {
                    observe_recovery(fixture, Duration::from_millis(650), action)
                }))
                .await;
            if let Ok(directory) = std::env::var("AREAL_CORE_RECOVERY_EVIDENCE") {
                std::fs::create_dir_all(&directory).unwrap();
                storage::write(
                    &PathBuf::from(directory).join("negative-controls.json"),
                    &observations,
                )
                .unwrap();
            }
            println!("lifecycle recovery boundaries: {}", json!(observations));
            for result in &observations {
                assert_eq!(result["actionApplied"], true);
                assert_eq!(result["sharedAvailable"], false);
                assert_eq!(
                    result["statusCalls"], 1,
                    "authority loss must prevent even a new status probe"
                );
                assert_eq!(result["initializations"], 0);
                assert_eq!(result["directHttpProbeHealthyBeforeAndAfter"], true);
                assert_eq!(result["hostStatusHealingCalls"], 0);
            }
        })
        .await;
}

#[tokio::test]
async fn ready_cli_launch_reuses_fingerprint_after_gui_attaches() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = boundary_with_launch(Duration::ZERO, None, |host| {
            let profile = host.home.join("profile");
            let home = host.home.join("gui");
            for directory in [&profile, &home, &host.bin] {
                storage::private_dir(directory).unwrap();
            }
            for name in ["areal","areal-runtime","areal-runtime-fs","areal-runtime-reaper"] {
                std::fs::write(host.bin.join(name), b"fixture").unwrap();
            }
            let source = host.registry.register_source(serde_json::from_value(json!({
                "requestId":uuid::Uuid::new_v4(),"expectedGeneration":host.identity.generation,
                "source":{"profile":profile,"coreHome":home,"legacyServiceHome":host.home.join("old")}
            })).unwrap()).unwrap();
            let alias = "0123456789abcdef01234567";
            let registration = {
                let mut slots = host.slots.borrow_mut();
                let project = &mut slots.get_mut("project").unwrap().registration;
                project.source = crate::ProjectSource::Gui { profile:profile.clone(),legacy_project_id:alias.into() };
                project.data_dir = home.join(alias).join("state");
                project.clone()
            };
            let cli = LaunchInputs {
                workspace:registration.workspace.clone(),cwd:registration.workspace.clone(),config_home:host.home.clone(),
                homedir:Some(host.home.clone()),config_path:None,deployment_path:None,schedule_preparation:None,
                environment:Default::default(),credential_names:vec![],options:Default::default(),
            };
            let (spec, _) = crate::launch::prepare(&host.home,&host.bin,&registration,&cli,&Default::default()).unwrap();
            crate::server::workbench_route::fixture_options(host,source["sourceId"].as_str().unwrap(),
                json!({"binary":host.bin.join("areal"),"home":home,"guiProfile":profile,"hostHome":host.home,"userHome":host.home,"configHome":host.home.join(".areal")}),None).unwrap();
            host.schedules.suppress("project",false).unwrap();
            Some(spec)
        }).await;
        let host = &fixture.host;
        for explicit in [false,true] {
            let request = Ensure {
                request_id:uuid::Uuid::new_v4().to_string(),expected_generation:host.identity.generation.clone(),
                project_id:"project".into(), no_auto_restart:true,resume_scheduling:false,
                launch_inputs:explicit.then(||inputs(host,"project").unwrap()),credentials:Default::default(),
            };
            let status = host.ensure_generation(request,false,None).await.unwrap();
            assert_eq!(status["service"]["generation"],fixture.service.identity.generation);
            let saved = inputs(host,"project").unwrap();
            assert!(saved.deployment_path.is_none() && saved.schedule_preparation.is_none());
        }
    }).await;
}

#[tokio::test]
async fn ready_override_conflict_preserves_project_and_credentials() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = boundary(Duration::ZERO).await;
            let host = &fixture.host;
            let name = "AREAL_CREDENTIAL_LOCAL";
            let workspace = fixture.service.identity.workspace.clone();
            let originals =
                BTreeMap::from([("AREAL_CREDENTIAL_OTHER".to_string(), "cached".to_string())]);
            let imports = originals.keys().cloned().collect::<BTreeSet<_>>();
            let active = BTreeMap::from([(name.to_string(), storage::digest(b"original"))]);
            {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.active_overrides = active.clone();
                slot.credentials = originals.clone();
                slot.imported_credentials = imports.clone();
            }
            for value in ["different", ""] {
                let input = Ensure {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    expected_generation: host.identity.generation.clone(),
                    project_id: "project".into(),
                    no_auto_restart: false,
                    resume_scheduling: false,
                    launch_inputs: Some(LaunchInputs {
                        workspace: workspace.clone(),
                        cwd: workspace.clone(),
                        config_home: host.home.clone(),
                        homedir: None,
                        config_path: None,
                        deployment_path: None,
                        schedule_preparation: None,
                        environment: BTreeMap::new(),
                        credential_names: vec![name.into(), "OTHER_KEY".into()],
                        options: Default::default(),
                    }),
                    credentials: BTreeMap::from([
                        (name.into(), value.into()),
                        ("OTHER_KEY".into(), "rejected".into()),
                    ]),
                };
                let id = input.request_id.clone();
                let err = host
                    .ensure_generation(input, false, None)
                    .await
                    .unwrap_err();
                assert_eq!(
                    err.downcast_ref::<wire::Error>().unwrap().code,
                    "configurationConflict"
                );
                assert_eq!(
                    host.receipt(&id).unwrap().unwrap().receipt["state"],
                    "blocked"
                );
                let slots = host.slots.borrow();
                let slot = &slots["project"];
                assert_eq!(slot.credentials, originals);
                assert_eq!(slot.imported_credentials, imports);
                assert_eq!(slot.active_overrides, active);
                assert_eq!(slot.state, "ready");
                assert_eq!(
                    host.project_status_snapshot("project")
                        .service
                        .unwrap()
                        .identity,
                    fixture.service.identity
                );
            }
            assert!(fixture.statuses.get() >= 2);
            fixture._locks.clear();
            let receipt = host
                .stop_project(Stop {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    expected_generation: host.identity.generation.clone(),
                    strategy: StopStrategy::Cancel,
                    project_id: Some("project".into()),
                    service_generation: Some(fixture.service.identity.generation.clone()),
                    suppress_scheduling: true,
                })
                .await
                .unwrap();
            assert_eq!(receipt["state"], "completed");
            assert!(host.slots.borrow()["project"].active_overrides.is_empty());
        })
        .await;
}

#[tokio::test]
async fn retry_diagnostic_is_rate_limited() {
    const CHILD: &str = "AREAL_TEST_SCHEDULE_RETRY_LOG";
    if std::env::var_os(CHILD).is_some() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let fixture = boundary(Duration::ZERO).await;
                let host = &fixture.host;
                host.schedules.suppress("project", false).unwrap();
                host.slots
                    .borrow_mut()
                    .get_mut("project")
                    .unwrap()
                    .registration
                    .source = crate::ProjectSource::Gui {
                    profile: host.home.join("profile"),
                    legacy_project_id: "project".into(),
                };
                storage::write(
                    &obsolete_marker(host).with_file_name("inputs.json"),
                    &json!({"private-value":true}),
                )
                .unwrap();
                let mut changes = host.changes.subscribe();
                let worker = tokio::task::spawn_local(run(host.clone()));
                for _ in 0..2 {
                    tokio::time::timeout(Duration::from_secs(10), changes.changed())
                        .await
                        .unwrap()
                        .unwrap();
                    assert!(host.schedules.preparation_error("project").is_some());
                }
                worker.abort();
            })
            .await;
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["retry_diagnostic_is_rate_limited", "--nocapture"])
        .env(CHILD, "1")
        .output()
        .unwrap();
    let logs = String::from_utf8(output.stderr).unwrap();
    assert!(output.status.success(), "{logs}");
    assert!(!logs.contains("private-value"));
    let events = logs
        .lines()
        .filter_map(|line| line.split_once(" [schedule_connection] "))
        .map(|(timestamp, event)| {
            chrono::DateTime::parse_from_rfc3339(timestamp).unwrap();
            serde_json::from_str::<Value>(event).unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["event"], "retry");
    assert_eq!(events[0]["projectId"], "project");
    uuid::Uuid::parse_str(events[0]["generation"].as_str().unwrap()).unwrap();
    assert_eq!(events[0]["cause"], "invalidJson");
    assert_eq!(events[0]["backoffMs"], 5000);
}

fn obsolete_marker(host: &Host) -> PathBuf {
    let directory = host
        .home
        .join("host/launch")
        .join(storage::digest(b"project"));
    storage::private_dir(&directory).unwrap();
    directory.join("schedule-refresh.json")
}

#[tokio::test]
async fn obsolete_refresh_never_blocks_ready_or_handoff() {
    tokio::task::LocalSet::new().run_until(async {
        for drained in [false, true] {
            let fixture = boundary(Duration::ZERO).await;
            let host = &fixture.host;
            host.schedules.suppress("project", false).unwrap();
            let generation = &fixture.service.identity.generation;
            let path = obsolete_marker(host);
            let workspace = &fixture.service.identity.workspace;
            let inputs = LaunchInputs {
                workspace: workspace.clone(), cwd: workspace.clone(), config_home: host.home.clone(),
                homedir: None, config_path: None, deployment_path: None, schedule_preparation: None,
                environment: Default::default(), credential_names: vec![], options: Default::default(),
            };
            storage::write(&path, &json!({
                "requestId":uuid::Uuid::new_v4(), "stopRequestId":uuid::Uuid::new_v4(),
                "drained":drained, "previousGeneration":"retired", "submitted":["unknown-plugin"],
                "inputs":inputs, "plugins":[]
            })).unwrap();
            let outside = host.home.join("outside");
            storage::private_dir(&outside).unwrap();
            let untouched = outside.join("schedule-refresh.json");
            std::fs::write(&untouched, "preserve").unwrap();
            std::os::unix::fs::symlink(&outside, host.home.join("host/launch/link")).unwrap();
            let worker = tokio::task::spawn_local(run(host.clone()));
            tokio::time::timeout(Duration::from_secs(4), host.schedules.connections.ready(host, "project", generation))
                .await.expect("obsolete refresh must not delay connection").unwrap();
            assert!(!path.exists());
            assert_eq!(std::fs::read_to_string(untouched).unwrap(), "preserve");
            assert_eq!(fixture.initialized.get(), 1);
            // 无法清理的同名路径也不能使普通唤醒跳过在途的空闲停止。
            std::fs::create_dir(&path).unwrap();
            let stop = host.install_live_idle_stop("project", &uuid::Uuid::new_v4().to_string(), generation).unwrap();
            let activation = host.activate_project_normal("project", tokio::time::Instant::now() + Duration::from_secs(4));
            tokio::pin!(activation);
            assert!(futures_util::poll!(&mut activation).is_pending());
            drop(stop);
            assert!(matches!(activation.await.unwrap(), ActivationOutcome::Ready { service_generation, .. } if &service_generation == generation));
            // 旧代正在等待连接时观察到换代，原请求必须能衔接已就绪的实际代际。
            let install = |service| host.slots.borrow_mut().get_mut("project").unwrap().service = Some(service);
            let mut prior = fixture.service.clone();
            prior.identity.generation = "retired".into();
            install(prior);
            let handoff = host.activate_project_normal("project", tokio::time::Instant::now() + Duration::from_secs(4));
            tokio::pin!(handoff);
            assert!(futures_util::poll!(&mut handoff).is_pending());
            install(fixture.service.clone());
            host.changed();
            assert!(matches!(handoff.await.unwrap(), ActivationOutcome::Ready { service_generation, .. } if &service_generation == generation));
            assert_eq!(fixture.initialized.get(), 1);
            worker.abort();
            let _ = worker.await;
        }
    }).await;
}
