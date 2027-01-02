use super::*;
use std::time::Duration;

#[tokio::test(flavor = "current_thread")]
async fn native_host_rejects_the_retired_backend_start() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let (host, input, _) = resumable_host(root.path().canonicalize().unwrap().as_path());
        let (client, server) = tokio::net::UnixStream::pair().unwrap();
        let server = tokio::task::spawn_local(crate::server::connection_loop(host.clone(), server));
        let mut client = tokio::io::BufReader::new(client);
        for (id, method, params, expected) in [
            ("hello", "hello", json!({"authToken":host.token,"protocolVersions":[1],"capabilities":[]}), None),
            ("retired", "backend.ensure", serde_json::to_value(input).unwrap(), Some("methodNotFound")),
            ("probe", "backend.status", json!({}), None),
        ] {
            crate::wire::write(client.get_mut(), &json!({"version":1,"id":id,"method":method,"params":params})).await.unwrap();
            let response = crate::wire::read(&mut client).await.unwrap().unwrap();
            assert_eq!(response["id"], id);
            assert_eq!(response["error"]["code"].as_str(), expected);
            if id == "probe" {
                assert_eq!(response["result"], json!({"hostId":host.identity.host_id,"generation":host.identity.generation,"owned":false,"service":null}));
            }
        }
        assert!(!host.home.join("workbench/backend-launch.json").exists());
        drop(client);
        server.await.unwrap().unwrap();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn task_rejection_is_recovered_for_original_workbench_command() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, input, source) = resumable_host(&root);
        host.slots.borrow_mut().get_mut("project").unwrap().registration.source =
            crate::ProjectSource::Gui { profile: input.profile.clone(), legacy_project_id: "logical".into() };
        host.gateway.workbench.test_source(&source);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let registration = host.slots.borrow()["project"].registration.clone();
        let service = areal_protocol::service::Service {
            identity: areal_protocol::service::Identity { protocol_version: 1, service_id: "fixture".into(), generation: "first".into(), workspace: registration.workspace, data_dir: registration.data_dir, config_fingerprint: "fixture".into() },
            owner: Some(host.owner()), endpoint: format!("ws://{}/", listener.local_addr().unwrap()), web_url: String::new(), auth_file: host.home.join("core-auth.json"), log_file: host.home.join("core.log"), host_pid: 1, core_pid: 2, state: areal_protocol::service::State::Ready,
        };
        areal_local_service::storage::write(&service.auth_file, &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]})).unwrap();
        let gate = host.slots.borrow()["project"].gate.clone();
        let _guard = gate.write().await;
        { let mut slots = host.slots.borrow_mut(); let slot = slots.get_mut("project").unwrap(); slot.service = Some(service.clone()); slot.state = "ready".into(); let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap(); slot.writer = Some(writer); slot.lifetime = Some(Rc::new(lifetime)); }
        let count = Rc::new(std::cell::Cell::new(0)); let observed = count.clone();
        let server = tokio::task::spawn_local(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let call: Value = serde_json::from_str(&text).unwrap();
                if call.get("id").is_none() { continue; }
                let response = match call["method"].as_str().unwrap() {
                    "initialize" => json!({"id":call["id"],"result":{}}),
                    "areal/conversation/list" | "areal/work/overview" => json!({"id":call["id"],"result":{"data":[],"nextCursor":null}}),
                    "areal/task/stopRun" => { observed.set(observed.get()+1); if call["params"]["taskId"] == "lost" { break; } json!({"id":call["id"],"error":{"code":-32009,"message":"private","data":{"outcome":{"kind":"rejected"}}}}) },
                    method => panic!("unexpected {method}"),
                };
                socket.send(Message::Text(response.to_string().into())).await.unwrap();
            }
        });
        let close = host.schedules.connections.connect_test_core(host.clone(), "project", service).await.unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        let request = json!({"method":"manage.command","commandId":command,"params":{"sourceId":source,"projectId":"logical","operation":"taskStopRun","taskId":"task","expectedRevision":9,"expectedRunId":"run"}});
        for _ in 0..2 {
            let error = backend_command(&host, "local", &request).await.unwrap_err();
            assert_eq!(super::super::task_catalog::task_rejection_response(&error).unwrap()["coreCode"], -32009);
        }
        assert_eq!(count.get(), 1);
        let mut changed = request.clone(); changed["params"]["expectedRevision"] = json!(10);
        assert_eq!(backend_command(&host, "local", &changed).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
        let mut foreign = request.clone(); foreign["params"]["sourceId"] = json!("different-source");
        assert_eq!(backend_command(&host, "local", &foreign).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
        assert!(backend_receipt(&host, "local", &command).await.unwrap_err().downcast_ref::<super::super::task_catalog::TaskRejection>().is_some());
        let mut lost = request.clone(); lost["commandId"] = json!(uuid::Uuid::new_v4().to_string()); lost["params"]["taskId"] = json!("lost");
        let unknown = backend_command(&host, "local", &lost).await.unwrap();
        assert_eq!(unknown["submissionUnknown"], true);
        assert_eq!(backend_command(&host, "local", &lost).await.unwrap(), unknown);
        assert_eq!(count.get(), 2);
        close(); server.abort();
    }).await;
}

// 来源校验与持久化使用隔离资料库。
fn resumable_host(root: &Path) -> (Rc<Host>, Ensure, String) {
    let mut host = crate::server::schedules::tests::fixture(root);
    host.bin = root.join("target/debug");
    for path in [host.bin.clone(), root.join("profile"), root.join("data")] {
        areal_local_service::storage::private_dir(&path).unwrap();
    }
    std::fs::write(host.bin.join("areal"), "").unwrap();
    let source = crate::workbench_owner::Source {
        profile: root.join("profile"),
        core_home: root.join("data"),
        legacy_service_home: root.join("legacy"),
    };
    if source.core_home.join("providers.json").exists() {
        host.registry.publication_fixture(&source, &[], false);
    } else {
        host.registry.register_fixture(&source);
    }
    let source_id = host
        .registry
        .navigation_source_id(&source.profile)
        .unwrap()
        .unwrap();
    let input = Ensure {
        profile: source.profile.clone(),
        options: json!({
            "binary":host.bin.join("areal"),"home":source.core_home,"guiProfile":source.profile,"hostHome":host.home,"userHome":root,
            "configHome":root.join(".areal"),
        }),
    };
    (Rc::new(host), input, source_id)
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_catalog_reads_blocked_import_by_current_navigation_alias() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let (host, _, source) = resumable_host(&root);
    host.gateway.workbench.test_source(&source);
    let profile = root.join("other-profile");
    storage::private_dir(&profile).unwrap();
    {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.registration.source = crate::ProjectSource::Gui {
            profile,
            legacy_project_id: "imported".into(),
        };
        slot.state = "failed".into();
    }
    bind_cli_fixture_store(&host);
    let data = host.slots.borrow()["project"].registration.data_dir.clone();
    super::super::task_catalog::tests::publish_daily(&data).await;
    let shell = host.read_models.shell(&host).await.unwrap();
    let binding = &shell
        .navigation
        .iter()
        .find(|n| n.source_id == source)
        .unwrap()
        .bindings[0];
    assert!(!binding.owned);
    assert_ne!(binding.alias, "project");
    let mut desktop =
        crate::server::gateway_owner::LocalSession::new(host.clone(), "desktop".into()).unwrap();
    let mut request = json!({"id":"read","method":"tasks.read","params":{"operation":"observe","projectId":binding.alias,"requestId":"req","viewEpoch":1}});
    let result = desktop.request(&request).await.unwrap();
    assert_eq!(result["owners"][0]["source"], "published");
    assert_eq!(result["data"][0]["id"], "daily");
    assert_eq!(result["data"][0]["projectId"], binding.alias);
    assert_eq!(result["requestId"], "req");
    request["params"]["operation"] = json!("list");
    assert_eq!(
        desktop.request(&request).await.unwrap()["data"][0]["id"],
        "daily"
    );
    request["params"]["sourceId"] = json!(source);
    assert!(desktop.request(&request).await.is_err());
    assert!(
        super::super::task_catalog::resolve_project(&host, &request["params"])
            .await
            .is_err()
    );
    request["params"] = json!({"operation":"observe"});
    assert_eq!(
        desktop.request(&request).await.unwrap()["data"][0]["projectId"],
        binding.alias
    );
    assert_eq!(host.slots.borrow()["project"].state, "failed");
    assert!(host.slots.borrow()["project"].service.is_none());
}

fn bind_cli_fixture_store(host: &Host) {
    let registration = &host.slots.borrow()["project"].registration;
    storage::private_dir(&registration.data_dir).unwrap();
    storage::write(
        &registration.data_dir.join("service-workspace"),
        &registration.workspace,
    )
    .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn refreshed_cli_navigation_routes_sessions_and_tasks_to_the_registered_project() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (host, _, source) = resumable_host(&root);
            bind_cli_fixture_store(&host);
            let id = uuid::Uuid::new_v4().to_string();
            let mut slot = host.slots.borrow_mut().remove("project").unwrap();
            slot.registration.source = crate::ProjectSource::Cli;
            slot.registration.project_id = id.clone();
            host.slots.borrow_mut().insert(id.clone(), slot);
            let shell = host.read_models.shell(&host).await.unwrap();
            let binding = shell
                .navigation
                .iter()
                .find(|nav| nav.source_id == source)
                .unwrap()
                .bindings
                .iter()
                .find(|b| b.project_id == id)
                .unwrap();
            assert_eq!(binding.alias, id);
            let request =
                json!({"sourceId":source,"projectId":binding.alias,"threadId":"existing-thread"});
            let scope = super::super::session_commands::resolve_project_scope(
                &host, &source, &request, false, false,
            )
            .await
            .unwrap();
            let listed = super::super::task_catalog::read(&host, "local", &request)
                .await
                .unwrap();
            assert_eq!(listed["errors"], json!([]));
            assert_eq!(listed["owners"][0]["projectId"], id);
            assert_eq!(scope.canonical_id, id);
            assert_eq!(
                super::super::task_catalog::resolve_project(&host, &request)
                    .await
                    .unwrap(),
                id
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn unused_subscription_reads_do_not_initialize_credentials() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, _, source) = resumable_host(&root);
            let connection = crate::server::ConnectionGuard {
                host: host.clone(),
                id: "subscription-read".into(),
            };
            for _ in 0..2 {
                let state = host
                    .subscription_dispatch(
                        "subscription.read",
                        json!({"sourceId":source}),
                        &connection,
                    )
                    .await
                    .unwrap();
                assert_eq!(state["state"], "signed_out");
                assert_eq!(state["owner"], "legacy");
                assert_eq!(state["accountRevision"], 0);
                assert_eq!(state["transportRevision"], 0);
                assert_eq!(state["accounts"], json!([]));
                assert!(state["endpoint"].is_null());
            }
            assert!(
                host.registry
                    .vault
                    .subscription_owner(&source)
                    .unwrap()
                    .is_none()
            );
            assert!(!host.home.join("host/subscription-operations").exists());
        })
        .await;
}

#[test]
fn gui_environment_credentials_are_limited_to_configured_non_vault_names() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join(".areal");
    std::fs::create_dir(&home).unwrap();
    std::fs::write(
        home.join("config.toml"),
        r#"schema_version=1
[model]
catalog_version=1
provider="ordinary"
name="fixture"
[model.providers.ordinary]
name="ordinary"
endpoint="http://127.0.0.1:1/v1/chat/completions"
protocol="chat-completions"
api_key_env="FIXTURE_MODEL_API_KEY"
models=[{id="fixture",enabled=true}]
[model.providers.saved]
name="saved"
endpoint="http://127.0.0.1:1/v1/chat/completions"
protocol="chat-completions"
api_key_env="AREAL_CREDENTIAL_saved"
models=[{id="saved",enabled=true}]
[trajectory]
headers_env="FIXTURE_FEEDBACK_HEADERS"
"#,
    )
    .unwrap();
    let options = json!({"home":root.path(), "userHome":root.path(), "configHome":home});
    let names = environment_credential_names(&options).unwrap();
    assert_eq!(
        names.into_iter().collect::<Vec<_>>(),
        vec!["FIXTURE_FEEDBACK_HEADERS", "FIXTURE_MODEL_API_KEY"]
    );
    let configured = std::fs::read_to_string(home.join("config.toml")).unwrap();
    std::fs::write(
        home.join("config.toml"),
        configured.replace("FIXTURE_FEEDBACK_HEADERS", "AREAL_CREDENTIAL_saved"),
    )
    .unwrap();
    assert_eq!(
        environment_credential_names(&options)
            .unwrap()
            .into_iter()
            .collect::<Vec<_>>(),
        vec!["FIXTURE_MODEL_API_KEY"]
    );
}

#[test]
fn inactive_desktop_does_not_persist_environment_credentials() {
    let temp = tempfile::tempdir().unwrap();
    let (host, _, source) = resumable_host(&temp.path().canonicalize().unwrap());
    assert!(
        host.gateway
            .workbench
            .environment_credentials(&source)
            .is_empty()
    );
    assert!(!host.home.join("workbench/backend-launch.json").exists());
}

#[tokio::test(flavor = "current_thread")]
async fn worktree_progress_reads_the_original_record_without_reconciling_setup() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            fixture_options(
                &host,
                &host
                    .registry
                    .navigation_source_id(&input.profile)
                    .unwrap()
                    .unwrap(),
                input.options.clone(),
                None,
            )
            .unwrap();
            let requests = root.join("data/worktree-requests");
            storage::private_dir(&requests).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let path = requests.join(format!("{id}.json"));
            let original = json!({
                "requestId":id,"projectId":"logical","state":"settingUp","recordRevision":4,
                "setup":{"status":"running","requestId":"original-setup"}
            });
            storage::write(&path, &original).unwrap();
            let saved = std::fs::read(&path).unwrap();
            let mut request = json!({"method":"worktree.read","params":{
                "sourceId":source,"projectId":"logical","operation":"worktreeRead",
                "requestId":id,"snapshotOnly":true,
            }});
            for _ in 0..2 {
                assert_eq!(
                    backend_read(&host, "web:fixture", &request).await.unwrap(),
                    original
                );
                assert_eq!(std::fs::read(&path).unwrap(), saved);
            }
            request["params"]["projectId"] = json!("different");
            assert_eq!(
                backend_read(&host, "web:fixture", &request)
                    .await
                    .unwrap_err()
                    .to_string(),
                "FORBIDDEN"
            );
            assert_eq!(std::fs::read(&path).unwrap(), saved);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_catalog_reads_restore_saved_source_without_starting_workbench() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            bind_cli_fixture_store(&host);
            fixture_options(
                &host,
                &host
                    .registry
                    .navigation_source_id(&input.profile)
                    .unwrap()
                    .unwrap(),
                input.options.clone(),
                None,
            )
            .unwrap();

            assert_eq!(
                host.gateway.workbench.active_source().as_ref(),
                Some(&source)
            );
            for (method, operation) in [
                ("tasks.read", "list"),
                ("worktree.read", "worktreeList"),
                ("providers.read", "list"),
            ] {
                let request =
                    json!({"method":method,"params":{"sourceId":source,"operation":operation}});
                let value = backend_read(&host, "web:fixture", &request).await.unwrap();
                if method == "tasks.read" {
                    assert_eq!(value["data"], json!([]));
                    assert_eq!(value["errors"], json!([]));
                    assert_eq!(value["hasMore"], false);
                } else if method == "worktree.read" {
                    assert_eq!(value["projects"], json!([]));
                    assert_eq!(value["settings"]["branchPrefix"], "areal");
                } else {
                    assert!(value["data"].is_array());
                    assert_eq!(value["application"]["kind"], "saved");
                    assert!(
                        value["definitions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|row| row["id"] == "custom-compatible")
                    );
                    assert!(value.get("credentials").is_none());
                }
                assert_eq!(host.gateway.workbench.active_source(), Some(source.clone()));
                let mut forged = request;
                forged["params"]["sourceId"] = json!("forged");
                assert_eq!(
                    backend_read(&host, "web:fixture", &forged)
                        .await
                        .unwrap_err()
                        .to_string(),
                    "FORBIDDEN"
                );
            }
            assert!(host.gateway.workbench.utility_options(&source).is_ok());
            assert!(!root.join("data/service.json").exists());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_task_receipt_read_uses_original_desktop_principal() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            fixture_options(&host, &source, input.options, None).unwrap();
            let request_id = uuid::Uuid::new_v4().to_string();
            let scope = format!("tasks-{}", storage::digest(b"local-desktop"));
            let (revision, mut journal) = host.journal.native_snapshot(&scope).await.unwrap();
            journal["outcomes"][&request_id] = json!({
                "method":"tasks.command",
                "receipt":{"threadId":"task-draft-thread","turnId":"accepted-turn"}
            });
            host.journal
                .native_replace(&scope, revision, journal)
                .await
                .unwrap();
            let request = json!({"method":"tasks.read","params":{
                "sourceId":source,"operation":"receipt","projectId":"project","requestId":request_id
            }});
            let result = backend_read(&host, "local-desktop", &request)
                .await
                .unwrap();
            assert_eq!(
                result,
                json!({
                    "requestId":request_id,"submissionUnknown":false,
                    "receipt":{"threadId":"task-draft-thread","turnId":"accepted-turn"}
                })
            );
            assert_eq!(
                backend_read(&host, "different-local-principal", &request)
                    .await
                    .unwrap()["submissionUnknown"],
                true
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn cold_native_provider_read_restores_the_persisted_launch() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            fixture_options(&host, &source, input.options, None).unwrap();
            assert!(!host.home.join("workbench/backend-launch.json").exists());
            // 重建 Host，只有磁盘记录，不保留 Supervisor 内存状态。
            let (host, input, _) = resumable_host(&root);
            fixture_options(&host, &source, input.options, None).unwrap();
            let request =
                json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
            let result = backend_read(&host, "web:fixture", &request).await.unwrap();
            assert_eq!(result["projects"], json!([]));
            assert_eq!(result["application"]["kind"], "saved");
            let mut forged = request.clone();
            forged["params"]["sourceId"] = json!("forged");
            assert_eq!(
                backend_read(&host, "web:fixture", &forged)
                    .await
                    .unwrap_err()
                    .to_string(),
                "FORBIDDEN"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_gui_source_worktree_profile_keeps_native_admission_and_identity() {
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, input, source) = resumable_host(&root);
        host.slots.borrow_mut().get_mut("project").unwrap().registration.source =
            crate::ProjectSource::Gui { profile:input.profile.clone(), legacy_project_id:"logical".into() };
        host.gateway.workbench.test_source(&source);
        assert_eq!(super::super::plugins::backend_project_id(&host,"logical").unwrap(),"project");
        assert_eq!(super::super::plugins::backend_project_id(&host,"other").unwrap_err().to_string(),"RESOURCE_UNAVAILABLE");
        let home=super::super::library_store::source_home(&host,&source).unwrap();
        let creation=uuid::Uuid::new_v4().to_string();
        areal_local_service::storage::private_dir(&home.join("worktree-requests")).unwrap();
        areal_local_service::storage::write(&home.join("worktree-requests").join(format!("{creation}.json")),
            &json!({"requestId":creation,"projectId":"logical","state":"ready","threadId":"original-thread","record":{"directory":root.join("workspace")}})).unwrap();
        let command=uuid::Uuid::new_v4().to_string();
        let request=json!({"method":"worktree.command","commandId":command,"params":{"sourceId":source,"projectId":"logical","operation":"worktreeOpen","requestId":uuid::Uuid::new_v4().to_string(),"worktreeRequestId":creation,"agentProfile":{"id":"areal-standard","revision":"resources-existing"}}});
        let mut old_params=request["params"].clone();
        old_params.as_object_mut().unwrap().remove("agentProfile");
        assert_eq!(serde_json::to_value(serde_json::from_value::<areal_protocol::host::LocalWorktreeCommandInput>(old_params.clone()).unwrap()).unwrap(),
            serde_json::to_value(serde_json::from_value::<areal_protocol::host::WorkbenchWorktreeCommandParams>(old_params).unwrap()).unwrap());
        let receipt=backend_command(&host,"local",&request).await.unwrap();
        assert_eq!(receipt["submissionUnknown"],false);
        assert_eq!(receipt["receipt"]["threadId"],"original-thread");
        assert_eq!(backend_command(&host,"local",&request).await.unwrap(),receipt);
        let mut changed=request.clone();
        changed["params"]["agentProfile"]["revision"]=json!("different-revision");
        assert_eq!(backend_command(&host,"local",&changed).await.unwrap_err().to_string(),"COMMAND_CONFLICT");
        let mut foreign=request.clone();
        foreign["commandId"]=json!(uuid::Uuid::new_v4().to_string());
        foreign["params"]["sourceId"]=json!("foreign-source");
        assert_eq!(backend_command(&host,"local",&foreign).await.unwrap_err().to_string(),"FORBIDDEN");
        assert!(backend_receipt(&host,"local",foreign["commandId"].as_str().unwrap()).await.unwrap().is_none());
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap_err().to_string(),"INVALID_PARAMS");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_project_picker_registers_once_without_node_and_fences_source() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temporary = tempfile::tempdir().unwrap();
            let root = temporary.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let workspace = root.join("browser-project");
            storage::private_dir(&workspace).unwrap();
            let attachment = crate::server::workbench_route::fixture_options(
                &host,
                &source,
                input.options,
                None,
            )
            .unwrap();
            assert_eq!(attachment["binary"], json!(host.bin.join("areal")));
            let mut local = crate::server::gateway_owner::LocalSession::new(
                host.clone(),
                "web-project-picker".into(),
            )
            .unwrap();
            let request =
                json!({"id":"project","method":"worktree.project.add","params":{"root":workspace}});
            let original = local.request(&request).await.unwrap();
            assert_eq!(local.request(&request).await.unwrap(), original);
            let alias = original["projectId"].as_str().unwrap();
            let projects =
                super::super::worktree_catalog::saved_projects(&root.join("data")).unwrap();
            assert_eq!(projects.iter().filter(|row| row["id"] == alias).count(), 1);
            let mut foreign = request;
            foreign["params"]["sourceId"] = json!("other-source");
            assert_eq!(
                local.request(&foreign).await.unwrap_err().to_string(),
                "FORBIDDEN"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_catalog_reads_configuration_without_opening_credentials() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let (mut host, input, source) = resumable_host(&root);
    let vault = crate::vault::Vault::isolated_files(&host.home);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = vault;
    let reference = "AREAL_CREDENTIAL_catalog_fixture";
    host.registry
        .vault
        .dispatch(
            "vault.replace",
            json!({
                "requestId":uuid::Uuid::new_v4().to_string(),
                "expectedGeneration":host.identity.generation,
                "slot":{"kind":"providerCredential","sourceId":source,"reference":reference},
                "expectedRevision":0,"value":"synthetic-secret"
            }),
            &host.identity.generation,
            &host.registry,
        )
        .unwrap();
    host.registry.vault.dispatch("vault.replace", json!({
        "requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,
        "slot":{"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_obsolete"},
        "expectedRevision":0,"value":"synthetic-obsolete-secret"
    }), &host.identity.generation, &host.registry).unwrap();
    std::fs::create_dir(root.join(".areal")).unwrap();
    std::fs::write(root.join(".areal/config.toml"), format!(
        "schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='http://example.invalid/v1/responses'\nprotocol='responses'\napi_key_env='{reference}'\n"
    )).unwrap();
    let started = std::time::Instant::now();
    let result = crate::server::workbench_utility::execute_with_options(
        &host,
        &source,
        json!({"operation":"modelsCatalog"}),
        input.options.clone(),
    )
    .await
    .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_millis(300));
    assert_eq!(result["data"][0]["id"], "fixture");
    assert_eq!(result["credentialStates"]["fixture"], "checking");
    assert_eq!(result["credentialSources"]["fixture"], "stored");
    assert!(!result.to_string().contains("synthetic-secret"));
    eprintln!("provider catalog elapsed: {:?}", started.elapsed());
    let execution = crate::server::workbench_utility::execute_with_options(
        &host,
        &source,
        json!({"operation":"modelsRead"}),
        input.options,
    )
    .await
    .unwrap();
    assert_eq!(
        execution["snapshot"]["credentialStates"]["fixture"],
        "available"
    );
    assert!(
        !execution["snapshot"]
            .to_string()
            .contains("synthetic-secret")
    );
    assert_eq!(execution["credentials"]["references"], json!([reference]));
    assert_eq!(
        execution["credentials"]["values"][reference],
        "synthetic-secret"
    );
    assert_eq!(execution["credentials"]["errors"], json!({}));
}

#[tokio::test(flavor = "current_thread")]
async fn provider_catalog_isolates_unreadable_entries_and_corrupt_slot_metadata() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let (mut host, input, source) = resumable_host(&root);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = crate::vault::Vault::isolated_files(&host.home);
    let vault = &host.registry.vault;
    let mut config = "schema_version=1\n[model]\nprovider='healthy'\nname='m'\n".to_owned();
    for id in ["healthy", "broken"] {
        let reference = format!("AREAL_CREDENTIAL_{id}");
        let slot = json!({"kind":"providerCredential","sourceId":source,"reference":reference});
        vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"slot":slot,"expectedRevision":0,"value":format!("synthetic-{id}")}), &host.identity.generation, &host.registry).unwrap();
        config.push_str(&format!("[model.providers.{id}]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\napi_key_env='{reference}'\n"));
    }
    std::fs::create_dir(root.join(".areal")).unwrap();
    std::fs::write(root.join(".areal/config.toml"), config).unwrap();
    let (path, state) = storage::json_records(&host.home.join("host/vault-slots"), false)
        .unwrap()
        .into_iter()
        .map(|path| {
            let state: Value = storage::read(&path).unwrap();
            (path, state)
        })
        .find(|(_, state)| state["slot"]["reference"] == "AREAL_CREDENTIAL_broken")
        .unwrap();
    let entry = host
        .home
        .join("host/vault")
        .join(format!("{}.json", state["entryId"].as_str().unwrap()));
    std::fs::remove_file(&entry).unwrap();
    std::fs::create_dir(&entry).unwrap();
    for code in ["storageLocked", "envelopeCorrupted"] {
        if code == "envelopeCorrupted" {
            storage::write_bytes(&path, b"{").unwrap();
        }
        vault.invalidate_provider_reads();
        let read = super::super::workbench_utility::execute_with_options(
            &host,
            &source,
            json!({"operation":"modelsRead"}),
            input.options.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            read["credentials"]["errors"],
            json!({"AREAL_CREDENTIAL_broken":code})
        );
        assert_eq!(
            read["credentials"]["values"],
            json!({"AREAL_CREDENTIAL_healthy":"synthetic-healthy"})
        );
        assert_eq!(read["snapshot"]["credentialStates"]["healthy"], "available");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn provider_execution_reports_authorization_failure_without_losing_catalog() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let (mut host, input, source) = resumable_host(&root);
    let vault = crate::vault::Vault::isolated_files(&host.home);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = vault;
    let reference = "AREAL_CREDENTIAL_catalog_fixture";
    host.registry
        .vault
        .dispatch(
            "vault.replace",
            json!({
                "requestId":uuid::Uuid::new_v4().to_string(),
                "expectedGeneration":host.identity.generation,
                "slot":{"kind":"providerCredential","sourceId":source,"reference":reference},
                "expectedRevision":0,"value":"synthetic-secret"
            }),
            &host.identity.generation,
            &host.registry,
        )
        .unwrap();
    host.registry.vault.dispatch("vault.replace", json!({
        "requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,
        "slot":{"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_obsolete"},
        "expectedRevision":0,"value":"synthetic-obsolete-secret"
    }), &host.identity.generation, &host.registry).unwrap();
    std::fs::create_dir(root.join(".areal")).unwrap();
    std::fs::write(root.join(".areal/config.toml"), format!(
        "schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='http://example.invalid/v1/responses'\nprotocol='responses'\napi_key_env='{reference}'\n"
    )).unwrap();
    let started = std::time::Instant::now();
    let result = crate::server::workbench_utility::execute_with_options(
        &host,
        &source,
        json!({"operation":"modelsCatalog"}),
        input.options.clone(),
    )
    .await
    .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_millis(300));
    assert_eq!(result["data"][0]["id"], "fixture");
    assert_eq!(result["credentialStates"]["fixture"], "checking");
    assert_eq!(result["credentialSources"]["fixture"], "stored");
    assert!(!result.to_string().contains("synthetic-secret"));
    eprintln!("provider catalog elapsed: {:?}", started.elapsed());
    host.registry
        .vault
        .read_failure
        .set(Some("storageAuthorizationRequired"));
    let execution = crate::server::workbench_utility::execute_with_options(
        &host,
        &source,
        json!({"operation":"modelsRead"}),
        input.options,
    )
    .await
    .unwrap();
    assert_eq!(execution["snapshot"]["data"][0]["id"], "fixture");
    assert_eq!(execution["credentials"]["references"], json!([reference]));
    assert_eq!(execution["credentials"]["values"], json!({}));
    assert_eq!(
        execution["credentials"]["errors"][reference],
        "storageAuthorizationRequired"
    );
    assert!(!execution.to_string().contains("synthetic-secret"));
}

