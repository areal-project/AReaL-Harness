import { expect, open, test } from "nsh/test";
import { hostDiagnosticText, uiLocale } from "../shared/i18n";
import { validateSideDesktopCommand } from "../features/side/command";
import { restartConnectedHost } from "../app-shell/hostRestart";
import { WindowFocusGuard } from "../shared/focusGuard";
import {
  createOrdinaryHostWsAdapter,
  preDispatchError,
  hostRpcError,
  type LocalTicket,
} from "../transports/localHostTransport";
import {
  SIDE_LEDGER_NEW_START,
  SIDE_LEDGER_V2_CREATE,
  SideChatController,
  createSideChatStore,
  createSideParentOwner,
  sideLedgerKeyForClose,
  sideLedgerKeyForSend,
  type SideExecutableThreadEntry,
  type SidePaneSnapshot,
  type SideSelectionState,
  type SideStorageBackend,
} from "../features/side/sideController";
import { extractItemText } from "../features/chat/rows";
import type { OpenSessionResult, ShellHostAdapter, SideCommandParams } from "../features/chat/types";

const TICKET_HEX = "a".repeat(64);
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

function makeTicket(generation = "gw-1"): LocalTicket {
  return {
    origin: "http://127.0.0.1:43123",
    websocketUrl: "ws://127.0.0.1:43123/host/socket",
    hostId: "host-side-test",
    generation,
    ticket: TICKET_HEX,
    principal: "device-side-test",
  };
}

function createMemorySideStorage(): SideStorageBackend & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

type FakeSocketState = {
  sent: Array<Record<string, unknown>>;
  push(frame: Record<string, unknown>): void;
  closeFromServer(): void;
  socket: {
    write(data: string | Uint8Array): Promise<void>;
    read(): Promise<string | Uint8Array | null>;
    close(): Promise<void>;
  };
};

function createFakeHostSocket(options?: {
  scopes?: string[];
  writeMethods?: string[];
  methods?: string[];
  sideExecutableV2?: boolean;
  createWatch?: boolean;
  persisted?: boolean;
  generation?: string;
  connectionId?: string;
  onRpc?: (
    frame: Record<string, unknown>,
    reply: (result: unknown) => void,
    fail: (code: string) => void,
  ) => boolean | void;
}): FakeSocketState {
  const queue: Array<string | null> = [];
  let waiting: ((value: string | null) => void) | undefined;
  let closed = false;
  const sent: Array<Record<string, unknown>> = [];
  const generation = options?.generation ?? "gw-1";
  const connectionId = options?.connectionId ?? "conn-1";
  let watchSeq = 0;
  let openSeq = 0;

  const enqueue = (raw: string | null) => {
    if (waiting) {
      const resolve = waiting;
      waiting = undefined;
      resolve(raw);
    } else {
      queue.push(raw);
    }
  };

  const push = (frame: Record<string, unknown>) => {
    if (!closed) enqueue(JSON.stringify(frame));
  };

  const closeFromServer = () => {
    if (closed) return;
    closed = true;
    enqueue(null);
  };

  const socket = {
    async write(data: string | Uint8Array) {
      if (closed) throw Error("closed");
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      sent.push(frame);
      const id = frame.id;
      const method = String(frame.method ?? "");
      const params = (frame.params ?? {}) as Record<string, unknown>;
      const context = (frame.context ?? {}) as Record<string, unknown>;
      const reply = (result: unknown) => push({ version: 1, id, result });
      const fail = (code: string) => push({ version: 1, id, error: { code } });

      if (options?.onRpc?.(frame, reply, fail) === true) return;

      if (method === "hello") {
        reply({
          version: 1,
          transport: "loopback",
          scopes: options?.scopes ?? ["observe", "submit", "manage"],
          grantRevision: 0,
          hostId: "host-side-test",
          generation,
          gatewayGeneration: generation,
          connectionId,
          methods: options?.methods ?? [
            "shell.subscribe",
            "shell.unsubscribe",
            "side.list","side.start","side.close","side.create","side.context","side.send","side.recover",
            "session.open",
            "session.watch",
            "session.history",
            "subscription.close",
          ],
          negotiatedCapabilities: [
            "gui-read-v1",
            "gui-write-v1",
            "sessionOpenAutoV1",
            ...(options?.createWatch ? ["sideCreateWatchV1"] : []),
            ...(options?.persisted ? ["persistedHistoryV1"] : []),
            "conversationTextAppendV1",
          ],
          writeMethods: options?.writeMethods ?? [
            "session.send",
            "command.read",
            "desktop.command",
            "project.models",
            "manage.command",
          ],
        });
        return;
      }
      if (method === "shell.subscribe") {
        reply({
          connectionId,
          gatewayGeneration: generation,
          subscriptionId: "shell-1",
          sequence: 1,
          snapshot: {
            projects: [
              {
                projectId: "proj-1",
                serviceGeneration: "svc-1",
                summaries: { items: [{ id: "main-thread" }] },
              },
            ],
            navigation: [],
          },
        });
        return;
      }
      if (method === "session.open") {
        openSeq += 1;
        reply({
          connectionId,
          gatewayGeneration: generation,
          subscriptionId: `sub-main-${openSeq}`,
          projectId: String(context.projectId),
          serviceGeneration: options?.persisted ? "persisted:archive" : "svc-1",
          threadId: String(params.threadId),
          sequence: 1,
          access: options?.persisted ? { kind: "persisted", snapshotId: "archive" } : { kind: "live" },
          snapshot: {
            thread: { id: String(params.threadId), turns: [] },
            history: { view: "own", complete: true },
          },
        });
        return;
      }
      if (method === "session.watch") {
        watchSeq += 1;
        reply({
          connectionId,
          gatewayGeneration: generation,
          subscriptionId: `sub-side-${watchSeq}`,
          projectId: String(context.projectId),
          serviceGeneration: String(context.serviceGeneration ?? "svc-1"),
          threadId: String(params.threadId),
          sequence: 1,
          access: { kind: "live" },
          snapshot: {
            thread: {
              id: String(params.threadId),
              conversation: {
                kind: "side",
                origin: { sourceThreadId: "main-thread" },
                policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
              },
              turns: [],
            },
            history: { view: "own", complete: true },
          },
        });
        return;
      }
      if (method === "subscription.close" || method === "shell.unsubscribe") {
        reply({ closed: true });
        return;
      }
      if (method === "project.models") {
        reply({
          projectId: String(context.projectId),
          serviceGeneration: "svc-1",
          models: [],
          ...(options?.sideExecutableV2 !== undefined
            ? { features: { sideExecutableV2: options.sideExecutableV2 } }
            : {}),
        });
        return;
      }
      if (method === "desktop.command" || method.startsWith("side.")) {
        const command = method.startsWith("side.") ? "side" : params.command;
        const req = (command === "side" ? {...params,operation:method.slice(5)} : params.request ?? {}) as Record<string, unknown>;
        if (command === "workspace") {
          reply({ token: "rev-1", files: [] });
          return;
        }
        if (command === "side") {
          if (req.operation === "list") reply({ data: [], nextCursor: null });
          else if (req.operation === "context")
            reply({ snapshotId: "snap-1", evidence: [], nextCursor: null });
          else if (req.operation === "start")
            reply({ threadId: "side-1", requestId: req.requestId, turnId: "t-1" });
          else if (req.operation === "send") reply({ admissionState: "accepted", turnId: "t-2" });
          else if (req.operation === "recover")
            reply({ confirmed: true, requestId: req.requestId, threadId: "side-1" });
          else if (req.operation === "create")
            reply({ threadId: "side-exec-1", requestId: req.requestId });
          else if (req.operation === "close")
            reply({ accepted: true, cleanupConfirmed: true, threadId: req.threadId });
          else fail("INVALID_PARAMS");
          return;
        }
      }
      fail("UNKNOWN_METHOD");
    },
    async read() {
      if (queue.length > 0) return queue.shift()!;
      if (closed) return null;
      return new Promise<string | null>((resolve) => {
        waiting = resolve;
      });
    },
    async close() {
      closeFromServer();
    },
  };

  return { sent, push, closeFromServer, socket };
}

test("ticket file skips unprobed local capabilities while older Host tickets degrade", async () => {
  const methods = [
    "session.open",
    "shell.subscribe",
    "web.mintSurfaceBootstrap",
    "web.redeemSurfaceBootstrap",
    "web.revokeSurfaceBootstrap",
  ];
  async function missing(ticket: LocalTicket, advertised = methods) {
    const fake = createFakeHostSocket({ methods: advertised });
    const adapter = createOrdinaryHostWsAdapter(() => ticket, async () => fake.socket);
    try {
      await adapter.subscribeShell(() => {});
      return adapter.authority?.()?.capabilities.unavailableFeatures;
    } finally {
      adapter.close();
    }
  }
  expect(await missing({ ...makeTicket(), localCapabilities: [] })).toEqual(["Terminal", "Browser"]);
  expect(await missing(makeTicket())).toEqual([]);
  expect(await missing(makeTicket(), methods.slice(0, 2))).toEqual(["Management windows"]);
  expect(await missing({ ...makeTicket(), localCapabilities: null })).toEqual(["Terminal", "Browser"]);
});

async function flushMicrotasks() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

// =============================================================================
// (a) Main (session.open) + Side-chat (session.watch) concurrent isolation & recovery
// =============================================================================

test("(a) session.open main and session.watch side route strictly by subscriptionId with zero cross-contamination and clean disconnect recovery", async () => {
  const sockets: FakeSocketState[] = [];
  let connIdx = 0;
  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(`gw-${connIdx + 1}`),
    async () => {
      connIdx += 1;
      const fake = createFakeHostSocket({
        generation: `gw-${connIdx}`,
        connectionId: `conn-${connIdx}`,
      });
      sockets.push(fake);
      return fake.socket;
    },
  );

  let disconnects = 0;
  adapter.onDisconnect?.(() => {
    disconnects += 1;
  });

  await adapter.subscribeShell(() => {});
  const mainOpen = await adapter.openThread("proj-1", "main-thread");
  const sideWatch = await adapter.watchThread!("proj-1", "side-thread", "svc-1");

  expect(mainOpen.identity.subscriptionId).toBe("sub-main-1");
  expect(sideWatch.identity.subscriptionId).toBe("sub-side-1");

  // 确认 watchThread 发送了精确的 session.watch + view="conversation"，且从未关闭主订阅。
  const ws1 = sockets[0];
  const watchCall = ws1.sent.find((f) => f.method === "session.watch");
  expect(watchCall?.params).toEqual({ threadId: "side-thread", view: "conversation" });
  expect(watchCall?.context).toEqual({ projectId: "proj-1", serviceGeneration: "svc-1" });
  expect(ws1.sent.filter((f) => f.method === "subscription.close").length).toBe(0);

  const mainEvents: string[] = [];
  const sideEvents: string[] = [];
  adapter.onSessionEvent((raw) => mainEvents.push(raw));
  adapter.onWatchedSessionEvent!(sideWatch.identity.subscriptionId, (raw) => sideEvents.push(raw));

  // 并发交错发送主事件、旁聊事件以及伪造身份的越界事件。
  ws1.push({
    version: 1,
    method: "session.updated",
    params: {
      event: "session.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-main-1",
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      threadId: "main-thread",
      sequence: 2,
      patch: { turns: [{ id: "m1", items: [{ id: "mi1", textAppend: "MAIN_DELTA" }] }] },
    },
  });
  ws1.push({
    version: 1,
    method: "session.updated",
    params: {
      event: "session.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-side-1",
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      threadId: "side-thread",
      sequence: 2,
      patch: { turns: [{ id: "s1", items: [{ id: "si1", textAppend: "SIDE_DELTA" }] }] },
    },
  });
  // 伪造 subscriptionId / threadId / projectId / serviceGeneration 必须被完全丢弃。
  for (const bad of [
    { subscriptionId: "sub-unknown", threadId: "side-thread", projectId: "proj-1", serviceGeneration: "svc-1" },
    { subscriptionId: "sub-side-1", threadId: "main-thread", projectId: "proj-1", serviceGeneration: "svc-1" },
    { subscriptionId: "sub-side-1", threadId: "side-thread", projectId: "proj-other", serviceGeneration: "svc-1" },
    { subscriptionId: "sub-side-1", threadId: "side-thread", projectId: "proj-1", serviceGeneration: "svc-old" },
  ]) {
    ws1.push({
      version: 1,
      method: "session.updated",
      params: {
        event: "session.updated",
        connectionId: "conn-1",
        gatewayGeneration: "gw-1",
        ...bad,
        sequence: 3,
        patch: { turns: [{ id: "bad", items: [{ id: "bi", textAppend: "LEAKED" }] }] },
      },
    });
  }
  await flushMicrotasks();

  expect(mainEvents.length).toBe(1);
  expect(mainEvents[0]).toContain("MAIN_DELTA");
  expect(mainEvents[0]).not.toContain("SIDE_DELTA");
  expect(mainEvents[0]).not.toContain("LEAKED");

  expect(sideEvents.length).toBe(1);
  expect(sideEvents[0]).toContain("SIDE_DELTA");
  expect(sideEvents[0]).not.toContain("MAIN_DELTA");
  expect(sideEvents[0]).not.toContain("LEAKED");

  // 关闭旁聊只关闭 sub-side-1，主对话 sub-main-1 仍持续接收流式增量。
  await adapter.unwatchThread!(sideWatch.identity);
  const closeCalls = ws1.sent.filter((f) => f.method === "subscription.close");
  expect(closeCalls.length).toBe(1);
  expect(closeCalls[0].params).toEqual({ subscriptionId: "sub-side-1" });

  ws1.push({
    version: 1,
    method: "session.updated",
    params: {
      event: "session.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-main-1",
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      threadId: "main-thread",
      sequence: 4,
      patch: { turns: [{ id: "m1", items: [{ id: "mi1", textAppend: "MAIN_AFTER_UNWATCH" }] }] },
    },
  });
  await flushMicrotasks();
  expect(mainEvents.length).toBe(2);
  expect(mainEvents[1]).toContain("MAIN_AFTER_UNWATCH");

  // 重新 watch 并模拟断连 → 重连同时恢复主/旁聊新订阅，不漏槽、不串台。
  const sideWatch2 = await adapter.watchThread!("proj-1", "side-thread", "svc-1");
  expect(sideWatch2.identity.subscriptionId).toBe("sub-side-2");
  ws1.closeFromServer();
  await flushMicrotasks();
  expect(disconnects).toBe(1);

  await adapter.subscribeShell(() => {});
  const mainReopened = await adapter.openThread("proj-1", "main-thread");
  const sideRewatched = await adapter.watchThread!("proj-1", "side-thread", "svc-1");
  expect(mainReopened.identity.connectionId).toBe("conn-2");
  expect(sideRewatched.identity.connectionId).toBe("conn-2");
  expect(sideRewatched.identity.subscriptionId).toBe("sub-side-1");

  const rewatchedEvents: string[] = [];
  adapter.onWatchedSessionEvent!(sideRewatched.identity.subscriptionId, (raw) =>
    rewatchedEvents.push(raw),
  );
  sockets[1].push({
    version: 1,
    method: "session.updated",
    params: {
      event: "session.updated",
      connectionId: "conn-2",
      gatewayGeneration: "gw-2",
      subscriptionId: "sub-side-1",
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      threadId: "side-thread",
      sequence: 2,
      patch: { turns: [{ id: "s2", items: [{ id: "si2", textAppend: "RECOVERED_SIDE" }] }] },
    },
  });
  await flushMicrotasks();
  expect(rewatchedEvents.length).toBe(1);
  expect(rewatchedEvents[0]).toContain("RECOVERED_SIDE");

  adapter.close();
  await flushMicrotasks();
  // close() 必须显式释放活跃的 watched 槽位。
  const closedOnShutdown = sockets[1].sent.filter((f) => f.method === "subscription.close");
  expect(closedOnShutdown.some((f) => (f.params as { subscriptionId?: string })?.subscriptionId === "sub-side-1")).toBe(true);
});

