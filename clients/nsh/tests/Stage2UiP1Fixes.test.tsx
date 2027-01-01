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

  // Switch to Browser (460pt default width) with 5 compact icon-only tabs including Swarm + Pin/Expand/Close triad.
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  const tabBar1440 = app.layout("id:workbench.tabbar")!;
  const pin1440 = app.layout("id:workbench.action.pin")!;
  const expand1440 = app.layout("id:workbench.expand")!;
  const close1440 = app.layout("id:workbench.close")!;
  expect(pin1440.hidden).toBe(false);
  expect(pin1440.clipped).toBe(false);
  expect(pin1440.x + pin1440.width).toBeLessThanOrEqual(expand1440.x + 1);
  expect(expand1440.x + expand1440.width).toBeLessThanOrEqual(close1440.x + 1);
  for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
    const tab = app.layout(`id:workbench.tab.${id}`)!;
    expect(tab.hidden).toBe(false);
    expect(tab.clipped).toBe(false);
    expect(tab.width).toBeGreaterThanOrEqual(24);
    expect(tab.width).toBeLessThan(44);
    expect(tab.x).toBeGreaterThanOrEqual(tabBar1440.x);
    expect(tab.x + tab.width).toBeLessThanOrEqual(pin1440.x + 1);
    expect(tab.x + tab.width).toBeLessThanOrEqual(tabBar1440.x + tabBar1440.width);
  }

  // Narrow 840×900 with active Side Chat: clamps to 316pt (840 - 524) and keeps all 5 tabs + composer unclipped.
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.setViewport(840, 900);
  await app.waitUntil(() => {
    const w = app.layout("id:inspector.root")?.width ?? 0;
    return w > 0 && w <= 320;
  });
  expect(app.layout("id:inspector.root")!.width).toBe(316);

  const tabBar840 = app.layout("id:workbench.tabbar")!;
  const pin840 = app.layout("id:workbench.action.pin")!;
  const expand840 = app.layout("id:workbench.expand")!;
  expect(pin840.x + pin840.width).toBeLessThanOrEqual(expand840.x + 1);
  for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
    const tab = app.layout(`id:workbench.tab.${id}`)!;
    expect(tab.hidden).toBe(false);
    expect(tab.clipped).toBe(false);
    expect(tab.width).toBeGreaterThanOrEqual(24);
    expect(tab.width).toBeLessThan(44);
    expect(tab.x).toBeGreaterThanOrEqual(tabBar840.x);
    expect(tab.x + tab.width).toBeLessThanOrEqual(pin840.x + 1);
  }
  expect(app.accessibility("id:workbench.tab.side")?.selected).toBe(true);
  const card840 = app.layout("id:composer.card")!;
  const perm840 = app.layout("id:composer.permissionMenu")!;
  const model840 = app.layout("id:composer.modelMenu")!;
  expect(perm840.x).toBeGreaterThanOrEqual(card840.x);
  expect(perm840.x + perm840.width).toBeLessThanOrEqual(model840.x);
  expect(model840.x + model840.width).toBeLessThanOrEqual(card840.x + card840.width);

  // 1044×900 3-pane icons-only case: 260pt sidebar + 524pt chat + 260pt (<=295pt icons-only) inspector!
  await app.setViewport(1044, 900);
  await app.waitUntil(() => {
    const sw = app.layout("id:sidebar.root")?.width ?? 0;
    const iw = app.layout("id:inspector.root")?.width ?? 0;
    return sw > 0 && iw > 0 && iw <= 295;
  });
  expect(app.layout("id:sidebar.root")!.width).toBe(260);
  expect(app.layout("id:inspector.root")!.width).toBe(260);
  const tabBar1044 = app.layout("id:workbench.tabbar")!;
  const pin1044 = app.layout("id:workbench.action.pin")!;
  const expand1044 = app.layout("id:workbench.expand")!;
  expect(pin1044.x + pin1044.width).toBeLessThanOrEqual(expand1044.x + 1);
  for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
    const tab = app.layout(`id:workbench.tab.${id}`)!;
    expect(tab.hidden).toBe(false);
    expect(tab.clipped).toBe(false);
    expect(tab.width).toBeGreaterThanOrEqual(24);
    expect(tab.width).toBeLessThan(44);
    expect(tab.x).toBeGreaterThanOrEqual(tabBar1044.x);
    expect(tab.x + tab.width).toBeLessThanOrEqual(pin1044.x + 1);
  }
  // Verify tabs remain selectable in icons-only mode and composer controls stay contained & separated.
  await app.press("id:workbench.tab.swarm");
  expect(app.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);
  await app.press("id:workbench.tab.side");
  expect(app.accessibility("id:workbench.tab.side")?.selected).toBe(true);
  const card1044 = app.layout("id:composer.card")!;
  const perm1044 = app.layout("id:composer.permissionMenu")!;
  const model1044 = app.layout("id:composer.modelMenu")!;
  expect(perm1044.x).toBeGreaterThanOrEqual(card1044.x);
  expect(perm1044.x + perm1044.width).toBeLessThanOrEqual(model1044.x);
  expect(model1044.x + model1044.width).toBeLessThanOrEqual(card1044.x + card1044.width);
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

