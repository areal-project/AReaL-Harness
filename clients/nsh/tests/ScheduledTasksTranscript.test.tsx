import { expect, open, test } from "nsh/test";

async function openRun() {
  const app = await open("./ScheduledTasksTranscriptProbe.tsx", {
    platform: "macos", width: 1400, height: 1100, colorScheme: "light",
  });
  await app.waitFor("id:surface.tasks");
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.row.task-nightly-bench");
  await app.press("id:tasks.row.task-nightly-bench");
  await app.waitFor("id:tasks.run.open.run-101");
  await app.press("id:tasks.run.open.run-101");
  await app.waitFor("id:chat.user.bubble.ordinary");
  return app;
}

test("AppShell projects the Host run onto only the initial Transcript user message", async () => {
  const app = await openRun();
  expect(app.count("id:chat.user.bubble.triggered")).toBe(1);
  expect(app.count("id:chat.scheduledTriggerNotice")).toBe(1);
  expect(app.texts().some(text => text.includes("Run nightly Rust Core"))).toBe(true);
  expect(app.layout("id:chat.scheduledTriggerNotice")!.y < app.layout("id:chat.user.bubble.triggered")!.y).toBe(true);
});

test("Transcript renders Host and legacy receipts and leaves rejected and unrelated tools alone", async () => {
  const app = await openRun();
  expect(app.count("id:chat.scheduledTaskCard.task-active")).toBe(1);
  expect(app.count("id:chat.scheduledTaskCard.task-review")).toBe(1);
  expect(app.count("id:tool.card.rejected")).toBe(1);
  expect(app.count("id:tool.card.other")).toBe(1);
});
