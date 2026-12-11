import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "../i18n/messages.js";
import { conversationCatalog } from "../state/conversationCatalog.js";
import { createNavigationWorkspace } from "../state/navigationWorkspace.js";
import type { Data, Snapshot } from "../services.js";
import {
  useSidebarNavigation,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";
import { ConversationNavigation } from "./ConversationNavigation.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeProject(
  id: string,
  name: string,
  root: string,
  extra: Record<string, unknown> = {},
): Data {
  return {
    id,
    name,
    root,
    projectless: false,
    pending: [],
    summaries: [],
    summariesLoaded: true,
    summariesFreshness: "fresh",
    hasUnknownMemberSummaries: false,
    state: { connected: true, threads: {}, interactions: {} },
    ...extra,
  };
}

function makeSummary(
  owner: Data,
  id: string,
  title: string,
  pinned: boolean,
  extra: Partial<SidebarNavigationProps["summaries"][number]> = {},
): SidebarNavigationProps["summaries"][number] {
  return {
    owner,
    summary: { id, createdAt: 1000 },
    title,
    isUntitledFallback: !title,
    pinned,
    archived: false,
    status: { kind: "idle", message: "userState.conversation.idle" },
    running: false,
    attention: false,
    failed: false,
    unread: false,
    statePending: false,
    updatedAt: 1000,
    activityRank: 0,
    ...extra,
  };
}

function renderSidebar({
  projects,
  allProjects,
  hiddenProjects,
  summaries,
  library,
  collapsedProjects = {},
  archived = false,
  searchOpen = false,
  locale = "zh-CN",
  initialProjectVisibleCounts,
}: {
  projects: Data[];
  allProjects?: Data[];
  hiddenProjects?: Data[];
  summaries: SidebarNavigationProps["summaries"];
  library: Data;
  collapsedProjects?: Record<string, boolean>;
  archived?: boolean;
  searchOpen?: boolean;
  locale?: "zh-CN" | "en";
  initialProjectVisibleCounts?: Record<string, number>;
}) {
  const snapshot = {
    projects: allProjects ?? projects,
    library,
  } as unknown as Snapshot;
  const navigation = createNavigationWorkspace();
  if (archived) navigation.toggleArchive();
  if (searchOpen) navigation.openSearch();
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, defaultLocale: locale, messages: catalogs[locale] },
      createElement(ConversationNavigation, {
        snapshot,
        services: { fileOpen: async () => ({}) },
        setError: vi.fn(),
        projects,
        hiddenProjects,
        summaries,
        projectId: projects[0]?.id,
        threadId: summaries[0]?.summary.id ?? "",
        taskCenterOpen: false,
        pluginsOpen: false,
        sidebar: true,
        visible: true,
        appearance: {
          sidebarWidth: 260,
          setSidebarWidth: vi.fn(),
          collapsedProjects,
          setCollapsedProjects: vi.fn(),
          toggleSidebarGroup: vi.fn(),
        },
        workspaceNavigation: null,
        applicationRail: null,
        navigation,
        action: vi.fn(async () => ({})) as unknown as SidebarNavigationProps["action"],
        requestNavigation: vi.fn(async (fn) => {
          await fn();
          return true;
        }) as never,
        choose: vi.fn(async () => {}),
        newTask: vi.fn(),
        open: vi.fn(async () => {}),
        onOpenProjectTasks: vi.fn(),
        closePanels: vi.fn(),
        initialProjectVisibleCounts,
      }),
    ),
  );
}