#[tokio::test(flavor = "current_thread")]
async fn provider_catalog_publishes_credential_checks_and_rechecks_in_flight() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();

        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(root.join(".areal/config.toml"), "schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://api.openai.com/v1/responses'\nprotocol='responses'\napi_key_env='AREAL_CREDENTIAL_fixture'\n[model.providers.raw]\nendpoint='https://example.invalid/custom/'\nprotocol='responses'\n").unwrap();
        let registration = host.slots.borrow()["project"].registration.clone();
        let launch = crate::LaunchInputs {
            workspace:registration.workspace.clone(), cwd:registration.workspace, config_home:host.home.clone(),
            homedir:Some(root.clone()), config_path:None, deployment_path:None, schedule_preparation:None,
            environment:Default::default(), credential_names:vec![], options:Default::default(),
        };
        let launch_path = host.home.join("host/launch").join(storage::digest(b"project")).join("inputs.json");
        storage::private_dir(launch_path.parent().unwrap()).unwrap();
        storage::write(&launch_path, &launch).unwrap();
        let slot = json!({"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_fixture"});
        let replace = |revision, value|host.registry.vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"slot":slot,"expectedRevision":revision,"value":value}), &host.identity.generation,&host.registry).unwrap();
        replace(0, json!("synthetic-provider-secret"));
        let request = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
        let mut changes = host.changes.subscribe();
        let initial = backend_read(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(initial["credentialStates"]["fixture"], "checking");
        assert_eq!(initial["projects"][0]["projectId"], "project");
        assert_eq!(initial["data"][0]["baseUrl"], "https://api.openai.com/v1");
        let raw = initial["data"].as_array().unwrap().iter().find(|row|row["id"]=="raw").unwrap();
        assert_eq!(raw["baseUrl"], "https://example.invalid/custom/");
        let first_revision = host.gateway.workbench.provider_revision(&host, &source).unwrap();
        tokio::time::timeout(Duration::from_secs(5),changes.changed()).await.unwrap().unwrap();
        let ready = backend_read(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(ready["credentialStates"]["fixture"], "available");
        assert_eq!(ready["refreshing"], false);
        assert_ne!(host.gateway.workbench.provider_revision(&host, &source).unwrap(), first_revision);
        assert!(!ready.to_string().contains("synthetic-provider-secret"));
        let ready_revision = host.gateway.workbench.provider_revision(&host, &source).unwrap();
        host.registry.vault.read_failure.set(Some("storageTimeout"));
        let mut recheck = request.clone();
        recheck["params"]["recheck"] = json!(true);
        assert_eq!(backend_read(&host,"web:fixture",&recheck).await.unwrap()["refreshing"],true);
        tokio::time::timeout(Duration::from_secs(5),changes.changed()).await.unwrap().unwrap();
        assert_eq!(backend_read(&host,"web:fixture",&request).await.unwrap()["credentialErrors"]["fixture"],"storageTimeout");
        host.registry.vault.read_failure.set(None);
        backend_read(&host,"web:fixture",&recheck).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5),changes.changed()).await.unwrap().unwrap();
        assert_eq!(backend_read(&host,"web:fixture",&request).await.unwrap()["credentialStates"]["fixture"],"available");
        let vault = &host.registry.vault;
        let gate = vault.hold_slot_for_test(&serde_json::from_value(slot.clone()).unwrap()).await;
        vault.read_failure.set(Some("storageTimeout"));
        vault.read_failure_once.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(backend_read(&host,"web:fixture",&recheck).await.unwrap()["refreshing"],true);
        tokio::task::yield_now().await;
        assert_eq!(backend_read(&host,"web:fixture",&recheck).await.unwrap()["refreshing"],true);
        drop(gate);
        tokio::time::timeout(Duration::from_secs(5),changes.changed()).await.unwrap().unwrap();
        let refreshed = backend_read(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(refreshed["credentialStates"]["fixture"],"available");
        assert_eq!(refreshed["credentialErrors"],json!({}));
        assert!(!vault.read_failure_once.load(std::sync::atomic::Ordering::SeqCst));
        vault.read_failure.set(None);
        replace(1, Value::Null);
        let checking = backend_read(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(checking["credentialStates"]["fixture"], "checking");
        assert_ne!(host.gateway.workbench.provider_revision(&host, &source).unwrap(), ready_revision);
        tokio::time::timeout(Duration::from_secs(5),changes.changed()).await.unwrap().unwrap();
        let missing = backend_read(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(missing["credentialStates"]["fixture"], "unavailable");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_provider_settings_import_legacy_configuration_once_without_node() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            storage::private_dir(&root.join("data")).unwrap();
            storage::write(
                &root.join("data/providers.json"),
                &json!({"data":[{
            "id":"old","name":"Imported provider","baseUrl":"https://example.invalid/custom/",
            "protocol":"responses","enabled":true,"parameters":{},
            "models":[{"id":"fixture","enabled":true,"parameters":{}}]
        }],"retired":[]}),
            )
            .unwrap();
            let (host, input, source) = resumable_host(&root);
            fixture_options(
                &host,
                &host
                    .registry
                    .navigation_source_id(&input.profile)
                    .unwrap()
                    .unwrap(),
                input.options.clone(),
                None,
            )
            .unwrap();

            let request =
                json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
            let first = backend_read(&host, "web:fixture", &request).await.unwrap();
            assert!(
                first["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|provider| provider["id"] == "old")
            );
            let mut update = first.clone();
            update["data"] = json!([]);
            let options = host.gateway.workbench.utility_options(&source).unwrap();
            let inputs = super::super::workbench_utility::inputs(&options).unwrap();
            let current = areal_config::models::read(&inputs, &[]).unwrap();
            areal_config::models::write(
                &inputs,
                areal_config::models::ModelConfigurationUpdate {
                    expected_revision: current.revision,
                    data: vec![],
                    default_model: None,
                },
                &[],
            )
            .unwrap();
            let second = backend_read(&host, "web:fixture", &request).await.unwrap();
            assert!(
                !second["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|provider| provider["id"] == "old")
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn upgrade_v17_provider_import_keeps_healthy_siblings_and_current_config() {
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        storage::private_dir(&root.join("data")).unwrap();
        storage::private_dir(&root.join(".areal")).unwrap();
        let path = root.join(".areal/config.toml");
        std::fs::write(&path, "schema_version=1\n[model.providers.present]\nname='Current'\nendpoint='https://example.invalid/responses'\nprotocol='responses'\n").unwrap();
        let provider = |id:&str| json!({"id":id,"name":id,"baseUrl":"https://example.invalid/v1",
            "protocol":"responses","enabled":true,"parameters":{},"models":[]});
        let mut unknown = provider("unknown");
        unknown["protocol"]=json!("invalid");
        let mut missing = provider("missing");
        missing.as_object_mut().unwrap().remove("baseUrl");
        let mut bad = provider("bad");
        bad["name"]=json!("");
        let saved=json!({"data":[provider("first"),unknown,missing,bad,provider("last")]});
        let original = root.join("data/providers.json");
        storage::write(&original,&saved).unwrap();
        let (host, mut input, source) = resumable_host(&root);
        input.options["config"]=json!(path);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        let list=json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
        for _ in 0..2 {
            let result=backend_read(&host,"web:fixture",&list).await.unwrap();
            let mut ids=result["data"].as_array().unwrap().iter().map(|row|row["id"].as_str().unwrap()).collect::<Vec<_>>();
            ids.sort();
            assert_eq!(ids,["first","last","present"]);
        }
        assert_eq!(storage::read::<Value>(&original).unwrap(),saved);
        assert!(root.join("data/model-config-migrations.json").exists());
        assert!(crate::fault_events::snapshot().iter().any(|e|e.code=="savedProviderCorrupt" && e.quarantined));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_provider_import_preserves_conflicting_current_configuration() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        storage::private_dir(&root.join("data")).unwrap();
        storage::write(&root.join("data/providers.json"), &json!({"data":[{
            "id":"old","name":"Saved name","baseUrl":"https://example.invalid/v1",
            "protocol":"responses","enabled":true,"parameters":{},"models":[]
        }]})).unwrap();
        storage::private_dir(&root.join(".areal")).unwrap();
        let path = root.join(".areal/config.toml");
        let original = "schema_version=1\n[model.providers.old]\nname='Current name'\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\n";
        std::fs::write(&path, original).unwrap();
        let (host, input, source) = resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        let error = backend_read(&host,"web:fixture",&json!({"method":"providers.read",
            "params":{"sourceId":source,"operation":"list"}})).await.unwrap_err();
        assert!(error.to_string().contains("conflicts with current model configuration"));
        assert_eq!(std::fs::read_to_string(path).unwrap(), original);
        assert!(!root.join("data/model-config-migrations.json").exists());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_configuration_writes_do_not_start_node_and_preserve_original_receipts() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        host.slots.borrow_mut().get_mut("project").unwrap().registration.source =
            crate::ProjectSource::Gui { profile: input.profile.clone(), legacy_project_id: "logical".into() };
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();

        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(root.join(".areal/config.toml"), "schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/custom/'\nprotocol='responses'\napi_key_env='CLI_FIXTURE_KEY'\nmodels=[{id='fixture'}]\n").unwrap();
        let list = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
        let initial = backend_read(&host,"web:fixture",&list).await.unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        let save = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,
            "operation":"saveAndApply","expectedRevision":initial["revision"],
            "provider":{"id":"fixture","name":" Renamed ","baseUrl":"https://example.invalid/custom/","protocol":"responses",
                "models":[{"id":" fixture ","enabled":true,"parameters":{"serviceTier":"default","contextWindowTokens":500000,"maxOutputTokens":12000},"reportedContextWindowTokens":64000,
                    "capabilities":{"tools":false,"vision":true,"reasoning":false}}],"enabled":true,"parameters":{"serviceTier":"fast"}}}});
        // 模型配置保存不应被其他项目的执行状态或生命周期锁阻塞。
        let gate = host.slots.borrow()["project"].gate.clone();
        let _busy = gate.write().await;
        let saved = backend_command(&host,"web:fixture",&save).await.unwrap();
        assert_eq!(saved["submissionUnknown"],false);
        assert_eq!(saved["receipt"]["data"][0]["name"],"Renamed");
        assert_ne!(saved["receipt"]["revision"],initial["revision"]);
        assert_eq!(saved["receipt"]["data"][0]["parameters"]["serviceTier"],"fast");
        assert_eq!(saved["receipt"]["data"][0]["models"][0]["parameters"]["serviceTier"],"default");
        assert_eq!(saved["receipt"]["data"][0]["models"][0]["reportedContextWindowTokens"],64000);
        assert_eq!(saved["receipt"]["data"][0]["models"][0]["capabilities"],json!({"tools":false,"vision":true,"reasoning":false}));
        assert_eq!(backend_command(&host,"web:fixture",&save).await.unwrap(),saved);
        let (_, intents) = host.journal.native_snapshot(&format!("model-configuration-{}",storage::digest(b"project"))).await.unwrap();
        assert_eq!(intents["outcomes"][&command]["method"],"host/modelConfiguration/intent");
        let current = backend_read(&host,"web:fixture",&list).await.unwrap();
        assert_eq!(current["data"][0]["baseUrl"],"https://example.invalid/custom/");
        assert_eq!(current["data"][0]["apiKeyEnv"],"CLI_FIXTURE_KEY");
        for invalid_window in [json!(0),json!(2_000_001),json!(1.5)] {
            let mut invalid = save.clone();
            invalid["commandId"] = json!(uuid::Uuid::new_v4().to_string());
            invalid["params"]["expectedRevision"] = current["revision"].clone();
            invalid["params"]["provider"]["models"][0]["reportedContextWindowTokens"] = invalid_window;
            assert_eq!(backend_command(&host,"web:fixture",&invalid).await.unwrap_err().to_string(),"INVALID_PARAMS");
            assert_eq!(backend_read(&host,"web:fixture",&list).await.unwrap()["revision"],current["revision"]);
        }
        let mut missing_key = save.clone();
        missing_key["commandId"] = json!(uuid::Uuid::new_v4().to_string());
        missing_key["params"]["expectedRevision"] = current["revision"].clone();
        missing_key["params"]["provider"].as_object_mut().unwrap().remove("id");
        missing_key["params"]["authentication"] = json!("apiKey");
        assert_eq!(backend_command(&host,"web:fixture",&missing_key).await.unwrap_err().to_string(),"PROVIDER_CREDENTIAL_REQUIRED");
        assert!(host.registry.vault.provider_references(&source).unwrap().is_empty());
        let mut stale = save.clone();
        stale["commandId"] = json!(uuid::Uuid::new_v4().to_string());
        assert_eq!(backend_command(&host,"web:fixture",&stale).await.unwrap_err().to_string(),"TARGET_CHANGED");
        assert_eq!(backend_receipt(&host,"web:fixture",stale["commandId"].as_str().unwrap()).await.unwrap_err().to_string(),"TARGET_CHANGED");
        let select = json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),
            "params":{"sourceId":source,"operation":"defaultAndApply","expectedRevision":current["revision"],
                "model":{"providerId":"fixture","modelId":"fixture"}}});
        let selected = backend_command(&host,"web:fixture",&select).await.unwrap();
        assert_eq!(selected["receipt"]["defaultModel"],json!({"providerId":"fixture","modelId":"fixture"}));
        let mut with_key = save.clone();
        with_key["commandId"] = json!(uuid::Uuid::new_v4().to_string());
        with_key["params"]["expectedRevision"] = selected["receipt"]["revision"].clone();
        with_key["params"]["authentication"] = json!("apiKey");
        with_key["params"]["apiKey"] = json!("synthetic-native-provider-secret");
        let keyed = backend_command(&host,"web:fixture",&with_key).await.unwrap();
        assert_eq!(backend_command(&host,"web:fixture",&with_key).await.unwrap(),keyed);
        assert!(!keyed.to_string().contains("synthetic-native-provider-secret"));
        assert!(!std::fs::read_to_string(root.join(".areal/config.toml")).unwrap().contains("synthetic-native-provider-secret"));
        let references = host.registry.vault.provider_references(&source).unwrap();
        assert_eq!(references.len(),1);
        let key = host.registry.vault.dispatch_async("vault.read", json!({"slot":{
            "kind":"providerCredential","sourceId":source,"reference":references.first().unwrap()},"interactionAllowed":false}),
            &host.identity.generation,&host.registry).await.unwrap();
        assert_eq!(key["value"],"synthetic-native-provider-secret");
        host.gateway.workbench.desktop.connect("reveal");
        let reveal_key=|p|async { crate::server::native_desktop::request(&host,"reveal","providers.revealKey",p,&mut None).await };
        let reveal = json!({"ownerNonce":"reveal","expectedGeneration":host.identity.generation,
            "id":"fixture","expectedRevision":keyed["receipt"]["revision"]});
        assert_eq!(reveal_key(reveal.clone()).await.unwrap()["apiKey"],
            "synthetic-native-provider-secret");
        let mut stale_reveal = reveal.clone();
        stale_reveal["expectedRevision"] = initial["revision"].clone();
        assert_eq!(reveal_key(stale_reveal).await.unwrap_err().to_string(),"TARGET_CHANGED");
        let mut other_profile = reveal.clone();
        other_profile["profile"] = json!(root.join("other-profile"));
        assert_eq!(reveal_key(other_profile).await.unwrap_err().to_string(),"FORBIDDEN");
        let mut wrong_generation = reveal;
        wrong_generation["expectedGeneration"] = json!("stale");
        assert!(reveal_key(wrong_generation).await.is_err());
        let mut conflict = with_key.clone();
        conflict["params"]["apiKey"] = json!("changed-secret");
        assert_eq!(backend_command(&host,"web:fixture",&conflict).await.unwrap_err().to_string(),"COMMAND_CONFLICT");
        let journal = host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"web:fixture"))).await.unwrap().1;
        assert!(!journal.to_string().contains("synthetic-native-provider-secret"));
        let remove = json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),
            "params":{"sourceId":source,"operation":"removeAndApply","expectedRevision":keyed["receipt"]["revision"],"id":"fixture"}});
        let removed = backend_command(&host,"web:fixture",&remove).await.unwrap();
        assert!(removed["receipt"]["data"].as_array().unwrap().is_empty());
        assert!(removed["receipt"]["defaultModel"].is_null());
        assert!(host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"web:fixture"))).await.unwrap().1["pending"].as_array().unwrap().is_empty());
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_write_preserves_desired_configuration_when_core_wakes_during_vault_storage() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        let blocked = std::sync::Arc::new(tokio::sync::Notify::new());
        let signal = blocked.clone();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let released = std::sync::Mutex::new(released);
        let mut vault = crate::vault::Vault::isolated_files(&host.home);
        vault.before_write = Some(std::sync::Arc::new(move || {
            signal.notify_one();
            let _ = released.lock().unwrap().recv();
        }));
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = vault;
        host.slots.borrow_mut().get_mut("project").unwrap().registration.source =
            crate::ProjectSource::Gui { profile: input.profile.clone(), legacy_project_id: "logical".into() };
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        std::fs::create_dir(root.join(".areal")).unwrap();
        let config = root.join(".areal/config.toml");
        std::fs::write(&config,"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture'}]\n").unwrap();
        let initial = backend_read(&host,"web:fixture",&json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}})).await.unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        let request = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,
            "operation":"save","expectedRevision":initial["revision"],"authentication":"apiKey","apiKey":"synthetic-racing-secret",
            "provider":{"id":"fixture","name":"Changed","baseUrl":"https://example.invalid/v1","protocol":"responses","models":[{"id":"fixture"}]}}});
        let writing = { let host = host.clone(); tokio::task::spawn_local(async move {
            backend_command(&host,"web:fixture",&request).await
        }) };
        tokio::time::timeout(Duration::from_secs(5),blocked.notified()).await.unwrap();
        host.slots.borrow_mut().get_mut("project").unwrap().state = "starting".into();
        release.send(()).unwrap();
        let saved = writing.await.unwrap().unwrap();
        assert_eq!(saved["submissionUnknown"], false);
        assert_eq!(saved["receipt"]["data"][0]["name"], "Changed");
        assert_ne!(saved["receipt"]["application"]["kind"], "applied");
        assert_eq!(backend_receipt(&host,"web:fixture",&command).await.unwrap().unwrap()["receipt"]["revision"], saved["receipt"]["revision"]);
        let desired = backend_read(&host,"web:fixture",&json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}})).await.unwrap();
        assert_eq!(desired["revision"], saved["receipt"]["revision"]);
        assert_eq!(desired["data"][0]["name"], "Changed");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn online_provider_save_commits_desired_configuration_without_waiting_for_core() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        host.slots.borrow_mut().get_mut("project").unwrap().registration.source =
            crate::ProjectSource::Gui { profile: input.profile.clone(), legacy_project_id: "logical".into() };
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();

        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(root.join(".areal/config.toml"),"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture'}]\n").unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        let initial = super::super::workbench_utility::models_catalog(&host,&source,&input.options).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let registration = host.slots.borrow()["project"].registration.clone();
        let service = areal_protocol::service::Service {
            identity: areal_protocol::service::Identity { protocol_version:1,service_id:"online-fixture".into(),generation:"generation".into(),
                workspace:registration.workspace,data_dir:registration.data_dir,config_fingerprint:"fixture".into() },
            owner:Some(host.owner()),endpoint:format!("ws://{}/",listener.local_addr().unwrap()),web_url:String::new(),
            auth_file:host.home.join("online-auth.json"),log_file:host.home.join("online-core.log"),host_pid:1,core_pid:2,state:areal_protocol::service::State::Ready,
        };
        storage::write(&service.auth_file,&json!({"principals":[{"id":"desktop-owner","token":"fixture"}]})).unwrap();
        { let mut slots = host.slots.borrow_mut(); let slot = slots.get_mut("project").unwrap();slot.state="ready".into();slot.service=Some(service.clone()); }
        let (received, mut requests) = tokio::sync::mpsc::unbounded_channel();
        let server = tokio::task::spawn_local(async move {
            let (stream,_) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request:Value = serde_json::from_str(&text).unwrap();
                if request["method"] == "initialize" {
                    socket.send(Message::Text(json!({"id":request["id"],"result":{}}).to_string().into())).await.unwrap();
                } else if request.get("id").is_some() {
                    received.send(request).unwrap();
                    // 已连接 Core 的应用证明一直未返回；保存不能等它，也不能伪称已经应用。
                }
            }
        });
        let close = host.schedules.connections.connect_test_core(host.clone(),"project",service).await.unwrap();
        let request = json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{"sourceId":source,
            "operation":"save","expectedRevision":initial["revision"],"provider":{"id":"fixture","name":"New desired",
                "baseUrl":"https://example.invalid/v1","protocol":"responses","models":[{"id":"fixture"}]}}});
        let saved = tokio::time::timeout(Duration::from_secs(1),backend_command(&host,"web:fixture",&request)).await
            .expect("desired save cannot wait for execution preparation or a Core reply").unwrap();
        assert_eq!(saved["submissionUnknown"],false);
        assert_eq!(saved["receipt"]["data"][0]["name"],"New desired");
        assert_ne!(saved["receipt"]["application"]["kind"],"applied");
        assert_eq!(tokio::time::timeout(Duration::from_secs(5),requests.recv()).await.unwrap().unwrap()["method"],"areal/server/modelConfiguration/read");
        close();server.abort();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_discovery_uses_native_transport_without_node_or_secret_receipts() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, input, source) = resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::task::spawn_local(async move {
            let (mut stream,_) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let mut bytes = [0;4096];let n = stream.read(&mut bytes).await.unwrap();assert!(n>0);
                request.extend_from_slice(&bytes[..n]);
                if request.windows(4).any(|b|b==b"\r\n\r\n") { break; }
                assert!(request.len()<16384);
            }
            let text = String::from_utf8(request).unwrap();
            assert!(text.starts_with("GET /v1/models HTTP/1.1\r\n"));
            assert!(text.to_ascii_lowercase().contains("authorization: bearer synthetic-discovery-secret"));
            let body = json!({"data":[{"id":"fixture","context_window":64000},
                {"id":"echo-synthetic-discovery-secret"},{"id":"fixture","context_window":64000},
                {"id":"other","context_window":2_000_001}]}).to_string();
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).as_bytes()).await.unwrap();
        });
        let command = uuid::Uuid::new_v4().to_string();
        let request = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,"operation":"discover",
            "connection":{"baseUrl":base,"protocol":"responses","credential":{"kind":"draft","value":"synthetic-discovery-secret"}}}});
        let receipt = backend_command(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(receipt["submissionUnknown"],false);
        assert_eq!(receipt["receipt"],json!({"models":["fixture","other"],"modelParameters":{"fixture":{"contextWindowTokens":64000}}}));
        server.await.unwrap();
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap(),receipt);
        let mut conflict = request.clone();conflict["params"]["connection"]["credential"]["value"]=json!("changed-secret");
        assert_eq!(backend_command(&host,"web:fixture",&conflict).await.unwrap_err().to_string(),"COMMAND_CONFLICT");
        let journal = host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"web:fixture"))).await.unwrap().1;
        assert!(!journal.to_string().contains("synthetic-discovery-secret"));
        assert!(host.slots.borrow().values().all(|slot|slot.service.is_none()));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_network_rejection_is_definitive_and_original_receipt_never_resends() {
    use tokio::io::AsyncWriteExt;
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();let root=root.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://{}/v1",listener.local_addr().unwrap());
        let server=tokio::task::spawn_local(async move {
            let (mut stream,_)=listener.accept().await.unwrap();let _head=read_provider_http_head(&mut stream).await;
            stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: /must-not-follow\r\nContent-Length: 16\r\nConnection: close\r\n\r\nprivate-key-echo").await.unwrap();
        });
        let command=uuid::Uuid::new_v4().to_string();
        let request=json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,"operation":"discover",
            "connection":{"baseUrl":url,"protocol":"responses","credential":{"kind":"none"}}}});
        let original=backend_command(&host,"web:fixture",&request).await.unwrap_err();
        let projected = |error:&anyhow::Error| { let error=error.downcast_ref::<crate::wire::Error>().unwrap();json!({"code":error.code,"message":error.message}) };
        let failure=projected(&original);assert_eq!(failure["code"],"PROVIDER_REDIRECT");
        server.await.unwrap();
        let repeated=backend_command(&host,"web:fixture",&request).await.unwrap_err();
        assert_eq!(projected(&repeated),failure);
        let queried=backend_receipt(&host,"web:fixture",&command).await.unwrap_err();
        assert_eq!(projected(&queried),failure);
        let journal=host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"web:fixture"))).await.unwrap().1;
        assert!(journal["pending"].as_array().unwrap().is_empty());assert_eq!(journal["outcomes"][command]["admissionState"],"rejected");
        assert!(!journal.to_string().contains("private-key-echo"));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_http_and_auth_rejections_return_specific_codes_and_status() {
    use tokio::io::AsyncWriteExt;
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();let root = root.path().canonicalize().unwrap();
        let (host, input, source) = resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::task::spawn_local(async move {
            for response in [
                "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 10\r\nConnection: close\r\n\r\nbad-secret",
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 10\r\nConnection: close\r\n\r\nauth-error",
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _head = read_provider_http_head(&mut stream).await;
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        for (expected_code, expected_status) in [("PROVIDER_HTTP_ERROR", "HTTP 502"), ("PROVIDER_AUTH_FAILED", "HTTP 401")] {
            let command = uuid::Uuid::new_v4().to_string();
            let request = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,"operation":"discover",
                "connection":{"baseUrl":url,"protocol":"responses","credential":{"kind":"none"}}}});
            let err = backend_command(&host, "web:fixture", &request).await.unwrap_err();
            let wire = err.downcast_ref::<crate::wire::Error>().unwrap();
            assert_eq!(wire.code, expected_code);
            assert!(wire.message.contains(expected_status), "unexpected message: {}", wire.message);
            assert!(!wire.message.contains("bad-secret"));
            assert!(!wire.message.contains("auth-error"));
        }
        server.await.unwrap();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn subscription_model_catalog_survives_in_flight_vault_work_and_locked_subscription_storage()
{
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(
            root.join(".areal/config.toml"),
            "schema_version=1\n[model]\nprovider='fixture'\nname='fixture-model'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture-model'}]\n",
        ).unwrap();
        let network = crate::subscription::network::Network::new(
            serde_json::from_value(json!({})).unwrap(),
        )
        .unwrap();
        let subscription = crate::subscription::SourceSubscription::load_async(
            host.registry.clone(),
            source.clone(),
            network,
        )
        .await
        .unwrap();
        host.subscriptions.sources.borrow_mut().insert(source.clone(), subscription);

        // 模拟其他槽位的异步 Vault 读写正在进行（vault.flight 非空），此时同步 idle() 会报 storageBusy，
        // 但异步 subscription_model_catalog 与 projectless_models 不应误报系统安全存储不可用。
        host.registry.vault.set_flight_for_test(
            "inflight-provider-read",
            Some(json!({"slot":{"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_other"}})),
        );
        let options = host.gateway.workbench.utility_options(&source).unwrap();
        let catalog = crate::server::gateway_owner::projectless_models(&host, &source, &options)
            .await
            .expect("model catalog must succeed while another vault operation is in flight");
        assert!(
            catalog["models"].as_array().unwrap().iter().any(|m| m["modelId"] == "fixture-model"),
            "configured API provider model must remain visible"
        );
        host.registry.vault.set_flight_for_test("inflight-provider-read", None);

        // 若订阅存储确实已锁定且存在账号条目，应优雅降级为隐藏订阅模型，而非打断其他供应商模型读取。
        let slot_path = host.home.join("host/vault-slots");
        storage::private_dir(&slot_path).unwrap();
        let account_slot = crate::vault::Slot::SubscriptionAccount {
            source_id: source.clone(),
            provider_id: "openai".into(),
        };
        let slot_file = slot_path.join(format!(
            "{}.json",
            storage::digest(&serde_json::to_vec(&account_slot).unwrap())
        ));
        storage::write(
            &slot_file,
            &json!({"slot":account_slot,"revision":1,"entryId":uuid::Uuid::new_v4().to_string(),"receipt":null}),
        ).unwrap();
        host.registry.vault.locked.set(true);
        let degraded = crate::server::gateway_owner::projectless_models(&host, &source, &options)
            .await
            .expect("locked subscription storage must not break non-subscription models");
        assert!(
            degraded["models"].as_array().unwrap().iter().any(|m| m["modelId"] == "fixture-model")
        );

        // 纯 ChatGPT（无其他可用 API Key 供应商）在订阅存储锁定时必须保留错误，避免丢失解锁/重试入口。
        std::fs::write(root.join(".areal/config.toml"), "schema_version=1\n").unwrap();
        assert!(
            crate::server::gateway_owner::projectless_models(&host, &source, &options)
                .await
                .is_err(),
            "ChatGPT-only catalog must surface storage lock error for recovery"
        );
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn cold_startup_with_locked_vault_still_exposes_api_key_models_and_keeps_chatgpt_only_recovery()
 {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault =
            crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(
            root.join(".areal/config.toml"),
            "schema_version=1\n[model]\nprovider='fixture'\nname='fixture-model'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture-model'}]\n",
        )
        .unwrap();

        // 模拟冷启动时已有订阅归属标记和真实的传输槽位密文，但钥匙串在 restore_subscriptions 前就已锁定。
        let transport_slot = crate::vault::Slot::SubscriptionTransport {
            source_id: source.clone(),
        };
        host.registry
            .vault
            .dispatch(
                "vault.replace",
                json!({
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "expectedGeneration": host.identity.generation,
                    "expectedRevision": 0,
                    "slot": transport_slot,
                    "value": {"token":"fixture-token","port":0,"network":{}}
                }),
                &host.identity.generation,
                &host.registry,
            )
            .unwrap();
        let owners = host.home.join("host/subscription-owners");
        storage::private_dir(&owners).unwrap();
        storage::write(
            &owners.join(format!("{source}.json")),
            &json!({"owner":"nativeV1","sourceId":source,"accountRevision":0,"transportRevision":1,"requestId":uuid::Uuid::new_v4().to_string()}),
        )
        .unwrap();

        host.registry.vault.locked.set(true);
        host.restore_subscriptions().await.unwrap();

        let options = host.gateway.workbench.utility_options(&source).unwrap();
        let mixed = crate::server::gateway_owner::projectless_models(&host, &source, &options)
            .await
            .expect("locked cold-startup subscription must not block API-key models");
        assert!(
            mixed["models"].as_array().unwrap().iter().any(|m| m["modelId"] == "fixture-model")
        );

        std::fs::write(root.join(".areal/config.toml"), "schema_version=1\n").unwrap();
        assert!(
            crate::server::gateway_owner::projectless_models(&host, &source, &options)
                .await
                .is_err(),
            "locked cold-startup subscription must preserve error when no API-key model exists"
        );

        // 解锁钥匙串后并发调用 projectless.catalog（对应界面 Retry），应串行恢复且全部成功返回。
        host.registry.vault.locked.set(false);
        let (first_recovered, second_recovered) = futures_util::future::join(
            crate::server::gateway_owner::projectless_models(&host, &source, &options),
            crate::server::gateway_owner::projectless_models(&host, &source, &options),
        )
        .await;
        let recovered = first_recovered
            .expect("unlocking keychain and retrying catalog must recover cold-start subscription");
        let second = second_recovered
            .expect("concurrent retry must reuse restored subscription without port conflict");
        assert!(recovered["models"].is_array());
        assert!(second["models"].is_array());
        assert!(host.subscriptions.sources.borrow().contains_key(&source));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_save_discovers_models_natively_before_canonical_write() {
    use tokio::io::AsyncWriteExt;
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let root=root.path().canonicalize().unwrap();
        let (mut host,input,source)=resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault=crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        std::fs::create_dir(root.join(".areal")).unwrap();
        std::fs::write(root.join(".areal/config.toml"),"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/v1/responses'\nprotocol='responses'\nmodels=[{id='fixture'}]\n").unwrap();

        let initial=backend_read(&host,"web:fixture",&json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}})).await.unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://{}/v1",listener.local_addr().unwrap());
        let server=tokio::task::spawn_local(async move {
            for _ in 0..2 {
            let (mut stream,_)=listener.accept().await.unwrap();let head=read_provider_http_head(&mut stream).await;
            assert!(String::from_utf8(head).unwrap().to_ascii_lowercase().contains("authorization: bearer synthetic-native-saved-discovery"));
            let body=json!({"data":[{"id":"discovered","context_window":64000}]}).to_string();
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let command=uuid::Uuid::new_v4().to_string();let request=json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,"operation":"saveAndApply",
            "expectedRevision":initial["revision"],"authentication":"apiKey","apiKey":"synthetic-native-saved-discovery","provider":{"name":"Native discovered","baseUrl":url,"protocol":"responses","models":[]}}});
        let saved=backend_command(&host,"web:fixture",&request).await.unwrap();assert_eq!(saved["submissionUnknown"],false);
        let provider=saved["receipt"]["data"].as_array().unwrap().iter().find(|row|row["name"]=="Native discovered").unwrap();
        assert_eq!(provider["models"][0]["id"],"discovered");assert_eq!(provider["models"][0]["reportedContextWindowTokens"],64000);
        assert_eq!(provider["models"][0]["capabilities"],json!({"tools":true,"vision":false,"reasoning":true}));
        assert_eq!(saved["receipt"]["defaultModel"],initial["defaultModel"]);
        assert!(!saved.to_string().contains("synthetic-native-saved-discovery"));
        assert!(!std::fs::read_to_string(root.join(".areal/config.toml")).unwrap().contains("synthetic-native-saved-discovery"));
        let provider_id=provider["id"].clone();
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap(),saved);
        let discover=json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{"sourceId":source,"operation":"discover",
            "connection":{"baseUrl":url,"protocol":"responses","credential":{"kind":"saved","providerId":provider_id,"expectedRevision":saved["receipt"]["revision"]}}}});
        let discovered=backend_command(&host,"web:fixture",&discover).await.unwrap();
        assert_eq!(discovered["receipt"]["models"],json!(["discovered"]));
        server.await.unwrap();
        assert_eq!(backend_command(&host,"web:fixture",&discover).await.unwrap(),discovered);
        // 即使配置版本正确，草稿也不能借已保存的凭据切换目标或协议。
        let reads=host.registry.vault.backend_read_count();
        for (field,value) in [("baseUrl",format!("{url}/other")),("protocol","chatCompletions".to_owned())] {
            let mut changed=discover.clone();
            changed["commandId"]=json!(uuid::Uuid::new_v4().to_string());
            changed["params"]["connection"][field]=json!(value);
            assert_eq!(backend_command(&host,"web:fixture",&changed).await.unwrap_err().to_string(),"TARGET_CHANGED");
            assert_eq!(host.registry.vault.backend_read_count(),reads);
        }
        let mut stale=discover;stale["commandId"]=json!(uuid::Uuid::new_v4().to_string());stale["params"]["connection"]["credential"]["expectedRevision"]=initial["revision"].clone();
        assert_eq!(backend_command(&host,"web:fixture",&stale).await.unwrap_err().to_string(),"TARGET_CHANGED");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_network_deadline_closes_original_request_and_does_not_replay() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let root=root.path().canonicalize().unwrap();let (host,input,source)=resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();host.gateway.workbench.restore_source(&host).unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://{}/v1",listener.local_addr().unwrap());
        let entered=Rc::new(tokio::sync::Notify::new());let signal=entered.clone();
        let server=tokio::task::spawn_local(async move {
            let (mut stream,_)=listener.accept().await.unwrap();let _head=read_provider_http_head(&mut stream).await;
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            signal.notify_one();let mut bytes=[0;1];
            match stream.read(&mut bytes).await {
                Ok(0) => {},
                Err(error) if error.kind()==std::io::ErrorKind::ConnectionReset => {},
                result => panic!("timed-out request did not close its socket: {result:?}"),
            }
        });
        let command=uuid::Uuid::new_v4().to_string();let request=json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,"operation":"discover",
            "connection":{"baseUrl":url,"protocol":"responses","credential":{"kind":"none"}}}});
        let running={let host=host.clone();let request=request.clone();tokio::task::spawn_local(async move {backend_command(&host,"web:fixture",&request).await})};
        tokio::time::timeout(Duration::from_secs(10),entered.notified()).await.unwrap();
        tokio::time::pause();tokio::time::advance(Duration::from_secs(31)).await;
        let failure=running.await.unwrap().unwrap_err();tokio::time::resume();
        assert_eq!(failure.downcast_ref::<crate::wire::Error>().unwrap().code,"PROVIDER_TIMEOUT");
        tokio::time::timeout(Duration::from_secs(5),server).await.unwrap().unwrap();
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap_err().to_string(),failure.to_string());
        assert_eq!(backend_receipt(&host,"web:fixture",&command).await.unwrap_err().to_string(),failure.to_string());
    }).await;
}

