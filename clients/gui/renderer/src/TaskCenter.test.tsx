import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { Translate } from "./i18n/IntlProvider.js";
import { formatTaskCatalogErrors, TaskCatalogNotice } from "./TaskCatalogNotice.js";

vi.mock("./i18n/IntlProvider.js", async () => {
  const { createIntl } = await import("react-intl");
  const { catalogs } = await import("./i18n/messages.js");
  const intl = createIntl({ locale: "en", messages: catalogs.en });
  const t: Translate = (id, values) => intl.formatMessage({ id }, values);
  return { useI18n: () => ({ t }) };
});

const render = (props: Partial<ComponentProps<typeof TaskCatalogNotice>> = {}) =>
  renderToStaticMarkup(
    createElement(TaskCatalogNotice, {
      projectName: "Owning project",
      disabled: false,
      onUpdate: () => {
        throw new Error("Rendering must not open a project");
      },
      ...props,
    }),
  );

describe("TaskCenter catalog diagnosis", () => {
  it("offers a separate schedule resume action only when allowed", () => {
    const onResume = vi.fn(async () => {});
    const status = render({ paused: true, onResume });
    expect(status).toContain('role="status"');
    expect(status).toContain("Project scheduling is paused");
    expect(status).toContain("Resume scheduling");
    expect(render({ paused: true, onResume, disabled: true })).toContain('disabled=""');
    expect(render({ paused: true })).not.toContain("<button");
    expect(onResume).not.toHaveBeenCalled();
  });

  it("leaves published snapshots to the row marker instead of a list banner", () => {
    // 缓存行在各自的行尾标“上次记录”，列表顶部不随读取状态出现或消失。
    expect(render()).toBe("");
  });

  it("does not hint about snapshots for projects with no tasks", () => {
    expect(render()).toBe("");
  });

  it("keeps real errors visible even when the owning project has no tasks", () => {
    const failed = render({ error: "Catalog read failed: denied" });
    expect(failed).toContain("Owning project");
    expect(failed).toContain("Catalog read failed: denied");
    expect(failed).toContain("task-catalog-error");
    expect(render({ projectName: "Other project" })).toBe("");
  });

  it("keeps update disabled during reads or disconnection", () => {
    expect(render({ disabled: true, error: "Catalog read failed: denied" })).toContain(
      'disabled=""',
    );
  });

  it("deduplicates identical catalog errors and preserves distinct translated lines", () => {
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    try {
      const duplicateEn = formatTaskCatalogErrors([
        { code: "TASK_CATALOG_READ_FAILED", message: "failed 1" },
        { code: "TASK_CATALOG_READ_FAILED", message: "failed 2" },
      ]);
      expect(duplicateEn).toBe("Couldn't load the task list. Please try again.");

      const distinctEn = formatTaskCatalogErrors([
        { code: "TASK_CATALOG_READ_FAILED", message: "failed 1" },
        { code: "CORE_UNAVAILABLE", message: "core offline" },
        { code: "TASK_CATALOG_READ_FAILED", message: "failed 2" },
      ]);
      expect(distinctEn).toBe(
        [
          "Couldn't load the task list. Please try again.",
          "The project isn't responding right now. Your work is kept. Try again in a moment.",
        ].join("\n"),
      );
      expect(render({ error: distinctEn })).toContain("whitespace-pre-line");
    } finally {
      vi.unstubAllGlobals();
    }

    const trimmed = formatTaskCatalogErrors(
      ["  First reason  ", "", "   ", "Second reason", "First reason"],
      (entry) => String(entry),
    );
    expect(trimmed).toBe("First reason\nSecond reason");
  });
});

it("keeps scheduled rows and scopes catalog errors to their owners", async () => {
  const { projectCatalog } = await import("./task-center/catalogProjection.js");
  const { TaskList } = await import("./task-center/TaskList.js");
  const projects = ["a", "b"].map((id) => ({
    id,
    name: id,
    state: {
      connected: false,
      tasks: {
        t: {
          mode: "scheduled",
          id: "t",
          objective: "Daily review",
          paused: true,
          latestRun: id === "b" ? { status: "completed" } : undefined,
        },
      },
    },
  }));
  const catalog = Object.fromEntries(
    projects.map((p) => [
      p.id,
      { status: "error" as const, message: "offline", identity: { requestId: p.id, viewEpoch: 1 } },
    ]),
  );
  const projection = projectCatalog(projects, catalog, true, "", 1);
  expect(projection.listed).toHaveLength(2);
  const html = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={projects}
      catalog={catalog}
      projection={projection}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  expect(html).not.toContain("Some projects are disconnected");
  expect(html.match(/task-catalog-error/g)).toHaveLength(2);
  expect(html).toContain("Daily review");
  expect(html.match(/offline/g)).toHaveLength(2);
  expect(html).not.toContain("a · Once · Last saved record");
  expect(html).toContain("b · Finished · Last saved record");
  const renamed = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={[
        ...projects.map((p) => ({ ...p, root: "/workspace/" + p.id })),
        { id: "standalone", root: "/tmp/Custom", projectless: true },
      ]}
      projectTitles={{ b: { title: "Custom" } }}
      catalog={catalog}
      projection={projection}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  expect(renamed).toContain("Custom ·");
  expect(renamed).toContain("Custom · Finished · Last saved record");
});

