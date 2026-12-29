import { expect, open, test } from "nsh/test";

for (const colorScheme of ["light", "dark"] as const) {
  test("workbench file inspector and retained terminal tabs · " + colorScheme, async () => {
    const app = await open("../StandaloneShellProbe.tsx", {
      width: colorScheme === "light" ? 1180 : 840, height: 800, colorScheme,
    });
    await app.waitFor("Loaded thread thread-main");
    await app.press("id:files.toggle");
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
    await terminal.press("id:terminal.toggle");
    await terminal.press("id:terminal.add");
    await terminal.press("id:terminal.tab.1");
    const first = terminal.layout("id:terminal.tab.1")!;
    const second = terminal.layout("id:terminal.tab.2")!;
    expect(first.width > 0 && first.x + first.width <= second.x).toBe(true);
    await terminal.screenshot(".nsh/visual/tabs-" + colorScheme + ".png");
  });
}
