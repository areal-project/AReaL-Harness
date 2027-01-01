import { hasUnreadProgress, type ScheduleTracking } from "../../../client-ts/src/schedules/index.ts";
export const OVERVIEW_POPOVER_WIDTH = 320;
export const OVERVIEW_DEFAULT_VISIBLE_LIMIT = 4;

export type OverviewPresentation = "closed" | "popover";

export type OverviewToggleState = {
  overviewOpen: boolean;
};

/**
 * Option A AGY floating popover presentation:
 * Overview is ALWAYS a floating in-conversation popover (`"popover"` or `"closed"`),
 * NEVER a full-height flat right-gutter column stealing width from the conversation stream.
 * Works identically whether the Right Workbench is open or closed.
 */
export function resolveOverviewPresentation(options: {
  overviewOpen: boolean;
}): OverviewPresentation {
  return options.overviewOpen ? "popover" : "closed";
}

export function toggleOverviewState(state: OverviewToggleState): OverviewToggleState {
  return { overviewOpen: !state.overviewOpen };
}

export function dismissOverviewState(state: OverviewToggleState): OverviewToggleState {
  if (!state.overviewOpen) return state;
  return { overviewOpen: false };
}

export type OverviewScheduleInput = ScheduleTracking & {
  id: string;
  title: string;
  projectId?: string | null;
  sourceThreadId?: string | null;
  boundThreadId?: string | null;
  threadId?: string | null;
  paused: boolean;
  healthState: string;
  cancelled?: boolean;
  deleteRequested?: boolean;
  cadenceLabel?: string;
  activeRunStatus?: string | null;
};

export type OverviewScheduleItem = {
  completed?: boolean;
  unread?: boolean;
  id: string;
  title: string;
  cadenceLabel: string;
  threadBound: boolean;
  attention: boolean;
  running: boolean;
  paused: boolean;
  statusKind: "running" | "attention" | "paused" | "enabled";
};

export type OverviewScheduledSection = {
  visible: boolean;
  items: readonly OverviewScheduleItem[];
  allItems: readonly OverviewScheduleItem[];
  totalCount: number;
  hasMore: boolean;
  attentionCount: number;
};

export function filterContextualSchedules(options: {
  scheduledTasks: readonly OverviewScheduleInput[];
  currentProjectId: string | null | undefined;
  currentThreadId: string | null | undefined;
  limit?: number;
}): OverviewScheduledSection {
  const limit = options.limit ?? OVERVIEW_DEFAULT_VISIBLE_LIMIT;
  const projectId = options.currentProjectId ?? null;
  const threadId = options.currentThreadId ?? null;

  const matched: Array<{ item: OverviewScheduleItem; index: number }> = [];
  for (let i = 0; i < options.scheduledTasks.length; i++) {
    const task = options.scheduledTasks[i];
    if (task.cancelled || task.deleteRequested) continue;

    const boundThreadId = task.boundThreadId ?? task.threadId ?? null;
    const threadBound = Boolean(
      threadId && (task.sourceThreadId === threadId || boundThreadId === threadId),
    );
    const unread = hasUnreadProgress(task);
    const completed = task.completionState === "completed";
    const attention = unread || task.healthState !== "healthy";
    const inCurrentProject = Boolean(projectId && task.projectId === projectId);
    const projectRelevant = inCurrentProject && (!task.paused || attention || completed);

    if (projectId && task.projectId && !inCurrentProject) continue;
    if (!threadBound && !projectRelevant) continue;

    const running =
      task.activeRunStatus === "running" || task.activeRunStatus === "waitingForAgents";
    const statusKind: OverviewScheduleItem["statusKind"] = running
      ? "running"
      : attention
        ? "attention"
        : task.paused
          ? "paused"
          : "enabled";

    matched.push({
      index: i,
      item: {
        id: task.id,
        ...(completed ? {completed} : {}),
        ...(unread ? {unread} : {}),
        title: task.title.trim() || task.id,
        cadenceLabel: task.cadenceLabel ?? "",
        threadBound,
        attention,
        running,
        paused: task.paused,
        statusKind,
      },
    });
  }

  matched.sort((a, b) => {
    if (a.item.threadBound !== b.item.threadBound) return a.item.threadBound ? -1 : 1;
    if (a.item.running !== b.item.running) return a.item.running ? -1 : 1;
    if (a.item.attention !== b.item.attention) return a.item.attention ? -1 : 1;
    if (a.item.paused !== b.item.paused) return a.item.paused ? 1 : -1;
    return a.index - b.index;
  });

  const allItems = matched.map((entry) => entry.item);
  const attentionCount = allItems.reduce((sum, item) => sum + (item.attention ? 1 : 0), 0);

  return {
    visible: allItems.length > 0,
    items: allItems.slice(0, limit),
    allItems,
    totalCount: allItems.length,
    hasMore: allItems.length > limit,
    attentionCount,
  };
}

