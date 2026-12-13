import { expect, test } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { transfer } from "./transfer.js";
test("transfer disabled rejects before dispatch", async () => {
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
  expect(transfer.enabled).toBe(false);
  await expect(
    transfer.run(browser, fence, {
      ...target,
      pageId: "page",
      captureId: "capture",
      operation: "allowNextDownload",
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
    browser.command("browser.transfer.command", {
      op: "allowNextDownload",
      fence,
      url: "https://example.org/",
    }),
  ).rejects.toThrow("CAPABILITY_UNAVAILABLE");
  expect(effects).toBe(0);
});
