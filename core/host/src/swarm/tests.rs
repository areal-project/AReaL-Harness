use super::*;
use std::os::unix::fs::symlink;

fn fixture() -> Result<(tempfile::TempDir, Rc<Host>, String)> {
    let root = tempfile::tempdir()?;
    let host = Rc::new(super::super::schedules::tests::fixture(root.path()));
    host.gateway.enable_swarm.set(true);
    let b = host.swarm_bus()?;
    let id = b.store.create(
        &json!({"logicalProjectId":"project","parentThreadId":"parent"}),
        &binding_key(&host, "project")?,
        &host.identity.generation,
        true,
    )?;
    Ok((root, host, id))
}

#[tokio::test]
async fn if_idle_preserves_dirty_profile_swarms_across_restart() -> Result<()> {
    let (root, host, open) = fixture()?;
    let b = host.swarm_bus()?;
    let closing = b.store.create(
        &json!({"logicalProjectId":"project","parentThreadId":"other"}),
        &binding_key(&host, "project")?,
        &b.generation,
        false,
    )?;
    b.post(&open, &json!({"text":"saved message"}), None)?;
    b.store
        .0
        .execute("UPDATE swarm_members SET state='waiting'", [])?;
    b.store.0.execute(
        "UPDATE swarms SET status='closing' WHERE swarm_id=?",
        [&closing],
    )?;
    let before = [b.snapshot(&open, true)?, b.snapshot(&closing, true)?];
    drop(host);

    let host = super::super::schedules::tests::fixture(root.path());
    host.gateway.enable_swarm.set(true);
    assert!(host.swarm_demand(None)?);
    assert!(crate::activity::idle_allowed(
        &host.activity().await.projects[0]
    ));
    let receipt = crate::server::tests::stop_if_idle(&host).await;
    assert!(crate::server::completed_stop(&receipt), "{receipt}");
    drop(host);

    let restarted = super::super::schedules::tests::fixture(root.path());
    restarted.gateway.enable_swarm.set(true);
    let b = restarted.swarm_bus()?;
    assert_eq!(
        [b.snapshot(&open, true)?, b.snapshot(&closing, true)?],
        before
    );
    assert_eq!(
        b.store.list(&open, &json!({}), None)?["messages"][0]["text"],
        "saved message"
    );
    Ok(())
}

#[test]
fn wal_recovers_posts_and_a_single_replaced_wait() -> Result<()> {
    let (root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    assert_eq!(
        b.store.0.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name GLOB 'swarm*'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        4
    );
    assert_eq!(
        b.store
            .0
            .query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))?,
        1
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
    host.gateway.enable_swarm.set(true);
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
            assert_eq!(b.close(&host, &id, None, None)?["status"], "closing");
            assert!(b.pending.borrow().is_empty());
            assert!(b.enter(&id).is_err());
            assert!(b.post(&id, &json!({"text":"late"}), None).is_err());
            tokio::task::yield_now().await;
            assert_eq!(b.snapshot(&id, false)?["status"], "closing");
            assert!(host.swarm_demand(None)?);
            drop(guard);
            assert!(host.swarm_blocks_host_stop()?);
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
        assert!(payload::diff_path(&dir, f).is_err());
    }
    symlink(root.path(), dir.join("outside"))?;
    symlink(dir.join("absent"), dir.join("dangling"))?;
    assert!(payload::diff_path(&dir, "outside/deleted").is_err());
    assert!(payload::diff_path(&dir, "dangling").is_err());
    assert!(payload::diff_path(&dir, "gone/.env").is_err());
    payload::diff_path(&dir, "gone/deleted")?;
    assert!(payload::file(&dir, "gone/deleted").is_err());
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

