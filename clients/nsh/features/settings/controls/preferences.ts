import { DEFAULT_THEME_INPUTS } from "../../../../../packages/ui-tokens/src/generated/theme-defaults";
import type {
  WorkbenchSnapShotSettings,
  WorkbenchSnapShotShortcut,
} from "../../../../gui/packages/client/generated/host-protocol";
import { requireValue, safeObject, text } from "../crud/session";
import { copy, integer, object, page, type SettingsContext } from "./state";
import type { Fields } from "./wire";

type Variant = "light" | "dark";
const uiFonts = ["system", "Arial", "Georgia", "PingFang"];
const codeThemes = [
  "areal-light",
  "areal-dark",
  "github-light",
  "github-dark",
  "vitesse-light",
  "vitesse-dark",
  "min-light",
  "min-dark",
  "github-light-high-contrast",
  "github-dark-high-contrast",
  "catppuccin-latte",
  "catppuccin-mocha",
];
export type SharedTheme = {
  variant: Variant;
  palette: {
    background: string;
    foreground: string;
    accent: string;
    contrast: number;
    translucentSidebar: boolean;
  };
  fonts: { uiFont: string; contentFont: string; codeFont: string };
  codeTheme: string;
};
const prefix = "areal-theme-v1:";
function theme(variant: Variant): SharedTheme {
  return {
    variant,
    palette: { ...DEFAULT_THEME_INPUTS[variant], translucentSidebar: true },
    fonts: { uiFont: "system", contentFont: "inherit", codeFont: "system" },
    codeTheme: "areal-" + variant,
  };
}
function checkTheme(raw: unknown, variant: Variant) {
  safeObject(raw);
  const data = object(raw),
    p = object(data.palette),
    f = object(data.fonts);
  requireValue(
    data.variant === variant &&
      codeThemes.includes(String(data.codeTheme)) &&
      typeof data.codeTheme === "string",
  );
  requireValue(
    [p.background, p.foreground, p.accent].every(
      (v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v),
    ),
  );
  requireValue(
    typeof p.contrast === "number" &&
      p.contrast >= 0 &&
      p.contrast <= 100 &&
      typeof p.translucentSidebar === "boolean",
  );
  requireValue(
    typeof f.uiFont === "string" &&
      uiFonts.includes(f.uiFont) &&
      typeof f.contentFont === "string" &&
      ["inherit", ...uiFonts].includes(f.contentFont) &&
      typeof f.codeFont === "string" &&
      ["system", "Menlo", "Courier"].includes(f.codeFont),
  );
  return data as SharedTheme;
}
export function parseSettingsTheme(input: string, variant: Variant) {
  const value = input.trim();
  requireValue(value.startsWith(prefix));
  return checkTheme(JSON.parse(value.slice(prefix.length)), variant);
}
export function themeContrast({ palette: p }: SharedTheme) {
  function luminance(hex: string) {
    return [0.2126, 0.7152, 0.0722].reduce((sum, w, i) => {
      const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
      return sum + w * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
  }
  const a = luminance(p.background),
    b = luminance(p.foreground);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return { ratio, warning: ratio < 4.5 };
}
function preferences<T extends Fields>(
  ctx: SettingsContext,
  name: string,
  defaults: T,
  validate: (data: T) => void,
  domain = name,
) {
  const p = page(ctx, name, { preferences: defaults }, domain);
  const value = () => copy(p.values.preferences as T);
  function checked(data: Fields) {
    safeObject(data);
    requireValue(
      Object.keys(data).every(
        (k) => Object.hasOwn(defaults, k) && typeof data[k] === typeof defaults[k],
      ),
    );
    const next = { ...defaults, ...data };
    validate(next);
    return { preferences: next };
  }
  function update(patch: Partial<T>) {
    const next = checked({ ...value(), ...patch });
    p.local(next, next);
  }
  return {
    p,
    value,
    api: {
      ...p.api,
      update,
      restore: () => p.restore((data) => {
        const saved = object(data.preferences);
        // 旧 General 记录仍含独立快捷键，保留其余偏好，发送行为只读 Composer。
        if (name === "general") delete saved.sendShortcut;
        return checked(saved);
      }),
      reset: () => update(defaults),
    },
  };
}
export function createAppearanceController(ctx: SettingsContext) {
  const { api, value } = preferences(
    ctx,
    "appearance",
    {
      light: theme("light"),
      dark: theme("dark"),
      contentSize: 14,
      fontSizePx: 12,
      showLineNumbers: true,
      wrapLongLines: false,
      reducedMotion: "system",
      pointerCursor: false,
      fontSmoothing: true,
      diffMarkers: "color",
    },
    (v) => {
      integer(v.contentSize, 12, 24);
      integer(v.fontSizePx, 10, 24);
      requireValue(
        ["system", "on", "off"].includes(v.reducedMotion) &&
          ["color", "signs"].includes(v.diffMarkers),
      );
      checkTheme(v.light, "light");
      checkTheme(v.dark, "dark");
    },
  );
  return {
    ...api,
    exportTheme: (variant: Variant) => prefix + JSON.stringify(value()[variant]),
    importTheme: (variant: Variant, input: string) =>
      api.update({ [variant]: parseSettingsTheme(input, variant) }),
    resetTheme: (variant: Variant) => api.update({ [variant]: theme(variant) }),
    preview: (variant: Variant) => ({ ...value(), ...themeContrast(value()[variant]) }),
  };
}
export function createLabsController(ctx: SettingsContext, bots = false) {
  return preferences(ctx, "labs", { bots }, () => {}).api;
}
const shortcuts = { pinSummary: "⌘+⇧+S", threadFind: "⌘+F" };
export function captureShortcut(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}) {
  const mods = [
    event.metaKey && "⌘",
    event.ctrlKey && "Ctrl",
    event.altKey && "⌥",
    event.shiftKey && "⇧",
  ].filter(Boolean);
  requireValue(mods.length && /^[a-z0-9]$/i.test(event.key));
  return [...mods, event.key.toUpperCase()].join("+");
}
function library(p: ReturnType<typeof page>, ctx: SettingsContext, key: string, value: unknown) {
  return p.command(
    "library.command",
    { sourceId: ctx.target.sourceId, operation: "settings", key, value },
    (r) => ({
      settings: { ...object(p.values.settings ?? {}), ...object(object(r).settings), [key]: value },
    }),
  );
}
type GeneralSettings = {
  httpProxy: string;
  httpProxyNoProxy: string;
  httpProxyCaCertPath: string;
  hardwareAcceleration: boolean;
  betaUpdates: boolean;
  showInMenuBar: boolean;
  fileOpenTarget: "system" | "finder" | "zed" | "vscode" | "cursor";
};
export function createGeneralController(ctx: SettingsContext) {
  const { api, p } = preferences(
    ctx,
    "general",
    {
      ...shortcuts,
      nextPromptSuggestions: true,
      terminalLocation: "right",
      showBottomPanelControl: true,
    },
    (v) => {
      requireValue(
        ["bottom", "right"].includes(v.terminalLocation),
      );
      for (const s of [v.pinSummary, v.threadFind])
        requireValue(/^(?=.+\+)(⌘\+)?(Ctrl\+)?(⌥\+)?(⇧\+)?[A-Z0-9]$/.test(s));
      requireValue(v.pinSummary !== v.threadFind);
    },
    "library",
  );
  function save<K extends keyof GeneralSettings>(key: K, value: GeneralSettings[K]) {
    if (typeof value === "string")
      requireValue([...value].length <= 4096 && !/[\x00-\x1f\x7f]/.test(value));
    if (key === "httpProxy" && value) {
      requireValue(
        typeof value === "string" && /^https?:\/\/[^/?#@\s\\]+\/?$/i.test(value),
        "Unsupported proxy",
      );
      requireValue(new URL(value).hostname);
    }
    if (key === "httpProxyCaCertPath" && value) requireValue(String(value).startsWith("/"));
    return library(p, ctx, key, value);
  }
  return {
    ...api,
    save,
    recordShortcut: (key: keyof typeof shortcuts, event: Parameters<typeof captureShortcut>[0]) =>
      api.update({ [key]: captureShortcut(event) }),
    resetShortcut: (key: keyof typeof shortcuts) => api.update({ [key]: shortcuts[key] }),
    retryNetworkPolicy: () => p.native("retryNetworkPolicy"),
    loginItem: (enabled?: boolean) => p.native("loginItem", { enabled }),
    notificationStatus: (request = false) => p.native("notificationStatus", { request }),
    status: () => p.query("updates", { method: "host.updateStatus", params: {} }),
    updateHost(action: "prepare" | "apply", targetVersion: string, strategy?: "ifIdle" | "cancel") {
      text(targetVersion);
      return p.write(
        "host.update",
        (requestId) =>
          p.request({
            method: "host.update",
            params: {
              requestId,
              expectedGeneration: ctx.target.generation,
              action,
              targetVersion,
              strategy,
            },
          }),
        (result) => ({ update: result }),
        "local",
        targetVersion,
        action,
      );
    },
    diagnostics: () => p.query("diagnostics", { method: "diagnostics.healthSummary", params: {} }),
    applyShell: (settings: Fields, networkPolicy: Fields, power: Fields) =>
      p.set({ settings, networkPolicy, power, directSupported: false }),
  };
}
export function checkSnapShotShortcut(
  shortcut: WorkbenchSnapShotShortcut,
  occupied: string[] = Object.values(shortcuts),
) {
  if ("kind" in shortcut) {
    requireValue(
      shortcut.kind === "both-shift-keys" ||
        (shortcut.kind === "modifier-pair" &&
          ["shift", "meta", "control", "alt"].includes(shortcut.modifier)),
    );
    return;
  }
  text(shortcut.key);
  requireValue([...shortcut.key].length <= 64 && !/[\x00-\x1f\x7f]/.test(shortcut.key));
  const flags = [
    shortcut.metaKey,
    shortcut.ctrlKey,
    shortcut.altKey,
    shortcut.shiftKey,
    shortcut.modKey,
  ];
  requireValue(flags.every((f) => typeof f === "boolean") && flags.some(Boolean));
  const combo = [
    (shortcut.modKey || shortcut.metaKey) && "⌘",
    shortcut.ctrlKey && "Ctrl",
    shortcut.altKey && "⌥",
    shortcut.shiftKey && "⇧",
    shortcut.key.toUpperCase(),
  ]
    .filter(Boolean)
    .join("+");
  requireValue(
    ![...occupied, "⌘+Q", "⌘+W", "⌘+C", "⌘+V", "⌘+X", "⌘+Z"].includes(combo),
    "Shortcut conflict",
  );
}
export function createSnapShotsController(ctx: SettingsContext) {
  const p = page(ctx, "snapshots", {}, "library");
  return {
    ...p.api,
    save(settings: WorkbenchSnapShotSettings, occupied?: string[]) {
      checkSnapShotShortcut(settings.snapShotShortcut, occupied);
      return library(p, ctx, "snapShot", settings);
    },
    screenAccess: () => p.native("screenAccess"),
    accessibility: () => p.native("accessibility"),
    previewSound: (sound: WorkbenchSnapShotSettings["snapShotSound"]) =>
      p.native("previewSound", { sound }),
    registerShortcut(shortcut: WorkbenchSnapShotShortcut, occupied?: string[]) {
      checkSnapShotShortcut(shortcut, occupied);
      return p.native("registerShortcut", { shortcut });
    },
  };
}
export function browserPreferences(ctx: SettingsContext) {
  return preferences(ctx, "browserPreferences", { browserPrefetch: true }, () => {}).api;
}
