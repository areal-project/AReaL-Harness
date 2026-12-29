import { uiLocale } from "../shared/i18n";
import { restartDiagnostic, restartMessage } from "../shared/stopDiagnostic";
import surfaceVectors from "../../../schemas/surface-v2-contract-vectors.json";
import { expect, open, test } from "nsh/test";
import type { ModeAPolicy } from "../ext/areal-nsh-native/modeA";
import type {
  ShellFrame,
  SurfaceBootstrapClient,
  SurfaceMintParams,
  SurfaceRedeemParams,
  SurfaceRedeemResult,
  SurfaceRevokeParams,
} from "../features/chat/types";
import { modeAEmbeddedUrl, onExternalUrlAttempt } from "../features/surfaces/launch";
import {
  ManageCloseFocusCoordinator,
  ManageWindowSession,
  validRedeemResult,
  ModeAGuardError,
  PendingSurfaceRevocationTracker,
  openModeAInApp,
  parseAppearanceHint,
  managementEntry,
  probeManagementEntry,
  parseOpenSourceHint,
  parseReconcileCommandHint,
  reconcileScopedSettingsCommand,
  runScopedTaskFolderPicker,
  supportsIsolatedWebViewStore,
  type ManageTerminateReason,
  type ManageWebViewRef,
  type ModeABinding,
  type ParentConnectionState,
  type ScopedOpenSourceHint,
} from "../features/surfaces/ManageWindow";
import {
  resolveOpenSourceHint,
  type WorkspaceSurfaceOwner,
} from "../features/surfaces/WorkspaceSlot";
import { WindowFocusGuard } from "../shared/focusGuard";
import { createOrdinaryHostWsAdapter } from "../transports/localHostTransport";

const ORIGIN = "http://127.0.0.1:41234";
const PORT = 41234;
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

function makeRedeemResult(ticket = "scoped-ticket-1", generation = "gen-1"): SurfaceRedeemResult {
  return {
    version: 1,
    hostId: "host-1",
    generation,
    origin: ORIGIN,
    websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
    expiresAt: Date.now() + 15_000,
    scopedWsTicket: ticket,
  };
}

function makeFakePolicyRegistry() {
  const registered: ModeAPolicy[] = [];
  const revoked: string[] = [];
  const registerPolicy = (policy: ModeAPolicy): ModeABinding => {
    registered.push(policy);
    const marker = `${registered.length}.mode-a.invalid`;
    return {
      props: { incognito: true, allowNavigation: [marker] },
      revoke: () => {
        revoked.push(policy.windowInstanceId);
      },
    };
  };
  return { registered, revoked, registerPolicy };
}

function makeFakeBootstrap(options?: {
  onMint?: (params: SurfaceMintParams, conn: string) => Promise<{ bootstrapGrant: string; expiresAt: number }>;
  onRedeem?: (params: SurfaceRedeemParams, conn: string) => Promise<SurfaceRedeemResult>;
  onRevoke?: (params: SurfaceRevokeParams, conn: string) => Promise<{ revoked: boolean }>;
}) {
  const mints: Array<{ params: SurfaceMintParams; conn: string }> = [];
  const redeems: Array<{ params: SurfaceRedeemParams; conn: string }> = [];
  const revokes: Array<{ params: SurfaceRevokeParams; conn: string }> = [];
  let seq = 0;

  const client: SurfaceBootstrapClient = {
    async mint(params, conn) {
      mints.push({ params, conn });
      if (options?.onMint) return options.onMint(params, conn);
      return { bootstrapGrant: `grant-${++seq}`, expiresAt: Date.now() + 15_000 };
    },
    async redeem(params, conn) {
      redeems.push({ params, conn });
      if (options?.onRedeem) return options.onRedeem(params, conn);
      return makeRedeemResult(`ticket-${seq}`);
    },
    async revoke(params, conn) {
      revokes.push({ params, conn });
      if (options?.onRevoke) return options.onRevoke(params, conn);
      return { revoked: true };
    },
  };
  return { client, mints, redeems, revokes };
}

function makeFakeWebView(options?: {
  session?: () => ManageWindowSession | null;
  acceptTicket?: boolean;
}) {
  const scripts: string[] = [];
  let reloads = 0;
  let boundSession: ManageWindowSession | null = null;
  const ref: ManageWebViewRef = {
    injectJavaScript(script: string) {
      scripts.push(script);
      const target = options?.session?.() ?? boundSession;
      if (!target) return;
      if (script.includes('postMessage("hint:ready")')) {
        queueMicrotask(() => target.handleMessage("hint:ready"));
        return;
      }
      const ackMatch = /postMessage\("(ack:[0-9a-f-]+:)"/.exec(script);
      if (ackMatch) {
        const ok = options?.acceptTicket !== false;
        queueMicrotask(() => target.handleMessage(`${ackMatch[1]}${ok ? "true" : "false"}`));
      }
    },
    reload() {
      reloads += 1;
    },
  };
  return {
    ref,
    scripts,
    bind: (session: ManageWindowSession) => {
      boundSession = session;
      session.attachWebView(ref);
    },
    reloadCount: () => reloads,
  };
}

test("Mode A allocates unique UUID windowInstanceId, rejects constant manage, and fails closed when G1 registration fails", async () => {
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };

  // 1. 禁止常量 "manage" 与空 UUID。
  for (const invalidId of ["manage", "", "00000000-0000-0000-0000-000000000000", "not-a-uuid"]) {
    let threw = false;
    try {
      ManageWindowSession.create({
        target: { surface: "settings" },
        origin: ORIGIN,
        parentConnectionId: parent.connectionId,
        parentGeneration: parent.generation,
        getParentState: () => parent,
        bootstrap: bootstrap.client,
        onRefreshHint: () => {},
        registerPolicy: policies.registerPolicy,
        generateUuid: () => invalidId,
      });
    } catch (error) {
      threw = error instanceof ModeAGuardError;
    }
    expect(threw).toBe(true);
  }
  expect(policies.registered.length).toBe(0);

  // 2. 正常创建两个窗口，分配不同 UUID 并在任何 WebView 创建前注册 G1 策略。
  const uuids = [UUID_1, UUID_2];
  const s1 = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    registerPolicy: policies.registerPolicy,
    generateUuid: () => uuids.shift()!,
  });
  const s2 = ManageWindowSession.create({
    target: { surface: "trajectory", projectId: "proj_A-1", threadId: "thread_B-2" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    registerPolicy: policies.registerPolicy,
    generateUuid: () => uuids.shift()!,
  });
  expect(s1.windowInstanceId).toBe(UUID_1);
  expect(s2.windowInstanceId).toBe(UUID_2);
  expect(s1.windowInstanceId).not.toBe(s2.windowInstanceId);
  expect(s1.webViewProps.incognito).toBe(true);
  expect(s1.expectedUrl).toBe(`${ORIGIN}/settings`);
  expect(s2.expectedUrl).toBe(`${ORIGIN}/trajectory?projectId=proj_A-1&threadId=thread_B-2`);
  expect(policies.registered).toEqual([
    { windowInstanceId: UUID_1, boundPort: PORT, surface: "settings" },
    {
      windowInstanceId: UUID_2,
      boundPort: PORT,
      surface: "trajectory",
      projectId: "proj_A-1",
      threadId: "thread_B-2",
    },
  ]);

  // 3. G1 策略注册失败时严格 fail-closed，绝不返回无守卫会话。
  let guardFailed = false;
  try {
    ManageWindowSession.create({
      target: { surface: "bots" },
      origin: ORIGIN,
      parentConnectionId: parent.connectionId,
      parentGeneration: parent.generation,
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: () => {
        throw new Error("G1 native guard unavailable");
      },
      generateUuid: () => UUID_1,
    });
  } catch (error) {
    guardFailed = error instanceof ModeAGuardError;
  }
  expect(guardFailed).toBe(true);

  // 4. 非受支持平台（无独立非持久仓）检测返回 false，且四项管理页严格保留应用内（零外部浏览器逃生口）。
  expect(
    await supportsIsolatedWebViewStore({
      platform: () => "windows",
      desktopAvailable: () => true,
      webViewAvailable: async () => true,
    }),
  ).toBe(false);
  expect(
    await supportsIsolatedWebViewStore({
      platform: () => "macos",
      desktopAvailable: () => true,
      webViewAvailable: async () => true,
    }),
  ).toBe(true);
  expect(modeAEmbeddedUrl(PORT, { surface: "tasks" })).toBe(`${ORIGIN}/tasks`);

  await s1.terminate("window_close");
  await s2.terminate("window_close");
});

