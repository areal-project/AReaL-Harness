import { createIntl } from "react-intl";
import { describe, expect, it } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import type { Translate } from "../i18n/IntlProvider.js";
import { scheduleRow } from "./scheduleClient.js";
import {
  budgetUsageState,
  displayTaskTitle,
  filterActionableScheduleWarnings,
  finished,
  formatCompactTokens,
  formatExactTokens,
  formatRunDuration,
  formatRunStatus,
  formatRunTimestamp,
  isActiveScheduledTask,
  projectHasActiveSchedules,
  taskFolderName,
} from "./taskPresentation.js";
import { mergeRuns } from "./useRunHistory.js";

const makeT = (locale: "zh-CN" | "en"): Translate => {
  const intl = createIntl({ locale, messages: catalogs[locale] });
  return (id, values) => intl.formatMessage({ id }, values);
};

it("keeps newer run details at the original position when pages overlap", () => {
  const earlier = [
    { id: "a", status: "running" },
    { id: "b", status: "completed" },
  ];
  const arrived = [
    { id: "a", status: "completed" },
    { id: "c", status: "running" },
  ];
  expect(mergeRuns(earlier, arrived)).toEqual([arrived[0], earlier[1], arrived[1]]);
  expect(earlier[0].status).toBe("running");
});

it("marks a missed one-off schedule finished only after work has settled", () => {
  const missed = {
    lastTriggerDecision: { outcome: { kind: "missedWindow" } },
    runs: [{ status: "paused" }],
  };
  expect(finished(missed)).toBe(false);
  expect(finished({ ...missed, hasUnsettledWork: false })).toBe(true);
  expect(finished({ ...missed, hasUnsettledWork: false, nextRunAt: 120 })).toBe(false);
});

it("builds a folder name from local date, safe first line and request identity", () => {
  const now = new Date(2026, 0, 3);
  expect(taskFolderName(" //审阅: 代码...\n忽略", "1234-abcd-5678", now)).toBe(
    "2026-01-03-审阅-代码-1234abcd",
  );
  expect(taskFolderName("...", "1234-abcd-5678", now)).toBe("2026-01-03-1234abcd");
});

