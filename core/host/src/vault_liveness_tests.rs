use super::*;
use std::sync::{
    Condvar, Mutex as BlockingMutex,
    atomic::{AtomicUsize, Ordering},
};

// 屏障由 Host 线程之外持有；断言失败也必须释放真实写调用并回收线程。
#[derive(Default)]
struct WriteGate {
    released: BlockingMutex<bool>,
    changed: Condvar,
}

impl WriteGate {
    fn wait(&self) {
        let mut released = self.released.lock().unwrap();
        while !*released {
            released = self.changed.wait(released).unwrap();
        }
    }

    fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.changed.notify_all();
    }
}

struct ReleaseOnDrop(Arc<WriteGate>);
impl Drop for ReleaseOnDrop {
    fn drop(&mut self) {
        self.0.release();
    }
}

async fn authenticate(stream: std::os::unix::net::UnixStream) -> BufReader<UnixStream> {
    stream.set_nonblocking(true).unwrap();
    let mut reader = BufReader::new(UnixStream::from_std(stream).unwrap());
    send(
        &mut reader,
        "hello",
        json!({"authToken":"fixture","protocolVersions":[1],"capabilities":[]}),
    )
    .await;
    let hello = wire::read(&mut reader).await.unwrap().unwrap();
    assert!(hello.get("error").is_none(), "{hello}");
    reader
}

