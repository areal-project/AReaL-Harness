import { FeedbackNotice } from "../src/FeedbackNotice.js";
import { TooltipProvider } from "@areal/ui-web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "react-intl";
import { catalogs } from "../src/i18n/messages.js";
import type { Action, Data, Snapshot } from "../src/services.js";
import { conversationCatalog } from "../src/state/conversationCatalog.js";
import { createNavigationWorkspace } from "../src/state/navigationWorkspace.js";
import { useWorkbenchShortcuts } from "../src/state/useWorkbenchShortcuts.js";
import { ConversationNavigation } from "../src/views/ConversationNavigation.js";
import {
  WorkbenchRail,
  WorkbenchRailFooter,
  WorkspaceNavigation,
} from "../src/views/WorkbenchChrome.js";
import "../src/styles.css";
import "@areal/harness-ui/surfaces.css";

declare global {
  interface Window {
    sidebarP0Counts: {
      outerRow: Record<string, number>;
      innerMemo: Record<string, number>;
    };
    sidebarP0Fixture: {
      setActivity: (activity: string) => void;
      pushStreamDelta: (step: number) => Promise<number>;
      setLocale: (locale: "zh-CN" | "en") => Promise<void>;
      getLibraryCommands: () => unknown[];
      getShortcutCalls: () => Record<string, number>;
      getOpened: () => Array<{ projectId: string; threadId: string }>;
      getNavigationQuery: () => string;
    };
  }
}

const fixtureNow = Date.now();
const initialActiveSummaries = Array.from({ length: 8 }, (_, index) => ({
  id: `t-${index}`,
  preview: [
    "完善项目导航与会话搜索",
    "检查构建日志",
    "复核发布说明",
    "更新界面文案",
    "修复窗口缩放问题",
    "整理工作区",
    "添加快捷键",
    "同步项目配置",
  ][index],
  activity: index === 1 ? "needsYou" : index === 2 ? "failed" : "idle",
  createdAt: fixtureNow - 86_400_000 + index,
  updatedAt: fixtureNow - index * 5 * 60_000,
}));

const collapsedSummaries = Array.from({ length: 3 }, (_, index) => ({
  id: `c-${index}`,
  preview: ["讨论本周发布计划", "评审任务列表", "整理需求反馈"][index],
  createdAt: 500 + index,
  updatedAt: 900 - index,
}));

function makeActiveOwner(deltaText: string): Data {
  return {
    id: "p-active",
    root: "/workspace/active",
    projectless: false,
    pending: [],
    summaries: initialActiveSummaries,
    summariesLoaded: true,
    summariesFreshness: "fresh",
    hasUnknownMemberSummaries: false,
    state: {
      connected: true,
      threads: {
        "t-0": {
          id: "t-0",
          displayHistory: { complete: true },
          turns: [
            {
              id: "turn-1",
              status: "inProgress",
              items: [
                {
                  id: "u1",
                  type: "userMessage",
                  content: [{ type: "text", text: "完善项目导航与会话搜索" }],
                },
                { id: "a1", type: "agentMessage", text: deltaText },
              ],
            },
          ],
        },
      },
      interactions: {},
    },
  };
}

const collapsedOwner: Data = {
  id: "p-collapsed",
  root: "/workspace/collapsed",
  projectless: false,
  pending: [],
  summaries: collapsedSummaries,
  summariesLoaded: true,
  summariesFreshness: "fresh",
  hasUnknownMemberSummaries: false,
  state: { connected: true, threads: {}, interactions: {} },
};

const stableLibrary: NonNullable<Snapshot["library"]> = {
  projects: {
    "p-active": { title: "Alpha Workspace" },
    "p-collapsed": { title: "areal-desktop" },
  },
  threads: {
    "p-collapsed:c-0": { pinned: true },
    "p-active:t-2": { unread: true },
    "p-active:t-3": { unread: true },
  },
  projectOrder: ["p-active", "p-collapsed"],
  sections: [],
  sidebarThreadOrder: [],
  sidebarRevision: 7,
  settings: {},
};

