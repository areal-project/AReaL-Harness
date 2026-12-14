import { expect, open, test } from "nsh/test";

test("official agent locates the offline window and its controls", async () => {
  // 无头模式默认是手机，attach 则只允许无选项打开现有窗口。
  const app = await open("../verification/Demo.tsx", { platform: "macos" }).catch((error: unknown) => {
    if (!String(error).includes("`platform` is unsupported with --attach")) throw error;
    return open("../verification/Demo.tsx");
  });
  await app.waitFor("Stage 0 Host history loaded");
  expect(app.windowIds()).toContain("main");
  for (const id of [
    "sidebar.root",
    "sidebar.resize",
    "sidebar.project/proj-stage0",
    "sidebar.thread/proj-stage0/thread-stage0",
    "chat.list",
    "chat.turn/turn-0/item-0",
    "composer.input",
    "composer.send",
  ]) {
    const selector = `id:${id}`;
    const layout = app.layout(selector);
    const ax = app.accessibility(selector);
    const style = app.viewStyle(selector);
    console.log(JSON.stringify({
      id, count: app.count(selector), layout, style,
      role: ax?.role ?? null, disabled: ax?.disabled ?? null,
      axIdentifier: null, focus: null, selection: null,
    }));
    expect(app.count(selector)).toBe(1);
    expect(Boolean(ax?.role)).toBe(true);
    expect(style?.effectiveOpacity).toBeGreaterThan(0);
    expect(layout?.hidden).toBe(false);
    expect(layout?.clipped).toBe(false);
    expect(layout?.width).toBeGreaterThan(0);
    expect(layout?.height).toBeGreaterThan(0);
  }
  const before = app.layout("id:sidebar.root")!.width;
  await app.press("id:sidebar.resize");
  await app.waitUntil(() => app.layout("id:sidebar.root")!.width > before);
  await app.press("Narrow");
  await app.waitUntil(() => app.layout("id:sidebar.root")!.width === before);
});
