use super::*;
use crate::{Engine, Limits, SessionCatalog};
use areal_protocol::Input;

fn model() -> Arc<dyn crate::model::Model> {
    Arc::new(
        crate::model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None).unwrap(),
    )
}

fn open(root: &Path, mode: SessionCatalog) -> Arc<Engine> {
    Engine::open(
        root,
        model(),
        Limits {
            session_catalog: mode,
            ..Default::default()
        },
    )
    .unwrap()
}

async fn fixture(count: usize, body: usize) -> (tempfile::TempDir, Vec<Thread>) {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path(), SessionCatalog::Memory);
    let original = engine.create("/workspace".into()).await.unwrap();
    engine.shutdown().await;
    drop(engine);
    std::fs::remove_file(root.path().join(format!("{}.json", original.id))).unwrap();
    let mut result = Vec::new();
    for n in 1..=count {
        let mut thread = original.clone();
        thread.id = uuid::Uuid::from_u128(n as u128).to_string();
        thread.session_id = thread.id.clone();
        thread.name = Some(format!("Session {n}"));
        thread.turns = serde_json::from_value(serde_json::json!([{
            "id":format!("turn-{n}"),"status":"completed","error":null,
            "items":[{"id":format!("input-{n}"),"type":"userMessage","content":[{"type":"text","text":"original request"}]},
                {"id":format!("answer-{n}"),"type":"agentMessage","text":"雪🙂".repeat(body)}]
        }])).unwrap();
        std::fs::write(
            root.path().join(format!("{}.json", thread.id)),
            encode(&thread).unwrap(),
        )
        .unwrap();
        result.push(thread);
    }
    (root, result)
}

fn facts(root: &Path) -> BTreeMap<String, Vec<u8>> {
    std::fs::read_dir(root)
        .unwrap()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|s| s == "json"))
        .map(|e| {
            (
                e.file_name().into_string().unwrap(),
                std::fs::read(e.path()).unwrap(),
            )
        })
        .collect()
}

#[tokio::test]
async fn cold_history_preserves_the_maximum_activity_time_for_idle_drain() {
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::Sqlite,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        for archived in [false, true] {
            let (root, mut threads) = fixture(1, 1024).await;
            let thread = &mut threads[0];
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            thread.updated_at = now - 300;
            thread.turns[0].completed_at = Some(now + 300);
            let mut tail = thread.turns[0].clone();
            tail.id = "tail-after-clock-rollback".into();
            tail.started_at = Some(now - 120);
            tail.completed_at = Some(now - 60);
            thread.turns.push(tail);
            thread.desktop = Some(areal_protocol::desktop::DesktopState {
                archived,
                ..Default::default()
            });
            std::fs::write(
                root.path().join(format!("{}.json", thread.id)),
                encode(thread).unwrap(),
            )
            .unwrap();
            for _ in 0..2 {
                let engine = open(root.path(), mode);
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let status = engine.server_status().await;
                if archived {
                    assert!(
                        status["idleForMs"].as_u64().unwrap() > 0,
                        "{mode:?} must preserve archived recovery's timestamp semantics"
                    );
                } else {
                    assert_eq!(
                        status["idleForMs"], 0,
                        "{mode:?} must retain the earlier future timestamp"
                    );
                }
                assert_eq!(
                    engine
                        .drain_with_idle("ifIdle".into(), 1000, Some(1))
                        .await
                        .is_ok(),
                    archived
                );
                assert_eq!(engine.server_status().await["acceptingWork"], !archived);
                assert_eq!(
                    engine.catalog_metrics().await["loading"]["historyMaterializations"],
                    0
                );
                engine.shutdown().await;
            }
        }
    }
}

