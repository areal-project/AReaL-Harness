use super::*;

#[tokio::test]
async fn ambiguous_browser_attachment_keeps_the_original_target_across_lazy_restart() {
    let home = tempfile::tempdir().unwrap();
    let load = || {
        Engine::open(
            home.path(),
            Arc::new(Idle),
            Limits {
                session_catalog: areal_config::SessionCatalog::MemoryLazy,
                ..Default::default()
            },
        )
        .unwrap()
    };
    let e = load();
    let a = e.create("/a".into()).await.unwrap();
    let b = e.create("/b".into()).await.unwrap();
    let owner = "creation-recovery-host";
    let request = |thread: &str| AttachBrowserTools {
        request_id: "ambiguous-attach".into(),
        thread_id: thread.into(),
        bundle_id: BROWSER_V1_BUNDLE.into(),
        expected_toolset_revision: 0,
    };
    e.store
        .set_fork_fault(crate::store::ForkFault::AfterPersistError);
    assert!(matches!(
        e.attach_browser_tools(owner.into(), request(&a.id), Arc::new(Host))
            .await,
        Err(Error::Storage(_))
    ));
    assert!(e.raw_cell(&a.id).await.unwrap().state.lock().await.poisoned);
    let result = e
        .attach_browser_tools(owner.into(), request(&a.id), Arc::new(Host))
        .await
        .unwrap();
    assert_eq!(result["toolsetRevision"], 1);
    assert!(matches!(
        e.attach_browser_tools(owner.into(), request(&b.id), Arc::new(Host))
            .await,
        Err(Error::Conflict)
    ));
    e.shutdown().await;
    drop(e);
    // 首次重启建立懒加载缓存；再次打开使用缓存时仍要重建原键定位。
    let warm = load();
    warm.shutdown().await;
    drop(warm);
    let e = load();
    assert_eq!(
        e.find_request(owner, "ambiguous-attach").await.unwrap()["data"][0]["threadId"],
        a.id
    );
    assert_eq!(
        e.attach_browser_tools(owner.into(), request(&a.id), Arc::new(Host))
            .await
            .unwrap(),
        result
    );
    assert_eq!(e.read(&b.id, false).await.unwrap().toolset_revision, 0);
    e.shutdown().await;
}

#[cfg(feature = "test-support")]
fn pause_derived(
    engine: &Arc<Engine>,
    method: &'static str,
) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
    let pair = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    *engine.derivation_commit_barrier.lock().unwrap() =
        Some((method, pair.0.clone(), pair.1.clone()));
    pair
}

#[cfg(feature = "test-support")]
async fn derive(engine: &Arc<Engine>, method: &str, source: &str, key: &str) -> Result<Thread> {
    match method {
        "areal/thread/fork" => engine.fork_thread("owner".into(), fork(source,key)).await,
        "areal/side/start" => engine.side_start("owner".into(),serde_json::from_value(json!({"sourceThreadId":source,"workspaceAccess":"none","input":[{"type":"text","text":"side"}],"requestId":key})).unwrap()).await.map(|(t,_)| t),
        "areal/side/create" => engine.side_create("owner".into(),SideCreate{source_thread_id:source.into(),request_id:key.into(),first_input:None},false).await.map(|(t,_)|t),
        _ => unreachable!(),
    }
}

