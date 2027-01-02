use super::super::tests::fixture;
use super::tests::{add, create};
use super::*;

fn seed(host: &Host, data: &Path, bytes: &[u8]) -> Result<()> {
    areal_engine::bind_task_host(data, &host.home);
    crate::host_db::open(&host.home.join("host"))?.execute(
        "INSERT OR REPLACE INTO task_ledger(project,digest,payload) VALUES(?,'head',?)",
        rusqlite::params![data.as_os_str().as_encoded_bytes(), bytes],
    )?;
    Ok(())
}

fn engine(data: &Path) -> Result<Arc<Engine>> {
    let model =
        areal_engine::model::ChatModel::new("http://127.0.0.1:9".into(), "unused".into(), None)?;
    Engine::open(data, Arc::new(model), Limits::default())
}

fn action(host: &Host, method: &str, id: &str, revision: i64) -> Result<Value> {
    host.schedule_rpc(
        "local",
        &format!("schedules.{method}"),
        &json!({"taskId":id,"requestId":Uuid::new_v4(),"expectedRevision":revision}),
    )
}

#[tokio::test]
async fn cold_checkout_peer_requires_exclusive_proof_of_empty_catalog() -> Result<()> {
    use fs2::FileExt;
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    let registration = host.registrations().remove(0);
    let data = &registration.data_dir;
    storage::private_dir(data)?;
    storage::write(&data.join("service-workspace"), &registration.workspace)?;
    host.cutover(&registration)?;
    let query = json!({"limit":100,"after":null});
    let first = || host.cold_peer_catalog("project", "areal/task/list", &query);
    assert_eq!(
        first().await?,
        Some(json!({"data":[],"nextCursor":null,"hasMore":false}))
    );
    assert!(
        host.cold_peer_catalog(
            "project",
            "areal/task/list",
            &json!({"limit":100,"after":"cursor"})
        )
        .await?
        .is_none()
    );
    let writer = storage::open_private(&data.join("owner.lock"), false)?;
    writer.try_lock_exclusive()?;
    assert!(first().await.is_err());
    drop(writer);
    storage::private_dir(&data.join("desktop"))?;
    seed(&host, data, br#"{"version":3}"#)?;
    assert!(first().await?.is_none());
    seed(&host, data, b"invalid")?;
    assert!(first().await.is_err());
    Ok(())
}

#[test]
fn rejected_create_receipt_and_clock_isolation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    let mut p = create();
    p["title"] = json!("  ");
    let rejected = host.schedule_rpc("local", "schedules.create", &p)?;
    assert_eq!(rejected["status"], "rejected");
    assert_eq!(
        rejected,
        host.schedule_rpc(
            "local",
            "schedules.receipt",
            &json!({"method":"create","requestId":p["requestId"]})
        )?
    );
    let bad = add(&host)?;
    let good = add(&host)?;
    let cancelling = add(&host)?;
    let result = action(&host, "runNow", &cancelling, 1)?;
    let run = result["runId"].as_str().unwrap();
    let attempt = host
        .schedules
        .store()?
        .borrow_mut()
        .dispatch(run, now())?
        .unwrap();
    host.schedule_rpc("local","schedules.stop",&json!({"requestId":Uuid::new_v4(),"taskId":cancelling,"expectedRevision":2,"expectedRunId":run}))?;
    {
        let mut s = host.schedules.store()?.borrow_mut();
        assert_eq!(
            attempt_state(&s, &attempt)?,
            Some(("cancelling".into(), true))
        );
        let initial = s.demand()?.0;
        let v = json!({"threadId":"thread","goalId":"goal"});
        s.attach_session(&attempt, &v)?;
        s.attach_session(&attempt, &v)?;
        assert_eq!(s.demand()?.0, initial + 1);
        s.db.execute(
            "UPDATE scheduled_tasks SET schedule_json='{}',next_run_at_s=1 WHERE task_id=?",
            [&bad],
        )?;
        let due = now() / 1000;
        s.db.execute("UPDATE scheduled_tasks SET schedule_json=json_set(schedule_json,'$.rule.at',?1),next_run_at_s=?1 WHERE task_id=?2",params![due,good])?;
    }
    let (runs, _) = cycle(&host)?;
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0], run);
    let detail = |id: &str| host.schedule_rpc("local", "schedules.read", &json!({"taskId":id}));
    assert_eq!(detail(&bad)?["task"]["healthReason"], "claimFailed");
    assert_eq!(detail(&good)?["task"]["runs"][0]["status"], "pending");
    let mut ms = 0;
    let mut attempts = 0;
    while ms < 900_000 {
        ms = held_retry_at(ms, 900_000);
        attempts += 1;
    }
    assert_eq!(ms, 900_000);
    assert!(attempts <= 20);
    assert_eq!(
        workspace_error(Err(std::io::ErrorKind::PermissionDenied.into())),
        Some("workspaceUnavailable")
    );
    Ok(())
}

