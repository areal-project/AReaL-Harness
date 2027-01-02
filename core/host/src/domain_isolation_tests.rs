use super::*;
use crate::server::{self, INVALID_BOT_HTTP, PUBLISHED, RunOptions, tests::SETUP_VAULT};

async fn boot(root: Rc<tempfile::TempDir>, bot: bool) -> Result<Fixture> {
    let home = root.path().canonicalize()?.join("home");
    let options = RunOptions {
        home: home.clone(),
        bin_dir: std::env::current_exe()?.parent().unwrap().into(),
    };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut server = tokio::task::spawn_local(SETUP_VAULT.scope(
        home,
        INVALID_BOT_HTTP.scope(bot, PUBLISHED.scope(tx, server::run_local(options))),
    ));
    let host = tokio::select! {
        result = &mut server => {result??; anyhow::bail!("Host exited before publication")},
        Some(host) = rx.recv() => host,
    };
    // 每代运行在独立 LocalSet 上，离开作用域同步释放整个 Host 及连接。
    drop(server);
    Ok(Fixture {
        _root: root,
        host,
        tasks: JoinSet::new(),
    })
}

#[tokio::test]
async fn db_before_cutover() -> Result<()> {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = Rc::new(tempfile::tempdir()?);
            let dir = root.path().join("home/host");
            storage::private_dir(&dir)?;
            let db = dir.join("schedules.db");
            storage::write(&db, &json!("broken"))?;
            let f = boot(root.clone(), false).await?;
            assert!(f.host.schedules.store().is_err());
            assert!(
                lifecycle(&f).await?["degradedDomains"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("schedules"))
            );
            assert_eq!(storage::read::<Value>(&db)?, "broken");
            assert!(dir.join("host.db").is_file());
            Ok(())
        })
        .await
}

async fn lifecycle(f: &Fixture) -> Result<Value> {
    let client = f.client().await.with_lifecycle_v2();
    let status: Value = client.call("host.status", json!({})).await?;
    ensure!(status["observationGeneration"] == f.host.identity.generation);
    Ok(status)
}

async fn rpc(socket: &mut ClientSocket, method: &str, params: Value, context: Value) -> Value {
    let mut request = json!({"version":1,"id":method,"method":method,"params":params});
    if !context.is_null() {
        request["context"] = context;
    }
    if matches!(method, "bots.command" | "session.send") {
        request["commandId"] = json!(uuid::Uuid::new_v4());
    }
    write(socket, request).await;
    loop {
        let reply = read(socket).await;
        if reply["id"] == method {
            return reply;
        }
    }
}

async fn exercise_sessions(f: &mut Fixture, socket: &mut ClientSocket) -> Result<()> {
    browser_project_with_tools(f, "project", true).await;
    // 夹具没有本机监督服务，固定模拟 Core 的代际，等待共享连接就绪。
    let _guard = f.host.gate("project")?.write_owned().await;
    f.host.changed();
    f.host
        .schedules
        .connections
        .ready(&f.host, "project", "service")
        .await?;
    let generation = &f.host.identity.generation;
    let context = json!({"projectId":"project","gatewayGeneration":generation,"serviceGeneration":"service","grantRevision":0});
    let chat = rpc(
        socket,
        "session.send",
        json!({"threadId":"thread","text":"hello","expectedConfigRevision":4}),
        context,
    )
    .await;
    ensure!(chat["result"]["turnId"] == "turn", "{chat}");
    let side_params = || json!({"expectedGeneration":generation,"projectId":"project","sourceThreadId":"thread","requestId":uuid::Uuid::new_v4()});
    let mut start = side_params();
    start["text"] = json!("question");
    let side = rpc(socket, "side.start", start, Value::Null).await;
    ensure!(side["result"]["turnId"] == "side-turn", "{side}");
    let created = rpc(socket, "side.create", side_params(), Value::Null).await;
    ensure!(created["result"]["threadId"] == "side-exec", "{created}");
    let close = json!({"expectedGeneration":generation,"projectId":"project","threadId":created["result"]["threadId"],"requestId":uuid::Uuid::new_v4()});
    let closed = rpc(socket, "side.close", close, Value::Null).await;
    ensure!(closed["result"]["cleanupConfirmed"] == true, "{closed}");
    Ok(())
}