test("pre-injection recheck rejects late ticket delivery after close, docGen change, or parent change and revokes unused ticket", async () => {
  // 场景 A：兑换进行中窗口关闭 -> 严禁注入，且必须撤销已签发代次。
  {
    const policies = makeFakePolicyRegistry();
    let releaseRedeem!: (result: SurfaceRedeemResult) => void;
    const bootstrap = makeFakeBootstrap({
      onRedeem: () =>
        new Promise<SurfaceRedeemResult>((resolve) => {
          releaseRedeem = resolve;
        }),
    });
    const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
    const webView = makeFakeWebView();
    const session = ManageWindowSession.create({
      target: { surface: "settings" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    webView.bind(session);

    const pending = session.onLoadCommit(`${ORIGIN}/settings`);
    await new Promise((r) => setTimeout(r, 10));
    expect(bootstrap.mints.length).toBe(1);
    expect(bootstrap.redeems.length).toBe(1);

    await session.terminate("window_close");
    expect(session.hasWebViewRef()).toBe(false);
    expect(session.hasActivePolicy()).toBe(false);
    expect(policies.revoked).toEqual([UUID_1]);

    releaseRedeem(makeRedeemResult("late-ticket"));
    expect(await pending).toBe(false);
    // 只有最初的 readiness probe，绝不允许注入 late-ticket。
    expect(webView.scripts.some((s) => s.includes("arealAcceptSurfaceTicket("))).toBe(false);
    expect(bootstrap.revokes.some((r) => r.params.committedDocumentGeneration === 1)).toBe(true);
  }

  // 场景 B：兑换进行中发生重载（committedDocumentGeneration 递增）-> 旧代次票被拒绝并撤销，新代次成功注入。
  {
    const policies = makeFakePolicyRegistry();
    let releaseFirstRedeem!: (result: SurfaceRedeemResult) => void;
    let redeemCount = 0;
    const bootstrap = makeFakeBootstrap({
      onRedeem: () => {
        redeemCount += 1;
        if (redeemCount === 1) {
          return new Promise<SurfaceRedeemResult>((resolve) => {
            releaseFirstRedeem = resolve;
          });
        }
        return Promise.resolve(makeRedeemResult("ticket-doc-2"));
      },
    });
    const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
    const webView = makeFakeWebView();
    const session = ManageWindowSession.create({
      target: { surface: "tasks" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    webView.bind(session);

    const first = session.onLoadCommit(`${ORIGIN}/tasks`);
    await new Promise((r) => setTimeout(r, 10));
    // 在第一次兑换返回前发生页面重新提交（docGen 1 -> 2）。
    const second = session.onLoadCommit(`${ORIGIN}/tasks`);
    releaseFirstRedeem(makeRedeemResult("stale-doc-1"));

    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(webView.scripts.some((s) => s.includes("stale-doc-1"))).toBe(false);
    expect(webView.scripts.some((s) => s.includes("ticket-doc-2"))).toBe(true);
    expect(bootstrap.revokes.some((r) => r.params.committedDocumentGeneration === 1)).toBe(true);
    await session.terminate("window_close");
  }

  // 场景 C：注入前父连接 ID 变化 -> 拒绝注入并撤销；URL 不匹配 -> 直接阻断不签发。
  {
    const policies = makeFakePolicyRegistry();
    let activeParent: ParentConnectionState | null = {
      connectionId: "conn-1",
      generation: "gen-1",
      origin: ORIGIN,
    };
    let releaseRedeem!: (result: SurfaceRedeemResult) => void;
    const bootstrap = makeFakeBootstrap({
      onRedeem: () =>
        new Promise<SurfaceRedeemResult>((resolve) => {
          releaseRedeem = resolve;
        }),
    });
    const webView = makeFakeWebView();
    const session = ManageWindowSession.create({
      target: { surface: "bots" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => activeParent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    webView.bind(session);

    const pending = session.onLoadCommit(`${ORIGIN}/bots`);
    await new Promise((r) => setTimeout(r, 10));
    activeParent = { connectionId: "conn-2", generation: "gen-1", origin: ORIGIN };
    releaseRedeem(makeRedeemResult("ticket-after-parent-swap"));
    expect(await pending).toBe(false);
    expect(webView.scripts.some((s) => s.includes("ticket-after-parent-swap"))).toBe(false);
    // 父连接已切换（原 conn-1 断开），Host 断连钩子已原子撤权，状态应结算为 parent_disconnected 且无残留待清理项。
    expect(session.getLastRevocationOutcome()?.status).toBe("parent_disconnected");
    expect(session.getPendingRevocation()).toBe(null);
    await session.terminate("parent_changed");
  }

  // 场景 D：非预期 URL 提交 -> 绝不调用 mint，立即终止并注销 G1 策略。
  {
    const policies = makeFakePolicyRegistry();
    const bootstrap = makeFakeBootstrap();
    const closedReasons: ManageTerminateReason[] = [];
    const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
    const session = ManageWindowSession.create({
      target: { surface: "settings" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      onClosed: (reason) => closedReasons.push(reason),
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    session.attachWebView(makeFakeWebView().ref);
    expect(await session.onLoadCommit(`${ORIGIN}/tasks`)).toBe(false);
    expect(bootstrap.mints.length).toBe(0);
    expect(session.isClosed()).toBe(true);
    expect(session.hasActivePolicy()).toBe(false);
    expect(session.hasWebViewRef()).toBe(false);
    expect(closedReasons).toEqual(["unexpected_url"]);
  }
});

test("hint:refresh triggers main-WS re-read without trusting payloads, and reconnect re-mints fresh ticket for incremented docGen", async () => {
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  let refreshes = 0;
  const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
  const webView = makeFakeWebView();

  const session = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: "conn-1",
    parentGeneration: "gen-1",
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {
      refreshes += 1;
    },
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_1,
  });
  webView.bind(session);

  expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  expect(session.getCommittedDocumentGeneration()).toBe(1);
  expect(bootstrap.mints[0].params.committedDocumentGeneration).toBe(1);

  // 仅精确 "hint:refresh" 触发主壳复读；带载荷 JSON 或未知消息一律忽略。
  session.handleMessage('{"type":"hint:refresh","settings":{"preventSleep":true}}');
  session.handleMessage("hint:refresh:evil");
  expect(refreshes).toBe(0);
  session.handleMessage("hint:refresh");
  expect(refreshes).toBe(1);

  // 收到限域 WS 断线重连提示 -> 为新的 committedDocumentGeneration (2) 重新申请并注入新票。
  session.handleMessage("hint:reconnect");
  await new Promise((r) => setTimeout(r, 20));
  expect(session.getCommittedDocumentGeneration()).toBe(2);
  expect(bootstrap.mints.length).toBe(2);
  expect(bootstrap.mints[1].params.committedDocumentGeneration).toBe(2);
  expect(webView.scripts.some((s) => s.includes("ticket-1"))).toBe(true);
  expect(webView.scripts.some((s) => s.includes("ticket-2"))).toBe(true);

  // 注入返回值不为 true 时必须立即撤销该代次未消费票据。
  const rejectingWebView = makeFakeWebView({ acceptTicket: false });
  rejectingWebView.bind(session);
  expect(await session.requestReconnect()).toBe(false);
  expect(session.getCommittedDocumentGeneration()).toBe(3);
  expect(bootstrap.revokes.some((r) => r.params.committedDocumentGeneration === 3)).toBe(true);

  // 关闭时执行三元组撤销 + G1 注销 + 丢弃 WebView 引用（随后延迟 attach 也绝不重新持有）。
  await session.terminate("window_close");
  expect(session.hasWebViewRef()).toBe(false);
  expect(session.hasActivePolicy()).toBe(false);
  expect(policies.revoked).toEqual([UUID_1]);
  session.attachWebView(webView.ref);
  expect(session.hasWebViewRef()).toBe(false);
});

test("surface switch, WebView crash, and parent disconnect trigger triple revocation, G1 unregister, and ref discard", async () => {
  for (const scenario of ["surface_switch", "webview_error", "parent_disconnect"] as const) {
    const policies = makeFakePolicyRegistry();
    const bootstrap = makeFakeBootstrap();
    const closedReasons: ManageTerminateReason[] = [];
    const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
    const webView = makeFakeWebView();
    const session = ManageWindowSession.create({
      target: { surface: "bots" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      onClosed: (reason) => closedReasons.push(reason),
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    webView.bind(session);
    expect(await session.onLoadCommit(`${ORIGIN}/bots`)).toBe(true);

    if (scenario === "webview_error") {
      session.onWebViewError({ code: "ERR_NSH_WEBVIEW_TERMINATED", message: "WebContent crashed" });
      await new Promise((r) => setTimeout(r, 10));
    } else {
      await session.terminate(scenario);
    }

    expect(session.isClosed()).toBe(true);
    expect(session.hasActivePolicy()).toBe(false);
    expect(session.hasWebViewRef()).toBe(false);
    expect(policies.revoked).toEqual([UUID_1]);
    expect(bootstrap.revokes).toEqual([
      {
        conn: "conn-1",
        params: { windowInstanceId: UUID_1, committedDocumentGeneration: 1 },
      },
    ]);
    expect(closedReasons).toEqual([scenario]);
  }
});

test("[P1-1] refreshShell recovers after shell.subscribe timeout and accepts subsequent deltas on new subscriptionId", async () => {
  const frames: ShellFrame[] = [];
  const inbox: Array<string | null> = [];
  let waitRead: (() => void) | null = null;
  const push = (frame: unknown) => {
    inbox.push(frame === null ? null : JSON.stringify(frame));
    const wake = waitRead;
    waitRead = null;
    wake?.();
  };
  let subscribeCalls = 0;
  let lateReplyId = "";

  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-1",
      generation: "gen-1",
      ticket: "a".repeat(64),
      principal: "device-1",
    }),
    async () => ({
      async write(raw: string | ArrayBuffer | Uint8Array) {
        const msg = JSON.parse(String(raw));
        if (msg.method === "hello") {
          push({
            version: 1,
            id: msg.id,
            result: {
              version: 1,
              transport: "loopback",
              scopes: ["observe", "manage"],
              hostId: "host-1",
              generation: "gen-1",
              gatewayGeneration: "gen-1",
              connectionId: "conn-1",
              methods: [
                "session.open",
                "shell.subscribe",
                "web.mintSurfaceBootstrap",
                "web.redeemSurfaceBootstrap",
                "web.revokeSurfaceBootstrap",
              ],
              negotiatedCapabilities: [
                "gui-read-v1",
                "gui-write-v1",
                "sessionOpenAutoV1",
                "conversationTextAppendV1",
              ],
              writeMethods: ["manage.command"],
            },
          });
          return;
        }
        if (msg.method === "shell.subscribe") {
          subscribeCalls += 1;
          if (subscribeCalls === 1) {
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-1",
                gatewayGeneration: "gen-1",
                subscriptionId: "sub-1",
                sequence: 0,
                snapshot: { projects: [], navigation: [] },
              },
            });
          } else {
            // 模拟第二次 refreshShell 的 shell.subscribe 晚于 rpcTimeoutMs 才到达。
            lateReplyId = msg.id;
          }
        }
      },
      async read() {
        while (inbox.length === 0) {
          await new Promise<void>((resolve) => {
            waitRead = resolve;
          });
        }
        return inbox.shift()!;
      },
      async close() {
        push(null);
      },
    }),
    { rpcTimeoutMs: 30, shellRecoveryDelayMs: 120 },
  );

  await adapter.subscribeShell((frame) => {
    frames.push(frame);
  });
  expect(frames.length).toBe(1);
  expect(frames[0].subscriptionId).toBe("sub-1");

  let timedOut = false;
  try {
    await adapter.refreshShell!();
  } catch (error) {
    timedOut = String(error).includes("Host timeout");
  }
  expect(timedOut).toBe(true);
  expect(Boolean(lateReplyId)).toBe(true);

  // 超时后迟到响应携带新 subscriptionId ("sub-2")，紧接着 Host 下发新 ID 的真实增量。
  push({
    version: 1,
    id: lateReplyId,
    result: {
      connectionId: "conn-1",
      gatewayGeneration: "gen-1",
      subscriptionId: "sub-2",
      sequence: 0,
      snapshot: { projects: [], navigation: [{ sourceId: "src-1", settings: { preventSleep: true } }] },
    },
  });
  push({
    version: 1,
    method: "shell.updated",
    params: {
      event: "shell.updated",
      connectionId: "conn-1",
      gatewayGeneration: "gen-1",
      subscriptionId: "sub-2",
      sequence: 1,
      delta: {
        projects: { upsert: [], remove: [] },
        navigation: {
          upsert: [{ sourceId: "src-1", settings: { preventSleep: false } }],
          remove: [],
        },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));

  expect(frames.length).toBe(3);
  expect(frames[1].subscriptionId).toBe("sub-2");
  expect(frames[2].subscriptionId).toBe("sub-2");
  expect(frames[2].delta).toBeTruthy();
  adapter.close();
});

test("[P1-2] revocation failure while parent WS stays online preserves pending cleanup and reports unknown", async () => {
  const policies = makeFakePolicyRegistry();
  let revokeAttempt = 0;
  let parentOnline: ParentConnectionState | null = {
    connectionId: "conn-1",
    generation: "gen-1",
    origin: ORIGIN,
  };
  const bootstrap = makeFakeBootstrap({
    onRevoke: async () => {
      revokeAttempt += 1;
      if (revokeAttempt === 1) throw new Error("Host timeout (web.revokeSurfaceBootstrap)");
      if (revokeAttempt === 2) return { revoked: false };
      return { revoked: true };
    },
  });
  const webView = makeFakeWebView();
  const session = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: "conn-1",
    parentGeneration: "gen-1",
    getParentState: () => parentOnline,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_1,
  });
  webView.bind(session);
  expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  expect(await session.requestReconnect()).toBe(true);
  expect(session.getCommittedDocumentGeneration()).toBe(2);

  // 第一次撤销超时且父连接仍在线 -> 必须返回 unknown 并保留最大文档代次待清理。
  const first = await session.terminate("surface_switch");
  expect(first.status).toBe("unknown");
  expect(session.hasActivePolicy()).toBe(false);
  expect(session.hasWebViewRef()).toBe(false);
  expect(session.getPendingRevocation()).toEqual({
    parentConnectionId: "conn-1",
    windowInstanceId: UUID_1,
    maxDocumentGeneration: 2,
  });

  // 第二次 Host 返回 revoked: false -> 仍为 unknown，绝不伪造已撤销。
  const second = await session.retryPendingRevocation();
  expect(second.status).toBe("unknown");
  expect(session.getPendingRevocation()?.maxDocumentGeneration).toBe(2);

  // 第三次 Host 确认 revoked: true -> 结算为 confirmed_revoked 并清空待清理记录。
  const third = await session.retryPendingRevocation();
  expect(third).toEqual({ status: "confirmed_revoked", maxDocumentGeneration: 2 });
  expect(session.getPendingRevocation()).toBe(null);

  // 另测：若重试时父连接已断开 -> 结算为 parent_disconnected 并清空待清理记录。
  const bootstrapDisconnect = makeFakeBootstrap({
    onRevoke: async () => {
      throw new Error("Host write failed");
    },
  });
  const session2 = ManageWindowSession.create({
    target: { surface: "tasks" },
    origin: ORIGIN,
    parentConnectionId: "conn-1",
    parentGeneration: "gen-1",
    getParentState: () => parentOnline,
    bootstrap: bootstrapDisconnect.client,
    onRefreshHint: () => {},
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_2,
  });
  const webView2 = makeFakeWebView();
  webView2.bind(session2);
  expect(await session2.onLoadCommit(`${ORIGIN}/tasks`)).toBe(true);
  expect((await session2.terminate("window_close")).status).toBe("unknown");
  expect(session2.getPendingRevocation()?.maxDocumentGeneration).toBe(1);
  parentOnline = null;
  expect(await session2.retryPendingRevocation()).toEqual({
    status: "parent_disconnected",
    maxDocumentGeneration: 1,
  });
  expect(session2.getPendingRevocation()).toBe(null);
});

test("[P1-2 R2] page-initiated close and WebView crash route unknown revocations to AppShell tracker and retry on next open", async () => {
  for (const trigger of ["page_close", "webview_crash"] as const) {
    const policies = makeFakePolicyRegistry();
    let revokeCalls = 0;
    const parentOnline: ParentConnectionState = {
      connectionId: "conn-1",
      generation: "gen-1",
      origin: ORIGIN,
    };
    const bootstrap = makeFakeBootstrap({
      onRevoke: async () => {
        revokeCalls += 1;
        // 首次撤销超时失败，第二次（下次打开时重试）确认成功。
        if (revokeCalls === 1) throw new Error("Host timeout (web.revokeSurfaceBootstrap)");
        return { revoked: true };
      },
    });
    const tracker = new PendingSurfaceRevocationTracker();
    let activeInShell: ManageWindowSession | null = null;
    const webView = makeFakeWebView();

    const session = ManageWindowSession.create({
      target: { surface: "bots" },
      origin: ORIGIN,
      parentConnectionId: "conn-1",
      parentGeneration: "gen-1",
      getParentState: () => parentOnline,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      onClosed: () => {
        // 模拟 AppShell 收到 onClosed 立即卸载活动会话（此时撤销尚未完成）。
        activeInShell = null;
      },
      onRevocationSettled: (settledSession, outcome) => {
        tracker.recordOutcome(settledSession, outcome);
      },
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    activeInShell = session;
    webView.bind(session);
    expect(await session.onLoadCommit(`${ORIGIN}/bots`)).toBe(true);

    if (trigger === "page_close") {
      session.handleMessage("hint:close");
    } else {
      session.onWebViewError({ code: "ERR_NSH_WEBVIEW_TERMINATED", message: "WebContent crashed" });
    }
    await new Promise((r) => setTimeout(r, 15));

    // 会话已从主壳卸载，但 unknown 撤销必须已自动登记到主壳重试表，绝不丢失。
    expect(activeInShell).toBe(null);
    expect(session.isClosed()).toBe(true);
    expect(tracker.has(UUID_1)).toBe(true);
    expect(tracker.size()).toBe(1);
    expect(revokeCalls).toBe(1);

    // 模拟下一次打开管理窗时主壳触发 retryAll() -> 重试成功并移出待清理表。
    const settled = await tracker.retryAll();
    expect(settled).toEqual([
      {
        windowInstanceId: UUID_1,
        outcome: { status: "confirmed_revoked", maxDocumentGeneration: 1 },
      },
    ]);
    expect(tracker.size()).toBe(0);
    expect(session.getPendingRevocation()).toBe(null);
    expect(revokeCalls).toBe(2);
  }
});

test("[P2-1] management surfaces NEVER fall back to external browser on guard/capability/platform failure and fail closed on invalid input", async () => {
  const bootstrap = makeFakeBootstrap();
  const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
  const surfaces = [
    { surface: "settings" as const },
    { surface: "tasks" as const },
    { surface: "bots" as const },
    { surface: "trajectory" as const, projectId: "proj_A-1", threadId: "thread_B-2" },
  ];

  // 1. 平台不支持、缺 bootstrap 能力、或原生 G1 守卫不可用 -> 全部留在应用内返回 unavailable，绝不装载无守卫 WebView 或外跳浏览器。
  for (const target of surfaces) {
    expect(
      await openModeAInApp({
        supportsIsolatedStore: async () => false,
        hasSurfaceBootstrap: true,
        createSession: () => {
          throw new Error("should not create session on unsupported platform");
        },
      }),
    ).toEqual({ kind: "unavailable", reason: "unsupported_platform" });

    expect(
      await openModeAInApp({
        supportsIsolatedStore: async () => true,
        hasSurfaceBootstrap: false,
        createSession: () => {
          throw new Error("should not create session without surfaceBootstrap");
        },
      }),
    ).toEqual({ kind: "unavailable", reason: "missing_capability" });

    expect(
      await openModeAInApp({
        supportsIsolatedStore: async () => true,
        hasSurfaceBootstrap: true,
        createSession: () =>
          ManageWindowSession.create({
            target,
            origin: ORIGIN,
            parentConnectionId: parent.connectionId,
            parentGeneration: parent.generation,
            getParentState: () => parent,
            bootstrap: bootstrap.client,
            onRefreshHint: () => {},
            registerPolicy: () => {
              throw new Error("G1 guard unavailable");
            },
            generateUuid: () => UUID_1,
          }),
      }),
    ).toEqual({ kind: "unavailable", reason: "guard_unavailable" });
  }

  // 2. 非法输入（常量 "manage" UUID）-> 严格 fail-closed。
  const rejected = await openModeAInApp({
    supportsIsolatedStore: async () => true,
    hasSurfaceBootstrap: true,
    createSession: () =>
      ManageWindowSession.create({
        target: { surface: "bots" },
        origin: ORIGIN,
        parentConnectionId: parent.connectionId,
        parentGeneration: parent.generation,
        getParentState: () => parent,
        bootstrap: bootstrap.client,
        onRefreshHint: () => {},
        generateUuid: () => "manage",
      }),
  });
  expect(rejected.kind).toBe("rejected");
  expect(rejected.kind === "rejected" ? rejected.reason : "").toBe("invalid_input");
});

test("[P2-2] opening a new management window or app blur cancels stale close mainWindow.focus()", () => {
  const coordinator = new ManageCloseFocusCoordinator();
  let mainFocusCalls = 0;
  let composerRestores = 0;
  const scheduled: Array<() => void> = [];
  const fakeMainWindow = {
    state: () => ({ focused: false }),
    focus: () => {
      mainFocusCalls += 1;
    },
  };

  // 场景 1：窗口 A 慢关窗期间窗口 B 已打开（序号推进）-> 旧关窗完成时绝不调用 mainWindow.focus()。
  const closeASeq = coordinator.nextSequence();
  coordinator.nextSequence(); // 窗口 B 打开推进序号
  const outcomeStale = coordinator.restoreMainIfCurrent({
    closeSequence: closeASeq,
    disposed: false,
    hasOpenManageWindow: true,
    isAppActive: true,
    mainWindow: fakeMainWindow,
    scheduleOnMainFocus: (cb) => {
      scheduled.push(cb);
    },
    restoreComposer: () => {
      composerRestores += 1;
    },
  });
  expect(outcomeStale).toBe("skipped");
  expect(mainFocusCalls).toBe(0);
  expect(composerRestores).toBe(0);

  // 场景 2：应用已失焦（用户切去其他应用）-> 绝不把应用抢回前台。
  const closeInactiveSeq = coordinator.nextSequence();
  expect(
    coordinator.restoreMainIfCurrent({
      closeSequence: closeInactiveSeq,
      disposed: false,
      hasOpenManageWindow: false,
      isAppActive: false,
      mainWindow: fakeMainWindow,
      scheduleOnMainFocus: (cb) => {
        scheduled.push(cb);
      },
      restoreComposer: () => {
        composerRestores += 1;
      },
    }),
  ).toBe("skipped");
  expect(mainFocusCalls).toBe(0);

  // 场景 3：正常关窗时仅在序号仍最新且应用活跃时回焦；若 focusChange 前又有新窗打开则取消回焦。
  const closeOkSeq = coordinator.nextSequence();
  expect(
    coordinator.restoreMainIfCurrent({
      closeSequence: closeOkSeq,
      disposed: false,
      hasOpenManageWindow: false,
      isAppActive: true,
      mainWindow: fakeMainWindow,
      scheduleOnMainFocus: (cb) => {
        scheduled.push(cb);
      },
      restoreComposer: () => {
        composerRestores += 1;
      },
    }),
  ).toBe("scheduled");
  expect(mainFocusCalls).toBe(1);
  // 模拟 focusChange 到达前打开了新管理窗 -> 回调必须放弃回焦。
  coordinator.nextSequence();
  scheduled.pop()?.();
  expect(composerRestores).toBe(0);

  // 再次正常关窗且无新窗打断 -> focusChange 后恢复主输入框焦点。
  const closeCleanSeq = coordinator.nextSequence();
  expect(
    coordinator.restoreMainIfCurrent({
      closeSequence: closeCleanSeq,
      disposed: false,
      hasOpenManageWindow: false,
      isAppActive: true,
      mainWindow: fakeMainWindow,
      scheduleOnMainFocus: (cb) => {
        scheduled.push(cb);
      },
      restoreComposer: () => {
        composerRestores += 1;
      },
    }),
  ).toBe("scheduled");
  scheduled.pop()?.();
  expect(composerRestores).toBe(1);
});

test("[Track B / R1 P2-5] all 4 management surfaces stay strictly in-app with active opener spy === 0 across unavailable cards AND successful Mode A windows", async () => {
  const externalAttempts: string[] = [];
  const stopSpy = onExternalUrlAttempt((url) => externalAttempts.push(url));
  try {
    // Part A: 失败/不可用路径（旧 Host 缺 canManageSurface）覆盖侧栏、菜单、快捷键与重试/关闭。
    const app = await open("./visual/ProdSideDiagnosticApp.tsx", {
      platform: "macos",
      width: 1120,
      height: 740,
    });
    await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);

    const assertInAppUnavailable = async (expectedTitle: string) => {
      await app.waitFor("id:manage.unavailable");
      const texts = app.texts();
      expect(texts).toContain(expectedTitle);
      expect(texts.some((t) => /Restart Host|Stays inside|management windows|management views/i.test(t))).toBe(false);
      expect(app.count("id:manage.unavailable.restart-when-idle")).toBe(0);
      expect(texts.some((t) => t.includes("Open in Browser"))).toBe(false);
      expect(app.count("id:manage.openExternal")).toBe(0);
      expect(app.count("id:manage.unavailable.retry")).toBe(1);
      await app.press("id:manage.unavailable.retry");
      await app.waitFor("id:manage.unavailable");
      await app.press("id:manage.unavailable.close");
      await app.waitFor("id:manage.unavailable", { state: "gone" });
      expect(externalAttempts.length).toBe(0);
    };

    await app.press("id:surface.settings");
    await assertInAppUnavailable("Settings unavailable");

    await app.press("id:surface.tasks");
    await assertInAppUnavailable("Tasks unavailable");

    expect(app.count("id:surface.bots")).toBe(0);

    await app.press("id:workspace.more");
    await app.waitFor("id:surface.trajectory");
    expect(app.count("id:recovery.toggle")).toBe(0);
    expect(app.count("id:recovery.guide")).toBe(0);
    await app.press("id:surface.trajectory");
    await assertInAppUnavailable("Trajectory unavailable");

    await app.keyboard.press("mod+,");
    await assertInAppUnavailable("Settings unavailable");

    // Part B: 正常 Mode A 窗口渲染与独立 Settings 干净顶栏 + 非 Settings 切页：断言零 manage.openExternal、零 Isolated · Zero Cookie、零系统外跳调用。
    const winApp = await open("./ModeAWindowProbe.tsx", {
      platform: "macos",
      width: 980,
      height: 700,
    });
    await winApp.waitFor("surface=tasks");
    expect(winApp.texts()).toContain("external=0");
    expect(winApp.count("id:manage.openExternal")).toBe(0);
    expect(winApp.texts().some((t) => t.includes("Open in Browser"))).toBe(false);
    expect(winApp.texts().some((t) => t.includes("Isolated · Zero Cookie"))).toBe(false);
    for (const surface of ["bots", "trajectory", "tasks", "settings"] as const) {
      await winApp.press(`id:manage.switch.${surface}`);
      await winApp.waitFor(`surface=${surface}`);
      expect(winApp.count("id:manage.openExternal")).toBe(0);
      expect(winApp.texts().some((t) => t.includes("Open in Browser"))).toBe(false);
      expect(winApp.texts().some((t) => t.includes("Isolated · Zero Cookie"))).toBe(false);
      expect(winApp.texts()).toContain("external=0");
    }
    // 独立 Settings 窗口移除工程切页栏与 Isolated 徽章，保留原生 Task folder、Reload、Close。
    expect(winApp.count("id:manage.settings.titlebar")).toBe(1);
    expect(winApp.count("id:manage.switch.tasks")).toBe(0);
    expect(winApp.count("id:manage.switch.bots")).toBe(0);
    expect(winApp.count("id:manage.switch.trajectory")).toBe(0);
    expect(winApp.count("id:manage.settings.taskFolder")).toBe(1);
    expect(winApp.count("id:manage.reload")).toBe(1);
    await winApp.press("id:manage.settings.taskFolder");
    await winApp.waitFor("folderCalls=1");
    await winApp.press("id:manage.close");
    await winApp.waitFor("surface=closed");
    expect(winApp.texts()).toContain("external=0");
    expect(externalAttempts.length).toBe(0);
  } finally {
    stopSpy();
  }
});

test("[R4b] read-only observe parent mints settings with readOnly: true and trusted parent writes projectless/directory", async () => {
  // 1. 仅 observe 权限的配对父连接：允许只读 Settings 引导，并在 mint 时明传 readOnly: true。
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  const parent: ParentConnectionState = { connectionId: "conn-ro", generation: "gen-1", origin: ORIGIN };
  const webView = makeFakeWebView();
  const roSession = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    readOnly: true,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_1,
  });
  webView.bind(roSession);
  expect(roSession.readOnly).toBe(true);
  expect(await roSession.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  expect(bootstrap.mints[0].params).toEqual({
    windowInstanceId: UUID_1,
    committedDocumentGeneration: 1,
    surface: "settings",
    readOnly: true,
  });
  await roSession.terminate("window_close");

  // 2. localHostTransport 对 observe-only 连接打开 canSettingsReadOnlyBootstrap 且关闭 canChooseProjectlessDirectory。
  const sentObserve: Array<{ method: string; params: Record<string, unknown> }> = [];
  const observeAdapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-ro",
      generation: "gen-ro",
      ticket: "a".repeat(64),
      principal: "paired-observe",
    }),
    async () => {
      const queue: string[] = [];
      let waiter: ((value: string | null) => void) | null = null;
      const push = (frame: unknown) => {
        const raw = JSON.stringify(frame);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(raw);
        } else {
          queue.push(raw);
        }
      };
      return {
        async write(raw: string) {
          const msg = JSON.parse(raw);
          sentObserve.push({ method: msg.method, params: msg.params ?? {} });
          if (msg.method === "hello") {
            push({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                transport: "loopback",
                scopes: ["observe"],
                hostId: "host-ro",
                generation: "gen-ro",
                gatewayGeneration: "gen-ro",
                connectionId: "conn-ro",
                methods: [
                  "session.open",
                  "shell.subscribe",
                  "web.mintSurfaceBootstrap",
                  "web.redeemSurfaceBootstrap",
                  "web.revokeSurfaceBootstrap",
                ],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                ],
              },
            });
          } else if (msg.method === "shell.subscribe") {
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-ro",
                gatewayGeneration: "gen-ro",
                subscriptionId: "sub-ro",
                sequence: 0,
                snapshot: { projects: [], navigation: [] },
              },
            });
          } else if (msg.method === "web.mintSurfaceBootstrap") {
            push({
              version: 1,
              id: msg.id,
              result: { bootstrapGrant: "grant-ro", expiresAt: Date.now() + 15_000 },
            });
          }
        },
        async read() {
          if (queue.length > 0) return queue.shift()!;
          return new Promise<string | null>((resolve) => {
            waiter = resolve;
          });
        },
        async close() {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(null);
          }
        },
      };
    },
  );
  await observeAdapter.subscribeShell(() => {});
  expect(observeAdapter.authority?.()?.capabilities.canSurfaceBootstrap).toBe(false);
  expect(observeAdapter.authority?.()?.capabilities.canSettingsReadOnlyBootstrap).toBe(true);
  expect(observeAdapter.authority?.()?.capabilities.canChooseProjectlessDirectory).toBe(false);
  const minted = await observeAdapter.surfaceBootstrap!.mint(
    {
      windowInstanceId: UUID_1,
      committedDocumentGeneration: 1,
      surface: "settings",
      readOnly: true,
    },
    "conn-ro",
  );
  expect(minted.bootstrapGrant).toBe("grant-ro");
  expect(sentObserve.find((m) => m.method === "web.mintSurfaceBootstrap")?.params).toMatchObject({
    surface: "settings",
    readOnly: true,
  });
  let observeFolderFailed = false;
  try {
    await observeAdapter.setProjectlessDirectory!("/tmp/task-dir", "conn-ro");
  } catch {
    observeFolderFailed = true;
  }
  expect(observeFolderFailed).toBe(true);
  observeAdapter.close();

  // 3. 受信任 manage 父连接通过 setProjectlessDirectory 发送 desktop.command(projectless/directory)。
  const sentManage: Array<{ method: string; params: Record<string, unknown> }> = [];
  const manageAdapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-m",
      generation: "gen-m",
      ticket: "b".repeat(64),
      principal: "local-desktop",
    }),
    async () => {
      const queue: string[] = [];
      let waiter: ((value: string | null) => void) | null = null;
      const push = (frame: unknown) => {
        const raw = JSON.stringify(frame);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(raw);
        } else {
          queue.push(raw);
        }
      };
      return {
        async write(raw: string) {
          const msg = JSON.parse(raw);
          sentManage.push({ method: msg.method, params: msg.params ?? {} });
          if (msg.method === "hello") {
            push({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                transport: "loopback",
                scopes: ["observe", "submit", "approve", "manage"],
                hostId: "host-m",
                generation: "gen-m",
                gatewayGeneration: "gen-m",
                connectionId: "conn-m",
                methods: [
                  "projectless.command",
                  "session.open",
                  "shell.subscribe",
                  "web.mintSurfaceBootstrap",
                  "web.redeemSurfaceBootstrap",
                  "web.revokeSurfaceBootstrap",
                ],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                ],
                writeMethods: ["desktop.command", "session.send", "session.create", "command.read"],
              },
            });
          } else if (msg.method === "shell.subscribe") {
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-m",
                gatewayGeneration: "gen-m",
                subscriptionId: "sub-m",
                sequence: 0,
                snapshot: {
                  projects: [],
                  navigation: [{ sourceId: "src-local", state: "available" }],
                },
              },
            });
          } else if (msg.method === "projectless.command") {
            push({
              version: 1,
              id: msg.id,
              result: { method: msg.method, commandId: msg.params.commandId, admissionState: "accepted", submissionUnknown: false, receipt: { directory: msg.params.path } },
            });
          }
        },
        async read() {
          if (queue.length > 0) return queue.shift()!;
          return new Promise<string | null>((resolve) => {
            waiter = resolve;
          });
        },
        async close() {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(null);
          }
        },
      };
    },
  );
  await manageAdapter.subscribeShell(() => {});
  expect(manageAdapter.authority?.()?.capabilities.canChooseProjectlessDirectory).toBe(true);
  const updated = await manageAdapter.setProjectlessDirectory!("/var/tmp/areal-task-folder", "conn-m");
  expect(updated).toEqual({ directory: "/var/tmp/areal-task-folder" });
  const directoryRequest = sentManage.find((m) => m.method === "projectless.command")?.params;
  expect(typeof directoryRequest?.commandId).toBe("string");
  expect(directoryRequest).toEqual({
    expectedGeneration: "gen-m", commandId: directoryRequest?.commandId,
    operation: "directory", path: "/var/tmp/areal-task-folder",
  });
  let relativeFailed = false;
  try {
    await manageAdapter.setProjectlessDirectory!("relative/path", "conn-m");
  } catch {
    relativeFailed = true;
  }
  expect(relativeFailed).toBe(true);
  manageAdapter.close();
});

