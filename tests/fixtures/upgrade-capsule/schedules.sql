PRAGMA application_id = 1095912531;
PRAGMA user_version = 2;
PRAGMA journal_mode = wal;
BEGIN TRANSACTION;
CREATE TABLE cleanup_refs ( ref_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  worktree_path TEXT,
  eligible_after_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'cleaned', 'retained_unsafe')),
  last_checked_at_ms INTEGER,
  reason TEXT );
CREATE TABLE imported_suppression_sources ( source_id TEXT PRIMARY KEY,
  imported_at_ms INTEGER NOT NULL ) WITHOUT ROWID;
CREATE TABLE meta ( key TEXT PRIMARY KEY,
  value TEXT NOT NULL ) WITHOUT ROWID;
INSERT INTO "meta" VALUES('controls','{"importedSources":[],"projects":{}}');
INSERT INTO "meta" VALUES('global_seq','2');
INSERT INTO "meta" VALUES('schema_version','2');
INSERT INTO "meta" VALUES('workbench-cutover','e503697d-ff20-4756-af98-c3052b0d4c0c');
CREATE TABLE migration_id_map ( source_key TEXT NOT NULL REFERENCES migration_sources(source_key),
  kind TEXT NOT NULL CHECK (kind IN ('task', 'run')),
  legacy_id TEXT NOT NULL,
  new_id TEXT NOT NULL,
  content_digest TEXT NOT NULL, PRIMARY KEY (source_key, kind, legacy_id) ) WITHOUT ROWID;
CREATE TABLE migration_quarantined_tasks ( source_key TEXT NOT NULL REFERENCES migration_sources(source_key),
  legacy_task_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  raw_digest TEXT,
  recorded_at_ms INTEGER NOT NULL, PRIMARY KEY (source_key, legacy_task_id) ) WITHOUT ROWID;
CREATE TABLE migration_sources ( source_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  canonical_data_dir TEXT NOT NULL,
  registration_generation TEXT NOT NULL,
  cutover_completed INTEGER NOT NULL DEFAULT 0 CHECK (cutover_completed IN (0, 1)),
  source_root_digest TEXT,
  status TEXT NOT NULL CHECK (status IN ('completed', 'skipped_empty', 'unknown')),
  imported_tasks INTEGER NOT NULL DEFAULT 0,
  imported_runs INTEGER NOT NULL DEFAULT 0,
  quarantined_tasks INTEGER NOT NULL DEFAULT 0,
  diagnostics_json TEXT NOT NULL,
  migrated_at_ms INTEGER NOT NULL ) WITHOUT ROWID;
CREATE TABLE project_schedule_controls ( project_id TEXT PRIMARY KEY,
  suppressed INTEGER CHECK (suppressed IN (0, 1)),
  import_blocked INTEGER NOT NULL DEFAULT 0 CHECK (import_blocked IN (0, 1)),
  pending_request_id TEXT,
  updated_at_ms INTEGER NOT NULL ) WITHOUT ROWID;
INSERT INTO "project_schedule_controls" VALUES('project',NULL,0,NULL,1799999999000);
CREATE TABLE schedule_watermarks ( task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id),
  plan_revision INTEGER NOT NULL,
  last_decision_seq INTEGER NOT NULL DEFAULT 0,
  last_decided_through_s INTEGER,
  last_outcome TEXT NOT NULL CHECK (last_outcome IN ('admitted', 'skipped_overlap', 'missed', 'held')),
  updated_at_ms INTEGER NOT NULL ) WITHOUT ROWID;
CREATE TABLE schedule_write_receipts ( principal TEXT NOT NULL,
  method TEXT NOT NULL,
  request_id TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  task_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('completed', 'rejected', 'unknown')),
  result_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL, PRIMARY KEY (principal, method, request_id) ) WITHOUT ROWID;
INSERT INTO "schedule_write_receipts" VALUES('desktop-owner','create','ee5f7bc9-30a5-4e1e-b625-91026e513f44','6b6ddb126514a91c235298bdbf53e8c5c1228892046257aad6331fae1b072fa3','4cbc9862-adf8-45c7-9b61-e735903b562d','completed','{"revision":1}',1799999999000);
CREATE TABLE scheduled_task_runs ( run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual')),
  scheduled_for_s INTEGER NOT NULL,
  due_first_s INTEGER,
  due_through_s INTEGER,
  due_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ( 'pending', 'held', 'dispatching', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'missed', 'skipped_overlap', 'unknown_live', 'unknown_historical' )),
  reason TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  cancel_request_id TEXT,
  hold_expires_at_ms INTEGER,
  frozen_task_revision INTEGER NOT NULL,
  frozen_dispatch_digest TEXT NOT NULL,
  frozen_params_json TEXT NOT NULL,
  host_generation TEXT NOT NULL,
  attempt_token TEXT NOT NULL,
  activation_request_id TEXT,
  dispatch_request_id TEXT,
  core_service_id TEXT,
  core_generation TEXT,
  session_ref_json TEXT,
  summary_text TEXT,
  usage_json TEXT,
  created_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  completed_at_ms INTEGER );
