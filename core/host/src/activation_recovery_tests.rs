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

fn cleaned_service(host: &Host) -> Service {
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
    storage::write(&wire::operation_path(&host.home, &request), &record).unwrap();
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
fn deleted_space_project_does_not_poison_another_project_or_quit() {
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
    crate::space::TEST_ROOT.with(|r| r.set(root.clone()).unwrap());
    tokio::task::LocalSet::new().block_on(&runtime, space_case(root));
}

async fn space_case(root: PathBuf) {
    let source = crate::space::SpaceSource {
        profile: root.join("profile"),
        core_home: root.join("core"),
        host_home: root.join("old"),
    };
    for path in [&source.profile, &source.core_home, &source.host_home] {
        storage::private_dir(path).unwrap();
    }
    let space = id();
    crate::space::prepare_space(&space, source).unwrap();
    let manifest = crate::space::resolve_space(&space).unwrap();
    let home = PathBuf::from(manifest["hostHome"].as_str().unwrap());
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
    let mut pending: Operation = storage::read(&wire::operation_path(&home, &request)).unwrap();
    assert_eq!(pending.evidence["stage"], "preparing");
    pending.receipt["state"] = json!("acceptedPending");
    pending.receipt.as_object_mut().unwrap().remove("error");
    storage::write(&wire::operation_path(&home, &request), &pending).unwrap();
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
    let recovered: Operation = storage::read(&path).unwrap();
    assert_eq!(recovered.receipt["state"], "blocked");
    // 模拟已派发但尚未发布描述符时丢失响应。
    pending.evidence = json!({"stage":"dispatchStarted","owner":{"kind":"host","generation":client.identity().generation,"hostId":client.identity().host_id},"serviceId":"unpublished"});
    storage::write(&path, &pending).unwrap();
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
    assert_eq!(
        connected.operation(&request).await.unwrap().unwrap()["state"],
        "admissionUnknown"
    );
    assert_eq!(connected.list().await.unwrap().len(), 2);
    // 只有测试注入的假派发没有执行者，恢复真实原始拒绝后再验证正常退出。
    storage::write(&path, &recovered).unwrap();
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
        let mut op: Operation = storage::read(&path).unwrap();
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
        if anomaly == "missing-evidence" {
            storage::write(&path, &json!({"receipt":op.receipt,"digest":op.digest})).unwrap();
        } else {
            storage::write(&path, &op).unwrap();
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
        "completed"
    );
    assert!(!dir.try_exists().unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn unpublished_prior_dispatch_only_skips_exit_target_with_free_locks() {
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let mut host = schedules::tests::fixture(root.path());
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
        "completed"
    );
    assert_eq!(
        host.receipt(&request.request_id).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}
