import { expect, open, test, type LayoutTreeNode } from "nsh/test";

const firstText = (app: { texts(selector?: string | null): string[] }, selector: string) =>
  app.texts(selector).join(" ");

function flattenLayout(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((node) => [node, ...flattenLayout(node.children)]);
}

test("Option A: calm 2-icon main top-right, floating in-conversation Overview popover (zero layout shift), Esc & click-outside dismiss, and unconditional BrowserSlot keep-alive", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Main title bar stays ultra-calm: only Workbench toggle + More (no terminal.toggle, Overview is inside conversation canvas).
  expect(app.count("id:workbench.toggle")).toBe(1);
  expect(app.count("id:workspace.more")).toBe(1);
  expect(app.count("id:terminal.toggle")).toBe(0);
  expect(app.count("id:overview.toggle")).toBe(1);
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Floating Overview pill sits inside the conversation canvas below the 46pt title bar.
  const titleBar = app.layout("id:workspace.titlebar")!;
  const pill = app.layout("id:overview.toggle")!;
  expect(pill.y).toBeGreaterThanOrEqual(titleBar.y + titleBar.height);

  // Capture chat width before opening popover to assert ZERO layout shift.
  const chatWidthBefore = app.layout("id:chat.list")!.width;

  // Toggle Overview via keyboard shortcut ⌘⌥O -> opens 320px floating AGY popover card with ZERO layout shift!
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  expect(app.count("id:overview.overlay")).toBe(1);
  expect(app.count("id:overview.backdrop")).toBe(0);
  const popoverFrame = app.layout("id:overview.popover")!;
  expect(popoverFrame.width).toBe(320);
  expect(popoverFrame.height).toBeLessThan(600);
  expect(app.layout("id:chat.list")!.width).toBe(chatWidthBefore);
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);

  // Empty = Hidden: 0 schedules, 0 background tasks, no worktree -> lower sections completely absent.
  expect(app.count("id:overview.worktree")).toBe(0);
  expect(app.count("id:overview.section.schedules")).toBe(0);
  expect(app.count("id:overview.section.background")).toBe(0);

  // Launching Changes from Overview opens Right Workbench on Changes tab, dismisses popover, and hides floating Overview pill.
  await app.press("id:overview.row.changes");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:review.pane");
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:overview.toggle")).toBe(0);

  // While Right Workbench is open, ⌘⌥O still opens floating popover via anchor fallback with ZERO layout shift!
  const chatWidthWithWorkbench = app.layout("id:chat.list")!.width;
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  expect(app.layout("id:overview.popover")!.width).toBe(320);
  expect(app.layout("id:chat.list")!.width).toBe(chatWidthWithWorkbench);

  // Escape dismisses popover cleanly while keeping Right Workbench open.
  await app.keyboard.press("escape");
  await app.waitFor("id:overview.popover", { state: "gone" });
  expect(app.count("id:workbench.tabbar")).toBe(1);
  expect(app.count("id:overview.toggle")).toBe(0);

  // Opening popover via ⌘⌥O and launching Explorer auto-dismisses popover and switches Workbench to Explorer.
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  await app.press("id:overview.row.files");
  await app.waitFor("id:overview.popover", { state: "gone" });
  await app.waitFor("id:files.pane");

  // Opening popover via ⌘⌥O and launching Browser mounts BrowserSlot once and opens Browser tab.
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  await app.press("id:overview.row.browser");
  await app.waitFor("id:overview.popover", { state: "gone" });
  await app.waitFor("id:browser.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("browser.mount"));

  // Closing Right Workbench keeps Overview closed and restores the floating Overview pill immediately.
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:overview.toggle")).toBe(1);

  // Re-opening Browser from Overview popover and closing again must NOT remount BrowserSlot (still 1 mount!).
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.press("id:overview.row.browser");
  await app.waitFor("id:browser.pane");
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });

  // Verify BrowserSlot remained mounted with exactly 1 mount across all Overview + Workbench transitions.
  const browserMounts = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry === "browser.mount").length;
  expect(browserMounts).toBe(1);

  // ⌘⇧B toggles Right Workbench cleanly.
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:workbench.tabbar");
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });

  // Click-outside in the conversation canvas dismisses popover cleanly at narrow width too without swallowing the click.
  await app.setViewport(960, 900);
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.type("id:composer.input", "ok");
  await app.waitFor("id:overview.popover", { state: "gone" });
  expect(app.value("id:composer.input")).toBe("ok");
});

