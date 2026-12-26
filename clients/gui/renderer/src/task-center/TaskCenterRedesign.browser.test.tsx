import "../styles.css";
import "@areal/harness-ui/surfaces.css";
import "@areal/harness-ui/workbench.css";
import "../TaskCenter.layout.css";
import "@areal/harness-ui/task-center.css";
import { TooltipProvider } from "@areal/ui-web";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { ScheduleContext, type ScheduleApi } from "./scheduleClient.js";
import { TaskCenterWorkspace } from "./TaskCenterWorkspace.js";

function render(node: ReactNode, locale: "zh-CN" | "en" = "zh-CN") {
  localStorage.setItem("areal-application-preferences", JSON.stringify({ locale, theme: "dark" }));
  document.documentElement.lang = locale;
  const host = document.createElement("div");
  host.style.height = "100vh";
  host.style.width = "100vw";
  host.style.display = "flex";
  document.body.style.margin = "0";
  document.body.append(host);
  const root = createRoot(host);
  root.render(
    <ApplicationIntlProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ApplicationIntlProvider>,
  );
  return {
    host,
    dispose: () => {
      root.unmount();
      host.remove();
    },
  };
}

afterEach(() => {
  localStorage.removeItem("areal-application-preferences");
  document.documentElement.classList.remove("dark");
});

const sampleProjects = [
  { id: "proj-areal", name: "AReaL-Harness", root: "/workspace/AReaL-Harness" },
  { id: "ws-1", name: "ws · cindy-0132", root: "/workspace/ws-1" },
  { id: "ws-2", name: "ws · review-lab", root: "/workspace/ws-2" },
  { id: "ws-3", name: "ws · staging", root: "/workspace/ws-3" },
  { id: "ws-4", name: "ws · sandbox", root: "/workspace/ws-4" },
];

const sampleWarnings = [
  { projectId: "ws-1", reason: "workspace_missing" },
  { projectId: "ws-2", reason: "attention" },
  { projectId: "ws-3", reason: "attention" },
  { projectId: "ws-4", reason: "attention" },
];

const LONG_REVIEW_PROMPT =
  "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码。范围为执行时当前分支过去 24 小时的提交，以及全部 staged、unstaged 和相关 untracked 源码改动。先读取适用的 AGENTS.override.md / AGENTS.md，检查当前分支和 git status；基于实际 diff 阅读实现与调用方，关注正确性、回归、边界条件、安全、状态与异步生命周期，以及缺失的关键测试。只进行审查并报告，不修改源码、不暂存、不提交、不切分支、不 push。";

function makeSampleTasks() {
  return [
    {
      taskId: "task-active",
      scopeKind: "project",
      projectId: "proj-areal",
      revision: 3,
      title: "每日依赖与安全公告巡检",
      objective:
        "检查仓库依赖更新与上游安全公告，输出需要跟进的风险清单与最小升级方案，避免修改本地工作树。",
      paused: false,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 27, 1, 0, 0) / 1000),
      tokensUsed: 42500,
      tokenBudget: 200000,
      remainingBudget: 157500,
      maxTurns: 12,
      schedule: {
        version: 1,
        rule: {
          kind: "calendar",
          timeZone: "Asia/Shanghai",
          frequency: "daily",
          interval: 1,
          localTime: "09:00",
        },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [
        {
          runId: "run-active-1",
          scheduledAt: Math.floor(Date.UTC(2026, 11, 25, 1, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 11, 25, 1, 1, 48) / 1000),
          status: "completed",
          threadId: "thread-active-1",
        },
      ],
    },
    {
      taskId: "task-review",
      scopeKind: "project",
      projectId: "proj-areal",
      revision: 8,
      title: LONG_REVIEW_PROMPT,
      objective: LONG_REVIEW_PROMPT,
      paused: true,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 27, 1, 0, 0) / 1000),
      tokensUsed: 90442762,
      tokenBudget: 200000,
      remainingBudget: 0,
      maxTurns: 20,
      healthState: "unknown_quarantined",
      schedule: {
        version: 1,
        rule: {
          kind: "calendar",
          timeZone: "Asia/Shanghai",
          frequency: "daily",
          interval: 1,
          localTime: "09:00",
        },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [
        {
          runId: "run-5",
          scheduledAt: Math.floor(Date.UTC(2026, 11, 21, 1, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 11, 21, 1, 2, 14) / 1000),
          status: "unknown_historical",
        },
        {
          runId: "run-4",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 6, 1, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 10, 6, 1, 0, 32) / 1000),
          status: "failed",
        },
        {
          runId: "run-3",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 5, 1, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 10, 5, 1, 1, 5) / 1000),
          status: "failed",
        },
        {
          runId: "run-2",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 4, 1, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 10, 4, 1, 3, 5) / 1000),
          status: "completed",
          threadId: "thread-2",
        },
        {
          runId: "run-1",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 3, 2, 22, 32) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 10, 3, 2, 23, 14) / 1000),
          status: "cancelled",
          threadId: "thread-1",
        },
      ],
    },
    {
      taskId: "task-zero-runs",
      scopeKind: "project",
      projectId: "proj-areal",
      revision: 1,
      title: "每周发布说明草稿汇总",
      objective: "每周五下午汇总本周合并进 main 的用户可见改动与已修复缺陷。",
      paused: false,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 28, 9, 0, 0) / 1000),
      tokensUsed: 0,
      tokenBudget: 200000,
      remainingBudget: 200000,
      schedule: {
        version: 1,
        rule: {
          kind: "calendar",
          timeZone: "Asia/Shanghai",
          frequency: "weekly",
          interval: 1,
          weekdays: [5],
          localTime: "17:00",
        },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [],
    },
  ];
}

