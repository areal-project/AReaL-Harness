use super::*;
use crate::server::workbench_route::{
    backend_command, backend_read, desktop_command, desktop_command_capability,
};
use futures_util::{SinkExt, StreamExt};
use std::cell::Cell;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio_tungstenite::tungstenite::Message;

fn test_host(root: &Path) -> (Rc<Host>, String, String, PathBuf) {
    let mut host = crate::server::schedules::tests::fixture(root);
    host.bin = root.join("target/debug");
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&host.home).unwrap();
    registry.vault = crate::vault::Vault::isolated_files(&host.home);
    host.registry = registry.into();
    let config_home = root.join("config-home");
    let user_home = root.join("user-home");
    for dir in [
        &host.bin,
        &root.join("profile"),
        &root.join("data"),
        &config_home,
        &config_home.join("plugins"),
        &user_home,
    ] {
        areal_local_service::storage::private_dir(dir).unwrap();
    }
    let source = crate::workbench_owner::Source {
        profile: root.join("profile"),
        core_home: root.join("data"),
        legacy_service_home: root.join("legacy"),
    };
    host.registry.register_fixture(&source);
    let source_id = host
        .registry
        .navigation_source_id(&source.profile)
        .unwrap()
        .unwrap();
    let alias = "fedcba9876543210fedcba98".to_owned();
    let workspace = root.join("project");
    areal_local_service::storage::private_dir(&workspace).unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.registration.workspace = workspace.clone();
        slot.registration.source = crate::ProjectSource::Gui {
            profile: source.profile.clone(),
            legacy_project_id: alias.clone(),
        };
    }
    areal_local_service::storage::write(
        &source.core_home.join("projects.json"),
        &json!([{ "id": alias, "root": workspace }]),
    )
    .unwrap();
    let launch_dir = host
        .home
        .join("host/launch")
        .join(areal_local_service::storage::digest(b"project"));
    areal_local_service::storage::private_dir(&launch_dir).unwrap();
    let launch_inputs = crate::LaunchInputs {
        workspace: workspace.clone(),
        cwd: workspace.clone(),
        config_home: config_home.clone(),
        homedir: Some(user_home.clone()),
        config_path: None,
        deployment_path: None,
        schedule_preparation: None,
        environment: Default::default(),
        credential_names: Vec::new(),
        options: Default::default(),
    };
    areal_local_service::storage::write(&launch_dir.join("inputs.json"), &launch_inputs).unwrap();

    let host = Rc::new(host);
    host.gateway.workbench.set_test_source_and_options(
        &source_id,
        json!({
            "home": root.join("data"),
            "configHome": config_home,
            "userHome": user_home,
        }),
    );
    (host, source_id, alias, workspace)
}

async fn run_desktop_manage(host: &Rc<Host>, request: Value) -> Result<Value> {
    desktop_command(
        host,
        "local-desktop",
        "conn-1",
        &json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "method": "desktop.command",
            "params": {
                "command": "manage",
                "request": request,
            }
        }),
    )
    .await
}

fn fixture_server_status() -> Value {
    json!({
        "acceptingWork": true,
        "activeGoals": [],
        "activeTasks": 0,
        "activeTurns": [],
        "apiVersion": "areal.core.v1",
        "capacity": {
            "activeTurns": 0,
            "blobBytes": 0,
            "historyBytesPerThread": 0,
            "maxActiveTurns": 4,
            "maxThreads": 8,
            "threads": 0
        },
        "closed": false,
        "compactions": [],
        "configuration": Value::Null,
        "draining": false,
        "executionReady": true,
        "idleForMs": 0,
        "lifecycle": {
            "admission": "open",
            "executionOutcomes": { "uninspectedUnknown": 0 },
            "ifIdle": { "allowed": true, "reasons": [] },
            "settled": { "allowed": true, "reasons": [] },
            "version": 1
        },
        "pendingQueueItems": 0,
        "queues": [],
        "productVersion": "fixture",
        "readReady": true,
        "resources": [],
        "restartSafe": true,
        "runtime": Value::Null,
        "stateVersion": 1,
        "unresolvedTools": [],
        "workgroups": []
    })
}