#[cfg(feature = "test-support")]
#[tokio::test]
async fn derived_snapshot_is_reserved_against_gc_and_capacity_until_commit_or_rejection() {
    for method in ["areal/thread/fork", "areal/side/start", "areal/side/create"] {
        let home = tempfile::tempdir().unwrap();
        let e = Engine::open(
            home.path(),
            Arc::new(Idle),
            Limits {
                max_threads: 2,
                ..Default::default()
            },
        )
        .unwrap();
        let a = source(&e).await;
        let (entered, release) = pause_derived(&e, method);
        let op = tokio::spawn({
            let e = e.clone();
            async move { derive(&e, method, &a.id, "pending").await }
        });
        let guard = Duration::from_secs(3);
        tokio::time::timeout(guard, entered.notified())
            .await
            .unwrap();
        let snapshots = || {
            std::fs::read_dir(home.path().join("history"))
                .unwrap()
                .count()
        };
        assert_eq!(snapshots(), 1);
        let probe = tokio::time::timeout(guard, async {
            let create = e.create("/separate".into()).await;
            assert!(matches!(create, Err(Error::Exhausted(_))));
            let status = e.drain("wait".into(), 0).await.unwrap();
            assert_eq!(status["restartSafe"], false, "{method}: {status}");
            assert!(e.garbage_collect().await.is_err());
            assert_eq!(snapshots(), 1);
        })
        .await;
        release.notify_one();
        let result = op.await.unwrap();
        probe.expect("a frozen derivation must not monopolize lifecycle admission");
        assert_eq!(
            result.is_ok(),
            method == "areal/thread/fork",
            "{method}: {result:?}"
        );
        assert_eq!(
            e.find_request("owner", "pending").await.unwrap()["data"]
                .as_array()
                .unwrap()
                .len(),
            usize::from(result.is_ok())
        );
        e.garbage_collect().await.unwrap();
        assert_eq!(
            snapshots(),
            usize::from(result.is_ok()),
            "GC preserves the published target's source and releases only the unreferenced one"
        );
        e.shutdown().await;
    }
}

