use super::*;
use crate::{
    ProjectRegistration, ProjectSource,
    server::{Slot, library_service, session_commands, worktree_catalog},
};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaa";
const C: &str = "cccccccccccccccccccccccc";
const H: &str = "bbbbbbbbbbbbbbbbbbbbbbbb";
const REQUEST: &str = "11111111-1111-4111-8111-111111111111";

fn twins(root: &Path) -> (Rc<Host>, String) {
    let (mut host, mut input, source) = resumable_host(root);
    input.options["configHome"] = json!(root.join(".areal"));
    let vault = crate::vault::Vault::isolated_files(&host.home);
    Rc::get_mut(&mut Rc::get_mut(&mut host).unwrap().registry)
        .unwrap()
        .vault = vault;
    host.gateway
        .workbench
        .set_test_source_and_options(&source, input.options);
    let home = root.join("data");
    let mut rows = Vec::new();
    let mut slots = host.slots.borrow_mut();
    slots.clear();
    for (id, alias) in [("gui", A), (A, A), ("child", C), ("healthy", H)] {
        let workspace = root.join(alias);
        let gui = id != A;
        let registration = ProjectRegistration {
            project_id: id.into(),
            workspace: workspace.clone(),
            data_dir: home.join(id).join("state"),
            source: if gui {
                ProjectSource::Gui {
                    profile: root.join("profile"),
                    legacy_project_id: alias.into(),
                }
            } else {
                ProjectSource::Cli
            },
            default_binding: gui,
        };
        storage::private_dir(&workspace).unwrap();
        storage::private_dir(&registration.data_dir).unwrap();
        slots.insert(id.into(), Slot::imported(registration));
        if gui {
            let mut row = json!({"id":alias,"root":workspace});
            if alias == C {
                row["logicalProjectId"] = json!(A);
                row["worktreeRequestId"] = json!(REQUEST);
            }
            rows.push(row);
        }
    }
    drop(slots);
    storage::write(&home.join("projects.json"), &rows).unwrap();
    storage::private_dir(&home.join("worktree-requests")).unwrap();
    storage::write(
        &home
            .join("worktree-requests")
            .join(format!("{REQUEST}.json")),
        &json!({
            "kind":"thread","requestId":REQUEST,"projectId":A,"executionProjectId":C,
            "threadId":"t","state":"ready","record":{"directory":root.join(C),"branch":"child"}
        }),
    )
    .unwrap();
    storage::write(
        &home.join("library.json"),
        &json!({"projects":{A:{"title":"original"},C:{"title":"child"},H:{"title":"healthy"}},
        "projectOrder":[A,H],"sidebarThreadOrder":[format!("{A}:t"),format!("{H}:u")],
        "threads":{format!("{A}:t"):{"unread":true},format!("{H}:u"):{"unread":true}}}),
    )
    .unwrap();
    (host, source)
}

#[tokio::test(flavor = "current_thread")]
async fn catalog_keeps_only_healthy_model_targets_and_intents() {
    tokio::task::LocalSet::new()
        .run_until(check_model_targets())
        .await;
}