#[tokio::test(flavor = "current_thread")]
async fn managed_server_results_bind_the_original_status_and_drain_operations() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let (host, source, alias, _) = test_host(&root.path().canonicalize().unwrap());
        let next = Rc::new(std::cell::RefCell::new(fixture_server_status()));
        let drain_calls = Rc::new(Cell::new(0));
        let (server, close) = start_mock_core(&host, {
            let next = next.clone();
            let calls = drain_calls.clone();
            move |method, params| match method {
                "initialize" => json!({}),
                "areal/server/status" => next.borrow().clone(),
                "areal/server/drain" => {
                    assert_eq!(params, &json!({"strategy":"ifIdle","timeoutMs":30000}));
                    calls.set(calls.get() + 1);
                    next.borrow().clone()
                }
                other => panic!("unexpected server RPC: {other}"),
            }
        }).await;
        let status = json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":"server"}});
        let drain = || json!({"method":"manage.command","commandId":uuid::Uuid::new_v4().to_string(),
            "params":{"sourceId":source,"projectId":alias,"operation":"serverDrain"}});
        let prep = uuid::Uuid::new_v4();
        let mut busy = fixture_server_status();
        busy["unresolvedTools"] = json!([{"kind":"hook","threadId":"thread","invocationId":"hook"}]);
        busy["resources"] = json!([{"kind":"taskPreparation","state":"running","count":1,"preparationId":prep.to_string()},
            {"kind":"workgroupPreparation","state":"preparing","count":2,"automatic":true}]);
        busy["lifecycle"]["settled"] = json!({"allowed":false,"reasons":[{"code":"resource","count":2}]});
        busy["lifecycle"]["ifIdle"] = busy["lifecycle"]["settled"].clone();
        busy["lifecycle"]["executionOutcomes"]["uninspectedUnknown"] = json!(1);
        busy["restartSafe"] = json!(false);
        next.replace(busy.clone());
        assert_eq!(backend_read(&host, "local", &status).await.unwrap(), busy);
        assert_eq!(run_desktop_manage(&host, json!({"projectId":alias,"operation":"server"})).await.unwrap(), busy);
        for (count, id) in [(0, json!(prep.to_string())), (2, json!(prep.to_string())), (1, json!(prep.simple().to_string())), (1, Value::Null)] {
            let mut invalid = busy.clone();
            invalid["resources"][0]["count"] = json!(count);
            invalid["resources"][0]["preparationId"] = id;
            next.replace(invalid);
            assert!(backend_read(&host, "local", &status).await.is_err());
        }
        let mut stopped = fixture_server_status();
        stopped["draining"] = json!(true);
        stopped["acceptingWork"] = json!(false);
        stopped["lifecycle"]["admission"] = json!("draining");
        stopped["resources"] = json!([{"kind":"hookWorkspace","state":"cleanupUnknown","threadId":"thread","turnId":"turn"}]);
        stopped["lifecycle"]["settled"] = json!({"allowed":false,"reasons":[{"code":"resource","count":1}]});
        stopped["lifecycle"]["ifIdle"] = stopped["lifecycle"]["settled"].clone();
        stopped["restartSafe"] = json!(false);
        next.replace(stopped.clone());
        let completed = backend_command(&host, "local", &drain()).await.unwrap();
        assert_eq!(completed["submissionUnknown"], false);
        assert_eq!(completed["receipt"], stopped);
        next.replace(json!({"data":[],"nextCursor":null}));
        assert!(backend_read(&host, "local", &status).await.is_err());
        let mut missing_ready = fixture_server_status();
        missing_ready.as_object_mut().unwrap().remove("readReady");
        next.replace(missing_ready);
        assert!(backend_read(&host, "local", &status).await.is_err());
        assert!(run_desktop_manage(&host, json!({"projectId":alias,"operation":"server"})).await.is_err());
        // 合法 Task 回执、完整的开放状态都不能冒充已经送出的 drain 成功。
        let mut open = fixture_server_status();
        open["acceptingWork"] = json!(true);
        next.replace(open.clone());
        // 桌面旧入口没有 commandId；给出原有不确定错误码，不产生可重放的伪身份。
        let direct = run_desktop_manage(&host, json!({"projectId":alias,"operation":"serverDrain"})).await.unwrap_err();
        let wire = crate::server::local_command_error(&direct);
        assert_eq!(wire["code"], "SUBMISSION_UNKNOWN");
        assert!(wire.get("commandId").is_none());
        let mut contradictory = open.clone();
        contradictory["draining"] = json!(true);
        contradictory["acceptingWork"] = json!(false);
        for unrelated in [json!({"accepted":true,"taskId":"other","runId":"other","revision":1}), open, contradictory] {
            next.replace(unrelated);
            let original = drain();
            let unknown = backend_command(&host, "local", &original).await.unwrap();
            assert_eq!(unknown["commandId"], original["commandId"]);
            assert_eq!(unknown["admissionState"], "accepted");
            assert_eq!(unknown["submissionUnknown"], true);
            assert!(unknown.get("receipt").is_none());
            let saved = crate::server::workbench_route::backend_receipt(&host, "local", original["commandId"].as_str().unwrap()).await.unwrap().unwrap();
            assert_eq!(saved["submissionUnknown"], true);
            assert_eq!(saved["commandId"], original["commandId"]);
            assert!(saved.get("receipt").is_none());
            let retry = backend_command(&host, "local", &original).await.unwrap();
            assert_eq!(retry, unknown);
        }
        assert_eq!(drain_calls.get(), 5);
        close();
        server.await.unwrap();
    }).await;
}

fn fixture_workgroup() -> Value {
    json!({
        "id": "wg-1",
        "candidatePath": "/tmp/cand",
        "recordPath": "/tmp/rec",
        "historyCount": 0,
        "verificationCount": 0,
        "record": {
            "attempts": 0,
            "conflicts": 0,
            "repairs": 0,
            "head": "abc123",
            "objective": "verify workgroup",
            "peakWorkers": 1,
            "planRevision": 1,
            "status": "running",
            "strategy": "single",
            "tasks": [],
            "version": 1,
            "wallSeconds": 0.1
        }
    })
}