#[test]
fn redaction_preserves_code_headers_and_protocol_identity() -> Result<()> {
    let public = r#"// https://example.org/home/page /* a / b */ /api/health "\n""#;
    let header = "diff --git \"a/\\344\\270\\255 file\" \"b/\\344\\270\\255 file\"\n--- /dev/null\n+++ /dev/null\n";
    let private = r#"/Users/example/hidden /private/hidden /home/hidden /var/hidden /etc/hidden /tmp/hidden ~/hidden C:\hidden Bearer hidden sk-live-hidden token=hidden"#;
    let raw = format!(
        "{header}+{public}\n-{private} end\ndiff --git \"a/.env file\" \"b/.env file\"\n+hidden\n"
    );
    let diff = payload::safe_diff(&raw);
    assert!(diff.starts_with(&format!("{header}+{public}\n-")), "{diff}");
    assert!(diff.ends_with(" end\n"));
    assert!(!diff.contains("hidden"));
    let identity = json!({"memberId":"sk-reviewer","senderId":"sk-reviewer","mentions":["sk-reviewer"],"cursor":"token=abc","targetMemberId":"sk-reviewer"});
    let value = payload::sanitize_and_bound_swarm_payload(
        json!({"message":identity,"plan":public,"ask":{"summary":format!("start {private} end")}}),
        false,
    )?;
    assert_eq!(value["message"], identity);
    assert_eq!(value["plan"], public);
    let summary = text(&value["ask"], "summary")?;
    assert!(
        summary.starts_with("start ") && summary.ends_with(" end") && !summary.contains("hidden")
    );
    Ok(())
}

#[test]
fn enabled_guards_load_persisted_state_before_recovery_polls() -> Result<()> {
    let (root, host, id) = fixture()?;
    host.swarm_bus()?.store.0.execute(
        "UPDATE swarm_members SET state='waiting',worktree_request_id='owned' WHERE swarm_id=?",
        [&id],
    )?;
    drop(host);
    let host = super::super::schedules::tests::fixture(root.path());
    host.gateway.enable_swarm.set(true);
    assert!(
        host.swarm_guard("project", "parent", Some(&json!({"readOnly":false})))
            .is_err()
    );
    assert!(host.swarm_protects("owned")?);
    let bus = host.swarm_bus()?;
    bus.store.0.execute("INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms) VALUES(?,'worker','test','project','worktree','key','worktree','fresh',1,'working',1,1)",[&id])?;
    assert!(!host.swarm_demand(Some("project"))?);
    assert_eq!(
        bus.arm(&id, COORD, &json!({"condition":"all_done"}))?["status"],
        "armed"
    );
    assert!(host.swarm_demand(Some("project"))?);
    assert!(!host.swarm_demand(Some("unrelated"))?);
    Ok(())
}

#[tokio::test]
async fn scheduled_wake_holds_close_barrier_and_does_not_block_retiring_member() -> Result<()> {
    tokio::task::LocalSet::new()
        .run_until(check_wake_barrier())
        .await
}
async fn check_wake_barrier() -> Result<()> {
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    b.store.0.execute(
        "UPDATE swarm_members SET state='waiting',service_generation='live' WHERE swarm_id=?",
        [&id],
    )?;
    b.store.0.execute(
        "INSERT INTO swarm_bindings VALUES(?,?,'live')",
        params![id, COORD],
    )?;
    b.arm(&id, COORD, &json!({"condition":"mentions"}))?;
    b.post(&id, &json!({"text":"wake","mentions":[COORD]}), None)?;
    b.fire(&host, &id, None)?;
    assert_eq!(b.active.borrow().get(&id), Some(&1));
    let guard = b.enter(&id)?;
    b.close(&host, &id, None, None)?;
    tokio::task::yield_now().await;
    assert_eq!(b.active.borrow().get(&id), Some(&1));
    assert_eq!(b.store.member(&id, COORD)?["state"], "waiting");
    drop(guard);
    Ok(())
}

#[test]
fn effective_read_only_includes_profile_and_explicit_options() {
    for profile in [true, false] {
        for option in [true, false] {
            let s = json!({"configuration":{"readOnly":profile,"options":{"readOnly":option}}});
            assert_eq!(native::read_only(&s), profile || option);
        }
    }
}

