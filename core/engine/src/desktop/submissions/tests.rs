use super::*;
use crate::model::{Message, Model, ModelStream};
use async_trait::async_trait;
mod concurrent_creation;
mod side_cost;

struct Idle;
#[async_trait]
impl Model for Idle {
    fn name(&self) -> &str {
        "creation-recovery"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        Ok(Box::pin(futures_util::stream::empty()))
    }
}
struct Host;
#[async_trait]
impl crate::tools::DynamicToolHost for Host {
    fn id(&self) -> &str {
        "creation-recovery-host"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        unreachable!("creation recovery must not execute a model or tool")
    }
}
fn open(root: &Path) -> Arc<Engine> {
    Engine::open(root, Arc::new(Idle), Limits::default()).unwrap()
}
fn request(binding: &CreationAdmission) -> ThreadStart {
    serde_json::from_value(json!({"requestId":"original-create","creationAdmission":binding}))
        .unwrap()
}

#[tokio::test]
async fn thread_creation_after_snapshot_rename_preserves_one_poisoned_receipt() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    engine
        .store
        .set_fork_fault(crate::store::ForkFault::AfterPersistError);
    assert!(matches!(
        engine
            .create_configured("owner".into(), request(&binding), Arc::new(Host))
            .await,
        Err(Error::OperationOutcome(_))
    ));
    let threads = engine.list(None, 100, None).await.unwrap().0;
    assert_eq!(threads.len(), 1, "rename 后不能从运行中目录丢弃原 UUID");
    let id = &threads[0].id;
    assert!(
        engine
            .raw_cell(id)
            .await
            .unwrap()
            .state
            .lock()
            .await
            .poisoned
    );
    let original = engine
        .find_request("owner", "original-create")
        .await
        .unwrap();
    assert!(
        original["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["result"]["threadId"] == *id),
        "{original}"
    );
    assert!(
        engine
            .create_configured("owner".into(), request(&binding), Arc::new(Host))
            .await
            .is_err()
    );
    assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 1);
    engine.shutdown().await;
    drop(engine);
    let reopened = open(root.path());
    assert_eq!(&reopened.list(None, 100, None).await.unwrap().0[0].id, id);
    reopened.shutdown().await;
}

#[tokio::test]
async fn an_error_after_durable_admission_never_becomes_a_rejection() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    let mut invalid = request(&binding);
    invalid.cwd = Some("relative-path".into());
    let error = engine
        .create_configured("owner".into(), invalid, Arc::new(Host))
        .await
        .unwrap_err();
    let Error::OperationOutcome(error) = error else {
        panic!("admitted errors must retain original admission")
    };
    assert_eq!(json!(error)["outcome"]["kind"], "admitted");
    engine.shutdown().await;
    drop(engine);
    let engine = open(root.path());
    let result = engine
        .resolve_creation_admission("owner", "original-create", binding)
        .await
        .unwrap();
    assert_eq!(result["creationAdmission"]["status"], "admitted");
    assert_eq!(result["data"][0]["state"], "unknown");
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    engine.shutdown().await;
}

#[tokio::test]
async fn stopped_creation_reports_original_receipts_before_rejecting_new_keys() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    let original = request(&binding);
    let thread = engine
        .create_configured("owner".into(), original.clone(), Arc::new(Host))
        .await
        .unwrap();
    let mut uncertain = request(&binding);
    uncertain.request_id = "uncertain".into();
    uncertain.cwd = Some("relative".into());
    assert!(matches!(
        engine
            .create_configured("owner".into(), uncertain.clone(), Arc::new(Host))
            .await,
        Err(Error::OperationOutcome(_))
    ));
    engine.shutdown().await;
    let retry = engine
        .create_configured("owner".into(), original, Arc::new(Host))
        .await
        .unwrap();
    assert_eq!(retry.id, thread.id);
    let error = engine
        .create_configured("owner".into(), uncertain, Arc::new(Host))
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::OperationOutcome(ref outcome) if json!(outcome)["outcome"]["kind"] == "admitted"),
        "{error}"
    );
    let mut new = request(&binding);
    new.request_id = "never-admitted".into();
    let error = engine
        .create_configured("owner".into(), new, Arc::new(Host))
        .await
        .unwrap_err();
    assert!(matches!(error, Error::Rejected(inner) if matches!(*inner, Error::Closed)));
    assert_eq!(
        engine
            .find_request("owner", "never-admitted")
            .await
            .unwrap()["data"],
        json!([])
    );
}

