import { expect, open, test } from "nsh/test";
import { createNativeSettings, type DesktopSettingsBridge } from "../app-shell/nativeSettings";
import { createGeneralController, createSnapShotsController, type SettingsContext } from "../features/settings/controls";

function fixture(id: string, overrides: Partial<DesktopSettingsBridge> = {}) {
  const calls: unknown[] = [];
  let login = false;
  const bridge: DesktopSettingsBridge = {
    launchAtLogin: async () => login,
    setLaunchAtLogin: async (next) => { calls.push(next); login = next; },
    permission: async () => "default",
    requestPermission: async () => { calls.push("prompt"); return "granted"; },
    openSettings: async () => { calls.push("settings"); },
    preview: async (sound) => { calls.push(sound); },
    ...overrides,
  };
  const ctx: SettingsContext = {
    target: { hostId: id, generation: "g", connectionId: "c", sourceId: "s" },
    host: {
      connectionIdentity: () => ({ generation: "g", connectionId: "c" }),
      async settingsRequest(target, call) {
        calls.push(call);
        return { mode: "online", hostId: target.hostId, generation: "g",
          checks: [{ id: "libraryConfig", status: "ok" }, { id: "proxyCaCert", status: "notConfigured" }] };
      },
    },
    native: createNativeSettings(bridge),
  };
  return { calls, ctx, general: createGeneralController(ctx), shots: createSnapShotsController(ctx) };
}

test("login reflects macOS readback and does not confirm rejected approval", async () => {
  const { general, calls } = fixture("login");
  expect(await general.loginItem()).toBe(true);
  expect(general.snapshot().values.loginItem).toEqual({ enabled: false });
  expect(await general.loginItem(true)).toBe(true);
  expect(general.snapshot().values.loginItem).toEqual({ enabled: true });
  expect(calls).toEqual([true]);
  const denied = fixture("login-denied", { launchAtLogin: async () => false });
  expect(await denied.general.loginItem(true)).toBe(false);
  expect(denied.general.snapshot().errors.loginItem).toBe("LOGIN_APPROVAL_REQUIRED");
});
test("notifications read without prompting, request on action, and route denied to Settings", async () => {
  const { general, calls } = fixture("notifications");
  await general.notificationStatus();
  expect(calls.length).toBe(0);
  expect(await general.notificationStatus(true)).toBe(true);
  expect(general.snapshot().values.notificationStatus).toEqual({ permission: "granted" });
  expect(calls).toEqual(["prompt"]);
  const denied = fixture("denied", { permission: async () => "denied" });
  await denied.general.notificationStatus(true);
  expect(denied.calls).toEqual(["settings"]);
  const broken = fixture("broken", { permission: async () => { throw Error("denied"); } });
  expect(await broken.general.notificationStatus()).toBe(false);
  expect(broken.general.snapshot().errors.notificationStatus).toBe("UNAVAILABLE");
});
test("proxy check binds the online diagnostics bundle to this Host and checks CA and library", async () => {
  const { general, ctx, calls } = fixture("proxy");
  expect(await general.retryNetworkPolicy()).toBe(true);
  expect(calls).toEqual([{ method: "diagnostics.collect", params: {} }]);
  ctx.host.settingsRequest = async () => ({ mode: "online", hostId: "proxy", generation: "g",
    checks: [{ id: "libraryConfig", status: "ok" }, { id: "proxyCaCert", status: "error" }] });
  expect(await general.retryNetworkPolicy()).toBe(false);
  expect(general.snapshot().errors.retryNetworkPolicy).toBe("PROXY_CA_INVALID");
  ctx.host.settingsRequest = async () => ({ generation: "old" });
  expect(await general.retryNetworkPolicy()).toBe(false);
  ctx.host.settingsRequest = async () => { throw Error("offline"); };
  expect(await general.retryNetworkPolicy()).toBe(false);
});
test("preview passes selected sound to player and surfaces playback failure", async () => {
  const { shots, calls } = fixture("preview");
  expect(await shots.previewSound("soft-pop")).toBe(true);
  expect(calls).toEqual(["soft-pop"]);
  const bad = fixture("bad-preview", { preview: async () => { throw Error("audio denied"); } });
  expect(await bad.shots.previewSound("camera-shutter")).toBe(false);
  expect(bad.shots.snapshot().errors.previewSound).toBe("UNAVAILABLE");
});
test("shortcut validates collisions and refuses global binding without a capture owner", async () => {
  const { shots } = fixture("shortcut");
  expect(() => shots.registerShortcut({ key: "q", metaKey: true, shiftKey: false, ctrlKey: false, altKey: false, modKey: false })).toThrow();
  expect(await shots.registerShortcut({ kind: "both-shift-keys" })).toBe(false);
  expect(shots.snapshot().errors.registerShortcut).toBe("CAPTURE_UNAVAILABLE");
});

test("AppShell mounts native actions and disables real updates for headless runs", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", { platform: "macos", width: 1280, height: 900 });
  await app.waitFor("id:surface.settings");
  await app.press("id:surface.settings");
  await app.press("id:settings.nav.general");
  await app.waitFor("id:settings.general.loginItem.switch");
  await app.waitFor("id:settings.general.notificationStatus.check");
  await app.waitFor("id:settings.general.retryNetwork");
  await app.waitFor("id:settings.general.appUpdate.check");
  expect(app.accessibility("id:settings.general.appUpdate.check")?.disabled).toBe(true);
  await app.press("id:settings.nav.snapshots");
  await app.waitFor("id:settings.snapshots.registerShortcut.button");
  await app.waitFor("id:settings.snapshots.previewSound.button");
});