test("[R4b-R1] hint:appearance & hint:reconcileCommand enforce strict allowlists and parent reconciles via context-free command.read", async () => {
  // 1. 严格枚举与 UUID 白名单解析校验。
  expect(parseAppearanceHint("hint:appearance:dark:15")).toEqual({ theme: "dark", uiFontSize: 15 });
  expect(parseAppearanceHint("hint:appearance:light:12")).toEqual({ theme: "light", uiFontSize: 12 });
  expect(parseAppearanceHint("hint:appearance:system:18")).toEqual({
    theme: "system",
    uiFontSize: 18,
  });
  expect(parseAppearanceHint("hint:appearance:evil:14")).toBeNull();
  expect(parseAppearanceHint("hint:appearance:dark:99")).toBeNull();
  expect(parseAppearanceHint("hint:appearance:dark:14;alert(1)")).toBeNull();

  expect(parseReconcileCommandHint(`hint:reconcileCommand:${UUID_1}:library`)).toEqual({
    commandId: UUID_1,
    domain: "library",
  });
  expect(
    parseReconcileCommandHint(`hint:reconcileCommand:${UUID_1}:library:preventSleep`),
  ).toEqual({
    commandId: UUID_1,
    domain: "library",
    controlKey: "preventSleep",
  });
  expect(
    parseReconcileCommandHint(`hint:reconcileCommand:${UUID_1}:library:branchPrefix`),
  ).toBeNull();
  expect(
    parseReconcileCommandHint(
      "hint:reconcileCommand:00000000-0000-0000-0000-000000000000:library",
    ),
  ).toBeNull();
  expect(parseReconcileCommandHint(`hint:reconcileCommand:${UUID_1}:shell`)).toBeNull();
  expect(parseReconcileCommandHint("hint:reconcileCommand:not-a-uuid:library")).toBeNull();

  // 2. ManageWindowSession 仅对 settings 转发合法外观/核对提示，并在就绪与重载后下推原生外观与未决 UNKNOWN 锁。
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  const parent: ParentConnectionState = {
    connectionId: "conn-1",
    generation: "gen-1",
    origin: ORIGIN,
  };
  const appearances: Array<{ theme: string; uiFontSize: number }> = [];
  const reconciles: Array<{ commandId: string; domain: string; controlKey?: string }> = [];
  const injected: string[] = [];
  const parentPending = new Map<
    string,
    { commandId: string; domain: "library" | "worktree" | "providers" | "trajectory"; controlKey?: "retry" | "default" }
  >([[UUID_1, { commandId: UUID_1, domain: "trajectory", controlKey: "retry" }]]);
  const session = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    getAppearance: () => ({ theme: "dark", uiFontSize: 16, resolvedScheme: "dark" }),
    onAppearanceHint: (pref) => appearances.push(pref),
    getPendingUnknowns: () => Array.from(parentPending.values()),
    onReconcileCommandHint: ({ commandId, domain, controlKey }) => {
      reconciles.push({ commandId, domain, ...(controlKey ? { controlKey } : {}) });
    },
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_1,
  });
  session.attachWebView({
    injectJavaScript(script: string) {
      injected.push(script);
      if (script.includes("hint:ready")) {
        session.handleMessage("hint:ready");
      } else if (script.includes("ack:")) {
        const match = script.match(/ack:([0-9a-f-]+):/);
        if (match) session.handleMessage(`ack:${match[1]}:true`);
      }
    },
    reload() {},
  });
  expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  expect(
    injected.some((s) => s.includes("arealApplyScopedAppearance") && s.includes('"dark"')),
  ).toBe(true);
  expect(
    injected.some(
      (s) =>
        s.includes("arealApplyScopedPendingUnknowns") &&
        s.includes(UUID_1) &&
        s.includes('"retry"'),
    ),
  ).toBe(true);

  session.handleMessage("hint:appearance:light:15");
  session.handleMessage("hint:appearance:bogus:15");
  session.handleMessage(`hint:reconcileCommand:${UUID_1}:providers:default`);
  session.handleMessage("hint:reconcileCommand:not-uuid:providers");
  expect(appearances).toEqual([{ theme: "light", uiFontSize: 15 }]);
  expect(reconciles).toEqual([{ commandId: UUID_1, domain: "providers", controlKey: "default" }]);

  // 重载（onLoadStart -> onLoadCommit）后，父壳再次把未结算的原 UUID 锁下推到新文档。
  injected.length = 0;
  session.onLoadStart(`${ORIGIN}/settings`);
  expect(session.isDocumentCommitted()).toBe(false);
  expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  expect(
    injected.some(
      (s) => s.includes("arealApplyScopedPendingUnknowns") && s.includes(UUID_1),
    ),
  ).toBe(true);

  // 通过父协调器核对原 commandId，核对方法为 providers.command；settled=accepted 时清除父锁并刷新壳。
  let refreshed = 0;
  let seenMethod = "";
  const reconcileOutcome = await reconcileScopedSettingsCommand({
    session,
    commandId: UUID_1,
    domain: "providers",
    controlKey: "default",
    isDisposed: () => false,
    getIdentity: () => ({ connectionId: "conn-1", generation: "gen-1" }),
    canReconcile: () => true,
    readReceipt: async (_id, method) => {
      seenMethod = method;
      return { status: "accepted" };
    },
    refreshShell: async () => {
      refreshed += 1;
    },
    onSettled: (status) => {
      if (status === "accepted" || status === "rejected") parentPending.delete(UUID_1);
    },
  });
  expect(reconcileOutcome).toBe("delivered");
  expect(seenMethod).toBe("providers.command");
  expect(refreshed).toBe(1);
  expect(parentPending.size).toBe(0);
  expect(injected.some((s) => s.includes("arealApplyScopedReconcile") && s.includes(UUID_1))).toBe(
    true,
  );
  await session.terminate("window_close");

  // 3. readOnly Settings 会话禁止触发 reconcile，也不接受 deliverReconcileResult。
  const roReconciles: string[] = [];
  const roSession = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    readOnly: true,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    onReconcileCommandHint: ({ commandId }) => {
      roReconciles.push(commandId);
    },
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_2,
  });
  roSession.handleMessage(`hint:reconcileCommand:${UUID_1}:library`);
  expect(roReconciles).toEqual([]);
  expect(
    roSession.deliverReconcileResult({
      commandId: UUID_1,
      domain: "library",
      status: "accepted",
    }),
  ).toBe(false);
  await roSession.terminate("window_close");

  // 4. localHostTransport.readWorkbenchCommandReceipt 严格按 Host workbench_route 真实响应形状判定：
  //    accepted+submissionUnknown:true -> stillUnknown；notFound -> stillUnknown；缺 receipt/错 method -> stillUnknown；
  //    结构化已结算拒绝 RPC error -> rejected；传输/暂态错误 -> stillUnknown；accepted+submissionUnknown:false+receipt -> accepted。
  const sentFrames: Array<{ method: string; params: Record<string, unknown>; context?: unknown }> =
    [];
  let nextCommandReadReply:
    | { result: Record<string, unknown> }
    | { error: { code: string; message: string; submissionUnknown?: boolean } } = {
    result: {
      commandId: UUID_1,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: true,
    },
  };
  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-r",
      generation: "gen-r",
      ticket: "c".repeat(64),
      principal: "local-desktop",
    }),
    async () => {
      const queue: string[] = [];
      let waiter: ((value: string | null) => void) | null = null;
      const push = (frame: unknown) => {
        const raw = JSON.stringify(frame);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(raw);
        } else {
          queue.push(raw);
        }
      };
      return {
        async write(raw: string) {
          const msg = JSON.parse(raw);
          sentFrames.push({ method: msg.method, params: msg.params ?? {}, context: msg.context });
          if (msg.method === "hello") {
            push({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                transport: "loopback",
                scopes: ["observe", "submit", "approve", "manage"],
                hostId: "host-r",
                generation: "gen-r",
                gatewayGeneration: "gen-r",
                connectionId: "conn-r",
                methods: ["session.open", "shell.subscribe"],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                ],
                writeMethods: ["desktop.command", "command.read"],
              },
            });
          } else if (msg.method === "shell.subscribe") {
            push({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-r",
                gatewayGeneration: "gen-r",
                subscriptionId: "sub-r",
                sequence: 0,
                snapshot: { projects: [], navigation: [] },
              },
            });
          } else if (msg.method === "command.read") {
            push({ version: 1, id: msg.id, ...nextCommandReadReply });
          }
        },
        async read() {
          if (queue.length > 0) return queue.shift()!;
          return new Promise<string | null>((resolve) => {
            waiter = resolve;
          });
        },
        async close() {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(null);
          }
        },
      };
    },
  );
  await adapter.subscribeShell(() => {});

  // 4a. accepted + submissionUnknown: true（仅准入未结算）必须保持 stillUnknown。
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "stillUnknown" });

  // 4b. notFound 必须保持 stillUnknown，绝不误判为 rejected。
  nextCommandReadReply = { result: { commandId: UUID_1, admissionState: "notFound" } };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "stillUnknown" });

  // 4c. 域对应 method 不匹配或缺失 receipt 必须保持 stillUnknown。
  nextCommandReadReply = {
    result: {
      commandId: UUID_1,
      method: "providers.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: { ok: true },
    },
  };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "stillUnknown" });
  nextCommandReadReply = {
    result: {
      commandId: UUID_1,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: false,
    },
  };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "stillUnknown" });

  // 4d. Host 返回的已结算拒绝 RPC error 判定为 rejected；暂态错误保持 stillUnknown。
  nextCommandReadReply = { error: { code: "CONFLICT", message: "stale revision" } };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "rejected", code: "CONFLICT", message: "stale revision" });
  nextCommandReadReply = { error: { code: "CORE_UNAVAILABLE", message: "transient" } };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "stillUnknown" });

  // 4e. 仅当 commandId、method、admissionState:"accepted"、submissionUnknown:false 与 receipt 全满足时才判定 accepted。
  nextCommandReadReply = {
    result: {
      commandId: UUID_1,
      method: "library.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: { settings: { preventSleep: false } },
    },
  };
  expect(
    await adapter.readWorkbenchCommandReceipt!(UUID_1, "library.command", "conn-r"),
  ).toEqual({ status: "accepted", receipt: { settings: { preventSleep: false } } });
  const readFrame = sentFrames.find((f) => f.method === "command.read");
  expect(readFrame?.params).toEqual({ commandId: UUID_1 });
  expect(readFrame?.context).toBeUndefined();
  const wrongConn = await adapter.readWorkbenchCommandReceipt!(
    UUID_1,
    "library.command",
    "conn-other",
  );
  expect(wrongConn).toEqual({ status: "stillUnknown" });
  adapter.close();
});