test("R1 P1-2: clicking sibling Right Workbench Explorer tab or top/side chrome dismisses Overview popover without blocking the next Composer click", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Open Changes in Right Workbench (hides floating pill), then open floating Overview popover via ⌘⌥O.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.press("id:overview.row.changes");
  await app.waitFor("id:review.pane");
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
  expect(app.count("id:overview.toggle")).toBe(0);

  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");

  // Directly click the sibling Explorer tab inside Right Workbench -> Overview MUST dismiss AND Explorer MUST activate!
  await app.press("id:workbench.tab.files");
  await app.waitFor("id:overview.popover", { state: "gone" });
  await app.waitFor("id:files.pane");
  expect(app.accessibility("id:workbench.tab.files")?.selected).toBe(true);

  // Next Composer interaction must NOT be blocked by any lingering backdrop.
  await app.type("id:composer.input", "after-tab-click");
  expect(app.value("id:composer.input")).toBe("after-tab-click");

  // Clicking Pin inside Right Workbench while Overview is open also dismisses Overview and toggles Pin.
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  await app.press("id:workbench.action.pin");
  await app.waitFor("id:overview.popover", { state: "gone" });
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);

  // Clicking the active Sidebar thread while Overview is open dismisses Overview cleanly too.
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitFor("id:overview.popover", { state: "gone" });
});

test("Overview popover populated sections cap at 4 + See all, show worktree badge, attention dot, Swarm launcher, and route to Tasks & Swarm", async () => {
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

  // Attention dot shows on floating overview.toggle pill while Overview is closed and Swarm is active!
  await app.waitFor("id:overview.toggle.attention");

  // Open Overview popover -> attention dot hides; Worktree, Swarm launcher, Schedules, and Background Tasks appear.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.waitFor("id:overview.section.schedules");
  await app.waitFor("id:overview.section.background");
  await app.waitFor("id:overview.worktree");
  await app.waitFor("id:overview.row.swarm");
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Worktree badge is visible for non-primary worktree checkout.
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

  // Clicking a Swarm background row opens Right Workbench Swarm tab and dismisses popover.
  await app.press("id:overview.bg.swarm-member:worker-1");
  await app.waitFor("id:workbench.tabbar");
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);

  // Re-open Overview popover via ⌘⌥O while Right Workbench is open and click All Automations -> opens ScheduledTasksWorkspace and hides Overview pill on non-chat view!
  expect(app.count("id:overview.toggle")).toBe(0);
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.schedules.all");
  await app.press("id:overview.schedules.all");
  await app.waitFor("id:native.tasks.root");
  expect(app.count("id:overview.toggle")).toBe(0);
});