async fn check_model_targets() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    storage::private_dir(&root.join(".areal")).unwrap();
    std::fs::write(root.join(".areal/config.toml"),"schema_version=1\n[model]\nprovider='fixture'\nname='fixture'\n[model.providers.fixture]\nendpoint='https://example.invalid/custom/'\nprotocol='responses'\napi_key_env='CLI_FIXTURE_KEY'\nmodels=[{id='fixture'}]\n").unwrap();
    let list = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
    let initial = backend_read(&host, "web:fixture", &list).await.unwrap();
    assert_eq!(initial["projects"].as_array().unwrap().len(), 1);
    assert_eq!(initial["projects"][0]["projectId"], H);
    let command = uuid::Uuid::new_v4().to_string();
    let save = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,
            "operation":"saveAndApply","expectedRevision":initial["revision"],
            "provider":{"id":"fixture","name":"Updated","baseUrl":"https://example.invalid/custom/","protocol":"responses",
                "models":[{"id":"fixture","enabled":true}],"enabled":true}}});
    let result = backend_command(&host, "web:fixture", &save).await.unwrap();
    assert_eq!(result["submissionUnknown"], false);
    assert_eq!(result["receipt"]["data"][0]["name"], "Updated");
    assert_eq!(
        backend_command(&host, "web:fixture", &save).await.unwrap(),
        result
    );
    for id in ["gui", A, "child", "healthy"] {
        let (_, intents) = host
            .journal
            .native_snapshot(&format!(
                "model-configuration-{}",
                storage::digest(id.as_bytes())
            ))
            .await
            .unwrap();
        assert_eq!(intents["outcomes"][&command].is_object(), id == "healthy");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn hooks_validate_projection_before_replacing_file() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let home = root.join("data");
    let path = home.join("tool-extensions.json");
    let revision = storage::digest(&serde_json::to_vec(&json!([path, "{}", true])).unwrap());
    let save = json!({"operation":"hooksSave","expectedRevision":revision,"hooks":[]});
    let resources = &host.gateway.workbench.resources;
    let projects = home.join("projects.json");
    let mut rows: Vec<Value> = storage::read(&projects).unwrap();
    rows.push(json!({"id":"unknown","root":root}));
    storage::write(&projects, &rows).unwrap();
    assert!(resources.command(&host, &source, &save).await.is_err());
    assert!(!path.exists(), "failed hooksSave replaced the file");
    rows.pop();
    storage::write(&projects, &rows).unwrap();
    let saved = resources.command(&host, &source, &save).await.unwrap();
    assert_eq!(saved["projects"].as_array().unwrap().len(), 1);
    assert_eq!(saved["projects"][0]["projectId"], H);
    assert_eq!(
        resources
            .command(&host, &source, &json!({"operation":"hooks"}))
            .await
            .unwrap(),
        saved
    );
    assert!(path.is_file());
}

