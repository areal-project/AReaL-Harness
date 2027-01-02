import { expect, open, test } from "nsh/test";
import { userBubbleStyle } from "../features/chat/UserBubble";
import { sidebarSurfaceTint } from "../ui-kit/design";
import { contrastRatio, hairlineTokens, surfacePalette, tokens } from "../ui-kit/desktopTokens";

const desktop = { platform: "macos" as const, colorScheme: "light" as const, width: 1280, height: 900 };

test("Sidebar hover keeps selection distinct and restores its fill", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", desktop);
  const thread = "id:sidebar.thread/proj-areal/thread-main";
  const other = "id:sidebar.thread/proj-areal/thread-task-101";
  await app.waitFor(thread);
  await app.press(thread);
  await app.waitFor("Loaded thread thread-main");
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    const p = surfacePalette(scheme);
    const sidebarBg = app.viewStyle("id:sidebar.root")?.backgroundColor;
    expect(sidebarBg).toBe(sidebarSurfaceTint(scheme, true));
    if (scheme === "light") {
      expect(sidebarBg).not.toBe(p.sidebarPanel);
    }
    await app.hover(thread);
    expect(app.viewStyle(thread)?.backgroundColor).toBe(p.navSelectedHover);
    await app.hover(other);
    expect(app.viewStyle(thread)?.backgroundColor).toBe(p.navSelected);
    expect(app.viewStyle(other)?.backgroundColor).toBe(p.navHover);
  }
});

test("Settings child shares the application theme across appearance changes", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", desktop);
  await app.waitFor("id:surface.settings");
  await app.hover("id:surface.tasks");
  expect(app.viewStyle("id:surface.tasks")?.backgroundColor).toBe(surfacePalette("light").navHover);
  await app.press("id:surface.settings");
  await app.waitFor("id:native.settings.shell");
  expect(app.window("native-settings").state()?.visible).toBe(true);
  for (const scheme of ["dark", "light"] as const) {
    await app.setColorScheme(scheme);
    expect(app.viewStyle("id:settings.shell.body")?.backgroundColor?.slice(0, 7)).toBe(
      surfacePalette(scheme).bg,
    );
    expect(app.viewStyle("id:settings.shell.nav")?.backgroundColor).toBe(
      sidebarSurfaceTint(scheme, app.window("native-settings").state()?.focused ?? true),
    );
  }
});

test("Dark user bubble uses calm neutral surface with subtle border and high text contrast", () => {
  const dark = surfacePalette("dark");
  const light = surfacePalette("light");
  expect(dark.userBubble).toBe("#26262b");
  expect(dark.userBorder).toBe("#34343b");
  expect(contrastRatio(dark.text, dark.userBubble)).toBeGreaterThan(13);
  expect(light.userBubble).toBe("#e8f1ff");
  expect(light.userBorder).toBe("#d6e4fa");
});

test("UserBubble renders calm neutral stationery in Light and crisp charcoal in Dark with continuous corners", () => {
  const light = surfacePalette("light");
  const dark = surfacePalette("dark");
  const lightStyle = userBubbleStyle("light");
  const darkStyle = userBubbleStyle("dark");

  expect(lightStyle.backgroundColor).toBe(light.surfaceElevated);
  expect(lightStyle.backgroundColor).not.toBe(light.userBubble);
  expect(lightStyle.borderWidth).toBe(tokens.border.hairline);
  expect(lightStyle.borderColor).toBe(hairlineTokens("light").resting);
  expect(lightStyle.borderCurve).toBe("continuous");
  expect(contrastRatio(light.text, light.surfaceElevated)).toBeGreaterThanOrEqual(4.5);

  expect(darkStyle.borderWidth).toBe(tokens.border.hairline);
  expect(darkStyle.borderColor).toBe(dark.userBorder);
  expect(darkStyle.borderCurve).toBe("continuous");
  expect(userBubbleStyle("light", true).backgroundColor).toBe(light.accent);
  expect(userBubbleStyle("dark", true).backgroundColor).toBe(dark.accent);
});
