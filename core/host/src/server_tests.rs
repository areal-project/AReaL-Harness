use super::*;
use crate::{Client, ProjectSource};
use fs2::FileExt;
#[test]
fn task_rejection_keeps_safe_core_code_and_definitive_outcome_on_local_wire() {
    let error: anyhow::Error = task_catalog::TaskRejection(
        json!({"code":-32009,"message":"private","data":{"outcome":{"kind":"rejected"}}}),
    )
    .into();
    assert_eq!(
        local_command_error(&error),
        json!({"code":"TASK_REJECTED","message":"Core rejected task request","coreCode":-32009,"coreError":{"code":-32009,"message":"Core rejected task request","data":{"outcome":{"kind":"rejected"}}}})
    );
}

#[tokio::test(flavor = "current_thread")]
async fn project_registration_is_idempotent_and_rejects_duplicate_data_dir_before_binding() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    storage::private_dir(&host.home.join("host/projects")).unwrap();
    let registration = ProjectRegistration {
        project_id: "canonical-project".into(),
        workspace: root.path().join("workspace"),
        data_dir: host.home.join("data/canonical-project"),
        source: ProjectSource::Cli,
        default_binding: true,
    };
    let request_id = uuid::Uuid::new_v4().to_string();
    let first = host
        .register(Register {
            request_id: request_id.clone(),
            expected_generation: host.identity.generation.clone(),
            registration: registration.clone(),
            bind_existing: false,
        })
        .await
        .unwrap();
    assert_eq!(first["created"], true);

    // 同一 requestId 和同一 registration 必须返回原始结果，不得重复写入。
    assert_eq!(
        host.register(Register {
            request_id: request_id.clone(),
            expected_generation: host.identity.generation.clone(),
            registration: registration.clone(),
            bind_existing: false,
        })
        .await
        .unwrap(),
        first
    );
    // 新 requestId 也必须复用已登记身份，而不是创建第二个 project。
    let repeated = host
        .register(Register {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            registration: registration.clone(),
            bind_existing: false,
        })
        .await
        .unwrap();
    assert_eq!(repeated["created"], false);
    assert_eq!(host.registrations().len(), 2);

    // 两个客户端登记不能共享同一个 dataDir 却使用不同 canonical projectId。
    let duplicate = ProjectRegistration {
        project_id: "duplicate-store".into(),
        source: ProjectSource::Cli,
        ..registration.clone()
    };
    let duplicate_request = uuid::Uuid::new_v4().to_string();
    let error = host
        .register(Register {
            request_id: duplicate_request.clone(),
            expected_generation: host.identity.generation.clone(),
            registration: duplicate,
            bind_existing: true,
        })
        .await
        .unwrap_err();
    assert!(error.to_string().contains("dataDirConflict"), "{error:#}");
    assert_eq!(
        host.receipt(&duplicate_request).unwrap().unwrap().receipt["state"],
        "blocked"
    );

    let default_conflict = ProjectRegistration {
        project_id: "default-twin".into(),
        data_dir: host.home.join("data/default-twin"),
        ..registration
    };
    let default_request = uuid::Uuid::new_v4().to_string();
    let error = host
        .register(Register {
            request_id: default_request.clone(),
            expected_generation: host.identity.generation.clone(),
            registration: default_conflict,
            bind_existing: false,
        })
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("defaultBindingConflict"),
        "{error:#}"
    );
    assert_eq!(
        host.receipt(&default_request).unwrap().unwrap().receipt["state"],
        "blocked"
    );
    assert_eq!(host.registrations().len(), 2);
}

