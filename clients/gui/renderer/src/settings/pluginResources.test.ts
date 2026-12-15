import { expect, it } from "vite-plus/test";
import { catalogs } from "../i18n/messages.js";
import { skillErrorText } from "./pluginResources.js";

it("explains an untrusted skill path in the active locale and preserves other errors", () => {
  const message = "skill directory escapes trusted roots";
  expect(skillErrorText(message, (id) => catalogs["zh-CN"][id])).toMatch(/受信任.*无法加载/);
  expect(skillErrorText(message, (id) => catalogs.en[id])).toMatch(/outside.*trusted/i);
  expect(skillErrorText("unknown skill error", (id) => catalogs.en[id])).toBe(
    "unknown skill error",
  );
});
