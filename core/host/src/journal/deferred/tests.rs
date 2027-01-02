use super::*;
use Action::*;
use uuid::Uuid;

pub(crate) fn key() -> Key {
    Key {
        principal: "device".into(),
        execution_project_id: "project".into(),
        thread_id: "thread".into(),
        command_id: Uuid::new_v4(),
    }
}
pub(crate) fn submit(text: &str) -> Action {
    let params = json!({"executionProjectId":"project","threadId":"thread","draftRevision":1,"text":text,"expectedConfigRevision":2});
    Submit(Box::new(Input {
        logical_project_id: "logical".into(),
        source: "source".into(),
        grant_revision: 1,
        registration_digest: storage::digest(b"registration"),
        params: serde_json::from_value(params).unwrap(),
    }))
}
pub(crate) fn fence() -> Box<Fence> {
    Box::new(Fence {
        request_id: Uuid::new_v4(),
        method: "areal/turn/submit".into(),
        digest: storage::digest(b"submit"),
        store_binding: CreationAdmission {
            identity: "store".into(),
            journal_epoch: Uuid::new_v4().to_string(),
            core_instance_id: Uuid::new_v4().to_string(),
        },
        service_id: "service".into(),
        generation: "generation".into(),
        ownership_token: Uuid::new_v4(),
    })
}
#[tokio::test]
async fn deferred_duplicate_returns_same_durable_receipt() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let (a, b) = tokio::join!(
        journal.deferred(&k, submit("private")),
        journal.deferred(&k, submit("private"))
    );
    let a = a?;
    assert_eq!(a.receipt_sequence, b?.receipt_sequence);
    let reopened = Journal::new(root.path())?;
    let b = reopened.deferred(&k, submit("private")).await?;
    assert_eq!(a.receipt_sequence, b.receipt_sequence);
    assert_eq!(a.stored_at_ms, b.stored_at_ms);
    assert!(
        !reopened
            .native_snapshot("project")
            .await?
            .1
            .to_string()
            .contains("private")
    );
    Ok(())
}
#[tokio::test]
async fn deferred_conflict_and_payload_bounds() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let mut k = key();
    journal.deferred(&k, submit("a")).await?;
    assert_eq!(
        journal
            .deferred(&k, submit("b"))
            .await
            .err()
            .unwrap()
            .to_string(),
        "COMMAND_CONFLICT"
    );
    k.principal = "other".into();
    assert_eq!(
        journal.deferred(&k, Read).await.err().unwrap().to_string(),
        "NOT_FOUND"
    );
    assert!(
        journal
            .deferred(&k, submit(&"x".repeat(65537)))
            .await
            .is_err()
    );
    journal.deferred(&k, submit("b")).await?;
    Ok(())
}
#[tokio::test]
async fn deferred_cancel_and_dispatch_race() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    for phase in 0..3 {
        let k = key();
        let stored = journal.deferred(&k, submit("private")).await?;
        let rev = stored.receipt_sequence;
        if phase == 0 {
            let (cancel, claim) =
                tokio::join!(biased; journal.deferred(&k,Cancel),journal.deferred(&k,Claim(rev)));
            assert!(matches!(cancel?.phase, Phase::Cancelled) && claim.is_err());
            continue;
        }
        let claim = journal.deferred(&k, Claim(rev)).await?;
        let dispatch = journal.deferred(&k, Dispatch(claim.receipt_sequence, fence()));
        let cancel = journal.deferred(&k, Cancel);
        if phase == 1 {
            let (c, d) = tokio::join!(biased;cancel,dispatch);
            assert!(matches!(c?.phase, Phase::Cancelled) && d.is_err());
        } else {
            let (d, c) = tokio::join!(biased;dispatch,cancel);
            let d = d?;
            assert!(matches!(d.phase, Phase::Dispatching));
            let c = c?;
            assert!(c.cancel_requested && matches!(c.phase, Phase::Dispatching));
            assert!(c.receipt_sequence > d.receipt_sequence);
            for proof in [
                Completion::Dispatched(Uuid::new_v4()),
                Completion::BeforeDispatch(c.receipt_sequence),
            ] {
                assert!(
                    journal
                        .deferred(&k, Finish(proof, Phase::Unknown))
                        .await
                        .is_err()
                );
            }
            let done = journal
                .deferred(
                    &k,
                    Finish(
                        Completion::Dispatched(d.fence.unwrap().ownership_token),
                        Phase::Accepted {
                            target: Target::TurnId("turn".into()),
                        },
                    ),
                )
                .await?;
            assert!(done.input.is_none() && done.cancel_requested);
            assert_eq!(serde_json::to_value(done.receipt()?)?["turnId"], "turn");
        }
    }
    let path = root
        .path()
        .join("host/journals/records")
        .join(format!("{}.json", storage::digest(b"project")));
    assert_eq!(
        std::fs::metadata(root.path().join("host/host.db"))?
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(!String::from_utf8(crate::records::fixture::read(&path))?.contains("private"));
    Ok(())
}
#[tokio::test]
async fn deferred_restart_reclaims_only_before_dispatch() -> Result<()> {
    let root = tempfile::tempdir()?;
    let old = Journal::new(root.path())?;
    let a = key();
    // 两个线程才能同时有 preparing 和 dispatching 队首。
    let b = Key {
        thread_id: "other".into(),
        ..key()
    };
    let message = |k: &Key| {
        let Submit(mut input) = submit("message") else {
            unreachable!()
        };
        input.params.thread_id.clone_from(&k.thread_id);
        Submit(input)
    };
    let mut seq = 0;
    let binding = fence();
    for k in [&a, &b] {
        let stored = old.deferred(k, message(k)).await?;
        let claim = old.deferred(k, Claim(stored.receipt_sequence)).await?;
        if k == &a {
            seq = claim.receipt_sequence;
        } else {
            old.deferred(k, Dispatch(claim.receipt_sequence, binding.clone()))
                .await?;
        }
    }
    let new = Journal::new(root.path())?;
    let row = new.deferred(&a, Read).await?;
    assert!(matches!(row.phase, Phase::Stored) && row.receipt_sequence > seq);
    let claim = new.deferred(&a, Claim(row.receipt_sequence)).await?;
    assert!(
        old.deferred(&a, Dispatch(claim.receipt_sequence, fence()))
            .await
            .is_err()
    );
    let unknown = new.deferred(&b, message(&b)).await?;
    assert!(matches!(unknown.phase, Phase::Unknown));
    assert_eq!(unknown.fence.unwrap().request_id, binding.request_id);
    assert!(
        new.deferred(&b, Claim(unknown.receipt_sequence))
            .await
            .is_err()
    );
    let finish = || {
        Finish(
            Completion::Dispatched(binding.ownership_token),
            Phase::Accepted {
                target: Target::TurnId("original".into()),
            },
        )
    };
    assert!(old.deferred(&b, finish()).await.is_err());
    new.deferred(&b, Cancel).await?;
    assert!(matches!(
        new.deferred(&b, finish()).await?.phase,
        Phase::Accepted { .. }
    ));
    assert!(new.deferred(&b, finish()).await.is_err());
    Ok(())
}