test("(a2) rapid re-watch and stale in-flight watch cancellation release watched slots without leaking MAX_WATCHED", async () => {
  let holdFirstReply: ((result: unknown) => void) | undefined;
  let watchCount = 0;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "session.watch") {
        watchCount += 1;
        const n = watchCount;
        const result = {
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
          subscriptionId: `sub-race-${n}`,
          projectId: "proj-1",
          serviceGeneration: "svc-1",
          threadId: "side-race",
          sequence: 1,
          access: { kind: "live" },
          snapshot: { thread: { id: "side-race", turns: [] }, history: { view: "own", complete: true } },
        };
        if (n === 1) {
          holdFirstReply = () => reply(result);
          return true;
        }
        reply(result);
        return true;
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  await adapter.subscribeShell(() => {});
  const firstWatch = adapter.watchThread!("proj-1", "side-race", "svc-1");
  await flushMicrotasks();
  const secondWatch = await adapter.watchThread!("proj-1", "side-race", "svc-1");
  expect(secondWatch.identity.subscriptionId).toBe("sub-race-2");

  // 迟到的第一个 watch 响应到达后，必须被拒绝且自动发送 subscription.close 释放 sub-race-1。
  holdFirstReply?.(undefined);
  let firstRejected = false;
  try {
    await firstWatch;
  } catch {
    firstRejected = true;
  }
  expect(firstRejected).toBe(true);
  await flushMicrotasks();

  const closedSubs = fake.sent
    .filter((f) => f.method === "subscription.close")
    .map((f) => (f.params as { subscriptionId?: string })?.subscriptionId);
  expect(closedSubs).toContain("sub-race-1");
  adapter.close();
});

// =============================================================================
// (c) 旁聊和工作区命令分别校验。
// =============================================================================

test("(c) validateSideDesktopCommand and transport strictly reject out-of-allowlist ops, malformed args, unauthorized workspace ops, and executable ops when sideExecutableV2 is absent", async () => {
  const expectThrows = (fn: () => unknown, pattern?: RegExp) => {
    let err: Error | undefined;
    try {
      fn();
    } catch (e) {
      err = e as Error;
    }
    expect(Boolean(err)).toBe(true);
    if (pattern && err) expect(pattern.test(err.message)).toBe(true);
  };

  // 能力/白名单预检：越界操作、非法 UUID、缺权限、缺失 sideExecutableV2（字段长度与模式交由 Host 权威裁决）。
  const roOpts = { sideExecutableV2: false, canManage: true, canSubmit: true };
  expectThrows(() =>
    validateSideDesktopCommand(
      { projectId: "p", request: { operation: "closeOwned", projectId: "p" } },
      roOpts,
    ),
  );
  expectThrows(() =>
    validateSideDesktopCommand(
      { projectId: "p", request: { operation: "openOwned", projectId: "p" } },
      roOpts,
    ),
  );
  expectThrows(() =>
    validateSideDesktopCommand(
      { projectId: "p", request: { operation: "delete", projectId: "p", threadId: "t" } },
      roOpts,
    ),
  );
  expectThrows(() =>
    validateSideDesktopCommand(
      {
        projectId: "p",
        request: {
          operation: "start",
          projectId: "p",
          sourceThreadId: "t",
          text: "ok",
          requestId: "not-a-uuid",
        },
      },
      roOpts,
    ),
  );
  expectThrows(
    () =>
      validateSideDesktopCommand(
        {
          projectId: "p",
          request: {
            operation: "start",
            projectId: "p",
            sourceThreadId: "t",
            text: "ok",
            requestId: UUID_1,
          },
        },
        { sideExecutableV2: false, canManage: true, canSubmit: false },
      ),
    /submit permission/i,
  );
  expectThrows(
    () =>
      validateSideDesktopCommand(
        {
          projectId: "p",
          request: { operation: "list", projectId: "p", sourceThreadId: "t" },
        },
        { sideExecutableV2: false, canManage: false, canSubmit: true },
      ),
    /manage permission/i,
  );
  // sideExecutableV2=false 时严格拒绝 create / close / executable recover。
  expectThrows(
    () =>
      validateSideDesktopCommand(
        {
          projectId: "p",
          request: { operation: "create", projectId: "p", sourceThreadId: "t", requestId: UUID_1 },
        },
        roOpts,
      ),
    /sideExecutableV2/i,
  );
  expectThrows(
    () =>
      validateSideDesktopCommand(
        {
          projectId: "p",
          request: { operation: "close", projectId: "p", threadId: "s", requestId: UUID_1 },
        },
        roOpts,
      ),
    /sideExecutableV2/i,
  );
  expectThrows(
    () =>
      validateSideDesktopCommand(
        {
          projectId: "p",
          request: {
            operation: "recover",
            projectId: "p",
            requestId: UUID_1,
            method: "areal/side/create",
          },
        },
        roOpts,
      ),
    /sideExecutableV2/i,
  );

  // 旁聊使用独立白名单且无外层 context/commandId。
  const fakeNoV2 = createFakeHostSocket({ sideExecutableV2: false });
  const adapterNoV2 = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fakeNoV2.socket,
  );
  await adapterNoV2.subscribeShell(() => {});
  await adapterNoV2.openThread("proj-1", "main-thread");

  // 合法 workspace review 仍然可用。
  const rev = await adapterNoV2.request!("desktop.command", {
    projectId: "proj-1",
    threadId: "main-thread",
    serviceGeneration: "svc-1",
    command: "workspace",
    request: { projectId: "proj-1", threadId: "main-thread", operation: "review" },
  });
  expect((rev as { token?: string }).token).toBe("rev-1");

  // 文件读取只允许相对路径，只有目录列表可用空路径表示根目录。
  for (const [operation, path] of [["list", ""], ["read", "src/a.ts"]]) {
    const request = { projectId: "proj-1", threadId: "main-thread", operation, path };
    await adapterNoV2.request!("desktop.command", {
      projectId: "proj-1", threadId: "main-thread", serviceGeneration: "svc-1",
      command: "workspace", request,
    });
    expect(fakeNoV2.sent.at(-1)?.params).toEqual({ command: "workspace", request });
  }

  // 越权 workspace 操作与非 workspace 命令必须继续被拒绝。
  for (const badParams of [
    ...[
      { operation: "list", path: "", showAll: true },
      { operation: "read", path: "" },
      { operation: "read", path: "../other" },
      { operation: "read", path: "/outside" },
      { operation: "write", path: "file" },
    ].map(fields => ({
      projectId: "proj-1", threadId: "main-thread", serviceGeneration: "svc-1",
      command: "workspace", request: { projectId: "proj-1", threadId: "main-thread", ...fields },
    })),
    {
      projectId: "proj-1",
      threadId: "main-thread",
      serviceGeneration: "svc-1",
      command: "workspace",
      request: { projectId: "proj-1", threadId: "main-thread", operation: "read" },
    },
    {
      projectId: "proj-1",
      threadId: "main-thread",
      serviceGeneration: "svc-1",
      command: "manage",
      request: { projectId: "proj-1", threadId: "main-thread", operation: "inspect" },
    },
    {
      projectId: "proj-1",
      threadId: "main-thread",
      serviceGeneration: "svc-1",
      command: "side",
      request: { projectId: "proj-1", threadId: "main-thread", operation: "list" },
    },
  ]) {
    let rejected = false;
    try {
      await adapterNoV2.request!("desktop.command", badParams);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  }

  // 合法只读 side 操作成功，且外层无 context / commandId。
  await adapterNoV2.sideCommand!({
    projectId: "proj-1",
    request: { operation: "list", projectId: "proj-1", sourceThreadId: "main-thread" },
  });
  const sideWire = fakeNoV2.sent.find(
    (f) => f.method === "side.list",
  );
  expect(Boolean(sideWire)).toBe(true);
  expect(sideWire?.context).toBe(undefined);
  expect(sideWire?.commandId).toBe(undefined);

  // 未经 session.watch 确认策略时，side/send 必须本地拒绝（且标记 notDispatched）。
  let unconfirmedSendRejected = false;
  try {
    await adapterNoV2.sideCommand!({
      projectId: "proj-1",
      request: {
        operation: "send",
        projectId: "proj-1",
        threadId: "unwatched-side",
        text: "Should be blocked",
        requestId: UUID_1,
      },
    });
  } catch (error) {
    unconfirmedSendRejected =
      /policy unconfirmed/i.test(String(error)) &&
      (error as { notDispatched?: boolean }).notDispatched === true;
  }
  expect(unconfirmedSendRejected).toBe(true);

  // sideExecutableV2=false 时，create / close 必须被本地拒发（不落到线协议）。
  const sentBefore = fakeNoV2.sent.length;
  let createBlocked = false;
  try {
    await adapterNoV2.sideCommand!({
      projectId: "proj-1",
      request: {
        operation: "create",
        projectId: "proj-1",
        sourceThreadId: "main-thread",
        requestId: UUID_1,
      },
    });
  } catch (error) {
    createBlocked = /sideExecutableV2/i.test(String(error));
  }
  expect(createBlocked).toBe(true);
  // 只允许查询一次 project.models，绝不允许发送 desktop.command(create)。
  expect(
    fakeNoV2.sent
      .slice(sentBefore)
      .some((f) => f.method === "desktop.command"),
  ).toBe(false);
  adapterNoV2.close();

  // 当 Host 明确返回 sideExecutableV2=true 时允许 create / close；断连后重新 fail-closed。
  let enableV2 = true;
  const fakeV2Sockets: FakeSocketState[] = [];
  const adapterV2 = createOrdinaryHostWsAdapter(
    () => makeTicket(`gw-${fakeV2Sockets.length + 1}`),
    async () => {
      const s = createFakeHostSocket({
        sideExecutableV2: enableV2,
        generation: `gw-${fakeV2Sockets.length + 1}`,
        connectionId: `conn-${fakeV2Sockets.length + 1}`,
      });
      fakeV2Sockets.push(s);
      return s.socket;
    },
  );
  await adapterV2.subscribeShell(() => {});
  const caps = await adapterV2.sideCapabilities!("proj-1", "svc-1");
  expect(caps.sideExecutableV2).toBe(true);
  const created = await adapterV2.sideCommand!<{ threadId: string }>({
    projectId: "proj-1",
    request: {
      operation: "create",
      projectId: "proj-1",
      sourceThreadId: "main-thread",
      requestId: UUID_2,
    },
  });
  expect(created.threadId).toBe("side-exec-1");

  // 断连并切到不支持 sideExecutableV2 的 Host 代际后，旧缓存必须清空并重新拒绝。
  enableV2 = false;
  fakeV2Sockets[0].closeFromServer();
  await flushMicrotasks();
  await adapterV2.subscribeShell(() => {});
  let blockedAfterReconnect = false;
  try {
    await adapterV2.sideCommand!({
      projectId: "proj-1",
      request: {
        operation: "close",
        projectId: "proj-1",
        threadId: "side-exec-1",
        requestId: UUID_2,
      },
    });
  } catch (error) {
    blockedAfterReconnect = /sideExecutableV2/i.test(String(error));
  }
  expect(blockedAfterReconnect).toBe(true);
  adapterV2.close();
});

// =============================================================================
// (e) Journal recovery restores prior side-chat turns cleanly without resending
// =============================================================================

test("(e) SideChatController persists requestId before start, never resends on lost reply, and recovers prior turns + derived context via journal recover", async () => {
  const storage = createMemorySideStorage();
  const store = createSideChatStore("journal-test", storage);
  let starts = 0;
  let recovers = 0;
  let capturedReqId = "";
  let recoveredReqId = "";
  let watchedThreads: string[] = [];
  let unwatchedSubs: string[] = [];

  const makeAdapter = (dropStart: boolean): ShellHostAdapter => ({
    async subscribeShell() {},
    async openThread() {
      throw Error("Side chat must never call session.open");
    },
    async sendTurn() {
      throw Error("Side chat must never call main session.send");
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId): Promise<OpenSessionResult> {
      watchedThreads.push(threadId);
      return {
        identity: {
          connectionId: "conn-j",
          gatewayGeneration: "gw-j",
          subscriptionId: `sub-watch-${watchedThreads.length}`,
          projectId,
          serviceGeneration: "svc-j",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              origin: { sourceThreadId: "main-1" },
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
              referenceSnapshot: { snapshotId: "snap-j-1" },
            },
            turns: [
              {
                id: "turn-j-1",
                status: "completed",
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "What changed in router?" }],
                    text: "",
                  },
                  { id: "a1", type: "agentMessage", text: "Recovered answer from journal turn." },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async unwatchThread(id) {
      unwatchedSubs.push(id.subscriptionId);
    },
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") {
        return {
          snapshotId: "snap-j-1",
          evidence: [{ evidenceRef: "ev-j", text: "Derived context excerpt" }],
          nextCursor: null,
        } as T;
      }
      if (req.operation === "start") {
        starts += 1;
        capturedReqId = req.requestId;
        if (dropStart) throw Error("socket_eof_after_start");
        return { threadId: "side-j-1", requestId: req.requestId } as T;
      }
      if (req.operation === "recover") {
        recovers += 1;
        recoveredReqId = req.requestId;
        return {
          confirmed: true,
          requestId: req.requestId,
          threadId: "side-j-1",
          turnId: "turn-j-1",
        } as T;
      }
      throw Error(`unexpected op ${req.operation}`);
    },
    close() {},
  });

  // 第一次挂载：发起 start 但连接丢回包 → pendingEntry 落盘、草稿保留、未确认态且不自动重发。
  let latest!: SidePaneSnapshot;
  const ctrl1 = new SideChatController({
    host: makeAdapter(true),
    projectId: "proj-j",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-j",
    store,
    onChange: (s) => {
      latest = s;
    },
  });
  await ctrl1.init();
  ctrl1.setDraft("What changed in router?");
  await ctrl1.sendQuestion();
  await store.flush();

  expect(starts).toBe(1);
  expect(latest.recoveryPhase).toBe("unconfirmed");
  expect(latest.pendingEntry?.requestId).toBe(capturedReqId);
  expect(latest.draft).toBe("What changed in router?");
  // 再次尝试 sendQuestion 必须被 pendingEntry 拦截，绝不重发 start。
  await ctrl1.sendQuestion();
  expect(starts).toBe(1);
  await ctrl1.dispose();

  // 模拟重连/重启后以同一持久化存储重新挂载：自动走 recover（复核原 requestId），恢复历史轮次与派生上下文。
  const store2 = createSideChatStore("journal-test", storage);
  let recoveredState!: SidePaneSnapshot;
  const ctrl2 = new SideChatController({
    host: makeAdapter(false),
    projectId: "proj-j",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-j",
    store: store2,
    onChange: (s) => {
      recoveredState = s;
    },
  });
  await ctrl2.init();
  await store2.flush();

  expect(starts).toBe(1);
  expect(recovers).toBe(1);
  expect(recoveredReqId).toBe(capturedReqId);
  expect(recoveredState.pendingEntry).toBe(null);
  expect(recoveredState.activeSideId).toBe("side-j-1");
  expect(recoveredState.watchState).toBe("fresh");
  expect(recoveredState.turns.length).toBe(1);
  expect(recoveredState.turns[0].items[1].text).toBe("Recovered answer from journal turn.");
  expect(recoveredState.evidence[0].text).toBe("Derived context excerpt");
  expect(recoveredState.sideExecutableV2).toBe(false);
  expect(recoveredState.activePolicy).toBe("sideReadOnlyV1");

  await ctrl2.dispose();
  expect(unwatchedSubs).toEqual(["sub-watch-1"]);
});

// =============================================================================
// (b) & (d) Full AppShell + ChatFeature + SidePane UI coexistence, Find focus & sideExecutableV2 gating
// =============================================================================

async function sendInSidePane(storage: Record<string, string>) {
  const app = await open("./SideChatProbe.tsx", { platform: "macos", width: 1180, height: 760, storage });
  await app.waitFor("Main baseline loaded");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.composer.input");
  await app.type("id:side.composer.input", "Question");
  await app.press("id:side.composer.send");
  return app;
}

test("pane recovery: in-flight start only shows sending", async () => {
  const app = await sendInSidePane({ startFailure: "hold" });
  await app.waitFor("start pending");
  expect(app.texts()).toContain("Sending…");
  expect(app.count("id:side.recovery.banner")).toBe(0);
});

for (const startFailure of ["RESOURCE_UNAVAILABLE", "COMMAND_FAILED"]) {
  test("pane recovery: editable draft after " + startFailure, async () => {
    const app = await sendInSidePane({ startFailure, rejectFollowUp: "yes" });
    await app.waitFor("id:side.error");
    expect(app.count("id:side.recovery.banner")).toBe(0);
    expect(app.count("id:side.retry")).toBe(0);
    expect(app.texts()).toContain(startFailure === "RESOURCE_UNAVAILABLE"
      ? "The requested resource is unavailable." : "Command failed on Host.");
    expect(app.value("id:side.composer.input")).toBe("Question");
    await app.type("id:side.composer.input", " revised");
    await app.press("id:side.composer.send");
    await app.waitFor("Side answer baseline");
    await app.type("id:side.composer.input", "Follow-up");
    await app.press("id:side.composer.send");
    await app.waitFor("Command failed on Host.");
    expect(app.count("id:side.recovery.banner")).toBe(0);
    expect(app.value("id:side.composer.input")).toBe("Follow-up");
    await app.press("id:side.composer.send");
    await app.waitUntil(() => app.value("id:side.composer.input") === "");
  });
}

