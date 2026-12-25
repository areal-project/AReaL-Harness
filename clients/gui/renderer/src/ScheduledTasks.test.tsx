import { ScheduleContext } from "./task-center/scheduleClient.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { ScheduledTaskCards, ScheduledTaskRow } from "./ScheduledTasks.js";
import { ScheduledTaskConversation } from "./ScheduledTaskConversation.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import { turnResourceCache } from "./messages/turnResourceCache.js";

const editorImport = vi.hoisted(() => vi.fn());
vi.mock("./ScheduledTaskEditDialog.js", () => {
  editorImport();
  return { ScheduledTaskEditDialog: () => null };
});
vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));

test("reading a scheduled task does not import its editor or execute task actions", () => {
  const action = vi.fn();
  const markup = renderToStaticMarkup(
    createElement(ScheduledTaskRow, {
      task: {
        id: "task",
        objective: "Review CI",
        mode: "scheduled",
        runs: [],
        schedule: { kind: "once", at: 2000000000 },
        nextRunAt: 2000000000,
      },
      project: { id: "project", state: { connected: true }, pending: [] },
      action,
      variant: "card",
    }),
  );
  expect(markup).toContain('data-scheduled-task-menu="task"');
  expect(markup).toContain('data-scheduled-task-toggle="task"');
  expect(markup).toContain("Review CI");
  expect(editorImport).not.toHaveBeenCalled();
  expect(action).not.toHaveBeenCalled();
});

test("runtime transport guard rejects N*2 preview+observe dual reads and O(N^2) same-turn duplicate target fanouts while coalescing identical in-flight reads", async () => {
  const { call } = await import("./services.js");
  const reqSame = "00000000-0000-4000-a000-000000000001";
  const reqPreview = "00000000-0000-4000-a000-000000000002";
  const reqObserve = "00000000-0000-4000-a000-000000000003";
  const reqA = "00000000-0000-4000-a000-000000000004";
  const reqB = "00000000-0000-4000-a000-000000000005";
  let calls = 0;
  const okPage = {
    data: [],
    errors: [],
    hasMore: false,
    owners: [
      {
        projectId: "proj-1",
        status: "unobserved",
        source: "published",
        coverage: { kind: "empty" },
        readAt: 1,
      },
    ],
    projectId: "proj-1",
    requestId: reqSame,
    viewEpoch: 1,
  };
  const services = {
    snapshot: async () => ({ projects: [] }),
    onState: () => () => {},
    chooseProject: async () => null,
    theme: async () => ({ dark: false, id: "default" }),
    onTheme: () => () => {},
    preview: async () => null,
    command: vi.fn(async (_name: string, params: Record<string, unknown>) => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const projectId = (params.projectId as string) ?? "proj-1";
      return {
        ok: true as const,
        value: {
          ...okPage,
          owners: [{ ...okPage.owners[0], projectId }],
          projectId,
          requestId: (params.requestId as string) ?? reqSame,
          viewEpoch: (params.viewEpoch as number) ?? 1,
          ...(params.operation === "preview"
            ? { source: "published", executionState: "unobserved" }
            : {}),
        },
      };
    }),
  };

  // 1. 同一参数并发读取自动合并为单次底层请求
  const [r1, r2] = await Promise.all([
    call(services as any, "tasks", {
      operation: "observe",
      projectId: "proj-1",
      limit: 30,
      requestId: reqSame,
      viewEpoch: 1,
    }),
    call(services as any, "tasks", {
      operation: "observe",
      projectId: "proj-1",
      limit: 30,
      requestId: reqSame,
      viewEpoch: 1,
    }),
  ]);
  expect(r1).toEqual(r2);
  expect(calls).toBe(1);

  // 2. 同一目标并发发起 preview + observe (N×2) 被确定性拦截
  const previewPromise = call(services as any, "tasks", {
    operation: "preview",
    projectId: "proj-2",
    limit: 30,
    requestId: reqPreview,
    viewEpoch: 1,
  });
  await expect(
    call(services as any, "tasks", {
      operation: "observe",
      projectId: "proj-2",
      limit: 30,
      requestId: reqObserve,
      viewEpoch: 1,
    }),
  ).rejects.toMatchObject({ code: "FANOUT_N_TIMES_2_FORBIDDEN" });
  await previewPromise;

  // 3. 同一事件轮次内用不同 requestId 对同一目标重复扇出 (O(N^2)) 被确定性拦截
  const firstTurnCall = call(services as any, "tasks", {
    operation: "observe",
    projectId: "proj-3",
    limit: 30,
    requestId: reqA,
    viewEpoch: 1,
  });
  await expect(
    call(services as any, "tasks", {
      operation: "observe",
      projectId: "proj-3",
      limit: 30,
      requestId: reqB,
      viewEpoch: 1,
    }),
  ).rejects.toMatchObject({ code: "FANOUT_DUPLICATE_TARGET_FORBIDDEN" });
  await firstTurnCall;
});

