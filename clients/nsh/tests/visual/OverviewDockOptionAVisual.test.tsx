import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual";

for (const theme of ["dark", "light"] as const) {
  test(`Item 403 PR 2B Option A visual capture: calm 2-icon header, AGY floating Overview popover, and 6-tab Alma Right Workbench incl. Terminal (${theme})`, async () => {
    const app = await open("../OverviewHubProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      storage: { scene: "populated" },
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

    // Open Right Workbench to Terminal tab (6-tab Alma unified bar: Explorer | Changes | Terminal | Browser | Side Chat | Swarm).
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tabbar");
    await app.waitFor("id:workbench.tab.swarm");
    await app.press("id:workbench.tab.swarm");
    await app.waitFor("Open Swarm for this chat");
    await app.press("Open Swarm for this chat");
    await app.waitUntil(() => app.count("id:workbench.tab.swarm.badge") === 1);

    await app.press("id:workbench.tab.terminal");
    await app.waitFor("id:terminal.pane");

    // Verify calm titlebar top-right group: [Overview] [Workbench] [More] (zero floating canvas pill, zero diff counters in titlebar).
    expect(app.count("id:terminal.toggle")).toBe(0);
    expect(app.count("id:overview.toggle")).toBe(1);
    expect(app.count("id:overview.toggle.diff")).toBe(0);
    expect(app.count("id:workbench.toggle")).toBe(1);
    expect(app.count("id:workspace.more")).toBe(1);

    // Verify all 6 tabs fit cleanly unclipped inside workbench.tabbar.
    const tabBar = app.layout("id:workbench.tabbar")!;
    const pinBtn = app.layout("id:workbench.action.pin")!;
    for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
      const tab = app.layout(`id:workbench.tab.${id}`)!;
      expect(tab.hidden).toBe(false);
      expect(tab.clipped).toBe(false);
      expect(tab.x + tab.width).toBeLessThanOrEqual(pinBtn.x + 1);
      expect(tab.x).toBeGreaterThanOrEqual(tabBar.x);
    }

    // Overview trigger stays cleanly inside workspace.titlebar immediately left of workbench.toggle (zero overlap with user bubbles).
    const titleBar = app.layout("id:workspace.titlebar")!;
    const overviewTrigger = app.layout("id:overview.toggle")!;
    const workbenchToggle = app.layout("id:workbench.toggle")!;
    expect(overviewTrigger.y).toBeGreaterThanOrEqual(titleBar.y);
    expect(overviewTrigger.y + overviewTrigger.height).toBeLessThanOrEqual(titleBar.y + titleBar.height);
    expect(overviewTrigger.x + overviewTrigger.width).toBeLessThanOrEqual(workbenchToggle.x + 1);
    await app.screenshot(`${OUT}/item403-stage3b-dock-open-no-pill-${theme}.png`);

    // Open anchored Overview popover via titlebar trigger while Right Workbench is open on Terminal -> ZERO layout shift!
    const chatWidthBefore = app.layout("id:chat.list")!.width;
    await app.press("id:overview.toggle");
    await app.waitFor("id:overview.popover");
    await app.waitFor("id:overview.row.changes.stats");
    const popover = app.layout("id:overview.popover")!;
    expect(popover.width).toBe(320);
    expect(popover.clipped).toBe(false);
    expect(popover.y).toBeGreaterThanOrEqual(titleBar.y + titleBar.height);
    expect(app.layout("id:chat.list")!.width).toBe(chatWidthBefore);

    await app.screenshot(`${OUT}/item403-pr2b-option-a-popover-and-terminal-${theme}.png`);
  });
}