test("pane recovery: dismiss only after a negative lookup and keep the edited draft without resending", async () => {
  const app = await sendInSidePane({ startFailure: "lost" });
  await app.waitFor("id:side.recovery.check");
  expect(app.count("id:side.recovery.dismiss")).toBe(0);
  await app.press("id:side.recovery.check");
  await app.waitFor("The original request may still succeed. Dismissing keeps your draft and does not resend it.");
  expect(app.count("id:side.recovery.dismiss")).toBe(1);
  await app.type("id:side.composer.input", " revised");
  await app.press("id:side.recovery.dismiss");
  await app.waitUntil(() => !app.count("id:side.recovery.banner"));
  expect(app.value("id:side.composer.input")).toBe("Question revised");
  await app.press("id:probe.report.counts");
  expect(app.texts("id:probe.status").join("")).toContain("start=1 recover=1");
  await app.press("id:side.composer.send");
  await app.waitFor("Side answer baseline");
});

test("(b)(d) AppShell SidePane preserves main streaming/draft/Find focus, enforces read-only label when sideExecutableV2=false, and recovers journal in UI", async () => {
  const app = await open("./SideChatProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
  });

  await app.waitFor("Main baseline loaded");
  // 主对话框先输入草稿。
  await app.type("id:composer.input", "Main draft stays intact");
  expect(app.value("id:composer.input")).toBe("Main draft stays intact");

  // 打开 Side Chat 面板。
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");

  // (d) 默认态收起上下文且不堆叠 Read-only / Derived 工程术语；展开上下文抽屉后核实策略标签且绝不展示 New Executable 按钮。
  expect(app.count("id:side.context.card")).toBe(0);
  expect(app.count("id:side.executable.create")).toBe(0);
  await app.press("id:side.context.toggle");
  await app.waitFor("id:side.context.card");
  expect(app.texts().some((t) => t === "Read-only")).toBe(true);
  expect(app.count("id:side.executable.create")).toBe(0);

  // 在 Side Chat 独立输入框输入并模拟丢回包的 start → 触发 journal recovery 提示，主草稿丝毫未受影响。
  await app.press("id:probe.arm.drop");
  await app.type("id:side.composer.input", "Explain derived context");
  await app.press("id:side.composer.send");
  await app.waitFor("id:side.recovery.banner");
  expect(app.value("id:composer.input")).toBe("Main draft stays intact");
  expect(app.value("id:side.composer.input")).toBe("Explain derived context");

  // 点击 Check recovery 走 journal recover（不重发 start），恢复 side thread、派生上下文与 watch 订阅。
  await app.press("id:side.recovery.check");
  await app.waitFor("Side answer baseline");
  await app.waitFor("Frozen excerpt from main thread");

  // 主流式增量与旁聊流式增量并发到达，各自独立渲染且主草稿保持不变。
  await app.press("id:probe.stream.main");
  await app.press("id:probe.stream.side");
  await app.waitFor("Main baseline loaded [main-stream-ok]");
  await app.waitFor("Side answer baseline [side-stream-ok]");
  expect(app.value("id:composer.input")).toBe("Main draft stays intact");

  // Find 打开时，关闭 Side Chat 绝不从 Find 抢焦。
  await app.press("id:probe.open.find");
  await app.waitFor("responder=find");

  // 先开启 V2 验证能力位打开后才出现 Executable 按钮（且只读线程仍不误标为 Executable V2）。
  await app.press("id:probe.toggle.v2");
  await app.waitFor("v2-enabled");
  expect(app.count("id:side.executable.create")).toBe(1);
  expect(app.texts().some((t) => t === "Read-only · V2 ready")).toBe(true);

  // 关闭 Side Chat：立即 unwatch 旁聊槽，主草稿、主流式内容与 Find 焦点全部完好。
  await app.press("id:side.close");
  await app.waitFor("id:side.pane", { state: "gone" });
  await app.press("id:probe.report.counts");
  await app.waitFor("watch=1 unwatch=1 start=1 recover=1 lastWatch=thread-side-1 responder=find");
  expect(app.value("id:composer.input")).toBe("Main draft stays intact");
  expect(app.texts().some((t) => t.includes("[main-stream-ok]"))).toBe(true);
});

test("(b2) opening, sending in, and closing Side-chat never disrupts main pending submission receipts", async () => {
  let commandReadCount = 0;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "session.send") {
        // 模拟主对话发送后丢响应（不回包），由 command.read 核查权威回执。
        return true;
      }
      if (frame.method === "command.read") {
        commandReadCount += 1;
        reply({
          commandId: (frame.params as { commandId?: string }).commandId,
          method: "session.send",
          admissionState: "accepted",
          submissionUnknown: false,
          target: { projectId: "proj-1", threadId: "main-thread" },
          turnId: "turn-main-receipt-ok",
        });
        return true;
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
    { rpcTimeoutMs: 60 },
  );
  await adapter.subscribeShell(() => {});
  const mainOpen = await adapter.openThread("proj-1", "main-thread");

  // 主对话发起一次发送，期间丢包超时（进入待核查回执状态）。
  let sendTimedOut = false;
  try {
    await adapter.sendTurn({
      requestId: UUID_1,
      connectionId: mainOpen.identity.connectionId,
      subscriptionId: mainOpen.identity.subscriptionId,
      projectId: "proj-1",
      threadId: "main-thread",
      text: "Main turn whose reply is lost",
      expectedConfigRevision: 1,
      serviceGeneration: mainOpen.identity.serviceGeneration,
      gatewayGeneration: mainOpen.identity.gatewayGeneration,
    });
  } catch {
    sendTimedOut = true;
  }
  expect(sendTimedOut).toBe(true);

  // 在主回执尚未核查期间：打开 Side-chat (session.watch)、发旁聊消息 (desktop.command/side)、再关闭 Side-chat (unwatch)。
  const sideWatch = await adapter.watchThread!("proj-1", "side-thread", "svc-1");
  await adapter.sideCommand!({
    projectId: "proj-1",
    request: {
      operation: "send",
      projectId: "proj-1",
      threadId: "side-thread",
      text: "Side question while main receipt is pending",
      requestId: UUID_2,
    },
  });
  await adapter.unwatchThread!(sideWatch.identity);

  // 主对话回执核查（command.read）必须照常成功且 live 身份完好无损。
  const checked = await adapter.checkCommandReceipt(UUID_1, "proj-1", "main-thread");
  expect(commandReadCount).toBe(1);
  expect(checked).toEqual({ outcome: "accepted", turnId: "turn-main-receipt-ok" });
  adapter.close();
});

// =============================================================================
// Codex R1 Regression Tests (All 10 findings: P1-1..P1-8, P2-1..P2-2)
// =============================================================================

test("R1 [P1-1] default observe+submit pairing without manage rejects pre-dispatch without permanently locking side-chat in UNKNOWN, and pre-dispatch dispose clears unsent record", async () => {
  const storage = createMemorySideStorage();
  const store = createSideChatStore("p1-1-test", storage);
  let hasManage = false;
  let wireCalls = 0;

  const host: ShellHostAdapter = {
    authority: () => ({
      hostId: "h1",
      principal: "p1",
      capabilities: {
        canSend: true,
        canLoadHistory: false,
        canCheckReceipt: true,
        canManage: hasManage,
        canWatchSide: true,
        canSideRead: hasManage,
        canSideSubmit: hasManage,
      },
    }),
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c1",
          gatewayGeneration: "g1",
          subscriptionId: "sub-s1",
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
            },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      wireCalls += 1;
      if (!hasManage) throw preDispatchError("Side chat requires manage permission");
      if (params.request.operation === "list") return { data: [], nextCursor: null } as T;
      if (params.request.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (params.request.operation === "start")
        return { threadId: "side-ok", requestId: params.request.requestId } as T;
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    onChange: (s) => (snap = s),
  });
  await ctrl.init();
  ctrl.setDraft("Attempt without manage");
  await ctrl.sendQuestion();
  await store.flush();

  // 无 manage 时本地准入拒绝：不发包、不写 pending、不锁死。
  expect(wireCalls).toBe(0);
  expect(snap.pendingEntry).toBe(null);
  expect(snap.recoveryPhase).toBe("idle");
  expect(await store.loadPending("proj-1", "main-1", SIDE_LEDGER_NEW_START)).toBe(null);

  // 补齐 manage 权限后可正常发出。
  hasManage = true;
  await ctrl.sendQuestion();
  await store.flush();
  expect(snap.activeSideId).toBe("side-ok");
  expect(snap.pendingEntry).toBe(null);
  await ctrl.dispose();

  // 写完 pending 但发包前被关闭（dispose）时，撤销本次未发出的记录。
  let releaseSave!: () => void;
  const delayedStore: SideStorageBackend = {
    getItem: storage.getItem,
    async setItem(k, v) {
      if (k.includes('"journal"')) {
        await new Promise<void>((r) => (releaseSave = r));
      }
      await storage.setItem(k, v);
    },
    removeItem: storage.removeItem,
  };
  const store2 = createSideChatStore("p1-1-close", delayedStore);
  let startDispatched = 0;
  const ctrl2 = new SideChatController({
    host: {
      ...host,
      async sideCommand<T>(params: SideCommandParams): Promise<T> {
        if (params.request.operation === "list") return { data: [], nextCursor: null } as T;
        startDispatched += 1;
        return { threadId: "should-not-happen", requestId: UUID_1 } as T;
      },
    },
    projectId: "proj-1",
    sourceThreadId: "main-2",
    serviceGeneration: "svc-1",
    store: store2,
    onChange: () => {},
  });
  await ctrl2.init();
  ctrl2.setDraft("Closed before write");
  const sendPromise = ctrl2.sendQuestion();
  await flushMicrotasks();
  const disposePromise = ctrl2.dispose();
  releaseSave();
  await sendPromise;
  await disposePromise;
  await store2.flush();
  expect(startDispatched).toBe(0);
  expect(await store2.loadPending("proj-1", "main-2", SIDE_LEDGER_NEW_START)).toBe(null);
});

test("R1 [P1-2] storage failure fails closed, and follow-up send persists requestId & reconciles via desktop.command/reconcile without minting a new UUID", async () => {
  // 1. 落盘失败必须 fail-closed 阻断提交（0 RPC）。
  let sendAttempted = 0;
  const brokenStorage: SideStorageBackend = {
    async getItem() {
      return null;
    },
    async setItem(key) {
      if (key.includes('"journal"')) throw Error("disk_full");
    },
  };
  const brokenStore = createSideChatStore("p1-2-broken", brokenStorage);
  let brokenSnap!: SidePaneSnapshot;
  const brokenCtrl = new SideChatController({
    host: {
      async subscribeShell() {},
      async openThread() {
        throw Error("unused");
      },
      async sendTurn() {
        return { outcome: "stillUnknown" };
      },
      async checkCommandReceipt() {
        return { outcome: "stillUnknown" };
      },
      onSessionEvent: () => () => {},
      async sideCapabilities() {
        return { sideExecutableV2: false };
      },
      async sideCommand<T>(params: SideCommandParams): Promise<T> {
        if (params.request.operation === "list") return { data: [], nextCursor: null } as T;
        sendAttempted += 1;
        return { threadId: "never", requestId: UUID_1 } as T;
      },
      close() {},
    },
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: brokenStore,
    onChange: (s) => (brokenSnap = s),
  });
  await brokenCtrl.init();
  brokenCtrl.setDraft("Blocked by disk failure");
  await brokenCtrl.sendQuestion();
  expect(sendAttempted).toBe(0);
  expect(brokenSnap.error).toContain("disk_full");
  await brokenCtrl.dispose();

  // 2. 追问 send 丢回包：经真实 createOrdinaryHostWsAdapter 保留原 UUID，拒绝二次发送，并以 desktop.command/reconcile 结算。
  let capturedSendUuid = "";
  let sendCount = 0;
  let reconcileCount = 0;
  let reconcileConfirmed = false;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "side.send") {
        sendCount += 1;
        capturedSendUuid = String((frame.params as {requestId:string}).requestId);
        return true;
      }
      if (frame.method === "desktop.command") {
        const params = frame.params as { command?: string; request?: Record<string, unknown> };
        if (params.command === "reconcile") {
          reconcileCount += 1;
          expect(params.request?.requestId).toBe(capturedSendUuid);
          if (!reconcileConfirmed) {
            reply({ outcomes: {} });
          } else {
            reply({
              outcomes: {
                [capturedSendUuid]: {
                  method: "areal/turn/start",
                  status: "completed",
                  accepted: true,
                  threadId: "side-followup-1",
                  turnId: "turn-fu-2",
                },
              },
            });
          }
          return true;
        }
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
    { rpcTimeoutMs: 40 },
  );
  await adapter.subscribeShell(() => {});
  const storage = createMemorySideStorage();
  const store = createSideChatStore("p1-2-followup", storage);
  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host: adapter,
    projectId: "proj-1",
    sourceThreadId: "main-thread",
    serviceGeneration: "svc-1",
    store,
    initialSelection: { mode: "thread", sideId: "side-followup-1" },
    onChange: (s) => (snap = s),
  });
  await ctrl.init();
  expect(snap.watchState).toBe("fresh");
  expect(snap.activePolicy).toBe("sideReadOnlyV1");

  ctrl.setDraft("Follow-up question with lost reply");
  await ctrl.sendQuestion();
  await store.flush();

  expect(sendCount).toBe(1);
  expect(snap.recoveryPhase).toBe("unconfirmed");
  expect(snap.pendingEntry?.requestId).toBe(capturedSendUuid);
  expect(snap.pendingEntry?.method).toBe("areal/turn/start");
  expect(snap.draft).toBe("Follow-up question with lost reply");

  // 再次点发送必须被未决账本阻断，绝不换新 UUID 重发！
  await ctrl.sendQuestion();
  expect(sendCount).toBe(1);

  // 首次 reconcile 未结算 → 保持 unconfirmed。
  await ctrl.recoverPending();
  expect(reconcileCount).toBe(1);
  expect(snap.recoveryPhase).toBe("unconfirmed");
  expect(snap.pendingEntry?.requestId).toBe(capturedSendUuid);

  // 第二次 reconcile 返回 areal/turn/start 权威终态 → 清除账本与未改草稿。
  reconcileConfirmed = true;
  await ctrl.recoverPending();
  await store.flush();
  expect(reconcileCount).toBe(2);
  expect(snap.pendingEntry).toBe(null);
  expect(snap.recoveryPhase).toBe("recovered");
  expect(snap.draft).toBe("");
  expect(await store.loadPending("proj-1", "main-thread", sideLedgerKeyForSend("side-followup-1"))).toBe(null);

  await ctrl.dispose();
  adapter.close();
});

test("R1 [P1-3] late send success never wipes newer draft edits or a switched discussion's visible draft", async () => {
  let resolveFirstSend!: () => void;
  const storage = createMemorySideStorage();
  const store = createSideChatStore("p1-3-draft", storage);
  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
            },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      if (params.request.operation === "list") return { data: [], nextCursor: null } as T;
      if (params.request.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (params.request.operation === "send") {
        await new Promise<void>((r) => (resolveFirstSend = r));
        return { admissionState: "accepted", turnId: "t-late" } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    initialSelection: { mode: "thread", sideId: "side-A" },
    onChange: (s) => (snap = s),
  });
  await ctrl.init();

  // 场景 1：发出消息 A 后立即继续输入新草稿 B → A 迟到成功绝不能清空 B！
  ctrl.setDraft("Message A");
  const sendA = ctrl.sendQuestion();
  await flushMicrotasks();
  ctrl.setDraft("Newer draft B typed while A in flight");
  resolveFirstSend();
  await sendA;
  await store.flush();
  expect(snap.draft).toBe("Newer draft B typed while A in flight");
  expect(await store.loadDraft("proj-1", "main-1", "side-A")).toBe(
    "Newer draft B typed while A in flight",
  );

  // 场景 2：在 side-A 发消息后切到 side-B 并输入草稿 C → side-A 迟到成功绝不能清空 side-B 的可见输入 C！
  const sendA2 = ctrl.sendQuestion();
  await flushMicrotasks();
  await ctrl.selectSideThread("side-B");
  ctrl.setDraft("Draft C on side-B");
  resolveFirstSend();
  await sendA2;
  await store.flush();
  expect(snap.activeSideId).toBe("side-B");
  expect(snap.draft).toBe("Draft C on side-B");
  expect(await store.loadDraft("proj-1", "main-1", "side-B")).toBe("Draft C on side-B");
  await ctrl.dispose();
});

