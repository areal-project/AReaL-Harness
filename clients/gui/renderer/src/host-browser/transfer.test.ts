import { expect, test } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import type { BrowserTransferCommandParams } from "@areal/client/protocol";
import { transfer } from "./transfer.js";

const target = { projectId: "project", threadId: "thread", serviceGeneration: "service" };
const pageId = crypto.randomUUID();
const fence = {
  page: { target, sessionId: crypto.randomUUID(), pageId, providerGeneration: crypto.randomUUID() },
  pageGeneration: 1,
  documentGeneration: 1,
  controlEpoch: 1,
};
const owner = { ...target, pageId, userIntent: true as const };
const intentId = crypto.randomUUID(),
  downloadId = crypto.randomUUID();
const frame = { frameId: crypto.randomUUID(), revision: 2, origin: "https://example.org" };
const cases = [
  { operation: "allowNextDownload", url: "https://example.org/" },
  { operation: "cancelFileHandoff", intentId },
  { operation: "fileHandoff", intentId },
  { operation: "cancelDownload", downloadId },
  { operation: "authorizeFrameOrigin", ...frame },
  { operation: "reloadFrameOrigin", ...frame },
  { operation: "revokeFrameOrigin", ...frame },
  { operation: "openDocument", documentRef: crypto.randomUUID(), scope: "exactHtml" },
  { operation: "discoverFrames", userIntent: true },
  {
    operation: "registerDocument",
    userIntent: true,
    relativePath: "site/index.html",
    scope: "exactHtml",
  },
] as const;
const method = "browser.transfer.command";
function setup(override: Record<string, unknown> = {}, enabled = true) {
  const writes: unknown[] = [];
  const intents: unknown[] = [];
  const browser = new HostBrowser({
    target,
    intent: async (...args) => {
      intents.push(args);
    },
  });
  browser.connect(
    {
      close() {},
      async request() {
        throw Error();
      },
      async write(name, input, _, commandId) {
        const params = input as BrowserTransferCommandParams;
        writes.push([name, params, commandId]);
        return {
          commandId,
          method,
          op: params.op,
          admissionState: "accepted",
          submissionUnknown: false,
          state: { fence, revision: 4, phase: "ready", owner: "human", cleanupConfirmed: false },
          ...(params.op === "allowNextDownload"
            ? { intentId }
            : params.op === "fileHandoff"
              ? { downloadId }
              : {}),
          ...(params.op === "discoverFrames"
            ? { frames: [{ ...frame, documentGeneration: 1 }] }
            : params.op === "registerDocument"
              ? { documentRef: crypto.randomUUID() }
              : {}),
          ...override,
        };
      },
    },
    new Set(enabled ? [method] : []),
  );
  return { writes, browser, intents };
}
for (const input of cases)
  test("transfer " + input.operation, async () => {
    const { browser, writes, intents } = setup();
    const request = { ...owner, ...input, path: "never-forward" };
    expect(transfer.enabled && transfer.handles(request)).toBe(true);
    const result = await transfer.run(browser, fence, request);
    const { operation, ...fields } = input;
    expect(writes).toEqual([[method, { op: operation, ...fields, fence }, result.commandId]]);
    expect(intents).toEqual(writes);
    expect(result.op).toBe(operation);
    if (operation === "allowNextDownload") expect(result.intentId).toBe(intentId);
    if (operation === "fileHandoff") expect(result.downloadId).toBe(downloadId);
  });
test("invalid origins, references, scopes, owners and intent fail before dispatch", async () => {
  const { browser, writes, intents } = setup();
  for (const request of [
    { ...owner, ...cases[0], url: "file:///tmp/a" },
    { ...owner, ...cases[0], pageId: "other" },
    { ...owner, ...cases[0], threadId: "other" },
    { ...owner, ...cases[1], intentId: "bad" },
    { ...owner, ...cases[4], origin: "https://example.org/path" },
    { ...owner, ...cases[4], revision: -1 },
    { ...owner, ...cases[7], scope: "all" },
    { ...owner, ...cases[7], documentRef: "file:///tmp/a" },
  ])
    await expect(transfer.run(browser, fence, request)).rejects.toThrow();
  expect(writes.length + intents.length).toBe(0);
});
test("missing negotiation cannot mint intent", async () => {
  const { browser, intents } = setup({}, false);
  await expect(transfer.run(browser, fence, { ...owner, ...cases[0] })).rejects.toThrow(
    "CAPABILITY_UNAVAILABLE",
  );
  expect(intents).toEqual([]);
});
test("unconfirmed handoff cannot appear successful", async () => {
  for (const override of [
    { downloadId: undefined },
    { op: "openDocument" },
    { submissionUnknown: true },
    { commandId: crypto.randomUUID() },
  ]) {
    const { browser } = setup(override);
    await expect(transfer.run(browser, fence, { ...owner, ...cases[2] })).rejects.toThrow();
  }
});

test("human discovery rejects unsafe file names, wrong generations and private frame content", async () => {
  const { browser, writes } = setup();
  for (const relativePath of [
    "/index.html",
    "../index.html",
    "a/../b.html",
    "file:///x.html",
    "result.html?query",
    "script.js",
    "a\\b.html",
  ])
    await expect(
      transfer.run(browser, fence, { ...owner, ...cases[9], relativePath }),
    ).rejects.toThrow();
  expect(writes).toHaveLength(0);
  for (const fields of [
    { origin: "https://example.org/?q=private" },
    { documentGeneration: 2 },
    { text: "private" },
    { revision: -1 },
  ]) {
    const bad = setup({ frames: [{ ...frame, documentGeneration: 1, ...fields }] });
    await expect(transfer.run(bad.browser, fence, { ...owner, ...cases[8] })).rejects.toThrow();
  }
});
