import type {
  ScheduleRecord,
  ScheduleRunRecord,
  WorkbenchDirectoryScheduleDefinition,
  WorkbenchManageInputScheduleDefinition,
} from "../../generated/host-protocol.ts";

export type ScheduleScopeKind = "global_internal" | "project";

export type Repeat = "interval" | "daily" | "weekly" | "once";
export type Unit = "minutes" | "hours";

export type ScheduleForm = {
  objective: string;
  repeat: Repeat;
  every: number;
  unit: Unit;
  time: string;
  weekdays: number[];
  at: string;
};

export type ScheduleProjectRef = {
  id: string;
  hostProjectId?: string | null;
  name?: string | null;
  root?: string | null;
  projectless?: boolean | null;
  kind?: string | null;
  workspaceAvailable?: boolean | null;
  scheduling?: {
    suppressed?: boolean | null;
    activationError?: string | null;
  } | null;
};

export type NormalizedScheduleRun = Omit<ScheduleRunRecord, "status"> & {
  id: string;
  status: string;
  startedAt?: number | null;
  summary?: string | null;
  tokensUsed?: number | null;
  goalId?: string | null;
  reason?: string | null;
  reasonPreview?: string | null;
  workers?: unknown;
};

export type NormalizedScheduleTask = import("./tracking.ts").ScheduleTracking & {
  id: string;
  taskId: string;
  scopeKind: string;
  projectId: string;
  projectName?: string;
  revision: number;
  title: string;
  objective: string;
  objectivePreview?: string;
  mode: "scheduled";
  scheduleV2: WorkbenchDirectoryScheduleDefinition;
  paused: boolean;
  nextRunAt: number | null;
  healthState: string;
  healthReason: string | null;
  importBlocked: boolean;
  sourceThreadId?: string | null;
  threadId: string | null;
  tokenBudget: number;
  maxTurns: number;
  maxActiveSeconds: number;
  tokensUsed: number;
  reservedTokens: number;
  remainingBudget: number;
  deleteRequested: boolean;
  cancelled: boolean;
  deletedAt?: number | null;
  executionWorkspaceAvailable?: boolean | null;
  latestRun?: NormalizedScheduleRun;
  activeRun?: NormalizedScheduleRun;
  runs: NormalizedScheduleRun[];
};

export type ScheduleWarningRecord = {
  projectId: string;
  reason: string;
};

export type SchedulesRecoveryNotice = {
  backupPath: string;
  recoveredAt: number;
};

export type RunStatusTone = "success" | "running" | "info" | "warning" | "danger" | "neutral";

export type RunStatusKey =
  | "completed"
  | "running"
  | "waitingForAgents"
  | "queued"
  | "held"
  | "waitingForInput"
  | "blocked"
  | "failed"
  | "paused"
  | "cancelled"
  | "cancelling"
  | "skipped"
  | "missed"
  | "superseded"
  | "unknown_live"
  | "unknown_historical"
  | "unknown";

export type WarningReasonKey = "workspaceMissing" | "suppressed" | "attention";

export type BudgetUsageState = {
  used: number;
  budget: number;
  ratio: number;
  percent: number;
  overBudget: boolean;
  exhausted: boolean;
  tone: "normal" | "warning" | "danger";
};

export type AttentionReasonKind =
  | "workspaceMissing"
  | "suppressed"
  | "activationError"
  | "blocked"
  | "waitingForInput"
  | "interrupted"
  | "failed";

export type ScheduledTaskState =
  | { kind: "enabled" }
  | { kind: "running" }
  | { kind: "waiting" }
  | { kind: "paused" }
  | { kind: "attention"; reasonKind: AttentionReasonKind; error?: string; retryRunId?: string }
  | { kind: "finished" }
  | { kind: "deleted" };

export type ScheduleDescription =
  | { kind: "once" }
  | { kind: "everyDays"; count: number }
  | { kind: "everyHour" }
  | { kind: "everyHours"; count: number }
  | { kind: "everyMinute" }
  | { kind: "everyMinutes"; count: number }
  | { kind: "everySeconds"; seconds: number }
  | { kind: "dailyAt"; time: string }
  | { kind: "everyNDaysAt"; interval: number; time: string }
  | { kind: "weeklyAt"; weekdays: number[]; time: string }
  | { kind: "everyNWeeksAt"; interval: number; weekdays: number[]; time: string }
  | { kind: "monthlyAt"; monthDays: Array<number | "last">; time: string };

export type MomentDescription =
  | { kind: "empty" }
  | { kind: "today"; time: string }
  | { kind: "tomorrow"; time: string }
  | { kind: "date"; formatted: string; day: string; time: string };

export type InstructionSegment = {
  kind: "text" | "code" | "path" | "flag";
  text: string;
};

export type {
  ScheduleRecord,
  ScheduleRunRecord,
  WorkbenchDirectoryScheduleDefinition,
  WorkbenchManageInputScheduleDefinition,
};