test("P1-2: inherited history renders rich Markdown and resolves known parent title before prompt fallback", async () => {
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

  // Known parent title in projectThreads MUST win over first prompt ("Hi")
  const sourceText = app.texts("id:chat.inherited.source").join(" ").trim();
  expect(sourceText).toBe("From Orbit parent");
  expect(sourceText).not.toContain("From Hi");

  // Missing parent title metadata falls back gracefully to first prompt (never "From …")
  const fallback = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "fork-inherited-fallback" } },
  });
  await fallback.waitFor("id:chat.inherited.source");
  const fallbackText = fallback.texts("id:chat.inherited.source").join(" ").trim();
  expect(fallbackText).not.toBe("From …");
  expect(fallbackText).not.toBe("From ...");
  expect(fallbackText).toContain("Review the Orbit workspace");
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

test("P1-4 & P2-1: Local Worktree popover clears hero heading in real AppShell (open + selected) at 1440×900 & 1080×760 and keeps search inside bounds on 50-char branch", async () => {
  const longBranch = "fix/nsh-stage2-dogfood-ui-p1s-and-branch-search";
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "worktree-welcome" } },
  });
  await app.waitFor("id:workspace.titlebar");
  await app.waitFor("id:sidebar.newConversation");
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  await app.waitFor("id:draft.worktreeTrigger");

  await app.press("id:draft.worktreeTrigger");
  await app.waitFor("id:draft.worktreePopover");
  await app.waitFor("id:draft.worktreeBranch.main");
  await app.waitFor("id:draft.heroHeading");

  const assertClearsHero = () => {
    const titleBar = app.layout("id:workspace.titlebar")!;
    const hero = app.layout("id:draft.heroHeading")!;
    const popover = app.layout("id:draft.worktreePopover")!;
    expect(titleBar.height).toBeGreaterThanOrEqual(40);
    expect(popover.hidden).toBe(false);
    expect(popover.clipped).toBe(false);
    expect(popover.y).toBeGreaterThanOrEqual(hero.y + hero.height + 8);
  };

  // 1. Initial open (options loaded, before branch selection) at 1440×900 and 1080×760
  for (const [w, h] of [
    [1440, 900],
    [1080, 760],
  ] as const) {
    await app.setViewport(w, h);
    await app.waitFor("id:draft.worktreePopover");
    assertClearsHero();
  }

  // 2. After selecting a branch (reveals optional branch-name input) at 1080×760 and 1440×900
  await app.press("id:draft.worktreeBranch.main");
  await app.waitFor("id:draft.worktreeBranchName");
  for (const [w, h] of [
    [1080, 760],
    [1440, 900],
  ] as const) {
    await app.setViewport(w, h);
    await app.waitFor("id:draft.worktreeBranchName");
    assertClearsHero();
  }

  // 3. P2-1: Selecting a 50-char branch keeps search input & selected badge strictly inside popover bounds and usable for filtering
  await app.type("id:draft.worktreeBranchSearch", "dogfood-ui");
  await app.waitFor(`id:draft.worktreeBranch.${longBranch}`);
  await app.press(`id:draft.worktreeBranch.${longBranch}`);
  await app.waitUntil(() =>
    app.texts("id:draft.worktreeSelectedBranch").join("").includes(longBranch),
  );

  const popover = app.layout("id:draft.worktreePopover")!;
  const badge = app.layout("id:draft.worktreeSelectedBranch")!;
  const search = app.layout("id:draft.worktreeBranchSearch")!;
  expect(search.hidden).toBe(false);
  expect(search.clipped).toBe(false);
  expect(search.width).toBeGreaterThanOrEqual(100);
  expect(search.x).toBeGreaterThanOrEqual(popover.x);
  expect(search.x + search.width).toBeLessThanOrEqual(popover.x + popover.width);
  expect(badge.x + badge.width).toBeLessThanOrEqual(popover.x + popover.width);

  // Still clears hero heading at 1080×760 with long branch selected
  await app.setViewport(1080, 760);
  await app.waitFor("id:draft.worktreePopover");
  assertClearsHero();

  // Filter again after selecting the 50-char branch to prove search remains interactive
  await app.clear("id:draft.worktreeBranchSearch");
  await app.type("id:draft.worktreeBranchSearch", "release");
  await app.waitFor("id:draft.worktreeBranch.release/0.1");
});
