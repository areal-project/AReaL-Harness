import { expect, open, test } from "nsh/test";

test("fork a CLI conversation without an alias and read the frozen turn", async () => {
  const app = await open("../App.tsx", { platform: "macos", network: "live", width: 1280, height: 860 });
  await app.waitFor("Reply seed");
  await app.press("label:Fork from this turn");
  await app.waitFor("id:chat.inherited.body");
  expect(app.texts().join(" ")).toContain("[seed] cold history");
  expect(app.texts().join(" ")).toContain("Reply seed");
  expect(app.count("id:chat.inherited.loading")).toBe(0);
  expect(app.count("id:chat.opening")).toBe(0);
  expect(app.count("id:chat.fork.unknownBanner")).toBe(0);
});
