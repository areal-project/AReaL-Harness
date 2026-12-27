import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ContextUsageResponse } from "../../packages/runtime-client/core.js";
import type { Action, Data } from "./services.js";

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
      while (this.pendingEffects.length > 0) {
        const queue = this.pendingEffects.splice(0, this.pendingEffects.length);
        for (const idx of queue) {
          const eff = this.effects.get(idx);
          if (!eff) continue;
          eff.cleanup?.();
          const cleanup = eff.fn();
          eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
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
  };
});

import { resetContextUsageCache, useContextUsage } from "./contextUsage.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeReadyResponse(
  tokens: number,
  options: {
    threadId?: string;
    windowTokens?: number;
    revision?: number;
    model?: string;
    knownTurns?: number;
  } = {},
): ContextUsageResponse {
  const windowTokens = options.windowTokens ?? 131_100;
  return {
    threadId: options.threadId ?? "t1",
    contextUsage: {
      kind: "ready",
      basis: {
        provider: "p",
        model: options.model ?? "qwen38",
        configurationRevision: options.revision ?? 1,
        defaultModelRevision: null,
        turnId: "turn-1",
      },
      budget: {
        windowTokens,
        outputReserveTokens: 4096,
        inputLimitTokens: windowTokens - 4096,
        windowSource: "model",
      },
      scope: { kind: "assembledRequest", sequence: 1 },
      estimate: {
        tokens,
        parts: [{ kind: "conversation", name: "对话", estimatedTokens: tokens }],
      },
    },
    sessionUsage: {
      usage: { inputTokens: tokens, outputTokens: 100, cachedInputTokens: 0 },
      generation: {
        outputTokens: 100,
        durationMs: 1000,
        measuredRequests: 1,
        unmeasuredRequests: 0,
        usageRequests: 1,
        missingUsageRequests: 0,
      },
      knownTurns: options.knownTurns ?? 1,
      unknownTurns: 0,
      partialTurns: 0,
      scope: "ownTurns",
    },
  };
}

function makeUnavailableResponse(
  reason: "awaitingRequest" | "instructionBasisChanged" | "modelUnavailable",
  options: { threadId?: string; revision?: number; knownTurns?: number } = {},
): ContextUsageResponse {
  return {
    threadId: options.threadId ?? "t1",
    contextUsage: {
      kind: "unavailable",
      basis: {
        provider: "p",
        model: "qwen38",
        configurationRevision: options.revision ?? 1,
        defaultModelRevision: null,
        turnId: "turn-2",
      },
      budget:
        reason === "modelUnavailable"
          ? null
          : {
              windowTokens: 131_100,
              outputReserveTokens: 4096,
              inputLimitTokens: 127_004,
              windowSource: "model",
            },
      reason,
    },
    sessionUsage: {
      usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0 },
      generation: {
        outputTokens: 200,
        durationMs: 2000,
        measuredRequests: 2,
        unmeasuredRequests: 0,
        usageRequests: 2,
        missingUsageRequests: 0,
      },
      knownTurns: options.knownTurns ?? 2,
      unknownTurns: 0,
      partialTurns: 0,
      scope: "ownTurns",
    },
  };
}

function makeProject(
  overrides: {
    id?: string;
    connected?: boolean;
    revision?: number;
    modelId?: string;
    windowTokens?: number;
  } = {},
): Data {
  const modelId = overrides.modelId ?? "qwen38";
  return {
    id: overrides.id ?? "proj-1",
    state: { connected: overrides.connected ?? true },
    core: { instanceId: "inst-1", connectionGeneration: 1 },
    configurations: {
      t1: {
        revision: overrides.revision ?? 1,
        model: { providerId: "p", modelId },
        resolvedParameters: {},
      },
      t2: {
        revision: overrides.revision ?? 1,
        model: { providerId: "p", modelId },
        resolvedParameters: {},
      },
    },
    models: [
      {
        providerId: "p",
        modelId,
        providerRevision: "rev-1",
        contextWindowTokens: overrides.windowTokens ?? 131_100,
        effectiveContextWindowTokens: overrides.windowTokens ?? 131_100,
        windowSource: "model",
      },
    ],
  };
}

function makeThread(
  overrides: {
    id?: string;
    updatedAt?: number;
    turnId?: string;
    status?: string;
    itemCount?: number;
    compactions?: number;
  } = {},
): Data {
  return {
    id: overrides.id ?? "t1",
    updatedAt: overrides.updatedAt ?? 100,
    contextCheckpoint:
      overrides.compactions === undefined ? undefined : { compactions: overrides.compactions },
    toolsetRevision: 1,
    turns: [
      {
        id: overrides.turnId ?? "turn-1",
        status: overrides.status ?? "inProgress",
        items: Array.from({ length: overrides.itemCount ?? 10 }, (_, idx) => ({ id: `i-${idx}` })),
      },
    ],
  };
}