const initialVisibleCounts = { "p-active": 8 };

function SidebarP0Harness() {
  const [locale, setLocaleState] = useState<"zh-CN" | "en">("zh-CN");
  const [sidebar, setSidebar] = useState(true);
  const [activeOwner, setActiveOwner] = useState<Data>(() => makeActiveOwner("delta-0"));
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({
    "p-collapsed": true,
  });
  const [navigation] = useState(() => createNavigationWorkspace());
  const libraryCommands = useRef<unknown[]>([]);
  const opened = useRef<Array<{ projectId: string; threadId: string }>>([]);
  const shortcutCalls = useRef<Record<string, number>>({
    toggleSidebar: 0,
    toggleSearch: 0,
    openWorkspace: 0,
    newTask: 0,
    stepPrev: 0,
    stepNext: 0,
    back: 0,
    forward: 0,
    openSettings: 0,
  });

  // 复刻 useWorkbenchAppearance 的焦点恢复逻辑，验证 en 与 zh-CN 均通过 data-sidebar-toggle 定位。
  const prevSidebar = useRef(sidebar);
  useEffect(() => {
    if (prevSidebar.current === sidebar) return;
    prevSidebar.current = sidebar;
    document.querySelector<HTMLButtonElement>('[data-sidebar-toggle="true"]')?.focus();
  }, [sidebar]);

  const projects = useMemo(() => [activeOwner, collapsedOwner], [activeOwner]);
  const snapshot = useMemo(
    () => ({ projects, library: stableLibrary }) as unknown as Snapshot,
    [projects],
  );
  const summaries = useMemo(
    () => conversationCatalog(projects, stableLibrary, { projectId: "p-active", threadId: "t-0" }),
    [projects],
  );

  const toggleSidebarGroup = useCallback(
    (id: string) => setCollapsedProjects((current) => ({ ...current, [id]: !current[id] })),
    [],
  );
  const noop = useCallback(() => {}, []);
  const appearance = useMemo(
    () => ({
      sidebarWidth: 280,
      setSidebarWidth: noop,
      collapsedProjects,
      setCollapsedProjects,
      toggleSidebarGroup,
    }),
    [collapsedProjects, toggleSidebarGroup, noop],
  );

  const action = useCallback<Action>(async (name, params) => {
    if (name === "library") {
      libraryCommands.current.push(params);
    }
    return {} as never;
  }, []);

  const open = useCallback(async (projectId: string, threadId: string) => {
    opened.current.push({ projectId, threadId });
  }, []);

  const choose = useCallback(async () => {
    shortcutCalls.current.openWorkspace += 1;
  }, []);

  const newTask = useCallback(() => {
    shortcutCalls.current.newTask += 1;
  }, []);

  const services = useMemo(
    () => ({ capabilities: { mutations: true, native: false }, fileOpen: async () => ({}) }),
    [],
  );
  const requestNavigation = useCallback(async (fn: () => void | Promise<void>) => {
    await fn();
    return true;
  }, []);

  useWorkbenchShortcuts({
    initialReleased: true,
    readOnly: false,
    conversationCreateReadOnly: false,
    canOpenSettings: true,
    settingsOpen: false,
    platformInfo: { platform: "MacIntel", userAgent: "Macintosh" },
    openSettings: () => {
      shortcutCalls.current.openSettings += 1;
    },
    toggleSearch: () => {
      shortcutCalls.current.toggleSearch += 1;
      navigation.toggleSearch();
    },
    toggleSidebar: () => {
      shortcutCalls.current.toggleSidebar += 1;
      setSidebar((value) => !value);
    },
    stepConversation: (delta) => {
      if (delta < 0) shortcutCalls.current.stepPrev += 1;
      else shortcutCalls.current.stepNext += 1;
    },
    traverseWorkspaceHistory: (delta) => {
      if (delta < 0) shortcutCalls.current.back += 1;
      else shortcutCalls.current.forward += 1;
    },
    openWorkspace: () => {
      void choose();
    },
    newTask,
  });

  useEffect(() => {
    window.sidebarP0Fixture = {
      setActivity: (activity) =>
        setActiveOwner((owner) => ({
          ...owner,
          summaries: owner.summaries.map((row: Data) =>
            row.id === "t-2" ? { ...row, activity } : row,
          ),
        })),
      async pushStreamDelta(step: number) {
        const start = performance.now();
        setActiveOwner(makeActiveOwner(`delta-${step}`.repeat(10)));
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        return performance.now() - start;
      },
      async setLocale(next: "zh-CN" | "en") {
        setLocaleState(next);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      },
      getLibraryCommands: () => [...libraryCommands.current],
      getShortcutCalls: () => ({ ...shortcutCalls.current }),
      getOpened: () => [...opened.current],
      getNavigationQuery: () => navigation.getSnapshot().query,
    };
  }, [navigation, choose, newTask]);

  const workspaceNavigation = useMemo(
    () => (
      <WorkspaceNavigation
        workspaceHistory={{ entries: [], index: -1 }}
        taskCenterOpen={false}
        sidebar={sidebar}
        setSidebar={setSidebar}
        traverseWorkspaceHistory={noop}
      />
    ),
    [sidebar, noop],
  );

  const surfaces = {
    settingsOpen: false,
    pluginsOpen: false,
    botsOpen: false,
    trajectoryAttention: true,
  };
  return (
    <IntlProvider locale={locale} defaultLocale={locale} messages={catalogs[locale]}>
      <TooltipProvider>
        <div className="areal-workbench" style={{ display: "flex", height: "100vh" }}>
          <ConversationNavigation
            snapshot={snapshot}
            services={services}
            setError={noop}
            projects={projects}
            summaries={summaries}
            projectId="p-active"
            threadId="t-0"
            conversationActive
            sidebar={sidebar}
            visible
            appearance={appearance}
            workspaceNavigation={workspaceNavigation}
            applicationRail={
              <WorkbenchRail
                expanded={sidebar}
                session={
                  {
                    summaries,
                    threadId: "t-0",
                    project: activeOwner,
                    recordWorkspaceLocation: noop,
                  } as never
                }
                surfaces={surfaces as never}
                tasks={{ openCatalog: noop, close: noop } as never}
                taskSurface={null}
                services={services}
                requestNavigation={requestNavigation as never}
                setSidebar={setSidebar}
                showPanel={noop}
              />
            }
            applicationFooter={
              <WorkbenchRailFooter
                expanded
                surfaces={surfaces}
                services={services}
                showPanel={noop}
              />
            }
            navigation={navigation}
            action={action}
            requestNavigation={requestNavigation as never}
            choose={choose}
            newTask={newTask}
            open={open}
            onOpenProjectTasks={noop}
            closePanels={noop}
            initialProjectVisibleCounts={initialVisibleCounts}
          />
          <main style={{ flex: 1, padding: 16 }}>
            {!sidebar && workspaceNavigation}
            <div data-testid="notice-matrix">
              {["INVALID_PARAMS", "COMMAND_FAILED", "LIMIT_EXCEEDED", "RESOURCE_UNAVAILABLE"].map(
                (code) => (
                  <FeedbackNotice
                    key={code}
                    message={code}
                    tone="error"
                    detail={
                      code === "COMMAND_FAILED" ? "Authorization: Bearer fixture-private" : code
                    }
                  />
                ),
              )}
            </div>
            <textarea data-testid="editable-probe" aria-label="editable" />
            <div data-terminal-surface="true">
              <div data-testid="terminal-probe" tabIndex={0}>
                terminal
              </div>
            </div>
            <div data-browser-guest="true">
              <div data-testid="browser-guest-probe" tabIndex={0}>
                browser
              </div>
            </div>
          </main>
        </div>
      </TooltipProvider>
    </IntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<SidebarP0Harness />);
