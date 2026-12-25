import { expect, it, vi } from "vite-plus/test";
import { ScheduledTaskEditDialog, type ScheduledTaskValues } from "./ScheduledTaskEditDialog.js";
import type { Action } from "./services.js";

import { currentErrorText, currentTranslate } from "./errors/currentErrorText.js";
const state = vi.hoisted(() => ({ updated: undefined as unknown }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [
    state.updated ?? initial,
    (next: unknown) => {
      state.updated = next;
    },
  ],
}));
vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));

it.each([
  ["Review CI", "Review CI"],
  ["Review CI", "  Review CI  "],
  ["  Review CI  ", "Review CI"],
])("skips an empty task update when saving %j as %j", async (objective, edited) => {
  const model = { providerId: "local", modelId: "fixture" };
  const action = vi.fn().mockRejectedValue(new Error("INVALID_PARAMS"));
  const dialog = ScheduledTaskEditDialog({
    task: { id: "task", revision: 2, objective, model },
    project: { id: "project" },
    action: action as Action,
    onClose: vi.fn(),
  });
  const values: ScheduledTaskValues = {
    objective: edited.trim(),
    delivery: "newThread",
    model,
    reasoningEffort: null,
  };
  await dialog.props.onSubmit(values);
  expect(action).not.toHaveBeenCalled();
});

it("carries the conflict message into the remounted dialog with the authoritative task", async () => {
  const model = { providerId: "local", modelId: "fixture" };
  const task = { id: "task", revision: 2, objective: "original", model };
  const latest = { ...task, revision: 3, objective: "updated elsewhere" };
  const action = vi
    .fn()
    .mockRejectedValueOnce(new Error("private backend error"))
    .mockResolvedValueOnce(latest);
  const props = { task, project: { id: "project" }, action: action as Action, onClose: vi.fn() };
  const dialog = ScheduledTaskEditDialog(props);
  try {
    const conflict = await dialog.props
      .onSubmit({ objective: "edited", delivery: "newThread", model, reasoningEffort: null })
      .catch((cause: unknown) => cause);
    expect(currentErrorText(conflict)).toBe(currentTranslate("operations.schedules.conflict"));
    const remounted = ScheduledTaskEditDialog(props);
    expect(remounted.key).not.toBe(dialog.key);
    expect(remounted.props.task).toEqual(latest);
    expect(remounted.props.initialError).toBe(conflict);
    expect(action.mock.calls.map(([, params]) => params.operation)).toEqual(["taskUpdate", "task"]);
  } finally {
    state.updated = undefined;
  }
});

it("keeps both task update and readback failures and never repeats the write", async () => {
  const write = new Error("write rejected");
  const read = new Error("read unavailable");
  const action = vi.fn().mockRejectedValueOnce(write).mockRejectedValueOnce(read);
  const model = { providerId: "local", modelId: "fixture" };
  const dialog = ScheduledTaskEditDialog({
    task: { id: "task", revision: 2, objective: "original", model, executionProjectId: "worktree" },
    project: { id: "project" },
    action,
    onClose: vi.fn(),
  });
  await expect(
    dialog.props.onSubmit({
      objective: "edited",
      delivery: "newThread",
      model,
      reasoningEffort: null,
    }),
  ).rejects.toMatchObject({ errors: [write, read] });
  for (const [, params] of action.mock.calls)
    expect(params).toMatchObject({
      projectId: "project",
      executionProjectId: "worktree",
      taskId: "task",
    });
  expect(action.mock.calls.map(([, params]) => params.operation)).toEqual(["taskUpdate", "task"]);
});
