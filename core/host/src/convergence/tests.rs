use super::*;
use fs2::FileExt;

fn fixture() -> Result<(tempfile::TempDir, Roots, PathBuf)> {
    let temp = tempfile::tempdir_in("/tmp")?;
    let base = temp.path().canonicalize()?;
    let roots = Roots {
        default: base.join(".areal"),
        long: base.join("old"),
        short: base.join(".areal/spaces"),
    };
    let home = roots.short.join("0123456789abcdef");
    for dir in [&roots.long, &home] {
        storage::private_dir(dir)?;
    }
    storage::write_bytes(&roots.long.join("active.json"), b"damaged")?;
    Ok((temp, roots, home))
}

#[tokio::test]
async fn busy_or_unproved_old_owner_never_publishes_cutover() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    assert!(roots.retire().await.is_err());
    drop(lock);
    storage::private_dir(&home.join("host"))?;
    storage::write(
        &home.join("host/service-run.json"),
        &json!({"active":false}),
    )?;
    assert!(roots.retire().await.is_err());
    storage::write(&home.join("host/service-install.json"), &json!({}))?;
    assert!(
        roots
            .retire()
            .await
            .unwrap_err()
            .to_string()
            .contains("managed")
    );
    assert!(roots.pending()?);
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    Ok(())
}

#[tokio::test]
async fn external_store_lease_and_alias_are_not_treated_as_clean() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let external = roots.default.parent().unwrap().join("data");
    storage::private_dir(&external)?;
    let lock = storage::open_private(&external.join("owner.lock"), true)?;
    lock.try_lock_exclusive()?;
    let path = home.join("host/projects");
    storage::private_dir(&path)?;
    let mut project = ProjectRegistration {
        project_id: "p".into(),
        workspace: roots.long.join("work"),
        data_dir: external.clone(),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    crate::records::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    drop(lock);
    Locks::default().projects(&home)?;
    project.data_dir = roots.long.join("alias");
    std::os::unix::fs::symlink(&external, &project.data_dir)?;
    crate::records::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[test]
fn replacing_named_lock_invalidates_exclusion() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let path = home.join("host.lock");
    let mut locks = Locks::default();
    locks.take(path.clone(), true)?;
    fs::rename(&path, home.join("old.lock"))?;
    storage::open_private(&path, true)?;
    assert!(locks.take(path, true).is_err());
    assert!(locks.check().is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[tokio::test]
async fn unsafe_root_or_interrupted_backup_keeps_active_and_original_bytes() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let file = home.join("schedule");
    fs::write(&file, b"paused")?;
    let socket = home.join("live.sock");
    let _listener = std::os::unix::net::UnixListener::bind(&socket)?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(&file)?, b"paused");
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    fs::remove_file(socket)?;
    std::os::unix::fs::symlink(&home, roots.short.join("alias"))?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    Ok(())
}

