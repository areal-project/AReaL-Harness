import "../styles.css";
import "@areal/harness-ui/surfaces.css";
import "@areal/harness-ui/workbench.css";
import "../TaskCenter.layout.css";
import "@areal/harness-ui/task-center.css";
import { TooltipProvider } from "@areal/ui-web";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApplicationIntlProvider } from "../i18n/IntlProvider.js";
import { ScheduleContext, type ScheduleApi } from "./scheduleClient.js";
import { TaskCenterWorkspace } from "./TaskCenterWorkspace.js";

function render(node: ReactNode, locale: "zh-CN" | "en" = "zh-CN") {
  localStorage.setItem("areal-application-preferences", JSON.stringify({ locale, theme: "dark" }));
  document.documentElement.lang = locale;
  const host = document.createElement("div");
  host.style.height = "100vh";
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
      title: "每天 review 当前项目工作区代码",
      objective:
        "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码。范围为执行时当前分支过去 24 小时的提交，以及全部 staged、unstaged 和相关 untracked 源码改动。先读取适用的 AGENTS.override.md / AGENTS.md，检查当前分支和 git status；基于实际 diff 阅读实现与调用方，关注正确性、回归、边界条件、安全、状态与异步生命周期，以及缺失的关键测试。只进行审查并报告，不修改源码、不暂存、不提交、不切分支、不 push。",
      paused: true,
      cancelled: false,
      nextRunAt: Math.floor(Date.UTC(2026, 11, 27, 1, 0, 0) / 1000),
      tokensUsed: 90442762,
      tokenBudget: 200000,
      remainingBudget: 0,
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
          status: "unknown_historical",
        },
        {
          runId: "run-4",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 6, 1, 0, 0) / 1000),
          status: "failed",
        },
        {
          runId: "run-3",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 5, 1, 0, 0) / 1000),
          status: "failed",
        },
        {
          runId: "run-2",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 4, 1, 0, 0) / 1000),
          status: "completed",
          threadId: "thread-2",
        },
        {
          runId: "run-1",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 3, 2, 22, 32) / 1000),
          status: "cancelled",
          threadId: "thread-1",
        },
      ],
    },
    {
      taskId: "task-finished",
      scopeKind: "global_internal",
      projectId: null,
      revision: 2,
      title: "向用户问好（一句简短的问候语）",
      objective:
        "向用户问好（一句简短的问候语，使用中文），例如：「早上好！现在是 10:20，祝你今天顺利。」仅输出问候，不要执行其他操作。",
      paused: false,
      cancelled: false,
      nextRunAt: null,
      tokensUsed: 1420,
      tokenBudget: 50000,
      remainingBudget: 48580,
      schedule: {
        version: 1,
        rule: { kind: "once", at: Math.floor(Date.UTC(2026, 10, 1, 2, 20, 0) / 1000) },
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        overlap: "skip",
      },
      runs: [
        {
          runId: "run-once-1",
          scheduledAt: Math.floor(Date.UTC(2026, 10, 1, 2, 20, 0) / 1000),
          status: "completed",
          threadId: "thread-once-1",
        },
      ],
    },
  ];
}

function createScheduleApi(tasks = makeSampleTasks()) {
  const state = structuredClone(tasks);
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "subscribe") {
      return {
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
    if (method === "runNow") return { status: "completed", taskId: params.taskId };
    return { status: "completed" };
  });
  return { api: { call, listen: () => vi.fn() } as ScheduleApi, call };
}

test("collapses project warnings, wires quick row controls, and renders localized detail view in light & dark themes without overflow", async () => {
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
      expect(host.querySelector('[data-testid="task-warnings-notice"]')).toBeTruthy(),
    );

    // 1. Collapsed warning notice: single summary row, expanded reveals all 4 projects neatly.
    const notice = host.querySelector<HTMLElement>('[data-testid="task-warnings-notice"]')!;
    expect(notice.textContent).toContain("4 个项目配置需检查");
    expect(notice.querySelector(".task-warnings-list")).toBeNull();
    notice.querySelector("button")!.click();
    await vi.waitFor(() => expect(notice.querySelectorAll(".task-warnings-item")).toHaveLength(4));
    notice.querySelector("button")!.click();
    await vi.waitFor(() => expect(notice.querySelector(".task-warnings-list")).toBeNull());

    // 2. Quick row controls trigger Host RPCs without opening detail view.
    const toggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-quick-toggle-task-active"]',
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    toggle.click();
    await vi.waitFor(() =>
      expect(
        host
          .querySelector<HTMLButtonElement>('[data-testid="task-quick-toggle-task-active"]')
          ?.getAttribute("aria-checked"),
      ).toBe("false"),
    );
    expect(call).toHaveBeenCalledWith(
      "pause",
      expect.objectContaining({ taskId: "task-active", expectedRevision: 3 }),
    );
    expect(host.querySelector(".task-conversation")).toBeNull();

    await vi.waitFor(() =>
      expect(
        host.querySelector<HTMLButtonElement>('[data-testid="task-quick-run-task-active"]')
          ?.disabled,
      ).toBe(false),
    );
    host.querySelector<HTMLButtonElement>('[data-testid="task-quick-run-task-active"]')!.click();
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "runNow",
        expect.objectContaining({ taskId: "task-active" }),
      ),
    );
    expect(host.querySelector(".task-conversation")).toBeNull();

    // 3. Light & Dark theme list layout has zero horizontal overflow.
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      const list = host.querySelector<HTMLElement>('[data-testid="task-center-list"]')!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth + 1);
    }

    // 4. Clicking row opens Detail view with formatted budget and localized run history.
    host.querySelector<HTMLButtonElement>('button[data-task-id="task-review"]')!.click();
    await vi.waitFor(() => expect(host.querySelector(".task-conversation")).toBeTruthy());
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="task-usage-card"]')?.textContent).toContain(
        "90.4M / 200K",
      ),
    );

    const detail = host.querySelector<HTMLElement>(".task-conversation")!;
    expect(detail.textContent).toContain("状态未知（历史）");
    expect(detail.textContent).toContain("失败");
    expect(detail.textContent).toContain("已完成");
    expect(detail.textContent).toContain("已取消");
    expect(detail.textContent).toContain("2026-12-21 09:00");
    expect(detail.textContent).not.toContain("unknown_historical");
    expect(detail.textContent).not.toContain("90442762");
    expect(detail.textContent).not.toContain("AM");

    // 5. Light & Dark theme detail layout has zero horizontal overflow.
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      const scroll = detail.querySelector<HTMLElement>(".task-detail-scroll")!;
      expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth + 1);
    }

    // 6. Opening thread from run history calls onOpenThread with project + threadId.
    const viewButtons = Array.from(detail.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => btn.textContent?.includes("查看会话"),
    );
    expect(viewButtons.length).toBeGreaterThanOrEqual(1);
    viewButtons[0].click();
    expect(onOpenThread).toHaveBeenCalledWith("proj-areal", "thread-2");
  } finally {
    dispose();
  }
});
