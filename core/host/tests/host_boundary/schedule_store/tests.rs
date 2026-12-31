use anyhow::Result;
use areal_host::schedule_store::{Change, Observation, ScheduleStore, Scope};
use areal_protocol::{goals::GoalUsage, schedules::ScheduleV2};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use uuid::Uuid;

#[path = "fixture.rs"]
mod fixture;
use fixture::{PLAN, scope, setup};

// 从独立只读连接核对已提交的状态，不复用写入端的事务或连接配置。
fn persisted(dir: &tempfile::TempDir) -> Result<Connection> {
    Ok(Connection::open_with_flags(
        dir.path().join("host/host.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}

fn number(dir: &tempfile::TempDir, sql: &str) -> i64 {
    persisted(dir)
        .unwrap()
        .query_row(sql, [], |r| r.get(0))
        .unwrap()
}

#[test]
fn concurrent_claim_and_crash_before_first_dispatch() -> Result<()> {
    let (dir, mut s) = setup()?;
    let mut other = ScheduleStore::open(&dir.path().join("host"), "a".into())?;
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
    let mut s = ScheduleStore::open(&dir.path().join("host"), "b".into())?;
    assert!(s.dispatch_to(&run, 10001, None)?.is_some());
    assert!(s.dispatch_to(&run, 10002, None)?.is_none());
    assert_eq!(
        number(&dir, "SELECT last_decision_seq FROM schedule_watermarks"),
        1
    );
    Ok(())
}

#[test]
fn manual_stop_then_restart_never_dispatches_or_consumes_slot() -> Result<()> {
    let (dir, mut s) = setup()?;
    let manual = s.write(&scope(), "t", "manual", 1, Change::RunNow, 10000)?;
    assert_eq!(number(&dir, "SELECT count(*) FROM schedule_watermarks"), 0);
    assert_eq!(
        number(&dir, "SELECT next_run_at_s FROM scheduled_tasks"),
        10
    );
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
    let mut s = ScheduleStore::open(&dir.path().join("host"), "b".into())?;
    assert!(s.dispatch_to(run, 10002, None)?.is_none());
    let scheduled = s.claim("t", 10002, 10)?.unwrap();
    assert_ne!(scheduled, run);
    assert!(s.dispatch_to(&scheduled, 10003, None)?.is_some());
    Ok(())
}

#[test]
fn busy_coalesces_and_keeps_first_deadline_across_restart() -> Result<()> {
    let (dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch_to(&run, 10000, None)?.unwrap();
    s.observe(&a, Observation::ThreadBusy, 10000)?;
    assert_eq!(s.claim("t", 30000, 10)?, Some(run.clone()));
    assert_eq!(number(&dir, "SELECT due_count FROM scheduled_task_runs"), 3);
    drop(s);
    let mut s = ScheduleStore::open(&dir.path().join("host"), "b".into())?;
    let b = s.dispatch_to(&run, 31000, None)?.unwrap();
    assert!(s.observe(&a, Observation::ThreadBusy, 31000).is_err());
    s.observe(&b, Observation::ThreadBusy, 31001)?;
    assert_eq!(
        number(&dir, "SELECT hold_expires_at_ms FROM scheduled_task_runs"),
        910000
    );
    assert!(s.dispatch_to(&run, 910000, None)?.is_none());
    assert!(s.dispatch_to(&run, 32000, None)?.is_none());
    assert_eq!(number(&dir, "SELECT count(*) FROM active_runs"), 0);
    Ok(())
}

#[test]
fn lost_cancel_reply_requires_authoritative_settlement() -> Result<()> {
    let (dir, mut s) = setup()?;
    let id = s.claim("t", 10000, 10)?.unwrap();
    let a = s.dispatch_to(&id, 10000, None)?.unwrap();
    s.write(
        &scope(),
        "t",
        "stop",
        1,
        Change::Stop { expected_run: &id },
        10001,
    )?;
    drop(s);
    let mut s = ScheduleStore::open(&dir.path().join("host"), "b".into())?;
    let (new, request) = s.reconcile(&id)?;
    assert_eq!(request.as_deref(), Some("stop"));
    assert!(s.dispatch_to(&id, 10002, None)?.is_none());
    assert!(s.observe(&a, Observation::Running, 10003).is_err());
    s.observe(&new, Observation::UnknownLive, 10003)?;
    assert_eq!(number(&dir, "SELECT cancel_requested FROM active_runs"), 1);
    s.observe(
        &new,
        Observation::CancelledAfterDrain(&GoalUsage::default()),
        10004,
    )?;
    assert_eq!(number(&dir, "SELECT count(*) FROM active_runs"), 0);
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
    let mut store = ScheduleStore::open(&dir.path().join("host"), "a".into())?;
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
    let mut store = ScheduleStore::open(&dir.path().join("host"), "b".into())?;
    let attempt = store.dispatch_to(&run, 10001, None)?.unwrap();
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
    let mut store = ScheduleStore::open(&dir.path().join("host"), "c".into())?;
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
    let mut store = ScheduleStore::open(&dir.path().join("host"), "d".into())?;
    let (attempt, stop) = store.reconcile(&run)?;
    assert_eq!(stop.as_deref(), Some("stop"));
    assert!(store.dispatch_to(&run, 10004, None)?.is_none());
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
    assert_eq!(number(&dir, "SELECT count(*) FROM active_runs"), 0);
    engine.shutdown().await;
    Ok(())
}

#[test]
fn stop_and_delete_preserve_unknown_until_leases_exit() -> Result<()> {
    let (dir, mut s) = setup()?;
    let run = s.claim("t", 10000, 10)?.unwrap();
    let attempt = s.dispatch_to(&run, 10001, None)?.unwrap();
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
                &dir,
                "SELECT status='unknown_live' AND cancel_requested=1 AND cancel_request_id='stop' FROM active_runs"
            ),
            1
        );
        assert!(s.demand()?.1);
        assert_eq!(
            number(&dir, "SELECT deleted_at_ms IS NULL FROM scheduled_tasks"),
            1
        );
    }
    s.observe(&attempt, Observation::LeasesExitedWithoutResult, 10005)?;
    assert_eq!(
        number(
            &dir,
            "SELECT status='unknown_historical' AND cancel_requested=1 FROM scheduled_task_runs"
        ),
        1
    );
    assert_eq!(
        number(&dir, "SELECT deleted_at_ms FROM scheduled_tasks"),
        10005
    );
    assert!(!s.demand()?.1);
    Ok(())
}

#[test]
fn blank_fields_rejected_before_create_or_edit() -> Result<()> {
    let (dir, mut s) = setup()?;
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
    assert_eq!(number(&dir, "SELECT count(*) FROM scheduled_tasks"), 1);
    assert_eq!(number(&dir, "SELECT revision FROM scheduled_tasks"), 1);
    assert_eq!(
        number(
            &dir,
            "SELECT count(*) FROM schedule_write_receipts WHERE status='rejected'"
        ),
        4
    );
    Ok(())
}

#[test]
fn schedule_calendar_five_literal_slots_survive_reopen() -> Result<()> {
    let literals: Value = serde_json::from_str(include_str!(
        "../../../../app-server/src/task_mode/calendar-literals.json"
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
        let mut store = ScheduleStore::open(&dir.path().join("host"), "first".into())?;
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
            store = ScheduleStore::open(&dir.path().join("host"), Uuid::new_v4().to_string())?;
            assert_eq!(
                number(&dir, "SELECT next_run_at_s FROM scheduled_tasks"),
                at,
                "{name}"
            );
            let run = store.claim("task", at * 1000, at)?.unwrap();
            let attempt = store.dispatch_to(&run, at * 1000, None)?.unwrap();
            store.observe(
                &attempt,
                Observation::Completed(&GoalUsage::default()),
                at * 1000,
            )?;
            assert_eq!(
                number(
                    &dir,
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
        let (dir, mut s) = setup()?;
        let timestamp = (number(&dir, "SELECT next_run_at_s FROM scheduled_tasks") + late) * 1000;
        let run = s.claim("t", timestamp, 0)?.unwrap();
        let status: String = persisted(&dir)?.query_row(
            "SELECT status FROM scheduled_task_runs WHERE run_id=?",
            [&run],
            |r| r.get(0),
        )?;
        assert_eq!(status, if late > 300 { "missed" } else { "pending" });
        if late > 300 {
            continue;
        }
        let at = number(&dir, "SELECT next_run_at_s FROM scheduled_tasks");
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
        assert_eq!(
            number(&dir, "SELECT next_run_at_s FROM scheduled_tasks"),
            at
        );
        let receipt = s.write(&scope(), "t", "overlap", 2, Change::RunNow, timestamp)?;
        assert_eq!(receipt["error"], "activeRunExists");
        let attempt = s.dispatch_to(&run, timestamp, None)?.unwrap();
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
