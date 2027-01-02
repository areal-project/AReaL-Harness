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
    assert_eq!(blocked["state"], "blocked");
    assert_eq!(
        blocked["blocker"],
        json!({"projectId":"deleted","method":"project.ensure","blockerRequestId":request,"generation":client.identity().generation,"stage":"dispatchStarted"})
    );
    assert_eq!(connected.operation(&stop).await.unwrap().unwrap(), blocked);
    let detailed = connected
        .clone()
        .with_stop_diagnostics()
        .operation(&stop)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(detailed["stopDiagnostic"]["category"], "unresolvedStartup");
    assert_eq!(detailed["stopDiagnostic"]["blockerRequestId"], request);
    assert!(blocked.get("stopDiagnostic").is_none());
    let old = Client::connect_at(home.clone()).await.unwrap();
    assert!(old.operation(&stop).await.unwrap().is_none());
    assert_eq!(
        connected.operation(&request).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
    assert_eq!(connected.list().await.unwrap().len(), 2);
    // 只有测试注入的假派发没有执行者，恢复真实原始拒绝后再验证正常退出。
    crate::records::write(&path, &recovered).unwrap();
    assert_eq!(
        connected
            .stop(
                &id(),
                &connected.identity().generation,
                StopStrategy::IfIdle
            )
            .await
            .unwrap()["state"],
        "completed"
    );
    assert!(matches!(next.await.unwrap().unwrap(), HostExit::Stopped));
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
                assert!(schedules.pending_request("project", &request));
                let host = Host { schedules, ..host };
                assert_eq!(
                    host.reconcile(&request).await.unwrap().unwrap()["state"],
                    "admissionUnknown"
                );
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
        let refusal = host.stop_host(quit(&host)).await.unwrap();
        assert_eq!(refusal["blocker"]["blockerRequestId"], request, "{anomaly}");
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
    let mut retired = false;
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
                retired = matches!(action, Retire) && marked == Some(true);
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
                let stop = host.stop_host(quit(&host)).await.unwrap();
                if marked == Some(false)
                    || (retired && request.expected_generation != host.identity.generation)
                {
                    let original = host.receipt(&request.request_id).unwrap().unwrap();
                    assert_eq!(
                        original.receipt["state"],
                        if retired {
                            "admissionUnknown"
                        } else {
                            "blocked"
                        }
                    );
                    assert_eq!(stop["state"], "completed");
                    assert!(stop["projects"].as_array().unwrap().is_empty());
                    break;
                }
                assert_eq!(stop["state"], "blocked");
                assert_eq!(stop["blocker"]["blockerRequestId"], request.request_id);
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
            host.check_pending("healthy", "other", PendingIntent::Activate)
                .await
                .unwrap();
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
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
    );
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
    assert_eq!(
        host.stop_host(quit(host)).await.unwrap()["state"],
        "blocked"
    );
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
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
    );
    assert!(!dir.try_exists().unwrap());
    drop(held);
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
    );
    assert!(!dir.try_exists().unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn unpublished_prior_dispatch_requires_more_than_free_locks() {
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
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
    );
    assert!(!dir.join("start.lock").try_exists().unwrap());
    std::fs::remove_file(socket).unwrap();
    for path in [
        dir.join("start.lock"),
        registration.data_dir.join("service.lock"),
        registration.data_dir.join("owner.lock"),
    ] {
        let guard = storage::open_private(&path, true).unwrap();
        guard.try_lock_exclusive().unwrap();
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "blocked"
        );
    }
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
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
    host.rebuild_recovery().unwrap();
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
    host.rebuild_recovery().unwrap();

    let result = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(result["state"], "completed", "{result}");
    assert_eq!(
        host.receipt(&request).unwrap().unwrap().receipt["state"],
        "blocked"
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
    host.rebuild_recovery().unwrap();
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
    host.rebuild_recovery().unwrap();

    let admission = host.admit_ensure(&input(&host), false, None, None).await;
    assert!(admission.is_err());
    let error = admission.unwrap_err();
    assert!(error.to_string().contains("admissionUnknown"));
    assert!(!error.to_string().contains("projectNotFound"));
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
    host.rebuild_recovery().unwrap();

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
        host.rebuild_recovery().unwrap();
        let reconciled = host.reconcile(&request).await.unwrap().unwrap();
        assert_eq!(reconciled["state"], "admissionUnknown", "{case}");
        let stopped = host.stop_host(quit(&host)).await.unwrap();
        assert_eq!(stopped["state"], "blocked", "{case}: {stopped}");
    }

    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);
    host.rebuild_recovery().unwrap();
    let held = storage::open_private(&dir.join("start.lock"), false).unwrap();
    held.try_lock_exclusive().unwrap();
    assert_eq!(
        host.reconcile(&request).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
    let stopped = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stopped["state"], "blocked", "{stopped}");
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_d_retirement_accepts_startup_cleanup_and_ignores_stale_proof() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let mut op: Operation = crate::records::read(&path).unwrap();
    op.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
    crate::records::write(&path, &op).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    write_startup_cleanup(&dir, &op, &request);
    host.rebuild_recovery().unwrap();
    let _stopping = host.stop_admission.begin();
    let _host_gate = host.host_stop_gate.lock().await;
    let _project_gate = host.gate("project").unwrap().write_owned().await;
    let reg = host.slots.borrow()["project"].registration.clone();
    let guards = retirement::Guards::default();
    assert!(matches!(
        host.verify_missing(&op, &reg, &request, Some(&guards))
            .unwrap(),
        retirement::Retirement::Verified
    ));
    assert_eq!(guards.first().unwrap()["proof"], "startup-cleanup.json");

    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
    let path = wire::operation_path(&host.home, &request);
    let op: Operation = crate::records::read(&path).unwrap();
    let cleanup: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json")).unwrap();
    std::fs::remove_file(dir.join("cleanup.json")).unwrap();
    storage::write(
        &dir.join("crash.json"),
        &storage::CrashReceipt {
            version: VERSION,
            unexpected_core_exit: true,
            identity: cleanup.identity.clone(),
            owner: cleanup.owner.clone(),
            components: cleanup.components.clone(),
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    let mut stale = startup_cleanup_from_operation(&op, &request);
    stale.identity.generation = id();
    storage::write(&dir.join("startup-cleanup.json"), &stale).unwrap();
    host.rebuild_recovery().unwrap();
    let _stopping = host.stop_admission.begin();
    let _host_gate = host.host_stop_gate.lock().await;
    let _project_gate = host.gate("project").unwrap().write_owned().await;
    let reg = host.slots.borrow()["project"].registration.clone();
    let guards = retirement::Guards::default();
    assert!(matches!(
        host.verify_missing(&op, &reg, &request, Some(&guards))
            .unwrap(),
        retirement::Retirement::Verified
    ));
    assert_eq!(guards.first().unwrap()["proof"], "crash.json");
}

#[tokio::test(flavor = "current_thread")]
async fn r2_group_d_ungranted_launch_handoff_rejects_startup_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let (host, request, dir, _lease) = proof_fixture(root.path(), Some(false)).await;
    let path = wire::operation_path(&host.home, &request);
    let op: Operation = crate::records::read(&path).unwrap();
    write_startup_cleanup(&dir, &op, &request);
    host.rebuild_recovery().unwrap();
    let stopped = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stopped["state"], "blocked", "{stopped}");
    assert_eq!(stopped["blocker"]["blockerRequestId"], request);
}