test("ScheduledTaskConversation renders cached staleHistory preview read-only without flashing readingSource, and delays cold loading", () => {
  const rendered: Array<{ readOnly?: boolean; threadId?: string }> = [];
  const baseTask = {
    id: "task-1",
    objective: "Daily digest",
    mode: "scheduled",
    delivery: "thread",
    threadId: "sched-thread",
    runs: [],
    schedule: { kind: "once", at: 2000000000 },
    nextRunAt: 2000000000,
  };
  const renderConversation = (
    _project: Record<string, unknown>,
    thread: Record<string, unknown>,
    _override?: unknown,
    opts?: { readOnly?: boolean },
  ) => {
    rendered.push({ readOnly: opts?.readOnly, threadId: String(thread.id) });
    return createElement("div", { "data-testid": "conv-body" }, "cached-schedule-body");
  };

  // 1. 已有缓存预览线程（staleHistory=true）且 open 尚未返回：首帧即渲染正文且强制只读，不闪 readingSource。
  const previewMarkup = renderToStaticMarkup(
    createElement(ScheduledTaskConversation, {
      task: baseTask,
      project: {
        id: "project",
        core: { connectionGeneration: "gen-1" },
        state: {
          connected: true,
          threads: {
            "sched-thread": {
              id: "sched-thread",
              staleHistory: true,
              turns: [],
            },
          },
        },
        pending: [],
      },
      action: vi.fn(),
      disabled: false,
      history: null,
      onClose: vi.fn(),
      onOpenThread: vi.fn(),
      renderConversation,
      renderResources: () => null,
    }),
  );
  expect(previewMarkup).toContain("cached-schedule-body");
  expect(previewMarkup).not.toContain("operations.schedules.readingSource");
  expect(rendered).toEqual([{ readOnly: true, threadId: "sched-thread" }]);

  // 2. 冷启动无缓存预览时：DelayedVisible 默认首帧不立即闪出 readingSource。
  rendered.length = 0;
  const coldMarkup = renderToStaticMarkup(
    createElement(ScheduledTaskConversation, {
      task: baseTask,
      project: {
        id: "project",
        core: { connectionGeneration: "gen-1" },
        state: { connected: true, threads: {} },
        pending: [],
      },
      action: vi.fn(),
      disabled: false,
      history: null,
      onClose: vi.fn(),
      onOpenThread: vi.fn(),
      renderConversation,
      renderResources: () => null,
    }),
  );
  expect(coldMarkup).not.toContain("operations.schedules.readingSource");
  expect(rendered).toEqual([]);
});