#[tokio::test(flavor = "current_thread")]
async fn project_registration_rejects_cli_gui_alias_collision_in_either_order() {
    for gui_first in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(schedules::tests::fixture(root.path()));
        host.slots.borrow_mut().clear();
        let base = root.path().canonicalize().unwrap();
        let profile = base.join("profile");
        let core = base.join("core");
        for path in [&profile, &core, &host.home.join("host/projects")] {
            storage::private_dir(path).unwrap();
        }
        host.registry.register_source(serde_json::from_value(json!({
            "requestId":uuid::Uuid::new_v4(),
            "expectedGeneration":host.identity.generation,
            "source":{"profile":profile,"coreHome":core,"legacyServiceHome":base.join("old")}
        })).unwrap()).unwrap();
        let alias =
            storage::digest(base.join("workspace").as_os_str().as_encoded_bytes())[..24].to_owned();
        let cli = ProjectRegistration {
            project_id: alias.clone(),
            workspace: base.join("workspace"),
            data_dir: host.home.join("cli-state"),
            source: ProjectSource::Cli,
            default_binding: false,
        };
        let gui = ProjectRegistration {
            project_id: uuid::Uuid::new_v4().to_string(),
            data_dir: core.join(&alias).join("state"),
            source: ProjectSource::Gui {
                profile,
                legacy_project_id: alias,
            },
            default_binding: true,
            ..cli.clone()
        };
        let (first, second) = if gui_first { (gui, cli) } else { (cli, gui) };
        let request = |registration| Register {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            registration,
            bind_existing: false,
        };
        assert_eq!(
            host.register(request(first.clone())).await.unwrap()["created"],
            true
        );
        assert_eq!(
            host.register(request(first.clone())).await.unwrap()["created"],
            false
        );
        for bind_existing in [false, true] {
            let mut conflict = request(second.clone());
            conflict.registration.default_binding |= bind_existing;
            conflict.bind_existing = bind_existing;
            let id = conflict.request_id.clone();
            let err = host.register(conflict).await.unwrap_err();
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "aliasConflict"
            );
            let receipt = host.receipt(&id).unwrap().unwrap().receipt;
            assert_eq!(receipt["state"], "blocked");
            assert_eq!(receipt["error"]["code"], "aliasConflict");
        }
        assert!(!host.record_path(&second.project_id).exists());
        assert!(!second.data_dir.exists());
        assert!(!host.home.join("workspaces").exists());
        assert_eq!(host.registrations(), vec![first]);
        let navigation = host
            .registry
            .navigation_sources(&host.registrations())
            .unwrap();
        assert_eq!(navigation[0].bindings.len(), 1);
        if gui_first {
            // 工作树创建已完成，恢复登记时若目标别名被占用，不能继续准备或改写原回执。
            let target = base.join("checkout");
            storage::private_dir(&target).unwrap();
            let target_alias =
                storage::digest(target.as_os_str().as_encoded_bytes())[..24].to_owned();
            host.register(request(ProjectRegistration {
                project_id: target_alias.clone(),
                workspace: target.clone(),
                ..second
            }))
            .await
            .unwrap();
            let logical = &navigation[0].bindings[0].alias;
            let id = uuid::Uuid::new_v4().to_string();
            let directory = core.join("worktree-requests");
            storage::private_dir(&directory).unwrap();
            let path = directory.join(format!("{id}.json"));
            let original = json!({"kind":"thread","requestId":id,"projectId":logical,
                "parameters":{"worktree":{"mode":"worktree"}},"state":"created",
                "record":{"cwd":target},"usesSource":false});
            storage::write(&path, &original).unwrap();
            let err = worktree_catalog::prepare_thread_target(
                &host,
                &navigation[0].source_id,
                logical,
                json!({"requestId":id,"worktree":{"mode":"worktree"}}),
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "aliasConflict"
            );
            assert_eq!(storage::read::<Value>(&path).unwrap(), original);
            assert!(!core.join(target_alias).exists());
            assert_eq!(host.registrations().len(), 2);
        } else {
            // 选择相同目录时不能把 CLI 回退 ID 当成已登记的 GUI 绑定。
            let result = worktree_catalog::add_project(
                &host,
                &navigation[0].source_id,
                json!({"root":base.join("workspace")}),
            )
            .await;
            assert_eq!(
                result
                    .unwrap_err()
                    .downcast_ref::<wire::Error>()
                    .unwrap()
                    .code,
                "aliasConflict"
            );
            assert!(!core.join("projects.json").exists());
            assert!(!core.join("library.json").exists());
            assert!(!second.data_dir.exists());
            assert_eq!(host.registrations().len(), 1);
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn project_registration_competing_binds_leave_only_the_winners_mapping() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    host.slots.borrow_mut().clear();
    storage::private_dir(&host.home.join("host/projects")).unwrap();
    let base = root.path().canonicalize().unwrap();
    let request = |id: &str| {
        let workspace = base.join(id);
        storage::private_dir(&workspace).unwrap();
        Register {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            registration: ProjectRegistration {
                project_id: id.to_owned(),
                workspace,
                data_dir: host.home.join("shared-store"),
                source: ProjectSource::Cli,
                default_binding: true,
            },
            bind_existing: true,
        }
    };
    let a = request("a");
    let b = request("b");
    let ids = [a.request_id.clone(), b.request_id.clone()];
    let (a, b) = tokio::join!(host.register(a), host.register(b));
    assert_ne!(a.is_ok(), b.is_ok());
    for ((result, id), project) in [a, b].into_iter().zip(ids).zip(["a", "b"]) {
        let mapping = host.home.join("workspaces").join(format!(
            "{}.json",
            storage::digest(base.join(project).as_os_str().as_encoded_bytes())
        ));
        let receipt = host.receipt(&id).unwrap().unwrap().receipt;
        assert_eq!(host.record_path(project).exists(), result.is_ok());
        if let Err(err) = result {
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "dataDirConflict"
            );
            assert_eq!(receipt["state"], "blocked");
            assert!(!mapping.exists());
        } else {
            assert_eq!(receipt["state"], "completed");
            assert_eq!(
                storage::read::<PathBuf>(&mapping).unwrap(),
                host.home.join("shared-store")
            );
            assert_eq!(host.registrations()[0].project_id, project);
        }
    }
    assert_eq!(host.registrations().len(), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn stop_state_stays_bounded_on_authenticated_connection_with_large_status_and_stop() {
    async fn query(reader: &mut BufReader<UnixStream>, method: &str, params: Value) -> Value {
        wire::write(
            reader.get_mut(),
            &json!({"version":1,"id":method,"method":method,"params":params}),
        )
        .await
        .unwrap();
        wire::read(reader).await.unwrap().unwrap()["result"].take()
    }
    async fn scenario() {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(schedules::tests::fixture(root.path()));
        let (server, peer) = UnixStream::pair().unwrap();
        let task = tokio::task::spawn_local(connection_loop(host.clone(), server));
        let mut reader = BufReader::new(peer);
        let hello = query(
            &mut reader,
            "hello",
            json!({"authToken":host.token,"protocolVersions":[1],"capabilities":[]}),
        )
        .await;
        assert!(
            hello["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("stopStateV1"))
        );
        let expected = |state: &str| json!({"hostId":host.identity.host_id,"generation":host.identity.generation,"state":state});
        assert_eq!(
            query(&mut reader, "host.stopState", json!({})).await,
            expected("attachable")
        );
        let id = uuid::Uuid::new_v4().to_string();
        let gate = host.gate("project").unwrap().write_owned().await;
        let input: Stop = serde_json::from_value(json!({"requestId":id,"expectedGeneration":host.identity.generation,"strategy":"ifIdle"})).unwrap();
        let stopping = host.stop_host(input);
        tokio::pin!(stopping);
        assert!(futures_util::poll!(&mut stopping).is_pending());
        assert_eq!(
            query(&mut reader, "host.stopState", json!({})).await,
            expected("stopping")
        );
        drop(gate);
        assert_eq!(stopping.await.unwrap()["state"], "completed");
        let mut receipt = host.receipt(&id).unwrap().unwrap();
        receipt.receipt["state"] = json!("settlementIncomplete");
        let registration = host.slots.borrow()["project"].registration.clone();
        let mut targets = Vec::new();
        for index in 0..4096 {
            let project_id = format!("project-{index}");
            let registered = ProjectRegistration {
                project_id: project_id.clone(),
                workspace: root.path().join("workspaces").join(&project_id),
                data_dir: host.home.join("data").join(&project_id),
                ..registration.clone()
            };
            targets.push(json!({"projectId":project_id,"serviceId":Host::service_id(&registered),"serviceGeneration":uuid::Uuid::new_v4().to_string(),"requestId":uuid::Uuid::new_v4().to_string(),"dispatch":"started"}));
            host.slots
                .borrow_mut()
                .insert(project_id, Slot::imported(registered));
        }
        receipt.receipt["projects"] = json!(targets);
        assert!(serde_json::to_vec(&host.status().await).unwrap().len() > wire::MAX_FRAME);
        host.save_host_stop(&id, &receipt.digest, &receipt.receipt)
            .unwrap();
        for path in [
            wire::operation_path(&host.home, &id),
            host.home.join("host/stop.json"),
        ] {
            assert!(std::fs::metadata(path).unwrap().len() > 256 * 1024);
        }
        for _ in 0..2 {
            assert_eq!(
                query(&mut reader, "host.stopState", json!({})).await,
                expected("unsettled")
            );
        }
        let other = uuid::Uuid::new_v4().to_string();
        let input = serde_json::from_value(json!({"requestId":other,"expectedGeneration":host.identity.generation,"strategy":"ifIdle"})).unwrap();
        assert!(
            host.stop_host(input)
                .await
                .unwrap_err()
                .to_string()
                .contains("stopInProgress")
        );
        assert!(host.receipt(&other).unwrap().is_none());
        drop(reader);
        task.await.unwrap().unwrap();
    }
    tokio::task::LocalSet::new().run_until(scenario()).await;
}

#[tokio::test(flavor = "current_thread")]
async fn concurrent_activity_observations_do_not_make_an_idle_project_unknown() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        let lease = storage::open_private(&registration.data_dir.join("service.lock"),true).unwrap();
        fs2::FileExt::try_lock_exclusive(&lease).unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        drop(storage::open_private(&directory.join("start.lock"), true).unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service: Service = serde_json::from_value(json!({
            "protocolVersion":1,"serviceId":Host::service_id(&registration),
            "generation":uuid::Uuid::new_v4().to_string(),"workspace":registration.workspace,
            "dataDir":registration.data_dir,"configFingerprint":"fixture","owner":host.owner(),
            "endpoint":format!("ws://{}/",listener.local_addr().unwrap()),"webUrl":"",
            "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
            "hostPid":1,"corePid":1,"state":"ready"
        })).unwrap();
        storage::write(&service.auth_file, &json!({"principals":[{"id":"owner","token":"fixture"}]})).unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            let (writer, lifetime) = OwnerLifetime::pair().unwrap();
            slot.writer = Some(writer);
            slot.lifetime = Some(Rc::new(lifetime));
            slot.state = "ready".into();
            slot.service = Some(service.clone());
        }
        let identity = service.identity;
        let app = axum::Router::new()
            .route("/areal/service", axum::routing::get(move || {
                let identity = identity.clone();
                async move { axum::Json(identity) }
            }))
            .route("/", axum::routing::get(|ws: axum::extract::WebSocketUpgrade| async {
                ws.on_upgrade(|mut socket| async move {
                    while let Some(Ok(axum::extract::ws::Message::Text(text))) = socket.recv().await {
                        let request: Value = serde_json::from_str(&text).unwrap();
                        if request.get("id").is_none() { continue; }
                        let result = match request["method"].as_str().unwrap() {
                            "initialize" => json!({}),
                            "areal/server/status" => json!({"activeTasks":0,"activeTurns":[],"activeGoals":[],"pendingQueueItems":0,"lifecycle":{"version":1,"ifIdle":{"allowed":true}}}),
                            method => panic!("unexpected Core request {method}"),
                        };
                        socket.send(axum::extract::ws::Message::Text(json!({"id":request["id"],"result":result}).to_string().into())).await.unwrap();
                    }
                })
            }));
        let server = tokio::task::spawn_local(async move { axum::serve(listener, app).await.unwrap() });
        let (first, second, third) = tokio::join!(host.activity(), host.activity(), async { host.status().await; host.activity().await });
        assert!(first.complete && second.complete && third.complete, "readers must not invalidate each other: {first:?} {second:?} {third:?}");
        assert_eq!(first, second);
        assert_eq!(first, third);
        assert!(matches!(first.projects[0], ProjectActivity::Observed { idle_allowed: true, .. }));
        let gate = host.gate("project").unwrap();
        let syncing = gate.write().await;
        let writer = host.slots.borrow_mut().get_mut("project").unwrap().writer.take();
        let activity = host.activity();
        tokio::pin!(activity);
        assert!(futures_util::poll!(activity.as_mut()).is_pending(), "短同步不能直接投影成 UNKNOWN");
        host.slots.borrow_mut().get_mut("project").unwrap().writer = writer;
        drop(syncing);
        assert!(activity.await.complete, "取得读锁后必须重取已结算的 owner，再核对真实 Core 活动");
        let _changing = gate.write().await;
        assert!(!host.activity().await.complete, "a lasting lifecycle change must remain unknown");
        server.abort();
    }))
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn authenticated_activity_is_read_only_and_keeps_unknown_projects_incomplete() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().canonicalize().unwrap();
        let home = base.join("home");
        let workspace = base.join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let task = tokio::task::spawn_local(run_local(RunOptions { home: home.clone(), bin_dir: base.clone() }));
        let client = loop {
            if let Ok(client) = Client::connect_at(home.clone()).await { break client; }
            tokio::task::yield_now().await;
        };
        assert!(client.status().await.unwrap().capabilities.iter().any(|capability| capability == "activity"));
        assert_eq!(client.activity().await.unwrap(), Activity { complete: true, projects: vec![], total_active_tasks: 0 });
        let registration = ProjectRegistration { project_id: "cli-project".into(), workspace: workspace.clone(), data_dir: base.join("unstarted-data"), source: ProjectSource::Cli, default_binding: false };
        client.register(&uuid::Uuid::new_v4().to_string(), registration.clone()).await.unwrap();
        let directory = storage::registry(&home, &Host::service_id(&registration)).unwrap();
        let pins = [directory.join("start.lock"),registration.data_dir.join("owner.lock"),registration.data_dir.join("service.lock")].map(|path| (storage::open_private(&path,false).unwrap(),path));
        let unchanged=||for (file,path) in &pins {storage::check_lock_identity(file,path).unwrap();assert_eq!(file.metadata().unwrap().len(),0);};
        unchanged();
        let idle = ProjectActivity::Observed { project_id: registration.project_id.clone(), active_tasks: 0, active_turns: 0, active_goals: 0, pending_queue_items: 0, idle_allowed: true };
        assert_eq!(client.activity().await.unwrap(), Activity { complete: true, projects: vec![idle.clone()], total_active_tasks: 0 });
        unchanged();
        assert!(!directory.join("service.json").exists());
        storage::private_dir(&registration.data_dir).unwrap();
        let locked = storage::open_private(&registration.data_dir.join("owner.lock"), true).unwrap();
        locked.try_lock_exclusive().unwrap();
        let unavailable = Activity { complete: false, projects: vec![ProjectActivity::Unavailable { project_id: registration.project_id.clone() }], total_active_tasks: 0 };
        assert_eq!(client.activity().await.unwrap(), unavailable);
        unchanged();
        assert!(!directory.join("service.json").exists());
        drop(locked);
        storage::private_dir(&directory).unwrap();
        let service: Service = serde_json::from_value(json!({"protocolVersion":1,"serviceId":Host::service_id(&registration),"generation":uuid::Uuid::new_v4().to_string(),"workspace":workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","endpoint":"ws://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"})).unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();
        let original = std::fs::read(directory.join("service.json")).unwrap();
        assert_eq!(client.activity().await.unwrap(), Activity { complete: true, projects: vec![idle], total_active_tasks: 0 });
        assert_eq!(std::fs::read(directory.join("service.json")).unwrap(), original);
        unchanged();
        let mut connection = BufReader::new(UnixStream::connect(&client.identity().socket_path).await.unwrap());
        let token: String = storage::read(&client.identity().auth_file).unwrap();
        wire::write(connection.get_mut(), &json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["activity"],"authToken":token}})).await.unwrap();
        assert!(wire::read(&mut connection).await.unwrap().unwrap().get("result").is_some());
        wire::write(connection.get_mut(), &json!({"version":1,"id":"invalid","method":"host.activity","params":{"projectId":"cli-project"}})).await.unwrap();
        assert!(wire::read(&mut connection).await.unwrap().unwrap().get("error").is_some());
        drop(connection);
        let other = ProjectRegistration { project_id: "other-project".into(), workspace: registration.workspace.clone(), data_dir: base.join("other-data"), source: ProjectSource::Cli, default_binding: false };
        client.register(&uuid::Uuid::new_v4().to_string(), other.clone()).await.unwrap();
        assert_eq!(client.activity().await.unwrap().projects.len(), 2);
        storage::private_dir(&other.data_dir).unwrap();
        let locked = storage::open_private(&other.data_dir.join("owner.lock"), true).unwrap();
        locked.try_lock_exclusive().unwrap();
        let partial = client.activity().await.unwrap();
        assert!(!partial.complete);
        assert_eq!(partial.total_active_tasks, 0);
        assert!(matches!(&partial.projects[0], ProjectActivity::Observed { project_id, idle_allowed: true, .. } if project_id == &registration.project_id));
        assert_eq!(partial.projects[1], ProjectActivity::Unavailable { project_id: other.project_id.clone() });
        assert_eq!(std::fs::metadata(other.data_dir.join("service.lock")).unwrap().len(),0);
        drop(locked);
        let launch_inputs = home.join("host/launch").join(storage::digest(other.project_id.as_bytes())).join("inputs.json");
        storage::private_dir(launch_inputs.parent().unwrap()).unwrap();
        storage::write(&launch_inputs, &json!({"previousActivation":true})).unwrap();
        assert_eq!(client.activity().await.unwrap(), partial);
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn unpublished_cli_import_blocks_journal_read_prepare_and_bound_commit() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let home = base.join("home");
    let core = base.join("core");
    let workspace = base.join("workspace");
    let project = "a".repeat(24);
    let data = core.join(&project).join("state");
    for path in [
        &home,
        &home.join("host/operations"),
        &home.join("host/projects"),
        &core,
        &workspace,
        &data,
    ] {
        storage::private_dir(path).unwrap();
    }
    let registration = ProjectRegistration {
        project_id: project.clone(),
        workspace: workspace.clone(),
        data_dir: data.clone(),
        source: ProjectSource::Cli,
        default_binding: true,
    };
    let journal = crate::journal::Journal::new(&home).unwrap();
    let initial = json!({"version":1,"pending":[],"outcomes":{}});
    journal.initialize(&project, initial.clone()).await.unwrap();
    let bytes = serde_json::to_vec(&initial).unwrap();
    let request = uuid::Uuid::new_v4().to_string();
    let prepare = json!({"requestId":request,"expectedGeneration":"generation","projectId":project,"expectedRevision":0,"sha256":storage::digest(&bytes),"byteLength":bytes.len()});
    let slot = journal
        .dispatch("journal.prepare", prepare.clone(), "connection")
        .await
        .unwrap();
    std::fs::write(slot["writePath"].as_str().unwrap(), bytes).unwrap();
    let (changes, _) = watch::channel(0);
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&home).unwrap();
    registry.vault = crate::vault::Vault::isolated_files(&home);
    let host = Rc::new(Host {
        home: home.clone(),
        bin: base.clone(),
        identity: HostIdentity {
            version: 1,
            host_id: uuid::Uuid::new_v4().to_string(),
            generation: "generation".into(),
            socket_path: home.join("socket"),
            auth_file: home.join("auth"),
            pid: std::process::id(),
            executable_version: "fixture".into(),
            executable_digest: None,
        },
        token: "fixture".into(),
        slots: RefCell::new(BTreeMap::from([(
            project.clone(),
            Slot::imported(registration),
        )])),
        stop: RefCell::new(None),
        recovery: Default::default(),
        host_stop_gate: Mutex::new(()),
        stop_admission: Default::default(),
        clients: Default::default(),
        changes,
        exit: Notify::new(),
        registry: registry.into(),
        journal,
        remote: crate::remote_state::RemoteState::new(&home),
        gateway: gateway_owner::Gateway::default(),
        subscriptions: subscriptions::Subscriptions::default(),
        power: power::Power::default(),
        read_models: Default::default(),
        loopback: loopback::Loopback::default(),
        schedules: schedules::Schedules::load(&home).unwrap(),
        bots: bots::Bots::load(&home).unwrap(),
    });
    let connection = ConnectionGuard {
        host: host.clone(),
        id: "connection".into(),
    };
    let source = json!({"profile":base.join("profile"),"coreHome":core,"legacyServiceHome":base.join("legacy")});
    assert!(
        host.registry
            .source(
                serde_json::from_value(source.clone()).unwrap(),
                &host.registrations()
            )
            .unwrap()
            .is_null()
    );
    let original = host.slots.borrow()[&project].registration.clone();
    let publication = host.registry.publication_fixture(
        &serde_json::from_value(source.clone()).unwrap(),
        &[original],
        true,
    );
    assert_eq!(
        host.client_operation(&publication).unwrap().unwrap()["state"],
        "acceptedPending"
    );
    for (method, params) in [
        ("journal.read", json!({"projectId":project})),
        ("journal.prepare", prepare),
        (
            "journal.commit",
            json!({"requestId":request,"expectedGeneration":"generation","slotId":slot["slotId"]}),
        ),
    ] {
        let error = host
            .client_state(method, params, &connection)
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("migrationPending"),
            "{method}: {error:#}"
        );
    }
    host.registry.commit_fixture(&publication);
    assert_eq!(
        host.client_operation(&publication).unwrap().unwrap()["state"],
        "completed"
    );
    let original_source = host
        .registry
        .source(
            serde_json::from_value(source.clone()).unwrap(),
            &host.registrations(),
        )
        .unwrap();
    assert_eq!(
        original_source["bindings"][0]["registration"]["source"]["kind"],
        "cli"
    );
    let alias = "b".repeat(24);
    let gui_registration = ProjectRegistration {
        project_id: "new-gui-project".into(),
        workspace: workspace.clone(),
        data_dir: core.join(&alias).join("state"),
        source: ProjectSource::Gui {
            profile: base.join("profile"),
            legacy_project_id: alias.clone(),
        },
        default_binding: false,
    };
    let gui_request = uuid::Uuid::new_v4().to_string();
    let registered = host
        .register(Register {
            request_id: gui_request.clone(),
            expected_generation: "generation".into(),
            registration: gui_registration.clone(),
            bind_existing: false,
        })
        .await
        .unwrap();
    assert_eq!(registered["created"], true);
    assert_eq!(
        host.register(Register {
            request_id: gui_request.clone(),
            expected_generation: "generation".into(),
            registration: gui_registration.clone(),
            bind_existing: false
        })
        .await
        .unwrap(),
        registered
    );
    assert_eq!(
        host.receipt(&gui_request).unwrap().unwrap().receipt["state"],
        "completed"
    );
    let mut alias_conflict = gui_registration.clone();
    alias_conflict.project_id = "alias-rebound".into();
    let mut path_conflict = gui_registration.clone();
    path_conflict.data_dir = base.join("incorrect-store");
    let mut unknown_source = gui_registration.clone();
    unknown_source.source = ProjectSource::Gui {
        profile: base.join("unknown-profile"),
        legacy_project_id: alias.clone(),
    };
    let mut invalid_alias = gui_registration.clone();
    invalid_alias.source = ProjectSource::Gui {
        profile: base.join("profile"),
        legacy_project_id: "../invalid".into(),
    };
    let mut imported_alias = gui_registration.clone();
    imported_alias.source = ProjectSource::Gui {
        profile: base.join("profile"),
        legacy_project_id: project.clone(),
    };
    for (registration, code) in [
        (alias_conflict, "aliasConflict"),
        (path_conflict, "invalidRequest"),
        (unknown_source, "sourceNotFound"),
        (invalid_alias, "invalidRequest"),
        (imported_alias, "aliasConflict"),
    ] {
        let error = host
            .register(Register {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: "generation".into(),
                registration: registration.clone(),
                bind_existing: false,
            })
            .await
            .unwrap_err();
        assert!(error.to_string().contains(code), "{code}: {error:#}");
        assert!(
            host.register(Register {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: "stale".into(),
                registration,
                bind_existing: false
            })
            .await
            .unwrap_err()
            .to_string()
            .contains("generationMismatch")
        );
    }
    assert_eq!(host.slots.borrow().len(), 2);
    let view = host
        .registry
        .source(
            serde_json::from_value(source.clone()).unwrap(),
            &host.registrations(),
        )
        .unwrap();
    assert_eq!(view["bindings"].as_array().unwrap().len(), 2);
    assert_eq!(view["bindings"][0], original_source["bindings"][0]);
    assert_eq!(
        view["bindings"][1]["registration"],
        serde_json::to_value(&gui_registration).unwrap()
    );
    assert_eq!(
        view["bindings"][1]["scratchDir"],
        core.join(&alias).join("scratch").to_str().unwrap()
    );
    let persisted: ProjectRegistration =
        storage::read(&host.record_path(&gui_registration.project_id)).unwrap();
    let restarted = crate::workbench_owner::WorkbenchOwner::new(&home).unwrap();
    let restarted_view = restarted
        .source(
            serde_json::from_value(source.clone()).unwrap(),
            &[persisted],
        )
        .unwrap();
    assert_eq!(restarted_view, view);
    assert_eq!(
        restarted.credential_source(&gui_registration).unwrap(),
        Some(view["sourceId"].as_str().unwrap().to_owned())
    );
    let vault_slot = json!({"kind":"subscriptionTransport","sourceId":original_source["sourceId"]});
    assert_eq!(
        host.client_state("vault.read", json!({"slot":vault_slot}), &connection)
            .await
            .unwrap(),
        json!({"revision":0,"value":null})
    );
    let vault_id = uuid::Uuid::new_v4().to_string();
    let receipt = host.client_state("vault.replace",json!({"requestId":vault_id,"expectedGeneration":"generation","slot":vault_slot,"expectedRevision":0,"value":{"token":"isolated-dummy","port":1234}}),&connection).await.unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(host.client_operation(&vault_id).unwrap().unwrap(), receipt);
    assert!(
        host.client_state(
            "remote.replace",
            json!({"requestId":vault_id,"expectedGeneration":"generation"}),
            &connection
        )
        .await
        .unwrap_err()
        .to_string()
        .contains("requestConflict")
    );
    assert!(host.client_state("vault.replace",json!({"requestId":publication,"expectedGeneration":"generation","slot":vault_slot,"expectedRevision":1,"value":null}),&connection).await.unwrap_err().to_string().contains("requestConflict"));
    let reference = "AREAL_CREDENTIAL_key";
    let credential_slot = json!({"kind":"providerCredential","sourceId":original_source["sourceId"],"reference":reference});
    host.client_state("vault.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","slot":credential_slot,"expectedRevision":0,"value":"vault-secret"}),&connection).await.unwrap();
    let config_home = base.join("config");
    storage::private_dir(&config_home).unwrap();
    for name in [
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ] {
        std::fs::write(base.join(name), "fixture").unwrap();
    }
    let input = Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: "generation".into(),
        project_id: project.clone(),
        no_auto_restart: false,
        resume_scheduling: false,
        launch_inputs: Some(LaunchInputs {
            workspace: workspace.clone(),
            cwd: workspace,
            config_home,
            homedir: Some(base.join("isolated-home")),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: BTreeMap::new(),
            credential_names: vec![reference.into(), "OPENAI_API_KEY".into()],
            options: areal_local_service::LocalArgs {
                model: Some("fixture".into()),
                model_endpoint: Some("http://127.0.0.1:1/v1/chat/completions".into()),
                api_key_env: Some(reference.into()),
                ..Default::default()
            },
        }),
        credentials: BTreeMap::from([
            (reference.into(), "stale-client-secret".into()),
            ("OPENAI_API_KEY".into(), "run-scoped-secret".into()),
        ]),
    };
    let cli_id = "independent-cli".to_owned();
    let cli_registration = ProjectRegistration {
        project_id: cli_id.clone(),
        workspace: input.launch_inputs.as_ref().unwrap().workspace.clone(),
        data_dir: base.join("independent-state"),
        source: ProjectSource::Cli,
        default_binding: false,
    };
    storage::private_dir(&cli_registration.data_dir).unwrap();
    host.slots
        .borrow_mut()
        .insert(cli_id.clone(), Slot::imported(cli_registration.clone()));
    std::fs::write(home.join("config.toml"), "schema_version=2\n[model]\nname='fixture'\n[model.providers.default]\nendpoint='http://127.0.0.1:1/v1/chat/completions'\napi_key_env='AREAL_CREDENTIAL_key'\n").unwrap();
    let mut saved = input.launch_inputs.clone().unwrap();
    saved.config_home = home.clone();
    saved.credential_names.clear();
    let saved_path = home
        .join("host/launch")
        .join(storage::digest(cli_id.as_bytes()))
        .join("inputs.json");
    storage::private_dir(saved_path.parent().unwrap()).unwrap();
    storage::write(&saved_path, &saved).unwrap();
    let cli_input = Ensure {
        project_id: cli_id.clone(),
        launch_inputs: None,
        credentials: BTreeMap::new(),
        ..input.clone()
    };
    let failure = host.ensure_inner(&cli_input).await.unwrap_err();
    assert!(
        failure.to_string().contains("missing activation receipt"),
        "{failure:#}"
    );
    assert!(host.project_uses_shared_config(&cli_registration));
    assert_eq!(
        host.slots.borrow()[&cli_id].credentials[reference],
        "vault-secret"
    );
    let custom = base.join("custom.toml");
    std::fs::copy(home.join("config.toml"), &custom).unwrap();
    saved.config_path = Some(custom.clone());
    saved.options.config = Some(custom);
    storage::write(&saved_path, &saved).unwrap();
    assert!(!host.project_uses_shared_config(&cli_registration));
    let _ = host.ensure_inner(&cli_input).await.unwrap_err();
    assert!(!host.project_uses_shared_config(&cli_registration));
    assert!(
        !host.slots.borrow()[&cli_id]
            .credentials
            .contains_key(reference)
    );
    let first = host.ensure_inner(&input).await.unwrap_err();
    assert!(
        first.to_string().contains("missing activation receipt"),
        "{first:#}"
    );
    assert_eq!(
        host.slots.borrow()[&project].credentials[reference],
        "vault-secret"
    );
    // 绑定槽在途时保留旧缓存，调用方的非空覆盖仍可用于本次启动。
    host.registry
        .vault
        .set_flight_for_test("bound-write", Some(json!({"slot":credential_slot})));
    let pending = host.ensure_inner(&input).await.unwrap_err();
    host.registry.vault.set_flight_for_test("bound-write", None);
    assert!(pending.to_string().contains("missing activation receipt"));
    {
        let slots = host.slots.borrow();
        let slot = &slots[&project];
        assert_eq!(slot.credentials[reference], "vault-secret");
        assert!(!slot.last_credential_issues.contains_key(reference));
        assert!(
            slot.last_prepared_inputs
                .as_ref()
                .unwrap()
                .credential_names
                .iter()
                .any(|name| name == reference)
        );
    }
    // 即使已有项目绑定，外部配置也不能复用该槽。
    let mut external = input.clone();
    external.credentials.clear();
    let launch = external.launch_inputs.as_mut().unwrap();
    launch.config_path = saved.config_path.clone();
    launch.options.config = saved.options.config.clone();
    let failure = host.ensure_inner(&external).await.unwrap_err();
    assert!(failure.to_string().contains("missing activation receipt"));
    assert!(
        !host.slots.borrow()[&project]
            .credentials
            .contains_key(reference)
    );
    let _ = host.ensure_inner(&input).await.unwrap_err();
    assert_eq!(
        host.slots.borrow()[&project].credentials[reference],
        "vault-secret"
    );
    let gui_input = Ensure {
        project_id: gui_registration.project_id.clone(),
        ..input.clone()
    };
    let gui_error = host.ensure_inner(&gui_input).await.unwrap_err();
    assert!(
        gui_error.to_string().contains("missing activation receipt"),
        "{gui_error:#}"
    );
    assert_eq!(
        host.slots.borrow()[&gui_registration.project_id].credentials[reference],
        "vault-secret"
    );
    let mut deferred_cred_gui = gui_input.clone();
    deferred_cred_gui.request_id = uuid::Uuid::new_v4().to_string();
    deferred_cred_gui
        .launch_inputs
        .as_mut()
        .unwrap()
        .credential_names
        .clear();
    deferred_cred_gui.credentials.clear();
    std::fs::write(
        deferred_cred_gui
            .launch_inputs
            .as_ref()
            .unwrap()
            .config_home
            .join("config.toml"),
        "schema_version=2\n[model]\nprovider='cold'\nname='fixture'\n[model.providers.cold]\nname='Cold'\nendpoint='http://127.0.0.1:1/v1/chat/completions'\nprotocol='chat-completions'\napi_key_env='AREAL_CREDENTIAL_key'\nmodels=[{id='fixture'}]\n",
    )
    .unwrap();
    host.slots
        .borrow_mut()
        .get_mut(&gui_registration.project_id)
        .unwrap()
        .credentials
        .clear();
    let _ = host.ensure_inner(&deferred_cred_gui).await.unwrap_err();
    assert_eq!(
        host.slots.borrow()[&gui_registration.project_id].credentials[reference],
        "vault-secret"
    );
    host.client_state("vault.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","slot":credential_slot,"expectedRevision":1,"value":null}),&connection).await.unwrap();
    assert!(
        host.ensure_inner(&gui_input)
            .await
            .unwrap_err()
            .to_string()
            .contains("missing activation receipt")
    );
    assert!(
        !host.slots.borrow()[&gui_registration.project_id]
            .credentials
            .contains_key(reference)
    );
    assert!(
        host.ensure_inner(&input)
            .await
            .unwrap_err()
            .to_string()
            .contains("missing activation receipt")
    );
    assert!(
        !host.slots.borrow()[&project]
            .credentials
            .contains_key(reference),
        "revoked secret must be removed from the same Host cache"
    );
    assert_eq!(
        host.slots.borrow()[&project].credentials["OPENAI_API_KEY"],
        "run-scoped-secret"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn activation_preserves_status_errors_without_attempting_launch() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let home = root.join("home");
        let workspace = root.join("workspace");
        let bin = root.join("bin");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&bin).unwrap();
        for name in ["areal", "areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
            std::fs::write(bin.join(name), "not executable").unwrap();
        }
        let task = tokio::task::spawn_local(run_local(RunOptions { home: home.clone(), bin_dir: bin }));
        let client = loop {
            if let Ok(client) = Client::connect_at(home.clone()).await { break client; }
            tokio::task::yield_now().await;
        };
        let registration = ProjectRegistration { project_id: "status-error".into(), workspace: workspace.clone(), data_dir: root.join("data"), source: ProjectSource::Cli, default_binding: false };
        client.register(&uuid::Uuid::new_v4().to_string(), registration.clone()).await.unwrap();
        let instance = Host::service_id(&registration);
        let directory = storage::registry(&home, &instance).unwrap();
        storage::private_dir(&directory).unwrap();
        let service: Service = serde_json::from_value(json!({"protocolVersion":0,"serviceId":instance,"generation":uuid::Uuid::new_v4().to_string(),"workspace":workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","endpoint":"ws://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"ready"})).unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();
        let inputs = LaunchInputs { config_home: home.clone(), workspace: workspace.clone(), cwd: workspace, homedir: None, config_path: None, deployment_path: None, schedule_preparation: None, environment: BTreeMap::new(), credential_names: vec![], options: Default::default() };
        let request = uuid::Uuid::new_v4().to_string();
        let error = client.ensure(&request, &registration.project_id, Some(inputs), BTreeMap::new()).await.unwrap_err();
        assert!(format!("{error:#}").contains("cannot inspect existing service"), "{error:#}");
        assert!(format!("{error:#}").contains("invalid service record"), "{error:#}");
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"], "blocked");
        assert_eq!(storage::read::<Service>(&directory.join("service.json")).unwrap().identity, service.identity);
        assert!(!directory.join("launch.json").exists());
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn handoff_start_waits_for_the_original_host_lock_before_publishing_a_generation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().join("home");
            storage::private_dir(&home).unwrap();
            let lease = storage::open_private(&home.join("host.lock"), true).unwrap();
            lease.try_lock_exclusive().unwrap();
            let bin_dir = std::env::current_exe()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf();
            let starting = tokio::task::spawn_local(run_local_mode(
                RunOptions {
                    home: home.clone(),
                    bin_dir,
                },
                false,
                true,
            ));
            tokio::task::yield_now().await;
            assert!(!starting.is_finished());
            assert!(!home.join("host/auth-binding.json").exists());
            drop(lease);
            let client = loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                tokio::task::yield_now().await;
            };
            client
                .stop(
                    &uuid::Uuid::new_v4().to_string(),
                    &client.identity().generation,
                    StopStrategy::IfIdle,
                )
                .await
                .unwrap();
            assert!(matches!(
                starting.await.unwrap().unwrap(),
                HostExit::Stopped
            ));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn authenticated_registry_receipts_survive_restart_without_activation() {
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let home=root.path().join("home");let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();
        let bin=std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
        let mut task=tokio::task::spawn_local(run_local(RunOptions {home:home.clone(),bin_dir:bin.clone()}));
        let client=tokio::time::timeout(Duration::from_secs(15),async {loop {
            if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
            if task.is_finished() {
                let exit=(&mut task).await.unwrap().unwrap_or_else(|error|panic!("initial startup failed before discovery: {error:#}"));
                panic!("initial startup ended before discovery: {}",match exit {HostExit::Stopped=>"stopped",HostExit::AlreadyRunning=>"alreadyRunning"});
            }
            tokio::task::yield_now().await;
        }}).await.expect("initial startup must publish discovery");
        let run_record=std::fs::read(home.join("host/service-run.json")).unwrap();
        assert!(matches!(run_local(RunOptions {home:home.clone(),bin_dir:bin.clone()}).await.unwrap(),HostExit::AlreadyRunning));
        assert!(matches!(run_local_mode(RunOptions {home:home.clone(),bin_dir:bin.clone()},true,false).await.unwrap(),HostExit::AlreadyRunning));
        assert_eq!(std::fs::read(home.join("host/service-run.json")).unwrap(),run_record);
        let identity=client.identity().clone();assert!(client.status().await.unwrap().projects.is_empty());
        let mut bad=BufReader::new(UnixStream::connect(&identity.socket_path).await.unwrap());
        wire::write(bad.get_mut(),&json!({"version":1,"id":"bad","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"authToken":"wrong"}})).await.unwrap();
        assert!(wire::read(&mut bad).await.unwrap().is_none());
        let mut subscription=client.subscribe().await.unwrap();
        let id=uuid::Uuid::new_v4().to_string();let registration=ProjectRegistration {project_id:"test-project".into(),workspace:workspace.canonicalize().unwrap(),data_dir:storage::canonical_pending(&root.path().join("data")).unwrap(),source:ProjectSource::Cli,default_binding:true};
        assert_eq!(client.register(&id,registration.clone()).await.unwrap(),registration);
        let journal_record = home.join("host/journals/records").join(format!("{}.json", storage::digest(registration.project_id.as_bytes())));
        assert!(!journal_record.exists());
        assert!(crate::operation_offline(&home, &uuid::Uuid::new_v4().to_string()).unwrap().is_none());
        assert!(!journal_record.exists());
        let mut journal_connection = BufReader::new(UnixStream::connect(&identity.socket_path).await.unwrap());
        let auth: String = storage::read(&identity.auth_file).unwrap();
        wire::write(journal_connection.get_mut(), &json!({"version":1,"id":"hello-journal","method":"hello","params":{"protocolVersions":[1],"capabilities":["submissionJournal"],"authToken":auth}})).await.unwrap();
        assert!(wire::read(&mut journal_connection).await.unwrap().unwrap().get("result").is_some());
        wire::write(journal_connection.get_mut(), &json!({"version":1,"id":"missing-journal","method":"journal.read","params":{"projectId":"missing"}})).await.unwrap();
        assert_eq!(wire::read(&mut journal_connection).await.unwrap().unwrap()["error"]["code"], "projectNotFound");
        for (method, params) in [
            ("journal.read", json!({"projectId":registration.project_id,"unexpected":true})),
            ("journal.prepare", json!({"projectId":registration.project_id,"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":identity.generation})),
            ("journal.prepare", json!({"projectId":registration.project_id,"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":identity.generation,"expectedRevision":0,"sha256":"invalid","byteLength":1})),
        ] {
            wire::write(journal_connection.get_mut(), &json!({"version":1,"id":"invalid-journal","method":method,"params":params})).await.unwrap();
            assert!(wire::read(&mut journal_connection).await.unwrap().unwrap().get("error").is_some());
            assert!(!journal_record.exists(), "invalid journal request must not initialize storage");
        }
        wire::write(journal_connection.get_mut(), &json!({"version":1,"id":"read-journal","method":"journal.read","params":{"projectId":registration.project_id}})).await.unwrap();
        let read = wire::read(&mut journal_connection).await.unwrap().unwrap();
        assert_eq!(read["result"]["revision"], 0);
        let snapshot: Value = storage::read(PathBuf::from(read["result"]["snapshotPath"].as_str().unwrap()).as_path()).unwrap();
        assert_eq!(snapshot, json!({"version":1,"pending":[],"outcomes":{}}));
        let prepare_request = uuid::Uuid::new_v4().to_string();
        let snapshot_bytes = serde_json::to_vec(&snapshot).unwrap();
        wire::write(journal_connection.get_mut(), &json!({"version":1,"id":"prepare-journal","method":"journal.prepare","params":{"requestId":prepare_request,"expectedGeneration":identity.generation,"projectId":registration.project_id,"expectedRevision":0,"sha256":storage::digest(&snapshot_bytes),"byteLength":snapshot_bytes.len()}})).await.unwrap();
        assert!(wire::read(&mut journal_connection).await.unwrap().unwrap()["result"]["slotId"].is_string());
        assert!(journal_record.exists());
        drop(journal_connection);
        assert_eq!(client.register(&id,registration.clone()).await.unwrap(),registration);
        let mut changed=registration.clone();changed.data_dir=root.path().join("different");assert!(format!("{:#}",client.register(&id,changed).await.unwrap_err()).contains("requestConflict"));
        let event=tokio::time::timeout(Duration::from_secs(3),subscription.next()).await.unwrap().unwrap().unwrap();assert_eq!(event["method"],"host.statusChanged");assert_eq!(event["params"]["sequence"],1);
        let path=wire::operation_path(&home,&id);let mut interrupted:Operation=storage::read(&path).unwrap();interrupted.receipt["state"]=json!("acceptedPending");interrupted.receipt.as_object_mut().unwrap().remove("result");storage::write(&path,&interrupted).unwrap();
        let receipt=client.operation(&id).await.unwrap().unwrap();assert_eq!(receipt["state"],"completed");assert_eq!(client.status().await.unwrap().projects[0].state,"stopped");
        assert!(client.reconnect("test-project").await.is_err());
        let mut nondefault=registration.clone();nondefault.default_binding=false;client.register(&uuid::Uuid::new_v4().to_string(),nondefault).await.unwrap();
        client.bind_registration(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.unwrap();
        assert!(client.list().await.unwrap()[0].default_binding);
        let mapping=home.join("workspaces").join(format!("{}.json",storage::digest(registration.workspace.as_os_str().as_encoded_bytes())));assert_eq!(storage::read::<PathBuf>(&mapping).unwrap(),registration.data_dir);

        let stop_id=uuid::Uuid::new_v4().to_string();let stop=client.stop(&stop_id,&identity.generation,StopStrategy::IfIdle).await.unwrap();assert_eq!(stop["state"],"completed");assert!(matches!(task.await.unwrap().unwrap(),HostExit::Stopped));
        assert!(!home.join("host/auth-binding.json").exists());
        assert!(!home.join("host/stop.json").exists());
        let stopped_record=std::fs::read(wire::operation_path(&home,&stop_id)).unwrap();
        match run_local_mode(RunOptions {home:home.clone(),bin_dir:bin.clone()},true,false).await.unwrap() {
            HostExit::Stopped => {},
            HostExit::AlreadyRunning => panic!("stopped Host retained its exclusive lock"),
        }
        assert!(!home.join("host/auth-binding.json").exists());
        assert_eq!(std::fs::read(wire::operation_path(&home,&stop_id)).unwrap(),stopped_record);
        let offline=crate::offline_service_status(&home).unwrap();
        assert_eq!(offline["state"],"stopped");
        assert_eq!(offline["stopIntent"],true);
        assert_eq!(storage::read::<String>(&home.join("host/identity.json")).unwrap(),identity.host_id);
        assert_eq!(crate::operation_offline(&home,&id).unwrap().unwrap(),receipt);
        let mut restarted=tokio::task::spawn_local(run_local(RunOptions {home:home.clone(),bin_dir:bin}));
        let next=tokio::time::timeout(Duration::from_secs(15),async {loop {
            if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
            if restarted.is_finished() {
                let exit=(&mut restarted).await.unwrap().unwrap_or_else(|error|panic!("restart failed before discovery: {error:#}"));
                panic!("restart ended before discovery: {}",match exit {HostExit::Stopped=>"stopped",HostExit::AlreadyRunning=>"alreadyRunning"});
            }
            tokio::task::yield_now().await;
        }}).await.expect("restart must publish discovery");
        assert_eq!(next.identity().host_id,identity.host_id);assert_ne!(next.identity().generation,identity.generation);assert_eq!(next.list().await.unwrap(),vec![registration]);assert_eq!(next.operation(&id).await.unwrap().unwrap(),receipt);assert_eq!(next.operation(&stop_id).await.unwrap().unwrap()["state"],"completed");assert_eq!(next.status().await.unwrap().state,"running");
        next.stop(&uuid::Uuid::new_v4().to_string(),&next.identity().generation,StopStrategy::IfIdle).await.unwrap();restarted.await.unwrap().unwrap();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_activation_requires_evidence_and_blocks_new_stop_ids() {
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let home=root.path().canonicalize().unwrap().join("home");let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();
        let task=tokio::task::spawn_local(run_local(RunOptions {home:home.clone(),bin_dir:std::env::current_exe().unwrap().parent().unwrap().into()}));
        let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}tokio::task::yield_now().await;};
        let registration=ProjectRegistration {project_id:"interrupted".into(),workspace:workspace.canonicalize().unwrap(),data_dir:home.join("data"),source:ProjectSource::Cli,default_binding:false};
        client.register(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.unwrap();
        let request=uuid::Uuid::new_v4().to_string();let instance=Host::service_id(&registration);let owner=Owner::Host {host_id:client.identity().host_id.clone(),generation:uuid::Uuid::new_v4().to_string()};
        let record=Operation {digest:"fixture".into(),receipt:json!({"version":1,"requestId":request,"method":"project.ensure","hostId":client.identity().host_id,"generation":client.identity().generation,"projectId":registration.project_id,"state":"acceptedPending"}),evidence:json!({"serviceId":instance,"fingerprint":"fixture","owner":owner,"registration":registration,"previousService":null})};storage::write(&wire::operation_path(&home,&request),&record).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"acceptedPending");
        let new_stop=uuid::Uuid::new_v4().to_string();let error=client.stop_project(&new_stop,&registration.project_id,"old",StopStrategy::Cancel).await.unwrap_err();assert!(format!("{error:#}").contains("admissionUnknown"));assert!(client.operation(&new_stop).await.unwrap().is_none());
        let new_host_stop=uuid::Uuid::new_v4().to_string();assert!(client.stop(&new_host_stop,&client.identity().generation,StopStrategy::Cancel).await.is_err());assert!(client.operation(&new_host_stop).await.unwrap().is_none());
        let directory=storage::registry(&home,&instance).unwrap();storage::private_dir(&directory).unwrap();storage::private_dir(&registration.data_dir).unwrap();
        let service:Service=serde_json::from_value(json!({"protocolVersion":1,"serviceId":instance,"generation":uuid::Uuid::new_v4().to_string(),"workspace":registration.workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","owner":owner,"endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"})).unwrap();storage::write(&directory.join("service.json"),&service).unwrap();storage::write(&directory.join("crash.json"),&storage::CrashReceipt {version:1,unexpected_core_exit:true,identity:service.identity.clone(),owner:service.owner.clone(),components:BTreeMap::new(),cleanup_confirmed:true}).unwrap();
        let mut interrupted:Operation=storage::read(&wire::operation_path(&home,&request)).unwrap();interrupted.evidence["previousService"]=serde_json::to_value(&service).unwrap();storage::write(&wire::operation_path(&home,&request),&interrupted).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"acceptedPending");
        let mut successor=service.clone();successor.identity.generation=uuid::Uuid::new_v4().to_string();storage::write(&directory.join("service.json"),&successor).unwrap();storage::write(&directory.join("crash.json"),&storage::CrashReceipt {version:1,unexpected_core_exit:true,identity:successor.identity.clone(),owner:successor.owner.clone(),components:BTreeMap::new(),cleanup_confirmed:true}).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"blocked");
        let stop=client.stop(&uuid::Uuid::new_v4().to_string(),&client.identity().generation,StopStrategy::IfIdle).await.unwrap();assert_eq!(stop["state"],"completed");assert!(matches!(task.await.unwrap().unwrap(),HostExit::Stopped));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_activation_reconciles_alongside_status_readers() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let instance = Host::service_id(&registration);
    let directory = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&directory).unwrap();
    let previous: Service = serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":instance,"generation":uuid::Uuid::new_v4().to_string(),
        "workspace":registration.workspace,"dataDir":registration.data_dir,
        "configFingerprint":"original-config","owner":host.owner(),
        "endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1",
        "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
        "hostPid":1,"corePid":1,"state":"ready"
    }))
    .unwrap();
    let mut stopped = previous.clone();
    stopped.state = State::Stopped;
    storage::write(&directory.join("service.json"), &stopped).unwrap();
    storage::write(
        &directory.join("crash.json"),
        &storage::CrashReceipt {
            version: 1,
            unexpected_core_exit: true,
            identity: stopped.identity.clone(),
            owner: stopped.owner.clone(),
            components: BTreeMap::new(),
            cleanup_confirmed: true,
        },
    )
    .unwrap();
    for fingerprint in ["original-config", "replacement-config"] {
        let request = uuid::Uuid::new_v4().to_string();
        let record = Operation {
            digest: "fixture".into(),
            receipt: json!({"requestId":request,"method":"project.ensure","projectId":"project","state":"acceptedPending"}),
            evidence: json!({"serviceId":instance,"fingerprint":fingerprint,"owner":host.owner(),"registration":registration,"previousService":previous}),
        };
        storage::write(&wire::operation_path(&host.home, &request), &record).unwrap();
        let gate = host.gate("project").unwrap();
        // 状态读者不改变生命周期，也不能阻止已有精确清理证明的回执结算。
        let reading = gate.read().await;
        let receipt = host.reconcile(&request).await.unwrap().unwrap();
        assert_eq!(receipt["state"], "blocked", "{fingerprint}");
        assert_eq!(receipt["error"]["code"], "activationInterrupted");
        drop(reading);
        storage::write(&wire::operation_path(&host.home, &request), &record).unwrap();
        let _changing = gate.write().await;
        assert_eq!(
            host.reconcile(&request).await.unwrap().unwrap()["state"],
            "acceptedPending"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_ready_activation_settles_only_after_exact_cleanup_and_lock_release() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut settled = Vec::new();
            for fingerprint in ["original-config", "replacement-config"] {
                let root = tempfile::tempdir().unwrap();
                let home = root.path().canonicalize().unwrap().join("home");
                let workspace = root.path().join("workspace");
                std::fs::create_dir(&workspace).unwrap();
                let task = tokio::task::spawn_local(run_local(RunOptions {
                    home: home.clone(),
                    bin_dir: std::env::current_exe().unwrap().parent().unwrap().into(),
                }));
                let client = loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await {
                        break client;
                    }
                    tokio::task::yield_now().await;
                };
                let registration = ProjectRegistration {
                    project_id: "interrupted-ready".into(),
                    workspace: workspace.canonicalize().unwrap(),
                    data_dir: home.join("data"),
                    source: ProjectSource::Cli,
                    default_binding: false,
                };
                client
                    .register(&uuid::Uuid::new_v4().to_string(), registration.clone())
                    .await
                    .unwrap();
                let instance = Host::service_id(&registration);
                let directory = storage::registry(&home, &instance).unwrap();
                storage::private_dir(&directory).unwrap();
                storage::private_dir(&registration.data_dir).unwrap();
                let owner = Owner::Host {
                    host_id: client.identity().host_id.clone(),
                    generation: uuid::Uuid::new_v4().to_string(),
                };
                let previous: Service = serde_json::from_value(json!({
                    "protocolVersion": 1,
                    "serviceId": instance,
                    "generation": uuid::Uuid::new_v4().to_string(),
                    "workspace": registration.workspace,
                    "dataDir": registration.data_dir,
                    "configFingerprint": "original-config",
                    "owner": owner,
                    "endpoint": "http://127.0.0.1:1",
                    "webUrl": "http://127.0.0.1:1",
                    "authFile": directory.join("auth.json"),
                    "logFile": directory.join("host.log"),
                    "hostPid": 1,
                    "corePid": 1,
                    "state": "ready"
                }))
                .unwrap();
                let mut stopped = previous.clone();
                stopped.state = State::Stopped;
                storage::write(&directory.join("service.json"), &stopped).unwrap();
                let request = uuid::Uuid::new_v4().to_string();
                let record = Operation {
                    digest: "fixture".into(),
                    receipt: json!({
                        "version": 1,
                        "requestId": request,
                        "method": "project.ensure",
                        "hostId": client.identity().host_id,
                        "generation": client.identity().generation,
                        "projectId": registration.project_id,
                        "state": "acceptedPending"
                    }),
                    evidence: json!({
                        "serviceId": instance,
                        "fingerprint": fingerprint,
                        "owner": owner,
                        "registration": registration,
                        "previousService": previous
                    }),
                };
                storage::write(&wire::operation_path(&home, &request), &record).unwrap();
                assert_eq!(
                    client.operation(&request).await.unwrap().unwrap()["state"],
                    "acceptedPending"
                );

                let mut proof = storage::CrashReceipt {
                    version: 1,
                    unexpected_core_exit: true,
                    identity: stopped.identity.clone(),
                    owner: stopped.owner.clone(),
                    components: BTreeMap::new(),
                    cleanup_confirmed: true,
                };
                proof.identity.generation = uuid::Uuid::new_v4().to_string();
                storage::write(&directory.join("crash.json"), &proof).unwrap();
                assert_eq!(
                    client.operation(&request).await.unwrap().unwrap()["state"],
                    "acceptedPending"
                );
                proof.identity = stopped.identity.clone();
                storage::write(&directory.join("crash.json"), &proof).unwrap();
                for lock in ["service.lock", "owner.lock"] {
                    let held =
                        storage::open_private(&registration.data_dir.join(lock), true).unwrap();
                    held.try_lock_exclusive().unwrap();
                    assert_eq!(
                        client.operation(&request).await.unwrap().unwrap()["state"],
                        "acceptedPending",
                        "{fingerprint} with {lock} held"
                    );
                    drop(held);
                }

                let receipt = client.operation(&request).await.unwrap().unwrap();
                settled.push((
                    fingerprint,
                    receipt["state"].clone(),
                    receipt["error"]["code"].clone(),
                ));
                assert_eq!(client.operation(&request).await.unwrap().unwrap(), receipt);
                assert_eq!(
                    storage::read::<Value>(&directory.join("service.json")).unwrap(),
                    serde_json::to_value(&stopped).unwrap()
                );
                assert!(!directory.join("launch.json").exists());
                task.abort();
                assert!(matches!(task.await, Err(error) if error.is_cancelled()));
            }
            assert_eq!(
                settled,
                vec![
                    (
                        "original-config",
                        json!("blocked"),
                        json!("activationInterrupted")
                    ),
                    (
                        "replacement-config",
                        json!("blocked"),
                        json!("activationInterrupted")
                    ),
                ]
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn host_stop_waits_for_live_activation_before_classifying_pending_admission() {
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let home=root.path().canonicalize().unwrap().join("home");
        for path in [&home,&home.join("host/operations"),&home.join("host/projects")] {storage::private_dir(path).unwrap();}
        let mut slots=BTreeMap::new();
        slots.insert("project".into(),Slot::imported(ProjectRegistration {project_id:"project".into(),workspace:root.path().into(),data_dir:home.join("data"),source:ProjectSource::Cli,default_binding:false}));
        let (changes,_)=watch::channel(0);let host=Rc::new(Host {home:home.clone(),bin:root.path().into(),identity:HostIdentity {version:1,host_id:uuid::Uuid::new_v4().to_string(),generation:uuid::Uuid::new_v4().to_string(),socket_path:home.join("control.sock"),auth_file:home.join("auth.json"),pid:std::process::id(),executable_version:"fixture".into(),executable_digest: None},token:"fixture".into(),slots:RefCell::new(slots),stop:RefCell::new(None),recovery:Default::default(),host_stop_gate:Mutex::new(()),stop_admission: Default::default(),clients: Default::default(),changes,exit:Notify::new(),registry:crate::workbench_owner::WorkbenchOwner::new(&home).unwrap().into(),gateway:gateway_owner::Gateway::default(),subscriptions:subscriptions::Subscriptions::default(),power:power::Power::default(), read_models: Default::default(),loopback:loopback::Loopback::default(),journal:crate::journal::Journal::new(&home).unwrap(),remote:crate::remote_state::RemoteState::new(&home),schedules:schedules::Schedules::load(&home).unwrap(),bots:bots::Bots::load(&home).unwrap()});
        let activation=uuid::Uuid::new_v4().to_string();
        let mut record=Operation {digest:"fixture".into(),receipt:json!({"requestId":activation,"method":"project.ensure","projectId":"project","state":"acceptedPending"}),evidence:Value::Null};
        storage::write(&wire::operation_path(&home,&activation),&record).unwrap();
        let held=host.gate("project").unwrap().write_owned().await;
        let request=uuid::Uuid::new_v4().to_string();
        let stopping=host.stop_host(Stop {suppress_scheduling:true,request_id:request.clone(),expected_generation:host.identity.generation.clone(),strategy:StopStrategy::IfIdle,project_id:None,service_generation:None});
        tokio::pin!(stopping);
        assert!(futures_util::poll!(&mut stopping).is_pending(), "live activation must settle before stop admission is classified");
        assert!(host.receipt(&request).unwrap().is_none());
        record.receipt["state"]=json!("blocked");
        storage::write(&wire::operation_path(&home,&activation),&record).unwrap();
        drop(held);
        assert_eq!(stopping.await.unwrap()["state"],"completed");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn stop_barrier_closes_pre_admission_awaits_and_reconciliation_observes_busy_slots() {
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let home=root.path().canonicalize().unwrap().join("home");
        for path in [&home,&home.join("host/operations"),&home.join("host/projects")] {storage::private_dir(path).unwrap();}
        let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();let workspace=workspace.canonicalize().unwrap();
        let mut slots=BTreeMap::new();
        for id in ["a","b","c"] {slots.insert(id.into(),Slot::imported(ProjectRegistration {project_id:id.into(),workspace:workspace.clone(),data_dir:home.join(id),source:ProjectSource::Cli,default_binding:false}));}
        let (changes,_)=watch::channel(0);let host=Rc::new(Host {home:home.clone(),bin:root.path().into(),identity:HostIdentity {version:1,host_id:uuid::Uuid::new_v4().to_string(),generation:uuid::Uuid::new_v4().to_string(),socket_path:home.join("control.sock"),auth_file:home.join("auth.json"),pid:std::process::id(),executable_version:"fixture".into(),executable_digest: None},token:"fixture".into(),slots:RefCell::new(slots),stop:RefCell::new(None),recovery:Default::default(),host_stop_gate:Mutex::new(()),stop_admission: Default::default(),clients: Default::default(),changes,exit:Notify::new(),registry:crate::workbench_owner::WorkbenchOwner::new(&home).unwrap().into(),gateway:gateway_owner::Gateway::default(),subscriptions:subscriptions::Subscriptions::default(),power:power::Power::default(), read_models: Default::default(),loopback:loopback::Loopback::default(),journal:crate::journal::Journal::new(&home).unwrap(),remote:crate::remote_state::RemoteState::new(&home),schedules:schedules::Schedules::load(&home).unwrap(),bots:bots::Bots::load(&home).unwrap()});
        let registration=host.slots.borrow()["b"].registration.clone();storage::private_dir(&registration.data_dir).unwrap();let instance=Host::service_id(&registration);let directory=storage::registry(&home,&instance).unwrap();storage::private_dir(&directory).unwrap();
        let service:Service=serde_json::from_value(json!({"protocolVersion":1,"serviceId":instance,"generation":uuid::Uuid::new_v4().to_string(),"workspace":workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","owner":host.owner(),"endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"})).unwrap();storage::write(&directory.join("service.json"),&service).unwrap();storage::write(&directory.join("crash.json"),&storage::CrashReceipt {version:1,unexpected_core_exit:true,identity:service.identity.clone(),owner:service.owner.clone(),components:BTreeMap::new(),cleanup_confirmed:true}).unwrap();
        let activation=uuid::Uuid::new_v4().to_string();let record=Operation {digest:"fixture".into(),receipt:json!({"version":1,"requestId":activation,"method":"project.ensure","projectId":"b","state":"acceptedPending"}),evidence:json!({"serviceId":instance,"fingerprint":"fixture","owner":host.owner(),"registration":registration,"previousService":null})};storage::write(&wire::operation_path(&home,&activation),&record).unwrap();
        let held_b=host.gate("b").unwrap().write_owned().await;
        assert_eq!(host.reconcile(&activation).await.unwrap().unwrap()["state"],"acceptedPending");assert_eq!(host.receipt(&activation).unwrap().unwrap().receipt["state"],"acceptedPending");drop(held_b);
        assert_eq!(host.reconcile(&activation).await.unwrap().unwrap()["state"],"blocked");
        let held_a=host.gate("a").unwrap().write_owned().await;let startup=storage::open_private(&directory.join("start.lock"),true).unwrap();startup.try_lock_exclusive().unwrap();
        let project_request=uuid::Uuid::new_v4().to_string();let project_host=host.clone();let project_input=Stop {suppress_scheduling:true,request_id:project_request.clone(),expected_generation:host.identity.generation.clone(),strategy:StopStrategy::Cancel,project_id:Some("b".into()),service_generation:Some(service.identity.generation.clone())};
        let stopping_project=tokio::task::spawn_local(async move {project_host.stop_project(project_input).await});
        loop {if host.gate("b").unwrap().try_write().is_err(){break;}tokio::task::yield_now().await;}
        let host_request=uuid::Uuid::new_v4().to_string();let stopping_host=host.clone();let host_input=Stop {suppress_scheduling:true,request_id:host_request.clone(),expected_generation:host.identity.generation.clone(),strategy:StopStrategy::Cancel,project_id:None,service_generation:None};
        let stopping=tokio::task::spawn_local(async move {stopping_host.stop_host(host_input).await});
        loop {if host.stop.borrow().is_some(){break;}tokio::task::yield_now().await;}
        let original=host.receipt(&host_request).unwrap().unwrap().receipt;assert_eq!(host.reconcile(&host_request).await.unwrap().unwrap(),original);
        let request=uuid::Uuid::new_v4().to_string();let error=host.stop_project(Stop {suppress_scheduling:true,request_id:request.clone(),expected_generation:host.identity.generation.clone(),strategy:StopStrategy::Cancel,project_id:Some("c".into()),service_generation:Some("unused".into())}).await.unwrap_err();assert!(error.to_string().contains("stopInProgress"));assert!(host.receipt(&request).unwrap().is_none());
        drop(startup);assert!(stopping_project.await.unwrap().unwrap_err().to_string().contains("stopInProgress"));assert!(host.receipt(&project_request).unwrap().is_none());drop(held_a);
        assert_eq!(stopping.await.unwrap().unwrap()["state"],"completed");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn startup_reconciles_interrupted_stop_preparation_before_accepting_clients() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for legacy_admission in [true, false] {
                let root = tempfile::tempdir().unwrap();
                let home = root.path().canonicalize().unwrap().join("home");
                storage::private_dir(&home.join("host/operations")).unwrap();
                let request = uuid::Uuid::new_v4().to_string();
                let admission = json!({"version":1,"method":"host.stop","requestId":request,
                    "hostId":uuid::Uuid::new_v4().to_string(),"generation":uuid::Uuid::new_v4().to_string(),
                    "projectId":"","strategy":"cancel","state":"acceptedPending"});
                let mut snapshot = admission.clone();
                snapshot["projects"] = json!([]);
                snapshot["localRelay"] = json!({"state":"acceptedPending"});
                if !legacy_admission {
                    snapshot["preparationPending"] = json!(true);
                }
                storage::write(&home.join("host/stop.json"), &snapshot).unwrap();
                storage::write(&wire::operation_path(&home, &request), &Operation {
                    digest: "fixture".into(),
                    receipt: if legacy_admission { admission } else { snapshot },
                    evidence: Value::Null,
                }).unwrap();
                let bin = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
                let task = tokio::task::spawn_local(run_local(RunOptions { home: home.clone(), bin_dir: bin }));
                let client = loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await { break client; }
                    assert!(!task.is_finished(), "Host exited during startup");
                    tokio::task::yield_now().await;
                };
                let status = client.status().await.unwrap();
                assert!(!status.stop_intent, "interrupted preparation must settle before the first status read");
                assert_eq!(status.state, "running");
                let original = client.operation(&request).await.unwrap().unwrap();
                assert_eq!(original["state"], "blocked");
                assert_eq!(original["preparationInterrupted"], true);
                assert_eq!(original["requestId"], request);
                assert_eq!(original["projects"], json!([]));
                assert_eq!(client.operation(&request).await.unwrap().unwrap(), original);
                assert_eq!(storage::json_records(&home.join("host/operations"), true).unwrap().len(), 1);
                task.abort();
                assert!(task.await.is_err_and(|error| error.is_cancelled()));
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn settled_refusals_release_admission_live_and_after_restart_but_unknown_does_not() {
    tokio::task::LocalSet::new().run_until(async {
        for (states,expected,released) in [
            (vec![Some(StopOperationState::Blocked)],"blocked",true),
            (vec![Some(StopOperationState::Completed),Some(StopOperationState::Blocked)],"partial",true),
            (vec![Some(StopOperationState::Blocked),None],"admissionUnknown",false),
        ] {
            let root=tempfile::tempdir().unwrap();let home=root.path().canonicalize().unwrap().join("home");
            storage::private_dir(&home).unwrap();storage::private_dir(&home.join("host/operations")).unwrap();
            let request=uuid::Uuid::new_v4().to_string();let mut targets=Vec::new();
            for (index,state) in states.into_iter().enumerate() {
                let instance=format!("{index:024x}");let child=uuid::Uuid::new_v4().to_string();let generation=uuid::Uuid::new_v4().to_string();
                let directory=storage::registry(&home,&instance).unwrap();storage::private_dir(&directory).unwrap();
                if let Some(state)=state {
                    let service:Service=serde_json::from_value(json!({"protocolVersion":1,"serviceId":instance,"generation":generation,"workspace":root.path(),"dataDir":root.path().join(format!("data-{index}")),"configFingerprint":"fixture","endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"})).unwrap();
                    storage::write_stop_receipt(&directory,&storage::StopReceipt {operation:StopOperation {version:1,request_id:child.clone(),service_id:instance.clone(),generation:generation.clone(),cancel:false,state,message:None,lifecycle:None},service,cleanup_confirmed:state==StopOperationState::Completed}).unwrap();
                }
                targets.push(json!({"projectId":format!("old-{index}"),"serviceId":instance,"serviceGeneration":generation,"requestId":child,"dispatch":"started","receipt":{"state":"admissionUnknown"}}));
            }
            let receipt=json!({"version":1,"requestId":request,"hostId":uuid::Uuid::new_v4().to_string(),"generation":uuid::Uuid::new_v4().to_string(),"strategy":"ifIdle","state":"admissionUnknown","projects":targets});
            storage::write(&home.join("host/stop.json"),&receipt).unwrap();storage::write(&wire::operation_path(&home,&request),&Operation {digest:"fixture".into(),receipt,evidence:Value::Null}).unwrap();
            let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();
            let registration=ProjectRegistration {project_id:"new-project".into(),workspace:workspace.canonicalize().unwrap(),data_dir:home.join("new-data"),source:ProjectSource::Cli,default_binding:false};
            let bin=std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let task=tokio::task::spawn_local(run_local(RunOptions {home:home.clone(),bin_dir:bin.clone()}));
            let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
if task.is_finished(){panic!("Host exited before connection: {:?}",task.await.unwrap().err());}tokio::task::yield_now().await;};
            assert!(client.status().await.unwrap().stop_intent);
            assert!(client.register(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.is_err());
            let observed=client.operation(&request).await.unwrap().unwrap();assert_eq!(observed["state"],expected);
            assert_eq!(client.status().await.unwrap().stop_intent,!released);
            assert_eq!(client.register(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.is_ok(),released);
            task.abort();assert!(task.await.is_err_and(|error|error.is_cancelled()));
            // 并行用例的 fork 可能短暂继承 CLOEXEC 锁，重启前先证明锁已实际释放。
            let lock=storage::open_private(&home.join("host.lock"),false).unwrap();
            let deadline=tokio::time::Instant::now()+Duration::from_secs(2);
            loop {
                match lock.try_lock_exclusive() {
                    Ok(())=>{FileExt::unlock(&lock).unwrap();break;},
                    Err(error) if error.kind()==std::io::ErrorKind::WouldBlock=>{},
                    Err(error)=>panic!("Host lock inspection failed: {error}"),
                }
                assert!(tokio::time::Instant::now()<deadline,"Host lock remained held after owner exit");
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            drop(lock);
            let task=tokio::task::spawn_local(run_local(RunOptions {home:home.clone(),bin_dir:bin}));
            let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
if task.is_finished(){panic!("Host exited before connection: {:?}",task.await.unwrap().err());}tokio::task::yield_now().await;};
            assert_eq!(client.status().await.unwrap().stop_intent,!released);
            assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],expected);
            assert_eq!(client.register(&uuid::Uuid::new_v4().to_string(),registration).await.is_ok(),released);
            assert_eq!(crate::operation_offline(&home,&request).unwrap().unwrap()["state"],expected);
            task.abort();assert!(task.await.is_err_and(|error|error.is_cancelled()));
        }
    }).await;
}

#[test]
fn only_fully_settled_operations_are_reclaimable() {
    let operation = |receipt: Value, evidence: Value| Operation {
        digest: "d".into(),
        receipt,
        evidence,
    };
    for (receipt, evidence, settled) in [
        (json!({"state":"completed"}), Value::Null, true),
        (json!({"state":"blocked"}), Value::Null, true),
        (json!({"state":"acceptedPending"}), Value::Null, false),
        (json!({"state":"admissionUnknown"}), Value::Null, false),
        (json!({"state":"settlementIncomplete"}), Value::Null, false),
        (json!({"state":"partial"}), Value::Null, false),
        (json!({}), Value::Null, false),
        (
            json!({"state":"completed"}),
            json!({"schedulingIntentPending":true}),
            false,
        ),
        (
            json!({"state":"completed","projects":[{"receipt":{"state":"completed"}},{"dispatch":"notStarted"}]}),
            Value::Null,
            false,
        ),
        (
            json!({"state":"blocked","projects":[{"receipt":{"state":"blocked"}}]}),
            Value::Null,
            true,
        ),
    ] {
        assert_eq!(
            operation(receipt.clone(), evidence).settled(),
            settled,
            "{receipt}"
        );
    }
}

#[test]
fn receipt_state_keeps_disk_strings_and_treats_unknown_as_unsettled() {
    use ReceiptState::*;
    for (state, disk) in [
        (AcceptedPending, "acceptedPending"),
        (AdmissionUnknown, "admissionUnknown"),
        (SettlementIncomplete, "settlementIncomplete"),
        (Partial, "partial"),
        (Blocked, "blocked"),
        (Completed, "completed"),
    ] {
        assert_eq!(json!(state), disk);
        assert_eq!(ReceiptState::of(&json!({"state":disk})), Some(state));
        assert_eq!(
            ReceiptState::settled(Some(state)),
            matches!(state, Blocked | Completed)
        );
    }
    for receipt in [json!({}), json!({"state":"Completed"}), json!({"state":1})] {
        assert_eq!(ReceiptState::of(&receipt), None);
        assert!(!ReceiptState::settled(ReceiptState::of(&receipt)));
    }
}

#[test]
fn aggregate_keeps_unknown_and_partial_targets_distinct() {
    for state in ["acceptedPending", "settlementIncomplete", "completed"] {
        assert_eq!(
            json!(aggregate(
                &json!({"projects":[{"receipt":{"state":"completed"}}],"localRelay":{"state":state}})
            )),
            state
        );
    }
    assert_eq!(
        json!(aggregate(
            &json!({"projects":[{"receipt":{"state":"blocked"}}],"localRelay":{"state":"acceptedPending"}})
        )),
        "blocked"
    );
    assert_eq!(
        json!(aggregate(
            &json!({"projects":[{"receipt":{"state":"completed"}},{"dispatch":"notStarted"}]})
        )),
        "partial"
    );
    assert_eq!(
        json!(aggregate(
            &json!({"projects":[{"receipt":{"state":"admissionUnknown"}},{"receipt":{"state":"blocked"}}]})
        )),
        "admissionUnknown"
    );
}

#[tokio::test]
async fn restored_host_does_not_settle_an_old_relay_without_original_exit_evidence() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap();
    let (changes, _) = watch::channel(0);
    let host = Host {
        home: home.clone(),
        bin: home.clone(),
        identity: HostIdentity {
            version: VERSION,
            host_id: "same-host".into(),
            generation: "replacement-generation".into(),
            socket_path: home.join("socket"),
            auth_file: home.join("auth"),
            pid: std::process::id(),
            executable_version: "fixture".into(),
            executable_digest: None,
        },
        token: "fixture".into(),
        slots: RefCell::new(BTreeMap::new()),
        stop: RefCell::new(None),
        recovery: Default::default(),
        host_stop_gate: Mutex::new(()),
        stop_admission: Default::default(),
        clients: Default::default(),
        changes,
        exit: Notify::new(),
        registry: crate::workbench_owner::WorkbenchOwner::new(&home)
            .unwrap()
            .into(),
        journal: crate::journal::Journal::new(&home).unwrap(),
        remote: crate::remote_state::RemoteState::new(&home),
        gateway: gateway_owner::Gateway::default(),
        subscriptions: subscriptions::Subscriptions::default(),
        schedules: schedules::Schedules::load(&home).unwrap(),
        bots: bots::Bots::load(&home).unwrap(),
        power: power::Power::default(),
        read_models: Default::default(),
        loopback: loopback::Loopback::default(),
    };
    let mut original = json!({"requestId":"original-stop","hostId":"same-host","generation":"original-generation","projects":[],"localRelay":{"state":"acceptedPending"}});
    host.settle_host_services(&mut original).await;
    assert_eq!(original["localRelay"]["state"], "settlementIncomplete");
    assert_eq!(json!(aggregate(&original)), "settlementIncomplete");
    let mut completed = original.clone();
    completed["localRelay"]["state"] = json!("completed");
    host.settle_host_services(&mut completed).await;
    assert_eq!(completed["localRelay"]["state"], "completed");
    let mut current = original.clone();
    current["generation"] = json!(host.identity.generation);
    host.settle_host_services(&mut current).await;
    assert_eq!(current["localRelay"]["state"], "completed");
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_host_stop_preparation_recovers_without_replaying_stop() {
    let directory = tempfile::tempdir().unwrap();
    let home = directory.path().canonicalize().unwrap();
    let (changes, _) = watch::channel(0);
    let host = Host {
        home: home.clone(),
        bin: home.clone(),
        identity: HostIdentity {
            version: VERSION,
            host_id: "same-host".into(),
            generation: "replacement-generation".into(),
            socket_path: home.join("socket"),
            auth_file: home.join("auth"),
            pid: std::process::id(),
            executable_version: "fixture".into(),
            executable_digest: None,
        },
        token: "fixture".into(),
        slots: RefCell::new(BTreeMap::new()),
        stop: RefCell::new(None),
        recovery: Default::default(),
        host_stop_gate: Mutex::new(()),
        stop_admission: Default::default(),
        clients: Default::default(),
        changes,
        exit: Notify::new(),
        registry: crate::workbench_owner::WorkbenchOwner::new(&home)
            .unwrap()
            .into(),
        journal: crate::journal::Journal::new(&home).unwrap(),
        remote: crate::remote_state::RemoteState::new(&home),
        gateway: gateway_owner::Gateway::default(),
        subscriptions: subscriptions::Subscriptions::default(),
        schedules: schedules::Schedules::load(&home).unwrap(),
        bots: bots::Bots::load(&home).unwrap(),
        power: power::Power::default(),
        read_models: Default::default(),
        loopback: loopback::Loopback::default(),
    };
    storage::private_dir(&home.join("host/operations")).unwrap();
    let request = uuid::Uuid::new_v4().to_string();
    let receipt = json!({"version":1,"requestId":request,"method":"host.stop","hostId":"same-host","generation":"original-generation","state":"acceptedPending","projectId":""});
    let snapshot = json!({"version":1,"requestId":request,"hostId":"same-host","generation":"original-generation","strategy":"cancel","state":"acceptedPending","projects":[],"localRelay":{"state":"acceptedPending"}});
    storage::write(
        &wire::operation_path(&home, &request),
        &Operation {
            digest: "fixture".into(),
            receipt,
            evidence: Value::Null,
        },
    )
    .unwrap();
    storage::write(&home.join("host/stop.json"), &snapshot).unwrap();
    *host.stop.borrow_mut() = Some(snapshot);
    let result = host.reconcile(&request).await.unwrap().unwrap();
    assert_eq!(result["strategy"], "cancel");
    assert_eq!(result["projects"], json!([]));
    assert_eq!(result["state"], "blocked");
    assert!(host.stop.borrow().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn status_probe_timeout_does_not_revoke_live_execution_identity() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let lock = storage::open_private(&registration.data_dir.join("service.lock"), true).unwrap();
    lock.lock_exclusive().unwrap();
    let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
    storage::private_dir(&directory).unwrap();
    let listener =
        tokio::net::UnixListener::bind(storage::control_socket(&directory).unwrap()).unwrap();
    let service: Service = serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":Host::service_id(&registration),
        "generation":uuid::Uuid::new_v4().to_string(),"workspace":registration.workspace,
        "dataDir":registration.data_dir,"configFingerprint":"fixture",
        "owner":host.owner(),"endpoint":"ws://127.0.0.1:1/","webUrl":"",
        "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
        "hostPid":500000000,"corePid":500000001,"state":"ready"
    }))
    .unwrap();
    storage::write(&directory.join("service.json"), &service).unwrap();
    let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.state = "ready".into();
        slot.service = Some(service.clone());
        slot.writer = Some(writer);
        slot.lifetime = Some(Rc::new(lifetime));
    }
    // 控制口已接受请求但不回答，确定命中探测超时，而不是伪造进程退出。
    let (status, accepted) = tokio::join!(host.project_status("project"), listener.accept());
    let (_connection, _) = accepted.unwrap();
    assert_eq!(
        status.state, "ready",
        "observation timeout must not revoke execution identity"
    );
    assert_eq!(
        host.slots.borrow()["project"]
            .service
            .as_ref()
            .unwrap()
            .identity,
        service.identity
    );
    let mut foreign = service;
    foreign.identity.service_id = "different-service".into();
    storage::write(&directory.join("service.json"), &foreign).unwrap();
    assert_eq!(
        host.project_status("project").await.state,
        "unavailable",
        "a proven identity mismatch must still invalidate the connection"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn reconcile_pending_blockers_settles_confirmed_stop_and_keeps_unconfirmed_blocker() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let instance = Host::service_id(&registration);
    let directory = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&directory).unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let service: Service = serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":instance,"generation":generation,
        "workspace":registration.workspace,"dataDir":registration.data_dir,
        "configFingerprint":"fixture","owner":host.owner(),
        "endpoint":"ws://127.0.0.1:1/","webUrl":"",
        "authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),
        "hostPid":1,"corePid":1,"state":"ready"
    }))
    .unwrap();
    storage::write(&directory.join("service.json"), &service).unwrap();

    // 1. 写入一条已落盘的服务回执，Host 侧仍为 admissionUnknown。
    let settled_req = uuid::Uuid::new_v4().to_string();
    storage::write_stop_receipt(
        &directory,
        &storage::StopReceipt {
            operation: StopOperation {
                version: VERSION,
                request_id: settled_req.clone(),
                service_id: instance.clone(),
                generation: generation.clone(),
                cancel: false,
                state: StopOperationState::Blocked,
                message: Some("active turns running".into()),
                lifecycle: None,
            },
            service: service.clone(),
            cleanup_confirmed: false,
        },
    )
    .unwrap();
    storage::write(
        &wire::operation_path(&host.home, &settled_req),
        &Operation {
            digest: "fixture-1".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": settled_req,
                "projectId": "project",
                "serviceId": instance,
                "serviceGeneration": generation,
                "strategy": "ifIdle",
                "state": "admissionUnknown"
            }),
            evidence: Value::Null,
        },
    )
    .unwrap();

    let gate = host.gate("project").unwrap();
    let _guard = gate.write().await;
    host.reconcile_pending_blockers_locked("project", "next-host-stop")
        .await
        .unwrap();
    host.check_pending(
        "project",
        "next-host-stop",
        PendingIntent::Stop(StopStrategy::IfIdle),
    )
    .await
    .expect("settled single-project stop must no longer block host.stop");
    let updated: Operation =
        storage::read(&wire::operation_path(&host.home, &settled_req)).unwrap();
    assert_eq!(updated.receipt["state"], "blocked");

    // 2. 若仍存在另一条无服务回执的 admissionUnknown，绝不能漏放。
    let unknown_req = uuid::Uuid::new_v4().to_string();
    storage::write(
        &wire::operation_path(&host.home, &unknown_req),
        &Operation {
            digest: "fixture-2".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": unknown_req,
                "projectId": "project",
                "serviceId": instance,
                "serviceGeneration": generation,
                "strategy": "ifIdle",
                "state": "admissionUnknown"
            }),
            evidence: Value::Null,
        },
    )
    .unwrap();
    host.reconcile_pending_blockers_locked("project", "next-host-stop")
        .await
        .unwrap();
    let err = host
        .check_pending(
            "project",
            "next-host-stop",
            PendingIntent::Stop(StopStrategy::IfIdle),
        )
        .await
        .unwrap_err();
    assert!(format!("{err:#}").contains(&unknown_req));
    host.check_pending("project", "next-activation", PendingIntent::Activate)
        .await
        .unwrap();
    assert_eq!(
        host.receipt(&unknown_req).unwrap().unwrap().receipt["state"],
        "admissionUnknown"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn reconcile_preserves_settled_blocked_and_closes_not_started_crash_windows() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().canonicalize().unwrap().join("home");
            for path in [
                &home,
                &home.join("host/operations"),
                &home.join("host/projects"),
            ] {
                storage::private_dir(path).unwrap();
            }
            let (changes, _) = watch::channel(0);
            let host = Rc::new(Host {
                home: home.clone(),
                bin: root.path().into(),
                identity: HostIdentity {
                    version: 1,
                    host_id: uuid::Uuid::new_v4().to_string(),
                    generation: uuid::Uuid::new_v4().to_string(),
                    socket_path: home.join("control.sock"),
                    auth_file: home.join("auth.json"),
                    pid: std::process::id(),
                    executable_version: "fixture".into(),
                    executable_digest: None,
                },
                token: "fixture".into(),
                slots: RefCell::new(BTreeMap::new()),
                stop: RefCell::new(None),
                recovery: Default::default(),
                host_stop_gate: Mutex::new(()),
                stop_admission: Default::default(),
                clients: Default::default(),
                changes,
                exit: Notify::new(),
                registry: crate::workbench_owner::WorkbenchOwner::new(&home)
                    .unwrap()
                    .into(),
                gateway: gateway_owner::Gateway::default(),
                subscriptions: subscriptions::Subscriptions::default(),
                power: power::Power::default(),
                read_models: Default::default(),
                loopback: loopback::Loopback::default(),
                journal: crate::journal::Journal::new(&home).unwrap(),
                remote: crate::remote_state::RemoteState::new(&home),
                schedules: schedules::Schedules::load(&home).unwrap(),
                bots: bots::Bots::load(&home).unwrap(),
            });

            // 1. 已结算为 blocked 的 started 目标（例如 StopNotDispatched 无子回执文件），重读时必须保持 blocked。
            let req_blocked = uuid::Uuid::new_v4().to_string();
            let child_a = uuid::Uuid::new_v4().to_string();
            let blocked_receipt = json!({
                "version": VERSION,
                "requestId": req_blocked,
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "strategy": "ifIdle",
                "state": "blocked",
                "projects": [{
                    "projectId": "p-a",
                    "serviceId": "000000000000000000000001",
                    "serviceGeneration": "gen-a",
                    "requestId": child_a,
                    "dispatch": "started",
                    "receipt": {
                        "version": VERSION,
                        "requestId": child_a,
                        "projectId": "p-a",
                        "serviceId": "000000000000000000000001",
                        "serviceGeneration": "gen-a",
                        "strategy": "ifIdle",
                        "state": "blocked",
                        "message": "stop not dispatched"
                    }
                }]
            });
            host.save(&req_blocked, "d-blocked", &blocked_receipt)
                .unwrap();
            let reread = host.reconcile(&req_blocked).await.unwrap().unwrap();
            assert_eq!(reread["state"], "blocked");
            assert_eq!(reread["projects"][0]["receipt"]["state"], "blocked");
            assert!(settled_refusal(&reread));

            // 2. preparationPending 清除后、首个目标尚未 dispatch 即崩溃：notStarted 目标应收敛为 blocked 并释放准入。
            let req_window_a = uuid::Uuid::new_v4().to_string();
            let child_w1 = uuid::Uuid::new_v4().to_string();
            let window_a_receipt = json!({
                "version": VERSION,
                "requestId": req_window_a,
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "strategy": "ifIdle",
                "state": "acceptedPending",
                "projects": [{
                    "projectId": "p-w1",
                    "serviceId": "000000000000000000000002",
                    "serviceGeneration": "gen-w1",
                    "requestId": child_w1,
                    "dispatch": "notStarted"
                }]
            });
            host.save_host_stop(&req_window_a, "d-wa", &window_a_receipt)
                .unwrap();
            assert!(host.stop.borrow().is_some());
            let settled_a = host.reconcile(&req_window_a).await.unwrap().unwrap();
            assert_eq!(settled_a["state"], "blocked");
            assert_eq!(settled_a["projects"][0]["dispatch"], "notStarted");
            assert_eq!(settled_a["projects"][0]["receipt"]["state"], "blocked");
            assert!(settled_refusal(&settled_a));
            assert!(host.stop.borrow().is_none());

            // 3. 中途循环崩溃（目标 0 已 completed，目标 1 仍 notStarted）收敛为可结算的 partial；
            //    而目标 0 completed + 目标 1 started 且无回执必须保持未决。
            let req_window_b = uuid::Uuid::new_v4().to_string();
            let child_b0 = uuid::Uuid::new_v4().to_string();
            let child_b1 = uuid::Uuid::new_v4().to_string();
            let window_b_receipt = json!({
                "version": VERSION,
                "requestId": req_window_b,
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "strategy": "ifIdle",
                "state": "partial",
                "projects": [
                    {
                        "projectId": "p-b0",
                        "serviceId": "000000000000000000000003",
                        "serviceGeneration": "gen-b0",
                        "requestId": child_b0,
                        "dispatch": "started",
                        "receipt": {
                            "version": VERSION,
                            "requestId": child_b0,
                            "projectId": "p-b0",
                            "serviceId": "000000000000000000000003",
                            "serviceGeneration": "gen-b0",
                            "strategy": "ifIdle",
                            "state": "completed"
                        }
                    },
                    {
                        "projectId": "p-b1",
                        "serviceId": "000000000000000000000004",
                        "serviceGeneration": "gen-b1",
                        "requestId": child_b1,
                        "dispatch": "notStarted"
                    }
                ]
            });
            host.save_host_stop(&req_window_b, "d-wb", &window_b_receipt)
                .unwrap();
            let settled_b = host.reconcile(&req_window_b).await.unwrap().unwrap();
            assert_eq!(settled_b["state"], "partial");
            assert_eq!(settled_b["projects"][1]["receipt"]["state"], "blocked");
            assert!(settled_refusal(&settled_b));
            assert!(host.stop.borrow().is_none());

            let req_mixed = uuid::Uuid::new_v4().to_string();
            let child_m0 = uuid::Uuid::new_v4().to_string();
            let child_m1 = uuid::Uuid::new_v4().to_string();
            storage::private_dir(&storage::registry(&home, "000000000000000000000006").unwrap())
                .unwrap();
            let mixed_receipt = json!({
                "version": VERSION,
                "requestId": req_mixed,
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "strategy": "ifIdle",
                "state": "partial",
                "projects": [
                    {
                        "projectId": "p-m0",
                        "serviceId": "000000000000000000000005",
                        "serviceGeneration": "gen-m0",
                        "requestId": child_m0,
                        "dispatch": "started",
                        "receipt": {
                            "version": VERSION,
                            "requestId": child_m0,
                            "projectId": "p-m0",
                            "serviceId": "000000000000000000000005",
                            "serviceGeneration": "gen-m0",
                            "strategy": "ifIdle",
                            "state": "completed"
                        }
                    },
                    {
                        "projectId": "p-m1",
                        "serviceId": "000000000000000000000006",
                        "serviceGeneration": "gen-m1",
                        "requestId": child_m1,
                        "dispatch": "started"
                    }
                ]
            });
            host.save_host_stop(&req_mixed, "d-mixed", &mixed_receipt)
                .unwrap();
            let unresolved = host.reconcile(&req_mixed).await.unwrap().unwrap();
            assert_eq!(unresolved["state"], "partial");
            assert_eq!(
                unresolved["projects"][1]["receipt"]["state"],
                "admissionUnknown"
            );
            assert!(!settled_refusal(&unresolved));
            assert!(host.stop.borrow().is_some());

            // 4. Host 处于停止准入关闭状态时，bots.command 必须在写入账本前被拒绝。
            let bot_err = bots::gateway(
                &host,
                "bots.command",
                &json!({
                    "commandId": uuid::Uuid::new_v4().to_string(),
                    "params": { "operation": "reconnectStream" }
                }),
            )
            .await
            .unwrap_err();
            assert!(bot_err.to_string().contains("stopInProgress"));
        })
        .await;
}