function createScheduleApi(
  tasks = makeSampleTasks(),
  schedulesRecovery?: { backupPath: string; recoveredAt: number },
) {
  const state = structuredClone(tasks);
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "subscribe") {
      return {
        schedulesRecovery,
        subscriptionId: "sub-1",
        viewEpoch: 1,
        streamSeq: 1,
        tasks: structuredClone(state),
        warnings: sampleWarnings,
      };
    }
    if (method === "unsubscribe") return { closed: true };
    if (method === "list") return { tasks: structuredClone(state), warnings: sampleWarnings };
    if (method === "read") {
      const found = state.find((item) => item.taskId === params.taskId);
      return { task: structuredClone(found) };
    }
    if (method === "pause" || method === "resume") {
      const found = state.find((item) => item.taskId === params.taskId);
      if (found) {
        found.paused = method === "pause";
        found.revision += 1;
      }
      return { status: "completed", taskId: params.taskId };
    }
    if (method === "edit") {
      const found = state.find((item) => item.taskId === params.taskId);
      if (found) {
        if (typeof params.title === "string") found.title = params.title;
        if (typeof params.objective === "string") found.objective = params.objective;
        found.revision += 1;
      }
      return { status: "completed", taskId: params.taskId };
    }
    if (method === "runNow") return { status: "completed", taskId: params.taskId };
    if (method === "delete") {
      const index = state.findIndex((item) => item.taskId === params.taskId);
      if (index >= 0) state.splice(index, 1);
      return { status: "completed", taskId: params.taskId };
    }
    return { status: "completed" };
  });
  return { api: { call, listen: () => vi.fn() } as ScheduleApi, call };
}

function assertNoButtonOverlap(container: Element) {
  const buttons = Array.from(container.querySelectorAll<HTMLElement>("button")).filter((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return (
      style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0
    );
  });
  for (let i = 0; i < buttons.length; i++) {
    const a = buttons[i].getBoundingClientRect();
    for (let j = i + 1; j < buttons.length; j++) {
      if (buttons[i].contains(buttons[j]) || buttons[j].contains(buttons[i])) continue;
      const b = buttons[j].getBoundingClientRect();
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      expect(overlapX > 2 && overlapY > 2).toBe(false);
    }
  }
}