#[tokio::test]
async fn a_failed_directory_sync_after_replacement_recovers_as_unknown() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    // 用真实原子替换后的故障构造“不知道是否已发布”的磁盘图像。
    let mut journal = engine.desktop.submissions.entries.lock().await;
    journal.entries.insert(
        digest(&("owner", "areal/thread/start", "original-create")).unwrap(),
        Submission {
            identity: "owner".into(),
            request_id: "original-create".into(),
            method: "areal/thread/start".into(),
            digest: digest(&request(&binding)).unwrap(),
            state: "accepted".into(),
            response: None,
            target: Some(OperationTarget::Project),
        },
    );
    let bytes = serde_json::to_vec(&*journal).unwrap();
    drop(journal);
    assert!(
        crate::store::write_metadata_after_replace(
            &root.path().join("desktop"),
            "submissions",
            &bytes,
            || anyhow::bail!("injected directory fsync failure")
        )
        .is_err()
    );
    engine.shutdown().await;
    drop(engine);
    let engine = open(root.path());
    let result = engine
        .resolve_creation_admission("owner", "original-create", binding)
        .await
        .unwrap();
    assert_eq!(result["creationAdmission"]["status"], "admitted");
    assert_eq!(result["data"][0]["state"], "unknown");
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    engine.shutdown().await;
}

#[tokio::test]
async fn live_absence_and_changed_coverage_remain_unknown() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    let live = engine
        .resolve_creation_admission("owner", "original-create", binding.clone())
        .await
        .unwrap();
    assert_eq!(live["creationAdmission"]["status"], "unconfirmed");
    assert!(live["data"].as_array().unwrap().is_empty());
    engine.shutdown().await;
    drop(engine);
    let engine = open(root.path());
    let known = engine
        .resolve_creation_admission("owner", "original-create", binding.clone())
        .await
        .unwrap();
    assert_eq!(known["creationAdmission"]["status"], "notAdmitted");
    assert_eq!(
        engine
            .resolve_creation_admission("other-owner", "original-create", binding.clone())
            .await
            .unwrap()["creationAdmission"]["status"],
        "unconfirmed"
    );
    let mut foreign = binding.clone();
    foreign.journal_epoch = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        engine
            .resolve_creation_admission("owner", "original-create", foreign)
            .await
            .unwrap()["creationAdmission"]["status"],
        "unconfirmed"
    );
    assert!(matches!(
        engine
            .create_configured("owner".into(), request(&binding), Arc::new(Host))
            .await,
        Err(Error::Rejected(_))
    ));
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    let legacy = engine
        .find_request("owner", "legacy-without-binding")
        .await
        .unwrap();
    assert!(legacy["data"].as_array().unwrap().is_empty());
    assert!(legacy.get("creationAdmission").is_none());
    engine.shutdown().await;
}

