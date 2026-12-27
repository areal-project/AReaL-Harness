use super::*;
use crate::server::{self, INVALID_BOT_HTTP, PUBLISHED, RunOptions, tests::SETUP_VAULT};
use std::fs;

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
            let error = boot(root.clone(), false)
                .await
                .err()
                .context("published corrupt schedules")?;
            ensure!(crate::schedule_store::ScheduleStore::corrupt(&error));
            assert!(!dir.join("auth-binding.json").exists());
            assert!(!storage::control_socket(&dir.canonicalize()?)?.exists());
            assert_eq!(storage::read::<Value>(&db)?, "broken");
            fs::remove_file(&db)?;
            let home = dir.canonicalize()?.parent().unwrap().to_owned();
            let lock = storage::open_private(&home.join("host.lock"), true)?;
            fs2::FileExt::try_lock_exclusive(&lock)?;
            crate::workbench_cutover::activate(&home, &lock, false)?;
            drop(lock);
            rusqlite::Connection::open(&db)?.execute_batch("DROP TRIGGER immutable_run_intent")?;
            let error = boot(root.clone(), false)
                .await
                .err()
                .context("published incomplete migration")?;
            ensure!(error.to_string().contains("incomplete schedule migration"));
            assert!(!dir.join("auth-binding.json").exists());
            Ok(())
        })
        .await
}

async fn scenario(schedule: bool, bot: bool, malformed: bool) -> Result<()> {
    let root = Rc::new(tempfile::tempdir()?);
    let home = root.path().canonicalize()?.join("home");
    let init = home.join("host/schedules.init.lock");
    let pending = uuid::Uuid::new_v4().to_string();
    let create = json!({"scopeKind":"global_internal","requestId":uuid::Uuid::new_v4(),"expectedRevision":0,"title":"Paused","objective":"hello","schedule":{"version":1,"rule":{"kind":"once","at":chrono::Utc::now().timestamp()+3600},"misfire":{"kind":"coalesce"},"overlap":"skip"}});
    if schedule {
        let host = server::schedules::tests::fixture(root.path());
        let task = host.schedule_rpc("local", "schedules.create", &create)?;
        host.schedule_rpc("local","schedules.pause",&json!({"taskId":task["taskId"],"requestId":uuid::Uuid::new_v4(),"expectedRevision":task["revision"]}))?;
        host.schedules.store()?.borrow().db.execute("UPDATE meta SET value=json_set(value,'$.projects.project',json_object('suppressed',json('true'),'requestId',?)) WHERE key='controls'", [&pending])?;
        drop(host);
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        crate::workbench_cutover::activate(&home, &lock, false)?;
        fs::remove_file(&init)?;
        fs::create_dir(&init)?;
    }
    if malformed {
        storage::private_dir(&home.join("bots"))?;
        storage::write(&home.join("bots/gateway.json"), &json!("broken"))?;
    }
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = boot(root.clone(), bot).await?;
            let client = f.client().await.with_lifecycle_v2();
            let status: Value = client.call("host.status", json!({})).await?;
            ensure!(status["observationGeneration"] == f.host.identity.generation);
            for (domain, expected) in [("schedules", schedule), ("bots", bot)] {
                assert_eq!(
                    status["degradedDomains"]
                        .as_array()
                        .is_some_and(|d| d.contains(&json!(domain))),
                    expected,
                    "{domain}"
                );
            }
            let bots =
                server::bots::request(&f.host, "bots.read", &json!({"operation":"status"})).await;
            assert_eq!(bots.is_err(), bot);
            if malformed {
                assert_eq!(bots?["configCorrupt"], true);
            }
            if schedule {
                for (method, params) in [
                    ("schedules.list", json!({})),
                    ("schedules.create", create.clone()),
                ] {
                    assert!(f.host.schedule_rpc("local", method, &params).is_err());
                }
                assert!(f.host.schedules.suppressed("project"));
                assert!(f.host.schedules.store().is_err());
                assert!(f.host.schedules.suppress("project", false).is_err());
            }
            browser_project_with_tools(&mut f, "project", true).await;
            let host = &f.host;
            let c = &host.schedules.connections;
            // 夹具只有 Core WebSocket，没有本机监督服务，固定本次服务身份。
            let _guard = host.gate("project")?.write_owned().await;
            host.changed();
            c.ready(host, "project", "service").await?;
            let (s, g, id) = c.shared_identity(host, "project")?;
            for (method, turn) in [
                ("areal/turn/start", "turn"),
                ("areal/side/start", "side-turn"),
            ] {
                let reply = c
                    .remote_request(
                        host,
                        "project",
                        (&s, &g, &id),
                        method,
                        json!({"threadId":"thread","requestId":uuid::Uuid::new_v4()}),
                    )
                    .await?;
                assert_eq!(reply["turn"]["id"], turn);
            }

            Ok::<_, anyhow::Error>(())
        })
        .await?;
    if schedule {
        fs::remove_dir(&init)?;
    }
    if schedule || bot {
        tokio::task::LocalSet::new()
            .run_until(async {
                let f = boot(root, false).await?;
                let status: Value = f
                    .client()
                    .await
                    .with_lifecycle_v2()
                    .call("host.status", json!({}))
                    .await?;
                ensure!(status["observationGeneration"] == f.host.identity.generation);
                ensure!(
                    status["degradedDomains"].is_null(),
                    "repair left degraded domains"
                );
                if schedule {
                    let list = f.host.schedule_rpc("local", "schedules.list", &json!({}))?;
                    assert_eq!(list["tasks"].as_array().unwrap().len(), 1);
                    assert_eq!(list["tasks"][0]["paused"], true);
                    assert_eq!(list["tasks"][0]["runs"], json!([]));
                    assert!(f.host.schedules.pending_request("project", &pending));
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
