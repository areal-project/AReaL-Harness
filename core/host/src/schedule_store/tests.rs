use super::*;
use areal_protocol::tasks::{Misfire, Overlap, ScheduleRule};

fn scope() -> Scope<'static> {
    Scope {
        principal: "alice",
        project: "project",
        source: "local",
        registration: "reg",
        source_thread: None,
    }
}
fn plan() -> ScheduleV2 {
    ScheduleV2 {
        version: 1,
        rule: ScheduleRule::Interval {
            anchor_at: 10,
            interval_seconds: 10,
        },
        misfire: Misfire::Coalesce,
        overlap: Overlap::Skip,
    }
}
fn create() -> Change<'static> {
    Change::Create {
        model: None,
        title: "title",
        objective: "objective",
        schedule: &PLAN,
        thread: Some("thread"),
    }
}
static PLAN: std::sync::LazyLock<ScheduleV2> = std::sync::LazyLock::new(plan);
fn setup() -> Result<(tempfile::TempDir, ScheduleStore)> {
    let dir = tempfile::tempdir()?;
    let mut s = ScheduleStore::open(dir.path(), "a".into())?;
    s.write(&scope(), "t", "r", 0, create(), 10000)?;
    Ok((dir, s))
}
fn number(s: &ScheduleStore, sql: &str) -> i64 {
    s.db.query_row(sql, [], |r| r.get(0)).unwrap()
}

#[test]
fn offline_cutover_requires_no_active_run_or_pending_request() -> Result<()> {
    let (dir, mut store) = setup()?;
    store
        .db
        .execute("INSERT INTO meta VALUES('controls','{}')", [])?;
    let host = dir.path().canonicalize()?;
    let verify = || ScheduleStore::offline_controls(&host);
    verify()?;
    store.db.execute(
        "UPDATE project_schedule_controls SET pending_request_id='pending'",
        [],
    )?;
    assert!(verify().is_err());
    store.db.execute(
        "UPDATE project_schedule_controls SET pending_request_id=NULL",
        [],
    )?;
    let run = store.claim("t", 10000, 10)?.unwrap();
    store.dispatch(&run, 10000)?.unwrap();
    assert!(verify().is_err());
    Ok(())
}

#[test]
fn hardened_receipt_before_cas_and_access_before_replay() -> Result<()> {
    let (dir, mut s) = setup()?;
    assert_eq!(dir.path().metadata()?.mode() & 0o777, 0o700);
    assert_eq!(
        dir.path().join("schedules.db").metadata()?.mode() & 0o777,
        0o600
    );
    for (name, value) in [
        ("synchronous", 2),
        ("trusted_schema", 0),
        ("foreign_keys", 1),
        ("application_id", 0x41524c53),
        ("user_version", 1),
    ] {
        assert_eq!(number(&s, &format!("PRAGMA {name}")), value);
    }
    assert_eq!(
        s.write(&scope(), "t", "r", 0, create(), 11000)?["revision"],
        1
    );
    assert!(s.write(&scope(), "t", "r", 1, create(), 11000).is_err());
    let bob = Scope {
        principal: "bob",
        ..scope()
    };
    assert!(s.write(&bob, "t", "r", 0, create(), 10000).is_err());
    assert_eq!(s.demand()?, (1, true));
    s.write(&bob, "other", "r", 0, create(), 10000)?;
    assert_eq!(s.demand()?, (2, true));
    assert!(
        s.db.execute("UPDATE scheduled_tasks SET owner_principal='other'", [])
            .is_err()
    );
    assert_eq!(
        s.write(&scope(), "t", "stale", 0, Change::Pause(true), 10000)?["error"],
        "revisionConflict"
    );
    assert_eq!(
        number(&s, "SELECT paused FROM scheduled_tasks WHERE task_id='t'"),
        0
    );
    Ok(())
}

