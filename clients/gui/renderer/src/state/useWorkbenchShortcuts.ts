import { useEffect, useRef } from "react";
import {
  isEditableShortcutEventTarget,
  isShortcutRecordingActive,
  matchesShortcutBinding,
} from "../shortcuts/bindings.js";
import {
  getDefaultShortcutBindings,
  type ShortcutCommandId,
} from "../shortcuts/shortcutCommands.js";
import type { KeyboardShortcutPlatformInfo } from "../lib/keyboardShortcuts.js";

export type WorkbenchShortcutHandlers = {
  initialReleased: boolean;
  readOnly: boolean;
  conversationCreateReadOnly: boolean;
  canOpenSettings: boolean;
  settingsOpen: boolean;
  platformInfo?: KeyboardShortcutPlatformInfo;
  openSettings: () => void;
  toggleSearch: () => void;
  toggleSidebar: () => void;
  stepConversation: (delta: -1 | 1) => void;
  traverseWorkspaceHistory: (delta: -1 | 1) => void;
  openWorkspace: () => void;
  newTask: () => void;
};

const MODAL_SELECTOR = '[data-slot="dialog-content"], [role="dialog"][aria-modal="true"]';
const TERMINAL_SELECTOR = '[data-terminal-surface="true"], .xterm';
const BROWSER_GUEST_SELECTOR = '[data-browser-guest="true"], webview';

function matchesCommand(
  event: KeyboardEvent,
  id: ShortcutCommandId,
  platformInfo?: KeyboardShortcutPlatformInfo,
): boolean {
  return getDefaultShortcutBindings(id).some((binding) =>
    matchesShortcutBinding(event, binding, platformInfo),
  );
}

/**
 * 纯分发函数（供 bubble-phase window 监听和单元测试共用）。
 * 仅在命令真实命中且执行时调用 event.preventDefault()，其余按键无副作用透传。
 */
export function dispatchWorkbenchShortcut(
  event: KeyboardEvent,
  handlers: WorkbenchShortcutHandlers,
): ShortcutCommandId | null {
  if (event.defaultPrevented || event.repeat || isShortcutRecordingActive()) {
    return null;
  }
  const target = event.target;
  const targetElement = typeof Element !== "undefined" && target instanceof Element ? target : null;
  // 浏览器画布借用隐藏编辑器接收输入法，工作台快捷键由画布主动放行。
  const inEditable =
    isEditableShortcutEventTarget(target) && !targetElement?.closest(".browser-view");
  const inTerminal = Boolean(targetElement?.closest(TERMINAL_SELECTOR));
  const inBrowserGuest = Boolean(targetElement?.closest(BROWSER_GUEST_SELECTOR));
  const inModal =
    typeof document !== "undefined" && Boolean(document.querySelector(MODAL_SELECTOR));
  const platform = handlers.platformInfo;

  // CmdOrCtrl+, 在启动未释放阶段也允许作为恢复设置入口，但仍受权限与弹窗/浏览器客体保护。
  if (matchesCommand(event, "openSettings", platform)) {
    if (!handlers.canOpenSettings || handlers.settingsOpen || inModal || inBrowserGuest) {
      return null;
    }
    event.preventDefault();
    handlers.openSettings();
    return "openSettings";
  }

  if (!handlers.initialReleased) {
    return null;
  }

  // CmdOrCtrl+K / CmdOrCtrl+Shift+P 允许在只读与编辑态触发，仅在原生/内嵌浏览器客体聚焦时屏蔽。
  if (matchesCommand(event, "openCommandCenter", platform)) {
    if (inBrowserGuest) {
      return null;
    }
    event.preventDefault();
    handlers.toggleSearch();
    return "openCommandCenter";
  }

  // CmdOrCtrl+B 在输入框、终端、浏览器客体、模态弹窗和设置页内一律让路。
  if (matchesCommand(event, "toggleSidebar", platform)) {
    if (inEditable || inTerminal || inBrowserGuest || inModal || handlers.settingsOpen) {
      return null;
    }
    event.preventDefault();
    handlers.toggleSidebar();
    return "toggleSidebar";
  }

  // CmdOrCtrl+Shift+[ / ] 切换相邻会话，同样在编辑态/终端/浏览器/弹窗/设置页内屏蔽。
  if (matchesCommand(event, "previousConversation", platform)) {
    if (inEditable || inTerminal || inBrowserGuest || inModal || handlers.settingsOpen) {
      return null;
    }
    event.preventDefault();
    handlers.stepConversation(-1);
    return "previousConversation";
  }
  if (matchesCommand(event, "nextConversation", platform)) {
    if (inEditable || inTerminal || inBrowserGuest || inModal || handlers.settingsOpen) {
      return null;
    }
    event.preventDefault();
    handlers.stepConversation(1);
    return "nextConversation";
  }

  // CmdOrCtrl+[ / ] 历史后退/前进，精确要求 Shift=false，在终端/浏览器/弹窗/设置页内屏蔽。
  if (matchesCommand(event, "navigateBack", platform)) {
    if (inTerminal || inBrowserGuest || inModal || handlers.settingsOpen) {
      return null;
    }
    event.preventDefault();
    handlers.traverseWorkspaceHistory(-1);
    return "navigateBack";
  }
  if (matchesCommand(event, "navigateForward", platform)) {
    if (inTerminal || inBrowserGuest || inModal || handlers.settingsOpen) {
      return null;
    }
    event.preventDefault();
    handlers.traverseWorkspaceHistory(1);
    return "navigateForward";
  }

  // CmdOrCtrl+O 打开项目（桌面与网页共用同一通道，每次按键仅触发一次）。
  if (matchesCommand(event, "openWorkspace", platform)) {
    if (handlers.readOnly || inModal || inBrowserGuest) {
      return null;
    }
    event.preventDefault();
    handlers.openWorkspace();
    return "openWorkspace";
  }

  // CmdOrCtrl+N 新建任务。
  if (matchesCommand(event, "newTask", platform)) {
    if (handlers.conversationCreateReadOnly || inModal || inBrowserGuest) {
      return null;
    }
    event.preventDefault();
    handlers.newTask();
    return "newTask";
  }

  return null;
}

/**
 * 工作台唯一的全局冒泡阶段快捷键分发器。
 * 挂在 window bubble phase，确保本地编辑器/终端/对话框处理器优先消费。
 */
export function useWorkbenchShortcuts(handlers: WorkbenchShortcutHandlers) {
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      dispatchWorkbenchShortcut(event, latest.current);
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
}
