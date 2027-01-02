use super::*;

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn quit(host: &Host) -> Stop {
    Stop {
        request_id: id(),
        expected_generation: host.identity.generation.clone(),
        strategy: StopStrategy::IfIdle,
        project_id: None,
        service_generation: None,
        suppress_scheduling: true,
    }
}

pub(in crate::server) fn cleaned_service(host: &Host) -> Service {
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let instance = Host::service_id(&registration);
    let directory = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&directory).unwrap();
    let service: Service = serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":instance,"generation":id(),
        "workspace":registration.workspace,"dataDir":registration.data_dir,
        "configFingerprint":"original","owner":{"kind":"host","hostId":host.identity.host_id,"generation":id()},
        "endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1",
        "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
        "hostPid":1,"corePid":1,"state":"stopped"
    })).unwrap();
    storage::write(&directory.join("service.json"), &service).unwrap();
    storage::write(
        &directory.join("cleanup.json"),
        &storage::CleanupReceipt {
            version: VERSION,
            identity: service.identity.clone(),
            owner: service.owner.clone(),
            components: BTreeMap::new(),
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    service
}

fn earlier_missing_workspace(host: &Host) -> String {
    let request = id();
    let generation = id();
    let params = json!({"requestId":request,"expectedGeneration":generation,"projectId":"project","noAutoRestart":false,"launchInputs":null});
    let record = Operation {
        digest: storage::digest(
            &serde_json::to_vec(&json!({"method":"project.ensure","params":params})).unwrap(),
        ),
        receipt: json!({"version":VERSION,"requestId":request,"projectId":"project","method":"project.ensure",
            "hostId":host.identity.host_id,"generation":generation,"state":"admissionUnknown",
            "error":{"code":"internalError","message":"No such file or directory (os error 2)"}}),
        evidence: Value::Null,
    };
    crate::records::write(&wire::operation_path(&host.home, &request), &record).unwrap();
    request
}

#[tokio::test(flavor = "current_thread")]
async fn earlier_null_evidence_needs_exact_cleanup_and_does_not_poison_quit() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let service = cleaned_service(&host);
    std::fs::remove_dir(&service.identity.workspace).unwrap();
    let request = earlier_missing_workspace(&host);
    let receipt = host.reconcile(&request).await.unwrap().unwrap();
    let stopped = host.stop_host(quit(&host)).await;
    assert_eq!(receipt["state"], "blocked", "quit={stopped:?}");
    assert_eq!(stopped.unwrap()["state"], "completed");
}

#[test]
fn deleted_project_does_not_poison_another_project_or_quit() {
    std::thread::spawn(run_deleted_workspace_case)
        .join()
        .unwrap();
}

fn run_deleted_workspace_case() {
    let temp = tempfile::tempdir_in("/tmp").unwrap();
    let root = temp.path().canonicalize().unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    tokio::task::LocalSet::new().block_on(&runtime, project_case(root));
}

async fn project_case(root: PathBuf) {
    let home = root.join("host-home");
    let task = tokio::task::spawn_local(run_local(RunOptions {
        home: home.clone(),
        bin_dir: root.clone(),
    }));
    let client = loop {
        if let Ok(client) = Client::connect_at(home.clone()).await {
            break client;
        }
        assert!(!task.is_finished());
        tokio::task::yield_now().await;
    };
    for project in ["deleted", "other"] {
        let workspace = root.join(project);
        storage::private_dir(&workspace).unwrap();
        client
            .register(
                &id(),
                ProjectRegistration {
                    project_id: project.into(),
                    workspace,
                    data_dir: home.join(project),
                    source: ProjectSource::Cli,
                    default_binding: false,
                },
            )
            .await
            .unwrap();
    }
    std::fs::remove_dir(root.join("deleted")).unwrap();
    let request = id();
    let failure = client
        .ensure(&request, "deleted", None, BTreeMap::new())
        .await
        .unwrap_err();
    let receipt = client.operation(&request).await.unwrap().unwrap();
    let repeated = client
        .ensure(&request, "deleted", None, BTreeMap::new())
        .await
        .unwrap_err();
    assert_eq!(client.list().await.unwrap().len(), 2);
    let stopped = client
        .stop(&id(), &client.identity().generation, StopStrategy::IfIdle)
        .await;
    assert!(format!("{failure:#}").contains("workspaceMissing"));
    assert_eq!(failure.to_string(), repeated.to_string());
    assert_eq!(
        receipt["state"], "blocked",
        "first={failure:#} repeat={repeated:#} quit={stopped:?}"
    );
    assert_eq!(receipt["error"]["code"], "workspaceMissing");
    assert!(format!("{repeated:#}").contains("workspaceMissing"));
    assert_eq!(stopped.unwrap()["state"], "completed");
    assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
    assert!(storage::available(&home.join("host.lock")).unwrap());
    let mut pending: Operation =
        crate::records::read(&wire::operation_path(&home, &request)).unwrap();
    assert_eq!(pending.evidence["stage"], "preparing");
    pending.receipt["state"] = json!("acceptedPending");
    pending.receipt.as_object_mut().unwrap().remove("error");
    crate::records::write(&wire::operation_path(&home, &request), &pending).unwrap();
    let next = tokio::task::spawn_local(run_local(RunOptions {
        home: home.clone(),
        bin_dir: root.clone(),
    }));
    let connected = loop {
        if let Ok(connected) = Client::connect_at(home.clone()).await {
            break connected.with_stop_blockers();
        }
        assert!(!next.is_finished());
        tokio::task::yield_now().await;
    };
    assert_ne!(
        client.identity().generation,
        connected.identity().generation
    );
    let path = wire::operation_path(&home, &request);
    connected.operation(&request).await.unwrap().unwrap();
    let recovered: Operation = crate::records::read(&path).unwrap();
    assert_eq!(recovered.receipt["state"], "blocked");
    // 模拟已派发但尚未发布描述符时丢失响应。
    pending.evidence = json!({"stage":"dispatchStarted","owner":{"kind":"host","generation":client.identity().generation,"hostId":client.identity().host_id},"serviceId":"unpublished"});
    crate::records::write(&path, &pending).unwrap();
    let stop = id();
    let blocked = connected
        .stop(
            &stop,
            &connected.identity().generation,
            StopStrategy::IfIdle,
        )
        .await
        .unwrap();
    assert_eq!(blocked["requestId"], stop);
    assert_eq!(blocked["state"], "completed");
    assert!(matches!(next.await.unwrap().unwrap(), HostExit::Stopped));
    assert_eq!(
        crate::records::read::<Operation>(&path).unwrap().receipt,
        pending.receipt
    );
}

#[tokio::test(flavor = "current_thread")]
async fn old_enoent_alone_never_proves_non_dispatch() {
    for anomaly in [
        "digest",
        "missing-evidence",
        "descriptor",
        "cleanup",
        "owner-lock",
        "schedule",
        "migration",
        "writer",
        "generation",
        "intent",
    ] {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let service = cleaned_service(&host);
        std::fs::remove_dir(&service.identity.workspace).unwrap();
        let request = earlier_missing_workspace(&host);
        let path = wire::operation_path(&host.home, &request);
        let mut op: Operation = crate::records::read(&path).unwrap();
        let directory = storage::registry(&host.home, &service.identity.service_id).unwrap();
        let _guard;
        match anomaly {
            "descriptor" => std::fs::remove_file(directory.join("service.json")).unwrap(),
            "cleanup" => std::fs::remove_file(directory.join("cleanup.json")).unwrap(),
            "owner-lock" => {
                _guard = storage::open_private(&service.identity.data_dir.join("owner.lock"), true)
                    .unwrap();
                _guard.try_lock_exclusive().unwrap();
            }
            "writer" => {
                host.slots.borrow_mut().get_mut("project").unwrap().writer =
                    Some(OwnerLifetime::pair().unwrap().0)
            }
            "missing-evidence" => (),
            "digest" => op.digest = id(),
            "generation" => op.receipt["generation"] = json!(host.identity.generation),
            "migration" => op.receipt["migration"] = json!({"phase":"legacyPending"}),
            "intent" => op.evidence = json!({"schedulingIntentPending":true}),
            "schedule" => {
                // 模拟首次启动前只有旧停调文件。
                host.schedules
                    .store()
                    .unwrap()
                    .borrow()
                    .db
                    .execute("DELETE FROM meta WHERE key='controls'", [])
                    .unwrap();
                storage::write(
                    &host.home.join("host/scheduling.json"),
                    &json!({"projects":{"project":{"requestId":request}},"importedSources":[]}),
                )
                .unwrap();
                let schedules = schedules::Schedules::load(&host.home).unwrap();
                assert!(!schedules.has_request("project"));
                assert_eq!(host.receipt(&request).unwrap().unwrap().receipt, op.receipt);
                continue;
            }
            _ => unreachable!(),
        }
        if anomaly == "digest" {
            crate::records::fixture::seed(&path, &serde_json::to_vec(&op).unwrap(), 0);
        } else if anomaly == "missing-evidence" {
            crate::records::write(&path, &json!({"receipt":op.receipt,"digest":op.digest}))
                .unwrap();
        } else {
            crate::records::write(&path, &op).unwrap();
        }
        assert_eq!(
            host.reconcile(&request).await.unwrap().unwrap()["state"],
            "admissionUnknown",
            "{anomaly}"
        );
        let result = host.stop_host(quit(&host)).await;
        if anomaly == "owner-lock" {
            assert!(result.is_err());
        } else if anomaly == "writer" {
            assert_ne!(result.unwrap()["state"], "completed");
        } else {
            assert_eq!(result.unwrap()["state"], "completed", "{anomaly}");
        }
        assert_eq!(host.receipt(&request).unwrap().unwrap().receipt, op.receipt);
    }
}

fn input(host: &Host) -> Ensure {
    Ensure {
        request_id: id(),
        expected_generation: host.identity.generation.clone(),
        project_id: "project".into(),
        no_auto_restart: false,
        resume_scheduling: false,
        launch_inputs: None,
        credentials: BTreeMap::new(),
    }
}

#[tokio::test(flavor = "current_thread")]
async fn automatic_restart_needs_the_original_if_idle_refusal() {
    for delayed in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let registration = host.slots.borrow()["project"].registration.clone();
        let mut previous = cleaned_service(&host);
        previous.owner = Some(host.owner());
        previous.state = State::Ready;
        let request = input(&host);
        let child = id();
        let (guard, digest, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        host.mark_ensure_dispatch(
            &request,
            json!({
                "owner":host.owner(), "registration":registration,
                "serviceId":previous.identity.service_id, "fingerprint":"requested",
                "previousService":previous, "components":{}, "restartRequestId":child
            }),
        )
        .unwrap();
        let dir = storage::registry(&host.home, &previous.identity.service_id).unwrap();
        let proof = storage::StopReceipt {
            operation: StopOperation {
                version: areal_protocol::service::VERSION,
                request_id: child,
                service_id: previous.identity.service_id.clone(),
                generation: previous.identity.generation.clone(),
                cancel: false,
                state: StopOperationState::Blocked,
                message: Some("service is busy".into()),
                lifecycle: None,
            },
            service: previous,
            cleanup_confirmed: false,
        };
        if !delayed {
            storage::write_stop_receipt(&dir, &proof).unwrap();
        }
        host.finish_mutation(
            &request.request_id,
            &digest,
            Err(anyhow::anyhow!("service is busy")),
        )
        .unwrap_err();
        drop(guard);
        let state = || host.receipt(&request.request_id).unwrap().unwrap().receipt["state"].clone();
        if delayed {
            assert_eq!(state(), "admissionUnknown");
            for invalid in [
                "id",
                "generation",
                "cancel",
                "pending",
                "owner",
                "config",
                "cleanup",
            ] {
                let mut other = proof.clone();
                match invalid {
                    "id" => other.operation.request_id = id(),
                    "generation" => other.operation.generation = id(),
                    "cancel" => other.operation.cancel = true,
                    "pending" => other.operation.state = StopOperationState::AdmissionUnknown,
                    "owner" => other.service.owner = None,
                    "config" => other.service.identity.config_fingerprint = "other".into(),
                    "cleanup" => other.cleanup_confirmed = true,
                    _ => unreachable!(),
                }
                storage::write_stop_receipt(&dir, &other).unwrap();
                let receipt = host.reconcile(&request.request_id).await.unwrap().unwrap();
                assert_eq!(receipt["state"], "admissionUnknown", "{invalid}");
            }
            storage::write_stop_receipt(&dir, &proof).unwrap();
            host.reconcile(&request.request_id).await.unwrap();
        }
        assert_eq!(state(), "blocked");
        assert!(
            host.admit_ensure(&input(&host), false, None, None)
                .await
                .is_ok()
        );
    }
}

fn dispatch(host: &Host, input: &Ensure) {
    let registration = host.slots.borrow()["project"].registration.clone();
    host.mark_ensure_dispatch(input,json!({"owner":host.owner(),"registration":registration,
        "serviceId":Host::service_id(&registration),"fingerprint":"requested","previousService":null,"components":{}})).unwrap();
}

