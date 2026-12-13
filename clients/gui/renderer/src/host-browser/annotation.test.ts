import { expect, test } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { annotation } from "./annotation.js";
test("annotation disabled rejects before dispatch", async () => {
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
  expect(annotation.enabled).toBe(false);
  await expect(
    annotation.run(browser, fence, {
      ...target,
      pageId: "page",
      captureId: "capture",
      operation: "endRegion",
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
  await expect(
    browser.command("browser.annotation.command", { op: "endRegion", fence, captureId: "capture" }),
  ).rejects.toThrow("CAPABILITY_UNAVAILABLE");
  expect(effects).toBe(0);
});
