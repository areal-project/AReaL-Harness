import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { GoalCard, GoalEditor } from "./Goal.js";
import { PlatformReadProvider } from "./PlatformReadContext.js";
import { ApplicationIntlProvider } from "./i18n/IntlProvider.js";
import type { Data } from "./services.js";

type Control = { disabled?: boolean; onClick?: () => void; "aria-label"?: string };
const buttons = vi.hoisted(() => new Map<string, Control>());
vi.mock("@areal/ui-web", async (original) => ({
  ...(await original<typeof import("@areal/ui-web")>()),
  ControlHintTooltip: ({ children }: { children: React.ReactNode }) => children,
  Button(props: Control & { children?: unknown }) {
    buttons.set(
      props["aria-label"] ?? (typeof props.children === "string" ? props.children : "标题"),
      props,
    );
    return null;
  },
}));

afterEach(() => {
  buttons.clear();
  vi.unstubAllGlobals();
});

function renderGoal(
  status: "active" | "paused",
  readOnly: boolean,
  task?: Data,
  taskReadOnly = readOnly,
) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) =>
      key.startsWith("areal-gui:goal-draft:")
        ? JSON.stringify({ base: { objective: "目标内容" }, draft: { objective: "新内容" } })
        : null,
    removeItem: vi.fn(),
  });
  const project = { id: "p", state: { connected: true, tasks: task ? { task } : {} } };
  const thread = {
    id: "t",
    goals: {
      revision: 5,
      goal: {
        id: "g",
        status,
        objective: "目标内容",
        usage: { timeUsedSeconds: 0, tokensUsed: 0, turnsStarted: 0 },
      },
    },
  };
  const action = vi.fn().mockResolvedValue(thread.goals);
  const onEdit = vi.fn();
  const props = { project, thread, action };
  renderToStaticMarkup(
    <ApplicationIntlProvider>
      <PlatformReadProvider
        readOnly={readOnly}
        taskReadOnly={taskReadOnly}
        conversationSubmitReadOnly={false}
      >
        <GoalCard {...props} onEdit={onEdit} />
        <GoalEditor {...props} />
      </PlatformReadProvider>
    </ApplicationIntlProvider>,
  );
  return { action, onEdit };
}

it.each(["active", "paused"] as const)(
  "blocks desktop Goal actions for paired %s goals even with submit and task grants",
  async (status) => {
    const { action, onEdit } = renderGoal(status, true, undefined, false);
    for (const name of [
      status === "active" ? "暂停目标" : "恢复目标",
      "清除目标",
      "编辑目标",
      "标题",
      "保存",
    ]) {
      const button = buttons.get(name);
      expect(button?.disabled, name).toBe(true);
      button?.onClick?.();
    }
    await Promise.resolve();
    expect(action).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
  },
);

it.each([
  ["active", "暂停目标", "goalPause"],
  ["paused", "恢复目标", "goalResume"],
  ["paused", "清除目标", "goalClear"],
] as const)("dispatches %s %s on desktop and local web", async (status, name, operation) => {
  const { action, onEdit } = renderGoal(status, false);
  expect(buttons.get(name)?.disabled).toBeFalsy();
  buttons.get(name)?.onClick?.();
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith("manage", {
      projectId: "p",
      threadId: "t",
      operation,
      goalId: "g",
      expectedRevision: 5,
    }),
  );
  for (const edit of ["标题", "编辑目标"]) {
    expect(buttons.get(edit)?.disabled).toBeFalsy();
    buttons.get(edit)?.onClick?.();
  }
  expect(onEdit).toHaveBeenCalledTimes(2);
});

it("keeps authorized scheduled run resume independent of desktop commands", async () => {
  vi.stubGlobal("window", new EventTarget());
  const task = {
    id: "schedule",
    mode: "scheduled",
    revision: 7,
    runs: [{ id: "run", goalId: "g", status: "paused" }],
  };
  const { action } = renderGoal("paused", true, task, false);
  expect(buttons.get("恢复目标")?.disabled).toBeFalsy();
  buttons.get("恢复目标")?.onClick?.();
  await vi.waitFor(() =>
    expect(action).toHaveBeenCalledWith("manage", {
      projectId: "p",
      operation: "taskResumeRun",
      taskId: "schedule",
      expectedRevision: 7,
      expectedRunId: "run",
    }),
  );
  expect(buttons.get("清除目标")?.disabled).toBe(true);
});

it("does not fall back to goalResume when a task on the same thread owns another goal", async () => {
  const task = { id: "schedule", mode: "scheduled", threadId: "t" };
  const { action } = renderGoal("paused", true, task, false);
  action.mockResolvedValueOnce({ ...task, runs: [{ id: "old", goalId: "other" }] });
  buttons.get("恢复目标")?.onClick?.();
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  expect(action.mock.calls).toEqual([
    ["manage", { projectId: "p", operation: "task", taskId: "schedule" }],
  ]);
});

it("allows a locally edited draft to update a paused goal", () => {
  const { action } = renderGoal("paused", false);
  expect(buttons.get("保存")?.disabled).toBeFalsy();
  buttons.get("保存")?.onClick?.();
  expect(action).toHaveBeenCalledWith("manage", {
    projectId: "p",
    threadId: "t",
    operation: "goalUpdate",
    goalId: "g",
    expectedRevision: 5,
    objective: "新内容",
    inferLimits: true,
  });
});
