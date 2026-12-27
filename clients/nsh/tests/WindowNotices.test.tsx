import { createWindowToastRouter } from "../ui-kit/windowToastRouter";
import { expect, open, test } from "nsh/test";
import { createMainWindowLifecycle } from "../app-shell/windowLifecycle";

test("a second desktop launch focuses the existing main window and releases its listener", () => {
  let reopen: (() => void) | undefined;
  let focused = 0;
  const lifecycle = createMainWindowLifecycle({
    isMacOS: false,
    getWindow: id => id === "main" ? { focus: () => focused++, hide() {} } : null,
    onReopen: listener => {
      reopen = listener;
      return () => { reopen = undefined; };
    },
  });
  reopen?.();
  expect(focused).toBe(1);
  lifecycle.dispose();
  expect(reopen).toBeUndefined();
});

test("main and Settings keep independent notices and Settings unmount drops pending messages", async () => {
  const app = await open("./WindowNoticesProbe.tsx", { platform: "macos", clock: {} });
  await app.press("Both");
  await app.clock!.runFor(300);
  expect(app.accessibility("id:shell.notice")?.label).toBe("Main saved");
  expect(app.accessibility("id:settings.notice")?.label).toBe("Settings saved");
  await app.window("native-settings").pressClose();
  await app.press("Both");
  await app.press("Open");
  await app.clock!.runFor(300);
  expect(app.window("native-settings").state()?.visible).toBe(true);
  expect(app.count("id:settings.notice")).toBe(0);
  expect(app.accessibility("id:shell.notice")?.label).toBe("Main saved");
});

test("a native wake refreshes the connected shell once", async () => {
  const app = await open("./WakeProbe.tsx", { platform: "macos", width: 1120, height: 800 });
  await app.waitFor("Refreshes 0");
  await app.wake();
  expect(app.count("Refreshes 1")).toBe(1);
  await app.wake();
  expect(app.count("Refreshes 2")).toBe(1);
});

test("late unmount cannot unregister a replacement host or redirect closed-window notices", () => {
  const router = createWindowToastRouter();
  const seen: string[] = [];
  const stopMain = router.register("main", ({ message }) => seen.push("main " + message));
  const stopOld = router.register("native-settings", () => seen.push("old"));
  const stop = router.register("native-settings", ({ message }) => seen.push("settings " + message));
  stopOld();
  router.notify("saved", "native-settings");
  stop();
  router.notify("late", "native-settings");
  router.notify("ready");
  stopMain();
  router.notify("late");
  expect(seen).toEqual(["settings saved", "main ready"]);
});
