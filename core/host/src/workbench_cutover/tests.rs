use super::*;
use rusqlite::Connection;
use std::{
    fs,
    os::unix::{
        fs::{MetadataExt, symlink},
        process::ExitStatusExt,
    },
    process::Command,
};

#[test]
fn host_handoff_waits_for_inherited_pre_exec_descriptor() -> Result<()> {
    use std::{
        io::Write,
        os::{fd::AsRawFd, unix::net::UnixStream},
    };

    let directory = tempfile::tempdir()?;
    let home = directory.path().canonicalize()?;
    let owner = disk::Locks::host(&home)?;
    let (mut release, inherited) = UnixStream::pair()?;
    let fd = inherited.as_raw_fd();
    let writer = release.as_raw_fd();
    // fork 已复制锁描述符。子进程只调用异步信号安全的系统调用。
    let child = unsafe { libc::fork() };
    if child == 0 {
        unsafe {
            libc::close(writer);
            let mut byte = 0u8;
            let n = libc::read(fd, (&mut byte as *mut u8).cast(), 1);
            libc::_exit(if n == 1 { 0 } else { 1 });
        }
    }
    assert!(child > 0);
    drop(inherited);
    drop(owner);
    let released = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(20));
        let result = release.write_all(&[1]);
        drop(release);
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(child, &mut status, 0) }, child);
        assert_eq!(status, 0);
        result
    });
    let replacement = disk::Locks::host(&home);
    released.join().unwrap()?;
    let replacement = replacement?;
    let error = disk::Locks::host(&home)
        .err()
        .context("second owner admitted")?;
    assert_eq!(
        error.downcast_ref::<std::io::Error>().unwrap().kind(),
        std::io::ErrorKind::WouldBlock
    );
    replacement.verify()
}

