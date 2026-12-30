import { cleanup, mount, signal, Text, View, type WebViewRef } from "nsh";
import { Window } from "nsh/desktop";
import { AppShell } from "../app-shell/AppShell";
import type { ModeAPolicy } from "../ext/areal-nsh-native/modeA";
import type { ManageSurface } from "../features/surfaces/launch";
import type {
  ManageTerminateReason,
  ManageWebViewRef,
  ManageWindowSession,
  ModeABinding,
  ModeAWindowRole,
} from "../features/surfaces/ManageWindow";
import type {
  OpenSourceResolutionOutcome,
  WorkspaceSurfaceOwner,
} from "../features/surfaces/WorkspaceSlot";
import type { TerminalChannelLike } from "../features/terminal/TerminalPane";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";

const ORIGIN = "http://127.0.0.1:42901";
const PORT = 42901;

type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FakeSocket = {
  push: (frame: unknown) => void;
  drop: () => void;
  closed: boolean;
};

/**
 * 面向 R5b R1 全量验收的真实生产 `<AppShell>` + 真实 `createOrdinaryHostWsAdapter` 探针：
 * 通过内存态 Stateful Host WS 服务驱动 P1-1 / P1-2 / P1-3 / P1-4 / P2-1 / P2-2 / P2-3 全链路真实行为。
 */