CREATE TABLE scheduled_tasks ( task_id TEXT PRIMARY KEY,
  owner_principal TEXT NOT NULL,
  source_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project', 'global_internal')),
  logical_project_id TEXT,
  execution_registration_id TEXT NOT NULL,
  source_thread_id TEXT,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  delivery_mode TEXT NOT NULL DEFAULT 'new_thread' CHECK (delivery_mode IN ('new_thread', 'thread')),
  bound_thread_id TEXT,
  schedule_json TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  recovery_mode TEXT NOT NULL DEFAULT 'grace_window' CHECK (recovery_mode IN ('legacy_offline_skip', 'grace_window')),
  missed_run_grace_s INTEGER NOT NULL DEFAULT 300 CHECK (missed_run_grace_s BETWEEN 0 AND 86400),
  health_state TEXT NOT NULL DEFAULT 'healthy' CHECK (health_state IN ('healthy', 'orphan', 'degraded', 'unknown_quarantined')),
  health_reason TEXT,
  health_checked_at_ms INTEGER,
  execution_policy TEXT NOT NULL DEFAULT 'read_only' CHECK (execution_policy IN ('read_only', 'workspace_write')),
  budget_scope TEXT NOT NULL DEFAULT 'per_run' CHECK (budget_scope IN ('per_run', 'cumulative_legacy')),
  max_turns INTEGER NOT NULL DEFAULT 20 CHECK (max_turns > 0),
  max_active_seconds INTEGER NOT NULL DEFAULT 600 CHECK (max_active_seconds > 0),
  token_budget INTEGER NOT NULL DEFAULT 200000 CHECK (token_budget > 0),
  model_json TEXT,
  next_run_at_s INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  delete_requested_at_ms INTEGER,
  deleted_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL );
INSERT INTO "scheduled_tasks" VALUES('4cbc9862-adf8-45c7-9b61-e735903b562d','desktop-owner','local','project','project','322f9033ed81e05277c97fd2b0d1e35e6fc0a4cc1e48a43b744ac2ffdcad25e8',NULL,'Check report','Summarize checks','thread','5999d037-0946-48c2-bff4-e91ef56b3391','{"version":1,"rule":{"kind":"interval","anchorAt":1800000000,"intervalSeconds":3600},"misfire":{"kind":"coalesce"},"overlap":"skip"}',0,'grace_window',300,'healthy',NULL,NULL,'read_only','per_run',20,600,200000,NULL,1800000000,1,NULL,NULL,1799999999000,1799999999000);
CREATE TABLE task_usage_totals ( task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  reserved_tokens INTEGER NOT NULL DEFAULT 0,
  unknown_requests INTEGER NOT NULL DEFAULT 0,
  time_used_seconds REAL NOT NULL DEFAULT 0,
  turns_started INTEGER NOT NULL DEFAULT 0,
  accounting_complete INTEGER NOT NULL DEFAULT 1 CHECK (accounting_complete IN (0, 1)),
  updated_at_ms INTEGER NOT NULL ) WITHOUT ROWID;
INSERT INTO "task_usage_totals" VALUES('4cbc9862-adf8-45c7-9b61-e735903b562d',0,0,0,0,0,0,0.0,0,1,1799999999000);
CREATE UNIQUE INDEX idx_runs_single_active_per_task ON scheduled_task_runs(task_id) WHERE status IN ('pending', 'held', 'dispatching', 'running', 'cancelling', 'unknown_live');
CREATE UNIQUE INDEX idx_runs_task_scheduled_slot ON scheduled_task_runs(task_id, scheduled_for_s) WHERE trigger_kind = 'scheduled';
CREATE INDEX idx_tasks_due ON scheduled_tasks(next_run_at_s) WHERE paused = 0 AND delete_requested_at_ms IS NULL AND deleted_at_ms IS NULL AND health_state != 'unknown_quarantined' AND next_run_at_s IS NOT NULL;
CREATE INDEX idx_runs_task_cursor ON scheduled_task_runs(task_id, scheduled_for_s DESC, run_id DESC);
CREATE INDEX idx_runs_global_cursor ON scheduled_task_runs(scheduled_for_s DESC, run_id DESC);
CREATE TRIGGER immutable_task_identity BEFORE UPDATE OF owner_principal, source_id, scope_kind, logical_project_id, execution_registration_id, source_thread_id ON scheduled_tasks BEGIN SELECT RAISE(ABORT,'immutable task identity'); END;
CREATE TRIGGER irreversible_cancel BEFORE UPDATE OF cancel_requested ON scheduled_task_runs WHEN OLD.cancel_requested = 1 AND NEW.cancel_requested = 0 BEGIN SELECT RAISE(ABORT,'irreversible cancellation'); END;
CREATE VIEW active_runs AS SELECT * FROM scheduled_task_runs WHERE status IN ('pending','held','dispatching','running','cancelling','unknown_live');
CREATE VIEW task_budgets AS SELECT task_id, CASE WHEN budget_scope='per_run' THEN token_budget WHEN tokens_used>=token_budget THEN 0 ELSE max(0,token_budget-tokens_used-reserved_tokens) END AS remaining_budget FROM scheduled_tasks JOIN task_usage_totals USING(task_id);
CREATE VIEW eligible_tasks AS SELECT t.*,b.remaining_budget FROM scheduled_tasks t JOIN task_budgets b ON b.task_id=t.task_id AND b.remaining_budget>0 LEFT JOIN project_schedule_controls c ON c.project_id=t.logical_project_id WHERE c.suppressed IS NOT 1 AND coalesce(c.import_blocked,0)=0 AND c.pending_request_id IS NULL AND t.delete_requested_at_ms IS NULL AND t.deleted_at_ms IS NULL AND t.health_state NOT IN ('orphan','unknown_quarantined');
CREATE TRIGGER immutable_run_intent BEFORE UPDATE OF task_id, trigger_kind, scheduled_for_s, frozen_task_revision, frozen_dispatch_digest, frozen_params_json ON scheduled_task_runs BEGIN SELECT RAISE(ABORT,'immutable dispatch intent'); END;
COMMIT;