#[tokio::test]
async fn dormant_directory_preserves_metadata_overview_and_facts_then_loads_exact_history_once() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(3, 16384).await;
        let before = facts(root.path());
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["deferredSessions"], 3);
        let (rows, cursor) = engine.list_by_created(None, 100, |_| true).await.unwrap();
        assert!(cursor.is_none());
        assert_eq!(rows.len(), 3);
        for thread in &original {
            let actual = engine.read(&thread.id, false).await.unwrap();
            assert_eq!(
                serde_json::to_value(actual).unwrap(),
                serde_json::to_value(crate::catalog::metadata(thread)).unwrap()
            );
        }
        let overview = engine
            .work_overview(None, Default::default())
            .await
            .unwrap();
        let overview = serde_json::to_value(overview).unwrap();
        assert_eq!(overview["data"][0]["execution"]["state"], "completed");
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        assert_eq!(facts(root.path()), before);
        for filter in [
            crate::ConversationFilter {
                view: crate::ConversationView::Side,
                ..Default::default()
            },
            crate::ConversationFilter {
                view: crate::ConversationView::All,
                source_thread_id: Some(original[0].id.clone()),
                ..Default::default()
            },
        ] {
            assert!(
                engine
                    .list_conversations(None, 1, None, &filter)
                    .await
                    .unwrap()
                    .0
                    .is_empty()
            );
        }
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        let mut readers = Vec::new();
        for _ in 0..8 {
            let engine = engine.clone();
            let id = original[0].id.clone();
            readers.push(tokio::spawn(async move {
                engine.read(&id, true).await.unwrap()
            }));
        }
        for reader in readers {
            let thread = reader.await.unwrap();
            assert_eq!(
                serde_json::to_value(thread).unwrap(),
                serde_json::to_value(&original[0]).unwrap()
            );
        }
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 1);
        engine.shutdown().await;
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 1);
        drop(engine);
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 3);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 0);
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn offline_change_same_length_and_restored_mtime_invalidates_only_changed_cache_row() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, mut original) = fixture(3, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        let path = root.path().join(format!("{}.json", original[0].id));
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        original[0].name = Some("Session 9".into());
        std::fs::write(&path, encode(&original[0]).unwrap()).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before);
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 1);
        assert_eq!(
            engine.read(&original[0].id, false).await.unwrap().name,
            Some("Session 9".into())
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn deferred_history_cannot_be_overwritten_and_external_change_never_reaches_execution() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(1, 512).await;
        let engine = open(root.path(), mode);
        let id = &original[0].id;
        let path = root.path().join(format!("{id}.json"));
        let before = std::fs::read(&path).unwrap();
        let metadata = engine.read(id, false).await.unwrap();
        assert!(engine.persist(&metadata).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let mut changed = original[0].clone();
        changed.name = Some("externally changed".into());
        std::fs::write(&path, encode(&changed).unwrap()).unwrap();
        assert!(
            engine
                .start(id, vec![Input::text("do not execute")])
                .await
                .is_err()
        );
        assert_eq!(
            serde_json::from_slice::<Record>(&std::fs::read(&path).unwrap())
                .unwrap()
                .thread
                .turns
                .len(),
            1
        );
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn future_session_preflight_preserves_cold_and_warm_catalogs() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        for warm in [false, true] {
            let (dir, mut threads) = fixture(2, 2048).await;
            let root = dir.path();
            if warm {
                let engine = open(root, mode);
                assert_eq!(engine.store.loading_metrics()["deferredSessions"], 2);
                engine.shutdown().await;
                drop(engine);
            }
            threads[1].turns[0].status = TurnStatus::InProgress;
            let id = &threads[1].id;
            let path = root.join(format!("{id}.json"));
            let future = Record {
                version: STATE_VERSION + 1,
                thread: threads[1].clone(),
            };
            std::fs::write(&path, serde_json::to_vec(&future).unwrap()).unwrap();
            let corrupt_id = uuid::Uuid::new_v4().to_string();
            let corrupt = root.join(format!("{corrupt_id}.json"));
            std::fs::write(&corrupt, b"{corrupt session").unwrap();
            std::fs::create_dir_all(root.join("desktop")).unwrap();
            let nested = root.join("desktop/unrelated.json");
            let metadata = br#"{"version":999999}"#;
            std::fs::write(&nested, metadata).unwrap();
            let sentinel = root.join(".tmp-future-session");
            std::fs::write(&sentinel, b"keep").unwrap();
            let before = facts(root);
            let cache = root.join(if mode.is_sqlite() {
                "catalog/metadata.sqlite3"
            } else {
                "catalog/metadata.json"
            });
            let cache_before = std::fs::read(&cache).ok();
            assert_eq!(cache_before.is_some(), warm);

            let error = Engine::open(
                root,
                model(),
                Limits {
                    session_catalog: mode,
                    ..Default::default()
                },
            )
            .err()
            .expect("future session admitted");
            assert!(error.is::<UnsupportedSessionVersion>() && error.to_string().contains(id));
            assert_eq!(facts(root), before);
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
            assert_eq!(std::fs::read(&cache).ok(), cache_before);
            assert_eq!(std::fs::read(&nested).unwrap(), metadata);

            // 仅修正未来版本，保留损坏记录和高版本的嵌套元数据。
            std::fs::write(&path, encode(&threads[1]).unwrap()).unwrap();
            let engine = open(root, mode);
            let expected = if warm {
                64
            } else {
                encode(&threads[0]).unwrap().len()
            };
            assert_eq!(
                engine.store.preflight_bytes,
                expected + encode(&threads[1]).unwrap().len() + b"{corrupt session".len()
            );
            let repaired = engine.read(id, true).await.unwrap();
            assert_eq!(repaired.turns[0].status, TurnStatus::Interrupted);
            assert_ne!(
                crate::outcome::persisted_stop_requested(&repaired.turns[0]),
                Some(true)
            );
            assert!(!sentinel.exists());
            assert!(engine.store.corrupted_session(&corrupt_id).is_some());
            assert_eq!(std::fs::read(&corrupt).unwrap(), b"{corrupt session");
            assert_eq!(
                engine.store.loading_metrics()["cacheHits"],
                usize::from(warm)
            );
            assert_eq!(
                engine.store.loading_metrics()["factsParsed"],
                3 - usize::from(warm)
            );
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn corrupt_cache_is_preserved_rebuilt_and_never_rewrites_facts() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(2, 512).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        let before = facts(root.path());
        let name = if mode.is_sqlite() {
            "metadata.sqlite3"
        } else {
            "metadata.json"
        };
        std::fs::write(
            root.path().join("catalog").join(name),
            b"corrupt metadata fixture",
        )
        .unwrap();
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 0);
        assert!(
            engine.store.loading_metrics()["cacheErrors"]
                .as_u64()
                .unwrap()
                > 0
        );
        assert_eq!(
            engine
                .read(&original[0].id, true)
                .await
                .unwrap()
                .turns
                .len(),
            1
        );
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
        engine.shutdown().await;
        assert!(
            std::fs::read_dir(root.path().join("catalog"))
                .unwrap()
                .flatten()
                .any(|e| e
                    .file_name()
                    .to_string_lossy()
                    .starts_with("rejected-metadata-"))
        );
    }
}

#[tokio::test]
async fn drain_if_idle_leaves_unchanged_thread_files_untouched() {
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        let (root, threads) = fixture(3, 1024).await;
        let paths = threads
            .iter()
            .map(|thread| root.path().join(format!("{}.json", thread.id)))
            .collect::<Vec<_>>();
        // 固定旧时间，避免文件系统时间精度掩盖同一时刻的等内容重写。
        for path in &paths {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(std::time::SystemTime::UNIX_EPOCH)
                .unwrap();
        }
        let engine = open(root.path(), mode);
        let status = engine.drain("ifIdle".into(), 5000).await.unwrap();
        assert_eq!(status["draining"], true);
        for path in paths {
            assert_eq!(
                path.metadata().unwrap().modified().unwrap(),
                std::time::SystemTime::UNIX_EPOCH,
                "{mode:?}"
            );
        }
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn drain_materializes_before_persistence_and_keeps_complete_turns() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, mut original) = fixture(2, 1024).await;
        for expected in &mut original {
            expected.desktop = Some(Default::default());
            std::fs::write(
                root.path().join(format!("{}.json", expected.id)),
                encode(expected).unwrap(),
            )
            .unwrap();
        }
        let baseline = facts(root.path());
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        assert_eq!(facts(root.path()), baseline);
        assert_eq!(
            engine.catalog_metrics().await["loading"]["historyMaterializations"],
            0
        );
        drop(engine);
        let engine = open(root.path(), mode);
        let warm = engine.catalog_metrics().await;
        assert_eq!(warm["loading"]["cacheHits"], original.len());
        // 启动时已有 pending 项的会话必须立即恢复。先命中休眠目录，再给其中一个会话入队。
        assert_eq!(warm["loading"]["historyMaterializations"], 0);
        let pending = &original[0];
        let deferred = engine.defer_goal_scheduler().unwrap();
        let queued = engine.start_durable("owner".into(), serde_json::from_value(serde_json::json!({
            "requestId":"pending", "threadId":pending.id, "input":[{"type":"text","text":"pending"}]
        })).unwrap(), true).await.unwrap();
        let before = queued["queueRevision"].as_u64().unwrap();
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 1);
        engine.drain("cancel".into(), 5000).await.unwrap();
        drop(deferred);
        assert_eq!(
            engine.store.loading_metrics()["historyMaterializations"],
            original.len()
        );
        for expected in &original {
            let saved: Record = serde_json::from_slice(
                &std::fs::read(root.path().join(format!("{}.json", expected.id))).unwrap(),
            )
            .unwrap();
            assert_eq!(
                serde_json::to_value(saved.thread.turns).unwrap(),
                serde_json::to_value(&expected.turns).unwrap()
            );
            let queue = &saved.thread.desktop.as_ref().unwrap().queue;
            if expected.id == pending.id {
                assert!(queue.paused);
                assert_eq!(queue.pause_reason.as_deref(), Some("serverDraining"));
                assert_eq!(queue.revision, before + 1);
                assert_eq!(queue.items[0].status, "pending");
                continue;
            }
            assert!(!queue.paused && queue.pause_reason.is_none());
            assert_eq!(
                queue.revision,
                expected.desktop.as_ref().unwrap().queue.revision
            );
        }
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        let restarted = engine.catalog_metrics().await;
        for expected in &original {
            let restored = engine.read(&expected.id, true).await.unwrap();
            assert_eq!(
                serde_json::to_value(restored.turns).unwrap(),
                serde_json::to_value(&expected.turns).unwrap()
            );
            assert_eq!(
                restored.desktop.unwrap().queue.paused,
                expected.id == pending.id
            );
        }
        eprintln!(
            "CATALOG_LIFECYCLE {}",
            serde_json::json!({"mode":mode,"plainShutdown":warm["loading"],"afterDrain":restarted["loading"]})
        );
        let recovered = engine.queue(&pending.id).await.unwrap();
        assert_eq!(recovered.revision, before + 2);
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        let unchanged = engine.queue(&pending.id).await.unwrap();
        assert_eq!(unchanged.revision, recovered.revision);
        assert_eq!(unchanged.pause_reason, recovered.pause_reason);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn cancelled_first_reader_leaves_metadata_dormant_and_next_reader_loads_complete_history() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(1, 2048).await;
        let engine = open(root.path(), mode);
        let held = engine
            .store
            .fork_reads
            .clone()
            .acquire_many_owned(2)
            .await
            .unwrap();
        let reader = {
            let engine = engine.clone();
            let id = original[0].id.clone();
            tokio::spawn(async move { engine.read(&id, true).await })
        };
        tokio::task::yield_now().await;
        reader.abort();
        assert!(reader.await.unwrap_err().is_cancelled());
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        assert!(
            engine
                .read(&original[0].id, false)
                .await
                .unwrap()
                .turns
                .is_empty()
        );
        drop(held);
        assert_eq!(
            serde_json::to_value(engine.read(&original[0].id, true).await.unwrap()).unwrap(),
            serde_json::to_value(&original[0]).unwrap()
        );
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn changed_membership_and_lower_history_limit_use_authoritative_facts() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(3, 1024).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        std::fs::remove_file(root.path().join(format!("{}.json", original[0].id))).unwrap();
        let mut added = original[0].clone();
        added.id = uuid::Uuid::from_u128(4).to_string();
        added.session_id = added.id.clone();
        std::fs::write(
            root.path().join(format!("{}.json", added.id)),
            encode(&added).unwrap(),
        )
        .unwrap();
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 1);
        assert!(engine.read(&original[0].id, false).await.is_err());
        assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 3);
        engine.shutdown().await;
        drop(engine);
        let error = Engine::open(
            root.path(),
            model(),
            Limits {
                session_catalog: mode,
                max_history_bytes: 1024,
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert!(error.to_string().contains("history limit"));
    }
}

