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
    expect(status).toContain("task-catalog-paused");
    expect(status).not.toContain("task-plan-note");
    expect(status).toContain('data-variant="outline"');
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
  const { ScheduleFailure } = await import("./task-center/TaskCenterWorkspace.js");
  const action = vi.fn();
  const view = (error: string) =>
    renderToStaticMarkup(<ScheduleFailure error={error} retry={action} />);
  expect(view("")).not.toContain("Read again");
  expect(view("Could not load task")).toMatch(
    /role="alert"[^>]*>Could not load task<button[^>]*>Read again/,
  );
  expect(action).not.toHaveBeenCalled();
});

it("keeps the current run accessible on a cold project while Host is connected", async () => {
  const { RunHistory } = await import("./task-center/RunHistory.js");
  const view = (connected: boolean) =>
    renderToStaticMarkup(
      <RunHistory
        task={{
          id: "daily",
          projectId: "p",
          runs: [{ runId: "r", scheduledAt: 100, status: "running", threadId: "thread" }],
        }}
        connected={connected}
        onOpenThread={vi.fn()}
      />,
    );
  expect(view(true)).toMatch(/<button(?![^>]*disabled)[^>]*>View current run/);
  expect(view(false)).toMatch(/<button[^>]*disabled[^>]*>View current run/);
});

it("renders a general schedule with no project or stale project warning", async () => {
  const { scheduleRow } = await import("./task-center/scheduleClient.js");
  const { TaskList } = await import("./task-center/TaskList.js");
  const row = scheduleRow({
    taskId: "daily",
    scopeKind: "global_internal",
    projectId: null,
    title: "Greeting",
    objective: "hello",
    paused: true,
    runs: [],
    schedule: {
      version: 1,
      rule: { kind: "once", at: 2000000000 },
      misfire: { kind: "coalesce" },
      overlap: "skip",
    },
  });
  const html = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={[]}
      catalog={{}}
      projection={{
        listed: [row],
        listedTask: undefined,
        catalogSupported: true,
        failedProjects: [],
        loading: false,
        initialLoading: false,
        fresh: true,
        moreAvailable: false,
      }}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  expect(html).toContain("General task (no project)");
  expect(html).toContain("Greeting");
  expect(html).not.toContain("Last saved record");
  expect(html).not.toContain("Some projects are disconnected");
});
it("recovers an uncertain schedule by original method and id without resubmission", async () => {
  const { scheduleMutation } = await import("./task-center/scheduleClient.js");
  const call = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost"))
    .mockResolvedValueOnce({ status: "completed" });
  const input = { requestId: "original", expectedRevision: 2, taskId: "id" };
  expect(await scheduleMutation({ call, listen: vi.fn() }, "pause", input)).toEqual({
    status: "completed",
  });
  expect(call.mock.calls).toEqual([
    ["pause", input],
    ["receipt", { method: "pause", requestId: "original" }],
  ]);
});

it("round-trips a GUI alias through Host identity without offering virtual cloud projects", async () => {
  const { scheduleProjectId, scheduleTarget, scheduleRow, scheduleTitle } =
    await import("./task-center/scheduleClient.js");
  const project = {
    id: "local-alias",
    hostProjectId: "registered-id",
    name: "Rocket",
    state: { connected: false },
  };
  const choices = [
    project,
    { id: "cloud-session:abc" },
    { id: "cloud", kind: "cloud" },
    { id: "remote", hostProjectId: "cloud-session:via-alias" },
    { id: "space", projectless: true },
  ].filter(scheduleTarget);
  expect(choices).toEqual([project]);
  const projectId = scheduleProjectId(choices[0]);
  expect(projectId).toBe("registered-id");
  const row = scheduleRow(
    {
      taskId: "task",
      scopeKind: "project",
      projectId,
      objective: "Review",
      title: "",
      runs: [{ runId: "run", threadId: "thread", status: "running", scheduledAt: 100 }],
      schedule: {
        version: 1,
        rule: { kind: "once", at: 2000000000 },
        misfire: { kind: "coalesce" },
        overlap: "skip",
      },
    },
    choices,
  );
  expect(row.projectId).toBe(project.id);
  expect(row.title).toBe("Review");
  expect(scheduleTitle("  ", " Next review\nMore")).toBe("Next review");
  const { TaskList } = await import("./task-center/TaskList.js");
  const html = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={[project]}
      catalog={{}}
      projection={{
        listed: [row],
        listedTask: undefined,
        catalogSupported: true,
        failedProjects: [],
        loading: false,
        initialLoading: false,
        fresh: true,
        moreAvailable: false,
      }}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  expect(html).toContain("Rocket");
  expect(html).not.toContain("registered-id");
});

