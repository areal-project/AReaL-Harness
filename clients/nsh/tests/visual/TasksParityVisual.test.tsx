import { expect, open, test } from "nsh/test";
import { taskTemplates } from "../../features/tasks/catalog";

const OUT = ".nsh/visual/item204-s4-capture";
const probe = "../ScheduledTasksRewriteProbe.tsx";

for (const theme of ["light", "dark"] as const) {
  test(`offscreen Scheduled Tasks table, split inspector, run history and weekly editor (${theme})`, async () => {
    const app = await open(probe, {
      width: 1280,
      height: 1080,
      colorScheme: theme,
      storage: { scenario: "with-global-and-running" },
    });

    await app.waitFor("id:tasks.table");
    await app.waitFor("id:tasks.search");
    await app.waitFor("id:tasks.filterBar");
    expect(app.count("id:tasks.list.filter")).toBe(0);
    await app.waitFor("id:tasks.row.task-active");
    await app.waitFor("id:tasks.row.task-review");
    await app.waitFor("id:tasks.row.task-running-live");
    await app.waitFor("id:tasks.row.task-global-history");
    await app.waitFor("id:tasks.row.task-zero-runs");
    await app.screenshot(`${OUT}/tasks-list-${theme}.png`);

    await app.press("id:tasks.row.task-running-live");
    await app.waitFor("id:tasks.inspector.root");
    await app.waitFor("id:tasks.compactList");
    expect(Math.round(app.layout("id:tasks.masterDetail.left")!.width)).toBe(380);
    await app.press("id:tasks.inspector.more");
    await app.waitFor("id:tasks.inspector.action.stopRun");
    await app.press("id:tasks.inspector.more");

    await app.press("id:tasks.row.task-review");
    await app.waitFor("id:tasks.inspector.budgetNotice");
    await app.waitFor("id:tasks.inspector.adjustBudget");
    await app.waitFor("id:tasks.runs.list");
    await app.waitFor("id:tasks.run.open.run-review-2");
    await app.waitFor("id:tasks.run.duration.run-review-3");
    expect(app.texts().some((t) => t.includes("90.4M / 200K"))).toBe(true);
    expect(app.texts().includes("approvalExpired")).toBe(false);
    await app.press("id:tasks.inspector.instructionToggle");
    await app.waitFor("id:tasks.inspector.instructionProse");
    await app.screenshot(`${OUT}/tasks-detail-overview-${theme}.png`);

    await app.press("id:tasks.row.task-global-history");
    await app.waitFor("id:tasks.run.history.run-global-1");
    await app.press("id:tasks.run.history.run-global-1");
    await app.waitFor("id:tasks.run.history.messages.run-global-1");
    expect(app.texts().some((t) => t.includes("巡检完成"))).toBe(true);
    await app.screenshot(`${OUT}/tasks-detail-conversation-${theme}.png`);

    await app.press("id:tasks.row.task-zero-runs");
    await app.waitFor("id:tasks.runs.empty");
    await app.press("id:tasks.inspector.edit");
    await app.waitFor("id:tasks.modal.dialog");
    await app.waitFor("id:tasks.modal.weekdays");
    await app.waitFor("id:tasks.modal.time");
    await app.press("id:tasks.modal.advancedToggle");
    await app.waitFor("id:tasks.modal.advancedPanel");
    await app.waitFor("id:tasks.modal.budgetRow");
    await app.waitFor("id:tasks.modal.maxTurnsRow");
    expect(app.accessibility("id:tasks.modal.submit")?.disabled).toBe(true);
    await app.screenshot(`${OUT}/tasks-editor-${theme}.png`);
  });

  test(`offscreen Scheduled Tasks preview and create from all six templates (${theme})`, async () => {
    expect(taskTemplates.length).toBe(6);
    for (const [index, template] of taskTemplates.entries()) {
      const app = await open(probe, {
        width: 1280,
        height: 980,
        colorScheme: theme,
        storage: { scenario: "empty" },
      });
      await app.waitFor("id:tasks.empty");
      await app.waitFor("id:tasks.templates");
      await app.waitFor(`id:tasks.template.${index}`);
      if (index === 0) await app.screenshot(`${OUT}/tasks-templates-${theme}.png`);

      await app.press(`id:tasks.template.${index}`);
      await app.waitFor("id:tasks.template.dialog");
      await app.waitFor("id:tasks.template.confirm");
      expect(app.texts().includes(template.objective)).toBe(true);
      await app.press("id:tasks.template.confirm");
      await app.waitFor("id:tasks.modal.dialog");
      await app.waitFor("id:tasks.modal.objective");
      await app.waitFor("id:tasks.modal.scheduleGroup");
      expect(app.accessibility("id:tasks.modal.submit")?.disabled).toBe(false);
      if (index === 0) await app.screenshot(`${OUT}/tasks-draft-${theme}.png`);
      await app.press("id:tasks.modal.submit");
      await app.waitFor("id:tasks.modal.dialog", { state: "gone" });
      await app.waitFor("id:tasks.inspector.root");
      await app.press("id:tasks.inspector.instructionToggle");
      await app.waitFor("id:tasks.inspector.instructionProse");
      expect(app.texts().includes(template.objective)).toBe(true);
    }
  });
}
