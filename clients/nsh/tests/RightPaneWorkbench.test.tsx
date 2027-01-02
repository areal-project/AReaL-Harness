import { expect, open, test } from "nsh/test";
import {
  RIGHT_WORKBENCH_WIDTHS,
  computeRightWorkbenchDefaultWidth,
  computeRightWorkbenchMaxWidth,
  shouldAutoCollapseRightWorkbench,
} from "../app-shell/RightWorkbenchTabBar";
import { NAV_ICON_SPRING, hoverRevealStyle } from "../ui-kit/AnimatedNavIcon";

test("right workbench width helpers unify all tabs to 540px, preserve user drag width, and allow resizing up to 960px", () => {
  expect(RIGHT_WORKBENCH_WIDTHS.default).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.files).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.changes).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.terminal).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.browser).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.side).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.swarm).toBe(540);
  expect(RIGHT_WORKBENCH_WIDTHS.max).toBe(960);
  for (const mode of ["files", "changes", "terminal", "browser", "side", "swarm", "plugin:demo"] as const) {
    expect(
      computeRightWorkbenchDefaultWidth({
        mode,
        expanded: false,
        windowWidth: 1440,
      }),
    ).toBe(540);
    expect(
      computeRightWorkbenchDefaultWidth({
        mode,
        expanded: false,
        windowWidth: 1440,
        preferredWidth: 480,
      }),
    ).toBe(480);
  }
  expect(
    computeRightWorkbenchDefaultWidth({
      mode: "files",
      expanded: true,
      windowWidth: 1440,
    }),
  ).toBe(820);
  expect(
    computeRightWorkbenchMaxWidth({
      windowWidth: 1440,
      sidebarWidth: 260,
      sidebarVisible: false,
    }),
  ).toBe(916);
  expect(
    computeRightWorkbenchMaxWidth({
      windowWidth: 1440,
      sidebarWidth: 260,
      sidebarVisible: true,
    }),
  ).toBe(656);
  expect(
    computeRightWorkbenchMaxWidth({
      windowWidth: 1280,
      sidebarWidth: 260,
      sidebarVisible: true,
    }),
  ).toBe(496);
  expect(
    computeRightWorkbenchMaxWidth({
      windowWidth: 784,
      sidebarWidth: 260,
      sidebarVisible: false,
    }),
  ).toBe(260);
});

test("unified right-pane tab bar switches modes with zero width jump, opens at 540px, expands, and shows Swarm only when enabled", async () => {
  const app = await open("./RightPaneWorkbenchProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // TitleBar exposes single workbench toggle without redundant per-pane toggles (Terminal lives inside Right Workbench).
  expect(app.count("id:workbench.toggle")).toBe(1);
  expect(app.count("id:terminal.toggle")).toBe(0);
  expect(app.count("id:files.toggle")).toBe(0);
  expect(app.count("id:changes.toggle")).toBe(0);
  expect(app.count("id:browser.toggle")).toBe(0);
  expect(app.count("id:side.toggle")).toBe(0);
  expect(app.count("id:swarm.toggle")).toBe(0);

  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:files.pane");

  // Default unified width opens at 540px, includes Terminal tab, and Swarm tab is absent when not negotiated.
  expect(app.count("id:workbench.tab.files")).toBe(1);
  expect(app.count("id:workbench.tab.changes")).toBe(1);
  expect(app.count("id:workbench.tab.terminal")).toBe(1);
  expect(app.count("id:workbench.tab.browser")).toBe(1);
  expect(app.count("id:workbench.tab.side")).toBe(1);
  expect(app.count("id:workbench.tab.swarm")).toBe(0);
  expect(app.accessibility("id:workbench.tab.files")?.selected).toBe(true);
  const initialWidth = app.layout("id:inspector.root")!.width;
  expect(initialWidth).toBe(540);
  // Opening Explorer at 1440pt must keep the left sidebar visible alongside chat + Explorer.
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);

  // Expand toggle widens the workbench (clamped to keep >= 524pt chat alongside open sidebar) and restores back.
  await app.press("id:workbench.expand");
  expect(app.layout("id:inspector.root")!.width).toBe(656);
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);
  await app.press("id:workbench.expand");
  await app.waitUntil(() => {
    const w = app.layout("id:inspector.root")?.width ?? 0;
    return w >= 535 && w <= 545;
  });

  // Clicking tabs switches cleanly between Changes, Browser, Side Chat, and Explorer.
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.pane");
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);

  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.pane");
  expect(app.accessibility("id:workbench.tab.browser")?.selected).toBe(true);

  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  expect(app.accessibility("id:workbench.tab.side")?.selected).toBe(true);

  await app.press("id:workbench.tab.files");
  expect(app.accessibility("id:workbench.tab.files")?.selected).toBe(true);

  // Close button collapses the workbench cleanly.
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  expect(app.count("id:files.pane")).toBe(0);

  // When Swarm is enabled, Swarm tab appears and opens Swarm sidecar cleanly.
  const swarmApp = await open("./RightPaneWorkbenchProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { swarm: "on" },
  });
  await swarmApp.waitUntil(() => swarmApp.count("id:chat.turn/turn-1/a1") === 1);
  await swarmApp.press("id:workbench.toggle");
  await swarmApp.waitFor("id:workbench.tab.swarm");
  await swarmApp.press("id:workbench.tab.swarm");
  await swarmApp.waitFor("id:swarm.sidecar");
  expect(swarmApp.accessibility("id:workbench.tab.swarm")?.selected).toBe(true);
});

