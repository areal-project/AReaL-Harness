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
        "profile/areal-core/worktree-requests",
        "workspace",
        "healthy",
        "checkout",
    ] {
        storage::private_dir(&base.join(dir)).unwrap();
    }
    std::fs::write(base.join("areal"), []).unwrap();
}

async fn seed_twins(
    base: &Path,
    creation: &str,
    source_id: &str,
) -> ([ProjectRegistration; 4], Vec<PathBuf>) {
    let home = base.join("home");
    let core = base.join("profile/areal-core");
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
        "state":"ready","threadId":"thread","record":{"directory":checkout,"branch":"child","base":"main","target":checkout}}),
    )
    .unwrap();
    preserved.push(ready);

    // This fixture represents a workbench already published by the old release. The
    // Host DB migration takes the published identities as inputs and never moves stores.
    let native = home.join("workbench/native");
    storage::private_dir(&native.join("worktree-requests")).unwrap();
    let [gui, _, healthy, tree] = &registrations;
    storage::write(&native.join("projects.json"), &json!([
        {"id":gui.project_id,"root":workspace},
        {"id":healthy.project_id,"root":healthy.workspace},
        {"id":tree.project_id,"root":checkout,"logicalProjectId":gui.project_id,"worktreeRequestId":creation}
    ])).unwrap();
    storage::write(
        &native.join("library.json"),
        &json!({"projects":{
            &gui.project_id:{"title":"original"}, &healthy.project_id:{"title":"healthy"}
        }}),
    )
    .unwrap();
    storage::write(&native.join("worktree-requests").join(format!("{creation}.json")),
        &json!({"requestId":creation,"projectId":gui.project_id,"executionProjectId":tree.project_id,
        "state":"ready","threadId":"thread","record":{"directory":checkout,"branch":"child","base":"main","target":checkout}})).unwrap();
    let mut routes = Vec::new();
    for (old, history) in registrations.iter().zip(&preserved) {
        let mut new = old.clone();
        if matches!(old.source, ProjectSource::Gui { .. }) {
            let digest = storage::digest(old.project_id.as_bytes());
            new.data_dir = home.join("projects").join(&digest).join("state");
            storage::private_dir(&new.data_dir).unwrap();
            std::fs::copy(history, new.data_dir.join(history.file_name().unwrap())).unwrap();
            storage::write(&home.join(format!("host/projects/{digest}.json")), &new).unwrap();
        }
        routes.push(json!({"old":old, "new":new,
            "old_binding":crate::workbench_cutover::binding(old).unwrap(),
            "new_binding":crate::workbench_cutover::binding(&new).unwrap()}));
    }
    let job = uuid::Uuid::new_v4();
    let owner = uuid::Uuid::new_v4();
    storage::write(
        &home.join("host/cutover-v2.json"),
        &json!({"version":2,"phase":"committed",
        "host_owner_id":owner,"job":job,"projects":routes.len(),"deletionEligible":true,
        "source":{"id":source_id,"profile":profile}}),
    )
    .unwrap();
    storage::write(
        &home.join("host/workbench-identities-v2.json"),
        &json!({"version":2,"host_owner_id":owner,"job":job,"routes":routes}),
    )
    .unwrap();
    (registrations, preserved)
}