#[tokio::test]
async fn unsettled_outcomes_children_and_goal_records_keep_eager_recovery() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, mut original) = fixture(4, 128).await;
        original[1].parent_thread_id = Some(original[0].id.clone());
        original[1].session_id = original[0].id.clone();
        original[1].source = "nativeTaskAgent".into();
        original[2].goals.revision = 1;
        original[3].turns[0].status = TurnStatus::InProgress;
        original[3].turns[0].items.push(serde_json::from_value(serde_json::json!({
            "id":"unsettled","type":"dynamicToolCall","tool":"fixture","arguments":{},"status":"inProgress","success":null,"contentItems":null,"callId":"uncertain",
            "execution":{"runtimeEpoch":"old","scopeId":"scope","operationId":"operation","outcome":"running"}
        })).unwrap());
        for thread in &original {
            std::fs::write(
                root.path().join(format!("{}.json", thread.id)),
                encode(thread).unwrap(),
            )
            .unwrap();
        }
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["deferredSessions"], 1);
        let recovered = engine.read(&original[3].id, true).await.unwrap();
        let Item::DynamicToolCall { execution, .. } = recovered.turns[0].items.last().unwrap()
        else {
            panic!("missing tool receipt")
        };
        assert_eq!(execution.outcome, ToolOutcome::Unknown);
        let status = engine.server_status().await;
        assert!(status.to_string().contains("unsettled"));
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 1);
        assert_eq!(engine.store.loading_metrics()["deferredSessions"], 1);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn unsupported_cache_versions_are_preserved_and_facts_still_load() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(1, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        let path = root.path().join("catalog").join(if mode.is_sqlite() {
            "metadata.sqlite3"
        } else {
            "metadata.json"
        });
        if mode.is_sqlite() {
            let connection = rusqlite::Connection::open(&path).unwrap();
            connection.pragma_update(None, "user_version", 999).unwrap();
        } else {
            let mut value: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            value["version"] = 999.into();
            std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 0);
        assert_eq!(
            engine
                .read(&original[0].id, true)
                .await
                .unwrap()
                .turns
                .len(),
            1
        );
        engine.shutdown().await;
        drop(engine);
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[tokio::test]
async fn a_self_consistent_but_wrong_metadata_cache_never_replaces_execution_history() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(1, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        let mut cache = MetadataCache::open(root.path(), mode.is_sqlite()).unwrap();
        let mut rows = cache.read(100).unwrap();
        let row = rows.get_mut(&original[0].id).unwrap();
        let mut metadata = row.thread().unwrap();
        metadata.cwd = "/wrong-workspace".into();
        row.metadata = serde_json::to_string(&metadata).unwrap();
        row.checksum = row.checksum().unwrap();
        cache
            .write(
                &[RestoredSession::deferred(row.clone())],
                &BTreeSet::from([row.id.clone()]),
            )
            .unwrap();
        drop(cache);
        let before = facts(root.path());
        let engine = open(root.path(), mode);
        assert!(
            engine
                .start(&original[0].id, vec![Input::text("must not execute")])
                .await
                .is_err()
        );
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        assert_eq!(
            engine.read(&original[0].id, false).await.unwrap().cwd,
            original[0].cwd
        );
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 0);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn archived_history_is_validated_before_compaction_and_remains_readable() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, mut original) = fixture(3, 128).await;
        for thread in &mut original[..2] {
            thread.desktop = Some(areal_protocol::desktop::DesktopState {
                archived: true,
                ..Default::default()
            });
        }
        original[1].turns[0].items.push(serde_json::from_value(serde_json::json!({
            "id":"old-unknown","type":"dynamicToolCall","tool":"fixture","arguments":{},"status":"failed","success":false,"contentItems":[],"callId":"uncertain",
            "execution":{"runtimeEpoch":"old","scopeId":"scope","operationId":"operation","outcome":"unknown"}
        })).unwrap());
        for thread in &original {
            std::fs::write(
                root.path().join(format!("{}.json", thread.id)),
                encode(thread).unwrap(),
            )
            .unwrap();
        }
        let before = facts(root.path());
        let baseline = open(root.path(), SessionCatalog::Memory);
        let overview = serde_json::to_value(
            baseline
                .work_overview(None, Default::default())
                .await
                .unwrap(),
        )
        .unwrap();
        baseline.shutdown().await;
        drop(baseline);
        for expected_hits in [0, 2] {
            let engine = open(root.path(), mode);
            assert_eq!(engine.store.loading_metrics()["deferredSessions"], 2);
            assert_eq!(engine.store.loading_metrics()["cacheHits"], expected_hits);
            assert_eq!(
                serde_json::to_value(
                    engine
                        .work_overview(None, Default::default())
                        .await
                        .unwrap()
                )
                .unwrap(),
                overview
            );
            for expected in &original[..2] {
                assert_eq!(
                    serde_json::to_value(engine.read(&expected.id, true).await.unwrap().turns)
                        .unwrap(),
                    serde_json::to_value(&expected.turns).unwrap()
                );
            }
            assert_eq!(facts(root.path()), before);
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn changed_archive_head_invalidates_warm_metadata_and_retains_integrity_failure() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, mut original) = fixture(1, 128).await;
        let segment = serde_json::to_vec(
            &serde_json::json!({"version":1,"previous":null,"turns":original[0].turns}),
        )
        .unwrap();
        let digest = format!("{:x}", Sha256::digest(&segment));
        std::fs::create_dir(root.path().join("history")).unwrap();
        let path = root.path().join("history").join(&digest);
        std::fs::write(&path, &segment).unwrap();
        original[0].turns.clear();
        original[0].history_archive = Some(areal_protocol::HistoryArchive {
            head: digest,
            through_item_id: "answer-1".into(),
            completed_turns: 1,
            items: 2,
            bytes: segment.len() as u64,
        });
        std::fs::write(
            root.path().join(format!("{}.json", original[0].id)),
            encode(&original[0]).unwrap(),
        )
        .unwrap();
        let engine = open(root.path(), mode);
        assert_eq!(
            engine
                .read(&original[0].id, true)
                .await
                .unwrap()
                .turns
                .len(),
            1
        );
        engine.shutdown().await;
        drop(engine);
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        let mut corrupted = segment.clone();
        let index = corrupted.iter().position(|b| *b == b'1').unwrap();
        corrupted[index] = b'2';
        std::fs::write(&path, &corrupted).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let reopened = Engine::open(
            root.path(),
            model(),
            Limits {
                session_catalog: mode,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(reopened.corrupted_sessions().len(), 1);
        assert_eq!(reopened.corrupted_sessions()[0].id, original[0].id);
        let error = reopened.read(&original[0].id, true).await.unwrap_err();
        assert!(error.to_string().contains("integrity check"));
        assert_eq!(std::fs::read(&path).unwrap(), corrupted);
        reopened.shutdown().await;
    }
}