#[tokio::test(flavor = "current_thread")]
async fn retirement_is_audited_per_stop_and_never_settles_or_replays() {
    for grant in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (host, request, dir, _lease) = proof_fixture(root.path(), Some(grant)).await;
        let path = wire::operation_path(&host.home, &request);
        let before = crate::records::fixture::read(&path);
        let stop = quit(&host);
        let stop_id = stop.request_id.clone();
        let result = host.stop_host(stop).await.unwrap();
        assert_eq!(result["state"], "completed", "{result}");
        let audits = storage::json_records(&host.home.join("host/retirements"), false).unwrap();
        assert_eq!(audits.len(), 1);
        let audit: Value = storage::read(&audits[0]).unwrap();
        assert_eq!(audit["decision"], "retiredForHostStop");
        assert_eq!(audit["stopId"], stop_id);
        assert_eq!(audit["requestId"], request);
        assert_eq!(
            audit["proof"],
            if grant {
                "cleanup.json"
            } else {
                "launchHandoff.ungranted"
            }
        );
        assert_eq!(
            host.receipt(&request).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
        assert_eq!(crate::records::fixture::read(&path), before);
        assert!(!dir.join("service.json").exists());
        // 模拟下次持有者，不能使用上次的判定。
        *host.stop.borrow_mut() = None;
        assert!(
            host.admit_ensure(&input(&host), false, None, None)
                .await
                .is_err()
        );
        let guard = storage::open_private(&dir.join("start.lock"), false).unwrap();
        guard.try_lock_exclusive().unwrap();
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "blocked"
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
async fn missing_descriptor_negative_evidence_matrix() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    for case in [
        "noProof",
        "adjacent",
        "cleanupFalse",
        "wrongOwner",
        "wrongComponents",
        "symlink",
        "inode",
        "denied",
        "late",
        "writer",
        "live",
        "intent",
        "audit",
        "alias",
        "replacement",
        "lifetime",
        "swappedDir",
        "brokenRegistration",
        "replacedHostLock",
        "missingRegistry",
        "descriptorLink",
    ] {
        let root = tempfile::tempdir().unwrap();
        let (host, request, dir, _lease) =
            proof_fixture(root.path(), (case != "noProof").then_some(true)).await;
        let cleanup = dir.join("cleanup.json");
        let lock = dir.join("start.lock");
        let _live;
        match case {
            "noProof" => {}
            "adjacent" | "cleanupFalse" | "wrongOwner" | "wrongComponents" => {
                let mut p: storage::CleanupReceipt = storage::read(&cleanup).unwrap();
                match case {
                    "adjacent" => p.identity.generation = id(),
                    "wrongOwner" => p.owner = Some(host.owner()),
                    "wrongComponents" => p.components.clear(),
                    _ => p.cleanup_confirmed = false,
                }
                storage::write(&cleanup, &p).unwrap();
            }
            "symlink" | "inode" => {
                std::fs::rename(&lock, dir.join("prior")).unwrap();
                if case == "symlink" {
                    symlink(dir.join("prior"), lock).unwrap();
                } else {
                    storage::open_private(&lock, true).unwrap();
                }
            }
            "denied" => {
                std::fs::set_permissions(&lock, std::fs::Permissions::from_mode(0o000)).unwrap()
            }
            "late" => storage::private_dir(&dir.join(id())).unwrap(),
            "writer" => {
                host.slots.borrow_mut().get_mut("project").unwrap().writer =
                    Some(OwnerLifetime::pair().unwrap().0)
            }
            "lifetime" => {
                host.slots.borrow_mut().get_mut("project").unwrap().lifetime =
                    Some(Rc::new(OwnerLifetime::pair().unwrap().1))
            }
            "live" => {
                _live = host.install_scoped_live_ensure("project", &id());
            }
            "intent" => {
                let mut op = host.receipt(&request).unwrap().unwrap();
                op.evidence["schedulingIntentPending"] = json!(true);
                host.write_operation(&request, &op).unwrap();
            }
            "audit" => storage::write(&host.home.join("host/retirements"), &json!({})).unwrap(),
            "alias" => {
                let mut alias = host.slots.borrow()["project"].registration.clone();
                alias.project_id = "alias".into();
                alias.data_dir = host.home.join("alias");
                host.slots
                    .borrow_mut()
                    .insert("alias".into(), Slot::imported(alias));
            }
            "replacement" => storage::write(&dir.join("replacement.json"), &json!({})).unwrap(),
            "missingRegistry" => {
                crate::host_db::open(&host.home.join("host"))
                    .unwrap()
                    .execute_batch("DROP TABLE projects")
                    .unwrap();
            }
            "replacedHostLock" => {
                let lock = host.home.join("host.lock");
                std::fs::rename(&lock, host.home.join("old.lock")).unwrap();
                storage::open_private(&lock, true).unwrap();
            }
            "brokenRegistration" => {
                storage::private_dir(&host.home.join("host/projects")).unwrap();
                crate::records::write(&host.record_path("unreadable"), &json!({"invalid":true}))
                    .unwrap();
            }
            "descriptorLink" => {
                symlink(dir.join("missing"), dir.join("service.json")).unwrap();
            }
            "swappedDir" => {
                let old = dir.with_extension("old");
                std::fs::rename(&dir, &old).unwrap();
                storage::private_dir(&dir).unwrap();
                for name in ["start.lock", "cleanup.json"] {
                    std::fs::rename(old.join(name), dir.join(name)).unwrap();
                }
            }
            _ => unreachable!(),
        }
        let result = host.stop_host(quit(&host)).await;
        if matches!(
            case,
            "brokenRegistration" | "replacedHostLock" | "missingRegistry"
        ) {
            assert_eq!(
                result
                    .unwrap_err()
                    .downcast_ref::<wire::Error>()
                    .unwrap()
                    .code,
                "readError",
                "{case}"
            );
            assert!(!host.home.join("host/retirements").exists());
            continue;
        }
        let result = result.unwrap();
        assert_eq!(result["state"], "blocked", "{case}: {result}");
        assert_eq!(result["blocker"]["blockerRequestId"], request, "{case}");
        if case == "noProof" || case == "adjacent" {
            let details = host.project_stop_diagnostic("host.stop", result).unwrap();
            assert_eq!(details["stopDiagnostic"]["category"], "missingCleanupProof");
            assert_eq!(
                details["stopDiagnostic"]["missingProofCategory"],
                "cleanupUnconfirmed"
            );
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn cold_dispatch_remains_authoritative_after_restart_for_all_lifecycle_entries() {
    let root = tempfile::tempdir().unwrap();
    let (mut host, request, _, lease) = proof_fixture(root.path(), None).await;
    let path = wire::operation_path(&host.home, &request);
    crate::records::fixture::seed(&path, &crate::records::fixture::read(&path), 90000);
    host.recovery = recovery_index::Recovery::new(&lease);
    host.rebuild_recovery().unwrap();
    let now = std::time::Instant::now();
    assert!(host.schedule_recovery_due("project", now).unwrap());
    assert!(!host.schedule_recovery_due("project", now).unwrap());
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
        assert!(host.admit_ensure(&ensure, false, None, None).await.is_err());
        let mut stop = quit(&host);
        stop.project_id = Some(id.into());
        assert!(
            host.stop_project(stop)
                .await
                .unwrap_err()
                .to_string()
                .contains(&request)
        );
        assert!(host.check_send_recovery(id).await.is_err());
    }
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["blocker"]["blockerRequestId"],
        request
    );
    assert_eq!(
        crate::records::list(path.parent().unwrap()).unwrap().len(),
        2
    );
}

#[tokio::test(flavor = "current_thread")]
async fn retirement_accepts_only_the_bound_crash_or_completed_stop() {
    for crash in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let (host, original, dir, _lease) = proof_fixture(root.path(), Some(true)).await;
        let cleanup = dir.join("cleanup.json");
        let p: storage::CleanupReceipt = storage::read(&cleanup).unwrap();
        std::fs::remove_file(&cleanup).unwrap();
        let expected = if crash {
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
            "crash.json"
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
            "operations/"
        };
        assert_eq!(
            host.stop_host(quit(&host)).await.unwrap()["state"],
            "completed"
        );
        let audits = storage::json_records(&host.home.join("host/retirements"), false).unwrap();
        let audit: Value = storage::read(&audits[0]).unwrap();
        assert!(audit["proof"].as_str().unwrap().starts_with(expected));
        assert_eq!(
            host.receipt(&original).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn retirement_does_not_bypass_another_writer_or_bad_global_pointer_or_resume_schedules() {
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
            assert!(
                host.stop_host(quit(&host))
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("readError")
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
async fn multiple_dispatches_on_one_project_share_locks_and_commit_together() {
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
    let audits = storage::json_records(&host.home.join("host/retirements"), false).unwrap();
    assert_eq!(audits.len(), 1);
    let batch: Value = storage::read(&audits[0]).unwrap();
    let rows = batch["retirements"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for id in [first, second] {
        assert!(rows.iter().any(|row| row["requestId"] == id
            && row["decision"] == "retiredForHostStop"
            && row["stopId"] == stop["requestId"]));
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
            let cleanup: storage::CleanupReceipt =
                storage::read(&dir.join("cleanup.json")).unwrap();
            assert!(cleanup.cleanup_confirmed);
            assert_eq!(cleanup.identity, ready.identity);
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
            let audits = storage::json_records(&home.join("host/retirements"), false).unwrap();
            assert_eq!(audits.len(), 1);
            let audit: Value = storage::read(&audits[0]).unwrap();
            assert_eq!(audit["stopId"], stop);
            assert_eq!(audit["requestId"], original);
            assert_eq!(audit["proof"], "cleanup.json");
            assert_eq!(crate::records::fixture::read(&path), before);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_audit_is_reverified_before_original_stop_can_finish() {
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
    let audit_dir = host.home.join("host/retirements");
    storage::write(&audit_dir, &json!({})).unwrap();
    assert!(host.reconcile(id).await.is_err());
    assert_eq!(
        host.receipt(id).unwrap().unwrap().receipt["state"],
        "acceptedPending"
    );
    std::fs::remove_file(&audit_dir).unwrap();
    assert_eq!(
        host.reconcile(id).await.unwrap().unwrap()["state"],
        "completed"
    );
    assert_eq!(storage::json_records(&audit_dir, false).unwrap().len(), 1);
    assert_eq!(
        host.receipt(&original).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn historical_dispatch_with_clean_successor_is_retired_only_for_stop() {
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let _lease = hold_host_lease(&mut host);
    let request = input(&host);
    {
        let (_guard, _, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        dispatch(&host, &request);
    }
    let service = cleaned_service(&host);
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&service.identity.data_dir.join(name), true).unwrap();
    }
    let blocked = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(blocked["blocker"]["blockerRequestId"], request.request_id);
    host.identity.generation = id();
    let held = storage::open_private(&service.identity.data_dir.join("owner.lock"), false).unwrap();
    held.try_lock_exclusive().unwrap();
    assert_eq!(
        host.stop_host(quit(&host)).await.unwrap()["state"],
        "blocked"
    );
    drop(held);
    let dir = storage::registry(&host.home, &service.identity.service_id).unwrap();
    let original =
        crate::records::fixture::read(&wire::operation_path(&host.home, &request.request_id));
    // 服务和清理证明即使相互吻合，也必须属于原 Host。
    let publish = |service: &Service| {
        let mut proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json")).unwrap();
        proof.owner = service.owner.clone();
        storage::write(&dir.join("cleanup.json"), &proof).unwrap();
        storage::write(&dir.join("service.json"), service).unwrap();
    };
    let mut foreign = service.clone();
    let Some(Owner::Host { host_id, .. }) = &mut foreign.owner else {
        panic!("expected Host-owned service");
    };
    *host_id = id();
    publish(&foreign);
    let refused = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(refused["blocker"]["blockerRequestId"], request.request_id);
    assert!(!host.home.join("host/retirements").exists());
    publish(&service);
    let stopped = host.stop_host(quit(&host)).await.unwrap();
    assert_eq!(stopped["state"], "completed", "{stopped}");
    assert_eq!(
        crate::records::fixture::read(&wire::operation_path(&host.home, &request.request_id)),
        original
    );
    let op = host.receipt(&request.request_id).unwrap().unwrap();
    assert_eq!(op.receipt["state"], "admissionUnknown");
    assert_eq!(op.evidence["stage"], "dispatchStarted");
    let audits = storage::json_records(&host.home.join("host/retirements"), false).unwrap();
    let audit: Value = storage::read(&audits[0]).unwrap();
    assert_eq!(audit["stopId"], stopped["requestId"]);
    assert_eq!(audit["requestId"], request.request_id);
    assert_eq!(audit["reason"], "supersededHostGeneration");
}

#[tokio::test(flavor = "current_thread")]
async fn superseded_dispatch_rejects_predecessor_and_propagates_lease_loss() {
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let lease = hold_host_lease(&mut host);
    let previous = cleaned_service(&host);
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&previous.identity.data_dir.join(name), true).unwrap();
    }
    let request = input(&host);
    {
        let (_guard, _, _) = host
            .admit_ensure(&request, false, None, None)
            .await
            .unwrap();
        dispatch(&host, &request);
        let launch = id();
        host.launch_handoff(&request.request_id, &launch, false)
            .unwrap();
        host.launch_handoff(&request.request_id, &launch, true)
            .unwrap();
    }
    host.identity.generation = id();
    let mut op = host.receipt(&request.request_id).unwrap().unwrap();
    for evidence in [json!(previous), json!({"generation":"invalid"})] {
        op.evidence["previousService"] = evidence;
        host.write_operation(&request.request_id, &op).unwrap();
        let result = host.stop_host(quit(&host)).await.unwrap();
        assert_eq!(result["state"], "blocked", "{result}");
        assert_eq!(result["blocker"]["blockerRequestId"], request.request_id);
        assert!(!host.home.join("host/retirements").exists());
    }
    op.evidence["previousService"] = json!(previous);
    host.write_operation(&request.request_id, &op).unwrap();
    cleaned_service(&host);
    drop(lease);
    assert!(
        host.stop_host(quit(&host))
            .await
            .unwrap_err()
            .to_string()
            .contains("readError")
    );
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
        let refused = host.stop_host(quit(&host)).await?;
        assert_eq!(refused["state"], "blocked", "{refused}");
        assert_eq!(refused["blocker"]["blockerRequestId"], request);
    }
    let mut wrong = json!(cleanup);
    wrong["identity"]["generation"] = json!(id());
    storage::write(&cleanup_path, &wrong)?;
    assert_eq!(host.stop_host(quit(&host)).await?["state"], "blocked");
    storage::write(&cleanup_path, &cleanup)?;
    let dead = previous.host_pid;
    previous.host_pid = std::process::id();
    op.evidence["previousService"] = json!(previous);
    host.write_operation(&request, &op)?;
    storage::write(&dir.join("service.json"), &previous)?;
    assert_eq!(host.stop_host(quit(&host)).await?["state"], "blocked");
    previous.host_pid = dead;
    op.evidence["previousService"] = json!(previous);
    host.write_operation(&request, &op)?;
    storage::write(&dir.join("service.json"), &previous)?;
    let stopped = host.stop_host(quit(&host)).await?;
    assert_eq!(stopped["state"], "completed", "{stopped}");
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

fn post_cutover_host(root: &std::path::Path) -> Result<(Host, PathBuf, Vec<std::fs::File>)> {
    post_cutover_host_with_peer(root, "peer")
}

fn post_cutover_host_with_peer(
    root: &std::path::Path,
    peer: &str,
) -> Result<(Host, PathBuf, Vec<std::fs::File>)> {
    let host = schedules::tests::fixture(root);
    let mut routes = vec![];
    let mut targets = vec![];
    let mut locks = vec![];
    for project in ["project", peer] {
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
        let registry = storage::registry(&host.home, &instance)?;
        storage::private_dir(&registry)?;
        storage::private_dir(&old.data_dir)?;
        use std::os::unix::fs::PermissionsExt;
        let mode = if project == "project" { 0o755 } else { 0o750 };
        std::fs::set_permissions(&old.data_dir, std::fs::Permissions::from_mode(mode))?;
        for path in [
            registry.join("start.lock"),
            old.data_dir.join("service.lock"),
            old.data_dir.join("owner.lock"),
        ] {
            locks.push(storage::open_private(&path, true)?);
        }
        routes.push(json!({"old":old,"new":new,"old_binding":crate::workbench_cutover::binding(&old)?,"new_binding":crate::workbench_cutover::binding(&new)?}));
        targets.push(json!({"projectId":project,"serviceId":instance,"serviceGeneration":id(),"requestId":id(),"dispatch":"started","receipt":{"state":"admissionUnknown"}}));
    }
    storage::open_private(&host.home.join("host.lock"), true)?;
    lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    let job = id();
    storage::write(
        &host.home.join("host/cutover-v2.json"),
        &json!({"version":2,"phase":"committed","host_owner_id":host.identity.host_id,"job":job,"projects":2}),
    )?;
    storage::write(
        &host.home.join("host/workbench-identities-v2.json"),
        &json!({"version":2,"host_owner_id":host.identity.host_id,"job":job,"routes":routes}),
    )?;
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
    Ok((host, path, locks))
}

#[tokio::test]
async fn only_remapped_stop_failures_emit_retirement_faults() -> Result<()> {
    use fs2::FileExt;
    let root = tempfile::tempdir()?;
    let peer = id();
    let (host, path, locks) = post_cutover_host_with_peer(root.path(), &peer)?;
    let _gate = host.gate(&peer)?.write_owned().await;
    let mut op: Operation = crate::records::read(&path)?;
    let target = &mut op.receipt["projects"][1];
    let old_id = target["serviceId"].take();
    target["serviceId"] = json!(Host::service_id(&host.slots.borrow()[&peer].registration));
    let faults = || {
        crate::fault_events::snapshot()
            .into_iter()
            .filter(|e| e.scope == "host.retireRemappedStop" && e.resource_id == peer)
            .map(|e| e.code)
            .collect::<Vec<_>>()
    };
    crate::records::write(&path, &op)?;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    assert!(faults().is_empty(), "{:?}", faults());
    assert!(!host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);

    op.receipt["projects"][1]["serviceId"] = old_id;
    op.receipt["state"] = json!("acceptedPending");
    crate::records::write(&path, &op)?;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    assert!(faults().is_empty(), "{:?}", faults());

    op.receipt["state"] = json!("admissionUnknown");
    crate::records::write(&path, &op)?;
    let lock = locks.last().unwrap();
    lock.try_lock_exclusive()?;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    assert_eq!(faults(), ["remappedStopLockBusy"]);
    assert!(!host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);

    FileExt::unlock(lock)?;
    host.slots
        .borrow_mut()
        .get_mut(&peer)
        .unwrap()
        .uncertain_start = true;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    let expected = ["remappedStopLockBusy", "remappedStopUnverified"];
    assert_eq!(faults(), expected);
    assert!(!host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);

    host.slots
        .borrow_mut()
        .get_mut(&peer)
        .unwrap()
        .uncertain_start = false;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    assert!(host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);
    std::fs::remove_file(host.home.join("host/cutover-v2.json"))?;
    host.reconcile_pending_blockers_locked(&peer, &id()).await?;
    assert!(!host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);
    assert_eq!(faults(), expected);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn post_cutover_activation_rechecks_old_and_current_stop_targets() -> Result<()> {
    use fs2::FileExt;
    let root = tempfile::tempdir()?;
    let (host, path, mut locks) = post_cutover_host(root.path())?;
    let host = Rc::new(host);
    let bytes = crate::records::fixture::read(&path);
    let op: Operation = crate::records::read(&path)?;
    let original = op.receipt["requestId"].as_str().unwrap();
    let current = host.slots.borrow()["project"].registration.clone();
    locks.push(storage::open_private(
        &current.data_dir.join("service.lock"),
        false,
    )?);
    let request = input(&host);
    let live = host.install_live_ensure("project", &request.request_id)?;
    let activate = || host.admit_ensure(&request, false, None, Some(&live.entry));
    for lock in locks {
        lock.try_lock_exclusive()?;
        let error = activate().await.unwrap_err();
        assert!(format!("{error:#}").contains(original), "{error:#}");
        assert!(!live.entry.admitted.get());
    }
    let mut service = cleaned_service(&host);
    let file = storage::registry(&host.home, &service.identity.service_id)?.join("service.json");
    service.host_pid = std::process::id();
    service.core_pid = i32::MAX as u32;
    storage::write(&file, &service)?;
    assert!(activate().await.unwrap_err().to_string().contains(original));
    service.host_pid = i32::MAX as u32;
    storage::write(&file, &service)?;
    let (_guard, _, prior) = activate().await?;
    assert!(prior.is_none() && live.entry.admitted.get());
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn post_cutover_embedded_stop_requires_exact_cleanup_and_both_directories() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (host, path, locks) = post_cutover_host(root.path())?;
    let bytes = crate::records::fixture::read(&path);
    let op: Operation = crate::records::read(&path)?;
    let target = &op.receipt["projects"][0];
    let mut service = cleaned_service(&host);
    service.owner = Some(host.owner());
    service.endpoint = format!("in-process://{}", service.identity.generation);
    service.host_pid = std::process::id();
    service.core_pid = std::process::id();
    let dir = storage::registry(&host.home, &service.identity.service_id)?;
    let file = dir.join("service.json");
    let cleanup = dir.join("cleanup.json");
    let mut proof: storage::CleanupReceipt = storage::read(&cleanup)?;
    proof.owner = service.owner.clone();
    storage::write(&file, &service)?;
    let gate = host.gate("project")?.write_owned().await;
    let check = async |expected: bool| {
        host.reconcile_pending_blockers_locked("project", &id())
            .await?;
        assert_eq!(host.remapped_stop_retired(&op, target)?, expected);
        assert_eq!(host.check_send_recovery("project").await.is_ok(), expected);
        Ok::<_, anyhow::Error>(())
    };
    storage::write(&cleanup, &proof)?;
    check(true).await?;
    std::fs::remove_file(&cleanup)?;
    check(false).await?;
    let mut wrong = json!(proof);
    wrong["identity"]["generation"] = json!(id());
    storage::write(&cleanup, &wrong)?;
    check(false).await?;
    storage::write(&cleanup, &proof)?;
    for field in ["endpoint", "owner", "corePid", "hostPid"] {
        let mut changed = json!(service);
        match field {
            "endpoint" => changed[field] = json!(format!("in-process://{}", id())),
            "owner" => {
                changed[field]["generation"] = json!(id());
                let mut other = json!(proof);
                other[field] = changed[field].clone();
                storage::write(&cleanup, &other)?;
            }
            _ => changed[field] = json!(i32::MAX),
        }
        storage::write(&file, &changed)?;
        check(false).await?;
        storage::write(&cleanup, &proof)?;
    }
    storage::write(&file, &service)?;
    let inherited = storage::open_private(&service.identity.data_dir.join("service.lock"), false)?;
    inherited.try_lock_exclusive()?;
    check(false).await?;
    drop(inherited);
    let mut old = service.clone();
    old.identity.service_id = target["serviceId"].as_str().unwrap().into();
    old.identity.generation = target["serviceGeneration"].as_str().unwrap().into();
    old.identity.data_dir = host.home.join("old/project");
    old.endpoint = format!("in-process://{}", old.identity.generation);
    let old_file = storage::registry(&host.home, &old.identity.service_id)?.join("service.json");
    storage::write(&old_file, &old)?;
    check(false).await?;
    std::fs::remove_file(old_file)?;
    check(true).await?;
    let route = host.home.join("host/workbench-identities-v2.json");
    let original: Value = storage::read(&route)?;
    let mut changed = original.clone();
    changed["routes"][0]["old_binding"] = Value::Null;
    storage::write(&route, &changed)?;
    check(false).await?;
    storage::write(&route, &original)?;
    check(true).await?;
    drop(gate);

    locks.last().unwrap().try_lock_exclusive()?;
    let stopped = host.stop_host(quit(&host)).await?;
    assert_eq!(stopped["state"], "blocked", "{stopped}");
    assert_eq!(stopped["blocker"]["projectId"], "peer");
    assert_eq!(
        stopped["blocker"]["blockerRequestId"],
        op.receipt["requestId"]
    );
    assert!(!host.remapped_stop_retired(&op, &op.receipt["projects"][1])?);
    assert_eq!(crate::records::fixture::read(&path), bytes);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn post_cutover_real_project_activate() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(run_post_cutover_activation("project"))).await
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn post_cutover_real_peer_launch_and_stop() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(run_post_cutover_activation("peer"))).await
}

async fn run_post_cutover_activation(project: &str) -> Result<()> {
    let root = tempfile::tempdir_in("/tmp")?;
    let (mut host, path, _) = post_cutover_host(root.path())?;
    let _lease = hold_host_lease(&mut host);
    let bytes = crate::records::fixture::read(&path);
    let bin = PathBuf::from(std::env::var_os("AREAL_CORE_BIN").unwrap());
    host.bin = bin.parent().unwrap().canonicalize()?;
    let host = Rc::new(host);
    write_activation_inputs(&host, project)?;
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
            host.reconcile_pending_blockers_locked("project", &id())
                .await?;
        }
        activation.await?
    };
    assert_eq!(activated["state"], "ready", "{activated}");
    assert_eq!(
        activated["serviceGeneration"],
        host.ready_generation(project).unwrap()
    );
    host.check_send_recovery(project).await?;
    let generation = activated["serviceGeneration"].as_str().unwrap();
    assert!(areal_local_service::retirement::engine_generation_present(
        generation
    ));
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
    assert!(!areal_local_service::retirement::engine_generation_present(
        generation
    ));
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

#[tokio::test(flavor = "current_thread")]
async fn post_cutover_peer_start_preserves_retirement_under_contention() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (host, path, _) = post_cutover_host(root.path())?;
    let bytes = crate::records::fixture::read(&path);
    let op: Operation = crate::records::read(&path)?;
    let target = &op.receipt["projects"][1];
    assert_eq!(target["projectId"], "peer");
    let _peer = host.gate("peer")?.write_owned().await;
    host.reconcile_pending_blockers_locked("peer", &id())
        .await?;
    assert!(host.remapped_stop_retired(&op, target)?);
    host.begin_project_activation("peer", "launch", None, false);
    assert_eq!(host.slots.borrow()["peer"].state, "starting");
    assert!(host.slots.borrow()["peer"].writer.is_none());
    let _project = host.gate("project")?.write_owned().await;
    host.reconcile_pending_blockers_locked("project", &id())
        .await?;
    ensure!(
        host.remapped_stop_retired(&op, target)?,
        "lost peer retirement under contention"
    );
    host.check_send_recovery("peer").await?;
    assert_eq!(crate::records::fixture::read(&path), bytes);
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
        let (mut host, path, _) = post_cutover_host(root.path())?;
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

fn write_activation_inputs(host: &Host, project: &str) -> Result<()> {
    let r = host.slots.borrow()[project].registration.clone();
    let config = host.home.join("config.toml");
    std::fs::write(
        &config,
        r#"schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://127.0.0.1:9"
"#,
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
    write_activation_inputs(&host, "project")?;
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
