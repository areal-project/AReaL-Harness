//! 真实 CLI/Host 进程；服务对端由测试独占 Unix socket，按收到的子操作编号注入故障。
use anyhow::{Context, Result, ensure};
use areal_host::{Client, ProjectRegistration, ProjectSource, StopStrategy};
use areal_local_service::{inventory, storage};
use areal_protocol::service::{
    Capabilities, Request, Response, Service, StopOperation, StopOperationState,
};
use fs2::FileExt;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
};
use uuid::Uuid;
fn id() -> String {
    Uuid::new_v4().to_string()
}
fn cli(home: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_areal"));
    cmd.env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .env("AREAL_HARNESS_HOME", home)
        .env("AREAL_HARNESS_SERVICE_HOME", home)
        .env("AREAL_CORE_HOME", home.join("core"))
        .env("AREAL_GUI_USER_DATA", home.join("gui"))
        .arg("host");
    cmd
}
struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
async fn start(home: &Path) -> Result<(Process, Client)> {
    let mut p = Process(cli(home).arg("run").stdout(Stdio::null()).spawn()?);
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        ensure!(p.0.try_wait()?.is_none(), "Host exited during startup");
        if let Ok(c) = Client::connect_at(home.into()).await
            && c.identity().pid == p.0.id()
        {
            return Ok((p, c.with_lifecycle_v2()));
        }
        ensure!(Instant::now() < deadline, "Host startup timeout");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
async fn register(home: &Path, c: &Client, name: &str) -> Result<ProjectRegistration> {
    let workspace = home.join(format!("checkout-{name}"));
    fs::create_dir(&workspace)?;
    c.register(
        &id(),
        ProjectRegistration {
            project_id: name.into(),
            workspace,
            data_dir: home.join(format!("store-{name}")),
            source: ProjectSource::Cli,
            default_binding: false,
        },
    )
    .await
}
fn operation(home: &Path, request: &str) -> PathBuf {
    home.join("host/operations")
        .join(format!("{}.json", storage::digest(request.as_bytes())))
}
async fn stop(p: &mut Process, c: &Client, strategy: StopStrategy) -> Result<()> {
    let receipt = c.stop(&id(), &c.identity().generation, strategy).await?;
    ensure!(areal_host::completed_stop(&receipt), "{receipt}");
    ensure!(receipt["operationOutcome"] == "completed");
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = p.0.try_wait()? {
            ensure!(status.success(), "{status}");
            break;
        }
        ensure!(Instant::now() < end, "Host did not exit");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    Ok(())
}
#[tokio::test]
async fn deleted_checkout_is_not_a_dead_owners_lifecycle_veto() -> Result<()> {
    for strategy in [StopStrategy::IfIdle, StopStrategy::Cancel] {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let (p, c) = start(&home).await?;
        let r = register(&home, &c, "x").await?;
        let request = id();
        let service = storage::digest(r.data_dir.as_os_str().as_encoded_bytes())[..24].to_owned();
        let h = c.identity();
        storage::write(
            &operation(&home, &request),
            &json!({"digest":"lost","receipt":{"version":1,"method":"project.ensure","projectId":"x","generation":h.generation,"hostId":h.host_id,"requestId":request,"state":"admissionUnknown"},
        "evidence":{"continuousLaunch":true,"stage":"dispatchStarted","owner":{"kind":"host","hostId":h.host_id,"generation":h.generation},"registration":r,"serviceId":service,"previousService":null,"fingerprint":"f","launchHandoff":{"state":"granted"}}}),
        )?;
        let release = id();
        storage::write(
            &operation(&home, &release),
            &json!({"digest":"lost","receipt":{"version":1,"hostId":h.host_id,"requestId":release,"generation":h.generation,"method":"host.release","projectId":"","state":"acceptedPending"}}),
        )?;
        drop(p);
        fs::remove_dir(&r.workspace)?;
        let (mut p, c) = start(&home).await?;
        let status = cli(&home).args(["status", "--json"]).output()?;
        let view: Value = serde_json::from_slice(&status.stdout)?;
        assert_eq!(view["workspaceUnavailable"], json!(["x"]), "{view}");
        assert_eq!(view["blocksLifecycle"], false);
        assert!(c.status().await?.projects[0].schedule_activation_suppressed);
        assert_eq!(
            c.operation(&request).await?.unwrap()["state"],
            "admissionUnknown"
        );
        stop(&mut p, &c, strategy).await?;
        let offline = areal_host::offline_status(&home, Some(Uuid::parse_str(&request)?))?;
        assert_eq!(offline["operationOutcome"], "unknown_historical");
        assert_eq!(offline["blocksLifecycle"], false);
    }
    Ok(())
}
#[tokio::test]
async fn stale_manifest_replaced_root_and_independent_relay_fail_closed() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let (p, c) = start(&home).await?;
    let path = home.join("host/inventory-manifest.json");
    let old = fs::read(&path)?;
    let r = register(&home, &c, "x").await?;
    let current = fs::read(&path)?;
    storage::write_bytes(&path, &old)?;
    assert!(inventory::load(&home).is_err());
    assert!(
        c.stop(&id(), &c.identity().generation, StopStrategy::IfIdle)
            .await
            .is_err()
    );
    storage::write_bytes(&path, &current)?;
    let lease = storage::open_private(&r.data_dir.join("service.lock"), false)?;
    lease.try_lock_exclusive()?;
    fs::rename(&r.data_dir, home.join("original"))?;
    assert!(
        c.stop(&id(), &c.identity().generation, StopStrategy::Cancel)
            .await
            .is_err()
    );
    assert!(!r.data_dir.exists());
    storage::private_dir(&r.data_dir)?;
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&r.data_dir.join(name), true)?;
    }
    assert!(inventory::load(&home).is_err());
    drop(p);
    assert!(!cli(&home).arg("run").status()?.success());
    assert_eq!(
        areal_host::offline_status(&home, None)?["inventoryUnverifiable"],
        true
    );
    fs::rename(&r.data_dir, home.join("replacement"))?;
    fs::rename(home.join("original"), &r.data_dir)?;
    let inv = inventory::load(&home)?;
    assert!(inv.hold_all(&home).is_err());
    drop(lease);
    let relay = storage::open_private(&home.join("host/local-relay/writer.lock"), false)?;
    relay.try_lock_exclusive()?;
    assert!(inv.hold_all(&home).is_err());
    let (mut p, c) = start(&home).await?;
    assert!(
        c.stop(&id(), &c.identity().generation, StopStrategy::Cancel)
            .await
            .is_err()
    );
    drop(relay);
    inv.hold_all(&home)?;
    stop(&mut p, &c, StopStrategy::IfIdle).await?;
    Ok(())
}
#[tokio::test]
async fn offline_repair_is_digest_checked_and_preserves_the_database_family() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let (mut p, c) = start(&home).await?;
    stop(&mut p, &c, StopStrategy::IfIdle).await?;
    let dir = home.join("host");
    let family = ["schedules.db", "schedules.db-wal", "schedules.db-shm"];
    let corrupt = || -> Result<()> {
        for name in family {
            storage::write_bytes(&dir.join(name), name.as_bytes())?;
        }
        Ok(())
    };
    // 首次损坏自动备份并继续服务。连续第二次损坏才进入离线人工修复路径。
    corrupt()?;
    let (mut recovered, client) = start(&home).await?;
    stop(&mut recovered, &client, StopStrategy::IfIdle).await?;
    let automatic = fs::read_dir(home.join("recovery"))?
        .next()
        .context("missing automatic backup")??
        .path();
    for name in family {
        assert_eq!(fs::read(automatic.join(name))?, name.as_bytes());
    }
    corrupt()?;
    let before = Instant::now();
    let mut failed = Process(cli(&home).arg("run").spawn()?);
    loop {
        if let Some(status) = failed.0.try_wait()? {
            assert!(!status.success());
            break;
        }
        ensure!(
            before.elapsed() < Duration::from_secs(4),
            "corrupt Host stayed running"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(before.elapsed() < Duration::from_secs(4));
    let strikes: Value = storage::read(&dir.join("auto-heal-state.json"))?;
    assert_eq!(strikes["schedules"], 2);
    let view = cli(&home).args(["status", "--offline"]).output()?;
    let v: Value = serde_json::from_slice(&view.stdout)?;
    let sha = v["scopes"]["db"]["sha256"]
        .as_str()
        .context("missing repair digest")?;
    let repair = || {
        cli(&home)
            .args(["repair", "--scope", "db", "--expect", sha, "--confirm"])
            .output()
    };
    storage::write_bytes(&dir.join("schedules.db-wal"), b"changed")?;
    assert!(!repair()?.status.success());
    storage::write_bytes(&dir.join("schedules.db-wal"), b"schedules.db-wal")?;
    fs::remove_file(dir.join("schedules.init.lock"))?;
    let out = repair()?;
    ensure!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout)?;
    let backup = Path::new(report["backup"].as_str().unwrap());
    assert_ne!(backup, automatic);
    for name in family {
        assert_eq!(fs::read(backup.join(name))?, name.as_bytes());
    }
    let (mut p, c) = start(&home).await?;
    stop(&mut p, &c, StopStrategy::Cancel).await?;
    Ok(())
}

