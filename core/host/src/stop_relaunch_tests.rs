use super::*;
use crate::server::{HostExit, RunOptions, run_local, tests::SETUP_VAULT};
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf};

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

// 已迁移的项目仍关联同一份 V1 停机回执。它和本次正常停机有各自的请求号、代际和服务路径。
fn migrated_projects(home: &Path) -> Result<Value> {
    let profile = home.join("profile");
    let root = profile.join("areal-core");
    let host_id = id();
    storage::private_dir(&home.join("host/projects"))?;
    storage::write(&home.join("host/identity.json"), &host_id)?;
    let config = home.join("config.toml");
    fs::write(
        &config,
        r#"schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://127.0.0.1:9"
"#,
    )?;
    let mut targets = Vec::new();
    let mut routes = Vec::new();
    for project in ["first", "second", "third"] {
        let workspace = home.join(project);
        let data = root.join(project).join("state");
        storage::private_dir(&workspace)?;
        storage::private_dir(&data)?;
        let registration = crate::ProjectRegistration {
            project_id: project.into(),
            workspace: workspace.clone(),
            data_dir: data.clone(),
            // 过渡：到 0.2.0 删。复现切换前的 GUI 登记。
            source: crate::ProjectSource::Gui {
                profile: profile.clone(),
                legacy_project_id: project.into(),
            },
            default_binding: true,
        };
        let new = crate::ProjectRegistration {
            data_dir: home.join("projects").join(project).join("state"),
            ..registration.clone()
        };
        storage::private_dir(&new.data_dir)?;
        let registry = storage::registry(home, &Host::service_id(&registration))?;
        storage::private_dir(&registry)?;
        storage::open_private(&registry.join("start.lock"), true)?;
        for owner in [&registration, &new] {
            storage::open_private(&owner.data_dir.join("service.lock"), true)?;
            storage::open_private(&owner.data_dir.join("owner.lock"), true)?;
        }
        routes.push(json!({"old":registration,"new":new,
            "old_binding":crate::workbench_cutover::binding(&registration)?,
            "new_binding":crate::workbench_cutover::binding(&new)?}));
        let key = storage::digest(project.as_bytes());
        storage::write(&home.join(format!("host/projects/{key}.json")), &new)?;
        let launch = home.join("host/launch").join(key);
        storage::private_dir(&launch)?;
        storage::write(
            &launch.join("inputs.json"),
            &crate::LaunchInputs {
                workspace: workspace.clone(),
                cwd: workspace,
                config_home: home.into(),
                homedir: Some(home.into()),
                config_path: Some(config.clone()),
                deployment_path: None,
                schedule_preparation: None,
                environment: BTreeMap::new(),
                credential_names: vec![],
                options: areal_local_service::LocalArgs {
                    data_dir: Some(new.data_dir),
                    ..Default::default()
                },
            },
        )?;
        let mut target = json!({
            "projectId": project, "serviceId": Host::service_id(&registration),
            "serviceGeneration": id(), "requestId": id()
        });
        target["receipt"] = target.clone();
        target["receipt"]["version"] = json!(1);
        target["receipt"]["strategy"] = json!("ifIdle");
        target["receipt"]["state"] = json!("admissionUnknown");
        target["dispatch"] = json!("started");
        targets.push(target);
    }
    let job = id();
    storage::write(
        &home.join("host/cutover-v2.json"),
        &json!({"version":2,"phase":"committed","host_owner_id":host_id,"job":job,"projects":3}),
    )?;
    storage::write(
        &home.join("host/workbench-identities-v2.json"),
        &json!({"version":2,"host_owner_id":host_id,"job":job,"routes":routes}),
    )?;
    crate::workbench_cutover::offline(home, &[], root.to_str(), false)?;
    for (old, new) in crate::workbench_cutover::routes(home)?.values() {
        assert_ne!(Host::service_id(old), Host::service_id(new));
        fs::set_permissions(&old.data_dir, fs::Permissions::from_mode(0o755))?;
    }
    Ok(json!({
        "digest": storage::digest(b"original"), "evidence": null,
        "receipt": {
            "version": 1, "hostId": host_id, "generation": id(), "requestId": id(),
            "state": "admissionUnknown", "strategy": "ifIdle",
            "localRelay": {"state":"acceptedPending"}, "projects": targets
        }
    }))
}

