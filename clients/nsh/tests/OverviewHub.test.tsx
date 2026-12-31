import { expect, open, test, type LayoutTreeNode } from "nsh/test";

const firstText = (app: { texts(selector?: string | null): string[] }, selector: string) =>
  app.texts(selector).join(" ");

function flattenLayout(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((node) => [node, ...flattenLayout(node.children)]);
}

function findLayoutFrame(app: { layoutTree(): LayoutTreeNode[] }, testID: string) {
  return flattenLayout(app.layoutTree()).find((node) => node.testID === testID)?.frame ?? null;
}

test("Overview empty-hidden progressive disclosure, gutter vs overlay switching, resident restore on Workbench close, and BrowserSlot keep-alive", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  expect(app.count("id:overview.toggle")).toBe(1);
  expect(app.count("id:workbench.toggle")).toBe(1);
  expect(app.count("id:overview.panel")).toBe(0);
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Toggle Overview via keyboard shortcut ⌘⌥O -> opens docked 308pt gutter alongside Left Sidebar!
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.panel");
  expect(app.count("id:overview.overlay")).toBe(0);
  expect(app.layout("id:overview.panel")!.width).toBe(308);
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);

  // Empty = Hidden: 0 schedules and 0 background tasks -> lower sections completely absent.
  expect(app.count("id:overview.worktree")).toBe(0);
  expect(app.count("id:overview.section.schedules")).toBe(0);
  expect(app.count("id:overview.section.background")).toBe(0);

  // Launching Changes from Overview opens Right Workbench on Changes tab without clearing resident overviewOpen.
  await app.press("id:overview.row.changes");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:review.pane");
  expect(app.count("id:overview.panel")).toBe(0);

  // While Workbench is open, pressing overview.toggle opens transient overlay mode.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.overlay");
  expect(app.count("id:overview.backdrop")).toBe(1);

  // Escape dismisses transient overlay cleanly without mutating resident overviewOpen.
  await app.keyboard.press("escape");
  await app.waitFor("id:overview.overlay", { state: "gone" });
  expect(app.count("id:workbench.tabbar")).toBe(1);

  // Opening overlay again and launching Files auto-dismisses overlay and switches Workbench to Files.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.overlay");
  await app.press("id:overview.row.files");
  await app.waitFor("id:overview.overlay", { state: "gone" });
  await app.waitFor("id:files.pane");

  // Opening overlay again and launching Browser mounts BrowserSlot once and opens Browser tab.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.overlay");
  await app.press("id:overview.row.browser");
  await app.waitFor("id:overview.overlay", { state: "gone" });
  await app.waitFor("id:browser.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("browser.mount"));

  // Closing Right Workbench automatically restores resident docked gutter Overview!
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  await app.waitFor("id:overview.panel");
  expect(app.count("id:overview.overlay")).toBe(0);
  expect(app.layout("id:overview.panel")!.width).toBe(308);

  // Re-opening Browser from docked Overview and closing again must NOT remount BrowserSlot (still 1 mount!).
  await app.press("id:overview.row.browser");
  await app.waitFor("id:browser.pane");
  await app.press("id:workbench.close");
  await app.waitFor("id:overview.panel");

  // Verify BrowserSlot remained mounted with exactly 1 mount across all Overview + Workbench transitions.
  const browserMounts = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry === "browser.mount").length;
  expect(browserMounts).toBe(1);

  // Narrow viewport (< 832pt available after sidebar) transitions Overview to overlay mode on toggle.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.panel", { state: "gone" });
  await app.setViewport(960, 900);
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.overlay");
  // Click-outside backdrop dismisses overlay cleanly.
  await app.press("id:overview.backdrop");
  await app.waitFor("id:overview.overlay", { state: "gone" });
});