#[tokio::test]
async fn deferred_quota_and_failed_fence_keep_the_original_request() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let stored = journal.deferred(&k, submit("original")).await?;
    let claimed = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    FAIL_RECORD_WRITES.set(true);
    let failure = journal
        .deferred(&k, Dispatch(claimed.receipt_sequence, fence()))
        .await;
    FAIL_RECORD_WRITES.set(false);
    assert!(failure.is_err());
    let current = journal.deferred(&k, Read).await?;
    assert!(current.fence.is_none() && matches!(current.phase, Phase::Preparing));
    assert_eq!(current.receipt_sequence, claimed.receipt_sequence);
    for _ in 1..MAX_PENDING {
        journal.deferred(&key(), submit("x")).await?;
    }
    assert!(journal.deferred(&key(), submit("full")).await.is_err());
    assert_eq!(
        journal
            .deferred(&k, submit("original"))
            .await?
            .receipt_sequence,
        claimed.receipt_sequence
    );
    let error = serde_json::from_value(json!({"code":"TARGET_CHANGED","message":"changed"}))?;
    let rejected = journal
        .deferred(
            &k,
            Finish(
                Completion::BeforeDispatch(current.receipt_sequence),
                Phase::Rejected { error },
            ),
        )
        .await?;
    assert!(rejected.input.is_none());
    assert_eq!(
        serde_json::to_value(rejected.receipt()?)?["error"]["code"],
        "TARGET_CHANGED"
    );
    journal.deferred(&key(), submit("available")).await?;
    Ok(())
}

