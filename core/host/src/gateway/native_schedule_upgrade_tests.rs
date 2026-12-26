use super::*;
use crate::server::{schedule_connection, schedules::Schedules, task_catalog};

fn seed_tasks(data: &std::path::Path, gui: bool) {
    let task = |id: &str, sourced: bool| {
        json!({
            "id":id, "revision":1, "channelSequence":0, "owner":"desktop-owner",
            "mode":"scheduled", "interactionMode":"interactive", "objective":"Daily",
            "threadId":"anchor", "sourceThreadId":sourced.then_some("source"),
            "schedule":{"at":4102444800_i64,"intervalSeconds":86400},
            "nextRunAt":4102444800_i64,"paused":false,"cancelled":false,
            "runs":[{"id":format!("run-{id}"),"status":"completed","scheduledAt":1,
                "completedAt":2,"usage":areal_protocol::goals::GoalUsage::default(),"waitRequested":false}],
            "messages":[]
        })
    };
    storage::private_dir(&data.join("desktop")).unwrap();
    // 两种顺序分别命中旧 GUI 无来源拒绝与有来源的详情读取。
    storage::write(
        &data.join("desktop/task-mode.json"),
        &json!({"version":3,"tasks":{"a":task("a", !gui),"b":task("b",gui)},"receipts":[]}),
    )
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 和 AREAL_NATIVE_FAULT_EVIDENCE"]
async fn native_schedule_upgrade_cli() {
    tokio::task::LocalSet::new().run_until(upgrade(false)).await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 和 AREAL_NATIVE_FAULT_EVIDENCE"]
async fn native_schedule_upgrade_gui() {
    tokio::task::LocalSet::new().run_until(upgrade(true)).await;
}

async fn upgrade(gui: bool) {
    let f = Fixture::new().await;
    (f.close)();
    f.server.abort();
    let host = &f.host;
    let mut native = start_seeded_core(&f, |data| seed_tasks(data, gui)).await;
    native.direct.identity.data_dir = native.run.join("data");
    let service = &native.direct;
    let mut inputs = schedule_connection::inputs(host, "project").unwrap();
    inputs.config_path = Some(native.run.join("config.toml"));
    if gui {
        inputs.schedule_preparation = Some(crate::SchedulePreparation::External {
            default_profile: None,
        });
    }
    storage::write(
        &host
            .home
            .join("host/launch")
            .join(storage::digest(b"project"))
            .join("inputs.json"),
        &inputs,
    )
    .unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        if gui {
            slot.registration.source = crate::ProjectSource::Gui {
                profile: f.root.path().join("profile").canonicalize().unwrap(),
                legacy_project_id: f.alias.clone(),
            };
        }
        slot.registration.data_dir = service.identity.data_dir.clone();
        slot.service = Some(service.clone());
    }
    host.gateway.workbench.test_source(&f.source);
    host.schedules
        .result(
            "project",
            Err(crate::wire::error("GUI_SOURCE_PENDING", "pending")),
        )
        .unwrap();
    let stored_error = || Schedules::load(&host.home).unwrap().error("project");
    assert_eq!(stored_error().as_deref(), Some("GUI_SOURCE_PENDING"));

    // 真实 app-server 由夹具直接持有。锁定槽位，防止额外的服务探测覆盖本次代际。
    let gate = host.gate("project").unwrap();
    let _guard = gate.write().await;
    let connections = &host.schedules.connections;
    assert!(connections.shared_identity(host, "project").is_err());
    let runner = tokio::task::spawn_local(schedule_connection::run(host.clone()));
    let models = f
        .session("a")
        .request(&f.request("project.models", json!({}), None))
        .await;
    connections
        .ready(host, "project", &service.identity.generation)
        .await
        .unwrap();
    let error = stored_error();
    let scope = connections.shared_identity(host, "project").unwrap();
    let rpc = |method, params| {
        connections.remote_request(
            host,
            "project",
            (&scope.0, &scope.1, &scope.2),
            method,
            params,
        )
    };
    let tasks = rpc("areal/task/list", json!({})).await.unwrap();
    assert_eq!(tasks["data"].as_array().unwrap().len(), 2);
    for row in tasks["data"].as_array().unwrap() {
        assert_eq!(row["mode"], "scheduled");
        assert_eq!(row["cancelled"], false);
        let denied = rpc("areal/task/read", json!({"taskId":row["id"]}))
            .await
            .unwrap_err();
        let failure = &denied
            .downcast_ref::<schedule_connection::RpcFailure>()
            .unwrap()
            .0;
        assert_eq!(failure["code"], -32602);
        assert_eq!(failure["message"], "use Host schedules");
    }
    let directory = rpc("areal/task/directory/list", json!({"limit":100}))
        .await
        .unwrap();
    assert_eq!(directory["data"].as_array().unwrap().len(), 2);
    assert!(
        directory["data"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["latestRun"].is_object())
    );
    let baseline = task_catalog::library_baseline(host, "project", &scope.2).await;
    let observed = task_catalog::read_directory(
        host,
        &json!({"operation":"observe","projectId":"project","sourceId":"host"}),
        false,
    )
    .await
    .unwrap();
    let created = rpc(
        "areal/thread/start",
        json!({"requestId":uuid::Uuid::new_v4().to_string(),
        "cwd":service.identity.workspace,"agentProfile":{"id":"ordinary","revision":"v1"}}),
    )
    .await
    .unwrap();
    let thread = &created["thread"]["id"];
    let request = f.request(
        "session.send",
        json!({"threadId":thread,"expectedConfigRevision":1,"text":"Append the original send marker"}),
        Some(&uuid::Uuid::new_v4().to_string()),
    );
    let send = f.session("a").request(&request).await;
    eprintln!(
        "upgrade gui={gui} model_error={:?} activation={error:?} baseline={baseline:?} observe={} send={:?}",
        models.as_ref().err(),
        observed["errors"],
        send.as_ref().map(|v| &v["admissionState"])
    );
    assert_eq!(send.unwrap()["admissionState"], "accepted");
    baseline.unwrap();
    assert_eq!(observed["errors"], json!([]));
    assert_eq!(observed["owners"][0]["status"], "ready");
    assert_eq!(error, None);
    let models = models.unwrap();
    assert_eq!(models["serviceGeneration"], service.identity.generation);
    assert!(
        models["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["modelId"] == "fixture")
    );
    host.schedules
        .result(
            "project",
            Err(crate::wire::error("scheduleActivationBlocked", "blocked")),
        )
        .unwrap();
    assert_eq!(stored_error().as_deref(), Some("scheduleActivationBlocked"));
    runner.abort();
    let _ = runner.await;
}
