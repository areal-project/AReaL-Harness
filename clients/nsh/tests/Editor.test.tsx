import { expect, open, test } from "nsh/test";

test("RichEditor plugin captures Enter in the suggestion fixture", async () => {
  const app = await open("./EditorProbe.tsx");
  await app.type("id:fixture.editor", "a");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("captured Enter");
});
