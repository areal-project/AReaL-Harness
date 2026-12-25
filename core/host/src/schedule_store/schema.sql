-- 1) 全局元数据（仅在状态提交时递增 global_seq；绝不每 tick 写盘）
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
-- 键: schema_version, global_seq (用于 idle.rs stop-gate 重检，不直接作客户端连续性校验), scheduling_json_imported_at_ms

-- 2) 项目级停调与延迟导入控制（先接管 host/scheduling.json，独立于每任务 paused，三态语义）
CREATE TABLE project_schedule_controls (
  project_id         TEXT PRIMARY KEY,
  -- NULL = 尚无显式意图（准入放行，且可接受命中旧停止集合的晚到导入）；0 = 显式恢复；1 = 显式停调
  suppressed         INTEGER CHECK (suppressed IN (0, 1)),
  import_blocked     INTEGER NOT NULL DEFAULT 0 CHECK (import_blocked IN (0, 1)),
  pending_request_id TEXT,
  updated_at_ms      INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE imported_suppression_sources (
  source_id      TEXT PRIMARY KEY,
  imported_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- 3) 定时任务定义（不可变授权身份；兼容合法旧正数预算；无 precheck 列）
CREATE TABLE scheduled_tasks (
  task_id                   TEXT PRIMARY KEY,
  -- 不可变授权身份（禁止 update 改写）
  owner_principal           TEXT NOT NULL,
  source_id                 TEXT NOT NULL,
  scope_kind                TEXT NOT NULL CHECK (scope_kind IN ('project', 'global_internal')),
  logical_project_id        TEXT,
  execution_registration_id TEXT NOT NULL,
  source_thread_id          TEXT,
  -- 业务定义
  title                     TEXT NOT NULL,
  objective                 TEXT NOT NULL,
  delivery_mode             TEXT NOT NULL DEFAULT 'new_thread'
                            CHECK (delivery_mode IN ('new_thread', 'thread')),
  bound_thread_id           TEXT,
  schedule_json             TEXT NOT NULL,       -- ScheduleV2 JSON（内含 IANA timeZone、Misfire、Overlap）
  paused                    INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  -- 恢复语义区分
  recovery_mode             TEXT NOT NULL DEFAULT 'grace_window'
                            CHECK (recovery_mode IN ('legacy_offline_skip', 'grace_window')),
  missed_run_grace_s        INTEGER NOT NULL DEFAULT 300 CHECK (missed_run_grace_s BETWEEN 0 AND 86400),
  -- 结构化健康投影
  health_state              TEXT NOT NULL DEFAULT 'healthy'
                            CHECK (health_state IN ('healthy', 'orphan', 'degraded', 'unknown_quarantined')),
  health_reason             TEXT,
  health_checked_at_ms      INTEGER,
  -- 无人值守策略与正数预算（放宽 >0 兼容合法旧预算如 500）
  execution_policy          TEXT NOT NULL DEFAULT 'read_only'
                            CHECK (execution_policy IN ('read_only', 'workspace_write')),
  budget_scope              TEXT NOT NULL DEFAULT 'per_run'
                            CHECK (budget_scope IN ('per_run', 'cumulative_legacy')),
  max_turns                 INTEGER NOT NULL DEFAULT 20 CHECK (max_turns > 0),
  max_active_seconds        INTEGER NOT NULL DEFAULT 600 CHECK (max_active_seconds > 0),
  token_budget              INTEGER NOT NULL DEFAULT 200000 CHECK (token_budget > 0),
  model_json                TEXT,
  -- 调度游标与安全软删（UTC Unix 秒对齐 schedule.rs）
  next_run_at_s             INTEGER,
  revision                  INTEGER NOT NULL DEFAULT 1,
  delete_requested_at_ms    INTEGER,
  deleted_at_ms             INTEGER,
  created_at_ms             INTEGER NOT NULL,
  updated_at_ms             INTEGER NOT NULL
);

-- 4) 独立累计用量表（永不随 200 行展示裁剪返还额度；迁移按 Snapshot::usage 含热 task.runs 计算）
CREATE TABLE task_usage_totals (
  task_id             TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id),
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  tokens_used         INTEGER NOT NULL DEFAULT 0,
  reserved_tokens     INTEGER NOT NULL DEFAULT 0,
  unknown_requests    INTEGER NOT NULL DEFAULT 0,
  time_used_seconds   REAL    NOT NULL DEFAULT 0,
  turns_started       INTEGER NOT NULL DEFAULT 0,
  accounting_complete INTEGER NOT NULL DEFAULT 1 CHECK (accounting_complete IN (0, 1)),
  updated_at_ms       INTEGER NOT NULL
) WITHOUT ROWID;