// 真实子进程只记录收到的请求，断开连接，不向调用者返回回执。实际字节数独立于 Host 状态。
fn lost_response(request: &str, observed: &mut Vec<String>) -> std::io::Error {
    use std::{
        io::{Read, Write},
        os::fd::OwnedFd,
        os::unix::net::UnixStream,
        process::{Command, Stdio},
    };
    let (mut sender, peer) = UnixStream::pair().unwrap();
    let child = Command::new("/bin/cat")
        .stdin(Stdio::from(OwnedFd::from(peer)))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    sender.write_all(request.as_bytes()).unwrap();
    sender.shutdown(std::net::Shutdown::Write).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    observed.push(String::from_utf8(output.stdout).unwrap());
    let cause = sender.read_exact(&mut [0]).unwrap_err();
    assert_eq!(cause.kind(), std::io::ErrorKind::UnexpectedEof);
    cause
}

#[derive(Debug, Clone, Copy)]
enum Action {
    Hide,
    Delete,
    Io,
    Before,
    After,
    Disconnect,
    Late,
    Retire,
    Rotate,
    Lookup,
    Quit,
}
fn actions() -> impl proptest::strategy::Strategy<Value = Vec<Action>> {
    use Action::*;
    proptest::collection::vec(
        proptest::sample::select(vec![
            Hide, Delete, Io, Before, After, Disconnect, Late, Retire, Rotate, Lookup, Quit,
        ]),
        5..19,
    )
}
async fn trace(actions: Vec<Action>) {
    use Action::*;
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    let registration = host.slots.borrow()["project"].registration.clone();
    let mut sibling = registration.clone();
    sibling.project_id = "healthy".into();
    sibling.workspace = host.home.join("healthy");
    sibling.data_dir = host.home.join("healthy-data");
    storage::private_dir(&sibling.workspace).unwrap();
    host.slots
        .borrow_mut()
        .insert("healthy".into(), Slot::imported(sibling));
    let mut request = input(&host);
    let mut observed = Vec::new();
    let mut marked = None;

    let mut delivered = false;
    let mut sidebar = json!({"projects":{},"sections":[]});
    for action in actions.into_iter().chain([Disconnect, Lookup, Quit]) {
        match action {
            Hide => {
                library_commands::apply(
                    &mut sidebar,
                    &json!({"operation":"hideProject","projectId":"project","hidden":true}),
                    &library_commands::ContextView {
                        projects: vec![json!({"id":"project"})],
                        ..Default::default()
                    },
                )
                .unwrap();
                assert_eq!(sidebar["projects"]["project"]["hidden"], true);
            }
            Delete => {
                if registration.workspace.exists() {
                    std::fs::remove_dir(&registration.workspace).unwrap();
                }
            }
            Rotate => {
                host.identity.generation = id();
                if marked.is_none() {
                    request.expected_generation = host.identity.generation.clone();
                }
            }
            Retire | Late => {
                let retired = matches!(action, Retire) && marked == Some(true);
                // 来自其他代的描述符和清理回执即使配置相同，也不能结算原请求。
                let mut stale = cleaned_service(&host);
                if retired {
                    stale.owner = Some(Owner::Host {
                        host_id: host.identity.host_id.clone(),
                        generation: request.expected_generation.clone(),
                    });
                } else {
                    stale.identity.config_fingerprint = "requested".into();
                }
                let dir = storage::registry(&host.home, &stale.identity.service_id).unwrap();
                storage::write(&dir.join("service.json"), &stale).unwrap();
                let mut proof: storage::CleanupReceipt =
                    storage::read(&dir.join("cleanup.json")).unwrap();
                proof.identity = stale.identity.clone();
                proof.owner = stale.owner;
                storage::write(&dir.join("cleanup.json"), &proof).unwrap();
            }
            Io | Before | After | Disconnect => {
                if request.expected_generation != host.identity.generation {
                    assert!(
                        host.admit_ensure(&request, false, None, None)
                            .await
                            .is_err()
                    );
                    continue;
                }
                let (_guard, digest, previous) = host
                    .admit_ensure(&request, false, None, None)
                    .await
                    .unwrap();
                if previous.is_none() {
                    assert!(marked.is_none(), "same ID admitted twice");
                    marked = Some(matches!(action, After | Disconnect));
                    delivered = matches!(action, Disconnect);
                    match action {
                        Io => {
                            host.finish_mutation(
                                &request.request_id,
                                &digest,
                                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)
                                    .into()),
                            )
                            .unwrap_err();
                        }
                        Before => {}
                        After => dispatch(&host, &request),
                        Disconnect => {
                            dispatch(&host, &request);
                            let cause = lost_response(&request.request_id, &mut observed);
                            host.finish_mutation(&request.request_id, &digest, Err(cause.into()))
                                .unwrap_err();
                        }
                        _ => unreachable!(),
                    }
                } else {
                    assert!(marked.is_some());
                }
            }
            Lookup => {}
            Quit if marked.is_some() => {
                let path = wire::operation_path(&host.home, &request.request_id);
                let before = crate::records::fixture::read(&path);
                let stop = host.stop_host(quit(&host)).await.unwrap();
                assert_eq!(stop["state"], "completed");
                assert_eq!(stop["projects"], json!([]));
                assert_eq!(crate::records::fixture::read(&path), before);
                break;
            }
            Quit => continue,
        }
        if let Some(possibly_sent) = marked {
            if matches!(action, Lookup | Late | Rotate | Quit) {
                let receipt = host.reconcile(&request.request_id).await.unwrap().unwrap();
                assert_eq!(
                    receipt["state"],
                    if possibly_sent {
                        "admissionUnknown"
                    } else {
                        "blocked"
                    }
                );
                assert_eq!(receipt["generation"], request.expected_generation);
            }
            host.admission().unwrap();
        }
    }
    assert_eq!(observed.len(), usize::from(delivered));
    assert!(observed.iter().all(|r| r == &request.request_id));
    assert!(storage::project_locks(&registration.data_dir).unwrap() == storage::ProjectLocks::Free);
}
proptest::proptest! {
    #![proptest_config(proptest::test_runner::Config{
        cases:32, failure_persistence:None, rng_seed:proptest::test_runner::RngSeed::Fixed(6201),..Default::default()
    })]
    #[test]
    fn activation_recovery_state_machine(sequence in actions()){
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(trace(sequence));
    }
}
#[tokio::test(flavor = "current_thread")]
async fn disconnected_dispatch_isolated_only_after_original_owner_and_locks_retire() {
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let request = input(&host);
    let mut observed = Vec::new();
    {
        let (_guard, digest, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        dispatch(&host, &request);
        let cause = lost_response(&request.request_id, &mut observed);
        host.finish_mutation(&request.request_id, &digest, Err(cause.into()))
            .unwrap_err();
    }
    assert!(
        host.admit_ensure(&request, false, None, None)
            .await
            .unwrap()
            .2
            .is_some()
    );
    assert_eq!(observed, std::slice::from_ref(&request.request_id));
    let mut stale = cleaned_service(&host);
    stale.owner = Some(host.owner());
    let dir = storage::registry(&host.home, &stale.identity.service_id).unwrap();
    storage::write(&dir.join("service.json"), &stale).unwrap();
    let mut proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json")).unwrap();
    proof.owner = stale.owner;
    storage::write(&dir.join("cleanup.json"), &proof).unwrap();
    host.identity.generation = id();
    let held = storage::open_private(&dir.join("start.lock"), true).unwrap();
    held.try_lock_exclusive().unwrap();
    assert!(host.stop_host(quit(&host)).await.is_err());
    drop(held);
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );
    assert_eq!(
        host.reconcile(&request.request_id).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
}

async fn unpublished_dispatch(host: &mut Host) -> Ensure {
    let request = input(host);
    let registration = host.slots.borrow()["project"].registration.clone();
    let instance = Host::service_id(&registration);
    {
        let (_guard, _, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        host.mark_ensure_dispatch(&request,json!({"owner":host.owner(),"registration":registration,
            "serviceId":instance,"fingerprint":"requested","previousService":null,"components":{"runtime":"runtime-digest"}})).unwrap();
    }
    host.reconcile(&request.request_id).await.unwrap();
    host.identity.generation = id();
    request
}

#[tokio::test(flavor = "current_thread")]
async fn missing_service_registry_stays_absent_through_host_stop() {
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    unpublished_dispatch(&mut host).await;
    let registration = host.slots.borrow()["project"].registration.clone();
    let dir = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
    assert!(!dir.try_exists().unwrap());
    storage::private_dir(&registration.data_dir).unwrap();
    let held = storage::open_private(&registration.data_dir.join("owner.lock"), true).unwrap();
    held.try_lock_exclusive().unwrap();
    assert!(host.stop_host(quit(&host)).await.is_err());
    assert!(!dir.try_exists().unwrap());
    drop(held);
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );
    assert!(!dir.try_exists().unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn unpublished_dispatch_respects_only_current_locks() {
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    let request = unpublished_dispatch(&mut host).await;
    let registration = host.slots.borrow()["project"].registration.clone();
    let instance = Host::service_id(&registration);
    let dir = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&dir).unwrap();
    storage::private_dir(&registration.data_dir).unwrap();
    let socket = storage::control_socket(&dir).unwrap();
    assert!(socket.starts_with(&dir));
    std::os::unix::fs::symlink(dir.join("missing"), &socket).unwrap();
    assert!(!dir.join("start.lock").try_exists().unwrap());
    std::fs::remove_file(socket).unwrap();
    for path in [
        dir.join("start.lock"),
        registration.data_dir.join("service.lock"),
        registration.data_dir.join("owner.lock"),
    ] {
        let guard = storage::open_private(&path, true).unwrap();
        guard.try_lock_exclusive().unwrap();
        assert!(host.stop_host(quit(&host)).await.is_err());
    }
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );
    assert_eq!(
        host.receipt(&request.request_id).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

fn hold_host_lease(host: &mut Host) -> Arc<std::fs::File> {
    storage::private_dir(&host.home.join("host/projects")).unwrap();
    let lease = storage::open_private(&host.home.join("host.lock"), true).unwrap();
    lease.try_lock_exclusive().unwrap();
    let lease = Arc::new(lease);
    host.recovery = recovery_index::Recovery::new(&lease);
    lease
}

async fn proof_fixture(
    root: &std::path::Path,
    grant: Option<bool>,
) -> (Host, String, PathBuf, Arc<std::fs::File>) {
    let mut host = schedules::tests::fixture(root);
    let lease = hold_host_lease(&mut host);
    let request = input(&host);
    let project = host.slots.borrow()["project"].registration.clone();
    let instance = Host::service_id(&project);
    let dir = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&dir).unwrap();
    storage::private_dir(&project.data_dir).unwrap();
    let start = storage::open_private(&dir.join("start.lock"), true).unwrap();
    start.try_lock_exclusive().unwrap();
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&project.data_dir.join(name), true).unwrap();
    }
    let generation = id();
    let mut components = BTreeMap::from([
        (
            "workspace".to_string(),
            storage::digest(&serde_json::to_vec(&project.workspace).unwrap()),
        ),
        ("runtime".to_string(), storage::digest(b"runtime")),
    ]);
    let fingerprint = storage::digest(&serde_json::to_vec(&components).unwrap());
    components.insert("model".into(), storage::digest(b"model"));
    {
        let (_guard, _, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        host.mark_ensure_dispatch(
            &request,
            json!({"owner":host.owner(),"registration":project,"serviceId":instance,
            "fingerprint":fingerprint,"previousService":null,"components":components}),
        )
        .unwrap();
        if let Some(granted) = grant {
            host.launch_handoff(&request.request_id, &generation, false)
                .unwrap();
            if granted {
                host.launch_handoff(&request.request_id, &generation, true)
                    .unwrap();
                storage::write(
                    &dir.join("cleanup.json"),
                    &storage::CleanupReceipt {
                        version: VERSION,
                        owner: Some(host.owner()),
                        components,
                        cleanup_confirmed: true,
                        identity: areal_protocol::service::Identity {
                            protocol_version: VERSION,
                            service_id: instance,
                            generation,
                            workspace: project.workspace,
                            data_dir: project.data_dir,
                            config_fingerprint: fingerprint,
                        },
                    },
                )
                .unwrap();
            }
        }
    }
    drop(start);
    host.identity.generation = id();
    host.reconcile(&request.request_id).await.unwrap();
    (host, request.request_id, dir, lease)
}

fn startup_cleanup_from_operation(op: &Operation, request_id: &str) -> storage::StartupCleanup {
    let registration: ProjectRegistration =
        serde_json::from_value(op.evidence["registration"].clone()).unwrap();
    let handoff = &op.evidence["launchHandoff"];
    let identity = areal_protocol::service::Identity {
        protocol_version: VERSION,
        service_id: handoff["serviceId"].as_str().unwrap().into(),
        generation: handoff["serviceGeneration"].as_str().unwrap().into(),
        workspace: registration.workspace,
        data_dir: registration.data_dir,
        config_fingerprint: op.evidence["fingerprint"].as_str().unwrap().into(),
    };
    storage::StartupCleanup {
        version: VERSION,
        request_id: request_id.into(),
        identity,
        owner: Some(serde_json::from_value(op.evidence["owner"].clone()).unwrap()),
        components: serde_json::from_value(op.evidence["components"].clone()).unwrap(),
        child_exit_confirmed: true,
        cleanup_confirmed: true,
    }
}

fn write_startup_cleanup(dir: &std::path::Path, op: &Operation, request_id: &str) {
    storage::write(
        &dir.join("startup-cleanup.json"),
        &startup_cleanup_from_operation(op, request_id),
    )
    .unwrap();
}

fn sibling_slot(host: &Host, project_id: &str) -> Slot {
    let mut registration = host.slots.borrow()["project"].registration.clone();
    registration.project_id = project_id.into();
    Slot::imported(registration)
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_a_same_generation_cleanup_keeps_blocked_receipt_and_stop_completes() {
    let root = tempfile::tempdir().unwrap();
    let (mut host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    host.identity.generation = op.receipt["generation"].as_str().unwrap().into();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    host.slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .uncertain_start = true;

    host.reconcile(&request).await.unwrap();
    let digest = op.digest.clone();
    let _ = host.finish_mutation(
        &request,
        &digest,
        Err(error("internalError", "late ensure failure")),
    );
    host.slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .uncertain_start = false;
    let receipt = host.receipt(&request).unwrap().unwrap().receipt;
    assert_eq!(receipt["state"], "blocked");
    assert_eq!(receipt["error"]["code"], "activationInterrupted");
    let (uncertain_start, writer_none) = {
        let slots = host.slots.borrow();
        (
            slots["project"].uncertain_start,
            slots["project"].writer.is_none(),
        )
    };
    assert!(!uncertain_start);
    assert!(writer_none);
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );

    let root = tempfile::tempdir().unwrap();
    let (host, request, _dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let (writer, lifetime) = OwnerLifetime::pair().unwrap();
    let lifetime = Rc::new(lifetime);
    let mut previous = cleaned_service(&host);
    previous.state = State::Ready;
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.state = "ready".into();
        slot.writer = Some(writer);
        slot.lifetime = Some(lifetime.clone());
        slot.service = Some(previous);
    }
    let path = wire::operation_path(&host.home, &request);
    let op: Operation = crate::records::read(&path).unwrap();
    let digest = op.digest.clone();
    let _ = host.finish_mutation(
        &request,
        &digest,
        Err(error("internalError", "failed re-activation")),
    );
    let slot = host.slots.borrow();
    assert!(slot["project"].writer.is_some());
    assert!(slot["project"].lifetime.is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_b_cross_project_cleanup_reconciles_under_write_lock() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let sibling = sibling_slot(&host, "sibling");
    let registration = sibling.registration.clone();
    host.slots.borrow_mut().insert("sibling".into(), sibling);
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["projectId"] = json!("sibling");
    op.evidence["registration"] = serde_json::to_value(&registration).unwrap();
    op.evidence["serviceId"] = json!(Host::service_id(&registration));
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);

    let result = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(result["state"], "completed", "{result}");
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_b_inflight_related_ensure_is_never_reconciled_or_bypassed() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, _dir, _lease) = proof_fixture(root.path(), Some(false)).await;
    let sibling = sibling_slot(&host, "sibling");
    let registration = sibling.registration.clone();
    host.slots.borrow_mut().insert("sibling".into(), sibling);
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["projectId"] = json!("sibling");
    op.evidence["registration"] = serde_json::to_value(&registration).unwrap();
    op.evidence["serviceId"] = json!(Host::service_id(&registration));
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    let _live = host.install_scoped_live_ensure("sibling", &id()).unwrap();

    let stopped = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stopped["state"], "blocked", "{stopped}");
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
    let admission = host.admit_ensure(&input(&host), false, None, None).await;
    assert!(admission.is_err());
    let error = admission.unwrap_err();
    assert!(error.to_string().contains("admissionUnknown"));
    assert!(host.slots.borrow()["sibling"].live_ensure.is_some());
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_b_removed_related_target_is_skipped_without_project_not_found() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, _dir, _lease) = proof_fixture(root.path(), Some(false)).await;
    let mut registration = host.slots.borrow()["project"].registration.clone();
    registration.project_id = "removed".into();
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["projectId"] = json!("removed");
    op.evidence["registration"] = serde_json::to_value(&registration).unwrap();
    op.evidence["serviceId"] = json!(Host::service_id(&registration));
    crate::records::write(&path, &op).unwrap();

    let admission = host.admit_ensure(&input(&host), false, None, None).await;
    assert!(admission.unwrap().2.is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_c_stopped_previous_generation_reconciles_new_startup_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    let mut previous = cleaned_service(&host);
    previous.owner = Some(serde_json::from_value(op.evidence["owner"].clone()).unwrap());
    previous.state = State::Stopped;
    storage::write(&dir.join("service.json"), &previous).unwrap();
    op.evidence["previousService"] = serde_json::to_value(&previous).unwrap();
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);

    assert_eq!(
        host.reconcile(&request).await.unwrap().unwrap()["state"],
        "blocked"
    );
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_c_corrupt_startup_cleanup_fails_closed_and_start_lock_blocks() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    for case in ["corrupt", "symlink", "badMode"] {
        let root = tempfile::tempdir().unwrap();
        let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
        let path = wire::operation_path(&host.home, &request);
        let mut op: Operation = crate::records::read(&path).unwrap();
        op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
        crate::records::write(&path, &op).unwrap();
        std::fs::remove_file(dir.join("cleanup.json")).unwrap();
        write_startup_cleanup(&dir, &op, &request);
        match case {
            "corrupt" => std::fs::write(dir.join("startup-cleanup.json"), b"{").unwrap(),
            "symlink" => {
                let proof = dir.join("proof.json");
                std::fs::rename(dir.join("startup-cleanup.json"), &proof).unwrap();
                symlink(&proof, dir.join("startup-cleanup.json")).unwrap();
            }
            "badMode" => std::fs::set_permissions(
                dir.join("startup-cleanup.json"),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap(),
            _ => unreachable!(),
        }
        let reconciled = host.reconcile(&request).await.unwrap().unwrap();
        assert_eq!(reconciled["state"], "admissionUnknown", "{case}");
        let stopped = host.stop_host(quit(&host)).await.unwrap();
        assert_eq!(stopped["state"], "completed", "{case}: {stopped}");
    }

    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);
    let held = storage::open_private(&dir.join("start.lock"), false).unwrap();
    held.try_lock_exclusive().unwrap();
    assert_eq!(
        host.reconcile(&request).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
    assert!(host.stop_host(quit(&host)).await.is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn handoff_evidence_cannot_retire_an_unknown_original_or_block_new_stop() {
    for grant in [None, Some(false), Some(true)] {
        let root = tempfile::tempdir().unwrap();
        let (host, request, _, _lease) = proof_fixture(root.path(), grant).await;
        let path = wire::operation_path(&host.home, &request);
        let bytes = crate::records::fixture::read(&path);
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "completed"
        );
        assert_eq!(crate::records::fixture::read(&path), bytes);
        assert!(!host.home.join("host/retirements").exists());
        assert_eq!(
            host.receipt(&request).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn startup_cleanup_proof_reconciles_prepublication_failure() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    let identity = areal_protocol::service::Identity {
        protocol_version: VERSION,
        service_id: op.evidence["serviceId"].as_str().unwrap().into(),
        generation: op.evidence["launchHandoff"]["serviceGeneration"]
            .as_str()
            .unwrap()
            .into(),
        workspace: serde_json::from_value(op.evidence["registration"]["workspace"].clone())
            .unwrap(),
        data_dir: serde_json::from_value(op.evidence["registration"]["dataDir"].clone()).unwrap(),
        config_fingerprint: op.evidence["fingerprint"].as_str().unwrap().into(),
    };
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    storage::write(
        &dir.join("startup-cleanup.json"),
        &storage::StartupCleanup {
            version: VERSION,
            request_id: request.clone(),
            identity,
            owner: Some(serde_json::from_value(op.evidence["owner"].clone()).unwrap()),
            components: serde_json::from_value(op.evidence["components"].clone()).unwrap(),
            child_exit_confirmed: true,
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    assert!(host.verified_startup_cleanup(&op, "project").unwrap());
    host.reconcile(&request).await.unwrap();
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "blocked"
    );
    let stop = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stop["state"], "completed", "{stop}");

    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let op: Operation = crate::records::read(&path).unwrap();
    let identity = areal_protocol::service::Identity {
        protocol_version: VERSION,
        service_id: op.evidence["serviceId"].as_str().unwrap().into(),
        generation: op.evidence["launchHandoff"]["serviceGeneration"]
            .as_str()
            .unwrap()
            .into(),
        workspace: serde_json::from_value(op.evidence["registration"]["workspace"].clone())
            .unwrap(),
        data_dir: serde_json::from_value(op.evidence["registration"]["dataDir"].clone()).unwrap(),
        config_fingerprint: op.evidence["fingerprint"].as_str().unwrap().into(),
    };
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    storage::write(
        &dir.join("startup-cleanup.json"),
        &storage::StartupCleanup {
            version: VERSION,
            request_id: uuid::Uuid::new_v4().to_string(),
            identity,
            owner: Some(serde_json::from_value(op.evidence["owner"].clone()).unwrap()),
            components: serde_json::from_value(op.evidence["components"].clone()).unwrap(),
            child_exit_confirmed: true,
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    host.reconcile(&request).await.unwrap();
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );

    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let op: Operation = crate::records::read(&path).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    storage::write(
        &dir.join("startup-cleanup.json"),
        &storage::StartupCleanup {
            version: VERSION,
            request_id: request,
            identity: areal_protocol::service::Identity {
                protocol_version: VERSION,
                service_id: op.evidence["serviceId"].as_str().unwrap().into(),
                generation: op.evidence["launchHandoff"]["serviceGeneration"]
                    .as_str()
                    .unwrap()
                    .into(),
                workspace: serde_json::from_value(op.evidence["registration"]["workspace"].clone())
                    .unwrap(),
                data_dir: serde_json::from_value(op.evidence["registration"]["dataDir"].clone())
                    .unwrap(),
                config_fingerprint: op.evidence["fingerprint"].as_str().unwrap().into(),
            },
            owner: Some(serde_json::from_value(op.evidence["owner"].clone()).unwrap()),
            components: serde_json::from_value(op.evidence["components"].clone()).unwrap(),
            child_exit_confirmed: true,
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    let stop = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stop["state"], "completed", "{stop}");
}

#[tokio::test(flavor = "current_thread")]
async fn missing_descriptor_does_not_require_historical_cleanup_proof() {
    for case in [
        "missing",
        "differentGeneration",
        "cleanupFalse",
        "wrongOwner",
        "wrongComponents",
        "audit",
    ] {
        let root = tempfile::tempdir().unwrap();
        let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
        let cleanup = dir.join("cleanup.json");
        let mut p: storage::CleanupReceipt = storage::read(&cleanup).unwrap();
        match case {
            "missing" => std::fs::remove_file(&cleanup).unwrap(),
            "audit" => storage::write(&host.home.join("host/retirements"), &json!({})).unwrap(),
            _ => {
                match case {
                    "differentGeneration" => p.identity.generation = id(),
                    "wrongOwner" => p.owner = Some(host.owner()),
                    "wrongComponents" => p.components.clear(),
                    _ => p.cleanup_confirmed = false,
                }
                storage::write(&cleanup, &p).unwrap();
            }
        }
        let path = wire::operation_path(&host.home, &request);
        let before = crate::records::fixture::read(&path);
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "completed",
            "{case}"
        );
        assert_eq!(crate::records::fixture::read(&path), before);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn cold_dispatch_keeps_original_result_but_releases_project_and_alias() {
    let root = tempfile::tempdir().unwrap();
    let (mut host, request, _, lease) = proof_fixture(root.path(), None).await;
    let path = wire::operation_path(&host.home, &request);
    crate::records::fixture::seed(&path, &crate::records::fixture::read(&path), 90000);
    host.recovery = recovery_index::Recovery::new(&lease);

    let mut alias = host.slots.borrow()["project"].registration.clone();
    alias.project_id = "alias".into();
    alias.data_dir = host.home.join("alias-data");
    host.slots
        .borrow_mut()
        .insert("alias".into(), Slot::imported(alias));
    assert_eq!(
        host.reconcile(&request).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
    for id in ["project", "alias"] {
        let mut ensure = input(&host);
        ensure.project_id = id.into();
        let (_guard, _, prior) = host.admit_ensure(&ensure, false, None, None).await.unwrap();
        assert!(prior.is_none());
    }
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "completed"
    );
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn independent_stop_does_not_borrow_crash_or_completed_stop_evidence() {
    for crash in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let (host, original, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
        let cleanup = dir.join("cleanup.json");
        let p: storage::CleanupReceipt = storage::read(&cleanup).unwrap();
        std::fs::remove_file(&cleanup).unwrap();
        if crash {
            storage::write(
                &dir.join("crash.json"),
                &storage::CrashReceipt {
                    version: VERSION,
                    unexpected_core_exit: true,
                    identity: p.identity,
                    owner: p.owner,
                    components: p.components,
                    cleanup_confirmed: true,
                },
            )
            .unwrap();
        } else {
            storage::write(&dir.join("components.json"), &p.components).unwrap();
            storage::write_stop_receipt(
                &dir,
                &storage::StopReceipt {
                    operation: StopOperation {
                        version: VERSION,
                        request_id: id(),
                        service_id: p.identity.service_id.clone(),
                        generation: p.identity.generation.clone(),
                        cancel: false,
                        state: StopOperationState::Completed,
                        message: None,
                        lifecycle: None,
                    },
                    service: Service {
                        identity: p.identity,
                        owner: p.owner,
                        endpoint: String::new(),
                        web_url: String::new(),
                        auth_file: dir.join("auth.json"),
                        log_file: dir.join("host.log"),
                        host_pid: 1,
                        core_pid: 1,
                        state: State::Stopped,
                    },
                    cleanup_confirmed: true,
                },
            )
            .unwrap();
        };
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "completed"
        );
        assert!(!host.home.join("host/retirements").exists());
        assert_eq!(
            host.receipt(&original).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_pointer_cannot_block_stop_or_release_a_writer_or_resume_schedules() {
    for corrupt in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let (host, _, _, _lease) = proof_fixture(root.path(), Some(false)).await;
        for name in ["q", "r"] {
            let mut reg = host.slots.borrow()["project"].registration.clone();
            reg.project_id = name.into();
            reg.workspace = root.path().join(name);
            std::fs::create_dir(&reg.workspace).unwrap();
            reg.data_dir = host.home.join(name);
            host.slots
                .borrow_mut()
                .insert(name.into(), Slot::imported(reg));
        }
        host.schedules.suppress("r", true).unwrap();
        if corrupt {
            storage::write(&host.home.join("host/stop.json"), &json!({"invalid":true})).unwrap();
            assert_eq!(
                host.stop_host(quit(&host)).await.unwrap()["state"],
                "completed"
            );
            assert!(!host.home.join("host/retirements").exists());
        } else {
            let (writer, _lifetime) = OwnerLifetime::pair().unwrap();
            host.slots.borrow_mut().get_mut("q").unwrap().writer = Some(writer);
            let receipt = host.stop_host(quit(&host)).await.unwrap();
            assert_eq!(receipt["state"], "settlementIncomplete");
            assert!(!host.home.join("host/retirements").exists());
            assert_eq!(
                host.project_stop_diagnostic("host.stop", receipt).unwrap()["stopDiagnostic"]["category"],
                "globalStopPending"
            );
        }
        assert!(host.schedules.suppressed("r"));
        assert!(!host.schedules.has_request("r"));
    }
}

#[tokio::test(flavor = "current_thread")]
async fn multiple_dispatches_on_one_project_keep_independent_receipts() {
    let root = tempfile::tempdir().unwrap();
    let (host, first, _, _lease) = proof_fixture(root.path(), Some(false)).await;
    let mut op = host.receipt(&first).unwrap().unwrap();
    let second = id();
    op.receipt["requestId"] = json!(second);
    op.evidence["launchHandoff"]["requestId"] = json!(second);
    op.evidence["launchHandoff"]["serviceGeneration"] = json!(id());
    op.digest = storage::digest(second.as_bytes());
    host.write_operation(&second, &op).unwrap();
    let stop = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stop["state"], "completed", "{stop}");
    assert!(!host.home.join("host/retirements").exists());
    for id in [first, second] {
        assert_eq!(
            host.receipt(&id).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core、Runtime 与服务监督进程，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn real_launch_handoff_binds_cleanup_across_host_generations() {
    let temp = tempfile::tempdir_in("/tmp").unwrap();
    let root = temp.path().canonicalize().unwrap();
    let home = root.join("h");
    let workspace = root.join("p");
    storage::private_dir(&workspace).unwrap();
    let config = root.join("config.toml");
    std::fs::write(
        &config,
        r#"schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://127.0.0.1:9"
"#,
    )
    .unwrap();
    let bin = PathBuf::from(std::env::var_os("AREAL_CORE_BIN").unwrap());
    let start = async || {
        let task = tokio::task::spawn_local(run_local(RunOptions {
            home: home.clone(),
            bin_dir: bin.parent().unwrap().into(),
        }));
        let client = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client.with_stop_blockers();
                }
                assert!(!task.is_finished());
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        (task, client)
    };
    tokio::task::LocalSet::new()
        .run_until(async {
            let (task, client) = start().await;
            let reg = ProjectRegistration {
                project_id: "p".into(),
                workspace: workspace.clone(),
                data_dir: root.join("d"),
                source: ProjectSource::Cli,
                default_binding: false,
            };
            client.register(&id(), reg.clone()).await.unwrap();
            let original = id();
            let inputs = LaunchInputs {
                workspace: workspace.clone(),
                cwd: workspace.clone(),
                config_home: home.clone(),
                homedir: Some(root.clone()),
                config_path: Some(config),
                deployment_path: None,
                schedule_preparation: None,
                environment: BTreeMap::new(),
                credential_names: vec![],
                options: Default::default(),
            };
            let ready = client
                .ensure(&original, "p", Some(inputs), BTreeMap::new())
                .await
                .unwrap()
                .service
                .unwrap();
            let path = wire::operation_path(&home, &original);
            let mut op: Operation = crate::records::read(&path).unwrap();
            let handoff = &op.evidence["launchHandoff"];
            assert_eq!(handoff["state"], "granted");
            assert_eq!(handoff["serviceGeneration"], ready.identity.generation);
            assert!(handoff["pins"].is_object());
            let old = client.identity().generation.clone();
            let stopped = client
                .stop(&id(), &old, StopStrategy::IfIdle)
                .await
                .unwrap();
            assert_eq!(stopped["state"], "completed", "{stopped}");
            assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
            assert!(storage::available(&home.join("host.lock")).unwrap());
            let dir = storage::registry(&home, &ready.identity.service_id).unwrap();
            let child = stopped["projects"][0]["requestId"].as_str().unwrap();
            let cleanup = storage::read_stop_receipt(&dir, child).unwrap().unwrap();
            assert!(cleanup.cleanup_confirmed);
            assert_eq!(cleanup.service.identity, ready.identity);
            assert_eq!(cleanup.service.owner, ready.owner);
            // Simulate a lost reply using the actual durable child evidence.
            let mut lost = stopped.clone();
            lost["state"] = json!("admissionUnknown");
            lost["projects"][0]["receipt"] = Value::Null;
            let lease = storage::open_private(&reg.data_dir.join("service.lock"), false).unwrap();
            fs2::FileExt::try_lock_exclusive(&lease).unwrap();
            observe_stop_children(&home, &mut lost).unwrap();
            assert!(lost["projects"][0]["receipt"].is_null());
            drop(lease);
            observe_stop_children(&home, &mut lost).unwrap();
            assert_eq!(
                lost["projects"][0]["receipt"],
                stopped["projects"][0]["receipt"]
            );
            assert_eq!(lost["state"], "admissionUnknown");
            // 只注入描述符和业务结果丢失。交接凭证、锁、清理回执均来自实际启动和退出。
            std::fs::rename(dir.join("service.json"), root.join("saved-service.json")).unwrap();
            op.receipt.as_object_mut().unwrap().remove("result");
            op.receipt["state"] = json!("admissionUnknown");
            crate::records::write(&path, &op).unwrap();
            let before = crate::records::fixture::read(&path);
            let (task, client) = start().await;
            assert_ne!(client.identity().generation, old);
            assert_eq!(
                client.operation(&original).await.unwrap().unwrap()["state"],
                "admissionUnknown"
            );
            let stop = id();
            let result = client
                .stop(&stop, &client.identity().generation, StopStrategy::IfIdle)
                .await
                .unwrap();
            assert_eq!(result["state"], "completed", "{result}");
            assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
            assert!(storage::available(&home.join("host.lock")).unwrap());
            assert!(!home.join("host/retirements").exists());
            assert_eq!(crate::records::fixture::read(&path), before);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn legacy_pending_audit_cannot_be_finished_by_reading_it() {
    let root = tempfile::tempdir().unwrap();
    let (host, original, dir, _lease) = proof_fixture(root.path(), Some(false)).await;
    let op = host.receipt(&original).unwrap().unwrap();
    let stop = quit(&host);
    let id = &stop.request_id;
    let (digest, _) = host.accepted(id, "host.stop", &stop, "").unwrap();
    let receipt = json!({"version":VERSION,"requestId":id,"generation":host.identity.generation,
        "hostId":host.identity.host_id,"strategy":"ifIdle","state":"acceptedPending",
        "projects":[{"projectId":"q","dispatch":"started","receipt":{"state":"completed"}}],
        "localRelay":{"state":"acceptedPending"}});
    host.write_operation(
        id,
        &Operation {
            digest,
            receipt: receipt.clone(),
            evidence: json!({"retirementPending":[["project",original,storage::digest(&serde_json::to_vec(&op).unwrap())]]}),
        },
    )
    .unwrap();
    host.publish_host_stop(&receipt).unwrap();
    let late = storage::open_private(&dir.join("start.lock"), false).unwrap();
    late.try_lock_exclusive().unwrap();
    assert_eq!(
        host.reconcile(id).await.unwrap().unwrap()["state"],
        "acceptedPending"
    );
    assert!(!host.home.join("host/retirements").exists());
    drop(late);
    assert_eq!(host.reconcile(id).await.unwrap().unwrap(), receipt);
    assert!(host.admission().is_err());
    assert_eq!(
        host.receipt(&original).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn replaced_host_lock_still_blocks_shutdown() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (mut host, _, _, _lease) = proof_fixture(root.path(), None).await;
    lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    host.stop_admission.inventory_required = true;
    let lock = host.home.join("host.lock");
    std::fs::rename(&lock, host.home.join("old.lock"))?;
    storage::open_private(&lock, true)?;
    assert!(host.stop_host(quit(&host)).await.is_err());
    assert!(host.stop.borrow().is_none());
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn v2_stop_rechecks_granted_dispatch_with_only_stopped_predecessor() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir()?;
    let (mut host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let cleanup_path = dir.join("cleanup.json");
    let cleanup: storage::CleanupReceipt = storage::read(&cleanup_path)?;
    let mut previous = cleaned_service(&host);
    storage::write(&cleanup_path, &cleanup)?;
    storage::write(
        &dir.join("components.json"),
        &json!({"runtime":"predecessor"}),
    )?;
    previous.host_pid = i32::MAX as u32;
    previous.core_pid = i32::MAX as u32 - 1;
    let reg = host.slots.borrow()["project"].registration.clone();
    crate::records::write(&host.record_path("project"), &reg)?;
    storage::write(&dir.join("service.json"), &previous)?;
    std::fs::set_permissions(&reg.data_dir, std::fs::Permissions::from_mode(0o755))?;
    storage::write(&reg.data_dir.join("service-workspace"), &reg.workspace)?;
    lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    host.stop_admission.inventory_required = true;
    let mut op = host.receipt(&request)?.unwrap();
    op.evidence["origin"] = json!("activation");
    op.evidence["previousService"] = json!(previous);
    assert!(op.evidence.get("continuousLaunch").is_none());
    assert_eq!(op.evidence["launchHandoff"]["state"], "granted");
    let path = wire::operation_path(&host.home, &request);
    host.write_operation(&request, &op)?;
    let bytes = crate::records::fixture::read(&path);
    for lock in [
        dir.join("start.lock"),
        reg.data_dir.join("service.lock"),
        reg.data_dir.join("owner.lock"),
    ] {
        let held = storage::open_private(&lock, false)?;
        held.try_lock_exclusive()?;
        assert!(host.stop_host(quit(&host)).await.is_err());
        assert!(!storage::available(&lock)?);
    }
    let mut wrong = json!(cleanup);
    wrong["identity"]["generation"] = json!(id());
    storage::write(&cleanup_path, &wrong)?;

    let stopped = host.stop_host(quit(&host)).await?;
    assert_eq!(stopped["state"], "completed", "{stopped}");
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

fn post_cutover_host(root: &std::path::Path) -> Result<(Host, PathBuf)> {
    let host = schedules::tests::fixture(root);
    let mut targets = vec![];
    for project in ["project", "peer"] {
        let new = ProjectRegistration {
            project_id: project.into(),
            data_dir: host.home.join("projects").join(project).join("state"),
            ..host.slots.borrow()["project"].registration.clone()
        };
        host.slots
            .borrow_mut()
            .insert(project.into(), Slot::imported(new.clone()));
        let old = ProjectRegistration {
            data_dir: host.home.join("old").join(project),
            ..new.clone()
        };
        let instance = Host::service_id(&old);
        targets.push(json!({"projectId":project,"serviceId":instance,"serviceGeneration":id(),"requestId":id(),"dispatch":"started","receipt":{"state":"admissionUnknown"}}));
    }
    storage::open_private(&host.home.join("host.lock"), true)?;
    lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    let original = id();
    let path = wire::operation_path(&host.home, &original);
    crate::records::write(
        &path,
        &Operation {
            digest: "fixture".into(),
            receipt: json!({"version":VERSION,"hostId":host.identity.host_id,"generation":id(),"strategy":"ifIdle","requestId":original,"state":"admissionUnknown","projects":targets}),
            evidence: Value::Null,
        },
    )?;
    Ok((host, path))
}

pub(in crate::server) fn seed_dead_host_stop(host: &Host) -> Result<Operation> {
    let original = id();
    let previous = id();
    let target = |project: &str| {
        json!({
            "projectId":project,"serviceId":Host::data_service_id(&host.home.join("old").join(project)),"serviceGeneration":id(),"requestId":id(),
            "dispatch":"started","receipt":{"state":"admissionUnknown"}
        })
    };
    let op = Operation {
        digest: "fixture".into(),
        receipt: json!({"version":VERSION,"hostId":host.identity.host_id,"generation":previous,
            "requestId":original,"strategy":"ifIdle","state":"admissionUnknown",
            "projects":[target("project"),target("removed")]}),
        evidence: Value::Null,
    };
    host.write_operation(&original, &op)?;
    Ok(op)
}

#[tokio::test(flavor = "current_thread")]
async fn dead_host_stop_is_history_for_activation_and_idle_shutdown() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    host.stop_admission.inventory_required = true;
    lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    let op = seed_dead_host_stop(&host)?;
    let original = op.receipt["requestId"].as_str().unwrap();
    let path = wire::operation_path(&host.home, original);
    let bytes = crate::records::fixture::read(&path);
    assert!(host.home.join("host/host.db").is_file());
    assert!(!storage::available(&host.home.join("host.lock"))?);
    let saved = host.read_operation(original)?.unwrap();
    assert_eq!(saved.receipt, op.receipt);
    assert_eq!(
        saved.evidence["stopTombstone"]["boot_uuid"],
        op.receipt["generation"]
    );
    assert_eq!(
        saved.evidence["stopTombstone"]["outcome"],
        "unknown_historical"
    );
    let view = host.lifecycle_response("host.operation", json!({"operation":saved.receipt}));
    let view = &view["operation"];
    assert_eq!(view["operationOutcome"], "unknown_historical");
    assert_eq!(view["observationGeneration"], host.identity.generation);
    assert_eq!(view["blocksLifecycle"], false);
    assert_eq!(view["blockScope"], "none");
    assert_eq!(view["livePhase"], "idle");
    host.admission()?;
    assert_eq!(crate::records::fixture::read(&path), bytes);
    let stopped = host.stop_host(quit(&host)).await?;
    assert_eq!(stopped["state"], "completed", "{stopped}");
    assert_eq!(stopped["generation"], host.identity.generation);
    assert_ne!(stopped["requestId"], original);
    assert_eq!(stopped["projects"], json!([]));
    assert_eq!(crate::records::fixture::read(&path), bytes);
    let historical = host.reconcile(original).await?.unwrap();
    assert_eq!(historical["state"], "admissionUnknown");
    assert_eq!(historical["generation"], op.receipt["generation"]);
    assert_eq!(historical["requestId"], original);
    for target in historical["projects"].as_array().unwrap() {
        assert_eq!(target["receipt"]["state"], "admissionUnknown");
        assert!(!storage::registry(&host.home, target["serviceId"].as_str().unwrap())?.exists());
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn receipt_identity_alone_never_creates_a_live_stop() -> Result<()> {
    for case in ["current", "sameUuid", "foreign", "invalid", "otherMethod"] {
        let root = tempfile::tempdir()?;
        let (mut host, path) = post_cutover_host(root.path())?;
        let _lease = hold_host_lease(&mut host);
        host.stop_admission.inventory_required = true;
        let mut op: Operation = crate::records::read(&path)?;
        let original = op.receipt["requestId"].as_str().unwrap().to_owned();
        match case {
            "current" => op.receipt["generation"] = json!(host.identity.generation),
            "sameUuid" => {
                op.receipt["generation"] = json!(host.identity.generation.replace('-', ""))
            }
            "foreign" => op.receipt["hostId"] = json!(id()),
            "invalid" => op.receipt["generation"] = json!("invalid"),
            _ => op.receipt["method"] = json!("another.operation"),
        }
        host.write_operation(&original, &op)?;
        let bytes = crate::records::fixture::read(&path);
        host.admission()?;
        let stop = host.stop_host(quit(&host)).await?;
        assert_eq!(stop["state"], "completed", "{case}");
        assert_eq!(crate::records::fixture::read(&path), bytes);
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn dead_host_stop_never_releases_current_project_locks() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (mut host, path) = post_cutover_host(root.path())?;
    let _lease = hold_host_lease(&mut host);
    host.stop_admission.inventory_required = true;
    let bytes = crate::records::fixture::read(&path);
    let current = host.slots.borrow()["project"].registration.clone();
    let registry = storage::registry(&host.home, &Host::service_id(&current))?;
    for lock in [
        registry.join("start.lock"),
        current.data_dir.join("service.lock"),
        current.data_dir.join("owner.lock"),
    ] {
        let external = storage::open_private(&lock, false)?;
        external.try_lock_exclusive()?;
        let request = quit(&host);
        let request_id = request.request_id.clone();
        let error = host.stop_host(request).await.unwrap_err();
        assert!(
            error.to_string().contains("unidentified project owner"),
            "{error:#}"
        );
        assert!(!storage::available(&lock)?);
        assert!(host.receipt(&request_id)?.is_none());
        assert!(host.stop.borrow().is_none());
        assert_eq!(crate::records::fixture::read(&path), bytes);
        host.admission()?;
    }
    let stop = host.stop_host(quit(&host)).await?;
    assert_eq!(stop["state"], "completed");
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn post_cutover_real_project_activate() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(run_post_cutover_activation("project", true)))
        .await
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn post_cutover_real_peer_launch_and_stop() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(run_post_cutover_activation("peer", true)))
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn active_engine_turn_survives_idle_stop_after_dirty_restart() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(run_post_cutover_activation("project", false)))
        .await
}

async fn run_post_cutover_activation(project: &str, bundled_runtime: bool) -> Result<()> {
    let root = tempfile::tempdir_in("/tmp")?;
    let (mut host, path) = post_cutover_host(root.path())?;
    let _lease = hold_host_lease(&mut host);
    let bytes = crate::records::fixture::read(&path);
    host.bin = if bundled_runtime {
        let bin = PathBuf::from(std::env::var_os("AREAL_CORE_BIN").unwrap());
        bin.parent().unwrap().canonicalize()?
    } else {
        super::embedded_engine_bin(root.path())?.canonicalize()?
    };
    let host = Rc::new(host);
    let provider = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    write_activation_inputs(&host, project, provider.local_addr()?.port())?;
    let runner = tokio::task::spawn_local(schedule_connection::run(host.clone()));
    let mut session = gateway_owner::LocalSession::new(host.clone(), id())?;
    session.set_activation_errors(true);
    if project == "project" {
        fail_cold_activation(&host).await?;
    }
    let request = json!({"id":"activate","method":"project.activate","params":{},"context":{"projectId":project}});
    let mut changes = host.changes.subscribe();
    let activated = {
        let activation = session.request(&request);
        tokio::pin!(activation);
        if project == "peer" {
            loop {
                tokio::select! {
                    result = &mut activation => anyhow::bail!("missed peer launch: {result:?}"),
                    changed = changes.changed() => changed?,
                }
                if host.slots.borrow()["peer"].state == "starting" {
                    break;
                }
            }
            assert!(host.gate("peer")?.try_write_owned().is_err());
            // 真实启动在第一次让出执行权前已安装 writer，但服务仍未就绪。
            assert!(host.slots.borrow()["peer"].writer.is_some());
            assert!(host.ready_generation("peer").is_none());
            let _project = host.gate("project")?.write_owned().await;
            assert!(host.stop_admission.busy());
        }
        activation.await?
    };
    assert_eq!(activated["state"], "ready", "{activated}");
    assert_eq!(
        activated["serviceGeneration"],
        host.ready_generation(project).unwrap()
    );
    host.admission()?;
    let active = host.slots.borrow()[project].service.clone().unwrap();
    assert_eq!(active.identity.generation, activated["serviceGeneration"]);
    assert!(areal_local_service::engine(&active).is_ok());
    assert!(!storage::available(
        &active.identity.data_dir.join("service.lock")
    )?);
    if project == "project" {
        // The idle peer sorts first. A refused stop must leave it running too.
        write_activation_inputs(&host, "peer", provider.local_addr()?.port())?;
        let peer = session.request(&json!({"id":"peer","method":"project.activate","params":{},"context":{"projectId":"peer"}})).await?;
        assert_eq!(peer["state"], "ready", "{peer}");
        Box::pin(assert_busy_engine_survives_idle_stop(
            &host, &active, provider,
        ))
        .await?;
        assert_eq!(
            peer["serviceGeneration"],
            host.ready_generation("peer").unwrap()
        );
    }
    let mut stop = quit(&host);
    stop.project_id = Some(project.into());
    stop.service_generation = host.ready_generation(project);
    stop.suppress_scheduling = false;
    let stopped = host.stop_project(stop).await?;
    assert_eq!(stopped["state"], "completed", "{stopped}");
    let service_id = Host::service_id(&host.slots.borrow()[project].registration);
    let service: Service =
        storage::read(&storage::registry(&host.home, &service_id)?.join("service.json"))?;
    assert_eq!(service.state, State::Stopped);
    assert_eq!(service.host_pid, std::process::id());
    assert_eq!(service.core_pid, std::process::id());
    assert_eq!(service.identity.generation, activated["serviceGeneration"]);
    assert!(areal_local_service::engine(&active).is_err());
    assert!(storage::available(
        &active.identity.data_dir.join("service.lock")
    )?);
    if project == "project" {
        let mut retry = request.clone();
        retry["id"] = json!("reactivate");
        let ready = session.request(&retry).await?;
        assert_eq!(ready["state"], "ready", "{ready}");
        assert_ne!(ready["serviceGeneration"], activated["serviceGeneration"]);
        assert_eq!(
            ready["serviceGeneration"],
            host.ready_generation(project).unwrap()
        );
    }
    assert_eq!(crate::records::fixture::read(&path), bytes);
    let stopped = host.stop_host(quit(&host)).await?;
    assert_eq!(stopped["state"], "completed", "{stopped}");
    assert_eq!(crate::records::fixture::read(&path), bytes);
    let old: Operation = crate::records::read(&path)?;
    let original = old.receipt["requestId"].as_str().unwrap();
    assert_eq!(
        host.reconcile(original).await?.unwrap()["state"],
        "admissionUnknown"
    );
    runner.abort();
    Ok(())
}

// Hold a real model request open until the idle stop has returned. Only an explicit
// interrupt may end this turn, even with an unresolved stop from the previous boot.
async fn assert_busy_engine_survives_idle_stop(
    host: &Host,
    service: &Service,
    provider: tokio::net::TcpListener,
) -> Result<()> {
    use areal_local_service::rpc;
    let created = rpc(
        service,
        "areal/thread/start",
        json!({
            "requestId":id(), "cwd":service.identity.workspace
        }),
    )
    .await?;
    let thread = &created["thread"]["id"];
    let started = rpc(
        service,
        "areal/turn/start",
        json!({
            "requestId":id(), "threadId":thread,
            "expectedConfigRevision":created["thread"]["desktop"]["configuration"]["revision"],
            "input":[{"type":"text","text":"hold this turn"}]
        }),
    )
    .await?;
    let turn = &started["turn"]["id"];
    assert!(turn.is_string());
    let _connection = tokio::time::timeout(Duration::from_secs(10), provider.accept()).await??;
    let refused = host.stop_host(quit(host)).await?;
    assert_eq!(refused["state"], "blocked", "{refused}");
    let targets = refused["projects"].as_array().unwrap();
    assert_eq!(targets.len(), 2);
    let projected = host.project_stop_diagnostic("host.stop", refused.clone())?;
    assert_eq!(projected["stopDiagnostic"]["category"], "activeWork");
    assert_eq!(projected["stopDiagnostic"]["projectId"], "project");
    assert_eq!(targets[0]["projectId"], "peer");
    assert_eq!(targets[1]["serviceGeneration"], service.identity.generation);
    for target in targets {
        assert_eq!(target["dispatch"], "notStarted");
        assert_eq!(target["receipt"]["state"], "blocked");
    }
    host.admission()?;
    let inspect = || rpc(service, "areal/thread/inspect", json!({"threadId":thread}));
    assert_eq!(inspect().await?["activeTurnId"], *turn);
    rpc(
        service,
        "turn/interrupt",
        json!({"threadId":thread,"turnId":turn}),
    )
    .await?;
    tokio::time::timeout(Duration::from_secs(10), async {
        while inspect().await?["activeTurnId"] == *turn {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    Ok(())
}

async fn fail_cold_activation(host: &Host) -> Result<()> {
    let request = input(host);
    let (_guard, digest, previous) = host.admit_ensure(&request, false, None, None).await?;
    assert!(previous.is_none());
    let workspace = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let missing = workspace.with_extension("missing");
    std::fs::rename(&workspace, &missing)?;
    let failure = host
        .finish_ensure(&request, false, &digest)
        .await
        .unwrap_err();
    std::fs::rename(missing, workspace)?;
    assert_eq!(
        failure.downcast_ref::<wire::Error>().unwrap().code,
        "workspaceMissing"
    );
    assert_eq!(host.slots.borrow()["project"].state, "unavailable");
    assert_eq!(
        host.receipt(&request.request_id)?.unwrap().receipt["state"],
        "blocked"
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn post_cutover_cold_failure_allows_retry_and_shutdown() -> Result<()> {
    for retry in [true, false] {
        let root = tempfile::tempdir()?;
        let (mut host, path) = post_cutover_host(root.path())?;
        let _lease = hold_host_lease(&mut host);
        let bytes = crate::records::fixture::read(&path);
        fail_cold_activation(&host).await?;
        if retry {
            let (_guard, _, previous) = host.admit_ensure(&input(&host), false, None, None).await?;
            assert!(previous.is_none());
        } else {
            let stopped = host.stop_host(quit(&host)).await?;
            assert_eq!(stopped["state"], "completed", "{stopped}");
        }
        assert_eq!(crate::records::fixture::read(&path), bytes);
    }
    Ok(())
}

fn write_activation_inputs(host: &Host, project: &str, port: u16) -> Result<()> {
    let r = host.slots.borrow()[project].registration.clone();
    let config = host.home.join("config.toml");
    std::fs::write(
        &config,
        format!(
            r#"schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://127.0.0.1:{port}"
"#
        ),
    )?;
    let inputs = LaunchInputs {
        workspace: r.workspace.clone(),
        cwd: r.workspace.clone(),
        config_home: host.home.clone(),
        homedir: Some(host.home.clone()),
        config_path: Some(config),
        deployment_path: None,
        schedule_preparation: None,
        environment: BTreeMap::new(),
        credential_names: vec![],
        options: areal_local_service::LocalArgs {
            data_dir: Some(r.data_dir),
            ..Default::default()
        },
    };
    let launch = host
        .home
        .join("host/launch")
        .join(storage::digest(project.as_bytes()));
    storage::private_dir(&launch)?;
    storage::write(&launch.join("inputs.json"), &inputs)?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn deferred_real_cold_restart_accepts_one_original_turn() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(real_cold_send(ColdSend::Plain))).await
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn deferred_real_cold_restart_applies_atomic_config() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(real_cold_send(ColdSend::Config))).await
}

#[test]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
fn deferred_real_cold_worktree_first_send() -> Result<()> {
    // 调试构建中，工作树创建会在同一调用栈内启动子项目并探测服务，使用与主线程相同的栈空间。
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(
                    tokio::task::LocalSet::new().run_until(real_cold_send(ColdSend::Worktree)),
                )
        })?
        .join()
        .unwrap()
}

enum ColdSend {
    SwarmWorktree,
    DomainWorktree,
    Plain,
    Config,
    Worktree,
}

async fn real_cold_send(case: ColdSend) -> Result<()> {
    let root = tempfile::tempdir_in("/tmp")?;
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    host.bin = PathBuf::from(std::env::var_os("AREAL_CORE_BIN").unwrap())
        .parent()
        .unwrap()
        .canonicalize()?;
    let host = Rc::new(host);
    write_activation_inputs(&host, "project", 9)?;
    let runner = tokio::task::spawn_local(schedule_connection::run(host.clone()));
    let outcome = tokio::time::timeout(
        Duration::from_secs(60),
        Box::pin(async {
            match case {
                ColdSend::SwarmWorktree => {
                    Box::pin(swarm::tests::exercise_swarm_worktree(&host)).await
                }
                ColdSend::DomainWorktree => Box::pin(exercise_domain_worktree(&host)).await,
                ColdSend::Worktree => Box::pin(exercise_cold_worktree(&host)).await,
                _ => Box::pin(exercise_cold_send(&host, matches!(case, ColdSend::Config))).await,
            }
        }),
    )
    .await;
    let mut stop = quit(&host);
    stop.strategy = StopStrategy::Cancel;
    let stopped = host.stop_host(stop).await?;
    runner.abort();
    ensure!(stopped["state"] == "completed", "{stopped}");
    outcome?
}

async fn exercise_cold_send(host: &Rc<Host>, delta: bool) -> Result<()> {
    let mut session = gateway_owner::LocalSession::new(host.clone(), id())?;
    session.set_deferred_send(true);
    let context = json!({"projectId":"project"});
    let activated = session
        .request(
            &json!({"id":"activate","method":"project.activate","context":context,"params":{}}),
        )
        .await?;
    ensure!(activated["state"] == "ready", "{activated}");
    let service = host.slots.borrow()["project"].service.clone().unwrap();
    let created = areal_local_service::rpc(
        &service,
        "areal/thread/start",
        json!({"requestId":id(),"cwd":service.identity.workspace}),
    )
    .await?;
    let thread = &created["thread"]["id"];
    let mut stop = quit(host);
    stop.project_id = Some("project".into());
    stop.suppress_scheduling = false;
    stop.service_generation = Some(service.identity.generation.clone());
    let stopped = host.stop_project(stop).await?;
    ensure!(
        stopped["state"] == "completed" && host.ready_generation("project").is_none(),
        "{stopped}"
    );
    let command = id();
    let initial = &created["thread"]["desktop"]["configuration"];
    let revision = initial["revision"].as_u64().context("missing revision")?;
    let mut request = json!({"id":"cold","method":"session.sendDeferred","context":context,"commandId":command,"params":{"executionProjectId":"project","threadId":thread,"draftRevision":1,"text":"one cold turn","expectedConfigRevision":revision}});
    if delta {
        ensure!(initial["options"]["permissionPreset"] != "autoReview");
        request["params"]["options"] = json!({"permissionPreset":"autoReview"});
    }
    let start = std::time::Instant::now();
    let stored = session.request(&request).await?;
    let elapsed = start.elapsed();
    ensure!(
        stored["preparationPhase"] == "stored" && host.ready_generation("project").is_none(),
        "{stored}"
    );
    let mut changes = host.changes.subscribe();
    let accepted = loop {
        let receipt=session.request(&json!({"id":"receipt","method":"command.read","context":context,"params":{"commandId":command}})).await?;
        match receipt["preparationPhase"].as_str() {
            Some("accepted") => break receipt,
            Some("stored" | "preparing" | "dispatching") => changes.changed().await?,
            _ => anyhow::bail!("{receipt}"),
        }
    };
    eprintln!(
        "cold send stored={elapsed:?} accepted={:?}",
        start.elapsed()
    );
    let next = host.slots.borrow()["project"].service.clone().unwrap();
    ensure!(next.identity.generation != service.identity.generation);
    ensure!(session.request(&request).await? == accepted);
    let read = areal_local_service::rpc(
        &next,
        "thread/read",
        json!({"threadId":thread,"includeTurns":true}),
    )
    .await?;
    let turns = read["thread"]["turns"]
        .as_array()
        .context("missing turns")?;
    ensure!(turns.len() == 1 && turns[0]["id"] == accepted["turnId"]);
    if delta {
        let config = &read["thread"]["desktop"]["configuration"];
        ensure!(config["revision"] == revision + 1);
        ensure!(config["options"]["permissionPreset"] == "autoReview");
        let record: Value = storage::read(
            &host
                .home
                .join("host/journals/records")
                .join(format!("{}.json", storage::digest(b"project"))),
        )?;
        let fence = &record["deferredSendV1"][0]["fence"];
        let status = areal_local_service::rpc(
            &next,
            "areal/request/read",
            json!({"threadId":thread,"requestId":fence["requestId"]}),
        )
        .await?;
        let receipt = &status["data"][0];
        ensure!(receipt["digest"] == fence["digest"] && receipt["digest"].is_string());
        ensure!(receipt["result"]["turnId"] == accepted["turnId"]);
        ensure!(receipt["result"]["configRevision"] == revision + 1);
    }
    Ok(())
}

async fn exercise_cold_worktree(host: &Rc<Host>) -> Result<()> {
    let workspace = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    for args in [
        vec!["init", "-q"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.org",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "initial",
        ],
    ] {
        ensure!(
            std::process::Command::new("git")
                .current_dir(&workspace)
                .args(args)
                .status()?
                .success()
        );
    }
    storage::private_dir(&host.home.join("host/projects"))?;
    host.gateway.workbench.test_source("host");
    let mut session = gateway_owner::LocalSession::new(host.clone(), id())?;
    session.set_deferred_send(true);
    let context = json!({"projectId":"project"});
    let activated = session
        .request(
            &json!({"id":"activate","method":"project.activate","context":context,"params":{}}),
        )
        .await?;
    ensure!(activated["state"] == "ready", "{activated}");
    let creation = id();
    let create = json!({
        "id":"create", "method":"session.create", "commandId":creation,
        "context":{"projectId":"project", "serviceGeneration":activated["serviceGeneration"],
                   "gatewayGeneration":host.identity.generation, "grantRevision":0},
        "params":{"requestId":creation, "worktree":{"mode":"worktree"}}
    });
    let created = session
        .request(&create)
        .await
        .context("create worktree thread")?;
    ensure!(created["admissionState"] == "accepted", "{created}");
    let thread = created["threadId"].as_str().context("no thread")?;
    let execution = created["receipt"]["result"]["executionProjectId"]
        .as_str()
        .context("no worktree")?;
    ensure!(execution != "project");
    let original = host
        .ready_generation(execution)
        .context("no worktree generation")?;
    let mut stop = quit(host);
    stop.project_id = Some(execution.into());
    stop.suppress_scheduling = false;
    stop.service_generation = Some(original.clone());
    let stopped = host.stop_project(stop).await?;
    ensure!(
        stopped["state"] == "completed" && host.ready_generation(execution).is_none(),
        "{stopped}"
    );
    let command = id();
    let request = json!({
        "id":"send", "method":"session.sendDeferred", "context":context, "commandId":command,
        "params":{"executionProjectId":execution, "threadId":thread, "draftRevision":1, "text":"first in checkout"}
    });
    let mut updates = session.deferred_updates();
    let stored = session
        .request(&request)
        .await
        .context("store first worktree message")?;
    ensure!(stored["preparationPhase"] == "stored", "{stored}");
    let mut sequence = 0;
    for phase in ["stored", "preparing", "dispatching", "accepted"] {
        let update = updates.recv().await?;
        ensure!(update.logical == "project" && session.can_observe_deferred(&update.logical));
        let event = serde_json::to_value(&update.event)?;
        let receipt = &event["receipt"];
        ensure!(
            event["event"] == "command.updated"
                && receipt["commandId"] == command
                && receipt["preparationPhase"] == phase,
            "{event}"
        );
        ensure!(receipt["executionProjectId"] == execution && receipt["threadId"] == thread);
        let next = receipt["receiptSequence"]
            .as_u64()
            .context("missing sequence")?;
        ensure!(next > sequence);
        sequence = next;
    }
    let accepted = session.request(&json!({"id":"receipt","method":"command.read","context":context,"params":{"commandId":command}})).await?;
    ensure!(accepted["preparationPhase"] == "accepted" && accepted["receiptSequence"] == sequence);
    ensure!(accepted["executionProjectId"] == execution && accepted["threadId"] == thread);
    ensure!(session.request(&request).await? == accepted);
    let next = host.slots.borrow()[execution]
        .service
        .clone()
        .context("no successor")?;
    ensure!(next.identity.generation != original);
    let read = areal_local_service::rpc(
        &next,
        "thread/read",
        json!({"threadId":thread,"includeTurns":true}),
    )
    .await?;
    let turns = read["thread"]["turns"]
        .as_array()
        .context("missing turns")?;
    ensure!(turns.len() == 1 && turns[0]["id"] == accepted["turnId"]);
    Ok(())
}

#[test]
#[ignore = "uses the built areal and Runtime bundle through AREAL_CORE_BIN"]
fn swarm_worktree_runtime_setup_and_parallel_landing() -> Result<()> {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(
                    tokio::task::LocalSet::new().run_until(real_cold_send(ColdSend::SwarmWorktree)),
                )
        })?
        .join()
        .unwrap()
}

#[test]
#[ignore = "uses the built areal and Runtime bundle through AREAL_CORE_BIN"]
fn worktree_domain_runtime_setup_and_snapshot_release() -> Result<()> {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(
                    tokio::task::LocalSet::new()
                        .run_until(real_cold_send(ColdSend::DomainWorktree)),
                )
        })?
        .join()
        .unwrap()
}

async fn exercise_domain_worktree(host: &Rc<Host>) -> Result<()> {
    use crate::domains::{DomainExecutionContext, schema::DomainSurface, worktree::prepare};
    use crate::server::worktree_catalog::domain;
    let root = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let git = |args: &[&str]| -> Result<()> {
        ensure!(
            std::process::Command::new("git")
                .current_dir(&root)
                .args([
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.org",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "core.hooksPath=/dev/null"
                ])
                .args(args)
                .status()?
                .success(),
            "git fixture"
        );
        Ok(())
    };
    git(&["init", "-q", "-b", "main"])?;
    std::fs::create_dir(root.join("src"))?;
    std::fs::write(root.join("src/lib.rs"), "// base")?;
    std::fs::write(root.join(".gitignore"), "target/\n.env\n")?;
    std::fs::write(root.join(".worktreeinclude"), ".env\n")?;
    std::fs::write(root.join(".env"), "original")?;
    git(&["add", ".gitignore", ".worktreeinclude", "src/lib.rs"])?;
    git(&["commit", "-qm", "initial", "--allow-empty"])?;
    storage::private_dir(&host.home.join("host/projects"))?;
    storage::write(
        &host.home.join("host/identity.json"),
        &host.identity.host_id,
    )?;
    host.gateway.workbench.test_source("host");
    session_commands::ensure_project(host, "project").await?;
    let home = host.home.join("workbench/native");
    storage::private_dir(&home)?;
    for path in ["host", "projects", "vault", "worktrees/other"] {
        let dir = host.home.join(path);
        storage::private_dir(&dir)?;
        std::fs::write(dir.join("marker"), "private")?;
    }
    let script = r#"for d in ../../../host ../../../projects ../../../vault ../../other; do
        if cat "$d/marker" 2>/dev/null || (echo changed > "$d/marker") 2>/dev/null; then exit 33; fi
    done
    if ! test -f retry; then echo 'token=private'; echo 'first failure'; touch retry; exit 12; fi
    echo done > "$TMPDIR/probe" && cat "$TMPDIR/probe" > ready"#;
    storage::write(
        &home.join("library.json"),
        &json!({"projects":{"project":{"worktreeEnvironments":[{"id":"test","name":"Local","setup":{"default":script},"cleanup":{"default":""},"actions":[]}]}}}),
    )?;
    let ctx = DomainExecutionContext {
        host,
        schedules: host.as_ref(),
        command_id: None,
        canonical_scope: "project:project",
        store: host.gateway.domains.store(&host.home)?,
        watches: &host.gateway.domains.watches,
        host_id: &host.identity.host_id,
        host_generation: &host.identity.generation,
        principal_id: "native-test",
        surface: DomainSurface::NativeDesktopLoopback,
        canonical_project_id: Some("project"),
        caller_project_id: Some("project"),
        service_generation: None,
        mutation: None,
    };
    let mutate = async |name: &str, p: Value| -> Result<Value> {
        let command = id();
        let call = DomainExecutionContext {
            command_id: Some(&command),
            mutation: Some((&command, &|| Ok(()))),
            ..ctx
        };
        let (canonical, _) = prepare(name, &p).map_err(|e| anyhow::anyhow!("{e:?}"))?;
        domain::mutate(&call, name, &canonical)
            .await
            .map_err(|e| anyhow::anyhow!("{name}: {e:?}"))
    };
    let list = || {
        domain::baseline(&ctx)
            .map(|(_, v)| v["worktrees"][0].clone())
            .map_err(|e| anyhow::anyhow!("{e:?}"))
    };
    let send = id();
    let out = mutate(
        "allocate",
        json!({"baseBranch":"main","firstMessage":"held","sendId":send,"environmentId":"test"}),
    )
    .await?;
    ensure!(out["status"] == "queued", "{out}");
    let key = out["worktreeId"].as_str().context("key")?;
    let db = crate::host_db::open(&host.home.join("host"))?;
    let checkout: String = db.query_row(
        "SELECT worktree_path FROM worktrees WHERE logical_project_id='project' AND worktree_id=?",
        [key],
        |r| r.get(0),
    )?;
    let checkout = PathBuf::from(checkout);
    ensure!(domain::setup_demand(host, Some("project"))?);
    let wait = async |state: &str| -> Result<Value> {
        for _ in 0..400 {
            let row = list()?;
            if row["setupState"] == state && (state != "succeeded" || row["queued"] == false) {
                return Ok(row);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!("unexpected setup state {}", list()?)
    };
    let failed = wait("failed").await?;
    ensure!(
        failed["queued"] == true
            && failed["setupOutputTail"]
                .as_str()
                .is_some_and(|s| s.contains("first failure") && !s.contains("private")),
        "{failed}"
    );
    let remote = DomainExecutionContext {
        surface: DomainSurface::RemoteRelay,
        ..ctx
    };
    ensure!(domain::baseline(&remote).unwrap().1["worktrees"][0]["setupOutputTail"].is_null());
    let inspect = async || {
        let exec = out["executionProjectId"].as_str().unwrap();
        let service = host.slots.borrow()[exec].service.clone().unwrap();
        areal_local_service::rpc(
            &service,
            "thread/read",
            json!({"threadId":out["threadId"],"includeTurns":true}),
        )
        .await
    };
    let execution = out["executionProjectId"].as_str().unwrap();
    let thread = out["threadId"].as_str().unwrap();
    ensure!(domain::allow_send(host, execution, thread).is_err());
    ensure!(domain::allow_send(host, "project", thread).is_ok());
    ensure!(inspect().await?["thread"]["turns"] == json!([]));
    // Recreate the durable state left by an old Host during setup. The
    // actual Runtime has already exited, so no process races this fixture.
    let interrupted = async |tree: &str| -> Result<()> {
        db.execute(
            "UPDATE worktree_requests SET result_json=json_set(result_json,
            '$.state','settingUp','$.setup.status','running','$.setup.generation','previous',
            '$.setup.exitCode',NULL) WHERE worktree_id=?",
            [tree],
        )?;
        db.execute(
            "UPDATE worktrees SET setup_state='running',setup_exit_code=NULL WHERE worktree_id=?",
            [tree],
        )?;
        worktree_catalog::lifecycle::recover(host).await?;
        let failed = list()?;
        ensure!(
            failed["worktreeId"] == tree
                && failed["setupState"] == "failed"
                && failed["queued"] == true
                && failed["setupOutputTail"] == "Host restarted before setup completed"
        );
        Ok(())
    };
    interrupted(key).await?;
    let held: String = db.query_row(
        "SELECT held_first_send_json FROM worktrees WHERE worktree_id=?",
        [key],
        |r| r.get(0),
    )?;
    mutate("retrySetup", json!({"worktreeId":key})).await?;
    wait("succeeded").await?;
    ensure!(std::fs::read_to_string(checkout.join("ready"))? == "done\n");
    // Simulate loss of the Host acknowledgement after Core accepted the
    // original send. Reconciliation must return that exact turn.
    let original = inspect().await?["thread"]["turns"][0]["id"].clone();
    ensure!(original.is_string());
    db.execute(
        "UPDATE worktrees SET held_first_send_json=? WHERE worktree_id=?",
        rusqlite::params![held, key],
    )?;
    worktree_catalog::lifecycle::recover(host).await?;
    wait("succeeded").await?;
    ensure!(inspect().await?["thread"]["turns"][0]["id"] == original);
    // A mismatched receipt must fail closed and leave retry available.
    db.execute("UPDATE worktrees SET held_first_send_json=json_set(?, '$.threadId', 'wrong') WHERE worktree_id=?", rusqlite::params![held,key])?;
    worktree_catalog::lifecycle::recover(host).await?;
    ensure!(wait("failed").await?["queued"] == true);
    db.execute(
        "UPDATE worktrees SET held_first_send_json=? WHERE worktree_id=?",
        rusqlite::params![held, key],
    )?;
    std::fs::write(checkout.join("ready"), "preserved")?;
    mutate("retrySetup", json!({"worktreeId":key})).await?;
    wait("succeeded").await?;
    ensure!(std::fs::read_to_string(checkout.join("ready"))? == "preserved");
    domain::allow_send(host, execution, thread)?;
    ensure!(
        inspect().await?["thread"]["turns"]
            .as_array()
            .is_some_and(|t| t.len() == 1)
    );
    ensure!(!domain::setup_demand(host, None)?);
    for path in ["host", "projects", "vault", "worktrees/other"] {
        ensure!(std::fs::read_to_string(host.home.join(path).join("marker"))? == "private");
    }
    let plain = mutate(
        "allocate",
        json!({"baseBranch":"main","firstMessage":"immediate","sendId":id()}),
    )
    .await?;
    ensure!(plain["status"] == "ready", "{plain}");
    let service = host.slots.borrow()[plain["executionProjectId"].as_str().unwrap()]
        .service
        .clone()
        .unwrap();
    let read = areal_local_service::rpc(
        &service,
        "thread/read",
        json!({"threadId":plain["threadId"],"includeTurns":true}),
    )
    .await?;
    ensure!(
        read["thread"]["turns"]
            .as_array()
            .is_some_and(|t| t.len() == 1)
    );
    // The fixture provider retries until interrupted. Auto-cleanup must
    // observe an idle Core before it may remove this archived checkout.
    areal_local_service::rpc(
        &service,
        "turn/interrupt",
        json!({"threadId":plain["threadId"],"turnId":read["thread"]["turns"][0]["id"]}),
    )
    .await?;
    let other=mutate("allocate",json!({"baseBranch":"main","firstMessage":"do not send","sendId":id(),"environmentId":"test"})).await?;
    let failed = wait("failed").await?;
    ensure!(failed["worktreeId"] == other["worktreeId"]);
    let second = failed["worktreeId"].as_str().unwrap();
    interrupted(second).await?;
    let dir = PathBuf::from(db.query_row(
        "SELECT worktree_path FROM worktrees WHERE logical_project_id='project' AND worktree_id=?",
        [second],
        |r| r.get::<_, String>(0),
    )?);
    let child = other["executionProjectId"].as_str().unwrap();
    let mut library: Value = storage::read(&home.join("library.json"))?;
    library["projects"][child]["navigationSummaries"] =
        json!([{"id":other["threadId"],"desktop":{"archived":false}}]);
    storage::write(&home.join("library.json"), &library)?;
    let archived = async || -> Result<bool> {
        let view = host.read_models.shell(host).await?;
        let project = view
            .projects
            .iter()
            .find(|p| p.project_id == child)
            .context("missing execution project")?;
        ensure!(project.worktree.is_some(), "missing checkout projection");
        let crate::shell::Summaries::Cached { items } = &project.summaries else {
            anyhow::bail!("missing cached summary")
        };
        ensure!(items.len() == 1 && items[0].id == other["threadId"]);
        Ok(items[0].desktop.archived)
    };
    ensure!(!archived().await?);
    let oversized = dir.join("oversize");
    std::fs::write(&oversized, vec![b'x'; 2 * 1024 * 1024 + 1])?;
    let release = json!({"worktreeId":second,"confirmPermanentLoss":false});
    let refused = mutate("release", release.clone()).await?;
    ensure!(
        refused["status"] == "confirmation_required"
            && refused["unsnapshottable"] == json!(["oversize"]),
        "{refused}"
    );
    ensure!(oversized.is_file());
    git(&[
        "show-ref",
        "--verify",
        "--quiet",
        &format!("refs/heads/{}", failed["branchName"].as_str().unwrap()),
    ])?;
    std::fs::write(&oversized, "lossless")?;
    ensure!(std::fs::read_to_string(dir.join(".env"))? == "original");
    std::fs::write(dir.join(".env"), "replaced")?;
    let removed = mutate("release", release).await?;
    ensure!(removed["status"] == "removed" && !dir.exists(), "{removed}");
    ensure!(archived().await?);
    let snapshot = async |context: &DomainExecutionContext<'_>| {
        domain::query(context, "snapshots", &json!({"worktreeId":second}))
            .await
            .unwrap()["snapshots"][0]
            .clone()
    };
    ensure!(snapshot(&ctx).await["patchBytes"].is_string());
    ensure!(snapshot(&remote).await["patchBytes"].is_null());
    let bytes:Vec<u8>=db.query_row("SELECT patch_bytes FROM worktree_snapshots WHERE logical_project_id='project' AND worktree_id=? AND lossless=1",[second],|r|r.get(0))?;
    ensure!(bytes.len() <= 2 * 1024 * 1024 && String::from_utf8_lossy(&bytes).contains("lossless"));
    let changed = String::from_utf8(bytes)?;
    ensure!(changed.contains(".env") && changed.contains("replaced"));
    {
        let allocated = mutate(
            "allocate",
            json!({"baseBranch":"main","firstMessage":"held","sendId":id(),"environmentId":"test"}),
        )
        .await?;
        let key = allocated["worktreeId"].as_str().unwrap();
        ensure!(wait("failed").await?["worktreeId"] == key);
        let dir = PathBuf::from(db.query_row(
            "SELECT worktree_path FROM worktrees WHERE worktree_id=?",
            [key],
            |r| r.get::<_, String>(0),
        )?);
        ensure!(std::fs::read_to_string(dir.join(".env"))? == "original");
        std::fs::create_dir(dir.join("target"))?;
        std::fs::write(dir.join("target/big.bin"), vec![0; 2 * 1024 * 1024 + 1])?;
        std::fs::write(dir.join("src/lib.rs"), "// modified")?;
        let removed = mutate(
            "release",
            json!({"worktreeId":key,"confirmPermanentLoss":false}),
        )
        .await?;
        ensure!(removed["status"] == "removed" && !dir.exists(), "{removed}");
        let bytes: Vec<u8> = db.query_row(
            "SELECT patch_bytes FROM worktree_snapshots WHERE worktree_id=? AND lossless=1",
            [key],
            |r| r.get(0),
        )?;
        let text = String::from_utf8(bytes)?;
        ensure!(text.contains("src/lib.rs") && text.contains("// modified"));
        ensure!(!text.contains("big.bin") && !text.contains("original"));
        ensure!(!text.contains(".env"));
    }
    // Only the clean, archived checkout is eligible for the native cleanup pass.
    let plain_child = plain["executionProjectId"].as_str().unwrap();
    library["settings"]["worktrees"] = json!({"autoCleanup":true,"keepCount":1});
    library["projects"][plain_child]["navigationSummaries"] =
        json!([{"id":plain["threadId"],"desktop":{"archived":true}}]);
    storage::write(&home.join("library.json"), &library)?;
    worktree_catalog::auto_cleanup(host, "host").await?;
    let state: String = db.query_row(
        "SELECT lifecycle_state FROM worktrees WHERE execution_project_id=?",
        [plain_child],
        |r| r.get(0),
    )?;
    if state != "removed" {
        let reason: Option<String> = db.query_row("SELECT json_extract(delete_receipt_json,'$.blockers') FROM worktrees WHERE execution_project_id=?", [plain_child], |r|r.get(0))?;
        anyhow::bail!("archived checkout was not cleaned up: {reason:?}");
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn detached_executor_keeps_admission_until_its_own_completion() -> Result<()> {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir()?;
            let host = Rc::new(schedules::tests::fixture(root.path()));
            let prior = seed_dead_host_stop(&host)?;
            let original = prior.receipt["requestId"].as_str().unwrap();
            let (started, ready) = tokio::sync::oneshot::channel();
            let (release, wait) = tokio::sync::oneshot::channel();
            let (finished, done) = tokio::sync::oneshot::channel();
            let owned = host.clone();
            let client = tokio::task::spawn_local(async move {
                let permit = owned.execution().unwrap();
                tokio::task::spawn_local(async move {
                    started.send(()).unwrap();
                    wait.await.unwrap();
                    drop(permit);
                    finished.send(()).unwrap();
                })
                .await
                .unwrap();
            });
            ready.await?;
            assert!(host.stop_admission.busy());
            client.abort();
            assert!(client.await.unwrap_err().is_cancelled());
            let live = host.lifecycle_response("host.status", json!({}));
            assert_eq!(live["blocksLifecycle"], true);
            assert_eq!(live["blockScope"], "host_shutdown");
            let stop = quit(&host);
            let refused_id = stop.request_id.clone();
            let refused = host.stop_host(stop).await?;
            assert_eq!(refused["state"], "blocked");
            assert_eq!(refused["requestId"], refused_id);
            assert_eq!(refused["generation"], host.identity.generation);
            assert_eq!(refused["projects"], json!([]));
            assert_eq!(refused["hostBlocked"], true);
            assert!(settled_refusal(&refused));
            assert!(refused.get("blocker").is_none());
            let projection = host.project_stop_diagnostic("host.stop", refused.clone())?;
            assert_eq!(projection["stopDiagnostic"]["category"], "activeWork");
            assert_eq!(projection["stopDiagnostic"]["blockerRequestId"], refused_id);
            assert_eq!(host.reconcile(&refused_id).await?, Some(refused.clone()));
            assert!(host.stop.borrow().is_none());
            assert!(host.admission().is_ok());
            assert!(!host.stop_admission.stopping.get());
            assert!(!host.stop_admission.exiting.get());
            release.send(()).unwrap();
            done.await?;
            assert!(!host.stop_admission.busy());
            let idle = host.lifecycle_response("host.status", json!({}));
            assert_eq!(idle["blocksLifecycle"], false);
            assert_eq!(idle["livePhase"], "idle");
            let stopped = host.stop_host(quit(&host)).await?;
            assert!(completed_stop(&stopped));
            assert_ne!(stopped["requestId"], refused_id);
            assert_eq!(host.receipt(&refused_id)?.unwrap().receipt, refused);
            assert_eq!(host.reconcile(original).await?, Some(prior.receipt));
            Ok(())
        })
        .await
}

#[tokio::test(flavor = "current_thread")]
async fn original_id_conflicts_and_corruption_are_isolated_before_dispatch() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());
    let mut request = input(&host);
    let key = request.request_id.clone();
    let path = wire::operation_path(&host.home, &key);
    let (digest, prior) = host.accepted(&key, "project.ensure", &request, "project")?;
    assert!(prior.is_none());
    dispatch(&host, &request);
    let original = host.reconcile(&key).await?.unwrap();
    assert_eq!(original["state"], "admissionUnknown");
    assert_eq!(original["projectId"], "project");
    assert_eq!(original["hostId"], host.identity.host_id);
    assert_eq!(original["generation"], request.expected_generation);
    let bytes = crate::records::fixture::read(&path);
    let (retry, matched) = host.accepted(&key, "project.ensure", &request, "project")?;
    assert_eq!(retry, digest);
    assert_eq!(matched, Some(original.clone()));
    request.resume_scheduling = true;
    let conflict = host
        .accepted(&key, "project.ensure", &request, "project")
        .unwrap_err();
    assert_eq!(
        conflict.downcast_ref::<wire::Error>().unwrap().code,
        "requestConflict"
    );
    assert_eq!(crate::records::fixture::read(&path), bytes);
    host.identity.generation = id();
    let stale = host.ensure(request).await.unwrap_err();
    assert_eq!(
        stale.downcast_ref::<wire::Error>().unwrap().code,
        "generationMismatch"
    );
    assert!(!host.stop_admission.busy());
    assert_eq!(host.reconcile(&key).await?, Some(original));
    let mut foreign = input(&host);
    let bad_key = foreign.request_id.clone();
    let bad_path = wire::operation_path(&host.home, &bad_key);
    crate::records::fixture::seed(&bad_path, &bytes, 0);
    foreign.resume_scheduling = true;
    host.schedules.suppress("project", true)?;
    let invalid = host.ensure(foreign).await.unwrap_err();
    assert_eq!(
        invalid.downcast_ref::<wire::Error>().unwrap().code,
        "readError"
    );
    assert!(host.schedules.suppressed("project"));
    assert!(host.reconcile(&bad_key).await.is_err());
    assert!(crate::operation_offline(&host.home, &bad_key).is_err());
    assert_eq!(
        crate::operation_offline(&host.home, &key)?.unwrap()["requestId"],
        key
    );
    assert_eq!(crate::records::fixture::read(&bad_path), bytes);
    assert!(host.slots.borrow()["project"].writer.is_none());
    assert!(host.slots.borrow()["project"].live_ensure.is_none());
    let fresh = input(&host);
    let (guard, _, prior) = host.admit_ensure(&fresh, false, None, None).await?;
    assert!(prior.is_none());
    assert_eq!(
        host.receipt(&fresh.request_id)?.unwrap().evidence["stage"],
        "preparing"
    );
    assert_eq!(
        host.receipt(&key)?.unwrap().evidence["stage"],
        "dispatchStarted"
    );
    drop(guard);
    assert_eq!(
        host.reconcile(&fresh.request_id).await?.unwrap()["state"],
        "blocked"
    );
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn surviving_process_holds_service_lock_after_host_generation_change() -> Result<()> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let root = tempfile::tempdir()?;
    let (mut host, path) = post_cutover_host(root.path())?;
    let _lease = hold_host_lease(&mut host);
    host.stop_admission.inventory_required = true;
    let bytes = crate::records::fixture::read(&path);
    let reg = host.slots.borrow()["project"].registration.clone();
    let lock = reg.data_dir.join("service.lock");
    // Hold flock from another process, using pipe EOF for deterministic release.
    let mut child=Command::new("python3").args(["-c", "import fcntl,sys; f=open(sys.argv[1],'rb'); fcntl.flock(f,fcntl.LOCK_EX); print('locked',flush=True); sys.stdin.read()"])
        .arg(&lock).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
    assert_eq!(line.trim(), "locked");
    assert!(child.try_wait()?.is_none());
    assert!(!storage::available(&lock)?);
    let stop = quit(&host);
    let request = stop.request_id.clone();
    let error = host.stop_host(stop).await.unwrap_err();
    assert!(error.to_string().contains("unidentified project owner"));
    assert!(host.receipt(&request)?.is_none());
    assert!(host.stop.borrow().is_none());
    assert!(host.admission().is_ok());
    assert!(host.offline_project("project").is_none());
    assert!(host.offline_project("peer").is_some());
    let status = host.lifecycle_response("host.status", json!({}));
    assert_eq!(status["livePhase"], "running");
    assert_eq!(status["blocksLifecycle"], true);
    assert_eq!(status["blockScope"], "host_shutdown");
    assert_eq!(crate::records::fixture::read(&path), bytes);
    drop(child.stdin.take());
    assert!(child.wait()?.success());
    assert!(storage::available(&lock)?);
    assert!(host.offline_project("project").is_some());
    assert_eq!(
        host.lifecycle_response("host.status", json!({}))["blocksLifecycle"],
        false
    );
    let done = host.stop_host(quit(&host)).await?;
    assert_eq!(done["state"], "completed");
    assert_ne!(done["requestId"], request);
    assert_eq!(done["generation"], host.identity.generation);
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn reading_an_interrupted_stop_does_not_finish_the_relay_or_release_admission() -> Result<()>
{
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    let request = id();
    let pending = json!({"version":VERSION,"requestId":request,"hostId":host.identity.host_id,
        "generation":host.identity.generation,"strategy":"ifIdle","state":"acceptedPending",
        "projects":[],"localRelay":{"state":"acceptedPending"}});
    host.save_host_stop(&request, "fixture", &pending)?;
    let path = wire::operation_path(&host.home, &request);
    let bytes = crate::records::fixture::read(&path);
    let read = host
        .dispatch("host.operation", json!({"requestId":request}))
        .await?;
    assert_eq!(read["operation"], pending);
    assert_eq!(host.stop.borrow().as_ref(), Some(&pending));
    assert!(host.admission().is_err());
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test]
async fn canonical_alias_cannot_admit_while_original_ensure_waits_for_service_status() -> Result<()>
{
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    let mut sibling = sibling_slot(&host, "sibling");
    let dir = host.slots.borrow()["project"].registration.data_dir.clone();
    std::fs::create_dir_all(&dir)?;
    sibling.registration.data_dir = root.path().join("data-link");
    std::os::unix::fs::symlink(&dir, &sibling.registration.data_dir)?;
    host.slots.borrow_mut().insert("sibling".into(), sibling);
    let service = cleaned_service(&host);
    let registry = storage::registry(&host.home, &service.identity.service_id)?;
    let lock = storage::open_private(&registry.join("start.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let mut alias = input(&host);
    alias.project_id = "sibling".into();
    {
        let running =
            host.ensure_generation(input(&host), true, Some(&service.identity.generation));
        tokio::pin!(running);
        tokio::select! {
            biased;
            result = &mut running => panic!("ensure crossed held startup lock: {result:?}"),
            _ = tokio::task::yield_now() => {}
        }
        assert!(host.slots.borrow()["project"].live_ensure.is_some());
        let err = host
            .ensure_generation(alias.clone(), false, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("admissionUnknown"), "{err}");
        assert!(host.receipt(&alias.request_id)?.is_none());
    }
    assert!(host.slots.borrow()["project"].live_ensure.is_none());
    assert!(
        host.admit_ensure(&alias, false, None, None)
            .await?
            .2
            .is_none()
    );
    Ok(())
}