#[tokio::test]
async fn a_smaller_fact_set_and_thread_limit_rebuild_an_oversized_stale_cache() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(6, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        for thread in &original[..4] {
            std::fs::remove_file(root.path().join(format!("{}.json", thread.id))).unwrap();
        }
        let before = facts(root.path());
        for round in 0..2 {
            let engine = Engine::open(
                root.path(),
                model(),
                Limits {
                    session_catalog: mode,
                    max_threads: 2,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 2);
            if round == 1 {
                assert_eq!(
                    engine.store.loading_metrics()["cacheHits"],
                    2,
                    "已失效的旧目录不应导致每次重启都放弃缓存"
                );
                assert_eq!(engine.store.loading_metrics()["factsParsed"], 0);
            }
            assert_eq!(facts(root.path()), before);
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn interrupted_empty_sqlite_initialization_is_preserved_and_rebuilt() {
    for stage in [
        "empty-file",
        "wal-header",
        "application-header",
        "header-table",
        "full-schema",
    ] {
        let (root, original) = fixture(1, 128).await;
        std::fs::create_dir(root.path().join("catalog")).unwrap();
        let path = root.path().join("catalog/metadata.sqlite3");
        if stage == "empty-file" {
            std::fs::File::create(&path).unwrap();
        } else {
            let connection = rusqlite::Connection::open(&path).unwrap();
            connection.execute_batch("PRAGMA journal_mode=WAL").unwrap();
            if matches!(stage, "application-header" | "header-table" | "full-schema") {
                connection
                    .pragma_update(None, "application_id", APPLICATION)
                    .unwrap();
            }
            if matches!(stage, "header-table" | "full-schema") {
                connection.execute_batch("CREATE TABLE header(singleton INTEGER PRIMARY KEY CHECK(singleton=1),source TEXT NOT NULL)").unwrap();
            }
            if stage == "full-schema" {
                connection.execute_batch("CREATE TABLE metadata(id TEXT PRIMARY KEY,body TEXT NOT NULL) WITHOUT ROWID").unwrap();
            }
        }
        let interrupted = std::fs::read(&path).unwrap();
        let before = facts(root.path());
        let engine = open(root.path(), SessionCatalog::SqliteLazy);
        assert_eq!(
            engine
                .read(&original[0].id, true)
                .await
                .unwrap()
                .turns
                .len(),
            1
        );
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), SessionCatalog::SqliteLazy);
        assert_eq!(
            engine.store.loading_metrics()["cacheHits"],
            1,
            "{stage}: 中断初始化不能永久停用缓存"
        );
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
        let preserved = std::fs::read_dir(root.path().join("catalog"))
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("rejected-metadata-")
            })
            .any(|e| {
                std::fs::read(e.path().join("metadata.sqlite3"))
                    .is_ok_and(|bytes| bytes == interrupted)
            });
        assert!(preserved, "{stage}: 重建前保留初始化残片");
    }
}