test("switching Explorer -> Side Chat -> Browser -> Changes -> Explorer retains project Browser while resetting thread-scoped panes", async () => {
  const app = await open("./RightPaneWorkbenchProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  const eventLog = () => app.texts("id:probe.events").join(",");

  // 1. Open Explorer and load src/alpha.ts on thread-chrome.
  await app.press("id:workbench.toggle");
  await app.waitFor("src");
  await app.press("src");
  await app.waitFor("alpha.ts");
  await app.press("alpha.ts");
  await app.waitFor("id:files.editor");
  await app.waitUntil(() => eventLog().includes("files.read:thread-chrome:src/alpha.ts"));

  // 2. Switch to Side Chat and type a draft.
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.composer.input");
  await app.type("id:side.composer.input", "retain side draft");
  expect(app.value("id:side.composer.input")).toBe("retain side draft");

  // 3. Switch to Browser and open a page.
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.url");
  await app.type("id:browser.url", "example.org");
  await app.press("id:browser.go");
  await app.waitFor("id:browser.viewport");

  // 4. Switch to Changes and verify review pane renders.
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.pane");
  await app.waitFor("id:review.stats");

  // 5. Switch back through Explorer -> Side Chat -> Browser: zero remount or state loss!
  await app.press("id:workbench.tab.files");
  expect(app.layout("id:files.editor")?.hidden).toBe(false);
  const readCount = eventLog()
    .split(",")
    .filter((entry) => entry === "files.read:thread-chrome:src/alpha.ts").length;
  expect(readCount).toBe(1);

  await app.press("id:workbench.tab.side");
  expect(app.layout("id:side.composer.input")?.hidden).toBe(false);
  expect(app.value("id:side.composer.input")).toBe("retain side draft");
  const sideUnmountsBeforeSwitch = eventLog()
    .split(",")
    .filter((entry) => entry === "side.unmount").length;
  expect(sideUnmountsBeforeSwitch).toBe(0);

  await app.press("id:workbench.tab.browser");
  expect(app.layout("id:browser.viewport")?.hidden).toBe(false);
  const browserMountsBeforeSwitch = eventLog()
    .split(",")
    .filter((entry) => entry === "browser.mount").length;
  expect(browserMountsBeforeSwitch).toBe(1);

  // 6. Switch to Explorer and then switch active thread to thread-bench: only thread-scoped panes reset.
  await app.press("id:workbench.tab.files");
  await app.setViewport(1480, 900);
  await app.press("id:sidebar.thread/proj-areal/thread-bench");
  await app.waitFor("beta.ts");
  expect(app.count("alpha.ts")).toBe(0);
  expect(app.count("id:files.editor")).toBe(0);
  expect(
    eventLog()
      .split(",")
      .filter((entry) => entry === "side.unmount").length,
  ).toBe(1);

  // Side Chat starts clean. Browser retains the same project holder across A → B → A.
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.composer.input");
  expect(app.value("id:side.composer.input")).toBe("");

  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.url");
  expect(app.value("id:browser.url")).toBe("https://example.org/");
  expect(app.count("id:browser.viewport")).toBe(1);
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.tab.browser");
  expect(app.value("id:browser.url")).toBe("https://example.org/");
  expect(eventLog().split(",").filter(e => e === "browser.mount")).toHaveLength(1);
  await app.press("id:browser.more");
  await app.waitFor("id:browser.private");
  await app.press("id:browser.private");
  expect(app.value("id:browser.url")).toBe("");
  expect(app.texts().includes("New Incognito Tab")).toBe(true);
  expect(app.count("id:browser.control.toggle")).toBe(0);
  expect(app.count("id:browser.runtime.install")).toBe(0);
});

test("retained Files and Changes preserve rename but refresh for the new service generation", async () => {
  const app = await open("./RightPaneWorkbenchProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  const requests = () => app.texts("id:probe.events").join(",").split(",");
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.press("src");
  await app.press("alpha.ts");
  await app.waitFor("id:files.editor");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.stats");
  const before = requests();
  expect(before).toContain("workspace:review:svc-1");
  await app.press("id:probe.rename");
  await app.waitFor("Renamed project");
  await app.press("id:workbench.tab.files");
  expect(app.layout("id:files.editor")?.hidden).toBe(false);
  expect(requests()).toEqual(before);
  await app.press("id:workbench.tab.changes");
  await app.press("id:probe.rotate");
  await app.press("id:workbench.tab.files");
  await app.waitFor("src");
  const refreshed = requests().slice(before.length);
  expect(refreshed).toContain("workspace:list:svc-3");
  expect(refreshed).toContain("workspace:review:svc-3");
  expect(refreshed.some(entry => entry.endsWith(":svc-1"))).toBe(false);
});

test("Explorer remount loads the root without replaying a superseded chat target", async () => {
  const app = await open("./StreamFilePreviewProbe.tsx", {
    platform: "macos",
    width: 1320,
    height: 960,
  });
  const targetReads = () =>
    app.texts("id:probe.events").join(" | ").split(" | ")
      .filter((event) => event === "workspace.read:src/app.ts").length;
  await app.waitFor("Link app.ts:42");
  await app.press("Link app.ts:42");
  await app.waitFor("id:files.editor");
  expect(app.texts()).toContain("src/app.ts");
  expect(app.count("utils.ts")).toBe(1);
  expect(targetReads()).toBe(1);

  await app.press("utils.ts");
  await app.waitUntil(() => app.texts().includes("src/utils.ts"));
  await app.press("id:workbench.close");
  await app.waitFor("id:files.pane", { state: "gone" });
  await app.press("id:workbench.toggle");
  await app.waitFor("id:files.pane");
  expect(app.count("Empty folder")).toBe(0);
  await app.waitFor("src");
  expect(app.count("id:files.emptyPreview")).toBe(1);
  expect(app.count("id:files.editor")).toBe(0);
  expect(targetReads()).toBe(1);
});

test("Explorer loads the root even when the initial chat target is blocked", async () => {
  const app = await open("./StreamFilePreviewProbe.tsx", {
    platform: "macos",
    width: 1320,
    height: 960,
  });
  await app.waitFor("Link escape");
  await app.press("Link escape");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("Path traversal outside workspace is not allowed")),
  );
  expect(app.count("id:files.pane")).toBe(0);
  await app.press("id:workbench.toggle");
  await app.waitFor("id:files.pane");
  expect(app.count("Empty folder")).toBe(0);
  await app.waitFor("src");
  expect(app.texts("id:probe.events").join()).not.toContain("etc/passwd");
});