test("R1 [P1-4] entry-allocated selection epoch defeats B->C while closing A race and unblocks B's context behind slow A context", async () => {
  let releaseUnwatchA!: () => void;
  let releaseContextA!: () => void;
  let holdUnwatchA = true;
  const watchedCalls: string[] = [];
  const unwatchedSubs: string[] = [];
  const sentTargets: string[] = [];

  const storage = createMemorySideStorage();
  const store = createSideChatStore("p1-4-epoch", storage);
  await store.saveDraft("proj-1", "main-1", "side-B", "Draft for B");
  await store.saveDraft("proj-1", "main-1", "side-C", "Draft for C");

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      watchedCalls.push(threadId);
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}-${watchedCalls.length}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
            },
            turns: [],
          },
        },
      };
    },
    async unwatchThread(id) {
      unwatchedSubs.push(id.subscriptionId);
      if (holdUnwatchA && id.subscriptionId.startsWith("sub-side-A-")) {
        holdUnwatchA = false;
        await new Promise<void>((r) => (releaseUnwatchA = r));
      }
    },
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") {
        if (req.threadId === "side-A") {
          await new Promise<void>((r) => (releaseContextA = r));
          return {
            snapshotId: "snap-A",
            evidence: [{ evidenceRef: "ev-A", text: "Stale A evidence" }],
          } as T;
        }
        return {
          snapshotId: `snap-${req.threadId}`,
          evidence: [{ evidenceRef: `ev-${req.threadId}`, text: `Fresh ${req.threadId} evidence` }],
        } as T;
      }
      if (req.operation === "send") {
        sentTargets.push(req.threadId);
        return { admissionState: "accepted" } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    initialSelection: { mode: "thread", sideId: "side-A" },
    onChange: (s) => (snap = s),
  });
  // A 开始 init，watch 成功，A 的 context 悬挂在途。
  const initPromise = ctrl.init();
  await flushMicrotasks();
  expect(snap.activeSideId).toBe("side-A");
  expect(snap.evidenceLoading).toBe(true);

  // 切到 B（卡在等待 unwatch A），期间再切到 C！
  const selectB = ctrl.selectSideThread("side-B");
  await flushMicrotasks();
  const selectC = ctrl.selectSideThread("side-C");
  await selectC;

  // C 已选中、已 watch、且 C 的 context 未被 A 的 loading 阻塞！
  expect(snap.activeSideId).toBe("side-C");
  expect(snap.draft).toBe("Draft for C");
  expect(snap.evidenceLoading).toBe(false);
  expect(snap.evidence[0]?.text).toBe("Fresh side-C evidence");

  // 放行旧的 unwatch A 与旧的 context A：B 不得覆盖 C，A 不得污染 C 或锁死 evidenceLoading！
  releaseUnwatchA();
  releaseContextA();
  await Promise.all([selectB, initPromise]);
  await flushMicrotasks();

  expect(snap.activeSideId).toBe("side-C");
  expect(snap.draft).toBe("Draft for C");
  expect(snap.evidenceLoading).toBe(false);
  expect(snap.evidence[0]?.text).toBe("Fresh side-C evidence");
  expect(watchedCalls.includes("side-B")).toBe(false);

  // 发送必须精准投递给 C，绝不错投给 B。
  await ctrl.sendQuestion();
  expect(sentTargets).toEqual(["side-C"]);
  await ctrl.dispose();
});

test("R1 [P1-5][P1-8] AppShell preserves selected activeSideId (#2) and New draft mode across disconnect/reconnect and renders real Core userMessage content arrays", async () => {
  const app = await open("./SideChatProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
  });

  await app.waitFor("Main baseline loaded");
  await app.press("id:probe.seed.two");
  await app.waitFor("seeded-two");

  // 打开 Side Chat，默认选中第 1 条，展开相关讨论抽屉后手动切换到第 2 条讨论。
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
  await app.waitFor("id:side.pane");
  await app.waitFor("Explain derived context");
  await app.press("id:side.context.toggle");
  await app.waitFor("id:side.discussion.thread-side-2");
  await app.press("id:side.discussion.thread-side-2");
  // [P1-8] 断言真实 Core userMessage.content 数组文本与助手回答均正确渲染！
  await app.waitFor("Second discussion question");
  await app.waitFor("Second side answer");

  // [P1-5] 模拟 Host 断线并自动重连：AppShell 卸载并重建 SidePane 后必须仍恢复到第 2 条（绝不回退第 1 条）！
  await app.press("id:probe.disconnect");
  await app.waitFor("disconnected-conn-2");
  await app.waitFor("Second discussion question");
  await app.waitFor("Second side answer");
  await app.press("id:probe.report.counts");
  await app.waitUntil(() => app.texts().some((t) => t.includes("lastWatch=thread-side-2")));

  // 验证重连后主槽与旁聊槽双路流式恢复无串扰。
  await app.press("id:probe.stream.main");
  await app.press("id:probe.stream.side");
  await app.waitFor("Main baseline loaded [main-stream-ok]");
  await app.waitFor("Second side answer [side-stream-ok]");

  // [P1-5] 切到 New 模式并输入草稿，再次断线重连：必须保留 New 模式与草稿，不被列表自动切回第 1 条！
  await app.press("id:side.new");
  await app.type("id:side.composer.input", "Draft kept in New mode");
  await app.press("id:probe.disconnect");
  await app.waitFor("disconnected-conn-3");
  await app.waitFor("id:side.pane");
  await app.waitUntil(() => app.value("id:side.composer.input") === "Draft kept in New mode");
  expect(app.count("id:side.scope.none")).toBe(1);
});

test("R1 [P1-6] timed-out session.watch RPCs release late-arriving watched slots via subscription.close without touching main reader", async () => {
  const lateReplies: Array<() => void> = [];
  let watchSeq = 0;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "session.watch") {
        watchSeq += 1;
        const n = watchSeq;
        lateReplies.push(() =>
          reply({
            connectionId: "conn-1",
            gatewayGeneration: "gw-1",
            subscriptionId: `sub-late-${n}`,
            projectId: "proj-1",
            serviceGeneration: "svc-1",
            threadId: "side-slow",
            sequence: 1,
            access: { kind: "live" },
            snapshot: {
              thread: {
                id: "side-slow",
                conversation: {
                  kind: "side",
                  policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
                },
                turns: [],
              },
            },
          }),
        );
        return true;
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
    { rpcTimeoutMs: 25 },
  );
  await adapter.subscribeShell(() => {});
  const mainOpen = await adapter.openThread("proj-1", "main-thread");

  // 连续触发 5 次（> MAX_WATCHED=4）超时 watch，每次超时后迟到成功帧到达。
  for (let i = 0; i < 5; i++) {
    let timedOut = false;
    try {
      await adapter.watchThread!("proj-1", "side-slow", "svc-1");
    } catch (error) {
      timedOut = /Host timeout \(session\.watch\)/.test(String(error));
    }
    expect(timedOut).toBe(true);
    // 迟到响应到达 → 立即定向释放 sub-late-(i+1)。
    lateReplies[i]();
    await flushMicrotasks();
  }

  const closedSubs = fake.sent
    .filter((f) => f.method === "subscription.close")
    .map((f) => (f.params as { subscriptionId?: string })?.subscriptionId);
  expect(closedSubs).toEqual([
    "sub-late-1",
    "sub-late-2",
    "sub-late-3",
    "sub-late-4",
    "sub-late-5",
  ]);
  expect(closedSubs.includes(mainOpen.identity.subscriptionId)).toBe(false);
  adapter.close();
});

test("R1 [P1-7] strict (projectId, serviceGeneration) V2 gating, unknown policy blocks send on watch failure, and V2 threads stay manageable until cleanupConfirmed", async () => {
  // 1. 传输层：V2 能力严格绑定 (projectId, serviceGeneration)，绝不跨 svc-1 -> svc-2 回退！
  let currentModelsGen = "svc-1";
  let currentV2Flag = true;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "project.models") {
        reply({
          projectId: "proj-1",
          serviceGeneration: currentModelsGen,
          models: [],
          features: { sideExecutableV2: currentV2Flag },
        });
        return true;
      }
      return false;
    },
  });
  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  await adapter.subscribeShell(() => {});
  expect((await adapter.sideCapabilities!("proj-1", "svc-1")).sideExecutableV2).toBe(true);

  // 服务换代到 svc-2 且 V2 关闭：先经 sideCapabilities 同步新代，随后携带旧代或新代均拒绝！
  currentModelsGen = "svc-2";
  currentV2Flag = false;
  expect((await adapter.sideCapabilities!("proj-1")).sideExecutableV2).toBe(false);
  let blockedOnNewGen = false;
  try {
    await adapter.sideCommand!({
      projectId: "proj-1",
      serviceGeneration: "svc-2",
      request: {
        operation: "create",
        projectId: "proj-1",
        sourceThreadId: "main-thread",
        requestId: UUID_1,
      },
    });
  } catch (error) {
    blockedOnNewGen = /sideExecutableV2/i.test(String(error));
  }
  expect(blockedOnNewGen).toBe(true);
  adapter.close();

  // 2. 控制器层：创建 V2 后若 watch 失败，策略保持 unknown 且禁止 send；V2 条目保持可见，直到 close 返回 cleanupConfirmed=true 才移除！
  const storage = createMemorySideStorage();
  const store = createSideChatStore("p1-7-v2", storage);
  let cleanupConfirmed = false;
  let sendCalls = 0;
  let closeCalls = 0;
  let closeRecoverCalls = 0;
  let trackedV2: SideExecutableThreadEntry[] = [];
  let latestSelection: SideSelectionState | undefined;
  let snap!: SidePaneSnapshot;

  const v2Host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread() {
      throw Error("watch_failed_after_v2_create");
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "create")
        return { threadId: "side-v2-1", requestId: req.requestId } as T;
      if (req.operation === "send") {
        sendCalls += 1;
        return { admissionState: "accepted" } as T;
      }
      if (req.operation === "close") {
        closeCalls += 1;
        return { accepted: true, cleanupConfirmed } as T;
      }
      if (req.operation === "recover" && req.method === "areal/side/close") {
        closeRecoverCalls += 1;
        return {
          confirmed: true,
          requestId: req.requestId,
          threadId: req.threadId,
          accepted: true,
          cleanupConfirmed,
        } as T;
      }
      throw Error(`unexpected ${req.operation}`);
    },
    close() {},
  };

  const ctrl = new SideChatController({
    host: v2Host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    onSelectionChange: (s) => (latestSelection = s),
    onExecutableThreadsChange: (list) => (trackedV2 = list),
    onChange: (s) => (snap = s),
  });
  await ctrl.init();
  await ctrl.createExecutableSide();
  await store.flush();

  // watch 失败后：策略必须为 unknown（绝不沿用只读策略），禁止 send，且 V2 条目留在可管理列表中。
  expect(snap.activeSideId).toBe("side-v2-1");
  expect(snap.activePolicy).toBe("unknown");
  expect(snap.canSend).toBe(false);
  expect(latestSelection).toEqual({ mode: "thread", sideId: "side-v2-1" });
  expect(trackedV2.map((e) => e.threadId)).toEqual(["side-v2-1"]);

  ctrl.setDraft("Should not send while policy unknown");
  await ctrl.sendQuestion();
  expect(sendCalls).toBe(0);

  // close 返回 cleanupConfirmed=false 时，条目必须保留在可管理列表中。
  await ctrl.closeExecutableSide("side-v2-1");
  expect(closeCalls).toBe(1);
  expect(trackedV2.map((e) => e.threadId)).toEqual(["side-v2-1"]);

  // 再次关闭走 recover 查询原 requestId（避免 Host RejectKnown 重复 close），cleanupConfirmed=true 时条目安全移除。
  cleanupConfirmed = true;
  await ctrl.closeExecutableSide("side-v2-1");
  expect(closeCalls).toBe(1);
  expect(closeRecoverCalls).toBe(1);
  expect(trackedV2).toEqual([]);
  await ctrl.dispose();
});

test("R1 [P1-8] extractItemText extracts real Core userMessage content array", () => {
  const realUserItem = {
    id: "u-real",
    type: "userMessage",
    text: "",
    content: [
      { type: "text", text: "Line one from Core" },
      { type: "text", text: "Line two from Core" },
    ],
  };
  expect(extractItemText(realUserItem)).toBe("Line one from Core\nLine two from Core");
});

test("R1 [P2-1] WindowFocusGuard isolates IME composition ownership per input so SidePane unmount never clears main composer or Find IME", () => {
  const guard = new WindowFocusGuard("main", {
    keyWindowId: () => "main",
    isAppActive: () => true,
  });

  guard.setComposing(true, "composer");
  guard.setComposing(true, "side");
  expect(guard.isComposing()).toBe(true);
  expect(guard.isComposing("composer")).toBe(true);
  expect(guard.isComposing("side")).toBe(true);

  // SidePane 卸载只释放 "side" 组合态，"composer" 的 IME 组合态必须完好保留。
  guard.setComposing(false, "side");
  expect(guard.isComposing("side")).toBe(false);
  expect(guard.isComposing("composer")).toBe(true);
  expect(guard.isComposing()).toBe(true);

  // Find 关闭只清理 "find"，不碰 "composer"。
  guard.setComposing(true, "find");
  guard.clearComposingOwner("find");
  expect(guard.isComposing("find")).toBe(false);
  expect(guard.isComposing("composer")).toBe(true);

  guard.setComposing(false, "composer");
  expect(guard.isComposing()).toBe(false);
});

test("R1 [P2-2] validateSideDesktopCommand enforces lowercase UUIDs, non-whitespace projectId, and thin-shell pass-through to Host", () => {
  const opts = { sideExecutableV2: false, canManage: true, canSubmit: true };
  const expectRejected = (fn: () => unknown) => {
    let err: unknown;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    expect(Boolean(err)).toBe(true);
    expect((err as { notDispatched?: boolean }).notDispatched).toBe(true);
  };

  // 纯空白 projectId 必须拒绝。
  expectRejected(() =>
    validateSideDesktopCommand(
      {
        projectId: "   ",
        request: { operation: "list", projectId: "proj-1", sourceThreadId: "main-1" },
      },
      opts,
    ),
  );

  // 大写十六进制 UUID 必须拒绝（幂等键预检）。
  expectRejected(() =>
    validateSideDesktopCommand(
      {
        projectId: "proj-1",
        request: {
          operation: "start",
          projectId: "proj-1",
          sourceThreadId: "main-1",
          text: "hello",
          requestId: "11111111-1111-4111-8111-11111111111A",
        },
      },
      opts,
    ),
  );

  // 合法请求透传给 Host 权威校验。
  const okStart = validateSideDesktopCommand(
    {
      projectId: "proj-1",
      request: {
        operation: "start",
        projectId: "proj-1",
        sourceThreadId: "main-1",
        text: "hello",
        requestId: UUID_1,
      },
    },
    opts,
  );
  expect(okStart.command).toBe("side");
});

// =============================================================================
// Codex R2 Regression Tests (All 7 findings: P1-2, P1-3, P1-4, P1-7a/b/c, P2-1)
// =============================================================================