#[tokio::test]
async fn deferred_lost_ack_stays_in_order_and_keeps_demand() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    journal.native_revision("project").await?;
    let (entered, release) = pause_next_write();
    {
        let admission = journal.deferred(&k, submit("lost"));
        tokio::pin!(admission);
        tokio::select! {_ = &mut admission=>panic!("write has not been released"),result=entered=>result?}
    }
    assert!(journal.deferred_demand(Some("project")));
    release.send(())?;
    let row = journal.deferred(&k, Read).await?;
    assert!(journal.deferred_demand(None));
    let claim = journal.deferred(&k, Claim(row.receipt_sequence)).await?;
    let sent = journal
        .deferred(&k, Dispatch(claim.receipt_sequence, fence()))
        .await?;
    let accepted = journal
        .deferred(
            &k,
            Finish(
                Completion::Dispatched(sent.fence.unwrap().ownership_token),
                Phase::Accepted {
                    target: Target::QueueItemId("queued".into()),
                },
            ),
        )
        .await?;
    let receipt = serde_json::to_value(accepted.receipt()?)?;
    assert_eq!(receipt["queueItemId"], "queued");
    assert!(receipt.get("turnId").is_none() && !journal.deferred_demand(None));
    let new = Journal::new(root.path())?;
    assert_eq!(
        serde_json::to_value(new.deferred(&k, submit("lost")).await?.receipt()?)?,
        receipt
    );
    Ok(())
}

#[tokio::test]
async fn r2_quarantined_recovery_does_not_hold_host_demand() -> Result<()> {
    for corrupt in [true, false] {
        let root = tempfile::tempdir()?;
        let k = key();
        let journal = Journal::new(root.path())?;
        journal.deferred(&k, submit("a")).await?;
        drop(journal);
        let path = root
            .path()
            .join("host/journals/records")
            .join(format!("{}.json", storage::digest(b"project")));
        if corrupt {
            let mut record: Record = crate::records::read(&path)?;
            record.deferred_send_v1[0].semantic_digest = storage::digest(b"corrupt");
            crate::records::write(&path, &record)?;
        }
        let original = crate::records::fixture::read(&path);
        FAIL_RECORD_WRITES.set(!corrupt);
        let reopened = Journal::new(root.path());
        FAIL_RECORD_WRITES.set(false);
        let reopened = reopened?;
        assert!(reopened.is_project_corrupt("project"));
        assert!(!reopened.deferred_demand(None));
        assert!(!reopened.deferred_demand(Some("project")));
        assert!(reopened.deferred(&k, Read).await.is_err());
        assert_eq!(crate::records::fixture::read(&path), original);
    }
    Ok(())
}

#[tokio::test]
async fn r2_frozen_retry_does_not_replace_original_grant() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let stored = journal.deferred(&k, submit("a")).await?;
    let Submit(mut retry) = submit("a") else {
        unreachable!()
    };
    retry.grant_revision = 2;
    retry.registration_digest = storage::digest(b"new");
    retry.source = "different".into();
    let duplicate = journal.deferred(&k, Submit(retry.clone())).await?;
    assert_eq!(duplicate.receipt_sequence, stored.receipt_sequence);
    assert_eq!(duplicate.input.unwrap().grant_revision, 1);
    let done = journal.deferred(&k, Cancel).await?;
    assert_eq!(
        journal
            .deferred(&k, Submit(retry.clone()))
            .await?
            .receipt_sequence,
        done.receipt_sequence
    );
    retry.logical_project_id = "other".into();
    assert_eq!(
        journal
            .deferred(&k, Submit(retry))
            .await
            .err()
            .unwrap()
            .to_string(),
        "COMMAND_CONFLICT"
    );
    Ok(())
}

