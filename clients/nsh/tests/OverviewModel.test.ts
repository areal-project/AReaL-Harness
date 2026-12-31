import { expect, test } from "nsh/test";
import {
  OVERVIEW_MIN_CHAT_WIDTH,
  OVERVIEW_PANEL_WIDTH,
  canDockOverviewGutter,
  dismissOverviewOverlayState,
  filterContextualSchedules,
  projectContextualBackgroundTasks,
  resolveOverviewPresentation,
  resolveOverviewWorktreeChip,
  shouldShowOverviewAttentionDot,
  summarizeOverviewDiff,
  toggleOverviewState,
} from "../features/overview/model";

test("resolveOverviewPresentation switches between closed, gutter, and overlay across breakpoints and workbench state", () => {
  expect(OVERVIEW_MIN_CHAT_WIDTH + OVERVIEW_PANEL_WIDTH).toBe(832);

  // Single-boolean callers
  expect(
    resolveOverviewPresentation({
      overviewOpen: false,
      inspectorVisible: false,
      availableChatAndOverviewWidth: 1000,
    }),
  ).toBe("closed");

  expect(
    resolveOverviewPresentation({
      overviewOpen: true,
      inspectorVisible: false,
      availableChatAndOverviewWidth: 832,
    }),
  ).toBe("gutter");

  expect(
    resolveOverviewPresentation({
      overviewOpen: true,
      inspectorVisible: false,
      availableChatAndOverviewWidth: 831,
    }),
  ).toBe("overlay");

  expect(
    resolveOverviewPresentation({
      overviewOpen: true,
      inspectorVisible: true,
      availableChatAndOverviewWidth: 1200,
    }),
  ).toBe("overlay");

  expect(
    canDockOverviewGutter({
      inspectorVisible: false,
      availableChatAndOverviewWidth: 832,
    }),
  ).toBe(true);
  expect(
    canDockOverviewGutter({
      inspectorVisible: true,
      availableChatAndOverviewWidth: 1200,
    }),
  ).toBe(false);
});

test("two-boolean resident vs transient overlay state preserves resident overviewOpen across Workbench open/close", () => {
  const wideIdle = { inspectorVisible: false, availableChatAndOverviewWidth: 1000 };
  const wideWithWorkbench = { inspectorVisible: true, availableChatAndOverviewWidth: 1000 };
  const narrowIdle = { inspectorVisible: false, availableChatAndOverviewWidth: 700 };

  let state = { overviewOpen: false, overviewOverlayOpen: false };

  // Toggle open in wide idle -> resident overviewOpen = true, gutter docked
  state = toggleOverviewState(state, wideIdle);
  expect(state).toEqual({ overviewOpen: true, overviewOverlayOpen: false });
  expect(resolveOverviewPresentation({ ...state, ...wideIdle })).toBe("gutter");

  // Open Right Workbench -> presentation collapses without mutating resident overviewOpen
  expect(resolveOverviewPresentation({ ...state, ...wideWithWorkbench })).toBe("closed");

  // Toggle overview while Right Workbench is open -> opens transient overlay only
  state = toggleOverviewState(state, wideWithWorkbench);
  expect(state).toEqual({ overviewOpen: true, overviewOverlayOpen: true });
  expect(resolveOverviewPresentation({ ...state, ...wideWithWorkbench })).toBe("overlay");

  // Escape / backdrop / tool launch dismisses transient overlay without clearing resident overviewOpen
  state = dismissOverviewOverlayState(state);
  expect(state).toEqual({ overviewOpen: true, overviewOverlayOpen: false });
  expect(resolveOverviewPresentation({ ...state, ...wideWithWorkbench })).toBe("closed");

  // Closing Right Workbench restores docked gutter Overview automatically
  expect(resolveOverviewPresentation({ ...state, ...wideIdle })).toBe("gutter");

  // Narrow viewport toggles transient overlay without clearing resident overviewOpen
  state = toggleOverviewState(state, narrowIdle);
  expect(state).toEqual({ overviewOpen: true, overviewOverlayOpen: true });
  expect(resolveOverviewPresentation({ ...state, ...narrowIdle })).toBe("overlay");
  state = dismissOverviewOverlayState(state);
  expect(state).toEqual({ overviewOpen: true, overviewOverlayOpen: false });
  expect(resolveOverviewPresentation({ ...state, ...wideIdle })).toBe("gutter");
});

test("filterContextualSchedules hides when empty, prioritizes thread-bound, filters project relevance, and caps at 4", () => {
  const empty = filterContextualSchedules({
    scheduledTasks: [],
    currentProjectId: "proj-a",
    currentThreadId: "thread-1",
  });
  expect(empty.visible).toBe(false);
  expect(empty.items).toEqual([]);
  expect(empty.totalCount).toBe(0);

  const section = filterContextualSchedules({
    currentProjectId: "proj-a",
    currentThreadId: "thread-1",
    scheduledTasks: [
      // Healthy paused task in current project (not thread-bound) -> excluded
      { id: "paused-healthy", title: "Paused Healthy", projectId: "proj-a", paused: true, healthState: "healthy" },
      // Other project -> excluded
      { id: "other-proj", title: "Other Project", projectId: "proj-b", paused: false, healthState: "healthy" },
      // Cancelled task -> excluded
      { id: "cancelled", title: "Cancelled", projectId: "proj-a", sourceThreadId: "thread-1", paused: false, healthState: "healthy", cancelled: true },
      // Active project tasks
      { id: "proj-active-1", title: "Project Active 1", projectId: "proj-a", paused: false, healthState: "healthy" },
      { id: "proj-attn", title: "Project Attention", projectId: "proj-a", paused: true, healthState: "attention" },
      { id: "proj-active-2", title: "Project Active 2", projectId: "proj-a", paused: false, healthState: "healthy" },
      { id: "proj-active-3", title: "Project Active 3", projectId: "proj-a", paused: false, healthState: "healthy" },
      // Thread-bound tasks (must sort before project-only tasks)
      { id: "thread-bound", title: "Thread Bound", projectId: "proj-a", boundThreadId: "thread-1", paused: true, healthState: "healthy" },
      { id: "thread-source", title: "Thread Source", projectId: "proj-a", sourceThreadId: "thread-1", paused: false, healthState: "healthy" },
    ],
  });

  expect(section.visible).toBe(true);
  expect(section.totalCount).toBe(6);
  expect(section.hasMore).toBe(true);
  expect(section.attentionCount).toBe(1);
  expect(section.items.map((item) => item.id)).toEqual([
    "thread-source",
    "thread-bound",
    "proj-attn",
    "proj-active-1",
  ]);
});

