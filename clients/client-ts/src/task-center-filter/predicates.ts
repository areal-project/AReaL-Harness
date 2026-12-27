// 定时任务状态、结算、可用性与项目级告警过滤的纯谓词（零 UI/宿主/Node 依赖）。

export type TaskWorkerLike = { settled?: boolean | null };
export type TaskRunLike = {
  id?: string; status?: string | null; workers?: unknown;
  reason?: string | null; reasonPreview?: string | null;
  scheduledAt?: number | null; startedAt?: number | null; completedAt?: number | null;
};
export type TaskFilterRecord = {
  id?: string; projectId?: string; mode?: string | null;
  paused?: boolean | null; enabled?: boolean | null; cancelled?: boolean | null;
  deletedAt?: number | null; deleteRequested?: boolean | null;
  nextRunAt?: number | null; hasUnsettledWork?: boolean | null;
  title?: string | null; scheduleTitle?: string | null;
  objective?: string | null; objectivePreview?: string | null;
  activeRun?: TaskRunLike | null; latestRun?: TaskRunLike | null;
  runs?: readonly TaskRunLike[] | null;
  lastTriggerDecision?: { outcome?: { kind?: string } | null } | null;
};
export type ScheduleProjectLike = {
  id?: string; hostProjectId?: string | null; projectless?: boolean | null;
  kind?: string | null; scheduling?: { suppressed?: boolean | null } | null;
};
export type ScheduleWarningLike = { projectId?: string | null; reason?: string | null };
export type TaskAvailabilityModelLike = {
  providerId?: string | null; modelId?: string | null;
  available?: boolean | null; availability?: string | null; unavailableReason?: string | null;
};

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "pending", "queued", "held", "dispatching", "running", "waitingForInput", "waiting_for_input",
  "waitingForAgents", "waiting_for_agents", "cancelling", "canceling", "unknown_live",
]);
export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed", "failed", "cancelled", "canceled", "missed", "skipped", "skipped_overlap", "superseded", "unknown_historical",
]);
export const SETTLED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed", "failed", "cancelled", "skipped", "missed", "skipped_overlap", "unknown_historical",
]);

const runList = (runs: unknown): readonly TaskRunLike[] => (Array.isArray(runs) ? runs : []);
export const isTerminalRun = (run?: TaskRunLike | null): boolean =>
  Boolean(run && typeof run.status === "string" && TERMINAL_RUN_STATUSES.has(run.status));
export const hasUnsettledWorkers = (run?: TaskRunLike | null): boolean => {
  const workers: unknown = run?.workers;
  return workers != null && (!Array.isArray(workers) || workers.some((w) => (w as TaskWorkerLike | null)?.settled !== true));
};
export const isSettledRun = (run?: TaskRunLike | null): boolean =>
  Boolean(run && typeof run.status === "string" && SETTLED_RUN_STATUSES.has(run.status) && !hasUnsettledWorkers(run));

/** 判断任务当前是否存在在途运行（含待派发、等待与状态待确认）。 */
export function hasActiveRun(task: TaskFilterRecord): boolean {
  if (task.activeRun?.status && ACTIVE_RUN_STATUSES.has(task.activeRun.status)) return true;
  if (task.latestRun?.status && ACTIVE_RUN_STATUSES.has(task.latestRun.status)) return true;
  return runList(task.runs).some((run) => Boolean(run?.status && ACTIVE_RUN_STATUSES.has(run.status)));
}

export const isTaskDeletionPending = (task: TaskFilterRecord): boolean =>
  task.deletedAt != null && (task.hasUnsettledWork ?? runList(task.runs).some((run) => !isSettledRun(run)));
export const isVisibleScheduledTask = (task: TaskFilterRecord): boolean =>
  task.mode === "scheduled" && (task.deletedAt == null || isTaskDeletionPending(task));
export const isMissedOnceTask = (task: TaskFilterRecord): boolean =>
  task.lastTriggerDecision?.outcome?.kind === "missedWindow" &&
  task.nextRunAt == null &&
  !(task.hasUnsettledWork ?? runList(task.runs).some((run) => !isTerminalRun(run)));