#[tokio::test]
async fn r2_command_conflict_across_threads() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let stored = journal.deferred(&k, submit("a")).await?;
    let mut other = k.clone();
    other.thread_id = "elsewhere".into();
    let Submit(mut retry) = submit("a") else {
        unreachable!()
    };
    retry.params.thread_id = other.thread_id.clone();
    assert_eq!(
        journal
            .deferred(&other, Submit(retry))
            .await
            .err()
            .unwrap()
            .to_string(),
        "COMMAND_CONFLICT"
    );
    for action in [
        Cancel,
        Read,
        Claim(stored.receipt_sequence),
        Dispatch(stored.receipt_sequence, fence()),
    ] {
        assert_eq!(
            journal
                .deferred(&other, action)
                .await
                .err()
                .unwrap()
                .to_string(),
            "NOT_FOUND"
        );
    }
    assert_eq!(
        journal.deferred(&k, Read).await?.receipt_sequence,
        stored.receipt_sequence
    );
    Ok(())
}

#[tokio::test]
async fn r2_model_selection_checks_utf8_bytes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    for (provider, model, valid) in [
        ("".into(), "x".into(), false),
        ("x".into(), "".into(), false),
        ("x".repeat(129), "x".into(), false),
        ("x".into(), "模".repeat(43), false),
        ("x".repeat(128), "é".repeat(64), true),
    ] {
        let Submit(mut input) = submit("a") else {
            unreachable!()
        };
        input.params.model = Some(areal_protocol::host::RemoteModelSelection {
            provider_id: provider,
            model_id: model,
        });
        assert_eq!(journal.deferred(&key(), Submit(input)).await.is_ok(), valid);
    }
    Ok(())
}

#[tokio::test]
async fn r2_missing_lookup_never_creates_a_record() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    for action in [Read, Cancel, Claim(1), Dispatch(2, fence())] {
        assert_eq!(
            journal
                .deferred(&key(), action)
                .await
                .err()
                .unwrap()
                .to_string(),
            "NOT_FOUND"
        );
        assert_eq!(
            crate::records::list(&root.path().join("host/journals/records"))?.len(),
            0
        );
    }
    Ok(())
}

#[tokio::test]
async fn r2_reserved_id_collision_returns_a_wire_error() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let params = json!({"requestId":Uuid::new_v4(),"expectedGeneration":"g","projectId":"project","expectedRevision":0,"sha256":storage::digest(b"x"),"byteLength":1});
    let (entered, release) = pause_next_write();
    let first = journal.dispatch("journal.prepare", params.clone(), "first");
    let collide = async {
        entered.await.unwrap();
        let error = journal
            .dispatch("journal.prepare", params, "second")
            .await
            .unwrap_err();
        release.send(()).unwrap();
        error
    };
    let (first, error) = tokio::join!(biased;first,collide);
    assert_eq!(first?["state"], "prepared");
    assert_eq!(
        error.downcast_ref::<crate::wire::Error>().map(|e| e.code),
        Some("requestConflict")
    );
    Ok(())
}
#[tokio::test]
async fn deferred_lookup_and_fifo_survive_release_and_restart() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let first = key();
    let second = key();
    assert!(
        journal
            .deferred_find("other", "logical", first.command_id)
            .await?
            .is_none()
    );
    assert_eq!(
        crate::records::list(&root.path().join("host/journals/records"))?.len(),
        0
    );
    let a = journal.deferred(&first, submit("one")).await?;
    let b = journal.deferred(&second, submit("two")).await?;
    assert!(b.stored_at_ms > a.stored_at_ms);
    assert!(
        journal
            .deferred(&second, Claim(b.receipt_sequence))
            .await
            .is_err()
    );
    let claimed = journal.deferred(&first, Claim(a.receipt_sequence)).await?;
    let returned = journal
        .deferred(&first, Release(claimed.receipt_sequence))
        .await?;
    assert!(matches!(returned.phase, Phase::Stored));
    assert!(
        journal
            .deferred(&first, Dispatch(claimed.receipt_sequence, fence()))
            .await
            .is_err()
    );
    let journal = Journal::new(root.path())?;
    assert!(journal.deferred_heads(None).as_slice() == std::slice::from_ref(&first));
    assert!(
        journal
            .deferred_find("other", "logical", first.command_id)
            .await?
            .is_none()
    );
    assert!(
        journal
            .deferred_find("device", "other", first.command_id)
            .await?
            .is_none()
    );
    assert!(
        journal
            .deferred_find("device", "logical", first.command_id)
            .await?
            .unwrap()
            .key
            == first
    );
    journal.deferred(&first, Cancel).await?;
    assert!(journal.deferred_heads(Some("project")) == [second]);
    Ok(())
}

