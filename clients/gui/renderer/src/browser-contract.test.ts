import { expect, test } from "vite-plus/test";
import { BrowserRuntime, HostBrowser } from "@areal/client";
import { connectWebSocket } from "../../packages/client/src/websocket.js";
import { candidatePreview } from "./host-browser-preview.js";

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

test("HostBrowser confirmed cleanup unblocks explicit retry with zero background polling while unconfirmed Case D stays locked", async () => {
  const { vi } = await import("vite-plus/test");
  vi.useFakeTimers();
  try {
    const makeFence = (sessionId: string, pageId: string) => ({
      page: {
        target,
        pageId,
        providerGeneration: profile.providerGeneration,
        sessionId,
      },
      controlEpoch: 1,
      pageGeneration: 1,
      documentGeneration: 1,
    });

    // 1. Confirmed cleanup (Host loopback Case 1 exact BrowserAck shape): clears pendingOpen,
    // emits 0 background command.read polls, and explicit retry opens a fresh session cleanly.
    const cleanedBrowser = browserClient();
    const cleanedPreview = candidatePreview(cleanedBrowser);
    let cleanedOpens = 0;
    let cleanedReads = 0;
    const fenceReady = makeFence(crypto.randomUUID(), crypto.randomUUID());
    cleanedBrowser.connect({
      request: async () => ({}),
      write: async (method, _params, _context, commandId) => {
        if (method === "browser.session.open") {
          cleanedOpens++;
          if (cleanedOpens === 1) {
            return {
              commandId,
              admissionState: "unknown",
              submissionUnknown: true,
              error: { code: "PROVIDER_LOST" },
              state: {
                fence: makeFence(crypto.randomUUID(), crypto.randomUUID()),
                revision: 2,
                owner: "closed",
                phase: "failed",
                cleanupConfirmed: true,
                url: "about:blank",
              },
            };
          }
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: {
              fence: fenceReady,
              revision: 1,
              owner: "agent",
              phase: "ready",
              cleanupConfirmed: false,
              url: "about:blank",
            },
          };
        }
        if (method === "command.read") {
          cleanedReads++;
          throw new Error("unexpected background command.read after confirmed cleanup");
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });

    await expect(cleanedBrowser.open("about:blank")).rejects.toThrow("Browser command failed");
    expect(cleanedBrowser.hasPendingOpen).toBe(false);
    for (let i = 0; i < 4; i++) {
      await cleanedPreview.preview({
        operation: "state",
        projectId: target.projectId,
        threadId: target.threadId,
      });
    }
    expect(cleanedReads).toBe(0);
    const reopened = await cleanedBrowser.open("about:blank");
    expect(reopened.state?.phase).toBe("ready");
    expect(cleanedOpens).toBe(2);
    expect(cleanedBrowser.pages).toHaveLength(1);

    // 2. Transport timeout -> command.read returns unknown WITH state.cleanupConfirmed=true -> unblocks retry.
    const timeoutCleanedBrowser = browserClient();
    let tcOpens = 0;
    let tcReads = 0;
    let tcFirstCmd = "";
    timeoutCleanedBrowser.connect({
      request: async () => ({}),
      write: async (method, params, _context, commandId) => {
        if (method === "browser.session.open") {
          tcOpens++;
          if (tcOpens === 1) {
            tcFirstCmd = commandId ?? "";
            throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
          }
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: {
              fence: makeFence(crypto.randomUUID(), crypto.randomUUID()),
              revision: 1,
              owner: "agent",
              phase: "ready",
              cleanupConfirmed: false,
              url: "about:blank",
            },
          };
        }
        if (method === "command.read") {
          tcReads++;
          expect(params.commandId).toBe(tcFirstCmd);
          return {
            commandId: tcFirstCmd,
            admissionState: "unknown",
            browserResult: {
              commandId: tcFirstCmd,
              admissionState: "unknown",
              submissionUnknown: true,
              error: { code: "PROVIDER_LOST" },
              state: {
                fence: makeFence(crypto.randomUUID(), crypto.randomUUID()),
                revision: 2,
                owner: "closed",
                phase: "failed",
                cleanupConfirmed: true,
                url: "about:blank",
              },
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const tcFirst = timeoutCleanedBrowser.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(200);
    expect(await tcFirst).toBeInstanceOf(Error);
    expect(tcReads).toBe(1);
    expect(timeoutCleanedBrowser.hasPendingOpen).toBe(false);
    const tcSecond = await timeoutCleanedBrowser.open("about:blank");
    expect(tcSecond.state?.phase).toBe("ready");
    expect(tcOpens).toBe(2);

    // 3. Genuinely unconfirmed Case D (unknown WITHOUT cleanupConfirmed=true):
    // automatic background state polling emits 0 command.read calls; explicit retry stays locked.
    const lockedBrowser = browserClient();
    const lockedPreview = candidatePreview(lockedBrowser);
    let lockedOpens = 0;
    let lockedReads = 0;
    let lockedCmdId = "";
    lockedBrowser.connect({
      request: async () => ({}),
      write: async (method, params, _context, commandId) => {
        if (method === "browser.session.open") {
          lockedOpens++;
          lockedCmdId = commandId ?? "";
          return {
            commandId,
            admissionState: "unknown",
            submissionUnknown: true,
            error: { code: "PROVIDER_LOST" },
          };
        }
        if (method === "command.read") {
          lockedReads++;
          expect(params.commandId).toBe(lockedCmdId);
          return {
            commandId: lockedCmdId,
            admissionState: "unknown",
            browserResult: {
              commandId: lockedCmdId,
              admissionState: "unknown",
              submissionUnknown: true,
              error: { code: "PROVIDER_LOST" },
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    await expect(lockedBrowser.open("about:blank")).rejects.toThrow("Browser command failed");
    expect(lockedBrowser.hasPendingOpen).toBe(true);
    for (let i = 0; i < 6; i++) {
      await lockedPreview.preview({
        operation: "state",
        projectId: target.projectId,
        threadId: target.threadId,
      });
    }
    expect(lockedReads).toBe(0);
    await expect(lockedBrowser.open("about:blank")).rejects.toThrow("Browser command failed");
    expect(lockedOpens).toBe(1);
    expect(lockedReads).toBe(1);
    expect(lockedBrowser.pages).toHaveLength(0);
    expect(lockedBrowser.hasPendingOpen).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("HostBrowser concurrent reconcileOpen never overwrites newer session B or rearms hasPendingOpen on same connection", async () => {
  const { vi } = await import("vite-plus/test");
  vi.useFakeTimers();
  try {
    const fenceA = {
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
    const fenceB = {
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
    const acceptedState = (commandId: string, f: typeof fenceA) => ({
      commandId,
      method: "browser.session.open",
      admissionState: "accepted",
      submissionUnknown: false,
      state: {
        fence: f,
        revision: 1,
        phase: "ready" as const,
        owner: "agent" as const,
        cleanupConfirmed: false,
        url: "about:blank",
      },
    });

    // Interleaving (a): open A -> UNKNOWN -> reconcileOpen(A) in flight -> original read accepts A
    // -> close A (cleanupConfirmed) -> open B -> late A receipt arrives on reconcileOpen(A) -> pages stays [B].
    let cmdA = "";
    const readResolversA: Array<(value: unknown) => void> = [];
    const browserA = browserClient();
    let openCountA = 0;
    browserA.connect({
      request: async () => ({}),
      write: async (method, _params, _context, commandId) => {
        if (method === "browser.session.open") {
          openCountA++;
          if (openCountA === 1) {
            cmdA = commandId ?? "";
            throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
          }
          return acceptedState(commandId ?? "", fenceB);
        }
        if (method === "command.read") {
          return await new Promise((resolve) => readResolversA.push(resolve));
        }
        if (method === "browser.close") {
          return {
            commandId,
            admissionState: "accepted",
            submissionUnknown: false,
            state: {
              fence: fenceA,
              revision: 2,
              phase: "closed",
              owner: "closed",
              cleanupConfirmed: true,
              url: "about:blank",
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });

    const openA = browserA.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await openA).toBeInstanceOf(Error);
    expect(readResolversA).toHaveLength(1);
    expect(browserA.hasPendingOpen).toBe(true);

    // Start overlapping explicit reconcileOpen calls — must join onto a single second command.read.
    const rec1 = browserA.reconcileOpen();
    const rec2 = browserA.reconcileOpen();
    expect(readResolversA).toHaveLength(2);

    // Original surviving read accepts A at 10.6s.
    await vi.advanceTimersByTimeAsync(500);
    readResolversA[0]({
      commandId: cmdA,
      method: "browser.session.open",
      browserResult: acceptedState(cmdA, fenceA),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserA.pages).toEqual([fenceA.page]);
    expect(browserA.hasPendingOpen).toBe(false);

    // Close A with cleanupConfirmed=true, then open B on the same connection & target.
    await browserA.release(fenceA);
    expect(browserA.pages).toEqual([]);
    await browserA.open("about:blank");
    expect(browserA.pages).toEqual([fenceB.page]);

    // Now deliver the outstanding reconcileOpen's valid original A receipt -> must NOT overwrite [B]!
    readResolversA[1]({
      commandId: cmdA,
      method: "browser.session.open",
      browserResult: acceptedState(cmdA, fenceA),
    });
    expect(await rec1).toBeUndefined();
    expect(await rec2).toBeUndefined();
    expect(browserA.pages).toEqual([fenceB.page]);
    expect(browserA.hasPendingOpen).toBe(false);

    // Interleaving (b): open A -> UNKNOWN -> reconcileOpen(A) in flight -> original read accepts A
    // -> second read times out -> hasPendingOpen stays false and A stays ready.
    let cmdB = "";
    const readResolversB: Array<(value: unknown) => void> = [];
    const browserB = browserClient();
    browserB.connect({
      request: async () => ({}),
      write: async (method, _params, _context, commandId) => {
        if (method === "browser.session.open") {
          cmdB = commandId ?? "";
          throw Object.assign(new Error("timed out"), { clientCode: "TIMEOUT" });
        }
        if (method === "command.read") {
          return await new Promise((resolve) => readResolversB.push(resolve));
        }
        throw new Error(`unexpected ${method}`);
      },
      close() {},
    });
    const openB1 = browserB.open("about:blank").catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await openB1).toBeInstanceOf(Error);
    expect(readResolversB).toHaveLength(1);

    const recTimeout = browserB.reconcileOpen();
    expect(readResolversB).toHaveLength(2);

    // Original read accepts A.
    await vi.advanceTimersByTimeAsync(500);
    readResolversB[0]({
      commandId: cmdB,
      method: "browser.session.open",
      browserResult: acceptedState(cmdB, fenceA),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserB.pages).toEqual([fenceA.page]);
    expect(browserB.hasPendingOpen).toBe(false);

    // Second read times out after 10s -> must NOT rearm hasPendingOpen or clobber A!
    await vi.advanceTimersByTimeAsync(10_100);
    const recResult = await recTimeout;
    expect(recResult?.commandId).toBe(cmdB);
    expect(browserB.hasPendingOpen).toBe(false);
    expect(browserB.pages).toEqual([fenceA.page]);
  } finally {
    vi.useRealTimers();
  }
});
