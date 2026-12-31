use super::*;
use anyhow::ensure;
use std::fs;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReclaimOutcome {
    Cleaned,
    RetryLater,
    RetainedUnsafe,
}

impl Engine {
    /// Called only by the owning Host for an eligible, terminal cleanup ref.
    /// A bound user conversation never has a dedicated dispatch thread_id.
    pub async fn reclaim_schedule_session(
        &self,
        registration: &str,
        run: &str,
        root: &str,
    ) -> ReclaimOutcome {
        let _dispatch = self.task_modes.dispatch_gate.lock().await;
        let _gate = self.desktop.lifecycle.gate.lock().await;
        let mut threads = self.threads.write().await;
        let goal = DispatchKey::run_goal_id(run);
        if !self.accepting_work() || self.pending_thread_creations.load(Ordering::Acquire) != 0 {
            return ReclaimOutcome::RetryLater;
        }
        let record = match self.dispatch_record(&goal) {
            Ok(Some(record)) => record,
            Ok(None) => return ReclaimOutcome::RetainedUnsafe,
            Err(_) => return ReclaimOutcome::RetryLater,
        };
        if record.thread_id.as_deref() != Some(root)
            || record.key.registration != registration
            || record.key.run_id != run
        {
            return ReclaimOutcome::RetainedUnsafe;
        }
        match self.remove_check_closure(&mut threads, root, &goal) {
            Ok(outcome) => outcome,
            Err(error) if error.is::<std::io::Error>() => ReclaimOutcome::RetryLater,
            Err(_) => ReclaimOutcome::RetainedUnsafe,
        }
    }

    fn remove_check_closure(
        &self,
        threads: &mut crate::catalog::ThreadCatalog,
        root: &str,
        goal: &str,
    ) -> anyhow::Result<ReclaimOutcome> {
        let dir = self.store.root();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                ensure!(
                    entry.file_type()?.is_file()
                        && path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .is_some_and(|id| threads.contains_key(id))
                );
            }
        }
        let mut closure = Vec::new();
        for (id, cell) in threads.iter().filter(|(_, cell)| cell.session_id == root) {
            // The two catalog indices must be the only holders. A writer
            // which already looked up this cell could otherwise resurrect it.
            if Arc::strong_count(cell) != 2 || !*cell.settled.borrow() {
                return Ok(ReclaimOutcome::RetryLater);
            }
            let Ok(state) = cell.state.try_lock() else {
                return Ok(ReclaimOutcome::RetryLater);
            };
            if state.active.is_some() || state.compacting {
                return Ok(ReclaimOutcome::RetryLater);
            }
            ensure!(!state.poisoned && state.quarantined_admission.is_none());
            let saved =
                self.store
                    .read_thread_snapshot_sync(id, self.fork_snapshot_limit(), false)?;
            ensure!(
                saved.id == *id
                    && saved.session_id == root
                    && saved.parent_thread_id == state.thread.parent_thread_id
            );
            if !matches!(saved.status, ThreadStatus::Idle)
                || saved
                    .turns
                    .iter()
                    .any(|turn| turn.status == TurnStatus::InProgress)
                || saved.goals.goal.as_ref().is_some_and(|goal| {
                    goal.status == GoalStatus::Active
                        || goal.active_turn_id.is_some()
                        || goal.settling
                })
            {
                return Ok(ReclaimOutcome::RetryLater);
            }
            if id == root {
                ensure!(
                    cell.depth == 0
                        && saved.parent_thread_id.is_none()
                        && saved
                            .turns
                            .iter()
                            .all(|t| t.goal.as_ref().is_some_and(|g| g.goal_id == goal))
                );
            } else {
                ensure!(
                    saved.ephemeral
                        && state.thread.ephemeral
                        && saved
                            .parent_thread_id
                            .as_ref()
                            .and_then(|p| threads.get(p))
                            .is_some_and(|p| p.session_id == root && p.depth + 1 == cell.depth)
                );
            }
            closure.push((cell.depth, id.clone()));
        }
        // A prior attempt may have removed the whole closure before the Host
        // acknowledged cleanup. A partial prefix is safe to retry bottom-up.
        ensure!(closure.is_empty() || threads.get(root).is_some_and(|r| r.session_id == root));
        closure.sort_unstable();
        for (_, id) in closure.into_iter().rev() {
            fs::remove_file(dir.join(format!("{id}.json")))?;
            threads.remove(&id);
        }
        Ok(ReclaimOutcome::Cleaned)
    }
}
