import { expect, open, test } from "nsh/test";
import { surfacePalette } from "../ui-kit/desktopTokens";

const desktop = { platform: "macos" as const, colorScheme: "light" as const, width: 1280, height: 900 };

test("Sidebar hover keeps selection distinct and restores its fill", async () => {
  const app = await open("../verification/Demo.tsx", desktop);
  const thread = "id:sidebar.thread/proj-stage0/thread-stage0";
  await app.waitFor(thread);
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    const p = surfacePalette(scheme);
    await app.hover(thread);
    expect(app.viewStyle(thread)?.backgroundColor).toBe(p.navSelectedHover);
    await app.hover(thread + "-alt");
    expect(app.viewStyle(thread)?.backgroundColor).toBe(p.navSelected);
    expect(app.viewStyle(thread + "-alt")?.backgroundColor).toBe(p.navHover);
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
    expect(app.viewStyle("id:native.settings.shell")?.backgroundColor?.slice(0, 7)).toBe(
      surfacePalette(scheme).bg,
    );
  }
});
