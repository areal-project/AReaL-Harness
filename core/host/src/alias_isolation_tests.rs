use super::*;
use crate::{ProjectRegistration, ProjectSource, RunOptions, StopStrategy, server};

async fn request(socket: &mut ClientSocket, method: &str, params: Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let mut frame = json!({"version":1,"id":id,"method":method,"params":params});
    if matches!(
        method,
        "library.command" | "worktree.command" | "plugins.command"
    ) {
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

fn prepare(base: &Path) {
    for dir in [
        "home/host/projects",
        "home/workbench",
        "profile",
        "core/worktree-requests",
        "workspace",
        "healthy",
        "checkout",
    ] {
        storage::private_dir(&base.join(dir)).unwrap();
    }
    std::fs::write(base.join("areal"), []).unwrap();
}

async fn seed_twins(base: &Path, creation: &str) -> ([ProjectRegistration; 4], Vec<PathBuf>) {
    let home = base.join("home");
    let core = base.join("core");
    let profile = base.join("profile");
    let workspace = base.join("workspace");
    let healthy = base.join("healthy");
    let child = "c".repeat(24);
    let checkout = base.join("checkout");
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

    (registrations, preserved)
}

async fn check_restart() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let home = base.join("home");
    let core = base.join("core");
    let profile = base.join("profile");
    let workspace = base.join("workspace");
    let child = "c".repeat(24);
    prepare(&base);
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
    let creation = uuid::Uuid::new_v4().to_string();
    let (registrations, preserved) = seed_twins(&base, &creation).await;
    let alias = registrations[1].project_id.clone();
    let good = "b".repeat(24);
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
        let (task, client) = start_host(&base, &home).await;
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
        stop_host(task, client).await;
        assert_eq!(bytes(), original);
        assert!(!home.join("workspaces").exists());
    }
}

type HostTask = tokio::task::JoinHandle<anyhow::Result<server::HostExit>>;

async fn stop_host(task: HostTask, client: Client) {
    let stop = client
        .stop(
            &uuid::Uuid::new_v4().to_string(),
            &client.identity().generation,
            StopStrategy::IfIdle,
        )
        .await
        .unwrap();
    assert_eq!(stop["state"], "completed", "{stop}");
    task.await.unwrap().unwrap();
}