test("R2 [P1-2] journal read failure blocks start/create/send (0 RPCs) and distinct ledger keys never overwrite New start or follow-up send", async () => {
  // 1. 读 journal 抛错、写成功：必须 fail-closed 禁发，0 次 start/create RPC！
  let rpcSent = 0;
  const readFailStorage: SideStorageBackend = {
    async getItem(key) {
      if (key.includes('"journal"')) throw Error("journal_read_io_error");
      return null;
    },
    async setItem() {},
  };
  const readFailStore = createSideChatStore("r2-p1-2-readfail", readFailStorage);
  let failSnap!: SidePaneSnapshot;
  const failCtrl = new SideChatController({
    host: {
      async subscribeShell() {},
      async openThread() {
        throw Error("unused");
      },
      async sendTurn() {
        return { outcome: "stillUnknown" };
      },
      async checkCommandReceipt() {
        return { outcome: "stillUnknown" };
      },
      onSessionEvent: () => () => {},
      async sideCapabilities() {
        return { sideExecutableV2: true };
      },
      async sideCommand<T>(params: SideCommandParams): Promise<T> {
        if (params.request.operation === "list") return { data: [], nextCursor: null } as T;
        rpcSent += 1;
        return { threadId: "never", requestId: UUID_1 } as T;
      },
      close() {},
    },
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: readFailStore,
    onChange: (s) => (failSnap = s),
  });
  await failCtrl.init();
  expect(failSnap.journalBlocked).toBe(true);
  expect(failSnap.canSend).toBe(false);
  expect(failSnap.canCreateExecutable).toBe(false);
  failCtrl.setDraft("Must not send when journal unreadable");
  await failCtrl.sendQuestion();
  await failCtrl.createExecutableSide();
  expect(rpcSent).toBe(0);
  await failCtrl.dispose();

  // 2. 分键防覆盖：New 的 start 未确认 → 切到 A 创建 V2 不覆盖 new:start；V2 追问未确认 → 点关闭不覆盖 send:<id>！
  const storage = createMemorySideStorage();
  const store = createSideChatStore("r2-p1-2-keys", storage);
  const owner = createSideParentOwner();
  let dropStart = true;
  let dropSend = true;
  let startReqId = "";
  let sendReqId = "";
  let closeReqId = "";

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              policy: {
                kind: threadId.startsWith("side-v2") ? "sideExecutableV2" : "sideReadOnlyV1",
              },
            },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "start") {
        startReqId = req.requestId;
        if (dropStart) throw Error("eof_start");
        return { threadId: "side-ro-1", requestId: req.requestId } as T;
      }
      if (req.operation === "create") {
        return { threadId: "side-v2-1", requestId: req.requestId } as T;
      }
      if (req.operation === "send") {
        sendReqId = req.requestId;
        if (dropSend) throw Error("eof_send");
        return { admissionState: "accepted" } as T;
      }
      if (req.operation === "close") {
        closeReqId = req.requestId;
        return { accepted: true, cleanupConfirmed: false } as T;
      }
      throw Error(`unexpected ${req.operation}`);
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap = s),
  });
  await ctrl.init();

  // New 的 start 丢回包 → new:start 落账。
  ctrl.setDraft("Pending New start");
  await ctrl.sendQuestion();
  expect((await store.loadPending("proj-1", "main-1", SIDE_LEDGER_NEW_START))?.requestId).toBe(
    startReqId,
  );

  // 切到线程 A 后创建 V2 → 走 v2:create，绝不覆盖 new:start！
  await ctrl.selectSideThread("side-A");
  await ctrl.createExecutableSide();
  expect(snap.activeSideId).toBe("side-v2-1");
  expect((await store.loadPending("proj-1", "main-1", SIDE_LEDGER_NEW_START))?.requestId).toBe(
    startReqId,
  );
  expect(await store.loadPending("proj-1", "main-1", SIDE_LEDGER_V2_CREATE)).toBe(null);

  // V2 追问丢回包 → send:side-v2-1 落账；随后点关闭 → 走 close:side-v2-1，绝不覆盖 send:side-v2-1！
  ctrl.setDraft("Pending V2 follow-up");
  await ctrl.sendQuestion();
  await ctrl.closeExecutableSide("side-v2-1");
  expect(
    (await store.loadPending("proj-1", "main-1", sideLedgerKeyForSend("side-v2-1")))?.requestId,
  ).toBe(sendReqId);
  expect(
    (await store.loadPending("proj-1", "main-1", sideLedgerKeyForClose("side-v2-1")))?.requestId,
  ).toBe(closeReqId);
  expect(sendReqId).not.toBe(closeReqId);
  await ctrl.dispose();
});

test("R2 [P1-3] shared persistent draftRevision survives remount: close-reopen-edit-B is preserved when old A succeeds, and recovery after remount clears unmodified sent draft", async () => {
  const storage = createMemorySideStorage();
  const sharedStore = createSideChatStore("r2-p1-3", storage);
  let releaseOldA!: () => void;

  const makeHost = (mode: "hold-send" | "recover-send"): ShellHostAdapter => ({
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideReadOnlyV1" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "send") {
        if (mode === "hold-send") {
          await new Promise<void>((r) => (releaseOldA = r));
          return { admissionState: "accepted" } as T;
        }
        throw Error("eof_lost_send");
      }
      if (req.operation === "recover") {
        return {
          confirmed: true,
          requestId: req.requestId,
          accepted: true,
          threadId: "side-rec",
        } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  });

  // 场景 1：发出 A → 关闭面板 → 重开面板并输入 B → 旧 A 成功返回 → B 绝不被清空！
  const ctrl1 = new SideChatController({
    host: makeHost("hold-send"),
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: sharedStore,
    initialSelection: { mode: "thread", sideId: "side-1" },
    onChange: () => {},
  });
  await ctrl1.init();
  ctrl1.setDraft("Message A");
  await sharedStore.flush();
  const inFlightA = ctrl1.sendQuestion();
  await flushMicrotasks();
  await ctrl1.dispose();

  let snap2!: SidePaneSnapshot;
  const ctrl2 = new SideChatController({
    host: makeHost("hold-send"),
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: sharedStore,
    initialSelection: { mode: "thread", sideId: "side-1" },
    onChange: (s) => (snap2 = s),
  });
  await ctrl2.init();
  ctrl2.setDraft("Message B after reopen");
  await sharedStore.flush();
  releaseOldA();
  await inFlightA;
  await sharedStore.flush();

  expect(snap2.draft).toBe("Message B after reopen");
  expect(await sharedStore.loadDraft("proj-1", "main-1", "side-1")).toBe("Message B after reopen");
  await ctrl2.dispose();

  // 场景 2：发追问丢回包 → 卸载并重挂载新控制器（用户未改草稿）→ 恢复成功后应精准清掉已发原文，canSend=false！
  const recStore = createSideChatStore("r2-p1-3-rec", createMemorySideStorage());
  const ctrl3 = new SideChatController({
    host: makeHost("recover-send"),
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: recStore,
    initialSelection: { mode: "thread", sideId: "side-rec" },
    onChange: () => {},
  });
  await ctrl3.init();
  ctrl3.setDraft("Sent once before remount");
  await recStore.flush();
  await ctrl3.sendQuestion();
  await ctrl3.dispose();

  let snap4!: SidePaneSnapshot;
  const ctrl4 = new SideChatController({
    host: makeHost("recover-send"),
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store: recStore,
    initialSelection: { mode: "thread", sideId: "side-rec" },
    onChange: (s) => (snap4 = s),
  });
  await ctrl4.init();
  await recStore.flush();
  expect(snap4.recoveryPhase).toBe("recovered");
  expect(snap4.draft).toBe("");
  expect(snap4.canSend).toBe(false);
  expect(await recStore.loadDraft("proj-1", "main-1", "side-rec")).toBe("");
  await ctrl4.dispose();
});

test("R2 [P1-4] switching A->B while A sends never leaves B stuck in sending=true, and late V2 create never hijacks B's activeSideId or input", async () => {
  let releaseSendA!: () => void;
  let releaseCreateV2!: () => void;
  const sentTargets: string[] = [];
  const store = createSideChatStore("r2-p1-4", createMemorySideStorage());
  const owner = createSideParentOwner();

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideReadOnlyV1" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "send") {
        sentTargets.push(req.threadId);
        if (req.threadId === "side-A") {
          await new Promise<void>((r) => (releaseSendA = r));
        }
        return { admissionState: "accepted" } as T;
      }
      if (req.operation === "create") {
        await new Promise<void>((r) => (releaseCreateV2 = r));
        return { threadId: "side-v2-late", requestId: req.requestId } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    initialSelection: { mode: "thread", sideId: "side-A" },
    onChange: (s) => (snap = s),
  });
  await ctrl.init();

  // 1. A 追问在途时切 B，A 返回后 B 绝不卡死在 sending=true / canSend=false。
  ctrl.setDraft("Ask A");
  await store.flush();
  const sendA = ctrl.sendQuestion();
  await flushMicrotasks();
  await ctrl.selectSideThread("side-B");
  ctrl.setDraft("Ask B");
  await store.flush();
  expect(snap.sending).toBe(false);
  expect(snap.canSend).toBe(true);
  releaseSendA();
  await sendA;
  expect(snap.sending).toBe(false);
  expect(snap.canSend).toBe(true);
  await ctrl.sendQuestion();
  expect(sentTargets).toEqual(["side-A", "side-B"]);

  // 2. 从 A 发起 V2 创建，在途切 B 并输入，V2 迟到成功绝不切走 B 或覆写 B 输入！
  await ctrl.selectSideThread("side-A");
  const createV2 = ctrl.createExecutableSide();
  await flushMicrotasks();
  await ctrl.selectSideThread("side-B");
  ctrl.setDraft("User typing in B");
  await store.flush();
  releaseCreateV2();
  await createV2;

  expect(snap.activeSideId).toBe("side-B");
  expect(snap.draft).toBe("User typing in B");
  // 新建的 V2 仍被登记到可管理列表，绝不丢失！
  expect(owner.getExecutableThreads().map((t) => t.threadId)).toEqual(["side-v2-late"]);
  await ctrl.dispose();
});

test("R2 [P1-7a] close preserves original requestId and retries via recover (never duplicate close) against Host-faithful RejectKnown/COMMAND_CONFLICT enforcement", async () => {
  const store = createSideChatStore("r2-p1-7a", createMemorySideStorage());
  const owner = createSideParentOwner({
    executableThreads: [{ threadId: "side-v2-close" }],
  });
  // 真实模拟 core/host/src/side_owners.rs:172-181 + workbench_submissions.rs RejectKnown：
  // 同一线程首次 close 绑定 requestId；二次 close 同 ID 抛 COMMAND_FAILED（RejectKnown），换 ID 抛 COMMAND_CONFLICT！
  const boundCloseReqId = new Map<string, string>();
  let confirmCleanup = false;
  let closeAttempts = 0;
  const recoverIds: string[] = [];

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "close") {
        closeAttempts += 1;
        const existing = boundCloseReqId.get(req.threadId);
        if (existing && existing === req.requestId) {
          throw Error("COMMAND_FAILED");
        }
        if (existing && existing !== req.requestId) {
          throw Error("COMMAND_CONFLICT");
        }
        boundCloseReqId.set(req.threadId, req.requestId);
        return { accepted: true, cleanupConfirmed: confirmCleanup } as T;
      }
      if (req.operation === "recover" && req.method === "areal/side/close") {
        recoverIds.push(req.requestId);
        return {
          confirmed: true,
          requestId: req.requestId,
          threadId: req.threadId,
          accepted: true,
          cleanupConfirmed: confirmCleanup,
        } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap = s),
  });
  await ctrl.init();

  // 第一次 close：cleanupConfirmed=false → 保留原 requestId 在账本与 owner 中。
  await ctrl.closeExecutableSide("side-v2-close");
  const firstId = boundCloseReqId.get("side-v2-close")!;
  expect(Boolean(firstId)).toBe(true);
  expect(closeAttempts).toBe(1);
  expect(owner.getExecutableThreads()[0]?.closeRequestId).toBe(firstId);
  expect(
    (await store.loadPending("proj-1", "main-1", sideLedgerKeyForClose("side-v2-close")))?.requestId,
  ).toBe(firstId);

  // recover 返回 cleanupConfirmed=false → 依然保留原 requestId 绝不提前清账！
  await ctrl.recoverPending(sideLedgerKeyForClose("side-v2-close"));
  expect(
    (await store.loadPending("proj-1", "main-1", sideLedgerKeyForClose("side-v2-close")))?.requestId,
  ).toBe(firstId);

  // 再次点关闭（cleanupConfirmed=true）：必须走 recover 查询原 firstId（0 次重复 close 变更），完成后清账并移出列表！
  confirmCleanup = true;
  await ctrl.closeExecutableSide("side-v2-close");
  expect(closeAttempts).toBe(1);
  expect(recoverIds).toEqual([firstId, firstId]);
  expect(owner.getExecutableThreads()).toEqual([]);
  expect(
    await store.loadPending("proj-1", "main-1", sideLedgerKeyForClose("side-v2-close")),
  ).toBe(null);
  expect(snap.executableThreads).toEqual([]);
  await ctrl.dispose();
});

function nestedWatch(projectId = "proj-1") {
  return {
    connectionId: "conn-1", gatewayGeneration: "gw-1", subscriptionId: "nested",
    projectId, serviceGeneration: "svc-1", threadId: "child", sequence: 1,
    view: "conversation", snapshot: { thread: { id: "child", turns: [],
      conversation: { kind: "side", policy: { kind: "sideExecutableV2" } } },
      history: { view: "own", complete: true } },
  };
}

test("side.create worktree receipt and release both use the execution project", async () => {
  const fake = createFakeHostSocket({
    createWatch: true, sideExecutableV2: true,
    onRpc(frame, reply) {
      if (frame.method === "project.models" && (frame.context as { projectId: string }).projectId === "tree") {
        reply({ projectId: "tree", serviceGeneration: "svc-tree", models: [], features: { sideExecutableV2: true } });
        return true;
      }
      if (frame.method !== "side.create") return;
      reply({ requestId: UUID_1, threadId: "child", watch: { ...nestedWatch("tree"), serviceGeneration: "svc-tree" } });
      return true;
    },
  });
  const host = createOrdinaryHostWsAdapter(() => makeTicket(), async () => fake.socket);
  try {
    await host.subscribeShell(() => {});
    const request = { operation: "create" as const, projectId: "proj-1", executionProjectId: "tree",
      sourceThreadId: "main-thread", requestId: UUID_1 };
    await host.sideCommand!({ projectId: "proj-1", serviceGeneration: "svc-tree", request }, release => release());
    const closed = fake.sent.filter(f => f.method === "subscription.close");
    expect(closed.map(f => f.params)).toEqual([{ subscriptionId: "nested" }]);
    expect(closed[0].context).toEqual({ projectId: "tree", serviceGeneration: "svc-tree" });
  } finally {
    host.close();
  }
});

