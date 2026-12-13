import { expect, open, test } from "nsh/test";

test("marked input, paste, backspace, thread change and send", async () => {
  const app = await open("../verification/Demo.tsx", { platform: "macos" });
  const input = "id:composer.input";
  await app.waitFor("Stage 0 Host history loaded");
  await app.compose(input, "ni");
  await app.waitFor("IME: composing");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(true);
  await app.compose(input, "");
  await app.waitFor("IME: idle");
  await app.paste(input, { text: "中文🙂x" });
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.texts().some((t) => t.endsWith("中文🙂")));
  await app.keyboard.press("shift+enter");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Draft (2L)")));
  expect(app.texts()).toContain("Turns: 1");
  await app.press("id:sidebar.thread/proj-stage0/thread-stage0-alt");
  await app.waitFor("Thread: thread-stage0-alt");
  await app.press("id:sidebar.thread/proj-stage0/thread-stage0");
  await app.waitUntil(() => app.texts().some((t) => t.includes("中文🙂")));
  await app.type(input, "送");
  await app.keyboard.press("enter");
  await app.waitFor("Turns: 2");
  expect(app.texts()).toContain("Draft (1L): ");
});