describe("Scheduled tasks presentation formatting", () => {
  const allStatuses = [
    "unknown_historical",
    "unknown_live",
    "failed",
    "completed",
    "running",
    "queued",
    "pending",
    "dispatching",
    "held",
    "waitingForInput",
    "waiting_for_input",
    "waitingForAgents",
    "waiting_for_agents",
    "blocked",
    "paused",
    "cancelled",
    "canceled",
    "cancelling",
    "skipped",
    "skipped_overlap",
    "missed",
    "superseded",
    "some_future_raw_enum",
  ] as const;

  it.each(["zh-CN", "en"] as const)(
    "localizes every run status in %s without leaking raw enum strings",
    (locale) => {
      const t = makeT(locale);
      for (const raw of allStatuses) {
        const result = formatRunStatus(raw, t);
        expect(result.label.trim().length).toBeGreaterThan(0);
        expect(result.label).not.toContain("_");
        expect(result.label).not.toBe(raw);
      }
      if (locale === "zh-CN") {
        expect(formatRunStatus("unknown_historical", t)).toEqual({
          label: "状态未知（历史）",
          tone: "warning",
        });
        expect(formatRunStatus("failed", t)).toEqual({ label: "失败", tone: "danger" });
        expect(formatRunStatus("completed", t)).toEqual({ label: "已完成", tone: "success" });
        expect(formatRunStatus("running", t)).toEqual({ label: "运行中", tone: "running" });
        expect(formatRunStatus("cancelled", t)).toEqual({ label: "已取消", tone: "neutral" });
      } else {
        expect(formatRunStatus("unknown_historical", t)).toEqual({
          label: "Status unknown (historical)",
          tone: "warning",
        });
        expect(formatRunStatus("failed", t)).toEqual({ label: "Failed", tone: "danger" });
        expect(formatRunStatus("completed", t)).toEqual({ label: "Completed", tone: "success" });
        expect(formatRunStatus("running", t)).toEqual({ label: "Running", tone: "running" });
        expect(formatRunStatus("cancelled", t)).toEqual({ label: "Canceled", tone: "neutral" });
      }
    },
  );

  it("formats run timestamps cleanly by locale without raw US AM/PM in zh-CN", () => {
    const ts = Math.floor(Date.UTC(2026, 11, 21, 1, 0, 0) / 1000);
    expect(formatRunTimestamp(ts, "zh-CN", "Asia/Shanghai")).toBe("2026-12-21 09:00");
    const en = formatRunTimestamp(ts, "en", "Asia/Shanghai");
    expect(en).toContain("2026");
    expect(en).toContain("09:00");
    expect(en).not.toMatch(/AM|PM/);
    expect(formatRunTimestamp(null, "zh-CN")).toBe("—");
  });

  it("formats compact and exact token budgets and flags over-budget cleanly", () => {
    expect(formatCompactTokens(90442762)).toBe("90.4M");
    expect(formatCompactTokens(200000)).toBe("200K");
    expect(formatCompactTokens(12500)).toBe("12.5K");
    expect(formatCompactTokens(842)).toBe("842");
    expect(formatExactTokens(90442762, "en-US")).toBe("90,442,762");
    expect(budgetUsageState(90442762, 200000)).toMatchObject({
      percent: 100,
      overBudget: true,
      exhausted: true,
      tone: "danger",
    });
    expect(budgetUsageState(180000, 200000)).toMatchObject({
      percent: 90,
      overBudget: false,
      tone: "warning",
    });
    expect(budgetUsageState(50000, 200000)).toMatchObject({
      percent: 25,
      overBudget: false,
      tone: "normal",
    });
  });

  it("derives concise readable task titles from legacy long prompts and formats run durations", () => {
    expect(displayTaskTitle({ title: "每日代码审查" })).toBe("每日代码审查");
    expect(
      displayTaskTitle({
        title:
          "每天 review 当前项目工作区代码。范围为执行时当前分支过去 24 小时的提交，以及全部 staged、unstaged 和相关 untracked 源码改动。",
      }),
    ).toBe("每天 review 当前项目工作区代码");
    const clamped = displayTaskTitle({
      objective:
        "这是一个没有标点断句的超长任务指令文本用来验证列表和检查器顶栏绝对不会倾倒十行全文出来破坏版面秩序以及超过五十六个字符时会优雅截断",
    });
    expect(clamped.endsWith("…")).toBe(true);
    expect(clamped.length).toBeLessThanOrEqual(56);

    expect(formatRunDuration(1000, 1042)).toBe("42s");
    expect(formatRunDuration(1000, 1134)).toBe("2m 14s");
    expect(formatRunDuration(1000, 4900)).toBe("1h 5m");
    expect(formatRunDuration(1000, null)).toBe("");
    expect(formatRunDuration(1000, 900)).toBe("");
  });

  it("detects active scheduled tasks per project and filters zero-schedule suppression warnings", () => {
    const activeTask = {
      mode: "scheduled",
      projectId: "proj-active",
      paused: false,
      cancelled: false,
      nextRunAt: 2_000_000_000,
    };
    const hostMappedActiveTask = {
      mode: "scheduled",
      projectId: "host-alias-id",
      paused: false,
      cancelled: false,
      nextRunAt: 2_000_000_000,
    };
    const pausedTask = {
      mode: "scheduled",
      projectId: "proj-paused-only",
      paused: true,
      cancelled: false,
      nextRunAt: 2_000_000_000,
    };
    const finishedTask = {
      mode: "scheduled",
      projectId: "proj-finished-only",
      paused: false,
      cancelled: false,
      nextRunAt: null,
      latestRun: { status: "completed" },
    };
    const deletedTask = {
      mode: "scheduled",
      projectId: "proj-deleted-only",
      paused: false,
      cancelled: false,
      deletedAt: 1_900_000_000,
      nextRunAt: 2_000_000_000,
    };
    const allTasks = [activeTask, hostMappedActiveTask, pausedTask, finishedTask, deletedTask];

    expect(isActiveScheduledTask(activeTask)).toBe(true);
    expect(isActiveScheduledTask(pausedTask)).toBe(false);
    expect(isActiveScheduledTask(finishedTask)).toBe(false);
    expect(isActiveScheduledTask(deletedTask)).toBe(false);

    expect(projectHasActiveSchedules({ id: "proj-zero" }, allTasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "proj-paused-only" }, allTasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "proj-finished-only" }, allTasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "proj-deleted-only" }, allTasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "proj-active" }, allTasks)).toBe(true);
    expect(
      projectHasActiveSchedules({ id: "local-alias", hostProjectId: "host-alias-id" }, allTasks),
    ).toBe(true);

    const projects = [
      { id: "proj-zero", scheduling: { suppressed: true } },
      { id: "proj-active", scheduling: { suppressed: true } },
      { id: "local-alias", hostProjectId: "host-alias-id", scheduling: { suppressed: false } },
    ];
    const filtered = filterActionableScheduleWarnings(
      [
        { projectId: "proj-zero", reason: "suppressed" },
        { projectId: "proj-active", reason: "scheduling_suppressed" },
        { projectId: "host-alias-id", reason: "scheduling_suppressed" },
        { projectId: "proj-zero", reason: "importBlocked" },
        { projectId: "proj-zero", reason: "workspace_missing" },
      ],
      projects,
      allTasks,
    );
    expect(filtered).toEqual([
      { projectId: "host-alias-id", reason: "scheduling_suppressed" },
      { projectId: "proj-zero", reason: "importBlocked" },
      { projectId: "proj-zero", reason: "workspace_missing" },
    ]);
  });

  it("treats Host-shaped missed/skipped_overlap/unknown_historical one-offs without nextRunAt as inactive while keeping recurring and active-run tasks active", () => {
    const projects = [
      { id: "p-missed", scheduling: { suppressed: true } },
      { id: "p-overlap", scheduling: { suppressed: true } },
      { id: "p-hist", scheduling: { suppressed: true } },
      { id: "p-recurring-missed", scheduling: { suppressed: true } },
      { id: "p-running-once", scheduling: { suppressed: true } },
    ];
    const missedOnceTask = scheduleRow(
      {
        taskId: "t-missed-once",
        projectId: "p-missed",
        title: "Missed one-off",
        objective: "Missed one-off",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r-m", status: "missed", scheduledAt: 1_700_000_000 }],
      },
      projects,
    );
    const overlapOnceTask = scheduleRow(
      {
        taskId: "t-overlap-once",
        projectId: "p-overlap",
        title: "Skipped overlap one-off",
        objective: "Skipped overlap one-off",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r-o", status: "skipped_overlap", scheduledAt: 1_700_000_000 }],
      },
      projects,
    );
    const historicalOnceTask = scheduleRow(
      {
        taskId: "t-hist-once",
        projectId: "p-hist",
        title: "Historical unknown one-off",
        objective: "Historical unknown one-off",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r-h", status: "unknown_historical", scheduledAt: 1_700_000_000 }],
      },
      projects,
    );
    const recurringMissedTask = scheduleRow(
      {
        taskId: "t-recurring-missed",
        projectId: "p-recurring-missed",
        title: "Recurring with missed latest run",
        objective: "Recurring with missed latest run",
        paused: false,
        nextRunAt: 2_000_000_000,
        runs: [{ runId: "r-rm", status: "missed", scheduledAt: 1_700_000_000 }],
      },
      projects,
    );
    const runningOnceTask = scheduleRow(
      {
        taskId: "t-running-once",
        projectId: "p-running-once",
        title: "One-off currently running",
        objective: "One-off currently running",
        paused: false,
        nextRunAt: null,
        runs: [{ runId: "r-run", status: "running", scheduledAt: 1_700_000_000 }],
      },
      projects,
    );
    const tasks = [
      missedOnceTask,
      overlapOnceTask,
      historicalOnceTask,
      recurringMissedTask,
      runningOnceTask,
    ];

    expect(isActiveScheduledTask(missedOnceTask)).toBe(false);
    expect(isActiveScheduledTask(overlapOnceTask)).toBe(false);
    expect(isActiveScheduledTask(historicalOnceTask)).toBe(false);
    expect(isActiveScheduledTask(recurringMissedTask)).toBe(true);
    expect(isActiveScheduledTask(runningOnceTask)).toBe(true);

    expect(projectHasActiveSchedules({ id: "p-missed" }, tasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "p-overlap" }, tasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "p-hist" }, tasks)).toBe(false);
    expect(projectHasActiveSchedules({ id: "p-recurring-missed" }, tasks)).toBe(true);
    expect(projectHasActiveSchedules({ id: "p-running-once" }, tasks)).toBe(true);
  });
});
