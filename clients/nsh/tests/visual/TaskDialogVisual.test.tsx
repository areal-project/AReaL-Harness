import { expect, open, test } from "nsh/test";

for (const colorScheme of ["dark", "light"] as const) {
  test("Scheduled tasks open an opaque create dialog over English run history in " + colorScheme, async () => {
    const app = await open("./ScheduledTasksParityVisualProbe.tsx", {
      width: 1280, height: 900, colorScheme, storage: { view: "split-inspector-en" },
    });
    await app.waitFor("id:tasks.run.action.run-review-2");
    if (colorScheme === "dark") await app.screenshot(".nsh/visual/dogfood-fix-runhistory-en.png");
    await app.press("id:tasks.new");
    await app.waitFor("id:tasks.modal.dialog");
    await app.screenshot(`.nsh/visual/dogfood-fix-modal-${colorScheme}.png`);
    expect(app.viewStyle("id:tasks.modal.dialog")?.opacity).toBe(1);
    expect(app.texts()).toContain("New scheduled task");
  });
}
