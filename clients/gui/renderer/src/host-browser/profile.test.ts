import { expect, test } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { profile } from "./profile.js";
test("profile disabled rejects before dispatch", async () => {
  const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
  const fence = {
    page: { target, sessionId: "session", pageId: "page", providerGeneration: "provider" },
    pageGeneration: 1,
    documentGeneration: 1,
    controlEpoch: 1,
  };
  let effects = 0;
  const browser = new HostBrowser({
    target,
    intent: async () => {
      effects++;
    },
  });
  expect(profile.enabled).toBe(false);
  await expect(
    profile.run(browser, fence, {
      ...target,
      pageId: "page",
      captureId: "capture",
      operation: "devtools",
      userIntent: true,
    }),
  ).rejects.toThrow("CAPABILITY_UNAVAILABLE");
  browser.connect(
    {
      close() {},
      async request() {
        effects++;
        return {};
      },
      async write() {
        effects++;
        return {};
      },
    },
    new Set(["browser.page.command"]),
  );
  await expect(browser.profileCommand({ op: "devtools", fence })).rejects.toThrow(
    "CAPABILITY_UNAVAILABLE",
  );
  expect(effects).toBe(0);
});