test("Overview populated sections cap at 4 + See all, show worktree chip, attention dot, and route to Tasks & Swarm", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "populated" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Attach Swarm via workbench Swarm tab first so live Swarm snapshot populates Background Tasks.
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.swarm");
  await app.press("id:workbench.tab.swarm");
  await app.waitFor("Open Swarm for this chat");
  await app.press("Open Swarm for this chat");
  await app.waitUntil(() => app.count("id:workbench.tab.swarm.badge") === 1);
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });

  // Attention dot shows on overview.toggle while Overview is closed and Swarm is active!
  await app.waitFor("id:overview.toggle.attention");

  // Open Overview in gutter mode -> attention dot hides; Worktree, Schedules, and Background Tasks appear.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.panel");
  await app.waitFor("id:overview.section.schedules");
  await app.waitFor("id:overview.section.background");
  await app.waitFor("id:overview.worktree");
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Worktree chip is visible for non-primary worktree checkout.
  expect(firstText(app, "id:overview.worktree")).toContain("feat/overview-hub");

  // Scheduled Tracking: 6 tasks -> capped at 4 visible + All Automations link.
  expect(firstText(app, "id:overview.schedules.count")).toBe("6");
  expect(app.count("id:overview.schedule.sched-1")).toBe(1);
  expect(app.count("id:overview.schedule.sched-2")).toBe(1);
  expect(app.count("id:overview.schedule.sched-3")).toBe(1);
  expect(app.count("id:overview.schedule.sched-4")).toBe(1);
  expect(app.count("id:overview.schedule.sched-5")).toBe(0);
  expect(app.count("id:overview.schedules.all")).toBe(1);

  // Background Tasks & Swarm: 6 items (5 members + 1 open ask) -> capped at 4 + See all!
  expect(firstText(app, "id:overview.bg.count")).toBe("6");
  expect(app.count("id:overview.bg.seeAll")).toBe(1);
  expect(app.count("id:overview.bg.swarm-member:worker-3")).toBe(0);

  // Expand See all -> shows remaining members; Show less collapses back.
  await app.press("id:overview.bg.seeAll");
  await app.waitFor("id:overview.bg.showLess");
  expect(app.count("id:overview.bg.swarm-member:worker-3")).toBe(1);
  await app.press("id:overview.bg.showLess");
  await app.waitFor("id:overview.bg.seeAll");
  expect(app.count("id:overview.bg.swarm-member:worker-3")).toBe(0);

  // Clicking a Swarm background row opens Right Workbench Swarm tab.
  await app.press("id:overview.bg.swarm-member:worker-1");
  await app.waitFor("id:workbench.tabbar");
  expect(app.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);

  // Closing Workbench restores resident Overview; clicking All Automations opens ScheduledTasksWorkspace.
  await app.press("id:workbench.close");
  await app.waitFor("id:overview.schedules.all");
  await app.press("id:overview.schedules.all");
  await app.waitFor("id:native.tasks.root");
});

test("Bottom TerminalPane stays mounted at height 0 across hide/show and cleans up on thread switch or last-tab close", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Open Overview and launch Terminal from Overview row.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.panel");
  await app.press("id:overview.row.terminal");
  await app.waitFor("id:terminal.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:1:thread-chrome"));
  expect(findLayoutFrame(app, "terminal.dock")?.height).toBe(224);

  // Overview Terminal row displays live tab count badge once mounted.
  await app.waitFor("id:overview.row.terminal.badge");
  expect(firstText(app, "id:overview.row.terminal.badge")).toContain("1");

  // Hide terminal dock via terminal.toggle -> TerminalPane stays mounted at height 0 with live session and ZERO PTY stop!
  await app.press("id:terminal.toggle");
  await app.waitUntil(() => findLayoutFrame(app, "terminal.dock")?.height === 0);
  expect(flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane")).toBe(true);
  expect(firstText(app, "id:probe.events").includes("term.stop:1")).toBe(false);
  expect(app.count("id:overview.row.terminal.badge")).toBe(1);

  // Re-open from Overview -> Terminal: instant show at 224pt with the EXACT same PTY (no second start!).
  await app.press("id:overview.row.terminal");
  await app.waitUntil(() => findLayoutFrame(app, "terminal.dock")?.height === 224);
  const startCountAfterReopen = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry.startsWith("term.start:")).length;
  expect(startCountAfterReopen).toBe(1);

  // Hide terminal again, then switch thread -> hidden PTY cleans up cleanly and does NOT start on new thread!
  await app.press("id:terminal.toggle");
  await app.waitUntil(() => findLayoutFrame(app, "terminal.dock")?.height === 0);
  await app.press("id:sidebar.thread/proj-areal/thread-review");
  await app.waitUntil(() => !flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane"));
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.stop:1"));
  const startsAfterThreadSwitch = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry.startsWith("term.start:")).length;
  expect(startsAfterThreadSwitch).toBe(1);

  // Re-open terminal on new thread, then close last tab inside TerminalPane -> unmounts & stops PTY cleanly!
  await app.press("id:terminal.toggle");
  await app.waitFor("id:terminal.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:2:thread-review"));
  await app.press("id:terminal.close");
  await app.waitUntil(() => !flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane"));
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.stop:2"));
});

