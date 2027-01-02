import { expect, open, test, type LayoutTreeNode } from "nsh/test";

const OUT = ".nsh/visual/item406-ux-polish";

function findTestIds(roots: LayoutTreeNode[], prefix: string): string[] {
  const out: string[] = [];
  const walk = (node: LayoutTreeNode) => {
    if (node.testID?.startsWith(prefix)) out.push(node.testID);
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  return out;
}

for (const theme of ["dark", "light"] as const) {
  test(`Item 406 visual proof: Thinking shimmer & local queue without Syncing (${theme})`, async () => {
    const app = await open("../ComposerRaceProbe.tsx", {
      platform: "macos",
      width: 1120,
      height: 760,
      colorScheme: theme,
    });
    await app.press("id:chat");
    await app.waitFor("id:composer.interrupt");
    await app.type("id:composer.input", "Follow-up task queued silently");
    await app.press("id:composer.send");
    await app.type("id:composer.input", "Second queued message without Syncing");
    await app.press("id:composer.send");
    await app.waitFor("id:composer.local.waiting");

    expect(app.texts().some((t) => t.includes("Thinking…"))).toBe(true);
    expect(app.texts().some((t) => t.includes("Working…"))).toBe(false);
    expect(app.texts().some((t) => t.includes("Syncing…"))).toBe(false);
    expect(app.count("role:progressbar")).toBe(0);

    await app.screenshot(`${OUT}/thinking-and-queue-${theme}.png`);
  });

  test(`Item 406 visual proof: Circular icon-only jump-to-bottom button (${theme})`, async () => {
    const app = await open("./ProdChatRichApp.tsx", {
      platform: "macos",
      width: 1120,
      height: 820,
      colorScheme: theme,
    });
    await app.waitFor("id:chat.jumpToBottom");
    const btn = app.layout("id:chat.jumpToBottom")!;
    expect(Math.round(btn.width)).toBe(36);
    expect(Math.round(btn.height)).toBe(36);
    expect(app.texts().some((t) => t.includes("Jump to bottom"))).toBe(false);
    expect(app.accessibility("id:chat.jumpToBottom")?.name).toBe("Jump to bottom");

    await app.screenshot(`${OUT}/jump-to-bottom-${theme}.png`);
  });

  test(`Item 406 visual proof: Browser + 1-click new tab without chooser strip (${theme})`, async () => {
    const app = await open("./ProdChatApp.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      colorScheme: theme,
      host: { params: { browserFixture: true } },
    });
    await app.waitFor("id:chat.turn/turn-1/a1");
    await app.press("id:workbench.toggle");
    await app.press("id:workbench.tab.browser");
    await app.waitFor("id:browser.tabs");
    await app.type("id:browser.url", ":5173");
    await app.submit("id:browser.url");
    await app.waitFor("AReaL Local Fixture");

    await app.press("id:browser.add");
    expect(findTestIds(app.layoutTree(), "browser.tabChip.").length).toBe(2);
    expect(app.count("id:browser.new")).toBe(0);
    expect(app.count("id:browser.profileNotice")).toBe(0);

    await app.screenshot(`${OUT}/browser-1click-tab-${theme}.png`);
  });

  test(`Item 406 visual proof: Titlebar Overview trigger + vertical anchored popover (${theme})`, async () => {
    const app = await open("../OverviewHubProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      storage: { scene: "populated" },
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

    const titleBar = app.layout("id:workspace.titlebar")!;
    const trigger = app.layout("id:overview.toggle")!;
    const workbenchToggle = app.layout("id:workbench.toggle")!;
    expect(trigger.y).toBeGreaterThanOrEqual(titleBar.y);
    expect(trigger.y + trigger.height).toBeLessThanOrEqual(titleBar.y + titleBar.height);
    expect(trigger.x + trigger.width).toBeLessThanOrEqual(workbenchToggle.x + 1);
    expect(app.count("id:overview.toggle.diff")).toBe(0);

    await app.screenshot(`${OUT}/titlebar-overview-closed-${theme}.png`);

    await app.press("id:overview.toggle");
    await app.waitFor("id:overview.popover");
    await app.waitFor("id:overview.row.changes.stats");
    const popover = app.layout("id:overview.popover")!;
    expect(popover.width).toBe(320);
    expect(popover.y).toBeGreaterThanOrEqual(titleBar.y + titleBar.height);

    await app.screenshot(`${OUT}/titlebar-overview-popover-${theme}.png`);
  });
}