#[tokio::test]
async fn deleted_bound_thread_and_registration_drift_stay_manageable() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    let r = host.registrations().remove(0);
    storage::private_dir(&r.data_dir)?;
    let e = engine(&r.data_dir)?;
    let thread = e.create(r.workspace.to_string_lossy().into_owned()).await?;
    e.shutdown().await;
    drop(e);
    let mut p = create();
    p["scopeKind"] = json!("project");
    p["projectId"] = json!("project");
    p["threadId"] = json!(thread.id);
    let value = host.schedule_rpc("local", "schedules.create", &p)?;
    let id = value["taskId"].as_str().unwrap();
    std::fs::remove_file(r.data_dir.join(format!("{}.json", thread.id)))?;
    assert_eq!(
        host.schedule_rpc("local", "schedules.subscribe", &json!({}))?["tasks"][0]["taskId"],
        id
    );
    host.check_bound_threads().await?;
    assert!(!host.schedules.has_unsettled_work());
    let row = host.schedule_rpc("local", "schedules.read", &json!({"taskId":id}))?;
    assert_eq!(row["task"]["healthState"], "orphan");
    assert_eq!(row["task"]["healthReason"], "threadMissing");
    assert_eq!(action(&host, "pause", id, 1)?["status"], "completed");
    assert_eq!(action(&host, "delete", id, 2)?["status"], "completed");
    p.as_object_mut().unwrap().remove("threadId");
    p["requestId"] = json!(Uuid::new_v4());
    let value = host.schedule_rpc("local", "schedules.create", &p)?;
    host.slots.borrow_mut().remove("project");
    let row = host.schedule_rpc("local", "schedules.list", &json!({}))?;
    assert_eq!(row["tasks"][0]["healthReason"], "registrationChanged");
    assert!(!host.schedules.has_unsettled_work());
    assert_eq!(
        action(&host, "delete", value["taskId"].as_str().unwrap(), 1)?["status"],
        "completed"
    );
    Ok(())
}