fn backdate_past_retention(path: &std::path::Path) {
    use std::ffi::CString;
    let cpath = CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    let old = libc::timeval {
        tv_sec: 1_600_000_000,
        tv_usec: 0,
    };
    let times = [old, old];
    assert_eq!(unsafe { libc::utimes(cpath.as_ptr(), times.as_ptr()) }, 0);
}

#[tokio::test(flavor = "current_thread")]
async fn update_startup_settles_expired_completed_pointer_and_preserves_unknown_on_missing_receipt()
{
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    storage::private_dir(&host.home.join("host/operations")).unwrap();

    // 场景 A：已完成更新的回执超过 24h 保留期；先 settle_update_start 清理指针，再 prune 回收过期回执。
    let completed_id = uuid::Uuid::new_v4().to_string();
    let completed_op = wire::operation_path(&host.home, &completed_id);
    storage::write(
        &completed_op,
        &Operation {
            digest: "d1".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": completed_id,
                "method": "host.update",
                "action": "apply",
                "state": "completed"
            }),
            evidence: json!({"stopDispatch": "started"}),
        },
    )
    .unwrap();
    backdate_past_retention(&completed_op);
    let pointer = host.home.join("host/update.json");
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": uuid::Uuid::new_v4().to_string(),
            "applyRequestId": completed_id
        }),
    )
    .unwrap();
    host.settle_update_start(None).unwrap();
    assert!(
        !pointer.exists(),
        "completed update pointer should be cleared"
    );
    prune_expired_operations(&host.home, None).unwrap();
    assert!(
        !completed_op.exists(),
        "expired settled op should be pruned after pointer cleared"
    );

    // 场景 B：停止已派发但原更新回执缺失；Host 启动不崩溃，保留 update.json 与 UNKNOWN，并阻断冲突更新/停止。
    let missing_apply = uuid::Uuid::new_v4().to_string();
    let surviving_prepare = uuid::Uuid::new_v4().to_string();
    let surviving_prepare_op = wire::operation_path(&host.home, &surviving_prepare);
    storage::write(
        &surviving_prepare_op,
        &Operation {
            digest: "d2".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": surviving_prepare,
                "method": "host.update.prepare",
                "state": "completed"
            }),
            evidence: json!({}),
        },
    )
    .unwrap();
    backdate_past_retention(&surviving_prepare_op);
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": surviving_prepare,
            "applyRequestId": missing_apply
        }),
    )
    .unwrap();
    host.settle_update_start(None).unwrap();
    assert!(
        pointer.exists(),
        "missing receipt must preserve host/update.json"
    );
    prune_expired_operations(&host.home, None).unwrap();
    assert!(
        surviving_prepare_op.exists(),
        "protected prepare receipt referenced by preserved update.json must not be pruned"
    );
    assert!(updates::restart_pending(&host.home).unwrap());
    let status = host.update_status().unwrap();
    assert_eq!(status["operation"]["state"], "admissionUnknown");
    assert_eq!(
        host.reserved_update_stop().unwrap(),
        updates::UpdateStopReservation::BlockedUnknown
    );
    // 场景 B1：通过真实 stop_host 入口传入原缺失 apply ID，也必须被拒绝且不能写入新 stop 回执。
    let stop_with_apply_id = host
        .stop_host(Stop {
            request_id: missing_apply.clone(),
            expected_generation: host.identity.generation.clone(),
            project_id: None,
            service_generation: None,
            strategy: StopStrategy::IfIdle,
            suppress_scheduling: false,
        })
        .await
        .unwrap_err();
    assert!(stop_with_apply_id.to_string().contains("stopInProgress"));
    assert!(host.receipt(&missing_apply).unwrap().is_none());

    // 场景 B2：apply 回执存在且 stopDispatch=started，但关联 stop 回执缺失；
    // 通过真实 stop_host 入口传入原 stop ID 也必须被拒绝，且 update_status 必须报 admissionUnknown。
    let missing_stop_id = uuid::Uuid::new_v4().to_string();
    let active_apply_id = uuid::Uuid::new_v4().to_string();
    storage::write(
        &wire::operation_path(&host.home, &active_apply_id),
        &Operation {
            digest: "d-active-apply".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": active_apply_id,
                "method": "host.update",
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "targetVersion": "9.9.9",
                "action": "apply",
                "stopRequestId": missing_stop_id,
                "state": "acceptedPending"
            }),
            evidence: json!({"stopDispatch": "started", "target": {}}),
        },
    )
    .unwrap();
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": surviving_prepare,
            "applyRequestId": active_apply_id
        }),
    )
    .unwrap();
    let status_missing_stop = host.update_status().unwrap();
    assert_eq!(
        status_missing_stop["operation"]["state"],
        "admissionUnknown"
    );
    let stop_with_missing_stop_id = host
        .stop_host(Stop {
            request_id: missing_stop_id.clone(),
            expected_generation: host.identity.generation.clone(),
            project_id: None,
            service_generation: None,
            strategy: StopStrategy::IfIdle,
            suppress_scheduling: false,
        })
        .await
        .unwrap_err();
    assert!(
        stop_with_missing_stop_id
            .to_string()
            .contains("stopInProgress")
    );
    assert!(host.receipt(&missing_stop_id).unwrap().is_none());

    // 场景 B3：prepare-only 指针引用的 prepare 回执缺失，或为 `{"digest":"x","receipt":{}}` 结构损坏记录时，
    // 均必须阻断冲突更新/停止，且 update_status 必须报 admissionUnknown。
    let missing_prepare = uuid::Uuid::new_v4().to_string();
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": missing_prepare,
            "applyRequestId": null
        }),
    )
    .unwrap();
    assert_eq!(
        host.reserved_update_stop().unwrap(),
        updates::UpdateStopReservation::BlockedUnknown
    );
    storage::write(
        &wire::operation_path(&host.home, &missing_prepare),
        &json!({"digest": "x", "receipt": {}}),
    )
    .unwrap();
    assert_eq!(
        host.reserved_update_stop().unwrap(),
        updates::UpdateStopReservation::BlockedUnknown
    );
    assert_eq!(
        host.update_status().unwrap()["operation"]["state"],
        "admissionUnknown"
    );
    let stop_after_bad_prepare = host
        .stop_host(Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            project_id: None,
            service_generation: None,
            strategy: StopStrategy::IfIdle,
            suppress_scheduling: false,
        })
        .await
        .unwrap_err();
    assert!(
        stop_after_bad_prepare
            .to_string()
            .contains("stopInProgress")
    );

    // 场景 B4：已派发关联 stop 的回执为 `{"digest":"x","receipt":{}}` 结构损坏记录时，
    // update_status 必须报 admissionUnknown，且 stop_host 必须拒绝原 stop ID。
    storage::write(
        &wire::operation_path(&host.home, &missing_stop_id),
        &json!({"digest": "x", "receipt": {}}),
    )
    .unwrap();
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": surviving_prepare,
            "applyRequestId": active_apply_id
        }),
    )
    .unwrap();
    assert_eq!(
        host.update_status().unwrap()["operation"]["state"],
        "admissionUnknown"
    );
    assert_eq!(
        host.reserved_update_stop().unwrap(),
        updates::UpdateStopReservation::BlockedUnknown
    );
    // 场景 B5：apply 回执仅剩 {"state":"completed"}（缺 requestId/method/action）时，
    // 启动结算绝不可删除 update.json，且 offline_service_status / restart_pending 必须返回 Ok(true) 而非报错。
    let partial_corrupt_apply = uuid::Uuid::new_v4().to_string();
    storage::write(
        &wire::operation_path(&host.home, &partial_corrupt_apply),
        &json!({"digest": "x", "receipt": {"state": "completed"}}),
    )
    .unwrap();
    storage::write(
        &pointer,
        &json!({
            "prepareRequestId": surviving_prepare,
            "applyRequestId": partial_corrupt_apply
        }),
    )
    .unwrap();
    host.settle_update_start(None).unwrap();
    assert!(
        pointer.exists(),
        "settle_update_start must NOT delete update.json when apply receipt lacks identity fields"
    );
    assert_eq!(
        host.reserved_update_stop().unwrap(),
        updates::UpdateStopReservation::BlockedUnknown
    );
    assert!(updates::restart_pending(&host.home).unwrap());
    // 空回执 {} 的离线状态检查同样必须返回 Ok(true) 而不崩溃 offline_service_status。
    storage::write(
        &wire::operation_path(&host.home, &partial_corrupt_apply),
        &json!({"digest": "x", "receipt": {}}),
    )
    .unwrap();
    assert!(updates::restart_pending(&host.home).unwrap());
    storage::write(
        &host.home.join("host/service-run.json"),
        &json!({
            "active": false,
            "managed": false,
            "pid": 0,
            "acknowledgedStopRequestId": null,
            "crashes": [],
            "crashLoopStopped": false
        }),
    )
    .unwrap();
    assert_eq!(
        crate::offline_service_status(&host.home).unwrap()["restartPending"],
        true
    );

    // 场景 B6：多项目停止合法产生 partial / settlementIncomplete 时，apply 回执与关联 stop 回执必须被识别为合法：
    // update_status 返回真实状态而非 admissionUnknown，且以原 stopRequestId 调用 host.stop 可进入原回执核对路径。
    for partial_state in ["partial", "settlementIncomplete"] {
        let partial_apply_id = uuid::Uuid::new_v4().to_string();
        let partial_stop_id = uuid::Uuid::new_v4().to_string();
        storage::write(
            &wire::operation_path(&host.home, &partial_stop_id),
            &Operation {
                digest: "d-partial-stop".into(),
                receipt: json!({
                    "version": VERSION,
                    "requestId": partial_stop_id,
                    "method": "host.stop",
                    "hostId": host.identity.host_id,
                    "generation": host.identity.generation,
                    "state": partial_state
                }),
                evidence: json!({}),
            },
        )
        .unwrap();
        storage::write(
            &wire::operation_path(&host.home, &partial_apply_id),
            &Operation {
                digest: "d-partial-apply".into(),
                receipt: json!({
                    "version": VERSION,
                    "requestId": partial_apply_id,
                    "method": "host.update",
                    "hostId": host.identity.host_id,
                    "generation": host.identity.generation,
                    "action": "apply",
                    "targetVersion": "9.9.9",
                    "stopRequestId": partial_stop_id,
                    "state": partial_state
                }),
                evidence: json!({"stopDispatch": "started", "target": {}}),
            },
        )
        .unwrap();
        storage::write(
            &pointer,
            &json!({
                "prepareRequestId": surviving_prepare,
                "applyRequestId": partial_apply_id
            }),
        )
        .unwrap();
        assert_eq!(
            host.update_status().unwrap()["operation"]["state"],
            partial_state
        );
        assert_eq!(
            host.reserved_update_stop().unwrap(),
            updates::UpdateStopReservation::ExistingStop(partial_stop_id.clone())
        );

        // 对照：若 prepare-only 指针指向的 prepare 回执状态被损坏为 partial / settlementIncomplete，
        // 必须视为结构损坏并冻结（BlockedUnknown），绝不可放行新建停止或新 prepare。
        let bad_prepare_id = uuid::Uuid::new_v4().to_string();
        storage::write(
            &wire::operation_path(&host.home, &bad_prepare_id),
            &Operation {
                digest: "d-bad-prepare".into(),
                receipt: json!({
                    "version": VERSION,
                    "requestId": bad_prepare_id,
                    "method": "host.update",
                    "action": "prepare",
                    "targetVersion": "9.9.9",
                    "state": partial_state
                }),
                evidence: json!({}),
            },
        )
        .unwrap();
        storage::write(&pointer, &json!({"prepareRequestId": bad_prepare_id})).unwrap();
        assert_eq!(
            host.reserved_update_stop().unwrap(),
            updates::UpdateStopReservation::BlockedUnknown
        );
    }

    // 场景 B7：host/operations 中存在名为 .tmp-bad 的残留目录时，json_records(..., true) 绝不可因 remove_file(EISDIR) 阻断启动。
    std::fs::create_dir(host.home.join("host/operations/.tmp-bad")).unwrap();
    let scanned = storage::json_records(&host.home.join("host/operations"), true).unwrap();
    assert!(!scanned.is_empty());
    // 关机路径面对残留指针也必须优雅退出而非报错。
    host.exec_update(false).unwrap();
}