-- 5) 独立定时已决水位表（仅定时决策推进，永不裁剪，免疫时钟回拨与改期重触）
CREATE TABLE schedule_watermarks (
  task_id                TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id),
  plan_revision          INTEGER NOT NULL,
  last_decision_seq      INTEGER NOT NULL DEFAULT 0,
  last_decided_through_s INTEGER,
  last_outcome           TEXT NOT NULL CHECK (last_outcome IN ('admitted', 'skipped_overlap', 'missed', 'held')),
  updated_at_ms          INTEGER NOT NULL
) WITHOUT ROWID;

-- 6) 统一写请求幂等回执表（所有写操作唯一幂等入口，永不随 Run 裁剪删除）
CREATE TABLE schedule_write_receipts (
  principal      TEXT NOT NULL,
  method         TEXT NOT NULL,
  request_id     TEXT NOT NULL,
  params_digest  TEXT NOT NULL,
  task_id        TEXT,
  status         TEXT NOT NULL CHECK (status IN ('completed', 'rejected', 'unknown')),
  result_json    TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  PRIMARY KEY (principal, method, request_id)
) WITHOUT ROWID;

-- 7) 运行记录与不可变派发意图（无 ON DELETE CASCADE；无全局 idempotency_key 索引；两态 unknown）
CREATE TABLE scheduled_task_runs (
  run_id                 TEXT PRIMARY KEY,
  task_id                TEXT NOT NULL REFERENCES scheduled_tasks(task_id),
  trigger_kind           TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual')),
  scheduled_for_s        INTEGER NOT NULL,
  due_first_s            INTEGER,
  due_through_s          INTEGER,
  due_count              INTEGER NOT NULL DEFAULT 1,
  status                 TEXT NOT NULL CHECK (status IN (
                           'pending', 'held', 'dispatching', 'running', 'cancelling',
                           'completed', 'failed', 'cancelled', 'missed', 'skipped_overlap',
                           'unknown_live', 'unknown_historical'
                         )),
  reason                 TEXT,
  -- 单调不可逆取消意图（一旦置 1 永不清零，跨 unknown_live 保留）
  cancel_requested       INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  cancel_request_id      TEXT,
  hold_expires_at_ms     INTEGER,
  -- 受理时冻结的执行快照
  frozen_task_revision   INTEGER NOT NULL,
  frozen_dispatch_digest TEXT NOT NULL,
  frozen_params_json     TEXT NOT NULL,
  -- 独立代际与请求追踪
  host_generation        TEXT NOT NULL,
  attempt_token          TEXT NOT NULL,
  activation_request_id  TEXT,
  dispatch_request_id    TEXT,
  core_service_id        TEXT,
  core_generation        TEXT,
  -- 仅存会话引用指针
  session_ref_json       TEXT,
  summary_text           TEXT,
  usage_json             TEXT,
  created_at_ms          INTEGER NOT NULL,
  started_at_ms          INTEGER,
  completed_at_ms        INTEGER
);

-- 单任务活跃所有权唯一索引（unknown_historical 进程已证实退出，不占活跃执行位）
CREATE UNIQUE INDEX idx_runs_single_active_per_task
  ON scheduled_task_runs(task_id)
  WHERE status IN ('pending', 'held', 'dispatching', 'running', 'cancelling', 'unknown_live');

CREATE UNIQUE INDEX idx_runs_task_scheduled_slot
  ON scheduled_task_runs(task_id, scheduled_for_s)
  WHERE trigger_kind = 'scheduled';

CREATE INDEX idx_tasks_due
  ON scheduled_tasks(next_run_at_s)
  WHERE paused = 0 AND delete_requested_at_ms IS NULL AND deleted_at_ms IS NULL
    AND health_state != 'unknown_quarantined' AND next_run_at_s IS NOT NULL;

CREATE INDEX idx_runs_task_cursor   ON scheduled_task_runs(task_id, scheduled_for_s DESC, run_id DESC);
CREATE INDEX idx_runs_global_cursor ON scheduled_task_runs(scheduled_for_s DESC, run_id DESC);

