import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual";

for (const theme of ["dark", "light"] as const) {
  test(`P1 visual capture: right tab bar 1440pt 5-tabs + 840pt Side Chat + narrow recovery (${theme})`, async () => {
    const app = await open("../Stage2UiP1FixesProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      host: { params: { scene: "workbench-swarm" } },
    });
    await app.waitFor("id:chat.turn/turn-1/a1");
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tab.swarm");
    await app.press("id:workbench.tab.browser");
    await app.waitFor("id:browser.pane");
    const swarmTab = app.layout("id:workbench.tab.swarm")!;
    const pin1440 = app.layout("id:workbench.action.pin")!;
    const expand1440 = app.layout("id:workbench.expand")!;
    expect(swarmTab.clipped).toBe(false);
    expect(swarmTab.width).toBeGreaterThanOrEqual(24);
    expect(swarmTab.width).toBeLessThan(44);
    expect(swarmTab.x + swarmTab.width).toBeLessThanOrEqual(pin1440.x + 1);
    expect(pin1440.x + pin1440.width).toBeLessThanOrEqual(expand1440.x + 1);
    await app.screenshot(`${OUT}/p1-1-tabs-1440-${theme}.png`);

    await app.press("id:workbench.tab.side");
    await app.waitFor("id:side.pane");
    await app.setViewport(840, 900);
    await app.waitUntil(() => {
      const w = app.layout("id:inspector.root")?.width ?? 0;
      return w > 0 && w <= 320;
    });
    expect(app.layout("id:inspector.root")!.width).toBe(316);
    const pin840 = app.layout("id:workbench.action.pin")!;
    const expand840 = app.layout("id:workbench.expand")!;
    expect(pin840.x + pin840.width).toBeLessThanOrEqual(expand840.x + 1);
    for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
      const tab = app.layout(`id:workbench.tab.${id}`)!;
      expect(tab.hidden).toBe(false);
      expect(tab.clipped).toBe(false);
      expect(tab.width).toBeGreaterThanOrEqual(24);
      expect(tab.width).toBeLessThan(44);
      expect(tab.x + tab.width).toBeLessThanOrEqual(pin840.x + 1);
    }
    const card840 = app.layout("id:composer.card")!;
    const perm840 = app.layout("id:composer.permissionMenu")!;
    const model840 = app.layout("id:composer.modelMenu")!;
    expect(perm840.x).toBeGreaterThanOrEqual(card840.x);
    expect(perm840.x + perm840.width).toBeLessThanOrEqual(model840.x);
    expect(model840.x + model840.width).toBeLessThanOrEqual(card840.x + card840.width);
    await app.screenshot(`${OUT}/p1-1-tabs-840-${theme}.png`);

    // 1044×900 3-pane icons-only case (260pt sidebar + 524pt chat + 260pt <= 295pt icons-only inspector).
    await app.setViewport(1044, 900);
    await app.waitUntil(() => {
      const sw = app.layout("id:sidebar.root")?.width ?? 0;
      const iw = app.layout("id:inspector.root")?.width ?? 0;
      return sw > 0 && iw > 0 && iw <= 295;
    });
    expect(app.layout("id:sidebar.root")!.width).toBe(260);
    expect(app.layout("id:inspector.root")!.width).toBe(260);
    const pin1044 = app.layout("id:workbench.action.pin")!;
    const expand1044 = app.layout("id:workbench.expand")!;
    expect(pin1044.x + pin1044.width).toBeLessThanOrEqual(expand1044.x + 1);
    for (const id of ["files", "changes", "terminal", "browser", "side", "swarm"]) {
      const tab = app.layout(`id:workbench.tab.${id}`)!;
      expect(tab.hidden).toBe(false);
      expect(tab.clipped).toBe(false);
      expect(tab.width).toBeGreaterThanOrEqual(24);
      expect(tab.width).toBeLessThan(44);
      expect(tab.x + tab.width).toBeLessThanOrEqual(pin1044.x + 1);
    }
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
    await app.screenshot(`${OUT}/p1-1-tabs-1044-${theme}.png`);

    const recovery = await open("../Stage2UiP1FixesProbe.tsx", {
      platform: "macos",
      width: 260,
      height: 760,
      colorScheme: theme,
      host: { params: { scene: "narrow-side-recovery" } },
    });
    await recovery.waitFor("id:side.recovery.banner");
    await recovery.waitFor("id:side.recovery.status");
    expect(recovery.layout("id:side.recovery.status")!.width).toBeGreaterThanOrEqual(180);
    await recovery.screenshot(`${OUT}/p1-1b-narrow-recovery-${theme}.png`);
  });

  test(`P1 visual capture: fork inherited Markdown & origin badge (${theme})`, async () => {
    const app = await open("../Stage2UiP1FixesProbe.tsx", {
      platform: "macos",
      width: 960,
      height: 720,
      colorScheme: theme,
      host: { params: { scene: "fork-inherited-markdown" } },
    });
    await app.waitFor("id:chat.inherited.markdown.turn-origin-1.0");
    expect(app.texts("id:chat.inherited.source").join(" ").trim()).toBe("From Orbit parent");
    await app.screenshot(`${OUT}/p1-2-fork-inherited-${theme}.png`);
  });

  test(`P1 visual capture: sidebar single selection & zero on New conversation (${theme})`, async () => {
    const app = await open("../Stage2UiP1FixesProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      host: { params: { scene: "sidebar-selection" } },
    });
    await app.waitFor("id:sidebar.thread/proj-harness-demo/thread-demo-1");
    await app.press("id:sidebar.thread/proj-harness-demo/thread-demo-1");
    await app.waitUntil(
      () => app.accessibility("id:sidebar.thread/proj-harness-demo/thread-demo-1")?.selected === true,
    );
    await app.press("id:sidebar.thread/proj-areal/thread-bench");
    await app.waitUntil(
      () => app.accessibility("id:sidebar.thread/proj-areal/thread-bench")?.selected === true,
    );
    await app.screenshot(`${OUT}/p1-3-sidebar-selected-${theme}.png`);

    await app.press("id:sidebar.newConversation");
    await app.waitFor("id:draft.composer.view");
    expect(app.accessibility("id:sidebar.thread/proj-areal/thread-bench")?.selected).toBe(false);
    expect(app.accessibility("id:sidebar.thread/proj-harness-demo/thread-demo-1")?.selected).toBe(
      false,
    );
    await app.screenshot(`${OUT}/p1-3-sidebar-new-conv-${theme}.png`);
  });

  test(`P1 visual capture: Worktree popover clears welcome hero heading in real AppShell at 1440×900 and 1080×760 (${theme})`, async () => {
    const longBranch = "fix/nsh-stage2-dogfood-ui-p1s-and-branch-search";
    const app = await open("../Stage2UiP1FixesProbe.tsx", {
      platform: "macos",
      width: 1440,
      height: 900,
      colorScheme: theme,
      host: { params: { scene: "worktree-welcome" } },
    });
    await app.waitFor("id:workspace.titlebar");
    await app.waitFor("id:sidebar.newConversation");
    await app.press("id:sidebar.newConversation");
    await app.waitFor("id:draft.worktreeTrigger");
    await app.press("id:draft.worktreeTrigger");
    await app.waitFor("id:draft.worktreePopover");
    await app.waitFor("id:draft.worktreeBranch.main");
    await app.waitFor("id:draft.heroHeading");
    await app.press(`id:draft.worktreeBranch.${longBranch}`);
    await app.waitFor("id:draft.worktreeBranchName");
    const hero1440 = app.layout("id:draft.heroHeading")!;
    const popover1440 = app.layout("id:draft.worktreePopover")!;
    expect(popover1440.y).toBeGreaterThanOrEqual(hero1440.y + hero1440.height);
    await app.screenshot(`${OUT}/p1-4-worktree-1440-${theme}.png`);

    await app.setViewport(1080, 760);
    await app.waitFor("id:draft.worktreeBranchName");
    const hero1080 = app.layout("id:draft.heroHeading")!;
    const popover1080 = app.layout("id:draft.worktreePopover")!;
    const search1080 = app.layout("id:draft.worktreeBranchSearch")!;
    expect(popover1080.y).toBeGreaterThanOrEqual(hero1080.y + hero1080.height);
    expect(search1080.x + search1080.width).toBeLessThanOrEqual(popover1080.x + popover1080.width);
    await app.screenshot(`${OUT}/p1-4-worktree-1080-${theme}.png`);
  });
}