export function mountModeAR1AppShellProbe() {
  let trajectoryReads = 0;
  let connSeq = 0;
  let ticketSeq = 0;
  let activeSocket: FakeSocket | null = null;
  let hostGeneration = "gen-r1-1";
  let isolatedStoreSupported = true;

  // 每个项目的实时 serviceGeneration（初始由 shell.subscribe 下发，随后经 shell.updated delta 变更）。
  const projectGenerations = new Map<string, string>([
    ["proj-a", "svc-a-1"],
    ["proj-b", "svc-b-1"],
    ["exec-proj-x", "svc-x-1"],
    ["bot-proj-y", "svc-y-1"],
  ]);

  // 真实 Host 命令回执存储：已受理写入永不因槽位切换或父 WS 断连回滚。
  const acceptedReceipts = new Map<
    string,
    { commandId: string; method: string; value: unknown; settles: number }
  >();

  // 可控的 Host 撤权、session.open、session.create、library.command 与 resolve* 钩子。
  const failRevokeRemaining = new Map<string, number>();
  let holdNextRevoke: Deferred<void> | null = null;
  const revokeCalls: Array<{ windowInstanceId: string; committedDocumentGeneration: number }> = [];
  const sessionOpenRequests: Array<{
    projectId: string;
    threadId: string;
    expectedServiceGeneration?: string;
  }> = [];
  const closedSessionSubscriptions: string[] = [];
  let failNextOpenError: string | null = null;
  let overrideNextOpenServiceGeneration: string | null = null;
  let holdNextSessionOpen: Deferred<void> | null = null;
  let holdNextCreate: Deferred<void> | null = null;
  let holdNextLibraryReply = false;
  let lastHeldLibraryWrite: {
    commandId: string;
    requestId: string;
    dropReply: () => void;
  } | null = null;
  let createSeq = 0;
  let shellSequence = 1;
  const createdThreadsProjA: Array<{ id: string; name: string }> = [];

  // 严格 G1 唯一主槽守卫 + 每实例 exact-once 释放计数 + 按真实挂载 ref 成对统计 WebView 重叠（不依赖 activeSlotSession）。
  let activeMainSlotGuardId: string | null = null;
  const guardRevokeCountById = new Map<string, number>();
  const allocatedSlotUuids = new Set<string>();
  const mountedSlotRefs = new Set<WebViewRef>();
  const slotRefByInstanceId = new Map<string, WebViewRef>();
  let maxConcurrentSlotWebViews = 0;
  let latestPendingRevocationCount = 0;

  const registerPolicy = (policy: ModeAPolicy): ModeABinding => {
    const role = policy.windowRole ?? "child_window";
    if (role === "main_slot") {
      if (policy.surface === "settings") throw Error("settings forbidden in main_slot");
      if (activeMainSlotGuardId !== null) {
        throw Error(`concurrent main_slot guard overlap: ${activeMainSlotGuardId}`);
      }
      activeMainSlotGuardId = policy.windowInstanceId;
    }
    let released = false;
    return {
      props: {
        incognito: true,
        allowNavigation: [`${policy.windowInstanceId}.mode-a.invalid`],
      },
      revoke: () => {
        guardRevokeCountById.set(
          policy.windowInstanceId,
          (guardRevokeCountById.get(policy.windowInstanceId) ?? 0) + 1,
        );
        if (!released) {
          released = true;
          if (role === "main_slot" && activeMainSlotGuardId === policy.windowInstanceId) {
            activeMainSlotGuardId = null;
          }
        }
      },
    };
  };

  // Fake Terminal PTY channel：用于 P1-3 证明切换管理槽绝不触发 processTerminate，且回到 Chat 仍持续输出。
  let ptyStartCount = 0;
  const ptyTerminateCount = signal(0);
  const ptyCleanupConfirmed = signal(0);
  let ptyOutputTicks = 0;
  let ptyPendingRead = true;
  let ptySeq = 0;
  let ptyByteCursor = 0;
  const ptyChannelFactory = (): TerminalChannelLike => ({
    async call(operation: string, _params: string) {
      if (operation === "processStart") {
        ptyStartCount += 1;
        ptyPendingRead = true;
        ptySeq = 0;
        ptyByteCursor = 0;
        return JSON.stringify({ leaseId: `lease-${ptyStartCount}`, streamGeneration: "pty-g1" });
      }
      if (operation === "processSubscribe") {
        return JSON.stringify({ accepted: false });
      }
      if (operation === "processRead") {
        ptySeq += 1;
        if (ptyPendingRead) {
          ptyPendingRead = false;
          ptyOutputTicks += 1;
          const chunk = `pty-tick-${ptyOutputTicks}\r\n`;
          ptyByteCursor += chunk.length;
          return JSON.stringify({
            streamGeneration: "pty-g1",
            seq: ptySeq,
            byteCursor: ptyByteCursor,
            dataBase64: btoa(chunk),
            truncated: false,
            gap: false,
            closed: false,
            exitCode: null,
          });
        }
        return JSON.stringify({
          streamGeneration: "pty-g1",
          seq: ptySeq,
          byteCursor: ptyByteCursor,
          dataBase64: "",
          truncated: false,
          gap: false,
          closed: false,
          exitCode: null,
        });
      }
      if (operation === "processTerminate") {
        ptyTerminateCount.set(ptyTerminateCount() + 1);
        return JSON.stringify({ closed: true });
      }
      if (operation === "processSubmission") {
        ptyCleanupConfirmed.set(ptyCleanupConfirmed() + 1);
        return JSON.stringify({ confirmed: true, result: { closed: true } });
      }
      return JSON.stringify({ ok: true });
    },
    close() {},
  });

  let activationCount = 0;
  let holdActivation: Deferred<void> | undefined;
  let blockActivation = false;
  const makeProjectsSnapshot = () => [
    {
      projectId: "proj-a",
      serviceGeneration: projectGenerations.get("proj-a"),
      summaries: {
        items: [
          { id: "thr-a", name: "Thread A" },
          { id: "thr-b", name: "Thread B" },
          ...createdThreadsProjA,
        ],
      },
    },
    {
      projectId: "proj-b",
      serviceGeneration: projectGenerations.get("proj-b") ?? "svc-b-1",
      summaries: {
        items: [{ id: "thr-b2", name: "Thread B2" }],
      },
    },
    {
      projectId: "exec-proj-x",
      serviceGeneration: projectGenerations.get("exec-proj-x") ?? "svc-x-1",
      summaries: {
        items: [{ id: "thr-task-5", name: "Task Run 5" }],
      },
    },
    {
      projectId: "bot-proj-y",
      serviceGeneration: projectGenerations.get("bot-proj-y") ?? "svc-y-1",
      summaries: {
        items: [{ id: "thr-bot-10", name: "Bot Thread 10" }],
      },
    },
  ];

  let activeConnId = "";
  let activeSubId = "";

  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-r1",
      generation: hostGeneration,
      ticket: "a".repeat(64),
      principal: "local-desktop",
      localCapabilities: ["nativeDesktopV2"],
    }),
    async () => {
      const connectionId = `conn-r1-${++connSeq}`;
      activeConnId = connectionId;
      activeSubId = `sub-${connSeq}`;
      const queue: string[] = [];
      let waiter: ((value: string | null) => void) | null = null;
      let closed = false;
      const push = (frame: unknown) => {
        if (closed) return;
        const raw = JSON.stringify(frame);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(raw);
        } else {
          queue.push(raw);
        }
      };
      const drop = () => {
        if (closed) return;
        closed = true;
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(null);
        }
      };
      const sock: FakeSocket = { push, drop, closed: false };
      activeSocket = sock;
      return {
        async write(raw: string) {
          const msg = JSON.parse(raw) as {
            id: string;
            method: string;
            commandId?: string;
            params?: Record<string, unknown>;
            context?: Record<string, unknown>;
          };
          const params = msg.params ?? {};
          if (msg.method === "hello") {
            push({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                transport: "loopback",
                scopes: ["observe", "submit", "approve", "manage"],
                hostId: "host-r1",
                generation: hostGeneration,
                gatewayGeneration: hostGeneration,
                connectionId,
                methods: [
                  "session.open",
                  "subscription.close",
                  "shell.subscribe",
                  "web.mintSurfaceBootstrap",
                  "web.redeemSurfaceBootstrap",
                  "web.revokeSurfaceBootstrap",
                  "manage.read",
                  "library.command",
                  "command.read",
                ],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                  "persistedHistoryV1",
                ],
                writeMethods: [
                  "project.activate",
                  "session.send",
                  "session.create",
                  "desktop.command",
                  "library.command",
                  "command.read",
                  "manage.read",
                  "manage.command",
                ],
              },
            });
            return;
          }
          if (msg.method === "project.activate") {
            const projectId = msg.context?.projectId;
            if (projectId !== "proj-a") throw Error("wrong activation target");
            activationCount++;
            if (blockActivation) {
              push({ version: 1, id: msg.id, result: { projectId, state: "blocked" } });
              return;
            }
            await holdActivation?.promise;
            const serviceGeneration = "svc-a-awake";
            projectGenerations.set(projectId, serviceGeneration);
            push({ version: 1, id: msg.id, result: { projectId, serviceGeneration, state: "ready" } });
            return;
          }
          if (msg.method === "shell.subscribe") {
            shellSequence = 1;
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId,
                gatewayGeneration: hostGeneration,
                subscriptionId: activeSubId,
                sequence: shellSequence,
                snapshot: {
                  projects: makeProjectsSnapshot(),
                  navigation: [],
                },
              },
            });
            return;
          }
          if (msg.method === "session.create") {
            const commandId = String(msg.commandId ?? params.commandId ?? "");
            const projectId = String(msg.context?.projectId ?? params.projectId ?? "proj-a");
            if (holdNextCreate) {
              const gate = holdNextCreate;
              holdNextCreate = null;
              await gate.promise;
            }
            const newId = `thr-created-${++createSeq}`;
            if (projectId === "proj-a") {
              createdThreadsProjA.push({ id: newId, name: `Created ${createSeq}` });
            }
            push({
              version: 1,
              id: msg.id,
              result: {
                commandId,
                projectId,
                admissionState: "accepted",
                submissionUnknown: false,
                threadId: newId,
              },
            });
            push({
              version: 1,
              method: "shell.updated",
              params: {
                event: "shell.updated",
                connectionId,
                gatewayGeneration: hostGeneration,
                subscriptionId: activeSubId,
                sequence: ++shellSequence,
                delta: {
                  projects: {
                    upsert: [
                      {
                        projectId: "proj-a",
                        serviceGeneration: projectGenerations.get("proj-a") ?? "svc-a-1",
                        summaries: {
                          items: [
                            { id: "thr-a", name: "Thread A" },
                            { id: "thr-b", name: "Thread B" },
                            ...createdThreadsProjA,
                          ],
                        },
                      },
                    ],
                    remove: [],
                  },
                  navigation: { upsert: [], remove: [] },
                },
              },
            });
            return;
          }
          if (msg.method === "session.open") {
            const projectId = String(msg.context?.projectId ?? params.projectId ?? "");
            const threadId = String(params.threadId ?? "");
            const expectedGen =
              typeof msg.context?.serviceGeneration === "string"
                ? msg.context.serviceGeneration
                : undefined;
            sessionOpenRequests.push({
              projectId,
              threadId,
              ...(expectedGen ? { expectedServiceGeneration: expectedGen } : {}),
            });
            if (holdNextSessionOpen) {
              const gate = holdNextSessionOpen;
              holdNextSessionOpen = null;
              await gate.promise;
            }
            if (failNextOpenError) {
              const errCode = failNextOpenError;
              failNextOpenError = null;
              push({
                version: 1,
                id: msg.id,
                error: { code: errCode, message: "simulated session.open failure" },
              });
              return;
            }
            const returnedGen =
              overrideNextOpenServiceGeneration ?? projectGenerations.get(projectId) ?? "svc-a-1";
            overrideNextOpenServiceGeneration = null;
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId,
                gatewayGeneration: hostGeneration,
                subscriptionId: `sess-${projectId}-${threadId}-${sessionOpenRequests.length}`,
                projectId,
                serviceGeneration: returnedGen,
                threadId,
                sequence: 1,
                writable: true,
                access: { kind: "live" },
                snapshot: {
                  thread: {
                    id: threadId,
                    name: `Title ${threadId}`,
                    updatedAt: 1,
                    turns: [
                      {
                        id: `turn-${threadId}`,
                        status: "completed",
                        items: [
                          { id: `u-${threadId}`, type: "userMessage", text: `Prompt ${threadId}` },
                          { id: `a-${threadId}`, type: "assistantMessage", text: `Loaded ${threadId}` },
                        ],
                      },
                    ],
                  },
                  history: { view: "own", complete: true },
                },
              },
            });
            return;
          }
          if (msg.method === "subscription.close" || msg.method === "session.close") {
            if (typeof params.subscriptionId === "string") {
              closedSessionSubscriptions.push(params.subscriptionId);
            }
            push({ version: 1, id: msg.id, result: { closed: true } });
            return;
          }
          if (msg.method === "web.mintSurfaceBootstrap") {
            push({
              version: 1,
              id: msg.id,
              result: {
                bootstrapGrant: `grant-${++ticketSeq}`,
                expiresAt: Date.now() + 15_000,
              },
            });
            return;
          }
          if (msg.method === "web.redeemSurfaceBootstrap") {
            push({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                hostId: "host-r1",
                generation: hostGeneration,
                origin: ORIGIN,
                websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
                expiresAt: Date.now() + 15_000,
                scopedWsTicket: `scoped-ticket-${++ticketSeq}`,
              },
            });
            return;
          }
          if (msg.method === "web.revokeSurfaceBootstrap") {
            const wid = String(params.windowInstanceId ?? "");
            const docGen = Number(params.committedDocumentGeneration ?? 0);
            revokeCalls.push({ windowInstanceId: wid, committedDocumentGeneration: docGen });
            if (holdNextRevoke) {
              const gate = holdNextRevoke;
              holdNextRevoke = null;
              await gate.promise;
            }
            const rem = failRevokeRemaining.get(wid) ?? 0;
            if (rem > 0) {
              if (rem === 1) failRevokeRemaining.delete(wid);
              else failRevokeRemaining.set(wid, rem - 1);
              push({
                version: 1,
                id: msg.id,
                error: { code: "CORE_UNAVAILABLE", message: "simulated delayed revoke" },
              });
              return;
            }
            push({ version: 1, id: msg.id, result: { revoked: true } });
            return;
          }
          if (msg.method === "manage.read" && params.operation === "executionTrace") {
            trajectoryReads++;
            push({ version: 1, id: msg.id, result: {
              threadId: params.threadId, title: "Trace", readAtMs: 100,
              page: { data: [], complete: true },
            } });
            return;
          }
          if (
            msg.method === "manage.read" &&
            (params.operation === "task" || params.operation === "taskRun")
          ) {
            push({
              version: 1,
              id: msg.id,
              result:
                params.operation === "taskRun"
                  ? { id: String(params.runId ?? "run-1") }
                  : { id: params.taskId, runs: [] },
            });
            return;
          }
          if (msg.method === "desktop.command") {
            const requestId = String(params.commandId ?? params.requestId ?? "");
            if (requestId && !acceptedReceipts.has(requestId)) {
              acceptedReceipts.set(requestId, {
                commandId: requestId,
                method: "library.command",
                value: { directory: params.directory ?? "/tmp/default" },
                settles: 1,
              });
            }
            push({
              version: 1,
              id: msg.id,
              result: {
                ok: true,
                commandId: requestId,
                requestId,
                directory: params.directory ?? "/tmp/default",
                value: { directory: params.directory ?? "/tmp/default" },
              },
            });
            return;
          }
          if (msg.method === "library.command") {
            const commandId = String(msg.commandId ?? params.commandId ?? "");
            const existing = acceptedReceipts.get(commandId);
            if (commandId) {
              if (!existing) {
                acceptedReceipts.set(commandId, {
                  commandId,
                  method: "library.command",
                  value: { key: params.key, value: params.value },
                  settles: 1,
                });
              } else {
                // 重复提交同一 commandId 时递增 settles，确保任何重放都能被断言捕获！
                existing.settles += 1;
              }
            }
            if (holdNextLibraryReply) {
              holdNextLibraryReply = false;
              const reqId = String(msg.id);
              // 模拟 Host 已受理且落库，但暂缓向正在关闭的限域页面回传响应，待页面切槽/关窗后再丢弃响应触发 UNKNOWN。
              lastHeldLibraryWrite = {
                commandId,
                requestId: reqId,
                dropReply: () => {
                  push({
                    version: 1,
                    id: msg.id,
                    error: {
                      code: "SUBMISSION_UNKNOWN",
                      message: "reply dropped after Host admission while page closed",
                      commandId,
                      submissionUnknown: true,
                    },
                  });
                },
              };
              return;
            }
            push({
              version: 1,
              id: msg.id,
              result: { commandId, admissionState: "accepted", receipt: { ok: true } },
            });
            return;
          }
          if (msg.method === "command.read") {
            const commandId = String(params.commandId ?? "");
            const rec = acceptedReceipts.get(commandId);
            if (!rec) {
              push({
                version: 1,
                id: msg.id,
                result: { commandId, admissionState: "notFound" },
              });
              return;
            }
            push({
              version: 1,
              id: msg.id,
              result: {
                commandId: rec.commandId,
                method: rec.method,
                admissionState: "accepted",
                submissionUnknown: false,
                receipt: rec.value,
              },
            });
            return;
          }
          push({ version: 1, id: msg.id, result: { ok: true } });
        },
        async read() {
          if (queue.length > 0) return queue.shift()!;
          if (closed) return null;
          return new Promise<string | null>((resolve) => {
            waiter = resolve;
          });
        },
        async close() {
          drop();
        },
      };
    },
  );

  // 追踪真实 AppShell 挂载与状态。
  let openModeA: (kind: "trajectory", options?: { role?: ModeAWindowRole }) => Promise<void>;
  let openSurfaceFn:
    | ((kind: ManageSurface, options?: { role?: ModeAWindowRole }) => Promise<void>)
    | null = null;
  let closeSlotFn:
    | ((reason?: ManageTerminateReason, restoreFocus?: boolean) => Promise<void>)
    | null = null;
  let selectThreadFn: ((target: { projectId: string; threadId: string }) => Promise<void>) | null =
    null;
  let newConversationFn: (() => void) | null = null;

  let activeSettingsSession: ManageWindowSession | null = null;
  let activeSlotSession: ManageWindowSession | null = null;
  const surfaceOwnerSig = signal<WorkspaceSurfaceOwner>("chat");
  let composerRestores = 0;
  let lastOpenSourceOutcome: OpenSourceResolutionOutcome | null = null;
  const openSourceOutcomes: OpenSourceResolutionOutcome[] = [];
  const latestOutcome = (): OpenSourceResolutionOutcome | undefined =>
    openSourceOutcomes[openSourceOutcomes.length - 1];
  const injectedScriptsBySession = new WeakMap<ManageWindowSession, string[]>();
  const attachedFakeSessions = new WeakSet<ManageWindowSession>();

  const attachFakeWebView = (session: ManageWindowSession) => {
    if (attachedFakeSessions.has(session)) return;
    attachedFakeSessions.add(session);
    const scripts: string[] = [];
    injectedScriptsBySession.set(session, scripts);
    const fakeRef: ManageWebViewRef = {
      injectJavaScript(script: string) {
        scripts.push(script);
        if (script.includes('postMessage("hint:ready")')) {
          queueMicrotask(() => session.handleMessage("hint:ready"));
          return;
        }
        const ackMatch = /postMessage\("(ack:[0-9a-f-]+:)"/.exec(script);
        if (ackMatch) {
          queueMicrotask(() => session.handleMessage(`${ackMatch[1]}true`));
        }
      },
      reload() {},
    };
    session.attachWebView(fakeRef);
  };

  const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error(`Timeout waiting for ${label}`);
  };

  const enterAndCommitSlot = async (surface: "trajectory") => {
    await openModeA(surface);
    await waitUntil(
      () => activeSlotSession !== null && activeSlotSession.target.surface === surface,
      `slot ${surface} created`,
    );
    const s = activeSlotSession!;
    await waitUntil(() => slotRefByInstanceId.has(s.windowInstanceId), "mounted slot entry");
    attachFakeWebView(s);
    const ok = await s.onLoadCommit(s.expectedUrl);
    if (!ok) throw Error(`slot ${surface} commit failed`);
    return s;
  };

  const statusText = signal("ready");
  const runAction = (name: string, fn: () => Promise<string>) => {
    statusText.set(`running:${name}`);
    void fn()
      .then((res) => statusText.set(`pass:${name}:${res}`))
      .catch((err) => statusText.set(`fail:${name}:${String(err)}`));
  };

  const runTrajectory = () =>
    runAction("trajectory", async () => {
      const stop = async () => {
        projectGenerations.delete("proj-a");
        await adapter.refreshShell!();
        if (adapter.liveServiceGeneration?.("proj-a")) throw Error("project still running");
      };
      await stop();
      // 停机项目启动时，Host 可先推送项目代际，Chat 重开同一线程后才收到激活回执。
      holdActivation = createDeferred();
      const cold = openSurfaceFn!("trajectory");
      await waitUntil(() => activationCount === 1, "cold activation");
      const before = sessionOpenRequests.length;
      projectGenerations.set("proj-a", "svc-a-awake");
      activeSocket?.push({
        version: 1,
        method: "shell.updated",
        params: {
          event: "shell.updated",
          connectionId: activeConnId,
          gatewayGeneration: hostGeneration,
          subscriptionId: activeSubId,
          sequence: ++shellSequence,
          delta: {
            projects: { upsert: [makeProjectsSnapshot()[0]], remove: [] },
            navigation: { upsert: [], remove: [] },
          },
        },
      });
      await waitUntil(
        () => sessionOpenRequests.slice(before).some(
          (r) => r.projectId === "proj-a" && r.threadId === "thr-a",
        ),
        "same thread reopened",
      );
      holdActivation.resolve();
      await cold;
      if (activationCount !== 1 || adapter.liveServiceGeneration?.("proj-a") !== "svc-a-awake")
        throw Error("opened trajectory without activating its stopped project");
      await waitUntil(() => trajectoryReads === 1, "native trace read after project activation");
      if (activeSlotSession || surfaceOwnerSig() !== "trajectory") throw Error("missing native trajectory");
      await closeSlotFn!("button_close", true);
      await openSurfaceFn!("trajectory");
      if (activationCount !== 1) throw Error("reactivated live project");
      await closeSlotFn!("button_close", true);
      await stop();
      holdActivation = createDeferred();
      const opening = openSurfaceFn!("trajectory");
      await waitUntil(() => activationCount === 2, "pending activation");
      await openSurfaceFn!("tasks");
      holdActivation.resolve();
      await opening;
      if (surfaceOwnerSig() !== "tasks") throw Error("late activation replaced Tasks");
      await stop();
      blockActivation = true;
      await openSurfaceFn!("trajectory", { role: "child_window" });
      if (Number(activationCount) !== 3 || activeSettingsSession || surfaceOwnerSig() !== "tasks")
        throw Error("blocked activation should preserve Tasks without opening a child window");
      return "cold-live-stale";
    });

  // === Scenario 1: P1-3 Terminal PTY survives Chat -> Native Tasks -> Native Trajectory -> Chat ===
  const runTerminalPreservation = () =>
    runAction("p1-3", async () => {
      await waitUntil(() => ptyStartCount === 1 && ptyOutputTicks >= 1, "pty started");
      await openSurfaceFn!("tasks");
      await waitUntil(() => surfaceOwnerSig() === "tasks", "native tasks opened");
      if (ptyTerminateCount() !== 0) throw Error(`pty terminated on tasks: ${ptyTerminateCount()}`);
      await openSurfaceFn!("trajectory");
      await waitUntil(() => surfaceOwnerSig() === "trajectory" && !activeSlotSession, "native trace opened");
      if (ptyTerminateCount() !== 0) throw Error(`pty terminated on trajectory: ${ptyTerminateCount()}`);
      await closeSlotFn!("button_close", true);
      await waitUntil(() => surfaceOwnerSig() === "chat", "back to chat");
      if (ptyTerminateCount() !== 0) throw Error(`pty terminated on return: ${ptyTerminateCount()}`);
      // 模拟回到 Chat 后 PTY 继续产生输出。
      ptyPendingRead = true;
      await waitUntil(() => ptyOutputTicks >= 2, "pty continued output after return");
      return `starts=${ptyStartCount},terms=${ptyTerminateCount()},ticks=${ptyOutputTicks}`;
    });

  // === Scenario 2: P1-1 Unified nav epoch races (Trajectory Mode A) ===
  const runNavEpochRaces = () =>
    runAction("p1-1", async () => {
      // (a) Reverse race: Trajectory waiting on revoke while user selects Thread B -> B wins!
      const trajSlot = await enterAndCommitSlot("trajectory");
      const revGate = createDeferred<void>();
      holdNextRevoke = revGate;
      const closing = closeSlotFn!("button_close", false);
      await waitUntil(() => revokeCalls.some((r) => r.windowInstanceId === trajSlot.windowInstanceId), "slot close reached revoke");
      const selectB = selectThreadFn!({ projectId: "proj-a", threadId: "thr-b" });
      revGate.resolve();
      await Promise.all([closing, selectB]);
      if (surfaceOwnerSig() !== "chat" || activeSlotSession !== null) {
        throw Error(`reverse race left stale slot: owner=${surfaceOwnerSig()}`);
      }

      // (b) Positive race: New conversation -> switch to Trajectory before session.create settles -> Trajectory stays open!
      await selectThreadFn!({ projectId: "proj-a", threadId: "thr-a" });
      const createGate = createDeferred<void>();
      holdNextCreate = createGate;
      newConversationFn!();
      await openSurfaceFn!("trajectory");
      createGate.resolve();
      await waitUntil(() => createdThreadsProjA.length >= 1, "async session.create settled");
      await new Promise((r) => setTimeout(r, 30));
      if (surfaceOwnerSig() !== "trajectory" || activeSlotSession !== null) {
        throw Error(`late session.create hijacked newer Trajectory slot: owner=${surfaceOwnerSig()}`);
      }
      await closeSlotFn!("button_close", true);
      return "nav-races-verified";
    });

  // === Scenario 3: P2-2 slotReturnToken restores focus on Chat return ===
  const runFocusAndAppearance = () =>
    runAction("p2-2-p2-3", async () => {
      await selectThreadFn!({ projectId: "proj-a", threadId: "thr-a" });
      await openSurfaceFn!("trajectory");
      await waitUntil(() => surfaceOwnerSig() === "trajectory" && !activeSlotSession, "native trace opened");
      const restoresBeforeClose = composerRestores;
      await closeSlotFn!("button_close", true);
      await waitUntil(() => surfaceOwnerSig() === "chat", "closed Trajectory back to A");
      if (composerRestores <= restoresBeforeClose) {
        throw Error(`P2-2 failed: focus did not restore after closing Trajectory (${composerRestores})`);
      }
      return "focus-restored+native-settings";
    });

  // === Scenario 4: P2-1 Isolated Mode A child_window lifecycle + fail-closed ===
  const runChildWindowFallback = () =>
    runAction("p2-1", async () => {
      await openModeA("trajectory", { role: "child_window" });
      await waitUntil(
        () => activeSettingsSession !== null && activeSettingsSession.target.surface === "trajectory",
        "child_window trajectory created",
      );
      const childTraj = activeSettingsSession!;
      if (childTraj.windowRole !== "child_window") {
        throw Error(`bad child_window metadata: role=${childTraj.windowRole}`);
      }
      attachFakeWebView(childTraj);
      await childTraj.onLoadCommit(childTraj.expectedUrl);
      await childTraj.terminate("button_close");
      await waitUntil(() => activeSettingsSession === null, "child_window trajectory closed");

      // Fail-closed when G1 isolated store is unavailable
      isolatedStoreSupported = false;
      await openModeA("trajectory", { role: "child_window" });
      isolatedStoreSupported = true;
      if (activeSettingsSession !== null) {
        throw Error("unguarded child_window opened when isolated store unsupported");
      }
      return "child-window+fail-closed";
    });

  // === Scenario 5: P1-4 + P1-5 Real 20-cycle interleaved stress test on REAL AppShell + REAL LocalHostTransport ===
  const runReal20CycleStress = () =>
    runAction("p1-4-20cycles", async () => {
      allocatedSlotUuids.clear();
      guardRevokeCountById.clear();
      mountedSlotRefs.clear();
      slotRefByInstanceId.clear();
      maxConcurrentSlotWebViews = 0;

      const closedSlotIds: string[] = [];
      const acceptedCommandIds: string[] = [];
      let cycle4SlotId = "";
      let cycle12SlotId = "";

      for (let cycle = 1; cycle <= 20; cycle += 1) {
        // 1. Chat -> Trajectory (Mode A)
        const trajSlot = await enterAndCommitSlot("trajectory");

        let heldWriteInCycle: {
          commandId: string;
          requestId: string;
          dropReply: () => void;
          promise: Promise<unknown>;
        } | null = null;
        if (cycle === 3 || cycle === 9 || cycle === 15) {
          const pageCmdId = crypto.randomUUID();
          holdNextLibraryReply = true;
          lastHeldLibraryWrite = null;
          const writePromise = adapter
            .command!("library.command", {
              projectId: "proj-a",
              commandId: pageCmdId,
              operation: "settings",
              key: "preventSleep",
              value: cycle % 2 === 1,
            })
            .catch((err) => ({ __unknownErr: String(err) }));
          await waitUntil(
            () => lastHeldLibraryWrite !== null && acceptedReceipts.has(lastHeldLibraryWrite.commandId),
            `cycle ${cycle}: Host admitted closing-page write and held reply`,
          );
          const captured = lastHeldLibraryWrite!;
          lastHeldLibraryWrite = null;
          if (captured.commandId !== pageCmdId) {
            throw Error(`cycle ${cycle}: captured commandId mismatch ${captured.commandId} != ${pageCmdId}`);
          }
          heldWriteInCycle = { ...captured, promise: writePromise };
          acceptedCommandIds.push(captured.commandId);
        }

        if (cycle === 4) {
          cycle4SlotId = trajSlot.windowInstanceId;
          failRevokeRemaining.set(trajSlot.windowInstanceId, 2);
        } else if (cycle === 12) {
          cycle12SlotId = trajSlot.windowInstanceId;
          failRevokeRemaining.set(trajSlot.windowInstanceId, 10);
        }

        // 周期 12: 真实父 WS 断开 -> 自动关闭主槽，重连后恢复
        if (cycle === 12) {
          const prevConnId = adapter.connectionIdentity!()!.connectionId;
          activeSocket?.drop();
          await waitUntil(
            () =>
              surfaceOwnerSig() === "chat" &&
              activeSlotSession === null &&
              latestPendingRevocationCount === 0,
            "cycle 12 disconnect closed slots and cleared pending revocations",
          );
          closedSlotIds.push(trajSlot.windowInstanceId);
          await waitUntil(() => {
            const cur = adapter.connectionIdentity?.();
            return Boolean(cur && cur.connectionId !== prevConnId);
          }, "cycle 12 reconnected");
          continue;
        }

        // 2. Trajectory -> Chat
        const restoresBefore = composerRestores;
        await closeSlotFn!("button_close", true);
        if (heldWriteInCycle) {
          heldWriteInCycle.dropReply();
          const settled = (await heldWriteInCycle.promise) as { __unknownErr?: string } | undefined;
          if (!settled || !settled.__unknownErr) {
            throw Error(`cycle ${cycle}: expected dropped reply after slot close to surface UNKNOWN`);
          }
        }
        await waitUntil(() => surfaceOwnerSig() === "chat" && activeSlotSession === null, `cycle ${cycle} closed`);
        closedSlotIds.push(trajSlot.windowInstanceId);
        if (cycle === 4 && latestPendingRevocationCount < 1) {
          throw Error(`cycle 4 failed revoke was not retained in PendingSurfaceRevocationTracker`);
        }
        if (cycle === 6) {
          const cycle4Attempts = revokeCalls.filter((r) => r.windowInstanceId === cycle4SlotId).length;
          if (cycle4Attempts < 3 || latestPendingRevocationCount !== 0) {
            throw Error(
              `cycle 4 pending revocation did not retry & clear (attempts=${cycle4Attempts}, pending=${latestPendingRevocationCount})`,
            );
          }
        }
        if (composerRestores <= restoresBefore) {
          throw Error(`cycle ${cycle}: composer focus not restored`);
        }
      }

      const finalConnId = adapter.connectionIdentity!()!.connectionId;
      for (const cmdId of acceptedCommandIds) {
        const receipt = await adapter.readWorkbenchCommandReceipt!(cmdId, "library.command", finalConnId);
        if (receipt.status !== "accepted") {
          throw Error(`accepted write ${cmdId} lost receipt: ${JSON.stringify(receipt)}`);
        }
        if (acceptedReceipts.get(cmdId)?.settles !== 1) {
          throw Error(`accepted write ${cmdId} settled more than once`);
        }
      }

      if (
        maxConcurrentSlotWebViews !== 1 ||
        mountedSlotRefs.size !== 0 ||
        slotRefByInstanceId.size !== 0
      ) {
        throw Error(
          `WebView overlap/leak detected: max=${maxConcurrentSlotWebViews} remainingRefs=${mountedSlotRefs.size} remainingInstances=${slotRefByInstanceId.size}`,
        );
      }
      if (allocatedSlotUuids.size !== 20) {
        throw Error(`allocatedSlotUuids=${allocatedSlotUuids.size} expected 20`);
      }
      for (const id of closedSlotIds) {
        if (guardRevokeCountById.get(id) !== 1) {
          throw Error(`slot ${id} G1 revoke count=${guardRevokeCountById.get(id)} expected 1`);
        }
      }
      if (activeMainSlotGuardId !== null) {
        throw Error(`leaked main_slot G1 guard: ${activeMainSlotGuardId}`);
      }
      if (!cycle12SlotId) {
        throw Error("missing cycle 12 slot id");
      }
      return `uuids=${allocatedSlotUuids.size},receipts=${acceptedCommandIds.length}`;
    });

  const ProbeWindow = () => (
    <Window id="main" title="Mode A R1 AppShell Probe" defaultSize={{ width: 1180, height: 760 }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 6, padding: 4 }}>
          <Text testID="probe.status">{() => statusText()}</Text>
          <Text testID="probe.owner">{() => `owner=${surfaceOwnerSig()}`}</Text>
          <Text testID="probe.pty.terms">{() => `ptyTerms=${ptyTerminateCount()}`}</Text>
          <Text testID="probe.pty.cleaned">{() => `ptyCleaned=${ptyCleanupConfirmed()}`}</Text>
          <SurfaceButton testID="probe.run.p1-3" label="P1-3" onPress={runTerminalPreservation} />
          <SurfaceButton testID="probe.run.p1-1" label="P1-1" onPress={runNavEpochRaces} />
          <SurfaceButton testID="probe.run.p2-2-3" label="P2-2+3" onPress={runFocusAndAppearance} />
          <SurfaceButton testID="probe.run.p2-1" label="P2-1" onPress={runChildWindowFallback} />
          <SurfaceButton testID="probe.run.p1-4" label="P1-4" onPress={runReal20CycleStress} />
          <SurfaceButton testID="probe.run.trajectory" label="Trace" onPress={runTrajectory} />
          <SurfaceButton
            testID="probe.open.tasks"
            label="Trajectory"
            onPress={() => void openSurfaceFn?.("trajectory")}
          />
          <SurfaceButton
            testID="probe.close.slot"
            label="CloseSlot"
            onPress={() => void closeSlotFn?.("button_close", true)}
          />
        </View>
        <View style={{ flex: 1 }}>
          <AppShell
            adapter={adapter}
            demo={false}
            terminalChannelFactory={ptyChannelFactory}
            supportsIsolatedStore={async () => isolatedStoreSupported}
            registerModeAPolicy={registerPolicy}
            manageObserver={{
              onModeAReady: (fn) => { openModeA = fn; },
              onOpenSurfaceReady: (fn) => {
                openSurfaceFn = fn;
              },
              onCloseSlotReady: (fn) => {
                closeSlotFn = fn;
              },
              onSelectThreadReady: (fn) => {
                selectThreadFn = fn;
              },
              onNewConversationReady: (fn) => {
                newConversationFn = fn;
              },
              onSessionChange: (session) => {
                activeSettingsSession = session;
              },
              onSlotSessionChange: (session) => {
                if (session && session !== activeSlotSession) {
                  if (session.windowInstanceId === "main") {
                    throw Error("slot allocated forbidden id main");
                  }
                  allocatedSlotUuids.add(session.windowInstanceId);
                }
                activeSlotSession = session;
              },
              onSlotWebViewAttach: (ref, instanceId) => {
                if (ref) {
                  mountedSlotRefs.add(ref);
                  if (instanceId) {
                    slotRefByInstanceId.set(instanceId, ref);
                  }
                  maxConcurrentSlotWebViews = Math.max(
                    maxConcurrentSlotWebViews,
                    mountedSlotRefs.size,
                  );
                } else if (instanceId) {
                  const prevRef = slotRefByInstanceId.get(instanceId);
                  if (prevRef) {
                    mountedSlotRefs.delete(prevRef);
                    slotRefByInstanceId.delete(instanceId);
                  }
                }
              },
              onPendingRevocationCountChange: (count) => {
                latestPendingRevocationCount = count;
              },
              onSurfaceOwnerChange: (owner) => {
                surfaceOwnerSig.set(owner);
              },
              onOpenSourceResolved: (outcome) => {
                lastOpenSourceOutcome = outcome;
                openSourceOutcomes.push(outcome);
              },
              onComposerFocusRestored: () => {
                composerRestores += 1;
              },
            }}
          />
        </View>
      </View>
    </Window>
  );
  mount(() => {
    const original = globalThis.fetch;
    cleanup(() => { globalThis.fetch = original; });
    // 与内存态 WebSocket 共用模拟源。真实的入口探测必须先于模拟文档提交完成。
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith(ORIGIN + "/") || init?.credentials !== "omit" || init.redirect !== "error")
        throw Error("unexpected entry request");
      return new Response("<html>Management</html>", { headers: { "Content-Type": "text/html" } });
    };
    return <ProbeWindow />;
  });
  void lastOpenSourceOutcome;
}

mountModeAR1AppShellProbe();
