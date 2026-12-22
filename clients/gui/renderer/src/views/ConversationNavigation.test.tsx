import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { PlatformReadProvider } from "../PlatformReadContext.js";
import { catalogs } from "../i18n/messages.js";
import { conversationCatalog } from "../state/conversationCatalog.js";
import { createNavigationWorkspace } from "../state/navigationWorkspace.js";
import type { Data, Snapshot } from "../services.js";
import {
  authoritativeProjectGroup,
  useSidebarNavigation,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";
import { searchSidebarRows } from "./sidebarRows.js";
import { sanitizeProjectVisibleCounts } from "../state/useWorkbenchAppearance.js";
import {
  computeVisualMoveTargets,
  ConversationNavigation,
  selectDisplayedRows,
} from "./ConversationNavigation.js";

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
    stageKind: "none" as const,
    stageStepDone: undefined,
    stageStepTotal: undefined,
    stageToolCategory: undefined,
    stageErrorCode: undefined,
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
  libraryReadOnly = false,
  conversationCreateReadOnly = false,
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
  libraryReadOnly?: boolean;
  conversationCreateReadOnly?: boolean;
}) {
  const snapshot = {
    projects: allProjects ?? projects,
    library,
  } as unknown as Snapshot;
  const navigation = createNavigationWorkspace();
  if (archived) navigation.toggleArchive();
  if (searchOpen) navigation.openSearch();
  const sidebar = createElement(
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
      conversationActive: true,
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
  );
  return renderToStaticMarkup(
    <PlatformReadProvider
      libraryReadOnly={libraryReadOnly}
      conversationCreateReadOnly={conversationCreateReadOnly}
    >
      {sidebar}
    </PlatformReadProvider>,
  );
}