async fn read_provider_http_head(stream: &mut tokio::net::TcpStream) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut head = Vec::new();
    while !head.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
        let mut bytes = [0; 4096];
        let count = stream.read(&mut bytes).await.unwrap();
        assert!(count > 0 && head.len() + count <= 16384);
        head.extend_from_slice(&bytes[..count]);
    }
    head
}

async fn credential_save_fixture(
    root: &std::path::Path,
    vault: crate::vault::Vault,
) -> (Rc<Host>, Value) {
    let (mut host, input, source) = resumable_host(root);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = vault;
    fixture_options(&host, &source, input.options, None).unwrap();
    let initial = backend_read(
        &host,
        "web:fixture",
        &json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}}),
    )
    .await
    .unwrap();
    let request = json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),"params":{
        "sourceId":source,"operation":"save","expectedRevision":initial["revision"],
        "authentication":"apiKey","apiKey":"synthetic-rejected-provider-key",
        "provider":{"name":"Test","baseUrl":"https://example.invalid/v1","protocol":"responses",
            "models":[{"id":"fixture","enabled":true,"parameters":{}}]}}});
    (host, request)
}

#[tokio::test(flavor = "current_thread")]
async fn provider_save_lost_settlement_requires_original_owner_slot_and_catalog_revision() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let mut vault = crate::vault::Vault::isolated_files(&root.join("home"));
            let blocked = std::sync::Arc::new(tokio::sync::Notify::new());
            let signal = blocked.clone();
            let (release, released) = std::sync::mpsc::channel::<()>();
            let released = std::sync::Mutex::new(released);
            vault.before_write = Some(std::sync::Arc::new(move || {
                signal.notify_one();
                let _ = released.lock().unwrap().recv();
            }));
            let (host, request) = credential_save_fixture(&root, vault).await;
            let id = request["commandId"].as_str().unwrap();
            let writing = {
                let host = host.clone();
                let request = request.clone();
                tokio::task::spawn_local(async move {
                    backend_command(&host, "web:fixture", &request).await
                })
            };
            tokio::time::timeout(Duration::from_secs(5), blocked.notified())
                .await
                .unwrap();
            let operation = || {
                crate::vault::Vault::operation_offline(&host.home, id)
                    .unwrap()
                    .unwrap()
            };
            assert_eq!(operation()["state"], "acceptedPending");
            let pending = backend_receipt(&host, "web:fixture", id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(pending["submissionUnknown"], true);
            assert_eq!(
                backend_command(&host, "web:fixture", &request)
                    .await
                    .unwrap()["submissionUnknown"],
                true
            );
            assert_eq!(operation()["state"], "acceptedPending");
            crate::journal::FAIL_RECORD_WRITES.set(true);
            release.send(()).unwrap();
            let failure = writing.await.unwrap().unwrap_err();
            crate::journal::FAIL_RECORD_WRITES.set(false);
            assert_eq!(
                failure.downcast_ref::<std::io::Error>().unwrap().kind(),
                std::io::ErrorKind::PermissionDenied
            );
            let receipt = operation();
            assert_eq!(receipt["state"], "completed");
            let other = format!("workbench-{}", storage::digest(b"web:other"));
            host.journal
                .native_admit_workbench(&other, id, "providers.command", pending.clone())
                .await
                .unwrap();
            assert_eq!(
                backend_receipt(&host, "web:other", id)
                    .await
                    .unwrap()
                    .unwrap(),
                pending
            );
            let path = root.join(".areal/config.toml");
            let committed = std::fs::read_to_string(&path).unwrap();
            assert!(committed.contains(receipt["slot"]["reference"].as_str().unwrap()));
            std::fs::write(&path, format!("{committed}\n# later revision\n")).unwrap();
            assert_eq!(
                backend_receipt(&host, "web:fixture", id)
                    .await
                    .unwrap()
                    .unwrap(),
                pending
            );
            std::fs::write(&path, committed).unwrap();
            let op = host
                .home
                .join("host/vault-operations")
                .join(format!("{id}.json"));
            for field in [
                "requestId",
                "slot",
                "previousRevision",
                "revision",
                "entryId",
            ] {
                let mut wrong = receipt.clone();
                match field {
                    "slot" => wrong[field]["sourceId"] = json!(uuid::Uuid::new_v4()),
                    "previousRevision" | "revision" => wrong[field] = json!(2),
                    _ => wrong[field] = json!(uuid::Uuid::new_v4()),
                }
                storage::write(&op, &wrong).unwrap();
                assert_eq!(
                    backend_receipt(&host, "web:fixture", id)
                        .await
                        .unwrap()
                        .unwrap(),
                    pending
                );
            }
            storage::write(&op, &receipt).unwrap();
            let saved = backend_receipt(&host, "web:fixture", id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(saved["submissionUnknown"], false);
            assert_eq!(saved["receipt"]["application"]["kind"], "unknown");
            assert_eq!(
                saved["receipt"]["data"][0]["apiKeyEnv"],
                receipt["slot"]["reference"]
            );
            assert_eq!(
                backend_command(&host, "web:fixture", &request)
                    .await
                    .unwrap()["receipt"],
                saved["receipt"]
            );
            assert_eq!(operation(), receipt);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_save_first_write_denial_settles_both_receipts() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for code in [
                "storageMissing",
                "storageAuthorizationRequired",
                "storageLocked",
            ] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path().canonicalize().unwrap();
                let mut vault = crate::vault::Vault::isolated_files(&root.join("home"));
                vault.write_failure = Some((code, false));
                let (host, request) = credential_save_fixture(&root, vault).await;
                let id = request["commandId"].as_str().unwrap();
                let result = backend_command(&host, "web:fixture", &request).await;
                let original = crate::vault::Vault::operation_offline(&host.home, id)
                    .unwrap()
                    .unwrap();
                assert_eq!(original["state"], "blocked");
                assert_eq!(original["error"]["code"], code);
                let (_, journal) = host
                    .journal
                    .native_snapshot(&format!("workbench-{}", storage::digest(b"web:fixture")))
                    .await
                    .unwrap();
                assert_eq!(journal["outcomes"][id]["admissionState"], "rejected");
                assert_eq!(journal["outcomes"][id]["submissionUnknown"], false);
                for value in [original, journal] {
                    assert!(!value.to_string().contains("private storage diagnostic"));
                    assert!(
                        !value
                            .to_string()
                            .contains("synthetic-rejected-provider-key")
                    );
                }
                for response in [
                    result,
                    backend_receipt(&host, "web:fixture", id)
                        .await
                        .map(Option::unwrap),
                    backend_command(&host, "web:fixture", &request).await,
                ] {
                    let error = response.unwrap_err();
                    let wire = error.downcast_ref::<crate::wire::Error>().unwrap();
                    assert_eq!(wire.code, code);
                    assert!(wire.message.contains("钥匙串"));
                }
                assert!(!root.join(".areal/config.toml").exists());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_save_timeout_queries_only_original_entry_after_writer_drains() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for (code, applied, cancel) in [
                ("outcomeUnknown", false, false),
                ("outcomeUnknown", true, false),
                ("outcomeUnknown", false, true),
                ("storageMissing", true, false),
            ] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path().canonicalize().unwrap();
                let mut vault = crate::vault::Vault::isolated_files(&root.join("home"));
                vault.write_failure = Some((code, applied));
                let writes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
                let counter = writes.clone();
                let entered = std::sync::Arc::new(tokio::sync::Notify::new());
                let signal = entered.clone();
                let (release, released) = std::sync::mpsc::channel::<()>();
                let released = std::sync::Mutex::new(released);
                vault.before_write = Some(std::sync::Arc::new(move || {
                    counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if cancel {
                        signal.notify_one();
                        let _ = released.lock().unwrap().recv();
                    }
                }));
                let (host, request) = credential_save_fixture(&root, vault).await;
                let id = request["commandId"].as_str().unwrap();
                if cancel {
                    let writing = {
                        let host = host.clone();
                        let request = request.clone();
                        tokio::task::spawn_local(async move {
                            backend_command(&host, "web:fixture", &request).await
                        })
                    };
                    tokio::time::timeout(Duration::from_secs(5), entered.notified())
                        .await
                        .unwrap();
                    writing.abort();
                    assert!(writing.await.unwrap_err().is_cancelled());
                    let receipt = crate::vault::Vault::operation_offline(&host.home, id)
                        .unwrap()
                        .unwrap();
                    let slot = serde_json::from_value(receipt["slot"].clone()).unwrap();
                    assert!(host.registry.vault.slot_in_flight(&slot));
                    assert_eq!(
                        backend_receipt(&host, "web:fixture", id)
                            .await
                            .unwrap()
                            .unwrap()["submissionUnknown"],
                        true
                    );
                    release.send(()).unwrap();
                    drop(host.registry.vault.hold_slot_for_test(&slot).await);
                } else {
                    assert_eq!(
                        backend_command(&host, "web:fixture", &request)
                            .await
                            .unwrap()["submissionUnknown"],
                        true
                    );
                }
                let operation = || {
                    crate::vault::Vault::operation_offline(&host.home, id)
                        .unwrap()
                        .unwrap()
                };
                let pending = operation();
                assert_eq!(pending["state"], "acceptedPending");
                host.registry.vault.locked.set(true);
                assert_eq!(
                    backend_receipt(&host, "web:fixture", id)
                        .await
                        .unwrap()
                        .unwrap()["submissionUnknown"],
                    true
                );
                assert_eq!(operation(), pending);
                host.registry.vault.locked.set(false);
                let result = backend_receipt(&host, "web:fixture", id)
                    .await
                    .map(Option::unwrap);
                let duplicate = backend_command(&host, "web:fixture", &request).await;
                assert_eq!(operation()["entryId"], pending["entryId"]);
                if applied {
                    assert_eq!(operation()["state"], "completed");
                    for response in [result, duplicate] {
                        assert_eq!(response.unwrap()["submissionUnknown"], true);
                    }
                } else {
                    assert_eq!(operation()["state"], "blocked");
                    for response in [result, duplicate] {
                        assert_eq!(
                            response
                                .unwrap_err()
                                .downcast_ref::<crate::wire::Error>()
                                .unwrap()
                                .code,
                            "PROVIDER_CREDENTIAL_UNAVAILABLE"
                        );
                    }
                }
                assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst), 1);
                assert!(!root.join(".areal/config.toml").exists());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn blocked_provider_credential_is_a_definitive_original_rejection() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        let list = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
        let initial = backend_read(&host,"web:fixture",&list).await.unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        let reference = format!("AREAL_CREDENTIAL_{}",command.replace('-',""));
        let entry = uuid::Uuid::new_v4().to_string();
        let receipt = json!({"requestId":command,"method":"vault.replace","state":"blocked",
            "slot":{"kind":"providerCredential","sourceId":source,"reference":reference},
            "previousRevision":0,"entryId":entry,
            "error":{"code":"storageMissing","message":"private storage diagnostic"}});
        let receipt_path = host.home.join("host/vault-operations").join(format!("{command}.json"));
        storage::private_dir(receipt_path.parent().unwrap()).unwrap();
        storage::write(&receipt_path,&receipt).unwrap();
        let request = json!({"method":"providers.command","commandId":command,"params":{
            "sourceId":source,"operation":"save","expectedRevision":initial["revision"],
            "authentication":"apiKey","apiKey":"synthetic-rejected-provider-key",
            "provider":{"name":"Blocked","baseUrl":"https://example.invalid/v1","protocol":"responses",
                "models":[{"id":"fixture","enabled":true,"parameters":{}}]}}});
        for result in [backend_command(&host,"web:fixture",&request).await,
            backend_receipt(&host,"web:fixture",&command).await.map(Option::unwrap)] {
            let error = result.unwrap_err();
            let wire = error.downcast_ref::<crate::wire::Error>().unwrap();
            assert_eq!(wire.code,"PROVIDER_CREDENTIAL_UNAVAILABLE");
            let text = &wire.message;
            assert!(!text.contains("private storage diagnostic"));
            assert!(!text.contains("synthetic-rejected-provider-key"));
        }
        let (_, journal) = host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"web:fixture"))).await.unwrap();
        assert_eq!(journal["outcomes"][&command]["submissionUnknown"],false);
        assert_eq!(journal["outcomes"][&command]["admissionState"],"rejected");
        assert_eq!(storage::read::<Value>(&receipt_path).unwrap(),receipt);
        assert_eq!(backend_read(&host,"web:fixture",&list).await.unwrap()["revision"],initial["revision"]);
        assert!(host.slots.borrow().values().all(|slot|slot.service.is_none()));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_storage_recovery_commands_and_probe_preserve_exact_error_codes() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault =
            crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        let list = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
        let initial = backend_read(&host, "web:fixture", &list).await.unwrap();
        let save_cmd = uuid::Uuid::new_v4().to_string();
        let saved = backend_command(
            &host,
            "web:fixture",
            &json!({"method":"providers.command","commandId":save_cmd,"params":{
                "sourceId":source,"operation":"save","expectedRevision":initial["revision"],
                "authentication":"apiKey","apiKey":"synthetic-recovery-key",
                "provider":{"name":"Recoverable","baseUrl":"https://example.invalid/v1","protocol":"responses",
                    "models":[{"id":"fixture","enabled":true,"parameters":{}}]}}}),
        )
        .await
        .unwrap();
        let provider_id = saved["receipt"]["data"][0]["id"].as_str().unwrap().to_owned();
        let revision = saved["receipt"]["revision"].as_str().unwrap().to_owned();

        // 锁定安全存储时，probe 与 authorizeStorage 必须精确返回 storageLocked，而不是模糊的 PROVIDER_CREDENTIAL_UNAVAILABLE。
        // 异步结算期间目录检查可能已缓存凭据。等该批读取结束，再让探测确实命中锁定的存储。
        let mut changes = host.changes.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            while backend_read(&host,"web:fixture",&list).await.unwrap()["refreshing"] == true {
                changes.changed().await.unwrap();
            }
        }).await.unwrap();
        host.registry.vault.invalidate_provider_reads();
        host.registry.vault.locked.set(true);
        let probe_err = backend_command(
            &host,
            "web:fixture",
            &json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{
                "sourceId":source,"operation":"probe","id":provider_id,"model":"fixture"}}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            probe_err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "storageLocked"
        );
        let auth_err = backend_command(
            &host,
            "web:fixture",
            &json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{
                "sourceId":source,"operation":"authorizeStorage"}}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            auth_err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "storageLocked"
        );

        // 解锁后，authorizeStorage 成功并刷新状态。
        host.registry.vault.locked.set(false);
        let authorized = backend_command(
            &host,
            "web:fixture",
            &json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{
                "sourceId":source,"operation":"authorizeStorage"}}),
        )
        .await
        .unwrap();
        assert_eq!(authorized["receipt"]["data"][0]["id"], provider_id);

        // resetStorage 必须检查 expectedRevision，通过后归档损坏凭据且保留供应商结构。
        let stale = backend_command(
            &host,
            "web:fixture",
            &json!({"method":"providers.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{
                "sourceId":source,"operation":"resetStorage","expectedRevision":"stale-revision"}}),
        )
        .await
        .unwrap_err();
        assert_eq!(stale.to_string(), "TARGET_CHANGED");

        let entry = std::fs::read_dir(host.home.join("host/vault")).unwrap().next().unwrap().unwrap().path();
        storage::write_bytes(&entry, b"{").unwrap();
        let reset_cmd = uuid::Uuid::new_v4().to_string();
        let request = json!({"method":"providers.command","commandId":reset_cmd,"params":{
            "sourceId":source,"operation":"resetStorage","expectedRevision":revision}});
        let scope = format!("workbench-{}",storage::digest(b"web:fixture"));
        let plan_directory = host.home.join("host/vault-resets").join(&scope);
        storage::private_dir(&plan_directory).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&plan_directory, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut preflight = request.clone();
        let preflight_id = uuid::Uuid::new_v4().to_string();
        preflight["commandId"] = json!(preflight_id);
        for result in [backend_command(&host,"web:fixture",&preflight).await,
            backend_receipt(&host,"web:fixture",&preflight_id).await.map(Option::unwrap)] {
            assert_eq!(result.unwrap_err().downcast_ref::<crate::wire::Error>().unwrap().code, "PROVIDER_CREDENTIAL_UNAVAILABLE");
        }
        assert!(!plan_directory.join(format!("{preflight_id}.json")).exists());
        assert!(entry.is_file());
        std::fs::set_permissions(&plan_directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        let blocked = host.home.join("host/vault-archived").join(scope).join(&reset_cmd).join(entry.file_name().unwrap());
        storage::private_dir(&blocked).unwrap();
        let partial = backend_command(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(partial["submissionUnknown"], true);
        assert_eq!(backend_receipt(&host,"web:fixture",&reset_cmd).await.unwrap().unwrap()["submissionUnknown"],true);
        std::fs::remove_dir(&blocked).unwrap();
        let mut competing = request.clone();
        competing["commandId"] = json!(uuid::Uuid::new_v4());
        for response in [backend_command(&host,"web:fixture",&competing).await,
            backend_receipt(&host,"web:fixture",competing["commandId"].as_str().unwrap()).await.map(Option::unwrap)] {
            assert_eq!(response.unwrap_err().downcast_ref::<crate::wire::Error>().unwrap().code, "RESOURCE_BUSY");
        }
        assert!(entry.is_file());
        // 让归档后的目录投影读取失败，检验原凭据重置仍能独立结算。
        let projects = super::super::library_store::source_home(&host, &source).unwrap().join("projects.json");
        let original_projects = storage::read_bytes(&projects).unwrap();
        storage::write_bytes(&projects, b"{").unwrap();
        assert!(backend_read(&host,"web:fixture",&list).await.is_err());
        let reset = backend_command(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(reset["submissionUnknown"],false);
        assert!(blocked.is_file());
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap(),reset);
        assert_eq!(reset["receipt"], json!({"storageReset":true}));
        let recorded = backend_receipt(&host,"web:fixture",&reset_cmd).await.unwrap().unwrap();
        assert_eq!(recorded["submissionUnknown"], false);
        assert_eq!(recorded["receipt"], reset["receipt"]);
        if let Some(bytes) = original_projects {
            storage::write_bytes(&projects, &bytes).unwrap();
        } else {
            std::fs::remove_file(&projects).unwrap();
        }
        assert_eq!(backend_read(&host,"web:fixture",&list).await.unwrap()["data"][0]["id"], provider_id);
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap(),reset);
        assert!(host.registry.vault.provider_references(&source).unwrap().is_empty());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn feedback_receiver_uses_source_credentials_without_cli_node_or_core() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (mut host, mut input, source) = resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault = crate::vault::Vault::isolated_files(&host.home);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/logs",listener.local_addr().unwrap());
        let config_path = root.join("feedback.toml");
        let spool = root.join("feedback-spool");
        let reference = "AREAL_CREDENTIAL_feedback_fixture";
        std::fs::write(&config_path,format!("schema_version=1\n[trajectory]\nenabled=true\nendpoint='{endpoint}'\nspool_dir='{}'\nheaders_env='{reference}'\n",spool.display())).unwrap();
        input.options["config"] = json!(config_path);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        let config = areal_config::load_management_config(&super::super::workbench_utility::inputs(&input.options).unwrap()).unwrap();
        storage::private_dir(&spool).unwrap();
        storage::write(&spool.join("control.json"),&config.trajectory).unwrap();
        let installation = uuid::Uuid::new_v4().to_string();
        storage::write(&spool.join("installation.json"),&installation).unwrap();
        host.registry.vault.dispatch_async("vault.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),
            "expectedGeneration":host.identity.generation,"expectedRevision":0,
            "slot":{"kind":"providerCredential","sourceId":source,"reference":reference},
            "value":"Authorization=Bearer synthetic-feedback-secret"}),&host.identity.generation,&host.registry).await.unwrap();
        let unused = host.registry.vault.dispatch_async("vault.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),
            "expectedGeneration":host.identity.generation,"expectedRevision":0,
            "slot":{"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_unrelated"},
            "value":"unrelated-private-value"}),&host.identity.generation,&host.registry).await.unwrap();
        std::fs::write(host.home.join("host/vault").join(format!("{}.json",unused["entryId"].as_str().unwrap())),"invalid unrelated vault entry").unwrap();
        let server = tokio::task::spawn_local(async move {
            let mut posts = 0;
            for _ in 0..12 {
                let (mut stream,_) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let (header_end,length) = loop {
                    let mut chunk=[0;4096];let size=stream.read(&mut chunk).await.unwrap();assert!(size>0);bytes.extend_from_slice(&chunk[..size]);
                    if let Some(end)=bytes.windows(4).position(|v|v==b"\r\n\r\n") {
                        let header=String::from_utf8(bytes[..end].to_vec()).unwrap();
                        assert!(header.to_ascii_lowercase().contains("authorization: bearer synthetic-feedback-secret"));
                        let length=header.lines().find_map(|line|line.to_ascii_lowercase().strip_prefix("content-length:").map(|v|v.trim().parse::<usize>().unwrap())).unwrap_or(0);
                        break (end+4,length);
                    }
                };
                while bytes.len()<header_end+length {let mut chunk=[0;4096];let size=stream.read(&mut chunk).await.unwrap();assert!(size>0);bytes.extend_from_slice(&chunk[..size]);}
                let response = if bytes.starts_with(b"GET /external-feedback/capabilities ") {
                    json!({"schema_version":"arena.user-feedback/v1","enabled":true,"owner":"fixture-owner","max_context_bytes":16384})
                } else {
                    assert!(bytes.starts_with(b"POST /external-feedback "));
                    posts+=1;
                    let body:Value=serde_json::from_slice(&bytes[header_end..]).unwrap();
                    assert_eq!(body["installation_id"],installation);
                    assert!(body.get("expected_owner").is_none());
                    assert_eq!(body["context"],json!({"frozen":"original evidence"}));
                    assert_eq!(body["reason"],"original reason");
                    json!({"feedback_id":if posts==1{json!("uncertain-receipt")}else{body["feedback_id"].clone()},"rating":body["rating"]})
                };
                let body=response.to_string();stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
            assert_eq!(posts,2);
        });
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        let alias = super::super::worktree_catalog::add_project(&host,&source,json!({"root":root.join("workspace")})).await.unwrap()["projectId"].as_str().unwrap().to_owned();
        let status = backend_read(&host,"local",&json!({"method":"feedback.read","params":{"sourceId":source,"operation":"status"}})).await.unwrap();
        assert_eq!(status["connected"],true);
        assert_eq!(status["opted_in"],true);
        assert!(!status.to_string().contains("synthetic-feedback-secret"));
        let document=json!({"feedback_id":uuid::Uuid::new_v4().to_string(),"rating":"up","context":{},
            "expected_destination":status["destination"],"expected_owner":status["account"],"expected_installation":status["installation"]});
        let draft=json!({"id":document["feedback_id"],"projectId":alias,"threadId":"original-thread","turnId":"original-turn","itemId":"original-item","rating":"up","reason":"original reason","analysis":"",
            "context":{"frozen":"original evidence"},"contextSha256":"a".repeat(64),"expectedDestination":status["destination"],"expectedOwner":status["account"],"expectedInstallation":status["installation"],"state":"draft","createdAt":1});
        let draft_path=root.join("data").join(format!("feedback-{}.json",document["feedback_id"].as_str().unwrap()));
        storage::write(&draft_path,&draft).unwrap();
        let query=json!({"sourceId":source,"operation":"read","id":draft["id"],"projectId":alias,"threadId":"original-thread"});
        let read=backend_read(&host,"local",&json!({"method":"feedback.read","params":query})).await.unwrap();
        assert_eq!(read["id"],draft["id"]);
        assert!(read.get("context").is_none()&&read.get("expectedOwner").is_none());
        let submit=json!({"method":"feedback.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{"sourceId":source,"operation":"submit","id":draft["id"],"projectId":alias,"threadId":"original-thread"}});
        let preference=|enabled|json!({"method":"feedback.command","commandId":uuid::Uuid::new_v4().to_string(),"params":{"sourceId":source,"operation":"preference","enabled":enabled}});
        assert_eq!(backend_command(&host,"local",&preference(false)).await.unwrap()["receipt"]["opted_in"],false);
        let mut denied=submit.clone();denied["commandId"]=json!(uuid::Uuid::new_v4().to_string());
        assert!(backend_command(&host,"local",&denied).await.is_err());
        assert_eq!(backend_receipt_raw(&host,"local",denied["commandId"].as_str().unwrap()).await.unwrap().unwrap()["submissionUnknown"],false);
        backend_command(&host,"local",&preference(true)).await.unwrap();
        for field in ["expectedOwner","expectedDestination","expectedInstallation"] {
            let mut changed=draft.clone();changed[field]=json!("different-binding");storage::write(&draft_path,&changed).unwrap();
            denied["commandId"]=json!(uuid::Uuid::new_v4().to_string());
            assert!(backend_command(&host,"local",&denied).await.is_err());
            assert_eq!(backend_receipt_raw(&host,"local",denied["commandId"].as_str().unwrap()).await.unwrap().unwrap()["submissionUnknown"],false);
        }
        storage::write(&draft_path,&draft).unwrap();
        let uncertain=backend_command(&host,"local",&submit).await.unwrap();
        assert_eq!(uncertain["submissionUnknown"],true);
        assert_eq!(backend_command(&host,"local",&submit).await.unwrap(),uncertain,"original command lookup never repeats a feedback POST");
        let frozen:Value=storage::read(&draft_path).unwrap();assert!(frozen["submission"].is_object());assert_eq!(frozen["state"],"draft");
        let mut retry=submit.clone();retry["commandId"]=json!(uuid::Uuid::new_v4().to_string());retry["params"]["reason"]=json!("new editor contents must not alter an uncertain submission");
        let receipt=backend_command(&host,"local",&retry).await.unwrap();
        assert_eq!(receipt["submissionUnknown"],false);
        assert_eq!(receipt["receipt"]["receipt"]["feedback_id"],document["feedback_id"]);
        assert_eq!(backend_command(&host,"local",&retry).await.unwrap(),receipt);
        let saved:Value=storage::read(&draft_path).unwrap();
        assert_eq!(saved["context"],draft["context"]);
        assert_eq!(saved["submission"],frozen["submission"]);
        assert_eq!(saved["submission"]["reason"],"original reason");
        assert_eq!(saved["state"],"submitted");
        let mut changed=document;changed["expected_owner"]=json!("other-owner");
        assert!(super::super::workbench_utility::feedback(&host,&source,Some(changed)).await.is_err());
        tokio::time::timeout(Duration::from_secs(5),server).await.unwrap().unwrap();
        let missing = std::fs::read_to_string(&config_path).unwrap().replace(reference,"AREAL_CREDENTIAL_missing");
        std::fs::write(&config_path,&missing).unwrap();
        assert_eq!(super::super::workbench_utility::feedback(&host,&source,None).await.unwrap_err().to_string(),"feedback_credential_unavailable");
        std::fs::write(&config_path,missing.replace("enabled=true","enabled=false")).unwrap();
        assert_eq!(super::super::workbench_utility::feedback(&host,&source,None).await.unwrap(),json!({"enabled":false,"connected":false}));
        assert!(host.slots.borrow().values().all(|slot|slot.service.is_none()));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn feedback_refinement_recovers_the_original_core_receipt_and_closes_without_node() {
    use futures_util::{SinkExt, StreamExt};
    use std::cell::Cell;
    use tokio_tungstenite::tungstenite::Message;
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap(); let root=temp.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);
        fixture_options(&host,&host.registry.navigation_source_id(&input.profile).unwrap().unwrap(),input.options.clone(),None).unwrap();
        host.gateway.workbench.restore_source(&host).unwrap();
        let registration=host.slots.borrow()["project"].registration.clone();
        let alias=host.registry.workbench_bindings(&source,std::slice::from_ref(&registration)).unwrap().remove(0).1;
        storage::write(&root.join("data/projects.json"),&json!([{"id":alias,"root":registration.workspace}])).unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service=areal_protocol::service::Service {
            identity:areal_protocol::service::Identity {protocol_version:1,service_id:"fixture".into(),generation:"first".into(),workspace:registration.workspace,data_dir:registration.data_dir,config_fingerprint:"fixture".into()},
            owner:Some(host.owner()),endpoint:format!("ws://{}/",listener.local_addr().unwrap()),web_url:String::new(),auth_file:root.join("core-auth.json"),log_file:root.join("core.log"),host_pid:1,core_pid:2,state:areal_protocol::service::State::Ready,
        };
        storage::write(&service.auth_file,&json!({"principals":[{"id":"desktop-owner","token":"fixture"}]})).unwrap();
        {let mut slots=host.slots.borrow_mut();let slot=slots.get_mut("project").unwrap();let(writer,lifetime)=areal_local_service::OwnerLifetime::pair().unwrap();slot.writer=Some(writer);slot.lifetime=Some(Rc::new(lifetime));slot.service=Some(service.clone());slot.state="ready".into();}
        let starts=Rc::new(Cell::new(0));let sends=Rc::new(Cell::new(0));let stops=Rc::new(Cell::new(0));
        let receipt=Rc::new(RefCell::new(Value::Null));let active=Rc::new(Cell::new(false));
        let spawned=Rc::new(RefCell::new(Vec::<tokio::task::JoinHandle<()>>::new()));
        let handles=spawned.clone();let counts=(starts.clone(),sends.clone(),stops.clone());let workspace=root.join("workspace");
        let accepting=tokio::task::spawn_local(async move {
            loop {
                let(stream,_)=listener.accept().await.unwrap();
                let(starts,sends,stops)=counts.clone();let receipt=receipt.clone();let active=active.clone();let workspace=workspace.clone();
                handles.borrow_mut().push(tokio::task::spawn_local(async move {
                    let mut socket=tokio_tungstenite::accept_async(stream).await.unwrap();
                    while let Some(Ok(Message::Text(bytes)))=socket.next().await {
                        let call:Value=serde_json::from_str(&bytes).unwrap();if call.get("id").is_none(){continue;}
                        let caps=json!({"methods":["turn/interrupt"],"features":{"conversationObservation":true,"turnInterruptAdmissionGuard":true,"atomicObserveOwnership":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch"}}},
                            "methodSemantics":{"areal/side/start":{"effect":"mutation","receipt":"request"},"areal/turn/start":{"effect":"mutation","receipt":"thread"},"turn/interrupt":{"effect":"mutation","receipt":"thread"}}});
                        let method=call["method"].as_str().unwrap();let p=&call["params"];
                        let value=match method {
                            "initialize"=>json!({"capabilities":caps}),"areal/capabilities"=>caps,
                            "thread/read"|"areal/thread/observe"=>{
                                let side=p["threadId"]=="side";
                                let mut thread=json!({"id":p["threadId"],"sessionId":"author","cwd":workspace,"turns":[{"id":if side{"refine-turn"}else{"original-turn"},"status":if side&&active.get(){"inProgress"}else{"completed"},"items":[{"id":"reply","type":"agentMessage","text":"original"}]}]});
                                if side {thread["conversation"]=json!({"kind":"side","policy":{"kind":"sideReadOnlyV1"},"origin":{"sourceThreadId":"main"}});}
                                json!({"thread":thread,"ownership":{"kind":"ordinary"}})
                            },
                            "areal/side/start"=>{
                                starts.set(starts.get()+1);assert_eq!(starts.get(),1,"unknown creation must not be resent");
                                assert_eq!(p["workspaceAccess"],"none");assert_eq!(p["anchor"],json!({"kind":"turn","turnId":"original-turn","boundary":"after"}));
                                assert!(p["input"][0]["text"].as_str().unwrap().contains("original opinion"));
                                let typed:areal_protocol::desktop::SideStart=serde_json::from_value(p.clone()).unwrap();
                                *receipt.borrow_mut()=json!({"requestId":p["requestId"],"method":method,"identity":"store","digest":storage::digest(&serde_json::to_vec(&typed).unwrap()),"threadId":"side","accepted":true,"status":"completed","result":{"thread":{"id":"side"},"turn":{"id":"first-refinement"}}});
                                socket.send(Message::Text(json!({"id":call["id"],"error":{"code":-32011,"message":"ambiguous","data":{"outcome":{"kind":"unconfirmed"}}}}).to_string().into())).await.unwrap();continue;
                            },
                            "areal/request/read"=>{assert_eq!(p["requestId"],receipt.borrow()["requestId"]);json!({"data":[receipt.borrow().clone()]})},
                            "areal/turn/start"=>{sends.set(sends.get()+1);active.set(true);assert_eq!(p["threadId"],"side");assert_eq!(p["input"][0]["text"],"follow-up opinion");json!({"turn":{"id":"refine-turn"}})},
                            "turn/interrupt"=>{stops.set(stops.get()+1);active.set(false);assert_eq!(p,&json!({"threadId":"side","turnId":"refine-turn","admissionGuard":{"ordinarySession":true}}));assert!(p.get("requestId").is_none());json!({})},
                            "areal/subscription/remove"=>json!({"subscriptionCount":0}),
                            "areal/task/list"=>json!({"data":[],"hasMore":false}),
                            "areal/server/status"=>json!({"restartSafe":true}),
                            other=>panic!("unexpected feedback Core request {other}"),
                        };
                        socket.send(Message::Text(json!({"id":call["id"],"result":value}).to_string().into())).await.unwrap();
                    }
                }));
            }
        });
        let close=host.schedules.connections.connect_test_core(host.clone(),"project",service).await.unwrap();
        let id=uuid::Uuid::new_v4().to_string();
        let draft=json!({"id":id,"projectId":alias,"threadId":"main","turnId":"original-turn","itemId":"reply","rating":"down","reason":"","analysis":"","context":{"frozen":"source prefix"},"contextSha256":"a".repeat(64),"expectedDestination":"destination","expectedOwner":"owner","expectedInstallation":"installation","state":"draft","createdAt":1});
        let path=root.join("data").join(format!("feedback-{id}.json"));storage::write(&path,&draft).unwrap();
        let request=|operation:&str,extra:Value|{let mut params=json!({"sourceId":source,"operation":operation,"id":id,"projectId":alias,"threadId":"main"});params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());json!({"method":"feedback.command","commandId":uuid::Uuid::new_v4().to_string(),"params":params})};
        let unknown=backend_command(&host,"local",&request("refine",json!({"reason":"original opinion"}))).await.unwrap();
        assert_eq!(unknown["submissionUnknown"],true);
        let stored:Value=storage::read(&path).unwrap();assert_eq!(stored["refinementUnknown"],true);
        let original=stored["refineRequestId"].clone();let prompt=stored["refineInput"].clone();
        let recovered=backend_command(&host,"local",&request("refine",json!({"reason":"updated opinion"}))).await.unwrap();
        assert_eq!(recovered["receipt"]["sideThreadId"],"side");assert_eq!(recovered["receipt"]["refinementUnknown"],false);
        let stored:Value=storage::read(&path).unwrap();assert_eq!(stored["refineRequestId"],original);assert_eq!(stored["refineInput"],prompt);
        let followup=backend_command(&host,"local",&request("refine",json!({"text":"follow-up opinion"}))).await.unwrap();assert_eq!(followup["submissionUnknown"],false);
        let closed=backend_command(&host,"local",&request("close",json!({}))).await.unwrap();assert_eq!(closed["receipt"]["closed"],true);
        assert_eq!((starts.get(),sends.get(),stops.get()),(1,1,1));
        close();accepting.abort();for handle in spawned.borrow().iter(){handle.abort();}
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn fresh_gui_registration_prepares_launch_without_node_or_core() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();let root=root.path().canonicalize().unwrap();
        let (host,mut input,source)=resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let config_home=root.join("configuration");storage::private_dir(&config_home).unwrap();
        storage::write_bytes(&config_home.join("config.toml"),b"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='http://127.0.0.1:1/'\nprotocol='responses'\napi_key_env='FIXTURE_KEY'\n").unwrap();
        input.options["configHome"]=json!(config_home);input.options["desktopProcesses"]=json!(true);
        let launch_options=fixture_options(&host,&source,input.options,Some(std::collections::BTreeMap::from([("FIXTURE_KEY".into(),"synthetic-initial-secret".into())]))).unwrap();
        super::super::library_store::change(&host,&source,|value| {value["settings"]["httpProxy"]=json!("http://127.0.0.1:8888");Ok(())}).unwrap();
        let workspace=root.join("fresh-project");storage::private_dir(&workspace).unwrap();
        for (base,name) in [(&root,"user"),(&workspace,"project")] {
            let skill=base.join(".agents/skills/shared");storage::private_dir(&skill).unwrap();
            storage::write_bytes(&skill.join("SKILL.md"),format!("---\nname: {name}\ndescription: local fixture\n---\nRead the task.\n").as_bytes()).unwrap();
        }
        crate::server::workbench_route::fixture_options(&host,&source,launch_options,None).unwrap();
        let result=crate::server::native_desktop::gateway(&host,"native-picker","worktree.project.add",json!({"commandId":uuid::Uuid::new_v4().to_string(),"root":workspace})).await.unwrap();
        let alias=&backend_project_alias(&host,&source,result["receipt"]["projectId"].as_str().unwrap()).unwrap();
        let registration=super::super::worktree_catalog::project(&host,&source,alias).unwrap();
        let saved=host.home.join("host/launch").join(storage::digest(registration.project_id.as_bytes())).join("inputs.json");
        assert!(matches!(crate::activity::observe(&host.home,&registration,&host.owner(),false,None).await.unwrap(),crate::ProjectActivity::Observed{idle_allowed:true,..}),"preparing a fresh GUI project must not claim Core was launched");
        let inputs:crate::LaunchInputs=storage::read(&saved).expect("new GUI registration must prepare its first native launch");
        assert_eq!(inputs.workspace,workspace);assert_eq!(inputs.cwd,workspace);
        assert!(inputs.credential_names.iter().any(|name|name=="FIXTURE_KEY"));
        assert!(!String::from_utf8_lossy(&std::fs::read(&saved).unwrap()).contains("synthetic-initial-secret"));
        assert!(inputs.options.allow_concurrent_writes);assert!(!inputs.options.history_only);
        assert_eq!(inputs.environment.get("HTTPS_PROXY").map(String::as_str),Some("http://127.0.0.1:8888"));
        let deployment:Value=storage::read(inputs.deployment_path.as_ref().unwrap()).unwrap();
        assert!(deployment["skills"].as_array().unwrap().iter().any(|skill|skill["id"]=="shared"&&skill["metadata"]["name"]=="project"));
        assert!(deployment["skills"].as_array().unwrap().iter().any(|skill|skill["id"]=="openai-skill-creator"));
        assert!(deployment["profiles"].as_array().unwrap().iter().any(|profile|profile["revision"].as_str().is_some_and(|revision|revision.starts_with("resources-"))));
        for name in ["areal-runtime","areal-runtime-fs","areal-runtime-reaper"] {std::fs::write(host.bin.join(name),b"fixture").unwrap();}
        let mut activation_inputs=inputs.clone();
        let network=host.gateway.workbench.model_network(&host,&source).await.unwrap();
        crate::network::apply_model_proxy(network,&mut activation_inputs.environment);
        let (launch,launched_inputs)=crate::launch::prepare(&host.home,&host.bin,&registration,&activation_inputs,&Default::default()).unwrap();
        assert!(crate::activity::observe(&host.home,&registration,&host.owner(),false,None).await.is_err(),"launch admission must consume initial preparation proof");
        assert!(!launch.args.history_only,"native deployment must pass the shared Core launch preparation");
        let before=std::fs::read(&saved).unwrap();
        super::super::worktree_catalog::add_project(&host,&source,json!({"root":workspace})).await.unwrap();
        assert!(crate::activity::observe(&host.home,&registration,&host.owner(),false,None).await.is_err(),"re-registering cannot reset unknown launch history");
        assert_eq!(std::fs::read(&saved).unwrap(),before,"repeated registration retains original launch inputs");
        let same=super::super::project_inputs::refresh_inputs(&host,&registration).await.unwrap().unwrap();
        assert!(super::super::project_inputs::same_inputs(&launched_inputs,&same).unwrap(),"first execution refresh must match the actual activated inputs including managed network policy");
        assert!(super::super::project_inputs::same_inputs(&inputs,&same).unwrap(),"unchanged settings must not request a restart; differing keys: {:?}", serde_json::to_value(&inputs).unwrap().as_object().unwrap().iter().filter_map(|(key,value)|(Some(value)!=serde_json::to_value(&same).unwrap().get(key)).then_some(key)).collect::<Vec<_>>());
        let hook_path=inputs.environment["AREAL_HARNESS_TOOL_EXTENSIONS"].clone();
        let mut relocated=inputs.clone();let copied_hooks=root.join("copied-hooks.json");
        std::fs::copy(&hook_path,&copied_hooks).unwrap();
        relocated.environment.insert("AREAL_HARNESS_TOOL_EXTENSIONS".into(),copied_hooks.to_string_lossy().into_owned());
        let copied_deployment=root.join("copied-deployment.json");std::fs::copy(inputs.deployment_path.as_ref().unwrap(),&copied_deployment).unwrap();
        relocated.deployment_path=Some(copied_deployment.clone());relocated.options.desktop_config=Some(copied_deployment);
        assert!(super::super::project_inputs::same_inputs(&inputs,&relocated).unwrap(),"identical immutable snapshots in a worktree retain their configuration identity");
        let original_hooks=std::fs::read(&hook_path).unwrap();
        let saved_command=host.gateway.workbench.resources.command(&host,&source,&json!({"operation":"skillSave","scope":"project","projectId":alias,"id":"new-skill","content":"Use the current task.","expectedRevision":0})).await.unwrap();
        assert_eq!(saved_command["revision"],1);
        assert!(workspace.join(".agents/skills/new-skill/SKILL.md").is_file());
        let preview=host.gateway.workbench.resources.command(&host,&source,&json!({"operation":"skills","scope":"project","projectId":alias,"includeDefaultSelection":true})).await.unwrap();
        storage::write(&root.join("data/tool-extensions.json"),&json!({"hooks":[{"name":"audit","event":"PostToolUse","matcher":"*","argv":["echo","fixture"],"timeoutMs":1000}]})).unwrap();
        let mut failed=inputs.clone();failed.options.history_only=true;
        storage::write(&saved,&failed).unwrap();let frozen=std::fs::read(&saved).unwrap();
        let candidate=super::super::project_inputs::refresh_inputs(&host,&registration).await.unwrap().unwrap();
        assert!(!candidate.options.history_only);
        assert!(!super::super::project_inputs::same_inputs(&inputs,&candidate).unwrap());
        assert_eq!(std::fs::read(&saved).unwrap(),frozen);
        assert_eq!(std::fs::read(&hook_path).unwrap(),original_hooks);
        assert_ne!(candidate.environment["AREAL_HARNESS_TOOL_EXTENSIONS"],hook_path);
        let current:Value=storage::read(candidate.deployment_path.as_ref().unwrap()).unwrap();
        assert!(current["skills"].as_array().unwrap().iter().any(|row|row["id"]=="new-skill"));
        let profile=crate::launch::remote_profile(&candidate).unwrap().unwrap();
        let selected=current["profiles"].as_array().unwrap().iter().find(|row|row["id"]==profile.id && row["revision"]==profile.revision).unwrap();
        let expected=preview["defaultSelection"].as_array().unwrap().iter().map(|row|json!({"id":row["id"],"revision":row["revision"]})).collect::<Vec<_>>();
        assert_eq!(selected["skills"],json!(expected),"the prepared next-chat deployment must match the live default preview");
        assert!(host.slots.borrow()[&registration.project_id].service.is_none());
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_refresh_compares_external_deployment_using_host_snapshots() {
    use std::os::unix::fs::PermissionsExt;

    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, mut input, source) = resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        let external = root.join("desktop.json");
        let write_deployment = |instructions| {
            std::fs::write(&external, json!({"profiles":[{"id":"fixture","revision":"v1","displayName":"Fixture","instructions":instructions}]}).to_string()).unwrap();
            std::fs::set_permissions(&external, std::fs::Permissions::from_mode(0o644)).unwrap();
        };
        write_deployment("Initial instructions");
        input.options["desktopConfig"] = json!(external);
        let options = fixture_options(&host, &source, input.options, None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, options, None).unwrap();
        let workspace = root.join("external-workspace");
        storage::private_dir(&workspace).unwrap();
        let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root":workspace})).await.unwrap();
        let registration = super::super::worktree_catalog::project(&host, &source, added["projectId"].as_str().unwrap()).unwrap();
        let saved = host.home.join("host/launch").join(storage::digest(registration.project_id.as_bytes())).join("inputs.json");
        let initial: crate::LaunchInputs = storage::read(&saved).unwrap();
        for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
            std::fs::write(host.bin.join(name), b"fixture").unwrap();
        }
        let (spec, launched) = crate::launch::prepare(&host.home, &host.bin, &registration, &initial, &Default::default()).unwrap();
        assert!(!spec.args.history_only);
        let before = std::fs::read(&saved).unwrap();
        let refresh = || super::super::project_inputs::refresh_inputs(&host, &registration);
        let candidate = refresh().await.unwrap().unwrap();
        assert!(super::super::project_inputs::same_inputs(&launched, &candidate).unwrap());

        let mut missing = launched.clone();
        missing.schedule_preparation = None;
        super::super::project_inputs::recover_schedule_preparation(&host, &registration, &mut missing, true, true).await.unwrap();
        assert!(matches!(missing.schedule_preparation, Some(crate::SchedulePreparation::External { .. })));
        assert_eq!(missing.deployment_path, launched.deployment_path);
        write_deployment("Updated instructions");
        missing.schedule_preparation = None;
        let snapshots = || std::fs::read_dir(saved.parent().unwrap()).unwrap()
            .map(|entry| entry.unwrap().file_name()).collect::<std::collections::BTreeSet<_>>();
        let original = snapshots();
        super::super::project_inputs::recover_schedule_preparation(&host, &registration, &mut missing, true, true).await.unwrap_err();
        assert!(missing.schedule_preparation.is_none());
        assert_eq!(snapshots(), original, "an unrelated deployment must not be copied during recovery");
        let updated = refresh().await.unwrap().unwrap();
        assert!(!super::super::project_inputs::same_inputs(&launched, &updated).unwrap());
        assert_eq!(std::fs::read(&saved).unwrap(), before);
        assert_eq!(std::fs::metadata(&external).unwrap().permissions().mode() & 0o777, 0o644);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_refresh_keeps_managed_launch_snapshots_stable() {
    tokio::task::LocalSet::new().run_until(async {
        for with_project_skill in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (host, mut input, source) = resumable_host(&root);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let config_home = root.join("configuration");
            storage::private_dir(&config_home).unwrap();
            storage::write_bytes(&config_home.join("config.toml"), b"schema_version=1\n").unwrap();
            input.options["configHome"] = json!(config_home);
            input.options["desktopProcesses"] = json!(true);
            let options = fixture_options(&host, &source, input.options, None).unwrap();
            crate::server::workbench_route::fixture_options(&host,&source, options, None).unwrap();
            let workspace = root.join("managed-workspace");
            storage::private_dir(&workspace).unwrap();
            if with_project_skill {
                let skill = workspace.join(".agents/skills/local-fixture");
                storage::private_dir(&skill).unwrap();
                storage::write_bytes(&skill.join("SKILL.md"), b"---\nname: Local fixture\ndescription: Stable project skill\n---\nRead the current task.\n").unwrap();
            }
            let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root":workspace})).await.unwrap();
            let registration = super::super::worktree_catalog::project(&host, &source, added["projectId"].as_str().unwrap()).unwrap();
            let saved = host.home.join("host/launch").join(storage::digest(registration.project_id.as_bytes())).join("inputs.json");
            let initial: crate::LaunchInputs = storage::read(&saved).unwrap();
            assert!(matches!(initial.schedule_preparation, Some(crate::SchedulePreparation::Managed { .. })));
            for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
                std::fs::write(host.bin.join(name), b"fixture").unwrap();
            }
            // 真实启动准备会复制技能并改写部署路径，随后刷新必须比较相同的逻辑输入。
            let (spec, launched) = crate::launch::prepare(&host.home, &host.bin, &registration, &initial, &Default::default()).unwrap();
            assert!(!spec.args.history_only);
            let before = std::fs::read(&saved).unwrap();
            for _ in 0..2 {
                let candidate = super::super::project_inputs::refresh_inputs(&host, &registration).await.unwrap().unwrap();
                let launched_json = serde_json::to_value(&launched).unwrap();
                let candidate_json = serde_json::to_value(&candidate).unwrap();
                let changed_keys = launched_json.as_object().unwrap().iter()
                    .filter_map(|(key, value)| (Some(value) != candidate_json.get(key)).then_some(key))
                    .collect::<Vec<_>>();
                assert!(super::super::project_inputs::same_inputs(&launched, &candidate).unwrap(),
                    "unchanged managed launch must not restart (project skill={with_project_skill}); raw differing fields: {changed_keys:?}");
                assert_eq!(std::fs::read(&saved).unwrap(), before, "preparing a refresh cannot replace the active launch record");
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn saved_gui_launch_rebuilds_tool_extensions_from_current_source() {
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, mut input, source) = resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        let config_home = root.join("configuration");
        storage::private_dir(&config_home).unwrap();
        storage::write_bytes(&config_home.join("config.toml"), b"schema_version=1\n").unwrap();
        input.options["configHome"] = json!(config_home);
        let options = fixture_options(&host, &source, input.options, None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, options, None).unwrap();
        let workspace = root.join("workspace");
        storage::private_dir(&workspace).unwrap();
        let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root":workspace})).await.unwrap();
        let registration = super::super::worktree_catalog::project(&host, &source, added["projectId"].as_str().unwrap()).unwrap();
        let saved = host.home.join("host/launch").join(storage::digest(registration.project_id.as_bytes())).join("inputs.json");
        let mut inputs: crate::LaunchInputs = storage::read(&saved).unwrap();
        // 旧桌面把已退役字段写进每项目生成文件；当前源文件仍是普通工具配置。
        let obsolete = root.join("data/desktop-tool-extensions.json");
        storage::write(&obsolete, &json!({"hooks":[],"genUi":true})).unwrap();
        let old_bytes = std::fs::read(&obsolete).unwrap();
        assert!(serde_json::from_slice::<areal_engine::tools::ToolExtensions>(&old_bytes).is_err());
        inputs.environment.insert("AREAL_HARNESS_TOOL_EXTENSIONS".into(), obsolete.to_string_lossy().into_owned());
        inputs.environment.insert("SSH_AUTH_SOCK".into(), "/tmp/areal-stale-pre-reboot-ssh.sock".into());
        inputs.environment.insert("CONDA_PREFIX".into(), "/tmp/areal-stale-removed-conda".into());
        storage::write(&saved, &inputs).unwrap();
        let saved_bytes = std::fs::read(&saved).unwrap();
        let current = json!({
            "hooks":[{"name":"audit","event":"PostToolUse","matcher":"*","argv":["echo","fixture"],"timeoutMs":1000}],
            "mcpServers":{"ordinary":{"transport":{"type":"stdio","command":"fixture-mcp"}}}
        });
        storage::write(&root.join("data/tool-extensions.json"), &current).unwrap();
        super::super::project_inputs::refresh_saved_configuration(&host, &registration, &mut inputs).await.unwrap();
        assert!(!inputs.options.history_only);
        assert_eq!(
            inputs.environment.get("SSH_AUTH_SOCK").cloned(),
            std::env::var("SSH_AUTH_SOCK").ok(),
            "stopped GUI project wake-up must replace stale pre-reboot SSH_AUTH_SOCK with live Host env"
        );
        assert_eq!(
            inputs.environment.get("CONDA_PREFIX").cloned(),
            std::env::var("CONDA_PREFIX").ok(),
            "stopped GUI project wake-up must evict removed runtime variables"
        );
        let path = &inputs.environment["AREAL_HARNESS_TOOL_EXTENSIONS"];
        assert_ne!(path, obsolete.to_str().unwrap());
        let rebuilt: Value = storage::read(Path::new(path)).unwrap();
        assert_eq!(rebuilt, current);
        let extensions: areal_engine::tools::ToolExtensions = serde_json::from_value(rebuilt).unwrap();
        extensions.validate().unwrap();
        assert!(extensions.mcp_servers.contains_key("ordinary"));
        assert_eq!(std::fs::read(&obsolete).unwrap(), old_bytes);
        assert_eq!(std::fs::read(&saved).unwrap(), saved_bytes, "candidate preparation must not overwrite the active launch record");
        let first = inputs.environment["AREAL_HARNESS_TOOL_EXTENSIONS"].clone();
        super::super::project_inputs::refresh_saved_configuration(&host, &registration, &mut inputs).await.unwrap();
        assert_eq!(inputs.environment["AREAL_HARNESS_TOOL_EXTENSIONS"], first);
        // 源配置错误仍禁止执行，不能通过忽略未知字段恢复已退役能力。
        storage::write(&root.join("data/tool-extensions.json"), &json!({"genUi":true})).unwrap();
        super::super::project_inputs::refresh_saved_configuration(&host, &registration, &mut inputs).await.unwrap();
        assert!(inputs.options.history_only);
        let mut cli = registration.clone();
        cli.source = crate::ProjectSource::Cli;
        let before = serde_json::to_value(&inputs).unwrap();
        super::super::project_inputs::refresh_saved_configuration(&host, &cli, &mut inputs).await.unwrap();
        assert_eq!(serde_json::to_value(&inputs).unwrap(), before);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn projectless_allocations_keep_original_roots_without_node() {
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let options=fixture_options(&host,&source,input.options,None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source,options,None).unwrap();
        let base=root.join("tasks");storage::private_dir(&base).unwrap();
        { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&base,std::fs::Permissions::from_mode(0o755)).unwrap(); }
        let call=|params:Value| {let host=host.clone();let source=source.clone();async move {
            desktop_command(&host,"local","projectless",&json!({"params":{"sourceId":source,"command":"projectless","request":params}})).await
        }};
        let directory=call(json!({"operation":"directory","path":base})).await.unwrap();
        assert_eq!(directory["directory"],json!(base));
        let id=uuid::Uuid::new_v4().to_string();
        let (first,second)=tokio::join!(call(json!({"operation":"prepare","requestId":id})),call(json!({"operation":"prepare","requestId":id})));
        let first=first.unwrap();assert_eq!(first,second.unwrap());assert_eq!(first["cwd"],json!(base.join(&id)));
        let allocations:Value=storage::read(&root.join("data/projectless-drafts.json")).unwrap();assert_eq!(allocations[&id]["root"],first["cwd"]);
        let other=root.join("other");storage::private_dir(&other).unwrap();
        assert!(call(json!({"operation":"prepare","requestId":id,"directory":other})).await.is_err());
        let alias=first["projectId"].as_str().unwrap();
        let projects:Value=storage::read(&root.join("data/projects.json")).unwrap();
        assert_eq!(projects.as_array().unwrap().iter().filter(|row|row["id"]==alias).count(),1);
        assert_eq!(projects.as_array().unwrap().iter().find(|row|row["id"]==alias).unwrap()["projectlessRequestId"],id);
        let normal=root.join("normal");storage::private_dir(&normal).unwrap();
        super::super::worktree_catalog::add_project(&host,&source,json!({"root":normal})).await.unwrap();
        assert!(call(json!({"operation":"prepare","requestId":uuid::Uuid::new_v4().to_string(),"directory":normal})).await.is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn projectless_native_catalog_and_scratch_share_source_authority() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (host,mut input,source)=resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let config=root.join("config");storage::private_dir(&config).unwrap();
        storage::write_bytes(&config.join("config.toml"),b"schema_version=1\n[model]\nprovider='fixture'\nname='example'\n[model.providers.fixture]\nprotocol='responses'\nendpoint='http://127.0.0.1:9/private-endpoint'\napi_key_env='PROJECTLESS_FIXTURE_KEY'\n").unwrap();
        input.options["configHome"]=json!(config);
        let options=fixture_options(&host,&source,input.options,Some(std::collections::BTreeMap::from([("PROJECTLESS_FIXTURE_KEY".into(),"private-fixture-value".into())]))).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source,options,None).unwrap();
        let call=|mut request:Value|{let host=host.clone();async move {
            request["commandId"]=json!(uuid::Uuid::new_v4().to_string());
            let result=crate::server::native_desktop::gateway(&host,"native-projectless","projectless.command",request).await?;
            Ok::<_,anyhow::Error>(result.get("receipt").cloned().unwrap_or(result))
        }};
        let catalog=call(json!({"operation":"catalog"})).await.unwrap();
        assert!(catalog["models"].as_array().unwrap().iter().any(|row|row["modelId"]=="example" && row["available"]==true));
        let encoded=serde_json::to_string(&catalog).unwrap();assert!(!encoded.contains("private-endpoint"));assert!(!encoded.contains("private-fixture-value"));
        let scratch=call(json!({"operation":"scratch"})).await.unwrap();
        assert_eq!(scratch["cwd"],json!(config.join("scratch")));
        assert_eq!(scratch,call(json!({"operation":"scratch"})).await.unwrap());
        assert!(call(json!({"operation":"prepare","requestId":uuid::Uuid::new_v4().to_string(),"directory":root.join("../escape")})).await.is_err());
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_resource_settings_own_skills_hooks_and_revisions_without_node() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let options=fixture_options(&host,&source,input.options,None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source,options,None).unwrap();
        let workspace=root.join("project");storage::private_dir(&workspace).unwrap();
        let project=super::super::worktree_catalog::add_project(&host,&source,json!({"root":workspace})).await.unwrap()["projectId"].as_str().unwrap().to_owned();
        let command=|request:Value|{let host=host.clone();let source=source.clone();async move {
            desktop_command(&host,"local","resources",&json!({"params":{"sourceId":source,"command":"resources","request":request}})).await
        }};
        let initial=crate::server::native_desktop::gateway(&host,"resources","resources.command",json!({"operation":"skills","scope":"user"})).await.unwrap();
        assert_eq!(initial["revision"],0);
        assert!(crate::server::native_desktop::gateway(&host,"resources","resources.command",json!({"operation":"skills","scope":"user","root":"/untrusted"})).await.is_err());
        let saved=command(json!({"operation":"skillSave","scope":"user","id":"shared","name":"User skill","description":"fixture","content":"Read the current task.","expectedRevision":0})).await.unwrap();
        assert_eq!(saved,json!({"revision":1,"warning":null}));
        let user=command(json!({"operation":"skills","scope":"user"})).await.unwrap();
        assert_eq!(user["data"][0]["name"],"User skill");assert_eq!(user["data"][0]["managed"],false);
        assert_eq!(user["data"][0]["root"],json!(root.join(".agents/skills/shared")));
        assert!(!root.join("data/resources/user/skills/shared").exists());
        assert!(command(json!({"operation":"skills","scope":"user","includeDefaultSelection":true})).await.is_err());
        let old=std::fs::read(root.join("data/resources.json")).unwrap();
        assert!(command(json!({"operation":"skillToggle","scope":"user","id":"shared","enabled":false,"expectedRevision":0})).await.is_err());
        assert_eq!(std::fs::read(root.join("data/resources.json")).unwrap(),old);
        command(json!({"operation":"skillSave","scope":"project","projectId":project,"id":"shared","name":"Project skill","content":"Local task.","expectedRevision":1})).await.unwrap();
        let user=command(json!({"operation":"skills","scope":"user","projectId":project})).await.unwrap();assert_eq!(user["data"][0]["overridden"],true);
        let read=command(json!({"operation":"skillRead","scope":"project","projectId":project,"id":"shared"})).await.unwrap();assert!(read["content"].as_str().unwrap().contains("Local task."));
        let path=workspace.join(".agents/skills/shared/SKILL.md");
        assert!(path.is_file());
        let original=std::fs::read(&path).unwrap();
        assert!(command(json!({"operation":"skillSave","scope":"project","projectId":project,"id":"shared","content":"Do not overwrite.","expectedRevision":2})).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(),original);
        let preview=command(json!({"operation":"skills","scope":"project","projectId":project,"includeDefaultSelection":true})).await.unwrap();
        assert_eq!(preview["defaultSelection"][0]["name"],"Project skill");
        assert_eq!(preview["defaultSelection"][0]["revision"],preview["data"][0]["revision"]);
        assert_eq!(preview["defaultSelection"][1],crate::builtin_skills::reference());
        command(json!({"operation":"skillToggle","scope":"project","projectId":project,"id":"shared","enabled":false,"expectedRevision":2})).await.unwrap();
        assert_eq!(command(json!({"operation":"skills","scope":"project","projectId":project})).await.unwrap()["data"][0]["enabled"],false);
        let preview=command(json!({"operation":"skills","scope":"project","projectId":project,"includeDefaultSelection":true})).await.unwrap();
        assert_eq!(preview["defaultSelection"],json!([crate::builtin_skills::reference()]),"disabled project skill shadows the user skill in the next chat");
        let registration=super::super::worktree_catalog::project(&host,&source,&project).unwrap();
        let inputs:crate::LaunchInputs=storage::read(&host.home.join("host/launch").join(storage::digest(registration.project_id.as_bytes())).join("inputs.json")).unwrap();
        crate::schedule_resources::materialize(&host.home,&registration,&inputs).expect("GUI resource state without a retired mcp field must remain usable by native preparation");
        let hooks=command(json!({"operation":"hooks"})).await.unwrap();
        let next=command(json!({"operation":"hooksSave","expectedRevision":hooks["revision"],"hooks":[{"name":"audit","event":"PostToolUse","matcher":"*","argv":["echo","fixture"],"timeoutMs":1000}]})).await.unwrap();
        assert_ne!(next["revision"],hooks["revision"]);assert_eq!(next["hooks"][0]["name"],"audit");assert_eq!(next["projects"][0]["connected"],false);assert_eq!(next["projects"][0]["applied"],false);
        assert!(command(json!({"operation":"hooksSave","expectedRevision":hooks["revision"],"hooks":[]})).await.is_err());
        let builtin=command(json!({"operation":"builtinSkill","id":"openai-skill-creator"})).await.unwrap();assert_eq!(builtin["skill"]["id"],"openai-skill-creator");assert_eq!(builtin["provenance"]["upstream"],"https://github.com/openai/skills");
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_cloud_settings_bind_tokens_to_the_saved_service_without_node() {
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (mut host,input,source)=resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault=crate::vault::Vault::isolated_files(&host.home);

        let options=fixture_options(&host,&source,input.options,None).unwrap();
        let _=crate::server::workbench_route::fixture_options(&host,&source,options,None).unwrap();
        let command=|request:Value|{let host=host.clone();let source=source.clone();async move {
            desktop_command(&host,"local","cloud",&json!({"params":{"sourceId":source,"command":"cloud","request":request}})).await
        }};
        assert_eq!(command(json!({"operation":"status"})).await.unwrap(),json!({"baseURL":"","tokenConfigured":false}));
        let legacy=root.join("data/cloud.json");let raw=br#"{"baseURL":"https://legacy.example.invalid","secret":"synthetic-ciphertext"}"#;storage::write_bytes(&legacy,raw).unwrap();
        assert!(command(json!({"operation":"status"})).await.is_err());
        assert!(command(json!({"operation":"save","baseURL":"https://cloud.example.invalid","token":"synthetic"})).await.is_err());
        let direct=json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"expectedRevision":0,"slot":{"kind":"cloudAccount","sourceId":source},"value":Value::Null});
        assert!(host.registry.vault.dispatch_async("vault.replace",direct,&host.identity.generation,&host.registry).await.is_err());
        assert_eq!(host.registry.vault.cloud_revision(&source).unwrap(),0);
        assert_eq!(std::fs::read(&legacy).unwrap(),raw);
        std::fs::rename(&legacy,legacy.with_extension("archive")).unwrap();
        let expected=json!({"baseURL":"wss://cloud.example.invalid/openapi/v1/app-server","tokenConfigured":true});
        assert_eq!(command(json!({"operation":"save","baseURL":"https://cloud.example.invalid","token":"synthetic-cloud-secret"})).await.unwrap(),expected);
        assert_eq!(command(json!({"operation":"save","baseURL":"https://cloud.example.invalid"})).await.unwrap(),expected);
        for invalid in [" ","\n","valid\rvalue"] {
            assert!(command(json!({"operation":"save","baseURL":"https://cloud.example.invalid","token":invalid})).await.is_err());
        }
        for operation in storage::json_records(&host.home.join("host/vault-operations"),false).unwrap() {
            assert!(!std::fs::read_to_string(operation).unwrap().contains("synthetic-cloud-secret"),"credential values cannot enter operation receipts");
        }
        assert!(command(json!({"operation":"save","baseURL":"https://other.example.invalid"})).await.is_err());
        assert_eq!(command(json!({"operation":"status"})).await.unwrap(),expected);
        for base in ["https://user:pass@cloud.example.invalid","https://cloud.example.invalid/?token=private","file:///tmp/cloud","https://cloud.example.invalid/app-server/workspace"] {
            assert!(command(json!({"operation":"save","baseURL":base,"token":"synthetic-cloud-secret"})).await.is_err());
        }
        assert!(!serde_json::to_string(&command(json!({"operation":"status"})).await.unwrap()).unwrap().contains("synthetic-cloud-secret"));
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn configured_cloud_handshake_cannot_publish_after_token_revision_changes() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
        Message,
        handshake::server::{Request, Response},
    };
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            let options = fixture_options(&host, &source, input.options, None).unwrap();
            crate::server::workbench_route::fixture_options(&host, &source, options, None).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("ws://{}/app-server/", listener.local_addr().unwrap());
            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":base,"token":"synthetic-original-token"}),
                )
                .await
                .unwrap();
            let (ready, observed) = tokio::sync::oneshot::channel();
            let (release, resume) = tokio::sync::oneshot::channel();
            let server = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                #[expect(
                    clippy::result_large_err,
                    reason = "tungstenite 握手回调要求按值返回 HTTP 错误响应"
                )]
                let mut socket = tokio_tungstenite::accept_hdr_async(
                    stream,
                    |request: &Request, response: Response| {
                        assert_eq!(
                            request.headers().get("authorization").unwrap(),
                            "Bearer synthetic-original-token"
                        );
                        Ok(response)
                    },
                )
                .await
                .unwrap();
                let mut ready = Some(ready);
                let mut resume = Some(resume);
                while let Some(Ok(Message::Text(raw))) = socket.next().await {
                    let request: Value = serde_json::from_str(&raw).unwrap();
                    if request.get("id").is_none() {
                        continue;
                    }
                    let result = match request["method"].as_str().unwrap() {
                        "initialize" => json!({}),
                        "areal/capabilities" => {
                            ready.take().unwrap().send(()).unwrap();
                            resume.take().unwrap().await.unwrap();
                            json!({"apiVersion":"areal.core.v1","methods":[]})
                        }
                        other => panic!("unexpected {other}"),
                    };
                    socket
                        .send(Message::Text(
                            json!({"jsonrpc":"2.0","id":request["id"],"result":result})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
            });
            let connecting_host = host.clone();
            let connecting_source = source.clone();
            let connecting_base = base.clone();
            let connecting = tokio::task::spawn_local(async move {
                connecting_host
                    .gateway
                    .workbench
                    .cloud
                    .attach(
                        &connecting_host,
                        &connecting_source,
                        &json!({"baseURL":connecting_base}),
                    )
                    .await
            });
            observed.await.unwrap();
            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":base,"token":"synthetic-new-token"}),
                )
                .await
                .unwrap();
            release.send(()).unwrap();
            assert!(
                connecting
                    .await
                    .unwrap()
                    .unwrap_err()
                    .to_string()
                    .contains("TARGET_CHANGED")
            );
            server.await.unwrap();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_cloud_sessions_create_and_submit_without_node_or_local_core() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
        Message,
        handshake::server::{Request, Response},
    };
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (mut host,input,source)=resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault=crate::vault::Vault::isolated_files(&host.home);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let options=fixture_options(&host,&source,input.options,None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source,options,None).unwrap();
        let workspace=root.join("workspace");storage::private_dir(&workspace).unwrap();
        let alias=super::super::worktree_catalog::add_project(&host,&source,json!({"root":workspace})).await.unwrap()["projectId"].as_str().unwrap().to_owned();
        let registration=super::super::worktree_catalog::project(&host,&source,&alias).unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        host.gateway.workbench.cloud.settings(&host,&source,&json!({"operation":"save","baseURL":format!("ws://{}/app-server/",listener.local_addr().unwrap()),"token":"synthetic-cloud-token"})).await.unwrap();
        let calls=Rc::new(RefCell::new(Vec::<Value>::new()));let observed=calls.clone();
        let creation_id=uuid::Uuid::new_v4().to_string();let requested_id=creation_id.clone();
        let server=tokio::task::spawn_local(async move {
            let (stream,_)=listener.accept().await.unwrap();
            #[expect(clippy::result_large_err, reason = "tungstenite 握手回调要求按值返回 HTTP 错误响应")]
            let mut socket=tokio_tungstenite::accept_hdr_async(stream,move|request:&Request,response:Response|{
                assert_eq!(request.headers().get("authorization").unwrap(),"Bearer synthetic-cloud-token");
                assert_eq!(request.uri().path(),format!("/app-server/{requested_id}/"));Ok(response)
            }).await.unwrap();
            let upload = tokio::task::spawn_local(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut head=Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(stream.read_u8().await.unwrap());
                    assert!(head.len()<8192);
                }
                let head=String::from_utf8(head).unwrap().to_lowercase();
                assert!(head.starts_with("post /app-server/"));
                assert!(head.contains("/areal/blobs?threadid=native-cloud-thread http/1.1"));
                assert!(head.contains("authorization: bearer synthetic-cloud-token\r\n"));
                let mut body=[0;5];stream.read_exact(&mut body).await.unwrap();assert_eq!(&body,b"hello");
                let body=json!({"uri":format!("areal://blob/{}",storage::digest(b"hello")),"mimeType":"text/plain","sizeBytes":5}).to_string();
                let response=format!("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                stream.write_all(response.as_bytes()).await.unwrap();
            });
            let mut thread=json!({"id":"native-cloud-thread","turns":[],"status":{"type":"idle"},"desktop":{"archived":false,"configuration":{"revision":0}}});
            while let Some(Ok(Message::Text(raw)))=socket.next().await {
                let request:Value=serde_json::from_str(&raw).unwrap();if request.get("id").is_none(){continue;}
                observed.borrow_mut().push(request.clone());
                let result=match request["method"].as_str().unwrap() {
                    "initialize"=>json!({}),
                    "areal/capabilities"=>json!({"apiVersion":"areal.core.v1","methods":["areal/profile/list","areal/thread/start","thread/read","areal/thread/observe","areal/conversation/history","areal/turn/start","turn/interrupt","areal/request/read","areal/side/create","areal/side/close"],"features":{"sideExecutableV2":true,"conversationObservation":true,"threadCreationJournal":{"binding":{"identity":"remote-cloud-store","journalEpoch":"epoch","coreInstanceId":"remote-core"}}},"methodSemantics":{"areal/thread/start":{"effect":"mutation","receipt":"management"},"areal/turn/start":{"effect":"mutation","receipt":"management"},"turn/interrupt":{"effect":"mutation","receipt":"management"}}}),
                    "areal/profile/list"=>json!({"data":[{"id":"remote-default","revision":"v1"}]}),
                    "areal/model/list"=>json!({"data":[{"providerId":"remote","modelId":"remote-model","displayName":"Remote model","available":true}]}),
                    "areal/thread/start"=>{
                        assert_eq!(request["params"]["agentProfile"],json!({"id":"remote-default","revision":"v1"}));
                        assert!(request["params"].get("dynamicTools").is_none_or(|tools|tools==&json!([])));
                        json!({"thread":thread,"requestId":request["params"]["requestId"]})
                    },
                    "thread/read"|"areal/thread/observe"=>json!({"thread":thread}),
                    "areal/request/read"=>json!({"data":[]}),
                    "areal/turn/start"=>{
                        let turn=json!({"id":"native-cloud-turn","status":"completed","items":[{"id":"answer","type":"agentMessage","text":"REMOTE_OK"}]});
                        thread["turns"].as_array_mut().unwrap().push(turn.clone());
                        json!({"threadId":thread["id"],"turn":turn,"requestId":request["params"]["requestId"],"accepted":true})
                    },
                    "turn/interrupt"=>json!({}),
                    other=>panic!("unexpected {other}"),
                };
                socket.send(Message::Text(json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string().into())).await.unwrap();
            }
            upload.await.unwrap();
        });
        let command=|request:Value|{let host=host.clone();let source=source.clone();async move {desktop_command(&host,"local","cloud-session",&json!({"params":{"sourceId":source,"command":"cloudSession","request":request}})).await}};
        let request=json!({"operation":"create","projectId":alias,"requestId":creation_id});
        let created=command(request.clone()).await.unwrap();
        assert_eq!(created,json!({"threadId":"native-cloud-thread","sessionId":creation_id}));
        assert_eq!(command(request).await.unwrap(),created);
        let view=serde_json::to_value(host.read_models.shell(&host).await.unwrap()).unwrap();
        let remote=view["projects"].as_array().unwrap().iter().find(|row|row["logicalProjectId"]==registration.project_id && row["summaries"]["items"].as_array().is_some_and(|rows|rows.iter().any(|row|row["id"]=="native-cloud-thread"))).expect("native shell must publish the real remote Thread under its logical project");
        assert_eq!(remote["state"],"ready");assert!(remote["serviceGeneration"].is_string());
        let virtual_id=remote["projectId"].as_str().unwrap();
        let mut gateway=crate::server::gateway_owner::LocalSession::new(host.clone(),"native-cloud-reader".into()).unwrap();
        let activated=gateway.request(&json!({"id":"cloud-activate","method":"project.activate","context":{"projectId":virtual_id},"params":{}})).await.unwrap();
        assert_eq!(activated["state"],"ready");
        assert!(!remote["workspace"].as_str().unwrap().is_empty());
        assert!(host.schedules.connections.shared_identity(&host,virtual_id).is_ok());

        let sent=command(json!({"operation":"send","projectId":alias,"threadId":"native-cloud-thread","text":"Hello remote"})).await.unwrap();
        assert_eq!(sent["turn"]["id"],"native-cloud-turn");
        command(json!({"operation":"stop","projectId":alias,"threadId":"native-cloud-thread","turnId":"native-cloud-turn"})).await.unwrap();
        let opened=gateway.request(&json!({"id":"cloud-read","method":"session.open","context":{"projectId":virtual_id,"serviceGeneration":remote["serviceGeneration"]},"params":{"threadId":"native-cloud-thread","view":"conversation"}})).await.unwrap();
        assert_eq!(opened["snapshot"]["thread"]["turns"][0]["items"][0]["text"],"REMOTE_OK");
        assert!(gateway.request(&json!({"id":"cloud-other","method":"session.open","context":{"projectId":virtual_id,"serviceGeneration":remote["serviceGeneration"]},"params":{"threadId":"another-thread","view":"conversation"}})).await.is_err());
        let models=gateway.request(&json!({"id":"cloud-models","method":"project.models","context":{"projectId":virtual_id},"params":{}})).await.unwrap();
        assert_eq!(models["models"][0]["modelId"],"remote-model");
        gateway.set_adapter_features(true,true);
        let page=gateway.request(&json!({"id":"cloud-page","method":"project.models.page","context":{"projectId":virtual_id},"params":{}})).await.unwrap();
        assert_eq!(page["models"][0]["id"],"remote-model");
        assert_eq!(page["features"]["sideExecutableV2"],true);
        assert_eq!(page["features"],models["features"]);
        let uploaded=gateway.request(&json!({"id":"cloud-upload","method":"attachment.upload","context":{"projectId":virtual_id,"gatewayGeneration":host.identity.generation,"grantRevision":0,"serviceGeneration":remote["serviceGeneration"]},"params":{"threadId":"native-cloud-thread","uploadId":uuid::Uuid::new_v4().to_string(),"mimeType":"text/plain","sizeBytes":5,"offset":0,"base64":"aGVsbG8="}})).await.unwrap();
        assert_eq!(uploaded["attachment"]["uri"],format!("areal://blob/{}",storage::digest(b"hello")));
        assert!(host.gateway.workbench.cloud.sessions.scope(&host,virtual_id).is_ok());
        {
            let calls = calls.borrow();
            assert_eq!(
                calls
                    .iter()
                    .filter(|call| call["method"] == "areal/thread/start")
                    .count(),
                1
            );
            assert_eq!(
                calls
                    .iter()
                    .filter(|call| call["method"] == "areal/turn/start")
                    .count(),
                1
            );
        }
        assert!(host.slots.borrow()[&registration.project_id].service.is_none());
        let unknown_id=uuid::Uuid::new_v4().to_string();
        let home=super::super::library_store::source_home(&host,&source).unwrap();
        let path=home.join("cloud-sessions.json");
        let mut rows:Vec<Value>=storage::read(&path).unwrap();
        rows.push(json!({"id":unknown_id,"projectId":alias,"binding":{"baseURL":"ws://example.invalid/app-server/old","threadRequestId":unknown_id},"originalUnknown":true}));
        storage::write(&path,&rows).unwrap();
        let original=std::fs::read(&path).unwrap();
        assert!(command(json!({"operation":"create","projectId":alias,"requestId":unknown_id})).await.unwrap_err().to_string().contains("SUBMISSION_UNKNOWN"));
        assert_eq!(std::fs::read(&path).unwrap(),original);
        host.gateway.workbench.cloud.settings(&host,&source,&json!({"operation":"save","baseURL":host.gateway.workbench.cloud.settings(&host,&source,&json!({"operation":"status"})).await.unwrap()["baseURL"],"token":"revised-synthetic-token"})).await.unwrap();
        assert!(host.gateway.workbench.cloud.sessions.scope(&host,virtual_id).is_err());
        assert!(host.schedules.connections.shared_identity(&host,virtual_id).is_err());
        host.gateway.workbench.cloud.sessions.close_all(&host);server.await.unwrap();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn cold_persisted_cloud_session_opens_atomically_and_classifies_remote_http_failures() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request, Response},
    };
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let options = fixture_options(&host, &source, input.options, None).unwrap();
            crate::server::workbench_route::fixture_options(&host,&source, options, None)
                .unwrap();
            let workspace = root.join("workspace");
            storage::private_dir(&workspace).unwrap();
            let alias = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap()["projectId"]
                .as_str()
                .unwrap()
                .to_owned();

            // 1. 远端 HTTP 401 -> CLOUD_AUTH_REJECTED (不再压成 CORE_UNAVAILABLE)
            let auth_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let auth_addr = auth_listener.local_addr().unwrap();
            let record_id = uuid::Uuid::new_v4().to_string();
            let auth_server = tokio::task::spawn_local(async move {
                let (stream, _) = auth_listener.accept().await.unwrap();
                #[expect(clippy::result_large_err, reason = "tungstenite 握手回调要求按值返回 HTTP 错误响应")]
                let reject = |_req: &Request,
                              _resp: Response|
                 -> std::result::Result<Response, ErrorResponse> {
                    Err(tokio_tungstenite::tungstenite::http::Response::builder()
                        .status(401)
                        .body(Some("unauthorized".into()))
                        .unwrap())
                };
                let _ = tokio_tungstenite::accept_hdr_async(stream, reject).await;
            });
            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":format!("ws://{auth_addr}/app-server/"),"token":"bad-token"}),
                )
                .await
                .unwrap();
            let home = super::super::library_store::source_home(&host, &source).unwrap();
            let virtual_id = format!("cloud-session:{source}:{record_id}");
            storage::write(
                &home.join("cloud-sessions.json"),
                &json!([{
                    "id": record_id,
                    "projectId": alias,
                    "title": "Cloud · 冷启动测试",
                    "createdAt": 1700000000,
                    "updatedAt": 1700000001,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{auth_addr}/app-server/{record_id}/"),
                        "workspace": record_id,
                        "createId": record_id,
                        "threadRequestId": record_id,
                        "threadId": "cold-thread-1",
                        "cwd": "/home/workspace"
                    }
                }]),
            )
            .unwrap();
            let mut gateway =
                crate::server::gateway_owner::LocalSession::new(host.clone(), "cold-reader".into())
                    .unwrap();
            let err = gateway
                .request(&json!({
                    "id": "cold-401",
                    "method": "session.open",
                    "context": { "projectId": virtual_id },
                    "params": { "threadId": "cold-thread-1", "view": "conversation", "mode": "auto" }
                }))
                .await
                .unwrap_err();
            let wire_err = err.downcast_ref::<crate::wire::Error>().expect("must return structured wire::Error");
            assert_eq!(wire_err.code, "CLOUD_AUTH_REJECTED");
            assert_eq!(wire_err.stage, Some("cloud_connect"));
            assert_eq!(wire_err.detail.as_deref(), Some("remote gateway HTTP 401"));
            assert_eq!(wire_err.retryable, Some(false));
            auth_server.await.unwrap();

            // 2. 正常冷启动：仅有 cloud-sessions.json 持久记录（无内存 Scope、未预调 project.activate），
            // 直接 session.open(mode: "auto") 原子完成连接与观察，且绝不触发 areal/thread/start。
            let ok_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let ok_addr = ok_listener.local_addr().unwrap();
            let ok_record = uuid::Uuid::new_v4().to_string();
            let ok_virtual = format!("cloud-session:{source}:{ok_record}");
            let starts = Rc::new(std::cell::Cell::new(0usize));
            let starts_srv = starts.clone();
            let ok_server = tokio::task::spawn_local(async move {
                let (stream, _) = ok_listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let thread = json!({
                    "id": "cold-thread-ok",
                    "turns": [{"id": "t1", "status": "completed", "items": [{"id": "i1", "type": "agentMessage", "text": "COLD_RECOVERED"}]}],
                    "status": {"type": "idle"},
                    "desktop": {"archived": false, "configuration": {"revision": 1}}
                });
                while let Some(Ok(Message::Text(raw))) = socket.next().await {
                    let req: Value = serde_json::from_str(&raw).unwrap();
                    if req.get("id").is_none() {
                        continue;
                    }
                    let result = match req["method"].as_str().unwrap() {
                        "initialize" => json!({}),
                        "areal/capabilities" => json!({
                            "apiVersion": "areal.core.v1",
                            "methods": ["areal/thread/observe", "thread/read"],
                            "features": {"conversationObservation": true}
                        }),
                        "areal/thread/start" => {
                            starts_srv.set(starts_srv.get() + 1);
                            panic!("cold session open must never replay areal/thread/start");
                        }
                        "areal/thread/observe" | "thread/read" => json!({"thread": thread}),
                        other => panic!("unexpected remote method {other}"),
                    };
                    socket
                        .send(Message::Text(
                            json!({"jsonrpc": "2.0", "id": req["id"], "result": result})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
            });
            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":format!("ws://{ok_addr}/app-server/"),"token":"valid-token"}),
                )
                .await
                .unwrap();
            storage::write(
                &home.join("cloud-sessions.json"),
                &json!([{
                    "id": ok_record,
                    "projectId": alias,
                    "title": "Cloud · 冷启动恢复",
                    "createdAt": 1700000000,
                    "updatedAt": 1700000002,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{ok_addr}/app-server/{ok_record}/"),
                        "workspace": ok_record,
                        "createId": ok_record,
                        "threadRequestId": ok_record,
                        "threadId": "cold-thread-ok",
                        "cwd": "/home/workspace"
                    }
                }]),
            )
            .unwrap();
            let shell_before = serde_json::to_value(host.read_models.shell(&host).await.unwrap()).unwrap();
            let cold_proj = shell_before["projects"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["projectId"] == ok_virtual)
                .unwrap();
            assert_eq!(cold_proj["kind"], "cloud");
            assert_eq!(cold_proj["state"], "unavailable");

            let opened = gateway
                .request(&json!({
                    "id": "cold-open-ok",
                    "method": "session.open",
                    "context": { "projectId": ok_virtual },
                    "params": { "threadId": "cold-thread-ok", "view": "conversation", "mode": "auto" }
                }))
                .await
                .unwrap();
            assert_eq!(
                opened["snapshot"]["thread"]["turns"][0]["items"][0]["text"],
                "COLD_RECOVERED"
            );
            assert_eq!(starts.get(), 0);
            host.gateway.workbench.cloud.sessions.close_all(&host);
            ok_server.await.unwrap();

            // 3. 并发旧租约恢复（IfLease）只建一个新租约 B，且 observe-only 允许复用在线租约但禁止唤醒离线会话。
            let lease_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let lease_addr = lease_listener.local_addr().unwrap();
            let lease_record = uuid::Uuid::new_v4().to_string();
            let lease_virtual = format!("cloud-session:{source}:{lease_record}");
            let attach_count = Rc::new(std::cell::Cell::new(0usize));
            let attach_srv = attach_count.clone();
            let lease_server = tokio::task::spawn_local(async move {
                let mut tasks = tokio::task::JoinSet::new();
                while let Ok((stream, _)) = lease_listener.accept().await {
                    let count = attach_srv.get() + 1;
                    attach_srv.set(count);
                    tasks.spawn_local(async move {
                        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                        let thread = json!({
                            "id": "lease-thread",
                            "turns": [{"id": "t1", "status": "completed", "items": [{"id": "i1", "type": "agentMessage", "text": format!("LEASE_{count}")}]}],
                            "status": {"type": "idle"},
                            "desktop": {"archived": false, "configuration": {"revision": 1}}
                        });
                        while let Some(Ok(Message::Text(raw))) = socket.next().await {
                            let req: Value = serde_json::from_str(&raw).unwrap();
                            if req.get("id").is_none() {
                                continue;
                            }
                            let result = match req["method"].as_str().unwrap() {
                                "initialize" => json!({}),
                                "areal/capabilities" => json!({
                                    "apiVersion": "areal.core.v1",
                                    "methods": ["areal/thread/observe", "thread/read"],
                                    "features": {"conversationObservation": true}
                                }),
                                "areal/thread/observe" | "thread/read" => json!({"thread": thread}),
                                _ => json!({}),
                            };
                            if socket
                                .send(Message::Text(
                                    json!({"jsonrpc": "2.0", "id": req["id"], "result": result})
                                        .to_string()
                                        .into(),
                                ))
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                    });
                    if count >= 2 {
                        break;
                    }
                }
                while tasks.join_next().await.is_some() {}
            });
            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":format!("ws://{lease_addr}/app-server/"),"token":"valid-token"}),
                )
                .await
                .unwrap();
            storage::write(
                &home.join("cloud-sessions.json"),
                &json!([{
                    "id": lease_record,
                    "projectId": alias,
                    "title": "Cloud · 并发恢复与权限",
                    "createdAt": 1700000000,
                    "updatedAt": 1700000003,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{lease_addr}/app-server/{lease_record}/"),
                        "workspace": lease_record,
                        "createId": lease_record,
                        "threadRequestId": lease_record,
                        "threadId": "lease-thread",
                        "cwd": "/home/workspace"
                    }
                }]),
            )
            .unwrap();
            // 离线状态下只读权限（Static(false)）禁止唤醒 Cloud 沙箱。
            let observe_cold = host
                .gateway
                .workbench
                .cloud
                .sessions
                .ensure_connected(
                    &host,
                    &lease_virtual,
                    super::super::cloud_sessions::CloudReconnect::Reuse,
                    &super::super::cloud_sessions::CloudActivationAuth::Static(false),
                )
                .await
                .unwrap_err();
            assert_eq!(
                observe_cold.downcast_ref::<crate::wire::Error>().map(|e| e.code),
                Some("FORBIDDEN")
            );
            assert_eq!(attach_count.get(), 0);

            // 提交权限建立租约 A 后，只读权限可以复用已建立的租约 A（不新建连接）。
            let (scope_a, reused_a) = host
                .gateway
                .workbench
                .cloud
                .sessions
                .ensure_connected(
                    &host,
                    &lease_virtual,
                    super::super::cloud_sessions::CloudReconnect::Reuse,
                    &super::super::cloud_sessions::CloudActivationAuth::Static(true),
                )
                .await
                .unwrap();
            assert!(!reused_a);
            assert_eq!(attach_count.get(), 1);
            let (scope_obs, reused_obs) = host
                .gateway
                .workbench
                .cloud
                .sessions
                .ensure_connected(
                    &host,
                    &lease_virtual,
                    super::super::cloud_sessions::CloudReconnect::Reuse,
                    &super::super::cloud_sessions::CloudActivationAuth::Static(false),
                )
                .await
                .unwrap();
            assert!(reused_obs);
            assert_eq!(scope_obs.lease, scope_a.lease);
            assert_eq!(attach_count.get(), 1);

            let partial = |id: &str, generation: &str, offset: usize| json!({
                "id":"lease-upload","method":"attachment.upload",
                "context":{"projectId":lease_virtual,"gatewayGeneration":host.identity.generation,"grantRevision":0,"serviceGeneration":generation},
                "params":{"threadId":"lease-thread","uploadId":id,"mimeType":"text/plain","sizeBytes":4,"offset":offset,"base64":"eA=="}
            });
            let old_ids: Vec<_> = (0..4).map(|_| uuid::Uuid::new_v4().to_string()).collect();
            for id in &old_ids {
                assert_eq!(gateway.request(&partial(id, &scope_a.identity.1, 0)).await.unwrap()["receivedBytes"], 1);
            }
            let new_id = uuid::Uuid::new_v4().to_string();
            assert_eq!(gateway.request(&partial(&new_id, &scope_a.identity.1, 0)).await.unwrap_err().to_string(), "CAPACITY_EXCEEDED");

            // 模拟两个客户端同时因租约 A 失效触发 IfLease(scope_a.lease) 恢复：
            // 第一个安装继任租约 B，第二个在门锁内发现当前已是 B，直接复用 B，绝不拆毁 B 重建第三次！
            let (res_1, res_2) = tokio::join!(
                host.gateway.workbench.cloud.sessions.ensure_connected(
                    &host,
                    &lease_virtual,
                    super::super::cloud_sessions::CloudReconnect::IfLease(scope_a.lease.clone()),
                    &super::super::cloud_sessions::CloudActivationAuth::Static(true),
                ),
                host.gateway.workbench.cloud.sessions.ensure_connected(
                    &host,
                    &lease_virtual,
                    super::super::cloud_sessions::CloudReconnect::IfLease(scope_a.lease.clone()),
                    &super::super::cloud_sessions::CloudActivationAuth::Static(true),
                ),
            );
            let (scope_b1, _) = res_1.unwrap();
            let (scope_b2, _) = res_2.unwrap();
            assert_ne!(scope_b1.lease, scope_a.lease);
            assert_eq!(scope_b1.lease, scope_b2.lease);
            assert_eq!(attach_count.get(), 2);
            assert_eq!(gateway.request(&partial(&new_id, &scope_b1.identity.1, 0)).await.unwrap()["receivedBytes"], 1);
            for id in &old_ids {
                for offset in [0, 1] {
                    assert_eq!(gateway.request(&partial(id, &scope_b1.identity.1, offset)).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
                }
            }

            // 旧租约 A 的迟到失败不得覆盖继任租约 B 的健康诊断状态。
            host.gateway.workbench.cloud.sessions.record_failure_for(
                &host,
                &lease_virtual,
                Some(&scope_a.lease),
                &anyhow::anyhow!("late error from A"),
            );
            let shell_after = serde_json::to_value(host.read_models.shell(&host).await.unwrap()).unwrap();
            let lease_proj = shell_after["projects"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["projectId"] == lease_virtual)
                .unwrap();
            assert_eq!(lease_proj["state"], "ready");
            assert_eq!(
                lease_proj["summaries"]["items"][0]["cloud"]["connectionState"],
                "connected"
            );
            assert!(lease_proj["summaries"]["items"][0]["cloud"]["lastError"].is_null());

            host.gateway.workbench.cloud.sessions.close_all(&host);
            lease_server.await.unwrap();
        })
        .await;
}

