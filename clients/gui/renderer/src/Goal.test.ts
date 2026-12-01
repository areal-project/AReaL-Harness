import { describe, expect, it, vi } from "vite-plus/test";
import { goalReportItems } from "./data-shapes.js";
import {
  goalControlError,
  resolveAuthoritativeGoalControlRequest,
  resolveGoalControlRequest,
} from "./Goal.js";
import { catalogs } from "./i18n/messages.js";
import type { Action } from "./services.js";

describe("goal report shape normalization", () => {
  it("treats malformed report lists as empty", () => {
    expect(goalReportItems({ value: "not-an-array" })).toEqual([]);
    expect(goalReportItems(null)).toEqual([]);
  });

  it("keeps string report entries and drops malformed entries", () => {
    expect(goalReportItems(["已完成", 42, null, "待确认"])).toEqual(["已完成", "待确认"]);
  });
});

describe("goalControlError", () => {
  it("maps SUBMISSION_UNKNOWN and TARGET_CHANGED to user-facing copy instead of raw Host failure", () => {
    const unknown = Object.assign(new Error("Host 操作失败"), { code: "SUBMISSION_UNKNOWN" });
    expect(goalControlError(unknown)).toBe(catalogs["zh-CN"]["errors.SUBMISSION_UNKNOWN"]);

    const conflict = Object.assign(new Error("Host 操作失败"), { code: "TARGET_CHANGED" });
    expect(goalControlError(conflict)).toBe(catalogs["zh-CN"]["errors.TARGET_CHANGED"]);
  });

  it("preserves explicit Goal domain error guidance", () => {
    expect(goalControlError(new Error("TASK_TOKEN_BUDGET exceeded"))).toBe(
      "当前运行的 Token 预算不能超过周期任务的剩余额度。",
    );
    expect(goalControlError(new Error("increase exhausted goal budget before resuming"))).toBe(
      "目标预算已用尽，请先在「编辑目标」中调高预算后再恢复。",
    );
  });
});