#[tokio::test]
async fn deferred_claim_at_expiry_rejects_and_scrubs() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let mut row = journal.deferred(&key(), submit("private")).await?;
    assert!(row.advance(Claim(row.receipt_sequence), row.expires_at_ms)?);
    assert!(matches!(row.phase, Phase::Rejected { ref error } if error.code == "EXPIRED"));
    assert!(row.input.is_none() && row.fence.is_none() && row.settled_at.is_some());
    Ok(())
}

#[tokio::test]
async fn deferred_blocks_native_admission_only_on_unsettled_target() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let stored = journal.deferred(&k, submit("first")).await?;
    let claim = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    let native = json!({"operationId":Uuid::new_v4(),"method":"areal/turn/submit","params":{"threadId":"thread"}});
    journal.native_preflight("project", &native, true).await?;
    let mut legacy = native.clone();
    legacy["remote"] = json!({"method":"session.send"});
    assert!(
        journal
            .native_preflight("project", &legacy, true)
            .await
            .unwrap_err()
            .is::<PendingTarget>()
    );
    assert!(
        journal
            .native_admit("project", legacy, true)
            .await
            .unwrap_err()
            .is::<PendingTarget>()
    );
    let proof = fence();
    let token = proof.ownership_token;
    journal
        .deferred(&k, Dispatch(claim.receipt_sequence, proof))
        .await?;
    for unknown in [false, true] {
        if unknown {
            journal
                .deferred(&k, Finish(Completion::Dispatched(token), Phase::Unknown))
                .await?;
        }
        journal.native_preflight("project", &native, false).await?;
        let mut other = native.clone();
        other["params"]["threadId"] = json!("other");
        journal.native_preflight("project", &other, true).await?;
        assert!(
            journal
                .native_preflight("project", &native, true)
                .await
                .unwrap_err()
                .is::<PendingTarget>()
        );
        assert!(
            journal
                .native_admit("project", native.clone(), true)
                .await
                .unwrap_err()
                .is::<PendingTarget>()
        );
    }
    journal
        .deferred(
            &k,
            Finish(
                Completion::Dispatched(token),
                Phase::Accepted {
                    target: Target::TurnId("turn".into()),
                },
            ),
        )
        .await?;
    journal.native_admit("project", native, true).await
}

#[tokio::test]
async fn deferred_unsent_release_requires_live_token_and_honors_cancel() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let stored = journal.deferred(&k, submit("private")).await?;
    let claim = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    let proof = fence();
    let token = proof.ownership_token;
    journal
        .deferred(&k, Dispatch(claim.receipt_sequence, proof))
        .await?;
    assert!(
        journal
            .deferred(&k, ReleaseUnsent(Uuid::new_v4()))
            .await
            .is_err()
    );
    journal.deferred(&k, Cancel).await?;
    let cancelled = journal.deferred(&k, ReleaseUnsent(token)).await?;
    assert!(matches!(cancelled.phase, Phase::Cancelled));
    assert!(cancelled.input.is_none() && cancelled.fence.is_none());
    let k = key();
    let stored = journal.deferred(&k, submit("second")).await?;
    let claim = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    let proof = fence();
    let token = proof.ownership_token;
    journal
        .deferred(&k, Dispatch(claim.receipt_sequence, proof))
        .await?;
    let restarted = Journal::new(root.path())?;
    assert!(restarted.deferred(&k, ReleaseUnsent(token)).await.is_err());
    assert!(matches!(
        restarted.deferred(&k, Read).await?.phase,
        Phase::Unknown
    ));
    Ok(())
}