test("[R4b-R1] pending native folder picker aborts write on window close, host generation change, or document generation change", async () => {
  async function runPickerCase(
    interrupt: (ctx: {
      session: ManageWindowSession;
      setIdentity: (next: { connectionId: string; generation: string }) => void;
    }) => Promise<void>,
  ) {
    let resolvePicker!: (path: string | null) => void;
    const pickerPromise = new Promise<string | null>((resolve) => {
      resolvePicker = resolve;
    });
    let identity = { connectionId: "conn-1", generation: "gen-1" };
    const policies = makeFakePolicyRegistry();
    const bootstrap = makeFakeBootstrap();
    const webView = makeFakeWebView();
    const writes: Array<{ path: string; conn: string }> = [];
    const notices: string[] = [];

    const session = ManageWindowSession.create({
      target: { surface: "settings" },
      origin: ORIGIN,
      parentConnectionId: identity.connectionId,
      parentGeneration: identity.generation,
      getParentState: () => ({ ...identity, origin: ORIGIN }),
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    });
    webView.bind(session);
    expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);

    const running = runScopedTaskFolderPicker({
      session,
      pickFolder: () => pickerPromise,
      isDisposed: () => false,
      getIdentity: () => identity,
      setProjectlessDirectory: async (path, conn) => {
        writes.push({ path, conn });
        return { directory: path };
      },
      notify: (msg) => notices.push(msg),
    });

    await interrupt({
      session,
      setIdentity: (next) => {
        identity = next;
      },
    });
    resolvePicker("/var/tmp/stale-task-folder");
    const outcome = await running;
    expect(outcome).toBe("aborted");
    expect(writes).toHaveLength(0);
    expect(notices.some((n) => n.includes("expired"))).toBe(true);
    if (!session.isClosed()) await session.terminate("window_close");
  }

  // Case 1: 选目录期间关闭 Settings 窗口 -> 零写入。
  await runPickerCase(async ({ session }) => {
    await session.terminate("window_close");
  });

  // Case 2: 选目录期间父 Host 代次变化 -> 零写入。
  await runPickerCase(async ({ setIdentity }) => {
    setIdentity({ connectionId: "conn-1", generation: "gen-2" });
  });

  // Case 3: 选目录期间文档重提交（committedDocumentGeneration 递增）-> 零写入。
  await runPickerCase(async ({ session }) => {
    expect(await session.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
  });

  // Case 4: 选目录期间开始重载（onLoadStart 已触发但尚未 onLoadCommit）-> 立即作废，零写入。
  await runPickerCase(async ({ session }) => {
    session.onLoadStart(`${ORIGIN}/settings`);
    expect(session.isDocumentCommitted()).toBe(false);
  });
});

test("[R5b] main_slot role invariants, routeEpoch delivery, and zero-trust parseOpenSourceHint rejection", async () => {
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };

  // 1. 禁止 "main" 作为 windowInstanceId、禁止 settings 进入 main_slot、禁止缺少正整数 routeEpoch。
  expect(() =>
    ManageWindowSession.create({
      target: { surface: "tasks" },
      origin: ORIGIN,
      parentConnectionId: parent.connectionId,
      parentGeneration: parent.generation,
      windowRole: "main_slot",
      routeEpoch: 1,
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => "main",
    }),
  ).toThrow("Invalid Mode A windowInstanceId");

  expect(() =>
    ManageWindowSession.create({
      target: { surface: "settings" },
      origin: ORIGIN,
      parentConnectionId: parent.connectionId,
      parentGeneration: parent.generation,
      windowRole: "main_slot",
      routeEpoch: 1,
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    }),
  ).toThrow("Settings surface is forbidden in main_slot");

  expect(() =>
    ManageWindowSession.create({
      target: { surface: "tasks" },
      origin: ORIGIN,
      parentConnectionId: parent.connectionId,
      parentGeneration: parent.generation,
      windowRole: "main_slot",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => UUID_1,
    }),
  ).toThrow("Invalid main_slot routeEpoch");

  // 2. 严拒页面携带目标三元组（projectId / serviceGeneration / threadId）或任何未白名单键。
  for (const rejected of [
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "p1",
      taskId: "t1",
      projectId: "forged-exec",
      serviceGeneration: "forged-gen",
      threadId: "forged-thread",
      routeEpoch: 1,
    }),
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "b1",
      watchId: "w1",
      threadId: "forged-thread",
      routeEpoch: 1,
    }),
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "p1",
      taskId: "t1",
      runId: "",
      routeEpoch: 1,
    }),
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "p1",
      taskId: "t1",
      routeEpoch: 0,
    }),
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "settings",
      kind: "taskRun",
      sourceProjectId: "p1",
      taskId: "t1",
      routeEpoch: 1,
    }),
  ]) {
    expect(parseOpenSourceHint(rejected)).toBeNull();
  }

  expect(
    parseOpenSourceHint(
      JSON.stringify({
        type: "hint:openSource",
        sourceSurface: "tasks",
        kind: "taskRun",
        sourceProjectId: "logical-p1",
        taskId: "task-1",
        runId: "run-9",
        routeEpoch: 4,
      }),
    ),
  ).toEqual({
    type: "hint:openSource",
    sourceSurface: "tasks",
    kind: "taskRun",
    sourceProjectId: "logical-p1",
    taskId: "task-1",
    runId: "run-9",
    routeEpoch: 4,
  });

  // 3. 合法 main_slot 创建时透传 windowRole:"main_slot"，兑换成功自动下推 routeEpoch，并只接受同表面同纪元提示。
  const receivedHints: ScopedOpenSourceHint[] = [];
  const webView = makeFakeWebView();
  const session = ManageWindowSession.create({
    target: { surface: "tasks" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    windowRole: "main_slot",
    routeEpoch: 5,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    onOpenSourceHint: (hint) => {
      receivedHints.push(hint);
    },
    registerPolicy: policies.registerPolicy,
    generateUuid: () => UUID_1,
  });
  expect(policies.registered[0]).toMatchObject({
    windowInstanceId: UUID_1,
    boundPort: PORT,
    windowRole: "main_slot",
    surface: "tasks",
  });
  webView.bind(session);
  expect(await session.onLoadCommit(`${ORIGIN}/tasks`)).toBe(true);
  expect(webView.scripts.some((s) => s.includes("arealApplyScopedRouteEpoch") && s.includes("var e=5;"))).toBe(
    true,
  );

  // 错表面、错 routeEpoch 或带目标三元组的提示一律丢弃。
  session.handleMessage(
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "b1",
      watchId: "w1",
      routeEpoch: 5,
    }),
  );
  session.handleMessage(
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-1",
      taskId: "task-1",
      routeEpoch: 4,
    }),
  );
  expect(receivedHints).toHaveLength(0);

  // 合法同表面同纪元提示进入回调。
  session.handleMessage(
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-1",
      taskId: "task-1",
      routeEpoch: 5,
    }),
  );
  expect(receivedHints).toHaveLength(1);
  await session.terminate("button_close");

  // 关闭后迟到提示一律丢弃。
  session.handleMessage(
    JSON.stringify({
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-1",
      taskId: "task-1",
      routeEpoch: 5,
    }),
  );
  expect(receivedHints).toHaveLength(1);
});