describe("searchSidebarRows", () => {
  const owner = makeProject("p1", "Alpha", "/workspace/Alpha");
  const projects = { p1: { title: "Custom display" } };

  it("filters by archive and matches the localized fallback, renamed project and root", () => {
    const active = makeSummary(owner, "a", "", false);
    const archived = makeSummary(owner, "b", "Closed", false, { archived: true });
    const rows = [archived, active];
    for (const query of ["  NEW CHAT ", "custom", "/workspace/alpha"]) {
      expect(searchSidebarRows(rows, projects, false, query, "New chat")).toEqual([
        { row: active, displayTitle: "New chat", projectTitle: "Custom display" },
      ]);
    }
    expect(searchSidebarRows(rows, {}, true, "", "New chat")).toEqual([
      { row: archived, displayTitle: "Closed", projectTitle: "Alpha" },
    ]);
  });

  it("finds path and prompt details omitted from a compact fallback title", () => {
    const compact = makeSummary(owner, "compact", "完成弹出书 3D 场景制作", false, {
      summary: {
        id: "compact",
        preview:
          "请严格使用 /workspace/picture-book-shell 的 feat/popup-book-v3 分支，完成弹出书 3D 场景制作",
      },
    });
    expect(
      searchSidebarRows([compact], projects, false, "feat/popup-book-v3", "New chat")[0]?.row,
    ).toBe(compact);
  });

  it("breaks update ties by activity rank, creation time and id without reordering the catalog", () => {
    const rows = [
      makeSummary(owner, "b", "B", false),
      makeSummary(owner, "a", "A", false),
      makeSummary(owner, "c", "C", false, { summary: { id: "c", createdAt: 2000 } }),
      makeSummary(owner, "d", "D", false, { activityRank: 1, updatedAt: 2000 }),
      makeSummary(owner, "e", "E", false, { activityRank: 1 }),
    ];
    const results = searchSidebarRows(rows, projects, false, "", "New chat");
    expect(results.map(({ row }) => row.summary.id)).toEqual(["d", "c", "a", "b", "e"]);
    expect(rows.map((row) => row.summary.id)).toEqual(["b", "a", "c", "d", "e"]);
  });
});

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

  it("keeps archived row actions in the menu, empty-project state when only projectless exists", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const archivedRow = makeSummary(p1, "t-arch", "Archived task", false, { archived: true });
    const archivedHtml = renderSidebar({
      projects: [p1],
      summaries: [archivedRow],
      library: {},
      archived: true,
    });
    expect(archivedHtml).toContain('aria-label="任务操作 Archived task"');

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

  it("keeps one project-scoped create button for empty projects according to creation permissions", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const project = { projects: [p1], summaries: [], library: {} };
    const label = 'aria-label="在项目 alpha 中新建对话"';
    for (const collapsed of [false, true]) {
      for (const libraryReadOnly of [false, true]) {
        const options = { ...project, libraryReadOnly, collapsedProjects: { p1: collapsed } };
        const html = renderSidebar(options);
        expect(html.split(label)).toHaveLength(2);
        expect(html).not.toContain("暂无对话");
        expect(renderSidebar({ ...options, conversationCreateReadOnly: true })).not.toContain(
          label,
        );
      }
    }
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
          conversationActive: true,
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

describe("PR-S2 collapsed folder rollup, 5-item exemption, and Round 3 B3/N6 ordering & drop gate", () => {
  it("renders collapsed folder rollup counts with localized aria-label while excluding pinned and archived rows", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const rows = [
      makeSummary(p1, "t-attn", "Needs approval", false, {
        attention: true,
        stageKind: "approval",
      }),
      makeSummary(p1, "t-run", "Working", false, { running: true, stageKind: "working" }),
      makeSummary(p1, "t-fail", "Failed", false, {
        failed: true,
        unread: true,
        stageKind: "failed",
      }),
      makeSummary(p1, "t-pinned-run", "Pinned running", true, { running: true }),
      makeSummary(p1, "t-read-fail", "Read failure", false, { failed: true, unread: false }),
      makeSummary(p1, "t-arch-fail", "Archived failed", false, { archived: true, failed: true }),
    ];

    const collapsedZh = renderSidebar({
      projects: [p1],
      summaries: rows,
      library: { threads: { "p1:t-pinned-run": { pinned: true } } },
      collapsedProjects: { p1: true },
      locale: "zh-CN",
    });
    expect(collapsedZh).toContain('data-testid="project-rollup-p1"');
    expect(collapsedZh).toContain('aria-label="1 项待处理、1 项运行中、1 项回复未完成"');

    const collapsedEn = renderSidebar({
      projects: [p1],
      summaries: rows,
      library: { threads: { "p1:t-pinned-run": { pinned: true } } },
      collapsedProjects: { p1: true },
      locale: "en",
    });
    expect(collapsedEn).toContain('aria-label="1 needs you, 1 running, 1 incomplete reply"');

    // Expanded folder does NOT show collapsed rollup.
    const expanded = renderSidebar({
      projects: [p1],
      summaries: rows,
      library: { threads: { "p1:t-pinned-run": { pinned: true } } },
      collapsedProjects: { p1: false },
      locale: "en",
    });
    expect(expanded).not.toContain('data-testid="project-rollup-p1"');
  });

  it("exempts active/attention/failed rows beyond visibleCount=5 and shows Show more only when hiddenCount > 0", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const rows = Array.from({ length: 8 }, (_, idx) =>
      makeSummary(p1, `t${idx + 1}`, `Thread ${idx + 1}`, false, {
        updatedAt: 8000 - idx * 100,
        running: idx === 6,
        stageKind: idx === 6 ? "working" : "none",
      }),
    );

    const html = renderSidebar({
      projects: [p1],
      summaries: rows,
      library: { settings: { sidebarSortProjects: "manual" } },
    });
    // #1..#5 visible, #6 hidden, #7 exempt & visible, #8 hidden -> hiddenCount = 2 -> Show more rendered
    expect(html).toContain('data-thread-id="t1"');
    expect(html).toContain('data-thread-id="t5"');
    expect(html).not.toContain('data-thread-id="t6"');
    expect(html).toContain('data-thread-id="t7"');
    expect(html).not.toContain('data-thread-id="t8"');
    expect(html).toContain("显示更多");

    // When only 6 rows exist and #6 is exempt, hiddenCount === 0 -> Show more omitted!
    const sixRowsAllVisible = renderSidebar({
      projects: [p1],
      summaries: rows
        .slice(0, 5)
        .concat([
          makeSummary(p1, "t6", "Active 6", false, { running: true, stageKind: "working" }),
        ]),
      library: {},
    });
    expect(sixRowsAllVisible).toContain('data-thread-id="t6"');
    expect(sixRowsAllVisible).not.toContain("显示更多");
  });

  it("enforces Round 3 B3 authoritative destination drop gate and legacy sectioned row migration", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const rows = [
      makeSummary(p1, "L", "Legacy sectioned", false, { updatedAt: 7000 }),
      makeSummary(p1, "1", "Ordinary 1", false, { updatedAt: 6000 }),
      makeSummary(p1, "2", "Ordinary 2", false, { updatedAt: 5000 }),
      makeSummary(p1, "3", "Ordinary 3", false, { updatedAt: 4000 }),
      makeSummary(p1, "4", "Ordinary 4", false, { updatedAt: 3000 }),
      makeSummary(p1, "5", "Ordinary 5", false, { updatedAt: 2000 }),
      makeSummary(p1, "6", "Ordinary 6", false, { updatedAt: 1000 }),
    ];
    const library = {
      settings: { sidebarSortProjects: "manual" },
      sidebarThreadOrder: ["p1:L", "p1:1", "p1:2", "p1:3", "p1:4", "p1:5", "p1:6"],
      threads: {
        "p1:L": { sectionId: "sec-legacy" },
      },
    };

    let captured!: ReturnType<typeof useSidebarNavigation>;
    function Harness() {
      captured = useSidebarNavigation(
        {
          snapshot: { projects: [p1], library } as never,
          services: { fileOpen: async () => ({}) },
          setError: vi.fn(),
          projects: [p1],
          summaries: rows,
          projectId: "p1",
          threadId: "1",
          conversationActive: true,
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
          action: vi.fn(async () => ({})) as unknown as SidebarNavigationProps["action"],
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
        { locale: "en", defaultLocale: "en", messages: catalogs.en },
        createElement(Harness),
      ),
    );

    const expectedOrdinaryOrder = ["p1:1", "p1:2", "p1:3", "p1:4", "p1:5", "p1:6"];

    // 1. Ordinary 1 dropped onto ordinary 2: order contains ALL unpaginated ordinary members, excluding L!
    const ordinaryDrop = captured.actions.resolveThreadDrop(
      "p1",
      "2",
      false,
      false,
      { type: "thread", id: "1", projectId: "p1", group: "project:p1" },
      "before",
    );
    expect(ordinaryDrop).toEqual({
      operation: "dropSidebar",
      source: { type: "thread", id: "1", projectId: "p1", group: "project:p1" },
      target: { type: "project", id: "p1" },
      anchor: "p1:2",
      edge: "before",
      order: expectedOrdinaryOrder,
    });

    // 2. Attempting to drop onto legacy sectioned L as anchor MUST be disabled (null).
    const ontoLegacyAnchor = captured.actions.resolveThreadDrop(
      "p1",
      "L",
      false,
      false,
      { type: "thread", id: "1", projectId: "p1", group: "project:p1" },
      "before",
    );
    expect(ontoLegacyAnchor).toBeNull();

    // 3. Dragging legacy L (source.group = "section:sec-legacy") onto ordinary 2 cleanly migrates L into project:p1.
    const legacyOntoOrdinary = captured.actions.resolveThreadDrop(
      "p1",
      "2",
      false,
      false,
      { type: "thread", id: "L", projectId: "p1", group: "section:sec-legacy" },
      "after",
    );
    expect(legacyOntoOrdinary).toEqual({
      operation: "dropSidebar",
      source: { type: "thread", id: "L", projectId: "p1", group: "section:sec-legacy" },
      target: { type: "project", id: "p1" },
      anchor: "p1:2",
      edge: "after",
      order: expectedOrdinaryOrder,
    });

    // 4. Dragging legacy L onto project P's header sends anchor: null and project:p1-only order.
    const legacyOntoHeader = captured.dropRequest(
      { type: "thread", id: "L", projectId: "p1", group: "section:sec-legacy" },
      { type: "project", id: "p1" },
      "after",
    );
    expect(legacyOntoHeader).toEqual({
      operation: "dropSidebar",
      source: { type: "thread", id: "L", projectId: "p1", group: "section:sec-legacy" },
      target: { type: "project", id: "p1" },
      anchor: null,
      edge: "after",
      order: expectedOrdinaryOrder,
    });
  });

  it("expands projectVisibleCounts using unpaginated visual positions for both ordinary (#7 Up / #5 Down) and mixed-group ([L,1..6] moving 4 Down) 1-step menu moves (Round 3 N6)", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");

    // Case A: Ordinary group #1..#8, limit 5, #6 hidden, #7 active (exempt).
    const ordinaryRows = Array.from({ length: 8 }, (_, i) =>
      makeSummary(p1, `t${i + 1}`, `Thread ${i + 1}`, false, { running: i === 6 }),
    );
    const displayedOrdinary = selectDisplayedRows(ordinaryRows, 5);
    expect(displayedOrdinary.hiddenCount).toBe(2);
    expect(displayedOrdinary.entries.map((e) => e.row.summary.id)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "t7",
    ]);
    // Move Up on #7 (fullIndex=6 -> neighborIndex=5): before="p1:t6", expandTo=7.
    const move7 = computeVisualMoveTargets(ordinaryRows, 6, 5);
    expect(move7.moveUpBefore).toBe("p1:t6");
    expect(move7.moveUpExpandTo).toBe(7);
    // Move Down on #5 (fullIndex=4 -> neighborIndex=5): before="p1:t7", expandTo=6.
    const move5 = computeVisualMoveTargets(ordinaryRows, 4, 5);
    expect(move5.moveDownBefore).toBe("p1:t7");
    expect(move5.moveDownExpandTo).toBe(6);

    // Case B: Mixed group [L, 1, 2, 3, 4, 5, 6] with limit 5.
    // Moving 4 down: visualSourceIndex=4, visualNeighborIndex=5 -> MUST expand to 6 so 4 stays visible!
    const mixedRows = [
      makeSummary(p1, "L", "Legacy L", false),
      makeSummary(p1, "1", "One", false),
      makeSummary(p1, "2", "Two", false),
      makeSummary(p1, "3", "Three", false),
      makeSummary(p1, "4", "Four", false),
      makeSummary(p1, "5", "Five", false),
      makeSummary(p1, "6", "Six", false),
    ];
    const move4 = computeVisualMoveTargets(mixedRows, 4, 5);
    expect(move4.moveDownBefore).toBe("p1:6");
    expect(move4.moveDownExpandTo).toBe(6);

    // Verify actions.moveThread actually dispatches orderSidebarThread with qualified before!
    const action = vi.fn(async () => ({})) as unknown as SidebarNavigationProps["action"];
    let captured!: ReturnType<typeof useSidebarNavigation>;
    function Harness() {
      captured = useSidebarNavigation(
        {
          snapshot: {
            projects: [p1],
            library: {
              settings: { sidebarSortProjects: "manual" },
              sidebarThreadOrder: ["p1:L", "p1:1", "p1:2", "p1:3", "p1:4", "p1:5", "p1:6"],
              threads: { "p1:L": { sectionId: "sec-legacy" } },
            },
          } as never,
          services: { fileOpen: async () => ({}) },
          setError: vi.fn(),
          projects: [p1],
          summaries: mixedRows,
          projectId: "p1",
          threadId: "1",
          conversationActive: true,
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
        { locale: "en", defaultLocale: "en", messages: catalogs.en },
        createElement(Harness),
      ),
    );
    captured.actions.moveThread("p1", "4", move4.moveDownBefore, move4.moveDownExpandTo);
    expect(action).toHaveBeenCalledWith("library", {
      operation: "orderSidebarThread",
      projectId: "p1",
      threadId: "4",
      before: "p1:6",
    });
  });
});