#[tokio::test]
async fn cancellation_after_fact_validation_does_not_publish_partial_state() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(1, 1024).await;
        let engine = open(root.path(), mode);
        let cell = engine.lookup_cell(&original[0].id).await.unwrap();
        let base = cell
            .pending_registry
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .clone();
        let original_refs = Arc::strong_count(&base);
        let bindings = cell.bindings.write().await;
        let reader = {
            let engine = engine.clone();
            let id = original[0].id.clone();
            tokio::spawn(async move { engine.read(&id, true).await })
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            // 首次恢复只在事实验证之后克隆启动注册表；此时最后一个发布锁仍被本测试持有。
            while Arc::strong_count(&base) == original_refs {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        reader.abort();
        assert!(reader.await.unwrap_err().is_cancelled());
        assert!(!cell.state.is_loaded());
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
        assert!(engine.store.is_deferred(&original[0].id));
        drop(bindings);
        assert_eq!(
            serde_json::to_value(engine.read(&original[0].id, true).await.unwrap()).unwrap(),
            serde_json::to_value(&original[0]).unwrap()
        );
        assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 1);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn a_foreign_sqlite_schema_is_preserved_without_disabling_fact_reads() {
    let (root, original) = fixture(1, 128).await;
    std::fs::create_dir(root.path().join("catalog")).unwrap();
    let path = root.path().join("catalog/metadata.sqlite3");
    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('foreign bytes remain')").unwrap();
    }
    let before = std::fs::read(&path).unwrap();
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert_eq!(
        engine
            .read(&original[0].id, true)
            .await
            .unwrap()
            .turns
            .len(),
        1
    );
    engine.shutdown().await;
    drop(engine);
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[tokio::test]
async fn a_busy_metadata_writer_preserves_changed_facts_and_recovers_on_next_open() {
    let (root, mut original) = fixture(3, 128).await;
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    engine.shutdown().await;
    drop(engine);
    let writer = rusqlite::Connection::open(root.path().join("catalog/metadata.sqlite3")).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    original[0].name = Some("Session 7".into());
    std::fs::write(
        root.path().join(format!("{}.json", original[0].id)),
        encode(&original[0]).unwrap(),
    )
    .unwrap();
    let before = facts(root.path());
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert!(
        engine.store.loading_metrics()["cacheErrors"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert_eq!(
        engine.read(&original[0].id, false).await.unwrap().name,
        original[0].name
    );
    assert_eq!(facts(root.path()), before);
    engine.shutdown().await;
    drop(engine);
    writer.execute_batch("ROLLBACK").unwrap();
    drop(writer);
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert_eq!(engine.store.loading_metrics()["factsParsed"], 1);
    assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
    engine.shutdown().await;
    drop(engine);
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert_eq!(engine.store.loading_metrics()["cacheHits"], 3);
    assert_eq!(facts(root.path()), before);
    engine.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn linked_metadata_cache_paths_preserve_the_target_and_use_validated_facts() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        for hard_link in [false, true] {
            let (root, original) = fixture(1, 128).await;
            let outside = tempfile::tempdir().unwrap();
            let target = outside.path().join("sentinel");
            std::fs::write(&target, b"do not modify external cache target").unwrap();
            std::fs::create_dir(root.path().join("catalog")).unwrap();
            let path = root.path().join("catalog").join(if mode.is_sqlite() {
                "metadata.sqlite3"
            } else {
                "metadata.json"
            });
            if hard_link {
                std::fs::hard_link(&target, &path).unwrap();
            } else {
                std::os::unix::fs::symlink(&target, &path).unwrap();
            }
            let before = facts(root.path());
            let engine = open(root.path(), mode);
            assert!(
                engine.store.loading_metrics()["cacheErrors"]
                    .as_u64()
                    .unwrap()
                    > 0
            );
            assert_eq!(
                engine
                    .read(&original[0].id, true)
                    .await
                    .unwrap()
                    .turns
                    .len(),
                1
            );
            assert_eq!(facts(root.path()), before);
            engine.shutdown().await;
            drop(engine);
            assert_eq!(
                std::fs::read(&target).unwrap(),
                b"do not modify external cache target"
            );
            assert_eq!(
                std::fs::read(&path).unwrap(),
                b"do not modify external cache target"
            );
        }
    }
}

#[tokio::test]
async fn duplicate_cached_identities_rebuild_from_facts_instead_of_remaining_disabled() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, _) = fixture(2, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);
        if mode.is_sqlite() {
            let connection =
                rusqlite::Connection::open(root.path().join("catalog/metadata.sqlite3")).unwrap();
            connection
                .execute(
                    "UPDATE metadata SET body=(SELECT body FROM metadata ORDER BY id LIMIT 1)",
                    [],
                )
                .unwrap();
        } else {
            let path = root.path().join("catalog/metadata.json");
            let mut envelope: Envelope =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let mut rows: Vec<Cached> = serde_json::from_str(envelope.rows.get()).unwrap();
            rows[1] = rows[0].clone();
            let encoded = serde_json::to_string(&rows).unwrap();
            envelope.checksum = format!("{:x}", Sha256::digest(encoded.as_bytes()));
            envelope.rows = serde_json::value::RawValue::from_string(encoded).unwrap();
            std::fs::write(&path, serde_json::to_vec(&envelope).unwrap()).unwrap();
        }
        let before = facts(root.path());
        let engine = open(root.path(), mode);
        assert_eq!(engine.list(None, 100, None).await.unwrap().0.len(), 2);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 2);
        engine.shutdown().await;
        drop(engine);
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn server_status_publishes_queue_counts_without_message_or_configuration_content() {
    let root = tempfile::tempdir().unwrap();
    let engine = open(root.path(), SessionCatalog::Memory);
    let thread = engine.create("/workspace".into()).await.unwrap();
    let cell = engine.cell(&thread.id).await.unwrap();
    {
        let mut state = cell.state.lock().await;
        let desktop = state.thread.desktop.get_or_insert_with(Default::default);
        desktop.queue.paused = true;
        desktop.queue.items = ["pending", "running", "completed"]
            .into_iter()
            .enumerate()
            .map(|(index, status)| areal_protocol::desktop::QueueItem {
                queued_at_ms: None,
                id: format!("queue-{index}"),
                input: vec![Input::text("synthetic-private-message")],
                configuration: Default::default(),
                submitted_by: "owner".into(),
                status: status.into(),
                turn_id: None,
            })
            .collect();
    }
    let status = engine.server_status().await;
    assert_eq!(
        status["queues"],
        serde_json::json!([{"threadId":thread.id,"paused":true,"pending":1,"running":1}])
    );
    assert_eq!(status["pendingQueueItems"], 2);
    assert!(!status.to_string().contains("synthetic-private-message"));
    engine.shutdown().await;
}