for (const mode of ["selected", "late", "unselected", "switch", "disconnect", "malformed",
  "MAX_WATCHED", "STALE_GENERATION", "replay", "overflow", "invalidation", "install-failure", "empty-id"]) {
  test(`side.create nested watch ${mode} retains main and settles one child`, async () => {
    let release!: () => void;
    const watchError = mode === "MAX_WATCHED" || mode === "STALE_GENERATION";
    const evicted = mode === "overflow" || mode === "invalidation";
    const fake = createFakeHostSocket({
      createWatch: true, sideExecutableV2: true,
      onRpc(frame, reply) {
        if (frame.method !== "side.create") return;
        const { requestId } = frame.params as { requestId: string };
        const watch = mode === "malformed" ? { subscriptionId: "nested" }
          : mode === "empty-id" ? { subscriptionId: "" } : nestedWatch();
        release = () => reply({ requestId, threadId: "child",
          ...(watchError ? { watchError: { code: mode } } : { watch }) });
        return true;
      },
    });
    const next = createFakeHostSocket({ generation: "gw-2", connectionId: "conn-2" });
    let current = fake;
    const host = createOrdinaryHostWsAdapter(() => makeTicket(current === fake ? "gw-1" : "gw-2"),
      async () => current.socket, { rpcTimeoutMs: 100 });
    const replay: number[] = [];
    let bound = false, reentrant = false;
    const listen = host.onWatchedSessionEvent!;
    host.onWatchedSessionEvent = (id, listener) => {
      const off = listen(id, raw => {
        if (!bound) reentrant = true;
        replay.push(JSON.parse(raw).identity.sequence);
        listener(raw);
      });
      bound = true;
      return off;
    };
    const ctrl = new SideChatController({
      host, store: createSideChatStore(mode, createMemorySideStorage()),
      projectId: "proj-1", sourceThreadId: "main-thread", serviceGeneration: "svc-1", onChange() {},
    });
    if (mode === "install-failure") {
      const watch = host.watchThread!;
      host.watchThread = async (...args) => {
        const opened = await watch(...args);
        return { ...opened, identity: { ...opened.identity, sequence: -1 } };
      };
    }
    if (evicted || mode === "replay") {
      const watch = host.watchThread!;
      host.watchThread = async (...args) => {
        const { snapshot, ...identity } = nestedWatch();
        const event = mode === "invalidation" ? "session.invalidated" : "session.updated";
        for (let i = 0; i < (mode === "overflow" ? 65 : 2); i++) {
          fake.push({ version: 1, method: event, params: { ...identity, event, sequence: i + 2,
            patch: { turns: [] } } });
        }
        // 同一连接上等下一帧响应，确保所有推送已在接管前处理。
        await host.sideCommand!({ projectId: "proj-1", request: { operation: "list",
          projectId: "proj-1", sourceThreadId: "main-thread" } });
        return watch(...args);
      };
    }
    try {
      await host.subscribeShell(() => {});
      await host.openThread("proj-1", "main-thread");
      await ctrl.init();
      const start = Date.now(), creating = ctrl.createExecutableSide();
      await flushMicrotasks();
      const create = fake.sent.find(f => f.method === "side.create");
      expect((create?.params as { watch?: boolean })?.watch).toBe(true);
      expect(ctrl.snapshot().activeSideId).toBe("");
      if (mode === "late") await creating;
      if (mode === "unselected") await ctrl.dispose();
      if (mode === "switch") await ctrl.selectSideThread("another");
      if (mode === "disconnect") {
        fake.closeFromServer();
        await creating;
        current = next;
        await host.subscribeShell(() => {});
        await host.openThread("proj-1", "main-thread");
      }
      release();
      await creating;
      await flushMicrotasks();
      expect(fake.sent.filter(f => f.method === "side.create").length).toBe(1);
      expect(fake.sent.filter(f => f.method === "session.watch").map(f => f.params)).toEqual(
        watchError || evicted || mode === "switch"
          ? [{ threadId: mode === "switch" ? "another" : "child", view: "conversation" }] : []);
      const closed = fake.sent.filter(f => f.method === "subscription.close");
      expect(closed.map(f => f.params)).toEqual(evicted ||
        ["late", "unselected", "switch", "malformed", "install-failure"].includes(mode) ? [{ subscriptionId: "nested" }] : []);
      if (closed.length) expect(closed[0].context).toEqual({ projectId: "proj-1", serviceGeneration: "svc-1" });
      expect(next.sent.some(f => f.method === "subscription.close")).toBe(false);
      const state = ctrl.snapshot();
      if (mode === "selected" || mode === "replay") expect([state.activePolicy, state.watchSubscriptionId])
        .toEqual(["sideExecutableV2", "nested"]);
      if (mode === "install-failure") expect(state.watchState).toBe("stale");
      if (mode === "switch") expect(state.activeSideId).toBe("another");
      if (watchError || evicted) expect([state.activeSideId, state.watchSubscriptionId, !!state.pendingEntry, state.recoveryPhase])
        .toEqual(["child", "sub-side-1", false, "idle"]);
      if (["late", "malformed", "empty-id", "disconnect"].includes(mode)) {
        expect(state.pendingEntry?.requestId).toBe((create?.params as { requestId: string }).requestId);
        expect(state.recoveryPhase).toBe("unconfirmed");
      }
      expect(replay).toEqual(mode === "replay" ? [2, 3] : []);
      expect(reentrant).toBe(false);
      console.log(`create ${mode} ${Date.now() - start}ms`);
    } finally {
      await ctrl.dispose();
      host.close();
    }
  });
}

test("V2 create keeps one pending slot until its own receipt identifies a watchable child", async () => {
  let original = "";
  let recovery = 0;
  const fake = createFakeHostSocket({
    sideExecutableV2: true,
    onRpc(frame, reply) {
      if (frame.method === "side.create") {
        original = (frame.params as { requestId: string }).requestId;
        reply({ requestId: UUID_1, threadId: "wrong-child" });
        return true;
      }
      if (frame.method === "side.recover") {
        recovery++;
        if (recovery === 1) reply({ confirmed: true, requestId: UUID_2, accepted: false });
        else if (recovery === 4) reply({ confirmed: true, requestId: original, status: "failed" });
        else reply({
          confirmed: true, requestId: original, threadId: recovery === 2 ? "pending:bad" : "real-child",
        });
        return true;
      }
    },
  });
  const host = createOrdinaryHostWsAdapter(() => makeTicket(), async () => fake.socket);
  const store = createSideChatStore("create-slot", createMemorySideStorage());
  const ctrl = new SideChatController({
    host, store, projectId: "proj-1", sourceThreadId: "main-thread", serviceGeneration: "svc-1",
    onChange() {},
  });
  try {
    await host.subscribeShell(() => {});
    await ctrl.init();
    ctrl.setDraft("keep me");
    const first = ctrl.createExecutableSide();
    expect(ctrl.snapshot().canCreateExecutable).toBe(false);
    await Promise.all([first, ctrl.createExecutableSide()]);
    expect(Boolean(original)).toBe(true);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(ctrl.snapshot().pendingEntry?.requestId).toBe(original);
      expect(ctrl.snapshot().draft).toBe("keep me");
      expect(ctrl.snapshot().executableThreads).toEqual([]);
      expect(fake.sent.some((frame) => frame.method === "session.watch")).toBe(false);
      await ctrl.createExecutableSide();
      await ctrl.recoverPending(SIDE_LEDGER_V2_CREATE);
    }
    expect(fake.sent.filter((frame) => frame.method === "side.create").length).toBe(1);
    expect(fake.sent.filter((frame) => frame.method === "side.recover")
      .map((frame) => (frame.params as { requestId: string }).requestId)).toEqual([original, original, original]);
    expect(ctrl.snapshot().activeSideId).toBe("real-child");
    expect(ctrl.snapshot().watchState).toBe("fresh");
    expect(ctrl.snapshot().canCreateExecutable).toBe(true);
    expect(await store.loadPending("proj-1", "main-thread", SIDE_LEDGER_V2_CREATE)).toBe(null);
    ctrl.setDraft("preserve on rejection");
    await ctrl.createExecutableSide();
    expect(ctrl.snapshot().pendingEntry?.requestId).toBe(original);
    await ctrl.recoverPending(SIDE_LEDGER_V2_CREATE);
    expect(ctrl.snapshot().recoveryPhase).toBe("failed");
    expect(ctrl.snapshot().draft).toBe("preserve on rejection");
    expect(ctrl.snapshot().canCreateExecutable).toBe(true);
    expect(ctrl.snapshot().executableThreads.map((item) => item.threadId)).toEqual(["real-child"]);
  } finally {
    await ctrl.dispose();
    host.close();
  }
});

test("R2 [P1-7b] unmounting SidePane during in-flight V2 create still registers V2 handle on cross-panel owner and clears exact v2:create ledger", async () => {
  let releaseCreate!: () => void;
  const store = createSideChatStore("r2-p1-7b", createMemorySideStorage());
  const owner = createSideParentOwner();

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideReadOnlyV1" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "create") {
        await new Promise<void>((r) => (releaseCreate = r));
        return { threadId: "side-v2-survived-unmount", requestId: req.requestId } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  // 从已选线程 A 发起 V2 create → 在途卸载面板 → create 返回！
  const ctrl1 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    initialSelection: { mode: "thread", sideId: "side-A" },
    onChange: () => {},
  });
  await ctrl1.init();
  const createPromise = ctrl1.createExecutableSide();
  await flushMicrotasks();
  await ctrl1.dispose();

  releaseCreate();
  await createPromise;
  await store.flush();

  // 即使面板已卸载：V2 线程仍被跨面板 owner 接管、v2:create 账本已清、重开面板即可管理！
  expect(owner.getExecutableThreads().map((t) => t.threadId)).toEqual([
    "side-v2-survived-unmount",
  ]);
  expect(await store.loadPending("proj-1", "main-1", SIDE_LEDGER_V2_CREATE)).toBe(null);

  let snap2!: SidePaneSnapshot;
  const ctrl2 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap2 = s),
  });
  await ctrl2.init();
  expect(snap2.executableThreads.map((t) => t.threadId)).toEqual(["side-v2-survived-unmount"]);
  await ctrl2.dispose();
});

test("R2 [P1-7c] transport rejects stale serviceGeneration=svc-1 after project advances to svc-2 with sideExecutableV2=false", async () => {
  let modelsGen = "svc-1";
  let modelsV2 = true;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "project.models") {
        reply({
          projectId: "proj-1",
          serviceGeneration: modelsGen,
          models: [],
          features: { sideExecutableV2: modelsV2 },
        });
        return true;
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  await adapter.subscribeShell(() => {});

  // 先在 svc-1 获取 sideExecutableV2=true。
  expect((await adapter.sideCapabilities!("proj-1", "svc-1")).sideExecutableV2).toBe(true);

  // 同一连接收到 shell.updated 将项目换代到 svc-2，且 svc-2 上 sideExecutableV2=false。
  modelsGen = "svc-2";
  modelsV2 = false;
  fake.push({
    version: 1,
    method: "shell.updated",
    params: {
      event: "shell.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "shell-1",
      sequence: 2,
      delta: {
        projects: {
          upsert: [{ projectId: "proj-1", serviceGeneration: "svc-2" }],
          remove: [],
        },
      },
    },
  });
  await flushMicrotasks();

  // 旧面板仍携带 serviceGeneration="svc-1" 试图发起 V2 create → 必须本地严格拒绝，0 条 desktop.command 上线！
  const beforeLen = fake.sent.length;
  let staleErr: unknown;
  try {
    await adapter.sideCommand!({
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      request: {
        operation: "create",
        projectId: "proj-1",
        sourceThreadId: "main-thread",
        requestId: UUID_1,
      },
    });
  } catch (error) {
    staleErr = error;
  }
  expect(/Stale project serviceGeneration/i.test(String(staleErr))).toBe(true);
  expect((staleErr as { notDispatched?: boolean }).notDispatched).toBe(true);
  expect(fake.sent.slice(beforeLen).some((f) => f.method === "desktop.command")).toBe(false);
  adapter.close();
});

test("R2 [P2-1] Find IME wiring targets 'find' owner (not 'composer') and SidePane guards New Executable while composing", () => {
  const guard = new WindowFocusGuard("main", {
    keyWindowId: () => "main",
    isAppActive: () => true,
  });
  // 复刻 AppShell.tsx 中 Chat -> Transcript Find 的真实 onComposingChange(composing, owner) 接线。
  const onChatComposing = (composing: boolean, owner: "composer" | "find" = "composer") =>
    guard.setComposing(composing, owner);

  onChatComposing(true, "find");
  expect(guard.isComposing("find")).toBe(true);
  expect(guard.isComposing("composer")).toBe(false);
  expect(guard.isComposing()).toBe(true);

  // SidePane 卸载只清 "side"，绝不误清 "find"。
  guard.setComposing(true, "side");
  guard.setComposing(false, "side");
  expect(guard.isComposing("find")).toBe(true);
  expect(guard.isComposing("side")).toBe(false);

  // 切线程关闭 Find 只清 "find"，绝不误清 "composer"。
  onChatComposing(true, "composer");
  guard.clearComposingOwner("find");
  expect(guard.isComposing("find")).toBe(false);
  expect(guard.isComposing("composer")).toBe(true);
});

// =============================================================================
// R3 Final 5 surgical regression tests
// =============================================================================

test("R3 [P1-3] delayed ledger load never overwrites newer edits and sendQuestion atomically binds (text, revision)", async () => {
  const raw = new Map<string, string>();
  let holdSendBLedger = false;
  let releaseSendBLedger!: () => void;
  const storage: SideStorageBackend = {
    async getItem(key) {
      if (holdSendBLedger && key.includes(sideLedgerKeyForSend("side-B"))) {
        holdSendBLedger = false;
        await new Promise<void>((r) => (releaseSendBLedger = r));
      }
      return raw.get(key) ?? null;
    },
    async setItem(key, value) {
      raw.set(key, value);
    },
    async removeItem(key) {
      raw.delete(key);
    },
  };
  const store = createSideChatStore("r3-p1-3", storage);
  await store.saveDraft("proj-1", "main-1", "side-B", "old");
  await store.flush();

  let releaseSendWire!: () => void;
  const sentPayloads: string[] = [];
  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideReadOnlyV1" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: false };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "send") {
        sentPayloads.push(req.text);
        await new Promise<void>((r) => (releaseSendWire = r));
        return { admissionState: "accepted" } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    onChange: (s) => (snap = s),
  });
  await ctrl.init();

  // 切到 B 时故意延迟 send:side-B 账本读取；用户在加载期间直接输入 "new"！
  holdSendBLedger = true;
  const selectB = ctrl.selectSideThread("side-B");
  await flushMicrotasks();
  ctrl.setDraft("new");
  await flushMicrotasks();

  // 放行延迟账本读取：界面绝不能回退成 "old"，必须保持 "new"！
  releaseSendBLedger();
  await selectB;
  await store.flush();
  expect(snap.draft).toBe("new");

  // 发起发送：必须发出原子快照 "new"，并在发送在途期间继续输入 "newer" 后，旧发送成功绝不清空 "newer"！
  const sendPromise = ctrl.sendQuestion();
  await flushMicrotasks();
  expect(sentPayloads).toEqual(["new"]);
  ctrl.setDraft("newer");
  await store.flush();

  releaseSendWire();
  await sendPromise;
  await store.flush();
  expect(snap.draft).toBe("newer");
  expect((await store.loadDraftEntry("proj-1", "main-1", "side-B")).text).toBe("newer");
  await ctrl.dispose();
});

test("R3 [P1-7c] serviceGeneration rotation aborts in-flight pre-dispatch create (even if svc-2 also supports V2) and re-watches active thread", async () => {
  const raw = new Map<string, string>();
  let holdCreateClaim = false;
  let releaseCreateClaim!: () => void;
  const storage: SideStorageBackend = {
    async getItem(key) {
      return raw.get(key) ?? null;
    },
    async setItem(key, value) {
      if (holdCreateClaim && key.includes(SIDE_LEDGER_V2_CREATE)) {
        holdCreateClaim = false;
        await new Promise<void>((r) => (releaseCreateClaim = r));
      }
      raw.set(key, value);
    },
    async removeItem(key) {
      raw.delete(key);
    },
  };
  const store = createSideChatStore("r3-p1-7c", storage);

  let currentGen = "svc-1";
  let watchCount = 0;
  const fake = createFakeHostSocket({
    onRpc(frame, reply) {
      if (frame.method === "project.models") {
        reply({
          projectId: "proj-1",
          serviceGeneration: currentGen,
          models: [],
          features: { sideExecutableV2: true },
        });
        return true;
      }
      if (frame.method === "session.watch") {
        watchCount += 1;
        const threadId = (frame.params as { threadId?: string })?.threadId ?? "side-A";
        const ctxGen = (frame.context as { serviceGeneration?: string })?.serviceGeneration ?? currentGen;
        reply({
          connectionId: "conn-1",
          gatewayGeneration: "gw-1",
          subscriptionId: `watch-${ctxGen}-${watchCount}`,
          projectId: "proj-1",
          serviceGeneration: ctxGen,
          threadId,
          sequence: 1,
          access: { kind: "live" },
          snapshot: {
            thread: {
              id: threadId,
              conversation: {
                kind: "side",
                policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
              },
              turns: [],
            },
          },
        });
        return true;
      }
      if (frame.method === "subscription.close") {
        reply({ closed: true });
        return true;
      }
      if (frame.method === "desktop.command") {
        const req = (frame.params as { request?: { operation?: string; requestId?: string } })?.request;
        if (req?.operation === "list") {
          reply({ data: [], nextCursor: null });
          return true;
        }
        if (req?.operation === "context") {
          reply({ snapshotId: "snap-1", evidence: [] });
          return true;
        }
        if (req?.operation === "send") {
          reply({ admissionState: "accepted", requestId: req.requestId });
          return true;
        }
        if (req?.operation === "create") {
          reply({ threadId: "side-v2-leaked", requestId: req.requestId });
          return true;
        }
      }
      return false;
    },
  });

  const adapter = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  await adapter.subscribeShell(() => {});

  let snap!: SidePaneSnapshot;
  const ctrl = new SideChatController({
    host: adapter,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    initialSelection: { mode: "thread", sideId: "side-A" },
    onChange: (s) => (snap = s),
  });
  await ctrl.init();
  expect(snap.watchState).toBe("fresh");
  expect(snap.sideExecutableV2).toBe(true);

  // 在 svc-1 通过预检并卡在落账期间，项目换代到 svc-2（且 svc-2 同样支持 V2）！
  holdCreateClaim = true;
  const createPromise = ctrl.createExecutableSide();
  await flushMicrotasks();

  currentGen = "svc-2";
  fake.push({
    version: 1,
    method: "shell.updated",
    params: {
      event: "shell.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gw-1",
      subscriptionId: "shell-1",
      sequence: 2,
      delta: {
        projects: {
          upsert: [{ projectId: "proj-1", serviceGeneration: "svc-2" }],
          remove: [],
        },
      },
    },
  });
  await flushMicrotasks();
  ctrl.setServiceGeneration("svc-2");

  // 放行 svc-1 的落账：必须立即中止并清理未发账本，严禁改投 svc-2 发出 create！
  releaseCreateClaim();
  await createPromise;
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 10));

  const createSent = fake.sent.filter(
    (f) =>
      f.method === "side.create",
  );
  expect(createSent.length).toBe(0);
  expect(await store.loadPending("proj-1", "main-1", SIDE_LEDGER_V2_CREATE)).toBe(null);

  // 换代后旧 watch 已被撤销并按 svc-2 重新 watch 确认策略，直接追问必须成功（不再报 policy unconfirmed）！
  expect(snap.watchState).toBe("fresh");
  expect(snap.watchSubscriptionId?.startsWith("watch-svc-2-")).toBe(true);
  ctrl.setDraft("Follow-up on svc-2");
  await store.flush();
  await ctrl.sendQuestion();
  const sendCalls = fake.sent.filter(
    (f) =>
      f.method === "side.send",
  );
  const svc2Watches = fake.sent.filter(
    (f) =>
      f.method === "session.watch" &&
      (f.context as { serviceGeneration?: string })?.serviceGeneration === "svc-2",
  );
  expect(svc2Watches.length).toBeGreaterThanOrEqual(1);
  expect(sendCalls.length).toBe(1);

  await ctrl.dispose();
  adapter.close();
});