#[test]
fn gc_pauses_when_update_pointer_schema_or_apply_receipt_is_incomplete() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    storage::private_dir(&home.join("host/operations")).unwrap();

    let old_stop_id = uuid::Uuid::new_v4().to_string();
    let old_stop_path = wire::operation_path(home, &old_stop_id);
    storage::write(
        &old_stop_path,
        &Operation {
            digest: "d-stop".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": old_stop_id,
                "method": "host.stop",
                "state": "completed"
            }),
            evidence: json!({}),
        },
    )
    .unwrap();
    backdate_past_retention(&old_stop_path);

    // 场景 1：update.json 是合法 JSON `{}` 但无法反序列化为 Pending；GC 必须保守暂停，不删过期回执。
    storage::write(&home.join("host/update.json"), &json!({})).unwrap();
    prune_expired_operations(home, None).unwrap();
    assert!(
        old_stop_path.exists(),
        "structurally invalid update.json must pause host/operations GC"
    );

    // 场景 2：update.json 合法，但引用的 apply 回执不可读，无法得知 stopRequestId；GC 同样必须暂停。
    let missing_apply = uuid::Uuid::new_v4().to_string();
    storage::write(
        &home.join("host/update.json"),
        &json!({
            "prepareRequestId": uuid::Uuid::new_v4().to_string(),
            "applyRequestId": missing_apply
        }),
    )
    .unwrap();
    prune_expired_operations(home, None).unwrap();
    assert!(
        old_stop_path.exists(),
        "unreadable apply receipt must pause host/operations GC to protect associated stop receipt"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn startup_survives_corrupt_and_missing_associated_stop_receipt_while_serving_healthy_projects()
 {
    tokio::task::LocalSet::new()
        .run_until(async {
            for corrupt_stop_file in [true, false] {
                let root = tempfile::tempdir().unwrap();
                let home = root.path().canonicalize().unwrap().join("home");
                let workspace = root.path().join("workspace");
                std::fs::create_dir(&workspace).unwrap();
                storage::private_dir(&home.join("host/operations")).unwrap();
                storage::private_dir(&home.join("host/projects")).unwrap();
                // 即使 host/operations 中残留名为 .tmp-bad 的目录，Host 启动扫描也不得因 remove_file 失败而退出。
                std::fs::create_dir(home.join("host/operations/.tmp-bad")).unwrap();

                let registration = ProjectRegistration {
                    project_id: "healthy-proj".into(),
                    workspace: workspace.canonicalize().unwrap(),
                    data_dir: home.join("data"),
                    source: ProjectSource::Cli,
                    default_binding: false,
                };
                storage::write(
                    &home.join("host/projects").join(format!(
                        "{}.json",
                        storage::digest(registration.project_id.as_bytes())
                    )),
                    &registration,
                )
                .unwrap();

                let prepare_id = uuid::Uuid::new_v4().to_string();
                let apply_id = uuid::Uuid::new_v4().to_string();
                let stop_id = uuid::Uuid::new_v4().to_string();
                storage::write(
                    &wire::operation_path(&home, &apply_id),
                    &Operation {
                        digest: "d-apply".into(),
                        receipt: json!({
                            "version": VERSION,
                            "requestId": apply_id,
                            "method": "host.update",
                            "hostId": "host-fixture",
                            "generation": "old-gen",
                            "targetVersion": "9.9.9",
                            "action": "apply",
                            "stopRequestId": stop_id,
                            "state": "acceptedPending"
                        }),
                        evidence: json!({"stopDispatch": "started", "target": {}}),
                    },
                )
                .unwrap();
                storage::write(
                    &home.join("host/update.json"),
                    &json!({
                        "prepareRequestId": prepare_id,
                        "applyRequestId": apply_id
                    }),
                )
                .unwrap();
                if corrupt_stop_file {
                    storage::write(
                        &home.join("host/stop.json"),
                        &json!({
                            "version": VERSION,
                            "requestId": stop_id,
                            "method": "host.stop",
                            "state": "acceptedPending",
                            "preparationPending": true
                        }),
                    )
                    .unwrap();
                    std::fs::write(wire::operation_path(&home, &stop_id), b"{corrupt-stop-op")
                        .unwrap();
                }

                let task = tokio::task::spawn_local(run_local(RunOptions {
                    home: home.clone(),
                    bin_dir: std::env::current_exe().unwrap().parent().unwrap().into(),
                }));
                let client = tokio::time::timeout(Duration::from_secs(10), async {
                    loop {
                        if let Ok(client) = Client::connect_at(home.clone()).await {
                            return client;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("Host must start despite corrupt/missing associated stop receipt");

                // 健康项目仍可正常查询。
                assert_eq!(client.list().await.unwrap(), vec![registration]);
                // 更新状态必须明确呈现 admissionUnknown。
                let update_status = client.update_status().await.unwrap();
                assert_eq!(update_status["operation"]["state"], "admissionUnknown");
                // 冲突新停止必须被拒绝。
                let err = client
                    .stop(
                        &uuid::Uuid::new_v4().to_string(),
                        &client.identity().generation,
                        StopStrategy::IfIdle,
                    )
                    .await
                    .unwrap_err();
                assert!(
                    format!("{err:#}").contains("stopInProgress"),
                    "unexpected error for corrupt_stop_file={corrupt_stop_file}: {err:#}"
                );

                task.abort();
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn malformed_subscription_operation_does_not_wedge_reads_for_healthy_sources() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let host = Rc::new(schedules::tests::fixture(root.path()));
            storage::private_dir(&host.home.join("host/subscription-operations")).unwrap();
            // 合法 JSON 且处于 acceptedPending，但缺少 requestId（结构损坏）。
            storage::write(
                &host
                    .home
                    .join("host/subscription-operations/malformed.json"),
                &json!({"receipt": {"state": "acceptedPending"}}),
            )
            .unwrap();

            host.subscriptions.restoring.set(true);
            host.restore_subscriptions().await.unwrap();
            host.subscriptions.restoring.set(false);

            // 结构损坏回执只冻结未知归属的写入，绝不卡死 restoring=true，也不阻断健康来源的只读查询。
            let conn = ConnectionGuard {
                host: host.clone(),
                id: "test-conn".into(),
            };
            let read_result = host
                .subscription_dispatch(
                    "subscription.read",
                    json!({"sourceId": "source-healthy"}),
                    &conn,
                )
                .await;
            assert!(
                read_result.is_ok()
                    || !read_result
                        .as_ref()
                        .unwrap_err()
                        .to_string()
                        .contains("recovery is still in progress")
            );

            let handoff_err = host
                .subscription_dispatch(
                    "subscription.handoff",
                    json!({
                        "requestId": uuid::Uuid::new_v4().to_string(),
                        "expectedGeneration": host.identity.generation,
                        "sourceId": "source-healthy",
                        "migrationId": uuid::Uuid::new_v4().to_string(),
                        "expectedAccountRevision": 0,
                        "expectedTransportRevision": 0,
                        "network": {}
                    }),
                    &conn,
                )
                .await
                .unwrap_err();
            assert!(handoff_err.to_string().contains("operationPending"));

            // 场景 2：状态损坏为 "acceptedPendin"（非合法状态枚举）也必须触发写冻结，不得跳过。
            let root2 = tempfile::tempdir().unwrap();
            let host2 = Rc::new(schedules::tests::fixture(root2.path()));
            storage::private_dir(&host2.home.join("host/subscription-operations")).unwrap();
            let req_id = uuid::Uuid::new_v4().to_string();
            storage::write(
                &host2
                    .home
                    .join("host/subscription-operations")
                    .join(format!("{req_id}.json")),
                &json!({
                    "receipt": {"requestId": req_id, "method": "subscription.handoff", "state": "acceptedPendin"},
                    "context": {"sourceId": "source-typo"}
                }),
            )
            .unwrap();
            host2.subscriptions.restoring.set(true);
            host2.restore_subscriptions().await.unwrap();
            host2.subscriptions.restoring.set(false);
            let conn2 = ConnectionGuard {
                host: host2.clone(),
                id: "test-conn-2".into(),
            };
            let typo_err = host2
                .subscription_dispatch(
                    "subscription.handoff",
                    json!({
                        "requestId": uuid::Uuid::new_v4().to_string(),
                        "expectedGeneration": host2.identity.generation,
                        "sourceId": "source-typo",
                        "migrationId": uuid::Uuid::new_v4().to_string(),
                        "expectedAccountRevision": 0,
                        "expectedTransportRevision": 0,
                        "network": {}
                    }),
                    &conn2,
                )
                .await
                .unwrap_err();
            assert!(typo_err.to_string().contains("operationPending"));
        })
        .await;
}

#[test]
fn cross_directory_gc_protects_vault_operation_referenced_by_pending_subscription_handoff() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    storage::private_dir(&home.join("host/operations")).unwrap();
    storage::private_dir(&home.join("host/vault-operations")).unwrap();
    storage::private_dir(&home.join("host/subscription-operations")).unwrap();

    let protected_vault_id = uuid::Uuid::new_v4().to_string();
    let unprotected_vault_id = uuid::Uuid::new_v4().to_string();
    let protected_path = home
        .join("host/vault-operations")
        .join(format!("{protected_vault_id}.json"));
    let unprotected_path = home
        .join("host/vault-operations")
        .join(format!("{unprotected_vault_id}.json"));

    storage::write(
        &protected_path,
        &json!({"requestId": protected_vault_id, "state": "completed"}),
    )
    .unwrap();
    storage::write(
        &unprotected_path,
        &json!({"requestId": unprotected_vault_id, "state": "completed"}),
    )
    .unwrap();
    backdate_past_retention(&protected_path);
    backdate_past_retention(&unprotected_path);

    let sub_op_id = uuid::Uuid::new_v4().to_string();
    let protected_port_id = uuid::Uuid::new_v4().to_string();
    let protected_port_path = home
        .join("host/vault-operations")
        .join(format!("{protected_port_id}.json"));
    storage::write(
        &protected_port_path,
        &json!({"requestId": protected_port_id, "state": "completed"}),
    )
    .unwrap();
    backdate_past_retention(&protected_port_path);
    storage::write(
        &home
            .join("host/subscription-operations")
            .join(format!("{sub_op_id}.json")),
        &json!({
            "receipt": {"requestId": sub_op_id, "method": "subscription.handoff", "state": "acceptedPending"},
            "context": {
                "transportRequestId": protected_vault_id,
                "portRequestId": protected_port_id
            }
        }),
    )
    .unwrap();

    prune_expired_operations(home, None).unwrap();
    assert!(
        protected_path.exists() && protected_port_path.exists(),
        "vault receipts referenced by pending subscription handoff must never be pruned"
    );
    assert!(
        !unprotected_path.exists(),
        "unreferenced expired settled vault receipt should be pruned"
    );

    // 场景 2：未决 handoff 缺少 portRequestId 时，必须视为引用集不完整并暂停 vault-operations 裁剪。
    let missing_port_vault_id = uuid::Uuid::new_v4().to_string();
    let missing_port_vault_path = home
        .join("host/vault-operations")
        .join(format!("{missing_port_vault_id}.json"));
    storage::write(
        &missing_port_vault_path,
        &json!({"requestId": missing_port_vault_id, "state": "completed"}),
    )
    .unwrap();
    backdate_past_retention(&missing_port_vault_path);
    storage::write(
        &home
            .join("host/subscription-operations")
            .join(format!("{sub_op_id}.json")),
        &json!({
            "receipt": {"requestId": sub_op_id, "method": "subscription.handoff", "state": "acceptedPending"},
            "context": {"transportRequestId": protected_vault_id}
        }),
    )
    .unwrap();
    prune_expired_operations(home, None).unwrap();
    assert!(
        missing_port_vault_path.exists(),
        "pending handoff missing portRequestId must pause vault-operations GC conservatively"
    );

    // 场景 3：subscription-operations 误成普通文件时，GC 必须成功返回且暂停裁剪，不得拖垮 Host 启动。
    let root_bad_dir = tempfile::tempdir().unwrap();
    let home_bad_dir = root_bad_dir.path();
    storage::private_dir(&home_bad_dir.join("host/operations")).unwrap();
    storage::private_dir(&home_bad_dir.join("host/vault-operations")).unwrap();
    std::fs::write(
        home_bad_dir.join("host/subscription-operations"),
        b"not-a-dir",
    )
    .unwrap();
    let preserved_id = uuid::Uuid::new_v4().to_string();
    let preserved_path = home_bad_dir
        .join("host/vault-operations")
        .join(format!("{preserved_id}.json"));
    storage::write(
        &preserved_path,
        &json!({"requestId": preserved_id, "state": "completed"}),
    )
    .unwrap();
    backdate_past_retention(&preserved_path);
    prune_expired_operations(home_bad_dir, None).unwrap();
    assert!(
        preserved_path.exists(),
        "unreadable subscription-operations path must pause vault-operations GC without failing startup"
    );

    // 场景 4：若 subscription-operations 目录存在损坏文件，必须保守跳过 vault-operations 裁剪。
    let another_old_id = uuid::Uuid::new_v4().to_string();
    let another_old_path = home
        .join("host/vault-operations")
        .join(format!("{another_old_id}.json"));
    storage::write(
        &another_old_path,
        &json!({"requestId": another_old_id, "state": "completed"}),
    )
    .unwrap();
    backdate_past_retention(&another_old_path);
    std::fs::write(
        home.join("host/subscription-operations/corrupt.json"),
        b"{broken",
    )
    .unwrap();
    prune_expired_operations(home, None).unwrap();
    assert!(
        another_old_path.exists(),
        "corrupt subscription operation must pause vault-operations GC conservatively"
    );
}

#[test]
fn library_store_change_quarantines_corrupt_library_and_saves_repaired_setting() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let core_home = host.home.join("workbench/native");
    storage::private_dir(&core_home).unwrap();
    let library_path = core_home.join("library.json");
    std::fs::write(&library_path, b"{corrupt-library-json").unwrap();

    let updated = library_store::change(&host, "host", |doc| {
        doc["settings"] = json!({"httpProxyCaCertPath": ""});
        Ok(())
    })
    .unwrap();
    assert_eq!(updated["settings"]["httpProxyCaCertPath"], "");
    let backups: Vec<_> = std::fs::read_dir(&core_home)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("library.json.corrupt.")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(
        std::fs::read(backups[0].path()).unwrap(),
        b"{corrupt-library-json"
    );
    let saved: Value = storage::read(&library_path).unwrap();
    assert_eq!(saved["settings"]["httpProxyCaCertPath"], "");
}

#[tokio::test(flavor = "current_thread")]
async fn diagnostics_collect_requires_local_manage_and_health_summary_is_scope_isolated() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let host = Rc::new(schedules::tests::fixture(root.path()));
            let ws_a = root.path().join("ws-a");
            let ws_b = root.path().join("ws-b");
            std::fs::create_dir(&ws_a).unwrap();
            std::fs::create_dir(&ws_b).unwrap();

            // 制造一个宿主级 panic 与一个仅属于 proj-b 的损坏 journal。
            let _ = crate::diagnostics::write_panic_record(
                &host.home,
                "host",
                Some(("/var/tmp/secret-machine/core/host/src/server.rs", 123, 4)),
                "   0: areal_host::server::run\n             at /var/tmp/secret-machine/core/host/src/server.rs:123:4\n",
            );
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            std::fs::write(
                host.home.join("host/projects/private-client-alpha.json"),
                b"{broken-project-body}",
            )
            .unwrap();

            let reg_a = ProjectRegistration {
                project_id: "proj-a".into(),
                workspace: ws_a.canonicalize().unwrap(),
                data_dir: host.home.join("data-a"),
                source: ProjectSource::Cli,
                default_binding: false,
            };
            let reg_b = ProjectRegistration {
                project_id: "proj-b".into(),
                workspace: ws_b.canonicalize().unwrap(),
                data_dir: host.home.join("data-b"),
                source: ProjectSource::Cli,
                default_binding: false,
            };
            host.slots
                .borrow_mut()
                .insert("proj-a".into(), Slot::imported(reg_a));
            let mut slot_b = Slot::imported(reg_b);
            slot_b.uncertain_start = true;
            host.slots.borrow_mut().insert("proj-b".into(), slot_b);

            // 1. 本地管理会话（local && gui_write && manage）允许 diagnostics.collect 与完整 local healthSummary。
            let mut local_session =
                gateway_owner::LocalSession::new(host.clone(), "conn-local".into()).unwrap();
            let collected = local_session
                .request(&json!({"id": "c1", "method": "diagnostics.collect", "params": {}}))
                .await
                .unwrap();
            assert_eq!(collected["mode"], "online");
            assert_eq!(collected["panics"].as_array().unwrap().len(), 1);
            assert_eq!(collected["quarantines"]["projectRegistrations"], 1);
            let collected_json = serde_json::to_string(&collected).unwrap();
            assert!(!collected_json.contains("private-client-alpha"));
            assert!(!collected_json.contains("secret-machine"));

            let local_health = local_session
                .request(&json!({"id": "h1", "method": "diagnostics.healthSummary", "params": {}}))
                .await
                .unwrap();
            assert_eq!(local_health["scope"], "local");
            assert_eq!(local_health["degraded"], true);
            assert_eq!(local_health["shouldPromptRecall"], true);
            assert_eq!(local_health["recentPanicCount"], 1);
            assert!(local_health["quarantinedCount"].as_u64().unwrap_or(0) >= 1);

            // 2. 未授权浏览器设备对 diagnostics.collect 与 diagnostics.healthSummary 均被拒绝（FORBIDDEN）。
            let mut browser_session = gateway_owner::LocalSession::browser_with_key(
                host.clone(),
                "conn-browser".into(),
                "browser-unapproved".into(),
                [0u8; 32],
            )
            .unwrap();
            let err = browser_session
                .request(&json!({"id": "c2", "method": "diagnostics.collect", "params": {}}))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("FORBIDDEN"));
            let err_health = browser_session
                .request(&json!({"id": "h2", "method": "diagnostics.healthSummary", "params": {}}))
                .await
                .unwrap_err();
            assert!(err_health.to_string().contains("FORBIDDEN"));
        })
        .await;
}