test("[R5b] Host-authoritative click-to-Chat splits coreThread vs inspectorOnly and rejects stale post-await responses", async () => {
  const policies = makeFakePolicyRegistry();
  const bootstrap = makeFakeBootstrap();
  let identity = { connectionId: "conn-1", generation: "gen-1" };
  let routeEpoch = 10;
  let activeSlot: ManageWindowSession | null = null;
  let surfaceOwner: WorkspaceSurfaceOwner = "tasks";
  const openedThreads: Array<{ projectId: string; serviceGeneration: string; threadId: string }> = [];
  const liveGenerations: Record<string, string> = { "exec-proj-2": "svc-gen-2", "bot-proj-7": "svc-gen-7" };

  const makeSlot = (surface: "tasks" | "bots", uuid: string, epoch: number) => {
    const s = ManageWindowSession.create({
      target: { surface },
      origin: ORIGIN,
      parentConnectionId: identity.connectionId,
      parentGeneration: identity.generation,
      windowRole: "main_slot",
      routeEpoch: epoch,
      getParentState: () => ({ ...identity, origin: ORIGIN }),
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      registerPolicy: policies.registerPolicy,
      generateUuid: () => uuid,
    });
    const wv = makeFakeWebView();
    wv.bind(s);
    return s;
  };

  // (a1) Cross-execution-project Task run -> Host 返回 coreThread -> 离开槽位 + 撤销 + 切回 Chat + 打开目标线程。
  activeSlot = makeSlot("tasks", UUID_1, routeEpoch);
  expect(await activeSlot.onLoadCommit(`${ORIGIN}/tasks`)).toBe(true);
  const taskCoreOutcome = await resolveOpenSourceHint({
    hint: {
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: "logical-proj-1",
      taskId: "task-cross",
      runId: "run-22",
      routeEpoch,
    },
    session: activeSlot,
    getActiveSession: () => activeSlot,
    getCurrentRouteEpoch: () => routeEpoch,
    isDisposed: () => false,
    getParentIdentity: () => identity,
    resolveTaskRunThread: async (params, connId) => {
      expect(connId).toBe("conn-1");
      expect(params).toEqual({
        sourceProjectId: "logical-proj-1",
        taskId: "task-cross",
        runId: "run-22",
      });
      return {
        kind: "coreThread",
        projectId: "exec-proj-2",
        serviceGeneration: "svc-gen-2",
        threadId: "thr-exec-22",
      };
    },
    getLiveServiceGeneration: (pid) => liveGenerations[pid] ?? null,
    leaveSlotAndOpenThread: async (target) => {
      const closing = activeSlot!;
      activeSlot = null;
      routeEpoch += 1;
      surfaceOwner = "chat";
      await closing.terminate("surface_switch");
      openedThreads.push(target);
      return true;
    },
  });
  expect(taskCoreOutcome).toEqual({
    outcome: "navigated",
    projectId: "exec-proj-2",
    serviceGeneration: "svc-gen-2",
    threadId: "thr-exec-22",
  });
  expect(surfaceOwner).toBe("chat");
  expect(openedThreads).toEqual([
    { projectId: "exec-proj-2", serviceGeneration: "svc-gen-2", threadId: "thr-exec-22" },
  ]);

  // (b) Bots watch -> inspectorOnly 与 RPC 错误：留在原 Inspector，绝不跳转！
  routeEpoch += 1;
  surfaceOwner = "bots";
  activeSlot = makeSlot("bots", UUID_2, routeEpoch);
  expect(await activeSlot.onLoadCommit(`${ORIGIN}/bots`)).toBe(true);

  const inspectorOnlyOutcome = await resolveOpenSourceHint({
    hint: {
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot-1",
      watchId: "watch-ext-1",
      routeEpoch,
    },
    session: activeSlot,
    getActiveSession: () => activeSlot,
    getCurrentRouteEpoch: () => routeEpoch,
    isDisposed: () => false,
    getParentIdentity: () => identity,
    resolveWatchTarget: async (params, connId) => {
      expect(connId).toBe("conn-1");
      expect(params).toEqual({ botId: "bot-1", watchId: "watch-ext-1" });
      return { kind: "inspectorOnly", reason: "noCoreThread" };
    },
    getLiveServiceGeneration: (pid) => liveGenerations[pid] ?? null,
    leaveSlotAndOpenThread: async () => {
      throw Error("must not leave Inspector on inspectorOnly");
    },
  });
  expect(inspectorOnlyOutcome).toEqual({ outcome: "inspector_only", reason: "noCoreThread" });
  expect(surfaceOwner).toBe("bots");
  expect(activeSlot.isClosed()).toBe(false);

  const rpcErrOutcome = await resolveOpenSourceHint({
    hint: {
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot-1",
      watchId: "watch-missing",
      routeEpoch,
    },
    session: activeSlot,
    getActiveSession: () => activeSlot,
    getCurrentRouteEpoch: () => routeEpoch,
    isDisposed: () => false,
    getParentIdentity: () => identity,
    resolveWatchTarget: async () => {
      throw Error("FORBIDDEN");
    },
    getLiveServiceGeneration: (pid) => liveGenerations[pid] ?? null,
    leaveSlotAndOpenThread: async () => {
      throw Error("must not jump on RPC error");
    },
  });
  expect(rpcErrOutcome.outcome).toBe("rpc_error");
  expect(surfaceOwner).toBe("bots");

  // (a2) 跨 await 期间 routeEpoch 或 hostGeneration 变化、或 serviceGeneration 不匹配：迟到响应立即丢弃！
  let releaseDelayed!: (v: {
    kind: "coreThread";
    projectId: string;
    serviceGeneration: string;
    threadId: string;
  }) => void;
  const delayedPromise = resolveOpenSourceHint({
    hint: {
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot-1",
      watchId: "watch-mapped",
      routeEpoch,
    },
    session: activeSlot,
    getActiveSession: () => activeSlot,
    getCurrentRouteEpoch: () => routeEpoch,
    isDisposed: () => false,
    getParentIdentity: () => identity,
    resolveWatchTarget: () =>
      new Promise((resolve) => {
        releaseDelayed = resolve;
      }),
    getLiveServiceGeneration: (pid) => liveGenerations[pid] ?? null,
    leaveSlotAndOpenThread: async () => {
      throw Error("late response after routeEpoch advance must be discarded");
    },
  });
  // 在 await 期间推进 routeEpoch（模拟用户已切走）
  routeEpoch += 1;
  releaseDelayed({
    kind: "coreThread",
    projectId: "bot-proj-7",
    serviceGeneration: "svc-gen-7",
    threadId: "thr-bot-7",
  });
  expect(await delayedPromise).toEqual({ outcome: "rejected_stale", reason: "post_await_mismatch" });

  // serviceGeneration 不匹配必须拒绝跳转。
  const mismatchSlot = makeSlot("bots", "33333333-3333-4333-8333-333333333333", routeEpoch);
  expect(await mismatchSlot.onLoadCommit(`${ORIGIN}/bots`)).toBe(true);
  await activeSlot.terminate("surface_switch");
  activeSlot = mismatchSlot;
  const genMismatchOutcome = await resolveOpenSourceHint({
    hint: {
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: "bot-1",
      watchId: "watch-stale-gen",
      routeEpoch,
    },
    session: activeSlot,
    getActiveSession: () => activeSlot,
    getCurrentRouteEpoch: () => routeEpoch,
    isDisposed: () => false,
    getParentIdentity: () => identity,
    resolveWatchTarget: async () => ({
      kind: "coreThread",
      projectId: "bot-proj-7",
      serviceGeneration: "svc-gen-OLD",
      threadId: "thr-bot-7",
    }),
    getLiveServiceGeneration: (pid) => liveGenerations[pid] ?? null,
    leaveSlotAndOpenThread: async () => {
      throw Error("must reject mismatched serviceGeneration");
    },
  });
  expect(genMismatchOutcome).toEqual({
    outcome: "rejected_stale",
    reason: "service_generation_mismatch",
  });
  await activeSlot.terminate("button_close");
});