test("ScheduledTaskCards hydrates cached scheduled task synchronously on remount with 0 redundant reads", () => {
  turnResourceCache.clear();
  const task = {
    id: "task-cached",
    objective: "Cached nightly check",
    mode: "scheduled",
    runs: [],
    revision: 2,
    schedule: { kind: "once", at: 2000000000 },
    nextRunAt: 2000000000,
  };
  const savedItem = {
    id: "item-sched-1",
    type: "dynamicToolCall",
    tool: "scheduled_task_create",
    status: "completed",
    success: true,
    contentItems: [
      {
        type: "inputText",
        text: JSON.stringify({
          task,
          receipt: { requestId: "req-1", method: "areal/task/create" },
        }),
      },
    ],
  };
  turnResourceCache.set(
    {
      connectionId: "conn-sched",
      projectId: "proj-1",
      sourceThreadId: "owner-sched",
      resourceKind: "scheduled-task",
      generation: "gen-1",
      turnId: "req-1",
      itemId: "task-cached",
      identitySig: "req-1",
    },
    task,
  );
  const action = vi.fn();
  const markup = renderToStaticMarkup(
    createElement(
      TurnTranscriptProvider,
      {
        value: {
          viewId: "main",
          ownerKey: "owner-sched",
          connectionId: "conn-sched",
          generation: "gen-1",
        },
      },
      createElement(ScheduledTaskCards, {
        items: [savedItem],
        project: {
          id: "proj-1",
          core: { connectionGeneration: "gen-1" },
          state: { connected: true, tasks: {} },
          pending: [],
        },
        action,
      }),
    ),
  );
  expect(markup).toContain("Cached nightly check");
  expect(markup).toContain('data-scheduled-task-toggle="task-cached"');
  expect(action).not.toHaveBeenCalled();
  turnResourceCache.clear();
});

test("a connected execution worktree can pause even when its parent is stopped", () => {
  const row = (executionConnected: boolean) =>
    renderToStaticMarkup(
      <ScheduleContext.Provider
        value={executionConnected ? { call: vi.fn(), listen: vi.fn() } : undefined}
      >
        <ScheduledTaskRow
          variant="compact"
          task={{
            id: "worktree",
            executionProjectId: "child",
            executionConnected,
            objective: "Review",
            nextRunAt: 2000000000,
          }}
          project={{ id: "parent", state: { connected: false } }}
          action={vi.fn()}
        />
      </ScheduleContext.Provider>,
    );
  expect(row(true)).toMatch(/<button(?![^>]*disabled)[^>]*data-scheduled-task-toggle="worktree"/);
  expect(row(false)).toMatch(/<button(?=[^>]*disabled)[^>]*data-scheduled-task-toggle="worktree"/);
});

test("threadless cold details retain the task menu and explain a missing execution workspace", () => {
  const action = vi.fn();
  const view = (executionWorkspaceAvailable: boolean) =>
    renderToStaticMarkup(
      <ScheduledTaskConversation
        task={{
          id: "daily",
          mode: "scheduled",
          objective: "Review",
          publishedDetail: true,
          runs: [],
          nextRunAt: 2000000000,
          executionWorkspaceAvailable,
        }}
        project={{ id: "parent", workspaceAvailable: true, state: { connected: false } }}
        action={action}
        disabled={!executionWorkspaceAvailable}
        history={null}
        onClose={vi.fn()}
        onOpenThread={vi.fn()}
        renderConversation={vi.fn()}
        renderResources={vi.fn()}
      />,
    );
  expect(view(true)).toContain('data-scheduled-task-menu="daily"');
  expect(view(false)).toContain("operations.schedules.workspaceMissing");
  expect(view(false)).not.toContain("operations.schedules.enabled");
  expect(action).not.toHaveBeenCalled();
});

test("cold task cards and sidebar share a Host push feed and release it on unmount", async () => {
  const { watchSchedules } = await import("./task-center/scheduleClient.js");
  let changed: ((event: Record<string, unknown>) => void) | undefined;
  const off = vi.fn();
  const api = {
    call: vi.fn(async () => ({ subscriptionId: "active" })),
    listen: (listener: (event: Record<string, unknown>) => void) => {
      changed = listener;
      return off;
    },
  };
  const card = vi.fn(),
    sidebar = vi.fn();
  const closeCard = watchSchedules(api, card);
  await Promise.resolve();
  const closeSidebar = watchSchedules(api, sidebar);
  expect(api.call).toHaveBeenCalledTimes(1);
  changed?.({ subscriptionId: "other" });
  expect(card).toHaveBeenCalledTimes(1);
  changed?.({ subscriptionId: "active" });
  expect(card).toHaveBeenCalledTimes(2);
  expect(sidebar).toHaveBeenCalledTimes(2);
  closeCard();
  expect(off).not.toHaveBeenCalled();
  closeSidebar();
  expect(off).toHaveBeenCalledTimes(1);
  expect(api.call).toHaveBeenCalledWith("unsubscribe", { subscriptionId: "active" });
});
