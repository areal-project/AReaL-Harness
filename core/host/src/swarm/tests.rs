use super::*;
use std::os::unix::fs::symlink;

fn fixture() -> Result<(tempfile::TempDir, Rc<Host>, String)> {
    let root = tempfile::tempdir()?;
    let host = Rc::new(super::super::schedules::tests::fixture(root.path()));
    let b = host.swarm_bus()?;
    let id = b.store.create(
        &json!({"logicalProjectId":"project","parentThreadId":"parent"}),
        &binding_key(&host, "project")?,
        &host.identity.generation,
        true,
    )?;
    Ok((root, host, id))
}
#[test]
fn wal_recovers_posts_and_a_single_replaced_wait() -> Result<()> {
    let (root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    assert_eq!(
        b.store.0.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        4
    );
    assert_eq!(
        b.store
            .0
            .query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))?,
        2
    );
    assert_eq!(
        b.store
            .0
            .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
        "wal"
    );
    b.post(&id, &json!({"text":"persist"}), None)?;
    assert_eq!(
        b.arm(&id, COORD, &json!({"condition":"all_done"}))?["status"],
        "satisfied"
    );
    b.arm(&id, COORD, &json!({"condition":"mentions"}))?;
    let next = b.arm(
        &id,
        COORD,
        &json!({"condition":"window_ms","timeoutMs":3000}),
    )?;
    drop(host);
    let host = super::super::schedules::tests::fixture(root.path());
    let b = host.swarm_bus()?;
    assert_eq!(
        b.store.list(&id, &json!({}), None)?["messages"][0]["text"],
        "persist"
    );
    assert_eq!(
        b.store.0.query_row(
            "SELECT wait_id FROM swarm_waits WHERE status='armed'",
            [],
            |r| r.get::<_, String>(0)
        )?,
        next["waitId"]
    );
    assert!(
        !b.store.member(&id, COORD)?["target"]["bound"]
            .as_bool()
            .unwrap()
    );
    assert!(host.swarm_demand(None)?);
    Ok(())
}
#[test]
fn board_cursor_requires_contiguous_unfiltered_reads_and_manual_ask_resolution() -> Result<()> {
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    b.post(&id, &json!({"text":"@you"}), None)?;
    assert_eq!(b.snapshot(&id, false)?["openAsks"], json!([]));
    let mut msg = json!({"text":"explicit","ask":{"targetMemberId":"unknown","kind":"clarification","summary":"which?"},"mentions":[COORD]});
    assert!(b.post(&id, &msg, None).is_err());
    msg["ask"]["targetMemberId"] = json!(COORD);
    b.post(&id, &msg, None)?;
    let ask = b.snapshot(&id, false)?["openAsks"][0]["askId"].clone();
    let condition = json!({"condition":"mentions"});
    b.store.list(&id, &json!({"sinceSeq":2}), Some(COORD))?;
    b.store.list(&id, &json!({"topic":"main"}), Some(COORD))?;
    assert_eq!(b.arm(&id, COORD, &condition)?["status"], "satisfied");
    assert_eq!(
        b.store
            .list(&id, &json!({"sinceSeq":0,"limit":1}), Some(COORD))?["cursor"],
        "2"
    );
    assert_eq!(b.arm(&id, COORD, &condition)?["status"], "satisfied");
    b.store.list(&id, &json!({"sinceSeq":2}), Some(COORD))?;
    assert_eq!(b.arm(&id, COORD, &condition)?["status"], "armed");
    b.post(&id, &json!({"text":"no inference"}), None)?;
    assert_eq!(b.snapshot(&id, false)?["openAsks"][0]["askId"], ask);
    assert!(
        b.store
            .validate_ask(&id, &json!({"resolveAskId":ask}), Some("another"))
            .is_err()
    );
    assert_eq!(
        b.post(&id, &json!({"resolveAskId":"interaction"}), None)
            .unwrap_err()
            .downcast_ref::<wire::Error>()
            .unwrap()
            .code,
        "FORBIDDEN_APPROVAL_BYPASS"
    );
    b.post(&id, &json!({"resolveAskId":ask}), None)?;
    assert_eq!(b.snapshot(&id, false)?["openAsks"], json!([]));
    b.post(&id, &msg, None)?;
    let another = b.snapshot(&id, false)?["openAsks"][0]["askId"].clone();
    b.retire(&id, COORD)?;
    assert!(b.post(&id, &json!({"resolveAskId":another}), None).is_err());
    assert_eq!(
        b.store.list(&id, &json!({}), None)?["messages"][3]["ask"]["status"],
        "cancelled"
    );
    Ok(())
}
#[tokio::test(flavor = "current_thread")]
async fn close_stops_pending_wakes_before_waiting_for_in_flight_admission() -> Result<()> {
    tokio::task::LocalSet::new()
        .run_until(async {
            let (_root, host, id) = fixture()?;
            let b = host.swarm_bus()?;
            let guard = b.enter(&id)?;
            b.arm(&id, COORD, &json!({"condition":"mentions"}))?;
            b.post(&id, &json!({"text":"wake","mentions":[COORD]}), None)?;
            b.fire(&host, &id, None)?;
            assert_eq!(b.pending.borrow().len(), 1);
            assert_eq!(b.close(&host, &id, None)?["status"], "closing");
            assert!(b.pending.borrow().is_empty());
            assert!(b.enter(&id).is_err());
            assert!(b.post(&id, &json!({"text":"late"}), None).is_err());
            tokio::task::yield_now().await;
            assert_eq!(b.snapshot(&id, false)?["status"], "closing");
            assert!(host.swarm_demand(None)?);
            drop(guard);
            Ok(())
        })
        .await
}
#[tokio::test]
async fn subscriptions_are_connection_scoped_and_resync_keeps_the_envelope() -> Result<()> {
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    let feed = Feed::default();
    let second = Feed::default();
    let a = b
        .subscriptions
        .subscribe(&feed, b.snapshot(&id, false)?, &b.generation)?;
    let other = b.store.create(
        &json!({"logicalProjectId":"project","parentThreadId":"other"}),
        "store",
        &b.generation,
        false,
    )?;
    let z = b
        .subscriptions
        .subscribe(&feed, b.snapshot(&other, false)?, &b.generation)?;
    b.subscriptions
        .unsubscribe(&second, text(&a, "subscriptionId")?);
    b.post(&id, &json!({"text":"first"}), None)?;
    b.emit(
        &other,
        json!({"event":"swarm.updated","plan":"\n".repeat(70000)}),
    )?;
    let post = feed.next().await;
    let next = feed.next().await;
    assert_eq!(post["params"]["subscriptionId"], a["subscriptionId"]);
    assert_eq!(next["params"]["subscriptionId"], z["subscriptionId"]);
    assert_eq!(next["params"]["resyncRequired"], true);
    assert_eq!(next["method"], next["params"]["event"]);
    assert_eq!(next["params"]["hostGeneration"], b.generation);
    assert_eq!(next["params"]["swarmId"], other);
    assert_eq!(next["params"]["eventSeq"], 1);
    Ok(())
}
#[test]
fn read_only_identity_and_wire_limits() -> Result<()> {
    let (root, host, _) = fixture()?;
    assert!(
        host.swarm_guard("project", "parent", Some(&json!({"readOnly":false})))
            .is_err()
    );
    host.swarm_guard("project", "parent", None)?;
    host.swarm_guard("project", "unrelated", Some(&json!({"readOnly":false})))?;
    assert!(
        payload::validate(
            "board_post",
            &json!({"text":"hello","memberId":"coordinator"})
        )
        .is_err()
    );
    assert!(
        payload::validate(
            "swarm.board.post",
            &json!({"swarmId":"s","text":"字".repeat(3000)})
        )
        .is_err()
    );
    let dir = root.path().join("workspace");
    std::fs::write(dir.join("public"), "text")?;
    std::fs::write(dir.join(".env"), "private")?;
    symlink(dir.join(".env"), dir.join("alias"))?;
    std::fs::write(root.path().join("external"), "external")?;
    symlink(root.path().join("external"), dir.join("escape"))?;
    payload::file(&dir, "public")?;
    for f in [
        ".env",
        "alias",
        "escape",
        "../external",
        "/external",
        "https://host",
        "~/public",
    ] {
        assert!(payload::file(&dir, f).is_err());
    }
    assert_eq!(
        payload::sanitize_and_bound_swarm_payload(json!({"text":"Bearer hidden"}), false)?["text"],
        "[redacted]"
    );
    Ok(())
}

#[test]
fn whole_diff_excludes_sensitive_paths_and_scrubs_before_pagination() {
    let filtered = payload::safe_diff(concat!(
        "diff --git a/config/.env.prod b/config/.env.prod\n+hidden\n",
        "diff --git a/ok b/ok\n+public\n+Bearer hidden\n+/private/hidden\n",
        "diff --git a/id_rsa b/id_rsa\n+hidden\n",
    ));
    assert!(filtered.contains("+public"));
    assert!(!filtered.contains("hidden"));
    assert!(!filtered.contains(".env"));
}

#[test]
fn close_only_for_the_bound_task_and_run() {
    let owner = json!({"taskId":"parent","runId":"mine"});
    let mut task = json!({"id":"parent","runs":[{"id":"other","status":"completed"}]});
    assert!(!lifecycle::parent_finished(&owner, &task));
    task["runs"][0]["id"] = json!("mine");
    assert!(lifecycle::parent_finished(&owner, &task));
    task["id"] = json!("other");
    task["cancelled"] = json!(true);
    assert!(!lifecycle::parent_finished(&owner, &task));
}
