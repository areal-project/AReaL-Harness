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
fn fence() -> Box<Fence> {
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
            assert!(matches!(d?.phase, Phase::Dispatching));
            let c = c?;
            assert!(c.cancel_requested && matches!(c.phase, Phase::Dispatching));
            let done = journal
                .deferred(
                    &k,
                    Finish(
                        c.receipt_sequence,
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
        std::fs::metadata(&path)?.permissions().mode() & 0o777,
        0o600
    );
    assert!(!std::fs::read_to_string(path)?.contains("private"));
    Ok(())
}
#[tokio::test]
async fn deferred_restart_reclaims_only_before_dispatch() -> Result<()> {
    let root = tempfile::tempdir()?;
    let old = Journal::new(root.path())?;
    let a = key();
    let b = key();
    let mut seq = 0;
    let binding = fence();
    for k in [&a, &b] {
        let stored = old.deferred(k, submit("message")).await?;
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
    let unknown = new.deferred(&b, submit("message")).await?;
    assert!(matches!(unknown.phase, Phase::Unknown));
    assert_eq!(unknown.fence.unwrap().request_id, binding.request_id);
    assert!(
        new.deferred(&b, Claim(unknown.receipt_sequence))
            .await
            .is_err()
    );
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
            Finish(current.receipt_sequence, Phase::Rejected { error }),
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
                sent.receipt_sequence,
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
