import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BotEventNotification, BotServices, GatewayApiResult } from "../host-bots.js";
import type { BotAsyncWatch, BotItem, OAuthCLIConnectorState } from "./botTypes.js";

function okRes<T>(data: T): GatewayApiResult<T> {
  return { ok: true, status: 200, data, error: "" };
}

function errRes<T>(status: number, error: string, submissionUnknown?: true): GatewayApiResult<T> {
  return submissionUnknown
    ? { ok: false, status, data: null, error, submissionUnknown: true }
    : { ok: false, status, data: null, error };
}

/**
 * 纯 Node 环境下的轻量 React Hook 状态驱动器：
 * 通过受控的异步 Promise 与 WS 事件顺序，直接验证 `useBotsWorkspace` 的并发竞态与状态收敛语义。
 */
const hookRuntime = vi.hoisted(() => {
  type Cleanup = () => void;
  type EffectSlot = { deps?: readonly unknown[]; fn: () => void | Cleanup; cleanup?: Cleanup };
  return {
    slots: [] as unknown[],
    effects: new Map<number, EffectSlot>(),
    pendingEffects: [] as number[],
    index: 0,
    rerender: null as (() => void) | null,
    reset() {
      for (const eff of this.effects.values()) eff.cleanup?.();
      this.slots = [];
      this.effects.clear();
      this.pendingEffects = [];
      this.index = 0;
      this.rerender = null;
    },
    depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    },
    flushEffects() {
      const queue = this.pendingEffects.splice(0, this.pendingEffects.length);
      for (const idx of queue) {
        const eff = this.effects.get(idx);
        if (!eff) continue;
        eff.cleanup?.();
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const i = hookRuntime.index++;
      if (!(i in hookRuntime.slots)) {
        hookRuntime.slots[i] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookRuntime.slots[i] as T;
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          hookRuntime.slots[i] = resolved;
          hookRuntime.rerender?.();
        }
      };
      return [hookRuntime.slots[i] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const i = hookRuntime.index++;
      if (!(i in hookRuntime.slots)) {
        hookRuntime.slots[i] = { current: initial };
      }
      return hookRuntime.slots[i] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const i = hookRuntime.index++;
      const prev = hookRuntime.slots[i] as { value: T; deps?: readonly unknown[] } | undefined;
      if (!prev || hookRuntime.depsChanged(prev.deps, deps)) {
        const value = factory();
        hookRuntime.slots[i] = { value, deps };
        return value;
      }
      return prev.value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const i = hookRuntime.index++;
      const prev = hookRuntime.slots[i] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || hookRuntime.depsChanged(prev.deps, deps)) {
        hookRuntime.slots[i] = { fn, deps };
        return fn;
      }
      return prev.fn;
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = hookRuntime.index++;
      const prev = hookRuntime.effects.get(i);
      if (!prev || hookRuntime.depsChanged(prev.deps, deps)) {
        hookRuntime.effects.set(i, { deps, fn, cleanup: prev?.cleanup });
        if (!hookRuntime.pendingEffects.includes(i)) {
          hookRuntime.pendingEffects.push(i);
        }
      }
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = hookRuntime.index++;
      const prev = hookRuntime.effects.get(i);
      if (!prev || hookRuntime.depsChanged(prev.deps, deps)) {
        hookRuntime.effects.set(i, { deps, fn, cleanup: prev?.cleanup });
        if (!hookRuntime.pendingEffects.includes(i)) {
          hookRuntime.pendingEffects.push(i);
        }
      }
    },
  };
});

import { useBotsWorkspace, type BotsWorkspaceModel } from "./useBotsWorkspace.js";
import { BotMessages } from "./BotMessages.js";
import { catalogs } from "../i18n/messages.js";
import { createIntl, createIntlCache, IntlProvider } from "react-intl";

