#[path = "../operations.rs"]
mod operations;

use anyhow::{Result, ensure};
use areal_host::{
    Client, HostExit, ProjectRegistration, ProjectSource, RunOptions, StopStrategy, VERSION, run,
};
use areal_local_service::storage;
use areal_protocol::service::{Owner, Service, State, StopOperation, StopOperationState};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};

// 独立构造上次退出遗留的记录，避免新版本的写入逻辑同时改变恢复用例的输入。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    digest: String,
    receipt: Value,
    #[serde(default)]
    evidence: Value,
}

fn operation_path(home: &Path, id: &str) -> PathBuf {
    home.join("host/operations")
        .join(format!("{}.json", storage::digest(id.as_bytes())))
}

fn service_id(registration: &ProjectRegistration) -> String {
    storage::digest(registration.data_dir.as_os_str().as_encoded_bytes())[..24].into()
}

#[tokio::test(flavor = "current_thread")]
async fn interrupted_activation_requires_evidence_but_allows_independent_stops() {
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let home=root.path().canonicalize().unwrap().join("home");let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();
        let task=tokio::task::spawn_local(run(RunOptions {home:home.clone(),bin_dir:std::env::current_exe().unwrap().parent().unwrap().into()}));
        let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}tokio::task::yield_now().await;};
        let registration=ProjectRegistration {project_id:"interrupted".into(),workspace:workspace.canonicalize().unwrap(),data_dir:home.join("data"),source:ProjectSource::Cli,default_binding:false};
        client.register(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.unwrap();
        let request=uuid::Uuid::new_v4().to_string();let instance=service_id(&registration);let owner=Owner::Host {host_id:client.identity().host_id.clone(),generation:uuid::Uuid::new_v4().to_string()};
        let record=Operation {digest:"fixture".into(),receipt:json!({"version":1,"requestId":request,"method":"project.ensure","hostId":client.identity().host_id,"generation":client.identity().generation,"projectId":registration.project_id,"state":"acceptedPending"}),evidence:json!({"serviceId":instance,"fingerprint":"fixture","owner":owner,"registration":registration,"previousService":null})};operations::seed(&home,&request,&record).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"acceptedPending");
        let directory=storage::registry(&home,&instance).unwrap();storage::private_dir(&directory).unwrap();storage::private_dir(&registration.data_dir).unwrap();
        let service:Service=serde_json::from_value(json!({"protocolVersion":1,"serviceId":instance,"generation":uuid::Uuid::new_v4().to_string(),"workspace":registration.workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","owner":owner,"endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":1,"corePid":1,"state":"stopped"})).unwrap();storage::write(&directory.join("service.json"),&service).unwrap();storage::write(&directory.join("crash.json"),&storage::CrashReceipt {version:1,unexpected_core_exit:true,identity:service.identity.clone(),owner:service.owner.clone(),components:BTreeMap::new(),cleanup_confirmed:true}).unwrap();
        let mut interrupted:Operation=operations::read(&home,&request).unwrap();interrupted.evidence["previousService"]=serde_json::to_value(&service).unwrap();operations::seed(&home,&request,&interrupted).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"acceptedPending");
        let new_stop = uuid::Uuid::new_v4().to_string();
        let stale = client.stop_project(&new_stop, &registration.project_id, "old", StopStrategy::Cancel).await.unwrap_err();
        assert!(format!("{stale:#}").contains("generationMismatch"));
        assert!(client.operation(&new_stop).await.unwrap().is_none());
        let stopped = client.stop_project(&new_stop, &registration.project_id, &service.identity.generation, StopStrategy::Cancel).await.unwrap();
        assert_eq!(stopped["state"], "completed");
        assert_eq!(stopped["requestId"], new_stop);
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"], "acceptedPending");
        let mut successor=service.clone();successor.identity.generation=uuid::Uuid::new_v4().to_string();storage::write(&directory.join("service.json"),&successor).unwrap();storage::write(&directory.join("crash.json"),&storage::CrashReceipt {version:1,unexpected_core_exit:true,identity:successor.identity.clone(),owner:successor.owner.clone(),components:BTreeMap::new(),cleanup_confirmed:true}).unwrap();
        assert_eq!(client.operation(&request).await.unwrap().unwrap()["state"],"blocked");
        let stop=client.stop(&uuid::Uuid::new_v4().to_string(),&client.identity().generation,StopStrategy::IfIdle).await.unwrap();assert_eq!(stop["state"],"completed");assert!(matches!(task.await.unwrap().unwrap(),HostExit::Stopped));
    }).await;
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
                let task = tokio::task::spawn_local(run(RunOptions {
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
                let instance = service_id(&registration);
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
                operations::seed(&home, &request, &record).unwrap();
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
async fn startup_preserves_interrupted_stop_preparation_without_closing_admission() {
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
                storage::write(&home.join("host/identity.json"), &admission["hostId"]).unwrap();
                storage::write(&home.join("host/stop.json"), &snapshot).unwrap();
                let mut expected = snapshot.clone();
                expected["preparationPending"] = json!(true);
                storage::write(&operation_path(&home, &request), &Operation {
                    digest: "fixture".into(),
                    receipt: if legacy_admission { admission } else { snapshot },
                    evidence: Value::Null,
                }).unwrap();
                let bin = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
                let task = tokio::task::spawn_local(run(RunOptions { home: home.clone(), bin_dir: bin }));
                let client = loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await { break client; }
                    assert!(!task.is_finished(), "Host exited during startup");
                    tokio::task::yield_now().await;
                };
                let status = client.status().await.unwrap();
                assert!(!status.stop_intent);
                assert_eq!(status.state, "running");
                let original = client.operation(&request).await.unwrap().unwrap();
                assert_eq!(original, expected);
                assert_eq!(client.operation(&request).await.unwrap().unwrap(), original);
                assert_eq!(storage::json_records(&home.join("host/operations"), true).unwrap().len(), 1);
                let fresh = uuid::Uuid::new_v4().to_string();
                let stop = client.stop(&fresh, &status.generation, StopStrategy::IfIdle).await.unwrap();
                assert_eq!(stop["requestId"], fresh);
                assert_eq!(stop["state"], "completed");
                assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
                assert_eq!(operations::read::<Operation>(&home, &request).unwrap().receipt, original);
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn historical_refusals_and_unknowns_do_not_reserve_admission_across_restarts() {
    tokio::task::LocalSet::new().run_until(async {
        for (states,expected) in [
            (vec![Some(StopOperationState::Blocked)],"blocked"),
            (vec![Some(StopOperationState::Completed),Some(StopOperationState::Blocked)],"partial"),
            (vec![Some(StopOperationState::Blocked),None],"admissionUnknown"),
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
            storage::write(&home.join("host/identity.json"),&receipt["hostId"]).unwrap();
            storage::write(&home.join("host/stop.json"),&receipt).unwrap();storage::write(&operation_path(&home,&request),&Operation {digest:"fixture".into(),receipt,evidence:Value::Null}).unwrap();
            let workspace=root.path().join("workspace");std::fs::create_dir(&workspace).unwrap();
            let registration=ProjectRegistration {project_id:"new-project".into(),workspace:workspace.canonicalize().unwrap(),data_dir:home.join("new-data"),source:ProjectSource::Cli,default_binding:false};
            let bin=std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let task=tokio::task::spawn_local(run(RunOptions {home:home.clone(),bin_dir:bin.clone()}));
            let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
if task.is_finished(){panic!("Host exited before connection: {:?}",task.await.unwrap().err());}tokio::task::yield_now().await;};
            assert!(!client.status().await.unwrap().stop_intent);
            client.register(&uuid::Uuid::new_v4().to_string(),registration.clone()).await.unwrap();
            let bytes = operations::bytes(&home, &request).unwrap().unwrap();
            let observed=client.operation(&request).await.unwrap().unwrap();
            assert_eq!(observed["requestId"],request);
            assert_eq!(observed["state"],expected);
            assert!(!client.status().await.unwrap().stop_intent);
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
            let task=tokio::task::spawn_local(run(RunOptions {home:home.clone(),bin_dir:bin}));
            let client=loop {if let Ok(client)=Client::connect_at(home.clone()).await {break client;}
if task.is_finished(){panic!("Host exited before connection: {:?}",task.await.unwrap().err());}tokio::task::yield_now().await;};
            assert!(!client.status().await.unwrap().stop_intent);
            assert_eq!(client.operation(&request).await.unwrap().unwrap(), observed);
            client.register(&uuid::Uuid::new_v4().to_string(),registration).await.unwrap();
            let stop = client.stop(&uuid::Uuid::new_v4().to_string(), &client.identity().generation, StopStrategy::IfIdle).await.unwrap();
            assert_eq!(stop["state"],"completed");
            assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
            assert_eq!(areal_host::operation_offline(&home,&request).unwrap().unwrap(),observed);
            assert_eq!(operations::bytes(&home, &request).unwrap().unwrap(), bytes);
        }
    }).await;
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
                    &operation_path(&home, &apply_id),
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
                    std::fs::write(operation_path(&home, &stop_id), b"{corrupt-stop-op").unwrap();
                }

                let task = tokio::task::spawn_local(run(RunOptions {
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
            let task = tokio::task::spawn_local(run(RunOptions {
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
            // 在执行器退出前释放连接，断开回调仍需要运行时来清理日志队列。
            assert!(task.await.is_err_and(|error| error.is_cancelled()));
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
async fn fresh_host_preserves_undispatched_target() {
    tokio::task::LocalSet::new()
        .run_until(check_fresh_host_stop(OldStop::NotStarted))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_host_observes_blocked_target_by_original_id() {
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
    let instance = service_id(&registration);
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
            &operation_path(&home, &request),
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
    let task = tokio::task::spawn_local(run(RunOptions {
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
    assert_eq!(status.state, "running");
    assert!(!status.stop_intent);
    assert_ne!(status.generation, snapshot["generation"]);
    let before = operations::bytes(&home, &request).unwrap();
    if case == OldStop::Orphan {
        assert!(before.is_none());
        assert!(client.operation(&request).await.unwrap().is_none());
        assert_eq!(client.list().await.unwrap(), vec![registration.clone()]);
    } else {
        let record: Operation = operations::read(&home, &request).unwrap();
        assert_eq!(record.receipt, snapshot);
        let historical = client.operation(&request).await.unwrap().unwrap();
        if case == OldStop::Blocked {
            let target = &historical["projects"][0];
            assert_eq!(historical["state"], "blocked");
            assert_eq!(historical["requestId"], request);
            assert_eq!(target["receipt"]["state"], "blocked");
            assert_eq!(target["receipt"]["requestId"], child);
            assert_eq!(target["receipt"]["serviceGeneration"], service_generation);
            assert_eq!(target["receipt"]["strategy"], "ifIdle");
        } else {
            assert_eq!(historical, snapshot);
        }
    }
    assert_eq!(std::fs::read(home.join("host/stop.json")).unwrap(), pointer);
    let service_lock = registration.data_dir.join("service.lock");
    client
        .register(&uuid::Uuid::new_v4().to_string(), registration)
        .await
        .unwrap();
    // With the very same history, a live lease must still reject a new stop
    // before admission. Releasing it makes the same request safe to submit.
    let lease = storage::open_private(&service_lock, false).unwrap();
    lease.try_lock_exclusive().unwrap();
    let fresh = uuid::Uuid::new_v4().to_string();
    let refusal = client
        .stop(&fresh, &status.generation, StopStrategy::Cancel)
        .await
        .unwrap_err();
    assert!(format!("{refusal:#}").contains("unidentified project owner"));
    assert!(operations::bytes(&home, &fresh).unwrap().is_none());
    assert!(!storage::available(&service_lock).unwrap());
    assert!(!client.status().await.unwrap().stop_intent);
    drop(lease);
    let result = client
        .with_stop_blockers()
        .stop(&fresh, &status.generation, StopStrategy::Cancel)
        .await
        .unwrap();
    assert_eq!(result["generation"], status.generation);
    assert_eq!(result["requestId"], fresh);
    assert_ne!(result["requestId"], request);
    assert!(result.get("blocker").is_none());
    assert_eq!(result["state"], "completed");
    assert!(matches!(task.await.unwrap().unwrap(), HostExit::Stopped));
    assert_eq!(operations::bytes(&home, &request).unwrap(), before);
    assert_eq!(std::fs::read(home.join("host/stop.json")).unwrap(), pointer);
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
                let task = tokio::task::spawn_local(run(RunOptions {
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
                let op: Operation = operations::read(&home, &id).unwrap();
                assert_eq!(op.receipt["state"], "completed");
                assert_eq!(op.evidence["cleanExit"]["requestId"], id);
            }
        })
        .await;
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