#[test]
fn startup_isolates_fifo_project_registration_without_blocking_healthy_project() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    storage::private_dir(&home.join("host/projects")).unwrap();

    // 在 host/projects 中同时放置一个健康项目与一个无写端的 FIFO .json 文件；
    // Host 启动扫描绝不能在 open(FIFO) 阶段阻塞，健康项目必须正常上线并可查询。
    let registration = ProjectRegistration {
        project_id: "healthy-proj".into(),
        workspace: workspace.canonicalize().unwrap(),
        data_dir: home.join("data"),
        source: ProjectSource::Cli,
        default_binding: false,
    };
    storage::write(
        &home.join("host/projects").join(format!(
            "{}.json",
            storage::digest(registration.project_id.as_bytes())
        )),
        &registration,
    )
    .unwrap();
    let fifo_path = home.join("host/projects/aaa-blocking-fifo.json");
    let c_fifo = std::ffi::CString::new(fifo_path.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);

    // 将被测 current_thread 执行器放到独立 OS 线程，主测试线程用独立通道限时等待，
    // 防止同步 open(FIFO) 回归阻塞时连超时定时器也无法被轮询。
    let (tx, rx) = std::sync::mpsc::channel();
    let home_worker = home.clone();
    let handle = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let listed = rt.block_on(tokio::task::LocalSet::new().run_until(async move {
            let task = tokio::task::spawn_local(run_local(RunOptions {
                home: home_worker.clone(),
                bin_dir: std::env::current_exe().unwrap().parent().unwrap().into(),
            }));
            let client = loop {
                if let Ok(client) = Client::connect_at(home_worker.clone()).await {
                    break client;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            let list = client.list().await.unwrap();
            task.abort();
            list
        }));
        let _ = tx.send(listed);
    });

    let listed = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("Host startup blocked beyond 5s on FIFO project registration");
    handle.join().unwrap();
    assert_eq!(listed, vec![registration]);
}