#[test]
fn test_activation_ignores_ambient_profiles() -> Result<()> {
    if std::env::var_os("AREAL_TEST_AMBIENT_PROFILES").is_some() {
        let f = Fixture::new()?;
        let roots = profile_roots(&f.home)?;
        assert_eq!(roots.len(), 2);
        assert_eq!(
            inventory::list(&f.home, &roots)?["sources"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        let lock = storage::open_private(&f.home.join("host.lock"), true)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        activate(&f.home, &lock, false)?;
        let done: Value = storage::read(&f.home.join(DONE))?;
        assert_eq!(done["source"]["root"], json!(f.root));
        // 过渡：到 0.2.0 删。隔离目录不得出现在 V1 迁移回执中。
        assert!(done.get("skippedLegacyProfiles").is_none());
        return Ok(());
    }
    // 只给子进程注入外部目录，避免改写并行测试的环境。
    let tmp = tempfile::tempdir()?;
    let gui = tmp.path().join("gui");
    let core = tmp.path().join("core");
    for root in [gui.join("areal-core"), core.clone()] {
        disk::save(
            &storage::canonical_pending(&root)?.join("library.json"),
            &json!({}),
        )?;
    }
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "workbench_cutover::tests::test_activation_ignores_ambient_profiles",
        ])
        .env("AREAL_TEST_AMBIENT_PROFILES", "1")
        .env("AREAL_GUI_USER_DATA", gui)
        .env("AREAL_CORE_HOME", core)
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

struct Fixture {
    _tmp: tempfile::TempDir,
    home: PathBuf,
    root: PathBuf,
    profile: PathBuf,
    r: ProjectRegistration,
    source: String,
    op: String,
}
impl Fixture {
    fn new() -> Result<Self> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().canonicalize()?;
        let home = base.join("home");
        let profile = base.join("gui");
        let root = profile.join("areal-core");
        let data = root.join("twin/state");
        let workspace = base.join("checkout");
        disk::mkdir(&workspace)?;
        disk::mkdir(&data)?;
        let registry = crate::workbench_owner::WorkbenchOwner::new(&home)?;
        let id = Uuid::new_v4().to_string();
        // 过渡：到 0.2.0 删。构造 V1 来源。
        let source=registry.register_source(serde_json::from_value(json!({"requestId":id,"expectedGeneration":"test","source":{"profile":profile,"coreHome":root,"legacyServiceHome":base.join("old")}}))?)?["sourceId"].as_str().unwrap().to_owned();
        let r = ProjectRegistration {
            project_id: "long/".repeat(50),
            workspace: workspace.clone(),
            data_dir: data.clone(),
            source: ProjectSource::Gui {
                profile: profile.clone(),
                // 过渡：到 0.2.0 删。GUI 别名和 CLI 登记同名。
                legacy_project_id: "twin".into(),
            },
            default_binding: false,
        };
        save_registration(&home, &r)?;
        let ext = base.join("external/state");
        disk::mkdir(&ext)?;
        save_registration(
            &home,
            &ProjectRegistration {
                project_id: "twin".into(),
                source: ProjectSource::Cli,
                data_dir: ext,
                ..r.clone()
            },
        )?;
        disk::save(
            &root.join("library.json"),
            &json!({"hardwareAcceleration":false}),
        )?;
        disk::save(&data.join("blobs/a"), &json!("blob"))?;
        disk::save(&data.join("desktop/task-mode.json"), &json!({"marker":1}))?;
        disk::save(&data.join("history/b"), &json!("history"))?;
        let db = Connection::open(data.join("store.db"))?;
        db.execute_batch("CREATE TABLE threads(id); INSERT INTO threads VALUES(19)")?;
        drop(db);
        let launch = crate::LaunchInputs {
            workspace: workspace.clone(),
            cwd: workspace,
            config_home: home.clone(),
            homedir: None,
            config_path: None,
            deployment_path: None,
            schedule_preparation: None,
            environment: BTreeMap::new(),
            credential_names: vec![],
            options: areal_local_service::LocalArgs {
                data_dir: Some(data),
                scratch: Some(root.join("twin/scratch")),
                ..Default::default()
            },
        };
        disk::save(
            &home
                .join("host/launch")
                .join(storage::digest(r.project_id.as_bytes()))
                .join("inputs.json"),
            &launch,
        )?;
        let slot = crate::vault::Slot::SubscriptionTransport {
            source_id: source.clone(),
        };
        let slot_path = home.join("host/vault-slots").join(format!(
            "{}.json",
            storage::digest(&serde_json::to_vec(&slot)?)
        ));
        disk::save(
            &slot_path,
            &json!({"slot":slot,"revision":9,"entryId":null,"receipt":null}),
        )?;
        let op = Uuid::new_v4().to_string();
        let pending = json!({"requestId":op,"state":"acceptedPending","previousRevision":9,"slot":slot,"entryId":Uuid::new_v4()});
        disk::save(
            &home.join(format!("host/vault-operations/{op}.json")),
            &pending,
        )?;
        disk::save(
            &home.join(format!("host/subscription-owners/{source}.json")),
            &json!({"requestId":op,"sourceId":source,"accountRevision":11,"transportRevision":9}),
        )?;
        let receipt = json!({"requestId":op,"sourceId":source,"state":"outcomeUnknown","method":"remote.gateway.control","revision":7});
        disk::save(
            &home.join(format!("host/remote-operations/{op}.json")),
            &receipt,
        )?;
        disk::save(
            &home.join("host/remote-state.json"),
            &json!({"sourceId":source,"receipt":receipt,"entryId":Uuid::new_v4(),"revision":7,"allowedProjects":["twin"]}),
        )?;
        disk::save(
            &home.join("host/remote-command-reference.json"),
            &json!({"pending":receipt}),
        )?;
        let relay = home.join("host/local-relay");
        let dest = relay.join("data");
        let marker = json!({"source":{"sourceId":source,"coreHome":root,"fenceDigest":"frozen"},"destination":dest});
        disk::save(&relay.join("takeover.json"), &marker)?;
        disk::save(&dest.join("takeover.json"), &marker)?;
        Connection::open(dest.join("relay.sqlite"))?
            .execute_batch("CREATE TABLE rooms(name); INSERT INTO rooms VALUES('post-freeze')")?;
        disk::save(
            &root.join(format!("lifecycle-operations/{op}.json")),
            &json!({"version":1,"targets":[{"projectId":"twin","scheduleActivationSuppressed":true}]}),
        )?;
        Ok(Self {
            _tmp: tmp,
            home,
            root,
            profile,
            r,
            source,
            op,
        })
    }
    fn run(&self) -> Result<Value> {
        offline(&self.home, &[], Some(&self.source), false)
    }
    fn verify(&self) -> Result<()> {
        let receipt = self.run()?;
        assert_eq!(self.run()?, receipt);
        let owner = receipt["host_owner_id"].as_str().unwrap();
        Uuid::parse_str(owner)?;
        let plan: Plan = disk::read(&self.home.join(PLAN))?.unwrap();
        let r = plan
            .routes
            .iter()
            .find(|x| x.old_alias.as_deref() == Some("twin"))
            .unwrap();
        assert_eq!(r.opaque_key.len(), 64);
        assert_eq!(r.old, self.r);
        assert!(
            plan.routes
                .iter()
                .any(|x| x.old.project_id == "twin" && x.old == x.new)
        );
        let data = &r.new.data_dir;
        assert_eq!(
            Connection::open(data.join("store.db"))?.query_row(
                "SELECT id FROM threads",
                [],
                |row| row.get::<_, i64>(0)
            )?,
            19
        );
        assert_eq!(
            fs::read(data.join("blobs/a"))?,
            fs::read(self.r.data_dir.join("blobs/a"))?
        );
        let host = self.home.join("host");
        assert_eq!(
            Connection::open(host.join("local-relay/data/relay.sqlite"))?.query_row(
                "SELECT name FROM rooms",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "post-freeze"
        );
        assert!(host.join("local-relay/takeover-completed.json").exists());
        let v = crate::vault::Vault::new(&self.home);
        assert!(!v.bound_offline(
            &crate::vault::Slot::SubscriptionTransport {
                source_id: owner.into()
            },
            None
        )?);
        let pending = crate::vault::Vault::operation_offline(&self.home, &self.op)?.unwrap();
        assert_eq!(pending["state"], "acceptedPending");
        assert_eq!(pending["slot"]["sourceId"], owner);
        assert_eq!(v.subscription_owner(owner)?.unwrap()["accountRevision"], 11);
        assert_eq!(
            disk::read::<Value>(&host.join("remote-state.json"))?.unwrap()["receipt"]["sourceId"],
            owner
        );
        assert_eq!(
            disk::read::<Value>(&host.join("remote-command-reference.json"))?.unwrap()["pending"]["state"],
            "outcomeUnknown"
        );
        assert_eq!(
            crate::remote_state::RemoteState::selected_source(&self.home)?.as_deref(),
            Some(owner)
        );
        let receipt =
            crate::remote_state::RemoteState::operation_offline(&self.home, &self.op)?.unwrap();
        assert_eq!(receipt["state"], "outcomeUnknown");
        assert_eq!(receipt["sourceId"], owner);
        let db = Connection::open(host.join("schedules.db"))?;
        assert!(db.query_row(
            "SELECT suppressed FROM project_schedule_controls WHERE project_id=?",
            [&self.r.project_id],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }
}
fn save_registration(home: &Path, r: &ProjectRegistration) -> Result<()> {
    disk::save(
        &home.join(format!(
            "host/projects/{}.json",
            storage::digest(r.project_id.as_bytes())
        )),
        r,
    )
}
#[test]
fn metadata_only_and_relocation() -> Result<()> {
    let f = Fixture::new()?;
    let lock = f.home.join("host/local-relay/writer.lock");
    storage::open_private(&lock, true)?;
    let ino = lock.metadata()?.ino();
    symlink("/unreachable", f.home.join("host/vault-sealed"))?;
    f.verify()?;
    assert_eq!(ino, lock.metadata()?.ino());
    assert_eq!(
        fs::read(f.root.join("library.json"))?,
        fs::read(f.home.join("workbench/native/library.json"))?
    );
    Ok(())
}
#[test]
fn writer_and_checkout_guard() -> Result<()> {
    let f = Fixture::new()?;
    for path in [
        f.home.join("host.lock"),
        f.home.join("host/vault-master.lock"),
        f.home.join("host/local-relay/writer.lock"),
        f.r.data_dir.join("service.lock"),
        f.r.data_dir.join("owner.lock"),
        storage::registry(&f.home, &service(&f.r.data_dir))?.join("start.lock"),
    ] {
        let mut locks = disk::Locks::default();
        locks.acquire(path)?;
        assert!(f.run().is_err());
        assert!(!f.home.join(PLAN).exists());
    }
    let mut r = f.r.clone();
    r.workspace = f.profile.join("checkout");
    save_registration(&f.home, &r)?;
    fs::remove_file(
        f.home
            .join("host/launch")
            .join(storage::digest(r.project_id.as_bytes()))
            .join("inputs.json"),
    )?;
    let receipt = f.run()?;
    assert_eq!(receipt["blockedDeletion"], json!([r.workspace]));
    Ok(())
}
#[test]
fn inventory_is_fail_closed() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let base = tmp.path().canonicalize()?;
    let home = base.join("home");
    let gui = base.join("gui");
    let root = gui.join("areal-core");
    let roots = [(gui, root.clone())];
    disk::save(&root.join("library.json"), &json!({"setting":true}))?;
    assert!(offline(&home, &roots, None, false).is_err());
    assert!(!home.join(DONE).exists());
    assert!(offline(&home, &roots, Some("invalid"), false).is_err());
    assert_eq!(
        offline(&home, &roots, root.to_str(), false)?["empty"],
        false
    );
    let fresh = base.join("fresh");
    assert_eq!(offline(&fresh, &[], None, false)?["empty"], true);
    let f = Fixture::new()?;
    symlink(&root, f.r.data_dir.join("escape"))?;
    assert!(f.run().is_err());
    assert!(!f.home.join(PLAN).exists());
    Ok(())
}
#[test]
fn crash_resume() -> Result<()> {
    if let Some(home) = std::env::var_os("AREAL_TEST_CUTOVER_HOME") {
        offline(
            Path::new(&home),
            &[],
            Some(&std::env::var("AREAL_TEST_CUTOVER_SOURCE")?),
            false,
        )?;
        bail!("boundary not reached")
    }
    for (point, tracked) in [
        "before-plan",
        "Planned",
        "copying",
        "copy",
        "store",
        "StoresStaged",
        "StoresVerified",
        "native",
        "before-relay",
        "relay",
        "before-vault-slot",
        "vault-slot",
        "before-vault-operations",
        "vault-operations",
        "before-subscription",
        "subscription",
        "before-remote-operations",
        "remote-operations",
        "before-remote",
        "remote",
        "before-retire-owner",
        "retire-owner",
        "before-launch",
        "launch",
        "before-identities",
        "identities",
        "schedule-started",
        "before-sql",
        "after-sql",
        "BindingsMigrated",
        "before-rename",
        "rename",
        "StoresSwitched",
        "before-registration",
        "registration",
        "Committed",
        "before-marker",
        "marker",
    ]
    .into_iter()
    .map(|p| (p, false))
    .chain(
        [
            "StoresSwitched",
            "before-registration",
            "registration",
            "inventory-published",
            "Committed",
        ]
        .into_iter()
        .map(|p| (p, true)),
    ) {
        let f = Fixture::new()?;
        let manifest_path = f.home.join("host/inventory-manifest.json");
        let mut before = Value::Null;
        if tracked {
            let _locks = disk::Locks::host(&f.home)?;
            disk::save(
                &f.root.join("projects.json"),
                &json!([{"id":"unopened","root":f.r.workspace}]),
            )?;
            disk::save(
                &f.home.join("host/stop.json"),
                &json!({"requestId":"stop","state":"completed"}),
            )?;
            disk::save(
                &f.home.join("host/service-run.json"),
                &json!({"acknowledgedStopRequestId":"prior","crashLoopStopped":true}),
            )?;
            disk::save(
                &f.home.join("runtime-selector.json"),
                &json!({"channel":"test"}),
            )?;
            let records = storage::json_records(&f.home.join("host/projects"), false)?
                .iter()
                .map(|p| Ok((storage::read(p)?, true)))
                .collect::<Result<Vec<_>>>()?;
            manifest::initialize(&f.home, &records)?;
            before = storage::read(&manifest_path)?;
        }
        let output = Command::new(std::env::current_exe()?)
            .args([
                "--exact",
                "workbench_cutover::tests::crash_resume",
                "--nocapture",
            ])
            .env("AREAL_TEST_CUTOVER_HOME", &f.home)
            .env("AREAL_TEST_CUTOVER_SOURCE", &f.source)
            .env("AREAL_TEST_CUTOVER_KILL", point)
            .output()?;
        let err = String::from_utf8_lossy(&output.stderr);
        assert!(
            err.contains(&format!("cutover reached {point}")),
            "{point} {err}"
        );
        assert_eq!(output.status.signal(), Some(libc::SIGKILL));
        if tracked && point == "registration" {
            let lock = storage::open_private(&f.home.join("host.lock"), false)?;
            fs2::FileExt::try_lock_exclusive(&lock)?;
            assert!(manifest::load(&f.home).is_err());
            assert!(manifest::recover(&f.home).is_err());
            check_inventory(&f.home)?;
            activate(&f.home, &lock, false)?;
        }
        f.verify().with_context(|| format!("resume {point}"))?;
        if tracked {
            let loaded = manifest::load(&f.home)?;
            assert_eq!(loaded.publication_generation, 2);
            assert_eq!(loaded.count(), 3);
            let after: Value = storage::read(&manifest_path)?;
            for field in [
                "completed_stop",
                "acknowledged_stop",
                "crash_loop_stopped",
                "selector_digest",
            ] {
                assert!(!before[field].is_null());
                assert_eq!(before[field], after[field]);
            }
        }
    }
    Ok(())
}

#[test]
fn selection_survives_two_roots_and_rejects_replaced_source() -> Result<()> {
    let f = Fixture::new()?;
    let other = f.home.parent().unwrap().join("second");
    let other_core = other.join("areal-core");
    disk::save(&other_core.join("library.json"), &json!({"untouched":true}))?;
    let roots = [(other, other_core.clone())];
    assert!(offline(&f.home, &roots, None, false).is_err());
    assert_eq!(
        offline(&f.home, &roots, None, true)?["sources"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let mut locks = disk::Locks::host(&f.home)?;
    let plan = inventory::plan(&f.home, &roots, Some(&f.source), &mut locks)?;
    assert!(plan.blocked_deletion.contains(&other_core));
    plan.save()?;
    drop(locks);
    assert!(startup(&f.home).is_err());
    assert!(offline(&f.home, &roots, other_core.to_str(), false).is_err());
    fs::rename(&f.root, f.root.with_extension("old"))?;
    disk::mkdir(&f.root)?;
    assert!(f.run().is_err());
    assert!(!f.home.join(DONE).exists());
    Ok(())
}

#[test]
fn enospc_conflict_and_pending_never_publish() -> Result<()> {
    let f = Fixture::new()?;
    let large = f.r.data_dir.join("sparse");
    // 并行构建会在盘点前释放空间。稀疏文件须大于卷的总容量，才能稳定命中预检。
    let size = fs2::total_space(&f.home)?.checked_add(1).unwrap();
    fs::File::create(&large)?.set_len(size)?;
    let err = f.run().unwrap_err();
    assert!(err.to_string().contains("ENOSPC"), "{err:#}");
    assert_eq!(large.metadata()?.len(), size);
    fs::remove_file(large)?;
    let native = f.home.join("workbench/native/library.json");
    disk::save(&native, &json!({"newer":true}))?;
    assert!(f.run().is_err());
    assert_eq!(
        disk::read::<Value>(&native)?.unwrap(),
        json!({"newer":true})
    );
    assert!(!f.home.join(PLAN).exists());
    let record = disk::entries(&f.home.join("host/imports"))?
        .remove(0)
        .join("record.json");
    let mut v: Value = disk::read(&record)?.unwrap();
    v["phase"] = json!("fencing");
    disk::save(&record, &v)?;
    assert!(
        f.run()
            .unwrap_err()
            .to_string()
            .contains("migrationPending")
    );
    assert!(!f.home.join(DONE).exists());
    Ok(())
}

#[test]
fn catalog_and_grants_do_not_capture_canonical_twin() -> Result<()> {
    let f = Fixture::new()?;
    let child = f.root.join("child/state");
    disk::mkdir(&child)?;
    let checkout = f.home.parent().unwrap().join("worktree");
    disk::mkdir(&checkout)?;
    let rows = json!([{"id":"twin","root":f.r.workspace},{"id":"child","root":checkout,"logicalProjectId":"twin"}]);
    disk::save(&f.root.join("projects.json"), &rows)?;
    disk::save(
        &f.root.join(format!("worktree-requests/{}.json", f.op)),
        &json!({"requestId":f.op,"projectId":"twin","executionProjectId":"child"}),
    )?;
    let receipt = f.run()?;
    let owner = receipt["host_owner_id"].as_str().unwrap();
    let native = f.home.join("workbench/native");
    let projects: Vec<Value> = disk::read(&native.join("projects.json"))?.unwrap();
    assert_eq!(projects[0]["id"], f.r.project_id);
    assert_eq!(projects[1]["logicalProjectId"], f.r.project_id);
    let worktree: Value =
        disk::read(&native.join(format!("worktree-requests/{}.json", f.op)))?.unwrap();
    assert_eq!(worktree["executionProjectId"], projects[1]["id"]);
    assert_eq!(worktree["projectId"], f.r.project_id);
    let registrations = startup(&f.home)?
        .into_values()
        .map(|(_, r)| r)
        .collect::<Vec<_>>();
    let registry = crate::workbench_owner::WorkbenchOwner::reader(&f.home);
    let remote = registry.remote_bindings(owner, &registrations)?;
    assert!(
        remote
            .iter()
            .any(|(id, alias)| *id == f.r.project_id && alias == "twin")
    );
    assert!(
        remote
            .iter()
            .any(|(id, alias)| id == "twin" && alias != "twin")
    );
    Ok(())
}

#[test]
fn materialized_revocation_beats_seed_and_pending_does_not_read_secret() -> Result<()> {
    let f = Fixture::new()?;
    let record = disk::entries(&f.home.join("host/imports"))?
        .remove(0)
        .join("record.json");
    let mut v: Value = disk::read(&record)?.unwrap();
    let request = Uuid::new_v4().to_string();
    let entry = Uuid::new_v4().to_string();
    v["vaultReceipts"] = json!([{"slot":{"kind":"subscriptionTransport","sourceId":f.source},"requestId":request,"entryId":entry,"sourceDigest":"original","revision":1,"state":"completed"}]);
    disk::save(&record, &v)?;
    let result = f.run()?;
    let owner = result["host_owner_id"].as_str().unwrap();
    let slot = crate::vault::Slot::SubscriptionTransport {
        source_id: owner.into(),
    };
    let registry = crate::workbench_owner::WorkbenchOwner::reader(&f.home);
    assert!(registry.vault_seed(&slot)?.is_none());
    assert!(!registry.vault.bound_offline(&slot, None)?);
    assert!(
        registry
            .vault_seed(&crate::vault::Slot::SubscriptionTransport {
                source_id: f.source.clone()
            })
            .is_err()
    );
    let old = crate::vault::Vault::operation_offline(&f.home, &request)?.unwrap();
    assert_eq!(old["result"]["slot"]["sourceId"], owner);
    assert_eq!(registry.operation(&request)?.unwrap(), old);
    let state: Value = disk::read(&f.home.join(format!(
        "host/vault-slots/{}.json",
        storage::digest(&serde_json::to_vec(&slot)?)
    )))?
    .unwrap();
    assert_eq!(state["revision"], 9);
    assert_eq!(state["version"], 2);
    assert!(state["entryId"].is_null());
    Ok(())
}

#[test]
fn store_wal_survives_abrupt_writer_exit() -> Result<()> {
    if let Some(path) = std::env::var_os("AREAL_TEST_CUTOVER_WAL") {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO threads VALUES(23);",
        )?;
        checkpoint("wal-committed");
        bail!("writer should be killed")
    }
    let f = Fixture::new()?;
    let db = f.r.data_dir.join("store.db");
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "workbench_cutover::tests::store_wal_survives_abrupt_writer_exit",
            "--nocapture",
        ])
        .env("AREAL_TEST_CUTOVER_WAL", &db)
        .env("AREAL_TEST_CUTOVER_KILL", "wal-committed")
        .output()?;
    assert!(String::from_utf8_lossy(&output.stderr).contains("cutover reached wal-committed"));
    assert_eq!(output.status.signal(), Some(libc::SIGKILL));
    f.run()?;
    let routes = startup(&f.home)?;
    let target = &routes[&f.r.project_id].1.data_dir;
    for suffix in ["", "-wal", "-shm"] {
        let name = format!("store.db{suffix}");
        assert_eq!(
            fs::read(f.r.data_dir.join(&name))?,
            fs::read(target.join(&name))?
        );
    }
    fs::remove_dir_all(&f.profile)?;
    assert_eq!(
        Connection::open(target.join("store.db"))?.query_row(
            "SELECT sum(id) FROM threads",
            [],
            |row| row.get::<_, i64>(0)
        )?,
        42
    );
    Ok(())
}

#[test]
fn swapped_schedule_db_after_binding_prevents_publication() -> Result<()> {
    let f = Fixture::new()?;
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "workbench_cutover::tests::crash_resume",
            "--nocapture",
        ])
        .env("AREAL_TEST_CUTOVER_HOME", &f.home)
        .env("AREAL_TEST_CUTOVER_SOURCE", &f.source)
        .env("AREAL_TEST_CUTOVER_KILL", "BindingsMigrated")
        .output()?;
    assert_eq!(output.status.signal(), Some(libc::SIGKILL));
    let db = f.home.join("host/schedules.db");
    let saved = db.with_extension("saved");
    fs::rename(&db, &saved)?;
    fs::copy(&saved, &db)?;
    assert!(
        f.run()
            .unwrap_err()
            .to_string()
            .contains("schedule database replaced")
    );
    assert!(!f.home.join(DONE).exists());
    fs::rename(saved, db)?;
    f.verify()
}