test("native Browser isolates project strips and retains the original address on A → B → A", async () => {
  const app = await open("./SlotPluginRegistryProbe.tsx", {
    platform: "macos", width: 1440, height: 900,
  });
  await app.waitFor("Loaded proj-a/thread-a");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.browser");
  await app.waitFor("id:browser.url");
  await app.type("id:browser.url", "localhost:3000");
  await app.submit("id:browser.url");
  await app.press("id:sidebar.thread/proj-b/thread-b");
  await app.waitFor("Loaded proj-b/thread-b");
  await app.press("id:workbench.tab.browser");
  expect(app.value("id:browser.url")).toBe("");
  await app.type("id:browser.url", "example.com");
  await app.submit("id:browser.url");
  await app.press("id:sidebar.thread/proj-a/thread-a");
  await app.waitFor("Loaded proj-a/thread-a");
  await app.press("id:workbench.tab.browser");
  expect(app.value("id:browser.url")).toBe("http://localhost:3000/");
  expect(app.count("id:browser.runtime.install")).toBe(0);
});

test("right workbench pin keeps panel open across draft/thread transitions while unpinned auto-collapses, and compact Swarm tab shows running dot + badge", async () => {
  expect(shouldAutoCollapseRightWorkbench(false)).toBe(true);
  expect(shouldAutoCollapseRightWorkbench(true)).toBe(false);

  // 1. Pinned vs unpinned behavior across thread & draft transitions.
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "sidebar-selection" } },
  });
  await app.waitFor("id:sidebar.thread/proj-areal/thread-chrome");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(false);
  expect(app.accessibility("id:workbench.action.pin")?.name).toBe("Pin panel");

  // Unpinned default: entering New conversation auto-collapses the right pane, so switching to another thread leaves it closed.
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  await app.press("id:sidebar.thread/proj-harness-demo/thread-demo-1");
  await app.waitUntil(
    () => app.accessibility("id:sidebar.thread/proj-harness-demo/thread-demo-1")?.selected === true,
  );
  expect(app.count("id:workbench.tabbar")).toBe(0);

  // Re-open, switch to Changes, and pin the panel.
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.changes");
  await app.press("id:workbench.tab.changes");
  await app.press("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.name).toBe("Unpin panel");

  // Pinned: switching across projects/threads preserves the open panel and pin state.
  await app.press("id:sidebar.thread/proj-areal/thread-bench");
  await app.waitUntil(
    () => app.accessibility("id:sidebar.thread/proj-areal/thread-bench")?.selected === true,
  );
  expect(app.count("id:workbench.tabbar")).toBe(1);
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);

  // Pinned: entering New conversation and returning to a thread restores the right panel without auto-collapsing.
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  expect(app.count("id:workbench.tabbar")).toBe(0);
  expect(app.accessibility("id:workbench.toggle")?.disabled).toBe(true);
  expect(app.accessibility("id:workbench.toggle")?.selected).toBe(false);
  await app.press("id:sidebar.thread/proj-areal/thread-chrome");
  await app.waitFor("id:workbench.tabbar");
  expect(app.accessibility("id:workbench.toggle")?.disabled).toBe(false);
  expect(app.accessibility("id:workbench.toggle")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);

  // Manual close collapses the panel and resets pin cleanly.
  await app.press("id:workbench.close");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(false);

  // 2. Swarm compact icon button: shows running green dot + unclipped badge when active, monochrome at rest.
  const activeSwarm = await open("./visual/SwarmApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  await activeSwarm.waitFor("id:workbench.toggle");
  await activeSwarm.press("id:workbench.toggle");
  await activeSwarm.waitFor("id:workbench.tab.swarm");
  await activeSwarm.press("id:workbench.tab.swarm");
  await activeSwarm.waitFor("id:swarm.start");
  await activeSwarm.press("id:swarm.start");
  await activeSwarm.waitFor("id:workbench.tab.swarm.running");
  await activeSwarm.waitFor("id:workbench.tab.swarm.badge");
  const runningDot = activeSwarm.layout("id:workbench.tab.swarm.running")!;
  const badge = activeSwarm.layout("id:workbench.tab.swarm.badge")!;
  const swarmTab = activeSwarm.layout("id:workbench.tab.swarm")!;
  expect(runningDot.hidden).toBe(false);
  expect(runningDot.clipped).toBe(false);
  expect(badge.hidden).toBe(false);
  expect(badge.clipped).toBe(false);
  expect(swarmTab.width).toBeGreaterThanOrEqual(24);
  expect(swarmTab.width).toBeLessThan(48);

  const restingSwarm = await open("./visual/SwarmApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { scene: "ready" },
  });
  await restingSwarm.waitFor("id:workbench.toggle");
  await restingSwarm.press("id:workbench.toggle");
  await restingSwarm.waitFor("id:workbench.tab.swarm");
  await restingSwarm.press("id:workbench.tab.swarm");
  await restingSwarm.waitFor("id:swarm.start");
  await restingSwarm.press("id:swarm.start");
  await restingSwarm.waitFor("id:swarm.overview");
  expect(restingSwarm.count("id:workbench.tab.swarm.running")).toBe(0);
  expect(restingSwarm.count("id:workbench.tab.swarm.badge")).toBe(0);
});