test("Right Workbench keep-alive TerminalPane survives tab switches and Workbench collapse, supports ⌘J, and cleans up on thread switch or last-tab close", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Open Overview and launch Terminal -> opens Right Workbench directly to Terminal tab!
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.press("id:overview.row.terminal");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:terminal.pane");
  expect(app.accessibility("id:workbench.tab.terminal")?.selected).toBe(true);
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:1:thread-chrome"));

  // Terminal pane lives inside inspector.root (no separate bottom terminal.dock).
  expect(app.count("id:terminal.dock")).toBe(0);
  const inspector = app.layout("id:inspector.root")!;
  const terminalFrame = app.layout("id:terminal.pane")!;
  expect(terminalFrame.x).toBeGreaterThanOrEqual(inspector.x - 1);

  // Overview Terminal row displays live tab count badge once mounted (opened via ⌘⌥O while pill is hidden).
  expect(app.count("id:overview.toggle")).toBe(0);
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.row.terminal.badge");
  expect(firstText(app, "id:overview.row.terminal.badge")).toContain("1");
  await app.keyboard.press("escape");
  await app.waitFor("id:overview.popover", { state: "gone" });

  // Switch Right Workbench tab Terminal -> Explorer -> Terminal: PTY stays mounted with ZERO stop or second start!
  await app.press("id:workbench.tab.files");
  await app.waitFor("id:files.pane");
  expect(flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane")).toBe(true);
  expect(firstText(app, "id:probe.events").includes("term.stop:1")).toBe(false);

  // Collapse Right Workbench -> TerminalPane STILL stays mounted with ZERO PTY stop!
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  expect(flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane")).toBe(true);
  expect(firstText(app, "id:probe.events").includes("term.stop:1")).toBe(false);

  // Re-open directly via ⌘J -> Right Workbench opens to Terminal tab with the EXACT same PTY (still 1 start!).
  await app.keyboard.press("mod+j");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.statusDot");
  expect(app.accessibility("id:workbench.tab.terminal")?.selected).toBe(true);
  const startCountAfterReopen = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry.startsWith("term.start:")).length;
  expect(startCountAfterReopen).toBe(1);

  // R1 P1-1: Pin dock, move focus to Composer, then press ⌘J -> dock stays open & pinned, Terminal receives focus, still 1 PTY start!
  await app.press("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);
  await app.type("id:composer.input", "draft");
  expect(app.value("id:composer.input")).toBe("draft");

  await app.keyboard.press("mod+j");
  expect(app.count("id:workbench.tabbar")).toBe(1);
  expect(app.count("id:terminal.pane")).toBe(1);
  expect(app.accessibility("id:workbench.tab.terminal")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);
  expect(
    firstText(app, "id:probe.events")
      .split(",")
      .filter((entry) => entry.startsWith("term.start:")).length,
  ).toBe(1);
  expect(firstText(app, "id:probe.events").includes("term.stop:1")).toBe(false);

  // Verify keyboard focus actually returned to Terminal (not Composer): pressing 'x' writes to PTY 1 and leaves Composer untouched.
  await app.keyboard.press("x");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.write:1:x"));
  expect(app.value("id:composer.input")).toBe("draft");

  // Collapse Right Workbench cleanly via ⌘⇧B, then switch thread -> hidden PTY cleans up cleanly and does NOT start on new thread!
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  await app.press("id:sidebar.thread/proj-areal/thread-review");
  await app.waitUntil(() => !flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane"));
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.stop:1"));
  const startsAfterThreadSwitch = firstText(app, "id:probe.events")
    .split(",")
    .filter((entry) => entry.startsWith("term.start:")).length;
  expect(startsAfterThreadSwitch).toBe(1);

  // Re-open terminal on new thread via ⌘J, then close last tab inside TerminalPane -> unmounts & stops PTY cleanly!
  await app.keyboard.press("mod+j");
  await app.waitFor("id:terminal.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:2:thread-review"));
  await app.press("id:terminal.close");
  await app.waitUntil(() => !flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane"));
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.stop:2"));
  expect(app.count("id:workbench.tabbar")).toBe(0);
});

test("P1-1: live schedules.subscribe updates closed-state attention dot without Swarm/Tasks and updates open Overview popover rows live", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "schedule-live" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // schedules.subscribe must be active immediately on connected session even while Overview is closed and Tasks was never opened!
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("sched.sub:sub-ov-1"));
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:native.tasks.root")).toBe(0);
  expect(app.count("id:overview.toggle.attention")).toBe(0);

  // Pushed schedule failure (delivered ONLY because schedules.subscribe is active) lights closed-state attention dot without Swarm!
  await app.press("id:probe.sched.fail");
  await app.waitFor("id:overview.toggle.attention");
  expect(app.count("id:overview.popover")).toBe(0);

  // Pushed recovery clears closed-state attention dot cleanly while Overview stays closed.
  await app.press("id:probe.sched.recover");
  await app.waitFor("id:overview.toggle.attention", { state: "gone" });
  expect(app.count("id:overview.popover")).toBe(0);

  // Open Overview popover -> shows initial healthy schedule row.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.waitFor("id:overview.section.schedules");
  expect(firstText(app, "id:overview.schedules.count")).toBe("1");
  expect(app.count("id:overview.schedule.sched-live.status.enabled")).toBe(1);

  // While Overview popover remains open (no close/reopen!), pushed transitions update rows & statuses live.
  await app.keyboard.press("mod+shift+1");
  await app.waitFor("id:overview.schedule.sched-live.status.running");
  await app.waitFor("id:overview.schedule.sched-added");
  expect(firstText(app, "id:overview.schedules.count")).toBe("2");
  expect(app.count("id:overview.schedule.sched-added.status.attention")).toBe(1);

  await app.keyboard.press("mod+shift+2");
  await app.waitFor("id:overview.schedule.sched-live.status.attention");
  expect(app.count("id:overview.schedule.sched-added")).toBe(0);
  expect(firstText(app, "id:overview.schedules.count")).toBe("1");
  expect(app.count("id:overview.popover")).toBe(1);
});