#[test]
fn committed_import_with_fencing_record_keeps_explicit_cli_alias() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let base = temp.path().canonicalize()?;
    let home = base.join("home");
    let profile = base.join("desktop");
    let root = profile.join("areal-core");
    let source = crate::workbench_owner::Source {
        profile,
        core_home: root.clone(),
        // 过渡：到 0.2.0 删。复现旧导入的独立提交回执。
        legacy_service_home: base.join("old"),
    };
    let registration = ProjectRegistration {
        project_id: "imported".into(),
        workspace: base.join("checkout"),
        data_dir: base.join("external/state"),
        source: ProjectSource::Cli,
        default_binding: false,
    };
    disk::mkdir(&registration.data_dir)?;
    disk::save(
        &root.join("projects.json"),
        &json!([{"id":"imported","root":registration.workspace}]),
    )?;
    let registry = crate::workbench_owner::WorkbenchOwner::new(&home)?;
    let id = registry.publication_fixture(&source, std::slice::from_ref(&registration), true);
    assert!(offline(&home, &[], root.to_str(), false).is_err());
    registry.commit_fixture(&id);
    offline(&home, &[], root.to_str(), false)?;
    let plan: Plan = disk::read(&home.join(PLAN))?.unwrap();
    assert_eq!(plan.routes.len(), 1);
    assert_eq!(plan.routes[0].old_alias.as_deref(), Some("imported"));
    assert_eq!(plan.routes[0].new, registration);
    Ok(())
}