-- 8) 独立产物清理引用表（解耦于 Run 200 行展示裁剪）
CREATE TABLE cleanup_refs (
  ref_id             TEXT PRIMARY KEY,
  task_id            TEXT NOT NULL,
  run_id             TEXT NOT NULL,
  registration_id    TEXT NOT NULL,
  thread_id          TEXT NOT NULL,
  worktree_path      TEXT,
  eligible_after_ms  INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'cleaned', 'retained_unsafe')),
  last_checked_at_ms INTEGER,
  reason             TEXT
);

-- 9) 分源迁移切换标记、ID 映射与单任务隔离表（持久 registration_generation 随注册落盘生成）
CREATE TABLE migration_sources (
  source_key              TEXT PRIMARY KEY,       -- sha256(source_id, registration_id, canonical_data_dir, registration_generation)
  source_id               TEXT NOT NULL,
  registration_id         TEXT NOT NULL,
  canonical_data_dir      TEXT NOT NULL,
  registration_generation TEXT NOT NULL,          -- 持久化在项目注册元数据中，仅在新建/替换注册时变更（非服务进程代际）
  -- 先查 cutover_completed=1 即跳过（不触发停机）；source_root_digest 仅用于未完成预演/重试
  cutover_completed       INTEGER NOT NULL DEFAULT 0 CHECK (cutover_completed IN (0, 1)),
  source_root_digest      TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('completed', 'skipped_empty', 'unknown')),
  imported_tasks          INTEGER NOT NULL DEFAULT 0,
  imported_runs           INTEGER NOT NULL DEFAULT 0,
  quarantined_tasks       INTEGER NOT NULL DEFAULT 0,
  diagnostics_json        TEXT NOT NULL,
  migrated_at_ms          INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE migration_id_map (
  source_key     TEXT NOT NULL REFERENCES migration_sources(source_key),
  kind           TEXT NOT NULL CHECK (kind IN ('task', 'run')),
  legacy_id      TEXT NOT NULL,
  new_id         TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  PRIMARY KEY (source_key, kind, legacy_id)
) WITHOUT ROWID;

CREATE TABLE migration_quarantined_tasks (
  source_key     TEXT NOT NULL REFERENCES migration_sources(source_key),
  legacy_task_id TEXT NOT NULL,
  reason         TEXT NOT NULL,
  raw_digest     TEXT,
  recorded_at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_key, legacy_task_id)
) WITHOUT ROWID;

INSERT INTO meta VALUES ('schema_version','1'), ('global_seq','0');

CREATE TRIGGER immutable_task_identity BEFORE UPDATE OF
  owner_principal, source_id, scope_kind, logical_project_id, execution_registration_id, source_thread_id
  ON scheduled_tasks BEGIN SELECT RAISE(ABORT,'immutable task identity'); END;

CREATE TRIGGER irreversible_cancel BEFORE UPDATE OF cancel_requested ON scheduled_task_runs
  WHEN OLD.cancel_requested = 1 AND NEW.cancel_requested = 0
  BEGIN SELECT RAISE(ABORT,'irreversible cancellation'); END;

CREATE VIEW active_runs AS SELECT * FROM scheduled_task_runs
  WHERE status IN ('pending','held','dispatching','running','cancelling','unknown_live');

-- 先比较已用量再扣预留，避免两个大整数相加被 SQLite 提升为浮点数。
CREATE VIEW task_budgets AS SELECT task_id,
  CASE WHEN budget_scope='per_run' THEN token_budget
       WHEN tokens_used>=token_budget THEN 0
       ELSE max(0,token_budget-tokens_used-reserved_tokens) END AS remaining_budget
  FROM scheduled_tasks JOIN task_usage_totals USING(task_id);

CREATE VIEW eligible_tasks AS SELECT t.*,b.remaining_budget FROM scheduled_tasks t
  JOIN task_budgets b ON b.task_id=t.task_id AND b.remaining_budget>0
  LEFT JOIN project_schedule_controls c ON c.project_id=t.logical_project_id
  WHERE c.suppressed IS NOT 1 AND coalesce(c.import_blocked,0)=0 AND c.pending_request_id IS NULL
    AND t.delete_requested_at_ms IS NULL AND t.deleted_at_ms IS NULL
    AND t.health_state NOT IN ('orphan','unknown_quarantined');

CREATE TRIGGER immutable_run_intent BEFORE UPDATE OF
  task_id, trigger_kind, scheduled_for_s, frozen_task_revision, frozen_dispatch_digest, frozen_params_json
  ON scheduled_task_runs BEGIN SELECT RAISE(ABORT,'immutable dispatch intent'); END;