#[tokio::test]
async fn native_gui_terminal_uses_its_window_and_original_process_receipt() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        fixture_options(&host,&source,input.options,None).unwrap();
        let windows=&host.gateway.workbench.windows;
        let key=super::super::window_terminals::Key::new(&uuid::Uuid::new_v4().to_string(),1).unwrap();
        windows.bind(key,source.clone(),"terminal-main").unwrap();
        host.slots.borrow_mut().remove("project");
        let workspace=root.join("workspace");storage::private_dir(&workspace).unwrap();
        let alias=super::super::worktree_catalog::add_project(&host,&source,json!({"root":workspace})).await.unwrap()["projectId"].as_str().unwrap().to_owned();
        let registration=super::super::worktree_catalog::project(&host,&source,&alias).unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service=areal_protocol::service::Service {
            identity:areal_protocol::service::Identity {protocol_version:1,service_id:"terminal-core".into(),generation:"terminal-generation".into(),workspace:registration.workspace.clone(),data_dir:registration.data_dir.clone(),config_fingerprint:"fixture".into()},
            owner:Some(host.owner()),endpoint:format!("ws://{}/",listener.local_addr().unwrap()),web_url:String::new(),auth_file:root.join("core-auth.json"),log_file:root.join("core.log"),host_pid:1,core_pid:2,state:areal_protocol::service::State::Ready,
        };
        storage::write(&service.auth_file,&json!({"principals":[{"id":"desktop-owner","token":"synthetic-terminal-token"}]})).unwrap();
        {let mut slots=host.slots.borrow_mut();let slot=slots.get_mut(&registration.project_id).unwrap();slot.state="ready".into();slot.service=Some(service.clone());let(writer,lifetime)=areal_local_service::OwnerLifetime::pair().unwrap();slot.writer=Some(writer);slot.lifetime=Some(Rc::new(lifetime));}
        let home=super::super::library_store::source_home(&host,&source).unwrap();
        storage::private_dir(&home.join("thread-owners")).unwrap();storage::write(&super::super::session_commands::thread_owner_file(&home,&alias),&json!(["terminal-thread"])).unwrap();

        let calls=Rc::new(RefCell::new(Vec::<Value>::new()));let recorded=calls.clone();let remote_cwd=workspace.clone();
        let core=tokio::task::spawn_local(async move {
            // 共享连接只负责确认项目就绪，后续操作全部落到窗口的专用连接。
            let (shared,_)=listener.accept().await.unwrap();
            let mut shared=tokio_tungstenite::accept_async(shared).await.unwrap();
            let init = shared.next().await.unwrap().unwrap().into_text().unwrap();
            let init:Value=serde_json::from_str(&init).unwrap();
            assert_eq!(init["method"],"initialize");
            shared.send(Message::Text(json!({"jsonrpc":"2.0","id":init["id"],"result":{}}).to_string().into())).await.unwrap();
            let(stream,_)=listener.accept().await.unwrap();let mut socket=tokio_tungstenite::accept_async(stream).await.unwrap();let mut process_receipt=Value::Null;
            while let Some(Ok(Message::Text(raw)))=socket.next().await {
                let q:Value=serde_json::from_str(&raw).unwrap();if q.get("id").is_none(){continue;}
                recorded.borrow_mut().push(q.clone());
                let result=match q["method"].as_str().unwrap() {
                    "initialize"=>json!({}),
                    "areal/capabilities"=>json!({"apiVersion":"areal.core.v1","methods":["areal/process/start","areal/process/list","areal/process/get","areal/request/read"],"features":{"connectionProcesses":true,"threadCreationJournal":{"binding":{"identity":"terminal-store","journalEpoch":"epoch","coreInstanceId":"terminal-core"}}},"methodSemantics":{"areal/process/start":{"effect":"mutation","receipt":"thread"}}}),
                    "thread/read"=>json!({"thread":{"id":"terminal-thread","sessionId":"terminal-thread","cwd":remote_cwd,"conversation":{"kind":"ordinary","policy":{"kind":"ordinaryV1"}},"desktop":{"archived":false}}}),
                    "areal/task/list"=>json!({"data":[],"nextCursor":null}),
                    "areal/process/start"=>{
                        assert_eq!(q["params"]["lifetime"],"connection");assert_eq!(q["params"]["threadId"],"terminal-thread");
                        let params:areal_protocol::desktop::ProcessStart=serde_json::from_value(q["params"].clone()).unwrap();
                        let result=json!({"id":"native-process","processId":41});
                        process_receipt=json!({"requestId":q["params"]["requestId"],"method":"areal/process/start","threadId":"terminal-thread","identity":"terminal-store","digest":storage::digest(&serde_json::to_vec(&params).unwrap()),"status":"completed","operation":{"requestId":q["params"]["requestId"],"method":"areal/process/start","target":{"kind":"thread","threadId":"terminal-thread"}},"result":result});
                        result
                    },
                    "areal/process/resize"=>{
                        if q["params"]["cols"] == 0 {
                            let error=json!({"code":-32602,"message":"invalid size","data":{"outcome":{"kind":"rejected"}}});
                            socket.send(Message::Text(json!({"jsonrpc":"2.0","id":q["id"],"error":error}).to_string().into())).await.unwrap();
                            continue;
                        }
                        match q["params"]["cols"].as_u64() {
                            Some(80) => json!({"accepted":true,"operationId":"resize-original"}),
                            Some(81) => json!({"accepted":true,"operationId":""}),
                            other => panic!("unexpected resize {other:?}"),
                        }
                    },
                    "areal/process/write"=>{
                        assert_eq!(q["params"]["dataBase64"],"YQ==");
                        break;
                    },
                    "areal/process/list"=>json!({"data":[{"id":"native-process","processId":41,"argv":["/bin/sh"],"inputs":[],"cleanupConfirmed":false}]}),
                    "areal/process/get"=>json!({"id":"native-process","processId":41,"argv":["/bin/sh"],"cleanupConfirmed":false}),
                    "areal/request/read"=>{assert_eq!(q["params"]["threadId"],"terminal-thread");json!({"data":if process_receipt["requestId"]==q["params"]["requestId"] {vec![process_receipt.clone()]}else{vec![]}})},
                    other=>panic!("unexpected terminal RPC {other}"),
                };
                socket.send(Message::Text(json!({"jsonrpc":"2.0","id":q["id"],"result":result}).to_string().into())).await.unwrap();
            }
        });
        let close_shared=host.schedules.connections.connect_test_core(host.clone(),&registration.project_id,service).await.unwrap();
        let command = async |mut request: Value| -> anyhow::Result<Value> {
            request["sourceId"]=json!(source);
            windows.owner("terminal-main",&request)?.unwrap().execute(&host,"terminal-main",request).await
        };
        let request_id=uuid::Uuid::new_v4().to_string();
        let request=json!({"operation":"processStart","projectId":alias,"threadId":"terminal-thread","guiOwned":true,"requestId":request_id,"lifetime":"thread","argv":["/bin/sh"],"tty":true});
        assert_eq!(command(request.clone()).await.unwrap()["id"],"native-process");
        assert_eq!(command(request).await.unwrap()["id"],"native-process");
        let original=command(json!({"operation":"processSubmission","projectId":alias,"threadId":"terminal-thread","requestId":request_id,"guiOwned":true})).await.unwrap();
        assert_eq!(original["confirmed"],true);assert_eq!(original["result"]["id"],"native-process");
        assert_eq!(command(json!({"operation":"process","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true})).await.unwrap()["id"],"native-process");
        assert_eq!(calls.borrow().iter().filter(|call|call["method"]=="areal/process/start").count(),1);
        assert_eq!(command(json!({"operation":"processResize","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true,"cols":80,"rows":24})).await.unwrap(),json!({"accepted":true,"operationId":"resize-original"}));
        let rejected = command(json!({"operation":"processResize","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true,"cols":0,"rows":24})).await.unwrap_err();
        assert_eq!(rejected.downcast_ref::<crate::wire::Error>().unwrap().code, "COMMAND_FAILED");
        let malformed = command(json!({"operation":"processResize","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true,"cols":81,"rows":24})).await.unwrap_err();
        assert_eq!(malformed.downcast_ref::<crate::wire::Error>().unwrap().code, "SUBMISSION_UNKNOWN");
        let lost = command(json!({"operation":"processWrite","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true,"dataBase64":"YQ=="})).await.unwrap_err();
        assert_eq!(lost.downcast_ref::<crate::wire::Error>().unwrap().code, "SUBMISSION_UNKNOWN");
        assert_eq!(calls.borrow().iter().filter(|call|call["method"]=="areal/process/write").count(),1);
        windows.disconnect(&host,"terminal-main");
        assert!(command(json!({"operation":"process","projectId":alias,"threadId":"terminal-thread","id":"native-process","guiOwned":true})).await.is_err());
        core.await.unwrap();
        close_shared();
    }).await;
}

#[tokio::test]
async fn native_remote_status_and_control_do_not_start_node() {
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (mut host,input,source)=resumable_host(&root);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry).unwrap().vault=crate::vault::Vault::isolated_files(&host.home);
        fixture_options(&host,&source,input.options,None).unwrap();

        let call=|request:Value| {let host=host.clone();let source=source.clone();async move {desktop_command(&host,"local","remote-fixture",&json!({"params":{"command":"remoteControl","sourceId":source,"request":request}})).await}};
        let status=call(json!({"operation":"status"})).await.unwrap();
        assert_eq!(status["enabled"],false);assert_eq!(status["directEnabled"],false);
        assert!(host.remote.native_owner().unwrap().is_none());
        let id=uuid::Uuid::new_v4().to_string();
        let result=call(json!({"operation":"disable","requestId":id})).await.unwrap();
        assert_eq!(result["enabled"],false);
        let owned=host.remote.native_owner().unwrap().unwrap();assert_eq!(owned["sourceId"],source);
        let receipt=host.remote.operation(&id,&host.registry).unwrap().unwrap();
        assert_eq!(receipt["state"],"completed");
        let before=host.remote.snapshot(&host.registry).unwrap();
        assert_eq!(call(json!({"operation":"disable","requestId":id})).await.unwrap()["enabled"],false);
        assert_eq!(host.remote.snapshot(&host.registry).unwrap()["revision"],before["revision"]);
        let pending=super::super::library_store::source_home(&host,&source).unwrap().join("host-remote-gateway-operation.json");
        let reference=json!({"version":1,"pending":{"requestId":uuid::Uuid::new_v4().to_string(),"sourceId":source,"hostId":host.identity.host_id,"generation":host.identity.generation,"method":"remote.gateway.control","expectedRevision":before["revision"],"controlDigest":"a".repeat(64)}});
        storage::write(&pending,&reference).unwrap();let original=std::fs::read(&pending).unwrap();
        assert_eq!(call(json!({"operation":"status"})).await.unwrap()["enabled"],false);
        assert!(call(json!({"operation":"disable"})).await.unwrap_err().to_string().contains("SUBMISSION_UNKNOWN"));
        assert_eq!(std::fs::read(&pending).unwrap(),original);
        assert_eq!(host.remote.snapshot(&host.registry).unwrap()["revision"],before["revision"]);
    }).await;
}

#[tokio::test]
async fn upgrade_v17_remote_status_keeps_unknown_enrollment() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            fixture_options(&host, &source, input.options, None).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            host.remote
                .begin_enrollment(&id, &source, &host.identity, "digest", 4)
                .unwrap();
            let path = host.home.join("host/remote-state.json");
            storage::write_bytes(&path, b"{broken").unwrap();
            let cause = desktop_command(
                &host,
                "local",
                "remote-fixture",
                &json!({"params":{
                    "command":"remoteControl","sourceId":source,"request":{"operation":"status"}
                }}),
            )
            .await
            .unwrap_err();
            assert!(cause.to_string().contains("operationPending"), "{cause}");
            assert_eq!(std::fs::read(path).unwrap(), b"{broken");
            let receipt = host
                .remote
                .operation_async(&id, &host.registry)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(receipt["state"], "outcomeUnknown");
            assert_eq!(
                crate::operation_offline(&host.home, &id).unwrap().unwrap(),
                receipt
            );
        })
        .await;
}

#[tokio::test]
async fn upgrade_v17_native_remote_disables_corrupt_state_until_explicit_configuration() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            fixture_options(&host, &source, input.options, None).unwrap();
            let call =
                |op: &'static str| {
                    let host = host.clone();
                    let source = source.clone();
                    async move {
                        desktop_command(&host,"local","remote-fixture",&json!({"params":{
                    "command":"remoteControl","sourceId":source,"request":{"operation":op}
                }})).await.unwrap()
                    }
                };
            call("disable").await;
            let owner = host.remote.native_owner().unwrap().unwrap();
            let current = host.remote.snapshot(&host.registry).unwrap();
            host.remote.dispatch_async("remote.gateway.replace",json!({
                "requestId":uuid::Uuid::new_v4().to_string(),"sourceId":source,
                "expectedGeneration":host.identity.generation,"expectedRevision":current["revision"],"config":current["config"]
            }),"native-gateway",&host.identity.generation,&host.registry,&[]).await.unwrap();
            let old = host.remote.snapshot(&host.registry).unwrap();
            assert!(old["revision"].as_u64().unwrap()>owner["revision"].as_u64().unwrap());
            storage::write_bytes(&host.home.join("host/remote-state.json"), b"{broken").unwrap();
            assert_eq!(call("status").await["enabled"], false);
            let disabled = host.remote.snapshot(&host.registry).unwrap();
            assert_eq!(disabled["revision"],old["revision"].as_u64().unwrap()+1);
            assert!(disabled["config"]["identity"].is_null());
            assert_eq!(disabled["sourceId"], source);
            call("disable").await;
            let repaired = host.remote.snapshot(&host.registry).unwrap();
            assert!(repaired["config"]["identity"].is_string());
            assert!(repaired["config"]["identity"] != old["config"]["identity"]);
            assert_eq!(host.remote.native_owner().unwrap().unwrap(), owner);
        })
        .await;
}

#[tokio::test]
async fn bot_relay_workbench_commands_pass_schema_and_do_not_wedge_pending() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            fixture_options(&host, &source, input.options, None).unwrap();

            let call = |request: Value| {
                let host = host.clone();
                let source = source.clone();
                async move {
                    desktop_command(
                        &host,
                        "local",
                        "remote-fixture",
                        &json!({"params":{"command":"remoteControl","sourceId":source,"request":request}}),
                    )
                    .await
                }
            };

            // 1. relayRoomsList passes GatewayControl schema and reaches bot session check (not INVALID_PARAMS),
            // without creating native owner or leaving a pending operation.
            let list_err = call(json!({"operation":"relayRoomsList"}))
                .await
                .unwrap_err();
            assert_eq!(
                list_err
                    .downcast_ref::<crate::wire::Error>()
                    .map(|e| e.code),
                Some("not-logged-in"),
                "expected not-logged-in (not INVALID_PARAMS), got: {list_err:#}"
            );
            assert!(host.remote.native_owner().unwrap().is_none());

            // 2. enable(authMode:"bot", label) passes GatewayControl schema and reaches bot session check;
            // failing pre-admission must clear remote-command-reference.json so subsequent calls work.
            let enable_err = call(json!({
                "operation": "enable",
                "authMode": "bot",
                "label": "Office Mac",
                "confirmed": true
            }))
            .await
            .unwrap_err();
            assert_eq!(
                enable_err
                    .downcast_ref::<crate::wire::Error>()
                    .map(|e| e.code),
                Some("not-logged-in"),
                "expected not-logged-in (not INVALID_PARAMS), got: {enable_err:#}"
            );

            // 3. relayRoomRevoke passes GatewayControl schema and reaches bot session check (not wedged by #2).
            let revoke_err = call(json!({
                "operation": "relayRoomRevoke",
                "room": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            }))
            .await
            .unwrap_err();
            assert_eq!(
                revoke_err
                    .downcast_ref::<crate::wire::Error>()
                    .map(|e| e.code),
                Some("not-logged-in"),
                "expected not-logged-in (not INVALID_PARAMS or SUBMISSION_UNKNOWN), got: {revoke_err:#}"
            );
        })
        .await;
}

enum CliLaunch {
    Fresh,
    Repeat,
    OtherSource { attached: bool },
    OtherBackend,
    ConflictingAlias,
    HistoryOnly,
    ForeignDeployment,
}

async fn ensure_and_stop(host: &Rc<Host>, request: crate::server::Ensure) -> Value {
    let worker = tokio::task::spawn_local(crate::server::schedule_connection::run(host.clone()));
    let result = tokio::time::timeout(Duration::from_secs(5), host.ensure(request))
        .await
        .expect("explicit launch must not wait for an unrelated GUI attachment")
        .unwrap();
    assert_eq!(result["service"]["corePid"], std::process::id());
    assert_eq!(result["service"]["hostPid"], std::process::id());
    worker.abort();
    let service = &result["service"];
    areal_local_service::stop_with_generation(
        &host.home,
        service["serviceId"].as_str().unwrap(),
        true,
        service["generation"].as_str().unwrap(),
    )
    .await
    .unwrap();
    result
}

async fn check_cli_ensure(root: &Path, case: CliLaunch) {
    let (host, input, source) = resumable_host(root);
    storage::private_dir(&host.home.join("host/projects")).unwrap();
    let alias = "0123456789abcdef01234567";
    let registration = crate::ProjectRegistration {
        project_id: uuid::Uuid::new_v4().to_string(),
        workspace: root.join("workspace"),
        data_dir: root.join("data").join(alias).join("state"),
        source: crate::ProjectSource::Gui {
            profile: root.join("profile"),
            legacy_project_id: alias.into(),
        },
        default_binding: true,
    };
    host.register(crate::server::Register {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        registration: registration.clone(),
        bind_existing: false,
    })
    .await
    .unwrap();
    if matches!(
        case,
        CliLaunch::OtherSource { .. } | CliLaunch::OtherBackend
    ) {
        let profile = root.join("second-profile");
        let data = root.join("second-core");
        storage::private_dir(&profile).unwrap();
        storage::private_dir(&data).unwrap();
        let result = host.registry.register_source(serde_json::from_value(json!({
            "requestId":uuid::Uuid::new_v4(),"expectedGeneration":host.identity.generation,
            "source":{"profile":profile,"coreHome":data,"legacyServiceHome":root.join("second-legacy")}
        })).unwrap()).unwrap();
        let other = result["sourceId"].as_str().unwrap();
        let options = json!({"binary":host.bin.join("areal"),"home":data,"guiProfile":profile,"hostHome":host.home,"userHome":root,"configHome":root.join(".areal")});
        if matches!(case, CliLaunch::OtherBackend) {
            host.gateway
                .workbench
                .set_test_source_and_options(other, options);
        } else if matches!(case, CliLaunch::OtherSource { attached: true }) {
            crate::server::workbench_route::fixture_options(&host, other, options, None).unwrap();
        }
    }
    if matches!(case, CliLaunch::ConflictingAlias) {
        // 旧登记中的 CLI ID 与 GUI 别名冲突。即使同源配置可用，也不能认领部署。
        let cli = crate::ProjectRegistration {
            project_id: alias.into(),
            workspace: registration.workspace.clone(),
            data_dir: root.join("cli-store"),
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        host.slots
            .borrow_mut()
            .insert(alias.into(), crate::server::Slot::imported(cli));
        crate::server::workbench_route::fixture_options(
            &host,
            &source,
            input.options.clone(),
            None,
        )
        .unwrap();
        assert!(backend_project_alias(&host, &source, &registration.project_id).is_err());
    }
    for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
        std::fs::write(host.bin.join(name), b"fixture").unwrap();
    }
    let mut cli = crate::LaunchInputs {
        workspace: registration.workspace.clone(),
        cwd: registration.workspace.clone(),
        config_home: root.join("config"),
        homedir: Some(root.to_owned()),
        config_path: None,
        deployment_path: None,
        schedule_preparation: None,
        environment: Default::default(),
        credential_names: vec!["FIXTURE_KEY".into()],
        options: areal_local_service::LocalArgs {
            model: Some("explicit".into()),
            model_protocol: Some("responses".into()),
            model_endpoint: Some("http://127.0.0.1:1/".into()),
            ..Default::default()
        },
    };
    if matches!(case, CliLaunch::HistoryOnly | CliLaunch::ForeignDeployment) {
        crate::server::workbench_route::fixture_options(&host, &source, input.options, None)
            .unwrap();
        if matches!(case, CliLaunch::HistoryOnly) {
            cli.options.history_only = true;
        } else {
            let foreign = root.join("foreign.json");
            storage::write(&foreign, &json!({"profiles":[{"id":"custom","revision":"v1","displayName":"Custom","instructions":"Fixture"}]})).unwrap();
            cli.options.desktop_config = Some(foreign.clone());
            cli.deployment_path = Some(foreign);
        }
    }
    if matches!(case, CliLaunch::Repeat) {
        crate::launch::prepare(
            &host.home,
            &host.bin,
            &registration,
            &cli,
            &Default::default(),
        )
        .unwrap();
        cli.options.model = Some("repeat".into());
    }
    let id = &registration.project_id;
    let request = crate::server::Ensure {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        project_id: id.clone(),
        no_auto_restart: true,
        resume_scheduling: false,
        launch_inputs: Some(cli.clone()),
        credentials: Default::default(),
    };
    let result = ensure_and_stop(&host, request).await;
    let saved = super::super::schedule_connection::inputs(&host, id)
        .unwrap_or_else(|_| panic!("launch did not reach handoff: {result:#}"));
    assert_eq!(saved.options.model, cli.options.model, "{result:#}");
    assert_eq!(saved.credential_names, cli.credential_names);
    assert!(!saved.options.allow_write);
    assert_eq!(saved.options.history_only, cli.options.history_only);
    assert!(saved.schedule_preparation.is_none());
    if let Some(foreign) = cli.deployment_path {
        assert_eq!(
            storage::read::<Value>(saved.deployment_path.as_ref().unwrap()).unwrap(),
            storage::read::<Value>(&foreign).unwrap()
        );
    } else {
        assert!(saved.deployment_path.is_none());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn headless_gui_registration_allows_fresh_and_repeat_cli_ensure() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for case in [CliLaunch::Fresh, CliLaunch::Repeat] {
                let temp = tempfile::tempdir().unwrap();
                check_cli_ensure(&temp.path().canonicalize().unwrap(), case).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn headless_gui_registration_does_not_wait_for_other_sources() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for attached in [false, true] {
                let temp = tempfile::tempdir().unwrap();
                check_cli_ensure(
                    &temp.path().canonicalize().unwrap(),
                    CliLaunch::OtherSource { attached },
                )
                .await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_ensure_does_not_adopt_another_backend_or_a_conflicting_alias() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for case in [CliLaunch::OtherBackend, CliLaunch::ConflictingAlias] {
                let temp = tempfile::tempdir().unwrap();
                check_cli_ensure(&temp.path().canonicalize().unwrap(), case).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_ensure_preserves_explicit_history_and_unowned_deployment() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for case in [CliLaunch::HistoryOnly, CliLaunch::ForeignDeployment] {
                let temp = tempfile::tempdir().unwrap();
                check_cli_ensure(&temp.path().canonicalize().unwrap(), case).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_ensure_keeps_historical_managed_revisions_and_refreshes_saved_environment() {
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, input, source) = resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, input.options, None).unwrap();
        let workspace = root.join("retained");
        let skill = workspace.join(".agents/skills/previous");
        storage::private_dir(&skill).unwrap();
        storage::write_bytes(&skill.join("SKILL.md"),b"---\nname: Previous\ndescription: Retained project skill\n---\nOriginal\n").unwrap();
        let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root":workspace})).await.unwrap();
        let registration = super::super::worktree_catalog::project(&host, &source, added["projectId"].as_str().unwrap()).unwrap();
        let id = &registration.project_id;
        let path = host.home.join("host/launch").join(storage::digest(id.as_bytes())).join("inputs.json");
        let mut initial: crate::LaunchInputs = storage::read(&path).unwrap();
        for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
            std::fs::write(host.bin.join(name), b"fixture").unwrap();
        }
        let mut prior: Value = storage::read(initial.deployment_path.as_ref().unwrap()).unwrap();
        prior["profiles"][0]["revision"] = json!("v1");
        let historical = root.join("historical.json");
        storage::write(&historical, &prior).unwrap();
        initial.deployment_path = Some(historical.clone());
        initial.options.desktop_config = Some(historical);
        let (_, mut old) = crate::launch::prepare(&host.home,&host.bin,&registration,&initial,&Default::default()).unwrap();
        old.schedule_preparation = None;
        // 宿主可能继承有效 CA，先从当前网络配置独立取得预期值。
        let network = host.gateway.workbench.model_network(&host, &source).await.unwrap();
        let expected = crate::network::launch_environment(network, path.parent().unwrap()).unwrap();
        let expired = root.join("expired.pem").display().to_string();
        old.environment.insert("SSL_CERT_FILE".into(), expired.clone());
        storage::write(&path,&old).unwrap();
        let original = std::fs::read(old.deployment_path.as_ref().unwrap()).unwrap();
        assert_eq!(prior["skills"].as_array().unwrap().len(),2);
        std::fs::remove_file(skill.join("SKILL.md")).unwrap();
        let current = json!({"hooks":[{"name":"audit","event":"PostToolUse","matcher":"*","argv":["echo","fixture"],"timeoutMs":1000}]});
        storage::write(&root.join("data/tool-extensions.json"),&current).unwrap();
        let result = ensure_and_stop(&host, crate::server::Ensure {
            request_id:uuid::Uuid::new_v4().to_string(), expected_generation:host.identity.generation.clone(), project_id:id.clone(),
            no_auto_restart:true,resume_scheduling:false,launch_inputs:None,credentials:Default::default()
        }).await;
        let saved: crate::LaunchInputs = storage::read(&path).unwrap();
        assert!(matches!(saved.schedule_preparation,Some(crate::SchedulePreparation::Managed {..})), "{result:#}");
        assert_eq!(std::fs::read(saved.deployment_path.as_ref().unwrap()).unwrap(),original);
        let hooks:Value = storage::read(Path::new(&saved.environment["AREAL_HARNESS_TOOL_EXTENSIONS"])).unwrap();
        assert_eq!(hooks,current);
        assert!(!saved.environment.values().any(|value| value == &expired), "stale TLS path retained");
        for key in areal_config::TLS_ENV_VARS {
            assert!(saved.environment.get(key) == expected.get(key), "unexpected TLS setting for {key}");
        }
        let refreshed = crate::schedule_resources::materialize(&host.home,&registration,&saved).unwrap();
        let deployment:Value = storage::read(&refreshed.deployment_path).unwrap();
        assert_eq!(deployment["skills"].as_array().unwrap().len(),2);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_ensure_recovers_missing_schedule_preparation_only_for_current_owner() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for explicit in [false, true] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path().canonicalize().unwrap();
                let (host, input, source) = resumable_host(&root);
                storage::private_dir(&host.home.join("host/projects")).unwrap();
                crate::server::workbench_route::fixture_options(
                    &host,
                    &source,
                    input.options,
                    None,
                )
                .unwrap();
                let workspace = root.join("schedule-project");
                storage::private_dir(&workspace).unwrap();
                let added = super::super::worktree_catalog::add_project(
                    &host,
                    &source,
                    json!({"root":workspace}),
                )
                .await
                .unwrap();
                let alias = added["projectId"].as_str().unwrap();
                let registration =
                    super::super::worktree_catalog::project(&host, &source, alias).unwrap();
                let id = &registration.project_id;
                let path = host
                    .home
                    .join("host/launch")
                    .join(storage::digest(id.as_bytes()))
                    .join("inputs.json");
                let mut old: crate::LaunchInputs = storage::read(&path).unwrap();
                let expected = old.schedule_preparation.take();
                assert!(matches!(
                    expected,
                    Some(crate::SchedulePreparation::Managed { .. })
                ));
                old.options.allow_write = false;
                old.options.model = Some("explicit-model".into());
                old.options.model_endpoint = Some("http://127.0.0.1:1/".into());
                old.options.model_protocol = Some("responses".into());
                let config = crate::launch::config_inputs(&host.home, &old, &Default::default());
                let (_, execution_error) = areal_config::load_service_config(&config).unwrap();
                assert!(
                    execution_error.is_none(),
                    "fixture must permit execution: {execution_error:?}"
                );
                if explicit {
                    // CLI 复用 GUI 登记时没有桌面部署，也不携带调度准备描述。
                    old.deployment_path = None;
                    old.options.desktop_config = None;
                }
                storage::write(&path, &old).unwrap();
                let before = std::fs::read(&path).unwrap();
                assert!(
                    serde_json::from_slice::<Value>(&before)
                        .unwrap()
                        .get("schedulePreparation")
                        .is_none()
                );
                host.schedules
                    .preparation_result(
                        id,
                        Err(crate::wire::error(
                            "configurationConflict",
                            "GUI schedule preparation inputs are missing",
                        )),
                    )
                    .unwrap();
                assert_eq!(
                    host.project_status_snapshot(id)
                        .schedule_activation_error
                        .as_deref(),
                    Some("configurationConflict")
                );
                for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
                    std::fs::write(host.bin.join(name), b"fixture").unwrap();
                }
                let ensure = |generation| crate::server::Ensure {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    expected_generation: generation,
                    project_id: id.clone(),
                    no_auto_restart: true,
                    resume_scheduling: false,
                    launch_inputs: explicit.then(|| old.clone()),
                    credentials: Default::default(),
                };
                assert!(
                    host.ensure(ensure(uuid::Uuid::new_v4().to_string()))
                        .await
                        .is_err()
                );
                assert_eq!(std::fs::read(&path).unwrap(), before);
                let repair = super::super::project_inputs::recover_schedule_preparation;
                let mut paused = old.clone();
                host.schedules.suppress(id, true).unwrap();
                repair(&host, &registration, &mut paused, true, true)
                    .await
                    .unwrap();
                assert!(paused.schedule_preparation.is_none());
                assert!(host.schedules.suppressed(id));
                host.schedules.suppress(id, false).unwrap();
                // 网络配置锁让恢复确定停在异步准备中，验证等待期间发生的暂停或停机。
                for stopping in [false, true] {
                    let mut pending = old.clone();
                    {
                        let lock = host.gateway.workbench.model_network.lock().await;
                        let future = repair(&host, &registration, &mut pending, true, !explicit);
                        tokio::pin!(future);
                        assert!(futures_util::poll!(&mut future).is_pending());
                        let _stop = stopping.then(|| host.stop_admission.begin());
                        if !stopping {
                            host.schedules.suppress(id, true).unwrap();
                        }
                        drop(lock);
                        let refused = future.await.unwrap_err();
                        if stopping {
                            assert_eq!(
                                refused.downcast_ref::<crate::wire::Error>().unwrap().code,
                                "stopInProgress"
                            );
                        } else {
                            assert!(host.schedules.suppressed(id));
                            host.schedules.suppress(id, false).unwrap();
                        }
                    }
                    assert_eq!(
                        serde_json::to_value(pending).unwrap(),
                        serde_json::to_value(&old).unwrap()
                    );
                    assert_eq!(std::fs::read(&path).unwrap(), before);
                }
                let mut foreign = old.clone();
                let conflicting = root.join("other-deployment.json");
                storage::write(&conflicting, &json!({"profiles":[]})).unwrap();
                foreign.deployment_path = Some(conflicting.clone());
                foreign.options.desktop_config = Some(conflicting);
                let refusal = repair(&host, &registration, &mut foreign, true, true)
                    .await
                    .unwrap_err();
                assert_eq!(
                    refusal.downcast_ref::<crate::wire::Error>().unwrap().code,
                    "configurationConflict"
                );
                assert!(foreign.schedule_preparation.is_none());
                assert_eq!(std::fs::read(&path).unwrap(), before);
                let result = ensure_and_stop(&host, ensure(host.identity.generation.clone())).await;
                assert!(
                    host.slots.borrow()[id].last_prepared_inputs.is_some(),
                    "launch preparation failed: {result:#}"
                );
                let saved: crate::LaunchInputs = storage::read(&path).unwrap();
                assert_eq!(
                    serde_json::to_value(&saved.schedule_preparation).unwrap(),
                    serde_json::to_value(expected).unwrap(),
                    "explicit={explicit}, launch: {result:#}"
                );
                assert!(!saved.options.allow_write);
                assert_eq!(saved.options.model, old.options.model);
                assert_eq!(saved.credential_names, old.credential_names);
                assert!(
                    crate::schedule_resources::materialize(&host.home, &registration, &saved)
                        .is_ok()
                );
                assert_eq!(
                    host.schedules.preparation_error(id).as_deref(),
                    None,
                    "the Core ready acknowledgement must clear the error"
                );
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn cold_native_gui_activation_applies_current_network_settings() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let workspace = root.join("cold-project");
            storage::private_dir(&workspace).unwrap();
            crate::server::workbench_route::fixture_options(&host, &source, input.options, None)
                .unwrap();
            super::super::library_store::change(&host, &source, |library| {
                library["settings"]["httpProxy"] = json!("http://127.0.0.1:8888");
                Ok(())
            })
            .unwrap();
            let result = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap();
            let alias = result["projectId"].as_str().unwrap();
            let registration =
                super::super::worktree_catalog::project(&host, &source, alias).unwrap();
            let path = host
                .home
                .join("host/launch")
                .join(storage::digest(registration.project_id.as_bytes()))
                .join("inputs.json");
            let previous: crate::LaunchInputs = storage::read(&path).unwrap();
            assert_eq!(previous.environment["HTTPS_PROXY"], "http://127.0.0.1:8888");
            super::super::library_store::change(&host, &source, |library| {
                library["settings"]["httpProxy"] = json!("http://127.0.0.1:9999");
                Ok(())
            })
            .unwrap();
            for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
                std::fs::write(host.bin.join(name), b"fixture").unwrap();
            }
            ensure_and_stop(
                &host,
                crate::server::Ensure {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    expected_generation: host.identity.generation.clone(),
                    project_id: registration.project_id,
                    no_auto_restart: false,
                    resume_scheduling: false,
                    launch_inputs: None,
                    credentials: Default::default(),
                },
            )
            .await;
            let selected: crate::LaunchInputs = storage::read(&path).unwrap();
            assert_eq!(selected.environment["HTTPS_PROXY"], "http://127.0.0.1:9999");
            assert_eq!(selected.workspace, previous.workspace);
            assert_eq!(selected.config_home, previous.config_home);
            assert_eq!(selected.credential_names, previous.credential_names);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn first_gui_activation_uses_native_configuration_without_attachment() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir().unwrap();
            let root = root.path().canonicalize().unwrap();
            let (host, mut input, source) = resumable_host(&root);

            let profile = root.join("profile");
            let alias = "0123456789abcdef01234567";
            let registration = {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.registration.source = crate::ProjectSource::Gui {
                    profile,
                    legacy_project_id: alias.into(),
                };
                slot.registration.clone()
            };
            storage::private_dir(&registration.workspace).unwrap();
            storage::write(
                &root.join("data/projects.json"),
                &json!([{"id":alias,"root":registration.workspace}]),
            )
            .unwrap();
            let configuration = root.join("configuration");
            storage::private_dir(&configuration).unwrap();
            input.options["configHome"] = json!(configuration);
            fixture_options(&host, &source, input.options, None).unwrap();
            let preparation = super::super::project_inputs::missing_inputs(&host, &registration);
            let inputs = tokio::time::timeout(std::time::Duration::from_secs(1), preparation)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(inputs.workspace, registration.workspace);
            assert_eq!(inputs.config_home, configuration);
            host.gateway
                .workbench
                .desktop
                .disconnect("native-initial-source");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn admitted_gui_activation_settles_after_its_client_disconnects() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let (host, mut input, source) = resumable_host(&root);
            let alias = "0123456789abcdef01234567";
            let registration = {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.registration.source = crate::ProjectSource::Gui {
                    profile: root.join("profile"),
                    legacy_project_id: alias.into(),
                };
                slot.registration.clone()
            };
            storage::private_dir(&registration.workspace).unwrap();
            storage::write(
                &root.join("data/projects.json"),
                &json!([{"id":alias,"root":registration.workspace}]),
            )
            .unwrap();
            let mut session = crate::server::gateway_owner::LocalSession::new(
                host.clone(),
                "fixture-renderer".into(),
            )
            .unwrap();
            let request = json!({"id":"activation","method":"project.activate","params":{},"context":{"projectId":"project"}});
            let mut activation = Box::pin(session.request(&request));
            assert!(futures_util::poll!(activation.as_mut()).is_pending());
            let pending = crate::records::list(&host.home.join("host/operations")).unwrap();
            assert_eq!(pending.len(), 1);
            let original: crate::server::Operation = crate::records::read(&pending[0]).unwrap();
            assert_eq!(original.receipt["state"], "acceptedPending");
            drop(activation);
            drop(session);
            // 首次配置到达后明确拒绝这个相对路径，测试不启动外部进程。
            input.options["workgroupPolicy"] = json!("relative-fixture-policy.toml");
            crate::server::workbench_route::fixture_options(&host,&source, input.options, None)
                .unwrap();
            let mut changes = host.changes.subscribe();
            let terminal = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                loop {
                    let current: crate::server::Operation = crate::records::read(&pending[0]).unwrap();
                    if current.receipt["state"] != "acceptedPending" {
                        break current;
                    }
                    changes.changed().await.unwrap();
                }
            })
            .await
            .expect("the admitted activation must settle its original receipt after disconnect");
            assert_eq!(terminal.receipt["requestId"], original.receipt["requestId"]);
            assert_eq!(terminal.receipt["state"], "blocked");
            assert!(terminal.receipt["error"]["message"].as_str().unwrap().contains("launch paths must be absolute"));
            assert_eq!(crate::records::list(&host.home.join("host/operations")).unwrap(), pending);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_attachment_reads_original_lifecycle_without_replaying_legacy_unknown() {
    Box::pin(tokio::task::LocalSet::new().run_until(async {
        let root=tempfile::tempdir().unwrap();
        let root=root.path().canonicalize().unwrap();
        let (host,input,source)=resumable_host(&root);

        let original=uuid::Uuid::new_v4().to_string();
        let receipt=json!({"version":1,"requestId":original,"desktopGeneration":uuid::Uuid::new_v4().to_string(),"kind":"stopProject","mode":"cancel","phase":"admissionUnconfirmed","desktopExit":"notRequested","targets":[{"projectId":"project","serviceId":"original-service","generation":"original-generation","phase":"admissionUnconfirmed"}]});
        let directory=root.join("data/lifecycle-operations");
        storage::private_dir(&directory).unwrap();
        let path=directory.join(format!("{original}.json"));
        storage::write(&path,&receipt).unwrap();
        let bytes=std::fs::read(&path).unwrap();
        fixture_options(&host,&source,input.options,None).unwrap();
        let wb=&host.gateway.workbench;
        wb.desktop.connect("parent");
        let call=|p| crate::server::native_desktop::gateway(&host,"parent","native.receipt",p);
        assert!(call(json!({"sourceId":source,"commandId":original})).await.is_err());
        let mut request=json!({"operation":"reconcile","requestId":original,"desktopGeneration":receipt["desktopGeneration"]});
        for _ in 0..2 {
            let result=crate::server::workbench_lifecycle::read_request(&host,&source,"reconcile",&request).await.unwrap();
            assert_eq!(result,receipt);
            assert_eq!(std::fs::read(&path).unwrap(),bytes);
        }
        request["desktopGeneration"]=json!(uuid::Uuid::new_v4().to_string());
        assert!(crate::server::workbench_lifecycle::read_request(&host,&source,"reconcile",&request).await.is_err());
        assert!(crate::records::list(&host.home.join("host/operations")).unwrap().is_empty());
        wb.desktop.disconnect("parent");
    })).await;
}

#[tokio::test(flavor = "current_thread")]
async fn task_catalog_ignores_cloud_session_virtual_projects() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (mut host, input, source) = resumable_host(&root);
        bind_cli_fixture_store(&host);
        Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
            .unwrap()
            .vault = crate::vault::Vault::isolated_files(&host.home);
        storage::private_dir(&host.home.join("host/projects")).unwrap();

        let options = fixture_options(&host, &source, input.options, None).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, options, None)
            .unwrap();
        let workspace = root.join("workspace");
        storage::private_dir(&workspace).unwrap();
        let alias = super::super::worktree_catalog::add_project(
            &host,
            &source,
            json!({"root": workspace}),
        )
        .await
        .unwrap()["projectId"]
            .as_str()
            .unwrap()
            .to_owned();
        let registration = super::super::worktree_catalog::project(&host, &source, &alias).unwrap();
        storage::private_dir(&registration.data_dir).unwrap();
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace.canonicalize().unwrap(),
        )
        .unwrap();

        // 同时构造 1 个在线 Cloud 会话与 1 个离线 Cloud 会话，挂载在同一本地逻辑项目下。
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        host.gateway
            .workbench
            .cloud
            .settings(
                &host,
                &source,
                &json!({"operation":"save","baseURL":format!("ws://{addr}/app-server/"),"token":"synthetic-cloud-token"}),
            )
            .await
            .unwrap();
        let live_id = uuid::Uuid::new_v4().to_string();
        let cold_id = uuid::Uuid::new_v4().to_string();
        let live_virtual = format!("cloud-session:{source}:{live_id}");
        let cold_virtual = format!("cloud-session:{source}:{cold_id}");
        let home = super::super::library_store::source_home(&host, &source).unwrap();
        storage::write(
            &home.join("cloud-sessions.json"),
            &json!([
                {
                    "id": live_id,
                    "projectId": alias,
                    "title": "Cloud · 在线会话",
                    "createdAt": 1700000001,
                    "updatedAt": 1700000002,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{addr}/app-server/{live_id}/"),
                        "workspace": live_id,
                        "createId": live_id,
                        "threadRequestId": live_id,
                        "threadId": "live-cloud-thread",
                        "cwd": "/home/workspace"
                    }
                },
                {
                    "id": cold_id,
                    "projectId": alias,
                    "title": "Cloud · 离线会话",
                    "createdAt": 1700000003,
                    "updatedAt": 1700000004,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{addr}/app-server/{cold_id}/"),
                        "workspace": cold_id,
                        "createId": cold_id,
                        "threadRequestId": cold_id,
                        "threadId": "cold-cloud-thread",
                        "cwd": "/home/workspace"
                    }
                }
            ]),
        )
        .unwrap();

        let live_pending_request = uuid::Uuid::new_v4().to_string();
        let live_pending_digest = storage::digest(
            &serde_json::to_vec(&json!({"requestId": live_pending_request, "taskId": "cloud-task", "expectedRevision": 1, "expectedRunId": "cloud-run"}))
                .unwrap(),
        );
        let live_pending_request_server = live_pending_request.clone();
        let live_pending_digest_server = live_pending_digest.clone();
        let server = tokio::task::spawn_local(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let thread = json!({
                "id": "live-cloud-thread",
                "turns": [],
                "status": {"type": "idle"},
                "desktop": {"archived": false, "configuration": {"revision": 0}}
            });
            while let Some(frame) = socket.next().await {
                let raw = match frame {
                    Ok(Message::Text(raw)) => raw,
                    Ok(Message::Close(_)) => break,
                    Ok(_) => continue,
                    Err(_) => break,
                };
                let request: Value = serde_json::from_str(&raw).unwrap();
                if request.get("id").is_none() {
                    continue;
                }
                let result = match request["method"].as_str().unwrap() {
                    "initialize" => json!({}),
                    "areal/capabilities" => json!({
                        "apiVersion": "areal.core.v1",
                        "methods": ["thread/read", "areal/thread/observe", "areal/request/read"],
                        "features": {"conversationObservation": true}
                    }),
                    "thread/read" | "areal/thread/observe" => json!({"thread": thread}),
                    "areal/request/read" => {
                        if request["params"]["requestId"] == live_pending_request_server {
                            json!({"data": [{
                                "requestId": live_pending_request_server,
                                "method": "areal/task/stopRun",
                                "identity": "desktop-owner",
                                "digest": live_pending_digest_server,
                                "status": "completed",
                                "result": {"stopped": true}
                            }]})
                        } else {
                            json!({"data": []})
                        }
                    }
                    other => panic!("Cloud session must not receive task catalog RPC: {other}"),
                };
                socket
                    .send(Message::Text(
                        json!({"jsonrpc":"2.0","id":request["id"],"result":result})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            }
        });

        let mut gateway =
            crate::server::gateway_owner::LocalSession::new(host.clone(), "cloud-task-reader".into())
                .unwrap();
        gateway
            .request(&json!({
                "id": "open-live-cloud",
                "method": "session.open",
                "context": {"projectId": live_virtual},
                "params": {"threadId": "live-cloud-thread", "view": "conversation", "mode": "auto"}
            }))
            .await
            .unwrap();
        assert!(host.schedules.connections.shared_identity(&host, &live_virtual).is_ok());

        for operation in ["observe", "list", "preview"] {
            let scoped = super::super::task_catalog::read(
                &host,
                "local",
                &json!({"sourceId": source, "projectId": alias, "operation": operation}),
            )
            .await
            .unwrap();
            assert_eq!(scoped["errors"], json!([]), "operation={operation}");
            assert_eq!(scoped["owners"].as_array().unwrap().len(), 1);
            assert_eq!(scoped["owners"][0]["projectId"], alias);
            assert_eq!(scoped["owners"][0]["status"], "unobserved");
            assert_eq!(scoped["owners"][0]["source"], "published");
            assert_eq!(scoped["owners"][0]["coverage"]["kind"], "empty");

            let all = super::super::task_catalog::read(
                &host,
                "local",
                &json!({"sourceId": source, "operation": operation}),
            )
            .await
            .unwrap();
            assert_eq!(all["errors"], json!([]), "all operation={operation}");
        }

        let preview = super::super::task_catalog::preview(
            &host,
            &json!({"sourceId": source, "projectId": alias, "limit": 30}),
        )
        .await
        .unwrap();
        assert_eq!(preview["coverage"]["kind"], "empty");

        assert_eq!(
            super::super::task_catalog::resolve_project(
                &host,
                &json!({"sourceId": source, "projectId": alias}),
            )
            .await
            .unwrap(),
            registration.project_id
        );
        for invalid in [
            live_virtual.as_str(),
            cold_virtual.as_str(),
            live_id.as_str(),
            cold_id.as_str(),
        ] {
            assert_eq!(
                super::super::task_catalog::resolve_project(
                    &host,
                    &json!({"sourceId": source, "projectId": invalid}),
                )
                .await
                .unwrap_err()
                .to_string(),
                "RESOURCE_UNAVAILABLE"
            );
        }

        // 历史已准入的 pending 云端任务命令仍保留只读回执核对与 UNKNOWN 语义，且不可跨项目探测。
        let cold_pending_request = uuid::Uuid::new_v4().to_string();
        let scope = format!("tasks-{}", storage::digest(b"local"));
        let (journal_rev, mut journal_snapshot) = host.journal.native_snapshot(&scope).await.unwrap();
        journal_snapshot["pending"].as_array_mut().unwrap().push(json!({
            "requestId": live_pending_request,
            "operationId": live_pending_request,
            "method": "areal/task/stopRun",
            "params": {
                "sourceId": source,
                "projectId": alias,
                "executionProjectId": live_id,
                "operation": "taskStopRun",
                "requestId": live_pending_request,
                "taskId": "cloud-task",
                "expectedRevision": 1,
                "expectedRunId": "cloud-run"
            },
            "semanticDigest": "live-cloud-pending"
        }));
        journal_snapshot["pending"].as_array_mut().unwrap().push(json!({
            "requestId": cold_pending_request,
            "operationId": cold_pending_request,
            "method": "areal/task/stopRun",
            "params": {
                "sourceId": source,
                "projectId": alias,
                "executionProjectId": cold_id,
                "operation": "taskStopRun",
                "requestId": cold_pending_request,
                "taskId": "cloud-task",
                "expectedRevision": 1,
                "expectedRunId": "cloud-run"
            },
            "semanticDigest": "cold-cloud-pending"
        }));
        host.journal
            .native_replace(&scope, journal_rev, journal_snapshot).await
            .unwrap();

        assert_eq!(
            super::super::task_catalog::native_receipt(
                &host,
                "local",
                &json!({"sourceId": source, "projectId": alias, "requestId": live_pending_request}),
            )
            .await
            .unwrap_err()
            .to_string(),
            "FORBIDDEN"
        );
        let settled = super::super::task_catalog::native_receipt(
            &host,
            "local",
            &json!({"sourceId": source, "projectId": alias, "executionProjectId": live_id, "requestId": live_pending_request}),
        )
        .await
        .unwrap();
        assert_eq!(settled["submissionUnknown"], false);
        assert_eq!(settled["receipt"], json!({"stopped": true}));

        assert_eq!(
            super::super::task_catalog::native_receipt(
                &host,
                "local",
                &json!({"sourceId": source, "projectId": alias, "executionProjectId": live_id, "requestId": cold_pending_request}),
            )
            .await
            .unwrap_err()
            .to_string(),
            "FORBIDDEN"
        );
        let unknown = super::super::task_catalog::native_receipt(
            &host,
            "local",
            &json!({"sourceId": source, "projectId": alias, "executionProjectId": cold_id, "requestId": cold_pending_request}),
        )
        .await
        .unwrap();
        assert_eq!(unknown["submissionUnknown"], true);

        drop(gateway);
        host.gateway.workbench.cloud.sessions.close_all(&host);
        tokio::time::timeout(std::time::Duration::from_secs(5), server)
            .await
            .expect("mock cloud server should exit after closing leases")
            .unwrap();
        host.gateway.workbench.desktop.disconnect("cloud-task-catalog");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn rejected_ensure_preserves_failed_attempt_marker_for_subsequent_refresh_gui() {
    tokio::task::LocalSet::new().run_until(async {
        use areal_protocol::service::{Response, Service};
        use fs2::FileExt;
        use futures_util::{SinkExt, StreamExt};
        use std::collections::BTreeMap;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio_tungstenite::tungstenite::Message;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, mut input, source) = resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        let config_home = root.join("configuration");
        storage::private_dir(&config_home).unwrap();
        storage::write_bytes(&config_home.join("config.toml"), b"schema_version=1\n").unwrap();
        input.options["configHome"] = json!(config_home);
        input.options["desktopProcesses"] = json!(true);
        let options = fixture_options(&host, &source, input.options, Some(BTreeMap::new())).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, options, None)
            .unwrap();
        let workspace = root.join("managed-workspace");
        storage::private_dir(&workspace).unwrap();
        let skill = workspace.join(".agents/skills/local-fixture");
        storage::private_dir(&skill).unwrap();
        storage::write_bytes(
            &skill.join("SKILL.md"),
            b"---\nname: Local fixture\ndescription: Stable project skill\n---\nRead the task.\n",
        )
        .unwrap();
        let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root": workspace}))
            .await
            .unwrap();
        let registration = super::super::worktree_catalog::project(
            &host,
            &source,
            added["projectId"].as_str().unwrap(),
        )
        .unwrap();
        let project_id = registration.project_id.clone();
        let launch_dir = host
            .home
            .join("host/launch")
            .join(storage::digest(project_id.as_bytes()));
        let saved_inputs_path = launch_dir.join("inputs.json");
        let initial = super::super::project_inputs::refresh_inputs(&host, &registration)
            .await
            .unwrap()
            .unwrap();
        for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
            std::fs::write(host.bin.join(name), b"fixture").unwrap();
        }
        // 首次健康启动，提交健康的 inputs.json。
        let (healthy_spec, healthy_saved) = crate::launch::prepare(
            &host.home,
            &host.bin,
            &registration,
            &initial,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(!healthy_spec.args.history_only);
        let healthy_inputs_bytes = std::fs::read(&saved_inputs_path).unwrap();

        // 模拟上一次重启因部署不可读降级为 history-only：保留旧 inputs.json。
        let mut broken = healthy_saved.clone();
        broken.deployment_path = Some(root.join("missing-deployment.json"));
        let (degraded_spec, _) = crate::launch::prepare(
            &host.home,
            &host.bin,
            &registration,
            &broken,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(degraded_spec.args.history_only);
        assert_eq!(std::fs::read(&saved_inputs_path).unwrap(), healthy_inputs_bytes);

        // 外部部署现已恢复健康，与旧 inputs.json 逻辑相等。
        let fixed_candidate = super::super::project_inputs::refresh_inputs(&host, &registration)
            .await
            .unwrap()
            .unwrap();
        assert!(!fixed_candidate.options.history_only);
        assert!(
            super::super::project_inputs::same_inputs(&healthy_saved, &fixed_candidate).unwrap(),
            "fixed candidate must match preserved inputs.json to exercise the early-return hazard"
        );

        // 模拟旧的 history-only Core 仍处于 Ready 并持有 service.lock 与控制 socket。
        storage::private_dir(&registration.data_dir).unwrap();
        let service_lock =
            storage::open_private(&registration.data_dir.join("service.lock"), true).unwrap();
        service_lock.lock_exclusive().unwrap();
        let service_id = Host::service_id(&registration);
        let service_dir = storage::registry(&host.home, &service_id).unwrap();
        storage::private_dir(&service_dir).unwrap();
        let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_addr = ws_listener.local_addr().unwrap();
        let running_service: Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": service_id,
            "generation": uuid::Uuid::new_v4().to_string(),
            "workspace": registration.workspace,
            "dataDir": registration.data_dir,
            "configFingerprint": degraded_spec.fingerprint,
            "owner": host.owner(),
            "endpoint": format!("ws://{ws_addr}/"),
            "webUrl": "",
            "authFile": service_dir.join("auth.json"),
            "logFile": service_dir.join("host.log"),
            "hostPid": 500000000,
            "corePid": 500000001,
            "state": "ready"
        }))
        .unwrap();
        storage::write(
            &running_service.auth_file,
            &json!({"principals": [{"id": "desktop-owner", "token": "fixture-owner-token"}]}),
        )
        .unwrap();
        storage::write(&service_dir.join("service.json"), &running_service).unwrap();
        storage::write(&service_dir.join("components.json"), &degraded_spec.components).unwrap();
        let status_checked = Arc::new(AtomicBool::new(false));
        let status_checked_server = status_checked.clone();
        let execution_ready = Arc::new(AtomicBool::new(false));
        let execution_ready_server = execution_ready.clone();
        let identity_for_probe = running_service.identity.clone();
        let ws_server = tokio::task::spawn_local(async move {
            loop {
                let Ok((mut stream, _)) = ws_listener.accept().await else {
                    break;
                };
                let status_checked_client = status_checked_server.clone();
                let execution_ready_client = execution_ready_server.clone();
                let identity = identity_for_probe.clone();
                tokio::task::spawn_local(async move {
                    let mut bytes = [0u8; 8192];
                    let count = loop {
                        let Ok(count) = stream.peek(&mut bytes).await else {
                            return;
                        };
                        if count == 0 {
                            return;
                        }
                        if bytes[..count].windows(4).any(|part| part == b"\r\n\r\n") {
                            break count;
                        }
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    };
                    let headers = String::from_utf8_lossy(&bytes[..count]).to_ascii_lowercase();
                    if headers.starts_with("get /areal/service ") {
                        let mut consumed = vec![0; count];
                        let _ = stream.read_exact(&mut consumed).await;
                        let body = serde_json::to_string(&identity).unwrap();
                        let _ = stream
                            .write_all(
                                format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                    body.len()
                                )
                                .as_bytes(),
                            )
                            .await;
                        return;
                    }
                    let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = socket.next().await {
                        let request: Value = serde_json::from_str(&text).unwrap();
                        if request.get("id").is_none() {
                            continue;
                        }
                        let result = match request["method"].as_str().unwrap() {
                            "areal/server/status" => {
                                status_checked_client.store(true, Ordering::SeqCst);
                                json!({
                                    "executionReady": execution_ready_client.load(Ordering::SeqCst),
                                    "restartSafe": false
                                })
                            }
                            _ => json!({}),
                        };
                        if socket
                            .send(Message::Text(
                                json!({"id": request["id"], "result": result})
                                    .to_string()
                                    .into(),
                            ))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });
        let control_listener =
            tokio::net::UnixListener::bind(storage::control_socket(&service_dir).unwrap()).unwrap();
        let control_service = running_service.clone();
        let control_server = tokio::task::spawn_local(async move {
            loop {
                let Ok((stream, _)) = control_listener.accept().await else {
                    break;
                };
                let (read, mut write) = stream.into_split();
                let mut reader = BufReader::new(read);
                let mut line = String::new();
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    continue;
                }
                let mut bytes = serde_json::to_vec(&Response::Ok {
                    service: Box::new(control_service.clone()),
                })
                .unwrap();
                bytes.push(b'\n');
                let _ = write.write_all(&bytes).await;
            }
        });
        let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut(&project_id).unwrap();
            slot.state = "ready".into();
            slot.service = Some(running_service.clone());
            slot.writer = Some(writer);
            slot.lifetime = Some(Rc::new(lifetime));
        }

        // 普通 project.ensure 准备成功（deployment_ready=true），但因配置冲突拒绝替换运行中的旧 Core。
        let ensure_err = host
            .ensure(crate::server::Ensure {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                project_id: project_id.clone(),
                no_auto_restart: false,
                resume_scheduling: false,
                launch_inputs: None,
                credentials: BTreeMap::new(),
            })
            .await
            .unwrap_err();
        assert!(
            ensure_err
                .to_string()
                .contains(areal_local_service::CONFIGURATION_CONFLICT),
            "expected configuration conflict when old history-only Core stays Ready, got: {ensure_err:#}"
        );

        // 旧 Core 仍为 Ready 且实时回报 executionReady=false：即使普通 ensure 刚写过健康 inputs.json、
        // same_inputs == true，refresh_gui 仍必须按实时 executionReady 拒绝早退并进入重启门槛。
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut(&project_id).unwrap();
            slot.state = "ready".into();
            slot.service = Some(running_service.clone());
            slot.uncertain_start = false;
        }
        let close_session = host
            .schedules
            .connections
            .connect_test_core(host.clone(), &project_id, running_service)
            .await
            .unwrap();
        let refresh_err = host
            .schedules
            .connections
            .refresh_gui(&host, &project_id)
            .await
            .unwrap_err();
        assert!(
            status_checked.load(Ordering::SeqCst),
            "refresh_gui must probe areal/server/status instead of early-returning Ok(())"
        );
        assert!(
            refresh_err.to_string().contains("配置已保存"),
            "expected restart-safe gate error after refusing early Ok(()), got: {refresh_err:#}"
        );

        // 当在线 Core 实时回报 executionReady=true 且 same_inputs == true 时，无需重启直接返回 Ok(())。
        execution_ready.store(true, Ordering::SeqCst);
        host.schedules
            .connections
            .refresh_gui(&host, &project_id)
            .await
            .unwrap();

        // 场景 2（可执行旧 Core A + 配置冲突 B）：即使旧 Core 回报 executionReady=true，
        // 普通 ensure 准备了不同配置 B 并被 CONFIGURATION_CONFLICT 拒绝后，也不得覆盖旧 inputs.json；
        // 随后 refresh_gui(B) 仍须发现 same_inputs(A, B) == false 而拒绝早退。
        storage::write_bytes(
            &skill.join("SKILL.md"),
            b"---\nname: Local fixture\ndescription: Updated project skill v2\n---\nRead the updated task.\n",
        )
        .unwrap();
        let candidate_b = super::super::project_inputs::refresh_inputs(&host, &registration)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !super::super::project_inputs::same_inputs(&healthy_saved, &candidate_b).unwrap(),
            "candidate B must differ from running Core A's inputs"
        );
        let ensure_b_err = host
            .ensure(crate::server::Ensure {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                project_id: project_id.clone(),
                no_auto_restart: false,
                resume_scheduling: false,
                launch_inputs: Some(candidate_b),
                credentials: BTreeMap::new(),
            })
            .await
            .unwrap_err();
        assert!(
            ensure_b_err
                .to_string()
                .contains(areal_local_service::CONFIGURATION_CONFLICT),
            "expected configuration conflict when rejecting config B on running Core A, got: {ensure_b_err:#}"
        );
        assert_eq!(
            std::fs::read(&saved_inputs_path).unwrap(),
            healthy_inputs_bytes,
            "rejected ensure for config B must NOT overwrite running Core A's inputs.json"
        );
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut(&project_id).unwrap();
            slot.state = "ready".into();
            slot.uncertain_start = false;
        }
        let refresh_b_err = host
            .schedules
            .connections
            .refresh_gui(&host, &project_id)
            .await
            .unwrap_err();
        assert!(
            refresh_b_err.to_string().contains("配置已保存"),
            "refresh_gui for config B on executable Core A must refuse early Ok(()) and hit restart gate, got: {refresh_b_err:#}"
        );

        close_session();
        control_server.abort();
        ws_server.abort();
        drop(service_lock);
        host.gateway.workbench.desktop.disconnect("ensure-reject-refresh");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn refresh_gui_uses_live_execution_ready_across_generation_takeover_and_first_degraded_launch()
 {
    tokio::task::LocalSet::new().run_until(async {
        use areal_protocol::service::Service;
        use futures_util::{SinkExt, StreamExt};
        use std::collections::BTreeMap;
        use tokio_tungstenite::tungstenite::Message;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let (host, mut input, source) = resumable_host(&root);
        storage::private_dir(&host.home.join("host/projects")).unwrap();
        let config_home = root.join("configuration");
        storage::private_dir(&config_home).unwrap();
        storage::write_bytes(&config_home.join("config.toml"), b"schema_version=1\n").unwrap();
        input.options["configHome"] = json!(config_home);
        input.options["desktopProcesses"] = json!(true);
        let options = fixture_options(&host, &source, input.options, Some(BTreeMap::new())).unwrap();
        crate::server::workbench_route::fixture_options(&host,&source, options, None)
            .unwrap();
        let workspace = root.join("managed-workspace");
        storage::private_dir(&workspace).unwrap();
        let added = super::super::worktree_catalog::add_project(&host, &source, json!({"root": workspace}))
            .await
            .unwrap();
        let registration = super::super::worktree_catalog::project(
            &host,
            &source,
            added["projectId"].as_str().unwrap(),
        )
        .unwrap();
        let project_id = registration.project_id.clone();
        for name in ["areal-runtime", "areal-runtime-fs", "areal-runtime-reaper"] {
            std::fs::write(host.bin.join(name), b"fixture").unwrap();
        }
        // 场景 1：首次托管资源准备失败（resources.json 损坏）生成 history_only=true、deployment_path=None 的托管输入；
        // 修复 resources.json 后，GUI 从内置 seed 生成健康候选，下一次 launch::prepare 必须成功恢复而非报 saved managed launch deployment missing。
        let launch_dir = host
            .home
            .join("host/launch")
            .join(storage::digest(project_id.as_bytes()));
        let resources_path = root.join("data/resources.json");
        let original_resources = std::fs::read(&resources_path).ok();
        storage::write_bytes(&resources_path, b"{corrupt resources").unwrap();
        let _ = std::fs::remove_dir_all(&launch_dir);
        let first_degraded = super::super::project_inputs::missing_inputs(&host, &registration)
            .await
            .unwrap();
        assert!(first_degraded.options.history_only);
        assert!(first_degraded.deployment_path.is_none());
        let (first_spec, _) = crate::launch::prepare(
            &host.home,
            &host.bin,
            &registration,
            &first_degraded,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(first_spec.args.history_only);
        assert!(
            launch_dir.join("inputs.json").is_file(),
            "first degraded launch must persist inputs.json so history connect and refresh_gui stay reachable"
        );
        // 修复 resources.json 后，refresh_inputs 能生成健康候选（!history_only）。
        match original_resources {
            Some(bytes) => storage::write_bytes(&resources_path, &bytes).unwrap(),
            None => std::fs::remove_file(&resources_path).unwrap(),
        }
        let baseline = super::super::project_inputs::refresh_inputs(&host, &registration)
            .await
            .unwrap()
            .unwrap();
        assert!(!baseline.options.history_only);
        assert!(baseline.deployment_path.is_some());

        // 启动三代 mock WS 服务：
        // gen-1: executionReady=false, restartSafe=true（初始降级代际）
        // gen-2: executionReady=false, restartSafe=true（Host LaunchSpec 健康，但 Core 加载期降级）
        // gen-3: executionReady=true,  restartSafe=true（真正恢复可执行的健康代际）
        let mut servers = Vec::new();
        let mut endpoints = Vec::new();
        for execution_ready in [false, false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            endpoints.push(format!("ws://{}/", listener.local_addr().unwrap()));
            servers.push(tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    if request.get("id").is_none() {
                        continue;
                    }
                    let result = match request["method"].as_str().unwrap() {
                        "areal/server/status" => json!({
                            "executionReady": execution_ready,
                            "restartSafe": true
                        }),
                        _ => json!({}),
                    };
                    if socket
                        .send(Message::Text(
                            json!({"id": request["id"], "result": result})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }));
        }
        let service_id = Host::service_id(&registration);
        let service_dir = storage::registry(&host.home, &service_id).unwrap();
        storage::private_dir(&service_dir).unwrap();
        let auth_file = service_dir.join("auth.json");
        storage::write(
            &auth_file,
            &json!({"principals": [{"id": "desktop-owner", "token": "fixture-owner-token"}]}),
        )
        .unwrap();
        let make_service = |generation: &str, endpoint: &str| -> Service {
            serde_json::from_value(json!({
                "protocolVersion": 1,
                "serviceId": service_id,
                "generation": generation,
                "workspace": registration.workspace,
                "dataDir": registration.data_dir,
                "configFingerprint": generation,
                "owner": host.owner(),
                "endpoint": endpoint,
                "webUrl": "",
                "authFile": auth_file,
                "logFile": service_dir.join("host.log"),
                "hostPid": 500000000,
                "corePid": 500000001,
                "state": "ready"
            }))
            .unwrap()
        };
        let gen1 = make_service("gen-1", &endpoints[0]);
        let gen2 = make_service("gen-2", &endpoints[1]);
        let gen3 = make_service("gen-3", &endpoints[2]);
        let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut(&project_id).unwrap();
            slot.state = "ready".into();
            slot.service = Some(gen1.clone());
            slot.writer = Some(writer);
            slot.lifetime = Some(Rc::new(lifetime));
        }
        let close_gen1 = host
            .schedules
            .connections
            .connect_test_core(host.clone(), &project_id, gen1)
            .await
            .unwrap();

        // 场景 2：Host 侧 launch::prepare 成功（spec.args.history_only=false）且 inputs.json 与候选相等，
        // 但新 Core（gen-2）自身在加载阶段降级并回报 executionReady=false -> refresh_gui 必须报 EXECUTION_CONFIGURATION_UNAVAILABLE。
        let refresh_host = host.clone();
        let refresh_id = project_id.clone();
        let refresh_task = tokio::task::spawn_local(async move {
            refresh_host
                .schedules
                .connections
                .refresh_gui(&refresh_host, &refresh_id)
                .await
        });
        host.schedules.connections.wait_for_test_refresh(&project_id).await;

        let (healthy_spec, healthy_saved) = crate::launch::prepare(
            &host.home,
            &host.bin,
            &registration,
            &baseline,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(!healthy_spec.args.history_only);
        assert!(super::super::project_inputs::same_inputs(&healthy_saved, &baseline).unwrap());
        host.slots.borrow_mut().get_mut(&project_id).unwrap().service = Some(gen2.clone());
        let close_gen2 = host
            .schedules
            .connections
            .connect_test_core(host.clone(), &project_id, gen2)
            .await
            .unwrap();
        host.schedules.connections.changed.notify_waiters();

        let refresh_err = refresh_task
            .await
            .unwrap()
            .expect_err("refresh_gui must report EXECUTION_CONFIGURATION_UNAVAILABLE when new Core reports executionReady=false");
        assert!(
            refresh_err
                .to_string()
                .contains("EXECUTION_CONFIGURATION_UNAVAILABLE"),
            "unexpected refresh error: {refresh_err:#}"
        );

        // 场景 3：再次 refresh_gui 后，gen-3 恢复 executionReady=true 且 same_inputs==true -> 返回 Ok(())。
        // 后台扫描看到未发布的目录，不能把这个诊断当作本次连接换代失败。
        host.schedules.result(&project_id, Err(crate::wire::error(
            "scheduleCatalogRequiresCore", "published catalog requires Core",
        ))).unwrap();
        let refresh_host2 = host.clone();
        let refresh_id2 = project_id.clone();
        let refresh_task2 = tokio::task::spawn_local(async move {
            refresh_host2
                .schedules
                .connections
                .refresh_gui(&refresh_host2, &refresh_id2)
                .await
        });
        host.schedules.connections.wait_for_test_refresh(&project_id).await;

        host.slots.borrow_mut().get_mut(&project_id).unwrap().service = Some(gen3.clone());
        let close_gen3 = host
            .schedules
            .connections
            .connect_test_core(host.clone(), &project_id, gen3)
            .await
            .unwrap();
        host.schedules.connections.changed.notify_waiters();
        refresh_task2.await.unwrap().unwrap();
        assert_eq!(host.schedules.error(&project_id).as_deref(), Some("scheduleCatalogRequiresCore"));

        close_gen3();
        close_gen2();
        close_gen1();
        for server in servers {
            server.abort();
        }
        host.gateway.workbench.desktop.disconnect("refresh-takeover-degraded");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_session_attention_read_and_respond_use_interaction_read_through_workbench_allowlist()
{
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (mut host, input, source) = resumable_host(&root);
            Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
                .unwrap()
                .vault = crate::vault::Vault::isolated_files(&host.home);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let options = fixture_options(&host, &source, input.options, None).unwrap();
            crate::server::workbench_route::fixture_options(&host,&source, options, None)
                .unwrap();
            let workspace = root.join("workspace");
            storage::private_dir(&workspace).unwrap();
            let alias = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap()["projectId"]
                .as_str()
                .unwrap()
                .to_owned();

            let digest = "a".repeat(64);
            let full_body = serde_json::to_string(&json!({
                "tool": "edit_files",
                "generation": null,
                "effectiveArguments": {"text": "x".repeat(20_000)},
                "effectivePermissions": {"rememberAllowed": true},
                "questions": [],
            }))
            .unwrap();
            let body_version = storage::digest(full_body.as_bytes());
            let total_bytes = full_body.len();
            let status_flag = Rc::new(std::cell::RefCell::new("pending".to_owned()));
            let read_calls = Rc::new(std::cell::Cell::new(0usize));
            let status_srv = status_flag.clone();
            let read_calls_srv = read_calls.clone();
            let digest_srv = digest.clone();
            let full_body_srv = full_body.clone();
            let body_version_srv = body_version.clone();

            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(Message::Text(raw))) = socket.next().await {
                    let req: Value = serde_json::from_str(&raw).unwrap();
                    let Some(id) = req.get("id").cloned() else {
                        continue;
                    };
                    let result = match req["method"].as_str().unwrap() {
                        "initialize" => json!({"interactionRead": true}),
                        "areal/capabilities" => json!({
                            "apiVersion": "areal.core.v1",
                            "methods": ["areal/thread/observe", "areal/interaction/read", "areal/interaction/respond"],
                            "features": {"conversationObservation": true, "interactionRead": true}
                        }),
                        "areal/thread/observe" => json!({
                            "thread": {
                                "id": "cloud-thread",
                                "turns": [],
                                "status": {"type": "active"},
                                "desktop": {"archived": false, "configuration": {"revision": 1}}
                            },
                            "ownership": {"kind": "ordinary"}
                        }),
                        "areal/interaction/read" => {
                            read_calls_srv.set(read_calls_srv.get() + 1);
                            let offset = req["params"]["offset"].as_u64().unwrap() as usize;
                            let max_bytes = req["params"]["maxBytes"].as_u64().unwrap() as usize;
                            let mut end = offset.saturating_add(max_bytes).min(total_bytes);
                            while end > offset && !full_body_srv.is_char_boundary(end) {
                                end -= 1;
                            }
                            json!({
                                "revision": 1,
                                "interaction": {
                                    "requestId": "cloud-req",
                                    "threadId": "cloud-thread",
                                    "turnId": "cloud-turn",
                                    "callId": "cloud-call",
                                    "kind": "approval",
                                    "status": status_srv.borrow().as_str(),
                                    "expiresAt": 4_000_000_000u64,
                                    "questions": [],
                                    "tool": "edit_files",
                                    "generation": null,
                                    "effectivePermissions": {"rememberAllowed": true},
                                    "effectiveArguments": null,
                                    "argumentsDigest": digest_srv,
                                    "response": null,
                                },
                                "bodyVersion": body_version_srv,
                                "offsetUtf8": offset,
                                "nextOffsetUtf8": end,
                                "totalBytes": total_bytes,
                                "chunk": &full_body_srv[offset..end],
                                "complete": end >= total_bytes,
                            })
                        }
                        "areal/interaction/respond" => {
                            *status_srv.borrow_mut() = "answered".into();
                            json!({"decision": "allowOnce", "argumentsDigest": digest_srv})
                        }
                        "areal/interaction/list" => {
                            panic!("Cloud Core with interactionRead must use areal/interaction/read, not list");
                        }
                        other => json!({"unexpected": other}),
                    };
                    socket
                        .send(Message::Text(
                            json!({"id": id, "result": result}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                }
            });

            host.gateway
                .workbench
                .cloud
                .settings(
                    &host,
                    &source,
                    &json!({"operation":"save","baseURL":format!("ws://{addr}/app-server/"),"token":"synthetic-token"}),
                )
                .await
                .unwrap();
            let record_id = uuid::Uuid::new_v4().to_string();
            let virtual_id = format!("cloud-session:{source}:{record_id}");
            let home = super::super::library_store::source_home(&host, &source).unwrap();
            storage::write(
                &home.join("cloud-sessions.json"),
                &json!([{
                    "id": record_id,
                    "projectId": alias,
                    "title": "Cloud · interactionRead",
                    "createdAt": 1700000000,
                    "updatedAt": 1700000001,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{addr}/app-server/{record_id}/"),
                        "workspace": record_id,
                        "createId": record_id,
                        "threadRequestId": record_id,
                        "threadId": "cloud-thread",
                        "cwd": "/home/workspace"
                    }
                }]),
            )
            .unwrap();

            let mut gateway = crate::server::gateway_owner::LocalSession::new(
                host.clone(),
                "cloud-interaction-client".into(),
            )
            .unwrap();
            let opened = gateway
                .request(&json!({
                    "id": "open-cloud",
                    "method": "session.open",
                    "context": { "projectId": virtual_id },
                    "params": { "threadId": "cloud-thread", "view": "conversation", "mode": "auto" }
                }))
                .await
                .unwrap();
            let service_gen = opened["serviceGeneration"].as_str().unwrap().to_owned();
            let desc = gateway
                .request(&json!({"id": "desc", "method": "host.describe", "params": {}}))
                .await
                .unwrap();
            let gateway_gen = desc["gatewayGeneration"].as_str().unwrap().to_owned();
            let grant_rev = desc["grantRevision"].clone();

            // 1. 错误的 threadId 必须继续被 bound_thread 拒绝。
            let wrong_thread = gateway
                .request(&json!({
                    "id": "wrong-thread",
                    "method": "attention.read",
                    "context": { "projectId": virtual_id, "serviceGeneration": service_gen },
                    "params": { "threadId": "other-thread", "turnId": "cloud-turn", "interactionId": "cloud-req" }
                }))
                .await
                .unwrap_err();
            assert_eq!(wrong_thread.to_string(), "FORBIDDEN");

            // 2. 通过 Cloud 虚拟项目分页读取完整审批详情并拿回 reviewToken。
            let mut cursor: Option<String> = None;
            let mut assembled = String::new();
            let review_token = loop {
                let mut params = json!({
                    "threadId": "cloud-thread",
                    "turnId": "cloud-turn",
                    "interactionId": "cloud-req",
                });
                if let Some(c) = &cursor {
                    params["cursor"] = json!(c);
                }
                let page = gateway
                    .request(&json!({
                        "id": "att-read",
                        "method": "attention.read",
                        "context": { "projectId": virtual_id, "serviceGeneration": service_gen },
                        "params": params,
                    }))
                    .await
                    .unwrap();
                assembled.push_str(page["review"]["chunk"].as_str().unwrap());
                if let Some(token) = page["reviewToken"].as_str() {
                    break token.to_owned();
                }
                cursor = page["nextCursor"].as_str().map(str::to_owned);
            };
            assert_eq!(assembled, full_body);

            // 3. 批准审批（含零负载预检与提交后观测），全链路经 WORKBENCH_METHODS 的 areal/interaction/read。
            let responded = gateway
                .request(&json!({
                    "id": "cloud-allow",
                    "method": "interaction.respond",
                    "commandId": uuid::Uuid::new_v4().to_string(),
                    "context": {
                        "projectId": virtual_id,
                        "serviceGeneration": service_gen,
                        "gatewayGeneration": gateway_gen,
                        "grantRevision": grant_rev,
                    },
                    "params": {
                        "threadId": "cloud-thread",
                        "turnId": "cloud-turn",
                        "interactionId": "cloud-req",
                        "decision": "allowOnce",
                        "argumentsDigest": digest,
                        "reviewToken": review_token,
                    }
                }))
                .await
                .unwrap();
            assert_eq!(responded["admissionState"], "accepted");
            assert_eq!(responded["observedState"]["status"], "answered");
            assert!(read_calls.get() >= 4, "expected paged reads + preflight + observation");

            host.gateway.workbench.cloud.sessions.close_all(&host);
            server.abort();
            host.gateway.workbench.desktop.disconnect("cloud-interaction-read");
        })
        .await;
}

#[tokio::test]
async fn steady_shell_ticks_skip_catalog_reads_and_notice_config_edits() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let (host, mut input, source) = resumable_host(&root);
    let path = root.join("settings.toml");
    input.options["config"] = json!(path);
    std::fs::write(&path, "schema_version=1\n").unwrap();
    host.gateway
        .workbench
        .set_test_source_and_options(&source, input.options);
    let slot = json!({"kind":"providerCredential","sourceId":source,"reference":"AREAL_CREDENTIAL_fixture"});
    let path_slot = host.home.join("host/vault-slots").join(format!(
        "{}.json",
        storage::digest(
            &serde_json::to_vec(
                &serde_json::from_value::<crate::vault::Slot>(slot.clone()).unwrap()
            )
            .unwrap()
        )
    ));
    storage::private_dir(path_slot.parent().unwrap()).unwrap();
    let mut slot_state = json!({"slot":slot,"revision":1,"entryId":"fixture","receipt":null});
    storage::write(&path_slot, &slot_state).unwrap();
    let before = host.read_models.shell(&host).await.unwrap();
    assert!(before.navigation[0].provider_revision.is_some());
    host.registry.record_scans.set(0);
    super::super::workbench_utility::CATALOG_READS.set(0);
    for _ in 0..4 {
        host.read_models.shell(&host).await.unwrap();
    }
    assert_eq!(host.registry.record_scans.get(), 0);
    assert_eq!(super::super::workbench_utility::CATALOG_READS.get(), 0);
    slot_state["revision"] = json!(2);
    storage::write(&path_slot, &slot_state).unwrap();
    let rotated = host.read_models.shell(&host).await.unwrap();
    assert_ne!(
        before.navigation[0].provider_revision,
        rotated.navigation[0].provider_revision
    );
    std::fs::write(&path, "schema_version=1\n[model]\nname='changed'\n").unwrap();
    let after = host.read_models.shell(&host).await.unwrap();
    assert_ne!(
        rotated.navigation[0].provider_revision,
        after.navigation[0].provider_revision
    );
}