async fn scenario(schedule: bool, bot: bool, malformed: bool) -> Result<()> {
    let root = Rc::new(tempfile::tempdir()?);
    let home = root.path().canonicalize()?.join("home");

    let pending = uuid::Uuid::new_v4().to_string();
    let create = json!({"scopeKind":"global_internal","requestId":uuid::Uuid::new_v4(),"expectedRevision":0,"title":"Paused","objective":"hello","schedule":{"version":1,"rule":{"kind":"once","at":chrono::Utc::now().timestamp()+3600},"misfire":{"kind":"coalesce"},"overlap":"skip"}});
    let mut executed = None;
    if schedule {
        let host = server::schedules::tests::fixture(root.path());
        let task = host.schedule_rpc("local", "schedules.create", &create)?;
        host.schedule_rpc("local","schedules.pause",&json!({"taskId":task["taskId"],"requestId":uuid::Uuid::new_v4(),"expectedRevision":task["revision"]}))?;
        // 故障前完成一次真实的时隙认领和派发，用回执结算，避免访问模型服务。
        let mut due = create.clone();
        due["requestId"] = json!(uuid::Uuid::new_v4());
        due["title"] = json!("Due");
        let now = chrono::Utc::now().timestamp_millis();
        due["schedule"]["rule"]["at"] = json!(now / 1000);
        let once = host.schedule_rpc("local", "schedules.create", &due)?;
        let (runs, _) = server::schedules::cycle(&host)?;
        assert_eq!(runs.len(), 1);
        let mut store = host.schedules.store()?.borrow_mut();
        let attempt = store.dispatch(&runs[0], now)?.context("missing dispatch")?;
        store.observe(
            &attempt,
            crate::schedule_store::Observation::Completed(&Default::default()),
            now,
        )?;
        drop(store);
        executed = Some((once["taskId"].clone(), runs[0].clone()));
        host.schedules.store()?.borrow().db.execute("UPDATE meta SET value=json_set(value,'$.projects.project',json_object('suppressed',json('true'),'requestId',?)) WHERE key='controls'", [&pending])?;
        drop(host);
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        crate::host_db::activate(&home, &lock)?;
        crate::host_db::open(&home.join("host"))?
            .execute_batch("ALTER TABLE meta RENAME TO isolated_meta")?;
    }
    if malformed {
        storage::private_dir(&home.join("bots"))?;
        storage::write(&home.join("bots/gateway.json"), &json!("broken"))?;
    }
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = boot(root.clone(), bot).await?;
            let status = lifecycle(&f).await?;

            let domains = status["degradedDomains"].as_array();
            let degraded = |name: &str| domains.is_some_and(|d| d.contains(&json!(name)));
            assert_eq!(degraded("schedules"), schedule);
            assert_eq!(degraded("bots"), bot);
            let mut socket = browser_socket(&f.local_ticket(ELECTRON_ORIGIN)?).await;
            let bots = rpc(
                &mut socket,
                "bots.read",
                json!({"operation":"status"}),
                Value::Null,
            )
            .await;
            if bot {
                assert_eq!(bots["error"]["code"], "botsUnavailable", "{bots}");
                let command = rpc(
                    &mut socket,
                    "bots.command",
                    json!({"operation":"configureGateway","gatewayUrl":"https://example.com"}),
                    Value::Null,
                )
                .await;
                assert_eq!(command["error"]["code"], "botsUnavailable", "{command}");
                ensure!(command["error"]["submissionUnknown"] == false, "{command}");
            } else {
                assert!(bots["result"].is_object(), "{bots}");
                if malformed {
                    assert_eq!(bots["result"]["configCorrupt"], true, "{bots}");
                }
            }
            if schedule {
                for (method, params) in [
                    ("schedules.list", json!({})),
                    ("schedules.create", create.clone()),
                ] {
                    let reply = rpc(&mut socket, method, params, Value::Null).await;
                    assert_eq!(reply["error"]["code"], "scheduleHostUnavailable", "{reply}");
                }
                let client = f.client().await.with_lifecycle_v2();
                let stop = client
                    .stop(
                        &uuid::Uuid::new_v4().to_string(),
                        &f.host.identity.generation,
                        crate::StopStrategy::IfIdle,
                    )
                    .await?;
                assert_eq!(stop["state"], "blocked", "{stop}");
                f.host.admission()?;
                // 空配置必须到达地址校验，不能被停机屏障拦下，也不会启动子进程。
                let relay = f
                    .host
                    .gateway
                    .local_relay
                    .start(&home, &f.host.bin, &json!({}), None)
                    .await
                    .unwrap_err();
                ensure!(relay.to_string() == "local Relay origin missing", "{relay}");
                assert!(f.host.schedules.suppressed("project"));
                assert!(f.host.schedules.store().is_err());
                assert!(f.host.schedules.suppress("project", false).is_err());
            }
            exercise_sessions(&mut f, &mut socket).await?;
            Ok::<_, anyhow::Error>(())
        })
        .await?;
    if schedule {
        crate::host_db::open(&home.join("host"))?
            .execute_batch("ALTER TABLE isolated_meta RENAME TO meta")?;
    }
    if schedule || bot {
        tokio::task::LocalSet::new()
            .run_until(async {
                let f = boot(root, false).await?;
                let status = lifecycle(&f).await?;
                ensure!(status["degradedDomains"].is_null());
                if schedule {
                    let (task, run) = executed.unwrap();
                    assert!(server::schedules::cycle(&f.host)?.0.is_empty());
                    let mut socket = browser_socket(&f.local_ticket(ELECTRON_ORIGIN)?).await;
                    let list = rpc(&mut socket, "schedules.list", json!({}), Value::Null).await;
                    let tasks = list["result"]["tasks"]
                        .as_array()
                        .context("missing tasks")?;
                    assert_eq!(tasks.len(), 2);
                    let paused = tasks.iter().find(|t| t["title"] == "Paused").unwrap();
                    assert_eq!(paused["paused"], true);
                    assert_eq!(paused["runs"], json!([]));
                    // 列表只展示最近一次运行，必须查详情才能发现重复派发。
                    let detail = rpc(
                        &mut socket,
                        "schedules.read",
                        json!({"taskId":task}),
                        Value::Null,
                    )
                    .await;
                    let once = &detail["result"]["task"];
                    ensure!(
                        once["paused"] == false && once["nextRunAt"].is_null(),
                        "{detail}"
                    );
                    let runs = once["runs"].as_array().context("missing runs")?;
                    assert_eq!(runs.len(), 1);
                    assert_eq!(runs[0]["runId"], run);
                    assert_eq!(runs[0]["status"], "completed");
                    assert!(!f.host.schedules.pending_request("project", &pending));
                    assert!(!f.host.schedules.has_request("project"));
                    assert!(f.host.receipt(&pending)?.is_none());
                    assert!(f.host.schedules.suppressed("project"));
                }
                Ok::<_, anyhow::Error>(())
            })
            .await?;
    }
    Ok(())
}
#[tokio::test]
async fn db_after_cutover() -> Result<()> {
    scenario(true, false, false).await
}

