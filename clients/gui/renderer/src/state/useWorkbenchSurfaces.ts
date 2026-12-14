import type { TrajectoryStatus } from "../services.js";
import { useCallback, useRef, useState } from "react";
import type { useGuardedNavigation } from "../settings/UnsavedChanges.js";
import type { createTaskWorkspace } from "./taskWorkspace.js";

type PluginTaskOrigin = { projectId: string; threadId: string };
export function useWorkbenchSurfaces(
  projectId: string,
  threadId: string,
  taskCenterOpen: boolean,
  requestNavigation: ReturnType<typeof useGuardedNavigation>,
  tasks: ReturnType<typeof createTaskWorkspace>,
  open: (projectId: string, threadId: string) => Promise<void>,
) {
  const [worktreeSettingsTarget, setWorktreeSettingsTarget] = useState<{
    projectId?: string;
    tab: "general" | "environments";
  }>({ tab: "general" });
  const [trajectoryAttention, setTrajectoryAttention] = useState(false);
  const onTrajectoryStatus = useCallback((status: TrajectoryStatus | null) => {
    setTrajectoryAttention(!status || status.state === "degraded" || status.state === "invalid");
  }, []);
  const [settingsTab, updateSettingsTab] = useState("general");
  const setSettingsTab = (next: string) => {
    if (next !== settingsTab) requestNavigation(() => updateSettingsTab(next));
  };
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [botsOpen, setBotsOpen] = useState(false);
  const [pluginTaskOrigin, setPluginTaskOrigin] = useState<PluginTaskOrigin | null>(null);
  const pluginTaskFocus = useRef<PluginTaskOrigin | null>(null);
  const [pluginMarketRequest, setPluginMarketRequest] = useState(0);
  const [settingsOpen, updateSettingsOpen] = useState(false);
  const leaveWorkspacePages = useCallback(() => {
    setPluginsOpen(false);
    setBotsOpen(false);
    tasks.close();
  }, [tasks]);
  const rememberPluginTask = () => {
    if (!pluginsOpen && !settingsOpen && !botsOpen) {
      setPluginTaskOrigin(
        !taskCenterOpen && projectId && threadId ? { projectId, threadId } : null,
      );
      pluginTaskFocus.current = null;
    }
  };
  const settingsTrigger = useRef<{ element: HTMLElement; route: string } | null>(null);
  const setSettingsOpen = (open: boolean) => {
    if (open) {
      rememberPluginTask();
      if (!settingsOpen && document.activeElement instanceof HTMLElement)
        settingsTrigger.current = {
          element: document.activeElement,
          route: `${projectId}:${threadId}`,
        };
      leaveWorkspacePages();
      updateSettingsOpen(true);
    } else requestNavigation(() => updateSettingsOpen(false));
  };
  const previousSettingsOpen = useRef(settingsOpen);
  const focusRestoredTrigger = (element: HTMLElement) => {
    // 关闭设置弹窗回焦触发按钮时抑制焦点触发的 Tooltip，避免关闭后左下角滞留提示。
    element.dataset.suppressFocusTooltip = "true";
    element.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      delete element.dataset.suppressFocusTooltip;
    });
  };
  const restoreSettingsFocus = () => {
    if (previousSettingsOpen.current === settingsOpen) return;
    previousSettingsOpen.current = settingsOpen;
    const frame = requestAnimationFrame(() => {
      const trigger = settingsTrigger.current;
      if (!settingsOpen && trigger?.route === `${projectId}:${threadId}`) {
        // Settings replaces the chat subtree, so resolve a remounted composer
        // only within the same conversation. Never focus a previous task.
        const target = trigger.element.isConnected
          ? trigger.element
          : trigger.element.matches('[data-testid="chat-input"]')
            ? document.querySelector<HTMLElement>('[data-testid="chat-input"]')
            : null;
        if (target) {
          focusRestoredTrigger(target);
          return;
        }
      }
      const selector = settingsOpen
        ? '[aria-label="设置导航"] [aria-current="page"]'
        : '[aria-label="设置"], [aria-label="展开侧栏"]';
      const fallback = document.querySelector<HTMLButtonElement>(selector);
      if (fallback) {
        if (settingsOpen) fallback.focus({ preventScroll: true });
        else focusRestoredTrigger(fallback);
      }
    });
    return () => cancelAnimationFrame(frame);
  };
  const returnToPluginTask = (target?: PluginTaskOrigin) => {
    const origin = target ?? pluginTaskOrigin;
    if (!origin) return;
    void requestNavigation(() => {
      pluginTaskFocus.current = origin;
      updateSettingsOpen(false);
      setBotsOpen(false);
      if (projectId === origin.projectId && threadId === origin.threadId) {
        setPluginsOpen(false);
        tasks.close();
      } else void open(origin.projectId, origin.threadId);
    });
  };
  const restorePluginFocus = () => {
    const target = pluginTaskFocus.current;
    if (!target) return;
    if (
      pluginsOpen ||
      botsOpen ||
      settingsOpen ||
      taskCenterOpen ||
      projectId !== target.projectId ||
      threadId !== target.threadId
    ) {
      pluginTaskFocus.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const composer = document.querySelector<HTMLElement>('[data-testid="chat-input"]');
      if (composer) {
        composer.focus({ preventScroll: true });
        pluginTaskFocus.current = null;
      }
    });
    return () => cancelAnimationFrame(frame);
  };
  const pluginSettingsOpen = settingsOpen && ["plugins", "Skills", "MCP"].includes(settingsTab);
  return {
    conversationActive: !settingsOpen && !taskCenterOpen && !pluginsOpen && !botsOpen,
    leaveWorkspacePages,
    pluginSettingsOpen,
    pluginCenterActive: pluginsOpen || pluginSettingsOpen,
    worktreeSettingsTarget,
    setWorktreeSettingsTarget,
    trajectoryAttention,
    onTrajectoryStatus,
    settingsTab,
    settingsOpen,
    pluginsOpen,
    botsOpen,
    pluginTaskOrigin,
    pluginMarketRequest,
    setSettingsTab,
    setSettingsOpen,
    rememberPluginTask,
    returnToPluginTask,
    restoreSettingsFocus,
    restorePluginFocus,
    leaveSettings: () => updateSettingsOpen(false),
    leavePlugins: () => setPluginsOpen(false),
    leaveBots: () => setBotsOpen(false),
    openBots() {
      updateSettingsOpen(false);
      setPluginsOpen(false);
      setBotsOpen(true);
    },
    openMarketplace(preserveDetail = false) {
      updateSettingsOpen(false);
      setBotsOpen(false);
      if (!preserveDetail) setPluginMarketRequest((value) => value + 1);
      setPluginsOpen(true);
    },
    openPluginSettings() {
      setPluginsOpen(false);
      setBotsOpen(false);
      updateSettingsTab("plugins");
      updateSettingsOpen(true);
    },
  };
}