test("P1-1: live schedules.subscribe updates closed-state attention dot without Swarm/Tasks and updates open OverviewPanel rows live", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "schedule-live" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // schedules.subscribe must be active immediately on connected session even while Overview is closed and Tasks was never opened!
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("sched.sub:sub-ov-1"));
  expect(app.count("id:overview.panel")).toBe(0);
  expect(app.count("id:native.tasks.root")).toBe(0);
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Pushed schedule failure (delivered ONLY because schedules.subscribe is active) lights closed-state attention dot without Swarm!
  await app.press("id:probe.sched.fail");
  await app.waitFor("id:overview.toggle.attention");
  expect(app.count("id:overview.panel")).toBe(0);

  // Pushed recovery clears closed-state attention dot cleanly while Overview stays closed.
  await app.press("id:probe.sched.recover");
  await app.waitFor("id:overview.toggle.attention", { state: "gone" });
  expect(app.count("id:overview.panel")).toBe(0);

  // Open OverviewPanel -> shows initial healthy schedule row.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.panel");
  await app.waitFor("id:overview.section.schedules");
  expect(firstText(app, "id:overview.schedules.count")).toBe("1");
  expect(app.count("id:overview.schedule.sched-live.status.enabled")).toBe(1);

  // While OverviewPanel remains open (no close/reopen!), pushed transitions update rows & statuses live.
  await app.press("id:probe.sched.running");
  await app.waitFor("id:overview.schedule.sched-live.status.running");
  await app.waitFor("id:overview.schedule.sched-added");
  expect(firstText(app, "id:overview.schedules.count")).toBe("2");
  expect(app.count("id:overview.schedule.sched-added.status.attention")).toBe(1);

  await app.press("id:probe.sched.fail");
  await app.waitFor("id:overview.schedule.sched-live.status.attention");
  expect(app.count("id:overview.schedule.sched-added")).toBe(0);
  expect(firstText(app, "id:overview.schedules.count")).toBe("1");
  expect(app.count("id:overview.panel")).toBe(1);
});

test("P1-2: overview.row.changes renders live +42 / -9 workspace diff badge, preserves/updates across Changes open/close, and clears on clean target switch", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Open Overview on initial active conversation (without ever opening Changes) -> renders +42 / -9 badge!
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.panel");
  await app.waitFor("id:overview.row.changes.stats");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("+42");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("-9");

  // Open Changes -> close Changes -> resident Overview restores and preserves +42 / -9 badge!
  await app.press("id:overview.row.changes");
  await app.waitFor("id:review.pane");
  await app.press("id:workbench.close");
  await app.waitFor("id:overview.panel");
  await app.waitFor("id:overview.row.changes.stats");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("+42");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("-9");

  // Open Changes, update workspace diff & refresh inside ReviewPane -> closing Changes reflects updated +55 / -12!
  await app.press("id:overview.row.changes");
  await app.waitFor("id:review.pane");
  await app.press("id:probe.review.update");
  await app.press("id:review.refresh");
  await app.press("id:workbench.close");
  await app.waitFor("id:overview.panel");
  await app.waitUntil(() => firstText(app, "id:overview.row.changes.stats").includes("+55"));
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("-12");

  // Switch to clean target thread -> badge clears cleanly without stale stats from previous conversation!
  await app.press("id:sidebar.thread/proj-areal/thread-review");
  await app.waitFor("id:overview.row.changes.stats", { state: "gone" });

  // Switch back to dirty thread -> live badge restores cleanly.
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitUntil(() => firstText(app, "id:overview.row.changes.stats").includes("+55"));
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("-12");
});
