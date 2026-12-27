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
  return !needle || fields.map((field) => field ?? "").join(" ").toLowerCase().includes(needle);
};

export function groupScheduledTasks<T extends TaskFilterRecord>(tasks: readonly T[], query = ""): TaskGroups<T> {
  const groups: TaskGroups<T> = { enabled: [], paused: [], finished: [] };
  for (const task of tasks) {
    if (task.mode && task.mode !== "scheduled") continue;
    if (!matchesTaskSearchQuery([task.scheduleTitle ?? task.title, task.objectivePreview ?? task.objective], query)) continue;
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