it("collapses project warnings into a single inline summary bar instead of stacking lines", async () => {
  const { ScheduleWarningsNotice } = await import("./task-center/ScheduleWarningsNotice.js");
  expect(renderToStaticMarkup(<ScheduleWarningsNotice warnings={[]} projects={[]} />)).toBe("");
  const warnings = [
    { projectId: "ws-1", reason: "attention" },
    { projectId: "ws-2", reason: "attention" },
    { projectId: "ws-3", reason: "attention" },
    { projectId: "ws-4", reason: "attention" },
  ];
  const projects = warnings.map((w) => ({ id: w.projectId, name: "ws" }));
  const html = renderToStaticMarkup(
    <ScheduleWarningsNotice warnings={warnings} projects={projects} />,
  );
  expect(html).toContain("4 project configurations need attention");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("task-warnings-list");
});

it("suppresses paused-scheduling notices for zero-schedule or non-active projects while showing active ones", async () => {
  const { TaskList } = await import("./task-center/TaskList.js");
  const projects = [
    { id: "zero", name: "ZeroProj", root: "/workspace/ZeroProj", scheduling: { suppressed: true } },
    {
      id: "finished",
      name: "FinishedProj",
      root: "/workspace/FinishedProj",
      scheduling: { suppressed: true },
    },
    {
      id: "paused-task",
      name: "PausedTaskProj",
      root: "/workspace/PausedTaskProj",
      scheduling: { suppressed: true },
    },
    {
      id: "active",
      name: "ActiveProj",
      root: "/workspace/ActiveProj",
      scheduling: { suppressed: true },
    },
  ];
  const listed = [
    {
      id: "t-finished",
      mode: "scheduled",
      projectId: "finished",
      title: "One-off done",
      objective: "One-off done",
      paused: false,
      cancelled: false,
      nextRunAt: null,
      latestRun: { status: "completed" },
    },
    {
      id: "t-paused",
      mode: "scheduled",
      projectId: "paused-task",
      title: "Over budget",
      objective: "Over budget",
      paused: true,
      cancelled: false,
      nextRunAt: 2_000_000_000,
    },
    {
      id: "t-active",
      mode: "scheduled",
      projectId: "active",
      title: "Daily check",
      objective: "Daily check",
      paused: false,
      cancelled: false,
      nextRunAt: 2_000_000_000,
    },
  ];
  const html = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={projects}
      catalog={{}}
      projection={{
        listed,
        listedTask: undefined,
        catalogSupported: true,
        failedProjects: [],
        loading: false,
        initialLoading: false,
        fresh: true,
        moreAvailable: false,
      }}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  const noticeSection = html.match(
    /<section[^>]*data-testid="task-paused-notices"[^>]*>[\s\S]*?<\/section>/,
  )?.[0];
  expect(noticeSection).toBeTruthy();
  expect(noticeSection?.match(/task-paused-project-notice/g)).toHaveLength(1);
  expect(noticeSection).toContain("ActiveProj");
  expect(noticeSection).not.toContain("ZeroProj");
  expect(noticeSection).not.toContain("FinishedProj");
  expect(noticeSection).not.toContain("PausedTaskProj");
});

