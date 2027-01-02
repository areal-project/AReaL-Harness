import { tr } from "../shared/i18n";
import { cleanup, effect, keymap, platform } from "nsh";
import { Menu, Window, isAvailable as desktopAvailable, type MenuItem } from "nsh/desktop";
import type { ShellActionId, WindowFocusGuard } from "../shared/focusGuard";

export type ShellAction = {
  id: ShellActionId;
  label: string;
  shortcut: string;
  onSelect: () => void;
};

/**
 * 构造菜单与快捷键动作：每个动作在创建时绑定当前窗口代次（或显式传入预期代次），
 * 触发时由 `WindowFocusGuard` 核验 key window、first responder、IME 与窗口代次一致性。
 */
export function shellActions(
  search: () => void,
  create: () => void,
  find: () => void,
  step: (direction: "next" | "prev") => void,
  guard?: WindowFocusGuard,
  expectedWindowGeneration?: number,
): ShellAction[] {
  const boundGeneration = expectedWindowGeneration ?? guard?.getWindowGeneration() ?? 1;
  const wrap = (id: ShellActionId, handler: () => void) => () => {
    if (guard && !guard.canDispatchAction(id, boundGeneration).allowed) return;
    handler();
  };
  return [
    {
      id: "search",
      get label() { return tr("Search conversations"); },
      shortcut: "mod+k",
      onSelect: wrap("search", search),
    },
    {
      id: "create",
      get label() { return tr("New conversation"); },
      shortcut: "mod+n",
      onSelect: wrap("create", create),
    },
    {
      id: "find",
      get label() { return tr("Find in conversation"); },
      shortcut: "mod+f",
      onSelect: wrap("find", find),
    },
    {
      id: "findNext",
      get label() { return tr("Next match"); },
      shortcut: "mod+g",
      onSelect: wrap("findNext", () => step("next")),
    },
    {
      id: "findPrev",
      get label() { return tr("Previous match"); },
      shortcut: "mod+shift+g",
      onSelect: wrap("findPrev", () => step("prev")),
    },
  ];
}

export type Actions = ReturnType<typeof shellActions>;

export type SurfaceMenuAction = {
  id: "settings" | "tasks" | "trajectory";
  label: string;
  visible?: () => boolean;
  shortcut?: string;
  onSelect: () => void;
};

/** 构造 macOS 原生程序坞右键菜单项，与应用菜单栏共享同一命令处理器（无托盘图标）。 */
export function buildDockMenuItems(
  actions: Actions,
  surfaceActions?: SurfaceMenuAction[],
): MenuItem[] {
  const createAction = actions.find((a) => a.id === "create");
  const settingsAction = surfaceActions?.find((a) => a.id === "settings");
  const items: MenuItem[] = [];
  if (createAction) {
    items.push({
      label: createAction.label,
      symbol: "square.and.pencil",
      shortcut: createAction.shortcut,
      onSelect: createAction.onSelect,
    });
  }
  if (settingsAction && settingsAction.visible?.() !== false) {
    items.push({
      label: settingsAction.label,
      symbol: "gearshape",
      shortcut: settingsAction.shortcut,
      onSelect: settingsAction.onSelect,
    });
  }
  return items;
}

export type DockMenuRuntime = {
  os?: string;
  available?: boolean;
  hasMainWindow?: () => boolean;
  setDockMenu?: (items: readonly (MenuItem | null | undefined | false)[] | null) => void;
};

/** 在 macOS 桌面环境注册原生 Dock 菜单，非 macOS 或无头无窗口环境静默跳过。 */
export function registerDockMenu(
  actions: Actions,
  surfaceActions?: SurfaceMenuAction[],
  runtime?: DockMenuRuntime,
): () => void {
  const os = runtime?.os ?? platform.os;
  const available = runtime?.available ?? desktopAvailable;
  const hasMainWindow = runtime?.hasMainWindow ?? (() => Boolean(Window.get("main")));
  const setDockMenu =
    runtime?.setDockMenu ??
    (typeof Menu?.setDockMenu === "function"
      ? (items: readonly (MenuItem | null | undefined | false)[] | null) => Menu.setDockMenu(items)
      : undefined);
  if (os !== "macos" || !available || !setDockMenu || !hasMainWindow()) {
    return () => {};
  }
  const items = buildDockMenuItems(actions, surfaceActions);
  setDockMenu(items.length > 0 ? items : null);
  return () => {
    setDockMenu(null);
  };
}

export type InstallActionsRuntime = DockMenuRuntime & {
  setApplicationMenu?: (items: readonly (MenuItem | null | undefined | false)[] | null) => void;
};

/**
 * 安装应用菜单、macOS Dock 菜单与全局快捷键（V1 彻底移除系统托盘）。
 * 动作触发均受 `WindowFocusGuard`（key window / first responder / IME / 窗口代次）约束；
 * Edit 与 Window 标准角色同时作用于当前激活的管理窗与主窗口。
 */
export function installActions(
  actions: Actions,
  surfaceActions?: SurfaceMenuAction[],
  runtime?: InstallActionsRuntime,
) {
  const bindings = actions.map((a) => keymap.bind(a.shortcut, a.onSelect, { when: "always" }));
  const settingsAction = surfaceActions?.find((a) => a.id === "settings");
  const otherSurfaces = surfaceActions?.filter((a) => a.id !== "settings") ?? [];
  if (settingsAction?.shortcut) {
    bindings.push(keymap.bind(settingsAction.shortcut, settingsAction.onSelect, { when: "always" }));
  }
  cleanup(() => bindings.forEach((stop) => stop()));
  const hasMainWindow = runtime?.hasMainWindow ?? (() => Boolean(Window.get("main")));
  if (!hasMainWindow()) return;
  const setApplicationMenu =
    runtime?.setApplicationMenu ??
    ((items: readonly (MenuItem | null | undefined | false)[] | null) => Menu.setApplicationMenu(items));
  effect(() => setApplicationMenu([
    {
      label: "AReaL",
      submenu: [
        { role: "about" },
        settingsAction && { type: "separator" as const },
        settingsAction && {
          label: settingsAction.label,
          shortcut: settingsAction.shortcut,
          onSelect: settingsAction.onSelect,
        },
        { type: "separator" as const },
        { role: "hide" },
        { role: "quit" },
      ],
    },
    {
      get label() { return tr("Conversation"); },
      submenu: actions.map(({ label, shortcut, onSelect }) => ({ label, shortcut, onSelect })),
    },
    {
      get label() { return tr("Edit"); },
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    otherSurfaces.length > 0 && {
      get label() { return tr("Manage"); },
      submenu: otherSurfaces.filter(item => item.visible?.() !== false).map(({ label, shortcut, onSelect }) => ({
        label,
        shortcut,
        onSelect,
      })),
    },
    { get label() { return tr("Window"); }, submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }] },
  ]));
  const os = runtime?.os ?? platform.os;
  const available = runtime?.available ?? desktopAvailable;
  const setDockMenu =
    runtime?.setDockMenu ??
    (typeof Menu?.setDockMenu === "function"
      ? (items: readonly (MenuItem | null | undefined | false)[] | null) => Menu.setDockMenu(items)
      : undefined);
  if (os === "macos" && available && setDockMenu) {
    effect(() => {
      const items = buildDockMenuItems(actions, surfaceActions);
      setDockMenu(items.length > 0 ? items : null);
    });
    cleanup(() => {
      setDockMenu(null);
    });
  }
  cleanup(() => {
    setApplicationMenu(null);
  });
}
