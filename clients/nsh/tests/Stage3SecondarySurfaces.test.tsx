import { expect, open, test } from "nsh/test";
import {
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_NAV_WIDTH,
} from "../ui-kit/design";
import { hairlineTokens } from "../ui-kit/desktopTokens";

test("Stage 3B: SettingsShell enforces 224/740 geometry, Tasks sheet wires layerStack, and Side/Browser/Terminal expose Wave B chrome", async () => {
  expect(SETTINGS_NAV_WIDTH).toBe(224);
  expect(SETTINGS_CONTENT_MAX_WIDTH).toBe(740);
  expect(hairlineTokens("light").width).toBe(0.5);
  expect(hairlineTokens("dark").width).toBe(0.5);

  const app = await open("./Stage3SecondarySurfacesProbe.tsx", {
    platform: "linux",
    width: 1120,
    height: 760,
  });

  // 1. Settings 224/740 几何与无 Card-in-Card 壳层验证。
  await app.waitFor("id:settings.shell");
  await app.waitFor("id:settings.shell.nav");
  expect(app.texts()).toContain("224/740");
  const navStyle = app.viewStyle("id:settings.shell.nav");
  expect(navStyle?.borderWidths?.[1]).toBeGreaterThan(0);
  expect(navStyle?.borderWidths?.[1]).toBeLessThanOrEqual(1);
  expect(app.layout("id:settings.shell.nav")?.width).toBe(224);

  // 2. Native Tasks 行卡片与 TaskDetailSheet 接入 layerStack（Escape LIFO 关闭）。
  await app.press("id:stage3b.tab.tasks");
  await app.waitFor("id:stage3b.task.row");
  await app.press("id:stage3b.task.row.details");
  await app.waitFor("id:stage3b.task.sheet.body");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:stage3b.task.sheet.body") === 0);

  // 3. SidePane 紧凑顶栏与输入卡验证。
  await app.press("id:stage3b.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("id:side.composer.card");

  // 4. BrowserPane Route A+ 极简两行壳与显式 ⌖ 选区按钮。
  await app.press("id:stage3b.tab.browser");
  await app.waitFor("id:browser.pane");
  await app.waitFor("id:browser.toolbar");
  await app.waitFor("id:browser.picker");

  // 5. TerminalPane 顶栏、状态圆点、清屏与关闭控件。
  await app.press("id:stage3b.tab.terminal");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.header");
  await app.waitFor("id:terminal.statusDot");
  await app.waitFor("id:terminal.clear");
  await app.press("id:terminal.clear");
});