#[test]
fn concurrent_claim_and_crash_before_first_dispatch() -> Result<()> {
    let (dir, mut s) = setup()?;
    let mut other = ScheduleStore::open(dir.path(), "a".into())?;
    let barrier = std::sync::Barrier::new(2);
    let ids = std::thread::scope(|ctx| {
        let claim = |s: &mut ScheduleStore| {
            barrier.wait();
            s.claim("t", 10000, 10).unwrap()
        };
        let peer = &mut other;
        let handle = ctx.spawn(move || claim(peer));
        [claim(&mut s), handle.join().unwrap()]
    });
    let mut ids = ids.into_iter().flatten();
    let run = ids.next().unwrap();
    assert!(ids.next().is_none());
    drop(s);
    drop(other);
    let mut s = ScheduleStore::open(dir.path(), "b".into())?;
    assert!(s.dispatch(&run, 10001)?.is_some());
    assert!(s.dispatch(&run, 10002)?.is_none());
    assert_eq!(
        number(&s, "SELECT last_decision_seq FROM schedule_watermarks"),
        1
    );
    Ok(())
}

#[test]
fn manual_stop_then_restart_never_dispatches_or_consumes_slot() -> Result<()> {
    let (dir, mut s) = setup()?;
    let manual = s.write(&scope(), "t", "manual", 1, Change::RunNow, 10000)?;
    assert_eq!(number(&s, "SELECT count(*) FROM schedule_watermarks"), 0);
    assert_eq!(number(&s, "SELECT next_run_at_s FROM scheduled_tasks"), 10);
    assert_eq!(
        s.write(&scope(), "t", "busy", 2, Change::RunNow, 10000)?["error"],
        "activeRunExists"
    );
    let run = manual["runId"].as_str().unwrap();
    s.write(
        &scope(),
        "t",
        "stop",
        2,
        Change::Stop { expected_run: run },
        10001,
    )?;
    drop(s);
    let mut s = ScheduleStore::open(dir.path(), "b".into())?;
    assert!(s.dispatch(run, 10002)?.is_none());
    let scheduled = s.claim("t", 10002, 10)?.unwrap();
    assert_ne!(scheduled, run);
    assert!(s.dispatch(&scheduled, 10003)?.is_some());
    Ok(())
}