function mountHook(initial: { project: Data; thread?: Data; action: Action; enabled?: boolean }) {
  let props = initial;
  let latest!: ReturnType<typeof useContextUsage>;
  function RenderHarness() {
    hookRuntime.index = 0;
    latest = useContextUsage(props.project, props.thread, props.action, props.enabled);
    return null;
  }
  const render = () => {
    RenderHarness();
    hookRuntime.flushEffects();
  };
  hookRuntime.rerender = render;
  render();
  return {
    current: () => latest,
    update(next: Partial<typeof initial>) {
      props = { ...props, ...next };
      render();
    },
  };
}

describe("useContextUsage stability during active turns", () => {
  beforeEach(() => {
    hookRuntime.reset();
    resetContextUsageCache();
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    });
  });

  afterEach(() => {
    hookRuntime.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("backfills a disconnected long turn from its last model call and recorded capacity", async () => {
    const action = vi.fn();
    const thread = makeThread({ status: "completed" });
    Object.assign(thread.turns[0], {
      configuration: { contextWindow: { windowTokens: 128000 } },
      usage: { inputTokens: 3100000, outputTokens: 3200 },
      generation: { usageRequests: 30 },
      trace: {
        activities: [
          { kind: "model", status: "completed", usage: { inputTokens: 60000, outputTokens: 3200 } },
          { kind: "tool" },
        ],
      },
    });
    const project = { ...makeProject({ connected: false }), models: [] };
    const hook = mountHook({ project, thread, action });
    expect(hook.current().historical).toEqual({ tokens: 63200, windowTokens: 128000 });
    expect(action).not.toHaveBeenCalled();
    hook.update({ thread: makeThread({ id: "t2", status: "completed" }) });
    expect(hook.current().historical).toBeUndefined();
  });
  it("keeps the displayed context reading stable when items stream in on the same thread", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject();
    const harness = mountHook({
      project,
      thread: makeThread({ itemCount: 10, updatedAt: 100 }),
      action,
    });
    expect(queue).toHaveLength(1);
    expect(harness.current().busy).toBe(true);

    queue[0].resolve(makeReadyResponse(125_200));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 125_200 },
    });
    expect(harness.current().busy).toBe(false);

    // 活跃轮次中不断产生新 item（如思考过程、工具调用），同步渲染帧与刷新途中都不能把读数清空归零。
    harness.update({ thread: makeThread({ itemCount: 11, updatedAt: 101 }) });
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 125_200 },
    });
    expect(harness.current().busy).toBe(false);
    expect(queue).toHaveLength(2);

    // 新读数到达后平滑更新为最新值。
    queue[1].resolve(makeReadyResponse(126_400));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 126_400 },
    });
  });

  it("coalesces rapid item updates instead of cancelling and starving in-flight reads", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject();
    const harness = mountHook({
      project,
      thread: makeThread({ itemCount: 10, updatedAt: 100 }),
      action,
    });
    expect(queue).toHaveLength(1);

    // 首个请求还在途中时，连续到达多个 item，不能作废首个请求，也不应并发堆叠请求。
    harness.update({ thread: makeThread({ itemCount: 11, updatedAt: 101 }) });
    harness.update({ thread: makeThread({ itemCount: 12, updatedAt: 102 }) });
    expect(queue).toHaveLength(1);

    // 首个请求返回后必须立刻被接纳（不再饿死），同时只补发一次合并后的最新刷新。
    queue[0].resolve(makeReadyResponse(125_200));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 125_200 },
    });
    expect(queue).toHaveLength(2);

    queue[1].resolve(makeReadyResponse(127_000));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 127_000 },
    });
  });

  it("retains the last ready context estimate across transient awaitingRequest on a new turn", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject();
    const harness = mountHook({
      project,
      thread: makeThread({ turnId: "turn-1", status: "completed", itemCount: 10 }),
      action,
    });
    queue[0].resolve(makeReadyResponse(125_200, { knownTurns: 1 }));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage.kind).toBe("ready");

    // 同会话同模型开始新一轮，Core 首次组装前返回 awaitingRequest，不应把进度环打回 0%。
    harness.update({
      thread: makeThread({ turnId: "turn-2", status: "inProgress", itemCount: 1, updatedAt: 200 }),
    });
    expect(queue).toHaveLength(2);
    queue[1].resolve(makeUnavailableResponse("awaitingRequest", { knownTurns: 2 }));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 125_200 },
    });
    expect(harness.current().result?.sessionUsage.knownTurns).toBe(2);

    // 下次轮询拿到新轮次的 Ready 读数后正常替换。
    vi.advanceTimersByTime(1500);
    expect(queue).toHaveLength(3);
    queue[2].resolve(makeReadyResponse(126_100, { knownTurns: 2 }));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 126_100 },
    });
  });

  it("still shows awaitingRequest when no prior ready reading exists for the current scope", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const harness = mountHook({
      project: makeProject(),
      thread: makeThread({ turnId: "turn-1", status: "inProgress", itemCount: 1 }),
      action,
    });
    queue[0].resolve(makeUnavailableResponse("awaitingRequest"));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "unavailable",
      reason: "awaitingRequest",
    });
  });

  it("immediately invalidates stale readings when model config or thread changes", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const harness = mountHook({
      project: makeProject({ revision: 1, modelId: "alpha", windowTokens: 64_000 }),
      thread: makeThread({ status: "completed" }),
      action,
    });
    queue[0].resolve(
      makeReadyResponse(20_000, { windowTokens: 64_000, revision: 1, model: "alpha" }),
    );
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage.budget?.windowTokens).toBe(64_000);

    // 切换模型配置后必须立即失效旧模型容量，不能残留 64K。
    harness.update({
      project: makeProject({ revision: 2, modelId: "gamma", windowTokens: 32_000 }),
    });
    expect(harness.current().result).toBeNull();
    expect(queue).toHaveLength(2);

    // 旧 revision 的迟到响应必须被忽略。
    queue[1].resolve(
      makeReadyResponse(20_000, { windowTokens: 64_000, revision: 1, model: "alpha" }),
    );
    await flushMicrotasks();
    expect(harness.current().result).toBeNull();

    // 切换会话后同样立即失效。
    harness.update({
      project: makeProject({ revision: 2, modelId: "gamma", windowTokens: 32_000 }),
      thread: makeThread({ id: "t2", status: "completed" }),
    });
    expect(harness.current().result).toBeNull();
    expect(queue).toHaveLength(3);
    queue[2].resolve(
      makeReadyResponse(5_000, {
        threadId: "t2",
        windowTokens: 32_000,
        revision: 2,
        model: "gamma",
      }),
    );
    await flushMicrotasks();
    expect(harness.current().result?.threadId).toBe("t2");
    expect(harness.current().result?.contextUsage.budget?.windowTokens).toBe(32_000);
  });

  it("does not clear the reading when action callback identity changes on re-render", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const makeAction = () =>
      vi.fn(() => {
        const next = deferred<ContextUsageResponse>();
        queue.push(next);
        return next.promise;
      }) as unknown as Action;

    const project = makeProject();
    const thread = makeThread({ status: "completed" });
    const harness = mountHook({ project, thread, action: makeAction() });
    queue[0].resolve(makeReadyResponse(50_000));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 50_000 },
    });

    harness.update({ action: makeAction() });
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 50_000 },
    });
    expect(queue).toHaveLength(1);
  });

  it("refreshes smoothly after compaction without flashing empty", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject();
    const harness = mountHook({
      project,
      thread: makeThread({ status: "completed", compactions: 0 }),
      action,
    });
    queue[0].resolve(makeReadyResponse(120_000));
    await flushMicrotasks();

    harness.update({ thread: makeThread({ status: "completed", compactions: 1, updatedAt: 200 }) });
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 120_000 },
    });
    expect(queue).toHaveLength(2);

    queue[1].resolve(makeReadyResponse(32_000));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 32_000 },
    });
  });

  it("reuses exact-scope reading across remount when switching back to a visited session", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject({ id: "proj-cache", revision: 7, modelId: "qwen38" });
    const thread = makeThread({ id: "t-cache", status: "completed" });
    const first = mountHook({ project, thread, action });
    queue[0].resolve(
      makeReadyResponse(65_550, { threadId: "t-cache", revision: 7, model: "qwen38" }),
    );
    await flushMicrotasks();
    expect(first.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 65_550 },
    });

    // 模拟切走会话再切回：Composer / ContextMeter 按 key 卸载重挂。
    hookRuntime.reset();
    const second = mountHook({ project, thread, action });
    // 首帧必须立即可用缓存读数（圆环不先闪回 0 再重绘），同时后台仍发起一次静默校验。
    expect(second.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 65_550 },
    });
    expect(second.current().busy).toBe(false);
    expect(queue).toHaveLength(2);

    queue[1].resolve(
      makeReadyResponse(70_000, { threadId: "t-cache", revision: 7, model: "qwen38" }),
    );
    await flushMicrotasks();
    expect(second.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 70_000 },
    });
  });

  it("does not wipe ready reading when refreshInspections hydrates resolvedParameters on same revision and model", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const project = makeProject({ id: "proj-inspect", revision: 1, modelId: "qwen38" });
    project.configurations.t1 = {
      revision: 1,
      model: { providerId: "p", modelId: "qwen38" },
    };
    const thread = makeThread({ id: "t1", status: "inProgress" });
    const harness = mountHook({ project, thread, action });
    queue[0].resolve(makeReadyResponse(52_000, { threadId: "t1", revision: 1, model: "qwen38" }));
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 52_000 },
    });

    // refreshInspections 补齐 resolvedParameters.reasoningEffort，不得重置 scopeKey 或清空读数。
    const inspectedProject = {
      ...project,
      configurations: {
        ...project.configurations,
        t1: {
          ...project.configurations.t1,
          modelName: "qwen38",
          resolvedParameters: { reasoningEffort: "high" },
        },
      },
    };
    harness.update({ project: inspectedProject });
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 52_000 },
    });
    expect(queue).toHaveLength(1);
  });

  it("retains historical context across cold->live connect and active awaitingRequest until live ready arrives", async () => {
    const queue: Array<ReturnType<typeof deferred<ContextUsageResponse>>> = [];
    const action = vi.fn(() => {
      const next = deferred<ContextUsageResponse>();
      queue.push(next);
      return next.promise;
    }) as unknown as Action;

    const completedTurn: Data = {
      id: "turn-1",
      status: "completed",
      configuration: { contextWindow: { windowTokens: 100_000 } },
      usage: { inputTokens: 40_000, outputTokens: 2_000 },
      generation: { usageRequests: 1 },
      items: [],
    };
    const coldProject = makeProject({
      id: "proj-cold-monotonic",
      connected: false,
      revision: 1,
      modelId: "qwen38",
      windowTokens: 100_000,
    });
    const coldThread: Data = { id: "t1", turns: [completedTurn] };
    const harness = mountHook({ project: coldProject, thread: coldThread, action });
    expect(harness.current().historical).toEqual({ tokens: 42_000, windowTokens: 100_000 });
    expect(queue).toHaveLength(0);

    // 连接建立且新轮次立即进入 inProgress，首请求未完成前必须保持 42% 历史读数不归零。
    const liveProject = {
      ...coldProject,
      state: { connected: true },
      core: { instanceId: "inst-1", connectionGeneration: 2 },
    };
    const activeThread: Data = {
      id: "t1",
      turns: [completedTurn, { id: "turn-2", status: "inProgress", items: [] }],
    };
    harness.update({ project: liveProject, thread: activeThread });
    expect(harness.current().historical).toEqual({ tokens: 42_000, windowTokens: 100_000 });
    expect(queue).toHaveLength(1);

    queue[0].resolve(makeUnavailableResponse("awaitingRequest", { threadId: "t1", revision: 1 }));
    await flushMicrotasks();
    expect(harness.current().historical).toEqual({ tokens: 42_000, windowTokens: 100_000 });

    vi.advanceTimersByTime(1500);
    expect(queue).toHaveLength(2);
    queue[1].resolve(
      makeReadyResponse(45_000, {
        threadId: "t1",
        revision: 1,
        model: "qwen38",
        windowTokens: 100_000,
      }),
    );
    await flushMicrotasks();
    expect(harness.current().result?.contextUsage).toMatchObject({
      kind: "ready",
      estimate: { tokens: 45_000 },
    });
  });
});