#[tokio::test]
async fn retirement_reuses_project_locks_across_cleanly_stopped_homes() -> Result<()> {
    let (_temp, roots, old) = fixture()?;
    let base = roots.default.parent().unwrap();
    let data = base.join("shared");
    let workspace = base.join("work");
    storage::private_dir(&data)?;
    storage::private_dir(&workspace)?;
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&data.join(name), true)?;
    }
    tokio::task::LocalSet::new().run_until(async {
        for home in [&old, &roots.default] {
            let task = tokio::task::spawn_local(crate::server::run_local_mode(
                crate::RunOptions { home: home.clone(), bin_dir: base.to_owned() },
                false, false,
            ));
            let client = loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                ensure!(!task.is_finished(), "fixture Host exited before registration");
                tokio::task::yield_now().await;
            };
            client.register(&Uuid::new_v4().to_string(), ProjectRegistration {
                project_id: "shared".into(),
                workspace: workspace.clone(),
                data_dir: data.clone(),
                source: crate::ProjectSource::Cli,
                default_binding: false,
            }).await?;
            client.stop(&Uuid::new_v4().to_string(), &client.identity().generation, StopStrategy::IfIdle).await?;
            assert!(matches!(task.await??, crate::HostExit::Stopped));
            // 登记本身只创建启动锁，补上已停服务及匹配的清理证明。
            let id = &storage::digest(data.as_os_str().as_encoded_bytes())[..24];
            let dir = storage::registry(home, id)?;
            let service: areal_protocol::service::Service = serde_json::from_value(json!({
                "protocolVersion":1,"serviceId":id,"generation":Uuid::new_v4(),
                "workspace":workspace,"dataDir":data,"configFingerprint":"fixture",
                "owner":{"kind":"host","hostId":client.identity().host_id,"generation":client.identity().generation},
                "endpoint":"","webUrl":"","authFile":dir.join("auth.json"),
                "logFile":dir.join("log"),"hostPid":1,"corePid":1,"state":"stopped"
            }))?;
            storage::write(&dir.join("service.json"), &service)?;
            storage::write(&dir.join("cleanup.json"), &storage::CleanupReceipt {
                version: crate::VERSION, identity: service.identity, owner: service.owner,
                components: Default::default(), cleanup_confirmed: true,
            })?;
        }
        Ok::<_, anyhow::Error>(())
    }).await?;
    let result = roots.retire().await?;
    assert_eq!(result["status"], "ready");
    assert!(!roots.pending()?);
    fs::set_permissions(old.join("host"), Permissions::from_mode(0o700))?;
    Ok(())
}

fn inventory(result: &Value) -> Result<(PathBuf, Value)> {
    let backup = PathBuf::from(result["backup"].as_str().unwrap());
    assert_eq!(backup.metadata()?.mode() & 0o777, 0o700);
    let path = backup.join("manifest.json");
    assert_eq!(path.metadata()?.mode() & 0o777, 0o600);
    let bytes = fs::read(path)?;
    assert_eq!(result["sha256"], storage::digest(&bytes));
    let manifest: Value = serde_json::from_slice(&bytes)?;
    for entry in manifest["entries"].as_array().unwrap() {
        if let Some(blob) = entry["blob"].as_str() {
            let path = backup.join(blob);
            assert_eq!(path.metadata()?.mode() & 0o777, 0o600);
            assert_eq!(entry["sha256"], storage::file_digest(&path)?);
        }
    }
    Ok((backup, manifest))
}