it("does not raise top paused-project warnings for Host-shaped missed or terminal one-offs without nextRunAt", async () => {
  const { TaskList } = await import("./task-center/TaskList.js");
  const { scheduleRow } = await import("./task-center/scheduleClient.js");
  const projects = [
    {
      id: "missed-once",
      name: "MissedOnceProj",
      root: "/workspace/MissedOnceProj",
      scheduling: { suppressed: true },
    },
    {
      id: "overlap-once",
      name: "OverlapOnceProj",
      root: "/workspace/OverlapOnceProj",
      scheduling: { suppressed: true },
    },
    {
      id: "hist-once",
      name: "HistOnceProj",
      root: "/workspace/HistOnceProj",
      scheduling: { suppressed: true },
    },
    {
      id: "missed-recurring",
      name: "MissedRecurringProj",
      root: "/workspace/MissedRecurringProj",
      scheduling: { suppressed: true },
    },
  ];
  const listed = [
    scheduleRow(
      {
        taskId: "t-missed-once",
        projectId: "missed-once",
        title: "Missed once",
        objective: "Missed once",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r1", status: "missed", scheduledAt: 1_700_000_000 }],
      },
      projects,
    ),
    scheduleRow(
      {
        taskId: "t-overlap-once",
        projectId: "overlap-once",
        title: "Skipped overlap once",
        objective: "Skipped overlap once",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r2", status: "skipped_overlap", scheduledAt: 1_700_000_000 }],
      },
      projects,
    ),
    scheduleRow(
      {
        taskId: "t-hist-once",
        projectId: "hist-once",
        title: "Historical unknown once",
        objective: "Historical unknown once",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r3", status: "unknown_historical", scheduledAt: 1_700_000_000 }],
      },
      projects,
    ),
    scheduleRow(
      {
        taskId: "t-missed-recurring",
        projectId: "missed-recurring",
        title: "Missed recurring",
        objective: "Missed recurring",
        paused: false,
        nextRunAt: 2_000_000_000,
        runs: [{ runId: "r4", status: "missed", scheduledAt: 1_700_000_000 }],
      },
      projects,
    ),
  ];
  const html = renderToStaticMarkup(
    <TaskList
      hidden={false}
      connected
      projects={projects}
      catalog={{}}
      projection={{
        listed,
        listedTask: undefined,
        catalogSupported: true,
        failedProjects: [],
        loading: false,
        initialLoading: false,
        fresh: true,
        moreAvailable: false,
      }}
      selected=""
      onSelect={vi.fn()}
      refresh={vi.fn()}
      resumeScheduling={vi.fn()}
      beginCreate={vi.fn()}
      newTaskButton={{ current: null }}
    />,
  );
  const noticeSection = html.match(
    /<section[^>]*data-testid="task-paused-notices"[^>]*>[\s\S]*?<\/section>/,
  )?.[0];
  expect(noticeSection).toBeTruthy();
  expect(noticeSection?.match(/task-paused-project-notice/g)).toHaveLength(1);
  expect(noticeSection).toContain("MissedRecurringProj");
  expect(noticeSection).not.toContain("MissedOnceProj");
  expect(noticeSection).not.toContain("OverlapOnceProj");
  expect(noticeSection).not.toContain("HistOnceProj");
});

it("localizes run history statuses without leaking snake_case enum strings", async () => {
  const { RunHistory } = await import("./task-center/RunHistory.js");
  const html = renderToStaticMarkup(
    <RunHistory
      task={{
        id: "daily",
        projectId: "p",
        runs: [
          { runId: "r1", scheduledAt: 1797814800, status: "cancelled" },
          { runId: "r2", scheduledAt: 1797814900, status: "completed", threadId: "t2" },
          { runId: "r3", scheduledAt: 1797815000, status: "failed" },
          { runId: "r4", scheduledAt: 1797815100, status: "unknown_historical" },
        ],
      }}
      connected
      onOpenThread={vi.fn()}
    />,
  );
  expect(html).toContain("Status unknown (historical)");
  expect(html).toContain("Failed");
  expect(html).toContain("Completed");
  expect(html).toContain("Canceled");
  expect(html).not.toContain("unknown_historical");
  expect(html).toContain("View conversation");
});
