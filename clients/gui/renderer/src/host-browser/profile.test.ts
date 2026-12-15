import { expect, test } from "vite-plus/test";
import { HostBrowser } from "@areal/client";
import { invoke, profile } from "./profile.js";
import type { PlatformServices, PreviewRequest } from "../services.js";

const project = { projectId: "project", serviceGeneration: "service" };
const target = { ...project, threadId: "thread" };
const workspace = {
  ...project,
  workspaceId: "workspace",
  profileId: crypto.randomUUID(),
  providerGeneration: crypto.randomUUID(),
};
const fence = {
  page: {
    target,
    sessionId: crypto.randomUUID(),
    pageId: crypto.randomUUID(),
    providerGeneration: workspace.providerGeneration,
  },
  controlEpoch: 3,
  pageGeneration: 1,
  documentGeneration: 1,
};
const owner = { ...target, pageId: fence.page.pageId };
const method = "browser.profile.command";
const query = "browser.profile.query";
function connected(
  options: { revoke?: boolean; lost?: boolean; url?: string; stale?: boolean } = {},
) {
  const calls: string[] = [];
  const browser = new HostBrowser({ target });
  let receipt: unknown;
  browser.connect(
    {
      close() {},
      async request(name) {
        calls.push(name);
        return { op: "status", target: workspace, profileGeneration: 4, busy: true };
      },
      async write(name, params, _ctx, commandId) {
        calls.push(name);
        if (name === "command.read") {
          if (options.revoke) throw Error("FORBIDDEN");
          return { method, commandId: params.commandId, browserResult: receipt };
        }
        const header = {
          method,
          commandId,
          op: params.op,
          admissionState: "accepted",
          submissionUnknown: false,
        };
        receipt =
          "fence" in params
            ? {
                ...header,
                state: {
                  fence: options.stale ? { ...fence, controlEpoch: 4 } : fence,
                  owner: "human",
                  phase: "ready",
                  cleanupConfirmed: false,
                  revision: 1,
                },
                ...(params.op === "external"
                  ? { webUrl: options.url ?? "https://example.org/" }
                  : {}),
              }
            : {
                ...header,
                target: workspace,
                previousProfileGeneration: 4,
                profileGeneration: 5,
                completed: true,
              };
        if (options.lost) throw { clientCode: "TIMEOUT" };
        return receipt;
      },
    },
    new Set([query, method]),
  );
  const opened: string[] = [];
  const services = {
    preview: (req: PreviewRequest) => profile.run(browser, fence, req),
    openExternal: async (url: string) => {
      opened.push(url);
    },
  } as unknown as PlatformServices;
  return { calls, browser, services, opened };
}

test("read-only workspace status and retired import never dispatch a write", async () => {
  const { browser, calls } = connected();
  expect(profile.enabled).toBe(true);
  expect(await profile.data(browser, { operation: "status" })).toEqual({
    op: "status",
    target: workspace,
    profileGeneration: 4,
    busy: true,
  });
  await expect(profile.data(browser, { operation: "importChrome" })).rejects.toThrow("retired");
  await expect(
    profile.data(browser, { operation: "clearAll", projectId: "other" }),
  ).rejects.toThrow("FORBIDDEN");
  expect(calls).toEqual([query]);
});
for (const operation of ["clearCache", "clearAll"]) {
  test(operation + " confirms the previous generation through command.read once", async () => {
    const { browser, calls } = connected({ lost: true });
    expect(await profile.data(browser, { operation })).toMatchObject({
      op: operation,
      completed: true,
      previousProfileGeneration: 4,
      profileGeneration: 5,
      target: workspace,
    });
    expect(calls).toEqual([query, method, "command.read"]);
  });
}
test("manage revoked with submit retained denies recovery and never resends", async () => {
  const { browser, calls } = connected({ lost: true, revoke: true });
  await expect(profile.data(browser, { operation: "clearAll" })).rejects.toThrow("FORBIDDEN");
  expect(calls).toEqual([query, method, "command.read"]);
});
test("external opens the approved current URL once after response loss", async () => {
  const { services, calls, opened } = connected({ lost: true });
  await invoke({ ...owner, services }, "external");
  expect(opened).toEqual(["https://example.org/"]);
  expect(calls).toEqual([method, "command.read"]);
});
test("external does not retry an uncertain OS opener", async () => {
  const { services, calls, opened } = connected();
  services.openExternal = async (url) => {
    opened.push(url);
    throw Error("outcome unknown");
  };
  await expect(invoke({ ...owner, services }, "external")).rejects.toThrow("outcome unknown");
  expect(opened).toEqual(["https://example.org/"]);
  expect(calls).toEqual([method]);
});
test("external denies injected addresses, unsafe URLs and stale approvals", async () => {
  for (const options of [
    { url: "file:///tmp/file" },
    { url: "https://x:y@example.org/" },
    { stale: true },
  ]) {
    const { browser, services, opened } = connected(options);
    await expect(
      profile.run(browser, fence, {
        ...owner,
        operation: "external",
        userIntent: true,
        url: "https://example.org/",
      }),
    ).rejects.toThrow();
    await expect(invoke({ ...owner, services }, "external")).rejects.toThrow();
    expect(opened).toEqual([]);
  }
});
test.each(["devtools", "standalone"] as const)(
  "%s requires explicit intent and matching page",
  async (operation) => {
    const { browser, services, calls } = connected();
    await expect(profile.run(browser, fence, { ...owner, operation })).rejects.toThrow("FORBIDDEN");
    await expect(
      profile.run(browser, fence, {
        ...owner,
        operation,
        pageId: "other",
        userIntent: true,
      }),
    ).rejects.toThrow("FORBIDDEN");
    await invoke({ ...owner, services }, operation);
    expect(calls).toEqual([method]);
  },
);