#[tokio::test]
async fn lazy_catalog_normalizes_stale_empty_queue_pause_without_rewriting_disk() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        for archived in [false, true] {
            let (root, mut threads) = fixture(1, 512).await;
            let thread = &mut threads[0];
            let mut desktop = areal_protocol::desktop::DesktopState {
                archived,
                ..Default::default()
            };
            desktop.queue.revision = 2;
            desktop.queue.paused = true;
            desktop.queue.pause_reason = Some("serverDraining".into());
            thread.desktop = Some(desktop);
            let path = root.path().join(format!("{}.json", thread.id));
            let original_bytes = serde_json::to_vec_pretty(&serde_json::json!({
                "version": 14,
                "thread": thread
            }))
            .unwrap();
            std::fs::write(&path, &original_bytes).unwrap();

            // 冷启动与只读展开：内存中归零残留暂停标志，磁盘快照字节一字不改。
            let engine = open(root.path(), mode);
            let meta = engine.read(&thread.id, false).await.unwrap();
            let meta_queue = &meta.desktop.as_ref().unwrap().queue;
            assert!(!meta_queue.paused && meta_queue.pause_reason.is_none());
            assert_eq!(meta_queue.revision, 2);

            let full = engine.read(&thread.id, true).await.unwrap();
            let full_queue = &full.desktop.as_ref().unwrap().queue;
            assert!(!full_queue.paused && full_queue.pause_reason.is_none());
            assert_eq!(full_queue.revision, 2);
            assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
            engine.shutdown().await;
            drop(engine);

            // 热启动命中目录缓存后再展开，仍不失败且不重写磁盘快照。
            let engine = open(root.path(), mode);
            let warm = engine.read(&thread.id, true).await.unwrap();
            let warm_queue = &warm.desktop.as_ref().unwrap().queue;
            assert!(!warm_queue.paused && warm_queue.pause_reason.is_none());
            assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

            if !archived {
                // 后续用户真正发起提交时，不应被幽灵暂停阻塞，并自然将归零后的队列状态落盘。
                let deferred = engine.defer_goal_scheduler().unwrap();
                let queued = engine
                    .start_durable(
                        "owner".into(),
                        serde_json::from_value(serde_json::json!({
                            "requestId": "after-stale-pause",
                            "threadId": thread.id,
                            "input": [{"type": "text", "text": "follow up"}]
                        }))
                        .unwrap(),
                        true,
                    )
                    .await
                    .unwrap();
                assert_eq!(queued["queueRevision"].as_u64(), Some(3));
                drop(deferred);
                let persisted: Record =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                let persisted_queue = &persisted.thread.desktop.as_ref().unwrap().queue;
                assert!(!persisted_queue.paused && persisted_queue.pause_reason.is_none());
                assert_eq!(persisted_queue.items.len(), 1);
            }
            engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn unarchive_conversation_clears_stale_empty_queue_pause_in_memory_and_on_disk() {
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        let (root, mut threads) = fixture(1, 128).await;
        let thread = &mut threads[0];
        let mut desktop = areal_protocol::desktop::DesktopState {
            archived: true,
            ..Default::default()
        };
        desktop.queue.revision = 2;
        desktop.queue.paused = true;
        desktop.queue.pause_reason = Some("serverDraining".into());
        thread.desktop = Some(desktop);
        let path = root.path().join(format!("{}.json", thread.id));
        let original_bytes = serde_json::to_vec_pretty(&serde_json::json!({
            "version": 14,
            "thread": thread
        }))
        .unwrap();
        std::fs::write(&path, &original_bytes).unwrap();

        // 打开与只读查看均不能触碰磁盘快照字节。
        let engine = open(root.path(), mode);
        let meta = engine.read(&thread.id, false).await.unwrap();
        let meta_desktop = meta.desktop.as_ref().unwrap();
        assert!(meta_desktop.archived);
        assert!(!meta_desktop.queue.paused && meta_desktop.queue.pause_reason.is_none());

        let full = engine.read(&thread.id, true).await.unwrap();
        let full_desktop = full.desktop.as_ref().unwrap();
        assert!(full_desktop.archived);
        assert!(!full_desktop.queue.paused && full_desktop.queue.pause_reason.is_none());

        let (snapshot, _events) = engine.snapshot_and_subscribe(&thread.id).await.unwrap();
        let snapshot_desktop = snapshot.desktop.as_ref().unwrap();
        assert!(snapshot_desktop.archived);
        assert!(!snapshot_desktop.queue.paused && snapshot_desktop.queue.pause_reason.is_none());
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

        // 取消归档时，内存与落盘快照都必须同时保持 archived=false 且无残留暂停标志。
        let unarchived = engine
            .unarchive_conversation(thread.id.clone())
            .await
            .unwrap();
        assert_eq!(unarchived["archived"], false);

        for read_back in [
            engine.read(&thread.id, false).await.unwrap(),
            engine.read(&thread.id, true).await.unwrap(),
        ] {
            let desktop = read_back.desktop.as_ref().unwrap();
            assert!(!desktop.archived);
            assert!(!desktop.queue.paused);
            assert!(desktop.queue.pause_reason.is_none());
        }
        let live_queue = engine.queue(&thread.id).await.unwrap();
        assert!(!live_queue.paused);
        assert!(live_queue.pause_reason.is_none());

        let raw_disk_bytes = std::fs::read(&path).unwrap();
        assert_ne!(raw_disk_bytes, original_bytes);
        let raw_json: serde_json::Value = serde_json::from_slice(&raw_disk_bytes).unwrap();
        assert_eq!(raw_json["thread"]["desktop"]["archived"], false);
        assert_eq!(raw_json["thread"]["desktop"]["queue"]["paused"], false);
        assert!(raw_json["thread"]["desktop"]["queue"]["pauseReason"].is_null());

        let persisted: Record = serde_json::from_slice(&raw_disk_bytes).unwrap();
        let persisted_desktop = persisted.thread.desktop.as_ref().unwrap();
        assert!(!persisted_desktop.archived);
        assert!(!persisted_desktop.queue.paused);
        assert!(persisted_desktop.queue.pause_reason.is_none());
        engine.shutdown().await;
        drop(engine);

        // 重启后再次读取，归档状态与队列暂停状态保持一致。
        let engine = open(root.path(), mode);
        let reopened = engine.read(&thread.id, true).await.unwrap();
        let reopened_desktop = reopened.desktop.as_ref().unwrap();
        assert!(!reopened_desktop.archived);
        assert!(!reopened_desktop.queue.paused);
        assert!(reopened_desktop.queue.pause_reason.is_none());
        engine.shutdown().await;
    }
}