it.each([
  ["empty", false, true],
  ["empty", true, true],
  ["snapshot", true, true],
  ["requiresCore", false, false],
  ["error", false, false],
  ["pending", false, false],
  ["partial", false, false],
] as const)(
  "only offers templates for confirmed empty catalogs (%s, history %s)",
  async (state, offlineHistory, templates) => {
    const { projectCatalog } = await import("./task-center/catalogProjection.js");
    const { TaskList } = await import("./task-center/TaskList.js");
    const projects = [
      { id: "online", state: { connected: true }, hasTaskHistory: true },
      { id: "offline", state: { connected: false }, hasTaskHistory: offlineHistory },
    ];
    const catalog: Record<string, import("./task-center/catalogProjection.js").OwnerRead> =
      Object.fromEntries(
        projects.map(({ id }) => [
          id,
          {
            status: "ready" as const,
            identity: { requestId: id, viewEpoch: 1 },
            value: {
              source: "live" as const,
              readAt: 1,
              connectionGeneration: 1,
              coverage: { kind: "complete" },
              data: [],
              hasMore: false,
            },
          },
        ]),
      );
    const identity = { requestId: "offline", viewEpoch: 1 };
    if (state === "error" || state === "pending")
      catalog.offline = { status: state, identity, message: "RESOURCE_UNAVAILABLE" };
    else
      catalog.offline = {
        status: "ready",
        identity,
        value: {
          source: "published",
          coverage: { kind: state },
          data: [],
          hasMore: false,
          readAt: 1,
        },
      };
    const html = renderToStaticMarkup(
      <TaskList
        hidden={false}
        connected
        projects={projects}
        catalog={catalog}
        projection={projectCatalog(projects, catalog, true, "", 1)}
        selected=""
        onSelect={vi.fn()}
        refresh={vi.fn()}
        resumeScheduling={vi.fn()}
        beginCreate={vi.fn()}
        newTaskButton={{ current: null }}
      />,
    );
    expect(html).not.toContain("Some projects are disconnected");
    expect(html.includes("整理每日计划")).toBe(templates);
    if (state === "pending") expect(html).toContain("Reading tasks");
    expect(html.includes("Reload tasks")).toBe(
      ["error", "partial", "requiresCore"].includes(state),
    );
  },
);

it("offers a detail retry only after the selected task fails to load", async () => {
  const { TaskCenterWorkspace } = await import("./task-center/TaskCenterWorkspace.js");
  const { projectCatalog } = await import("./task-center/catalogProjection.js");
  type Props = ComponentProps<typeof TaskCenterWorkspace>;
  const task = { id: "daily", mode: "scheduled", objective: "Daily review", projectId: "p" };
  const project = { id: "p", state: { connected: false, tasks: { daily: task } } };
  const action = vi.fn();
  const view = (error: string) =>
    renderToStaticMarkup(
      <TaskCenterWorkspace
        projects={[project]}
        connected
        navigation={null}
        action={action}
        onOpenThread={vi.fn()}
        onOpenModelSettings={vi.fn()}
        renderConversation={vi.fn()}
        renderResources={vi.fn()}
        creating={false}
        setCreating={vi.fn()}
        selected="p:daily"
        onSelect={vi.fn()}
        newTaskButton={{ current: null }}
        closeDetails={vi.fn()}
        projection={projectCatalog([project], {}, true, "", 1)}
        catalog={{}}
        refresh={vi.fn()}
        error={error}
        setError={vi.fn()}
        creation={{} as Props["creation"]}
        details={
          {
            task,
            project,
            detailsReady: false,
            pending: [],
            retryDetails: vi.fn(),
          } as Props["details"]
        }
        runHistory={null}
      />,
    );
  expect(view("")).not.toContain("Read again");
  expect(view("Could not load task")).toMatch(
    /role="alert"[^>]*>Could not load task<button[^>]*>Read again/,
  );
  expect(action).not.toHaveBeenCalled();
});

it("keeps the current run accessible on a cold project while Host is connected", async () => {
  const { RunHistory } = await import("./task-center/RunHistory.js");
  type Props = ComponentProps<typeof RunHistory>;
  const view = (connected: boolean) =>
    renderToStaticMarkup(
      <RunHistory
        task={{ id: "daily", runs: [{ id: "r", status: "running", threadId: "thread" }] }}
        project={{ id: "p" }}
        details={
          {
            taskConnected: false,
            messages: [],
            runs: { history: {}, displayedRuns: [] },
          } as Props["details"]
        }
        selected="p:daily"
        connected={connected}
        action={vi.fn()}
        onOpenThread={vi.fn()}
        allRunsShown={false}
        setAllRunsShown={vi.fn()}
        refresh={vi.fn()}
        Question={() => null}
      />,
    );
  expect(view(true)).toMatch(/<button(?![^>]*disabled)[^>]*>View current run/);
  expect(view(false)).toMatch(/<button[^>]*disabled[^>]*>View current run/);
});