#[tokio::test(flavor = "current_thread")]
async fn add_project_auto_unhides_hidden_alias_and_skips_rewrite_when_already_visible() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let options = fixture_options(&host, &source, input.options, None).unwrap();
            crate::server::workbench_route::fixture_options(&host, &source, options, None).unwrap();

            let workspace = root.join("hidden-workspace");
            storage::private_dir(&workspace).unwrap();
            let alias = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap()["projectId"]
                .as_str()
                .unwrap()
                .to_owned();

            // 隐藏该项目并落盘 library.json。
            super::super::library_store::change(&host, &source, |state| {
                state["projects"][&alias] = json!({"hidden": true});
                Ok(())
            })
            .unwrap();
            let library_path = super::super::library_store::source_home(&host, &source)
                .unwrap()
                .join("library.json");
            let before_unhide: Value = storage::read(&library_path).unwrap();
            assert_eq!(before_unhide["projects"][&alias]["hidden"], json!(true));
            let rev_before = before_unhide["sidebarRevision"].as_u64().unwrap();
            let changes_before = *host.changes.borrow();

            // 重新打开同一隐藏目录：必须原子写回 hidden=false、递增 sidebarRevision 并触发 host.changed()。
            let reopened = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap();
            assert_eq!(reopened["projectId"], alias);
            let after_unhide: Value = storage::read(&library_path).unwrap();
            assert_eq!(after_unhide["projects"][&alias]["hidden"], json!(false));
            let rev_after = after_unhide["sidebarRevision"].as_u64().unwrap();
            assert_eq!(rev_after, rev_before + 1);
            let changes_after_unhide = *host.changes.borrow();
            assert!(
                changes_after_unhide > changes_before,
                "auto-unhide must notify Host change watchers"
            );

            // 再次打开已经可见的项目：不得重写 library.json 或递增 sidebarRevision，但必须保留 host.changed() 广播。
            let bytes_before_noop = std::fs::read(&library_path).unwrap();
            let mtime_before_noop = std::fs::metadata(&library_path)
                .unwrap()
                .modified()
                .unwrap();
            let noop = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap();
            assert_eq!(noop["projectId"], alias);
            assert_eq!(std::fs::read(&library_path).unwrap(), bytes_before_noop);
            assert_eq!(
                std::fs::metadata(&library_path)
                    .unwrap()
                    .modified()
                    .unwrap(),
                mtime_before_noop
            );
            let after_noop: Value = storage::read(&library_path).unwrap();
            assert_eq!(after_noop["sidebarRevision"].as_u64().unwrap(), rev_after);
            assert!(
                *host.changes.borrow() > changes_after_unhide,
                "already-visible add_project must preserve host.changed() broadcast"
            );
            host.gateway.workbench.desktop.disconnect("auto-unhide");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn host_restart_preserves_unarchived_main_thread_visibility_and_history() {
    use areal_engine::{
        Engine, Limits,
        model::{Message, Model, ModelCapabilities, ModelStream},
    };
    use areal_protocol::{Input, Modality};
    use std::{future::Future, pin::Pin, sync::Arc};

    #[derive(Clone)]
    struct StaticReplyModel;

    impl Model for StaticReplyModel {
        fn name(&self) -> &str {
            "host-restart-unarchive-model"
        }
        fn configure(
            &self,
            _: &areal_protocol::desktop::ModelParameters,
        ) -> anyhow::Result<Arc<dyn Model>> {
            Ok(Arc::new(self.clone()))
        }
        fn capabilities(&self) -> ModelCapabilities {
            ModelCapabilities {
                declared: None,
                context_window: None,
                context_window_tokens: None,
                max_output_tokens: None,
                summary_output_tokens: None,
                input: vec![Modality::Text],
                output: vec![Modality::Text],
            }
        }
        fn stream<'life0, 'async_trait>(
            &'life0 self,
            _messages: Vec<Message>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<ModelStream>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            Box::pin(async move {
                Ok(
                    Box::pin(futures_util::stream::iter([Ok("persisted answer".into())]))
                        as ModelStream,
                )
            })
        }
    }

    tokio::task::LocalSet::new()
        .run_until(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (host, input, source) = resumable_host(&root);
            storage::private_dir(&host.home.join("host/projects")).unwrap();
            let options = fixture_options(&host, &source, input.options.clone(), None).unwrap();
            crate::server::workbench_route::fixture_options(&host, &source, options, None).unwrap();

            let workspace = root.join("unarchive-workspace");
            storage::private_dir(&workspace).unwrap();
            let alias = super::super::worktree_catalog::add_project(
                &host,
                &source,
                json!({"root": workspace}),
            )
            .await
            .unwrap()["projectId"]
                .as_str()
                .unwrap()
                .to_owned();
            let registration =
                super::super::worktree_catalog::project(&host, &source, &alias).unwrap();
            storage::private_dir(&registration.data_dir).unwrap();
            let service_dir =
                storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
            storage::private_dir(&service_dir).unwrap();
            for path in [
                service_dir.join("start.lock"),
                registration.data_dir.join("service.lock"),
                registration.data_dir.join("owner.lock"),
            ] {
                storage::open_private(&path, true).unwrap();
            }
            storage::write(
                &registration.data_dir.join("service-workspace"),
                &registration.workspace,
            )
            .unwrap();
            let stopped_service: areal_protocol::service::Service = serde_json::from_value(json!({
                "protocolVersion": 1,
                "serviceId": Host::service_id(&registration),
                "generation": "first",
                "workspace": registration.workspace,
                "dataDir": registration.data_dir,
                "configFingerprint": "fixture",
                "endpoint": "http://127.0.0.1:1",
                "webUrl": "http://127.0.0.1:1",
                "authFile": service_dir.join("auth.json"),
                "logFile": service_dir.join("host.log"),
                "hostPid": 1,
                "corePid": 2,
                "state": "stopped"
            }))
            .unwrap();
            storage::write(&service_dir.join("service.json"), &stopped_service).unwrap();

            // 在该项目的真实 Core Engine 上完成对话 -> 归档 -> 取消归档，并安全停机落盘。
            let thread_id = {
                let engine = Engine::open(
                    &registration.data_dir,
                    Arc::new(StaticReplyModel),
                    Limits::default(),
                )
                .unwrap();
                let created = engine
                    .create(registration.workspace.to_string_lossy().into_owned())
                    .await
                    .unwrap();
                engine
                    .start(&created.id, vec![Input::text("original host question")])
                    .await
                    .unwrap();
                engine.wait(&created.id).await.unwrap();
                let archived = engine.archive_thread(created.id.clone()).await.unwrap();
                assert_eq!(archived["archived"], json!(true));
                let unarchived = engine
                    .unarchive_conversation(created.id.clone())
                    .await
                    .unwrap();
                assert_eq!(unarchived["archived"], json!(false));
                let (listed_threads, _) = engine
                    .list_conversations(
                        None,
                        50,
                        None,
                        &areal_engine::ConversationFilter {
                            view: areal_engine::ConversationView::Main,
                            include_archived: true,
                            source_thread_id: None,
                        },
                    )
                    .await
                    .unwrap();
                let cached_summaries = serde_json::to_value(
                    listed_threads
                        .into_iter()
                        .map(|thread| {
                            json!({
                                "id": thread.id,
                                "preview": thread.preview,
                                "name": thread.name,
                                "createdAt": thread.created_at,
                                "updatedAt": thread.updated_at,
                                "desktop": {
                                    "archived": thread.desktop.as_ref().is_some_and(|d| d.archived)
                                }
                            })
                        })
                        .collect::<Vec<_>>(),
                )
                .unwrap();
                // 模拟 Host 订阅观测实时 Core 后把最新 main 列表摘要落盘到 library.json。
                super::super::library_store::change(&host, &source, |state| {
                    state["projects"][&alias]["navigationSummaries"] = cached_summaries;
                    Ok(())
                })
                .unwrap();
                // 等待 SQLite baseline 落盘以便冷读。
                let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
                while tokio::time::Instant::now() < deadline {
                    if areal_engine::PersistedBaseline::read_readonly(
                        &registration.data_dir,
                        &registration.workspace,
                        &created.id,
                        false,
                    )
                    .ok()
                    .flatten()
                    .is_some()
                    {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                engine.shutdown().await;
                created.id
            };

            host.gateway
                .workbench
                .desktop
                .disconnect("restart-unarchive");
            let saved_project_id = registration.project_id.clone();
            drop(host);

            // 重启全新的 Host 实例（从同一 root 磁盘目录重新加载已持久化登记与资料库）。
            let mut restarted_raw = crate::server::schedules::tests::fixture(&root);
            restarted_raw.bin = root.join("target/debug");
            let loaded_registration: crate::ProjectRegistration =
                crate::records::read(&restarted_raw.home.join("host/projects").join(format!(
                    "{}.json",
                    storage::digest(saved_project_id.as_bytes())
                )))
                .expect("persisted project registration must reload after Host restart");
            assert_eq!(loaded_registration.project_id, saved_project_id);
            restarted_raw.slots.borrow_mut().insert(
                saved_project_id.clone(),
                crate::server::Slot::imported(loaded_registration),
            );
            let restarted = Rc::new(restarted_raw);

            let shell = restarted.read_models.shell(&restarted).await.unwrap();
            let project_shell = shell
                .projects
                .iter()
                .find(|entry| entry.project_id == saved_project_id)
                .expect("restarted Host shell must include registered project");
            let items = match &project_shell.summaries {
                crate::shell::Summaries::Fresh { items }
                | crate::shell::Summaries::Cached { items }
                | crate::shell::Summaries::Unknown { items } => items,
            };
            let summary = items
                .iter()
                .find(|item| item.id == thread_id)
                .expect("unarchived main thread must be visible in restarted Host shell");
            let summary_json = serde_json::to_value(summary).unwrap();
            assert_eq!(
                summary_json["desktop"]["archived"],
                json!(false),
                "restarted Host shell summary must reflect archived=false: {summary_json}"
            );

            let (_reader, opened) =
                super::super::conversation_read::ConversationReader::open_persisted(
                    &restarted,
                    &saved_project_id,
                    None,
                    &thread_id,
                )
                .await
                .expect(
                    "restarted Host must read unarchived main thread history from persisted store",
                );
            let opened_json = opened.to_string();
            assert_eq!(
                opened["snapshot"]["thread"]["desktop"]["archived"],
                json!(false),
                "restarted Host persisted read must report archived=false: {opened}"
            );
            assert!(
                opened_json.contains("original host question")
                    && opened_json.contains("persisted answer"),
                "restarted Host persisted read must preserve original history: {opened}"
            );
        })
        .await;
}

#[test]
fn stale_desktop_configuration_cannot_change_host_binary() {
    let temp = tempfile::tempdir().unwrap();
    let (host, mut input, _) = resumable_host(&temp.path().canonicalize().unwrap());
    input.options["binary"] = json!("/untrusted");
    let path = host.home.join("workbench/backend-launch.json");
    storage::private_dir(path.parent().unwrap()).unwrap();
    storage::write(&path, &input).unwrap();
    host.gateway.workbench.restore_source(&host).unwrap();
    assert!(host.gateway.workbench.active_source().is_none());
}

async fn setup_storage_host(root: &Path) -> (Rc<Host>, String, String) {
    let (mut host, mut input, source) = resumable_host(root);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = crate::vault::Vault::isolated_files(&host.home);
    input.options["configHome"] = json!(host.home);
    fixture_options(
        &host,
        &host
            .registry
            .navigation_source_id(&input.profile)
            .unwrap()
            .unwrap(),
        input.options.clone(),
        None,
    )
    .unwrap();
    host.gateway.workbench.restore_source(&host).unwrap();
    let op = crate::workbench_owner::setup::tests::commit(&host.registry);
    let path = host
        .home
        .join("host/provider-setups")
        .join(format!("{}.json", op.request_id));
    host.registry.commit_setup(op).await.unwrap();
    let record: Value = storage::read(&path).unwrap();
    (host, source, record["entryId"].as_str().unwrap().into())
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_foreign_unready_gui_does_not_block_list() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let (host, source, _) = setup_storage_host(&root).await;
            host.slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .registration
                .source = crate::ProjectSource::Gui {
                profile: root.join("other"),
                legacy_project_id: "other".into(),
            };
            let list = backend_read(
                &host,
                "web:fixture",
                &json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}}),
            )
            .await
            .unwrap();
            assert_eq!(list["data"][0]["id"], "fixture");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_interactive_read_only_when_requested() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let (host, source, _) = setup_storage_host(&dir.path().canonicalize().unwrap()).await;
            let catalog = crate::server::workbench_utility::models_catalog(
                &host,
                &source,
                &host.gateway.workbench.utility_options(&source).unwrap(),
            )
            .unwrap();
            let reads = || {
                host.registry
                    .vault
                    .interactive_reads
                    .load(std::sync::atomic::Ordering::Relaxed)
            };
            let before = reads();
            for interactive in [false, true] {
                let key = crate::server::provider_probe::saved_key(
                    &host,
                    &source,
                    &catalog["data"][0],
                    interactive,
                )
                .await
                .unwrap();
                assert_eq!(key, "temporary-fixture");
                assert_eq!(reads(), before + usize::from(interactive));
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_authorize_entry_without_creating_provider_slots() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let dir = tempfile::tempdir().unwrap();
            let (host, source, entry) =
                setup_storage_host(&dir.path().canonicalize().unwrap()).await;
            backend_command(
                &host,
                "web:fixture",
                &json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),"params":{
            "sourceId":source,"operation":"authorizeStorage"}}),
            )
            .await
            .unwrap();
            assert!(
                storage::json_records(&host.home.join("host/vault-slots"), false)
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(*host.registry.vault.authorized.lock().unwrap(), vec![entry]);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn setup_r1_targeted_reset_clears_only_damaged_setup() {
    tokio::task::LocalSet::new().run_until(async {
        let dir=tempfile::tempdir().unwrap();
        let (host,source,entry)=setup_storage_host(&dir.path().canonicalize().unwrap()).await;
        let mut op=crate::workbench_owner::setup::tests::commit(&host.registry);
        op.provider_id="healthy".into();
        op.expected_slot_revision=0;
        host.registry.commit_setup(op).await.unwrap();
        let options=host.gateway.workbench.utility_options(&source).unwrap();
        let catalog=crate::server::workbench_utility::models_catalog(&host,&source,&options).unwrap();
        let path=host.home.join("host/vault").join(format!("{entry}.json"));
        storage::write_bytes(&path,b"{").unwrap();
        let request=json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),"params":{
            "sourceId":source,"operation":"resetStorage","expectedRevision":catalog["revision"]}});
        let reply=backend_command(&host,"web:fixture",&request).await.unwrap();
        assert_eq!(reply["submissionUnknown"],false);
        assert!(!path.exists());
        assert!(storage::json_records(&host.home.join("host/vault-slots"),false).unwrap().is_empty());
        let inputs=crate::server::workbench_utility::inputs(&options).unwrap();
        let view=host.registry.provider_bindings(&inputs,Some(&source)).unwrap();
        assert_eq!(view.slots.len(),1);
        assert_eq!(view.unavailable.len(),1);
        assert_eq!(backend_command(&host,"web:fixture",&request).await.unwrap(),reply);
    }).await;
}

#[path = "alias_route_tests.rs"]
mod alias_route_tests;

#[test]
fn every_desktop_command_maps_to_its_declared_name() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    for name in schema["$defs"]["DesktopCommandParams"]["properties"]["command"]["enum"]
        .as_array()
        .unwrap()
    {
        let command = serde_json::from_value(name.clone()).unwrap();
        assert_eq!(name, desktop_command_name(command));
    }
}

#[test]
fn provider_discovery_translation_is_a_supported_probe() {
    let request = provider_discovery_request(
        json!({"baseUrl":"https://example.invalid","protocol":"responses","credential":{"kind":"none"}}),
    );
    assert!(crate::server::provider_probe::native(&request));
    assert_eq!(request["operation"], "discover");
    serde_json::from_value::<areal_protocol::host::WorkbenchProviderCommandParams>(request)
        .unwrap();
}

#[path = "provider_rpc_tests.rs"]
mod provider_rpc_tests;