test("renders Codex Master-Detail split, calm inspector, ··· menu, over-budget notice -> Edit Advanced, 40ic typography, and zero overflow across viewports & themes", async () => {
  await page.viewport(1440, 900);
  const consoleErrors: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(" "));
    origConsoleError(...args);
  };
  const pageErrors: string[] = [];
  const onError = (e: ErrorEvent) => pageErrors.push(e.message);
  window.addEventListener("error", onError);

  const { api, call } = createScheduleApi();
  const onOpenThread = vi.fn();
  const { host, dispose } = render(
    <ScheduleContext.Provider value={api}>
      <TaskCenterWorkspace
        schedules={api}
        projects={sampleProjects}
        connected
        action={vi.fn()}
        navigation={null}
        onOpenThread={onOpenThread}
        onOpenModelSettings={vi.fn()}
        renderConversation={() => null}
        renderResources={() => null}
      />
    </ScheduleContext.Provider>,
    "zh-CN",
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-list-table"]')).toBeTruthy(),
    );

    // 1. Full-width 3-column borderless table + collapsed warnings notice.
    const tableHead = host.querySelector<HTMLElement>(".task-table-head")!;
    expect(tableHead.textContent).toContain("任务");
    expect(tableHead.textContent).toContain("下次运行");
    expect(tableHead.textContent).toContain("计划");
    expect(host.querySelector(".task-inspector")).toBeNull();

    const notice = host.querySelector<HTMLElement>('[data-testid="task-warnings-notice"]')!;
    expect(notice.textContent).toContain("4 个项目配置需检查");
    notice.querySelector("button")!.click();
    await vi.waitFor(() => expect(notice.querySelectorAll(".task-warnings-item")).toHaveLength(4));
    notice.querySelector("button")!.click();
    await vi.waitFor(() => expect(notice.querySelector(".task-warnings-list")).toBeNull());

    // Long raw prompt is gracefully shortened to single-line readable title in list.
    const reviewRowTitle = host.querySelector<HTMLElement>(
      'button[data-task-id="task-review"] .task-table-title',
    )!;
    expect(reviewRowTitle.textContent).toBe(
      "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码",
    );

    // Light & Dark full-width list geometry: zero horizontal overflow & zero button overlap.
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      const list = host.querySelector<HTMLElement>('[data-testid="task-center-list"]')!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth + 1);
      assertNoButtonOverlap(list);
    }

    // 2. Clicking a task enters Master-Detail split (left 380px compact list + right inspector).
    host.querySelector<HTMLButtonElement>('button[data-task-id="task-review"]')!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-list-compact"]')).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-budget-notice"]')).toBeTruthy(),
    );

    const listPane = host.querySelector<HTMLElement>('[data-testid="task-center-list"]')!;
    expect(Math.round(listPane.getBoundingClientRect().width)).toBe(380);
    expect(host.textContent).not.toContain("返回任务列表");
    assertNoButtonOverlap(host);

    // 3. Calm over-budget notice bar (single restrained notice, no heavy progress card).
    const budgetNotice = host.querySelector<HTMLElement>('[data-testid="task-budget-notice"]')!;
    expect(budgetNotice.textContent).toContain("90.4M / 200K");
    expect(getComputedStyle(budgetNotice).fontVariantNumeric).toContain("tabular-nums");
    expect(host.querySelector('[data-testid="task-usage-card"]')).toBeNull();

    // 4. Localized run history with tabular-nums + clickable row / open chat.
    const detail = host.querySelector<HTMLElement>(".task-inspector")!;
    expect(detail.textContent).toContain("状态未知（历史）");
    expect(detail.textContent).toContain("失败");
    expect(detail.textContent).toContain("已完成");
    expect(detail.textContent).toContain("已取消");
    expect(detail.textContent).toContain("2026-12-21 09:00");
    expect(detail.textContent).toContain("2m 14s");
    expect(detail.textContent).not.toContain("unknown_historical");
    expect(detail.textContent).not.toContain("90442762");

    const runTimeEl = detail.querySelector<HTMLElement>(".task-run-time")!;
    expect(getComputedStyle(runTimeEl).fontVariantNumeric).toContain("tabular-nums");

    host.querySelector<HTMLButtonElement>('[data-testid="task-open-latest-thread"]')!.click();
    expect(onOpenThread).toHaveBeenCalledWith("proj-areal", "thread-2");

    // 5. On-demand instruction disclosure (collapsed by default, expands with 40ic measure).
    expect(host.querySelector('[data-testid="task-instruction-prose"]')).toBeNull();
    const togglePrompt = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-instruction-toggle"]',
    )!;
    expect(togglePrompt.getAttribute("aria-expanded")).toBe("false");
    togglePrompt.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-instruction-prose"]')).toBeTruthy(),
    );
    expect(togglePrompt.getAttribute("aria-expanded")).toBe("true");
    const prose = host.querySelector<HTMLElement>('[data-testid="task-instruction-prose"]')!;
    const proseWidth = prose.getBoundingClientRect().width;
    expect(proseWidth).toBeGreaterThan(400);
    expect(proseWidth).toBeLessThanOrEqual(620);
    expect(prose.querySelectorAll("code.task-inline-code").length).toBeGreaterThan(0);

    // 6. Over-budget notice "调整预算" opens Edit dialog with Advanced already expanded.
    host.querySelector<HTMLButtonElement>('[data-testid="task-budget-notice-action"]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="scheduled-edit-advanced-panel"]')).toBeTruthy(),
    );
    expect(
      document.querySelector('[data-testid="scheduled-edit-budget-row"]')?.textContent,
    ).toContain("90.4M / 200K");
    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="scheduled-edit-submit"]',
    )!;
    expect(submitBtn.disabled).toBe(true);
    const editDialog = document.querySelector<HTMLElement>('[data-scheduled-edit="task-review"]')!;
    expect(editDialog.scrollWidth).toBeLessThanOrEqual(editDialog.clientWidth + 1);
    assertNoButtonOverlap(editDialog);
    const cancelBtn = Array.from(editDialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "取消",
    )!;
    cancelBtn.click();
    await vi.waitFor(() => expect(document.querySelector("[data-scheduled-edit]")).toBeNull());

    // 7. Switching to healthy active task hides budget notice; ··· menu triggers pause/runNow.
    host.querySelector<HTMLButtonElement>('button[data-task-id="task-active"]')!.click();
    await vi.waitFor(() =>
      expect(detail.querySelector(".task-inspector-title")?.textContent).toBe(
        "每日依赖与安全公告巡检",
      ),
    );
    expect(host.querySelector('[data-testid="task-budget-notice"]')).toBeNull();

    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="task-inspector-more"]')!;
    moreBtn.click();
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeTruthy());
    const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const pauseItem = menuItems.find((item) => item.textContent?.includes("暂停任务"))!;
    pauseItem.click();
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "pause",
        expect.objectContaining({ taskId: "task-active", expectedRevision: 3 }),
      ),
    );

    // 8. Switching to 0-run task shows calm empty state.
    host.querySelector<HTMLButtonElement>('button[data-task-id="task-zero-runs"]')!.click();
    await vi.waitFor(() =>
      expect(detail.querySelector(".task-runs-empty")?.textContent).toContain("尚无运行记录"),
    );

    // 9. Narrow 1024x800 viewport compresses left pane to 296px with zero horizontal overflow.
    await page.viewport(1024, 800);
    document.documentElement.classList.add("dark");
    await vi.waitFor(() => expect(Math.round(listPane.getBoundingClientRect().width)).toBe(296));
    expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth + 1);
    const detailScroll = detail.querySelector<HTMLElement>(".task-detail-scroll")!;
    expect(detailScroll.scrollWidth).toBeLessThanOrEqual(detailScroll.clientWidth + 1);
    assertNoButtonOverlap(host);

    // 10. Clicking × closes split inspector back to full-width 3-column table.
    host.querySelector<HTMLButtonElement>('[data-testid="task-inspector-close"]')!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-list-table"]')).toBeTruthy(),
    );
    expect(host.querySelector(".task-inspector")).toBeNull();

    // 11. Clicking "+ 新建" opens calm Create modal with collapsible Advanced.
    host.querySelector<HTMLButtonElement>('[data-testid="task-list-new-button"]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-scheduled-edit="new"]')).toBeTruthy(),
    );
    expect(document.querySelector('[data-testid="scheduled-edit-advanced-panel"]')).toBeNull();
    document
      .querySelector<HTMLButtonElement>('[data-testid="scheduled-edit-advanced-toggle"]')!
      .click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="scheduled-edit-advanced-panel"]')).toBeTruthy(),
    );
    const createDialog = document.querySelector<HTMLElement>('[data-scheduled-edit="new"]')!;
    expect(createDialog.scrollWidth).toBeLessThanOrEqual(createDialog.clientWidth + 1);
    assertNoButtonOverlap(createDialog);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    window.removeEventListener("error", onError);
    console.error = origConsoleError;
    dispose();
  }
});

