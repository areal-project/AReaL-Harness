import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "../i18n/messages.js";
import { createNavigationWorkspace } from "../state/navigationWorkspace.js";
import type { Data, Snapshot } from "../services.js";
import type { SidebarNavigationProps } from "../state/useSidebarNavigation.js";
import { ConversationNavigation } from "./ConversationNavigation.js";

function makeProject(id: string, name: string, root: string): Data {
  return {
    id,
    name,
    root,
    projectless: false,
    pending: [],
    state: { connected: true, threads: {}, interactions: {} },
  };
}

function makeSummary(
  owner: Data,
  id: string,
  title: string,
  pinned: boolean,
): SidebarNavigationProps["summaries"][number] {
  return {
    owner,
    summary: { id, createdAt: 1000 },
    title,
    pinned,
    archived: false,
    status: { kind: "idle", message: "userState.conversation.idle" },
    running: false,
    attention: false,
    unread: false,
    statePending: false,
    updatedAt: 1000,
    activityRank: 0,
  };
}

function renderSidebar({
  projects,
  summaries,
  library,
  collapsedProjects = {},
}: {
  projects: Data[];
  summaries: SidebarNavigationProps["summaries"];
  library: Data;
  collapsedProjects?: Record<string, boolean>;
}) {
  const snapshot = {
    projects,
    library,
  } as unknown as Snapshot;
  const navigation = createNavigationWorkspace();
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale: "zh-CN", defaultLocale: "zh-CN", messages: catalogs["zh-CN"] },
      createElement(ConversationNavigation, {
        snapshot,
        services: { fileOpen: async () => ({}) },
        setError: vi.fn(),
        projects,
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
