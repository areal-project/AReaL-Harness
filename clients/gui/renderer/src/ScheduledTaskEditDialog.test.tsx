import { expect, it, vi } from "vite-plus/test";
import { ScheduledTaskEditDialog, type ScheduledTaskValues } from "./ScheduledTaskEditDialog.js";
import type { Action } from "./services.js";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [initial, vi.fn()],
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
