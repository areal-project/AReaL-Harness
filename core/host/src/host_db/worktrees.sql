-- 1) 作用域隔离的请求与回执账本（承接旧多来源 JSON 与 DomainRouter 准入键）
CREATE TABLE IF NOT EXISTS worktree_requests (
  source_scope_key     TEXT NOT NULL,             -- 旧来源目录规范键 或 Domain "domain:<principal>:<canonical_scope>"
  logical_project_id   TEXT NOT NULL,
  external_request_id  TEXT NOT NULL,             -- V1 requestId 或 Domain 顶层 UUID commandId
  worktree_id          TEXT UNIQUE,               -- 若成功分配实体树则指向 worktrees.worktree_id
  params_digest        TEXT NOT NULL,
  uses_source          INTEGER NOT NULL DEFAULT 0 CHECK (uses_source IN (0, 1)),
  status               TEXT NOT NULL CHECK (status IN ('pending', 'created', 'failed', 'cancelled', 'unknown')),
  revision             INTEGER NOT NULL DEFAULT 1,
  engine_receipt_json  TEXT,
  result_json          TEXT NOT NULL,
  created_at_ms        INTEGER NOT NULL,
  updated_at_ms        INTEGER NOT NULL,
  PRIMARY KEY (source_scope_key, logical_project_id, external_request_id)
);

CREATE INDEX IF NOT EXISTS idx_worktree_requests_project
  ON worktree_requests(logical_project_id, updated_at_ms DESC);

-- 2) 物理工作树实体表（独立内部 worktree_id）
CREATE TABLE IF NOT EXISTS worktrees (
  worktree_id          TEXT PRIMARY KEY,
  source_scope_key     TEXT NOT NULL,
  logical_project_id   TEXT NOT NULL,
  external_request_id  TEXT NOT NULL,
  execution_project_id TEXT UNIQUE,
  source_root          TEXT NOT NULL,
  worktree_path        TEXT NOT NULL UNIQUE,
  base_ref             TEXT,
  base_commit          TEXT NOT NULL,
  branch_name          TEXT NOT NULL,             -- 默认平铺 "wt-<12hex>"，消除 D/F 冲突与标题泄密
  branch_created_oid   TEXT NOT NULL,
  branch_managed       INTEGER NOT NULL DEFAULT 1 CHECK (branch_managed IN (0, 1)), -- 旧迁移记录固定 0
  slot_index           INTEGER CHECK (slot_index IS NULL OR (slot_index BETWEEN 1 AND 64)),
  environment_id       TEXT,
  setup_state          TEXT NOT NULL DEFAULT 'none'
                       CHECK (setup_state IN ('none', 'running', 'succeeded', 'failed', 'cancelled')),
  setup_request_id     TEXT,
  setup_process_id     TEXT,
  setup_exit_code      INTEGER,
  setup_output_tail    TEXT CHECK (setup_output_tail IS NULL OR octet_length(setup_output_tail) <= 16384),
  held_first_send_json TEXT,
  copied_files_json    TEXT NOT NULL DEFAULT '[]', -- 数组元素: { "path": "...", "sha256": "...", "size": N }
  skipped_files_json   TEXT NOT NULL DEFAULT '[]',
  landed_state         TEXT NOT NULL DEFAULT 'unlanded'
                       CHECK (landed_state IN ('unlanded', 'merged_local', 'pushed_branch', 'discarded')),
  landed_source_head   TEXT,
  landed_target_ref    TEXT,
  landed_commit        TEXT,
  delete_receipt_json  TEXT,
  lifecycle_state      TEXT NOT NULL DEFAULT 'provisioning'
                       CHECK (lifecycle_state IN ('provisioning', 'active', 'deleting', 'removed', 'failed')),
  created_at_ms        INTEGER NOT NULL,
  updated_at_ms        INTEGER NOT NULL,
  FOREIGN KEY (source_scope_key, logical_project_id, external_request_id)
    REFERENCES worktree_requests(source_scope_key, logical_project_id, external_request_id)
);

CREATE INDEX IF NOT EXISTS idx_worktrees_project_state
  ON worktrees(logical_project_id, lifecycle_state, updated_at_ms DESC);

-- 3) 显式放弃前的本地无损补丁快照（仅 NativeDesktopLoopback 可读原字节）
CREATE TABLE IF NOT EXISTS worktree_snapshots (
  snapshot_id        TEXT PRIMARY KEY,
  worktree_id        TEXT NOT NULL,
  logical_project_id TEXT NOT NULL,
  thread_id          TEXT,
  base_commit        TEXT NOT NULL,
  head_commit        TEXT NOT NULL,
  branch_name        TEXT NOT NULL,
  lossless           INTEGER NOT NULL CHECK (lossless = 1),
  patch_bytes        BLOB NOT NULL CHECK (octet_length(patch_bytes) <= 2097152),
  created_at_ms      INTEGER NOT NULL
);

-- Derive the registration flag without changing any imported table layouts.
CREATE VIEW IF NOT EXISTS worktree_registrations AS
SELECT execution_project_id, worktree_path, lifecycle_state,
       lifecycle_state = 'removed' AS worktree_removed
FROM worktrees WHERE execution_project_id IS NOT NULL;