async fn send(reader: &mut BufReader<UnixStream>, method: &str, params: Value) {
    wire::write(
        reader.get_mut(),
        &json!({"version":1,"id":method,"method":method,"params":params}),
    )
    .await
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn blocked_vault_write_keeps_other_authenticated_reads_live_and_receipt_pending() {
    blocked_write(false).await;
}

#[tokio::test(flavor = "current_thread")]
async fn blocked_subscription_handoff_keeps_original_receipt_and_survives_disconnect() {
    blocked_write(true).await;
}

#[tokio::test(flavor = "current_thread")]
async fn history_preparation_defers_inflight_subscription_and_recovers_original_slot() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let mut host = schedules::tests::fixture(&base);
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&host.home).unwrap();
    registry.vault = crate::vault::Vault::isolated_files(&host.home);
    let core = base.join("core");
    let profile = base.join("profile");
    storage::private_dir(&core).unwrap();
    storage::private_dir(&profile).unwrap();

    let source = crate::workbench_owner::Source {
        profile,
        core_home: core,
        legacy_service_home: base.join("legacy"),
    };
    let source = registry.register_fixture(&source);
    let provider = "AREAL_CREDENTIAL_arena";
    let openai = "AREAL_CREDENTIAL_areal_openai";
    registry.vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"slot":{"kind":"providerCredential","sourceId":source,"reference":provider},"expectedRevision":0,"value":"synthetic-arena"}), &host.identity.generation, &registry).unwrap();
    registry
        .vault
        .replace_subscription_transport(
            &source,
            &uuid::Uuid::new_v4().to_string(),
            0,
            json!({"token":"old-synthetic","port":1234}),
            &registry,
        )
        .unwrap();
    storage::private_dir(&host.home.join("host/subscription-owners")).unwrap();
    storage::write(
        &host
            .home
            .join("host/subscription-owners")
            .join(format!("{source}.json")),
        &json!({"owner":"nativeV1"}),
    )
    .unwrap();
    std::fs::write(host.home.join("config.toml"), "schema_version=2\n[model]\nname='fixture'\n[model.providers.default]\nendpoint='http://127.0.0.1:1/v1/chat/completions'\napi_key_env='AREAL_CREDENTIAL_arena'\n").unwrap();
    storage::private_dir(&host.bin).unwrap();
    for name in [
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ] {
        std::fs::write(host.bin.join(name), "fixture").unwrap();
    }
    let gate = Arc::new(WriteGate::default());
    let release = ReleaseOnDrop(gate.clone());
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let entered = BlockingMutex::new(Some(entered_tx));
    registry.vault.before_write = Some(Arc::new(move || {
        if let Some(entered) = entered.lock().unwrap().take() {
            let _ = entered.send(());
        }
        gate.wait();
    }));
    host.registry = registry.into();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.credentials
            .insert(openai.into(), "do-not-use-cached-token".into());
        slot.imported_credentials.insert(openai.into());
    }
    let request = uuid::Uuid::new_v4().to_string();
    let mut writing = Box::pin(host.registry.vault.replace_subscription_transport_async(
        &source,
        &request,
        1,
        json!({"token":"new-synthetic","port":1234}),
        &host.registry,
    ));
    tokio::select! {
        result=entered_rx=>result.unwrap(),
        result=&mut writing=>panic!("write ended before barrier: {result:?}"),
    }
    let arena = Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        project_id: "project".into(),
        no_auto_restart: false,
        resume_scheduling: false,
        launch_inputs: Some(LaunchInputs {
            workspace: base.join("workspace"),
            cwd: base.join("workspace"),
            config_home: host.home.clone(),
            homedir: Some(base.join("isolated-home")),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: BTreeMap::new(),
            credential_names: vec![provider.into(), openai.into()],
            options: areal_local_service::LocalArgs {
                model: Some("fixture".into()),
                ..Default::default()
            },
        }),
        credentials: BTreeMap::new(),
    };
    let prepared = tokio::time::timeout(Duration::from_secs(1), host.ensure_inner(&arena)).await;
    let mut chatgpt = arena.clone();
    chatgpt.launch_inputs.as_mut().unwrap().options.api_key_env = Some(openai.into());
    let waiting_chatgpt =
        tokio::time::timeout(Duration::from_millis(50), host.ensure_inner(&chatgpt)).await;
    let mut unknown = arena.clone();
    unknown.launch_inputs.as_mut().unwrap().options.api_key_env =
        Some("UNRESOLVED_CREDENTIAL".into());
    let waiting_unknown =
        tokio::time::timeout(Duration::from_millis(50), host.ensure_inner(&unknown)).await;
    let pending = host
        .registry
        .vault
        .operation_async(&request, &host.registry)
        .await
        .unwrap()
        .unwrap();
    let cached = host.slots.borrow()["project"].credentials[openai].clone();
    let saved_path = host
        .home
        .join("host/launch")
        .join(storage::digest(b"project"))
        .join("inputs.json");
    // 未进入 before_launch 前不得提前覆盖 inputs.json；启动投影从本次 prepare_activation 结果核验。
    assert!(
        storage::read_optional::<LaunchInputs>(&saved_path)
            .unwrap()
            .is_none()
    );
    let projected = host.slots.borrow()["project"].last_prepared_inputs.clone();
    release.0.release();
    let done = writing.await.unwrap();
    assert!(
        prepared
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("missing activation receipt"),
        "Arena must reach the prepared launch boundary"
    );
    for prepared in [waiting_chatgpt, waiting_unknown] {
        assert!(
            prepared
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("missing activation receipt"),
            "pending execution credentials must not block the history launch boundary"
        );
    }
    assert_eq!(pending["state"], "acceptedPending");
    assert_eq!(cached, "do-not-use-cached-token");
    assert!(
        !projected
            .unwrap()
            .credential_names
            .contains(&openai.to_owned())
    );
    assert_eq!(done["revision"], 2);
    let resumed = host.ensure_inner(&chatgpt).await.unwrap_err();
    assert!(
        resumed.to_string().contains("missing activation receipt"),
        "{resumed:#}"
    );
    assert_eq!(
        host.slots.borrow()["project"].credentials[openai],
        "new-synthetic"
    );
    let restored = host.slots.borrow()["project"]
        .last_prepared_inputs
        .clone()
        .unwrap();
    assert!(restored.credential_names.contains(&openai.to_owned()));
}