#[cfg(feature = "test-support")]
#[tokio::test]
async fn executable_side_rechecks_the_source_archive_before_publishing() {
    let home = tempfile::tempdir().unwrap();
    let e = open(home.path());
    let a = source(&e).await;
    let method = "areal/side/create";
    let (entered, release) = pause_derived(&e, method);
    let op = tokio::spawn({
        let e = e.clone();
        let id = a.id.clone();
        async move { derive(&e, method, &id, "stale-side").await }
    });
    let limit = Duration::from_secs(3);
    tokio::time::timeout(limit, entered.notified())
        .await
        .unwrap();
    let archive = tokio::time::timeout(limit, e.archive_thread(a.id)).await;
    release.notify_one();
    let result = op.await.unwrap();
    assert_eq!(archive.unwrap().unwrap()["archived"], true);
    assert!(matches!(result, Err(Error::Rejected(_))));
    assert!(
        e.find_request("owner", "stale-side").await.unwrap()["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(e.list(None, 100, None).await.unwrap().0.len(), 1);
    e.shutdown().await;
}

#[cfg(feature = "test-support")]
#[tokio::test]
async fn only_one_read_only_side_can_claim_the_last_live_slot_at_commit() {
    struct Waiting;
    #[async_trait]
    impl Model for Waiting {
        fn name(&self) -> &str {
            "pending-side"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            Ok(Box::pin(futures_util::stream::pending()))
        }
    }
    for shared_source in [true, false] {
        let home = tempfile::tempdir().unwrap();
        let e = Engine::open(
            home.path(),
            Arc::new(Waiting),
            Limits {
                max_side_turns_per_source: if shared_source { 1 } else { 2 },
                max_side_turns_per_deployment: if shared_source { 2 } else { 1 },
                ..Default::default()
            },
        )
        .unwrap();
        let a = source(&e).await;
        let b = if shared_source {
            a.clone()
        } else {
            source(&e).await
        };
        let method = "areal/side/start";
        let (entered, release) = pause_derived(&e, method);
        let op = tokio::spawn({
            let e = e.clone();
            async move { derive(&e, method, &a.id, "paused-admission").await }
        });
        let limit = Duration::from_secs(3);
        tokio::time::timeout(limit, entered.notified())
            .await
            .unwrap();
        let other = tokio::time::timeout(limit, derive(&e, method, &b.id, "cleared-first")).await;
        release.notify_one();
        let late = op.await.unwrap().unwrap_err();
        let winner = other.unwrap().unwrap();
        assert!(
            matches!(late,Error::Exhausted(reason) if reason == if shared_source{"SIDE_SOURCE_CAPACITY_REACHED"}else{"SIDE_DEPLOYMENT_CAPACITY_REACHED"})
        );
        assert!(
            e.find_request("owner", "paused-admission").await.unwrap()["data"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        e.interrupt(&winner.id, &winner.turns[0].id).await.unwrap();
        e.shutdown().await;
    }
}

async fn source(engine: &Arc<Engine>) -> Thread {
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    thread.turns.push(
        serde_json::from_value(
            json!({"id":"anchor","status":"completed","items":[],"error":null,"usage":null}),
        )
        .unwrap(),
    );
    let cell = engine.raw_cell(&thread.id).await.unwrap();
    let mut state = cell.state.lock().await;
    engine.persist(&thread).await.unwrap();
    state.thread = thread.clone();
    thread
}

fn fork(source: &str, key: &str) -> ForkThread {
    serde_json::from_value(json!({"requestId":key,"sourceThreadId":source,"anchor":{"turnId":"anchor","boundary":"after"},"workspaceMode":"sharedCurrent"})).unwrap()
}

#[tokio::test]
async fn original_derivation_waits_only_for_its_own_source_and_request() {
    let home = tempfile::tempdir().unwrap();
    let engine = open(home.path());
    let a = source(&engine).await;
    let b = source(&engine).await;
    let cell = engine.raw_cell(&a.id).await.unwrap();
    let locked = cell.state.lock().await;
    let before = Arc::strong_count(&cell);
    let spawn = || {
        let e = engine.clone();
        let request = fork(&a.id, "same-key");
        tokio::spawn(async move { e.fork_thread("owner".into(), request).await })
    };
    let first = spawn();
    let deadline = Duration::from_secs(3);
    tokio::time::timeout(deadline, async {
        while Arc::strong_count(&cell) == before {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("original fork reached its source");
    let same = spawn();
    let independent = tokio::time::timeout(deadline, async {
        engine.fork_thread("owner".into(), fork(&b.id, "other-key")).await.unwrap();
        let side = SideCreate { request_id:"side".into(), source_thread_id:b.id.clone(), first_input:None };
        engine.side_create("owner".into(), side, false).await.unwrap();
        engine.side_start("owner".into(), serde_json::from_value(json!({"requestId":"side-start","sourceThreadId":b.id,"workspaceAccess":"none","input":[{"type":"text","text":"hello"}]})).unwrap()).await.unwrap();
        let request: ThreadStart = serde_json::from_value(json!({"requestId":"configured"})).unwrap();
        let thread = engine.create_configured("owner".into(), request, Arc::new(Host)).await.unwrap();
        engine.attach_browser_tools("creation-recovery-host".into(), AttachBrowserTools {
            request_id: "attach".into(), thread_id: thread.id, expected_toolset_revision: 0, bundle_id: BROWSER_V1_BUNDLE.into(),
        }, Arc::new(Host)).await.unwrap();
        assert_eq!(engine.find_request("owner", "other-key").await.unwrap()["data"].as_array().unwrap().len(), 1);
    }).await;
    drop(locked);
    let id = first.await.unwrap().unwrap().id;
    assert_eq!(same.await.unwrap().unwrap().id, id);
    assert!(matches!(
        engine
            .fork_thread("owner".into(), fork(&b.id, "same-key"))
            .await,
        Err(Error::Conflict)
    ));
    engine.shutdown().await;
    drop(engine);
    assert!(
        independent.is_ok(),
        "unrelated public creation/receipt waited for the blocked Thread"
    );
    let reopened = open(home.path());
    assert_eq!(
        reopened
            .fork_thread("owner".into(), fork(&a.id, "same-key"))
            .await
            .unwrap()
            .id,
        id
    );
    assert_eq!(
        reopened.find_request("owner", "same-key").await.unwrap()["data"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    reopened.shutdown().await;
}

#[cfg(feature = "test-support")]
#[tokio::test]
async fn drain_waits_within_timeout_for_inflight_fork_and_pauses_its_queue_while_archive_fences_source()
 {
    let home = tempfile::tempdir().unwrap();
    let e = open(home.path());
    let a = source(&e).await;
    let method = "areal/thread/fork";
    let (entered, release) = pause_derived(&e, method);
    let fork_op = tokio::spawn({
        let e = e.clone();
        let id = a.id.clone();
        async move { derive(&e, method, &id, "inflight-fork").await }
    });
    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .unwrap();

    // timeout_ms > 0 时，drain("wait", 3000) 应等待已在途的派生提交完成，并对新发布的 Fork 应用队列排空暂停。
    let drain_op = tokio::spawn({
        let e = e.clone();
        async move { e.drain("wait".into(), 3000).await }
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !drain_op.is_finished(),
        "drain(wait, 3000) returned prematurely while a reserved Fork was still committing"
    );
    release.notify_one();
    let forked = fork_op.await.unwrap().unwrap();
    let drained = tokio::time::timeout(Duration::from_secs(2), drain_op)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(drained["restartSafe"], true, "{drained}");
    let reloaded = e.read(&forked.id, false).await.unwrap();
    assert!(
        reloaded.desktop.as_ref().unwrap().queue.paused,
        "Fork published during server drain must have its queue paused"
    );
    e.shutdown().await;

    // 归档与 Fork 并发：准备期归档完成后，尚未持久化的 Fork 必须在提交前复检来源归档并拒绝。
    let home2 = tempfile::tempdir().unwrap();
    let e2 = open(home2.path());
    let b = source(&e2).await;
    let (entered2, release2) = pause_derived(&e2, method);
    let archived_fork = tokio::spawn({
        let e2 = e2.clone();
        let id = b.id.clone();
        async move { derive(&e2, method, &id, "stale-fork").await }
    });
    tokio::time::timeout(Duration::from_secs(2), entered2.notified())
        .await
        .unwrap();
    assert_eq!(e2.archive_thread(b.id).await.unwrap()["archived"], true);
    release2.notify_one();
    assert!(
        archived_fork.await.unwrap().is_err(),
        "Fork must not publish after its source session was archived during snapshot preparation"
    );
    e2.shutdown().await;
}

#[tokio::test]
async fn create_configured_revalidates_live_catalog_under_lifecycle_gate_without_unconfirmed_wedge()
{
    let home = tempfile::tempdir().unwrap();
    let e = open(home.path());
    let provider: areal_protocol::desktop::Provider = serde_json::from_value(json!({
        "id": "ephemeral",
        "revision": 0,
        "protocol": "chatCompletions",
        "endpoint": "http://127.0.0.1:9/v1",
        "models": ["m1"]
    }))
    .unwrap();
    e.upsert_provider(provider, 0).await.unwrap();
    let gate = e.desktop.lifecycle.gate.lock().await;
    let create_task = tokio::spawn({
        let e = e.clone();
        async move {
            let start: ThreadStart = serde_json::from_value(json!({
                "requestId": "gate-removed-provider",
                "cwd": "/fixture",
                "model": {"providerId": "ephemeral", "modelId": "m1"}
            }))
            .unwrap();
            e.create_configured("owner".into(), start, Arc::new(Host))
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    // 在 create_configured 等候 lifecycle.gate 期间从当前目录移除 provider，放行后必须在写提交日志前确定性拒绝。
    e.desktop.catalog.write().unwrap().providers.clear();
    drop(gate);
    let err = create_task.await.unwrap().unwrap_err();
    assert!(
        err.to_string().contains("MODEL_NOT_CONFIGURED"),
        "expected deterministic MODEL_NOT_CONFIGURED, got: {err}"
    );
    assert_eq!(
        e.find_request("owner", "gate-removed-provider")
            .await
            .unwrap()["data"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "pre-admission catalog rejection must not leave an unconfirmed submission entry"
    );
    e.shutdown().await;
}

#[tokio::test]
async fn archived_side_without_close_receipt_rejects_before_mutation() {
    let home = tempfile::tempdir().unwrap();
    let engine = open(home.path());
    let parent = source(&engine).await;
    let request = SideCreate {
        source_thread_id: parent.id,
        request_id: "child".into(),
        first_input: None,
    };
    let (child, _) = engine
        .side_create("owner".into(), request, false)
        .await
        .unwrap();
    let cell = engine.raw_cell(&child.id).await.unwrap();
    cell.state
        .lock()
        .await
        .thread
        .desktop
        .as_mut()
        .unwrap()
        .archived = true;
    let error = engine
        .side_close(
            "owner".into(),
            areal_protocol::desktop::SideClose {
                thread_id: child.id,
                request_id: "close".into(),
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::Rejected(inner) if matches!(*inner,Error::Invalid(ref message) if message == "THREAD_ARCHIVED"))
    );
    assert!(
        cell.state
            .lock()
            .await
            .thread
            .desktop
            .as_ref()
            .unwrap()
            .receipts
            .iter()
            .all(|receipt| receipt.method != "areal/side/close")
    );
}
