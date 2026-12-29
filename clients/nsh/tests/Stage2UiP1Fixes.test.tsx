import { expect, open, test } from "nsh/test";

test("P1-1: right workbench 5-tab strip fits Swarm cleanly at 1440pt and keeps active Side Chat visible at 840pt", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "workbench-swarm" } },
  });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.swarm");

  // Switch to Browser (460pt default width) with 5 tabs including Swarm: Swarm MUST NOT clip!
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  const tabBar1440 = app.layout("id:workbench.tabbar")!;
  const expand1440 = app.layout("id:workbench.expand")!;
  const swarmTab = app.layout("id:workbench.tab.swarm")!;
  expect(swarmTab.hidden).toBe(false);
  expect(swarmTab.clipped).toBe(false);
  expect(swarmTab.width).toBeGreaterThanOrEqual(52);
  expect(swarmTab.x + swarmTab.width).toBeLessThanOrEqual(expand1440.x + 1);
  expect(swarmTab.x + swarmTab.width).toBeLessThanOrEqual(tabBar1440.x + tabBar1440.width);

  // Narrow 840×900 with active Side Chat: EVERY tab including Side Chat MUST stay inside tab bar bounds with zero clipping!
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.setViewport(840, 900);
  await app.waitUntil(() => (app.layout("id:inspector.root")?.width ?? 0) <= 270);

  const tabBar840 = app.layout("id:workbench.tabbar")!;
  const expand840 = app.layout("id:workbench.expand")!;
  for (const id of ["files", "changes", "browser", "side", "swarm"]) {
    const tab = app.layout(`id:workbench.tab.${id}`)!;
    expect(tab.hidden).toBe(false);
    expect(tab.clipped).toBe(false);
    expect(tab.width).toBeGreaterThanOrEqual(24);
    expect(tab.x).toBeGreaterThanOrEqual(tabBar840.x);
    expect(tab.x + tab.width).toBeLessThanOrEqual(expand840.x + 1);
  }
  expect(app.accessibility("id:workbench.tab.side")?.selected).toBe(true);
});

test("P1-1b: narrow SidePane recovery banner stacks cleanly without squishing text to narrow columns", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 260,
    height: 760,
    host: { params: { scene: "narrow-side-recovery" } },
  });
  await app.waitFor("id:side.recovery.banner");
  await app.waitFor("id:side.recovery.status");
  await app.waitFor("id:side.recovery.check");

  const banner = app.layout("id:side.recovery.banner")!;
  const status = app.layout("id:side.recovery.status")!;
  const check = app.layout("id:side.recovery.check")!;

  // Stacked vertical layout: status gets near-full banner width (>= 180pt) and sits above action buttons!
  expect(status.width).toBeGreaterThanOrEqual(180);
  expect(check.y).toBeGreaterThanOrEqual(status.y + status.height - 2);
  expect(banner.clipped).toBe(false);
});

test("P1-2: inherited history renders rich Markdown (not raw ### / [file](file)) and readable From <title>", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "fork-inherited-markdown" } },
  });
  await app.waitFor("id:chat.inherited.header");
  await app.waitFor("id:chat.inherited.body");
  await app.waitFor("id:chat.inherited.source");

  const allText = app.texts("id:chat.inherited.body").join("\n");
  // Raw Markdown tokens MUST NOT leak into rendered text
  expect(allText.includes("### Workspace overview")).toBe(false);
  expect(allText.includes("[README.md](README.md)")).toBe(false);
  expect(allText.includes("[orbit.ts](src/orbit.ts)")).toBe(false);
  expect(allText.includes("Workspace overview")).toBe(true);
  expect(allText.includes("README.md")).toBe(true);

  // Markdown TextView node MUST exist for the inherited assistant turn
  expect(app.count("id:chat.inherited.markdown.turn-origin-1.0")).toBe(1);

  // Origin badge MUST show readable parent title, NEVER collapsed "From …"
  const sourceText = app.texts("id:chat.inherited.source").join(" ").trim();
  expect(sourceText).not.toBe("From …");
  expect(sourceText).not.toBe("From ...");
  expect(sourceText).toContain("Review the Orbit workspace");
});

test("P1-3: sidebar keeps at most 1 selected thread across projects and 0 selected threads on New conversation", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "sidebar-selection" } },
  });
  await app.waitFor("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitFor("id:sidebar.thread/proj-harness-demo/thread-demo-1");

  const threadIds = [
    "proj-areal/thread-chrome",
    "proj-areal/thread-bench",
    "proj-harness-demo/thread-demo-1",
    "proj-harness-demo/thread-demo-2",
  ];
  const selectedIds = () =>
    threadIds.filter((id) => app.accessibility(`id:sidebar.thread/${id}`)?.selected === true);
  const actionMenuIds = () =>
    threadIds.filter((id) => app.count(`id:sidebar.actions/${id}`) > 0);

  // Initially strictly 1 selected thread
  expect(selectedIds()).toEqual(["proj-areal/thread-chrome"]);
  expect(actionMenuIds()).toEqual(["proj-areal/thread-chrome"]);

  // Switch to another project's thread -> strictly 1 selected thread & 1 action menu
  await app.press("id:sidebar.thread/proj-harness-demo/thread-demo-1");
  await app.waitUntil(() => selectedIds().join(",") === "proj-harness-demo/thread-demo-1");
  expect(selectedIds()).toEqual(["proj-harness-demo/thread-demo-1"]);
  expect(actionMenuIds()).toEqual(["proj-harness-demo/thread-demo-1"]);

  // Switch back to first project's second thread -> strictly 1 selected thread & 1 action menu
  await app.press("id:sidebar.thread/proj-areal/thread-bench");
  await app.waitUntil(() => selectedIds().join(",") === "proj-areal/thread-bench");
  expect(selectedIds()).toEqual(["proj-areal/thread-bench"]);
  expect(actionMenuIds()).toEqual(["proj-areal/thread-bench"]);

  // Click New conversation -> strictly ZERO selected threads & ZERO action menus across entire sidebar!
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  expect(selectedIds()).toEqual([]);
  expect(actionMenuIds()).toEqual([]);
});

test("P1-4: Local Worktree popover has zero overlap with centered welcome hero heading at 1440×900 and 1080×760", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "worktree-welcome" } },
  });
  await app.waitFor("id:draft.composer.view");
  await app.waitFor("id:draft.worktreeTrigger");

  // Ensure popover opens cleanly via trigger if not already open
  if (app.count("id:draft.worktreePopover") === 0) {
    await app.press("id:draft.worktreeTrigger");
  }
  await app.waitFor("id:draft.worktreePopover");
  await app.waitFor("id:draft.heroHeading");

  for (const [w, h] of [
    [1440, 900],
    [1080, 760],
  ] as const) {
    await app.setViewport(w, h);
    await app.waitFor("id:draft.worktreePopover");
    const hero = app.layout("id:draft.heroHeading")!;
    const popover = app.layout("id:draft.worktreePopover")!;
    expect(popover.hidden).toBe(false);
    expect(popover.clipped).toBe(false);
    expect(popover.y).toBeGreaterThanOrEqual(hero.y + hero.height);
  }
});
