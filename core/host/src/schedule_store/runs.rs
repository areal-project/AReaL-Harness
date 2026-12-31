use super::*;
mod tracking;
use areal_engine::schedule::DueRange;

pub(super) fn eligible(tx: &Transaction<'_>, task: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM eligible_tasks WHERE task_id=?)",
        [task],
        |r| r.get(0),
    )?)
}
pub(super) fn active(tx: &Transaction<'_>, task: &str) -> Result<Option<(String, String)>> {
    Ok(tx
        .query_row(
            "SELECT run_id,status FROM active_runs WHERE task_id=?",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub(super) fn insert(
    tx: &Transaction<'_>,
    task: &str,
    generation: &str,
    ms: i64,
    slot: Option<(&DueRange, Option<i64>)>,
    status: &str,
) -> Result<String> {
    let run = Uuid::new_v4().to_string();
    let (due, close) = slot.map_or((None, None), |(due, c)| (Some(due), c));
    let (revision,tracking,frozen):(i64,i64,String)=tx.query_row(
    "SELECT revision,tracking_generation,json_object('windowClosesAtS',?2,'priorTrackingState',tracking_state_json,'owner',owner_principal,'registration',execution_registration_id,
    'objective',objective,'thread',bound_thread_id,'model',json(model_json),'policy',execution_policy,
    'maxTurns',max_turns,'maxActiveSeconds',max_active_seconds,'tokenBudget',remaining_budget)
    FROM eligible_tasks WHERE task_id=?1",params![task,close],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let digest = format!("{:x}", Sha256::digest(frozen.as_bytes()));
    tx.execute("INSERT INTO scheduled_task_runs(run_id,task_id,trigger_kind,scheduled_for_s,due_first_s,due_through_s,due_count,status,
    frozen_task_revision,frozen_dispatch_digest,frozen_params_json,host_generation,attempt_token,created_at_ms,completed_at_ms,frozen_tracking_generation,window_closes_at_s,reason)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![run,task,if due.is_some(){"scheduled"}else{"manual"},due.map_or(ms.div_euclid(1000),|d|d.first),
    due.map(|d|d.first),due.map(|d|d.last),i64::try_from(due.map_or(1,|d|d.count))?,status,revision,digest,frozen,generation,Uuid::new_v4().to_string(),ms,(status!="pending").then_some(ms),tracking,close,(status=="missed" && close.is_some_and(|c|ms/1000>=c)).then_some("windowClosed")])?;
    Ok(run)
}

pub(super) fn cancel(
    tx: &Transaction<'_>,
    task: &str,
    run: &str,
    request: &str,
    ms: i64,
) -> Result<bool> {
    // 未写派发意图的 pending 和明确未受理的 held 均没有可能在途的执行。
    let changed=tx.execute("UPDATE scheduled_task_runs SET cancel_requested=1,cancel_request_id=coalesce(cancel_request_id,?),
      status=CASE WHEN status IN ('pending','held') THEN 'cancelled' WHEN status='unknown_live' THEN 'unknown_live' ELSE 'cancelling' END,
      completed_at_ms=CASE WHEN status IN ('pending','held') THEN ? END
      WHERE task_id=? AND run_id=? AND run_id IN (SELECT run_id FROM active_runs)",params![request,ms,task,run])?;
    prune(tx, task)?;
    Ok(changed == 1)
}
pub(super) fn finish_delete(tx: &Transaction<'_>, task: &str, ms: i64) -> Result<()> {
    tx.execute("UPDATE scheduled_tasks SET deleted_at_ms=? WHERE task_id=? AND delete_requested_at_ms IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM active_runs WHERE task_id=?)",params![ms,task,task])?;
    Ok(())
}
fn prune(tx: &Transaction<'_>, task: &str) -> Result<()> {
    tx.execute("DELETE FROM scheduled_task_runs WHERE run_id IN (SELECT run_id FROM scheduled_task_runs
      WHERE task_id=? AND completed_at_ms IS NOT NULL ORDER BY completed_at_ms DESC,rowid DESC LIMIT -1 OFFSET 200)",[task])?;
    Ok(())
}

fn add_usage(tx: &Transaction<'_>, task: &str, usage: &GoalUsage, ms: i64) -> Result<()> {
    let mut stmt = tx.prepare("SELECT * FROM task_usage_totals WHERE task_id=?")?;
    let mut rows = stmt.query([task])?;
    let current = rows.next()?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    // SQLite 的整数加法溢出会静默提升到 REAL，必须在提交用量前逐项检查。
    let add = |column: &str, delta: u64| -> Result<i64> {
        let total: i64 = current.get(column)?;
        total
            .checked_add(i64::try_from(delta)?)
            .ok_or_else(|| anyhow::anyhow!("schedule usage overflow: {column}"))
    };
    let seconds = current.get::<_, f64>("time_used_seconds")? + usage.time_used_seconds;
    ensure!(usage.time_used_seconds >= 0.0 && seconds.is_finite());
    let changed = tx.execute(
        "UPDATE task_usage_totals SET input_tokens=?,cached_input_tokens=?,output_tokens=?,
         tokens_used=?,reserved_tokens=?,unknown_requests=?,turns_started=?,time_used_seconds=?,
         accounting_complete=accounting_complete AND ?,updated_at_ms=? WHERE task_id=?",
        params![
            add("input_tokens", usage.input_tokens)?,
            add("cached_input_tokens", usage.cached_input_tokens)?,
            add("output_tokens", usage.output_tokens)?,
            add("tokens_used", usage.tokens_used)?,
            add("reserved_tokens", usage.reserved_tokens)?,
            add("unknown_requests", usage.unknown_requests)?,
            add("turns_started", usage.turns_started)?,
            seconds,
            usage.accounting_complete,
            ms,
            task,
        ],
    )?;
    ensure!(changed == 1);
    Ok(())
}

pub struct Attempt {
    pub run: String,
    pub token: String,
    pub frozen: String,
    pub digest: String,
}

pub enum Observation<'a> {
    WindowClosed,
    ThreadBusy,
    Running,
    UnknownLive,
    LeasesExitedWithoutResult,
    /// 原激活与旧代均已退出，且 Core 权威回执确认未受理。
    NotAcceptedAfterExit,
    Completed(&'a GoalUsage),
    Failed(&'a GoalUsage),
    CancelledAfterDrain(&'a GoalUsage),
}

impl ScheduleStore {
    pub fn claim(&mut self, task: &str, ms: i64, recovered_at: i64) -> Result<Option<String>> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = ms.div_euclid(1000);
        let Some((first, schedule, mode, seconds, revision)) = tx
            .query_row(
                "SELECT next_run_at_s,schedule_json,recovery_mode,missed_run_grace_s,revision
        FROM eligible_tasks WHERE task_id=? AND paused=0 AND next_run_at_s<=?",
                params![task, now],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, u32>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        let plan = Plan::versioned(&serde_json::from_str(&schedule)?)?;
        // 过渡：到 0.2.0 删，恢复枚举迁移后仍保留离线区间切分。
        let recovery = if mode == "legacy_offline_skip" {
            Recovery::OfflineSkip { recovered_at }
        } else {
            Recovery::GraceWindow { seconds }
        };
        let (due, missed) = plan.decision(first, now, recovery)?;
        let close = plan.window_closes_at(due.first)?;
        // 截止点恰逢下一计划槽时，先结算旧等待，不能吞掉新的机会。
        tx.execute(
            "UPDATE scheduled_task_runs SET status='missed',reason=CASE WHEN window_closes_at_s*1000<=?1 THEN 'windowClosed' END,completed_at_ms=?1
                    WHERE task_id=? AND status='held' AND hold_expires_at_ms<=?",
            params![ms, task, ms],
        )?;
        let current = active(&tx, task)?;
        let outcome = if missed || close.is_some_and(|c| now >= c) {
            "missed"
        } else {
            match &current {
                Some((_, status)) if status == "held" => "held",
                Some(_) => "skipped_overlap",
                None => "admitted",
            }
        };
        ensure!(tx.execute("INSERT INTO schedule_watermarks VALUES(?,?,1,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET plan_revision=excluded.plan_revision,last_decision_seq=last_decision_seq+1,
         last_decided_through_s=excluded.last_decided_through_s,last_outcome=excluded.last_outcome,updated_at_ms=excluded.updated_at_ms
         WHERE last_decided_through_s IS NULL OR last_decided_through_s<?",params![task,revision,due.last,outcome,ms,first])?==1,"slot already decided");
        let id = if outcome == "held" {
            let (id, _) = current.unwrap();
            tx.execute("UPDATE scheduled_task_runs SET due_first_s=coalesce(due_first_s,?),due_through_s=?,due_count=due_count+? WHERE run_id=?",params![first,due.last,i64::try_from(due.count)?,id])?;
            id
        } else {
            insert(
                &tx,
                task,
                &self.generation,
                ms,
                Some((&due, close)),
                if outcome == "admitted" {
                    "pending"
                } else {
                    outcome
                },
            )?
        };
        tx.execute(
            "UPDATE scheduled_tasks SET next_run_at_s=? WHERE task_id=?",
            params![due.next, task],
        )?;
        prune(&tx, task)?;
        commit(tx)?;
        Ok(Some(id))
    }

    pub(crate) fn expire_window(&mut self, run: &str, ms: i64) -> Result<bool> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if expire_window(&tx, run, ms)? {
            commit(tx)?;
            return Ok(true);
        }
        Ok(false)
    }
    /// 只有从未派发或已证实未受理的行可以领取。派发前先落盘本次尝试身份。
    #[cfg(test)]
    pub fn dispatch(&mut self, run: &str, ms: i64) -> Result<Option<Attempt>> {
        self.dispatch_to(run, ms, None)
    }
    pub fn dispatch_to(
        &mut self,
        run: &str,
        ms: i64,
        core: Option<(&str, &str)>,
    ) -> Result<Option<Attempt>> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if expire_window(&tx, run, ms)? {
            commit(tx)?;
            return Ok(None);
        }
        let Some((task, deadline, frozen, digest)) = tx
            .query_row(
                "SELECT task_id,hold_expires_at_ms,frozen_params_json,frozen_dispatch_digest
          FROM active_runs WHERE run_id=? AND status IN ('pending','held') AND cancel_requested=0",
                [run],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<i64>>(1)?,
                        r.get(2)?,
                        r.get(3)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        if deadline.is_some_and(|d| ms >= d) {
            tx.execute(
                "UPDATE scheduled_task_runs SET status='missed',completed_at_ms=? WHERE run_id=?",
                params![ms, run],
            )?;
            prune(&tx, &task)?;
            commit(tx)?;
            return Ok(None);
        }
        if !eligible(&tx, &task)? {
            return Ok(None);
        }
        let token = Uuid::new_v4().to_string();
        tx.execute("UPDATE scheduled_task_runs SET status='dispatching',attempt_token=?,host_generation=?,dispatch_request_id=?,core_service_id=?,core_generation=? WHERE run_id=?",
        params![token,self.generation,Uuid::new_v4().to_string(),core.map(|c|c.0),core.map(|c|c.1),run])?;
        commit(tx)?;
        Ok(Some(Attempt {
            run: run.into(),
            token,
            frozen,
            digest,
        }))
    }

    /// 重启后接管在途请求，只供查证或取消。新令牌使旧代回调失效，不授权再次派发。
    pub fn reconcile(&mut self, run: &str) -> Result<(Attempt, Option<String>)> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let token = Uuid::new_v4().to_string();
        let result = tx.query_row(
            "UPDATE scheduled_task_runs SET host_generation=?,attempt_token=?
            WHERE run_id=? AND host_generation<>? AND dispatch_request_id IS NOT NULL
            AND status IN ('dispatching','running','cancelling','unknown_live')
            RETURNING frozen_params_json,frozen_dispatch_digest,cancel_request_id",
            params![self.generation, token, run, self.generation],
            |r| {
                Ok((
                    Attempt {
                        run: run.into(),
                        token: token.clone(),
                        frozen: r.get(0)?,
                        digest: r.get(1)?,
                    },
                    r.get(2)?,
                ))
            },
        )?;
        commit(tx)?;
        Ok(result)
    }

    pub fn observe(&mut self, attempt: &Attempt, event: Observation<'_>, ms: i64) -> Result<()> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (task,state,cancel,thread,deadline):(String,String,bool,bool,Option<i64>)=tx.query_row("SELECT task_id,status,cancel_requested,
          json_extract(frozen_params_json,'$.thread') IS NOT NULL,hold_expires_at_ms FROM active_runs WHERE run_id=? AND attempt_token=? AND host_generation=?
          AND (SELECT count(*) FROM active_runs a WHERE a.task_id=active_runs.task_id)=1",
          params![attempt.run,attempt.token,self.generation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        ensure!(state != "pending" && state != "held");
        let close: Option<i64> = tx.query_row(
            "SELECT window_closes_at_s*1000 FROM active_runs WHERE run_id=?",
            [&attempt.run],
            |r| r.get(0),
        )?;
        let mut hold = deadline;
        let (status, usage) = match event {
            Observation::WindowClosed => {
                ensure!(close.is_some());
                ("missed", None)
            }
            Observation::ThreadBusy => {
                ensure!(thread && state == "dispatching" && !cancel);
                let expires =
                    *hold.get_or_insert(ms.saturating_add(900_000).min(close.unwrap_or(i64::MAX)));
                (if expires <= ms { "missed" } else { "held" }, None)
            }
            Observation::Running => {
                ensure!(!cancel);
                ("running", None)
            }
            Observation::NotAcceptedAfterExit => {
                ensure!(matches!(
                    state.as_str(),
                    "dispatching" | "cancelling" | "unknown_live"
                ));
                if cancel {
                    ("cancelled", None)
                } else if close.is_some_and(|c| ms >= c) {
                    ("missed", None)
                } else {
                    tx.execute(
                        "UPDATE scheduled_task_runs SET dispatch_request_id=NULL WHERE run_id=?",
                        [&attempt.run],
                    )?;
                    ("pending", None)
                }
            }
            Observation::UnknownLive => ("unknown_live", None),
            Observation::LeasesExitedWithoutResult => {
                ensure!(state == "unknown_live");
                ("unknown_historical", None)
            }
            Observation::Completed(u) => ("completed", Some(u)),
            Observation::Failed(u) => ("failed", Some(u)),
            Observation::CancelledAfterDrain(u) => {
                ensure!(cancel);
                ("cancelled", Some(u))
            }
        };
        if status.starts_with("unknown_") {
            tx.execute(
                "UPDATE scheduled_tasks SET health_state='unknown_quarantined',health_reason=? WHERE task_id=?",
                params![attempt.run,task],
            )?;
        }
        if !status.starts_with("unknown_") {
            tx.execute(
                "UPDATE scheduled_tasks SET health_state='healthy',health_reason=NULL
                WHERE task_id=? AND health_state='unknown_quarantined' AND health_reason=?",
                params![task, attempt.run],
            )?;
        }
        if let Some(u) = usage {
            add_usage(&tx, &task, u, ms)?;
        }
        let terminal =
            usage.is_some() || matches!(status, "missed" | "unknown_historical" | "cancelled");
        tx.execute("UPDATE scheduled_task_runs SET status=?,hold_expires_at_ms=?,started_at_ms=coalesce(started_at_ms,?),completed_at_ms=?,usage_json=? WHERE run_id=?",
          params![status,hold,(status=="running").then_some(ms),terminal.then_some(ms),usage.map(serde_json::to_string).transpose()?,attempt.run])?;
        if status == "missed"
            && (matches!(event, Observation::WindowClosed) || close.is_some_and(|c| ms >= c))
        {
            tx.execute(
                "UPDATE scheduled_task_runs SET reason='windowClosed' WHERE run_id=?",
                [&attempt.run],
            )?;
        }
        if terminal {
            tracking::settle(&tx, &attempt.run, ms)?;
            finish_delete(&tx, &task, ms)?;
            prune(&tx, &task)?;
        }
        commit(tx)
    }
}

fn expire_window(tx: &Transaction<'_>, run: &str, ms: i64) -> Result<bool> {
    Ok(tx.execute("UPDATE scheduled_task_runs SET status='missed',reason='windowClosed',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held') AND window_closes_at_s<=?",params![ms,run,ms.div_euclid(1000)])?==1)
}
