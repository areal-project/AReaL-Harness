import { expect, test } from "vite-plus/test";
import { BrowserRuntime, HostBrowser } from "@areal/client";
import { connectWebSocket } from "../../packages/client/src/websocket.js";

const project = { projectId: "project", serviceGeneration: "core" };
const target = { ...project, threadId: "thread" };
const profile = {
  ...project,
  workspaceId: "workspace",
  providerGeneration: crypto.randomUUID(),
  profileId: crypto.randomUUID(),
};
const params = {
  ...project,
  op: "clearCache" as const,
  profileId: profile.profileId,
  expectedProfileGeneration: 3,
};
const fence = {
  page: {
    target,
    pageId: crypto.randomUUID(),
    providerGeneration: profile.providerGeneration,
    sessionId: crypto.randomUUID(),
  },
  controlEpoch: 1,
  pageGeneration: 1,
  documentGeneration: 1,
};
const browserClient = () => new HostBrowser({ target, intent: async () => {} });
const method = "browser.profile.command";
function receipt(commandId: string | undefined) {
  return {
    commandId,
    method,
    op: params.op,
    admissionState: "accepted",
    submissionUnknown: false,
    target: profile,
    previousProfileGeneration: 3,
    profileGeneration: 4,
    completed: true,
  };
}

async function connect(writes: boolean, runtimeOnly = false, origin = "areal-ui://app") {
  const runtime = new BrowserRuntime();
  const browser = browserClient();
  const sent: Array<{
    method: string;
    commandId?: string;
    context?: unknown;
    params: Record<string, unknown>;
  }> = [];
  const identity = { hostId: "host", generation: "generation" };
  const socket = {
    readyState: 1,
    close() {},
    onopen: () => {},
    onmessage: (_event: { data: string }) => {},
    send(data: string) {
      const request = JSON.parse(data);
      sent.push(request);
      if (request.method === "browser.session.open" || request.method === "session.open") {
        const error = {
          code: "FORBIDDEN",
          message: "Host command failed",
          submissionUnknown: false,
        };
        queueMicrotask(() =>
          socket.onmessage({ data: JSON.stringify({ version: 1, id: request.id, error }) }),
        );
        return;
      }
      const result =
        request.method === "hello"
          ? {
              ...identity,
              gatewayGeneration: identity.generation,
              connectionId: "connection",
              negotiatedCapabilities: [
                "gui-read-v1",
                runtimeOnly ? "browserRuntimeV1" : "browserServiceV1",
                ...(writes ? ["gui-write-v1"] : []),
              ],
              methods: runtimeOnly
                ? ["browser.runtime.status"]
                : ["browser.profile.query", "browser.annotation.query"],
              writeMethods: runtimeOnly
                ? ["browser.runtime.install"]
                : [method, "browser.session.open"],
              writeLimits: {},
            }
          : request.method === "host.status"
            ? {
                ...identity,
                state: "ready",
                restartPending: false,
                stopIntent: false,
                projects: [],
                capabilities: [],
              }
            : runtimeOnly
              ? {
                  phase: "missing",
                  received: 0,
                  bytes: 1,
                  expandedBytes: 2,
                  canManage: true,
                  schedulePreflight: false,
                  restartRequired: false,
                  installedVersions: [],
                }
              : request.method === "browser.profile.query"
                ? { op: "status", target: profile, profileGeneration: 3, busy: false }
                : request.method === "browser.annotation.query"
                  ? {
                      ...request.params,
                      revision: 1,
                      cursor: 0,
                      steps: 0,
                      canUndo: false,
                      canRedo: false,
                      stale: false,
                    }
                  : receipt(request.commandId);
      queueMicrotask(() =>
        socket.onmessage({ data: JSON.stringify({ version: 1, id: request.id, result }) }),
      );
    },
  };
  const { transport } = await connectWebSocket(
    {
      browser,
      browserRuntime: runtimeOnly ? runtime : undefined,
      writes,
      origin,
      bootstrap: async () => ({
        ...identity,
        origin,
        version: 1,
        ticket: "fixture",
        expiresAt: Date.now() + 10000,
        websocketUrl: "ws://127.0.0.1:12345/host/socket",
      }),
    },
    () => true,
    new AbortController().signal,
    () => {},
    () => {},
    () => {
      queueMicrotask(() => socket.onopen());
      return socket as unknown as WebSocket;
    },
  );
  return { browser, sent, runtime, transport };
}

