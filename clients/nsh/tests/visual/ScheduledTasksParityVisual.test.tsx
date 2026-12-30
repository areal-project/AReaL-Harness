import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item375-after-screenshots";

const STATES: Array<{
  view: string;
  file: string;
  colorScheme: "dark" | "light";
  width: number;
  height: number;
  waitFor: string;
}> = [
  { view: "empty", file: "nsh-after-empty-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.empty" },
  { view: "empty", file: "nsh-after-empty-light.png", colorScheme: "light", width: 1440, height: 900, waitFor: "id:tasks.empty" },
  { view: "table", file: "nsh-after-table-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.table" },
  { view: "table", file: "nsh-after-table-light.png", colorScheme: "light", width: 1440, height: 900, waitFor: "id:tasks.table" },
  { view: "split-inspector", file: "nsh-after-split-inspector-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.inspector.root" },
  { view: "split-inspector", file: "nsh-after-split-inspector-light.png", colorScheme: "light", width: 1440, height: 900, waitFor: "id:tasks.inspector.root" },
  { view: "inspector-prompt-expanded", file: "nsh-after-inspector-prompt-expanded-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.inspector.instructionProse" },
  { view: "inspector-overflow-menu", file: "nsh-after-inspector-overflow-menu-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.inspector.action.delete" },
  { view: "create-modal", file: "nsh-after-create-modal-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.modal.dialog" },
  { view: "create-modal", file: "nsh-after-create-modal-light.png", colorScheme: "light", width: 1440, height: 900, waitFor: "id:tasks.modal.dialog" },
  { view: "create-modal-advanced", file: "nsh-after-create-modal-advanced-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.modal.advancedPanel" },
  { view: "edit-modal-advanced", file: "nsh-after-edit-modal-advanced-dark.png", colorScheme: "dark", width: 1440, height: 900, waitFor: "id:tasks.modal.budgetRow" },
  { view: "in-thread", file: "nsh-after-in-thread-trigger-dark.png", colorScheme: "dark", width: 920, height: 420, waitFor: "id:visual.inThread" },
];

for (const entry of STATES) {
  test(`visual parity capture: ${entry.file}`, async () => {
    const app = await open("./ScheduledTasksParityVisualProbe.tsx", {
      width: entry.width,
      height: entry.height,
      colorScheme: entry.colorScheme,
      storage: { view: entry.view },
    });
    await app.waitFor(entry.waitFor);
    // Verify zero English status leaks in zh-CN views
    const texts = app.texts();
    for (const forbidden of ["Completed", "Scheduled", "Paused", "Failed", "Cancelled"]) {
      expect(texts.includes(forbidden)).toBe(false);
    }
    await app.screenshot(`${OUT}/${entry.file}`);
  });
}