test("R1 P1-3: closed Overview pill shows initial +42 / -9 workspace delta and refreshes to +55 / -12 on turn completion while both Overview and Changes remain closed", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Both Overview popover and Right Workbench Changes are closed -> closed pill MUST still display initial +42 / -9!
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:workbench.tabbar")).toBe(0);
  expect(app.count("id:review.pane")).toBe(0);
  await app.waitFor("id:overview.toggle.diff");
  expect(firstText(app, "id:overview.toggle.diff")).toContain("+42");
  expect(firstText(app, "id:overview.toggle.diff")).toContain("-9");

  // Simulate an edit/turn completion updating workspace diff to +55 / -12 while BOTH panels remain closed!
  await app.press("id:probe.turn.complete");
  expect(app.count("id:overview.popover")).toBe(0);
  expect(app.count("id:workbench.tabbar")).toBe(0);
  await app.waitUntil(() => firstText(app, "id:overview.toggle.diff").includes("+55"));
  expect(firstText(app, "id:overview.toggle.diff")).toContain("-12");

  // Opening Overview now shows the matching +55 / -12 stats on row.changes too.
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  await app.waitFor("id:overview.row.changes.stats");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("+55");
  expect(firstText(app, "id:overview.row.changes.stats")).toContain("-12");
  await app.keyboard.press("escape");
  await app.waitFor("id:overview.popover", { state: "gone" });

  // Switch to clean target thread while both panels remain closed -> badge clears cleanly without stale stats!
  await app.press("id:sidebar.thread/proj-areal/thread-review");
  await app.waitFor("id:overview.toggle.diff", { state: "gone" });
  expect(app.count("id:overview.popover")).toBe(0);

  // Switch back to dirty thread while both panels remain closed -> closed pill restores +55 / -12 BEFORE opening Overview!
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitUntil(() => firstText(app, "id:overview.toggle.diff").includes("+55"));
  expect(firstText(app, "id:overview.toggle.diff")).toContain("-12");
  expect(app.count("id:overview.popover")).toBe(0);
});