#[tokio::test]
async fn failed_admission_persistence_runs_no_creation_and_keeps_unknown() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    let path = root.path().join("desktop/submissions.json");
    let saved = root.path().join("desktop/saved-journal");
    std::fs::rename(&path, &saved).unwrap();
    std::fs::create_dir(&path).unwrap();
    let error = engine
        .create_configured("owner".into(), request(&binding), Arc::new(Host))
        .await
        .unwrap_err();
    let Error::OperationOutcome(error) = error else {
        panic!("expected uncertain publication")
    };
    assert_eq!(json!(error)["outcome"]["kind"], "unconfirmed");
    assert_eq!(
        engine
            .resolve_creation_admission("owner", "original-create", binding.clone())
            .await
            .unwrap()["creationAdmission"]["status"],
        "unconfirmed"
    );
    assert!(
        engine
            .create_configured("owner".into(), request(&binding), Arc::new(Host))
            .await
            .is_err()
    );
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    engine.shutdown().await;
    drop(engine);
    std::fs::remove_dir(&path).unwrap();
    std::fs::rename(&saved, &path).unwrap();
    let engine = open(root.path());
    assert_eq!(
        engine
            .resolve_creation_admission("owner", "original-create", binding)
            .await
            .unwrap()["creationAdmission"]["status"],
        "notAdmitted"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn capacity_preserves_legacy_keys_and_rejects_before_creation() {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join("desktop")).unwrap();
    let entries: BTreeMap<_, _> = (0..4096).map(|i| (format!("old-{i}"), json!({
        "identity":"owner","requestId":format!("old-{i}"),"method":"areal/provider/upsert",
        "digest":"legacy","state":"completed","response":{"result":{"saved":true}}
    }))).collect();
    let path = root.path().join("desktop/submissions.json");
    std::fs::write(&path, serde_json::to_vec(&entries).unwrap()).unwrap();
    let engine = open(root.path());
    let binding = engine.creation_admission("owner").await;
    assert!(matches!(
        engine
            .create_configured("owner".into(), request(&binding), Arc::new(Host))
            .await,
        Err(Error::Rejected(_))
    ));
    assert_eq!(
        engine.management_receipts("owner", "old-0").await["data"][0]["status"],
        "completed"
    );
    assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
    engine.shutdown().await;
    drop(engine);
    let mut journal: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(journal["entries"].as_object().unwrap().len(), 4096);
    let engine = open(root.path());
    assert_eq!(
        engine.creation_admission("owner").await.journal_epoch,
        binding.journal_epoch
    );
    assert_ne!(
        engine.creation_admission("owner").await.core_instance_id,
        binding.core_instance_id
    );
    engine.shutdown().await;
    drop(engine);
    journal["version"] = json!(99);
    std::fs::write(&path, serde_json::to_vec(&journal).unwrap()).unwrap();
    assert!(Engine::open(root.path(), Arc::new(Idle), Limits::default()).is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn sigkill_windows_preserve_original_admission_without_replay() {
    #[cfg(not(target_os = "macos"))]
    use std::os::unix::process::ExitStatusExt;
    for point in [
        "beforeAdmission",
        "afterAdmission",
        "afterSnapshot",
        "afterCompletion",
    ] {
        let root = tempfile::tempdir().unwrap();
        let executable = std::env::current_exe().unwrap();
        #[cfg(target_os = "macos")]
        let mut command = {
            // 与本机服务启动契约相同，由受信 Python 保持实际父进程身份。
            // 只接受工作进程真实的 SIGKILL；下面的 binding 检查仍证明已进入夹具。
            let mut command = std::process::Command::new("/usr/bin/python3");
            command.args([
                "-I",
                "-c",
                "import signal, subprocess, sys; code = subprocess.call(sys.argv[1:]); sys.exit(0 if code == -signal.SIGKILL else 1)",
            ]);
            command.arg(&executable);
            command
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = std::process::Command::new(executable);
        let status = command
            .args([
                "--exact",
                "desktop::submissions::tests::creation_crash_worker",
                "--ignored",
            ])
            .env("AREAL_CREATION_CRASH_ROOT", root.path())
            .env("AREAL_CREATION_CRASH_POINT", point)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        #[cfg(target_os = "macos")]
        assert!(status.success(), "{point}");
        #[cfg(not(target_os = "macos"))]
        assert_eq!(status.signal(), Some(libc::SIGKILL), "{point}");
        let binding: CreationAdmission = serde_json::from_slice(
            &std::fs::read(root.path().join("desktop/test-binding.json")).unwrap(),
        )
        .unwrap();
        let engine = open(root.path());
        let result = engine
            .resolve_creation_admission("owner", "original-create", binding.clone())
            .await
            .unwrap();
        let expected = if point == "beforeAdmission" {
            "notAdmitted"
        } else {
            "admitted"
        };
        assert_eq!(result["creationAdmission"]["status"], expected, "{point}");
        let created = matches!(point, "afterSnapshot" | "afterCompletion");
        if created {
            assert_eq!(result["data"].as_array().unwrap().len(), 1, "{point}");
            assert_eq!(result["data"][0]["status"], "completed", "{point}");
            let thread_id = result["data"][0]["result"]["threadId"].as_str().unwrap();
            let saved = engine.read(thread_id, true).await.unwrap();
            assert_eq!(saved.turns.len(), 1, "{point}");
            assert_eq!(
                result["data"][0]["result"]["turnId"], saved.turns[0].id,
                "{point}"
            );
        } else if point == "afterAdmission" {
            assert_eq!(result["data"][0]["state"], "unknown");
            assert_eq!(result["data"][0]["status"], "admitted");
        }
        assert!(
            engine
                .create_configured("owner".into(), request(&binding), Arc::new(Host))
                .await
                .is_err(),
            "stale original must not execute at {point}"
        );
        if point != "beforeAdmission" {
            let rebound = engine.creation_admission("owner").await;
            assert!(
                engine
                    .create_configured("owner".into(), request(&rebound), Arc::new(Host))
                    .await
                    .is_err(),
                "same ID cannot be rebound at {point}"
            );
        }
        assert_eq!(
            engine.list(None, 100, None).await.unwrap().0.len(),
            usize::from(created),
            "{point}"
        );
        engine.shutdown().await;
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "isolated SIGKILL worker, executed by sigkill_windows_preserve_original_admission_without_replay"]
async fn creation_crash_worker() {
    let root = std::path::PathBuf::from(std::env::var("AREAL_CREATION_CRASH_ROOT").unwrap());
    let engine = open(&root);
    let binding = engine.creation_admission("owner").await;
    engine
        .store
        .save_metadata("test-binding", &binding)
        .await
        .unwrap();
    *engine.desktop.submissions.crash_point.lock().unwrap() =
        Some(std::env::var("AREAL_CREATION_CRASH_POINT").unwrap());
    let mut input = request(&binding);
    input.first_input = Some(vec![areal_protocol::Input::text(
        "first message before crash",
    )]);
    engine
        .create_configured("owner".into(), input, Arc::new(Host))
        .await
        .unwrap();
    panic!("requested crash point was not reached");
}

#[tokio::test]
async fn task_directory_preparation_is_bound_to_original_creation() {
    let store = tempfile::tempdir().unwrap();
    let engine = open(store.path());
    let workspace = std::path::PathBuf::from(engine.default_cwd())
        .canonicalize()
        .unwrap();
    let target = tempfile::Builder::new()
        .prefix("areal-task-cwd-")
        .tempdir_in(&workspace)
        .unwrap();
    std::fs::remove_dir(target.path()).unwrap();
    let binding = engine.creation_admission("owner").await;
    let mut input = request(&binding);
    let before = serde_json::to_value(&input).unwrap();
    input.prepare_task_directory = Some(false);
    assert_eq!(
        serde_json::to_value(&input).unwrap(),
        before,
        "old request digests stay unchanged"
    );
    input.prepare_task_directory = Some(true);
    input.cwd = Some(target.path().to_string_lossy().into_owned());
    let created = engine
        .create_configured("owner".into(), input.clone(), Arc::new(Host))
        .await
        .unwrap();
    assert!(target.path().is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(target.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
    std::fs::remove_dir(target.path()).unwrap();
    let original = engine
        .create_configured("owner".into(), input, Arc::new(Host))
        .await
        .unwrap();
    assert_eq!(original.id, created.id);
    assert!(
        !target.path().exists(),
        "reading the original creation cannot repeat mkdir"
    );
    let mut ordinary = request(&binding);
    ordinary.request_id = "ordinary-create".into();
    ordinary.cwd = Some(target.path().to_string_lossy().into_owned());
    engine
        .create_configured("owner".into(), ordinary, Arc::new(Host))
        .await
        .unwrap();
    assert!(
        !target.path().exists(),
        "ordinary thread starts never create directories"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn one_rtt_create_with_first_input_records_last_accepted_model_and_notifies_catalog() {
    let store = tempfile::tempdir().unwrap();
    let engine = open(store.path());
    let mut catalog_events = engine.subscribe_model_catalog();
    let binding = engine.creation_admission("owner").await;
    let mut input = request(&binding);
    input.first_input = Some(vec![areal_protocol::Input::text("hello 1-rtt model")]);
    let created = engine
        .create_configured("owner".into(), input, Arc::new(Host))
        .await
        .unwrap();
    let stored = engine.read(&created.id, false).await.unwrap();
    let accepted = stored
        .desktop
        .as_ref()
        .and_then(|d| d.last_accepted_model.as_ref())
        .expect("1-RTT create(first_input) must persist last_accepted_model");
    assert!(!accepted.model_id.is_empty());
    assert!(accepted.accepted_at > 0);
    let event = catalog_events
        .try_recv()
        .expect("1-RTT create(first_input) must emit areal/model/catalogChanged");
    assert_eq!(event["method"], "areal/model/catalogChanged");
    let catalog = engine.model_catalog().await;
    assert_eq!(
        catalog["lastAcceptedModel"]["acceptedAt"],
        accepted.accepted_at
    );
    assert_eq!(catalog["lastAcceptedModel"]["modelId"], accepted.model_id);
    engine.shutdown().await;
}

#[tokio::test]
async fn one_rtt_create_with_first_input_after_persist_error_keeps_catalog_and_event_consistent() {
    let store = tempfile::tempdir().unwrap();
    let engine = open(store.path());
    let mut catalog_events = engine.subscribe_model_catalog();
    let binding = engine.creation_admission("owner").await;
    engine
        .store
        .set_fork_fault(crate::store::ForkFault::AfterPersistError);
    let mut input = request(&binding);
    input.first_input = Some(vec![areal_protocol::Input::text(
        "hello 1-rtt after persist error",
    )]);
    assert!(matches!(
        engine
            .create_configured("owner".into(), input, Arc::new(Host))
            .await,
        Err(Error::OperationOutcome(_))
    ));
    let threads = engine.list(None, 100, None).await.unwrap().0;
    assert_eq!(threads.len(), 1);
    let id = &threads[0].id;
    let cell = engine.raw_cell(id).await.unwrap();
    let accepted = {
        let state = cell.state.lock().await;
        assert!(state.poisoned, "recovered thread must remain poisoned");
        state
            .thread
            .desktop
            .as_ref()
            .and_then(|d| d.last_accepted_model.clone())
            .expect("AfterPersistError snapshot must preserve persisted last_accepted_model")
    };
    assert!(!accepted.model_id.is_empty());
    assert!(accepted.accepted_at > 0);
    let event = catalog_events
        .try_recv()
        .expect("recovering a persisted last_accepted_model must emit areal/model/catalogChanged");
    assert_eq!(event["method"], "areal/model/catalogChanged");
    let catalog = engine.model_catalog().await;
    assert_eq!(
        catalog["lastAcceptedModel"]["acceptedAt"],
        accepted.accepted_at
    );
    assert_eq!(catalog["lastAcceptedModel"]["modelId"], accepted.model_id);
    engine.shutdown().await;
    drop(engine);

    let reopened = open(store.path());
    let reopened_catalog = reopened.model_catalog().await;
    assert_eq!(
        reopened_catalog["lastAcceptedModel"]["acceptedAt"],
        accepted.accepted_at
    );
    assert_eq!(
        reopened_catalog["lastAcceptedModel"]["modelId"],
        accepted.model_id
    );
    reopened.shutdown().await;
}

#[test]
fn task_directory_preparation_rejects_links_and_non_child_paths() {
    let workspace = tempfile::tempdir().unwrap();
    let root = workspace.path().canonicalize().unwrap();
    for cwd in [
        root.clone(),
        root.join("../escape"),
        root.join("nested/child"),
        root.join(".hidden"),
    ] {
        assert!(super::super::state::task_directory_target(&root, cwd.to_str().unwrap()).is_err());
    }
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("linked")).unwrap();
        assert!(
            super::super::state::task_directory_target(
                &root,
                root.join("linked").to_str().unwrap()
            )
            .is_err()
        );
    }
}