#[tokio::test(flavor = "current_thread")]
async fn project_preparation_isolates_pending_migration_credentials_without_losing_them() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let mut host = schedules::tests::fixture(&base);
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&host.home).unwrap();
    registry.vault = crate::vault::Vault::isolated_files(&host.home);
    let core = base.join("core");
    let profile = base.join("profile");
    storage::private_dir(&core).unwrap();
    storage::private_dir(&profile).unwrap();
    let source = crate::workbench_owner::Source {
        profile,
        core_home: core,
        legacy_service_home: base.join("legacy"),
    };
    let request = registry.pending_credentials_fixture(
        &source,
        &[
            "AREAL_CREDENTIAL_arena",
            "AREAL_CREDENTIAL_other",
            "AREAL_CREDENTIAL_areal_openai",
        ],
    );
    registry.seed_fixture(&request, "AREAL_CREDENTIAL_arena", json!("synthetic-arena"));
    let deferred = ["AREAL_CREDENTIAL_other", "AREAL_CREDENTIAL_areal_openai"];
    std::fs::write(host.home.join("config.toml"), "schema_version=2\n[model]\nname='fixture'\n[model.providers.default]\nendpoint='http://127.0.0.1:1/v1/chat/completions'\napi_key_env='AREAL_CREDENTIAL_arena'\n").unwrap();
    storage::private_dir(&host.bin).unwrap();
    for name in [
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ] {
        std::fs::write(host.bin.join(name), "fixture").unwrap();
    }
    host.registry = registry.into();
    for name in deferred {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.credentials
            .insert(name.into(), "do-not-use-cached-token".into());
        slot.imported_credentials.insert(name.into());
    }
    let arena = Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        project_id: "project".into(),
        no_auto_restart: false,
        resume_scheduling: false,
        launch_inputs: Some(LaunchInputs {
            workspace: base.join("workspace"),
            cwd: base.join("workspace"),
            config_home: host.home.clone(),
            homedir: Some(base.join("isolated-home")),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: BTreeMap::new(),
            credential_names: vec![
                "AREAL_CREDENTIAL_arena".into(),
                deferred[0].into(),
                deferred[1].into(),
            ],
            options: areal_local_service::LocalArgs {
                model: Some("fixture".into()),
                ..Default::default()
            },
        }),
        credentials: BTreeMap::new(),
    };
    let prepared = host.ensure_inner(&arena).await.unwrap_err();
    assert!(
        prepared.to_string().contains("missing activation receipt"),
        "safe Arena launch failed: {prepared:#}"
    );
    let saved_path = host
        .home
        .join("host/launch")
        .join(storage::digest(b"project"))
        .join("inputs.json");
    assert!(
        storage::read_optional::<LaunchInputs>(&saved_path)
            .unwrap()
            .is_none()
    );
    let projected = host.slots.borrow()["project"]
        .last_prepared_inputs
        .clone()
        .unwrap();
    for name in deferred {
        assert!(!projected.credential_names.contains(&name.to_owned()));
        assert_eq!(
            host.slots.borrow()["project"].credentials[name],
            "do-not-use-cached-token"
        );
    }
    for selected in [deferred[0], deferred[1], "UNRESOLVED_CREDENTIAL"] {
        let mut explicit = arena.clone();
        explicit.launch_inputs.as_mut().unwrap().options.api_key_env = Some(selected.into());
        let failure = host.ensure_inner(&explicit).await.unwrap_err();
        assert!(
            failure.to_string().contains("missing activation receipt"),
            "{failure:#}"
        );
    }
    assert_eq!(
        host.registry.operation(&request).unwrap().unwrap()["state"],
        "acceptedPending"
    );
    host.registry
        .seed_fixture(&request, deferred[0], json!("synthetic-restored"));
    host.registry.seed_fixture(
        &request,
        deferred[1],
        json!({"token":"synthetic-restored","port":1234}),
    );
    // A 的非交互成功读可复用，B 首读逐项注入失败。选择 B 也必须到达历史启动边界。
    let b = deferred[0];
    let a = "AREAL_CREDENTIAL_arena";
    for code in [
        "storageAuthorizationRequired",
        "storageLocked",
        "storageMissing",
        "credentialHostRestartRequired",
        "envelopeCorrupted",
        "storageBusy",
        "storageTimeout",
    ] {
        host.registry.vault.read_failure.set(Some(code));
        for selected in [a, b] {
            let mut launch = arena.clone();
            let inputs = launch.launch_inputs.as_mut().unwrap();
            inputs.options.api_key_env = Some(selected.into());
            inputs.credential_names.retain(|n| n != deferred[1]);
            launch.credentials.insert(b.into(), String::new());
            let before = host.registry.vault.backend_read_count();
            let failure = host.ensure_inner(&launch).await.unwrap_err();
            assert!(
                failure.to_string().contains("missing activation receipt"),
                "{failure:#}"
            );
            assert_eq!(host.registry.vault.backend_read_count(), before + 1);
            let slots = host.slots.borrow();
            let slot = &slots["project"];
            assert_eq!(slot.credentials[a], "synthetic-arena");
            assert!(!slot.credentials.contains_key(b));
            assert_eq!(slot.last_credential_issues[b], code);
        }
        let mut launch = arena.clone();
        launch
            .launch_inputs
            .as_mut()
            .unwrap()
            .credential_names
            .retain(|n| n != deferred[1]);
        launch
            .credentials
            .insert(b.into(), "synthetic-override".into());
        let before = host.registry.vault.backend_read_count();
        let failure = host.ensure_inner(&launch).await.unwrap_err();
        assert!(
            failure.to_string().contains("missing activation receipt"),
            "{failure:#}"
        );
        assert_eq!(host.registry.vault.backend_read_count(), before);
        let slots = host.slots.borrow();
        assert!(slots["project"].last_credential_issues.is_empty());
        assert!(!slots["project"].credentials.contains_key(b));
    }
    host.registry.vault.read_failure.set(None);
    for selected in deferred {
        let mut explicit = arena.clone();
        explicit.launch_inputs.as_mut().unwrap().options.api_key_env = Some(selected.into());
        assert!(
            host.ensure_inner(&explicit)
                .await
                .unwrap_err()
                .to_string()
                .contains("missing activation receipt")
        );
        assert_eq!(
            host.slots.borrow()["project"].credentials[selected],
            "synthetic-restored"
        );
    }
}