#[test]
fn concurrent_local_dispatch_covers_desktop_calls_without_stateful_subscriptions() {
    for method in ["host.status", "tasks.read", "worktree.read"] {
        assert!(
            is_concurrent_local_method(method),
            "{method} should dispatch concurrently on control.sock"
        );
    }
    for method in [
        "hello",
        "host.subscribe",
        "remote.gateway.subscribe",
        "host.shellSettings.read",
        "terminals.settle",
        "lifecycle.read",
        "host.stop",
        "gui.attach",
    ] {
        assert!(
            !is_concurrent_local_method(method),
            "{method} must stay inline on the connection loop"
        );
    }
}

#[tokio::test]
async fn project_status_preserves_ready_on_transient_unavailable_while_core_session_is_live() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir_in("/tmp").unwrap();
            let base = root.path().canonicalize().unwrap();
            let home = base.join("home");
            storage::private_dir(&home.join("host")).unwrap();
            let registration = ProjectRegistration {
                project_id: "project".into(),
                workspace: base.join("workspace"),
                data_dir: base.join("data"),
                source: ProjectSource::Cli,
                default_binding: false,
            };
            storage::private_dir(&registration.workspace).unwrap();
            storage::private_dir(&registration.data_dir).unwrap();
            let owner_lock =
                storage::open_private(&registration.data_dir.join("service.lock"), true).unwrap();
            fs2::FileExt::try_lock_exclusive(&owner_lock).unwrap();

            let (changes, _) = watch::channel(0);
            let mut slots = BTreeMap::new();
            slots.insert("project".into(), Slot::imported(registration.clone()));
            let host = Rc::new(Host {
                home: home.clone(),
                bin: root.path().into(),
                identity: HostIdentity {
                    version: 1,
                    host_id: uuid::Uuid::new_v4().to_string(),
                    generation: uuid::Uuid::new_v4().to_string(),
                    socket_path: home.join("control.sock"),
                    auth_file: home.join("auth.json"),
                    pid: std::process::id(),
                    executable_version: "fixture".into(),
                    executable_digest: None,
                },
                token: "fixture".into(),
                slots: RefCell::new(slots),
                stop: RefCell::new(None),
                recovery: Default::default(),
                host_stop_gate: Mutex::new(()),
                stop_admission: Default::default(),
                clients: Default::default(),
                changes,
                exit: Notify::new(),
                registry: crate::workbench_owner::WorkbenchOwner::new(&home)
                    .unwrap()
                    .into(),
                gateway: gateway_owner::Gateway::default(),
                subscriptions: subscriptions::Subscriptions::default(),
                power: power::Power::default(),
                read_models: Default::default(),
                loopback: loopback::Loopback::default(),
                journal: crate::journal::Journal::new(&home).unwrap(),
                remote: crate::remote_state::RemoteState::new(&home),
                schedules: schedules::Schedules::load(&home).unwrap(),
                bots: bots::Bots::load(&home).unwrap(),
            });

            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let service_id = Host::service_id(&registration);
            let directory = storage::registry(&home, &service_id).unwrap();
            storage::private_dir(&directory).unwrap();
            let auth_file = registration.data_dir.join("auth.json");
            storage::write(
                &auth_file,
                &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]}),
            )
            .unwrap();
            let service = Service {
                owner: Some(host.owner()),
                identity: areal_protocol::service::Identity {
                    protocol_version: areal_protocol::service::VERSION,
                    service_id: service_id.clone(),
                    generation: uuid::Uuid::new_v4().to_string(),
                    workspace: registration.workspace.clone(),
                    data_dir: registration.data_dir.clone(),
                    config_fingerprint: "fixture".into(),
                },
                endpoint: format!("ws://{}/", listener.local_addr().unwrap()),
                web_url: String::new(),
                auth_file,
                log_file: directory.join("host.log"),
                host_pid: std::process::id(),
                core_pid: std::process::id(),
                state: State::Ready,
            };
            storage::write(&directory.join("service.json"), &service).unwrap();
            {
                let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "ready".into();
                slot.service = Some(service.clone());
                slot.writer = Some(writer);
                slot.lifetime = Some(Rc::new(lifetime));
            }
            let ws_peer = tokio::task::spawn_local(async move {
                use futures_util::{SinkExt, StreamExt};
                use tokio_tungstenite::tungstenite::Message;
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    if request.get("id").is_none() {
                        continue;
                    }
                    assert_eq!(request["method"], "initialize");
                    socket
                        .send(Message::Text(
                            json!({"id":request["id"],"result":{"capabilities":{}}})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
            });
            let close = host
                .schedules
                .connections
                .connect_test_core(host.clone(), "project", service)
                .await
                .unwrap();

            // control.sock 未就绪/瞬态 EOF 使 areal_local_service::status 返回 State::Unavailable，
            // 但持有同代存活实时连接时不得把 slot 降为 unavailable 断开连接。
            let live_status = host.project_status("project").await;
            assert_eq!(live_status.state, "ready");
            assert!(live_status.service.is_some());
            assert_eq!(host.slots.borrow()["project"].probe_failures, 1);

            // 一旦原实时连接关闭，再次观察到 State::Unavailable 必须立即收敛为 unavailable。
            close();
            let closed_status = host.project_status("project").await;
            assert_eq!(closed_status.state, "unavailable");
            assert!(closed_status.service.is_none());
            ws_peer.abort();
        })
        .await;
}

