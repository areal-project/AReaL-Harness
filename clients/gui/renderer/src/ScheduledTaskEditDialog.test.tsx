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
    schedules: { call: action, listen: vi.fn() },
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
    .mockResolvedValueOnce({ status: "rejected", error: "revisionConflict" })
    .mockResolvedValueOnce({
      task: { ...latest, taskId: latest.id, runs: [], projectId: "project" },
    });
  const props = {
    task,
    schedules: { call: action, listen: vi.fn() },
    project: { id: "project" },
    action: action as Action,
    onClose: vi.fn(),
  };
  const dialog = ScheduledTaskEditDialog(props);
  try {
    const conflict = await dialog.props
      .onSubmit({ objective: "edited", delivery: "newThread", model, reasoningEffort: null })
      .catch((cause: unknown) => cause);
    expect(currentErrorText(conflict)).toBe(currentTranslate("operations.schedules.conflict"));
    const remounted = ScheduledTaskEditDialog(props);
    expect(remounted.key).not.toBe(dialog.key);
    expect(remounted.props.task).toMatchObject(latest);
    expect(remounted.props.initialError).toBe(conflict);
    expect(action.mock.calls.map(([method]) => method)).toEqual(["edit", "read"]);
  } finally {
    state.updated = undefined;
  }
});

it("keeps both task update and readback failures and never repeats the write", async () => {
  const write = new Error("write rejected");
  const read = new Error("read unavailable");
  const action = vi
    .fn()
    .mockRejectedValueOnce(write)
    .mockRejectedValueOnce(new Error("receipt unavailable"))
    .mockRejectedValueOnce(read);
  const model = { providerId: "local", modelId: "fixture" };
  const dialog = ScheduledTaskEditDialog({
    task: { id: "task", revision: 2, objective: "original", model, executionProjectId: "worktree" },
    project: { id: "project" },
    schedules: { call: action, listen: vi.fn() },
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
  ).rejects.toMatchObject({ errors: [{ errors: [write, expect.any(Error)] }, read] });
  const [[, input], [, lookup], [, reread]] = action.mock.calls;
  expect(input).toMatchObject({ taskId: "task", expectedRevision: 2 });
  expect(input).not.toHaveProperty("executionProjectId");
  expect(lookup).toEqual({ method: "edit", requestId: input.requestId });
  expect(reread).toEqual({ taskId: "task" });
  expect(action.mock.calls.map(([method]) => method)).toEqual(["edit", "receipt", "read"]);
});