async fn blocked_write(handoff: bool) {
    let root = tempfile::tempdir().unwrap();
    let root_path = root.path().to_owned();
    let gate = Arc::new(WriteGate::default());
    let release = ReleaseOnDrop(gate.clone());
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let (finished_tx, finished_rx) = tokio::sync::oneshot::channel();
    let writes = Arc::new(AtomicUsize::new(0));
    let worker_writes = writes.clone();
    let pairs: Vec<_> = (0..4)
        .map(|_| std::os::unix::net::UnixStream::pair().unwrap())
        .collect();
    let (clients, servers): (Vec<_>, Vec<_>) = pairs.into_iter().unzip();
    let worker = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(tokio::task::LocalSet::new().run_until(async move {
                let mut host = schedules::tests::fixture(&root_path);
                host.slots.borrow_mut().clear();
                let mut registry = crate::workbench_owner::WorkbenchOwner::new(&host.home).unwrap();
                registry.vault = crate::vault::Vault::isolated_files(&host.home);
                let core = root_path.join("core");
                let profile = root_path.join("profile");
                storage::private_dir(&core).unwrap();
                storage::private_dir(&profile).unwrap();

                let source = crate::workbench_owner::Source {
                    profile,
                    core_home: core,
                    legacy_service_home: root_path.join("legacy"),
                };
                let source_id = registry.register_fixture(&source);
                let migration_id = registry.source_migration_id(&source_id).unwrap();
                let slot = json!({"kind":"subscriptionTransport","sourceId":source_id});
                let entered = BlockingMutex::new(Some(entered_tx));
                registry.vault.before_write = Some(Arc::new(move || {
                    worker_writes.fetch_add(1, Ordering::SeqCst);
                    if let Some(entered) = entered.lock().unwrap().take() {
                        let _ = entered.send(());
                    }
                    gate.wait();
                }));
                host.registry = registry.into();
                let generation = host.identity.generation.clone();
                let host = Rc::new(host);
                let mut tasks = tokio::task::JoinSet::new();
                let mut finished = Some(finished_tx);
                for (index, stream) in servers.into_iter().enumerate() {
                    stream.set_nonblocking(true).unwrap();
                    let host = host.clone();
                    let finished = if index == 0 { finished.take() } else { None };
                    tasks.spawn_local(async move {
                        let result =
                            connection_loop(host, UnixStream::from_std(stream).unwrap()).await;
                        if let Some(finished) = finished {
                            let _ = finished.send(());
                            if let Err(error) = result {
                                assert!(
                                    error.downcast_ref::<std::io::Error>().is_some_and(
                                        |error| matches!(
                                            error.kind(),
                                            std::io::ErrorKind::BrokenPipe
                                                | std::io::ErrorKind::ConnectionReset
                                        )
                                    ),
                                    "{error}"
                                );
                            }
                            Ok(())
                        } else {
                            result
                        }
                    });
                }
                ready_tx.send((generation, slot, migration_id)).unwrap();
                while let Some(result) = tasks.join_next().await {
                    result.unwrap().unwrap();
                }
                host.close_subscriptions().await;
            }));
    });
    let (generation, slot, migration_id) = ready_rx.await.unwrap();
    let mut clients = clients.into_iter();
    let mut writing = authenticate(clients.next().unwrap()).await;
    let mut status = authenticate(clients.next().unwrap()).await;
    let mut operation = authenticate(clients.next().unwrap()).await;
    let mut checking = authenticate(clients.next().unwrap()).await;
    let request = uuid::Uuid::new_v4().to_string();
    let vault_params = json!({"requestId":request,"expectedGeneration":generation,"slot":slot,"expectedRevision":0,"value":{"synthetic":true}});
    let method = if handoff {
        "subscription.handoff"
    } else {
        "vault.replace"
    };
    let params = if handoff {
        json!({"requestId":request,"expectedGeneration":generation,"sourceId":slot["sourceId"],"migrationId":migration_id,"expectedAccountRevision":0,"expectedTransportRevision":0,"network":{}})
    } else {
        vault_params.clone()
    };
    send(&mut writing, method, params.clone()).await;
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .expect("fixture write did not reach the accepted-pending barrier")
        .unwrap();
    let original_path = root
        .path()
        .join("home/host/subscription-operations")
        .join(format!("{request}.json"));
    let original: Option<Value> = if handoff {
        Some(storage::read(&original_path).unwrap())
    } else {
        None
    };
    let vault_request = original.as_ref().map_or(request.as_str(), |record| {
        record["context"]["transportRequestId"].as_str().unwrap()
    });
    let receipt_path = root
        .path()
        .join("home/host/vault-operations")
        .join(format!("{vault_request}.json"));
    let before: Value = storage::read(&receipt_path).unwrap();
    assert_eq!(before["state"], "acceptedPending");
    send(&mut status, "host.status", json!({})).await;
    send(
        &mut operation,
        "host.operation",
        json!({"requestId":request}),
    )
    .await;
    // 有界等待是响应断言和死锁清理期限；写屏障只由显式释放事件推进。
    let (status_before_release, operation_before_release) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(1), wire::read(&mut status)),
        tokio::time::timeout(Duration::from_secs(1), wire::read(&mut operation)),
    );
    let status_progress = matches!(&status_before_release, Ok(Ok(Some(response))) if response.get("error").is_none() && response["id"] == "host.status");
    let operation_progress = matches!(&operation_before_release, Ok(Ok(Some(response))) if response.get("error").is_none() && response["id"] == "host.operation");
    send(&mut checking, method, params.clone()).await;
    let same = tokio::time::timeout(Duration::from_secs(1), wire::read(&mut checking)).await;
    let mut conflict = params.clone();
    if handoff {
        conflict["expectedAccountRevision"] = json!(9);
    } else {
        conflict["value"] = json!({"different":true});
    }
    let mut conflict_result = None;
    let mut busy_result = None;
    if same.is_ok() {
        send(&mut checking, method, conflict).await;
        conflict_result = Some(wire::read(&mut checking).await.unwrap().unwrap());
        let mut another = vault_params;
        another["requestId"] = json!(uuid::Uuid::new_v4().to_string());
        send(&mut checking, "vault.replace", another).await;
        busy_result =
            Some(tokio::time::timeout(Duration::from_millis(50), wire::read(&mut checking)).await);
    }
    let while_blocked: Value = storage::read(&receipt_path).unwrap();
    drop(writing);
    release.0.release();
    tokio::time::timeout(Duration::from_secs(5), finished_rx)
        .await
        .unwrap()
        .unwrap();
    let completed: Value = storage::read(&receipt_path).unwrap();
    let original_completed: Option<Value> = if handoff {
        Some(storage::read(&original_path).unwrap())
    } else {
        None
    };
    let queued_result = match busy_result {
        Some(Err(_)) => wire::read(&mut checking).await.unwrap().unwrap(),
        Some(Ok(Ok(Some(value)))) => panic!("另一写入不应在原事务完成前执行: {value}"),
        _ => Value::Null,
    };
    if same.is_err() {
        wire::read(&mut checking).await.unwrap().unwrap();
    }
    if status_before_release.is_err() {
        wire::read(&mut status).await.unwrap().unwrap();
    }
    if operation_before_release.is_err() {
        wire::read(&mut operation).await.unwrap().unwrap();
    }
    drop((checking, status, operation));
    worker.join().unwrap();
    eprintln!(
        "vault barrier: status_progress={}, operation_progress={}, pending_during_write={}, final_state={}, final_revision={}",
        status_before_release.is_ok(),
        operation_before_release.is_ok(),
        while_blocked["state"],
        completed["state"],
        completed["revision"]
    );
    assert_eq!(
        while_blocked, before,
        "原写尚在进行时不能按缺失 entry 提前结算"
    );
    assert_eq!(completed["state"], "completed");
    assert_eq!(completed["revision"], 1);
    assert_eq!(
        writes.load(Ordering::SeqCst),
        if handoff { 2 } else { 1 },
        "同 ID 复查与断连不得重放凭据写入"
    );
    if let Ok(Ok(Some(response))) = same {
        assert_eq!(
            response["result"],
            original
                .as_ref()
                .map_or(&before, |record| &record["receipt"])
                .clone()
        );
    } else {
        panic!("同 ID 复查被凭据写屏障阻塞");
    }
    if let Some(original) = original_completed {
        assert_eq!(original["receipt"]["state"], "completed", "{original}");
        assert_eq!(original["receipt"]["result"]["owner"], "nativeV1");
        assert_eq!(original["receipt"]["result"]["transportRevision"], 2);
    }
    assert_eq!(conflict_result.unwrap()["error"]["code"], "requestConflict");
    assert_eq!(queued_result["error"]["code"], "revisionConflict");
    if let Ok(Ok(Some(response))) = &operation_before_release {
        assert_eq!(response["result"]["operation"]["state"], "acceptedPending");
    }
    assert!(
        status_progress && operation_progress,
        "Keychain 写屏障阻塞了其他已认证连接的状态和原回执读取"
    );
}