test("sidebar project '+' button hides at rest, springs in on hover, respects reduceMotion, and remains directly pressable", async () => {
  const hiddenSpring = hoverRevealStyle(false, false);
  expect(hiddenSpring.opacity).toBe(0);
  expect(hiddenSpring.transitionProperty).toBe("opacity, transform");
  expect(hiddenSpring.transitionTimingFunction).toBe(NAV_ICON_SPRING);
  expect(hiddenSpring.transform).toBe("translateX(2px) scale(0.86)");

  const visibleSpring = hoverRevealStyle(true, false);
  expect(visibleSpring.opacity).toBe(1);
  expect(visibleSpring.transform).toBe("none");

  const reducedHidden = hoverRevealStyle(false, true);
  expect(reducedHidden.opacity).toBe(0);
  expect(reducedHidden.transform).toBe("none");
  expect(reducedHidden.transitionProperty).toBeUndefined();

  const reducedVisible = hoverRevealStyle(true, true);
  expect(reducedVisible.opacity).toBe(1);
  expect(reducedVisible.transform).toBe("none");
  expect(reducedVisible.transitionProperty).toBeUndefined();

  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "sidebar-selection" } },
  });
  await app.waitFor("id:sidebar.projectHeader/proj-areal");
  const projectNew = "id:sidebar.projectNew/proj-areal";
  const projectHeader = "id:sidebar.projectHeader/proj-areal";

  // Mounted at rest with effectiveOpacity === 0 (clean Alma/Codex idle sidebar).
  expect(app.count(projectNew)).toBe(1);
  expect(app.viewStyle(projectNew)?.effectiveOpacity).toBe(0);

  // Hovering the project row reveals '+' smoothly (effectiveOpacity -> 1).
  await app.hover(projectHeader);
  await app.waitUntil(() => app.viewStyle(projectNew)?.effectiveOpacity === 1);
  expect(app.viewStyle(projectNew)?.effectiveOpacity).toBe(1);

  // Leaving the project row hides '+' back to 0.
  await app.hover("id:sidebar.newConversation");
  await app.waitUntil(() => app.viewStyle(projectNew)?.effectiveOpacity === 0);
  expect(app.viewStyle(projectNew)?.effectiveOpacity).toBe(0);

  // Remains directly pressable without hovering first (preserves automation & accessibility contract).
  await app.press(projectNew);
  await app.waitFor("id:draft.composer.view");
});

