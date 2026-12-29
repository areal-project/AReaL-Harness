PRAGMA foreign_keys = ON;

-- 1. 任务级 Swarm 主表（1:1 活跃绑定 + 代际唯一 + 原子关闭闸门）
CREATE TABLE swarms (
  swarm_id            TEXT PRIMARY KEY,
  swarm_generation    INTEGER NOT NULL DEFAULT 1 CHECK (swarm_generation >= 1),
  logical_project_id  TEXT NOT NULL,
  store_binding       TEXT NOT NULL,
  parent_thread_id    TEXT NOT NULL,
  title               TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('open','closing','closed')),
  close_reason        TEXT,
  brief_md            TEXT NOT NULL DEFAULT '' CHECK (length(CAST(brief_md AS BLOB)) <= 8192),
  plan_json           TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(plan_json AS BLOB)) <= 32768),
  meta_revision       INTEGER NOT NULL DEFAULT 1,
  event_seq           INTEGER NOT NULL DEFAULT 0,
  board_seq           INTEGER NOT NULL DEFAULT 0,
  host_generation     TEXT NOT NULL,
  created_at_ms       INTEGER NOT NULL,
  updated_at_ms       INTEGER NOT NULL,
  closed_at_ms        INTEGER,
  UNIQUE (logical_project_id, store_binding, parent_thread_id, swarm_generation)
);
CREATE UNIQUE INDEX idx_swarms_one_active_per_parent
  ON swarms(logical_project_id, store_binding, parent_thread_id)
  WHERE status != 'closed';

-- 2. 成员表（五态机 + 只读位 + 单调读水位 + 诚实模型 + Worktree GC 保护）
CREATE TABLE swarm_members (
  swarm_id              TEXT NOT NULL REFERENCES swarms(swarm_id),
  member_id             TEXT NOT NULL,
  role                  TEXT NOT NULL,
  brief_md              TEXT NOT NULL DEFAULT '' CHECK (length(CAST(brief_md AS BLOB)) <= 8192),
  runtime_kind          TEXT NOT NULL DEFAULT 'areal-native',
  capabilities_json     TEXT NOT NULL DEFAULT '{}',
  logical_project_id    TEXT NOT NULL,
  execution_project_id  TEXT,
  store_binding         TEXT NOT NULL,
  service_id            TEXT,
  service_generation    TEXT,
  thread_id             TEXT,
  worktree_request_id   TEXT,
  worktree_ref_json     TEXT,
  workspace_mode        TEXT NOT NULL CHECK (workspace_mode IN ('inherit','worktree')),
  context_mode          TEXT NOT NULL CHECK (context_mode IN ('fresh','fork')),
  read_only             INTEGER NOT NULL CHECK (read_only IN (0,1)),
  state                 TEXT NOT NULL CHECK (state IN ('starting','working','waiting','blocked','retired')),
  blocked_reason        TEXT,
  active_turn_id        TEXT,
  desired_model_json    TEXT,
  effective_model_json  TEXT,
  last_read_seq         INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
  retired_readable      INTEGER NOT NULL DEFAULT 1 CHECK (retired_readable IN (0,1)),
  context_usage_json    TEXT,
  created_at_ms         INTEGER NOT NULL,
  updated_at_ms         INTEGER NOT NULL,
  retired_at_ms         INTEGER,
  PRIMARY KEY (swarm_id, member_id),
  CHECK (workspace_mode != 'worktree' OR context_mode = 'fresh')
);
CREATE UNIQUE INDEX idx_members_active_thread
  ON swarm_members(execution_project_id, thread_id)
  WHERE thread_id IS NOT NULL AND state != 'retired';
CREATE INDEX idx_members_worktree_gc
  ON swarm_members(worktree_request_id)
  WHERE worktree_request_id IS NOT NULL;

-- 3. 有界黑板消息表（内联显式 board_ask + 全有/全无一致性 + cancelled 生命周期态）
CREATE TABLE swarm_messages (
  swarm_id              TEXT NOT NULL REFERENCES swarms(swarm_id),
  board_seq             INTEGER NOT NULL CHECK (board_seq >= 1),
  topic                 TEXT NOT NULL DEFAULT 'main' CHECK (length(CAST(topic AS BLOB)) <= 64),
  sender_kind           TEXT NOT NULL CHECK (sender_kind IN ('user','member','system')),
  sender_id             TEXT NOT NULL,
  reply_to_seq          INTEGER,
  text_utf8             TEXT NOT NULL CHECK (length(CAST(text_utf8 AS BLOB)) <= 8192),
  attachments_json      TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(attachments_json AS BLOB)) <= 4096),
  mentions_json         TEXT NOT NULL DEFAULT '[]',
  ask_id                TEXT UNIQUE,
  ask_kind              TEXT CHECK (ask_kind IS NULL OR ask_kind IN ('human_decision','clarification')),
  ask_status            TEXT CHECK (ask_status IS NULL OR ask_status IN ('open','resolved','cancelled')),
  ask_target_member_id  TEXT,
  ask_summary           TEXT CHECK (ask_summary IS NULL OR length(CAST(ask_summary AS BLOB)) <= 280),
  ask_resolved_by       TEXT,
  created_at_ms         INTEGER NOT NULL,
  updated_at_ms         INTEGER NOT NULL,
  PRIMARY KEY (swarm_id, board_seq),
  CHECK (
    (ask_id IS NULL AND ask_kind IS NULL AND ask_status IS NULL AND ask_target_member_id IS NULL AND ask_summary IS NULL AND ask_resolved_by IS NULL)
    OR (ask_id IS NOT NULL AND ask_kind IS NOT NULL AND ask_status IS NOT NULL AND ask_target_member_id IS NOT NULL AND ask_summary IS NOT NULL)
  )
);
CREATE INDEX idx_messages_open_asks
  ON swarm_messages(swarm_id, ask_target_member_id)
  WHERE ask_id IS NOT NULL AND ask_status = 'open';

-- 4. 一次性 Wait 合并与 idle.rs 截止时间保活表（每成员至多 1 条 armed）
CREATE TABLE swarm_waits (
  wait_id            TEXT PRIMARY KEY,
  swarm_id           TEXT NOT NULL REFERENCES swarms(swarm_id),
  waiter_member_id   TEXT NOT NULL,
  condition_kind     TEXT NOT NULL CHECK (condition_kind IN ('all_done','any_blocked','mentions','window_ms')),
  targets_json       TEXT NOT NULL DEFAULT '[]',
  timeout_ms         INTEGER CHECK (timeout_ms IS NULL OR timeout_ms > 0),
  deadline_at_ms     INTEGER,
  status             TEXT NOT NULL CHECK (status IN ('armed','fired','replaced','cancelled')),
  fired_reason       TEXT,
  created_at_ms      INTEGER NOT NULL,
  updated_at_ms      INTEGER NOT NULL,
  FOREIGN KEY (swarm_id, waiter_member_id) REFERENCES swarm_members(swarm_id, member_id),
  CHECK (condition_kind != 'window_ms' OR deadline_at_ms IS NOT NULL)
);
CREATE UNIQUE INDEX idx_swarm_waits_one_armed_per_member
  ON swarm_waits(swarm_id, waiter_member_id)
  WHERE status = 'armed';
CREATE INDEX idx_waits_armed_deadline
  ON swarm_waits(status, deadline_at_ms)
  WHERE status = 'armed';