#[tokio::test]
async fn desktop_owned_host_ignores_prior_generation_unsettled_stop_pointer() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().canonicalize().unwrap().join("home");
            storage::private_dir(&home).unwrap();
            storage::private_dir(&home.join("host/operations")).unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            let stale_stop = json!({
                "version": VERSION,
                "requestId": request,
                "hostId": uuid::Uuid::new_v4().to_string(),
                "generation": uuid::Uuid::new_v4().to_string(),
                "strategy": "cancel",
                "state": "settlementIncomplete",
                "projects": []
            });
            storage::write(&home.join("host/stop.json"), &stale_stop).unwrap();
            storage::write(
                &wire::operation_path(&home, &request),
                &Operation {
                    digest: "fixture".into(),
                    receipt: stale_stop.clone(),
                    evidence: Value::Null,
                },
            )
            .unwrap();

            let (read_end, _write_end) = std::os::unix::net::UnixStream::pair().unwrap();
            let raw_fd = std::os::fd::IntoRawFd::into_raw_fd(read_end);
            assert_eq!(unsafe { libc::fcntl(raw_fd, libc::F_SETFD, 0) }, 0);
            let lifetime =
                unsafe { areal_local_service::gui_owner::OwnerLifetime::from_inherited_fd(raw_fd) }
                    .unwrap();
            let owner = DesktopOwner {
                app_run_id: uuid::Uuid::new_v4(),
                generation: uuid::Uuid::new_v4(),
                lifetime,
                ready: Cell::new(false),
                shutdown: Notify::new(),
            };
            let bin = std::env::current_exe()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf();
            let workspace = root.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            let registration = ProjectRegistration {
                project_id: "new-project".into(),
                workspace: workspace.canonicalize().unwrap(),
                data_dir: home.join("new-data"),
                source: ProjectSource::Cli,
                default_binding: false,
            };

            let home_for_run = home.clone();
            let task = tokio::task::spawn_local(async move {
                let mut run = Box::pin(run_local_mode_inner(
                    RunOptions {
                        home: home_for_run,
                        bin_dir: bin,
                    },
                    false,
                    false,
                    Some(&owner),
                ));
                tokio::select! {
                    biased;
                    _ = owner.lifetime.closed() => {
                        if owner.ready.get() {
                            owner.shutdown.notify_one();
                            run.await
                        } else {
                            Ok(HostExit::Stopped)
                        }
                    }
                    result = &mut run => result,
                }
            });
            let client = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await {
                        return client;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();

            // 桌面强绑定新代 Host 必须正常开放准入，不被上一代的 settlementIncomplete 锁死。
            let status = client.status().await.unwrap();
            assert!(!status.stop_intent);
            client
                .register(&uuid::Uuid::new_v4().to_string(), registration)
                .await
                .unwrap();
            // 历史停止回执仍在 host/operations/ 中保留可读。
            let observed = client.operation(&request).await.unwrap().unwrap();
            assert_eq!(observed["requestId"], request);

            task.abort();
            let _ = task.await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_owned_host_clears_stale_discovery_and_exits_past_prior_generation_stop_targets() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().canonicalize().unwrap().join("home");
            for sub in ["host/operations", "host/projects"] {
                storage::private_dir(&home.join(sub)).unwrap();
            }
            let host_id = uuid::Uuid::new_v4().to_string();
            storage::write(&home.join("host/identity.json"), &host_id).unwrap();
            // 模拟上代 Host 被 SIGKILL 遗留的认证绑定（不同 pid 与 generation）。
            let stale_generation = uuid::Uuid::new_v4().to_string();
            let stale = HostIdentity {
                version: VERSION,
                host_id: host_id.clone(),
                generation: stale_generation.clone(),
                socket_path: storage::control_socket(&home.join("host")).unwrap(),
                auth_file: home.join("host/auth.json"),
                pid: 1,
                executable_version: "0.1.0".into(),
                executable_digest: None,
            };
            let lock = storage::open_private(&home.join("host.lock"), true).unwrap();
            storage::write(&stale.auth_file, &"previous").unwrap();
            storage::write(
                &home.join("host/auth-binding.json"),
                &crate::auth_binding::Binding::new(&stale, &lock, "previous").unwrap(),
            )
            .unwrap();
            drop(lock);

            let workspace = root.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            let registration = ProjectRegistration {
                project_id: "project-1".into(),
                workspace: workspace.canonicalize().unwrap(),
                data_dir: home.join("project-1-data"),
                source: ProjectSource::Cli,
                default_binding: false,
            };
            storage::private_dir(&registration.data_dir).unwrap();
            storage::write(
                &home.join("host/projects").join(format!(
                    "{}.json",
                    storage::digest(registration.project_id.as_bytes())
                )),
                &registration,
            )
            .unwrap();

            let instance = Host::service_id(&registration);
            let service_dir = storage::registry(&home, &instance).unwrap();
            storage::private_dir(&service_dir).unwrap();
            let service_generation = uuid::Uuid::new_v4().to_string();
            let stopped_service: Service = serde_json::from_value(json!({
                "protocolVersion": 1,
                "serviceId": instance,
                "generation": service_generation,
                "workspace": registration.workspace,
                "dataDir": registration.data_dir,
                "configFingerprint": "fixture",
                "owner": { "kind": "host", "hostId": host_id, "generation": stale_generation },
                "endpoint": "ws://127.0.0.1:1/",
                "webUrl": "",
                "authFile": service_dir.join("auth.json"),
                "logFile": service_dir.join("host.log"),
                "hostPid": 1,
                "corePid": 1,
                "state": "stopped"
            }))
            .unwrap();
            storage::write(&service_dir.join("service.json"), &stopped_service).unwrap();

            let prior_stop_request = uuid::Uuid::new_v4().to_string();
            let prior_stop = json!({
                "version": VERSION,
                "requestId": prior_stop_request,
                "hostId": host_id,
                "generation": stale_generation,
                "strategy": "cancel",
                "state": "settlementIncomplete",
                "projects": [{
                    "projectId": "project-1",
                    "serviceId": instance,
                    "serviceGeneration": service_generation,
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "dispatch": "started",
                    "receipt": {
                        "version": VERSION,
                        "state": "settlementIncomplete"
                    }
                }]
            });
            storage::write(
                &wire::operation_path(&home, &prior_stop_request),
                &Operation {
                    digest: "fixture".into(),
                    receipt: prior_stop,
                    evidence: Value::Null,
                },
            )
            .unwrap();

            let (read_end, write_end) = std::os::unix::net::UnixStream::pair().unwrap();
            let raw_fd = std::os::fd::IntoRawFd::into_raw_fd(read_end);
            assert_eq!(unsafe { libc::fcntl(raw_fd, libc::F_SETFD, 0) }, 0);
            let lifetime =
                unsafe { areal_local_service::gui_owner::OwnerLifetime::from_inherited_fd(raw_fd) }
                    .unwrap();
            let expected_generation = uuid::Uuid::new_v4();
            let owner = DesktopOwner {
                app_run_id: uuid::Uuid::new_v4(),
                generation: expected_generation,
                lifetime,
                ready: Cell::new(false),
                shutdown: Notify::new(),
            };
            let bin = std::env::current_exe()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf();
            let home_for_run = home.clone();
            let task = tokio::task::spawn_local(async move {
                let mut run = Box::pin(run_local_mode_inner(
                    RunOptions {
                        home: home_for_run,
                        bin_dir: bin,
                    },
                    false,
                    false,
                    Some(&owner),
                ));
                tokio::select! {
                    biased;
                    _ = owner.lifetime.closed() => {
                        if owner.ready.get() {
                            owner.shutdown.notify_one();
                            run.await
                        } else {
                            Ok(HostExit::Stopped)
                        }
                    }
                    result = &mut run => result,
                }
            });
            let client = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    match Client::connect_at(home.clone()).await {
                        Ok(client) => return client,
                        Err(err) => {
                            let text = format!("{err:#}");
                            assert!(
                                !text.contains("identity changed"),
                                "stale auth-binding.json must be cleared before binding socket: {text}"
                            );
                        }
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                client.status().await.unwrap().generation,
                expected_generation.to_string()
            );

            // 关闭桌面 owner 写端后，stop_after_owner_exit 必须能越过已停止的上代目标干净退出，且不篡改历史回执。
            drop(client);
            drop(write_end);
            let exit = tokio::time::timeout(Duration::from_secs(10), task)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(matches!(exit, HostExit::Stopped));
            let historical = crate::operation_offline(&home, &prior_stop_request)
                .unwrap()
                .unwrap();
            assert_eq!(historical["state"], "settlementIncomplete");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn find_pending_blocker_preserves_same_generation_host_stop_block() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let registration = host.slots.borrow()["project"].registration.clone();
    storage::private_dir(&registration.data_dir).unwrap();
    let instance = Host::service_id(&registration);
    let directory = storage::registry(&host.home, &instance).unwrap();
    storage::private_dir(&directory).unwrap();
    let service_generation = uuid::Uuid::new_v4().to_string();
    let service: Service = serde_json::from_value(json!({
        "protocolVersion": 1, "serviceId": instance, "generation": service_generation,
        "workspace": registration.workspace, "dataDir": registration.data_dir,
        "configFingerprint": "fixture", "owner": host.owner(),
        "endpoint": "ws://127.0.0.1:1/", "webUrl": "",
        "authFile": directory.join("auth.json"), "logFile": directory.join("host.log"),
        "hostPid": 1, "corePid": 1, "state": "stopped"
    }))
    .unwrap();
    storage::write(&directory.join("service.json"), &service).unwrap();

    // 同代 Host 停止未结算目标：禁止新停止（activating=false），但允许已停止服务启动后继（activating=true）。
    let same_gen_req = uuid::Uuid::new_v4().to_string();
    storage::write(
        &wire::operation_path(&host.home, &same_gen_req),
        &Operation {
            digest: "fixture-same-gen".into(),
            receipt: json!({
                "version": VERSION,
                "requestId": same_gen_req,
                "hostId": host.identity.host_id,
                "generation": host.identity.generation,
                "strategy": "cancel",
                "state": "settlementIncomplete",
                "projects": [{
                    "projectId": "project",
                    "serviceId": instance,
                    "serviceGeneration": service_generation,
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "dispatch": "started",
                    "receipt": { "version": VERSION, "state": "settlementIncomplete" }
                }]
            }),
            evidence: Value::Null,
        },
    )
    .unwrap();
    let err = host
        .check_pending(
            "project",
            "next-stop",
            PendingIntent::Stop(StopStrategy::IfIdle),
        )
        .await
        .unwrap_err();
    assert!(format!("{err:#}").contains(&same_gen_req));
    host.check_pending("project", "next-activate", PendingIntent::Activate)
        .await
        .expect("stopped target from earlier host stop must allow successor activation");
}