fn fixture_plugin_detail() -> Value {
    json!({
        "admissionDigest": Value::Null,
        "catalogSource": Value::Null,
        "componentChoices": Value::Null,
        "componentSupport": Value::Null,
        "components": ["skill"],
        "description": "fixture plugin",
        "developmentLink": Value::Null,
        "diagnostics": [],
        "displayName": "Fixture",
        "enabled": true,
        "id": "fixture@local",
        "installed": true,
        "installedDigest": "digest-1",
        "installedSkills": [{ "id": "s1", "requiredTools": ["browser_v1"] }],
        "installedSourceDigest": "digest-1",
        "revision": 2,
        "status": {
            "state": "available",
            "nextAction": "none",
            "reason": Value::Null
        },
        "userConfiguration": {
            "fields": {
                "token": {
                    "definition": { "type": "string", "sensitive": true },
                    "configured": false
                },
                "note": {
                    "definition": { "type": "string", "sensitive": false },
                    "configured": false
                }
            }
        }
    })
}

async fn start_mock_core<F>(
    host: &Rc<Host>,
    mut handler: F,
) -> (tokio::task::JoinHandle<()>, Box<dyn Fn()>)
where
    F: FnMut(&str, &Value) -> Value + 'static,
{
    start_mock_core_rpc(host, move |method, params| Ok(handler(method, params))).await
}