#[test]
fn busy_coalesces_and_keeps_first_deadline_across_restart() -> Result<()> {
    let (dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch(&run, 10000)?.unwrap();
    s.observe(&a, Observation::ThreadBusy, 10000)?;
    assert_eq!(s.claim("t", 30000, 10)?, Some(run.clone()));
    assert_eq!(number(&s, "SELECT due_count FROM scheduled_task_runs"), 3);
    drop(s);
    let mut s = ScheduleStore::open(dir.path(), "b".into())?;
    let b = s.dispatch(&run, 31000)?.unwrap();
    assert!(s.observe(&a, Observation::ThreadBusy, 31000).is_err());
    s.observe(&b, Observation::ThreadBusy, 31001)?;
    assert_eq!(
        number(&s, "SELECT hold_expires_at_ms FROM scheduled_task_runs"),
        910000
    );
    assert!(s.dispatch(&run, 910000)?.is_none());
    assert!(s.dispatch(&run, 32000)?.is_none());
    assert_eq!(number(&s, "SELECT count(*) FROM active_runs"), 0);
    Ok(())
}

#[test]
fn deletion_waits_for_exited_leases_and_suppression_fails_closed() -> Result<()> {
    let (_dir, mut s) = setup()?;
    for change in [
        "suppressed=1",
        "suppressed=NULL,import_blocked=1",
        "import_blocked=0,pending_request_id='pending'",
    ] {
        s.db.execute(
            &format!("UPDATE project_schedule_controls SET {change}"),
            [],
        )?;
        assert!(s.claim("t", 10000, 10)?.is_none());
    }
    assert!(s.demand()?.1);
    s.db.execute(
        "UPDATE project_schedule_controls SET pending_request_id=NULL",
        [],
    )?;
    s.db.execute("UPDATE scheduled_tasks SET health_state='orphan'", [])?;
    assert!(!s.demand()?.1);
    s.db.execute("UPDATE scheduled_tasks SET health_state='healthy'", [])?;
    let id = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch(&id, 10000)?.unwrap();
    s.write(&scope(), "t", "del", 1, Change::Delete, 10001)?;
    assert!(s.observe(&a, Observation::ThreadBusy, 10002).is_err());
    s.observe(&a, Observation::UnknownLive, 10002)?;
    assert!(s.observe(&a, Observation::Running, 10003).is_err());
    assert!(s.demand()?.1);
    assert_eq!(
        number(&s, "SELECT deleted_at_ms IS NULL FROM scheduled_tasks"),
        1
    );
    s.observe(&a, Observation::LeasesExitedWithoutResult, 10004)?;
    assert!(!s.demand()?.1);
    assert_eq!(
        number(&s, "SELECT deleted_at_ms FROM scheduled_tasks"),
        10004
    );
    assert_eq!(
        number(&s, "SELECT cancel_requested FROM scheduled_task_runs"),
        1
    );
    Ok(())
}

#[test]
fn pruning_never_refunds_budget_or_rewinds_schedule() -> Result<()> {
    let (_dir, mut s) = setup()?;
    // 过渡：到 0.2.0 删，届时用已切换的累计预算夹具替代。
    s.db.execute(
        "UPDATE scheduled_tasks SET budget_scope='cumulative_legacy',token_budget=500",
        [],
    )?;
    let id = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch(&id, 10000)?.unwrap();
    s.db.execute("INSERT INTO cleanup_refs(ref_id,task_id,run_id,registration_id,thread_id,eligible_after_ms,status) VALUES('ref','t',?,'reg','thread',0,'pending')",[id])?;
    for i in 2..205 {
        s.claim("t", 10000 * i, 10)?;
    }
    assert_eq!(
        number(
            &s,
            "SELECT count(*) FROM scheduled_task_runs WHERE status='skipped_overlap'"
        ),
        200
    );
    s.observe(
        &a,
        Observation::Completed(&GoalUsage {
            tokens_used: 390,
            reserved_tokens: 10,
            ..Default::default()
        }),
        11000,
    )?;
    assert_eq!(number(&s, "SELECT count(*) FROM scheduled_task_runs"), 200);
    for table in [
        "cleanup_refs",
        "schedule_write_receipts",
        "schedule_watermarks",
        "task_usage_totals",
    ] {
        assert_eq!(number(&s, &format!("SELECT count(*) FROM {table}")), 1);
    }
    for (i, schedule) in [None, Some(&*PLAN)].into_iter().enumerate() {
        s.write(
            &scope(),
            "t",
            &i.to_string(),
            i as i64 + 1,
            Change::Edit {
                title: "edit",
                objective: "new",
                model: None,
                schedule,
            },
            1000,
        )?;
        assert_eq!(
            number(&s, "SELECT next_run_at_s FROM scheduled_tasks"),
            2050
        );
    }
    assert!(s.claim("t", 2040000, 10)?.is_none());
    let run = s.claim("t", 2050000, 10)?.unwrap();
    let b = s.dispatch(&run, 2050000)?.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&b.frozen)?["tokenBudget"],
        100
    );
    Ok(())
}

#[test]
fn lost_cancel_reply_requires_authoritative_settlement() -> Result<()> {
    let (dir, mut s) = setup()?;
    let id = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch(&id, 10000)?.unwrap();
    s.write(
        &scope(),
        "t",
        "stop",
        1,
        Change::Stop { expected_run: &id },
        10001,
    )?;
    drop(s);
    let mut s = ScheduleStore::open(dir.path(), "b".into())?;
    let (new, request) = s.reconcile(&id)?;
    assert_eq!(request.as_deref(), Some("stop"));
    assert!(s.dispatch(&id, 10002)?.is_none());
    assert!(s.observe(&a, Observation::Running, 10003).is_err());
    s.observe(&new, Observation::UnknownLive, 10003)?;
    assert_eq!(number(&s, "SELECT cancel_requested FROM active_runs"), 1);
    s.observe(
        &new,
        Observation::CancelledAfterDrain(&GoalUsage::default()),
        10004,
    )?;
    assert_eq!(number(&s, "SELECT count(*) FROM active_runs"), 0);
    Ok(())
}