#[tokio::test]
async fn deferred_updates_follow_commits_and_isolate_slow_readers() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let k = key();
    let slow = journal.subscribe_deferred(k.principal.clone());
    let mut active = journal.subscribe_deferred(k.principal.clone());
    let mut row = journal.deferred(&k, submit("private")).await?;
    let mut last = 0;
    let mut check = |row: &Row| -> Result<()> {
        let update = active.try_recv()?;
        assert_eq!(update.logical, "logical");
        assert_eq!(
            serde_json::to_value(&update.event)?,
            json!({"event":"command.updated","receipt":row.receipt()?})
        );
        assert!(row.receipt_sequence > last);
        last = row.receipt_sequence;
        Ok(())
    };
    check(&row)?;
    for _ in 0..=slow.max_capacity() / 2 {
        let claim = journal.deferred(&k, Claim(row.receipt_sequence)).await?;
        check(&claim)?;
        row = journal
            .deferred(&k, Release(claim.receipt_sequence))
            .await?;
        check(&row)?;
    }
    assert!(slow.is_closed());
    let claim = journal.deferred(&k, Claim(row.receipt_sequence)).await?;
    check(&claim)?;
    let dispatch = journal
        .deferred(&k, Dispatch(claim.receipt_sequence, fence()))
        .await?;
    check(&dispatch)?;
    let token = dispatch.fence.unwrap().ownership_token;
    let unknown = journal
        .deferred(&k, Finish(Completion::Dispatched(token), Phase::Unknown))
        .await?;
    check(&unknown)?;
    let rejected = journal
        .deferred(
            &k,
            Finish(
                Completion::Dispatched(token),
                Phase::rejected("TARGET_CHANGED"),
            ),
        )
        .await?;
    check(&rejected)?;
    journal.deferred(&k, Read).await?;
    journal.deferred(&k, submit("private")).await?;
    assert!(active.is_empty());
    Ok(())
}

#[tokio::test]
async fn deferred_sequence_survives_clock_rollback_and_receipt_updates() -> Result<()> {
    let root = tempfile::tempdir()?;
    let first = key();
    let journal = Journal::new(root.path())?;
    let stored = journal.deferred(&first, submit("one")).await?;
    drop(journal);
    let path = root
        .path()
        .join("host/journals/records")
        .join(format!("{}.json", storage::digest(b"project")));
    let mut record: Record = crate::records::read(&path)?;
    let future = stored.stored_at_ms + 60_000;
    record.deferred_send_v1[0].stored_at_ms = future;
    crate::records::write(&path, &record)?;
    let journal = Journal::new(root.path())?;
    let second = journal.deferred(&key(), submit("two")).await?;
    let claimed = journal
        .deferred(&first, Claim(stored.receipt_sequence))
        .await?;
    assert!(claimed.receipt_sequence > second.receipt_sequence);
    assert_eq!(claimed.stored_at_ms, future);
    assert_eq!(second.stored_at_ms, future + 1);
    Ok(())
}