#[path = "activation_recovery_tests.rs"]
pub(super) mod activation_recovery;

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_detaches_dead_generation_stop_before_activation() {
    for case in [OldStop::Unknown, OldStop::SnapshotOnly] {
        tokio::task::LocalSet::new()
            .run_until(check_fresh_host_stop(case))
            .await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_preserves_orphan_stop() {
    tokio::task::LocalSet::new()
        .run_until(check_fresh_host_stop(OldStop::Orphan))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_settles_undispatched_target() {
    tokio::task::LocalSet::new()
        .run_until(check_fresh_host_stop(OldStop::NotStarted))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_imports_blocked_target() {
    tokio::task::LocalSet::new()
        .run_until(check_fresh_host_stop(OldStop::Blocked))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_preserves_strategy_mismatch() {
    tokio::task::LocalSet::new()
        .run_until(check_fresh_host_stop(OldStop::WrongStrategy))
        .await;
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum OldStop {
    Unknown,
    SnapshotOnly,
    Orphan,
    NotStarted,
    Blocked,
    WrongStrategy,
}

async fn check_fresh_host_stop(case: OldStop) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap().join("home");
    storage::private_dir(&home.join("host/operations")).unwrap();
    let host_id = uuid::Uuid::new_v4().to_string();
    storage::write(&home.join("host/identity.json"), &host_id).unwrap();
    let request = uuid::Uuid::new_v4().to_string();
    let workspace = root.path().canonicalize().unwrap().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    storage::private_dir(&home.join("data")).unwrap();
    let registration = ProjectRegistration {
        project_id: "project".into(),
        workspace,
        data_dir: home.join("data"),
        source: ProjectSource::Cli,
        default_binding: false,
    };
    let instance = Host::service_id(&registration);
    let service_dir = storage::registry(&home, &instance).unwrap();
    storage::private_dir(&service_dir).unwrap();
    let generation = uuid::Uuid::new_v4().to_string();
    let service_generation = uuid::Uuid::new_v4().to_string();
    let mut service: Service = serde_json::from_value(json!({
            "protocolVersion":1,"serviceId":instance,"generation":service_generation,
            "workspace":registration.workspace,"dataDir":registration.data_dir,
            "configFingerprint":"fixture","owner":{"kind":"host","hostId":host_id,"generation":generation},
            "endpoint":"ws://127.0.0.1:1/","webUrl":"","authFile":service_dir.join("auth.json"),
            "logFile":service_dir.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"
        })).unwrap();
    let child = uuid::Uuid::new_v4().to_string();
    let ownerless = matches!(
        case,
        OldStop::NotStarted | OldStop::Blocked | OldStop::WrongStrategy
    );
    if ownerless {
        service.owner = None;
        service.state = State::Ready;
    }
    storage::write(&service_dir.join("service.json"), &service).unwrap();
    if matches!(case, OldStop::Blocked | OldStop::WrongStrategy) {
        storage::write_stop_receipt(
            &service_dir,
            &storage::StopReceipt {
                operation: StopOperation {
                    version: VERSION,
                    request_id: child.clone(),
                    service_id: instance.clone(),
                    generation: service_generation.clone(),
                    cancel: case == OldStop::WrongStrategy,
                    state: StopOperationState::Blocked,
                    message: None,
                    lifecycle: None,
                },
                service: service.clone(),
                cleanup_confirmed: false,
            },
        )
        .unwrap();
    }
    let snapshot = json!({"version":1,"requestId":request,"hostId":host_id,
            "generation":generation,"strategy":"ifIdle",
            "state":"admissionUnknown","localRelay":{"state":"acceptedPending"},
            "projects":[{"projectId":"project","serviceId":instance,
                "serviceGeneration":service_generation,"requestId":child,
                "dispatch":if case == OldStop::NotStarted {"notStarted"} else {"started"},
                "receipt":if ownerless {Value::Null} else {json!({"state":"admissionUnknown"})}}]});
    storage::write(&home.join("host/stop.json"), &snapshot).unwrap();
    let mut receipt = snapshot.clone();
    if case == OldStop::SnapshotOnly {
        receipt["method"] = json!("host.stop");
        receipt.as_object_mut().unwrap().remove("projects");
    }
    let pointer = std::fs::read(home.join("host/stop.json")).unwrap();
    if case != OldStop::Orphan {
        storage::write(
            &wire::operation_path(&home, &request),
            &Operation {
                digest: "fixture".into(),
                receipt,
                evidence: Value::Null,
            },
        )
        .unwrap();
    }
    if case == OldStop::Orphan {
        let projects = home.join("host/projects");
        storage::private_dir(&projects).unwrap();
        storage::write(
            &projects.join(format!("{}.json", storage::digest(b"project"))),
            &registration,
        )
        .unwrap();
    }
    let bin = std::env::current_exe()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let task = tokio::task::spawn_local(run_local(RunOptions {
        home: home.clone(),
        bin_dir: bin,
    }));
    let client = loop {
        if let Ok(client) = Client::connect_at(home.clone()).await {
            break client;
        }
        assert!(!task.is_finished());
        tokio::task::yield_now().await;
    };
    let status = client.status().await.unwrap();
    if case == OldStop::Orphan {
        assert!(status.stop_intent);
        assert_eq!(status.state, "stopping");
        let next = uuid::Uuid::new_v4().to_string();
        for error in [
            client
                .ensure(
                    &uuid::Uuid::new_v4().to_string(),
                    "project",
                    None,
                    BTreeMap::new(),
                )
                .await
                .unwrap_err(),
            client
                .register(&uuid::Uuid::new_v4().to_string(), registration)
                .await
                .unwrap_err(),
            client
                .stop(&next, &status.generation, StopStrategy::Cancel)
                .await
                .unwrap_err(),
        ] {
            assert!(format!("{error:#}").contains("stopInProgress"));
        }
        assert_eq!(std::fs::read(home.join("host/stop.json")).unwrap(), pointer);
        assert!(!wire::operation_path(&home, &next).exists());
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        return;
    }
    assert_eq!(status.state, "running");
    assert!(!status.stop_intent);
    assert_ne!(status.generation, snapshot["generation"]);
    assert!(!home.join("host/stop.json").exists());
    // 查询 host.operation 本身会结算回执，必须先直接检查启动时的持久结果。
    let record: Operation = storage::read(&wire::operation_path(&home, &request)).unwrap();
    let target = &record.receipt["projects"][0];
    let settled = matches!(case, OldStop::NotStarted | OldStop::Blocked);
    assert_eq!(
        target["receipt"]["state"],
        if settled {
            "blocked"
        } else {
            "admissionUnknown"
        }
    );
    let historical = client.operation(&request).await.unwrap().unwrap();
    assert_eq!(historical["state"], record.receipt["state"]);
    assert_eq!(
        historical["projects"][0]["receipt"]["state"],
        target["receipt"]["state"]
    );
    assert!(!home.join("host/stop.json").exists());
    assert_eq!(record.receipt["state"], target["receipt"]["state"]);
    assert_eq!(
        record.receipt["localRelay"]["state"],
        "settlementIncomplete"
    );
    client
        .register(&uuid::Uuid::new_v4().to_string(), registration)
        .await
        .unwrap();
    if case == OldStop::WrongStrategy {
        let failure = client
            .ensure(
                &uuid::Uuid::new_v4().to_string(),
                "project",
                None,
                BTreeMap::new(),
            )
            .await
            .unwrap_err();
        assert!(format!("{failure:#}").contains("admissionUnknown"));
    }
    let result = client
        .with_stop_blockers()
        .stop(
            &uuid::Uuid::new_v4().to_string(),
            &status.generation,
            StopStrategy::Cancel,
        )
        .await
        .unwrap();
    if case == OldStop::WrongStrategy {
        assert_eq!(result["state"], "blocked");
        assert_eq!(result["blocker"]["blockerRequestId"], request);
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        return;
    }
    assert_eq!(result["state"], "completed");
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn bot_command_alone_blocks_idle_host_stop() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let command = host.bots.hold_command();
    let receipt = host
        .stop_host(Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            strategy: StopStrategy::IfIdle,
            suppress_scheduling: true,
            project_id: None,
            service_generation: None,
        })
        .await
        .unwrap();
    assert_eq!(receipt["state"], "blocked");
    assert_eq!(receipt["hostBlocked"], true);
    assert_eq!(receipt["projects"], json!([]));
    assert!(
        receipt["message"]
            .as_str()
            .unwrap()
            .contains("bot commands")
    );
    host.admission().unwrap();
    drop(command);
    assert_eq!(host.bots.in_flight_commands(), 0);
}

tokio::task_local! {pub(super) static SETUP_VAULT: std::path::PathBuf;}

// Node 持有临时目录，重启后仍需读取原凭据和停机回执。只在测试进程中替换本案的后端。
#[tokio::test(flavor = "current_thread")]
#[ignore = "started by the isolated remote Node fixture"]
async fn isolated_remote_host() -> Result<()> {
    let home = std::env::temp_dir().canonicalize()?.join("registry");
    ensure!(home == PathBuf::from(std::env::var("AREAL_HARNESS_HOME")?));
    ensure!(home.canonicalize()? == home);
    let binary = PathBuf::from(std::env::var_os("AREAL_CORE_BIN").context("missing Core binary")?);
    let options = RunOptions {
        home: home.clone(),
        bin_dir: binary.parent().context("Core binary directory")?.into(),
    };
    ensure!(matches!(
        SETUP_VAULT.scope(home, run(options)).await?,
        HostExit::Stopped
    ));
    Ok(())
}

// 仅测试二进制可在新建私有目录中替换后端，生产 Host 不认测试变量。
#[tokio::test(flavor = "current_thread")]
async fn isolated_provider_setup_host() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap().join("home");
    let options = RunOptions {
        home: home.clone(),
        bin_dir: std::env::var_os("AREAL_SETUP_TEST_BIN_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| root.path().into()),
    };
    let server = SETUP_VAULT.scope(home.clone(), run(options));
    let client = async {
        let connection = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let generation = &connection.identity().generation;
        if std::env::var_os("AREAL_SETUP_TEST_BIN_DIR").is_some() {
            println!("SETUP_HOME={}", home.display());
            std::future::pending::<()>().await;
        }
        // 严格 v1 对端不提供新能力时，无额外字段也无隐式写权限。
        let mut old = BufReader::new(
            UnixStream::connect(&connection.identity().socket_path)
                .await
                .unwrap(),
        );
        let auth: String = storage::read(&connection.identity().auth_file).unwrap();
        wire::write(old.get_mut(), &json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"authToken":auth}})).await.unwrap();
        let hello = wire::read(&mut old).await.unwrap().unwrap();
        let result: areal_protocol::host::LocalHelloResult =
            serde_json::from_value(hello["result"].clone()).unwrap();
        assert!(
            !result
                .capabilities
                .iter()
                .any(|item| item == "providerSetupV1")
        );
        wire::write(
            old.get_mut(),
            &json!({"version":1,"id":"old","method":"setup.commit","params":{}}),
        )
        .await
        .unwrap();
        assert_eq!(
            wire::read(&mut old).await.unwrap().unwrap()["error"]["code"],
            "forbidden"
        );
        drop(old);
        let (mut socket, hello) = connection.handshake().await.unwrap();
        assert!(
            hello["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("providerSetupV1"))
        );
        let id = uuid::Uuid::new_v4().to_string();
        let inputs = areal_config::ConfigInputs {
            cwd: home.clone(),
            homedir: Some(root.path().into()),
            env: [("AREAL_HARNESS_HOME".into(), home.as_os_str().into())].into(),
            ..Default::default()
        };
        let revision = areal_config::models::read(&inputs, &[]).unwrap().revision;
        let params = json!({"expectedGeneration":generation,"expectedConfigRevision":revision,"expectedSlotRevision":0,"providerId":"fixture","endpoint":"https://example.org/v1/chat/completions","modelId":"sample","requestId":id,"apiKey":"synthetic"});
        let mut malformed = params.clone();
        malformed["requestId"] = json!("bad");
        for (method, request) in [
            ("setup.commit", malformed.clone()),
            ("setup.receipt", json!({"requestId":"bad"})),
        ] {
            let error = connection.call::<Value>(method, request).await.unwrap_err();
            assert!(error.to_string().contains("invalidRequest"), "{error:#}");
        }
        let error = connection
            .commit_setup(serde_json::from_value(malformed).unwrap())
            .await
            .unwrap_err();
        assert_eq!(
            error.downcast_ref::<wire::Error>().unwrap().code,
            "invalidRequest"
        );
        let mut stale = params.clone();
        stale["expectedGeneration"] = json!("retired");
        assert!(
            connection
                .call::<Value>("setup.commit", stale)
                .await
                .unwrap_err()
                .to_string()
                .contains("generationMismatch")
        );
        wire::write(
            socket.get_mut(),
            &json!({"version":1,"method":"setup.commit","id":"lost","params":params}),
        )
        .await
        .unwrap();
        drop(socket);
        let receipt = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let receipt = connection.setup_receipt(&id).await.unwrap();
                if receipt["state"] != "unknown" {
                    break receipt;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(receipt["state"], "completed");
        assert_eq!(receipt["slotRevision"], 1);
        assert_eq!(
            receipt["configRevision"],
            areal_config::models::read(&inputs, &[]).unwrap().revision
        );
        assert!(
            connection
                .call::<Value>("setup.commit", params.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("requestConflict")
        );
        // 两条独立认证连接争用同一个版本。只有胜者能发布新引用，旧回执不变。
        let next = || {
            let mut request = params.clone();
            request["requestId"] = json!(uuid::Uuid::new_v4().to_string());
            request["expectedConfigRevision"] = receipt["configRevision"].clone();
            request["expectedSlotRevision"] = receipt["slotRevision"].clone();
            serde_json::from_value(request).unwrap()
        };
        let (a, b) = tokio::join!(
            connection.commit_setup(next()),
            connection.commit_setup(next())
        );
        let (winner, loser) = match (a, b) {
            (Ok(winner), Err(loser)) | (Err(loser), Ok(winner)) => (winner, loser),
            _ => panic!("expected exactly one successful commit"),
        };
        assert!(loser.to_string().contains("revisionConflict"));
        assert_eq!(winner["state"], "completed");
        assert_eq!(winner["slotRevision"], 2);
        assert_eq!(
            storage::json_records(&home.join("host/vault"), false)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(connection.setup_receipt(&id).await.unwrap(), receipt);
        assert_eq!(
            areal_config::models::read(&inputs, &[]).unwrap().revision,
            winner["configRevision"]
        );
        let stop = connection
            .stop(
                &uuid::Uuid::new_v4().to_string(),
                generation,
                StopStrategy::Cancel,
            )
            .await
            .unwrap();
        assert_eq!(stop["state"], "completed");
    };
    if std::env::var_os("AREAL_SETUP_TEST_BIN_DIR").is_some() {
        tokio::select! {
            result=server=>{ result.unwrap(); }
            ()=client=>panic!("external Host fixture stopped early"),
        }
    } else {
        let (result, ()) = tokio::join!(server, client);
        result.unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_launch_reports_changed_target() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(dir.path());
    Rc::get_mut(&mut host.registry).unwrap().vault =
        crate::vault::Vault::isolated_files(&host.home);
    storage::private_dir(&host.bin).unwrap();
    for name in [
        "areal",
        "areal-runtime",
        "areal-runtime-fs",
        "areal-runtime-reaper",
    ] {
        std::fs::write(host.bin.join(name), "fixture").unwrap();
    }
    let op = crate::workbench_owner::setup::tests::commit(&host.registry);
    let path = host
        .home
        .join("host/provider-setups")
        .join(format!("{}.json", op.request_id));
    host.registry.commit_setup(op).await.unwrap();
    let record: Value = storage::read(&path).unwrap();
    let name = record["reference"].as_str().unwrap().to_owned();
    let workspace = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let input = Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        project_id: "project".into(),
        no_auto_restart: false,
        resume_scheduling: false,
        credentials: Default::default(),
        launch_inputs: Some(LaunchInputs {
            workspace: workspace.clone(),
            cwd: workspace,
            config_home: host.home.clone(),
            homedir: host.home.parent().map(std::path::Path::to_path_buf),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: Default::default(),
            credential_names: vec![name.clone()],
            options: areal_local_service::LocalArgs {
                model_endpoint: Some("https://example.org/changed/chat/completions".into()),
                ..Default::default()
            },
        }),
    };
    for expected in [
        "targetChanged",
        "multiSourceConflict",
        "migrationPending",
        "invalidMetadata",
    ] {
        let mut data = record.clone();
        match expected {
            "multiSourceConflict" => {
                crate::workbench_owner::setup::tests::source(&host.registry);
                crate::workbench_owner::setup::tests::source(&host.registry);
            }
            "migrationPending" => data["state"] = json!("preparing"),
            "invalidMetadata" => data["configId"] = json!("another config"),
            _ => {}
        }
        storage::write(&path, &data).unwrap();
        let request = Ensure {
            request_id: uuid::Uuid::new_v4().to_string(),
            ..input.clone()
        };
        let err = host.ensure_inner(&request).await.unwrap_err();
        assert_eq!(
            host.slots.borrow()["project"]
                .last_credential_issues
                .get(&name),
            Some(&expected),
            "{err:#}"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn upgrade_v17_managed_startup_keeps_unacknowledged_stop_intent() {
    tokio::task::LocalSet::new().run_until(async {
        for bytes in [b"{broken".as_slice(), b"{}"] {
            let root = tempfile::tempdir_in("/tmp").unwrap();
            let base = root.path().canonicalize().unwrap();
            let home = base.join("home");
            storage::private_dir(&home.join("host/operations")).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let stop = json!({
                "version": VERSION, "method": "host.stop", "requestId": id, "state": "completed",
                "strategy": "ifIdle", "projects": [], "hostId": "host", "generation": "old"
            });
            let op = Operation {
                digest: "fixture".into(),
                evidence: json!({"cleanExit":{"hostId":"host","generation":"old","requestId":id}}),
                receipt: stop,
            };
            storage::write(&wire::operation_path(&home,&id),&op).unwrap();
            assert!(clean_stop_exit(&home,"host","old",&id));
            let run = home.join("host/service-run.json");
            storage::write(&run,&crate::service_run::ServiceRun::default()).unwrap();
            let before = std::fs::read(&run).unwrap();
            let path = home.join("host/stop.json");
            storage::write_bytes(&path,bytes).unwrap();
            let options = RunOptions { home: home.clone(), bin_dir: base };
            let result = tokio::time::timeout(Duration::from_secs(2),run_local_mode(options,true,false))
                .await.expect("managed startup must not publish a new Host");
            let cause = result.err().expect("managed startup must retain the stop fence");
            assert_eq!(cause.downcast_ref::<wire::Error>().map(|e|e.code),Some("readError"));
            assert_eq!(std::fs::read(&run).unwrap(),before);
            assert_eq!(std::fs::read(path).unwrap(),bytes);
            assert!(clean_stop_exit(&home,"host","old",&id));
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn upgrade_v17_startup_releases_only_unowned_corrupt_stop_pointer() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for bytes in [b"{broken".as_slice(), br#"{"invalid":true}"#] {
                let root = tempfile::tempdir_in("/tmp").unwrap();
                let base = root.path().canonicalize().unwrap();
                let home = base.join("home");
                storage::private_dir(&home.join("host")).unwrap();
                storage::write_bytes(&home.join("host/stop.json"), bytes).unwrap();
                let task = tokio::task::spawn_local(run_local(RunOptions {
                    home: home.clone(),
                    bin_dir: base,
                }));
                let client = loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await {
                        break client;
                    }
                    assert!(!task.is_finished());
                    tokio::task::yield_now().await;
                };
                let status = client.status().await.unwrap();
                assert!(!status.stop_intent);
                let id = uuid::Uuid::new_v4().to_string();
                client
                    .stop(&id, &status.generation, StopStrategy::IfIdle)
                    .await
                    .unwrap();
                task.await.unwrap().unwrap();
                let op: Operation = storage::read(&wire::operation_path(&home, &id)).unwrap();
                assert_eq!(op.receipt["state"], "completed");
                assert_eq!(op.evidence["cleanExit"]["requestId"], id);
            }
        })
        .await;
}

#[test]
fn epoch_verifies_nested_generation_and_token_under_named_lease() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());
    let dir = host.home.join("host");
    let lock = Arc::new(storage::open_private(&host.home.join("host.lock"), true)?);
    lock.try_lock_exclusive()?;
    host.recovery = recovery_index::Recovery::new(&lock);
    host.stop_admission.inventory_required = true;
    host.identity.socket_path = storage::control_socket(&dir)?;
    host.identity.auth_file = dir.join("auth.json");
    host.verify_epoch()?;
    host.stop_admission.published.set(true);
    assert!(host.verify_epoch().is_err());
    let path = dir.join("auth-binding.json");
    let write =
        |id, token| storage::write(&path, &crate::auth_binding::Binding::new(id, &lock, token)?);
    let mut other = host.identity.clone();
    other.generation = uuid::Uuid::new_v4().to_string();
    write(&other, &host.token)?;
    assert!(host.verify_epoch().is_err());
    let mut repackaged = host.identity.clone();
    repackaged.executable_version.push_str("-changed");
    write(&repackaged, &host.token)?;
    assert!(host.verify_epoch().is_err());
    write(&host.identity, "wrong")?;
    assert!(host.verify_epoch().is_err());
    write(&host.identity, &host.token)?;
    storage::write(&dir.join("host.json"), &other)?;
    host.verify_epoch()?;
    Ok(())
}

#[tokio::test]
async fn host_stop_reclaims_only_its_trajectory_workers() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(home) = std::env::var_os("TEST_UPLOAD_HOME") {
        let home = PathBuf::from(home);
        let pid = std::process::id();
        let leader = unsafe { libc::getpgrp() };
        storage::write(&home.join("pids"), &(pid, leader))?;
        return areal_trajectory::run_worker(home.join("trajectory")).await;
    }
    let root = tempfile::tempdir()?;
    let binary = root.path().join("worker");
    std::fs::write(
        &binary,
        "#!/bin/sh\nexec \"$TEST_BINARY\" --exact server::tests::host_stop_reclaims_only_its_trajectory_workers\n",
    )?;
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))?;
    let spawn = |home: &std::path::Path| -> Result<[i32; 2]> {
        storage::private_dir(home)?;
        std::fs::write(
            home.join("config.toml"),
            "schema_version=2\n[trajectory]\nenabled=true\nendpoint='http://127.0.0.1:1'\n",
        )?;
        let inputs = areal_config::ConfigInputs {
            cwd: home.into(),
            env: [
                ("TEST_BINARY".into(), std::env::current_exe()?.into()),
                ("TEST_UPLOAD_HOME".into(), home.into()),
                ("AREAL_HARNESS_SERVICE_HOME".into(), home.into()),
                ("AREAL_HARNESS_HOME".into(), home.into()),
            ]
            .into(),
            ..Default::default()
        };
        let config = areal_config::load_management_config(&inputs)?;
        areal_trajectory::configure_with_runtime(&config.trajectory, (&binary, &inputs.env))?;
        storage::read(&home.join("pids"))
    };
    let home = root.path().join("a");
    let a = spawn(&home)?;
    let b = spawn(&root.path().join("b"))?;
    let alive = |pid: &i32| unsafe { libc::kill(*pid, 0) == 0 };
    let stop = async {
        let client = loop {
            if let Ok(client) = Client::connect_at(home.clone()).await {
                break client;
            }
            tokio::task::yield_now().await;
        };
        let id = uuid::Uuid::new_v4().to_string();
        let generation = &client.identity().generation;
        let receipt = client.stop(&id, generation, StopStrategy::IfIdle).await?;
        ensure!(receipt["state"] == "completed" && b.iter().all(alive));
        ensure!(
            !a.iter().any(alive),
            "worker or wrapper survived host.stop: {a:?}"
        );
        Ok(())
    };
    let host = run(RunOptions {
        home: home.clone(),
        bin_dir: root.path().into(),
    });
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        tokio::try_join!(host, stop)
    })
    .await;
    for pid in [a[0], b[0]].into_iter().filter(alive) {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
    ensure!(matches!(result??.0, HostExit::Stopped));
    Ok(())
}

#[tokio::test]
async fn worker_stop_failure_still_stops_relay_and_persists_incomplete() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    host.slots.borrow_mut().clear();
    std::fs::write(host.home.join("trajectory-workers"), [])?;
    host.gateway.local_relay.block_source().await;
    let id = uuid::Uuid::new_v4().to_string();
    let input =
        json!({"requestId":id,"expectedGeneration":host.identity.generation,"strategy":"ifIdle"});
    let result = host.stop_host(serde_json::from_value(input)?).await;
    assert_eq!(host.gateway.local_relay.state()["phase"], "stopped");
    assert_eq!(result?["localRelay"]["state"], "settlementIncomplete");
    let saved: Value = storage::read(&host.home.join("host/stop.json"))?;
    assert_eq!(saved["state"], "settlementIncomplete");
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn slow_journal_write_allows_independent_status_and_one_dispatch() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(schedules::tests::fixture(root.path()));
        let (server, peer) = UnixStream::pair().unwrap();
        let task = tokio::task::spawn_local(connection_loop(host.clone(), server));
        let mut reader = BufReader::new(peer);
        wire::write(reader.get_mut(), &json!({"version":1,"id":"hello","method":"hello","params":{"authToken":host.token,"protocolVersions":[1],"capabilities":[]}})).await.unwrap();
        assert!(wire::read(&mut reader).await.unwrap().unwrap()["result"].is_object());
        assert_eq!(host.journal.native_revision("project").await.unwrap(),0);
        let (entered, release) = crate::journal::pause_next_write();
        let calls = std::cell::Cell::new(0);
        let submit = || async {
            if host.journal.native_admit_workbench("project","id","write",json!({"semanticDigest":"same"})).await.unwrap().is_none() {
                calls.set(calls.get()+1);
            }
        };
        let probe = async {
            entered.await.unwrap();
            wire::write(reader.get_mut(), &json!({"version":1,"id":"status","method":"host.status","params":{}})).await.unwrap();
            assert_eq!(wire::read(&mut reader).await.unwrap().unwrap()["result"]["state"], "running");
            assert_eq!(calls.get(),0);
            release.send(()).expect("status must complete before disk watchdog fires");
        };
        tokio::join!(submit(),submit(),probe);
        assert_eq!(calls.get(),1);
        drop(reader);
        task.await.unwrap().unwrap();
    }).await;
}
