import { tr } from "../shared/i18n";
import { cleanup, effect, keymap } from "nsh";
import { Menu, Window } from "nsh/desktop";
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
  id: "settings" | "tasks" | "bots" | "trajectory";
  label: string;
  visible?: () => boolean;
  shortcut?: string;
  onSelect: () => void;
};

/**
 * 安装应用菜单与全局快捷键（V1 彻底移除系统托盘）。
 * 动作触发均受 `WindowFocusGuard`（key window / first responder / IME / 窗口代次）约束；
 * Edit 与 Window 标准角色同时作用于当前激活的管理窗与主窗口。
 */
export function installActions(actions: Actions, surfaceActions?: SurfaceMenuAction[]) {
  const bindings = actions.map((a) => keymap.bind(a.shortcut, a.onSelect, { when: "always" }));
  const settingsAction = surfaceActions?.find((a) => a.id === "settings");
  const otherSurfaces = surfaceActions?.filter((a) => a.id !== "settings") ?? [];
  if (settingsAction?.shortcut) {
    bindings.push(keymap.bind(settingsAction.shortcut, settingsAction.onSelect, { when: "always" }));
  }
  cleanup(() => bindings.forEach((stop) => stop()));
  if (!Window.get("main")) return;
  effect(() => Menu.setApplicationMenu([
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
  cleanup(() => {
    Menu.setApplicationMenu(null);
  });
}
