use super::*;
use std::os::unix::fs::MetadataExt;
#[path = "../../tests/host_boundary/schedule_store/fixture.rs"]
mod fixture;
use fixture::{PLAN, create, scope, setup};

fn number(s: &ScheduleStore, sql: &str) -> i64 {
    s.db.query_row(sql, [], |r| r.get(0)).unwrap()
}

#[test]
fn offline_cutover_requires_no_active_run_or_pending_request() -> Result<()> {
    let (dir, mut store) = setup()?;
    store
        .db
        .execute("INSERT INTO meta VALUES('controls','{}')", [])?;
    let host = dir.path().join("host").canonicalize()?;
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
    assert_eq!(dir.path().join("host").metadata()?.mode() & 0o777, 0o700);
    assert_eq!(
        dir.path().join("host/host.db").metadata()?.mode() & 0o777,
        0o600
    );
    for (name, value) in [
        ("synchronous", 1),
        ("trusted_schema", 0),
        ("foreign_keys", 1),
        ("application_id", 0x41524c48),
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
        let mut s = ScheduleStore::open(&dir.path().join("host"), "reopened".into())?;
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
fn simultaneous_initialization_shares_one_schema() -> Result<()> {
    let dir = tempfile::tempdir()?;
    const OPENERS: usize = 8;
    let barrier = std::sync::Barrier::new(OPENERS);
    let mut stores = std::thread::scope(|ctx| {
        let peers: Vec<_> = (0..OPENERS)
            .map(|_| {
                ctx.spawn(|| {
                    barrier.wait();
                    ScheduleStore::open(&dir.path().join("host"), "a".into())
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
        assert_eq!(number(store, "PRAGMA synchronous"), 1);
        assert_eq!(store.demand()?, (0, false));
    }
    stores[0].write(&scope(), "t", "r", 0, create(), 10000)?;
    for store in &stores {
        assert_eq!(store.demand()?, (1, true));
    }
    Ok(())
}

#[test]
fn schedule_connection_requires_the_original_schema() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = ScheduleStore::open(&root.path().join("host"), "a".into())?;
    store
        .db
        .execute_batch("DROP TRIGGER immutable_run_intent")?;
    assert!(ScheduleStore::open(&root.path().join("host"), "b".into()).is_err());
    assert_eq!(
        store
            .db
            .query_row("SELECT completed FROM cutover_state", [], |r| r
                .get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[test]
fn coalesced_slots_use_the_latest_open_window_within_grace() -> Result<()> {
    let (_dir, mut store) = setup()?;
    let rule = json!({"kind":"interval","anchorAt":60,"intervalSeconds":180,
        "activeWindow":{"timeZone":"UTC","startLocalTime":"00:01","endLocalTime":"23:59"}});
    store.db.execute(
        "UPDATE scheduled_tasks SET schedule_json=json_set(schedule_json,'$.rule',json(?)),
         next_run_at_s=86280,missed_run_grace_s=300",
        [rule.to_string()],
    )?;
    // Yesterday 23:58 and today 00:01 coalesce at 00:01:30.
    let run = store.claim("t", 86_490_000, 86_490)?.unwrap();
    let slots: (i64, i64, i64, i64) = store.db.query_row(
        "SELECT due_first_s,due_through_s,due_count,window_closes_at_s FROM active_runs WHERE run_id=? AND status='pending'",
        [&run], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
    )?;
    assert_eq!(slots, (86_280, 86_460, 2, 172_740));
    assert!(store.dispatch(&run, 86_490_000)?.is_some());
    Ok(())
}

#[test]
fn pending_and_held_cannot_start_at_close() -> Result<()> {
    for held in [false, true] {
        let (_dir, mut s) = setup()?;
        s.db.execute("UPDATE scheduled_tasks SET schedule_json=json_set(schedule_json,'$.rule.activeWindow',json(?))",[json!({"timeZone":"UTC","startLocalTime":"00:00","endLocalTime":"00:01"}).to_string()])?;
        let id = s.claim("t", 10000, 10)?.unwrap();
        assert_eq!(number(&s, "SELECT window_closes_at_s FROM active_runs"), 60);
        if held {
            let a = s.dispatch(&id, 11000)?.unwrap();
            s.observe(&a, Observation::ThreadBusy, 12000)?;
            assert_eq!(
                number(&s, "SELECT hold_expires_at_ms FROM active_runs"),
                60000
            );
        }
        assert!(s.dispatch(&id, 60000)?.is_none());
        assert_eq!(
            number(
                &s,
                "SELECT count(*) FROM scheduled_task_runs WHERE status='missed' AND reason='windowClosed'"
            ),
            1
        );
    }
    Ok(())
}

#[test]
fn v1_and_agent_rights_are_checked_against_the_stored_task() -> Result<()> {
    for mutation in [
        "workspace_preference='worktree'",
        "execution_policy='workspace_write'",
        "schedule_json=json_set(schedule_json,'$.rule',json('{\"kind\":\"cron\",\"expr\":\"0 3 * * *\",\"timeZone\":\"UTC\"}'))",
        "schedule_json=json_set(schedule_json,'$.rule.activeWindow',json('{\"timeZone\":\"UTC\",\"startLocalTime\":\"01:00\",\"endLocalTime\":\"02:00\"}'))",
    ] {
        let (_dir, mut s) = setup()?;
        s.db.execute(&format!("UPDATE scheduled_tasks SET {mutation}"), [])?;
        for caller in [Caller::V1, Caller::Agent] {
            if caller == Caller::Agent && mutation.starts_with("schedule_json") {
                continue;
            }
            for change in [
                Change::Edit {
                    title: "t",
                    objective: "other",
                    model: None,
                    schedule: None,
                },
                Change::Pause(false),
                Change::RunNow,
                Change::Reopen,
                Change::Delete,
            ] {
                let result = s.write_as(
                    (&scope(), caller),
                    "t",
                    &Uuid::new_v4().to_string(),
                    1,
                    change,
                    10000,
                )?;
                assert_eq!(result["error"], "forbidden");
            }
        }
        assert_eq!(
            s.write(&scope(), "t", "pause", 1, Change::Pause(true), 10000)?["revision"],
            2
        );
    }
    Ok(())
}

#[test]
fn observe_settles_one_report_and_requires_explicit_reopen() -> Result<()> {
    for kind in ["no_change", "progress", "completed"] {
        let (_dir, mut s) = setup()?;
        s.db.execute("UPDATE scheduled_tasks SET postback_thread_id='source',delivery_mode='new_thread',bound_thread_id=NULL",[])?;
        let run = s.claim("t", 10000, 10)?.unwrap();
        let a = s.dispatch(&run, 10001)?.unwrap();
        let edit = Change::Edit {
            title: "title",
            objective: "other",
            model: None,
            schedule: None,
        };
        assert_eq!(
            s.write(&scope(), "t", "change", 1, edit, 10002)?["error"],
            "activeRunExists"
        );
        let reply = json!({"threadId":"check","goalId":"goal","report":{"outcome":kind,"summary":"changed","next_state":{"offset":2}}});
        s.attach_session(&a, &reply)?;
        s.attach_session(&a,&json!({"threadId":"check","report":{"outcome":"progress","summary":"ignored","next_state":null}}))?;
        let done = Observation::Completed(&GoalUsage::default());
        s.observe(&a, done, 10003)?;
        assert!(
            s.observe(&a, Observation::Completed(&GoalUsage::default()), 10004)
                .is_err()
        );
        assert_eq!(
            number(
                &s,
                "SELECT json_extract(tracking_state_json,'$.offset') FROM scheduled_tasks"
            ),
            2
        );
        assert_eq!(
            number(&s, "SELECT progress_seq FROM scheduled_tasks"),
            i64::from(kind != "no_change")
        );
        assert_eq!(
            number(&s, "SELECT count(*) FROM schedule_postbacks"),
            i64::from(kind != "no_change")
        );
        if kind == "no_change" {
            assert_eq!(
                number(&s, "SELECT eligible_after_ms FROM cleanup_refs"),
                10003
            );
            continue;
        }
        assert_eq!(
            s.admit_postbacks("other", "source", "user", 10004)?["postbacks"],
            json!([])
        );
        assert_eq!(
            s.admit_postbacks("reg", "source", "user", 10004)?["postbacks"][0]["summary"],
            "changed"
        );
        assert_eq!(
            s.admit_postbacks("reg", "source", "later", 10005)?["postbacks"],
            json!([])
        );
        if kind == "completed" {
            assert_eq!(
                number(
                    &s,
                    "SELECT paused AND next_run_at_s IS NULL FROM scheduled_tasks"
                ),
                1
            );
            for change in [Change::Pause(false), Change::RunNow] {
                assert_eq!(
                    s.write(&scope(), "t", &Uuid::new_v4().to_string(), 2, change, 10006)?["error"],
                    "completed"
                );
            }
            s.write_as(
                (&scope(), Caller::Agent),
                "t",
                "reopen",
                2,
                Change::Reopen,
                30000,
            )?;
            assert_eq!(number(&s, "SELECT next_run_at_s FROM scheduled_tasks"), 40);
        }
    }
    Ok(())
}

#[test]
fn cancelled_stale_deleted_or_failed_reports_never_advance_tracking() -> Result<()> {
    for case in ["cancelled", "stale", "deleted", "failed"] {
        let (_dir, mut s) = setup()?;
        let id = s.claim("t", 10000, 10)?.unwrap();
        let attempt = s.dispatch(&id, 10001)?.unwrap();
        s.attach_session(&attempt,&json!({"threadId":"thread","goalId":"goal","report":{"summary":"done","outcome":"completed","next_state":5}}))?;
        match case {
            "cancelled" => {
                s.db.execute("UPDATE scheduled_task_runs SET cancel_requested=1", [])?;
            }
            "stale" => {
                s.db.execute("UPDATE scheduled_tasks SET tracking_generation=2", [])?;
            }
            "deleted" => {
                s.db.execute(
                    "UPDATE scheduled_tasks SET delete_requested_at_ms=10002",
                    [],
                )?;
            }
            _ => {}
        }
        let usage = GoalUsage::default();
        s.observe(
            &attempt,
            if case == "failed" {
                Observation::Failed(&usage)
            } else {
                Observation::Completed(&usage)
            },
            10003,
        )?;
        assert_eq!(
            number(
                &s,
                "SELECT tracking_state_json IS NULL AND progress_seq=0 AND completion_state='active' FROM scheduled_tasks"
            ),
            1
        );
        assert_eq!(
            number(
                &s,
                "SELECT settled_outcome_kind IS NULL FROM scheduled_task_runs"
            ),
            1
        );
        assert_eq!(number(&s, "SELECT count(*) FROM schedule_postbacks"), 0);
    }
    Ok(())
}

#[test]
fn domain_schedule_read_receipts_are_monotonic_and_undo_checks_claim_in_transaction() -> Result<()>
{
    let (_dir, mut store) = setup()?;
    store
        .db
        .execute("UPDATE scheduled_tasks SET progress_seq=6", [])?;
    let caller = DomainWrite {
        principal: "relay",
        ledger_method: "domain.schedules:project:p",
        workspace: None,
        safe_undo: false,
    };
    for (command, up_to, read) in [("a", 4, 4), ("b", 2, 4), ("c", 99, 6), ("a", 4, 4)] {
        let result = store.write_as(
            (&scope(), Caller::Domain(caller)),
            "t",
            command,
            0,
            Change::MarkRead(up_to),
            10000,
        )?;
        assert_eq!(result["readProgressSeq"], read);
    }
    assert_eq!(
        number(&store, "SELECT read_progress_seq FROM scheduled_tasks"),
        6
    );
    assert!(
        store
            .write_as(
                (&scope(), Caller::Domain(caller)),
                "t",
                "a",
                0,
                Change::MarkRead(5),
                10000
            )
            .is_err()
    );
    store.claim("t", 10000, 10)?.unwrap();
    let undo = Caller::Domain(DomainWrite {
        principal: "owner",
        safe_undo: true,
        ..caller
    });
    assert_eq!(
        store.write_as((&scope(), undo), "t", "a", 1, Change::Delete, 10000)?["error"],
        "unsafeUndo"
    );
    assert_eq!(number(&store, "SELECT revision FROM scheduled_tasks"), 1);
    Ok(())
}