#[test]
fn lazy_catalog_schema_version_has_no_include_bytes_and_matches_contract_vector() {
    // 1. 静态防回退：禁止在 `store/lazy.rs` 重新引入 `include_bytes!` 造成跨文件全量重编译放大。
    let lazy_source =
        std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/store/lazy.rs"))
            .unwrap();
    assert!(
        !lazy_source.contains("include_bytes!"),
        "store/lazy.rs must use LAZY_CATALOG_SCHEMA_VERSION instead of include_bytes!"
    );
    assert_eq!(
        source_key(),
        format!("lazy-catalog-v{LAZY_CATALOG_SCHEMA_VERSION}-state-v{STATE_VERSION}")
    );

    // 2. 经由真实 Store::load_catalog 行写入器与行读取器（JSON + SQLite）验证确定性目录元数据契约向量：
    //    填充非默认尾轮（Failed + 非空 error + interruption + continuedFromTurnId + 非默认 usage）、
    //    真实 history_archive 段依赖（Dependency）与非默认 dynamicTools/toolsetRevision。
    //    修改任一投影字段（例如将 tail error 改为 None）都会同时触发字段断言与契约摘要失败，迫使递增 LAZY_CATALOG_SCHEMA_VERSION。
    let scratch = tempfile::tempdir().unwrap();
    let archive_segment = serde_json::to_vec(&serde_json::json!({
        "version": 1,
        "previous": null,
        "turns": [{
            "id": "turn-000",
            "status": "completed",
            "error": null,
            "items": [{
                "type": "agentMessage",
                "id": "msg-0",
                "text": "archived segment body"
            }]
        }],
        "source_thread_ids": ["11111111-1111-4111-8111-111111111111"]
    }))
    .unwrap();
    let archive_head = format!("{:x}", Sha256::digest(&archive_segment));
    std::fs::create_dir_all(scratch.path().join("history")).unwrap();
    std::fs::write(
        scratch.path().join("history").join(&archive_head),
        &archive_segment,
    )
    .unwrap();

    let canonical_id = "11111111-1111-4111-8111-111111111111";
    let canonical_raw = serde_json::json!({
        "version": 14,
        "thread": {
            "id": canonical_id,
            "sessionId": canonical_id,
            "parentThreadId": null,
            "preview": "Canonical lazy catalog contract vector",
            "name": "Contract Vector",
            "modelProvider": "fixture",
            "createdAt": 1700000000,
            "updatedAt": 1700000100,
            "status": {"type": "active", "activeFlags": []},
            "cwd": "/contract-vector",
            "cliVersion": "0.1.35",
            "source": "cli",
            "ephemeral": false,
            "historyArchive": {
                "head": archive_head,
                "throughItemId": "msg-0",
                "completedTurns": 1,
                "items": 1,
                "bytes": archive_segment.len()
            },
            "dynamicTools": [{
                "name": "contract_custom_tool",
                "description": "non-default dynamic tool definition",
                "inputSchema": {"type": "object", "properties": {"k": {"type": "string"}}}
            }],
            "toolsetRevision": 5,
            "desktop": {
                "configuration": {
                    "revision": 2,
                    "model": {"providerId": "fixture", "modelId": "fixture-model"},
                    "provider": null,
                    "profile": null
                },
                "plan": {"revision": 0, "steps": []},
                "loadedSkills": {},
                "queue": {
                    "revision": 4,
                    "paused": true,
                    "pauseReason": "serverDraining",
                    "items": []
                },
                "interactionRevision": 0,
                "interactions": [],
                "receipts": [],
                "uploads": [],
                "promptPrediction": {
                    "status": "pending",
                    "sourceTurnId": "turn-002",
                    "configurationRevision": 2
                }
            },
            "turns": [
                {
                    "id": "turn-001",
                    "status": "completed",
                    "error": null,
                    "startedAt": 1700000010,
                    "completedAt": 1700000050,
                    "durationMs": 40000,
                    "items": [{
                        "type": "agentMessage",
                        "id": "msg-1",
                        "text": "earlier turn body stripped from projection"
                    }]
                },
                {
                    "id": "turn-002",
                    "status": "failed",
                    "error": {
                        "message": "synthetic failed tail error",
                        "outcome": {
                            "code": "SYNTHETIC_FAILURE",
                            "class": "infrastructure",
                            "source": "contract_test"
                        }
                    },
                    "interruption": "coreRecovery",
                    "continuedFromTurnId": "turn-001",
                    "startedAt": 1700000060,
                    "completedAt": 1700000120,
                    "durationMs": 60000,
                    "usage": {
                        "inputTokens": 321,
                        "cachedInputTokens": 45,
                        "outputTokens": 67
                    },
                    "items": [{
                        "type": "agentMessage",
                        "id": "msg-2",
                        "text": "tail turn body stripped from projection"
                    }]
                }
            ]
        }
    });
    let canonical_bytes = serde_json::to_vec(&canonical_raw).unwrap();
    std::fs::write(
        scratch.path().join(format!("{canonical_id}.json")),
        &canonical_bytes,
    )
    .unwrap();

    // 通过真实 JSON 与 SQLite 写入/读取闭环验证每一非默认字段与行契约。
    let mut observed_vector_digests = Vec::new();
    for sqlite in [false, true] {
        let store_cold = Store::open(scratch.path()).unwrap();
        let cold_sessions = store_cold
            .load_catalog(16, 64 * 1024 * 1024, sqlite)
            .unwrap();
        assert!(
            store_cold.corrupted_sessions().is_empty(),
            "unexpected corrupted sessions: {:?}",
            store_cold.corrupted_sessions()
        );
        assert_eq!(cold_sessions.len(), 1);
        assert!(cold_sessions[0].pending_repair.is_none());
        assert!(cold_sessions[0].is_deferred());
        drop(store_cold);

        // 真实缓存行热读回：cacheHits 必须为 1、factsParsed 必须为 0。
        let store_warm = Store::open(scratch.path()).unwrap();
        let warm_sessions = store_warm
            .load_catalog(16, 64 * 1024 * 1024, sqlite)
            .unwrap();
        assert_eq!(store_warm.loading_metrics()["cacheHits"], 1);
        assert_eq!(store_warm.loading_metrics()["factsParsed"], 0);
        assert_eq!(warm_sessions.len(), 1);
        assert!(warm_sessions[0].is_deferred());
        drop(store_warm);

        let mut cache = MetadataCache::open(scratch.path(), sqlite).unwrap();
        let rows = cache.read(16).unwrap();
        let row = rows.get(canonical_id).expect("cached row written and read");
        assert_eq!(row.activity_at, 1700000120);
        assert_eq!(
            row.dependency.as_ref().map(|d| d.digest.as_str()),
            Some(archive_head.as_str())
        );
        assert_eq!(row.checksum().unwrap(), row.checksum);

        let projected = row.thread().unwrap();
        assert_eq!(projected.turns.len(), 1);
        let tail = &projected.turns[0];
        assert_eq!(tail.id, "turn-002");
        assert!(tail.items.is_empty());
        assert_eq!(tail.status, TurnStatus::Failed);
        assert_eq!(
            tail.error.as_ref().map(|e| e.message.as_str()),
            Some("synthetic failed tail error"),
            "tail turn error must survive lazy catalog projection"
        );
        assert_eq!(
            tail.interruption,
            Some(areal_protocol::TurnInterruption::CoreRecovery)
        );
        assert_eq!(tail.continued_from_turn_id.as_deref(), Some("turn-001"));
        assert_eq!(
            tail.usage
                .as_ref()
                .map(|u| (u.input_tokens, u.cached_input_tokens, u.output_tokens)),
            Some((321, 45, 67))
        );
        assert_eq!(
            projected.history_archive.as_ref().map(|a| a.head.as_str()),
            Some(archive_head.as_str())
        );
        assert_eq!(projected.dynamic_tools.len(), 1);
        assert_eq!(projected.dynamic_tools[0].name, "contract_custom_tool");
        assert_eq!(projected.toolset_revision, 5);
        let projected_desktop = projected.desktop.as_ref().unwrap();
        assert!(!projected_desktop.queue.paused);
        assert!(projected_desktop.queue.pause_reason.is_none());
        assert_eq!(projected_desktop.queue.revision, 4);
        assert!(matches!(
            projected_desktop.prompt_prediction,
            Some(areal_protocol::desktop::PromptPrediction::Unavailable { .. })
        ));

        let row_json = serde_json::to_value(row).unwrap();
        let row_keys: Vec<&str> = row_json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let contract_payload = serde_json::json!({
            "schemaVersion": LAZY_CATALOG_SCHEMA_VERSION,
            "stateVersion": STATE_VERSION,
            "sourceKey": source_key(),
            "activityAt": row.activity_at,
            "dependencyDigest": row.dependency.as_ref().map(|d| &d.digest),
            "rowKeys": row_keys,
            "projected": projected,
        });
        let digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&contract_payload).unwrap())
        );
        observed_vector_digests.push(digest);
    }
    assert_eq!(observed_vector_digests[0], observed_vector_digests[1]);

    // 将版本号与确定性向量摘要绑定为元组：若任一投影字段（尾轮 error/usage/interruption、归档依赖、
    // toolset、归一化语义或 Cached 字段集）变更，请同步评估兼容性并递增 LAZY_CATALOG_SCHEMA_VERSION。
    const EXPECTED_CONTRACT_VECTOR: (u32, &str) = (
        1,
        "3169b0568c21116b71188829195f1d212f0a6da60c78b90ec07bd19eb87baad7",
    );
    assert_eq!(
        (
            LAZY_CATALOG_SCHEMA_VERSION,
            observed_vector_digests[0].as_str()
        ),
        EXPECTED_CONTRACT_VECTOR,
        "lazy catalog contract vector drifted; bump LAZY_CATALOG_SCHEMA_VERSION and update EXPECTED_CONTRACT_VECTOR"
    );

    // 3. 验证归档态 activity_at 语义与运行中 hook 不可延迟的边界。
    let mut record = Store::decode_and_normalize_readonly(&canonical_bytes, None).unwrap();
    normalize_restored_readonly(&mut record.thread);
    let mut archived_thread = record.thread.clone();
    archived_thread.desktop.as_mut().unwrap().archived = true;
    assert_eq!(restored_activity_at(&archived_thread), 1700000100);
    assert!(catalog_projection(&archived_thread).turns.is_empty());

    let mut running_hook_thread = record.thread.clone();
    running_hook_thread
        .desktop
        .as_mut()
        .unwrap()
        .hook_runs
        .push(
            serde_json::from_value(serde_json::json!({
                "id": "hook-running",
                "pluginId": "p",
                "packageDigest": "pkg",
                "definitionDigest": "def",
                "event": "SessionStart",
                "turnId": null,
                "toolUseId": null,
                "operationId": null,
                "outcome": "running",
                "asynchronous": false,
                "delivered": false,
                "output": null,
                "inspection": null
            }))
            .unwrap(),
        );
    assert!(!eligible(&running_hook_thread));
}