describe("resolveAuthoritativeGoalControlRequest", () => {
  it("resolves directory rows without goalId through authoritative task detail and keeps executionProjectId", async () => {
    const action = vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === "manage" && params.operation === "task") {
        expect(params).toEqual({
          projectId: "proj-1",
          executionProjectId: "wt-1",
          operation: "task",
          taskId: "task-wt",
        });
        return {
          id: "task-wt",
          mode: "scheduled",
          revision: 12,
          cancelled: false,
          runs: [{ id: "run-9", goalId: "goal-9", status: "blocked", reason: "usageUnknown" }],
        };
      }
      throw new Error(`unexpected call ${name}`);
    }) as unknown as Action;

    // 生产态 refreshTaskDirectory 产出的目录行只含 id / threadId / reasonPreview，不含 goalId。
    const directoryProject = {
      id: "proj-1",
      state: {
        tasks: {
          "task-wt": {
            id: "task-wt",
            mode: "scheduled",
            revision: 11,
            executionProjectId: "wt-1",
            threadId: "thread-wt",
            runs: [
              {
                id: "run-9",
                threadId: "thread-wt",
                status: "blocked",
                reasonPreview: "usageUnknown",
              },
            ],
          },
        },
      },
    };

    const resolved = await resolveAuthoritativeGoalControlRequest({
      operation: "goalResume",
      project: directoryProject,
      threadId: "thread-wt",
      goalId: "goal-9",
      revision: 5,
      action,
    });

    expect(resolved).toEqual({
      scheduled: true,
      executionProjectId: "wt-1",
      taskId: "task-wt",
      request: {
        projectId: "proj-1",
        executionProjectId: "wt-1",
        operation: "taskResumeRun",
        taskId: "task-wt",
        expectedRevision: 12,
        expectedRunId: "run-9",
      },
    });
  });

  it("observes directory when project.state.tasks is not loaded yet", async () => {
    const action = vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === "tasks" && params.operation === "observe") {
        return {
          data: [
            {
              id: "task-1",
              mode: "scheduled",
              revision: 4,
              threadId: "thread-1",
              activeRun: { id: "run-4", threadId: "thread-1", status: "blocked" },
            },
          ],
        };
      }
      if (name === "manage" && params.operation === "task") {
        return {
          id: "task-1",
          mode: "scheduled",
          revision: 4,
          cancelled: false,
          runs: [{ id: "run-4", goalId: "goal-4", status: "blocked", reason: "usageUnknown" }],
        };
      }
      throw new Error(`unexpected call ${name}`);
    }) as unknown as Action;

    const resolved = await resolveAuthoritativeGoalControlRequest({
      operation: "goalResume",
      project: { id: "proj-1", state: {} },
      threadId: "thread-1",
      goalId: "goal-4",
      revision: 2,
      action,
    });

    expect(resolved.scheduled).toBe(true);
    expect(resolved.request).toMatchObject({
      operation: "taskResumeRun",
      taskId: "task-1",
      expectedRevision: 4,
      expectedRunId: "run-4",
    });
  });

  it("falls back cleanly to goalResume on Remote where tasks/observe is desktop-only", async () => {
    const action = vi.fn(async () => {
      throw new Error("此操作请在桌面处理");
    }) as unknown as Action;

    const resolved = await resolveAuthoritativeGoalControlRequest({
      operation: "goalResume",
      project: { id: "proj-remote", state: {} },
      threadId: "thread-remote",
      goalId: "goal-remote",
      revision: 3,
      action,
    });

    expect(resolved).toEqual({
      scheduled: false,
      request: {
        projectId: "proj-remote",
        threadId: "thread-remote",
        operation: "goalResume",
        goalId: "goal-remote",
        expectedRevision: 3,
      },
    });
  });

  it("picks the single resumable candidate without fanning out task detail RPCs across historical tasks", async () => {
    const action = vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === "manage" && params.operation === "task") {
        expect(params.taskId).toBe("task-blocked");
        return {
          id: "task-blocked",
          mode: "scheduled",
          revision: 9,
          cancelled: false,
          runs: [{ id: "run-new", goalId: "goal-new", status: "blocked", reason: "usageUnknown" }],
        };
      }
      throw new Error(`unexpected call ${name}`);
    }) as unknown as Action;

    const project = {
      id: "proj-1",
      state: {
        tasks: {
          "task-old": {
            id: "task-old",
            mode: "scheduled",
            revision: 3,
            threadId: "thread-1",
            latestRun: { id: "run-old", threadId: "thread-1", status: "completed", startedAt: 100 },
          },
          "task-blocked": {
            id: "task-blocked",
            mode: "scheduled",
            revision: 9,
            threadId: "thread-1",
            activeRun: { id: "run-new", threadId: "thread-1", status: "blocked", startedAt: 200 },
          },
        },
      },
    };

    const resolved = await resolveAuthoritativeGoalControlRequest({
      operation: "goalResume",
      project,
      threadId: "thread-1",
      goalId: "goal-new",
      revision: 4,
      action,
    });

    expect(action).toHaveBeenCalledTimes(1);
    expect(resolved.scheduled).toBe(true);
    expect(resolved.taskId).toBe("task-blocked");
  });
});

describe("resolveGoalControlRequest", () => {
  const scheduledProject = {
    id: "proj-1",
    state: {
      tasks: {
        "task-1": {
          id: "task-1",
          mode: "scheduled",
          revision: 60,
          runs: [{ id: "run-7", goalId: "goal-7", status: "blocked", reason: "usageUnknown" }],
        },
      },
    },
  };

  it("routes scheduled-task goal resume through taskResumeRun", () => {
    expect(
      resolveGoalControlRequest({
        operation: "goalResume",
        project: scheduledProject,
        threadId: "thread-1",
        goalId: "goal-7",
        revision: 17,
      }),
    ).toEqual({
      scheduled: true,
      executionProjectId: undefined,
      taskId: "task-1",
      request: {
        projectId: "proj-1",
        operation: "taskResumeRun",
        taskId: "task-1",
        expectedRevision: 60,
        expectedRunId: "run-7",
      },
    });
  });

  it("keeps pause/clear and ordinary goals on goal operations", () => {
    expect(
      resolveGoalControlRequest({
        operation: "goalPause",
        project: scheduledProject,
        threadId: "thread-1",
        goalId: "goal-7",
        revision: 17,
      }),
    ).toEqual({
      scheduled: false,
      request: {
        projectId: "proj-1",
        threadId: "thread-1",
        operation: "goalPause",
        goalId: "goal-7",
        expectedRevision: 17,
      },
    });

    expect(
      resolveGoalControlRequest({
        operation: "goalResume",
        project: { id: "proj-1", state: {} },
        threadId: "thread-1",
        goalId: "ordinary-goal",
        revision: 3,
      }),
    ).toEqual({
      scheduled: false,
      request: {
        projectId: "proj-1",
        threadId: "thread-1",
        operation: "goalResume",
        goalId: "ordinary-goal",
        expectedRevision: 3,
      },
    });
  });
});