const testIntl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] }, createIntlCache());
vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({
    intl: testIntl,
    locale: "zh-CN",
    t: (id: string, values?: Record<string, string | number>) =>
      testIntl.formatMessage({ id }, values),
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function makeWatch(overrides: Partial<BotAsyncWatch> & { id: string }): BotAsyncWatch {
  return {
    botId: "bot_1",
    ownerUserId: "u_1",
    provider: "chat-hub",
    watchKind: "dm_reply",
    externalRefId: overrides.id,
    targetSummary: `目标 ${overrides.id}`,
    lastStatus: "awaiting_reply",
    active: true,
    revision: 1,
    startedAt: 1000,
    updatedAt: 1000,
    expiresAt: 9999999999999,
    ...overrides,
  };
}

function makeMockService() {
  const listeners = new Set<(ev: BotEventNotification) => void>();
  const bot: BotItem = {
    id: "bot_1",
    name: "调研助手",
    avatarShape: "cloud",
    avatarColor: "#FF6B1A",
    tagline: "",
    workspace: "bot-1",
    computerState: "ready",
    computerStage: "",
    computerDetail: "",
    arenaProviderState: "ready",
    notificationsEnabled: true,
    keepAlive: true,
    lastPreview: "",
    unreadCount: 0,
    activeRoutineCount: 0,
    pendingApprovalCount: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const mocks = {
    available: vi.fn(() => true),
    status: vi.fn(async () => ({
      gatewayUrl: "https://pa.example.com",
      gatewayUrlSource: "saved" as const,
      hasApiToken: false,
      signedIn: true,
      user: {
        id: "u_1",
        username: "alice",
        displayName: "Alice",
        avatarColor: "#FF6B1A",
        status: "active",
      },
      authEpoch: 7,
      streamState: { phase: "connected" as const, error: "" },
    })),
    getMe: vi.fn(async () => ({
      ok: true,
      status: 200,
      data: {
        user: {
          id: "u_1",
          username: "alice",
          displayName: "Alice",
          avatarColor: "#FF6B1A",
          status: "active",
          timezone: "Asia/Shanghai",
        },
        identities: [],
        activeSessions: 1,
      },
    })),
    listBots: vi.fn(async () => ({ ok: true, status: 200, data: { bots: [bot] } })),
    prewarmBot: vi.fn(async () => okRes({ ok: true })),
    listMessages: vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { messages: [], botSeq: 1 },
    })),
    listRoutines: vi.fn(async () => ({ ok: true, status: 200, data: { routines: [] } })),
    listUserApprovals: vi.fn(async () => ({ ok: true, status: 200, data: { approvals: [] } })),
    markRead: vi.fn(async () => ({ ok: true, status: 200, data: { ok: true } })),
    listOAuthConnectors: vi.fn<BotServices["listOAuthConnectors"]>(async () =>
      okRes({
        connectors: [
          {
            provider: "chat-hub",
            authMode: "oauth_device" as const,
            title: "团队消息",
            icon: "chat" as const,
            supportsExternalThreads: true,
            state: {
              provider: "chat-hub",
              authMode: "oauth_device",
              available: true,
              status: "disconnected",
            },
          },
          {
            provider: "deploy-hub",
            authMode: "oauth_browser" as const,
            title: "发布平台",
            icon: "deploy" as const,
            state: {
              provider: "deploy-hub",
              authMode: "oauth_browser",
              available: true,
              status: "disconnected",
            },
          },
          {
            provider: "git-host",
            authMode: "pat" as const,
            title: "代码托管",
            icon: "code" as const,
            state: {
              provider: "git-host",
              authMode: "pat",
              available: true,
              status: "disconnected",
            },
          },
        ],
      }),
    ),
    getOAuthConnector: vi.fn<BotServices["getOAuthConnector"]>(async (provider: string) =>
      okRes({
        provider,
        available: true,
        status: "disconnected",
      }),
    ),
    startOAuthConnector: vi.fn<BotServices["startOAuthConnector"]>(),
    connectOAuthConnectorWithToken: vi.fn<BotServices["connectOAuthConnectorWithToken"]>(),
    updateOAuthConnectorScopes: vi.fn<BotServices["updateOAuthConnectorScopes"]>(),
    disconnectOAuthConnector: vi.fn<BotServices["disconnectOAuthConnector"]>(),
    getBotToolOps: vi.fn<BotServices["getBotToolOps"]>(async () => okRes({ watches: [], ops: [] })),
    checkBotAsyncWatchNow: vi.fn<BotServices["checkBotAsyncWatchNow"]>(),
    stopBotAsyncWatch: vi.fn<BotServices["stopBotAsyncWatch"]>(),
    sendMessage: vi.fn<BotServices["sendMessage"]>(async () => okRes({})),
    listUserDevices: vi.fn<BotServices["listUserDevices"]>(async () => okRes({ devices: [] })),
    listBotDevices: vi.fn<BotServices["listBotDevices"]>(async () => okRes({ devices: [] })),
    grantBotDevice: vi.fn<BotServices["grantBotDevice"]>(async () => okRes({ ok: true })),
    listBotDeviceJobs: vi.fn(async () => ({ ok: true, status: 200, data: { jobs: [] } })),
    onEvent: vi.fn((listener: (ev: BotEventNotification) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };

  const emit = (ev: BotEventNotification) => {
    for (const listener of listeners) listener(ev);
  };
  return { service: mocks as unknown as BotServices, mocks, emit };
}

function mountWorkspace(service: BotServices) {
  let latest!: BotsWorkspaceModel;
  const RenderWorkspace = () => {
    hookRuntime.index = 0;
    latest = useBotsWorkspace(service, true);
    hookRuntime.flushEffects();
  };
  hookRuntime.rerender = RenderWorkspace;
  RenderWorkspace();
  return {
    get current() {
      return latest;
    },
    render: RenderWorkspace,
  };
}

beforeEach(() => {
  vi.stubGlobal("window", {
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
});

afterEach(() => {
  hookRuntime.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useBotsWorkspace concurrency, ordering, and safety invariants", () => {
  it("drops stale connector GET responses that started before disconnect or WS connector.updated", async () => {
    const { service, mocks, emit } = makeMockService();
    const mounted = mountWorkspace(service);
    await flushMicrotasks();

    // 1. 发起较慢的 GET（稍后将返回旧的 connected 状态）
    const slowGet = deferred<GatewayApiResult<OAuthCLIConnectorState>>();
    mocks.getOAuthConnector.mockImplementationOnce(() => slowGet.promise);
    const getPromise = mounted.current.loadConnector("chat-hub", true);

    // 2. 在 GET 尚未返回前执行断开连接
    mocks.disconnectOAuthConnector.mockResolvedValueOnce(
      okRes({ provider: "chat-hub", available: true, status: "disconnected" }),
    );
    const disc = await mounted.current.disconnectConnector("chat-hub");
    expect(disc.ok).toBe(true);
    expect(mocks.disconnectOAuthConnector).toHaveBeenCalledWith("chat-hub", 7);
    expect(mounted.current.connectors["chat-hub"]?.status).toBe("disconnected");

    // 3. 迟到的 GET 带着旧的 connected 返回，不得把界面还原为已连接
    slowGet.resolve(
      okRes({ provider: "chat-hub", available: true, status: "connected", accountName: "旧态" }),
    );
    await getPromise;
    expect(mounted.current.connectors["chat-hub"]?.status).toBe("disconnected");

    // 4. 同理：WS connector.updated 晚于 GET 发起但在 GET 返回前抵达，迟到 GET 不得把 connected 回退为 pending_auth
    const stalePendingGet = deferred<GatewayApiResult<OAuthCLIConnectorState>>();
    mocks.getOAuthConnector.mockImplementationOnce(() => stalePendingGet.promise);
    const pendingGetPromise = mounted.current.loadConnector("deploy-hub", false);
    emit({
      kind: "gatewayEvent",
      event: {
        type: "connector.updated",
        payload: {
          provider: "deploy-hub",
          available: true,
          status: "connected",
          accountName: "Alice",
        },
      },
    });
    expect(mounted.current.connectors["deploy-hub"]?.status).toBe("connected");
    stalePendingGet.resolve(
      okRes({
        provider: "deploy-hub",
        available: true,
        status: "pending_auth",
        pendingAuth: {
          verificationUrl: "https://deploy.example.com/old",
          startedAt: 1,
          expiresAt: 2,
        },
      }),
    );
    await pendingGetPromise;
    expect(mounted.current.connectors["deploy-hub"]?.status).toBe("connected");
  });

  it("forwards expectedAuthEpoch and redacts reflected PAT from error state", async () => {
    const { service, mocks } = makeMockService();
    const mounted = mountWorkspace(service);
    await flushMicrotasks();

    const sentinel = "pat-secret-echo-778899";
    mocks.connectOAuthConnectorWithToken.mockResolvedValueOnce(
      errRes(400, `upstream rejected PRIVATE-TOKEN=${sentinel}`),
    );
    const res = await mounted.current.connectConnectorWithToken("git-host", sentinel);
    expect(mocks.connectOAuthConnectorWithToken).toHaveBeenCalledWith("git-host", sentinel, 7);
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain(sentinel);
    expect(mounted.current.connectors["git-host"]?.lastError ?? "").not.toContain(sentinel);
  });

  it("prevents stale checkWatchNow response from resurrecting a stopped watch and surfaces unknown stop outcomes", async () => {
    const { service, mocks } = makeMockService();
    const initialWatch = makeWatch({
      id: "w_1",
      provider: "deploy-hub",
      watchKind: "deploy_release",
      lastStatus: "RUNNING",
      active: true,
      revision: 1,
      updatedAt: 1000,
    });
    const mounted = mountWorkspace(service);
    await flushMicrotasks();
    mocks.getBotToolOps.mockResolvedValueOnce(okRes({ watches: [initialWatch], ops: [] }));
    await mounted.current.loadBotToolOps("bot_1");
    expect(mounted.current.activeWatchesByBot.bot_1?.map((w) => w.id)).toEqual(["w_1"]);

    // 1. 先点立即检查（延迟返回旧的 active=true, revision=1），随后立刻点停止监听（先返回 active=false, revision=2）
    const slowCheck =
      deferred<
        GatewayApiResult<{ foundActivity: boolean; message: string; watch?: BotAsyncWatch }>
      >();
    mocks.checkBotAsyncWatchNow.mockImplementationOnce(() => slowCheck.promise);
    const checkPromise = mounted.current.checkWatchNow("bot_1", "w_1");

    const stoppedWatch: BotAsyncWatch = {
      ...initialWatch,
      active: false,
      lastStatus: "closed",
      revision: 2,
      updatedAt: 2000,
    };
    mocks.stopBotAsyncWatch.mockResolvedValueOnce(okRes({ ok: true, watch: stoppedWatch }));
    const stopRes = await mounted.current.stopWatch("bot_1", "w_1");
    expect(stopRes.ok).toBe(true);
    expect(mounted.current.activeWatchesByBot.bot_1 ?? []).toHaveLength(0);

    // 2. 迟到的 check 响应携带 pre-stop watch 返回，不得复活 w_1
    mocks.getBotToolOps.mockResolvedValueOnce(okRes({ watches: [stoppedWatch], ops: [] }));
    slowCheck.resolve(okRes({ foundActivity: false, message: "暂无变化", watch: initialWatch }));
    await checkPromise;
    await flushMicrotasks();
    expect(mounted.current.activeWatchesByBot.bot_1 ?? []).toHaveLength(0);

    // 3. stopWatch 遇到未知结果时返回 submissionUnknown 并触发刷新核对
    const beforeCalls = mocks.getBotToolOps.mock.calls.length;
    mocks.stopBotAsyncWatch.mockResolvedValueOnce(errRes(0, "network dropped", true));
    const unknownRes = await mounted.current.stopWatch("bot_1", "w_1");
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.submissionUnknown).toBe(true);
    expect(unknownRes.error).toContain("尚不确定");
    expect(mocks.getBotToolOps.mock.calls.length).toBeGreaterThan(beforeCalls);
  });

  it("fans out per-provider watches past the shared 20 limit and retains replied/escalated external DMs in threadsByBot", async () => {
    const { service, mocks } = makeMockService();
    const twentyChat = Array.from({ length: 20 }, (_, i) =>
      makeWatch({
        id: `ch_${i}`,
        provider: "chat-hub",
        watchKind: "dm_reply",
        active: i < 18,
        lastStatus: i === 18 ? "replied" : i === 19 ? "escalated" : "awaiting_reply",
        metaJson: JSON.stringify({ peerName: `同事${i}` }),
      }),
    );
    const extraDeploy = makeWatch({
      id: "dp_21",
      provider: "deploy-hub",
      watchKind: "deploy_release",
      lastStatus: "RUNNING",
      active: true,
    });

    mocks.getBotToolOps.mockImplementation(async (_botId: string, provider?: string) => {
      if (!provider) {
        return okRes({ watches: twentyChat, ops: [] });
      }
      if (provider === "deploy-hub") {
        return okRes({ provider: "deploy-hub", watches: [extraDeploy], ops: [] });
      }
      return okRes({ provider, watches: [], ops: [] });
    });

    const mounted = mountWorkspace(service);
    await flushMicrotasks();
    await mounted.current.loadBotToolOps("bot_1");

    // 超过共享 20 条上限后，第 21 条发布平台活跃监听仍被补齐可见
    const activeIds = (mounted.current.activeWatchesByBot.bot_1 ?? []).map((w) => w.id);
    expect(activeIds).toContain("dp_21");
    expect(activeIds).not.toContain("ch_18");
    expect(activeIds).not.toContain("ch_19");

    // threadsByBot 从完整快照派生，保留非活跃但需处理的 replied 与 escalated 外部单聊
    const threads = mounted.current.threadsByBot.bot_1 ?? [];
    expect(threads.find((t) => t.id === "ch_18")?.status).toBe("replied");
    expect(threads.find((t) => t.id === "ch_19")?.status).toBe("escalated");
  });

  it("anchors BotMessages wait timer to active transition so phase updates never reset elapsed time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T10:00:00.000Z"));
    vi.stubGlobal("window", {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    const bot: BotItem = {
      id: "bot_timer",
      name: "计时助手",
      avatarShape: "cloud",
      avatarColor: "#FF6B1A",
      tagline: "",
      workspace: "bot-timer",
      computerState: "ready",
      computerStage: "",
      computerDetail: "",
      arenaProviderState: "ready",
      notificationsEnabled: true,
      keepAlive: true,
      lastPreview: "",
      unreadCount: 0,
      activeRoutineCount: 0,
      pendingApprovalCount: 0,
      createdAt: 1,
      updatedAt: 1,
    };

    let currentActivity = { active: true, phase: "thinking", label: "阶段一", at: Date.now() };
    let lastHtml = "";
    const renderMsgs = () => {
      hookRuntime.index = 0;
      const el: ReactNode = createElement(
        IntlProvider,
        { locale: "zh-CN", messages: catalogs["zh-CN"] },
        createElement(BotMessages, {
          bot,
          messages: [],
          activity: currentActivity,
          unknownSubmission: null,
          reconciling: false,
          resolvingApproval: {},
          answeringPrompt: {},
          onStarterPrompt: vi.fn(),
          onRefreshMessages: vi.fn(),
          onRecoverUnknown: vi.fn(),
          onDismissUnknown: vi.fn(),
          onQuote: vi.fn(),
          onSendReply: vi.fn(async () => "sent" as const),
          onResolveApproval: vi.fn(),
          onAnswerPrompt: vi.fn(),
          onOpenInspectorTab: vi.fn(),
        }),
      );
      lastHtml = renderToStaticMarkup(el);
      hookRuntime.flushEffects();
    };
    hookRuntime.rerender = renderMsgs;
    renderMsgs();
    expect(lastHtml).not.toContain("已进行");

    // 8 秒后后端刷新了阶段与 activity.at，等待计时不应重置
    vi.advanceTimersByTime(8000);
    currentActivity = { active: true, phase: "working", label: "阶段二", at: Date.now() };
    renderMsgs();
    expect(lastHtml).not.toContain("已进行");

    // 再过 5 秒（累计 13 秒 >= 12 秒），应展示安抚提示，且不会因 8 秒时的 phase 更新而被重置
    vi.advanceTimersByTime(5000);
    expect(lastHtml).toContain("已进行 13 秒");
  });

  it("tags live steer messages by clientMsgId while busy and removes tag on failure", async () => {
    const { service, mocks, emit } = makeMockService();
    const firstSend = deferred<Awaited<ReturnType<BotServices["sendMessage"]>>>();
    const steerSend = deferred<Awaited<ReturnType<BotServices["sendMessage"]>>>();
    const failedSteer = deferred<Awaited<ReturnType<BotServices["sendMessage"]>>>();
    mocks.sendMessage
      .mockImplementationOnce(() => firstSend.promise)
      .mockImplementationOnce(() => steerSend.promise)
      .mockImplementationOnce(() => failedSteer.promise);

    const mount = mountWorkspace(service);
    await flushMicrotasks();

    // 1. 空闲时发送首条消息：不应标为实时插话
    const p1 = mount.current.sendMessage("bot_1", "先帮我查一下发布单");
    await flushMicrotasks();
    const firstClientId = mocks.sendMessage.mock.calls[0]?.[2] as string;
    expect(mount.current.steeredClientMsgIds.has(firstClientId)).toBe(false);

    // 2. 在首条仍在发送/忙碌中插话：应按 clientMsgId 持久标为实时插话，并在权威消息替换后保持命中
    const p2 = mount.current.sendMessage("bot_1", "顺便加上超时统计");
    await flushMicrotasks();
    const steerClientId = mocks.sendMessage.mock.calls[1]?.[2] as string;
    expect(mount.current.steeredClientMsgIds.has(steerClientId)).toBe(true);

    steerSend.resolve(
      okRes({
        message: {
          id: "srv_steer_1",
          botId: "bot_1",
          role: "user",
          kind: "chat",
          content: "顺便加上超时统计",
          clientMsgId: steerClientId,
          createdAt: Date.now(),
        },
      }),
    );
    await p2;
    await flushMicrotasks();
    expect(mount.current.steeredClientMsgIds.has(steerClientId)).toBe(true);
    const syncedMsg = (mount.current.messagesByBot.bot_1 ?? []).find((m) => m.id === "srv_steer_1");
    expect(syncedMsg?.clientMsgId).toBe(steerClientId);

    // 3. 插话请求明确失败时，应撤销插话标记
    const p3 = mount.current.sendMessage("bot_1", "这条会失败");
    await flushMicrotasks();
    const failClientId = mocks.sendMessage.mock.calls[2]?.[2] as string;
    expect(mount.current.steeredClientMsgIds.has(failClientId)).toBe(true);
    failedSteer.resolve(errRes(500, "发送失败"));
    await p3;
    await flushMicrotasks();
    expect(mount.current.steeredClientMsgIds.has(failClientId)).toBe(false);

    // 4. 实时流重连时自动刷新连接器清单与状态（清除另一端已完成重连的过期状态）
    mocks.listOAuthConnectors.mockClear();
    emit({ kind: "streamStateChanged", state: { phase: "connected", error: "" } });
    await flushMicrotasks();
    expect(mocks.listOAuthConnectors).toHaveBeenCalled();

    firstSend.resolve(okRes({}));
    await p1;
  });

  it("tracks userDevicesLoadState and returns detailed device grant outcomes", async () => {
    const { service, mocks } = makeMockService();
    const mount = mountWorkspace(service);
    await flushMicrotasks();

    mocks.listUserDevices.mockResolvedValueOnce(errRes(500, "设备列表暂时不可用"));
    const failLoad = await mount.current.loadUserDevices();
    await flushMicrotasks();
    expect(failLoad).toBe(false);
    expect(mount.current.userDevicesLoadState).toBe("error");

    mocks.listUserDevices.mockResolvedValueOnce(okRes({ devices: [] }));
    const okLoad = await mount.current.loadUserDevices();
    await flushMicrotasks();
    expect(okLoad).toBe(true);
    expect(mount.current.userDevicesLoadState).toBe("ready");

    mocks.grantBotDevice.mockResolvedValueOnce(errRes(0, "连接中断", true));
    const unknownRes = await mount.current.grantBotDeviceDetailed("bot_1", "dev_1");
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.unknown).toBe(true);

    mocks.grantBotDevice.mockResolvedValueOnce(errRes(403, "设备已离线"));
    const failRes = await mount.current.grantBotDeviceDetailed("bot_1", "dev_1");
    expect(failRes.ok).toBe(false);
    expect(failRes.unknown).toBe(false);
    expect(failRes.error).toBe("设备已离线");
  });
});