#[test]
fn retry_after_exit_rechecks_project_controls_and_original_attempt() -> Result<()> {
    let (_dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let original = s.dispatch(&run, 10001)?.unwrap();
    s.observe(&original, Observation::UnknownLive, 10002)?;
    assert!(s.dispatch(&run, 10003)?.is_none());
    s.db.execute("UPDATE project_schedule_controls SET suppressed=1", [])?;
    s.observe(&original, Observation::NotAcceptedAfterExit, 10004)?;
    assert!(s.dispatch(&run, 10005)?.is_none());
    s.db.execute("UPDATE project_schedule_controls SET suppressed=0", [])?;
    let next = s.dispatch(&run, 10006)?.unwrap();
    assert_ne!(original.token, next.token);
    assert_eq!(original.digest, next.digest);
    assert!(
        s.observe(&original, Observation::ThreadBusy, 10007)
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn dropped_acceptance_and_cancel_replies_reconcile_the_original_core_run() -> Result<()> {
    use areal_engine::{
        Engine, Limits,
        dispatch::{DispatchKey, DispatchState},
        model,
    };
    use std::sync::Arc;
    struct Pending;
    #[async_trait::async_trait]
    impl model::Model for Pending {
        fn name(&self) -> &str {
            "schedule-test"
        }
        async fn stream(&self, _: Vec<model::Message>) -> Result<model::ModelStream> {
            Ok(Box::pin(futures_util::stream::pending()))
        }
        async fn chat_limited(
            &self,
            m: Vec<model::Message>,
            _: Vec<Value>,
            _: model::RequestPurpose,
            _: Option<u64>,
        ) -> Result<model::ModelStream> {
            self.stream(m).await
        }
    }
    let dir = tempfile::tempdir()?;
    let project = tempfile::tempdir()?;
    let engine = Engine::open(project.path(), Arc::new(Pending), Limits::default())?;
    let mut store = ScheduleStore::open(dir.path(), "a".into())?;
    store.write(
        &scope(),
        "t",
        "new",
        0,
        Change::Create {
            model: None,
            title: "inspect",
            objective: "inspect",
            schedule: &PLAN,
            thread: None,
        },
        10000,
    )?;
    let run = store.claim("t", 10000, 10)?.unwrap();
    drop(store);
    let mut store = ScheduleStore::open(dir.path(), "b".into())?;
    let attempt = store.dispatch(&run, 10001)?.unwrap();
    let key = DispatchKey {
        owner: "alice".into(),
        registration: "reg".into(),
        run_id: run.clone(),
        digest: attempt.digest.clone(),
    };
    engine
        .dispatch_schedule(
            key.clone(),
            attempt.token,
            attempt.frozen,
            "/workspace".into(),
        )
        .await?;
    drop(store);
    let mut store = ScheduleStore::open(dir.path(), "c".into())?;
    let (attempt, stop) = store.reconcile(&run)?;
    assert!(stop.is_none());
    assert_eq!(engine.dispatch_receipt(&key).await?, DispatchState::Running);
    store.observe(&attempt, Observation::Running, 10002)?;
    store.write(
        &scope(),
        "t",
        "stop",
        1,
        Change::Stop { expected_run: &run },
        10003,
    )?;
    let tasks = engine.task_list().await;
    assert_eq!(tasks.len(), 1);
    let (_, mut events) = engine.task_snapshot_and_subscribe(&tasks[0].id).await?;
    engine.cancel_dispatch(key.clone(), "stop".into()).await?;
    drop(store);
    let mut store = ScheduleStore::open(dir.path(), "d".into())?;
    let (attempt, stop) = store.reconcile(&run)?;
    assert_eq!(stop.as_deref(), Some("stop"));
    assert!(store.dispatch(&run, 10004)?.is_none());
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while engine.dispatch_receipt(&key).await? != DispatchState::Cancelled {
            events.recv().await?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let task = engine.task_read(&tasks[0].id).await?;
    assert_eq!(
        engine
            .read(task.thread_id.as_deref().unwrap(), true)
            .await?
            .turns
            .len(),
        1
    );
    store.observe(
        &attempt,
        Observation::CancelledAfterDrain(&task.runs[0].usage),
        10005,
    )?;
    assert_eq!(number(&store, "SELECT count(*) FROM active_runs"), 0);
    engine.shutdown().await;
    Ok(())
}

#[test]
fn stop_and_delete_preserve_unknown_until_leases_exit() -> Result<()> {
    let (_dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let attempt = s.dispatch(&run, 10001)?.unwrap();
    s.observe(&attempt, Observation::UnknownLive, 10002)?;
    for (rev, request, change) in [
        (1, "stop", Change::Stop { expected_run: &run }),
        (2, "delete", Change::Delete),
    ] {
        assert_eq!(
            s.write(&scope(), "t", request, rev, change, 10002 + rev)?["revision"],
            rev + 1
        );
        assert_eq!(
            number(
                &s,
                "SELECT status='unknown_live' AND cancel_requested=1 AND cancel_request_id='stop' FROM active_runs"
            ),
            1
        );
        assert!(s.demand()?.1);
        assert_eq!(
            number(&s, "SELECT deleted_at_ms IS NULL FROM scheduled_tasks"),
            1
        );
    }
    s.observe(&attempt, Observation::LeasesExitedWithoutResult, 10005)?;
    assert_eq!(
        number(
            &s,
            "SELECT status='unknown_historical' AND cancel_requested=1 FROM scheduled_task_runs"
        ),
        1
    );
    assert_eq!(
        number(&s, "SELECT deleted_at_ms FROM scheduled_tasks"),
        10005
    );
    assert!(!s.demand()?.1);
    Ok(())
}

#[test]
fn exhausted_budget_releases_demand_and_replays_rejection() -> Result<()> {
    for (used, reserved) in [(500, 0), (490, 10), (501, 0)] {
        let (dir, mut s) = setup()?;
        // 过渡：到 0.2.0 删，届时替换累计预算夹具。
        s.db.execute(
            "UPDATE scheduled_tasks SET budget_scope='cumulative_legacy',token_budget=500",
            [],
        )?;
        let run = s.claim("t", 10000, 10)?.unwrap();
        let a = s.dispatch(&run, 10001)?.unwrap();
        s.observe(
            &a,
            Observation::Completed(&GoalUsage {
                tokens_used: used,
                reserved_tokens: reserved,
                ..Default::default()
            }),
            11000,
        )?;
        let (seq, demand) = s.demand()?;
        assert!(!demand);
        assert!(s.claim("t", 20000, 10)?.is_none());
        assert_eq!(s.demand()?, (seq, false));
        let result = s.write(&scope(), "t", "manual", 1, Change::RunNow, 20000)?;
        assert_eq!(result, json!({"error":"budgetExhausted"}));
        drop(s);
        let mut s = ScheduleStore::open(dir.path(), "reopened".into())?;
        assert_eq!(
            s.write(&scope(), "t", "manual", 1, Change::RunNow, 21000)?,
            result
        );
        assert_eq!(
            s.write(&scope(), "t", "manual", 2, Change::RunNow, 22000)
                .unwrap_err()
                .to_string(),
            "COMMAND_CONFLICT"
        );
        assert_eq!(
            number(
                &s,
                "SELECT count(*) FROM schedule_write_receipts WHERE method='runNow' AND status='rejected'"
            ),
            1
        );
        assert_eq!(number(&s, "SELECT count(*) FROM scheduled_task_runs"), 1);
        assert_eq!(s.demand()?, (seq + 1, false));
    }
    Ok(())
}

#[test]
fn absent_project_controls_allow_projects_and_internal_tasks() -> Result<()> {
    let (_dir, mut s) = setup()?;
    s.db.execute("DELETE FROM project_schedule_controls", [])?;
    assert!(s.demand()?.1);
    assert!(s.claim("t", 10000, 10)?.is_some());
    s.db.execute("INSERT INTO scheduled_tasks(task_id,owner_principal,source_id,scope_kind,execution_registration_id,title,objective,schedule_json,next_run_at_s,created_at_ms,updated_at_ms)
        SELECT 'g',owner_principal,source_id,'global_internal',execution_registration_id,title,objective,schedule_json,10,0,0 FROM scheduled_tasks WHERE task_id='t'",[])?;
    s.db.execute(
        "INSERT INTO task_usage_totals(task_id,updated_at_ms) VALUES('g',0)",
        [],
    )?;
    s.db.execute("INSERT INTO project_schedule_controls(project_id,suppressed,updated_at_ms) VALUES('project',1,0)",[])?;
    assert_eq!(number(&s, "SELECT task_id='g' FROM eligible_tasks"), 1);
    assert!(s.claim("g", 10000, 10)?.is_some());
    Ok(())
}

#[test]
fn observation_keeps_first_start_and_rolls_back_usage_overflow() -> Result<()> {
    let (_dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let attempt = s.dispatch(&run, 10001)?.unwrap();
    s.observe(&attempt, Observation::Running, 10002)?;
    s.observe(&attempt, Observation::Running, 10003)?;
    assert_eq!(number(&s, "SELECT started_at_ms FROM active_runs"), 10002);
    s.db.execute("UPDATE task_usage_totals SET tokens_used=?", [i64::MAX])?;
    let usage = GoalUsage {
        tokens_used: 1,
        input_tokens: 1,
        ..Default::default()
    };
    assert!(
        s.observe(&attempt, Observation::Completed(&usage), 10004)
            .is_err()
    );
    assert_eq!(
        number(&s, "SELECT tokens_used FROM task_usage_totals"),
        i64::MAX
    );
    assert_eq!(number(&s, "SELECT input_tokens FROM task_usage_totals"), 0);
    assert_eq!(number(&s, "SELECT status='running' FROM active_runs"), 1);
    Ok(())
}

#[test]
fn blank_fields_rejected_before_create_or_edit() -> Result<()> {
    let (_dir, mut s) = setup()?;
    for (request, title, objective) in [("title", " \t", "ok"), ("objective", "ok", "")] {
        for (task, rev, change) in [
            (
                "new",
                0,
                Change::Create {
                    model: None,
                    title,
                    objective,
                    schedule: &PLAN,
                    thread: None,
                },
            ),
            (
                "t",
                1,
                Change::Edit {
                    title,
                    objective,
                    schedule: None,
                    model: None,
                },
            ),
        ] {
            assert!(
                s.write(&scope(), task, request, rev, change, 11000)?
                    .get("error")
                    .is_some()
            );
        }
    }
    assert_eq!(number(&s, "SELECT count(*) FROM scheduled_tasks"), 1);
    assert_eq!(number(&s, "SELECT revision FROM scheduled_tasks"), 1);
    assert_eq!(
        number(
            &s,
            "SELECT count(*) FROM schedule_write_receipts WHERE status='rejected'"
        ),
        4
    );
    Ok(())
}

#[test]
fn simultaneous_initialization_shares_one_schema() -> Result<()> {
    let dir = tempfile::tempdir()?;
    const OPENERS: usize = 8;
    let barrier = std::sync::Barrier::new(OPENERS);
    let mut stores = std::thread::scope(|ctx| {
        let peers: Vec<_> = (0..OPENERS)
            .map(|_| {
                ctx.spawn(|| {
                    barrier.wait();
                    ScheduleStore::open(dir.path(), "a".into())
                })
            })
            .collect();
        peers
            .into_iter()
            .map(|peer| peer.join().unwrap())
            .collect::<Result<Vec<_>>>()
    })?;
    for store in &stores {
        let mode: String = store
            .db
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        assert_eq!(mode, "wal");
        assert_eq!(number(store, "PRAGMA synchronous"), 2);
        assert_eq!(store.demand()?, (0, false));
    }
    stores[0].write(&scope(), "t", "r", 0, create(), 10000)?;
    for store in &stores {
        assert_eq!(store.demand()?, (1, true));
    }
    Ok(())
}

#[test]
fn schedule_calendar_five_literal_slots_survive_reopen() -> Result<()> {
    let literals: Value = serde_json::from_str(include_str!(
        "../../../app-server/src/task_mode/calendar-literals.json"
    ))
    .unwrap();
    for (name, rule) in [
        (
            "shanghai-weekdays",
            json!({"kind":"calendar","frequency":"weekly","interval":1,"timeZone":"Asia/Shanghai","localTime":"09:00","anchorDate":"2026-10-23","weekdays":[1,2,3,4,5]}),
        ),
        (
            "new-york-gap",
            json!({"kind":"calendar","frequency":"daily","interval":1,"timeZone":"America/New_York","localTime":"02:30","anchorDate":"2026-03-07"}),
        ),
        (
            "new-york-fold",
            json!({"kind":"calendar","frequency":"daily","interval":1,"timeZone":"America/New_York","localTime":"01:30","anchorDate":"2026-10-31"}),
        ),
        (
            "shanghai-month31",
            json!({"kind":"calendar","frequency":"monthly","interval":1,"timeZone":"Asia/Shanghai","localTime":"09:00","anchorDate":"2026-01-31","monthDays":[31]}),
        ),
        (
            "shanghai-last-leap",
            json!({"kind":"calendar","frequency":"monthly","interval":1,"timeZone":"Asia/Shanghai","localTime":"09:00","anchorDate":"2028-01-31","monthDays":["last"]}),
        ),
    ] {
        let dir = tempfile::tempdir()?;
        let expected: Vec<_> = literals["cases"][name]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["at"].as_i64().unwrap())
            .collect();
        assert!(expected.len() >= 5);
        let plan: ScheduleV2 = serde_json::from_value(
            json!({"version":1,"rule":rule,"misfire":{"kind":"skip","maxLatenessSeconds":300},"overlap":"skip"}),
        )?;
        let mut store = ScheduleStore::open(dir.path(), "first".into())?;
        store.write(
            &scope(),
            "task",
            "create",
            0,
            Change::Create {
                model: None,
                title: name,
                objective: name,
                schedule: &plan,
                thread: None,
            },
            (expected[0] - 1) * 1000,
        )?;
        for at in expected {
            drop(store);
            store = ScheduleStore::open(dir.path(), Uuid::new_v4().to_string())?;
            assert_eq!(
                number(&store, "SELECT next_run_at_s FROM scheduled_tasks"),
                at,
                "{name}"
            );
            let run = store.claim("task", at * 1000, at)?.unwrap();
            let attempt = store.dispatch(&run, at * 1000)?.unwrap();
            store.observe(
                &attempt,
                Observation::Completed(&GoalUsage::default()),
                at * 1000,
            )?;
            assert_eq!(
                number(
                    &store,
                    "SELECT last_decided_through_s FROM schedule_watermarks"
                ),
                at
            );
        }
    }
    Ok(())
}

#[test]
fn schedule_calendar_grace_overlap_and_frozen_edit() -> Result<()> {
    for late in [0, 1, 300, 301] {
        let (_dir, mut s) = setup()?;
        let timestamp = (number(&s, "SELECT next_run_at_s FROM scheduled_tasks") + late) * 1000;
        let run = s.claim("t", timestamp, 0)?.unwrap();
        let status: String = s.db.query_row(
            "SELECT status FROM scheduled_task_runs WHERE run_id=?",
            [&run],
            |r| r.get(0),
        )?;
        assert_eq!(status, if late > 300 { "missed" } else { "pending" });
        if late > 300 {
            continue;
        }
        let at = number(&s, "SELECT next_run_at_s FROM scheduled_tasks");
        s.write(
            &scope(),
            "t",
            "change",
            1,
            Change::Edit {
                title: "edited",
                objective: "changed",
                model: None,
                schedule: None,
            },
            timestamp,
        )?;
        assert_eq!(number(&s, "SELECT next_run_at_s FROM scheduled_tasks"), at);
        let receipt = s.write(&scope(), "t", "overlap", 2, Change::RunNow, timestamp)?;
        assert_eq!(receipt["error"], "activeRunExists");
        let attempt = s.dispatch(&run, timestamp)?.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&attempt.frozen)?["objective"],
            "objective"
        );
        s.observe(
            &attempt,
            Observation::Completed(&GoalUsage::default()),
            timestamp,
        )?;
        assert_eq!(
            s.write(&scope(), "t", "overlap", 2, Change::RunNow, timestamp + 1)?,
            receipt
        );
    }
    Ok(())
}

#[test]
fn initialization_mutex_and_file_share_a_monotonic_deadline() -> Result<()> {
    use std::time::{Duration, Instant};
    let root = tempfile::tempdir()?;
    let mutex = Mutex::new(());
    let lock =
        areal_local_service::storage::open_private(&root.path().join("schedules.init.lock"), true)?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    for held in [true, false] {
        let _guard = held.then(|| mutex.lock().unwrap());
        let start = Instant::now();
        let result = ScheduleStore::open_until(
            root.path(),
            "new".into(),
            &mutex,
            true,
            start + Duration::from_millis(80),
        );
        assert!(result.err().unwrap().to_string().contains("budget"));
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(!root.path().join("schedules.db").exists());
    }
    drop(lock);
    ScheduleStore::open(root.path(), "next".into())?;
    Ok(())
}