export type OverviewSwarmMemberInput = {
  memberId: string;
  role?: string | null;
  state: string;
};

export type OverviewSwarmAskInput = {
  askId: string;
  summary: string;
  targetMemberId?: string | null;
};

export type OverviewSwarmStateInput = {
  status?: string;
  members?: readonly OverviewSwarmMemberInput[];
  openAsks?: readonly OverviewSwarmAskInput[];
};

export type OverviewBackgroundItem = {
  id: string;
  kind: "swarm_member" | "swarm_ask" | "turn" | "terminal";
  title: string;
  detail?: string;
  running: boolean;
  attention: boolean;
  statusLabel: string;
  memberId?: string;
};

export type OverviewBackgroundSection = {
  visible: boolean;
  items: readonly OverviewBackgroundItem[];
  allItems: readonly OverviewBackgroundItem[];
  totalCount: number;
  runningCount: number;
  attentionCount: number;
  hasMore: boolean;
};

export function projectContextualBackgroundTasks(options: {
  swarmState?: OverviewSwarmStateInput | null;
  turnActive?: boolean;
  turnLabel?: string;
  terminalRunningCount?: number;
  expanded?: boolean;
  limit?: number;
}): OverviewBackgroundSection {
  const limit = options.limit ?? OVERVIEW_DEFAULT_VISIBLE_LIMIT;
  const collected: Array<{ item: OverviewBackgroundItem; index: number }> = [];
  let seq = 0;

  const swarm = options.swarmState;
  const swarmLive = Boolean(swarm && (swarm.status === "open" || swarm.status === "closing"));

  if (swarmLive && swarm?.openAsks) {
    for (const ask of swarm.openAsks) {
      collected.push({
        index: seq++,
        item: {
          id: `swarm-ask:${ask.askId}`,
          kind: "swarm_ask",
          title: ask.summary.trim() || "Swarm question",
          detail: ask.targetMemberId ?? undefined,
          running: false,
          attention: true,
          statusLabel: "Needs you",
          memberId: ask.targetMemberId ?? undefined,
        },
      });
    }
  }

  if (swarmLive && swarm?.members) {
    for (const member of swarm.members) {
      if (member.state === "retired") continue;
      const running = member.state === "working" || member.state === "starting";
      const attention = member.state === "blocked";
      collected.push({
        index: seq++,
        item: {
          id: `swarm-member:${member.memberId}`,
          kind: "swarm_member",
          title: member.memberId,
          detail: member.role ?? undefined,
          running,
          attention,
          statusLabel: running ? "Working" : attention ? "Blocked" : member.state,
          memberId: member.memberId,
        },
      });
    }
  }

  if (options.turnActive) {
    collected.push({
      index: seq++,
      item: {
        id: "active-turn",
        kind: "turn",
        title: options.turnLabel?.trim() || "Active turn",
        running: true,
        attention: false,
        statusLabel: "Running",
      },
    });
  }

  const runningTerminals = options.terminalRunningCount ?? 0;
  if (runningTerminals > 0) {
    collected.push({
      index: seq++,
      item: {
        id: "active-terminal",
        kind: "terminal",
        title: runningTerminals === 1 ? "Terminal session" : `${runningTerminals} terminal sessions`,
        running: true,
        attention: false,
        statusLabel: "Running",
      },
    });
  }

  collected.sort((a, b) => {
    if (a.item.running !== b.item.running) return a.item.running ? -1 : 1;
    if (a.item.attention !== b.item.attention) return a.item.attention ? -1 : 1;
    return a.index - b.index;
  });

  const allItems = collected.map((entry) => entry.item);
  const runningCount = allItems.reduce((sum, item) => sum + (item.running ? 1 : 0), 0);
  const attentionCount = allItems.reduce((sum, item) => sum + (item.attention ? 1 : 0), 0);
  const visibleItems = options.expanded ? allItems : allItems.slice(0, limit);

  return {
    visible: allItems.length > 0,
    items: visibleItems,
    allItems,
    totalCount: allItems.length,
    runningCount,
    attentionCount,
    hasMore: !options.expanded && allItems.length > limit,
  };
}