#[tokio::test]
async fn agent_schedule_preserves_provenance_and_model_without_binding() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    let r = host.registrations().remove(0);
    storage::private_dir(&r.data_dir)?;
    let e = engine(&r.data_dir)?;
    let cwd = r.workspace.to_string_lossy().into_owned();
    let source = e.create(cwd.clone()).await?.id;
    let other = e.create(cwd.clone()).await?.id;
    e.install_configured_models(areal_engine::desktop::ConfiguredModels {
        providers:vec![serde_json::from_value(json!({"id":"fixed","revision":0,"endpoint":"http://127.0.0.1:9","protocol":"responses","models":["test"]}))?],
        provider_ids:["fixed".to_owned()].into(),
        ..Default::default()
    })?;
    let model = json!({"providerId":"fixed","modelId":"test"});
    let call = |op: &str, params: Value| {
        host.agent_schedule(
            "project",
            &json!({"source":source,"operation":op,"params":params}),
        )
    };
    let created = call(
        "create",
        json!({"requestId":Uuid::new_v4(),"objective":"Review","expectedRevision":0,"schedule":create()["schedule"],"model":model,"parameters":{"reasoningEffort":"high"}}),
    )?;
    let id = &created["task"]["id"];
    assert!(id.is_string());
    assert_eq!(call("list", json!({}))?["tasks"][0]["id"], *id);
    assert_eq!(
        host.agent_schedule(
            "project",
            &json!({"source":other,"operation":"list","params":{}})
        )?["tasks"],
        json!([])
    );
    let result = call(
        "runNow",
        json!({"requestId":Uuid::new_v4(),"taskId":id,"expectedRevision":1}),
    )?;
    let run = result["result"]["runId"].as_str().unwrap();
    let attempt = {
        let mut s = host.schedules.store()?.borrow_mut();
        assert!(s.db.query_row("SELECT delivery_mode='new_thread' AND bound_thread_id IS NULL AND source_thread_id=? FROM scheduled_tasks WHERE task_id=?",params![source,id.as_str()],|r|r.get::<_,bool>(0))?);
        s.dispatch_to(run, now(), Some(("service", "g1")))?.unwrap()
    };
    let frozen: Value = serde_json::from_str(&attempt.frozen)?;
    assert!(frozen["thread"].is_null());
    assert_eq!(frozen["model"]["model"], model);
    assert_eq!(frozen["model"]["parameters"]["reasoningEffort"], "high");
    assert_eq!(created["task"]["sourceThreadId"], source);
    assert!(created["task"]["threadId"].is_null());
    let key = areal_engine::dispatch::DispatchKey {
        owner: "desktop-owner".into(),
        registration: cutover::binding(&r)?,
        run_id: run.into(),
        digest: attempt.digest,
    };
    assert_eq!(
        e.dispatch_schedule(key.clone(), attempt.token, attempt.frozen, cwd)
            .await?,
        DispatchState::Running
    );
    let receipt = e
        .schedule_command("areal/task/dispatch/receipt", json!({"key":key}), None)
        .await?;
    let thread = receipt["threadId"]
        .as_str()
        .context("missing independent execution thread")?;
    assert_ne!(thread, source);
    let execution = e.read(thread, true).await?;
    let config = execution
        .turns
        .last()
        .and_then(|t| t.configuration.as_ref())
        .context("missing execution configuration")?;
    assert_eq!(config.model.as_ref().unwrap().model_id, "test");
    assert_eq!(config.parameters.reasoning_effort.as_deref(), Some("high"));
    e.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn internal_global_stop_refuses_if_idle_and_drains_cancel() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    let id = add(&host)?;
    let root = host.sandbox(&id)?;
    let e = engine(&root.join("data"))?;
    host.schedules.engines.borrow_mut().insert(
        id.clone(),
        InternalGlobal {
            source: crate::ProjectSource::InternalGlobal { task_id: id },
            engine: e.clone(),
            dispatch: Some(DispatchKey {
                owner: "desktop-owner".into(),
                registration: "internal-global:busy".into(),
                run_id: Uuid::new_v4().to_string(),
                digest: storage::digest(b"active"),
            }),
            locks: vec![],
        },
    );
    let stop = |strategy| Stop {
        request_id: Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        strategy,
        suppress_scheduling: true,
        project_id: None,
        service_generation: None,
    };
    assert_eq!(
        host.stop_host(stop(StopStrategy::IfIdle)).await?["hostBlocked"],
        true
    );
    assert!(host.global_schedule_busy()?);
    host.stop_host(stop(StopStrategy::Cancel)).await?;
    assert!(host.schedules.engines.borrow().is_empty());
    assert!(
        e.create(root.join("work").to_string_lossy().into_owned())
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn stopped_project_cutover_and_blocked_recovery_keep_original_generation() -> Result<()> {
    use areal_protocol::service::{Identity, Service, State};
    use fs2::FileExt;
    let tmp = tempfile::tempdir()?;
    let host = fixture(tmp.path());
    let r = host.registrations().remove(0);
    storage::private_dir(&r.data_dir)?;
    storage::write(&r.data_dir.join("service-workspace"), &r.workspace)?;
    crate::server::task_catalog::tests::publish_daily(&r.data_dir).await;
    let service_id = Host::service_id(&r);
    let dir = storage::registry(&host.home, &service_id)?;
    storage::private_dir(&dir)?;
    let generation = Uuid::new_v4().to_string();
    let mut service = Service {
        identity: Identity {
            protocol_version: 1,
            service_id: service_id.clone(),
            generation: generation.clone(),
            workspace: r.workspace.clone(),
            data_dir: r.data_dir.clone(),
            config_fingerprint: "test".into(),
        },
        owner: Some(host.owner()),
        endpoint: String::new(),
        web_url: String::new(),
        auth_file: dir.join("auth.json"),
        log_file: dir.join("host.log"),
        host_pid: 1,
        core_pid: 2,
        state: State::Ready,
    };
    storage::write(&dir.join("service.json"), &service)?;
    assert!(host.cutover(&r).is_err());
    service.state = State::Stopped;
    storage::write(&dir.join("service.json"), &service)?;
    host.cutover(&r)?;
    assert!(
        crate::server::task_catalog::require_core_task(
            &host,
            "project",
            &json!({"taskId":"daily"})
        )
        .is_err()
    );
    crate::server::task_catalog::require_core_task(
        &host,
        "project",
        &json!({"taskId":"ordinary"}),
    )?;
    for retired in ["taskDraftConfirm", "taskUpdate", "taskRunNow"] {
        assert!(crate::server::task_catalog::mutation(retired).is_none());
    }
    let result = action(&host, "runNow", "daily", 1)?;
    let run = result["runId"].as_str().unwrap();
    host.schedules
        .store()?
        .borrow_mut()
        .dispatch_to(run, now(), Some((&service_id, &generation)))?
        .unwrap();
    // 模拟 dispatch 提交后、发出 RPC 前进程崩溃。重开数据库必须仍能区分原代与后继代。
    let mut restarted = ScheduleStore::open(&host.home.join("host"), Uuid::new_v4().to_string())?;
    assert!(!previous_core_exited(
        &restarted,
        run,
        &service_id,
        &generation
    )?);
    assert!(previous_core_exited(
        &restarted,
        run,
        &service_id,
        "successor"
    )?);
    current_attempt(&mut restarted, run)?;
    assert!(previous_core_exited(
        &restarted,
        run,
        &service_id,
        "successor"
    )?);
    host.schedules.store()?.replace(restarted);
    host.schedules.suppress("project", true)?;
    let lock = storage::open_private(&r.data_dir.join("service.lock"), false)?;
    lock.try_lock_exclusive()?;
    tick(&host, run).await?;
    assert!(host.schedules.has_unsettled_work());
    drop(lock);
    tick(&host, run).await?;
    assert!(!host.schedules.has_unsettled_work());
    let row = host.schedule_rpc("local", "schedules.read", &json!({"taskId":"daily"}))?;
    assert_eq!(row["task"]["runs"][0]["status"], "unknown_historical");
    Ok(())
}

#[tokio::test]
async fn cutover_seeds_watermark_and_quarantines_duplicate_slot_only() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let host = fixture(tmp.path());
    let r = host.registrations().remove(0);
    storage::private_dir(&r.data_dir)?;
    storage::private_dir(&r.data_dir.join("desktop"))?;
    storage::write(&r.data_dir.join("service-workspace"), &r.workspace)?;
    let run = |id: &str| json!({"id":id,"threadId":null,"goalId":null,"status":"completed","reason":null,"scheduledAt":1000,"completedAt":1001,"usage":areal_protocol::goals::GoalUsage::default(),"waitRequested":false});
    let task = |id: &str, runs: Vec<Value>| json!({"id":id,"revision":1,"channelSequence":0,"owner":"owner","mode":"scheduled","interactionMode":"interactive","objective":"\n  Daily review","threadId":null,"schedule":{"at":1000,"intervalSeconds":60},"nextRunAt":1000,"paused":false,"cancelled":id=="removed","tokenBudget":100000,"maxTurns":null,"maxActiveSeconds":null,"runs":runs,"messages":[]});
    seed(
        &host,
        &r.data_dir,
        &serde_json::to_vec(
            &json!({"version":3,"tasks":{"good":task("good",vec![run("a")]),"bad":task("bad",vec![run("b"),run("c")]),"removed":task("removed",vec![])},"receipts":[]}),
        )?,
    )?;
    let e = engine(&r.data_dir)?;
    e.shutdown().await;
    drop(e);
    host.cutover(&r)?;
    let tasks = host.schedule_rpc("local", "schedules.list", &json!({}))?;
    assert_eq!(tasks["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(tasks["tasks"][0]["taskId"], "good");
    assert_eq!(tasks["tasks"][0]["title"], "Daily review");
    assert_eq!(tasks["tasks"][0]["nextRunAt"], 1060);
    let s = host.schedules.store()?.borrow();
    assert_eq!(
        s.db.query_row(
            "SELECT last_decided_through_s FROM schedule_watermarks WHERE task_id='good'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        1000
    );
    assert_eq!(
        s.db.query_row("SELECT quarantined_tasks FROM migration_sources", [], |r| r
            .get::<_, i64>(0))?,
        1
    );
    assert_eq!(
        s.db.query_row("SELECT count(*) FROM scheduled_task_runs", [], |r| r
            .get::<_, i64>(0))?,
        1
    );
    drop(s);
    let home = host.home.clone();
    drop(host);
    // 手工重置后，旧台账中已执行过的任务不能再次进入调度库。
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    crate::host_db::activate(&home, &lock)?;
    drop(lock);
    areal_local_service::inventory::initialize(&home, &[(json!(r), false)])?;
    crate::host_db::open(&home.join("host"))?.execute_batch("DROP TRIGGER immutable_run_intent")?;
    let status = crate::offline_status(&home, None)?;
    crate::repair(
        &home,
        "db",
        status["scopes"]["db"]["sha256"].as_str().unwrap(),
        true,
    )?;
    let restarted = fixture(tmp.path());
    restarted.cutover(&r)?;
    let list = restarted.schedule_rpc("local", "schedules.list", &json!({}))?;
    assert_eq!(list["tasks"], json!([]));
    Ok(())
}

#[tokio::test]
async fn host_db_reopen_preserves_completed_import_and_frozen_attempts() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let host = fixture(tmp.path());
    let profile = tmp.path().canonicalize()?.join("profile");
    let root = profile.join("areal-core");
    let mut r = host.registrations().remove(0);
    r.data_dir = root.join("alias/state");
    r.source = crate::ProjectSource::Gui {
        profile: profile.clone(),
        legacy_project_id: "alias".into(),
    };
    storage::private_dir(&r.data_dir.join("desktop"))?;
    storage::write(&r.data_dir.join("service-workspace"), &r.workspace)?;
    host.slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .registration = r.clone();
    let path = host.home.join(format!(
        "host/projects/{}.json",
        storage::digest(b"project")
    ));
    storage::private_dir(path.parent().unwrap())?;
    crate::records::write(&path, &r)?;
    let task = |id: &str| json!({"id":id,"revision":1,"channelSequence":0,"owner":"owner","mode":"scheduled","interactionMode":"interactive","objective":"Daily review","threadId":null,"schedule":{"at":now()/1000+3600,"intervalSeconds":60},"nextRunAt":now()/1000+3600,"paused":false,"cancelled":false,"tokenBudget":100000,"maxTurns":null,"maxActiveSeconds":null,"runs":[],"messages":[]});
    seed(
        &host,
        &r.data_dir,
        &serde_json::to_vec(
            &json!({"version":3,"tasks":{"paused":task("paused"),"deleted":task("deleted")},"receipts":[]}),
        )?,
    )?;
    let e = engine(&r.data_dir)?;
    let thread = e.create(r.workspace.to_string_lossy().into_owned()).await?;
    e.shutdown().await;
    drop(e);
    host.cutover(&r)?;
    assert_eq!(action(&host, "pause", "paused", 1)?["status"], "completed");
    assert_eq!(
        action(&host, "delete", "deleted", 1)?["status"],
        "completed"
    );
    let old = Host::service_id(&r);
    let start = |held: bool| -> Result<Attempt> {
        let mut p = create();
        p["scopeKind"] = json!("project");
        p["projectId"] = json!("project");
        p["threadId"] = json!(thread.id);
        let task = host.schedule_rpc("local", "schedules.create", &p)?;
        let id = task["taskId"].as_str().unwrap();
        let manual = action(&host, "runNow", id, 1)?;
        let run = manual["runId"].as_str().unwrap();
        let attempt = host
            .schedules
            .store()?
            .borrow_mut()
            .dispatch_to(run, now(), Some((&old, "old-generation")))?
            .unwrap();
        if held {
            host.schedules.store()?.borrow_mut().observe(
                &attempt,
                Observation::ThreadBusy,
                now(),
            )?;
        } else {
            host.schedule_rpc("local","schedules.stop",&json!({"requestId":Uuid::new_v4(),"taskId":id,"expectedRunId":run,"expectedRevision":2}))?;
        }
        Ok(attempt)
    };
    let held = start(true)?;
    let lost = start(false)?;
    let key = areal_engine::dispatch::DispatchKey {
        owner: "desktop-owner".into(),
        registration: cutover::binding(&r)?,
        run_id: lost.run.clone(),
        digest: lost.digest.clone(),
    };
    let core = engine(&r.data_dir)?;
    assert_eq!(
        core.dispatch_schedule(
            key.clone(),
            lost.token.clone(),
            lost.frozen.clone(),
            r.workspace.to_string_lossy().into_owned()
        )
        .await?,
        DispatchState::Running
    );
    core.shutdown().await;
    drop(core);
    let cancel: String = host.schedules.store()?.borrow().db.query_row(
        "SELECT cancel_request_id FROM active_runs WHERE run_id=?",
        [&lost.run],
        |row| row.get(0),
    )?;
    let home = host.home.clone();
    drop(host);
    crate::workbench_cutover::offline(
        &home,
        &[(profile.clone(), root.clone())],
        root.to_str(),
        false,
    )?;
    let new: ProjectRegistration = crate::records::read(&path)?;
    let service = Host::service_id(&new);
    assert_eq!(service, old);
    assert_eq!(new.data_dir, r.data_dir);
    assert!(!new.data_dir.join("desktop/task-ledger").exists());
    let core = engine(&new.data_dir)?;
    assert_ne!(core.dispatch_receipt(&key).await?, DispatchState::NotFound);
    core.cancel_dispatch(key.clone(), cancel.clone()).await?;
    let mut wrong = key.clone();
    wrong.registration = "other-registration".into();
    assert!(core.dispatch_receipt(&wrong).await.is_err());
    core.shutdown().await;
    drop(core);
    for pass in 0..2 {
        let host = fixture(tmp.path());
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration = new.clone();
        host.refresh_schedule_registrations()?;
        host.import_schedules(std::slice::from_ref(&new))?;
        assert!(!host.schedules.import_blocked("project"));
        let mut s = host.schedules.store()?.borrow_mut();
        assert_eq!(
            s.db.query_row("SELECT count(*) FROM scheduled_tasks", [], |row| row
                .get::<_, i64>(0))?,
            4
        );
        assert_eq!(
            s.db.query_row("SELECT count(*) FROM scheduled_task_runs", [], |row| row
                .get::<_, i64>(0))?,
            2
        );
        assert!(s.db.query_row(
            "SELECT paused FROM scheduled_tasks WHERE task_id='paused'",
            [],
            |row| row.get::<_, bool>(0)
        )?);
        assert!(s.db.query_row(
            "SELECT deleted_at_ms IS NOT NULL FROM scheduled_tasks WHERE task_id='deleted'",
            [],
            |row| row.get::<_, bool>(0)
        )?);
        assert_eq!(s.db.query_row("SELECT count(*) FROM migration_id_map JOIN migration_sources USING(source_key) WHERE registration_id=?",[cutover::binding(&new)?],|row|row.get::<_,i64>(0))?,2);
        assert_eq!(cutover::execution(&s.db, &new)?, cutover::binding(&r)?);
        assert!(previous_core_exited(
            &s,
            &lost.run,
            &service,
            "new-generation"
        )?);
        assert!(!previous_core_exited(
            &s,
            &lost.run,
            "unrelated",
            "new-generation"
        )?);
        let (recovered, request) = current_attempt(&mut s, &lost.run)?;
        assert_eq!(request.as_ref(), Some(&cancel));
        assert_eq!(recovered.frozen, lost.frozen);
        assert_eq!(recovered.digest, lost.digest);
        assert!(s.dispatch(&lost.run, now())?.is_none());
        if pass == 1 {
            let retried = s
                .dispatch_to(&held.run, now(), Some((&service, "new-generation")))?
                .unwrap();
            assert_eq!(retried.frozen, held.frozen);
            assert_eq!(retried.digest, held.digest);
            assert!(
                s.db.execute(
                    "UPDATE scheduled_tasks SET execution_registration_id='other'",
                    []
                )
                .is_err()
            );
            assert!(
                s.db.execute("UPDATE scheduled_task_runs SET frozen_params_json='{}'", [])
                    .is_err()
            );
        }
    }
    Ok(())
}

#[test]
fn schedule_rpc_v1_does_not_project_privileged_or_windowed_tasks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let host = fixture(dir.path());
    for mutation in [
        "execution_policy='workspace_write'",
        "workspace_preference='worktree'",
        "schedule_json=json_set(schedule_json,'$.rule',json('{\"kind\":\"cron\",\"expr\":\"0 9 * * *\",\"timeZone\":\"UTC\"}'))",
    ] {
        let id = add(&host)?;
        host.schedules.store()?.borrow().db.execute(
            &format!("UPDATE scheduled_tasks SET {mutation} WHERE task_id=?"),
            [&id],
        )?;
        for action in ["resume", "runNow"] {
            assert_eq!(
                host.schedule_rpc(
                    "local",
                    &format!("schedules.{action}"),
                    &json!({"requestId":Uuid::new_v4(),"taskId":id,"expectedRevision":1})
                )?["status"],
                "rejected"
            );
        }
    }
    for method in ["schedules.list", "schedules.subscribe"] {
        assert_eq!(
            host.schedule_rpc("local", method, &json!({}))?["tasks"],
            json!([])
        );
    }
    Ok(())
}

#[tokio::test]
async fn schedule_idle_global_engine_is_released_on_miss_historical_receipt_and_error() -> Result<()>
{
    for outcome in ["missed", "unknown_historical", "sandboxUnavailable"] {
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let id = add(&host)?;
        let result = action(&host, "runNow", &id, 1)?;
        let run = result["runId"].as_str().unwrap();
        let root = host.sandbox(&id)?;
        let e = engine(&root.join("data"))?;
        host.schedules.engines.borrow_mut().insert(
            id.clone(),
            InternalGlobal {
                source: crate::ProjectSource::InternalGlobal {
                    task_id: id.clone(),
                },
                engine: e.clone(),
                locks: vec![],
                dispatch: None,
            },
        );
        let store = host.schedules.store()?;
        if outcome == "missed" {
            store.borrow().db.execute(
                "UPDATE scheduled_task_runs SET window_closes_at_s=1 WHERE run_id=?",
                [run],
            )?;
        } else {
            let mut store = store.borrow_mut();
            let attempt = store.dispatch(run, now())?.unwrap();
            store.observe(&attempt, Observation::Running, now())?;
            if outcome == "sandboxUnavailable" {
                std::fs::rename(root.join("work"), root.join("old-work"))?;
            }
        }
        assert!(!host.global_schedule_busy()?);
        let result = tick(&host, run).await;
        let expected = if outcome == "sandboxUnavailable" {
            assert!(result.is_err());
            "running"
        } else {
            result?;
            outcome
        };
        let status: String = store.borrow().db.query_row(
            "SELECT status FROM scheduled_task_runs WHERE run_id=?",
            [run],
            |r| r.get(0),
        )?;
        assert_eq!(status, expected);
        assert!(host.schedules.engines.borrow().is_empty() && e.is_closed());
        assert!(!host.global_schedule_busy()?);
        let stopped = crate::server::tests::stop_if_idle(&host).await;
        assert!(crate::server::completed_stop(&stopped), "{stopped}");
    }
    Ok(())
}