#[tokio::test]
#[ignore = "make fault-matrix supplies the matching CLI, Runtime and Node dependencies"]
async fn live_chat_and_side_under_contention() -> Result<()> {
    tokio::task::LocalSet::new()
        .run_until(contended_vault())
        .await
}

async fn contended_vault() -> Result<()> {
    let root = tempfile::tempdir()?;
    let base = root.path().canonicalize()?;
    let home = base.join("home");
    let bin_dir = PathBuf::from(std::env::var("AREAL_TEST_BIN_DIR")?);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let options = RunOptions {
        home: home.clone(),
        bin_dir,
    };
    let mut task = tokio::task::spawn_local(
        tests::SETUP_VAULT.scope(home, PUBLISHED.scope(tx, run_local(options))),
    );
    let host = tokio::select! {
        result = &mut task => { result??; anyhow::bail!("Host exited before publication") },
        Some(host) = rx.recv() => host,
    };
    let vault = &host.registry.vault;
    let generation = &host.identity.generation;
    let source = host
        .registry
        .native_owner()?
        .context("missing native owner")?;
    let slot = |name: &str| crate::vault::Slot::ProviderCredential {
        source_id: source.clone(),
        reference: format!("AREAL_CREDENTIAL_{name}"),
    };
    let replace = json!({
        "requestId": uuid::Uuid::new_v4(), "expectedGeneration": generation,
        "slot": slot("b"), "expectedRevision": 0, "value": "synthetic-b"
    });
    vault
        .dispatch_async("vault.replace", replace, generation, &host.registry)
        .await?;
    let lock = vault.hold_slot_for_test(&slot("a")).await;
    let mut blocked = Box::pin(vault.dispatch_async(
        "vault.read",
        json!({"slot":slot("a")}),
        generation,
        &host.registry,
    ));
    assert!(futures_util::poll!(&mut blocked).is_pending());
    // 只由本测试释放 A。B 必须先完成两次真实模型请求，超时仅用于终止死锁。
    let mut node = tokio::process::Command::new("node");
    node.args(["../../scripts/fault-process.mjs", "vault"])
        .arg(base)
        .arg(generation)
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(60), node.output()).await;
    let pending = futures_util::poll!(&mut blocked).is_pending();
    drop(lock);
    if pending {
        blocked.await?;
    }
    let client = crate::Client::connect_at(host.home.clone()).await?;
    let stop = client
        .stop(
            &uuid::Uuid::new_v4().to_string(),
            generation,
            crate::StopStrategy::Cancel,
        )
        .await?;
    assert_eq!(stop["state"], "completed");
    task.await??;
    let output = result??;
    ensure!(
        output.status.success() && output.stdout.ends_with(b"PASS vault\n"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    ensure!(pending, "slot A was not blocked through Side completion");
    Ok(())
}