#[tokio::test]
async fn deadline_failure_isolated_and_due_wake_waits_for_current_binding() -> Result<()> {
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    let other = b.store.create(
        &json!({"logicalProjectId":"project","parentThreadId":"healthy"}),
        "store",
        &b.generation,
        false,
    )?;
    b.store
        .0
        .execute("UPDATE swarm_members SET state='waiting'", [])?;
    b.store.0.execute_batch("CREATE TEMP TRIGGER reject_bad_deadline BEFORE UPDATE ON swarm_waits
        WHEN NEW.status='fired' AND NEW.swarm_id=(SELECT swarm_id FROM swarms WHERE parent_thread_id='parent')
        BEGIN SELECT RAISE(FAIL,'fixture'); END;")?;
    let timer = json!({"condition":"window_ms","timeoutMs":1});
    b.arm(&id, COORD, &timer)?;
    b.store
        .0
        .execute("UPDATE swarm_waits SET deadline_at_ms=0", [])?;
    assert!(b.fire(&host, &id, None).is_err());
    // 每次只在服务自己的定时器或通知唤醒时检查。未绑定时保留唤醒，不投递给上一代。
    let service = b.deadlines(&host);
    tokio::pin!(service);
    for _ in 0..2 {
        let wait = b.arm(&other, COORD, &timer)?;
        let key = (other.clone(), COORD.into());
        let fired = std::future::poll_fn(|cx| {
            assert!(service.as_mut().poll(cx).is_pending());
            if let Some(wake) = b.pending.borrow().get(&key) {
                assert_eq!(wake.wait_id, wait["waitId"]);
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        });
        tokio::time::timeout(Duration::from_secs(3), fired).await?;
        assert_eq!(b.store.member(&other, COORD)?["state"], "waiting");
        assert!(b.active.borrow().is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn worktree_spawn_pins_verified_coordinator_and_rejects_open_owner_delete() -> Result<()> {
    let (_tmp, host, id) = fixture()?;
    let bus = host.swarm_bus()?;
    let workspace = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let git = |args: &[&str]| -> Result<String> {
        let output = std::process::Command::new("git")
            .current_dir(&workspace)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .output()?;
        ensure!(output.status.success(), "fixture git failed");
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    };
    git(&["init", "-q"])?;
    git(&["commit", "--allow-empty", "-qm", "coordinator"])?;
    let expected = git(&["rev-parse", "HEAD"])?;
    let checkout = bus.coordinator_checkout(&host, &id).await?;
    git(&["commit", "--allow-empty", "-qm", "next"])?;
    assert_eq!(
        checkout,
        json!({"mode":"worktree","sourceRoot":workspace.canonicalize()?,"ref":expected})
    );
    let creation = uid();
    bus.store.0.execute(
        "UPDATE swarm_members SET store_binding='stale',worktree_request_id=? WHERE swarm_id=?",
        params![creation, id],
    )?;
    assert!(bus.coordinator_checkout(&host, &id).await.is_err());
    let home = super::super::library_store::source_home(&host, "host")?;
    let mut v = json!({"requestId":creation,"projectId":"project","state":"created","record":{"directory":workspace.join("tree"),"target":workspace,"base":expected,"branch":"wt-111111111111"}});
    super::super::worktree_catalog::persist(&host.home, &home, &mut v)?;
    host.gateway.enable_swarm.set(false);
    for automatic in [true, false] {
        let result=super::super::worktree_catalog::command(&host,"host",json!({"operation":"worktreeDelete","projectId":"project","requestId":uid(),"worktreeRequestId":creation,"automatic":automatic})).await;
        assert!(result.unwrap_err().to_string().contains("open Swarm"));
    }
    assert_eq!(
        super::super::worktree_catalog::record(&host.home, &home, &creation, "project")?,
        v
    );
    Ok(())
}

#[test]
fn worktree_protection_distinguishes_coordinator_member_and_lifecycle() -> Result<()> {
    let (_temp, host, id) = fixture()?;
    let db = &host.swarm_bus()?.store.0;
    let home = host.home.join("workbench/native");
    let parent = uid();
    let child = uid();
    for (request, execution) in [(&parent, "project"), (&child, "worker")] {
        let mut record = json!({"requestId":request,"projectId":"root","executionProjectId":execution,"state":"failed","setup":{"status":"failed"},"record":{"directory":home.join(execution),"target":home,"base":"head","branch":"wt-test"}});
        super::super::worktree_catalog::persist(&host.home, &home, &mut record)?;
    }
    let tree: String = db.query_row(
        "SELECT worktree_id FROM worktrees WHERE execution_project_id='worker'",
        [],
        |r| r.get(0),
    )?;
    db.execute(
        "UPDATE swarm_members SET state='waiting' WHERE swarm_id=?",
        [&id],
    )?;
    db.execute("INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms,worktree_request_id) VALUES(?,'worker','test','root','worker','key','worktree','fresh',0,'starting',1,1,?)",params![id,child])?;
    for state in ["starting", "working", "blocked", "waiting", "retired"] {
        db.execute(
            "UPDATE swarm_members SET state=? WHERE member_id='worker'",
            [state],
        )?;
        assert!(host.swarm_protects(&parent)? && host.swarm_protects_delete(&child, true)?);
        assert_eq!(host.swarm_protects(&child)?, state != "retired");
        assert_eq!(
            host.swarm_protects_land(&parent)?,
            matches!(state, "starting" | "working")
        );
        assert_eq!(
            host.swarm_protects_land(&child)?,
            !matches!(state, "waiting" | "retired")
        );
        assert_eq!(host.swarm_can_retry_setup(&tree)?, state != "retired");
    }
    db.execute(
        "UPDATE swarm_members SET state='waiting',active_turn_id='turn'",
        [],
    )?;
    assert!(host.swarm_protects_land(&parent)? && host.swarm_protects_land(&child)?);
    db.execute("UPDATE swarm_members SET active_turn_id=NULL", [])?;
    db.execute("UPDATE swarms SET status='closing'", [])?;
    assert!(host.swarm_protects_land(&parent)? && host.swarm_protects_land(&child)?);
    db.execute("UPDATE swarms SET status='closed'", [])?;
    for request in [parent, child] {
        assert!(
            !host.swarm_protects_land(&request)? && !host.swarm_protects_delete(&request, true)?
        );
    }
    Ok(())
}

#[test]
fn spawn_defaults_only_relax_the_manager_tool() -> Result<()> {
    let tools = payload::tools(true);
    let schema = &tools
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "swarm_manage")
        .unwrap()["inputSchema"];
    let validator = jsonschema::validator_for(schema).unwrap();
    for (ro, anchor, workspace, context) in [
        (true, false, "inherit", "fresh"),
        (false, false, "worktree", "fresh"),
        (false, true, "inherit", "fork"),
    ] {
        let mut p =
            json!({"action":"spawn","name":"w","role":"writer","brief":"verify","readOnly":ro});
        if anchor {
            p["forkAnchorTurnId"] = json!("turn");
        }
        assert!(validator.is_valid(&p));
        assert!(payload::validate("swarm_manage", &p).is_err());
        assert_eq!(payload::spawn_defaults(&mut p), !ro && !anchor);
        assert_eq!(p["workspaceMode"], workspace);
        assert_eq!(p["contextMode"], context);
        payload::validate("swarm_manage", &p)?;
        p["workspaceMode"] = json!("worktree");
        assert!(!payload::spawn_defaults(&mut p));
        assert_eq!(payload::validate("swarm_manage", &p).is_err(), anchor);
    }
    Ok(())
}

#[tokio::test]
async fn explicit_worktree_requires_git_before_insert() -> Result<()> {
    let (_root, host, id) = fixture()?;
    let p = json!({"swarmId":id,"name":"worker","role":"writer","brief":"verify","readOnly":false,"workspaceMode":"worktree","contextMode":"fresh"});
    let e = host
        .swarm_request(&Feed::default(), "swarm.member.spawn", &p)
        .await
        .unwrap_err();
    let e = e.downcast_ref::<wire::Error>().unwrap();
    assert_eq!(e.code, "CAPABILITY_UNAVAILABLE");
    assert_eq!(e.message, GIT_REQUIRED);
    assert_eq!(
        host.swarm_bus()?.snapshot(&id, true)?["members"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    Ok(())
}

pub(in crate::server) async fn exercise_swarm_worktree(host: &Rc<Host>) -> Result<()> {
    use crate::domains::{DomainExecutionContext, schema::DomainSurface};
    use crate::server::storage;
    use crate::server::{session_commands, worktree_catalog::domain};
    use anyhow::Context;
    use std::path::Path;
    let root = host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let git = |cwd: &Path, args: &[&str]| -> Result<String> {
        let out = std::process::Command::new("git")
            .current_dir(cwd)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()?;
        ensure!(out.status.success(), "fixture git failed {args:?}");
        Ok(String::from_utf8(out.stdout)?.trim().to_owned())
    };
    storage::private_dir(&host.home.join("host/projects"))?;
    storage::write(
        &host.home.join("host/identity.json"),
        &host.identity.host_id,
    )?;
    host.gateway.workbench.test_source("host");
    host.gateway.enable_swarm.set(true);
    session_commands::ensure_project(host, "project").await?;
    let b = host.swarm_bus()?;
    let create = async |project: &str| -> Result<String> {
        let c = b.connect(host, project).await?;
        let thread = c
            .call(host, "areal/thread/start", json!({"requestId":uid()}))
            .await?;
        b.store.create(
            &json!({"logicalProjectId":project,"parentThreadId":thread["thread"]["id"]}),
            &binding_key(host, project)?,
            &host.identity.generation,
            false,
        )
    };
    let id = create("project").await?;
    let spawn = async |id: &str, name: &str| -> Result<Value> {
        run_tool(host,b,id,COORD,false,&json!({"tool":"swarm_manage","arguments":{"action":"spawn","name":name,"role":"writer","readOnly":false,"brief":"check work"}})).await.with_context(||format!("spawn {name}"))
    };
    let fallback = spawn(&id, "plain").await?;
    ensure!(
        fallback["workspace"]
            == json!({"workspaceMode":"inherit","workspaceFallbackReason":"not_a_git_repo"})
    );
    b.stop_member(host, &id, "plain", true).await?;
    git(&root, &["init", "-q", "-b", "main"])?;
    git(&root, &["config", "user.name", "Fixture"])?;
    git(&root, &["config", "user.email", "fixture@example.invalid"])?;
    git(&root, &["commit", "--allow-empty", "-qm", "base"])?;
    let home = host.home.join("workbench/native");
    storage::private_dir(&home)?;
    let script =
        "if ! test -f retry; then touch retry; echo first; exit 12; fi; rm retry; echo prepared";
    storage::write(
        &home.join("library.json"),
        &json!({"projects":{"project":{"worktreeEnvironments":[{"id":"env","name":"Local","setup":{"default":script},"cleanup":{"default":""},"actions":[]}]}}}),
    )?;
    let first = spawn(&id, "one").await?;
    ensure!(
        first["state"] == "starting" && first["workspace"]["setupState"] == "running",
        "{first}"
    );
    ensure!(domain::setup_demand(host, None)?);
    let exec = text(&first["target"], "executionProjectId")?;
    let thread = text(&first["target"], "threadId")?;
    let key = text(&first["workspace"], "worktreeId")?;
    ensure!(domain::allow_send(host, exec, thread).is_err());
    let wait = async |state: &str| -> Result<()> {
        for _ in 0..400 {
            if b.store.member(&id, "one")?["state"] == state {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!("waiting for {state}: {}", b.store.member(&id, "one")?)
    };
    wait("blocked").await?;
    ensure!(b.store.member(&id, "one")?["blockedReason"] == "SETUP_FAILED");
    let service = host.slots.borrow()[exec].service.clone().unwrap();
    let read = async || {
        areal_local_service::rpc(
            &service,
            "thread/read",
            json!({"threadId":thread,"includeTurns":true}),
        )
        .await
    };
    ensure!(read().await?["thread"]["turns"] == json!([]));
    let mutate = async |method: &str, p: Value| -> Result<Value> {
        let command = uid();
        let ctx = DomainExecutionContext {
            host,
            schedules: host.as_ref(),
            command_id: Some(&command),
            canonical_scope: "project:project",
            store: host.gateway.domains.store(&host.home)?,
            watches: &host.gateway.domains.watches,
            host_id: &host.identity.host_id,
            host_generation: &host.identity.generation,
            principal_id: "native-test",
            surface: DomainSurface::NativeDesktopLoopback,
            canonical_project_id: Some("project"),
            caller_project_id: Some("project"),
            service_generation: None,
            mutation: Some((&command, &|| Ok(()))),
        };
        domain::mutate(&ctx, method, &p)
            .await
            .map_err(|e| anyhow::anyhow!("{method}: {e:?}"))
    };
    ensure!(mutate("retrySetup", json!({"worktreeId":key})).await?["status"] == "queued");
    wait("working").await?;
    for _ in 0..400 {
        if !b.active.borrow().contains_key(&id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    b.stop_member(host, &id, "one", false).await?;
    ensure!(read().await?["thread"]["turns"].as_array().unwrap().len() == 1);
    storage::write(&home.join("library.json"), &json!({}))?;
    let second = spawn(&id, "two").await?;
    ensure!(
        second["workspace"]["setupState"] == "none"
            && !second
                .to_string()
                .contains(&host.home.to_string_lossy().to_string())
    );
    ensure!(b.store.member(&id, "two")?.get("workspace").is_none());
    let reference = text(&second["target"], "worktreeRef")?;
    ensure!(host.swarm_protects(reference)? && host.swarm_protects_land(reference)?);
    b.stop_member(host, &id, "two", false).await?;
    for member in [&first, &second] {
        let name = text(member, "memberId")?;
        b.refresh(host, &id, name).await?;
        ensure!(b.store.member(&id, name)?["state"] == "waiting");
        let project = text(&member["target"], "executionProjectId")?;
        let path = host.slots.borrow()[project].registration.workspace.clone();
        std::fs::write(path.join(name), name)?;
        git(&path, &["add", name])?;
        git(&path, &["commit", "-qm", name])?;
        let head = git(&path, &["rev-parse", "HEAD"])?;
        let landed=mutate("land",json!({"worktreeId":member["workspace"]["worktreeId"],"targetBranch":"main","strategy":"merge_local","expectedOid":head})).await?;
        ensure!(landed["status"] == "merged_local", "{landed}");
    }
    ensure!(root.join("one").exists() && root.join("two").exists());
    let nested = create(exec).await?;
    let child = spawn(&nested, "nested").await?;
    ensure!(child["target"]["logicalProjectId"] == "project");
    ensure!(
        child["workspace"]["baseRef"]
            == format!("refs/heads/{}", text(&first["workspace"], "branchName")?),
        "{child}"
    );
    Ok(())
}

#[tokio::test]
async fn unconfirmed_worktree_brief_fires_parked_coordinator_wait() -> Result<()> {
    for condition in ["all_done", "any_blocked"] {
        let (_root, host, id) = fixture()?;
        let b = host.swarm_bus()?;
        let request = uid();
        b.store.0.execute(
            "UPDATE swarm_members SET state='waiting' WHERE swarm_id=? AND member_id=?",
            [&id, COORD],
        )?;
        // The execution project is unavailable when setup releases the brief.
        b.store.0.execute("INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,thread_id,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms,worktree_request_id,brief_md) VALUES(?,'writer','test','project','worker','key','thread','worktree','fresh',0,'starting',1,1,?,'verify')",params![id,request])?;
        let wait = b.arm(&id, COORD, &json!({"condition":condition}))?;
        assert_eq!(wait["status"], "armed");
        let v = json!({"requestId":request,"executionProjectId":"worker","threadId":"thread"});
        assert!(host.release_swarm_brief(&v).await.is_err());
        let member = b.store.member(&id, "writer")?;
        assert_eq!(member["state"], "blocked");
        assert_eq!(member["blockedReason"], "START_UNCONFIRMED");
        let reason: String = b.store.0.query_row(
            "SELECT fired_reason FROM swarm_waits WHERE wait_id=? AND status='fired'",
            [text(&wait, "waitId")?],
            |r| r.get(0),
        )?;
        assert_eq!(reason, condition);
        assert_eq!(
            b.pending.borrow()[&(id, COORD.into())].wait_id,
            wait["waitId"]
        );
    }
    Ok(())
}

#[tokio::test]
async fn if_idle_blocks_only_current_generation_swarm_setup() -> Result<()> {
    use super::super::worktree_catalog;
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    let request = uid();
    let home = host.home.join("workbench/native");
    b.store
        .0
        .execute("UPDATE swarm_members SET state='waiting'", [])?;
    b.store.0.execute(
        "INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,
         store_binding,thread_id,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms,worktree_request_id)
         VALUES(?,'writer','test','project','worker','key','thread','worktree','fresh',0,'starting',1,1,?)",
        params![id,request],
    )?;
    let mut v = json!({
        "requestId":request,"projectId":"project","executionProjectId":"worker","threadId":"thread",
        "state":"settingUp","setup":{"status":"running","generation":host.identity.generation,
            "requestId":uid(),"processId":uid()},
        "record":{"directory":home.join("worker"),"target":home,"base":"head","branch":"wt-test"}
    });
    worktree_catalog::persist(&host.home, &home, &mut v)?;
    for retry in [false, true] {
        if retry {
            b.block(&id, "writer", "SETUP_FAILED")?;
        }
        let receipt = crate::server::tests::stop_if_idle(&host).await;
        assert_eq!(receipt["state"], "blocked", "{receipt}");
        assert_eq!(receipt["message"], "Host has active Swarm work");
        assert_eq!(receipt["projects"], json!([]));
        host.admission()?;
    }
    v["setup"]["generation"] = json!("previous");
    worktree_catalog::persist(&host.home, &home, &mut v)?;
    let receipt = crate::server::tests::stop_if_idle(&host).await;
    assert!(crate::server::completed_stop(&receipt), "{receipt}");
    Ok(())
}

#[tokio::test]
async fn restart_during_swarm_worktree_setup_keeps_brief_blocked_for_retry() -> Result<()> {
    use super::super::worktree_catalog;
    let (_root, host, id) = fixture()?;
    let b = host.swarm_bus()?;
    let request = uid();
    let home = host.home.join("workbench/native");
    b.store.0.execute("INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,thread_id,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms,worktree_request_id,brief_md) VALUES(?,'writer','test','project','worker','key','thread','worktree','fresh',0,'starting',1,1,?,'verify')",params![id,request])?;
    let mut v = json!({"requestId":request,"projectId":"project","executionProjectId":"worker","threadId":"thread","state":"settingUp","setup":{"status":"running","generation":"previous"},"record":{"directory":home.join("worker"),"target":home,"base":"head","branch":"wt-test"}});
    worktree_catalog::persist(&host.home, &home, &mut v)?;
    worktree_catalog::lifecycle::recover(&host).await?;
    b.recover(&host, Some("worker")).await?;
    let m = b.store.member(&id, "writer")?;
    assert_eq!(m["state"], "blocked");
    assert_eq!(m["blockedReason"], "SETUP_FAILED");
    let row = worktree_catalog::record(&host.home, &home, &request, "project")?;
    assert_eq!(row["setup"]["status"], "failed");
    assert!(worktree_catalog::domain::allow_send(&host, "worker", "thread").is_err());
    Ok(())
}

#[tokio::test]
async fn swarm_boot_preserves_old_working_binding_and_never_reclaims_it_on_scan() -> Result<()> {
    let (root, host, id) = fixture()?;
    let previous = host.identity.generation.clone();
    let b = host.swarm_bus()?;
    b.post(&id, &json!({"text":"retained message"}), None)?;
    let wait = b.arm(&id, COORD, &json!({"condition":"mentions"}))?;
    b.store.0.execute("UPDATE swarm_members SET state='working',active_turn_id='old-turn',service_generation='old-service',worktree_request_id='checkout' WHERE swarm_id=?",[&id])?;
    let snapshot = b.snapshot(&id, true)?;
    drop(host);
    let host = Rc::new(super::super::schedules::tests::fixture(root.path()));
    assert_ne!(host.identity.generation, previous);
    host.gateway.enable_swarm.set(true);
    let bus = host.swarm_bus()?;
    bus.recover(&host, None).await?;
    assert_eq!(bus.snapshot(&id, true)?, snapshot);
    assert_eq!(bus.store.member(&id, COORD)?["target"]["bound"], false);
    assert_eq!(
        bus.store.list(&id, &json!({}), None)?["messages"][0]["text"],
        "retained message"
    );
    assert_eq!(bus.store.0.query_row(
        "SELECT count(*) FROM swarms s JOIN swarm_members m USING(swarm_id) JOIN swarm_waits w USING(swarm_id)
         WHERE s.swarm_id=? AND s.status='open' AND s.host_generation=? AND m.service_generation='old-service'
         AND m.active_turn_id='old-turn' AND m.worktree_request_id='checkout' AND w.wait_id=? AND w.status='armed'",
        params![id,previous,wait["waitId"].as_str()], |r| r.get::<_, i64>(0))?,1);
    assert!(!host.swarm_demand(None)?);
    assert!(!host.swarm_blocks_host_stop()?);
    let receipt = crate::server::tests::stop_if_idle(&host).await;
    assert!(crate::server::completed_stop(&receipt), "{receipt}");
    Ok(())
}