test("dismisses only the matching schedules recovery across remounts", async () => {
  const backupPath = "/backup/recovery";
  const mount = (recoveredAt: number) => {
    const { api } = createScheduleApi(makeSampleTasks(), { backupPath, recoveredAt });
    return render(
      <ScheduleContext.Provider value={api}>
        <TaskCenterWorkspace
          schedules={api}
          projects={sampleProjects}
          connected
          action={vi.fn()}
          navigation={null}
          onOpenThread={vi.fn()}
          onOpenModelSettings={vi.fn()}
          renderConversation={() => null}
          renderResources={() => null}
        />
      </ScheduleContext.Provider>,
    );
  };
  let view = mount(1);
  try {
    const banner = () =>
      view.host.querySelector<HTMLElement>('.task-warnings-notice[role="status"]');
    await vi.waitFor(() => expect(banner()?.textContent).toContain(backupPath));
    banner()!.querySelector("button")!.click();
    await vi.waitFor(() => expect(banner()).toBeNull());
    view.dispose();
    view = mount(1);
    await vi.waitFor(() =>
      expect(view.host.querySelector('[data-testid="task-list-table"]')).toBeTruthy(),
    );
    expect(banner()).toBeNull();
    view.dispose();
    view = mount(2);
    await vi.waitFor(() => expect(banner()?.textContent).toContain(backupPath));
  } finally {
    view.dispose();
    localStorage.removeItem("areal-dismissed-schedules-recovery");
  }
});