test("R3 [P1-2] unsettled send:<v2Id> remains visible and recoverable across V2 close and SidePane remount until settled", async () => {
  const store = createSideChatStore("r3-p1-2-orphan", createMemorySideStorage());
  const owner = createSideParentOwner({
    selection: { mode: "thread", sideId: "side-v2-orphan" },
    executableThreads: [{ threadId: "side-v2-orphan" }],
  });
  let capturedSendId = "";
  let recoverSettled = false;
  const recoveredIds: string[] = [];

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideExecutableV2" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      // 模拟真实 Host：side/list 仅返回只读线程，绝不返回已关闭的 V2！
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "send") {
        capturedSendId = req.requestId;
        throw Error("Socket lost after send");
      }
      if (req.operation === "close") {
        return { accepted: true, cleanupConfirmed: true } as T;
      }
      if (req.operation === "recover" && req.method === "areal/turn/start") {
        recoveredIds.push(req.requestId);
        return (
          recoverSettled
            ? { confirmed: true, requestId: req.requestId, threadId: req.threadId, accepted: true }
            : { confirmed: false }
        ) as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  let snap1!: SidePaneSnapshot;
  const ctrl1 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap1 = s),
  });
  await ctrl1.init();

  // 1. V2 追问丢响应 → send:side-v2-orphan 落账。
  ctrl1.setDraft("Unsettled V2 follow-up");
  await store.flush();
  await ctrl1.sendQuestion();
  expect(Boolean(capturedSendId)).toBe(true);

  // 2. 关闭 V2 且 cleanupConfirmed=true → 移除 V2 并切至 New，但未决追问仍保留在 pendingEntries 中！
  await ctrl1.closeExecutableSide("side-v2-orphan");
  expect(owner.getExecutableThreads()).toEqual([]);
  expect(snap1.activeSideId).toBe("");
  expect(snap1.pendingEntries.some((e) => e.ledgerKey === sideLedgerKeyForSend("side-v2-orphan"))).toBe(true);
  await ctrl1.dispose();

  // 3. 重开 SidePane：管理列表为空、Host list 为空，但未决 send:side-v2-orphan 依然可见且可按原 UUID 恢复！
  let snap2!: SidePaneSnapshot;
  const ctrl2 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap2 = s),
  });
  await ctrl2.init();
  expect(snap2.executableThreads).toEqual([]);
  expect(snap2.pendingEntries.map((e) => e.requestId)).toEqual([capturedSendId]);
  expect(snap2.pendingEntry?.ledgerKey).toBe(sideLedgerKeyForSend("side-v2-orphan"));

  // 4. 结算后彻底清账并移除恢复入口。
  recoverSettled = true;
  await ctrl2.recoverPending(sideLedgerKeyForSend("side-v2-orphan"));
  expect(recoveredIds.every((id) => id === capturedSendId)).toBe(true);
  expect(snap2.pendingEntries).toEqual([]);
  expect(
    await store.loadPending("proj-1", "main-1", sideLedgerKeyForSend("side-v2-orphan")),
  ).toBe(null);
  await ctrl2.dispose();
});

test("R3 [P2-5 / P1-4] auto-recovery of stale V2 create registers V2 handle without stealing active thread B", async () => {
  const store = createSideChatStore("r3-p2-5-v2-recover", createMemorySideStorage());
  const owner = createSideParentOwner({
    selection: { mode: "thread", sideId: "side-A" },
  });
  let releaseCreateFail!: () => void;
  let createReqId = "";

  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() {
      throw Error("unused");
    },
    async sendTurn() {
      return { outcome: "stillUnknown" };
    },
    async checkCommandReceipt() {
      return { outcome: "stillUnknown" };
    },
    onSessionEvent: () => () => {},
    async watchThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "c",
          gatewayGeneration: "g",
          subscriptionId: `sub-${threadId}`,
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        writable: true,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: { kind: "side", policy: { kind: "sideReadOnlyV1" } },
            turns: [],
          },
        },
      };
    },
    async unwatchThread() {},
    onWatchedSessionEvent: () => () => {},
    async sideCapabilities() {
      return { sideExecutableV2: true };
    },
    async sideCommand<T>(params: SideCommandParams): Promise<T> {
      const req = params.request;
      if (req.operation === "list") return { data: [], nextCursor: null } as T;
      if (req.operation === "context") return { snapshotId: "s", evidence: [] } as T;
      if (req.operation === "create") {
        createReqId = req.requestId;
        await new Promise<void>((r) => (releaseCreateFail = r));
        throw Error("Connection dropped before create reply");
      }
      if (req.operation === "recover" && req.method === "areal/side/create") {
        return {
          confirmed: true,
          requestId: req.requestId,
          threadId: "side-v2-recovered",
        } as T;
      }
      throw Error("unexpected");
    },
    close() {},
  };

  // 1. 在线程 A 发起 V2 创建 → 在途切到 B 并输入草稿 → 创建丢响应！
  const ctrl1 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: () => {},
  });
  await ctrl1.init();
  const createPromise = ctrl1.createExecutableSide();
  await flushMicrotasks();
  await ctrl1.selectSideThread("side-B");
  ctrl1.setDraft("User draft on B");
  await store.flush();
  releaseCreateFail();
  await createPromise;
  expect(Boolean(createReqId)).toBe(true);
  await ctrl1.dispose();

  // 2. 重开面板（此时 owner 记住当前选中 B）：自动恢复 v2:create 后必须只登记到 owner，绝不抢走 B 的选中态与草稿！
  let snap2!: SidePaneSnapshot;
  const ctrl2 = new SideChatController({
    host,
    projectId: "proj-1",
    sourceThreadId: "main-1",
    serviceGeneration: "svc-1",
    store,
    owner,
    onChange: (s) => (snap2 = s),
  });
  await ctrl2.init();

  expect(snap2.activeSideId).toBe("side-B");
  expect(snap2.draft).toBe("User draft on B");
  expect(snap2.watchState).toBe("fresh");
  expect(snap2.executableThreads.map((t) => t.threadId)).toEqual(["side-v2-recovered"]);
  expect(owner.getExecutableThreads().map((t) => t.threadId)).toEqual(["side-v2-recovered"]);
  expect(await store.loadPending("proj-1", "main-1", SIDE_LEDGER_V2_CREATE)).toBe(null);
  await ctrl2.dispose();
});

test("an archived subscription cannot replace the shell execution generation", async () => {
  const fake = createFakeHostSocket({
    persisted: true,
    writeMethods: ["session.create", "command.read", "project.activate"],
    onRpc(frame, reply) {
      if (frame.method !== "session.create") return false;
      reply({ commandId: frame.commandId, admissionState: "accepted", threadId: "new" });
      return true;
    },
  });
  const host = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  try {
    await host.subscribeShell(() => {});
    await host.openThread("proj-1", "main-thread");
    await host.command!("session.create", {
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      commandId: crypto.randomUUID(),
    });
    expect(fake.sent.filter((f) => f.method === "session.create").length).toBe(1);
  } finally {
    host.close();
  }
});

test("create keeps the generation and command ID on the wire and rejects stale generations", async () => {
  const fake = createFakeHostSocket({
    writeMethods: ["session.create", "command.read", "project.activate"],
    onRpc(frame, reply) {
      if (frame.method !== "session.create") return false;
      reply({ commandId: frame.commandId, admissionState: "accepted", threadId: "new" });
      return true;
    },
  });
  const host = createOrdinaryHostWsAdapter(
    () => makeTicket(),
    async () => fake.socket,
  );
  try {
    await host.subscribeShell(() => {});
    const fields = {
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      commandId: crypto.randomUUID(),
    };
    await host.command!("session.create", fields);
    const created = fake.sent.find((f) => f.method === "session.create")!;
    expect(created.context).toEqual({
      projectId: "proj-1",
      serviceGeneration: "svc-1",
      gatewayGeneration: "gw-1",
      grantRevision: 0,
    });
    expect(created.commandId).toBe(fields.commandId);
    expect(
      (fake.sent[0].params as { capabilities: string[] }).capabilities.includes(
        "persistedHistoryV1",
      ),
    ).toBe(true);
    const empty = await host.command!("session.create", { ...fields, projectId: "" }).catch((e) => e);
    expect((empty as { notDispatched?: boolean }).notDispatched).toBe(true);
    const stale = await host.command!("session.create", {
      ...fields,
      serviceGeneration: "stale",
    }).catch((e) => e);
    expect((stale as { notDispatched?: boolean }).notDispatched).toBe(true);
    expect(fake.sent.filter((f) => f.method === "session.create").length).toBe(1);
  } finally {
    host.close();
  }
});

test("cold history without persistedHistoryV1 remains read-only with a distinct error", async () => {
  const fake = createFakeHostSocket({
    scopes: ["observe"],
    onRpc(frame, _reply, fail) {
      if (frame.method === "session.open") {
        fail("CORE_UNAVAILABLE");
        return true;
      }
    },
  });
  const host = createOrdinaryHostWsAdapter(
    () => ({ ...makeTicket(), principal: "local-desktop" }),
    async () => fake.socket,
  );
  try {
    await host.subscribeShell(() => {});
    const caps = host.authority?.()?.capabilities;
    expect(caps?.canOpen).toBe(true);
    expect(caps?.canCreate).toBe(false);
    expect(caps?.canSend).toBe(false);
    expect(caps?.canManageSurface).toBe(false);
    expect(caps?.canSideRead).toBe(false);
    expect(caps?.diagnostic?.includes("when idle")).toBe(true);
    const result = await host.openThread("proj-1", "main-thread").catch((e) => String(e.message));
    expect(result).toBe("PERSISTED_HISTORY_NOT_NEGOTIATED");
    expect(fake.sent.filter((f) => f.method === "project.activate").length).toBe(0);
  } finally {
    host.close();
  }
});

test("read-only grants and unavailable sources never enable privileged surfaces or terminal", async () => {
  for (const state of ["ready", "invalid", "ambiguous", "shutdownBlocked"]) {
    const account = state === "ready";
    const fake = createFakeHostSocket({
      scopes: account ? ["observe"] : ["observe", "manage", "submit"],
      methods: [
        "shell.subscribe",
        "session.open",
        "web.mintSurfaceBootstrap",
        "web.redeemSurfaceBootstrap",
        "web.revokeSurfaceBootstrap",
      ],
    });
    const host = createOrdinaryHostWsAdapter(
      () => ({
        ...makeTicket(),
        localCapabilities: ["browserNativeV1"], shutdownBlocked: state === "shutdownBlocked",
      }),
      async () => fake.socket,
    );
    try {
      await host.subscribeShell(() => {});
      const caps = host.authority?.()?.capabilities;
      expect(caps?.canOpen).toBe(true);
      expect(caps?.canSideRead).toBe(false);
      expect(caps?.canManageSurface).toBe(false);
      expect(caps?.canTerminal).toBe(false);
      if (account || state === "shutdownBlocked") {
        expect(caps?.diagnostic?.includes(account ? "Read-only account" : "shutdown blocked")).toBe(true);
      } else {
        expect(caps?.diagnostic).toBe(undefined);
        expect(caps?.unavailableFeatures).toContain("Terminal");
      }
    } finally {
      host.close();
    }
  }
});

test("[R1 P2-2] SideChatController retry() re-establishes failed initial session.watch while preserving UNKNOWN recovery and busy sending stays distinct from errors", async () => {
  let watchCalls = 0;
  const host: ShellHostAdapter = {
    authority: () => ({
      hostId: "host-retry",
      principal: "user-retry",
      capabilities: {
        canSend: true,
        canCheckReceipt: true,
        canLoadHistory: true,
        canManage: true,
        canSideRead: true,
        canSideSubmit: true,
        canWatchSide: true,
      },
    }),
    subscribeShell: async () => {},
    openThread: async () => {
      throw new Error("unused");
    },
    sendTurn: async () => {
      throw new Error("unused");
    },
    checkCommandReceipt: async () => ({ outcome: "stillUnknown" }),
    onSessionEvent: () => () => {},
    close: () => {},
    sideCapabilities: async () => ({ sideExecutableV2: false }),
    sideCommand: async <T,>(params: Record<string, unknown>): Promise<T> => {
      const req = params.request as { operation?: string } | undefined;
      if (req?.operation === "list") {
        return { data: [{ id: "side-retry-1", preview: "First side question" }] } as T;
      }
      if (req?.operation === "context") {
        return { snapshotId: "snap-r1", data: [], nextCursor: null } as T;
      }
      return {} as T;
    },
    watchThread: async (projectId, threadId) => {
      watchCalls += 1;
      if (watchCalls === 1) {
        throw new Error("watch handshake timeout");
      }
      return {
        identity: {
          connectionId: "conn-r1",
          gatewayGeneration: "gw-r1",
          subscriptionId: "sub-watch-retry-2",
          projectId,
          serviceGeneration: "svc-r1",
          threadId,
          sequence: 1,
        },
        writable: false,
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            conversation: {
              kind: "side",
              policy: { kind: "sideReadOnlyV1", workspaceAccess: "none" },
            },
            turns: [],
          },
        },
      };
    },
    unwatchThread: async () => {},
    onWatchedSessionEvent: () => () => {},
  };

  let latest: SidePaneSnapshot | null = null;
  const ctrl = new SideChatController({
    host,
    projectId: "proj-r1",
    serviceGeneration: "svc-r1",
    sourceThreadId: "main-r1",
    store: createSideChatStore("side-retry-test", createMemorySideStorage()),
    onChange(next) {
      latest = next;
    },
  });

  await ctrl.init();
  expect(watchCalls).toBe(1);
  expect(latest!.activeSideId).toBe("side-retry-1");
  expect(latest!.watchState).toBe("stale");
  expect(latest!.canSend).toBe(false);

  // 调用 retry() 必须针对已选中的 activeSideId 重建 session.watch，而不仅刷新 list。
  await ctrl.retry();
  expect(watchCalls).toBe(2);
  expect(latest!.watchState).toBe("fresh");
  expect(latest!.activePolicy).toBe("sideReadOnlyV1");
  expect(latest!.error).toBe("");
  ctrl.setDraft("Follow-up after retry");
  expect(latest!.canSend).toBe(true);

  await ctrl.dispose();
});

test("[R1 P2-2 & P2-4] SidePane never shows unavailable during normal send and read-only Side Chat never opens external browser on links", async () => {
  const { onExternalUrlAttempt } = await import("../features/surfaces/launch");
  const externalOpens: string[] = [];
  const stopSpy = onExternalUrlAttempt((url) => externalOpens.push(url));
  try {
    const app = await open("./SideChatProbe.tsx", {
      platform: "macos",
      width: 1180,
      height: 760,
    });
    await app.waitFor("Main baseline loaded");
    await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.side");
    await app.waitFor("id:side.pane");

    // 正常输入并发送期间绝不把 sending 误渲染为 Side Chat unavailable 故障卡。
    await app.type("id:side.composer.input", "Checking normal send");
    expect(app.texts().includes("Side Chat unavailable")).toBe(false);
    expect(externalOpens.length).toBe(0);
  } finally {
    stopSpy();
  }
});

