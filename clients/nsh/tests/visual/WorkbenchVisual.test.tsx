import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) {
  test("workbench file inspector and retained terminal tabs · " + colorScheme, async () => {
    const app = await open("../StandaloneShellProbe.tsx", {
      width: colorScheme === "light" ? 1180 : 840, height: 800, colorScheme,
    });
    await app.waitFor("Loaded thread thread-main");
    await app.press("id:workbench.toggle");
    await app.waitFor("src");
    await app.press("src");
    await app.press("hello.ts");
    await app.waitFor("id:files.editor");
    const tree = app.layout("id:files.tree")!;
    const editor = app.layout("id:files.editor")!;
    expect(tree.width >= 100 && editor.width >= 100 && tree.x + tree.width <= editor.x + 1).toBe(true);
    await app.screenshot(".nsh/visual/files-" + colorScheme + ".png");

    const terminal = await open("./ProdTerminalRunningApp.tsx", { width: 1000, height: 740, colorScheme });
    await terminal.waitFor("id:chat.turn/turn-1/a1");
    await terminal.press("id:workbench.toggle");
    await terminal.waitFor("id:workbench.tab.terminal");
    await terminal.press("id:workbench.tab.terminal");
    await terminal.press("id:terminal.add");
    await terminal.press("id:terminal.tab.1");
    const first = terminal.layout("id:terminal.tab.1")!;
    const second = terminal.layout("id:terminal.tab.2")!;
    expect(first.width > 0 && first.x + first.width <= second.x).toBe(true);
    await terminal.screenshot(".nsh/visual/tabs-" + colorScheme + ".png");
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  test("840pt inspector preserves Composer hit targets · " + colorScheme, async () => {
    const app = await open("./ProdChatApp.tsx", { width: 840, height: 800, colorScheme });
    await app.waitFor("id:chat.turn/turn-1/a1");
    await app.press("id:workbench.toggle");
    for (const mode of ["files", "side"]) {
      await app.press("id:workbench.tab." + mode);
      await app.waitFor("id:" + mode + ".pane");
      for (const expanded of [false, true]) {
        if (expanded) await app.press("id:workbench.expand");
        const permission = app.layout("id:composer.permissionMenu")!;
        const model = app.layout("id:composer.modelMenu")!;
        if (!expanded) await app.screenshot(".nsh/visual/840-" + mode + "-" + colorScheme + ".png");
        expect(app.layout("id:inspector.root")!.width).toBe(316);
        expect(permission.hidden || permission.clipped || model.hidden || model.clipped).toBe(false);
        expect(permission.x + permission.width + 6).toBeLessThanOrEqual(model.x);
        expect(permission.width).toBeGreaterThanOrEqual(120);
        expect(model.width).toBeGreaterThanOrEqual(125);
        expect(Math.min(permission.height, model.height)).toBeGreaterThanOrEqual(28);
      }
      await app.press("id:workbench.expand");
    }
    // At 1044pt the sidebar returns beside 524pt of chat and a minimum-width inspector.
    await app.setViewport(1044, 800);
    await app.waitUntil(() => app.layout("id:sidebar.root")?.width === 260);
    expect(app.layout("id:inspector.root")!.width).toBe(260);
  });
}

test("desktop Explorer keeps the default and expanded widths", async () => {
  const app = await open("./ProdChatApp.tsx", { width: 1280, height: 900 });
  await app.waitFor("id:chat.turn/turn-1/a1");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:files.pane");
  expect(app.layout("id:sidebar.root")!.width).toBe(260);
  expect(app.layout("id:inspector.root")!.width).toBe(496);
  await app.press("id:sidebar.collapse");
  await app.waitFor("id:sidebar.expand");
  expect(app.layout("id:inspector.root")!.width).toBe(540);
  await app.drag("label:Resize file explorer", { x: 250 });
  expect(app.layout("id:files.explorerPanel")!.width).toBe(219);
  expect(app.layout("id:files.previewPanel")!.width).toBeGreaterThanOrEqual(320);
  await app.setViewport(1440, 900);
  expect(app.layout("id:inspector.root")!.width).toBe(540);
  await app.press("id:workbench.expand");
  expect(app.layout("id:inspector.root")!.width).toBe(820);
  await app.drag("label:Resize file explorer", { x: 250 });
  expect(app.layout("id:files.explorerPanel")!.width).toBe(280);
  expect(app.layout("id:files.previewPanel")!.width).toBeGreaterThanOrEqual(320);
});

for (const colorScheme of ["dark", "light"] as const) {
  test("Native title bar clears the traffic lights once · " + colorScheme, async () => {
    const app = await open("./ProdChatApp.tsx", { width: 1280, height: 800, colorScheme });
    await app.waitFor("id:chat.turn/turn-1/a1");
    const checkInset = (id: string) => {
      const x = app.layout(id)!.x;
      expect(x).toBeGreaterThanOrEqual(88);
      expect(x).toBeLessThanOrEqual(108);
    };
    checkInset("id:sidebar.collapse");
    await app.screenshot(".nsh/visual/titlebar-" + colorScheme + ".png");
    await app.press("id:sidebar.collapse");
    await app.waitFor("id:sidebar.expand");
    checkInset("id:sidebar.expand");
    await app.screenshot(".nsh/visual/titlebar-collapsed-" + colorScheme + ".png");
  });
}