#[test]
fn corrupted_staging_is_removed_without_touching_original() -> Result<()> {
    let f = Fixture::new()?;
    let mut locks = disk::Locks::host(&f.home)?;
    let mut plan = inventory::plan(&f.home, &[], Some(&f.source), &mut locks)?;
    plan.save()?;
    plan.stage(&mut locks)?;
    drop(locks);
    let stage = plan
        .routes
        .iter()
        .find(|r| r.old != r.new)
        .unwrap()
        .new
        .data_dir
        .with_file_name("state.staging");
    disk::save(&stage.join("blobs/a"), &json!("bad"))?;
    assert!(f.run().unwrap_err().to_string().contains("digest mismatch"));
    assert!(!stage.exists());
    assert_eq!(
        disk::read::<String>(&f.r.data_dir.join("blobs/a"))?.unwrap(),
        "blob"
    );
    f.verify()
}

#[test]
fn missing_schedule_evidence_blocks_startup_and_never_recreates_db() -> Result<()> {
    let f = Fixture::new()?;
    f.run()?;
    let db = f.home.join("host/schedules.db");
    fs::remove_file(&db)?;
    assert!(startup(&f.home).is_err());
    assert!(!db.exists());
    Ok(())
}

#[test]
fn quarantine_excludes_both_aliases_and_descendants_but_keeps_cli_twin_and_clean_store()
-> Result<()> {
    let f = Fixture::new()?;
    let mut projects = vec![];
    for (id, alias, parent) in [
        ("second", "twin", None),
        ("child", "child", Some("twin")),
        ("grand", "grand", Some("child")),
        ("healthy", "ok", None),
    ] {
        let data_dir = f.root.join(id).join("state");
        disk::mkdir(&data_dir)?;
        disk::save(&data_dir.join("proof"), &json!(id))?;
        // 过渡：到 0.2.0 删。构造来源别名重复和依赖工作树。
        save_registration(
            &f.home,
            &ProjectRegistration {
                project_id: id.into(),
                data_dir,
                source: ProjectSource::Gui {
                    profile: f.profile.clone(),
                    // 过渡：到 0.2.0 删。V1 来源别名。
                    legacy_project_id: alias.into(),
                },
                ..f.r.clone()
            },
        )?;
        let mut row = json!({"id":alias,"root":f.r.workspace});
        if let Some(p) = parent {
            row["logicalProjectId"] = json!(p);
        }
        projects.push(row);
    }
    disk::save(&f.root.join("projects.json"), &projects)?;
    let remote = f.home.join("host/remote-state.json");
    disk::save(
        &remote,
        &json!({"sourceId":f.source,"settings":{"deviceGrants":[{"projectIds":["twin","child","grand","ok"]}]},"allowedProjects":["twin","child","grand","ok"]}),
    )?;
    disk::save(
        &f.root.join("library.json"),
        &json!({"sidebarThreadOrder":["twin:t","child:t","grand:t","ok:t"]}),
    )?;
    let receipt = f.run()?;
    assert_eq!(
        storage::read::<Value>(&f.home.join("workbench/native/library.json"))?["sidebarThreadOrder"],
        json!(["healthy:t"])
    );
    assert_eq!(receipt["deletionEligible"], false);
    assert_eq!(
        quarantined(&f.home)?,
        [
            f.r.project_id,
            "second".into(),
            "child".into(),
            "grand".into()
        ]
        .into()
    );
    let routes = startup(&f.home)?;
    assert_eq!(routes.len(), 2);
    assert!(routes.contains_key("twin"));
    assert!(routes["healthy"].1.data_dir.join("proof").exists());
    assert_eq!(
        disk::read::<Value>(&remote)?.unwrap()["settings"]["deviceGrants"][0]["projectIds"],
        json!(["ok"])
    );
    assert_eq!(
        disk::read::<Vec<Value>>(&f.home.join("workbench/native/projects.json"))?
            .unwrap()
            .len(),
        1
    );
    Ok(())
}