test("[R5b] 20-cycle interleaved stress test (Chat -> Tasks -> Bots -> Chat) with coexisting Settings, IME, blur, delayed revocation, parent disconnect, late messages, and write receipt preservation", async () => {
  // 模拟严格 Rust G1 唯一主槽守卫 + 每实例 exact-once 释放计数。
  let activeMainSlotGuardId: string | null = null;
  let activeSlotWebViewCount = 0;
  let maxConcurrentSlotWebViews = 0;
  const guardRevokeCountById = new Map<string, number>();
  const allocatedSlotUuids = new Set<string>();
  const registerPolicy = (policy: ModeAPolicy): ModeABinding => {
    const role = policy.windowRole ?? "child_window";
    if (role === "main_slot") {
      if (policy.surface === "settings") throw Error("settings forbidden in main_slot");
      if (activeMainSlotGuardId !== null) {
        throw Error(`concurrent main_slot guard overlap: ${activeMainSlotGuardId}`);
      }
      activeMainSlotGuardId = policy.windowInstanceId;
    }
    let revokedOnce = false;
    const marker = `${policy.windowInstanceId}.mode-a.invalid`;
    return {
      props: { incognito: true, allowNavigation: [marker] },
      revoke: () => {
        guardRevokeCountById.set(
          policy.windowInstanceId,
          (guardRevokeCountById.get(policy.windowInstanceId) ?? 0) + 1,
        );
        if (!revokedOnce) {
          revokedOnce = true;
          if (role === "main_slot" && activeMainSlotGuardId === policy.windowInstanceId) {
            activeMainSlotGuardId = null;
          }
        }
      },
    };
  };

  let appActive = true;
  let keyWindow: string | null = "main";
  const focusGuard = new WindowFocusGuard("main", {
    keyWindowId: () => keyWindow,
    isAppActive: () => appActive,
  });
  focusGuard.setActiveThread('["proj-main","thr-main"]');

  let parent: ParentConnectionState | null = {
    connectionId: "conn-stress-1",
    generation: "gen-stress-1",
    origin: ORIGIN,
  };
  const failRevokeRemaining = new Map<string, number>();
  let ticketSeq = 0;
  const pendingTracker = new PendingSurfaceRevocationTracker();
  const bootstrap = makeFakeBootstrap({
    onRedeem: async () => makeRedeemResult(`ticket-${++ticketSeq}`, parent!.generation),
    onRevoke: async (params) => {
      const rem = failRevokeRemaining.get(params.windowInstanceId) ?? 0;
      if (rem > 0) {
        if (rem === 1) failRevokeRemaining.delete(params.windowInstanceId);
        else failRevokeRemaining.set(params.windowInstanceId, rem - 1);
        throw Error("simulated Host revoke timeout");
      }
      return { revoked: true };
    },
  });

  // 独立 Settings 窗口与主窗 WorkspaceSlot 长期共存。
  const openStandaloneSettings = async () => {
    const settingsSession = ManageWindowSession.create({
      target: { surface: "settings" },
      origin: ORIGIN,
      parentConnectionId: parent!.connectionId,
      parentGeneration: parent!.generation,
      windowRole: "child_window",
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      onRevocationSettled: (s, outcome) => {
        pendingTracker.recordOutcome(s, outcome);
      },
      registerPolicy,
    });
    const wv = makeFakeWebView();
    wv.bind(settingsSession);
    expect(await settingsSession.onLoadCommit(`${ORIGIN}/settings`)).toBe(true);
    return settingsSession;
  };

  let settingsSession: ManageWindowSession | null = await openStandaloneSettings();

  // 通过生产 reconcileScopedSettingsCommand 记录并核对跨切槽与断连后仍单一结算的原 commandId。
  const settledCommandIds: string[] = [];
  const pendingCommandIds: string[] = [];

  let surfaceOwner: WorkspaceSurfaceOwner = "chat";
  let slotSession: ManageWindowSession | null = null;
  let routeEpoch = 0;
  let composerFocusRestores = 0;
  let lateHintAccepted = 0;
  const navigatedThreads: Array<{ projectId: string; serviceGeneration: string; threadId: string }> = [];
  const inspectorOnlyEvents: string[] = [];
  const liveGens: Record<string, string> = {
    "exec-proj-x": "svc-x-1",
    "bot-proj-y": "svc-y-1",
  };
  const allClosedSlotIds: string[] = [];

  const leaveSlot = async (reason: ManageTerminateReason, restoreFocus: boolean) => {
    const cur = slotSession;
    slotSession = null;
    surfaceOwner = "chat";
    routeEpoch += 1;
    if (cur) {
      activeSlotWebViewCount -= 1;
      const outcome = await cur.terminate(reason);
      pendingTracker.recordOutcome(cur, outcome);
      allClosedSlotIds.push(cur.windowInstanceId);
      // 再次调用 terminate 仍不得重复触发 G1 local guard revoke。
      await cur.terminate(reason);
    }
    if (restoreFocus) {
      focusGuard.clearComposingOwner("composer");
      focusGuard.restoreIfSafe(
        focusGuard.captureToken(),
        () => {
          composerFocusRestores += 1;
        },
        "composer",
      );
    }
  };

  const enterSlot = async (surface: "tasks" | "bots") => {
    if (slotSession) {
      await leaveSlot("surface_switch", false);
    }
    // 清理离开 Chat 时可能存在的 IME 组合态。
    focusGuard.clearComposingOwner("composer");
    await pendingTracker.retryAll();
    const epoch = ++routeEpoch;
    const created = ManageWindowSession.create({
      target: { surface },
      origin: ORIGIN,
      parentConnectionId: parent!.connectionId,
      parentGeneration: parent!.generation,
      windowRole: "main_slot",
      routeEpoch: epoch,
      getParentState: () => parent,
      bootstrap: bootstrap.client,
      onRefreshHint: () => {},
      onOpenSourceHint: () => {
        lateHintAccepted += 1;
      },
      onRevocationSettled: (s, outcome) => {
        pendingTracker.recordOutcome(s, outcome);
      },
      registerPolicy,
    });
    expect(created.windowInstanceId).not.toBe("main");
    expect(allocatedSlotUuids.has(created.windowInstanceId)).toBe(false);
    allocatedSlotUuids.add(created.windowInstanceId);
    const wv = makeFakeWebView();
    wv.bind(created);
    activeSlotWebViewCount += 1;
    maxConcurrentSlotWebViews = Math.max(maxConcurrentSlotWebViews, activeSlotWebViewCount);
    expect(activeSlotWebViewCount).toBe(1);
    slotSession = created;
    surfaceOwner = surface;
    expect(await created.onLoadCommit(`${ORIGIN}/${surface}`)).toBe(true);
    return created;
  };

  const delayedResolveCallbacks: Array<() => void> = [];

  for (let cycle = 1; cycle <= 20; cycle += 1) {
    // 每轮偶数周期模拟从 Chat 中途 IME 组合态切入 Tasks。
    if (cycle % 2 === 0) {
      focusGuard.setComposing(true, "composer");
      expect(focusGuard.isComposing("composer")).toBe(true);
    }

    // 1. Chat -> Tasks
    const tasksSlot = await enterSlot("tasks");
    expect(surfaceOwner).toBe("tasks");
    expect(settingsSession?.isClosed()).toBe(false);

    // 周期 3、9、15 登记已受理原 commandId，待跨切槽与断连后统一经 reconcileScopedSettingsCommand 核对原 ID 回执。
    if (cycle === 3 || cycle === 9 || cycle === 15) {
      pendingCommandIds.push(`33333333-3333-4333-8333-${String(cycle).padStart(12, "0")}`);
    }

    // 周期 4 注入连续 3 次 Host 撤权失败，确认进入并滞留 PendingSurfaceRevocationTracker 直至下轮重试确认；
    // 周期 12 注入持续撤权失败，确认一直滞留至父 WS 断连结算清零。
    if (cycle === 4) {
      failRevokeRemaining.set(tasksSlot.windowInstanceId, 3);
    } else if (cycle === 12) {
      failRevokeRemaining.set(tasksSlot.windowInstanceId, 10);
    }

    // 周期 5 注入跨执行项目 Task -> coreThread 回跳 Chat，随后再进入 Bots 继续循环。
    if (cycle === 5) {
      const res = await resolveOpenSourceHint({
        hint: {
          type: "hint:openSource",
          sourceSurface: "tasks",
          kind: "taskRun",
          sourceProjectId: "logical-a",
          taskId: "task-cross-5",
          runId: "run-5",
          routeEpoch: tasksSlot.routeEpoch,
        },
        session: tasksSlot,
        getActiveSession: () => slotSession,
        getCurrentRouteEpoch: () => routeEpoch,
        isDisposed: () => false,
        getParentIdentity: () =>
          parent ? { connectionId: parent.connectionId, generation: parent.generation } : null,
        resolveTaskRunThread: async () => ({
          kind: "coreThread",
          projectId: "exec-proj-x",
          serviceGeneration: "svc-x-1",
          threadId: "thr-task-5",
        }),
        getLiveServiceGeneration: (pid) => liveGens[pid] ?? null,
        leaveSlotAndOpenThread: async (target) => {
          await leaveSlot("surface_switch", false);
          focusGuard.setActiveThread(JSON.stringify([target.projectId, target.threadId]));
          navigatedThreads.push(target);
          focusGuard.restoreIfSafe(
            focusGuard.captureToken(),
            () => {
              composerFocusRestores += 1;
            },
            "composer",
          );
          return true;
        },
      });
      expect(res.outcome).toBe("navigated");
      expect(surfaceOwner).toBe("chat");
    }

    // 周期 7 发起慢 resolveTaskRunThread，随后立刻切走至 Bots，验证迟到响应被丢弃。
    if (cycle === 7) {
      const stalePromise = resolveOpenSourceHint({
        hint: {
          type: "hint:openSource",
          sourceSurface: "tasks",
          kind: "taskRun",
          sourceProjectId: "logical-7",
          taskId: "task-late-7",
          routeEpoch: tasksSlot.routeEpoch,
        },
        session: tasksSlot,
        getActiveSession: () => slotSession,
        getCurrentRouteEpoch: () => routeEpoch,
        isDisposed: () => false,
        getParentIdentity: () =>
          parent ? { connectionId: parent.connectionId, generation: parent.generation } : null,
        resolveTaskRunThread: () =>
          new Promise((resolve) => {
            delayedResolveCallbacks.push(() =>
              resolve({
                kind: "coreThread",
                projectId: "exec-proj-x",
                serviceGeneration: "svc-x-1",
                threadId: "thr-late-7",
              }),
            );
          }),
        getLiveServiceGeneration: (pid) => liveGens[pid] ?? null,
        leaveSlotAndOpenThread: async () => {
          throw Error("late cycle-7 response must never navigate");
        },
      });
      const botsSlotAfter7 = await enterSlot("bots");
      expect(pendingTracker.size()).toBe(0);
      delayedResolveCallbacks.pop()!();
      expect(await stalePromise).toEqual({ outcome: "rejected_stale", reason: "post_await_mismatch" });
      // 向新 Bots 槽发送旧 Tasks 槽的迟到页面提示 -> 同步丢弃。
      const hintsBefore = lateHintAccepted;
      botsSlotAfter7.handleMessage(
        JSON.stringify({
          type: "hint:openSource",
          sourceSurface: "tasks",
          kind: "taskRun",
          sourceProjectId: "logical-7",
          taskId: "task-late-7",
          routeEpoch: tasksSlot.routeEpoch,
        }),
      );
      expect(lateHintAccepted).toBe(hintsBefore);
    } else {
      // 2. Tasks -> Bots
      await enterSlot("bots");
    }

    if (cycle === 4) {
      // 刚刚离开周期 4 的 Tasks 槽发生一次撤权失败，确认被 tracker 持久化跟踪！
      expect(pendingTracker.has(tasksSlot.windowInstanceId)).toBe(true);
    }

    const botsSlot = slotSession!;
    expect(surfaceOwner).toBe("bots");
    expect(settingsSession?.isClosed()).toBe(false);

    // 周期 8 验证 Bots external watch -> inspectorOnly 留在 Inspector。
    if (cycle === 8) {
      const res = await resolveOpenSourceHint({
        hint: {
          type: "hint:openSource",
          sourceSurface: "bots",
          kind: "botWatch",
          botId: "bot-8",
          watchId: "watch-ext-8",
          routeEpoch: botsSlot.routeEpoch,
        },
        session: botsSlot,
        getActiveSession: () => slotSession,
        getCurrentRouteEpoch: () => routeEpoch,
        isDisposed: () => false,
        getParentIdentity: () =>
          parent ? { connectionId: parent.connectionId, generation: parent.generation } : null,
        resolveWatchTarget: async () => ({ kind: "inspectorOnly", reason: "noCoreThread" }),
        getLiveServiceGeneration: (pid) => liveGens[pid] ?? null,
        leaveSlotAndOpenThread: async () => {
          throw Error("inspectorOnly must stay in Inspector");
        },
      });
      expect(res).toEqual({ outcome: "inspector_only", reason: "noCoreThread" });
      inspectorOnlyEvents.push("watch-ext-8");
      expect(surfaceOwner).toBe("bots");
    }

    // 周期 10 验证 Bots watch 映射夹具 -> coreThread 回到 Chat 并恢复焦点/IME。
    if (cycle === 10) {
      const res = await resolveOpenSourceHint({
        hint: {
          type: "hint:openSource",
          sourceSurface: "bots",
          kind: "botWatch",
          botId: "bot-10",
          watchId: "watch-mapped-10",
          routeEpoch: botsSlot.routeEpoch,
        },
        session: botsSlot,
        getActiveSession: () => slotSession,
        getCurrentRouteEpoch: () => routeEpoch,
        isDisposed: () => false,
        getParentIdentity: () =>
          parent ? { connectionId: parent.connectionId, generation: parent.generation } : null,
        resolveWatchTarget: async () => ({
          kind: "coreThread",
          projectId: "bot-proj-y",
          serviceGeneration: "svc-y-1",
          threadId: "thr-bot-10",
        }),
        getLiveServiceGeneration: (pid) => liveGens[pid] ?? null,
        leaveSlotAndOpenThread: async (target) => {
          await leaveSlot("surface_switch", false);
          focusGuard.setActiveThread(JSON.stringify([target.projectId, target.threadId]));
          navigatedThreads.push(target);
          focusGuard.restoreIfSafe(
            focusGuard.captureToken(),
            () => {
              composerFocusRestores += 1;
            },
            "composer",
          );
          return true;
        },
      });
      expect(res.outcome).toBe("navigated");
      expect(surfaceOwner).toBe("chat");
      continue;
    }

    // 周期 11 模拟应用失焦（blur）期间离开槽位：不抢焦点，回到前台后再恢复。
    if (cycle === 11) {
      appActive = false;
      keyWindow = null;
      const beforeBlur = composerFocusRestores;
      await leaveSlot("button_close", true);
      expect(composerFocusRestores).toBe(beforeBlur);
      appActive = true;
      keyWindow = "main";
      continue;
    }

    // 周期 12 模拟父 WS 断连（此时周期 12 的 Tasks 槽仍在 PendingSurfaceRevocationTracker 中）：
    // 断连同时关闭主槽与共存 Settings，并将待撤记录因父断连结算清零，随后重连新代并重开 Settings。
    if (cycle === 12) {
      expect(pendingTracker.has(tasksSlot.windowInstanceId)).toBe(true);
      parent = null;
      await leaveSlot("parent_disconnect", false);
      const settingsOutcome = await settingsSession!.terminate("parent_disconnect");
      pendingTracker.recordOutcome(settingsSession!, settingsOutcome);
      expect(settingsOutcome.status).toBe("parent_disconnected");
      await pendingTracker.retryAll();
      expect(pendingTracker.size()).toBe(0);
      expect(activeMainSlotGuardId).toBeNull();

      parent = {
        connectionId: "conn-stress-2",
        generation: "gen-stress-2",
        origin: ORIGIN,
      };
      settingsSession = await openStandaloneSettings();
      continue;
    }

    // 3. Bots -> Chat（验证恢复 Composer 焦点且 IME 不卡死）
    const beforeExit = composerFocusRestores;
    await leaveSlot("button_close", true);
    expect(surfaceOwner).toBe("chat");
    expect(focusGuard.isComposing("composer")).toBe(false);
    expect(composerFocusRestores).toBe(beforeExit + 1);
  }

  // 收尾关闭共存 Settings 并复验所有不变量。
  await pendingTracker.retryAll();
  expect(pendingTracker.size()).toBe(0);
  // 跨 20 轮切槽与断连后，通过生产 reconcileScopedSettingsCommand 逐一核对原 commandId 仍单一结算且不回滚。
  for (const cmdId of pendingCommandIds) {
    const res = await reconcileScopedSettingsCommand({
      session: settingsSession!,
      commandId: cmdId,
      domain: "library",
      isDisposed: () => false,
      getIdentity: () =>
        parent ? { connectionId: parent.connectionId, generation: parent.generation } : null,
      canReconcile: () => true,
      readReceipt: async (id, method) => {
        expect(id).toBe(cmdId);
        expect(method).toBe("library.command");
        return { status: "accepted" };
      },
      refreshShell: async () => {},
      onSettled: (status) => {
        if (status === "accepted") settledCommandIds.push(cmdId);
      },
    });
    expect(res).toBe("delivered");
  }
  if (settingsSession && !settingsSession.isClosed()) {
    const out = await settingsSession.terminate("window_close");
    expect(out.status).toBe("confirmed_revoked");
  }

  // 核心不变量总断言：
  expect(maxConcurrentSlotWebViews).toBe(1);
  expect(activeSlotWebViewCount).toBe(0);
  expect(activeMainSlotGuardId).toBeNull();
  expect(allocatedSlotUuids.size).toBe(40); // 20 Tasks + 20 Bots，每次唯一非零 UUID
  expect(allClosedSlotIds).toHaveLength(40);
  for (const id of allClosedSlotIds) {
    expect(guardRevokeCountById.get(id)).toBe(1);
  }
  expect(navigatedThreads).toEqual([
    { projectId: "exec-proj-x", serviceGeneration: "svc-x-1", threadId: "thr-task-5" },
    { projectId: "bot-proj-y", serviceGeneration: "svc-y-1", threadId: "thr-bot-10" },
  ]);
  expect(inspectorOnlyEvents).toEqual(["watch-ext-8"]);
  expect(settledCommandIds).toEqual(pendingCommandIds);
});

