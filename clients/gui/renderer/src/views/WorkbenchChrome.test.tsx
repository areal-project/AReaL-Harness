import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "../i18n/messages.js";
import { ConversationHeader, WorkbenchRail } from "./WorkbenchChrome.js";

vi.mock("../PlatformReadContext.js", () => ({
  useReadOnly: () => false,
}));

vi.mock("./TaskResourcesPopover.js", () => ({
  TaskResourcesPopover: () =>
    createElement("button", { type: "button", "data-testid": "resources-popover" }, "Resources"),
}));

describe("ConversationHeader loading slot stability", () => {
  const renderHeader = ({
    thread,
    threadId,
    empty,
  }: {
    thread?: Record<string, unknown>;
    threadId: string;
    empty: boolean;
  }) =>
    renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale: "zh-CN", messages: catalogs["zh-CN"] },
        createElement(ConversationHeader, {
          session: {
            project: { id: "p1", root: "/tmp/demo", state: { connected: true, threads: {} } },
            thread,
            threadId,
            resourceAction: vi.fn(),
          } as unknown as Parameters<typeof ConversationHeader>[0]["session"],
          surfaces: {
            pluginsOpen: false,
            settingsOpen: false,
          } as unknown as Parameters<typeof ConversationHeader>[0]["surfaces"],
          workspacePanels: {
            view: { panel: "", panelTabs: [] },
            restoreLastPanel: vi.fn(),
          } as unknown as Parameters<typeof ConversationHeader>[0]["workspacePanels"],
          documents: {
            requestReview: vi.fn(),
            openFile: vi.fn(),
          } as unknown as Parameters<typeof ConversationHeader>[0]["documents"],
          tasks: {
            revealResource: vi.fn(),
          } as unknown as Parameters<typeof ConversationHeader>[0]["tasks"],
          sidebar: true,
          empty,
          currentTitle: "长会话",
          mainPane: { current: null },
          contextReturn: { current: null },
          onLink: vi.fn(),
          showPanel: vi.fn(),
          hidePanel: vi.fn(),
          rememberPanelTrigger: vi.fn(),
          workspaceNavigation: null,
          taskActions: null,
        }),
      ),
    );

  it("keeps a disabled resource button slot while a selected thread is loading so header tools do not shift", () => {
    const loadingHtml = renderHeader({ thread: undefined, threadId: "thread-long", empty: true });
    expect(loadingHtml).toContain(`aria-label="${catalogs["zh-CN"]["chat.resources.trigger"]}"`);
    expect(loadingHtml).toContain("disabled");

    const draftHtml = renderHeader({ thread: undefined, threadId: "", empty: true });
    expect(draftHtml).not.toContain(`aria-label="${catalogs["zh-CN"]["chat.resources.trigger"]}"`);

    const activeHtml = renderHeader({
      thread: { id: "thread-long", turns: [{ id: "t1", items: [{ id: "i1" }] }] },
      threadId: "thread-long",
      empty: false,
    });
    expect(activeHtml).toContain('data-testid="resources-popover"');
  });
});

describe("WorkbenchRail minimal ambient status dot (PR-S2)", () => {
  const renderRail = (summaries: Array<Record<string, unknown>>) =>
    renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale: "en", defaultLocale: "en", messages: catalogs.en },
        createElement(WorkbenchRail, {
          session: {
            project: { id: "p1", core: { connectionGeneration: "gen-1" } },
            threadId: "t1",
            summaries,
            recordWorkspaceLocation: vi.fn(),
          } as unknown as Parameters<typeof WorkbenchRail>[0]["session"],
          surfaces: {
            settingsOpen: false,
            pluginsOpen: false,
            botsOpen: false,
            trajectoryAttention: false,
            rememberPluginTask: vi.fn(),
            leavePlugins: vi.fn(),
            leaveBots: vi.fn(),
            leaveSettings: vi.fn(),
            openMarketplace: vi.fn(),
            openBots: vi.fn(),
          } as unknown as Parameters<typeof WorkbenchRail>[0]["surfaces"],
          tasks: {
            close: vi.fn(),
            openCatalog: vi.fn(),
          } as unknown as Parameters<typeof WorkbenchRail>[0]["tasks"],
          taskSurface: null,
          services: {
            capabilities: {},
          } as unknown as Parameters<typeof WorkbenchRail>[0]["services"],
          requestNavigation: vi.fn() as never,
          setSidebar: vi.fn(),
          showPanel: vi.fn(),
        }),
      ),
    );

  it("aggregates non-archived home status with priority attention > failed > working > unread > none without numeric badges", () => {
    expect(renderRail([])).not.toContain('data-testid="rail-status-dot-home"');

    expect(renderRail([{ failed: true, unread: false }])).not.toContain(
      'data-testid="rail-status-dot-home"',
    );
    // Archived attention is ignored.
    expect(
      renderRail([{ archived: true, attention: true, failed: true, running: true }]),
    ).not.toContain('data-testid="rail-status-dot-home"');

    expect(renderRail([{ archived: false, unread: true }])).toContain('data-status="unread"');
    expect(
      renderRail([
        { archived: false, unread: true },
        { archived: false, running: true },
      ]),
    ).toContain('data-status="working"');
    expect(
      renderRail([
        { archived: false, running: true },
        { archived: false, failed: true, unread: true },
      ]),
    ).toContain('data-status="failed"');
    expect(
      renderRail([
        { archived: false, failed: true },
        { archived: false, attention: true },
      ]),
    ).toContain('data-status="attention"');
  });
});