export function shouldShowOverviewAttentionDot(options: {
  overviewOpen: boolean;
  overviewPresentation?: OverviewPresentation;
  swarmOpenAsks: number;
  swarmRunning: boolean;
  contextualSchedulesAttention: number | boolean;
}): boolean {
  const isVisible =
    options.overviewPresentation !== undefined
      ? options.overviewPresentation !== "closed"
      : options.overviewOpen;
  if (isVisible) return false;
  const hasScheduleAttention =
    typeof options.contextualSchedulesAttention === "number"
      ? options.contextualSchedulesAttention > 0
      : options.contextualSchedulesAttention;
  return options.swarmOpenAsks > 0 || options.swarmRunning || hasScheduleAttention;
}

export type OverviewDiffTurnInput = {
  additions?: number;
  deletions?: number;
  fileCount?: number;
  hasChanges?: boolean;
};

export type OverviewDiffSummary = {
  additions: number;
  deletions: number;
  changedFiles: number;
  changedTurns: number;
};

export function summarizeOverviewDiff(
  turns: readonly OverviewDiffTurnInput[],
): OverviewDiffSummary {
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  let changedTurns = 0;
  for (const turn of turns) {
    const add = typeof turn.additions === "number" && turn.additions > 0 ? turn.additions : 0;
    const del = typeof turn.deletions === "number" && turn.deletions > 0 ? turn.deletions : 0;
    const files = typeof turn.fileCount === "number" && turn.fileCount > 0 ? turn.fileCount : 0;
    additions += add;
    deletions += del;
    changedFiles += files;
    if (turn.hasChanges === true || add > 0 || del > 0 || files > 0) {
      changedTurns += 1;
    }
  }
  return { additions, deletions, changedFiles, changedTurns };
}

export type OverviewWorktreeInput = {
  projectId?: string | null;
  logicalProjectId?: string | null;
  kind?: string | null;
  workspace?: string | null;
  name?: string | null;
  branch?: string | null;
  worktreeBranch?: string | null;
};

export type OverviewWorktreeChip = {
  branchLabel: string;
};

export function resolveOverviewWorktreeChip(
  project: OverviewWorktreeInput | null | undefined,
  swarmWorktreeRef?: string | null,
): OverviewWorktreeChip | null {
  const ref = swarmWorktreeRef?.trim();
  const isWorktreeProject = Boolean(
    project &&
      (project.kind === "worktree" ||
        (project.logicalProjectId &&
          project.projectId &&
          project.logicalProjectId !== project.projectId)),
  );
  if (!ref && !isWorktreeProject) return null;
  const branch =
    ref ||
    project?.worktreeBranch?.trim() ||
    project?.branch?.trim() ||
    project?.workspace?.split("/").filter(Boolean).pop() ||
    project?.name?.trim() ||
    "worktree";
  return { branchLabel: branch };
}