it("uses the last recorded request, never cumulative multi-request usage, for historical context", async () => {
  const { historicalContext } = await import("./contextUsage.js");
  const usage = { inputTokens: 60000, outputTokens: 3200, cachedInputTokens: 10000 };
  const prior = { usage: { ...usage, inputTokens: 3100000 }, generation: { usageRequests: 30 } };
  const last = { usage, generation: { usageRequests: 1 } };
  expect(historicalContext([prior, last], 128000)).toEqual({ tokens: 63200, windowTokens: 128000 });
  expect(historicalContext([prior], 128000)).toBeUndefined();
  expect(historicalContext([last], 0)).toBeUndefined();
});

it.each(["completed", "interrupted", "failed"])(
  "uses the last measured request of a %s turn after early retry and trailing errors",
  async (status) => {
    const { historicalContext } = await import("./contextUsage.js");
    const model = { kind: "model", status: "completed" };
    const activities = [
      { kind: "retryWait" },
      { ...model, usage: { inputTokens: 2000, outputTokens: 30 } },
      { ...model, usage: { inputTokens: 60000, outputTokens: 3200 } },
      model,
      { ...model, status: "failed", usage: { inputTokens: 1, outputTokens: 0 } },
    ];
    expect(historicalContext([{ status, trace: { activities } }], 128000)).toEqual({
      tokens: 63200,
      windowTokens: 128000,
    });
  },
);