#[tokio::test]
async fn mismatched_lazy_catalog_source_key_rebuilds_cache_without_touching_facts() {
    for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
        let (root, original) = fixture(2, 128).await;
        let engine = open(root.path(), mode);
        engine.shutdown().await;
        drop(engine);

        if mode.is_sqlite() {
            let connection =
                rusqlite::Connection::open(root.path().join("catalog/metadata.sqlite3")).unwrap();
            connection
                .execute(
                    "UPDATE header SET source=?1 WHERE singleton=1",
                    ["stale-sha256-source-key"],
                )
                .unwrap();
        } else {
            let path = root.path().join("catalog/metadata.json");
            let mut envelope: Envelope =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            envelope.source = "stale-sha256-source-key".into();
            std::fs::write(&path, serde_json::to_vec(&envelope).unwrap()).unwrap();
        }

        let before = facts(root.path());
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 0);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 2);
        assert_eq!(
            engine
                .read(&original[0].id, true)
                .await
                .unwrap()
                .turns
                .len(),
            1
        );
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
        drop(engine);

        // 重建后下一次打开应当命中新版缓存。
        let engine = open(root.path(), mode);
        assert_eq!(engine.store.loading_metrics()["cacheHits"], 2);
        assert_eq!(engine.store.loading_metrics()["factsParsed"], 0);
        assert_eq!(facts(root.path()), before);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn startup_default_catalog_reopens_a_hundred_sessions_without_body_reads() {
    let (root, threads) = fixture(100, 8192).await;
    let before = facts(root.path());
    let mode = SessionCatalog::default();
    assert!(!root.path().join("catalog/metadata.sqlite3").exists());
    let first = open(root.path(), mode);
    first.recover_desktop_default_models().await.unwrap();
    assert_eq!(first.store.loading_metrics()["factsParsed"], 100);
    first.shutdown().await;
    drop(first);
    assert!(root.path().join("catalog/metadata.sqlite3").is_file());
    let start = std::time::Instant::now();
    let engine = open(root.path(), mode);
    // 恢复不能等待已建立投影的会话锁。
    let cell = engine.lookup_cell(&threads[0].id).await.unwrap();
    let guard = cell.state.lock().await;
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        engine.recover_desktop_default_models(),
    )
    .await
    .unwrap()
    .unwrap();
    drop(guard);
    eprintln!("100 cached sessions: {:?}", start.elapsed());
    assert_eq!(engine.store.preflight_bytes, 100 * 64);
    let metrics = engine.store.loading_metrics();
    assert_eq!(metrics["metadataBackend"], "sqlite");
    assert_eq!(metrics["cacheHits"], 100);
    assert_eq!(metrics["deferredSessions"], 100);
    assert_eq!(metrics["factBytesParsed"], 0);
    assert_eq!(metrics["historyMaterializations"], 0);
    assert_eq!(before, facts(root.path()));
    engine.shutdown().await;
}

#[tokio::test]
async fn startup_unchanged_catalog_preserves_file_across_both_installers() {
    let root = tempfile::tempdir().unwrap();
    let first = open(root.path(), SessionCatalog::SqliteLazy);
    first.install_default_skills(vec![]).unwrap();
    first.install_configured_models(Default::default()).unwrap();
    first.shutdown().await;
    drop(first);
    let path = root.path().join("desktop/catalog.json");
    let stamp = std::time::UNIX_EPOCH + std::time::Duration::from_secs(100);
    File::open(&path).unwrap().set_modified(stamp).unwrap();
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    engine.install_default_skills(vec![]).unwrap();
    assert_eq!(path.metadata().unwrap().modified().unwrap(), stamp);
    engine
        .install_configured_models(Default::default())
        .unwrap();
    assert_eq!(path.metadata().unwrap().modified().unwrap(), stamp);
    engine.shutdown().await;
}

#[tokio::test]
async fn startup_recovers_only_missing_default_model_revisions() -> anyhow::Result<()> {
    let (root, mut threads) = fixture(2, 8).await;
    for (n, thread) in threads.iter_mut().enumerate() {
        let mut desktop = areal_protocol::desktop::DesktopState::default();
        let mut last = desktop.configuration.clone();
        last.default_model_revision = Some("last".into());
        thread.turns[0].configuration = Some(last);
        if n == 1 {
            desktop.configuration.default_model_revision = Some("pinned".into());
        }
        thread.desktop = Some(desktop);
        std::fs::write(
            root.path().join(format!("{}.json", thread.id)),
            encode(thread)?,
        )?;
    }
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert_eq!(engine.pending_default_models, [threads[0].id.clone()]);
    engine.recover_desktop_default_models().await?;
    assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);
    engine.shutdown().await;
    drop(engine);
    let engine = open(root.path(), SessionCatalog::SqliteLazy);
    assert!(engine.pending_default_models.is_empty());
    for (thread, revision) in threads.iter().zip(["last", "pinned"]) {
        let saved = engine.store.read_thread_record(&thread.id).await?;
        assert_eq!(
            saved
                .desktop
                .unwrap()
                .configuration
                .default_model_revision
                .as_deref(),
            Some(revision)
        );
    }
    engine.shutdown().await;
    Ok(())
}