fn archived(backup: &Path, manifest: &Value, path: &Path) -> Result<Vec<u8>> {
    let row = manifest["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["source"] == json!(path))
        .context("missing backup entry")?;
    Ok(fs::read(backup.join(row["blob"].as_str().unwrap()))?)
}

#[tokio::test]
async fn historical_dead_host_keeps_unknown_stop_and_raw_evidence() -> Result<()> {
    abandoned(true, false).await
}

#[tokio::test]
async fn abandoned_binding_preserves_unknown_with_or_without_v1() -> Result<()> {
    abandoned(false, true).await?;
    abandoned(true, true).await
}

// P0.1b 保留旧版离线归档证据，随 V1 归档路径一并退役。
fn publish_abandoned(
    home: &Path,
    pid: u32,
    v1: bool,
    binding: bool,
) -> Result<(crate::HostIdentity, Uuid)> {
    let dir = home.join("host");
    storage::private_dir(&dir.join("operations"))?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    let id = crate::HostIdentity {
        version: 1,
        host_id: Uuid::new_v4().to_string(),
        generation: Uuid::new_v4().to_string(),
        socket_path: storage::control_socket(&dir)?,
        auth_file: dir.join("auth.json"),
        pid,
        executable_version: "0.1.30".into(),
        executable_digest: None,
    };
    let request = Uuid::new_v4();
    storage::write(&dir.join("identity.json"), &id.host_id)?;
    storage::write(
        &dir.join("stop.json"),
        &json!({"version":1,"requestId":request,
        "hostId":id.host_id,"generation":id.generation,"state":"admissionUnknown","strategy":"ifIdle","projects":[]}),
    )?;
    if v1 {
        storage::write(&dir.join("host.json"), &id)?;
    }
    if binding {
        storage::write(&id.auth_file, &"fixture")?;
        storage::write(
            &dir.join("auth-binding.json"),
            &crate::auth_binding::Binding::new(&id, &lock, "fixture")?,
        )?;
    }
    storage::write(
        &dir.join("service-run.json"),
        &json!({"active":true,"managed":false,"pid":pid,"crashes":[],"crashLoopStopped":false}),
    )?;
    Ok((id, request))
}

#[test]
fn abandoned_binding_rejects_replaced_lock_and_conflicting_generation() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let (mut id, _) = publish_abandoned(&home, i32::MAX as u32, false, true)?;
    let pointer = home.join("host/stop.json");
    let mut stop: Value = storage::read(&pointer)?;
    stop["generation"] = json!(Uuid::new_v4());
    storage::write(&pointer, &stop)?;
    assert!(offline::candidate(&home)?);
    assert!(offline::verify(&home, &roots.default).is_err());
    assert_eq!(storage::read::<Value>(&pointer)?, stop);
    stop["generation"] = json!(id.generation);
    storage::write(&pointer, &stop)?;
    offline::verify(&home, &roots.default)?;
    let named = home.join("host.lock");
    let saved = home.join("original.lock");
    fs::rename(&named, &saved)?;
    drop(storage::open_private(&named, true)?);
    assert_eq!(
        offline::candidate(&home).unwrap_err().to_string(),
        "Host binding owner changed"
    );
    fs::rename(saved, named)?;
    assert!(offline::candidate(&home)?);
    id.generation = Uuid::new_v4().to_string();
    storage::write(&home.join("host/host.json"), &id)?;
    assert_eq!(
        offline::candidate(&home).unwrap_err().to_string(),
        "conflicting Host generations"
    );
    Ok(())
}

#[test]
fn interrupted_archival_is_offline_even_with_recycled_pid() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    publish_abandoned(&home, std::process::id(), true, true)?;
    assert!(!offline::candidate(&home)?);
    let dir = home.join("host");
    fs::rename(
        dir.join("auth-binding.json"),
        dir.join("abandoned-auth-binding.json"),
    )?;
    assert!(offline::candidate(&home)?);
    assert!(offline::verify(&home, &roots.default).is_err());
    Ok(())
}

#[tokio::test]
async fn interrupted_archival_rechecks_retired_binding_after_backup() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    publish_abandoned(&home, i32::MAX as u32, true, true)?;
    let dir = home.join("host");
    let auth = dir.join("abandoned-auth-binding.json");
    fs::rename(dir.join("auth-binding.json"), &auth)?;
    let mut locks = Locks::default();
    locks.take(home.join("host.lock"), false)?;
    locks.take(dir.join("lifecycle.lock"), true)?;
    let audit = offline::verify(&home, &roots.default)?;
    let (snapshot, _) = archive::backup(&roots, std::slice::from_ref(&audit))?;
    let bytes = archived(
        &snapshot,
        &storage::read(&snapshot.join("manifest.json"))?,
        &auth,
    )?;
    let mut changed = bytes.clone();
    changed.push(b' ');
    storage::write_bytes(&auth, &changed)?;
    assert_eq!(
        offline::retire(&audit, &roots.default)
            .unwrap_err()
            .to_string(),
        "abandoned Host changed during backup"
    );
    assert!(dir.join("host.json").exists());
    storage::write_bytes(&auth, &bytes)?;
    offline::retire(&audit, &roots.default)?;
    assert!(!dir.join("host.json").exists());
    let retry = json!(offline::verify(&home, &roots.default)?);
    for name in ["abandoned-host.json", "abandoned-auth-binding.json"] {
        let path = dir.join(name);
        assert_eq!(
            retry["evidence"][path.to_str().unwrap()],
            storage::digest(&fs::read(path)?)
        );
    }
    Ok(())
}

