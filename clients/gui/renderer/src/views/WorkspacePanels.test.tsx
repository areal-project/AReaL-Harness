import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it, expect, vi } from "vite-plus/test";
import type { Data } from "../services.js";
import { canWakeForChat } from "../state/userStates.js";
import { WorkspacePanels } from "./WorkspacePanels.js";

const observed = vi.hoisted(() => ({ project: {} as Data }));
vi.mock("../i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));
vi.mock("../app-shell/SidePane.js", () => ({
  SidePane: ({ retainedPanels }: { retainedPanels: { content: ReactNode }[] }) =>
    retainedPanels[0].content,
}));
vi.mock("../ExecutableSideChatPane.js", () => ({
  ExecutableSideChatPane: ({ project }: { project: Data }) => {
    observed.project = project;
    return null;
  },
}));

it.each(["stopped", "stopping", "starting", "unavailable"])(
  "projects the desktop worktree state into a retained %s side chat",
  (executionHostState) => {
    const tab = { id: "side:child", projectId: "parent", parentId: "thread", childId: "child" };
    const project = {
      id: "parent",
      root: "/parent",
      state: {
        connected: true,
        hostState: "ready",
        watchedThreads: {
          child: {
            worktree: { directory: "/worktree" },
            executionConnected: false,
            executionLocalReady: false,
            executionHostState,
          },
        },
      },
    };
    const props = {
      session: {
        project,
        threadId: tab.parentId,
        snapshot: { projects: [project], connection: { state: "ready" } },
      },
      services: { desktop: {} },
      workspacePanels: { view: { panel: tab.id, panelTabs: [tab.id], workspaceView: "split" } },
      side: { sideChats: { tabs: [tab] } },
      documents: { dirtyFiles: {} },
      annotation: {},
      surfaces: {},
      sidebar: true,
    } as unknown as ComponentProps<typeof WorkspacePanels>;
    renderToStaticMarkup(createElement(WorkspacePanels, props));
    const execution = observed.project;
    expect(execution.root).toBe("/worktree");
    expect(execution.state.connected).toBe(false);
    expect(execution.state.hostState).toBe(executionHostState);
    expect(canWakeForChat(execution)).toBe(executionHostState !== "unavailable");
  },
);