async fn check_restart() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let home = base.join("home");
    let core = base.join("profile/areal-core");
    let profile = base.join("profile");
    let child = "c".repeat(24);
    prepare(&base);
    let old_owner = crate::workbench_owner::WorkbenchOwner::new(&home)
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
    let creation = uuid::Uuid::new_v4().to_string();
    let (registrations, preserved) = seed_twins(&base, &creation, &old_owner).await;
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
    let native = home.join("workbench/native");
    let library = native.join("library.json");
    let [gui, cli, healthy, tree] = &registrations;
    let good = &healthy.project_id;
    assert_eq!(cli.project_id, alias);
    let histories: Vec<_> = preserved[..4]
        .iter()
        .map(|path| {
            (
                path.file_name().unwrap().to_owned(),
                std::fs::read(path).unwrap(),
            )
        })
        .collect();
    for round in 0..3 {
        let (task, client) = start_host(&base, &home).await;
        assert_ne!(last_generation, client.identity().generation);
        last_generation = client.identity().generation.clone();
        let current = client.list().await.unwrap();
        assert_eq!(current.len(), 4);
        let marker: Value = storage::read(&home.join("host/cutover-v2.json")).unwrap();
        assert_eq!(marker["deletionEligible"], true, "{marker}");
        let source = marker["host_owner_id"].as_str().unwrap();
        assert_ne!(source, old_owner);
        for (index, old) in registrations.iter().enumerate() {
            let new = current
                .iter()
                .find(|r| r.project_id == old.project_id)
                .unwrap();
            assert_eq!(new.workspace, old.workspace);
            assert_eq!(new.data_dir == old.data_dir, index == 1);
            let (name, bytes) = &histories[index];
            assert_eq!(std::fs::read(new.data_dir.join(name)).unwrap(), *bytes);
        }
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = browser_socket(&ticket).await;
        let denied = request(
            &mut socket,
            "plugins.read",
            json!({"operation":"plugins","projectId":child}),
        )
        .await;
        assert!(denied["error"].is_object(), "{denied}");
        assert!(!core.join(&child).join("scratch").exists());
        let response = request(&mut socket, "shell.subscribe", json!({})).await;
        let snapshot = &response["result"]["snapshot"];
        assert!(snapshot.is_object(), "{response}");
        let nav = &snapshot["navigation"][0];
        assert_eq!(nav["state"], "available", "{nav}");
        let bindings = nav["bindings"].as_array().unwrap();
        assert_eq!(bindings.len(), 4, "{nav}");
        for project in &registrations {
            assert!(
                bindings
                    .iter()
                    .any(|row| row["projectId"] == project.project_id
                        && row["alias"] == project.project_id),
                "{nav}"
            );
        }
        assert_eq!(
            nav["projects"][&gui.project_id]["title"], "original",
            "{nav}"
        );
        assert_eq!(
            nav["projects"][good]["title"],
            if round == 0 { "healthy" } else { "updated" }
        );
        assert!(nav["projects"].get(&cli.project_id).is_none());
        let ready: Value = storage::read(
            &native
                .join("worktree-requests")
                .join(format!("{creation}.json")),
        )
        .unwrap();
        assert_eq!(ready["projectId"], gui.project_id);
        assert_eq!(ready["executionProjectId"], tree.project_id);
        let rename = |id: &str| json!({"sourceId":source,"operation":"renameProject","projectId":id,"title":"updated"});
        let before = std::fs::read(&library).unwrap();
        let refused = request(&mut socket, "library.command", rename(&child)).await;
        assert!(refused["error"].is_object(), "{refused}");
        assert_eq!(refused["error"]["submissionUnknown"], false);
        assert_eq!(std::fs::read(&library).unwrap(), before);
        let save = |id: &str| {
            json!({"sourceId":source,"operation":"worktreeEnvironmentSave",
            "projectId":id,"expectedRevision":round,"environment":{"id":"dev","name":"dev","setup":{"default":""},"cleanup":{"default":""},"actions":[]}})
        };
        let accepted = request(&mut socket, "worktree.command", save(good)).await;
        assert_eq!(accepted["result"]["submissionUnknown"], false, "{accepted}");
        assert_eq!(
            accepted["result"]["receipt"]["environmentRevision"],
            round + 1
        );
        let result = request(&mut socket, "library.command", rename(good)).await;
        assert_eq!(result["result"]["submissionUnknown"], false, "{result}");
        assert!(
            result["result"]["receipt"]["projects"]
                .get(&alias)
                .is_none()
        );
        let saved: Value = storage::read(&library).unwrap();
        assert_eq!(saved["projects"][good]["title"], "updated");
        assert_eq!(saved["projects"][&gui.project_id]["title"], "original");
        drop(socket);
        stop_host(task, client).await;
        if round == 0 {
            assert_eq!(bytes(), original);
            assert_eq!(profile.parent(), Some(base.as_path()));
            assert_eq!(profile.canonicalize().unwrap(), profile);
            assert_eq!(marker["source"]["profile"], json!(profile));
            assert!(
                std::process::Command::new("rm")
                    .arg("-rf")
                    .arg("--")
                    .arg(&profile)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        assert!(!profile.exists());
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
    let core = base.join("profile/areal-core");
    prepare(&base);
    // 在空白来源上完成提交，再模拟旧版双登记。不启动 GUI 或工作台。
    let source = json!({"profile":profile,"coreHome":core,"legacyServiceHome":base.join("old")});
    let mut registry = crate::workbench_owner::WorkbenchOwner::new(&home).unwrap();
    registry.vault = crate::vault::Vault::isolated_files(&home);
    let source_id = registry.register_fixture(&serde_json::from_value(source).unwrap());
    drop(registry);
    let (projects, preserved) =
        seed_twins(&base, &uuid::Uuid::new_v4().to_string(), &source_id).await;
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
        // 同名 CLI、GUI 和工作树分别路由到各自的配置，不接受旧的子目录别名。
        for (index, project) in [(0, gui), (1, cli), (3, child)] {
            let detail = request(&mut socket, "plugins.read", read(&project.project_id)).await;
            let revision = round + 1;
            assert_eq!(detail["result"]["revision"], revision, "{detail}");
            let prior = hashes(&states);
            let write = request(
                &mut socket,
                "plugins.command",
                configure(&project.project_id, revision, round % 2 == 1),
            )
            .await;
            assert_eq!(
                write["result"]["receipt"]["revision"],
                revision + 1,
                "{write}"
            );
            let after = hashes(&states);
            for i in 0..4 {
                assert_eq!(prior[i] != after[i], i == index);
            }
        }
        let prior = hashes(&states);
        let write = request(
            &mut socket,
            "plugins.command",
            configure(&"c".repeat(24), 1, false),
        )
        .await;
        assert!(write["error"].is_object(), "{write}");
        assert_eq!(write["error"]["submissionUnknown"], false);
        assert_eq!(hashes(&states), prior);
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
            assert_ne!(before[index], after[index]);
        }
        assert_ne!(before[2], after[2]);
    }

    // 切换后的第二份来源不能覆盖已选所有者。
    let baseline = hashes(&states);
    let owner = crate::workbench_cutover::owner(&home).unwrap().unwrap();
    let extra = base.join("another-core");
    storage::private_dir(&extra).unwrap();
    storage::write(&extra.join("projects.json"), &json!([])).unwrap();
    let (task, client) = start_host(&base, &home).await;
    assert_eq!(
        crate::workbench_cutover::owner(&home).unwrap().unwrap(),
        owner
    );
    stop_host(task, client).await;
    assert_eq!(hashes(&states), baseline);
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
