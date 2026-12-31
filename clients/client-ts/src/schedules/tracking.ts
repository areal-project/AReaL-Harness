export type ScheduleTracking = {
  createdRevision?: number;
  claimedRunCount?: number;
  completionState?: string;
  completionSummary?: string | null;
  latestFinding?: string | null;
  progressSeq?: number;
  readProgressSeq?: number;
  lastProgressAtMs?: string | number | null;
  updatedAtMs?: string | number;
  workspacePreference?: string;
  workspaceBaseRef?: string | null;
};

export type ScheduleFinding = {
  postbackId: string;
  taskId: string;
  progressSeq: number;
  taskTitleSnapshot: string;
  outcomeKind: string;
  summaryText: string;
  createdAtMs: number | string;
};

export function canSafeUndo(task: ScheduleTracking & { revision: number }) {
  return task.revision === task.createdRevision && task.claimedRunCount === 0;
}

export function scheduleAction(task: ScheduleTracking & { paused: boolean }) {
  return task.completionState === "completed" ? "reopen" : task.paused ? "resume" : "pause";
}

export function hasUnreadProgress(task: ScheduleTracking) {
  return (task.progressSeq ?? 0) > (task.readProgressSeq ?? 0);
}

type Rule = ScheduleTracking & {
  projectId?: string | null;
  healthState?: string;
  latestRun?: { status: string; completedAt?: number | null };
  importBlocked?: boolean;
  deleteRequested?: boolean;
};

export function projectAutomations<T extends Rule>(tasks: readonly T[], projectId?: string) {
  const rules = tasks.filter((task) => !task.deleteRequested && (!projectId || task.projectId === projectId));
  const attention = (task: T) => task.importBlocked ||
    (!!task.healthState && task.healthState !== "healthy") ||
    ["failed", "blocked", "unknown_live"].includes(task.latestRun?.status ?? "");
  const latest = (task: T) => Math.max(
    Number(task.lastProgressAtMs ?? 0),
    attention(task) ? (task.latestRun?.completedAt ?? 0) * 1000 || Number(task.updatedAtMs ?? 0) : 0,
  );
  return {
    inbox: rules.filter((task) => hasUnreadProgress(task) || attention(task))
      .sort((a, b) => latest(b) - latest(a)),
    active: rules.filter((task) => (task.completionState ?? "active") === "active"),
    completed: rules.filter((task) => task.completionState === "completed"),
    unread: rules.filter(hasUnreadProgress).length,
  };
}

type Conversation<T> = { item: T; atMs?: number; taskId?: string };
export type ScheduleTimelineEntry<T> = (
  | { item: T; finding?: never }
  | { finding: ScheduleFinding; item?: never }
) & { taskId?: string; anchor: boolean };

/** Preserve authoritative conversation order, including untimed activity rows.
 * Equal-time findings retain the Host's stable insertion order. */
export function mergeScheduleTimeline<T>(
  conversation: readonly Conversation<T>[],
  findings: readonly ScheduleFinding[],
): ScheduleTimelineEntry<T>[] {
  const unique = new Map(findings.map((finding) => [finding.postbackId, finding]));
  const sorted = [...unique.values()].sort((a, b) => Number(a.createdAtMs) - Number(b.createdAtMs));
  const result: ScheduleTimelineEntry<T>[] = [];
  const last = new Map<string, ScheduleTimelineEntry<T>>();
  function add(entry: ScheduleTimelineEntry<T>) {
    if (entry.taskId) {
      const previous = last.get(entry.taskId);
      if (previous) previous.anchor = false;
      last.set(entry.taskId, entry);
      entry.anchor = true;
    }
    result.push(entry);
  }
  let i = 0;
  function before(atMs: number) {
    while (i < sorted.length && Number(sorted[i].createdAtMs) < atMs) {
      const finding = sorted[i++];
      add({ finding, taskId: finding.taskId, anchor: false });
    }
  }
  for (const { item, atMs, taskId } of conversation) {
    if (atMs !== undefined) before(atMs);
    add({ item, taskId, anchor: false });
  }
  before(Infinity);
  return result;
}