async fn rpc(socket: &mut ClientSocket, mut request: Value) -> Result<Value> {
    let request_id = id();
    request["version"] = json!(1);
    request["id"] = json!(request_id);
    let method = request["method"].clone();
    write(socket, request).await;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let message = socket.next().await.context("socket closed")??;
            let reply: Value = serde_json::from_str(message.to_text()?)?;
            if reply["id"] == request_id {
                ensure!(reply.get("error").is_none(), "{method}: {}", reply["error"]);
                return Ok(reply["result"].clone());
            }
        }
    })
    .await?
}

async fn exercise_projects(client: &Client, thread: &mut Value) -> Result<()> {
    let ticket = client.web_ticket(ELECTRON_ORIGIN).await?;
    let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
    let mut greeting = hello(&ticket);
    greeting["params"]["capabilities"] =
        json!(["gui-read-v1", "gui-write-v1", "activationErrorV1"]);
    rpc(&mut socket, greeting).await?;
    for project in ["first", "second"] {
        let ready = rpc(
            &mut socket,
            json!({"method":"project.activate","context":{"projectId":project},"params":{}}),
        )
        .await?;
        ensure!(ready["state"] == "ready", "activation: {ready}");
        if project == "second" {
            let context =
                json!({"projectId":project,"serviceGeneration":ready["serviceGeneration"]});
            if thread.is_null() {
                let service = client
                    .status()
                    .await?
                    .projects
                    .into_iter()
                    .find(|p| p.registration.project_id == project)
                    .and_then(|p| p.service)
                    .context("missing active service")?;
                ensure!(ready["serviceGeneration"] == service.identity.generation);
                let created = areal_local_service::rpc(
                    &service,
                    "areal/thread/start",
                    json!({
                        "requestId":id(),"cwd":service.identity.workspace
                    }),
                )
                .await?;
                *thread = created["thread"]["id"].clone();
                ensure!(thread.is_string(), "missing thread");
            } else {
                let opened = rpc(
                    &mut socket,
                    json!({
                        "method":"session.open", "context":context,
                        "params":{"threadId":thread,"view":"conversation"}
                    }),
                )
                .await?;
                let history = rpc(
                    &mut socket,
                    json!({
                        "method":"session.history", "context":context,
                        "params":{"threadId":thread,"subscriptionId":opened["subscriptionId"],
                                  "view":"own","maxBytes":65536}
                    }),
                )
                .await?;
                ensure!(history["threadId"] == *thread);
                ensure!(history["serviceGeneration"] == ready["serviceGeneration"]);
                ensure!(history["page"].is_object());
            }
        }
    }

    Ok(())
}