async fn abandoned(v1: bool, binding: bool) -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let dir = home.join("host");
    let auth = dir.join("auth-binding.json");
    let publish = |pid| publish_abandoned(&home, pid, v1, binding);
    publish(std::process::id())?;
    assert_eq!(dir.join("host.json").exists(), v1);
    assert_eq!(auth.exists(), binding);
    assert!(!offline::candidate(&home)?);
    assert!(roots.retire().await.is_err());
    let (id, request) = publish(i32::MAX as u32)?;
    let crate::HostIdentity {
        host_id,
        generation,
        socket_path: socket,
        ..
    } = id;
    assert!(offline::candidate(&home)?);
    let lock = storage::open_private(&home.join("host.lock"), false)?;
    lock.try_lock_exclusive()?;
    assert_eq!(
        roots.retire().await.unwrap_err().to_string(),
        "lifecycle lock busy"
    );
    drop(lock);
    let listener = std::os::unix::net::UnixListener::bind(&socket)?;
    assert_eq!(
        roots.retire().await.unwrap_err().to_string(),
        "live or unverifiable socket"
    );
    drop(listener);
    let lifecycle_lock = storage::open_private(&dir.join("lifecycle.lock"), false)?;
    lifecycle_lock.try_lock_exclusive()?;
    assert_eq!(
        roots.retire().await.unwrap_err().to_string(),
        "lifecycle lock busy"
    );
    drop(lifecycle_lock);
    assert!(!roots.receipt().exists());
    let mut pending = json!([{"home":home,"requestId":Uuid::new_v4(),"targetHostId":host_id,
        "targetGeneration":generation,"pid":i32::MAX,"processInstance":format!("{}@fixture",i32::MAX),
        "intent":"stop-host","strategy":"ifIdle"}]);
    storage::write(&dir.join("lifecycle.json"), &pending)?;
    assert_eq!(
        roots.retire().await.unwrap_err().to_string(),
        "unresolved lifecycle request"
    );
    pending[0]["requestId"] = json!(request);
    storage::write(&dir.join("lifecycle.json"), &pending)?;
    let descriptor = storage::read_bytes(&dir.join("host.json"))?;
    let mut locks = Locks::default();
    locks.take(home.join("host.lock"), false)?;
    locks.take(dir.join("lifecycle.lock"), false)?;
    let audit = offline::verify(&home, &roots.default)?;
    let (snapshot, _) = archive::backup(&roots, std::slice::from_ref(&audit))?;
    let run = dir.join("service-run.json");
    let bytes = fs::read(&run)?;
    let mut changed = bytes.clone();
    changed.push(b' ');
    storage::write_bytes(&run, &changed)?;
    assert!(offline::retire(&audit, &roots.default).is_err());
    assert_eq!(dir.join("host.json").exists(), v1);
    assert_eq!(auth.exists(), binding);
    let manifest = storage::read(&snapshot.join("manifest.json"))?;
    assert_eq!(archived(&snapshot, &manifest, &run)?, bytes);
    storage::write_bytes(&run, &bytes)?;
    std::fs::rename(&socket, dir.join("original.sock"))?;
    drop(std::os::unix::net::UnixListener::bind(&socket)?);
    assert!(offline::retire(&audit, &roots.default).is_err());
    std::fs::remove_file(&socket)?;
    std::fs::rename(dir.join("original.sock"), &socket)?;
    drop(locks);
    let result = roots.retire().await?;
    let (backup, manifest) = inventory(&result)?;
    assert_eq!(manifest["abandonedHosts"][0]["requestId"], json!(request));
    assert_eq!(manifest["skippedDeadSockets"], json!([socket]));
    assert!(!dir.join("host.json").exists());
    assert_eq!(manifest["abandonedHosts"][0]["state"], "admissionUnknown");
    if v1 {
        let descriptor = descriptor.unwrap();
        assert_eq!(fs::read(dir.join("abandoned-host.json"))?, descriptor);
        assert_eq!(
            archived(&backup, &manifest, &dir.join("host.json"))?,
            descriptor
        );
    }
    if binding {
        assert!(!auth.exists());
        assert!(offline::candidate(&home)?);
        assert_eq!(
            archived(&backup, &manifest, &auth)?,
            fs::read(dir.join("abandoned-auth-binding.json"))?
        );
    }
    for name in ["stop.json", "service-run.json", "lifecycle.json"] {
        assert_eq!(
            archived(&backup, &manifest, &dir.join(name))?,
            fs::read(dir.join(name))?
        );
    }
    assert!(!crate::wire::operation_path(&home, &request.to_string()).exists());
    assert!(!roots.pending()?);
    assert_eq!(roots.retire().await?, json!({"status":"ready"}));
    fs::set_permissions(dir, Permissions::from_mode(0o700))?;
    Ok(())
}