async fn start_host(base: &Path, home: &Path) -> (HostTask, Client) {
    let home = home.to_owned();

    let task = tokio::task::spawn_local(server::tests::SETUP_VAULT.scope(
        home.clone(),
        server::run_local(RunOptions {
            home: home.clone(),
            bin_dir: base.to_owned(),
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

    (task, client)
}

#[tokio::test(flavor = "current_thread")]
async fn plugin_routes_before_backend_launch_survive_restart() {
    tokio::task::LocalSet::new()
        .run_until(check_plugin_routes())
        .await;
}

fn seed_plugin(home: &Path, project: &ProjectRegistration, config_home: PathBuf) -> PathBuf {
    let path = home
        .join("host/launch")
        .join(storage::digest(project.project_id.as_bytes()))
        .join("inputs.json");
    storage::private_dir(path.parent().unwrap()).unwrap();
    storage::write(
        &path,
        &crate::LaunchInputs {
            cwd: project.workspace.clone(),
            workspace: project.workspace.clone(),
            config_home: config_home.clone(),
            homedir: Some(home.to_owned()),
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: Default::default(),
            credential_names: vec![],
            options: Default::default(),
        },
    )
    .unwrap();
    let root = config_home.join("plugins");
    let store = areal_plugins::Store::open_user(root.clone(), Some(home.to_owned())).unwrap();
    let plugin = store
        .save_local_mcp("docs", &json!({"command":"docs-mcp"}), 0)
        .unwrap();
    assert_eq!(plugin.revision, 1);
    root.join("state.json")
}

async fn check_plugin_routes() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let home = base.join("home");
    let profile = base.join("profile");
    let core = base.join("core");
    prepare(&base);
    // 在空白来源上完成提交，再模拟旧版双登记。不启动 GUI 或工作台。
    let source = json!({"profile":profile,"coreHome":core,"legacyServiceHome":base.join("old")});
    let mut migration = crate::migration::Migration::new(&home).unwrap();
    migration.vault = crate::vault::Vault::isolated_files(&home);
    migration
        .attach(
            serde_json::from_value(source.clone()).unwrap(),
            "fixture",
            None,
        )
        .unwrap();
    let committed = migration
        .import(
            serde_json::from_value(json!({
                "requestId":uuid::Uuid::new_v4(),"expectedGeneration":"old","source":source
            }))
            .unwrap(),
            "fixture",
            &[],
            &crate::journal::Journal::new(&home).unwrap(),
        )
        .unwrap();
    assert_eq!(committed["phase"], "committed", "{committed}");
    drop(migration);
    let (projects, preserved) = seed_twins(&base, &uuid::Uuid::new_v4().to_string()).await;
    let [gui, cli, healthy, child] = &projects;
    let launch = home.join("workbench/backend-launch.json");
    let states: Vec<_> = ["gui", "cli", "healthy", "child"]
        .into_iter()
        .zip(&projects)
        .map(|(name, project)| seed_plugin(&home, project, base.join(name).join("config")))
        .collect();
    let hashes = |paths: &[PathBuf]| {
        paths
            .iter()
            .map(|path| storage::digest(&std::fs::read(path).unwrap()))
            .collect::<Vec<_>>()
    };
    let original = hashes(&preserved);
    let baseline = hashes(&states);
    let plugin_id = format!("docs@{}", areal_plugins::LOCAL_MCP_MARKETPLACE);
    let read = |id: &str| json!({"operation":"plugin","id":plugin_id,"projectId":id});
    let configure = |id: &str, revision: u64, enabled: bool| json!({"operation":"pluginConfigure","id":plugin_id,"projectId":id,"expectedRevision":revision,"enabled":enabled});
    let mut generation = String::new();
    for round in 0..3 {
        if round == 2 {
            storage::write(
                &launch,
                &json!({"profile":profile,"options":{
                    "home":core,"guiProfile":profile,"hostHome":home,"binary":base.join("areal")
                }}),
            )
            .unwrap();
        }
        let (task, client) = start_host(&base, &home).await;
        assert_ne!(generation, client.identity().generation);
        generation = client.identity().generation.clone();
        assert_eq!(client.list().await.unwrap().len(), 4);
        let mut socket = browser_socket(&client.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
        assert_eq!(launch.exists(), round == 2);
        let before = hashes(&states);
        eprintln!(
            "plugin RPC round={round} committed=true launch={} stores={:?} configs={before:?}",
            launch.exists(),
            [&original[1], &original[3]]
        );
        for (label, id) in [
            ("A", cli.project_id.as_str()),
            ("G", &gui.project_id),
            ("child", &child.project_id),
            ("C", &"c".repeat(24)),
        ] {
            let detail = request(&mut socket, "plugins.read", read(id)).await;
            let write = request(&mut socket, "plugins.command", configure(id, 1, false)).await;
            let after = hashes(&states);
            eprintln!(
                "plugin RPC target={label} readRevision={} readError={} expectedRevision=1 writeError={} admission={} unknown={} receiptRevision={} enabled={} configs={after:?}",
                detail["result"]["revision"],
                detail["error"]["code"],
                write["error"]["code"],
                write["result"]["admissionState"],
                write["result"]["submissionUnknown"],
                write["result"]["receipt"]["revision"],
                write["result"]["receipt"]["enabled"]
            );
            if detail["error"]["code"] != "RESOURCE_UNAVAILABLE"
                || write["error"]["code"] != "RESOURCE_UNAVAILABLE"
            {
                drop(socket);
                stop_host(task, client).await;
                panic!("unexpected plugin access for {label}");
            }
            assert_eq!(write["error"]["submissionUnknown"], false);
            assert_eq!(after, before);
        }
        let id = healthy.project_id.as_str();
        let detail = request(&mut socket, "plugins.read", read(id)).await;
        let revision = round + 1;
        assert_eq!(detail["result"]["revision"], revision);
        let enabled = round % 2 == 1;
        assert_eq!(detail["result"]["enabled"], !enabled);
        let saved = request(
            &mut socket,
            "plugins.command",
            configure(id, revision, enabled),
        )
        .await;
        let reread = request(&mut socket, "plugins.read", read(id)).await;
        eprintln!(
            "plugin RPC H revision={revision} admission={} unknown={} saved={} reread={} enabled={} configs={:?}",
            saved["result"]["admissionState"],
            saved["result"]["submissionUnknown"],
            saved["result"]["receipt"]["revision"],
            reread["result"]["revision"],
            reread["result"]["enabled"],
            hashes(&states)
        );
        assert_eq!(saved["result"]["submissionUnknown"], false);
        assert_eq!(saved["result"]["receipt"]["revision"], revision + 1);
        assert_eq!(reread["result"]["revision"], revision + 1);
        assert_eq!(reread["result"]["enabled"], enabled);
        assert_eq!(launch.exists(), round == 2);
        drop(socket);
        stop_host(task, client).await;
        assert_eq!(hashes(&preserved), original);
        eprintln!("plugin RPC round={round} stopped=true historyUnchanged=true");
        let after = hashes(&states);
        for index in [0, 1, 3] {
            assert_eq!(baseline[index], after[index]);
        }
        assert_ne!(before[2], after[2]);
    }

    // 没有启动记录时不应猜测两个已发布来源中的任意一个。
    std::fs::remove_file(&launch).unwrap();
    for dir in ["another-profile", "another-core"] {
        storage::private_dir(&base.join(dir)).unwrap();
    }
    crate::migration::Migration::new(&home).unwrap().register_source(serde_json::from_value(json!({
        "requestId":uuid::Uuid::new_v4(),"expectedGeneration":"old","source":{
            "profile":base.join("another-profile"),"coreHome":base.join("another-core"),"legacyServiceHome":base.join("another-old")}
    })).unwrap()).unwrap();
    let (task, client) = start_host(&base, &home).await;
    let mut socket = browser_socket(&client.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
    let before = hashes(&states);
    let id = healthy.project_id.as_str();
    let detail = request(&mut socket, "plugins.read", read(id)).await;
    let saved = request(&mut socket, "plugins.command", configure(id, 4, true)).await;
    eprintln!(
        "plugin RPC multiple sources readError={} writeError={}",
        detail["error"]["code"], saved["error"]["code"]
    );
    assert_eq!(detail["error"]["code"], "GUI_SOURCE_PENDING");
    assert_eq!(saved["error"]["code"], "GUI_SOURCE_PENDING");
    drop(socket);
    stop_host(task, client).await;
    assert_eq!(hashes(&states), before);

    // 纯 CLI 对照使用相同的登记 ID 和独立的插件配置。

    let standalone = base.join("standalone");
    let path = standalone.join("host/projects").join(format!(
        "{}.json",
        storage::digest(cli.project_id.as_bytes())
    ));
    storage::private_dir(path.parent().unwrap()).unwrap();
    storage::write(&path, cli).unwrap();
    seed_plugin(&standalone, cli, standalone.join("config"));
    let (task, client) = start_host(&base, &standalone).await;
    assert_eq!(client.list().await.unwrap(), vec![cli.clone()]);
    let mut socket = browser_socket(&client.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
    let id = cli.project_id.as_str();
    let detail = request(&mut socket, "plugins.read", read(id)).await;
    assert_eq!(detail["result"]["revision"], 1);
    let saved = request(&mut socket, "plugins.command", configure(id, 1, false)).await;
    assert_eq!(saved["result"]["receipt"]["revision"], 2);
    let reread = request(&mut socket, "plugins.read", read(id)).await;
    assert_eq!(reread["result"]["enabled"], false);
    assert_eq!(reread["result"]["revision"], 2);
    drop(socket);
    stop_host(task, client).await;
    assert_eq!(hashes(&preserved), original);
    assert_eq!(hashes(&states)[1], baseline[1]);
    eprintln!("plugin RPC CLI-only revision=1 saved=2 reread=2 enabled=false stopped=true");
}