test("read-only hello and both browser queries carry scoped context without a command", async () => {
  const { browser, sent } = await connect(false);
  await browser.query("browser.profile.query", { op: "status", ...project });
  await browser.query("browser.annotation.query", {
    op: "styleTrialState",
    fence,
    trialId: crypto.randomUUID(),
  });
  expect(sent[0].params.capabilities).not.toContain("gui-write-v1");
  expect(sent[0].params.capabilities).not.toContain("browserFramesV1");
  expect(sent[0].params.capabilities).toContain("browserProfileV1");
  expect(sent.slice(2)).toHaveLength(2);
  for (const req of sent.slice(2)) {
    expect(req.context).toEqual({ ...project, gatewayGeneration: "generation", grantRevision: 0 });
    expect(req).not.toHaveProperty("commandId");
  }
  await expect(browser.profileCommand(params, profile)).rejects.toThrow();
  expect(sent).toHaveLength(4);
});
test("profile command sends a unique ID and validates a pageless result", async () => {
  const { browser, sent } = await connect(true);
  await expect(browser.profileCommand(params, profile)).resolves.toMatchObject({ completed: true });
  expect(sent[2]).toMatchObject({
    method,
    params,
    context: { ...project, gatewayGeneration: "generation", grantRevision: 0 },
    commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  await expect(browser.command("browser.page.command", { op: "back", fence })).rejects.toThrow();
  expect(sent).toHaveLength(3);
});
test("command.read settles the original profile command without another mutation", async () => {
  const browser = browserClient();
  let id: string | undefined;
  const calls: string[] = [];
  browser.connect({
    close() {},
    request: async () => ({}),
    write: async (m, p, _, commandId) => {
      calls.push(m);
      if (m === method) {
        id = commandId;
        return { admissionState: "pending", commandId };
      }
      expect(p.commandId).toBe(id);
      return { commandId: id, method, browserResult: receipt(id) };
    },
  });
  await expect(browser.profileCommand(params, profile)).resolves.toMatchObject({
    profileGeneration: 4,
  });
  expect(calls).toEqual([method, "command.read"]);
});
test.each([
  { op: "clearAll" },
  { completed: false },
  { target: { ...profile, workspaceId: "other" } },
  { previousProfileGeneration: 2 },
  { profileGeneration: 5 },
  { submissionUnknown: true },
  { commandId: "other" },
  { extra: true },
])("rejects invalid profile evidence %j", async (change) => {
  const browser = browserClient();
  browser.connect({
    close() {},
    request: async () => ({}),
    write: async (_, __, ___, id) => ({ ...receipt(id), ...change }),
  });
  await expect(browser.profileCommand(params, profile)).rejects.toThrow();
});

test("runtime management needs its own grant and a writable local desktop, independent of page service", async () => {
  const { runtime, sent } = await connect(true, true);
  expect((await runtime.request(project, { action: "status" })).canManage).toBe(true);
  await runtime.request(project, { action: "install" });
  expect(sent[3]).toMatchObject({
    method: "browser.runtime.install",
    params: { userIntent: true },
    context: { ...project, gatewayGeneration: "generation", grantRevision: 0 },
    commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  await expect(runtime.request(project, { action: "prune" })).rejects.toThrow();
  expect(sent).toHaveLength(4);
});
test("runtime write methods cannot enable read-only or web clients", async () => {
  for (const { runtime, sent } of [
    await connect(false, true),
    await connect(true, true, "http://127.0.0.1:12345"),
  ]) {
    expect((await runtime.request(project, { action: "status" })).canManage).toBe(false);
    await expect(runtime.request(project, { action: "install" })).rejects.toThrow("FORBIDDEN");
    expect(sent).toHaveLength(3);
  }
});

test("desktop browser denials explain local permissions and only paired web suggests reapproval", async () => {
  const desktop = await connect(true);
  await expect(desktop.browser.open("about:blank")).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "没有权限执行此操作。请检查当前项目的访问权限和本机策略。",
    submissionUnknown: false,
  });
  const web = await connect(true, false, "http://127.0.0.1:12345");
  await expect(web.transport.request("session.open", {}, project)).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "没有权限执行此操作。请在桌面应用的手机与网页设置里重新批准这个浏览器。",
    submissionUnknown: false,
  });
});

test("idle preparation has its own trigger and never asserts a manual click", async () => {
  const { runtime, sent } = await connect(true, true);
  await runtime.request(project, { action: "prefetch" });
  expect(sent.at(-1)?.method).toBe("browser.runtime.install");
  expect(sent.at(-1)?.params).toEqual({ trigger: "desktopPrefetch" });
});