#[tokio::test]
async fn historical_socket_requires_refusal_and_never_follows_links() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let socket = home.join("control.sock");
    let listener = std::os::unix::net::UnixListener::bind(&socket)?;
    assert!(roots.retire().await.is_err());
    drop(listener);
    let result = roots.retire().await?;
    let (_, manifest) = inventory(&result)?;
    assert_eq!(manifest["skippedDeadSockets"], json!([socket]));
    assert!(socket.exists());
    fs::set_permissions(home, Permissions::from_mode(0o700))?;
    Ok(())
}

#[tokio::test]
async fn historical_nested_symlink_blocks_cutover() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    std::os::unix::fs::symlink(roots.long.join("active.json"), home.join("link"))?;
    assert!(roots.retire().await.is_err());
    assert!(!roots.receipt().exists());
    Ok(())
}

#[tokio::test]
async fn historical_cache_exclusions_preserve_profiles_and_both_roots() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let hash = "a".repeat(64);
    let caches = [
        home.join(format!("runtime/bundles/{hash}/AReaL Harness GUI.app")),
        home.join(format!(
            "runtime/browser/darwin-arm64/{hash}/AReaL Browser Runtime.app"
        )),
        home.join(format!("browser/workspace-{hash}/cache")),
    ];
    for cache in &caches {
        storage::private_dir(cache)?;
        fs::write(cache.join("binary"), b"cache")?;
    }
    let versions = caches[0].join("Contents/Frameworks/Test.framework/Versions");
    storage::private_dir(&versions.join("A"))?;
    std::os::unix::fs::symlink("A", versions.join("Current"))?;
    let outside = caches[0].join("Contents/Frameworks/Test.framework/escape");
    std::os::unix::fs::symlink(&roots.long, &outside)?;
    assert!(roots.retire().await.is_err());
    fs::remove_file(outside)?;
    let user = [
        home.join("core/threads.db"),
        home.join("instances/instance.db"),
        home.join("config.toml"),
        home.join("runtime/bundles/latest.json"),
        home.join("runtime/unknown.sqlite"),
        home.join(format!("browser/workspace-{hash}/data/Default/Cookies")),
        home.join("core/runtime/bundles/file"),
        roots.long.join("old/browser/cache"),
        roots.long.join("old/host/vault"),
    ];
    for file in &user {
        storage::private_dir(file.parent().unwrap())?;
        fs::write(file, b"user")?;
    }
    let result = roots.retire().await?;
    let (backup, manifest) = inventory(&result)?;
    for file in user {
        assert_eq!(archived(&backup, &manifest, &file)?, b"user");
    }
    for (cache, size) in caches.into_iter().zip([6, 5, 5]) {
        assert!(
            manifest["excludedCaches"]
                .as_array()
                .unwrap()
                .contains(&json!({"source":cache,"bytes":size}))
        );
        assert!(
            !manifest["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["source"] == json!(cache.join("binary")))
        );
    }
    fs::set_permissions(home, Permissions::from_mode(0o700))?;
    Ok(())
}