describe("ConversationNavigation pinned section", () => {
  it("renders pinned threads before pinned projects with visual separation so cross-project pinned threads do not appear nested under a collapsed pinned project", () => {
    const pinnedProject = makeProject("p-areal", "AReaL-Harness", "/workspace/AReaL-Harness");
    const otherProject = makeProject("p-02", "02", "/workspace/3d-popup-home/02");
    const pinnedThreadFromOther = makeSummary(otherProject, "t-02", "来自项目 02 的置顶会话", true);

    const markup = renderSidebar({
      projects: [pinnedProject, otherProject],
      summaries: [pinnedThreadFromOther],
      library: {
        projects: { "p-areal": { pinned: true } },
        threads: { "p-02:t-02": { pinned: true } },
      },
      collapsedProjects: { "p-areal": true },
    });

    const pinnedThreadsPos = markup.indexOf("data-sidebar-pinned-threads");
    const pinnedProjectPos = markup.indexOf('data-sidebar-project="p-areal"');
    expect(pinnedThreadsPos).toBeGreaterThan(-1);
    expect(pinnedProjectPos).toBeGreaterThan(-1);
    expect(pinnedThreadsPos).toBeLessThan(pinnedProjectPos);
    expect(markup).toContain('class="sidebar-pinned-threads"');
  });

  it("omits the pinned threads list when only projects are pinned", () => {
    const pinnedProject = makeProject("p-areal", "AReaL-Harness", "/workspace/AReaL-Harness");
    const markup = renderSidebar({
      projects: [pinnedProject],
      summaries: [],
      library: {
        projects: { "p-areal": { pinned: true } },
        threads: {},
      },
    });
    expect(markup).toContain('data-sidebar-project="p-areal"');
    expect(markup).not.toContain("data-sidebar-pinned-threads");
  });

  it("omits the separation class when only threads are pinned", () => {
    const project = makeProject("p-02", "02", "/workspace/3d-popup-home/02");
    const pinnedThread = makeSummary(project, "t-02", "置顶会话", true);
    const markup = renderSidebar({
      projects: [project],
      summaries: [pinnedThread],
      library: {
        projects: {},
        threads: { "p-02:t-02": { pinned: true } },
      },
    });
    expect(markup).toContain("data-sidebar-pinned-threads");
    expect(markup).not.toContain('class="sidebar-pinned-threads"');
  });
});