async fn reply(mut stream: UnixStream, response: Response) -> Result<()> {
    let mut bytes = serde_json::to_vec(&response)?;
    bytes.push(b'\n');
    stream.write_all(&bytes).await?;
    Ok(())
}
struct Peer {
    socket: UnixListener,
    dir: PathBuf,
    service: Service,
    lease: Option<fs::File>,
}
impl Peer {
    async fn bind(home: &Path, c: &Client, name: &str) -> Result<Self> {
        let r = register(home, c, name).await?;
        let instance = storage::digest(r.data_dir.as_os_str().as_encoded_bytes())[..24].to_owned();
        let dir = storage::registry(home, &instance)?;
        let path = storage::control_socket(&dir)?;
        storage::private_dir(path.parent().unwrap())?;
        let socket = UnixListener::bind(path)?;
        let lease = storage::open_private(&r.data_dir.join("service.lock"), false)?;
        lease.try_lock_exclusive()?;
        let service: Service = serde_json::from_value(json!({
            "protocolVersion":1,"serviceId":instance,"generation":id(),"workspace":r.workspace,"dataDir":r.data_dir,
            "configFingerprint":"fixture","owner":{"kind":"host","hostId":c.identity().host_id,"generation":c.identity().generation},
            "endpoint":"ws://127.0.0.1:1/","webUrl":"","authFile":dir.join("auth.json"),
            "logFile":dir.join("host.log"),"hostPid":std::process::id(),"corePid":1,"state":"stopping"
        }))?;
        storage::write(&dir.join("service.json"), &service)?;
        Ok(Self {
            socket,
            dir,
            service,
            lease: Some(lease),
        })
    }
    async fn receive(&self) -> Result<(UnixStream, StopOperation)> {
        self.receive_stop(true).await
    }
    async fn receive_stop(&self, expected_cancel: bool) -> Result<(UnixStream, StopOperation)> {
        loop {
            let (stream, _) = self.socket.accept().await?;
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).await?;
            let stream = reader.into_inner();
            match serde_json::from_str::<Request>(&line)? {
                Request::Status { .. } => {
                    reply(
                        stream,
                        Response::Ok {
                            service: Box::new(self.service.clone()),
                        },
                    )
                    .await?
                }
                Request::Capabilities { .. } => {
                    reply(
                        stream,
                        Response::Capabilities {
                            capabilities: Capabilities {
                                version: 1,
                                stop_operations: 1,
                            },
                        },
                    )
                    .await?
                }
                Request::StopOperation {
                    version,
                    generation,
                    request_id,
                    cancel,
                } => {
                    ensure!(
                        generation == self.service.identity.generation && cancel == expected_cancel
                    );
                    return Ok((
                        stream,
                        StopOperation {
                            version,
                            generation,
                            request_id,
                            cancel,
                            service_id: self.service.identity.service_id.clone(),
                            state: StopOperationState::Completed,
                            message: None,
                            lifecycle: None,
                        },
                    ));
                }
                _ => anyhow::bail!("unexpected service command"),
            }
        }
    }
}
impl Drop for Peer {
    fn drop(&mut self) {
        if let Ok(path) = storage::control_socket(&self.dir) {
            let _ = fs::remove_file(path);
        }
    }
}
#[tokio::test]
async fn crash_during_dispatch_after_reply_and_before_relay_preserves_original_tuple() -> Result<()>
{
    for boundary in ["dispatch", "reply", "relay"] {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let (p, c) = start(&home).await?;
        let mut x = Peer::bind(&home, &c, "x").await?;
        let mut y = if boundary == "relay" {
            None
        } else {
            Some(Peer::bind(&home, &c, "y").await?)
        };
        let parent = id();
        let original = operation(&home, &parent);
        let client = c.clone();
        let req = parent.clone();
        let request = tokio::spawn(async move {
            client
                .stop(&req, &client.identity().generation, StopStrategy::Cancel)
                .await
        });
        // 两个对端均须先答复 Status；第二个对端等第一个回执落盘后才会收到停止。
        let mut relay = None;
        let first = if let Some(peer) = y.as_ref() {
            tokio::select! {
                result=x.receive()=>result?,
                _=peer.receive()=>anyhow::bail!("Y dispatched before X"),
                _=tokio::time::sleep(Duration::from_secs(10))=>anyhow::bail!("X not dispatched: {:?}",storage::read::<Value>(&original)),
            }
        } else {
            tokio::time::timeout(Duration::from_secs(10), x.receive()).await??
        };
        let (stream, op) = first;
        let read = || storage::read::<Value>(&original);
        let record = read()?;
        let stone = &record["evidence"]["stopTombstone"];
        assert_eq!(stone["parent_request_id"], parent);
        assert_eq!(
            stone["targets"][0],
            json!({"project_id":"x","service_id":op.service_id,"service_generation":op.generation,"child_request_id":op.request_id,"strategy":"cancel","dispatch_phase":"dispatched","verified_reply":null})
        );
        if y.is_some() {
            assert_eq!(stone["targets"][1]["dispatch_phase"], "undispatched");
        }
        storage::write_stop_receipt(
            &x.dir,
            &storage::StopReceipt {
                operation: op.clone(),
                service: x.service.clone(),
                cleanup_confirmed: true,
            },
        )?;
        if boundary != "dispatch" {
            if boundary == "relay" {
                let lease =
                    storage::open_private(&home.join("host/local-relay/writer.lock"), false)?;
                lease.try_lock_exclusive()?;
                relay = Some(lease);
            }
            x.lease.take();
            reply(
                stream,
                Response::Operation {
                    operation: Box::new(op.clone()),
                },
            )
            .await?;
            if let Some(peer) = y.as_ref() {
                let _second =
                    tokio::time::timeout(Duration::from_secs(10), peer.receive()).await??;
                drop(p);
            } else {
                tokio::time::timeout(Duration::from_secs(10),async{
                    while read().unwrap()["evidence"]["stopTombstone"]["targets"][0]["dispatch_phase"]!="replied" {tokio::task::yield_now().await;}
                }).await?;
                drop(p);
            }
            assert_eq!(
                read()?["evidence"]["stopTombstone"]["targets"][0]["verified_reply"]["requestId"],
                op.request_id
            );
        } else {
            drop(p);
            drop(stream);
        }
        let _ = request.await?;
        let (mut next, c) = start(&home).await?;
        let historical = c.operation(&parent).await?.unwrap();
        assert_eq!(
            historical["operationOutcome"], "unknown_historical",
            "{boundary} {historical}"
        );
        assert_eq!(historical["projects"][0]["receipt"]["state"], "completed");
        assert_eq!(historical["blocksLifecycle"], true, "{boundary}");
        drop(relay);
        x.lease.take();
        if let Some(peer) = y.as_mut() {
            peer.lease.take();
        }
        let clear = c.operation(&parent).await?.unwrap();
        assert_eq!(clear["operationOutcome"], "unknown_historical");
        assert_eq!(clear["blocksLifecycle"], false, "{boundary} {clear}");
        stop(&mut next, &c, StopStrategy::IfIdle).await?;
        assert_eq!(
            areal_host::offline_status(&home, Some(Uuid::parse_str(&parent)?))?["operationOutcome"],
            "unknown_historical"
        );
        for peer in std::iter::once(&x).chain(y.iter()) {
            assert!(
                tokio::time::timeout(Duration::from_millis(40), peer.socket.accept())
                    .await
                    .is_err()
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn wedged_schedule_initializer_is_bounded_and_offline_diagnostics_survive() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let (mut p, c) = start(&home).await?;
    stop(&mut p, &c, StopStrategy::IfIdle).await?;
    let lock = storage::open_private(&home.join("host/schedules.init.lock"), false)?;
    lock.try_lock_exclusive()?;
    let start = Instant::now();
    let result = cli(&home).arg("run").output()?;
    ensure!(
        !result.status.success() && String::from_utf8_lossy(&result.stderr).contains("budget"),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(
        start.elapsed() < Duration::from_secs(4),
        "{:?}",
        start.elapsed()
    );
    let view = cli(&home).args(["status", "--offline"]).output()?;
    let v: Value = serde_json::from_slice(&view.stdout)?;
    assert!(v["scopes"]["db"]["sha256"].is_string());
    Ok(())
}

#[tokio::test]
async fn damaged_browser_grants_and_old_remote_reference_have_local_scope() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = root.path().canonicalize()?;
    storage::private_dir(&home.join("host"))?;
    let grants = home.join("host/browser-grants.json");
    storage::write_bytes(&grants, b"{invalid")?;
    storage::write(
        &home.join("host/remote-command-reference.json"),
        &json!({"version":1,"pending":{"requestId":id(),"sourceId":"prior","generation":id(),"expectedRevision":1}}),
    )?;
    let (mut p, c) = start(&home).await?;
    let r = register(&home, &c, "healthy").await?;
    assert_eq!(c.list().await?, vec![r]);
    let view = cli(&home).args(["status", "--json"]).output()?;
    let status: Value = serde_json::from_slice(&view.stdout)?;
    assert_eq!(
        status["degradedDomains"],
        json!(["browser-grants"]),
        "{status}"
    );
    assert_eq!(status["blockScope"], "remote_domain");
    assert_eq!(status["operationOutcome"], "unknown_historical");
    stop(&mut p, &c, StopStrategy::IfIdle).await?;
    assert_eq!(fs::read(grants)?, b"{invalid");
    Ok(())
}

#[tokio::test]
async fn current_project_stops_despite_previous_update_and_release() -> Result<()> {
    for strategy in [StopStrategy::IfIdle, StopStrategy::Cancel] {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let (p, old) = start(&home).await?;
        let h = old.identity();
        let (prepare, apply, stop_id, release) = (id(), id(), id(), id());
        for (request, action, state, dispatch) in [
            (&prepare, "prepare", "prepared", "notStarted"),
            (&apply, "apply", "acceptedPending", "started"),
        ] {
            storage::write(
                &operation(&home, request),
                &json!({"digest":"fixture","receipt":{
                "version":1,"hostId":h.host_id,"generation":h.generation,"requestId":request,
                "method":"host.update","action":action,"state":state,"targetVersion":"99.0.0",
                "stopRequestId":stop_id},"evidence":{"stopDispatch":dispatch}}),
            )?;
        }
        storage::write(
            &operation(&home, &stop_id),
            &json!({"digest":"fixture","receipt":{
            "version":1,"hostId":h.host_id,"generation":h.generation,"requestId":stop_id,
            "state":"admissionUnknown","strategy":"ifIdle","projects":[],"localRelay":{"state":"settlementIncomplete"}}}),
        )?;
        storage::write(
            &operation(&home, &release),
            &json!({"digest":"fixture","receipt":{
            "version":1,"hostId":h.host_id,"generation":h.generation,"requestId":release,
            "method":"host.release","projectId":"","state":"acceptedPending"}}),
        )?;
        storage::write(
            &home.join("host/update.json"),
            &json!({"prepareRequestId":prepare,"applyRequestId":apply}),
        )?;
        drop(p);
        let (mut p, c) = start(&home).await?;
        assert_ne!(c.identity().generation, h.generation);
        let mut x = Peer::bind(&home, &c, "live").await?;
        let mut foreign = json!(x.service);
        foreign["owner"]["generation"] = json!(h.generation);
        storage::write(&x.dir.join("service.json"), &foreign)?;
        let rejected = c
            .stop(&id(), &c.identity().generation, strategy)
            .await
            .unwrap_err();
        assert!(format!("{rejected:#}").contains("stopInProgress"));
        storage::write(&x.dir.join("service.json"), &x.service)?;
        let serve = async {
            let (stream, op) = x
                .receive_stop(matches!(strategy, StopStrategy::Cancel))
                .await?;
            storage::write_stop_receipt(
                &x.dir,
                &storage::StopReceipt {
                    operation: op.clone(),
                    service: x.service.clone(),
                    cleanup_confirmed: true,
                },
            )?;
            x.lease.take();
            reply(
                stream,
                Response::Operation {
                    operation: Box::new(op),
                },
            )
            .await
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::try_join!(stop(&mut p, &c, strategy), serve)
        })
        .await??;
        for request in [&apply, &release] {
            assert_eq!(
                storage::read::<Value>(&operation(&home, request))?["receipt"]["state"],
                "acceptedPending"
            );
        }
        let _exit = inventory::load(&home)?.hold_all(&home)?;
    }
    Ok(())
}

#[tokio::test]
async fn lifecycle_status_observers_do_not_need_exclusive_project_or_relay_locks() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let (mut p, c) = start(&home).await?;
    let project = register(&home, &c, "idle").await?;
    for path in [
        project.data_dir.join("service.lock"),
        home.join("host/local-relay/writer.lock"),
    ] {
        let reader = storage::open_private(&path, false)?;
        FileExt::try_lock_shared(&reader)?;
        let output = cli(&home).args(["status", "--json"]).output()?;
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let status: Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(status["livePhase"], "idle", "{status}");
        assert_eq!(status["blocksLifecycle"], false, "{status}");
    }
    stop(&mut p, &c, StopStrategy::IfIdle).await
}

async fn cutover_home(tracked: bool, offline: bool, quarantine: bool) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().canonicalize()?;
    let profile = home.join("gui");
    let root = profile.join("areal-core");
    let request = id();
    let source = id();
    let import = home.join("host/imports").join(&request);
    storage::private_dir(&import)?;
    // 过渡：到 0.2.0 删。旧来源已确认，允许 Host 启动时自动切换。
    storage::write(
        &import.join("record.json"),
        &json!({
            "requestId":request,"sourceId":source,"phase":"registered",
            "source":{"profile":profile,"coreHome":root,"legacyServiceHome":home.join("old")},
            "manifestDigest":"","bindings":[],"originals":[],"secrets":[],"vaultReceipts":[],"fences":[],"blockers":[]
        }),
    )?;
    let projects = home.join("host/projects");
    storage::private_dir(&projects)?;
    let mut registrations = vec![];
    for name in ["healthy", "ambiguous"] {
        if name == "ambiguous" && !quarantine {
            continue;
        }
        let registration = ProjectRegistration {
            project_id: name.into(),
            workspace: home.join(name),
            data_dir: root.join(name).join("state"),
            source: ProjectSource::Gui {
                profile: profile.clone(),
                // 过渡：到 0.2.0 删。旧目录按别名定位。
                legacy_project_id: name.into(),
            },
            default_binding: false,
        };
        storage::private_dir(&registration.workspace)?;
        storage::private_dir(&registration.data_dir)?;
        storage::write(&registration.data_dir.join("proof.json"), &name)?;
        storage::write(
            &projects.join(format!("{}.json", storage::digest(name.as_bytes()))),
            &registration,
        )?;
        registrations.push((json!(registration), true));
    }
    let mut catalog = vec![json!({"id":"unopened","root":home.join("unopened")})];
    storage::private_dir(&home.join("unopened"))?;
    if quarantine {
        catalog.push(json!({"id":"ambiguous","root":home.join("other")}));
    }
    storage::write(&root.join("projects.json"), &catalog)?;
    if tracked {
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        lock.try_lock_exclusive()?;
        inventory::initialize(&home, &registrations)?;
        assert_eq!(fs::read(home.join("host.lock"))?, b"inventory-v2");
        inventory::load(&home)?;
    }
    if offline {
        let out = cli(&home)
            .args([
                "cutover-workbench",
                "--source",
                &source,
                "--confirm",
                "--json",
            ])
            .output()?;
        ensure!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let (_host, client) = start(&home).await?;
    let status = client.status().await?;
    let loaded = inventory::load(&home)?;
    assert_eq!(loaded.count(), 2);
    assert_eq!(status.projects.len(), 2);
    for project in status.projects {
        let r = project.registration;
        loaded.verify_registration(&json!(r))?;
        assert!(r.data_dir.starts_with(home.join("projects")));
        if r.project_id == "healthy" {
            assert_eq!(
                storage::read::<String>(&r.data_dir.join("proof.json"))?,
                "healthy"
            );
        } else {
            assert_eq!(r.workspace, home.join("unopened"));
        }
    }
    if quarantine {
        let receipt: Value = storage::read(&home.join("host/cutover-v2.json"))?;
        assert_eq!(receipt["quarantine"]["projects"], json!(["ambiguous"]));
        let name = format!("{}.json", storage::digest(b"ambiguous"));
        assert!(!projects.join(&name).exists());
        let saved: Value = storage::read(&home.join("host/quarantined-projects").join(name))?;
        assert_eq!(saved, registrations[1].0);
        assert!(root.join("ambiguous/state/proof.json").is_file());
    }
    Ok(())
}

#[tokio::test]
async fn tracked_startup_cutover() -> Result<()> {
    cutover_home(true, false, false).await
}

#[tokio::test]
async fn tracked_offline_cutover() -> Result<()> {
    cutover_home(true, true, false).await
}

#[tokio::test]
async fn quarantined_cutover_before_tracking() -> Result<()> {
    cutover_home(false, false, true).await
}

#[tokio::test]
async fn quarantined_cutover_after_tracking() -> Result<()> {
    cutover_home(true, false, true).await
}