test("projectContextualBackgroundTasks hides when empty, sorts running first, and supports 4-item cap + expansion", () => {
  const empty = projectContextualBackgroundTasks({
    swarmState: null,
    turnActive: false,
    terminalRunningCount: 0,
  });
  expect(empty.visible).toBe(false);
  expect(empty.totalCount).toBe(0);

  // Closed swarm contributes nothing
  const closedSwarm = projectContextualBackgroundTasks({
    swarmState: {
      status: "closed",
      members: [{ memberId: "worker-1", state: "working" }],
      openAsks: [{ askId: "a1", summary: "Stale ask" }],
    },
  });
  expect(closedSwarm.visible).toBe(false);

  const populatedInput = {
    swarmState: {
      status: "open",
      members: [
        { memberId: "worker-wait-1", state: "waiting" },
        { memberId: "worker-retired", state: "retired" },
        { memberId: "worker-run", state: "working" },
        { memberId: "worker-blocked", state: "blocked" },
        { memberId: "worker-wait-2", state: "waiting" },
      ],
      openAsks: [{ askId: "ask-1", summary: "Approve deployment?", targetMemberId: "worker-blocked" }],
    },
    turnActive: true,
    terminalRunningCount: 2,
  };

  const collapsed = projectContextualBackgroundTasks({ ...populatedInput, expanded: false });
  expect(collapsed.visible).toBe(true);
  expect(collapsed.totalCount).toBe(7); // 1 ask + 4 non-retired members + 1 turn + 1 terminal
  expect(collapsed.runningCount).toBe(3); // worker-run + active-turn + active-terminal
  expect(collapsed.attentionCount).toBe(2); // ask-1 + worker-blocked
  expect(collapsed.hasMore).toBe(true);
  expect(collapsed.items.length).toBe(4);
  // First 3 must be running items, 4th is first attention item
  expect(collapsed.items.slice(0, 3).every((item) => item.running)).toBe(true);
  expect(collapsed.items[3].attention).toBe(true);

  const expanded = projectContextualBackgroundTasks({ ...populatedInput, expanded: true });
  expect(expanded.hasMore).toBe(false);
  expect(expanded.items.length).toBe(7);
});

test("shouldShowOverviewAttentionDot only fires when Overview is closed and actionable activity exists", () => {
  expect(
    shouldShowOverviewAttentionDot({
      overviewOpen: false,
      swarmOpenAsks: 0,
      swarmRunning: false,
      contextualSchedulesAttention: 0,
    }),
  ).toBe(false);

  expect(
    shouldShowOverviewAttentionDot({
      overviewOpen: false,
      swarmOpenAsks: 1,
      swarmRunning: false,
      contextualSchedulesAttention: false,
    }),
  ).toBe(true);

  expect(
    shouldShowOverviewAttentionDot({
      overviewOpen: true,
      swarmOpenAsks: 2,
      swarmRunning: true,
      contextualSchedulesAttention: true,
    }),
  ).toBe(false);

  // Resident overviewOpen=true but hidden behind open Right Workbench (presentation="closed") -> dot shows!
  expect(
    shouldShowOverviewAttentionDot({
      overviewOpen: true,
      overviewPresentation: "closed",
      swarmOpenAsks: 0,
      swarmRunning: true,
      contextualSchedulesAttention: 0,
    }),
  ).toBe(true);
});

test("summarizeOverviewDiff and resolveOverviewWorktreeChip project review stats and worktree metadata", () => {
  expect(
    summarizeOverviewDiff([
      { additions: 12, deletions: 3, fileCount: 2, hasChanges: true },
      { additions: 5, deletions: 1, fileCount: 1 },
      { hasChanges: false },
    ]),
  ).toEqual({
    additions: 17,
    deletions: 4,
    changedFiles: 3,
    changedTurns: 2,
  });

  expect(resolveOverviewWorktreeChip({ projectId: "p1", logicalProjectId: "p1", kind: "local" })).toBeNull();
  expect(
    resolveOverviewWorktreeChip({
      projectId: "wt-1",
      logicalProjectId: "p1",
      kind: "worktree",
      workspace: "/tmp/repo/feat-overview",
    }),
  ).toEqual({ branchLabel: "feat-overview" });
  expect(
    resolveOverviewWorktreeChip({ projectId: "p1" }, "feat/swarm-worker"),
  ).toEqual({ branchLabel: "feat/swarm-worker" });
});
