use super::*;

impl ScheduleStore {
    // A re-read of the same dispatch receipt may add the candidate after the
    // session reference was already saved. Neither field can be replaced.
    pub(crate) fn attach_session(&mut self, attempt: &Attempt, value: &Value) -> Result<()> {
        let tx = self.db.transaction()?;
        let attached=tx.execute("UPDATE scheduled_task_runs SET session_ref_json=? WHERE run_id=? AND attempt_token=? AND host_generation=? AND session_ref_json IS NULL",params![json!({"threadId":value["threadId"],"goalId":value["goalId"]}).to_string(),attempt.run,attempt.token,self.generation])?;
        let staged = if let Some(report) = value.get("report") {
            let kind = report["outcome"]
                .as_str()
                .context("missing report outcome")?;
            let summary = report["summary"]
                .as_str()
                .context("missing report summary")?;
            let next = report
                .get("next_state")
                .context("missing cursor")?
                .to_string();
            tx.execute("UPDATE scheduled_task_runs SET candidate_outcome_kind=?,candidate_summary=?,candidate_next_state_json=?
                WHERE run_id=? AND attempt_token=? AND host_generation=? AND candidate_outcome_kind IS NULL
                AND completed_at_ms IS NULL AND cancel_requested=0 AND json_extract(session_ref_json,'$.threadId')=?",
                params![kind,summary,next,attempt.run,attempt.token,self.generation,value["threadId"].as_str()])?
        } else {
            0
        };
        if attached + staged > 0 {
            commit(tx)?
        }
        Ok(())
    }

    pub(crate) fn admit_postbacks(
        &mut self,
        registration: &str,
        thread: &str,
        turn: &str,
        ms: i64,
    ) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut rows = Vec::new();
        {
            let mut query=tx.prepare("SELECT postback_id,task_id,run_id,task_title_snapshot,outcome_kind,summary_text,progress_seq,created_at_ms
                FROM schedule_postbacks WHERE registration_id=? AND target_thread_id=? AND (injected_turn_id IS NULL OR injected_turn_id=?)
                ORDER BY created_at_ms,rowid LIMIT 16")?;
            let mut cursor = query.query(params![registration, thread, turn])?;
            while let Some(r) = cursor.next()? {
                let id: String = r.get(0)?;
                rows.push(json!({"postbackId":id,"taskId":r.get::<_,String>(1)?,"runId":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,"outcome":r.get::<_,String>(4)?,"summary":r.get::<_,String>(5)?,"progressSeq":r.get::<_,i64>(6)?,"createdAtMs":r.get::<_,i64>(7)?}));
            }
        }
        for row in &rows {
            tx.execute("UPDATE schedule_postbacks SET injected_turn_id=?,injected_at_ms=? WHERE postback_id=? AND injected_turn_id IS NULL",params![turn,ms,row["postbackId"].as_str()])?;
        }
        tx.commit()?;
        Ok(json!({"postbacks":rows}))
    }
}
use anyhow::Context;

pub(super) fn settle(tx: &Transaction<'_>, run: &str, ms: i64) -> Result<()> {
    tx.execute("INSERT OR IGNORE INTO cleanup_refs(ref_id,task_id,run_id,registration_id,thread_id,eligible_after_ms,status)
        SELECT run_id,task_id,run_id,execution_registration_id,json_extract(session_ref_json,'$.threadId'),?,'pending'
        FROM scheduled_task_runs JOIN scheduled_tasks USING(task_id) WHERE run_id=? AND status IN ('completed','failed','cancelled')
        AND json_extract(frozen_params_json,'$.thread') IS NULL AND json_extract(session_ref_json,'$.threadId') IS NOT NULL",params![ms+30*86400000,run])?;
    let Some((task,kind,summary,next))=tx.query_row("UPDATE scheduled_task_runs AS r SET settled_outcome_kind=candidate_outcome_kind
        WHERE run_id=? AND status='completed' AND cancel_requested=0 AND settled_outcome_kind IS NULL AND candidate_outcome_kind IS NOT NULL
        AND EXISTS(SELECT 1 FROM scheduled_tasks t WHERE t.task_id=r.task_id AND t.tracking_generation=r.frozen_tracking_generation
          AND t.deleted_at_ms IS NULL AND t.delete_requested_at_ms IS NULL)
        RETURNING task_id,settled_outcome_kind,candidate_summary,candidate_next_state_json",[run],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).optional()? else{return Ok(())};
    let _: Value = serde_json::from_str(&next)?;
    tx.execute(
        "UPDATE scheduled_tasks SET tracking_state_json=? WHERE task_id=?",
        params![next, task],
    )?;
    if kind == "no_change" {
        tx.execute(
            "UPDATE cleanup_refs SET eligible_after_ms=? WHERE run_id=?",
            params![ms, run],
        )?;
        return Ok(());
    }
    tx.execute("UPDATE scheduled_tasks SET progress_seq=progress_seq+1,last_progress_at_ms=?,updated_at_ms=? WHERE task_id=?",params![ms,ms,task])?;
    tx.execute("INSERT INTO schedule_postbacks(postback_id,logical_project_id,registration_id,target_thread_id,task_id,run_id,progress_seq,task_title_snapshot,outcome_kind,summary_text,run_thread_id,created_at_ms)
        SELECT ?,logical_project_id,execution_registration_id,postback_thread_id,task_id,run_id,progress_seq,title,?,?,json_extract(session_ref_json,'$.threadId'),?
        FROM scheduled_tasks JOIN scheduled_task_runs USING(task_id) WHERE run_id=? AND postback_thread_id IS NOT NULL",params![Uuid::new_v4().to_string(),kind,summary,ms,run])?;
    if kind == "completed" {
        tx.execute("UPDATE scheduled_tasks SET completion_state='completed',completion_summary=?,paused=1,next_run_at_s=NULL,revision=revision+1 WHERE task_id=?",params![summary,task])?;
    }
    Ok(())
}