#[tokio::test]
async fn live_current_dispatch_blocks_cutover_until_original_request_settles() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let base = roots.default.parent().unwrap();
    let workspace = base.join("workspace");
    storage::private_dir(&workspace)?;
    tokio::task::LocalSet::new().run_until(async {
        let task = tokio::task::spawn_local(crate::server::run_local_mode(
            crate::RunOptions { home: home.clone(), bin_dir: base.to_owned() }, false, false,
        ));
        let client = loop {
            if let Ok(client) = Client::connect_at(home.clone()).await {
                break client;
            }
            ensure!(!task.is_finished(), "fixture Host exited before registration");
            tokio::task::yield_now().await;
        };
        let project = ProjectRegistration {
            project_id: "busy".into(), workspace, data_dir: home.join("data"),
            source: crate::ProjectSource::Cli, default_binding:false,
        };
        client.register(&Uuid::new_v4().to_string(),project.clone()).await?;
        let request = Uuid::new_v4().to_string();
        let id = client.identity();
        let path = crate::wire::operation_path(&home,&request);
        let mut op = json!({"digest":"fixture",
            "receipt":{"version":1,"method":"project.ensure","projectId":"busy","state":"admissionUnknown",
                "hostId":id.host_id,"generation":id.generation,"requestId":request},
            "evidence":{"stage":"dispatchStarted","owner":{"kind":"host","hostId":id.host_id,"generation":id.generation},
                "registration":project,"serviceId":&storage::digest(project.data_dir.as_os_str().as_encoded_bytes())[..24],
                "previousService":null,"fingerprint":"requested"}});
        crate::records::write(&path,&op)?;
        assert!(roots.retire().await.is_err());
        assert!(!home.join("host/stop.json").exists());
        let mut refusals=vec![];
        for path in crate::records::list(&home.join("host/operations"))? {
            let op:Value=crate::records::read(&path)?;
            if op["receipt"]["blocker"]["blockerRequestId"]==request {refusals.push(op["receipt"].clone());}
        }
        assert_eq!(refusals.len(),1);
        let stop=&refusals[0];
        assert_eq!(stop["state"],"blocked");
        assert_eq!(stop["blocker"]["blockerRequestId"],request);
        assert_eq!(stop["blocker"]["generation"],id.generation);
        assert!(!roots.receipt().exists());
        assert_eq!(client.list().await?.len(),1);
        op["receipt"]["state"] = json!("blocked");
        crate::records::write(&path,&op)?;
        let final_stop = client.stop(&Uuid::new_v4().to_string(),&id.generation,StopStrategy::IfIdle).await?;
        assert_eq!(final_stop["state"],"completed");
        assert!(matches!(task.await??,crate::HostExit::Stopped));
        Ok(())
    }).await
}

#[tokio::test]
async fn excluded_app_aliases_must_stay_inside_the_original_bundle() -> Result<()> {
    use std::os::unix::fs::symlink;
    let (_temp, roots, home) = fixture()?;
    let bundle = home
        .join("runtime/bundles")
        .join("a".repeat(64))
        .join("AReaL Harness GUI.app");
    let modules = bundle.join("Contents/Resources/app.asar.unpacked/node_modules");
    storage::private_dir(&modules.join(".bin"))?;
    storage::private_dir(&modules.join("tool"))?;
    fs::write(modules.join("tool/main"), b"tool")?;
    symlink("../tool/main", modules.join(".bin/tool"))?;
    symlink("./tool", modules.join("current"))?;
    let alias = bundle.join("alias");
    for target in [
        bundle.join("Contents"),
        "../AReaL Harness GUI.app/Contents".into(),
        "missing".into(),
        "alias".into(),
    ] {
        symlink(target, &alias)?;
        assert!(roots.retire().await.is_err());
        fs::remove_file(&alias)?;
    }
    let (_, manifest) = inventory(&roots.retire().await?)?;
    assert_eq!(
        manifest["excludedCaches"],
        json!([{"source":bundle,"bytes":4 + "../tool/main".len() + "./tool".len()}])
    );
    fs::set_permissions(home, Permissions::from_mode(0o700))?;
    Ok(())
}
