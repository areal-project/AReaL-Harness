import { Notifications, Sound, type NotificationPermission } from "nsh";
import { SessionBridge } from "areal-nsh-native";
import { Application } from "nsh/desktop";
import whoosh from "../assets/snap-shot-whoosh.mp3";
import click from "../assets/snap-shot-click.mp3";
import type { SettingsContext } from "../features/settings/controls";

export type DesktopSettingsBridge = {
  launchAtLogin(): Promise<boolean>;
  setLaunchAtLogin(enabled: boolean): Promise<void>;
  permission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  openSettings(): Promise<void>;
  preview(sound: "soft-pop" | "camera-shutter"): Promise<void>;
};

function fail(code: string): never {
  throw Object.assign(Error(code), { code });
}

const desktop: DesktopSettingsBridge = {
  launchAtLogin: () => Application.launchAtLogin(),
  setLaunchAtLogin: (enabled) => Application.setLaunchAtLogin(enabled),
  permission: () => Notifications.permission(),
  requestPermission: () => Notifications.requestPermission(),
  async openSettings() {
    if (!await SessionBridge.openNotificationSettings()) fail("NOTIFICATION_SETTINGS_UNAVAILABLE");
  },
  async preview(sound) {
    if (!await Sound.available()) fail("AUDIO_UNAVAILABLE");
    const player = await Sound.load(sound === "soft-pop" ? whoosh : click);
    player.play();
    setTimeout(() => player.dispose(), Math.ceil(player.duration * 1000) + 100);
  },
};

export function createNativeSettings(bridge = desktop): NonNullable<SettingsContext["native"]> {
  return {
    async loginItem({ enabled }) {
      if (typeof enabled === "boolean") await bridge.setLaunchAtLogin(enabled);
      const actual = await bridge.launchAtLogin();
      if (enabled !== undefined && actual !== enabled) fail("LOGIN_APPROVAL_REQUIRED");
      return { enabled: actual };
    },
    async notificationStatus({ request }) {
      let permission = await bridge.permission();
      if (request && permission === "default") permission = await bridge.requestPermission();
      else if (request && permission === "denied") await bridge.openSettings();
      if (permission === "unavailable") fail("NOTIFICATION_SETTINGS_UNAVAILABLE");
      return { permission };
    },
    async retryNetworkPolicy(_, { host, target }) {
      // 只有 collect 会重新读取资料库并检查 CA，healthSummary 不验证证书。
      const result = await host.settingsRequest(target, { method: "diagnostics.collect", params: {} }) as {
        hostId?: string; generation?: string; mode?: string; checks?: { id: string; status: string }[];
      };
      if (result?.mode !== "online" || result.hostId !== target.hostId ||
          result.generation !== target.generation || !Array.isArray(result.checks)) fail("RESYNC_REQUIRED");
      for (const id of ["libraryConfig", "proxyCaCert"]) {
        const check = result.checks.find(item => item.id === id);
        if (!check) fail("UNAVAILABLE");
        if (!["ok", "notConfigured"].includes(check.status))
          fail(id === "libraryConfig" ? "PROXY_CONFIG_UNREADABLE" : "PROXY_CA_INVALID");
      }
      return { state: "ready" };
    },
    async registerShortcut() {
      // 当前扩展只有权限预检，没有截图入口。不能占用系统快捷键后忽略按键。
      return fail("CAPTURE_UNAVAILABLE");
    },
    async previewSound({ sound }) {
      if (sound !== "soft-pop" && sound !== "camera-shutter") fail("INVALID_PARAMS");
      await bridge.preview(sound);
      return { sound };
    },
  };
}

export function windowSettingsBridge(restartHostWhenIdle?: () => void | Promise<void>): SettingsContext["native"] {
  const readPerms = () => {
    try {
      const parsed = JSON.parse(SessionBridge.checkMacosPermissions()) as {
        screenAccess?: boolean;
        accessibility?: boolean;
      };
      return {
        screenAccess: parsed.screenAccess === true,
        accessibility: parsed.accessibility === true,
      };
    } catch {
      return { screenAccess: false, accessibility: false };
    }
  };
  return {
    ...createNativeSettings(),
    ...(restartHostWhenIdle
      ? {
          relaunch: async () => {
            await restartHostWhenIdle();
            return { restarted: true };
          },
        }
      : {}),
    screenAccess: async () => ({ granted: readPerms().screenAccess }),
    accessibility: async () => ({ granted: readPerms().accessibility }),
  };
}