test("hides zero-schedule paused projects and renders styled paused-project notices with working Resume action across themes and split view", async () => {
  await page.viewport(1280, 760);
  const projects = [
    {
      id: "proj-zero-paused",
      name: "burrfish",
      root: "/workspace/burrfish",
      workspaceAvailable: false,
      scheduling: { suppressed: true },
    },
    {
      id: "proj-finished-paused",
      name: "root-ws",
      root: "/workspace/root-ws",
      scheduling: { suppressed: true },
    },
    {
      id: "proj-active-a",
      name: "workspace",
      root: "/tmp/ah-arena-user-acceptance/workspace",
      scheduling: { suppressed: true },
    },
    {
      id: "proj-active-b",
      name: "workspace",
      root: "/tmp/dogfood/workspace",
      scheduling: { suppressed: true },
    },
    { id: "ws-1", name: "ws", root: "/tmp/cindy-1/ws", workspaceAvailable: false },
    { id: "ws-2", name: "ws", root: "/tmp/cindy-2/ws", workspaceAvailable: false },
  ];
  const tasks = [
    {
      taskId: "task-finished",
      scopeKind: "project",
      projectId: "proj-finished-paused",
      revision: 1,
      title: "已完成的一次性任务",
      objective: "已完成的一次性任务",
      paused: false,
      cancelled: false,
      nextRunAt: null,
      schedule: {
        version: 1,
        rule: { kind: "once", at: Math.floor(Date.UTC(2026, 11, 20, 2, 0, 0) / 1000) },
        misfire: { kind: "coalesce" },
        overlap: "skip",
      },
      runs: [
        {
          runId: "r-fin",
          scheduledAt: Math.floor(Date.UTC(2026, 11, 20, 2, 0, 0) / 1000),
          completedAt: Math.floor(Date.UTC(2026, 11, 20, 2, 1, 0) / 1000),
          status: "completed",
        },
      ],
    },
    {
      taskId: "task-active-a",
      scopeKind: "project",
      projectId: "proj-active-a",
      revision: 2,
      title: "每日构建巡检",
      objective: "每日构建巡检",
      paused: false,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 27, 1, 0, 0) / 1000),
      schedule: {
        version: 1,
        rule: {
          kind: "calendar",
          timeZone: "Asia/Shanghai",
          frequency: "daily",
          interval: 1,
          localTime: "09:00",
        },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [],
    },
    {
      taskId: "task-active-b",
      scopeKind: "project",
      projectId: "proj-active-b",
      revision: 1,
      title: "每周回归验收",
      objective: "每周回归验收",
      paused: false,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 28, 9, 0, 0) / 1000),
      schedule: {
        version: 1,
        rule: {
          kind: "calendar",
          timeZone: "Asia/Shanghai",
          frequency: "weekly",
          interval: 1,
          weekdays: [5],
          localTime: "17:00",
        },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [],
    },
  ];
  const warnings = [
    { projectId: "ws-1", reason: "scheduleCutoverBlocked" },
    { projectId: "ws-2", reason: "scheduleCutoverBlocked" },
    { projectId: "proj-zero-paused", reason: "suppressed" },
  ];
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "subscribe") {
      return { subscriptionId: "s-paused", viewEpoch: 1, streamSeq: 1, tasks, warnings };
    }
    if (method === "list") return { tasks, warnings };
    if (method === "read") {
      return { task: tasks.find((item) => item.taskId === params.taskId) };
    }
    return { closed: true };
  });
  const api: ScheduleApi = { call, listen: () => vi.fn() };
  const action = vi.fn();

  const { host, dispose } = render(
    <ScheduleContext.Provider value={api}>
      <TaskCenterWorkspace
        schedules={api}
        projects={projects}
        connected
        action={action}
        navigation={null}
        onOpenThread={vi.fn()}
        onOpenModelSettings={vi.fn()}
        renderConversation={() => null}
        renderResources={() => null}
      />
    </ScheduleContext.Provider>,
    "zh-CN",
  );
  try {
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-list-table"]')).toBeTruthy(),
    );

    // Zero-schedule and finished-only paused projects are suppressed; only the 2 active paused projects render.
    const pausedGroup = host.querySelector<HTMLElement>('[data-testid="task-paused-notices"]')!;
    expect(pausedGroup).toBeTruthy();
    const pausedRows = pausedGroup.querySelectorAll<HTMLElement>(
      '[data-testid="task-paused-project-notice"]',
    );
    expect(pausedRows).toHaveLength(2);
    expect(pausedGroup.textContent).toContain("workspace · ah-arena-user-acceptance");
    expect(pausedGroup.textContent).toContain("workspace · dogfood");
    expect(pausedGroup.textContent).not.toContain("burrfish");
    expect(pausedGroup.textContent).not.toContain("root-ws");

    // Zero-schedule suppressed warning is filtered; remaining 2 warnings expand with disambiguated labels.
    const warningsNotice = host.querySelector<HTMLElement>('[data-testid="task-warnings-notice"]')!;
    expect(warningsNotice.textContent).toContain("2 个项目配置需检查");
    warningsNotice.querySelector("button")!.click();
    await vi.waitFor(() =>
      expect(warningsNotice.querySelectorAll(".task-warnings-item")).toHaveLength(2),
    );
    expect(warningsNotice.textContent).toContain("ws · cindy-1");
    expect(warningsNotice.textContent).toContain("ws · cindy-2");

    // Layout contract across dark & light themes: flex row, styled container, gap to table header, right-aligned outline button.
    for (const dark of [true, false]) {
      document.documentElement.classList.toggle("dark", dark);
      const groupStyle = getComputedStyle(pausedGroup);
      expect(parseFloat(groupStyle.borderTopWidth)).toBeGreaterThan(0);
      expect(parseFloat(groupStyle.borderRadius)).toBeGreaterThan(0);

      const firstRow = pausedRows[0];
      const rowStyle = getComputedStyle(firstRow);
      expect(rowStyle.display).toBe("flex");
      expect(rowStyle.justifyContent).toBe("space-between");

      const textRect = firstRow.querySelector(".task-catalog-paused-main")!.getBoundingClientRect();
      const btn = firstRow.querySelector<HTMLButtonElement>("button")!;
      expect(btn.getAttribute("data-variant")).toBe("outline");
      const btnRect = btn.getBoundingClientRect();
      expect(btnRect.left).toBeGreaterThan(textRect.right + 8);

      const tableHeadRect = host.querySelector(".task-table-head")!.getBoundingClientRect();
      expect(tableHeadRect.top - pausedGroup.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(
        12,
      );

      const list = host.querySelector<HTMLElement>('[data-testid="task-center-list"]')!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth + 1);
      assertNoButtonOverlap(list);
    }

    // Resume scheduling action invokes connect(resumeScheduling: true) for the matching project.
    pausedRows[0].querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() =>
      expect(action).toHaveBeenCalledWith("connect", {
        projectId: "proj-active-a",
        resumeScheduling: true,
      }),
    );

    // Narrow split-pane layout stays overflow-free and overlap-free.
    host.querySelector<HTMLButtonElement>('button[data-task-id="task-active-a"]')!.click();
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-list-compact"]')).toBeTruthy(),
    );
    await page.viewport(1024, 800);
    const listPane = host.querySelector<HTMLElement>('[data-testid="task-center-list"]')!;
    expect(listPane.scrollWidth).toBeLessThanOrEqual(listPane.clientWidth + 1);
    assertNoButtonOverlap(host);
  } finally {
    dispose();
  }
});