describe("PR-S3 custom sections, exact dropSidebar payloads, dangling sectionId & pagination", () => {
  it("preserves 0-section DOM parity when library.sections is empty", () => {
    const p1 = makeProject("p1", "Alpha", "/workspace/alpha");
    const p2 = makeProject("p2", "Beta", "/workspace/beta");
    const t1 = makeSummary(p1, "t1", "Alpha thread", false);

    const markup = renderSidebar({
      projects: [p1, p2],
      summaries: [t1],
      library: { sections: [], projects: {}, threads: {} },
    });

    expect(markup).not.toContain("data-sidebar-section=");
    expect(markup).not.toContain("project-move-section-");
    expect(markup).toContain('data-sidebar-project="p1"');
    expect(markup).toContain('data-sidebar-project="p2"');
  });

  it("renders Pinned -> Projects -> custom sections -> Tasks, unmounts collapsed section children while keeping aria-controls and aggregated rollup", () => {
    const pPinned = makeProject("p-pin", "PinnedProj", "/workspace/pinned");
    const pUnsec = makeProject("p-unsec", "Unsectioned", "/workspace/unsec");
    const pSec1A = makeProject("p-s1a", "Sec1A", "/workspace/s1a");
    const pSec1B = makeProject("p-s1b", "Sec1B", "/workspace/s1b");
    const pChat = makeProject("p-chat", "Chats", "/workspace/chats", { projectless: true });

    const rows = [
      makeSummary(pPinned, "t-pin", "Pinned chat", true),
      makeSummary(pSec1A, "t-a1", "Needs you", false, { attention: true }),
      makeSummary(pSec1A, "t-a2", "Working", false, { running: true }),
      makeSummary(pSec1B, "t-b1", "Failed", false, { failed: true, unread: false }),
      makeSummary(pChat, "t-chat", "Independent task", false),
    ];
    const library = {
      sections: [
        { id: "sec-1", title: "Core" },
        { id: "sec-empty", title: "Empty Group" },
      ],
      projects: {
        "p-pin": { pinned: true },
        "p-s1a": { sectionId: "sec-1" },
        "p-s1b": { sectionId: "sec-1" },
      },
      threads: {
        "p-pin:t-pin": { pinned: true },
      },
    };

    const expanded = renderSidebar({
      projects: [pPinned, pUnsec, pSec1A, pSec1B, pChat],
      summaries: rows,
      library,
    });
    const pinnedIdx = expanded.indexOf("data-sidebar-pinned");
    const projectsIdx = expanded.indexOf("data-sidebar-projects");
    const sec1Idx = expanded.indexOf('data-sidebar-section="sec-1"');
    const secEmptyIdx = expanded.indexOf('data-sidebar-section="sec-empty"');
    const chatsIdx = expanded.indexOf("data-sidebar-chats");
    expect(pinnedIdx).toBeGreaterThan(-1);
    expect(projectsIdx).toBeGreaterThan(pinnedIdx);
    expect(sec1Idx).toBeGreaterThan(projectsIdx);
    expect(secEmptyIdx).toBeGreaterThan(sec1Idx);
    expect(chatsIdx).toBeGreaterThan(secEmptyIdx);
    expect(expanded).toContain('data-testid="section-empty-sec-empty"');
    expect(expanded).toContain('aria-controls="section-projects-sec-1"');
    expect(expanded).toContain('data-sidebar-project="p-s1a"');

    const collapsed = renderSidebar({
      projects: [pPinned, pUnsec, pSec1A, pSec1B, pChat],
      summaries: rows,
      library,
      collapsedProjects: { "section:sec-1": true },
    });
    expect(collapsed).toContain('id="section-projects-sec-1"');
    expect(collapsed).not.toContain('data-sidebar-project="p-s1a"');
    expect(collapsed).not.toContain('data-sidebar-project="p-s1b"');
    expect(collapsed).toContain('data-testid="section-rollup-sec-1"');
    expect(collapsed).not.toContain('data-status="failed"');
  });

  it("emits exact dropSidebar payloads for empty section, populated section, member project, section reorder, dangling sectionId & pinned precedence (Round 3 B3 + N7)", () => {
    const p1 = makeProject("p1", "One", "/workspace/one");
    const p2 = makeProject("p2", "Two", "/workspace/two");
    const p3 = makeProject("p3", "Three", "/workspace/three");
    const pDangling = makeProject("p-dang", "Dangling", "/workspace/dangling");
    const pPinDang = makeProject("p-pin-dang", "PinnedDangling", "/workspace/pindang");
    const pChat = makeProject("p-chat", "Chats", "/workspace/chats", { projectless: true });

    const library = {
      sections: [
        { id: "sec-1", title: "Work" },
        { id: "sec-2", title: "Empty" },
      ],
      projects: {
        p2: { sectionId: "sec-1" },
        p3: { sectionId: "sec-1" },
        "p-dang": { sectionId: "sec-deleted" },
        "p-pin-dang": { pinned: true, sectionId: "sec-deleted" },
      },
      threads: {},
    };

    // Pinned takes precedence over nonempty/dangling sectionId; dangling stored sectionId is preserved verbatim.
    expect(authoritativeProjectGroup("p-pin-dang", library)).toBe("pinned");
    expect(authoritativeProjectGroup("p-dang", library)).toBe("section:sec-deleted");
    expect(authoritativeProjectGroup("p1", library)).toBe("projects");
    expect(authoritativeProjectGroup("p2", library)).toBe("section:sec-1");

    let captured!: ReturnType<typeof useSidebarNavigation>;
    function Harness() {
      captured = useSidebarNavigation(
        {
          snapshot: { projects: [p1, p2, p3, pDangling, pPinDang, pChat], library } as never,
          services: { fileOpen: async () => ({}) },
          setError: vi.fn(),
          projects: [p1, p2, p3, pDangling, pPinDang, pChat],
          summaries: [],
          projectId: "p1",
          threadId: "",
          conversationActive: true,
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
          action: vi.fn(async () => ({})) as unknown as SidebarNavigationProps["action"],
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
        { locale: "en", defaultLocale: "en", messages: catalogs.en },
        createElement(Harness),
      ),
    );

    // 1. Project p1 onto empty section header sec-2
    expect(
      captured.dropRequest(
        { type: "project", id: "p1", group: "projects" },
        { type: "section", id: "sec-2" },
        "after",
        null,
      ),
    ).toEqual({
      operation: "dropSidebar",
      source: { type: "project", id: "p1", group: "projects" },
      target: { type: "section", id: "sec-2" },
      anchor: null,
      order: [],
    });

    // 2. Project p1 onto populated section header sec-1
    expect(
      captured.dropRequest(
        { type: "project", id: "p1", group: "projects" },
        { type: "section", id: "sec-1" },
        "after",
        null,
      ),
    ).toEqual({
      operation: "dropSidebar",
      source: { type: "project", id: "p1", group: "projects" },
      target: { type: "section", id: "sec-1" },
      anchor: null,
      order: ["p2", "p3"],
    });

    // 3. Project p1 onto member project p3 inside sec-1
    expect(
      captured.dropRequest(
        { type: "project", id: "p1", group: "projects" },
        { type: "section", id: "sec-1" },
        "before",
        "p3",
      ),
    ).toEqual({
      operation: "dropSidebar",
      source: { type: "project", id: "p1", group: "projects" },
      target: { type: "section", id: "sec-1" },
      anchor: "p3",
      edge: "before",
      order: ["p2", "p3"],
    });

    // 4. Section sec-2 reordered before sec-1 (MUST strictly omit order and anchor)
    const secDrop = captured.dropRequest(
      { type: "section", id: "sec-2" },
      { type: "section", id: "sec-1" },
      "before",
    );
    expect(secDrop).toEqual({
      operation: "dropSidebar",
      source: { type: "section", id: "sec-2" },
      target: { type: "section", id: "sec-1" },
      edge: "before",
    });
    expect("order" in (secDrop ?? {})).toBe(false);
    expect("anchor" in (secDrop ?? {})).toBe(false);

    // 5. Guards: never target { type: "project" } for project source; reject nonexistent section, projectless source, dangling anchor
    expect(
      captured.dropRequest(
        { type: "project", id: "p1", group: "projects" },
        { type: "project", id: "p2" },
        "before",
      ),
    ).toBeNull();
    expect(
      captured.dropRequest(
        { type: "project", id: "p1", group: "projects" },
        { type: "section", id: "sec-deleted" },
        "after",
        null,
      ),
    ).toBeNull();
    expect(
      captured.dropRequest(
        { type: "project", id: "p-chat", group: "projects" },
        { type: "section", id: "sec-1" },
        "after",
        null,
      ),
    ).toBeNull();
    expect(captured.projectDropTarget("p-dang")).toBeNull();
    // Dragging dangling project out into "projects" uses its stored group and excludes it from "projects" order
    expect(
      captured.dropRequest(
        { type: "project", id: "p-dang", group: "section:sec-deleted" },
        { type: "projects" },
        "after",
        null,
      ),
    ).toEqual({
      operation: "dropSidebar",
      source: { type: "project", id: "p-dang", group: "section:sec-deleted" },
      target: { type: "projects" },
      anchor: null,
      order: ["p1"],
    });
  });

  it("sanitizes persisted projectVisibleCounts to integers >= 5", () => {
    expect(
      sanitizeProjectVisibleCounts({
        a: 10,
        b: 2,
        c: 7.9,
        d: Number.NaN,
        e: "15",
        f: null,
      }),
    ).toEqual({
      a: 10,
      b: 5,
      c: 7,
    });
    expect(sanitizeProjectVisibleCounts(null)).toEqual({});
    expect(sanitizeProjectVisibleCounts([10])).toEqual({});
  });
});

it("counts current and pending rows outside the ordinary page without changing their positions", () => {
  const owner = makeProject("p", "Project", "/p", {
    pending: [{ params: { threadId: "pending" } }],
  });
  const rows = ["a", "b", "pending", "current"].map((id) => makeSummary(owner, id, id, false));
  const displayed = selectDisplayedRows(rows, 1, "current", "p");
  expect(displayed.entries.map((entry) => entry.fullIndex)).toEqual([0, 2, 3]);
  expect(displayed.hiddenCount).toBe(1);
  expect(selectDisplayedRows(rows, 1, "current", "other").hiddenCount).toBe(2);
});

it("distinguishes duplicate roots across sections and shortens temporary project names", () => {
  const id = "d38a50dc-8473-4ddb-8dba-0893e5155725";
  const markup = renderSidebar({
    projects: [
      makeProject("a", "ws", "/a/ws"),
      makeProject("b", "ws", "/b/ws"),
      makeProject("c", id, "/AReaL/" + id),
      makeProject("d", "ws", "/d/ws"),
    ],
    summaries: [],
    library: { projects: { a: { pinned: true }, d: { title: "Custom" } } },
  });
  expect(markup).toContain("ws · a");
  expect(markup).toContain("ws · b");
  expect(markup).toContain("临时项目 · AReaL");
  expect(markup).not.toContain(id);
  expect(markup).toContain("Custom");
});