#[test]
fn managed_skills_and_schedule_inputs_share_the_relocated_scope() -> Result<()> {
    let f = Fixture::new()?;
    let scope = storage::digest(f.r.project_id.as_bytes());
    let path = f.home.join("host/launch").join(&scope).join("inputs.json");
    let mut launch: crate::LaunchInputs = storage::read(&path)?;
    launch.schedule_preparation = Some(crate::SchedulePreparation::Managed {
        resource_state_path: f.root.join("resources.json"),
        user_managed_skills_root: f.root.join("resources/user/skills"),
        project_managed_skills_root: f.root.join("resources/twin/skills"),
        project_resource_scope: "twin".into(),
        default_profile: json!({"id":"main","revision":"r1"}),
    });
    disk::save(&path, &launch)?;
    disk::save(
        &f.root.join("resources.json"),
        &json!({"revision":3,"skills":{"user":{"a":true},"twin":{"b":false}}}),
    )?;
    disk::save(
        &f.root.join("resources/twin/skills/b/descriptor.json"),
        &json!("skill"),
    )?;
    let receipt = f.run()?;
    assert_eq!(receipt, f.run()?);
    let native = f.home.join("workbench/native");
    let migrated: crate::LaunchInputs = storage::read(&path)?;
    let Some(crate::SchedulePreparation::Managed {
        resource_state_path,
        user_managed_skills_root,
        project_managed_skills_root,
        project_resource_scope,
        ..
    }) = migrated.schedule_preparation
    else {
        panic!("missing managed preparation")
    };
    assert_eq!(project_resource_scope, scope);
    assert_eq!(resource_state_path, native.join("resources.json"));
    assert_eq!(
        user_managed_skills_root,
        native.join("resources/user/skills")
    );
    assert_eq!(
        project_managed_skills_root,
        native.join("resources").join(&scope).join("skills")
    );
    let state: Value = storage::read(&resource_state_path)?;
    assert_eq!(
        state["skills"],
        json!({"user":{"a":true},(scope):{"b":false}})
    );
    assert_eq!(
        storage::read::<Value>(&project_managed_skills_root.join("b/descriptor.json"))?,
        "skill"
    );
    Ok(())
}