#[tokio::test]
async fn deferred_private_original_survives_crash_and_atomic_write_failure() -> Result<()> {
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let db = crate::host_db::open(&root.path().join("host"))?;
    let k = key();
    let Submit(mut input) = submit("unsent original") else {
        unreachable!()
    };
    input.params.attachments = Some(serde_json::from_value(json!([
        {"type":"file","url":"areal://blob/keep-me","name":"original.txt","mimeType":"text/plain"}
    ]))?);
    let stored = journal.deferred(&k, Submit(input)).await?;
    let claim = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    let binding = fence();
    let token = binding.ownership_token;
    let dispatch = journal
        .deferred(&k, Dispatch(claim.receipt_sequence, binding))
        .await?;
    db.execute_batch(
        "CREATE TRIGGER fail_redaction BEFORE UPDATE ON host_journal
        WHEN NEW.kind='journals/records' BEGIN SELECT RAISE(ABORT,'redaction failed'); END;",
    )?;
    assert!(
        journal
            .deferred(&k, Finish(Completion::Dispatched(token), Phase::Unknown))
            .await
            .is_err()
    );
    let failed = Journal::new(root.path())?;
    assert!(failed.deferred(&k, Read).await.is_err());
    let original = journal.deferred(&k, Read).await?;
    assert_eq!(json!(original), json!(dispatch));
    db.execute_batch("DROP TRIGGER fail_redaction")?;
    failed.native_revision("healthy").await?;
    let restarted = Journal::new(root.path())?;
    let unknown = restarted.deferred(&k, Read).await?;
    assert!(unknown.input.is_none() && matches!(unknown.phase, Phase::Unknown));
    let protected = || -> Result<Value> {
        let bytes: Vec<u8> = db.query_row(
            "SELECT original FROM deferred_protected_inputs WHERE command_id=? AND content_verified=1",
            [k.command_id.to_string()], |r| r.get(0))?;
        Ok(serde_json::from_slice(&bytes)?)
    };
    assert_eq!(protected()?, json!(dispatch));
    restarted.deferred(&k, Cancel).await?;
    let next = Journal::new(root.path())?;
    assert_eq!(protected()?, json!(dispatch));
    next.deferred(
        &k,
        Finish(
            Completion::Dispatched(token),
            Phase::Accepted {
                target: Target::TurnId("received".into()),
            },
        ),
    )
    .await?;
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM deferred_protected_inputs", [], |r| {
            r.get::<_, i64>(0)
        })?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn deferred_runtime_failure_retains_input_and_legacy_unknown_never_invents_it() -> Result<()>
{
    let root = tempfile::tempdir()?;
    let journal = Journal::new(root.path())?;
    let db = crate::host_db::open(&root.path().join("host"))?;
    let k = key();
    let stored = journal.deferred(&k, submit("keep")).await?;
    journal
        .deferred(
            &k,
            Finish(
                Completion::BeforeDispatch(stored.receipt_sequence),
                Phase::rejected("EXPIRED"),
            ),
        )
        .await?;
    let original: Vec<u8> =
        db.query_row("SELECT original FROM deferred_protected_inputs", [], |r| {
            r.get(0)
        })?;
    assert_eq!(serde_json::from_slice::<Value>(&original)?, json!(stored));
    let k = key();
    let stored = journal.deferred(&k, submit("lost in old version")).await?;
    let claim = journal.deferred(&k, Claim(stored.receipt_sequence)).await?;
    let binding = fence();
    let token = binding.ownership_token;
    let dispatch = journal
        .deferred(&k, Dispatch(claim.receipt_sequence, binding))
        .await?;
    let unknown = journal
        .deferred(&k, Finish(Completion::Dispatched(token), Phase::Unknown))
        .await?;
    let id = k.command_id.to_string();
    let original: Vec<u8> = db.query_row(
        "SELECT original FROM deferred_protected_inputs WHERE command_id=?",
        [&id],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_slice::<Value>(&original)?, json!(dispatch));
    db.execute(
        "DELETE FROM deferred_protected_inputs WHERE command_id=?",
        [&id],
    )?;
    let reopened = Journal::new(root.path())?;
    let legacy = reopened.deferred(&k, Read).await?;
    assert!(matches!(legacy.phase, Phase::Unknown) && legacy.input.is_none());
    let evidence: Vec<u8> = db.query_row(
        "SELECT original FROM deferred_protected_inputs WHERE command_id=? AND content_verified=0",
        [&id],
        |r| r.get(0),
    )?;
    assert_eq!(serde_json::from_slice::<Value>(&evidence)?, json!(unknown));
    assert!(
        reopened
            .deferred(&k, Claim(legacy.receipt_sequence))
            .await
            .is_err()
    );
    Ok(())
}