test("[R5b-R1 P1-2] LocalHostTransport.liveServiceGeneration tracks shell.updated deltas (upsert/remove/replace/disconnect) and openThread rejects in-flight generation rotation, removal, and opportunistic overwrites", async () => {
  let pushFrame!: (frame: unknown) => void;
  let dropSocket!: () => void;
  const closedSessions: string[] = [];
  const openContexts: Array<{ projectId?: unknown; serviceGeneration?: unknown }> = [];
  let sessionSeq = 0;
  let nextOpenGen = "G2";
  let holdNextOpen: (() => void) | null = null;
  let heldOpenPromise: Promise<void> | null = null;
  let projectModelsGen = "G1";

  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN,
      websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-p1-2",
      generation: "gen-p1-2",
      ticket: "d".repeat(64),
      principal: "local-desktop",
    }),
    async () => {
      const queue: string[] = [];
      let waiter: ((v: string | null) => void) | null = null;
      let ended = false;
      pushFrame = (frame: unknown) => {
        if (ended) return;
        const raw = JSON.stringify(frame);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(raw);
        } else {
          queue.push(raw);
        }
      };
      dropSocket = () => {
        if (ended) return;
        ended = true;
        if (waiter) {
          const w = waiter;
          waiter = null;
          w(null);
        }
      };
      return {
        async write(raw: string) {
          const msg = JSON.parse(raw) as {
            id: string;
            method: string;
            params?: Record<string, unknown>;
            context?: Record<string, unknown>;
          };
          if (msg.method === "hello") {
            pushFrame({
              version: 1,
              id: msg.id,
              result: {
                version: 1,
                transport: "loopback",
                scopes: ["observe", "submit", "approve", "manage"],
                hostId: "host-p1-2",
                generation: "gen-p1-2",
                gatewayGeneration: "gen-p1-2",
                connectionId: "conn-p1-2",
                methods: ["session.open", "subscription.close", "shell.subscribe", "project.models"],
                negotiatedCapabilities: [
                  "gui-read-v1",
                  "gui-write-v1",
                  "sessionOpenAutoV1",
                  "conversationTextAppendV1",
                ],
                writeMethods: ["project.models"],
              },
            });
          } else if (msg.method === "shell.subscribe") {
            pushFrame({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-p1-2",
                gatewayGeneration: "gen-p1-2",
                subscriptionId: "sub-p1-2",
                sequence: 1,
                snapshot: {
                  projects: [
                    {
                      projectId: "proj-delta",
                      name: "Delta Project",
                      workspace: "/tmp/delta",
                      serviceGeneration: "G1",
                      connected: true,
                      summaries: { items: [{ id: "thr-1", name: "T1" }] },
                    },
                  ],
                  navigation: [],
                },
              },
            });
          } else if (msg.method === "session.open") {
            const projectId = String(msg.context?.projectId ?? "");
            const threadId = String(msg.params?.threadId ?? "");
            openContexts.push({
              projectId: msg.context?.projectId,
              serviceGeneration: msg.context?.serviceGeneration,
            });
            const assignedGen = nextOpenGen;
            const subId = `sess-${++sessionSeq}`;
            if (heldOpenPromise) {
              const gate = heldOpenPromise;
              heldOpenPromise = null;
              await gate;
            }
            pushFrame({
              version: 1,
              id: msg.id,
              result: {
                connectionId: "conn-p1-2",
                gatewayGeneration: "gen-p1-2",
                subscriptionId: subId,
                projectId,
                serviceGeneration: assignedGen,
                threadId,
                sequence: 1,
                writable: true,
                access: { kind: "live" },
                snapshot: {
                  thread: { id: threadId, updatedAt: 1, turns: [] },
                  history: { view: "own", complete: true },
                },
              },
            });
          } else if (msg.method === "project.models") {
            pushFrame({
              version: 1,
              id: msg.id,
              result: {
                serviceGeneration: projectModelsGen,
                features: { sideExecutableV2: true },
              },
            });
          } else if (msg.method === "subscription.close") {
            closedSessions.push(String(msg.params?.subscriptionId ?? ""));
            pushFrame({ version: 1, id: msg.id, result: { closed: true } });
          }
        },
        async read() {
          if (queue.length > 0) return queue.shift()!;
          if (ended) return null;
          return new Promise<string | null>((resolve) => {
            waiter = resolve;
          });
        },
        async close() {
          dropSocket();
        },
      };
    },
  );

  try {
    const frames: ShellFrame[] = [];
    await adapter.subscribeShell((frame) => {
      frames.push(frame);
    });
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBe("G1");

    // 1. 在途换代竞态：openThread("G1") 等待 session.open 期间，shell.updated projects.upsert 升级为 G2！
    //    迟到 G1 响应必须被拒绝、主动 subscription.close，且绝不能把 liveServiceGeneration 覆盖回 G1。
    nextOpenGen = "G1";
    heldOpenPromise = new Promise<void>((resolve) => {
      holdNextOpen = resolve;
    });
    const inflightG1Open = adapter.openThread("proj-delta", "thr-1", "G1");
    await new Promise((r) => setTimeout(r, 15));
    expect(openContexts[0]).toEqual({ projectId: "proj-delta", serviceGeneration: "G1" });

    pushFrame({
      version: 1,
      method: "shell.updated",
      params: {
        event: "shell.updated",
        connectionId: "conn-p1-2",
        gatewayGeneration: "gen-p1-2",
        subscriptionId: "sub-p1-2",
        sequence: 2,
        delta: {
          projects: {
            upsert: [
              {
                projectId: "proj-delta",
                name: "Delta Project",
                workspace: "/tmp/delta",
                serviceGeneration: "G2",
                connected: true,
                summaries: { items: [{ id: "thr-1", name: "T1" }] },
              },
            ],
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBe("G2");
    holdNextOpen!();
    let inflightG1Rejected = false;
    try {
      await inflightG1Open;
    } catch {
      inflightG1Rejected = true;
    }
    expect(inflightG1Rejected).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(closedSessions).toContain("sess-1");
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBe("G2");

    // 1b. 旁路只读 project.models 返回旧 G1 绝不能覆盖权威 G2。
    projectModelsGen = "G1";
    await adapter.sideCapabilities?.("proj-delta");
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBe("G2");

    // 1c. openThread 校验 expectedServiceGeneration：旧 G1 被拒，新 G2 透传 Host context.serviceGeneration 并成功打开！
    nextOpenGen = "G2";
    let rejectedOldGen = false;
    try {
      await adapter.openThread("proj-delta", "thr-1", "G1");
    } catch {
      rejectedOldGen = true;
    }
    expect(rejectedOldGen).toBe(true);
    const openedG2 = await adapter.openThread("proj-delta", "thr-1", "G2");
    expect(openedG2.identity.projectId).toBe("proj-delta");
    expect(openedG2.identity.threadId).toBe("thr-1");
    expect(openedG2.identity.serviceGeneration).toBe("G2");
    expect(openContexts[openContexts.length - 1]).toEqual({
      projectId: "proj-delta",
      serviceGeneration: "G2",
    });

    // 2. 在途移除竞态：openThread("G2") 等待 session.open 期间，shell.updated projects.remove 移除 proj-delta！
    //    迟到 G2 响应必须被拒绝、关闭其订阅，且绝不复活已移除项目；后续 project.models 返回 G1 亦不能复活。
    nextOpenGen = "G2";
    heldOpenPromise = new Promise<void>((resolve) => {
      holdNextOpen = resolve;
    });
    const inflightRemoveOpen = adapter.openThread("proj-delta", "thr-1", "G2");
    await new Promise((r) => setTimeout(r, 15));
    pushFrame({
      version: 1,
      method: "shell.updated",
      params: {
        event: "shell.updated",
        connectionId: "conn-p1-2",
        gatewayGeneration: "gen-p1-2",
        subscriptionId: "sub-p1-2",
        sequence: 3,
        delta: {
          projects: {
            remove: ["proj-delta"],
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBeNull();
    holdNextOpen!();
    let inflightRemoveRejected = false;
    try {
      await inflightRemoveOpen;
    } catch {
      inflightRemoveRejected = true;
    }
    expect(inflightRemoveRejected).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(closedSessions).toContain("sess-3");
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBeNull();
    await adapter.sideCapabilities?.("proj-delta");
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBeNull();

    // 3. full snapshot replace 恢复为 G3，随后断线必须清空为 null。
    pushFrame({
      version: 1,
      method: "shell.updated",
      params: {
        event: "shell.updated",
        connectionId: "conn-p1-2",
        gatewayGeneration: "gen-p1-2",
        subscriptionId: "sub-p1-2",
        sequence: 4,
        snapshot: {
          projects: [
            {
              projectId: "proj-delta",
              name: "Delta Project",
              workspace: "/tmp/delta",
              serviceGeneration: "G3",
              connected: true,
              summaries: { items: [{ id: "thr-1", name: "T1" }] },
            },
          ],
          navigation: [],
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBe("G3");

    dropSocket();
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.liveServiceGeneration?.("proj-delta")).toBeNull();
  } finally {
    adapter.close();
  }
});

test("Trajectory activates only a stopped project and ignores late activation after navigation", async () => {
  const app = await open("./ModeAR1AppShellProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
  });
  await app.waitFor("Loaded thr-a");
  await app.press("id:probe.run.trajectory");
  const outcome = () => app.texts().find((text) => /^(pass|fail):trajectory:/.test(text));
  await app.waitUntil(() => Boolean(outcome()));
  expect(outcome()).toBe("pass:trajectory:cold-live-stale");
});

test("[R5b-R1 P1-1/P1-3/P1-4/P2-1/P2-2/P2-3] real production AppShell + LocalHostTransport + TerminalPane verifies PTY survival, unified nav epoch races, child_window fallback, focus/appearance sync, and 20-cycle stress with real receipts", async () => {
  const app = await open("./ModeAR1AppShellProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
  });

  await app.waitFor("Loaded thr-a");

  // 1. P1-3: 打开真实 TerminalPane 并启动 Shell，切 Chat -> Tasks -> Bots -> Chat 零 processTerminate 且持续输出；显式关闭后 terminate=1 & cleanup confirmed=1。
  await app.press("id:terminal.toggle");
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:probe.run.p1-3");
  await app.waitUntil(
    () => app.texts().some((t) => t.startsWith("pass:p1-3:") || t.startsWith("fail:p1-3:")),
    { timeout: 6000 },
  );
  const p13Status = app.texts().find((t) => t.startsWith("pass:p1-3:") || t.startsWith("fail:p1-3:"));
  expect(p13Status).toBe("pass:p1-3:starts=1,terms=0,ticks=2");
  expect(app.texts()).toContain("ptyTerms=0");
  await app.press("id:terminal.close");
  await app.waitFor("ptyTerms=1");
  // 重新打开终端面板验证原 requestId 经 processSubmission 确认清理完成并自动重连（且随后关闭终端）。
  await app.press("id:terminal.toggle");
  await app.waitFor("ptyCleaned=1");
  expect(app.count("id:terminal.start")).toBe(0);
  await app.press("id:terminal.close");

  // 2. P1-1 + P1-3: 统一导航纪元（含 delayed revoke / reverse / consecutive / reload / same-thread reopen / same-gen blocked open ok & fail / openThread error / mismatched gen / 异步 newConversation 双向竞态）。
  await app.press("id:probe.run.p1-1");
  await app.waitUntil(
    () => app.texts().some((t) => t.startsWith("pass:p1-1:") || t.startsWith("fail:p1-1:")),
    { timeout: 10_000 },
  );
  expect(app.texts().find((t) => t.startsWith("pass:p1-1:") || t.startsWith("fail:p1-1:"))).toBe(
    "pass:p1-1:all-11-races-verified",
  );

  // 3. P2-2 + P2-3: 跨线程 click-to-Chat 清除旧 slotReturnToken 并在 B 恢复焦点；共存 Settings 显式 light <-> dark 实时同步到活动 Tasks 槽。
  await app.press("id:probe.run.p2-2-3");
  await app.waitUntil(
    () => app.texts().some((t) => t.startsWith("pass:p2-2-p2-3:") || t.startsWith("fail:p2-2-p2-3:")),
    { timeout: 6000 },
  );
  expect(
    app.texts().find((t) => t.startsWith("pass:p2-2-p2-3:") || t.startsWith("fail:p2-2-p2-3:")),
  ).toBe("pass:p2-2-p2-3:focus-B-restored+native-settings");

  // 4. P2-1: 可达 child_window 回退路径支持 inspectorOnly + coreThread、混合角色不误关新主槽，并在缺失隔离存储时 fail-closed。
  await app.press("id:probe.run.p2-1");
  await app.waitUntil(
    () => app.texts().some((t) => t.startsWith("pass:p2-1:") || t.startsWith("fail:p2-1:")),
    { timeout: 6000 },
  );
  expect(app.texts().find((t) => t.startsWith("pass:p2-1:") || t.startsWith("fail:p2-1:"))).toBe(
    "pass:p2-1:child-window+mixed-role-safe+fail-closed",
  );

  // 5. P1-4 + P1-5: 真实生产 AppShell + LocalHostTransport 20 轮交错压测（真实 Set 统计零 WebView 重叠、真实待撤保留与重试次数、在途受理写入关槽/断连单结算、真实 delta serviceGeneration），并在回归 Chat 后验证真实输入框输入可用！
  await app.press("id:probe.run.p1-4");
  await app.waitUntil(
    () =>
      app
        .texts()
        .some((t) => t.startsWith("pass:p1-4-20cycles:") || t.startsWith("fail:p1-4-20cycles:")),
    { timeout: 25_000 },
  );
  expect(
    app
      .texts()
      .find((t) => t.startsWith("pass:p1-4-20cycles:") || t.startsWith("fail:p1-4-20cycles:")),
  ).toBe("pass:p1-4-20cycles:uuids=40,core=2,insp=1,receipts=3");

  // 回归前台 Chat 后验证真实 Composer 输入框：真实 IME 组合中切入管理槽（失焦）-> 回到 Chat 重新激活 -> 继续组合并提交中文与 ASCII，绝无 IME/焦点卡死！
  await app.compose("id:composer.input", "nihao");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(true);
  await app.press("id:probe.open.tasks");
  await app.waitUntil(() => app.texts().includes("owner=bots"), { timeout: 5_000 });
  await app.press("id:probe.close.slot");
  await app.waitUntil(() => app.texts().includes("owner=chat"), { timeout: 5_000 });
  await app.waitFor("id:composer.input");
  await app.compose("id:composer.input", "ni");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(true);
  await app.compose("id:composer.input", "");
  await app.paste("id:composer.input", { text: "你好" });
  await app.type("id:composer.input", "-ok");
  expect(app.value("id:composer.input")).toContain("你好-ok");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(false);
});

function entryResponse(status: number, type = "text/html; charset=utf-8", body = "<html>OK</html>") {
  return new Response(body, { status, headers: { "Content-Type": type } });
}

test("management entry requires exact loopback, no redirects and nonempty HTTP 200 HTML", async () => {
  const original = globalThis.fetch;
  try {
    let calls = 0;
    let redirect: string | undefined;
    globalThis.fetch = async (_url, init) => {
      calls++;
      redirect = init?.redirect;
      return entryResponse(200);
    };
    for (const url of ["https://example.org/settings", ORIGIN + ".invalid/settings",
      "http://user@127.0.0.1:41234/settings", "http://127.0.0.1:41234@outside.invalid/settings"]) {
      expect(await probeManagementEntry(url)).toBe(false);
    }
    expect(calls).toBe(0);
    expect(await probeManagementEntry(ORIGIN + "/settings")).toBe(true);
    expect(redirect).toBe("error");
    for (const response of [entryResponse(302), entryResponse(200, "text/plain"),
      entryResponse(200, "text/html", ""), entryResponse(200, "text/html", "Unavailable")]) {
      globalThis.fetch = async () => response;
      expect(await probeManagementEntry(ORIGIN + "/settings")).toBe(false);
    }
  } finally {
    globalThis.fetch = original;
  }
});

function entryFixture() {
  const bootstrap = makeFakeBootstrap();
  const parent = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
  const closed: ManageTerminateReason[] = [];
  const session = ManageWindowSession.create({
    target: { surface: "settings" },
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    onRefreshHint: () => {},
    registerPolicy: makeFakePolicyRegistry().registerPolicy,
    generateUuid: () => UUID_1,
    onClosed: (reason) => closed.push(reason),
  });
  return { session, bootstrap, closed };
}

test("management entry hides missing UI, recovers on reload and checks each load before minting", async () => {
  const original = globalThis.fetch;
  for (const status of [404, 503]) {
    const { session, bootstrap } = entryFixture();
    try {
      globalThis.fetch = async () => entryResponse(status, "text/html", "");
      const entry = managementEntry(session);
      await entry.initial;
      expect(entry.visible()).toBe(false);
      expect(session.getStatus()).toBe("error");
      globalThis.fetch = async () => entryResponse(200);
      await entry.reload();
      expect(entry.visible()).toBe(true);
      const web = makeFakeWebView();
      web.bind(session);
      session.onLoadStart(session.expectedUrl);
      globalThis.fetch = async () => entryResponse(503);
      await entry.load(session.expectedUrl);
      expect(session.getStatus()).toBe("error");
      expect(bootstrap.mints.length).toBe(0);
      await entry.reload();
      expect(web.reloadCount()).toBe(1);
      session.onLoadStart(session.expectedUrl);
      globalThis.fetch = async () => entryResponse(200);
      await entry.load(session.expectedUrl);
      expect(session.getStatus()).toBe("ready");
      expect(bootstrap.mints.length).toBe(1);
    } finally {
      globalThis.fetch = original;
      await session.terminate("unmount");
    }
  }
});

test("management entry ignores obsolete probes and revokes unexpected navigation before fetch", async () => {
  const original = globalThis.fetch;
  const { session, bootstrap, closed } = entryFixture();
  try {
    globalThis.fetch = async () => entryResponse(200);
    const entry = managementEntry(session);
    await entry.initial;
    makeFakeWebView().bind(session);
    session.onLoadStart(session.expectedUrl);
    let release!: (response: Response) => void;
    globalThis.fetch = () => new Promise<Response>((resolve) => { release = resolve; });
    const previous = entry.load(session.expectedUrl);
    session.onLoadStart(session.expectedUrl);
    release(entryResponse(503));
    await previous;
    expect(session.getStatus()).toBe("loading");
    let calls = 0;
    globalThis.fetch = async () => { calls++; return entryResponse(503); };
    await entry.load(ORIGIN + "/other");
    expect(calls).toBe(0);
    expect(session.isClosed()).toBe(true);
    expect(session.hasActivePolicy()).toBe(false);
    expect(session.hasWebViewRef()).toBe(false);
    expect(closed).toEqual(["unexpected_url"]);
    expect(bootstrap.mints.length).toBe(0);
  } finally {
    globalThis.fetch = original;
    await session.terminate("unmount");
  }
});

test("Mode A verifies the protocol, Host and exact document origin", () => {
  for (const row of surfaceVectors) {
    if (row.stage !== "live" && row.stage !== "bootstrap") continue;
    const value = row.result as SurfaceRedeemResult;
    expect(validRedeemResult(value, row.hostOrigin, 45124, "gen", "host",
      row.name === "v1" ? undefined : row.pageOrigin)).toBe(row.stage === "live");
    expect(validRedeemResult(value, row.hostOrigin, 45124, "gen", "other", row.pageOrigin)).toBe(false);
  }
});

test("v1 Settings keeps the open window after a 503 cancellation and reloads in place", async () => {
  const original = globalThis.fetch;
  const { session, bootstrap, closed } = entryFixture();
  const errors: string[] = [];
  session.subscribeStatus((status, message) => {
    if (status === "error") errors.push(message ?? "");
  });
  try {
    globalThis.fetch = async () => entryResponse(200);
    const entry = managementEntry(session);
    await entry.initial;
    const web = makeFakeWebView();
    web.bind(session);
    session.onLoadStart(session.expectedUrl);
    await entry.load(session.expectedUrl);
    expect(session.getStatus()).toBe("ready");

    await entry.reload();
    session.onLoadStart(session.expectedUrl);
    session.onWebViewError({ code: "ERR_MODE_A_RESPONSE", message: "Management UI HTTP 503" });
    session.onWebViewError({ message: "Frame load interrupted" });
    expect(closed).toEqual([]);
    expect(session.getStatus()).toBe("error");
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("Restart Host");
    expect(session.hasActivePolicy()).toBe(true);
    expect(session.hasWebViewRef()).toBe(true);
    expect(bootstrap.mints.length).toBe(1);

    await entry.reload();
    expect(web.reloadCount()).toBe(2);
    session.onLoadStart(session.expectedUrl);
    await entry.load(session.expectedUrl);
    expect(session.getStatus()).toBe("ready");
    expect(bootstrap.mints.length).toBe(2);
    expect(closed).toEqual([]);
  } finally {
    globalThis.fetch = original;
    await session.terminate("unmount");
  }
});

test("rejected responses do not mask navigation denial or WebContent termination", async () => {
  for (const code of ["ERR_ACCESS_DENIED", "ERR_NSH_WEBVIEW_TERMINATED"]) {
    const { session, closed } = entryFixture();
    try {
      session.onLoadStart(session.expectedUrl);
      session.onWebViewError({ code: "ERR_MODE_A_RESPONSE", message: "HTTP 503" });
      session.onWebViewError({ code, message: "blocked or terminated" });
      expect(closed).toEqual(["webview_error"]);
      expect(session.hasActivePolicy()).toBe(false);
    } finally {
      await session.terminate("unmount");
    }
  }
});

test("guarded non-200 cannot be overwritten by a late load callback", async () => {
  for (const status of [404, 503]) {
    const { session, bootstrap } = entryFixture();
    try {
      makeFakeWebView().bind(session);
      session.onLoadStart(session.expectedUrl);
      session.onWebViewError({ code: "ERR_MODE_A_RESPONSE", message: `HTTP ${status}` });
      expect(await session.onLoadCommit(session.expectedUrl)).toBe(false);
      expect(session.getStatus()).toBe("error");
      expect(bootstrap.mints.length).toBe(0);
    } finally {
      await session.terminate("unmount");
    }
  }
});

function v2Fixture() {
  const parent = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
  const assetOrigin = "http://127.0.0.1:45123";
  const leases = new Map<string, ModeAPolicy>();
  let blocked = false;
  class NativeWindow {
    static assetPort() { return 45123; }
    private policy!: ModeAPolicy;
    register(raw: string) {
      this.policy = JSON.parse(raw);
      return this.policy.windowInstanceId + ".mode-a.invalid";
    }
    arm(connection: string, host: string, generation: string, origin: string) {
      expect([connection, host, generation, origin]).toEqual(["conn-1", "host-1", "gen-1", ORIGIN]);
      expect(this.policy.boundPort).toBe(45123);
      leases.set(this.policy.windowInstanceId, this.policy);
      return true;
    }
    revoke() { leases.delete(this.policy.windowInstanceId); }
  }
  const bootstrap = makeFakeBootstrap({
    async onMint(params) {
      if (blocked) throw Object.assign(Error("Unavailable"), { code: "FORBIDDEN" });
      return { bootstrapGrant: "grant-" + params.committedDocumentGeneration, expiresAt: Date.now() + 15000 };
    },
    async onRedeem() {
      return { ...makeRedeemResult(), surfaceProtocol: "surface-v2", pageOrigin: assetOrigin };
    },
  });
  const create = (surface: "settings" | "bots") => ManageWindowSession.create({
    surfaceV2: true,
    hostId: "host-1",
    target: surface === "settings" ? { surface: "settings" } : { surface: "bots" },
    windowRole: surface === "settings" ? "child_window" : "main_slot",
    routeEpoch: 1,
    origin: ORIGIN,
    parentConnectionId: parent.connectionId,
    parentGeneration: parent.generation,
    getParentState: () => parent,
    bootstrap: bootstrap.client,
    redeemViaHttp: async () => { throw Error("Unexpected HTTP redemption"); },
    onRefreshHint: () => {},
    generateUuid: () => surface === "settings" ? UUID_1 : UUID_2,
    readyTimeoutMs: 50,
  }, NativeWindow);
  return { create, leases, bootstrap, assetOrigin, tripBreaker: () => { blocked = true; } };
}

test("surface-v2 creates independent Settings and Bots leases before WebView attachment", async () => {
  const { create, leases, assetOrigin } = v2Fixture();
  const settings = create("settings");
  const bots = create("bots");
  expect(settings.expectedUrl).toBe(assetOrigin + "/settings");
  expect(bots.expectedUrl).toBe(assetOrigin + "/bots");
  expect(bots.hostOrigin).toBe(ORIGIN);
  expect(Array.from(leases.values()).map(p => [p.surface, p.windowRole])).toEqual([
    ["settings", "child_window"], ["bots", "main_slot"],
  ]);
  const closing = settings.terminate("unmount");
  expect(Array.from(leases.keys())).toEqual([UUID_2]);
  const leaving = bots.terminate("unmount");
  expect(leases.size).toBe(0);
  await Promise.all([closing, leaving]);
});

test("surface-v2 reconnect needs a fresh connected event and remains reloadable on timeout or breaker", async () => {
  const { create, bootstrap, assetOrigin, tripBreaker } = v2Fixture();
  const session = create("bots");
  let reloads = 0;
  let stale = "";
  let confirm = true;
  session.attachWebView({
    reload() { reloads++; },
    injectJavaScript(script) {
      if (script.includes("hint:ready")) session.handleMessage("hint:ready");
      const nonce = /ack:([0-9a-f-]+):/.exec(script)?.[1];
      if (!nonce) return;
      expect(script.includes('postMessage("connected:' + nonce + '")')).toBe(true);
      expect(session.getStatus()).toBe("authenticating");
      session.handleMessage("ack:" + nonce + ":true");
      if (confirm) stale = "connected:" + nonce;
      session.handleMessage(stale);
    },
  });
  expect(await session.onLoadCommit(session.expectedUrl)).toBe(true);
  expect(await session.requestReconnect()).toBe(true);
  expect(session.getStatus()).toBe("ready");
  confirm = false;
  expect(await session.requestReconnect()).toBe(false);
  expect(session.getStatus()).toBe("error");
  expect(bootstrap.mints.map(m => m.params.pageOrigin)).toEqual([assetOrigin, assetOrigin, assetOrigin]);
  expect(bootstrap.redeems.length).toBe(3);
  expect(bootstrap.revokes[0].params.committedDocumentGeneration).toBe(3);
  expect(session.isClosed()).toBe(false);
  session.reload();
  expect(reloads).toBe(1);
  session.onLoadStart(session.expectedUrl);
  confirm = true;
  expect(await session.onLoadCommit(session.expectedUrl)).toBe(true);
  tripBreaker();
  expect(await session.requestReconnect()).toBe(false);
  expect(session.getStatus()).toBe("error");
  expect(session.isClosed()).toBe(false);
  await session.terminate("unmount");
});

test("surface-v2 denies an unconfirmed native parent before publishing authority", async () => {
  let wake: ((reply: string | null) => void) | undefined;
  let closed = false;
  let published = false;
  const adapter = createOrdinaryHostWsAdapter(
    () => ({
      origin: ORIGIN, websocketUrl: `ws://127.0.0.1:${PORT}/host/socket`,
      hostId: "host-1", generation: "gen-1", ticket: "c".repeat(64),
      principal: "local-desktop", nativeParent: "no-such-control-handle",
    }),
    async () => ({
      async read() {
        return new Promise<string | null>(resolve => { wake = resolve; });
      },
      async write(raw) {
        const msg = JSON.parse(String(raw));
        const identity = { connectionId: "conn-1", gatewayGeneration: "gen-1" };
        const result = msg.method === "hello" ? {
          ...identity, version: 1, transport: "loopback", scopes: ["observe", "manage"],
          hostId: "host-1", generation: "gen-1",
          methods: ["session.open", "shell.subscribe", "web.mintSurfaceBootstrap",
            "web.redeemSurfaceBootstrap", "web.revokeSurfaceBootstrap"],
          negotiatedCapabilities: ["gui-read-v1", "gui-write-v1", "sessionOpenAutoV1",
            "conversationTextAppendV1", "surfaceV2"],
        } : { ...identity, subscriptionId: "sub-1", sequence: 0, snapshot: { projects: [] } };
        wake!(JSON.stringify({ version: 1, id: msg.id, result }));
      },
      async close() { closed = true; wake?.(null); },
    }),
  );
  const failure = await adapter.subscribeShell(() => { published = true; }).then(
    () => "", error => String(error),
  );
  expect(failure.includes("Native surface parent unavailable")).toBe(true);
  expect(closed).toBe(true);
  expect(published).toBe(false);
  expect(adapter.authority?.()).toBe(undefined);
  adapter.close();
});

test("restart diagnostics keep blocker identity and offer category-specific guidance", () => {
  for (const [category, cue] of [
    ["activeWork", "Work is active"], ["unresolvedStartup", "Earlier project startup"],
    ["missingCleanupProof", "Cleanup unconfirmed"], ["globalStopPending", "Host stop unresolved"],
    ["legacyUnknown", "Restart declined"],
  ]) {
    const detail = restartDiagnostic(JSON.stringify({ category, blockerRequestId: "prior", stopId: "stop", message: "secret" }));
    expect(detail.category).toBe(category);
    expect(detail.blockerRequestId).toBe("prior");
    expect(detail.stopId).toBe("stop");
    expect(JSON.stringify(detail).includes("secret")).toBe(false);
    expect(restartMessage(detail).includes(cue)).toBe(true);
    expect(restartMessage(detail).length <= 56).toBe(true);
  }
  expect(restartDiagnostic("blocked").category).toBe("legacyUnknown");
});

test("all restart notices fit the 260 pt sidebar without clipping the action", async () => {
  const app = await open("./RestartNoticeProbe.tsx", { platform: "macos", width: 500, height: 300 });
  await app.waitFor("id:host.upgrade.message");
  for (const category of ["activeWork", "unresolvedStartup", "missingCleanupProof", "globalStopPending", "legacyUnknown"]) {
    await app.waitUntil(() => app.texts().some((text) => text.includes(restartMessage(restartDiagnostic(JSON.stringify({ category }))))));
    const sidebar = app.layout("id:notice.sidebar")!;
    const message = app.layout("id:host.upgrade.message")!;
    const action = app.layout("id:host.upgrade.restart-when-idle")!;
    expect(sidebar.width).toBe(260);
    if (category === "activeWork") expect(app.texts().some(t => t.includes("WWWWWWWWWWWW"))).toBe(true);
    expect(app.texts().some(t => /[a-f0-9]{8}/i.test(t))).toBe(false);
    expect(app.texts().includes(category === "globalStopPending" ? "Check stop status" : "Retry if idle")).toBe(true);
    for (const frame of [message, action]) {
      expect(!frame.clipped && !frame.hidden && frame.width >= 230 && frame.height > 0).toBe(true);
      expect(frame.x >= sidebar.x && frame.x + frame.width <= sidebar.x + 260).toBe(true);
    }
    expect(message.height <= 60 && action.y >= message.y + message.height + 4).toBe(true);
    await app.press("id:host.upgrade.restart-when-idle");
  }
});

test("Bots receives the current locale on commit and updates only its owned document", async () => {
  const session = v2Fixture().create("bots");
  const scripts: string[] = [];
  session.attachWebView({
    reload() {},
    injectJavaScript(script) {
      if (script.includes("areal-gui:application-preferences")) scripts.push(script);
      if (script.includes("hint:ready")) session.handleMessage("hint:ready");
      const nonce = /ack:([0-9a-f-]+):/.exec(script)?.[1];
      if (!nonce) return;
      session.handleMessage("ack:" + nonce + ":true");
      session.handleMessage("connected:" + nonce);
    },
  });
  try {
    uiLocale.set("en");
    expect(await session.onLoadCommit(session.expectedUrl)).toBe(true);
    expect(scripts.length).toBe(1);
    expect(scripts[0].includes('"en"')).toBe(true);
    expect(scripts[0].includes(session.expectedUrl)).toBe(true);
    uiLocale.set("zh-CN");
    session.deliverLocale();
    expect(scripts[1].includes('"zh-CN"')).toBe(true);
    expect(scripts[1].includes("StorageEvent")).toBe(true);
    session.onLoadStart(session.expectedUrl);
    session.deliverLocale();
    expect(scripts.length).toBe(2);
  } finally {
    await session.terminate("unmount");
    uiLocale.set("en");
  }
});

test("ManageWindowSession.create releases idle asset listener when register or arm fails before lease", () => {
  const parent: ParentConnectionState = { connectionId: "conn-1", generation: "gen-1", origin: ORIGIN };
  for (const mode of ["register-fail", "arm-fail", "arm-false"] as const) {
    let released = 0;
    let revoked = 0;
    class FailingModeAWindow {
      static assetPort() {
        return 49123;
      }
      static releaseIdleAssets() {
        released += 1;
      }
      register() {
        if (mode === "register-fail") throw new Error("register boom");
        return "w1.mode-a.invalid";
      }
      arm() {
        if (mode === "arm-fail") throw new Error("arm boom");
        return false;
      }
      revoke() {
        revoked += 1;
      }
    }
    let threw = false;
    try {
      ManageWindowSession.create(
        {
          target: { surface: "bots" },
          origin: ORIGIN,
          hostId: "host-1",
          surfaceV2: true,
          parentConnectionId: parent.connectionId,
          parentGeneration: parent.generation,
          getParentState: () => parent,
          bootstrap: makeFakeBootstrap().client,
          onRefreshHint: () => {},
          generateUuid: () => UUID_1,
        },
        FailingModeAWindow,
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(released > 0).toBe(true);
    if (mode !== "register-fail") {
      expect(revoked).toBe(1);
    }
  }
});
