import { ACTIVE_RUN_STATUSES, findScheduleProject } from "../task-center-filter/index.ts";
import type {
  NormalizedScheduleRun,
  NormalizedScheduleTask,
  ScheduleProjectRef,
  ScheduleRecord,
  ScheduleRunRecord,
} from "./types.ts";

export function scheduleTitle(
  title: string | null | undefined,
  objective: string,
): string {
  const trimmedTitle = title?.trim();
  if (trimmedTitle) return trimmedTitle;
  const firstLine = objective.trim().split(/\r?\n/, 1)[0] ?? "";
  return Array.from(firstLine).slice(0, 80).join("");
}

/** 将超长原始指令收敛为可读的单行短标题（56 字句界截断），对齐 Electron displayTaskTitle。 */
export function displayTaskTitle(
  task: {
    title?: string | null;
    objectivePreview?: string | null;
    objective?: string | null;
  },
  maxChars = 56,
): string {
  const raw = String(task.title || task.objectivePreview || task.objective || "").trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/, 1)[0].trim();
  if (firstLine.length <= maxChars) return firstLine;
  const sentenceBreak = firstLine.search(/[。！？；;!?\n]|(?:\.\s)/);
  if (sentenceBreak >= 6 && sentenceBreak <= maxChars) {
    return firstLine.slice(0, sentenceBreak).trim();
  }
  return `${firstLine.slice(0, maxChars - 1).trimEnd()}…`;
}

/** 会话内触发提示和紧凑卡片使用的短名（24 字符封顶）。 */
export function scheduledTaskName(task: {
  title?: string | null;
  objectivePreview?: string | null;
  objective?: string | null;
}): string {
  const text = String(task.title || task.objectivePreview || task.objective || "").trim();
  const line = text.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 24 ? `${line.slice(0, 24)}…` : line;
}

export function taskKey(task: { projectId: string; id: string }): string {
  return `${task.projectId}:${task.id}`;
}

export function scheduleTimeZone(task: {
  scheduleV2?: { rule?: { timeZone?: string | null } | { kind?: string } } | null;
  schedule?: { timeZone?: string | null } | null;
}): string | undefined {
  const rule = task.scheduleV2?.rule;
  const ruleZone = rule && "timeZone" in rule ? rule.timeZone : undefined;
  if (typeof ruleZone === "string" && ruleZone.trim()) return ruleZone;
  const legacyZone = task.schedule?.timeZone;
  if (typeof legacyZone === "string" && legacyZone.trim()) return legacyZone;
  return undefined;
}

type ExtraRunFields = {
  startedAt?: number | null;
  summary?: string | null;
  tokensUsed?: number | null;
  goalId?: string | null;
  reason?: string | null;
  reasonPreview?: string | null;
  workers?: unknown;
};

type ExtraScheduleFields = {
  objectivePreview?: string;
  deletedAt?: number | null;
  executionWorkspaceAvailable?: boolean | null;
};

function normalizeRun(run: ScheduleRunRecord & ExtraRunFields): NormalizedScheduleRun {
  return {
    ...run,
    id: run.runId,
    runId: run.runId,
    status: run.status,
    scheduledAt: run.scheduledAt,
    cancelRequested: Boolean(run.cancelRequested),
    trigger: run.trigger,
    threadId: run.threadId ?? null,
    completedAt: run.completedAt ?? null,
  };
}

/**
 * 规范化 Host `ScheduleRecord`，完整保留全部字段与 16 种原始运行状态（绝不有损折叠）。
 * Host 按新到旧返回 `runs`；规范化后 `latestRun` 为最新一条，`runs` 按旧到新排列（末项为最新），对齐 Electron。
 */
export function scheduleRow(
  row: ScheduleRecord & ExtraScheduleFields,
  projects: readonly ScheduleProjectRef[] = [],
): NormalizedScheduleTask {
  if (
    !row ||
    typeof row.taskId !== "string" ||
    !row.taskId ||
    !Number.isSafeInteger(row.revision) ||
    !Array.isArray(row.runs)
  ) {
    throw new Error("Invalid schedule record");
  }
  const isGlobal = row.scopeKind === "global_internal";
  if (isGlobal ? row.projectId !== null && row.projectId !== undefined : row.scopeKind !== "project" || !row.projectId) {
    throw new Error("Invalid schedule scope");
  }

  const matchedProject = isGlobal
    ? undefined
    : findScheduleProject(projects, row.projectId) ??
      projects.find((p) => p.id === row.projectId);
  const projectId = isGlobal
    ? "global_internal"
    : matchedProject?.id ?? row.projectId ?? "global_internal";

  const runsNewestFirst = row.runs.map((entry) =>
    normalizeRun(entry as ScheduleRunRecord & ExtraRunFields),
  );
  const latestRun = runsNewestFirst[0];
  const runs = [...runsNewestFirst].reverse();
  const activeRun = runsNewestFirst.find((entry) => ACTIVE_RUN_STATUSES.has(entry.status));

  return {
    id: row.taskId,
    taskId: row.taskId,
    scopeKind: row.scopeKind,
    projectId,
    ...(matchedProject?.name ? { projectName: matchedProject.name } : {}),
    revision: row.revision,
    title: scheduleTitle(row.title, row.objective ?? ""),
    objective: row.objective ?? "",
    ...(typeof row.objectivePreview === "string" ? { objectivePreview: row.objectivePreview } : {}),
    mode: "scheduled",
    scheduleV2: row.schedule,
    paused: Boolean(row.paused),
    nextRunAt: row.nextRunAt ?? null,
    healthState: row.healthState ?? "healthy",
    healthReason: row.healthReason ?? null,
    importBlocked: Boolean(row.importBlocked),
    sourceThreadId: row.sourceThreadId ?? null,
    threadId: row.threadId ?? null,
    tokenBudget: typeof row.tokenBudget === "number" && Number.isFinite(row.tokenBudget) ? row.tokenBudget : 0,
    maxTurns: typeof row.maxTurns === "number" && Number.isFinite(row.maxTurns) ? row.maxTurns : 0,
    maxActiveSeconds:
      typeof row.maxActiveSeconds === "number" && Number.isFinite(row.maxActiveSeconds)
        ? row.maxActiveSeconds
        : 0,
    tokensUsed: typeof row.tokensUsed === "number" && Number.isFinite(row.tokensUsed) ? row.tokensUsed : 0,
    reservedTokens:
      typeof row.reservedTokens === "number" && Number.isFinite(row.reservedTokens)
        ? row.reservedTokens
        : 0,
    remainingBudget:
      typeof row.remainingBudget === "number" && Number.isFinite(row.remainingBudget)
        ? row.remainingBudget
        : 0,
    deleteRequested: Boolean(row.deleteRequested),
    cancelled: Boolean(row.deleteRequested),
    ...(row.deletedAt !== undefined ? { deletedAt: row.deletedAt } : {}),
    ...(row.executionWorkspaceAvailable !== undefined
      ? { executionWorkspaceAvailable: row.executionWorkspaceAvailable }
      : {}),
    latestRun,
    activeRun,
    runs,
  };
}