test("opening sidebar during a narrow draft preserves pinned right-pane restoration while keeping non-draft narrow conflict intact", async () => {
  const app = await open("./Stage2UiP1FixesProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    host: { params: { scene: "sidebar-selection" } },
  });
  await app.waitFor("id:sidebar.thread/proj-areal/thread-chrome");

  // Open Changes and pin the right workbench at 1440pt.
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.changes");
  await app.press("id:workbench.tab.changes");
  await app.press("id:workbench.action.pin");
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);

  // Enter New conversation draft: right pane hides while pinned state stays armed.
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  expect(app.count("id:workbench.tabbar")).toBe(0);

  // Resize to narrow 840pt in draft: hidden right pane must not hide the sidebar or consume its space.
  await app.setViewport(840, 900);
  await app.waitUntil(() => (app.layout("id:sidebar.root")?.width ?? 0) > 0);
  expect(app.count("id:workbench.tabbar")).toBe(0);

  // Collapse and press Show sidebar while still in narrow draft: sidebar opens without wiping pinned inspectorOpen.
  await app.press("id:sidebar.collapse");
  await app.waitFor("id:sidebar.expand");
  await app.press("id:sidebar.expand");
  await app.waitFor("id:sidebar.collapse");
  await app.waitUntil(() => (app.layout("id:sidebar.root")?.width ?? 0) > 0);
  expect(app.count("id:draft.composer.view")).toBe(1);

  // Widen back to 1440pt and select another thread: Changes returns open and remains pinned.
  await app.setViewport(1440, 900);
  await app.press("id:sidebar.thread/proj-areal/thread-bench");
  await app.waitUntil(
    () => app.accessibility("id:sidebar.thread/proj-areal/thread-bench")?.selected === true,
  );
  await app.waitFor("id:workbench.tabbar");
  expect(app.accessibility("id:workbench.tab.changes")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.selected).toBe(true);
  expect(app.accessibility("id:workbench.action.pin")?.name).toBe("Unpin panel");

  // Non-draft narrow width conflict remains intact when the right pane is actually visible.
  await app.setViewport(840, 900);
  await app.waitFor("id:sidebar.expand");
  expect(app.count("id:workbench.tabbar")).toBe(1);
  await app.press("id:sidebar.expand");
  await app.waitFor("id:workbench.tabbar", { state: "gone" });
  await app.waitUntil(() => (app.layout("id:sidebar.root")?.width ?? 0) > 0);
});