test("HostBrowser.call bounds TIMEOUT command.read recovery by wall-clock deadline and stops on notFound", async () => {
  const { vi } = await import("vite-plus/test");
  vi.useFakeTimers();
  try {
    // 1. Stops immediately when command.read returns notFound (does not poll 100 times).
    let reads = 0;
    const browserNotFound = browserClient();
    browserNotFound.connect({
      request: async () => ({}),
      write: async (method) => {
        if (method === "browser.session.open") {
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          reads++;
          return { admissionState: "notFound", commandId: "c1" };
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const pendingNotFound = browserNotFound.open("about:blank");
    const caughtNotFound = pendingNotFound.catch((err) => err);
    await vi.advanceTimersByTimeAsync(1000);
    const errNotFound = await caughtNotFound;
    expect(errNotFound).toBeInstanceOf(Error);
    expect(reads).toBe(1);

    // 2. Respects wall-clock recovery deadline even when command.read itself stalls past 10s.
    let stalledReads = 0;
    const browserStalled = browserClient();
    browserStalled.connect({
      request: async () => ({}),
      write: async (method) => {
        if (method === "browser.session.open") {
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          stalledReads++;
          return await new Promise(() => {});
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const pendingStalled = browserStalled.open("about:blank");
    const caughtStalled = pendingStalled.catch((err) => err);
    await vi.advanceTimersByTimeAsync(11_000);
    const errStalled = await caughtStalled;
    expect(errStalled).toBeInstanceOf(Error);
    expect(stalledReads).toBe(1);
    expect(browserStalled.hasPendingOpen).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("HostBrowser reconciles late accepted open past 10s deadline, prevents duplicate writes, and isolates owner change", async () => {
  const { vi } = await import("vite-plus/test");
  vi.useFakeTimers();
  try {
    const makeAcceptedOpen = (commandId: string) => ({
      commandId,
      method: "browser.session.open",
      admissionState: "accepted",
      submissionUnknown: false,
      state: {
        fence,
        revision: 1,
        phase: "ready" as const,
        interactive: true,
        url: "about:blank",
        control: "human" as const,
      },
    });

    // 1. Late acceptance at 10.5s: 10s foreground bound rejects, then late command.read adopts & publishes page.
    let openCommandId = "";
    let resolveLateRead: ((value: unknown) => void) | undefined;
    const publishedStates: unknown[] = [];
    const browserLate = browserClient();
    browserLate.onState = (state) => {
      if (state) publishedStates.push(state);
    };
    browserLate.connect({
      request: async () => ({}),
      write: async (method, _params, _context, commandId) => {
        if (method === "browser.session.open") {
          openCommandId = commandId ?? "";
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          return await new Promise((resolve) => {
            resolveLateRead = resolve;
          });
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const lateOpen = browserLate.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_100);
    const lateErr = await lateOpen;
    expect(lateErr).toBeInstanceOf(Error);
    expect(browserLate.hasPendingOpen).toBe(true);
    expect(browserLate.pages).toHaveLength(0);

    // At 10.5s, the surviving command.read settles with accepted page receipt.
    await vi.advanceTimersByTimeAsync(400);
    resolveLateRead?.({
      commandId: openCommandId,
      method: "browser.session.open",
      browserResult: makeAcceptedOpen(openCommandId),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserLate.hasPendingOpen).toBe(false);
    expect(browserLate.pages).toHaveLength(1);
    expect(publishedStates).toHaveLength(1);

    // 2. Single mutation across recovery: calling open() after 10s timeout reconciles original commandId via command.read.
    let openWrites = 0;
    let readCalls = 0;
    let firstCommandId = "";
    const browserReconcile = browserClient();
    browserReconcile.connect({
      request: async () => ({}),
      write: async (method, params, _context, commandId) => {
        if (method === "browser.session.open") {
          openWrites++;
          firstCommandId = commandId ?? "";
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          readCalls++;
          expect(params.commandId).toBe(firstCommandId);
          if (readCalls === 1) {
            return await new Promise(() => {});
          }
          return {
            commandId: firstCommandId,
            method: "browser.session.open",
            browserResult: makeAcceptedOpen(firstCommandId),
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const firstAttempt = browserReconcile.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await firstAttempt).toBeInstanceOf(Error);
    expect(browserReconcile.hasPendingOpen).toBe(true);

    const recovered = await browserReconcile.open("about:blank");
    expect(recovered.commandId).toBe(firstCommandId);
    expect(openWrites).toBe(1);
    expect(browserReconcile.pages).toHaveLength(1);
    expect(browserReconcile.hasPendingOpen).toBe(false);

    // 3. Owner/connection change isolation: late reply from superseded connection must be ignored.
    let staleCommandId = "";
    let resolveStaleRead: ((value: unknown) => void) | undefined;
    const stalePublished: unknown[] = [];
    const browserOwnerChange = browserClient();
    browserOwnerChange.onState = (state) => {
      if (state) stalePublished.push(state);
    };
    browserOwnerChange.connect({
      request: async () => ({}),
      write: async (method, _params, _context, commandId) => {
        if (method === "browser.session.open") {
          staleCommandId = commandId ?? "";
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          return await new Promise((resolve) => {
            resolveStaleRead = resolve;
          });
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const staleAttempt = browserOwnerChange.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await staleAttempt).toBeInstanceOf(Error);
    // Switch to a fresh transport before the stale connection's late read settles.
    browserOwnerChange.connect({
      request: async () => ({}),
      write: async () => ({}),
      close() {},
    });
    expect(browserOwnerChange.hasPendingOpen).toBe(false);
    resolveStaleRead?.({
      commandId: staleCommandId,
      method: "browser.session.open",
      browserResult: makeAcceptedOpen(staleCommandId),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserOwnerChange.pages).toHaveLength(0);
    expect(stalePublished).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});