async fn start_mock_core_rpc<F>(
    host: &Rc<Host>,
    mut handler: F,
) -> (tokio::task::JoinHandle<()>, Box<dyn Fn()>)
where
    F: FnMut(&str, &Value) -> Result<Value, Value> + 'static,
{
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let registration = host.slots.borrow()["project"].registration.clone();
    let service = areal_protocol::service::Service {
        identity: areal_protocol::service::Identity {
            protocol_version: 1,
            service_id: "fixture".into(),
            generation: "gen-1".into(),
            workspace: registration.workspace,
            data_dir: registration.data_dir,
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
    areal_local_service::storage::write(
        &service.auth_file,
        &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]}),
    )
    .unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.service = Some(service.clone());
        slot.state = "ready".into();
        let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
        slot.writer = Some(writer);
        slot.lifetime = Some(Rc::new(lifetime));
    }
    let server = tokio::task::spawn_local(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        while let Some(Ok(Message::Text(text))) = socket.next().await {
            let call: Value = serde_json::from_str(&text).unwrap();
            if call.get("id").is_none() {
                continue;
            }
            let method = call["method"].as_str().unwrap();
            let mut reply = json!({ "jsonrpc": "2.0", "id": call["id"] });
            match handler(method, &call["params"]) {
                Ok(value) => reply["result"] = value,
                Err(error) => reply["error"] = error,
            }
            socket
                .send(Message::Text(reply.to_string().into()))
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
    (server, close)
}

#[tokio::test(flavor = "current_thread")]
async fn native_archive_settles_only_definitive_core_rejections_without_replaying() {
    use crate::server::native_desktop::gateway;
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let (host, source, _, workspace) = test_host(&root.path().canonicalize().unwrap());
            let rejected = uuid::Uuid::new_v4().to_string();
            let unknown = uuid::Uuid::new_v4().to_string();
            let calls = Rc::new(RefCell::new(Vec::new()));
            let seen = calls.clone();
            let first = rejected.clone();
            let (server, close) = start_mock_core_rpc(&host, move |method, params| match method {
                "initialize" => Ok(json!({})),
                "areal/capabilities" => Ok(json!({"methodSemantics":{
                    "areal/plugin/importArchive":{"effect":"mutation","receipt":"management"}
                }})),
                "areal/plugin/importArchive" => {
                    let id = params["requestId"].as_str().unwrap();
                    seen.borrow_mut().push(id.to_owned());
                    let kind = if id == first { "rejected" } else { "admitted" };
                    Err(json!({
                        "code": -32000, "message": "service is busy",
                        "data": {"outcome": {"kind": kind}}
                    }))
                }
                other => panic!("unexpected mock core method: {other}"),
            })
            .await;
            let method = "plugins.importArchive";
            let import = |id: &str, revision: u64| {
                Box::pin(gateway(
                    &host,
                    "desktop",
                    method,
                    json!({
                        "commandId": id, "projectId": "project",
                        "path": workspace.join("plugin.zip"), "expectedRevision": revision
                    }),
                ))
            };
            let receipt = |id: &str| {
                Box::pin(gateway(
                    &host,
                    "lookup",
                    "native.receipt",
                    json!({"commandId":id}),
                ))
            };
            let expected = json!({"code":"COMMAND_FAILED","message":"service is busy"});
            let original = import(&rejected, 0).await.unwrap_err();
            assert_eq!(
                rejection(&original).as_ref(),
                Some(&expected),
                "{original:?}"
            );
            let scope = format!(
                "workbench-{}",
                areal_local_service::storage::digest(b"local-desktop")
            );
            let stored = host
                .journal
                .native_receipt(&scope, &rejected)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(stored["admissionState"], "rejected");
            assert_eq!(stored["submissionUnknown"], false);
            assert_eq!(stored["sourceId"], source);
            assert_eq!(stored["error"], expected);
            for result in [receipt(&rejected).await, import(&rejected, 0).await] {
                assert_eq!(rejection(&result.unwrap_err()).as_ref(), Some(&expected));
            }
            assert_eq!(
                import(&rejected, 1).await.unwrap_err().to_string(),
                "COMMAND_CONFLICT"
            );

            assert_eq!(
                import(&unknown, 0).await.unwrap_err().to_string(),
                "SUBMISSION_UNKNOWN"
            );
            let pending = receipt(&unknown).await.unwrap();
            assert_eq!(pending["admissionState"], "accepted");
            assert_eq!(pending["submissionUnknown"], true);
            assert_eq!(import(&unknown, 0).await.unwrap(), pending);
            assert_eq!(*calls.borrow(), [rejected, unknown]);
            close();
            server.abort();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn manage_reads_and_capabilities_run_without_node_backend() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let base = root.path().canonicalize().unwrap();
            let (host, source, alias, _workspace) = test_host(&base);

            assert_eq!(
                desktop_command_capability(&json!({"command":"manage","request":{"operation":"contextCompact"}})),
                Some("submit")
            );
            assert_eq!(
                desktop_command_capability(&json!({"command":"manage","request":{"operation":"executionCancel"}})),
                Some("interrupt")
            );
            assert_eq!(
                desktop_command_capability(&json!({"command":"manage","request":{"operation":"server"}})),
                None
            );

            let (server, close_core) = start_mock_core(&host, |method, params| match method {
                "initialize" => json!({}),
                "areal/task/list" => json!({ "data": [], "nextCursor": null }),
                "areal/capabilities" => json!({
                    "methods": [
                        "areal/plugin/list",
                        "areal/workgroup/start",
                        "areal/thread/observe",
                        "areal/thread/tools/attach"
                    ],
                    "features": {
                        "browserToolAttachment": true,
                        "computerToolAttachment": true,
                        "computerToolPreparation": true
                    },
                    "browserToolBundles": [{ "bundleId": "areal.browser.v1" }],
                    "desktopToolBundles": [{ "bundleId": "areal.computer.v1" }]
                }),
                "areal/server/status" => fixture_server_status(),
                "areal/workgroup/read" => {
                    assert_eq!(params["id"], "wg-1");
                    fixture_workgroup()
                }
                "areal/plugin/read" => {
                    let mut detail = fixture_plugin_detail();
                    if params["id"] == "computer@local" {
                        detail["id"] = json!("computer@local");
                        detail["installedSkills"] =
                            json!([{ "id": "s1", "requiredTools": ["browser_v1", "computer_v1"] }]);
                    } else {
                        assert_eq!(params["id"], "fixture@local");
                    }
                    detail
                }
                other => panic!("unexpected mock core method: {other}"),
            })
            .await;

            // manage.read RPCs
            let srv = backend_read(
                &host,
                "local",
                &json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":"server"}}),
            )
            .await
            .unwrap();
            assert_eq!(srv["apiVersion"], "areal.core.v1");

            let wg_rpc = backend_read(
                &host,
                "local",
                &json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":"workgroup","id":"wg-1"}}),
            )
            .await
            .unwrap();
            assert_eq!(wg_rpc["candidatePath"], "/tmp/cand");
            assert_eq!(wg_rpc["recordPath"], "/tmp/rec");

            let plugins_rpc = backend_read(
                &host,
                "local",
                &json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":"plugins"}}),
            )
            .await
            .unwrap();
            assert!(plugins_rpc["data"].is_array());

            // desktop.command "manage" capabilities, readiness, stripped workgroup, and pluginStore*
            assert_eq!(
                run_desktop_manage(&host, json!({"projectId":alias,"operation":"pluginCapabilities"}))
                    .await
                    .unwrap()["enabled"],
                true
            );
            assert_eq!(
                run_desktop_manage(&host, json!({"projectId":alias,"operation":"workgroupCapabilities"}))
                    .await
                    .unwrap()["enabled"],
                true
            );

            // Stale digest rejected
            assert!(
                run_desktop_manage(
                    &host,
                    json!({"projectId":alias,"operation":"pluginReadiness","id":"fixture@local","expectedDigest":"stale"})
                )
                .await
                .is_err()
            );

            // Headless (no desktop client PID) -> browser_v1 missing
            let headless = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"pluginReadiness","id":"fixture@local","expectedDigest":"digest-1"}),
            )
            .await
            .unwrap();
            assert_eq!(headless["available"], false);
            assert_eq!(headless["missingTools"], json!(["browser_v1"]));

            // Desktop owner connected -> browser_v1 deployed; computer_v1 removed so stays missing
            host.clients.borrow_mut().insert("desktop-1".into(), Some(12345));
            let desktop_ready = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"pluginReadiness","id":"fixture@local","expectedDigest":"digest-1"}),
            )
            .await
            .unwrap();
            assert_eq!(desktop_ready["available"], true);
            assert_eq!(desktop_ready["missingTools"], json!([]));
            let computer_missing = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"pluginReadiness","id":"computer@local","expectedDigest":"digest-1"}),
            )
            .await
            .unwrap();
            assert_eq!(computer_missing["available"], false);
            assert_eq!(computer_missing["missingTools"], json!(["computer_v1"]));
            host.clients.borrow_mut().remove("desktop-1");

            let wg_desktop = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"workgroup","id":"wg-1"}),
            )
            .await
            .unwrap();
            assert_eq!(wg_desktop["id"], "wg-1");
            assert!(wg_desktop.get("candidatePath").is_none());
            assert!(wg_desktop.get("recordPath").is_none());

            let snapshot = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"pluginStoreSnapshot"}),
            )
            .await
            .unwrap();
            assert_eq!(snapshot["runtimeObserved"], false);
            assert_eq!(snapshot["list"]["revision"], plugins_rpc["revision"]);

            let doctor = run_desktop_manage(
                &host,
                json!({"projectId":alias,"operation":"pluginStoreDoctor"}),
            )
            .await
            .unwrap();
            assert_eq!(doctor["runtimeObserved"], false);
            assert!(doctor["data"].is_array());

            close_core();
            server.abort();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn manage_mutations_artifacts_and_plugin_credentials_run_without_node_backend() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let base = root.path().canonicalize().unwrap();
            let (host, source, alias, workspace) = test_host(&base);

            let artifact_bytes = b"hello artifact\n";
            let artifact_sha = sha256_hex(artifact_bytes);
            let artifact_b64 = {
                use base64::{Engine, engine::general_purpose::STANDARD};
                STANDARD.encode(artifact_bytes)
            };
            let registered_credentials = Rc::new(RefCell::new(None));
            let reg_creds_cb = registered_credentials.clone();
            let saved_secret_ref = Rc::new(RefCell::new(None));
            let saved_ref_cb = saved_secret_ref.clone();
            let config_request_id = uuid::Uuid::new_v4().to_string();
            let original_config_request = config_request_id.clone();
            let clear_request_id = uuid::Uuid::new_v4().to_string();
            let original_clear_request = clear_request_id.clone();
            let config_writes = Rc::new(Cell::new(0));
            let config_writes_cb = config_writes.clone();
            let mut config_digest = None;
            let connected_plugin = Rc::new(Cell::new(false));
            let connected_cb = connected_plugin.clone();
            let wg_started = Rc::new(Cell::new(false));
            let wg_started_cb = wg_started.clone();
            let archive_count = Rc::new(AtomicUsize::new(0));
            let archive_cb = archive_count.clone();
            let ws_clone = workspace.clone();

            let (server, close_core) = start_mock_core(&host, move |method, params| match method {
                "initialize" => json!({}),
                "areal/task/list" => json!({ "data": [], "nextCursor": null }),
                "areal/capabilities" => json!({
                    "methodSemantics": {
                        "areal/thread/archive": { "effect": "mutation", "receipt": "management" },
                        "areal/workgroup/start": { "effect": "mutation", "receipt": "management" },
                        "areal/plugin/userConfig/set": { "effect": "mutation", "receipt": "management" },
                        "areal/plugin/auth/configure": { "effect": "mutation", "receipt": "management" }
                    },
                    "features": { "threadCreationJournal": { "binding": {
                        "identity": "desktop-owner",
                        "journalEpoch": "fixture-epoch",
                        "coreInstanceId": "fixture-core"
                    } } }
                }),
                "thread/read" => {
                    let tid = params["threadId"].as_str().unwrap();
                    let append = if tid == "draft-1" {
                        json!("AREAL_TASK_DRAFT_V1\nTime zone: UTC\n")
                    } else {
                        Value::Null
                    };
                    let mut options = json!({ "permissionPreset": "ask" });
                    if !append.is_null() {
                        options["appendInstructions"] = append;
                    }
                    json!({
                        "thread": {
                            "id": tid,
                            "sessionId": "session-1",
                            "cwd": ws_clone,
                            "conversation": { "kind": "ordinary", "policy": { "kind": "ordinaryV1" } },
                            "turns": [],
                            "desktop": { "configuration": { "revision": 1, "options": options } }
                        }
                    })
                }
                "areal/thread/archive" => {
                    archive_cb.fetch_add(1, Ordering::SeqCst);
                    json!({
                        "archived": true,
                        "history": "retained",
                        "receiptsRetained": true,
                        "threadId": params["threadId"]
                    })
                }
                "areal/plan/update" => json!({
                    "revision": 2,
                    "steps": params["steps"]
                }),
                "areal/server/gc" => json!({
                    "deletedBlobs": 1,
                    "reclaimedBytes": 64,
                    "retainedBytes": 0
                }),
                "areal/workgroup/artifact" => json!({
                    "head": "head-1",
                    "path": "out/file.txt",
                    "exists": true,
                    "bytes": artifact_bytes.len(),
                    "baseSha256": Value::Null,
                    "sha256": artifact_sha,
                    "executable": false,
                    "offset": 0,
                    "nextOffset": artifact_bytes.len(),
                    "dataBase64": artifact_b64,
                    "complete": true
                }),
                "areal/plugin/read" => fixture_plugin_detail(),
                "areal/plugin/credentials/register" => {
                    *reg_creds_cb.borrow_mut() = Some(params["credentials"].clone());
                    json!({})
                }
                "areal/plugin/userConfig/set" => {
                    config_writes_cb.set(config_writes_cb.get() + 1);
                    if params["requestId"] == original_clear_request {
                        assert_eq!(params["clearKeys"], json!(["token"]));
                        assert_eq!(params["values"], json!({}));
                        assert!(params.get("secrets").is_none());
                        return fixture_plugin_detail();
                    }
                    assert_eq!(params["requestId"], original_config_request);
                    config_digest = Some(areal_local_service::storage::digest(
                        &serde_json::to_vec(&params).unwrap(),
                    ));
                    assert_eq!(params["values"]["token"]["kind"], "secretRef");
                    *saved_ref_cb.borrow_mut() =
                        params["values"]["token"]["value"].as_str().map(str::to_owned);
                    fixture_plugin_detail()
                }
                "areal/plugin/mcp/list" => json!({
                    "data":[{"pluginId":"fixture@local","installedDigest":"digest-1",
                        "state":if connected_cb.get() {"connected"} else {"disconnected"},
                        "servers":[{"serverId":"fixture-server"}]}]
                }),
                "areal/plugin/auth/configure" => {
                    assert_eq!(params["expectedDigest"], "digest-1");
                    assert_eq!(params["server"], "fixture-server");
                    assert!(params.get("credentials").is_none());
                    assert!(!params.to_string().contains("synthetic-auth-secret"));
                    json!({"configuration":params["configuration"]})
                }
                "areal/workgroup/start" => {
                    wg_started_cb.set(true);
                    fixture_workgroup()
                }
                "areal/request/read" => {
                    if params["requestId"] == original_config_request {
                        json!({
                            "data": [{
                                "requestId": original_config_request,
                                "method": "areal/plugin/userConfig/set",
                                "status": "completed",
                                "identity": "desktop-owner",
                                "digest": config_digest.as_ref().unwrap(),
                                "result": fixture_plugin_detail()
                            }]
                        })
                    } else if wg_started_cb.get() {
                        json!({
                            "data": [{
                                "requestId": params["requestId"],
                                "method": "areal/workgroup/start",
                                "status": "completed",
                                "identity": "desktop-owner",
                                "result": fixture_workgroup()
                            }]
                        })
                    } else {
                        json!({ "data": [] })
                    }
                }
                other => panic!("unexpected mock core method: {other}"),
            })
            .await;

            // 1. manage.command archive + planUpdate + serverGc
            let archive_cmd = uuid::Uuid::new_v4().to_string();
            let archived = backend_command(
                &host,
                "local",
                &json!({
                    "method": "manage.command",
                    "commandId": archive_cmd,
                    "params": {
                        "sourceId": source,
                        "projectId": alias,
                        "operation": "archive",
                        "threadId": "t-1"
                    }
                }),
            )
            .await
            .unwrap();
            assert_eq!(archived["receipt"]["archived"], true);
            assert_eq!(archive_count.load(Ordering::SeqCst), 1);

            let plan_cmd = uuid::Uuid::new_v4().to_string();
            let plan = backend_command(
                &host,
                "local",
                &json!({
                    "method": "manage.command",
                    "commandId": plan_cmd,
                    "params": {
                        "sourceId": source,
                        "projectId": alias,
                        "operation": "planUpdate",
                        "threadId": "t-1",
                        "expectedRevision": 1,
                        "steps": [{ "id": "s1", "status": "pending", "text": "do work" }]
                    }
                }),
            )
            .await
            .unwrap();
            assert_eq!(plan["receipt"]["revision"], 2);

            let gc_cmd = uuid::Uuid::new_v4().to_string();
            let gc = backend_command(
                &host,
                "local",
                &json!({
                    "method": "manage.command",
                    "commandId": gc_cmd,
                    "params": {
                        "sourceId": source,
                        "projectId": alias,
                        "operation": "serverGc"
                    }
                }),
            )
            .await
            .unwrap();
            assert_eq!(gc["receipt"]["deletedBlobs"], 1);

            // 2. workgroupArtifactStatus -> workgroupApplyArtifact -> external edit conflict
            let st1 = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "workgroupArtifactStatus",
                    "id": "wg-1",
                    "path": "out/file.txt",
                    "head": "head-1"
                }),
            )
            .await
            .unwrap();
            assert_eq!(st1["state"], "ready");

            let applied = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "workgroupApplyArtifact",
                    "id": "wg-1",
                    "path": "out/file.txt",
                    "head": "head-1"
                }),
            )
            .await
            .unwrap();
            assert_eq!(applied["state"], "matches");
            assert_eq!(
                std::fs::read(workspace.join("out/file.txt")).unwrap(),
                artifact_bytes
            );

            std::fs::write(workspace.join("out/file.txt"), b"external change\n").unwrap();
            let conflict_status = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "workgroupArtifactStatus",
                    "id": "wg-1",
                    "path": "out/file.txt",
                    "head": "head-1"
                }),
            )
            .await
            .unwrap();
            assert_eq!(conflict_status["state"], "conflict");
            assert!(
                run_desktop_manage(
                    &host,
                    json!({
                        "projectId": alias,
                        "operation": "workgroupApplyArtifact",
                        "id": "wg-1",
                        "path": "out/file.txt",
                        "head": "head-1"
                    })
                )
                .await
                .is_err()
            );
            assert_eq!(
                std::fs::read(workspace.join("out/file.txt")).unwrap(),
                b"external change\n"
            );

            // 3. pluginUserConfigSave stores secret in isolated vault + registers credential
            let cfg_res = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "pluginUserConfigSave",
                    "requestId": config_request_id,
                    "id": "fixture@local",
                    "expectedRevision": 2,
                    "expectedDigest": "digest-1",
                    "values": { "note": { "kind": "string", "value": "hello" } },
                    "secrets": { "token": "secret-token-value" }
                }),
            )
            .await
            .unwrap();
            assert_eq!(cfg_res["id"], "fixture@local");
            let query = |mutation: &str, request_id: &str| {
                json!({
                    "projectId": alias,
                    "operation": "pluginSubmission",
                    "mutation": mutation,
                    "requestId": request_id
                })
            };
            let recovered = run_desktop_manage(
                &host,
                query("pluginUserConfigSave", &config_request_id),
            )
            .await
            .unwrap();
            assert_eq!(recovered["confirmed"], true);
            assert_eq!(recovered["result"]["id"], cfg_res["id"]);
            assert!(run_desktop_manage(&host, query("pluginSetup", &config_request_id)).await.is_err());
            let unknown = run_desktop_manage(
                &host,
                query("pluginUserConfigSave", &uuid::Uuid::new_v4().to_string()),
            )
            .await
            .unwrap();
            assert_eq!(unknown["confirmed"], false);
            assert_eq!(config_writes.get(), 1);
            let secret_ref = saved_secret_ref.borrow().clone().unwrap();
            assert_eq!(
                registered_credentials.borrow().as_ref().unwrap()[&secret_ref],
                "secret-token-value"
            );
            let registered = registered_credentials.borrow().clone();
            let clear = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "pluginUserConfigSave",
                    "requestId": clear_request_id,
                    "id": "fixture@local",
                    "expectedRevision": 2,
                    "expectedDigest": "digest-1",
                    "values": {},
                    "clearKeys": ["token"]
                }),
            )
            .await
            .unwrap();
            assert_eq!(clear["id"], cfg_res["id"]);
            assert_eq!(config_writes.get(), 2);
            assert_eq!(*registered_credentials.borrow(), registered);

            let auth_request = json!({
                "projectId":alias, "operation":"pluginAuthCredential",
                "id":"fixture@local", "server":"fixture-server",
                "expectedDigest":"digest-1", "configuration":{},
                "credentials":{"clientSecret":"synthetic-auth-secret"}
            });
            let mut stale = auth_request.clone();
            stale["expectedDigest"] = json!("stale");
            assert!(run_desktop_manage(&host, stale).await.is_err());
            connected_plugin.set(true);
            assert!(run_desktop_manage(&host, auth_request.clone()).await.is_err());
            assert_eq!(registered_credentials.borrow().as_ref().unwrap()[&secret_ref], "secret-token-value");
            connected_plugin.set(false);
            let authenticated = run_desktop_manage(&host, auth_request).await.unwrap();
            let auth_ref = authenticated["configuration"]["clientSecretRef"].as_str().unwrap();
            assert_eq!(registered_credentials.borrow().as_ref().unwrap()[auth_ref], "synthetic-auth-secret");

            // 4. workgroupStart + workgroupSubmission
            let wg_req_id = uuid::Uuid::new_v4().to_string();
            let started = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "workgroupStart",
                    "requestId": wg_req_id,
                    "plan": { "objective": "obj", "tasks": [] },
                    "workers": 1,
                    "admission": {}
                }),
            )
            .await
            .unwrap();
            assert_eq!(started["id"], "wg-1");
            assert!(started.get("candidatePath").is_none());

            let recovered = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "workgroupSubmission",
                    "requestId": wg_req_id
                }),
            )
            .await
            .unwrap();
            assert_eq!(recovered["confirmed"], true);
            assert_eq!(recovered["workgroupId"], "wg-1");
            assert_eq!(recovered["planRevision"], 1);

            // 5. Task-draft thread rejects goalCreate
            let goal_err = run_desktop_manage(
                &host,
                json!({
                    "projectId": alias,
                    "operation": "goalCreate",
                    "threadId": "draft-1",
                    "expectedRevision": 0,
                    "objective": "should reject"
                }),
            )
            .await
            .unwrap_err();
            assert_eq!(
                goal_err.downcast_ref::<crate::wire::Error>().unwrap().code,
                "COMMAND_FAILED"
            );

            close_core();
            server.abort();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_resource_inspection_uses_current_core_and_redacts_process_arguments() {
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let base=temp.path().canonicalize().unwrap();
        let (host,source,alias,workspace)=test_host(&base);
        let (server,close)=start_mock_core(&host,|method,_params| match method {
            "initialize"=>json!({}),
            "areal/capabilities"=>json!({"methods":[],"features":{}}),
            "areal/server/status"=>{let mut status=fixture_server_status();status["resources"]=json!([{"threadId":"thread","id":"process"}]);status["runtime"]=json!({"runtimeEpoch":"runtime"});status["lifecycle"]["ifIdle"]["allowed"]=json!(false);status},
            "areal/process/list"=>json!({"data":[{"id":"process","runtimeEpoch":"runtime","state":"running","argv":["/bin/sh","synthetic-secret-argument"],"cleanupConfirmed":false}]}),
            "areal/task/list"=>json!({"data":[],"nextCursor":null}),
            other=>panic!("unexpected inspection RPC {other}"),
        }).await;
        let (revision,mut journal)=host.journal.native_snapshot("project").await.unwrap();
        let creation=uuid::Uuid::new_v4().to_string();
        let other_creation=uuid::Uuid::new_v4().to_string();
        journal["pending"]=json!([
            {"method":"areal/process/start","params":{"requestId":uuid::Uuid::new_v4().to_string(),"threadId":"thread","argv":["synthetic-pending-secret"]}},
            {"method":"areal/thread/start","params":{"requestId":creation,"text":"synthetic-creation-body"},"operation":{"requestId":creation,"method":"areal/thread/start","target":{"kind":"project"}}},
            {"method":"areal/thread/start","params":{"requestId":other_creation},"operation":{"requestId":creation,"method":"areal/thread/start","target":{"kind":"project"}}}
        ]);
        host.journal.native_replace("project",revision,journal.clone()).await.unwrap();
        let value=host.gateway.workbench.resources.command(&host,&source,&json!({"operation":"inspect","includeTasks":true})).await.unwrap();
        assert_eq!(value[0]["projectId"],alias);assert_eq!(value[0]["root"],json!(workspace));
        assert_eq!(value[0]["observation"],"known");assert_eq!(value[0]["restartSafe"],false);
        assert_eq!(value[0]["resources"][0]["executable"],"/bin/sh");
        assert!(!value.to_string().contains("synthetic-secret-argument"));
        assert!(!value.to_string().contains("synthetic-pending-secret"));
        assert!(!value.to_string().contains("synthetic-creation-body"));
        assert_eq!(value[0]["pendingRequests"][0]["threadId"],"thread");
        assert_eq!(value[0]["pendingRequests"][1],json!({"awaitingResponse":false,"creationRequestId":creation}));
        assert_eq!(value[0]["pendingRequests"][2],json!({"awaitingResponse":false}));
        assert_eq!(host.journal.native_snapshot("project").await.unwrap().1["pending"],journal["pending"]);
        close();server.await.unwrap();
        let stopped=host.gateway.workbench.resources.command(&host,&source,&json!({"operation":"inspect"})).await.unwrap();
        assert_eq!(stopped[0]["observation"],"unavailable");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn manage_read_does_not_wake_stopped_or_idle_stopping_project() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let base = temp.path().canonicalize().unwrap();
            let (host, source, alias, _workspace) = test_host(&base);

            // 1. 已空闲停止的项目：背景 manage.read（skills / pluginMcp）不得触发 project.ensure 唤醒。
            for op in ["skills", "pluginMcp"] {
                let err = backend_read(
                    &host,
                    "local",
                    &json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":op}}),
                )
                .await
                .unwrap_err();
                assert_eq!(err.to_string(), "RESOURCE_UNAVAILABLE", "stopped project read {op}");
            }
            assert_eq!(host.slots.borrow()["project"].state, "stopped");

            // 2. 正在执行 ifIdle 空闲回收的项目：manage.read 必须立即拒绝，不得等待 live_idle_stop 后重启。
            let (tx, _rx) = tokio::sync::watch::channel(false);
            {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "stopping".into();
                slot.live_idle_stop = Some(crate::server::LiveIdleStop {
                    request_id: "idle-stop-req".into(),
                    service_generation: "gen-1".into(),
                    done: std::rc::Rc::new(tx),
                });
            }
            let read_result = tokio::time::timeout(
                std::time::Duration::from_millis(500),
                backend_read(
                    &host,
                    "local",
                    &json!({"method":"manage.read","params":{"sourceId":source,"projectId":alias,"operation":"skills"}}),
                ),
            )
            .await
            .expect("manage.read must not block on live_idle_stop");
            assert_eq!(read_result.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
            assert_eq!(host.slots.borrow()["project"].state, "stopping");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn system_terminal_profile_cache_hits_and_invalidates_on_file_update() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let kitty_dir = home.join(".config/kitty");
    std::fs::create_dir_all(&kitty_dir).unwrap();
    let kitty_conf = kitty_dir.join("kitty.conf");
    std::fs::write(&kitty_conf, "font_family JetBrains Mono\n").unwrap();

    let first = resolve_system_terminal_profile(&home).await;
    assert_eq!(first.0.as_deref(), Some("JetBrains Mono"));

    let cached = resolve_system_terminal_profile(&home).await;
    assert_eq!(cached.0.as_deref(), Some("JetBrains Mono"));

    // 修改配置文件长度，确认元数据戳失效并重新解析。
    std::fs::write(&kitty_conf, "font_family Maple Mono NF CN\n").unwrap();
    let updated = resolve_system_terminal_profile(&home).await;
    assert_eq!(updated.0.as_deref(), Some("Maple Mono NF CN"));
}

#[test]
fn native_operation_translations_have_downstream_handlers() {
    use crate::server::{NATIVE_METHODS, native_desktop::translated_operation};
    use areal_protocol::host::{LocalDesktopResourceParams, WorkbenchManageCommandParams};
    let core: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-core-v1.json")).unwrap();
    let translations = NATIVE_METHODS
        .iter()
        .filter_map(|&name| translated_operation(name).map(|op| (name, op)))
        .collect::<std::collections::BTreeMap<_, _>>();
    let mut covered = 0;
    for (op, target) in [
        ("start", "areal/side/start"),
        ("create", "areal/side/create"),
        ("send", "areal/turn/start"),
        ("close", "areal/side/close"),
        ("list", "areal/conversation/list"),
        ("context", "areal/side/context/read"),
        ("recover", "areal/request/read"),
        ("openOwned", ""),
        ("closeOwned", ""),
    ] {
        assert_eq!(translations[format!("side.{op}").as_str()], op);
        if !target.is_empty() {
            assert!(core["requests"][target].is_object(), "{target}");
        }
        covered += 1;
    }
    let status = translations["resources.status"];
    serde_json::from_value::<LocalDesktopResourceParams>(json!({"operation":status})).unwrap();
    assert_eq!(status, "status");
    let archive = translations["plugins.importArchive"];
    let (method, fields) = journaled_mutation_spec(archive).unwrap();
    assert_eq!(method, "areal/plugin/importArchive");
    assert_eq!(fields, ["path", "expectedRevision"]);
    assert!(core["requests"][method].is_object());
    assert!(
        serde_json::from_value::<WorkbenchManageCommandParams>(json!({
            "operation":archive, "sourceId":"host", "projectId":"project",
            "path":"/plugin.zip", "expectedRevision":0,
        }))
        .is_err()
    );
    assert_eq!(translations.len(), covered + 2, "新增转换必须核对下游入口");
}
