use super::*;
use crate::{ProjectRegistration, ProjectSource, RunOptions, StopStrategy, server};

async fn request(socket: &mut ClientSocket, method: &str, params: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let mut frame = json!({"version":1,"id":id,"method":method,"params":params});
    if matches!(method, "library.command" | "worktree.command") {
        frame["commandId"] = json!(uuid::Uuid::new_v4());
    }
    exchange(socket, frame).await
}

async fn exchange(socket: &mut ClientSocket, frame: Value) -> Value {
    let id = frame["id"].clone();
    write(socket, frame).await;
    loop {
        let response = read(socket).await;
        if response["id"] == id {
            return response;
        }
        assert!(response["method"].is_string(), "{response}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn shell_isolates_persisted_alias_twins_across_restart() {
    tokio::task::LocalSet::new()
        .run_until(check_restart())
        .await;
}

async fn check_restart() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let home = base.join("home");
    let core = base.join("core");
    let profile = base.join("profile");
    let workspace = base.join("workspace");
    let healthy = base.join("healthy");
    let child = "c".repeat(24);
    let checkout = base.join("checkout");
    let creation = uuid::Uuid::new_v4().to_string();
    for p in [
        &home.join("host/projects"),
        &home.join("workbench"),
        &profile,
        &core,
        &workspace,
        &healthy,
        &checkout,
        &core.join("worktree-requests"),
    ] {
        storage::private_dir(p).unwrap();
    }
    std::fs::write(base.join("areal"), []).unwrap();
    let source = crate::migration::Migration::new(&home)
        .unwrap()
        .register_source(
            serde_json::from_value(json!({
                "requestId":uuid::Uuid::new_v4(),"expectedGeneration":"old",
                "source":{"profile":profile,"coreHome":core,"legacyServiceHome":base.join("old")}
            }))
            .unwrap(),
        )
        .unwrap()["sourceId"]
        .as_str()
        .unwrap()
        .to_owned();
    storage::write(
        &home.join("workbench/backend-launch.json"),
        &json!({"profile":profile,"options":{
            "home":core,"guiProfile":profile,"hostHome":home,"binary":base.join("areal")
        }}),
    )
    .unwrap();
    let alias = storage::digest(workspace.as_os_str().as_encoded_bytes())[..24].to_owned();
    let good = "b".repeat(24);
    let gui = |id: &str, path: &Path| ProjectRegistration {
        project_id: uuid::Uuid::new_v4().to_string(),
        workspace: path.into(),
        data_dir: core.join(id).join("state"),
        source: ProjectSource::Gui {
            profile: profile.clone(),
            legacy_project_id: id.into(),
        },
        default_binding: true,
    };
    let registrations = [
        gui(&alias, &workspace),
        ProjectRegistration {
            project_id: alias.clone(),
            workspace: workspace.clone(),
            data_dir: base.join("cli"),
            source: ProjectSource::Cli,
            default_binding: false,
        },
        gui(&good, &healthy),
        gui(&child, &checkout),
    ];
    // 模拟旧版登记落盘。两份 Store 各有一条真实历史，升级与拒写均不得触碰。
    let mut preserved = Vec::new();
    for r in &registrations {
        let path = home
            .join("host/projects")
            .join(format!("{}.json", storage::digest(r.project_id.as_bytes())));
        storage::write(&path, r).unwrap();
        preserved.push(path);
        storage::private_dir(&r.data_dir).unwrap();
        let engine = areal_engine::Engine::open(
            &r.data_dir,
            std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
            areal_engine::Limits::default(),
        )
        .unwrap();
        let thread = engine
            .create(r.workspace.to_string_lossy().into_owned())
            .await
            .unwrap();
        engine.shutdown().await;
        preserved.push(r.data_dir.join(format!("{}.json", thread.id)));
    }
    storage::write(
        &core.join("projects.json"),
        &json!([{"id":alias,"root":workspace},{"id":good,"root":healthy},
            {"id":child,"root":checkout,"logicalProjectId":alias,"worktreeRequestId":creation}]),
    )
    .unwrap();
    preserved.push(core.join("projects.json"));
    let ready = core
        .join("worktree-requests")
        .join(format!("{creation}.json"));
    storage::write(
        &ready,
        &json!({"requestId":creation,"projectId":alias,"executionProjectId":child,
        "state":"ready","threadId":"thread","record":{"directory":checkout,"branch":"child"}}),
    )
    .unwrap();
    preserved.push(ready);
    let library = core.join("library.json");
    storage::write(
        &library,
        &json!({"projects":{&alias:{"title":"original"},&good:{"title":"healthy"}}}),
    )
    .unwrap();
    let bytes = || {
        preserved
            .iter()
            .map(|p| std::fs::read(p).unwrap_or_else(|e| panic!("{p:?}: {e}")))
            .collect::<Vec<_>>()
    };
    let original = bytes();
    let mut last_generation = String::new();
    for round in 0..2 {
        let task = tokio::task::spawn_local(server::tests::SETUP_VAULT.scope(
            home.clone(),
            server::run_local(RunOptions {
                home: home.clone(),
                bin_dir: base.clone(),
            }),
        ));
        let client = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                assert!(!task.is_finished());
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_ne!(last_generation, client.identity().generation);
        last_generation = client.identity().generation.clone();
        let current = client.list().await.unwrap();
        assert_eq!(current.len(), 4);
        assert!(registrations.iter().all(|r| current.contains(r)));
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = browser_socket(&ticket).await;
        // 冷启动的插件入口可能先于工作台订阅到达。网页传登记 ID，桌面也可传来源别名。
        for id in [&alias, &registrations[3].project_id, &child] {
            let read = request(
                &mut socket,
                "plugins.read",
                json!({"operation":"plugins","projectId":id}),
            )
            .await;
            assert_eq!(read["error"]["code"], "RESOURCE_UNAVAILABLE", "{read}");
        }
        // WS 只请求激活登记项目。无已存启动输入时，GUI 需要通过同源别名准备目录。
        let activation = exchange(
            &mut socket,
            json!({"version":1,"id":"activate-child","method":"project.activate",
            "context":{"projectId":registrations[3].project_id},"params":{}}),
        )
        .await;
        assert_eq!(activation["result"]["state"], "blocked", "{activation}");
        assert!(!core.join(&child).join("scratch").exists());
        let response = request(&mut socket, "shell.subscribe", json!({})).await;
        let snapshot = &response["result"]["snapshot"];
        assert!(snapshot.is_object(), "{response}");
        let nav = &snapshot["navigation"][0];
        assert_eq!(nav["state"], "available", "{nav}");
        assert_eq!(nav["bindings"].as_array().unwrap().len(), 1);
        assert_eq!(nav["bindings"][0]["projectId"], registrations[2].project_id);
        assert_eq!(
            nav["projects"][&good]["title"],
            if round == 0 { "healthy" } else { "updated" }
        );
        assert!(nav["projects"].get(&alias).is_none());
        assert!(crate::fault_events::snapshot().iter().any(|e| e.code
            == "navigationAliasConflict"
            && e.quarantined
            && e.resource_id
                == crate::fault_events::safe_resource_id(&format!("{source}:{alias}"))));
        let rename = |id: &str| json!({"sourceId":source,"operation":"renameProject","projectId":id,"title":"updated"});
        let before = std::fs::read(&library).unwrap();
        let add = request(
            &mut socket,
            "worktree.project.add",
            json!({"root":workspace}),
        )
        .await;
        assert_eq!(add["error"]["code"], "aliasConflict", "{add}");
        let refused = request(&mut socket, "library.command", rename(&alias)).await;
        assert_eq!(
            refused["error"]["code"], "RESOURCE_UNAVAILABLE",
            "{refused}"
        );
        assert_eq!(refused["error"]["submissionUnknown"], false);
        assert_eq!(std::fs::read(&library).unwrap(), before);
        let list = request(
            &mut socket,
            "worktree.read",
            json!({"sourceId":source,"operation":"worktreeList"}),
        )
        .await;
        let snapshot = request(
            &mut socket, "worktree.read",
            json!({"sourceId":source,"operation":"worktreeRead","projectId":alias,"snapshotOnly":true,"requestId":creation}),
        ).await;
        let save = |id: &str| {
            json!({"sourceId":source,"operation":"worktreeEnvironmentSave",
            "projectId":id,"expectedRevision":round,"environment":{"id":"dev","name":"dev","setup":{"default":""},"cleanup":{"default":""},"actions":[]}})
        };
        let child_rename = request(&mut socket, "library.command", rename(&child)).await;
        let denied = request(&mut socket, "worktree.command", save(&alias)).await;
        let denied_child = request(&mut socket, "worktree.command", save(&child)).await;
        assert_eq!(
            list["result"]["projects"].as_array().unwrap().len(),
            1,
            "{list}"
        );
        assert_eq!(list["result"]["projects"][0]["id"], good);
        assert_eq!(list["result"]["worktrees"], json!([]));
        assert_eq!(snapshot["error"]["code"], "RESOURCE_UNAVAILABLE");
        let delete = request(
            &mut socket,
            "worktree.command",
            json!({"sourceId":source,"operation":"worktreeEnvironmentDelete","projectId":alias,
                "expectedRevision":0,"environmentId":"dev"}),
        )
        .await;
        for refusal in [child_rename, denied, denied_child, delete] {
            assert_eq!(
                refusal["error"]["code"], "RESOURCE_UNAVAILABLE",
                "{refusal}"
            );
            assert_eq!(refusal["error"]["submissionUnknown"], false);
        }
        assert_eq!(std::fs::read(&library).unwrap(), before);
        let accepted = request(&mut socket, "worktree.command", save(&good)).await;
        assert_eq!(accepted["result"]["submissionUnknown"], false, "{accepted}");
        assert_eq!(
            accepted["result"]["receipt"]["environmentRevision"],
            round + 1
        );
        let result = request(&mut socket, "library.command", rename(&good)).await;
        assert_eq!(result["result"]["submissionUnknown"], false, "{result}");
        assert!(
            result["result"]["receipt"]["projects"]
                .get(&alias)
                .is_none()
        );
        let saved: Value = storage::read(&library).unwrap();
        assert_eq!(saved["projects"][&good]["title"], "updated");
        assert_eq!(saved["projects"][&alias]["title"], "original");
        drop(socket);
        let stop = client
            .stop(
                &uuid::Uuid::new_v4().to_string(),
                &last_generation,
                StopStrategy::IfIdle,
            )
            .await
            .unwrap();
        assert_eq!(stop["state"], "completed", "{stop}");
        task.await.unwrap().unwrap();
        assert_eq!(bytes(), original);
        assert!(!home.join("workspaces").exists());
    }
}