describe("PR-S1 collapsed DOM unmount, archive honesty, empty states, and restore feedback", () => {
  it("preserves aria-controls wrapper targets while unmounting child rows when collapsed", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const t1 = makeSummary(p1, "t1", "Alpha chat 1", false);
    const t2 = makeSummary(p1, "t2", "Alpha chat 2", false);

    const expanded = renderSidebar({
      projects: [p1],
      summaries: [t1, t2],
      library: {},
      collapsedProjects: { p1: false },
    });
    expect(expanded).toContain('aria-controls="project-threads-p1"');
    expect(expanded).toContain('id="project-threads-p1"');
    expect(expanded).toContain('data-thread-id="t1"');
    expect(expanded).toContain('data-thread-id="t2"');

    const collapsed = renderSidebar({
      projects: [p1],
      summaries: [t1, t2],
      library: {},
      collapsedProjects: { p1: true },
    });
    expect(collapsed).toContain('aria-controls="project-threads-p1"');
    expect(collapsed).toContain('id="project-threads-p1"');
    expect(collapsed).not.toContain('data-thread-id="t1"');
    expect(collapsed).not.toContain('data-thread-id="t2"');

    const projectsCollapsed = renderSidebar({
      projects: [p1],
      summaries: [t1],
      library: {},
      collapsedProjects: { "sidebar:projects": true },
    });
    expect(projectsCollapsed).toContain('aria-controls="sidebar-projects"');
    expect(projectsCollapsed).toContain('id="sidebar-projects"');
    expect(projectsCollapsed).not.toContain('data-sidebar-project="p1"');
  });

  it("shows calm unloaded notice in archived view when a folded child or projectless owner has unknown summaries", () => {
    const foldedWithUnknownChild = makeProject("p-folded", "Folded", "/workspace/folded", {
      summariesLoaded: false,
      summariesFreshness: "cached",
      hasUnknownMemberSummaries: true,
    });
    const markupFolded = renderSidebar({
      projects: [foldedWithUnknownChild],
      summaries: [],
      library: {},
      archived: true,
    });
    expect(markupFolded).toContain('data-testid="sidebar-archived-unloaded"');
    expect(markupFolded).not.toContain('data-testid="sidebar-archived-empty"');

    const loadedProject = makeProject("p-ok", "Loaded", "/workspace/loaded");
    const unknownProjectless = makeProject("p-none", "Projectless", "/workspace/none", {
      projectless: true,
      summariesLoaded: false,
      summariesFreshness: "unknown",
      hasUnknownMemberSummaries: true,
    });
    const markupProjectless = renderSidebar({
      projects: [loadedProject, unknownProjectless],
      summaries: [],
      library: {},
      archived: true,
    });
    expect(markupProjectless).toContain('data-testid="sidebar-archived-unloaded"');

    const allLoaded = renderSidebar({
      projects: [loadedProject],
      summaries: [],
      library: {},
      archived: true,
    });
    expect(allLoaded).toContain('data-testid="sidebar-archived-empty"');
    expect(allLoaded).toContain('data-testid="sidebar-exit-archive"');
  });

  it("renders unarchive hover action on archived rows, empty-project state when only projectless exists, and 0-thread project inline hint", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const archivedRow = makeSummary(p1, "t-arch", "Archived task", false, { archived: true });
    const archivedHtml = renderSidebar({
      projects: [p1],
      summaries: [archivedRow],
      library: {},
      archived: true,
    });
    expect(archivedHtml).toContain('aria-label="取消归档 Archived task"');

    const emptyProjectHtml = renderSidebar({
      projects: [p1],
      summaries: [],
      library: {},
    });
    expect(emptyProjectHtml).toContain('data-testid="project-empty-p1"');
    expect(emptyProjectHtml).toContain("暂无对话");
    expect(emptyProjectHtml).toContain("新建对话");

    const onlyProjectless = makeProject("p-less", "Chats", "/workspace/chats", {
      projectless: true,
    });
    const noProjectsHtml = renderSidebar({
      projects: [onlyProjectless],
      summaries: [],
      library: {},
    });
    expect(noProjectsHtml).toContain('data-testid="sidebar-empty-projects"');
  });

  it("renders custom renamed project title in SidebarSearch and omits success toast when restoreHiddenProject fails (N3)", async () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const t1 = makeSummary(p1, "t1", "Build pipeline", false);
    const searchHtml = renderSidebar({
      projects: [p1],
      summaries: [t1],
      library: { projects: { p1: { title: "Custom Alpha Display" } } },
      searchOpen: true,
    });
    expect(searchHtml).toContain('role="combobox"');
    expect(searchHtml).toContain('role="listbox"');
    expect(searchHtml).toContain("Custom Alpha Display");
    expect(searchHtml).toContain('data-search-active="true"');

    const dispatchedToasts: unknown[] = [];
    vi.stubGlobal("document", {
      dispatchEvent: (event: Event) => {
        dispatchedToasts.push((event as CustomEvent).detail);
        return true;
      },
    });

    let failWrite = true;
    const setError = vi.fn();
    const action = vi.fn(async () => {
      if (failWrite) throw new Error("disk full");
      return {};
    }) as unknown as SidebarNavigationProps["action"];
    let captured!: ReturnType<typeof useSidebarNavigation>;
    function Harness() {
      captured = useSidebarNavigation(
        {
          snapshot: { projects: [p1], library: { projects: { p1: { hidden: true } } } } as never,
          services: { fileOpen: async () => ({}) },
          setError,
          projects: [],
          hiddenProjects: [p1],
          summaries: [],
          projectId: undefined,
          threadId: "",
          taskCenterOpen: false,
          pluginsOpen: false,
          sidebar: true,
          visible: true,
          appearance: {
            sidebarWidth: 260,
            setSidebarWidth: vi.fn(),
            collapsedProjects: {},
            setCollapsedProjects: vi.fn(),
            toggleSidebarGroup: vi.fn(),
          },
          workspaceNavigation: null,
          applicationRail: null,
          navigation: createNavigationWorkspace(),
          action,
          requestNavigation: vi.fn() as never,
          choose: vi.fn(async () => {}),
          newTask: vi.fn(),
          open: vi.fn(async () => {}),
          onOpenProjectTasks: vi.fn(),
          closePanels: vi.fn(),
        },
        async () => true,
      );
      return null;
    }
    renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale: "zh-CN", defaultLocale: "zh-CN", messages: catalogs["zh-CN"] },
        createElement(Harness),
      ),
    );

    const failedOk = await captured.restoreHiddenProject("p1", "Alpha");
    expect(failedOk).toBe(false);
    expect(setError).toHaveBeenCalledOnce();
    expect(dispatchedToasts).toHaveLength(0);

    failWrite = false;
    const succeededOk = await captured.restoreHiddenProject("p1", "Alpha");
    expect(succeededOk).toBe(true);
    expect(dispatchedToasts).toHaveLength(1);
    expect(dispatchedToasts[0]).toMatchObject({
      tone: "success",
      message: "已恢复项目 Alpha",
    });
  });

  it("keeps conversationCatalog selector + title scan p95 strictly under 2.0ms across 50 streaming deltas", () => {
    const library = { projects: {}, threads: {} };
    const idleProjects = Array.from({ length: 19 }, (_, pIndex) => ({
      id: `p-idle-${pIndex}`,
      root: `/workspace/idle-${pIndex}`,
      summariesLoaded: true,
      summariesFreshness: "fresh",
      summaries: Array.from({ length: 10 }, (_, tIndex) => ({
        id: `t-${pIndex}-${tIndex}`,
        preview: `Idle thread ${pIndex}-${tIndex}`,
        updatedAt: 1000 + tIndex,
      })),
      state: { connected: false, threads: {}, interactions: {} },
    }));
    const activeSummaries = Array.from({ length: 10 }, (_, tIndex) => ({
      id: `t-active-${tIndex}`,
      preview: `Active thread ${tIndex}`,
      updatedAt: 2000 + tIndex,
    }));

    // 预热缓存。
    conversationCatalog(
      [
        {
          id: "p-active",
          root: "/workspace/active",
          summariesLoaded: true,
          summariesFreshness: "fresh",
          summaries: activeSummaries,
          state: {
            connected: true,
            threads: {
              "t-active-0": {
                id: "t-active-0",
                displayHistory: { complete: true },
                turns: [
                  {
                    id: "turn-1",
                    status: "inProgress",
                    items: [
                      {
                        id: "u1",
                        type: "userMessage",
                        content: [{ type: "text", text: "Streaming root question" }],
                      },
                      { id: "a1", type: "agentMessage", text: "delta-0" },
                    ],
                  },
                ],
              },
            },
            interactions: {},
          },
        },
        ...idleProjects,
      ],
      library,
      { projectId: "p-active", threadId: "t-active-0" },
    );

    const timings: number[] = [];
    for (let step = 1; step <= 50; step += 1) {
      const streamingProject = {
        id: "p-active",
        root: "/workspace/active",
        summariesLoaded: true,
        summariesFreshness: "fresh",
        summaries: activeSummaries,
        state: {
          connected: true,
          threads: {
            "t-active-0": {
              id: "t-active-0",
              displayHistory: { complete: true },
              turns: [
                {
                  id: "turn-1",
                  status: "inProgress",
                  items: [
                    {
                      id: "u1",
                      type: "userMessage",
                      content: [{ type: "text", text: "Streaming root question" }],
                    },
                    { id: "a1", type: "agentMessage", text: `delta-${step}`.repeat(20) },
                  ],
                },
              ],
            },
          },
          interactions: {},
        },
      };
      const start = performance.now();
      const rows = conversationCatalog([streamingProject, ...idleProjects], library, {
        projectId: "p-active",
        threadId: "t-active-0",
      });
      const elapsed = performance.now() - start;
      expect(rows).toHaveLength(200);
      timings.push(elapsed);
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(timings.length * 0.95) - 1] ?? timings[timings.length - 1];
    expect(p95).toBeLessThan(2.0);
  });
});