#[test]
fn native_cutover_rekeys_authors_and_threads() -> Result<()> {
    let f = Fixture::new()?;
    let id = &f.r.project_id;
    let digest = storage::digest(id.as_bytes());
    let key = format!("{id}:thread:1");
    disk::save(
        &f.root.join("library.json"),
        &json!({"threads":{"twin:thread:1":{"title":"kept","projectId":"twin"}},"sidebarThreadOrder":["twin:thread:1"]}),
    )?;
    disk::save(
        &f.root.join("thread-owners/twin.json"),
        &json!(["thread:1"]),
    )?;
    let token = |project: &str| {
        format!(
            "schedule:{}",
            storage::digest(&serde_json::to_vec(&json!([project, "request", "create"])).unwrap())
        )
    };
    let owner = format!(
        "workspace-authors/{}.json",
        storage::digest(f.r.workspace.as_os_str().as_encoded_bytes())
    );
    disk::save(
        &f.root.join(&owner),
        &json!({"version":1,"projectId":"twin","root":f.r.workspace,"sessionId":token("twin")}),
    )?;
    disk::save(
        &f.root.join("schedule-authors/twin.json"),
        &json!({"version":1,"projectId":"twin","root":f.r.workspace,"cwd":f.r.workspace,"allocationId":"a","taskRequestId":"create","family":{"kind":"request","id":"create"},"token":token("twin")}),
    )?;
    f.run()?;
    let native = f.home.join("workbench/native");
    let lib: Value = storage::read(&native.join("library.json"))?;
    assert_eq!(lib["sidebarThreadOrder"], json!([key]));
    assert_eq!(lib["threads"][&key], json!({"title":"kept","projectId":id}));
    assert_eq!(
        storage::read::<Value>(&native.join(format!("thread-owners/{digest}.json")))?,
        json!(["thread:1"])
    );
    let claim: Value = storage::read(&native.join(owner))?;
    assert_eq!(claim["projectId"], *id);
    assert_eq!(claim["sessionId"], token(id));
    let reservation: Value =
        storage::read(&native.join(format!("schedule-authors/{digest}.json")))?;
    assert_eq!(reservation["projectId"], *id);
    assert_eq!(reservation["token"], token(id));
    Ok(())
}