export const isFinishedScheduledTask = (task: TaskFilterRecord): boolean =>
  (isTerminalRun(task.latestRun ?? runList(task.runs).at(-1)) || isMissedOnceTask(task)) && task.nextRunAt == null;
export const isTaskStopping = (task: TaskFilterRecord): boolean =>
  Boolean(task.cancelled && (task.hasUnsettledWork ?? runList(task.runs).some(
    (run) => hasUnsettledWorkers(run) || (!isTerminalRun(run) && (task.cancelled || run.status !== "paused")),
  )));

/** 仅存在未来自动触发时间或在途运行、且未暂停/未取消/未删除的定时任务会受项目调度暂停影响。 */
export const isActiveScheduledTask = (task: TaskFilterRecord): boolean =>
  task.mode === "scheduled" && task.deletedAt == null && !task.deleteRequested && !task.cancelled && !task.paused &&
  (task.nextRunAt != null || hasActiveRun(task));

/** 判断一次定时运行当前是否允许发起重试（兼容目录的 reasonPreview 与详情的 reason）。 */
export function canRetryScheduledRun(task?: TaskFilterRecord, run?: TaskRunLike): boolean {
  if (!task || !run || task.deletedAt != null || task.cancelled) return false;
  if (run.status !== "blocked" && run.status !== "paused") return false;
  const reason = run.reasonPreview ?? run.reason;
  return reason !== "stopRequested" && reason !== "resumeRequested";
}

export const scheduleProjectId = (project: Pick<ScheduleProjectLike, "id" | "hostProjectId">): string =>
  project.hostProjectId ?? project.id ?? "";
export const findScheduleProject = <P extends Pick<ScheduleProjectLike, "id" | "hostProjectId">>(
  projects: readonly P[], id: string | null | undefined,
): P | undefined => (id ? projects.find((p) => scheduleProjectId(p) === id) : undefined);
export const isScheduleTargetProject = (project: ScheduleProjectLike): boolean =>
  !project.projectless && project.kind !== "cloud" &&
  !(project.id ?? "").startsWith("cloud-session:") && !scheduleProjectId(project).startsWith("cloud-session:");
export const projectHasActiveSchedules = (
  project: Pick<ScheduleProjectLike, "id" | "hostProjectId">, tasks: readonly TaskFilterRecord[],
): boolean => {
  const hostId = scheduleProjectId(project);
  return tasks.some((t) => isActiveScheduledTask(t) && (t.projectId === project.id || t.projectId === hostId));
};
export const isScheduleSuppressedWarning = (reason: string | null | undefined): boolean =>
  reason === "suppressed" || reason === "scheduling_suppressed";

/** 过滤仅属于“零启用任务的项目调度暂停”噪音告警，保留真实配置或受影响项目的异常提示。 */
export function filterActionableScheduleWarnings<W extends ScheduleWarningLike>(
  warnings: readonly W[], projects: readonly ScheduleProjectLike[], tasks: readonly TaskFilterRecord[],
): W[] {
  return warnings.filter((warning) => {
    if (!isScheduleSuppressedWarning(warning.reason)) return true;
    const matched = findScheduleProject(projects, warning.projectId);
    if (matched) return matched.scheduling?.suppressed === true ? false : projectHasActiveSchedules(matched, tasks);
    return tasks.some((task) => isActiveScheduledTask(task) && task.projectId === warning.projectId);
  });
}

/** 校验任务可用模型条目，显式使用 Object.hasOwn 防止原型链污染误放行。 */
export function isTaskModelAvailable<T extends TaskAvailabilityModelLike>(
  row: T, catalogMatch?: TaskAvailabilityModelLike | null,
): row is T & { providerId: string; modelId: string } {
  if (
    !Object.hasOwn(row, "providerId") || !row.providerId ||
    !Object.hasOwn(row, "modelId") || !row.modelId ||
    row.unavailableReason || row.availability === "unavailable"
  )
    return false;
  return (row.available ?? catalogMatch?.available) === true && !catalogMatch?.unavailableReason;
}