#[tokio::test]
async fn damaged_schedule_upgrade_can_be_repaired_offline() -> Result<()> {
    let root = Rc::new(tempfile::tempdir()?);
    let home = root.path().canonicalize()?.join("home");
    let dir = home.join("host");
    crate::host_db::open(&dir)?.execute_batch(
        "DELETE FROM meta WHERE key='schedules_feature_version';
         DROP TABLE scheduled_task_runs;
         DROP TABLE schedule_postbacks;
         CREATE TABLE schedule_postbacks(stale TEXT);",
    )?;
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = boot(root.clone(), false).await?;
            assert_eq!(
                lifecycle(&f).await?["degradedDomains"],
                json!(["schedules"])
            );
            assert!(f.host.schedules.store().is_err());
            Ok::<_, anyhow::Error>(())
        })
        .await?;
    let status = crate::offline_status(&home, None)?;
    let digest = status["scopes"]["db"]["sha256"]
        .as_str()
        .context("missing digest")?;
    crate::repair(&home, "db", digest, true)?;
    let db = crate::host_db::open(&dir)?;
    db.prepare("SELECT injected_turn_id FROM schedule_postbacks")?;
    assert_eq!(
        db.query_row(
            "SELECT value FROM meta WHERE key='schedules_feature_version'",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "2"
    );
    Ok(())
}

#[tokio::test]
async fn bot_http_loader() -> Result<()> {
    scenario(false, true, false).await
}
#[tokio::test]
async fn combined() -> Result<()> {
    scenario(true, true, false).await
}
#[tokio::test]
async fn malformed_config() -> Result<()> {
    scenario(false, false, true).await
}
