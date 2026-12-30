import { expect, open, test } from "nsh/test";
import {
  RIGHT_WORKBENCH_WIDTHS,
  computeRightWorkbenchDefaultWidth,
  computeRightWorkbenchMaxWidth,
} from "../app-shell/RightWorkbenchTabBar";

test("right workbench width helpers default files to ~620px and allow resizing up to 960px", () => {
  expect(RIGHT_WORKBENCH_WIDTHS.files).toBe(620);
  expect(RIGHT_WORKBENCH_WIDTHS.max).toBe(960);
  expect(
    computeRightWorkbenchDefaultWidth({
      mode: "files",
      expanded: false,
      windowWidth: 1440,
    }),
  ).toBe(620);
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

test("unified right-pane tab bar switches modes, opens files at ~620px, expands, and shows Swarm only when enabled", async () => {
  const app = await open("./RightPaneWorkbenchProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

  // TitleBar exposes single workbench toggle without redundant per-pane toggles.
  expect(app.count("id:workbench.toggle")).toBe(1);
  expect(app.count("id:terminal.toggle")).toBe(1);
  expect(app.count("id:files.toggle")).toBe(0);
  expect(app.count("id:changes.toggle")).toBe(0);
  expect(app.count("id:browser.toggle")).toBe(0);
  expect(app.count("id:side.toggle")).toBe(0);
  expect(app.count("id:swarm.toggle")).toBe(0);

  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:files.pane");

  // Default files mode opens wide (~620px) and Swarm tab is absent when not negotiated.
  expect(app.count("id:workbench.tab.files")).toBe(1);
  expect(app.count("id:workbench.tab.changes")).toBe(1);
  expect(app.count("id:workbench.tab.browser")).toBe(1);
  expect(app.count("id:workbench.tab.side")).toBe(1);
  expect(app.count("id:workbench.tab.swarm")).toBe(0);
  expect(app.accessibility("id:workbench.tab.files")?.selected).toBe(true);
  const initialWidth = app.layout("id:inspector.root")!.width;
  expect(initialWidth).toBe(620);
  // Opening Explorer at 1440pt must keep the left sidebar visible alongside chat + Explorer.
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);

  // Expand toggle widens the workbench (clamped to keep >= 524pt chat alongside open sidebar) and restores back.
  await app.press("id:workbench.expand");
  expect(app.layout("id:inspector.root")!.width).toBe(656);
  expect(app.layout("id:sidebar.root")!.width).toBeGreaterThan(0);
  await app.press("id:workbench.expand");
  await app.waitUntil(() => {
    const w = app.layout("id:inspector.root")?.width ?? 0;
    return w >= 615 && w <= 625;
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
  await app.press("id:browser.add");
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