#[test]
fn native_cutover_rejects_conflicting_thread_keys() -> Result<()> {
    let f = Fixture::new()?;
    disk::save(
        &f.root.join("library.json"),
        &json!({"threads":{"twin:t":{},(format!("{}:t",f.r.project_id)):{}}}),
    )?;
    assert!(f.run().is_err());
    assert!(!f.home.join(DONE).exists());
    Ok(())
}

#[test]
fn native_cutover_accepts_only_unopened_catalog_stores() -> Result<()> {
    let f = Fixture::new()?;
    disk::save(
        &f.root.join("projects.json"),
        &json!([{"id":"unopened","root":f.r.workspace}]),
    )?;
    f.run()?;
    let routes = startup(&f.home)?;
    assert!(
        routes
            .values()
            .any(|(old, new)| old.data_dir == f.root.join("unopened/state")
                && new.data_dir.starts_with(f.home.join("projects")))
    );
    let f = Fixture::new()?;
    fs::rename(&f.r.data_dir, f.root.join("removed"))?;
    assert!(
        f.run()
            .unwrap_err()
            .to_string()
            .contains("missing source Store")
    );
    Ok(())
}

#[test]
fn startup_selects_richest_without_touching_other_profile() -> Result<()> {
    let f = Fixture::new()?;
    let other = f.home.with_file_name("other");
    let root = other.join("areal-core");
    let file = root.join("library.json");
    disk::save(&file, &json!({"untouched":true}))?;
    let stamp = disk::stamp(&file)?;
    let lock = storage::open_private(&f.home.join("host.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let done = execute(
        &f.home,
        &[(other, root.clone())],
        None,
        disk::Locks::startup(&f.home, &lock)?,
    )?;
    assert_eq!(done["source"]["root"], json!(f.root));
    // 过渡：到 0.2.0 删。记录 V1 来源，保留未选目录。
    assert_eq!(done["skippedLegacyProfiles"], json!([root]));
    assert_eq!(disk::stamp(&file)?, stamp);
    assert_eq!(disk::entries(&root)?, vec![file]);
    startup(&f.home)?;
    Ok(())
}

#[test]
fn startup_ignores_three_dead_imports() -> Result<()> {
    let f = Fixture::new()?;
    let registry = crate::workbench_owner::WorkbenchOwner::new(&f.home)?;
    let mut ids = vec![];
    for i in 0..3 {
        let profile = f.home.with_file_name(format!("dogfood-{i}"));
        let root = profile.join("areal-core");
        disk::mkdir(&root)?;
        // 过渡：到 0.2.0 删。记录 V1 来源，保留未选目录。
        let source=registry.register_source(serde_json::from_value(json!({"requestId":Uuid::new_v4(),"expectedGeneration":"test","source":{"profile":profile,"coreHome":root,"legacyServiceHome":profile.join("old")}}))?)?;
        ids.push(source["sourceId"].clone());
        fs::rename(&profile, profile.with_extension("gone"))?;
    }
    let lock = storage::open_private(&f.home.join("host.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    activate(&f.home, &lock, false)?;
    let done: Value = storage::read(&f.home.join(DONE))?;
    assert_eq!(done["source"]["root"], json!(f.root));
    let ghosts = done["skippedImportIds"].as_array().unwrap();
    assert_eq!(ghosts.len(), 3);
    assert!(ids.iter().all(|id| ghosts.contains(id)));
    startup(&f.home)?;
    Ok(())
}

#[tokio::test]
async fn stale_crashed_service_under_deleted_workspace() -> Result<()> {
    let f = Fixture::new()?;
    let r = &f.r;
    let id = service(&r.data_dir);
    let registry = storage::registry(&f.home, &id)?;
    disk::mkdir(&registry)?;
    let generation = Uuid::new_v4().to_string();
    disk::mkdir(&registry.join(&generation))?;
    let file = registry.join("service.json");
    let dead = i32::MAX;
    disk::save(
        &file,
        &json!({"protocolVersion":1,"serviceId":id,"generation":generation,"workspace":r.workspace,"dataDir":r.data_dir,"configFingerprint":"test","endpoint":"","webUrl":"","authFile":registry.join("auth.json"),"logFile":registry.join("log"),"hostPid":dead,"corePid":dead,"state":"ready"}),
    )?;
    let socket = storage::control_socket(&registry)?;
    storage::private_dir(socket.parent().unwrap())?;
    drop(std::os::unix::net::UnixListener::bind(&socket)?);
    assert!(disk::Locks::host(&f.home)?.project(&f.home, r).is_err());
    fs::remove_dir(&r.workspace)?;
    let lease = storage::open_private(&r.data_dir.join("service.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lease)?;
    assert!(disk::Locks::host(&f.home)?.project(&f.home, r).is_err());
    drop(lease);
    f.run()?;
    startup(&f.home)?;
    assert_eq!(storage::read::<Value>(&file)?["state"], "ready");
    fs::remove_file(socket)?;
    Ok(())
}

#[test]
fn production_rank_beats_richer_source() -> Result<()> {
    let f = Fixture::new()?;
    let profile = f.home.with_file_name("production");
    let root = profile.join("areal-core");
    disk::save(&root.join("library.json"), &json!({}))?;
    let sources = vec![
        Source {
            profile: f.profile,
            root: f.root,
            live: true,
            pending: false,
            id: None,
            record: None,
        },
        Source {
            profile: profile.clone(),
            root: root.clone(),
            live: true,
            pending: false,
            id: None,
            record: None,
        },
    ];
    assert_eq!(
        inventory::primary(&sources, Some(&profile))?.unwrap().root,
        root
    );
    Ok(())
}

#[test]
fn startup_repairs_corrupt_schedules_before_first_cutover() -> Result<()> {
    let f = Fixture::new()?;
    let db = f.home.join("host/schedules.db");
    disk::save(&db, &json!("bad"))?;
    let lock = storage::open_private(&f.home.join("host.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let contender = storage::open_private(&f.home.join("host.lock"), false)?;
    assert!(activate(&f.home, &contender, true).is_err());
    assert_eq!(storage::read::<Value>(&db)?, json!("bad"));
    let lease = storage::open_private(&f.r.data_dir.join("owner.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lease)?;
    assert!(activate(&f.home, &lock, true).is_err());
    assert_eq!(storage::read::<Value>(&db)?, json!("bad"));
    drop(lease);
    activate(&f.home, &lock, true)?;
    let db = Connection::open(db)?;
    let metadata: String = db.query_row(
        "SELECT value FROM meta WHERE key='schedulesRecovery'",
        [],
        |row| row.get(0),
    )?;
    let saved: Value = serde_json::from_str(&metadata)?;
    assert_eq!(
        storage::read::<Value>(
            &Path::new(saved["backupPath"].as_str().unwrap()).join("schedules.db")
        )?,
        json!("bad")
    );
    startup(&f.home)?;
    Ok(())
}

#[test]
fn startup_repairs_valid_header_corruption_before_planning() -> Result<()> {
    let f = Fixture::new()?;
    let db = f.home.join("host/schedules.db");
    storage::open_private(&db, true)?;
    Connection::open(&db)?.execute_batch("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)")?;
    let mut corrupt = fs::read(&db)?;
    corrupt[100] = 0xff;
    fs::write(&db, &corrupt)?;
    let lock = storage::open_private(&f.home.join("host.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    activate(&f.home, &lock, true)?;
    let metadata: String = Connection::open(&db)?.query_row(
        "SELECT value FROM meta WHERE key='schedulesRecovery'",
        [],
        |row| row.get(0),
    )?;
    let saved: Value = serde_json::from_str(&metadata)?;
    assert_eq!(
        fs::read(Path::new(saved["backupPath"].as_str().unwrap()).join("schedules.db"))?,
        corrupt
    );
    startup(&f.home)?;
    Ok(())
}

#[tokio::test]
async fn post_cutover_migrated_launch_is_idle_only_with_matching_inputs_and_free_locks()
-> Result<()> {
    let f = Fixture::new()?;
    f.run()?;
    let projects = routes(&f.home)?;
    let r = &projects[&f.r.project_id].1;
    manifest::initialize(
        &f.home,
        &projects
            .values()
            .map(|(_, new)| (json!(new), true))
            .collect::<Vec<_>>(),
    )?;
    let registry = storage::registry(&f.home, &service(&r.data_dir))?;
    assert!(registry.join("start.lock").is_file());
    assert!(!registry.join("service.json").try_exists()?);
    let owner = areal_protocol::service::Owner::Host {
        host_id: Uuid::new_v4().to_string(),
        generation: Uuid::new_v4().to_string(),
    };
    let observe = || crate::activity::observe(&f.home, r, &owner, false, None);
    let path = f
        .home
        .join("host/launch")
        .join(storage::digest(r.project_id.as_bytes()))
        .join("inputs.json");
    let inputs: crate::LaunchInputs = storage::read(&path)?;
    let mut wrong = inputs.clone();
    wrong.options.data_dir = Some(f.r.data_dir);
    storage::write(&path, &wrong)?;
    assert_eq!(
        crate::activity::failure_reason(&observe().await.unwrap_err()),
        "unregisteredLaunchInputs"
    );
    storage::write(&path, &inputs)?;
    let lock = storage::open_private(&r.data_dir.join("owner.lock"), false)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    assert!(observe().await.is_err());
    drop(lock);
    assert!(crate::activity::idle_allowed(&observe().await?));
    assert!(!registry.join("service.json").try_exists()?);
    Ok(())
}
