-- 1) scheduled_tasks 增量列
ALTER TABLE scheduled_tasks ADD COLUMN tracking_state_json TEXT
  CHECK (tracking_state_json IS NULL OR octet_length(tracking_state_json) <= 16384);
ALTER TABLE scheduled_tasks ADD COLUMN tracking_generation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE scheduled_tasks ADD COLUMN postback_thread_id TEXT;
ALTER TABLE scheduled_tasks ADD COLUMN completion_state TEXT NOT NULL DEFAULT 'active'
  CHECK (completion_state IN ('active', 'completed'));
ALTER TABLE scheduled_tasks ADD COLUMN completion_summary TEXT
  CHECK (completion_summary IS NULL OR octet_length(completion_summary) <= 4096);
ALTER TABLE scheduled_tasks ADD COLUMN progress_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_tasks ADD COLUMN read_progress_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_tasks ADD COLUMN last_progress_at_ms INTEGER;
ALTER TABLE scheduled_tasks ADD COLUMN workspace_preference TEXT NOT NULL DEFAULT 'local'
  CHECK (workspace_preference IN ('local', 'worktree'));
ALTER TABLE scheduled_tasks ADD COLUMN workspace_base_ref TEXT;

-- 2) scheduled_task_runs 增量列（含闭窗排他上界 window_closes_at_s）
ALTER TABLE scheduled_task_runs ADD COLUMN frozen_tracking_generation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE scheduled_task_runs ADD COLUMN window_closes_at_s INTEGER;
ALTER TABLE scheduled_task_runs ADD COLUMN candidate_outcome_kind TEXT
  CHECK (candidate_outcome_kind IS NULL OR candidate_outcome_kind IN ('no_change', 'progress', 'completed'));
ALTER TABLE scheduled_task_runs ADD COLUMN candidate_summary TEXT
  CHECK (candidate_summary IS NULL OR octet_length(candidate_summary) <= 4096);
ALTER TABLE scheduled_task_runs ADD COLUMN candidate_next_state_json TEXT
  CHECK (candidate_next_state_json IS NULL OR octet_length(candidate_next_state_json) <= 16384);
ALTER TABLE scheduled_task_runs ADD COLUMN settled_outcome_kind TEXT
  CHECK (settled_outcome_kind IS NULL OR settled_outcome_kind IN ('no_change', 'progress', 'completed'));
ALTER TABLE scheduled_task_runs ADD COLUMN allocated_worktree_id TEXT;

-- 3) 同事务持久回投消息表（独立于 200 行运行裁剪，零触碰 v17 {id}.json）
CREATE TABLE IF NOT EXISTS schedule_postbacks (
  postback_id          TEXT PRIMARY KEY,
  logical_project_id   TEXT NOT NULL,
  registration_id      TEXT NOT NULL,
  target_thread_id     TEXT NOT NULL,
  task_id              TEXT NOT NULL,
  run_id               TEXT NOT NULL,
  progress_seq         INTEGER NOT NULL,
  task_title_snapshot  TEXT NOT NULL,
  outcome_kind         TEXT NOT NULL CHECK (outcome_kind IN ('progress', 'completed')),
  summary_text         TEXT NOT NULL CHECK (octet_length(summary_text) <= 4096),
  run_thread_id        TEXT,
  injected_turn_id     TEXT,
  injected_at_ms       INTEGER,
  created_at_ms        INTEGER NOT NULL,
  UNIQUE (registration_id, target_thread_id, task_id, run_id)
);

CREATE TRIGGER IF NOT EXISTS active_run_tracking_guard BEFORE UPDATE OF
    objective,execution_policy,postback_thread_id,workspace_preference,workspace_base_ref ON scheduled_tasks
    WHEN (OLD.objective IS NOT NEW.objective OR OLD.execution_policy IS NOT NEW.execution_policy
      OR OLD.postback_thread_id IS NOT NEW.postback_thread_id OR OLD.workspace_preference IS NOT NEW.workspace_preference
      OR OLD.workspace_base_ref IS NOT NEW.workspace_base_ref)
    AND EXISTS (SELECT 1 FROM active_runs WHERE task_id=OLD.task_id)
    BEGIN SELECT RAISE(ABORT,'activeRunExists'); END;

CREATE INDEX IF NOT EXISTS idx_schedule_postbacks_thread
  ON schedule_postbacks(registration_id, target_thread_id, created_at_ms ASC);