test("retained Explorer waits for Swarm member open before listing or reading Git status", async () => {
  const app = await open("./visual/SwarmApp.tsx", {
    platform: "macos", width: 1440, height: 900, storage: { scene: "explorer" },
  });
  await app.waitFor("id:workbench.toggle");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.swarm");
  await app.press("id:swarm.start");
  await app.waitFor("id:swarm.overview");
  await app.press("id:workbench.tab.files");
  await app.waitFor("thread-chrome.ts");
  await app.press("id:workbench.tab.swarm");
  await app.press("id:swarm.tab.Members");
  await app.press("id:swarm.open.reader");
  await app.waitFor("id:probe.release");
  await app.press("id:workbench.tab.files");
  const reads = () => app.accessibility("id:probe.release")?.name?.trim();
  expect(reads()).toBe("Member reads:");
  await app.press("id:probe.release");
  await app.waitFor("thread-review.ts");
  expect(reads()).toBe("Member reads: list,status");
  expect(app.texts().some(t => /Could not list|Git status unavailable/.test(t))).toBe(false);
  await app.press("id:files.refresh");
  await app.waitUntil(() => reads() === "Member reads: list,status,list,status");
});

test("switching across Explorer -> Changes -> Terminal -> Browser -> Side Chat keeps strictly identical right-pane width (0pt jump) and preserves manual drag-resize", async () => {
  const app = await open("./RightPaneWorkbenchProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    storage: { swarm: "on" },
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  await app.press("id:workbench.toggle");
  await app.waitFor("id:files.pane");

  const expectedDefault = RIGHT_WORKBENCH_WIDTHS.default;
  expect(app.layout("id:inspector.root")!.width).toBe(expectedDefault);

  // Explorer internal split adapts cleanly inside the unified width: compact tree (~200-220pt) + flexible preview (>= 320pt), zero overlap/clipping.
  const explorerTree = app.layout("id:files.explorerPanel")!;
  const explorerPreview = app.layout("id:files.previewPanel")!;
  expect(explorerTree.width).toBeGreaterThanOrEqual(200);
  expect(explorerTree.width).toBeLessThanOrEqual(220);
  expect(explorerPreview.width).toBeGreaterThanOrEqual(320);
  expect(explorerTree.x + explorerTree.width).toBeLessThanOrEqual(explorerPreview.x + 1);
  expect(explorerTree.clipped).toBe(false);
  expect(explorerPreview.clipped).toBe(false);

  const tabs: ReadonlyArray<{ tab: string; ready: string }> = [
    { tab: "id:workbench.tab.changes", ready: "id:review.pane" },
    { tab: "id:workbench.tab.terminal", ready: "id:terminal.pane" },
    { tab: "id:workbench.tab.browser", ready: "id:browser.pane" },
    { tab: "id:workbench.tab.side", ready: "id:side.pane" },
    { tab: "id:workbench.tab.swarm", ready: "id:swarm.sidecar" },
    { tab: "id:workbench.tab.files", ready: "id:files.pane" },
  ];

  // Every tab switch must preserve the exact same right-pane width (0pt delta).
  for (const step of tabs) {
    await app.press(step.tab);
    await app.waitFor(step.ready);
    expect(app.layout("id:inspector.root")!.width).toBe(expectedDefault);
  }

  // Collapse left sidebar so only the Right Workbench resize handle is present, then manually drag-resize it.
  await app.press("id:sidebar.collapse");
  await app.waitFor("id:sidebar.expand");
  expect(app.layout("id:inspector.root")!.width).toBe(expectedDefault);

  await app.drag("label:Resize panel", { x: -100 });
  const draggedWidth = app.layout("id:inspector.root")!.width;
  expect(draggedWidth).toBeGreaterThan(expectedDefault);

  // Switching across every right-pane tab preserves the manually dragged width with 0pt jump!
  for (const step of tabs) {
    await app.press(step.tab);
    await app.waitFor(step.ready);
    expect(app.layout("id:inspector.root")!.width).toBe(draggedWidth);
  }
});