test("Stage 3B P1-1: pinned Terminal mounts & renders immediately after cross-project draft graduation (zero blank pane)", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // Open Terminal in Right Dock on proj-areal and pin the dock.
  await app.keyboard.press("mod+j");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:terminal.pane");
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:1:thread-chrome"));
  await app.press("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);

  // Enter cross-project draft in proj-design -> old project PTY unmounts cleanly while dock pin stays armed.
  await app.press("id:sidebar.projectNew/proj-design");
  await app.waitFor("id:draft.composer.view");
  await app.waitFor("id:draft.composer.input");
  expect(app.count("id:workbench.tabbar")).toBe(0);
  await app.waitUntil(() => !flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane"));
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.stop:1"));

  // Graduate draft into a live thread -> TerminalPane MUST mount & render immediately without tab switching!
  await app.type("id:draft.composer.input", "Graduate into live thread");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.composer.view", { state: "gone" });

  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.statusDot");
  expect(app.accessibility("id:workbench.tab.terminal")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);
  const paneFrame = app.layout("id:terminal.pane")!;
  expect(paneFrame.width).toBeGreaterThan(100);
  expect(paneFrame.height).toBeGreaterThan(100);
  await app.waitUntil(() => firstText(app, "id:probe.events").includes("term.start:2:thread-created-1"));

  // Keep-alive still holds after graduation: switching Terminal -> Explorer -> Terminal does not stop/restart PTY 2!
  await app.press("id:workbench.tab.files");
  await app.waitFor("id:files.pane");
  expect(flattenLayout(app.layoutTree()).some((node) => node.testID === "terminal.pane")).toBe(true);
  expect(firstText(app, "id:probe.events").includes("term.stop:2")).toBe(false);
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  expect(
    firstText(app, "id:probe.events")
      .split(",")
      .filter((entry) => entry.startsWith("term.start:")).length,
  ).toBe(2);
});

test("Stage 3B P1-2: floating Overview pill is visible when Right Dock is closed, hides cleanly when Right Dock opens, and reappears immediately on close", async () => {
  const app = await open("./OverviewHubProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "empty" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/u1") === 1);

  // Right Dock closed -> floating Overview pill is visible with live workspace diff badge.
  expect(app.count("id:workbench.tabbar")).toBe(0);
  expect(app.count("id:overview.toggle")).toBe(1);
  await app.waitFor("id:overview.toggle.diff");

  // Open Right Dock -> floating Overview pill hides cleanly so it never overlaps the top-right user bubble.
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tabbar");
  expect(app.count("id:overview.toggle")).toBe(0);
  expect(flattenLayout(app.layoutTree()).some((node) => node.testID === "overview.toggle")).toBe(false);

  // Pill stays hidden across Right Dock tabs (Changes, Terminal, Explorer).
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.pane");
  expect(app.count("id:overview.toggle")).toBe(0);
  await app.press("id:workbench.tab.terminal");
  await app.waitFor("id:terminal.pane");
  expect(app.count("id:overview.toggle")).toBe(0);

  // ⌘⌥O still opens/toggles Overview popover gracefully while Right Dock is open and pill is hidden.
  const chatWidth = app.layout("id:chat.list")!.width;
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover");
  await app.waitFor("id:overview.row.changes.stats");
  const popover = app.layout("id:overview.popover")!;
  expect(popover.width).toBe(320);
  expect(popover.clipped).toBe(false);
  expect(app.layout("id:chat.list")!.width).toBe(chatWidth);
  await app.keyboard.press("mod+alt+o");
  await app.waitFor("id:overview.popover", { state: "gone" });
  expect(app.count("id:overview.toggle")).toBe(0);

  // Close Right Dock -> floating Overview pill reappears immediately!
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  await app.waitFor("id:overview.toggle");
  expect(app.count("id:overview.toggle")).toBe(1);
  const pill = app.layout("id:overview.toggle")!;
  await app.press("id:overview.toggle");
  await app.waitFor("id:overview.popover");
  expect(app.layout("id:overview.popover")!.y).toBeGreaterThanOrEqual(pill.y + pill.height);
});
