import { isFinishedScheduledTask, type TaskFilterRecord } from "./predicates.ts";

export type TaskStatusFilter = "all" | "enabled" | "paused";
export type TaskGroups<T> = { enabled: T[]; paused: T[]; finished: T[] };
export type NormalizedTaskRunStatus =
  | "queued" | "running" | "waitingForInput" | "waitingForAgents"
  | "paused" | "blocked" | "completed" | "failed" | "cancelled" | "idle";

export function matchesTaskStatusFilter(task: TaskFilterRecord, filter: TaskStatusFilter): boolean {
  if (filter === "all") return true;
  const finished = Boolean(task.cancelled) || isFinishedScheduledTask(task);
  return filter === "enabled" ? !task.paused && !finished : Boolean(task.paused) && !finished;
}
export const matchesTaskSearchQuery = (fields: readonly (string | null | undefined)[], query: string): boolean => {
  const needle = query.trim().toLowerCase();
  return !needle || fields.filter(Boolean).join(" ").toLowerCase().includes(needle);
};

export function groupScheduledTasks<T extends TaskFilterRecord>(tasks: readonly T[], query = ""): TaskGroups<T> {
  const groups: TaskGroups<T> = { enabled: [], paused: [], finished: [] };
  for (const task of tasks) {
    if (task.mode && task.mode !== "scheduled") continue;
    if (!matchesTaskSearchQuery([task.scheduleTitle, task.title, task.objectivePreview, task.objective], query)) continue;
    const finished = Boolean(task.cancelled) || isFinishedScheduledTask(task);
    groups[finished ? "finished" : task.paused ? "paused" : "enabled"].push(task);
  }
  return groups;
}

export const sortTasksByRecentActivity = <T extends TaskFilterRecord>(tasks: readonly T[]): T[] =>
  [...tasks].sort((a, b) => (b.latestRun?.scheduledAt ?? b.nextRunAt ?? 0) - (a.latestRun?.scheduledAt ?? a.nextRunAt ?? 0));

const NORMALIZED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued", "running", "waitingForInput", "waitingForAgents", "paused", "blocked", "completed", "failed", "cancelled",
]);
export const normalizeTaskRunStatus = (raw: unknown): NormalizedTaskRunStatus =>
  typeof raw === "string" && NORMALIZED_RUN_STATUSES.has(raw) ? (raw as NormalizedTaskRunStatus) : "idle";
export function effectiveTaskStatus(task: TaskFilterRecord): NormalizedTaskRunStatus {
  if (task.cancelled) return "cancelled";
  if (task.activeRun) return normalizeTaskRunStatus(task.activeRun.status);
  if (task.paused || task.enabled === false) return "paused";
  return task.latestRun ? normalizeTaskRunStatus(task.latestRun.status) : "idle";
}

const WARNING_MESSAGES_ZH = new Map([
  ["dstGapSkipped", "夏令时跳过的当地时间不会执行。"],
  ["dstFoldEarlier", "重复的当地时间仅在较早时刻执行一次。"],
  ["missingMonthDaySkipped", "不存在的日期已跳过。"],
]);
const WARNING_MESSAGES_EN = new Map([
  ["dstGapSkipped", "Skipped local time during a daylight saving transition will not run."],
  ["dstFoldEarlier", "Repeated local time during a daylight saving transition runs once at the earlier instant."],
  ["missingMonthDaySkipped", "Non-existent calendar dates in shorter months are skipped."],
]);

export function formatScheduleWarningText(code: string, locale: "en" | "zh-CN" = "zh-CN"): string {
  const map = locale === "en" ? WARNING_MESSAGES_EN : WARNING_MESSAGES_ZH;
  return map.get(code) ?? (locale === "en" ? "Some trigger times are adjusted by schedule rules." : "部分触发时间受调度规则影响。");
}

/** 根据运行起止时间戳计算紧凑耗时文本（如 2m 14s、42s）；未结算时返回空串。 */
export function formatRunDuration(startedAt: number | null | undefined, completedAt: number | null | undefined): string {
  if (
    typeof startedAt !== "number" || typeof completedAt !== "number" ||
    !Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt < startedAt
  ) return "";
  const totalSeconds = Math.round(completedAt - startedAt);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600), minutes = Math.floor((totalSeconds % 3600) / 60), seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
