import {
  canRetryScheduledRun, effectiveTaskStatus, filterActionableScheduleWarnings,
  findScheduleProject, formatRunDuration, formatScheduleWarningText, groupScheduledTasks,
  hasActiveRun, hasUnsettledWorkers, isActiveScheduledTask, isFinishedScheduledTask,
  isMissedOnceTask, isScheduleTargetProject, isSettledRun, isTaskDeletionPending,
  isTaskModelAvailable, isTaskStopping, isTerminalRun, isVisibleScheduledTask,
  matchesTaskSearchQuery, matchesTaskStatusFilter, normalizeTaskRunStatus,
  projectHasActiveSchedules, scheduleProjectId, sortTasksByRecentActivity,
} from "./index.ts";

const test = (name: string, run: () => void) => { try { run(); } catch (cause) { throw Error(name, { cause }); } };
const eq = (a: unknown, b: unknown) => { if (!Object.is(a, b)) throw Error(`expected ${String(b)}, got ${String(a)}`); };
const deq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw Error(`expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

test("settlement, terminal, active run, stopping and deletion-pending predicates", () => {
  eq(hasUnsettledWorkers({ workers: [{ settled: true }] }), false);
  eq(hasUnsettledWorkers({ workers: [{ settled: false }] }), true);
  eq(hasUnsettledWorkers({ workers: {} }), true);
  eq(hasUnsettledWorkers({ workers: [null] }), true);
  eq(isSettledRun({ status: "completed", workers: [{ settled: true }] }), true);
  eq(isSettledRun({ status: "completed", workers: [{ settled: false }] }), false);
  eq(isSettledRun({ status: "skipped_overlap" }), true);
  eq(isTerminalRun({ status: "unknown_historical" }), true);
  eq(isTerminalRun({ status: "unknown_live" }), false);
  eq(hasActiveRun({ activeRun: { status: "unknown_live" } }), true);
  eq(hasActiveRun({ runs: [{ status: "waiting_for_agents" }] }), true);
  eq(hasActiveRun({ runs: [{ status: "missed" }] }), false);
  eq(isTaskDeletionPending({ deletedAt: 10, runs: [{ status: "running" }] }), true);
  eq(isTaskDeletionPending({ deletedAt: 10, hasUnsettledWork: false, runs: [{ status: "running" }] }), false);
  eq(isVisibleScheduledTask({ mode: "scheduled", deletedAt: 10, runs: [{ status: "completed" }] }), false);
  eq(isVisibleScheduledTask({ mode: "scheduled", deletedAt: 10, runs: [{ status: "running" }] }), true);
  eq(isTaskStopping({ cancelled: true, runs: [{ status: "running" }] }), true);
  eq(isTaskStopping({ cancelled: true, hasUnsettledWork: false, runs: [{ status: "running" }] }), false);
});

test("missed-once, finished, active scheduled task and run retry predicates", () => {
  const missed = { mode: "scheduled", projectId: "p1", lastTriggerDecision: { outcome: { kind: "missedWindow" } }, runs: [{ status: "paused" }] };
  eq(isMissedOnceTask(missed), false);
  eq(isFinishedScheduledTask(missed), false);
  eq(isFinishedScheduledTask({ ...missed, hasUnsettledWork: false }), true);
  eq(isFinishedScheduledTask({ ...missed, hasUnsettledWork: false, nextRunAt: 120 }), false);
  eq(isFinishedScheduledTask({ latestRun: { status: "skipped_overlap" }, nextRunAt: null }), true);
  eq(isActiveScheduledTask({ mode: "scheduled", nextRunAt: 200 }), true);
  eq(isActiveScheduledTask({ mode: "scheduled", paused: true, nextRunAt: 200 }), false);
  eq(isActiveScheduledTask({ mode: "scheduled", deleteRequested: true, nextRunAt: 200 }), false);
  eq(isActiveScheduledTask({ mode: "scheduled", nextRunAt: null, runs: [{ status: "running" }] }), true);
  eq(isActiveScheduledTask({ mode: "scheduled", nextRunAt: null, runs: [{ status: "missed" }] }), false);
  eq(canRetryScheduledRun({ mode: "scheduled" }, { status: "blocked" }), true);
  eq(canRetryScheduledRun({ mode: "scheduled" }, { status: "paused", reasonPreview: "stopRequested" }), false);
  eq(canRetryScheduledRun({ mode: "scheduled" }, { status: "blocked", reason: "resumeRequested" }), false);
  eq(canRetryScheduledRun({ cancelled: true }, { status: "blocked" }), false);
});

test("project target availability, alias matching and actionable warning filtering", () => {
  eq(scheduleProjectId({ id: "local", hostProjectId: "host-1" }), "host-1");
  eq(findScheduleProject([{ id: "local", hostProjectId: "host-1" }], "host-1")?.id, "local");
  eq(isScheduleTargetProject({ id: "p1" }), true);
  eq(isScheduleTargetProject({ id: "p1", projectless: true }), false);
  eq(isScheduleTargetProject({ id: "p1", kind: "cloud" }), false);
  eq(isScheduleTargetProject({ id: "cloud-session:1" }), false);
  eq(isScheduleTargetProject({ id: "local", hostProjectId: "cloud-session:2" }), false);
  const tasks = [
    { mode: "scheduled", projectId: "p-active", nextRunAt: 200 },
    { mode: "scheduled", projectId: "host-alias", nextRunAt: 200 },
    { mode: "scheduled", projectId: "p-paused", paused: true, nextRunAt: 200 },
  ];
  eq(projectHasActiveSchedules({ id: "p-paused" }, tasks), false);
  eq(projectHasActiveSchedules({ id: "local-a", hostProjectId: "host-alias" }, tasks), true);
  const projects = [
    { id: "p-paused", scheduling: { suppressed: true } },
    { id: "p-active", scheduling: { suppressed: true } },
    { id: "local-a", hostProjectId: "host-alias", scheduling: { suppressed: false } },
  ];
  deq(
    filterActionableScheduleWarnings([
      { projectId: "p-paused", reason: "suppressed" }, { projectId: "p-active", reason: "scheduling_suppressed" },
      { projectId: "host-alias", reason: "scheduling_suppressed" }, { projectId: "p-paused", reason: "workspace_missing" },
      { projectId: "unmapped-zero", reason: "suppressed" },
    ], projects, tasks),
    [{ projectId: "host-alias", reason: "scheduling_suppressed" }, { projectId: "p-paused", reason: "workspace_missing" }],
  );
});

test("filtering, grouping, model availability, sorting, status and formatting", () => {
  const active = { id: "1", mode: "scheduled", objective: "Audit repo", nextRunAt: 100 };
  const paused = { id: "2", mode: "scheduled", objective: "Audit repo", paused: true, nextRunAt: 200 };
  const finished = { id: "3", mode: "scheduled", objective: "Audit repo", latestRun: { status: "completed", scheduledAt: 300 } };
  eq(matchesTaskStatusFilter(active, "enabled"), true);
  eq(matchesTaskStatusFilter(paused, "enabled"), false);
  eq(matchesTaskStatusFilter(paused, "paused"), true);
  eq(matchesTaskStatusFilter(finished, "paused"), false);
  eq(matchesTaskSearchQuery(["Daily", "Audit repo"], "  REPO "), true);
  eq(matchesTaskSearchQuery(["Daily", "Other"], "repo"), false);
  const grouped = groupScheduledTasks([active, { id: "4", mode: "foreground", objective: "Audit repo" }, paused, finished, { ...active, cancelled: true }], "repo");
  deq([grouped.enabled.length, grouped.paused.length, grouped.finished.length], [1, 1, 2]);
  deq(sortTasksByRecentActivity([active, paused, finished]).map((t) => t.id), ["3", "2", "1"]);
  eq(isTaskModelAvailable(Object.create({ providerId: "p", modelId: "m", available: true })), false);
  eq(isTaskModelAvailable({ providerId: "p", modelId: "m", available: true }), true);
  eq(isTaskModelAvailable({ providerId: "p", modelId: "m", available: true }, { unavailableReason: "no-key" }), false);
  eq(isTaskModelAvailable({ providerId: "p", modelId: "m", availability: "unavailable", available: true }), false);
  eq(isTaskModelAvailable({ providerId: "p", modelId: "m" }, { available: true }), true);
  eq(normalizeTaskRunStatus("waitingForAgents"), "waitingForAgents");
  eq(normalizeTaskRunStatus("unknown_raw"), "idle");
  eq(effectiveTaskStatus({ cancelled: true, activeRun: { status: "running" } }), "cancelled");
  eq(effectiveTaskStatus({ paused: false, enabled: false }), "paused");
  eq(effectiveTaskStatus({ paused: false, enabled: true, activeRun: { status: "running" } }), "running");
  eq(formatScheduleWarningText("dstGapSkipped", "zh-CN"), "夏令时跳过的当地时间不会执行。");
  eq(formatScheduleWarningText("dstFoldEarlier", "en").includes("earlier instant"), true);
  eq(formatScheduleWarningText("constructor", "en"), "Some trigger times are adjusted by schedule rules.");
  eq(formatRunDuration(1000, 4900), "1h 5m");
  eq(formatRunDuration(1000, 900), "");
});