#[tokio::test(flavor = "current_thread")]
async fn ready_child_cannot_recover_a_quarantined_session() {
    let temp = tempfile::tempdir().unwrap();
    let (host, source) = twins(&temp.path().canonicalize().unwrap());
    for request in [
        json!({"projectId":A,"executionProjectId":C}),
        json!({"projectId":C}),
        json!({"projectId":A,"threadId":"t"}),
        json!({"projectId":A,"requestId":REQUEST}),
    ] {
        let result =
            session_commands::resolve_project_scope(&host, &source, &request, true, false).await;
        assert_eq!(
            result.err().map(|e| e.to_string()).as_deref(),
            Some("RESOURCE_UNAVAILABLE"),
            "{request}"
        );
    }
    assert!(
        worktree_catalog::bind_thread_target(&host, &source, A, REQUEST, json!({}))
            .await
            .is_err()
    );
    let connect = session_commands::connect(
        &host,
        &source,
        &json!({"projectId":C,"resumeScheduling":true}),
        true,
    )
    .await;
    assert_eq!(connect.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
    assert_eq!(host.slots.borrow()["child"].state, "stopped");
    let healthy = session_commands::resolve_project_scope(
        &host,
        &source,
        &json!({"projectId":H}),
        true,
        false,
    )
    .await
    .unwrap();
    assert_eq!(healthy.canonical_id, "healthy");
}

#[tokio::test(flavor = "current_thread")]
async fn callbacks_leave_quarantined_metadata_untouched() {
    tokio::task::LocalSet::new()
        .run_until(check_callbacks())
        .await;
}

async fn check_callbacks() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let path = root.join("data/library.json");
    let before = std::fs::read(&path).unwrap();
    library_service::core_event(
        &host,
        "child",
        &json!({"method":"turn/completed","params":{"threadId":"t","turnId":"late"}}),
    )
    .unwrap();
    library_service::record_summaries(&host, &source, C, &[json!({"id":"t"})]).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    library_service::record_scheduled_baseline(
        &host,
        "child",
        &[json!({"mode":"scheduled","runs":[{"status":"completed","id":"run","threadId":"t"}]})],
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let visible = library_service::command(&host, &source, json!({"operation":"markAllRead"}))
        .await
        .unwrap();
    assert!(visible["projects"].get(A).is_none());
    assert!(visible["projects"].get(C).is_none());
    assert!(visible["threads"].get(format!("{A}:t")).is_none());
    assert_eq!(visible["projects"][H]["title"], "healthy");
    assert_eq!(visible["projectOrder"], json!([H]));
    assert_eq!(visible["sidebarThreadOrder"], json!([format!("{H}:u")]));
    library_service::command(
        &host,
        &source,
        json!({"operation":"orderProject","projectId":H}),
    )
    .await
    .unwrap();
    let saved: Value = storage::read(&path).unwrap();
    assert_eq!(saved["projectOrder"], json!([A, H]));
    assert_eq!(saved["threads"][format!("{A}:t")]["unread"], true);
    assert_eq!(saved["threads"][format!("{H}:u")]["unread"], false);
    library_service::record_summaries(&host, &source, H, &[json!({"id":"u"})]).unwrap();
    let saved: Value = storage::read(&path).unwrap();
    assert_eq!(saved["projects"][H]["navigationSummaries"][0]["id"], "u");
}

#[tokio::test(flavor = "current_thread")]
async fn workbench_excludes_child_from_aliases_notices_and_leases() {
    let temp = tempfile::tempdir().unwrap();
    let (host, source) = twins(&temp.path().canonicalize().unwrap());
    let connections = &host.schedules.connections;
    let (_, mut events) = host
        .gateway
        .workbench
        .desktop
        .subscribe(&host, &source)
        .unwrap();
    let notice = json!({"method":"areal/owner/invalidated","params":{
        "generation":"current","sequence":2,"changedTasks":[],"changedThreads":[],
        "facts":[{"kind":"turnCompleted","threadId":"t","turnId":"turn","objectivePreview":"done"}]}});
    for id in ["child", A, "gui"] {
        connections.frontend_notice(&host, id, &notice);
        let attach = crate::server::native_desktop::gateway(
            &host,
            "desktop",
            "workspace.resolve",
            json!({"projectId":id}),
        )
        .await;
        assert_eq!(
            attach.unwrap_err().to_string(),
            "RESOURCE_UNAVAILABLE",
            "{id}"
        );
        assert_eq!(
            backend_project_alias(&host, &source, id)
                .unwrap_err()
                .to_string(),
            "RESOURCE_UNAVAILABLE"
        );
    }
    connections.frontend_notice(&host, "healthy", &notice);
    assert_eq!(
        events.try_recv().unwrap()["params"]["notice"]["projectId"],
        H
    );
    assert!(events.try_recv().is_err());
    assert_eq!(backend_project_alias(&host, &source, "healthy").unwrap(), H);
}

#[tokio::test(flavor = "current_thread")]
async fn upgrade_v17_duplicate_rows_cannot_bypass_child_alias_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let path = root.join("data/projects.json");
    let mut rows: Vec<Value> = storage::read(&path).unwrap();
    let child = rows.iter().find(|row| row["id"] == C).unwrap().clone();
    rows.insert(0, child);
    storage::write(&path, &rows).unwrap();
    let isolation = worktree_catalog::Isolation::load(&host, &source).unwrap();
    assert!(isolation.check(C).is_err());
    assert!(isolation.check(H).is_ok());
    rows[0]["logicalProjectId"] = json!(H);
    storage::write(&path, &rows).unwrap();
    assert!(worktree_catalog::Isolation::load(&host, &source).is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn inspections_exclude_child_and_conflicting_alias() {
    let temp = tempfile::tempdir().unwrap();
    let (host, source) = twins(&temp.path().canonicalize().unwrap());
    for operation in ["inspect", "status"] {
        let result = host
            .gateway
            .workbench
            .resources
            .command(&host, &source, &json!({"operation":operation}))
            .await
            .unwrap();
        let rows = if operation == "inspect" {
            &result
        } else {
            &result["projects"]
        };
        assert_eq!(rows.as_array().unwrap().len(), 1, "{result}");
        assert_eq!(rows[0]["projectId"], H);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn plugin_snapshots_and_doctor_only_read_visible_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let (host, source) = twins(&temp.path().canonicalize().unwrap());
    for operation in ["pluginStoreSnapshot", "pluginStoreDoctor"] {
        for id in [C, A, "child", "gui", H] {
            let result = host
                .gateway
                .workbench
                .manage_service
                .read_rpc(
                    &host,
                    &source,
                    json!({"operation":operation,"projectId":id}),
                )
                .await;
            if id == H {
                assert_eq!(result.unwrap()["runtimeObserved"], false);
            } else {
                assert_eq!(
                    result.unwrap_err().to_string(),
                    "RESOURCE_UNAVAILABLE",
                    "{id}"
                );
            }
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn direct_plugins_reject_quarantined_ids_before_store_mutation() {
    use crate::server::plugins;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let config_home = root.join(".areal");
    for registration in host.registrations() {
        let path = host
            .home
            .join("host/launch")
            .join(storage::digest(registration.project_id.as_bytes()))
            .join("inputs.json");
        storage::private_dir(path.parent().unwrap()).unwrap();
        storage::write(
            &path,
            &crate::LaunchInputs {
                cwd: registration.workspace.clone(),
                workspace: registration.workspace,
                config_home: config_home.clone(),
                homedir: Some(root.clone()),
                config_path: None,
                deployment_path: None,
                schedule_preparation: None,
                environment: Default::default(),
                credential_names: vec![],
                options: Default::default(),
            },
        )
        .unwrap();
    }
    let store =
        areal_plugins::Store::open_user(config_home.join("plugins"), Some(root.clone())).unwrap();
    let manage = &host.gateway.workbench.manage_service;
    let read = |params| manage.read_rpc(&host, &source, params);
    let global = json!({"operation":"mcp"});
    let project = json!({"operation":"mcp","projectId":H});
    let save = |id: &str| {
        json!({"operation":"mcpSave","projectId":id,"name":"local",
        "server":{"command":"docs-mcp"},"expectedRevision":0})
    };
    for id in [A, "unknown"] {
        let result = manage.command_rpc(&host, &source, REQUEST, save(id)).await;
        assert_eq!(result.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
    }
    let saved = manage
        .command_rpc(&host, &source, REQUEST, save(H))
        .await
        .unwrap();
    assert_eq!(
        read(project.clone()).await.unwrap()["data"][0]["name"],
        "local"
    );
    let remove = json!({"operation":"mcpRemove","projectId":H,"name":"local","expectedRevision":saved["revision"]});
    manage
        .desktop_command(&host, "local", &source, &remove)
        .await
        .unwrap();
    assert_eq!(read(project).await.unwrap()["data"], json!([]));
    assert_eq!(read(global).await.unwrap(), json!({"revision":0,"data":[]}));
    let plugin = store
        .save_local_mcp(
            "docs",
            &json!({"command":"docs-mcp"}),
            store.list().unwrap().revision,
        )
        .unwrap();
    let configure = |id: &str| json!({"commandId":uuid::Uuid::new_v4(),"params":{"operation":"pluginConfigure","projectId":id,"id":plugin.id,"enabled":false,"expectedRevision":plugin.revision}});
    let list = |id: &str| json!({"params":{"operation":"plugins","projectId":id}});
    assert_eq!(
        plugins::gateway(&host, "plugins.read", &list(""))
            .await
            .unwrap_err()
            .to_string(),
        "INVALID_PARAMS"
    );
    for id in [A, C, "child", "gui"] {
        let managed = host
            .gateway
            .workbench
            .manage_service
            .read_rpc(&host, &source, list(id)["params"].clone())
            .await;
        assert_eq!(
            managed.unwrap_err().to_string(),
            "RESOURCE_UNAVAILABLE",
            "{id}"
        );
        let write = plugins::gateway(&host, "plugins.command", &configure(id)).await;
        assert_eq!(store.list().unwrap().revision, plugin.revision, "{id}");
        assert_eq!(
            write.unwrap_err().to_string(),
            "RESOURCE_UNAVAILABLE",
            "{id}"
        );
        assert_eq!(
            plugins::gateway(&host, "plugins.read", &list(id))
                .await
                .unwrap_err()
                .to_string(),
            "RESOURCE_UNAVAILABLE",
            "{id}"
        );
    }
    for id in [H, "healthy"] {
        assert_eq!(
            plugins::gateway(&host, "plugins.read", &list(id))
                .await
                .unwrap()["revision"],
            plugin.revision
        );
    }
    plugins::gateway(&host, "plugins.command", &configure(H))
        .await
        .unwrap();
    assert_eq!(store.list().unwrap().revision, plugin.revision + 1);
    let managed = host
        .gateway
        .workbench
        .manage_service
        .read_rpc(
            &host,
            &source,
            json!({"operation":"plugin","projectId":H,"id":plugin.id}),
        )
        .await
        .unwrap();
    assert_eq!(managed["enabled"], false);
    for alias in [A, C] {
        let original = areal_plugins::Store::open(
            config_home.join("plugins"),
            root.join(alias),
            Some(root.clone()),
        )
        .unwrap();
        assert!(original.read(&plugin.id).unwrap().enabled);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn provider_receipts_distinguish_invalid_targets_from_unconfirmed_application() {
    tokio::task::LocalSet::new()
        .run_until(check_provider_receipts())
        .await;
}

async fn check_provider_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let principal = "web:fixture";
    let list = json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
    let initial = backend_read(&host, principal, &list).await.unwrap();
    let config = root.join(".areal/config.toml");
    let command = uuid::Uuid::new_v4().to_string();
    let save = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,
        "operation":"save","expectedRevision":initial["revision"],
        "provider":{"name":"Saved","baseUrl":"https://example.invalid/v1","protocol":"responses",
        "models":[{"id":"fixture","enabled":true}],"enabled":true}}});
    // 仅让健康项目接收应用意图时失败。配置提交与工作台命令账本仍可用。
    let scope = format!("model-configuration-{}", storage::digest(b"healthy"));
    let path = host
        .home
        .join("host/journals/records")
        .join(format!("{}.json", storage::digest(scope.as_bytes())));
    crate::records::fixture::seed(&path, b"{", 0);
    let result = backend_command(&host, principal, &save).await.unwrap();
    let bytes = std::fs::read(&config).unwrap();
    let desired = backend_read(&host, principal, &list).await.unwrap();
    assert_eq!(desired["data"][0]["name"], "Saved");
    assert_eq!(result["submissionUnknown"], false, "{result}");
    let receipt = &result["receipt"];
    assert_eq!(receipt["revision"], desired["revision"]);
    assert_eq!(receipt["data"], desired["data"]);
    assert_eq!(receipt["application"]["kind"], "unknown");
    assert_eq!(receipt["pendingApply"], true);
    assert_eq!(
        backend_receipt(&host, principal, &command)
            .await
            .unwrap()
            .unwrap()["receipt"],
        *receipt
    );
    let apply = json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),
        "params":{"sourceId":source,"operation":"apply","expectedRevision":desired["revision"]}});
    let pending = backend_command(&host, principal, &apply).await.unwrap();
    assert_eq!(pending["submissionUnknown"], true, "{pending}");
    crate::records::fixture::remove(&path);
    for (request, original) in [(&save, &result), (&apply, &pending)] {
        assert_eq!(
            &backend_command(&host, principal, request).await.unwrap(),
            original
        );
        assert!(!path.exists(), "重放原回执不得补发应用意图");
    }
    assert_eq!(std::fs::read(config).unwrap(), bytes);
}

#[tokio::test(flavor = "current_thread")]
async fn provider_invalid_directory_is_rejected_before_write_and_stays_rejected() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    let command = uuid::Uuid::new_v4().to_string();
    let options = host.gateway.workbench.utility_options(&source).unwrap();
    let catalog =
        crate::server::workbench_utility::models_catalog(&host, &source, &options).unwrap();
    let save = json!({"method":"providers.command","commandId":command,"params":{"sourceId":source,
        "operation":"save","expectedRevision":catalog["revision"],
        "provider":{"name":"Blocked","baseUrl":"https://example.invalid/v1","protocol":"responses",
        "models":[{"id":"fixture","enabled":true}],"enabled":true}}});
    let path = root.join("data/projects.json");
    let original = std::fs::read(&path).unwrap();
    std::fs::write(&path, b"[").unwrap();
    for _ in 0..2 {
        let result = backend_command(&host, "web:fixture", &save).await;
        assert_eq!(result.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
        assert!(!root.join(".areal/config.toml").exists());
        std::fs::write(&path, &original).unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn provider_partial_apply_keeps_original_pending_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let (host, source) = twins(&root);
    // 解除 A 的双登记，让 gui 先接收意图，再由 H 的已有命令触发冲突。
    host.slots.borrow_mut().remove(A);
    let options = host.gateway.workbench.utility_options(&source).unwrap();
    let catalog =
        crate::server::workbench_utility::models_catalog(&host, &source, &options).unwrap();
    let command = uuid::Uuid::new_v4().to_string();
    host.schedules
        .connections
        .request_model_application(&host, "healthy", &source, &command, "other-revision")
        .await
        .unwrap();
    let apply = json!({"method":"providers.command","commandId":command,
        "params":{"sourceId":source,"operation":"apply","expectedRevision":catalog["revision"]}});
    let result = backend_command(&host, "web:fixture", &apply).await;
    let scope = format!("model-configuration-{}", storage::digest(b"gui"));
    let (_, intents) = host.journal.native_snapshot(&scope).await.unwrap();
    assert_eq!(
        intents["outcomes"][&command]["params"]["targetRevision"],
        catalog["revision"]
    );
    let receipt = result.unwrap();
    assert_eq!(receipt["submissionUnknown"], true);
    assert_eq!(
        backend_command(&host, "web:fixture", &apply).await.unwrap(),
        receipt
    );
}