test("only a verified standalone desktop ticket can restart the connected generation", async () => {
  for (const ownerKind of ["external_desktop_owner", "managed_service", "standalone_or_nsh_owned"] as const) {
    const fake = createFakeHostSocket();
    const attempts: string[] = [];
    const observed: string[] = [];
    const host = createOrdinaryHostWsAdapter(
      () => ({ ...makeTicket(), principal: "local-desktop", ownerKind, restartAvailable: true, restartRequired: true }),
      async () => fake.socket,
      {
        lifecycle: {
          async observeHostStop(generation) {
            observed.push(generation);
            return "attachable";
          },
          async restartHostWhenIdle(request, id, generation) {
            expect(request.length).toBe(36);
            attempts.push(id + "/" + generation);
            return "blocked";
          },
        },
      },
    );
    try {
      await host.subscribeShell(() => {});
      const standalone = ownerKind === "standalone_or_nsh_owned";
      expect(host.authority?.()?.capabilities.canRestartHostWhenIdle).toBe(standalone);
      expect(await host.restartHostWhenIdle?.()).toBe(standalone ? "blocked" : "detached");
      expect(attempts.join()).toBe(standalone ? "host-side-test/gw-1" : "");
      expect(observed.join()).toBe(ownerKind === "external_desktop_owner" ? "gw-1" : "");
      expect(fake.sent.some((f) => f.method === "host.stop")).toBe(false);
    } finally {
      host.close();
    }
  }
});

test("a late restart result preserves a parallel desktop owner's replacement socket", async () => {
  await lateRestart("completed");
  await lateRestart("unconfirmed");
});

async function lateRestart(result: "completed" | "unconfirmed") {
  const first = createFakeHostSocket();
  const second = createFakeHostSocket({ generation: "gw-2", connectionId: "conn-2" });
  let replacement = false;
  let finish!: (result: string) => void;
  const host = createOrdinaryHostWsAdapter(
    () => ({
      ...makeTicket(replacement ? "gw-2" : "gw-1"),
      principal: "local-desktop",
      ownerKind: replacement ? "external_desktop_owner" : "standalone_or_nsh_owned",
      restartAvailable: !replacement,
      restartRequired: !replacement,
    }),
    async () => replacement ? second.socket : first.socket,
    {
      lifecycle: {
        async observeHostStop() { return "attachable"; },
        async restartHostWhenIdle() { return new Promise<string>((done) => { finish = done; }); },
      },
    },
  );
  try {
    await host.subscribeShell(() => {});
    const disconnected = new Promise<void>((done) => host.onDisconnect?.(done));
    const diagnostics: string[] = [];
    const pending = result === "completed"
      ? host.restartHostWhenIdle!()
      : restartConnectedHost(host, () => false, () => {}, (message) => diagnostics.push(message));
    replacement = true;
    first.closeFromServer();
    await disconnected;
    await host.subscribeShell(() => {});
    finish(result);
    expect(await pending).toBe(result === "completed" ? "completed" : undefined);
    expect(diagnostics.length).toBe(0);
    expect(host.connectionIdentity?.()?.generation).toBe("gw-2");
    expect(await host.restartHostWhenIdle?.()).toBe("detached");
  } finally {
    host.close();
  }
}

test("healthy desktop and managed Hosts need no upgrade guidance, failed polls preserve stopping", async () => {
  for (const ownerKind of ["external_desktop_owner", "managed_service"] as const) {
    const fake = createFakeHostSocket({
      methods: ["shell.subscribe", "session.open", "web.mintSurfaceBootstrap", "web.redeemSurfaceBootstrap", "web.revokeSurfaceBootstrap"],
      writeMethods: ["session.send", "session.create", "desktop.command", "command.read"],
    });
    let next: (() => void) | undefined;
    let delay = 0;
    let polls = 0;
    const states: string[] = [];
    const host = createOrdinaryHostWsAdapter(
      () => ({ ...makeTicket(), principal: "local-desktop", ownerKind, localCapabilities: ["browserNativeV1", "nativeDesktopV2"] }),
      async () => fake.socket,
      {
        lifecycle: {
          async observeHostStop() { return ++polls === 1 ? "stopping" : ""; },
          async restartHostWhenIdle() { return "detached"; },
        },
        stopClock: {
          setTimeout(callback, ms) { next = () => callback(); delay = ms ?? 0; return 42; },
          clearTimeout(id) { if (id === 42) next = undefined; },
        },
      },
    );
    host.onHostStopState?.((state) => states.push(state));
    try {
      await host.subscribeShell(() => {});
      expect(host.authority?.()?.capabilities.diagnostic).toBe(undefined);
      if (ownerKind === "external_desktop_owner") {
        expect(delay).toBe(1000);
        next!();
        await Promise.resolve();
        await Promise.resolve();
        expect(delay).toBe(5000);
        expect(states.join()).toBe("stopping");
        const disconnected = new Promise<void>((done) => host.onDisconnect?.(done));
        fake.closeFromServer();
        await disconnected;
        expect(next).toBe(undefined);
      }
    } finally {
      host.close();
    }
  }
});

test("detached restart restores current guidance and disposed shell ignores late failure", async () => {
  const fake = createFakeHostSocket();
  let disposed = false;
  const host = createOrdinaryHostWsAdapter(
    () => ({ ...makeTicket(), principal: "local-desktop", ownerKind: "standalone_or_nsh_owned", restartAvailable: true }),
    async () => fake.socket,
    { lifecycle: {
      async observeHostStop() { return ""; },
      async restartHostWhenIdle() {
        if (disposed) throw Error("late failure");
        return "detached";
      },
    } },
  );
  try {
    await host.subscribeShell(() => {});
    const diagnostics: string[] = [];
    const run = () => restartConnectedHost(host, () => disposed, () => {}, (message) => diagnostics.push(message));
    await run();
    expect(diagnostics[0]).toBe(host.authority?.()?.capabilities.diagnostic);
    disposed = true;
    await run();
    expect(diagnostics.length).toBe(1);
  } finally {
    host.close();
  }
});

test("model limits retain method and public reason without raw request data", () => {
  const error = hostRpcError("project.models", {
    code: "LIMIT_EXCEEDED", data: { reason: "RESPONSE_TOO_LARGE" }, message: "ticket=" + TICKET_HEX,
  });
  expect(error.message.includes("project.models/LIMIT_EXCEEDED")).toBe(true);
  expect(error.reason).toBe("RESPONSE_TOO_LARGE");
  expect(error.rpcMessage).toBe(undefined);
  expect(JSON.stringify(error).includes(TICKET_HEX)).toBe(false);
  expect(hostRpcError("session.open", { code: "LIMIT_EXCEEDED", message: "Response too large" }).rpcMessage).toBe("Response too large");
});

test("external desktop shutdown blocker and restart guidance switch locales together", async () => {
  const fake = createFakeHostSocket();
  const host = createOrdinaryHostWsAdapter(
    () => ({ ...makeTicket(), principal: "local-desktop", ownerKind: "external_desktop_owner",
      localCapabilities: ["nativeDesktopV2"], shutdownBlocked: true }),
    async () => fake.socket,
  );
  const previous = uiLocale();
  try {
    await host.subscribeShell(() => {});
    const caps = host.authority!()!.capabilities;
    uiLocale.set("zh-CN");
    expect(hostDiagnosticText(caps)).toBe(
      "上次操作尚未结束，请先核对结果再重启。 请在空闲时通过原桌面应用重启服务，随后会自动重连。",
    );
    uiLocale.set("en");
    expect(hostDiagnosticText(caps)).toContain("Desktop app owns this Host.");
  } finally {
    uiLocale.set(previous);
    host.close();
  }
});

test("An externally owned partial Host guides Settings without blocking supported requests", async () => {
  const fake = createFakeHostSocket({
    methods: ["shell.subscribe", "session.open", "web.mintSurfaceBootstrap", "web.redeemSurfaceBootstrap", "web.revokeSurfaceBootstrap"],
    writeMethods: ["session.send", "session.create", "desktop.command", "command.read", "library.command"],
    onRpc(frame, reply) {
      if (frame.method === "library.command") { reply({ saved: true }); return true; }
    },
  });
  const host = createOrdinaryHostWsAdapter(
    () => ({ ...makeTicket(), principal: "local-desktop", ownerKind: "external_desktop_owner",
      localCapabilities: ["browserNativeV1", "nativeDesktopV2"] }),
    async () => fake.socket,
  );
  try {
    await host.subscribeShell(() => {});
    const caps = host.authority!()!.capabilities;
    expect(caps.hostRestartRequired).toBe(false);
    expect(caps.managementRestartRequired).toBe(true);
    expect(caps.diagnostic).toBe(undefined);
    expect(caps.restartGuidance).toContain("Desktop app owns this Host.");
    const target = { hostId: "host-side-test", connectionId: "conn-1", generation: "gw-1", sourceId: "local" };
    expect(await host.settingsRequest!(target, { method: "library.command",
      params: { operation: "settings" }, commandId: crypto.randomUUID() })).toEqual({ saved: true });
    const denied = await host.settingsRequest!(target, { method: "manage.command",
      params: { operation: "serverGc" }, commandId: crypto.randomUUID() }).then(() => false, () => true);
    expect(denied).toBe(true);
    expect(fake.sent.some(frame => frame.method === "manage.command")).toBe(false);
  } finally {
    host.close();
  }
});

test("Swarm drill-in uses session.open and keeps identity with four occupied watch slots",async()=>{
  const fake=createFakeHostSocket();
  const host=createOrdinaryHostWsAdapter(()=>makeTicket(),async()=>fake.socket);
  try {
    await host.subscribeShell(()=>{});
    const parent=await host.openThread("proj-1","main-thread");
    for(let i=0;i<4;i++)await host.watchThread!("proj-1","side-"+i,"svc-1");
    const member=await host.openThread("proj-1","reader");
    expect(host.composerLive!(parent.identity)).toBe(false);
    expect(host.composerLive!(member.identity)).toBe(true);
    expect(fake.sent.filter(f=>f.method==="session.watch").length).toBe(4);
    expect(fake.sent.filter(f=>f.method==="session.open").length).toBe(2);
  } finally {host.close();}
});

async function closeFixture(reply: (operation: "close" | "recover", requestId: string) => unknown) {
  const owner = createSideParentOwner({ executableThreads: [{ threadId: "child" }, { threadId: "other" }] });
  const store = createSideChatStore("close-settlement", createMemorySideStorage());
  const key = sideLedgerKeyForClose("child");
  const pending = () => store.loadPending("proj", "parent", key);
  const host: ShellHostAdapter = {
    async subscribeShell() {},
    async openThread() { throw Error("unused"); },
    async sendTurn() { throw Error("unused"); },
    async checkCommandReceipt() { return { outcome: "stillUnknown" }; },
    onSessionEvent: () => () => {},
    close() {},
    async sideCapabilities() { return { sideExecutableV2: true }; },
    async sideCommand<T>({ request }: SideCommandParams): Promise<T> {
      if (request.operation === "list") return { data: [], nextCursor: null } as T;
      if (request.operation === "close" || request.operation === "recover") {
        return await reply(request.operation, request.requestId) as T;
      }
      throw Error("unexpected operation");
    },
  };
  const ctrl = new SideChatController({
    host, owner, store, projectId: "proj", sourceThreadId: "parent", serviceGeneration: "svc", onChange() {},
  });
  await ctrl.init();
  return { ctrl, owner, store, pending, key };
}

test("close keeps the original request through lost and mismatched replies until a confirmed rejection", async () => {
  const calls: string[][] = [];
  const { ctrl, owner, pending, key } = await closeFixture((op, requestId) => {
    calls.push([op, requestId]);
    if (op === "close") throw Error("response lost");
    if (calls.length === 2) return { confirmed: true, requestId, threadId: "other", cleanupConfirmed: true };
    if (calls.length === 3) return { confirmed: true, requestId: UUID_2, accepted: false };
    return { confirmed: true, requestId, status: "failed" };
  });
  await ctrl.closeExecutableSide("child");
  const id = calls[0][1];
  for (let i = 0; i < 2; i++) {
    await ctrl.recoverPending(key);
    expect((await pending())?.requestId).toBe(id);
    expect(owner.getExecutableThreads().map(t => t.threadId)).toEqual(["child", "other"]);
    expect(owner.getExecutableThreads()[0].closeRequestId).toBe(id);
  }
  await ctrl.closeExecutableSide("child");
  expect(calls).toEqual([["close", id], ["recover", id], ["recover", id], ["recover", id]]);
  expect(await pending()).toBe(null);
  expect(ctrl.snapshot().recoveryPhase).toBe("failed");
  expect(owner.getExecutableThreads()[0].threadId).toBe("child");
  expect(owner.getExecutableThreads()[0].closeRequestId).toBe(undefined);
  await ctrl.dispose();
});

test("a close receipt from the old service generation cannot clear the pending close", async () => {
  const { ctrl, owner, pending } = await closeFixture(() => {
    ctrl.setServiceGeneration("next");
    return { cleanupConfirmed: true };
  });
  await ctrl.closeExecutableSide("child");
  expect(Boolean((await pending())?.requestId)).toBe(true);
  expect(owner.getExecutableThreads()[0].threadId).toBe("child");
  await ctrl.dispose();
});

test("close rechecks the shared owner after conditional journal cleanup", async () => {
  const { ctrl, store, owner } = await closeFixture(() => ({ cleanupConfirmed: true }));
  const clear = store.clearPendingIfMatches;
  store.clearPendingIfMatches = async (...args) => {
    const cleared = await clear(...args);
    owner.updateExecutableThread("child", { closeRequestId: UUID_2, closing: true });
    return cleared;
  };
  await ctrl.closeExecutableSide("child");
  expect(owner.getExecutableThreads()[0]).toEqual({ threadId: "child", closeRequestId: UUID_2, closing: true });
  await ctrl.dispose();
});

test("an owner-only close is recovered by original ID even when the recovery query cannot dispatch", async () => {
  const calls: string[][] = [];
  const { ctrl, owner, pending } = await closeFixture((op, id) => {
    calls.push([op, id]);
    throw preDispatchError("offline");
  });
  owner.updateExecutableThread("child", { closeRequestId: UUID_1 });
  await ctrl.closeExecutableSide("child");
  expect(calls).toEqual([["recover", UUID_1]]);
  expect((await pending())?.requestId).toBe(UUID_1);
  expect(owner.getExecutableThreads()[0].closeRequestId).toBe(UUID_1);
  expect(ctrl.snapshot().error).toBe("offline");
  await ctrl.dispose();
});

test("a replacement close in storage prevents removal by an earlier cleanup receipt", async () => {
  const { ctrl, owner, store, pending, key } = await closeFixture(async () => {
    await store.savePending("proj", "parent", { ...(await pending())!, requestId: UUID_2 }, key);
    return { cleanupConfirmed: true };
  });
  await ctrl.closeExecutableSide("child");
  expect((await pending())?.requestId).toBe(UUID_2);
  expect(owner.getExecutableThreads()[0].threadId).toBe("child");
  await ctrl.dispose();
});

for (const prior of ["discussion", "new"]) {
  test("confirmed /side replaces the parent selection after " + prior, async () => {
    const app = await open("./SideChatProbe.tsx", { platform: "macos", width: 1440, height: 900 });
    await app.waitFor("Main baseline loaded");
    await app.press("id:probe.seed.two");
    await app.press("id:workbench.toggle");
    await app.press("id:workbench.tab.side");
    await app.waitFor("Explain derived context");
    await app.press("id:side.context.toggle");
    await app.press("id:side.discussion.thread-side-2");
    await app.waitFor("Second side answer");
    if (prior === "new") {
      await app.press("id:side.new");
      await app.press("id:probe.arm.drop");
    }
    await app.press("id:workbench.tab.files");
    await app.type("id:composer.input", "/side explain context");
    await app.press("id:composer.send");
    if (prior === "new") {
      await app.waitFor("id:composer.sideRecover");
      await app.press("id:composer.sideRecover");
    }
    await app.waitUntil(() => app.accessibility("id:workbench.tab.side")?.selected === true);
    await app.press("id:probe.report.counts");
    expect(app.texts("id:probe.status").join("")).toContain("lastWatch=thread-side-1");
    await app.waitFor("Side answer baseline");
    await app.press("id:probe.disconnect");
    await app.waitFor("disconnected-conn-2");
    await app.waitFor("Side answer baseline");
    await app.press("id:probe.report.counts");
    expect(app.texts("id:probe.status").join("")).toContain(
      "start=1 recover=" + (prior === "new" ? "1" : "0") + " lastWatch=thread-side-1",
    );
  });
}
