import { describe, expect, it } from "vite-plus/test";
import { goalReportItems } from "./data-shapes.js";
import { goalControlError, resolveGoalControlRequest } from "./Goal.js";
import { catalogs } from "./i18n/messages.js";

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
