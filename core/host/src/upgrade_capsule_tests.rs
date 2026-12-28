//! 每次正式发布后整体替换这一代夹具。在发布标签的空目录登记 CLI 项目并完成
//! workbench 切换，用离线模型完成一轮对话，再创建绑定该会话的间隔任务。
//! 仅保留合成配置、会话、已提交的切换记录和 SQLite 文本导出（含三个 PRAGMA）。
//! 将路径及其绑定摘要统一匿名化，移除机器相关的锁、文件清单和物理标识。
//! 更新清单中的发布标签、提交、状态版本和各文件 SHA-256，再核对两次读取结果。
use super::*;
use crate::workbench_cutover;
use areal_config::{ConfigInputs, ModelProtocolConfig, SessionCatalog, load_config};
use areal_engine::{Engine, Limits, model::UnconfiguredModel};
use std::{fs, sync::Arc};

fn snapshot() -> Result<BTreeMap<String, Vec<u8>>> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/upgrade-capsule");
    fs::read_dir(dir)?
        .map(|entry| {
            let entry = entry?;
            ensure!(entry.file_type()?.is_file());
            Ok((
                entry.file_name().into_string().unwrap(),
                fs::read(entry.path())?,
            ))
        })
        .collect()
}

#[tokio::test]
async fn upgrade_capsule_survives_two_cold_opens() -> Result<()> {
    let files = snapshot()?;
    let manifest: Value = serde_json::from_slice(&files["capsule-manifest.json"])?;
    assert_eq!(manifest["sourceRelease"], "v0.1.40");
    assert_eq!(manifest["stateVersion"], 17);
    assert_eq!(manifest["rollingPolicy"], "1-generation");
    let hashes: BTreeMap<_, _> = files
        .iter()
        .filter(|(name, _)| *name != "capsule-manifest.json")
        .map(|(name, bytes)| (name, storage::digest(bytes)))
        .collect();
    assert_eq!(manifest["sha256"], json!(hashes));
    let record: Value = serde_json::from_slice(&files["session.json"])?;
    assert_eq!(record["version"], manifest["stateVersion"]);
    let thread = &record["thread"];
    assert_eq!(thread["cliVersion"], "0.1.40");
    let id = thread["id"].as_str().unwrap();
    Uuid::parse_str(id)?;
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let home = root.join("home");
    let host_dir = home.join("host");
    let data = home.join("data");
    storage::private_dir(&host_dir)?;
    storage::private_dir(&data)?;
    for name in [
        "cutover-plan-v2.json",
        "cutover-v2.json",
        "workbench-identities-v2.json",
    ] {
        let mut file = storage::open_private(&host_dir.join(name), true)?;
        std::io::Write::write_all(&mut file, &files[name])?;
    }
    let config = home.join("config.toml");
    fs::write(&config, &files["config.toml"])?;
    let session = data.join(format!("{id}.json"));
    fs::write(&session, &files["session.json"])?;
    // 只还原发布版导出，不能在这里使用当前 schema 或让新版初始化空库。
    rusqlite::Connection::open(host_dir.join("schedules.db"))?
        .execute_batch(std::str::from_utf8(&files["schedules.sql"])?)?;

    for _ in 0..2 {
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        fs2::FileExt::try_lock_exclusive(&lock)?;
        assert!(!workbench_cutover::activate(&home, &lock, false)?);
        let routes = workbench_cutover::startup(&home)?;
        assert_eq!(routes.len(), 1);
        let registration = &routes["project"].1;
        assert_eq!(registration.workspace, Path::new("/workspace"));
        assert_eq!(registration.data_dir, Path::new("/state"));
        let host = tests::fixture_with_schedules(&root, Schedules::after_cutover);
        assert_eq!(host.schedules.store()?.borrow().demand()?, (2, true));
        // 用发布版登记校验绑定。合成路径只参与身份比较，磁盘读写始终在临时目录。
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration = registration.clone();
        let list = host.schedule_rpc("local", "schedules.list", &json!({}))?;
        assert_eq!(list["warnings"], json!([]));
        let task = "4cbc9862-adf8-45c7-9b61-e735903b562d";
        assert_eq!(
            list["tasks"],
            json!([{
                "taskId": task, "projectId":"project", "scopeKind":"project", "revision":1,
                "title":"Check report", "objective":"Summarize checks", "threadId":id,
                "schedule":{"version":1,"rule":{"kind":"interval","anchorAt":1800000000,
                    "intervalSeconds":3600},"misfire":{"kind":"coalesce"},"overlap":"skip"},
                "paused":false,"healthState":"healthy","healthReason":null,"sourceThreadId":null,
                "nextRunAt":1800000000,"importBlocked":false,"tokenBudget":200000,"maxTurns":20,
                "maxActiveSeconds":600,"remainingBudget":200000,"tokensUsed":0,"reservedTokens":0,
                "deleteRequested":false,"runs":[]
            }])
        );
        let receipt = host.schedule_rpc(
            "local",
            "schedules.receipt",
            &json!({
                "method":"create", "requestId":"ee5f7bc9-30a5-4e1e-b625-91026e513f44"
            }),
        )?;
        assert_eq!(
            receipt,
            json!({"taskId": task, "revision":1, "status":"completed"})
        );

        let settings = load_config(&ConfigInputs {
            cwd: root.clone(),
            homedir: Some(root.clone()),
            config_file: Some(config.clone()),
            ..Default::default()
        })?;
        assert_eq!(settings.model.provider, "example");
        assert_eq!(settings.model.name, "reader");
        assert_eq!(settings.model.protocol, ModelProtocolConfig::Responses);
        assert_eq!(
            settings.model.endpoint,
            "https://model.invalid/v1/responses"
        );
        assert_eq!(settings.model.max_output_tokens, Some(8192));
        assert_eq!(settings.session_catalog, SessionCatalog::SqliteLazy);
        let limits = Limits {
            session_catalog: settings.session_catalog,
            ..Default::default()
        };
        let engine = Engine::open(&data, Arc::new(UnconfiguredModel), limits)?;
        let restored = engine.read(id, true).await?;
        engine.shutdown().await;
        assert_eq!(&serde_json::to_value(restored)?, thread);
        assert_eq!(fs::read(&session)?, files["session.json"]);
        assert_eq!(fs::read(&config)?, files["config.toml"]);
    }
    assert_eq!(snapshot()?, files);
    Ok(())
}