// 冷启动与正常停机后的重启分别加载同一形状的旧回执，隔离首次准入和跨代恢复。
async fn relaunch(restore_before_boot: usize) -> Result<()> {
    let temp = tempfile::tempdir_in("/tmp")?;
    let home = temp.path().canonicalize()?.join("h");
    storage::private_dir(&home)?;
    let prior = migrated_projects(&home)?;
    let path = wire::operation_path(&home, prior["receipt"]["requestId"].as_str().unwrap());
    storage::private_dir(path.parent().unwrap())?;
    let bin = PathBuf::from(std::env::var("AREAL_CORE_BIN")?);
    let mut thread = Value::Null;
    let mut previous: Option<(String, String)> = None;
    for boot in 0..2 {
        if boot == restore_before_boot {
            crate::records::write(&path, &prior)?;
        }
        let options = RunOptions {
            home: home.clone(),
            bin_dir: bin.parent().unwrap().to_owned(),
        };
        let task = tokio::task::spawn_local(SETUP_VAULT.scope(home.clone(), run_local(options)));
        let client = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    return Ok::<_, anyhow::Error>(client);
                }
                ensure!(!task.is_finished(), "Host exited during startup");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await??;
        let generation = &client.identity().generation;
        if let Some((old, stop)) = previous.take() {
            assert_ne!(generation, &old);
            assert_eq!(
                client.operation(&stop).await?.unwrap()["state"],
                "completed"
            );
        }
        let result = exercise_projects(&client, &mut thread).await;
        let stop = id();
        let receipt = client
            .stop(&stop, generation, crate::StopStrategy::IfIdle)
            .await?;
        result?;
        ensure!(receipt["state"] == "completed", "stop: {receipt}");
        ensure!(
            receipt["projects"].as_array().is_some_and(
                |p| p.len() == 2 && p.iter().all(|t| t["receipt"]["state"] == "completed")
            ),
            "targets: {receipt}"
        );
        assert!(matches!(task.await??, HostExit::Stopped));
        assert!(storage::available(&home.join("host.lock"))?);
        previous = Some((generation.clone(), stop));
    }
    assert_eq!(crate::records::read::<Value>(&path)?, prior);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn remapped_stop_on_disk_allows_activation_and_history() -> Result<()> {
    tokio::task::LocalSet::new().run_until(relaunch(0)).await
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "真实 Core 和 Runtime，需 AREAL_CORE_BIN 指向本次构建的 areal"]
async fn completed_stop_relaunch_rechecks_history_and_activation() -> Result<()> {
    tokio::task::LocalSet::new().run_until(relaunch(1)).await
}

#[tokio::test(flavor = "current_thread")]
async fn remapped_stop_rechecks_each_owner_before_releasing_admission() -> Result<()> {
    use crate::server::{PendingIntent, Slot, schedules};
    use fs2::FileExt;

    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?.join("home");
    storage::private_dir(&home)?;
    let prior = migrated_projects(&home)?;
    let mut host = schedules::tests::fixture(temp.path());
    host.identity.host_id = storage::read(&home.join("host/identity.json"))?;
    let original = prior["receipt"]["requestId"].as_str().unwrap();
    let path = wire::operation_path(&home, original);
    crate::records::write(&path, &prior)?;
    let routes = crate::workbench_cutover::routes(&home)?;
    *host.slots.get_mut() = routes
        .iter()
        .map(|(key, (_, new))| (key.clone(), Slot::imported(new.clone())))
        .collect();
    crate::server::lifecycle_v2::bootstrap(&home, &host.slots.borrow())?;
    let check = async |project: &str| -> Result<()> {
        let _gate = host.gate(project)?.write_owned().await;
        let current = id();
        host.reconcile_pending_blockers_locked(project, &current)
            .await?;
        host.check_pending(project, &current, PendingIntent::Activate)
            .await
    };
    let mut damaged = prior.clone();
    damaged["receipt"]["projects"][0]["serviceGeneration"] = json!("invalid");
    crate::records::write(&path, &damaged)?;
    assert!(
        check("first")
            .await
            .unwrap_err()
            .to_string()
            .contains(original)
    );
    check("second").await?;
    assert_eq!(crate::records::read::<Value>(&path)?, damaged);
    crate::records::write(&path, &prior)?;
    let (old, new) = &routes["first"];
    for owner in [old, new] {
        let held = storage::open_private(&owner.data_dir.join("service.lock"), false)?;
        held.try_lock_exclusive()?;
        let blocked = check("first").await.unwrap_err();
        assert!(blocked.to_string().contains(original), "{blocked}");
        check("second").await?;
        drop(held);
        check("first").await?;
    }
    assert_eq!(crate::records::read::<Value>(&path)?, prior);
    Ok(())
}
