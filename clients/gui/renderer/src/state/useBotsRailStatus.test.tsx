import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BotEventNotification, BotGatewayStatus, BotServices } from "../host-bots.js";

const hooks = vi.hoisted(() => {
  type Cleanup = () => void;
  type EffectSlot = { deps?: readonly unknown[]; fn: () => void | Cleanup; cleanup?: Cleanup };
  return {
    states: [] as unknown[],
    effects: new Map<number, EffectSlot>(),
    pendingEffects: [] as number[],
    index: 0,
    reset() {
      for (const eff of this.effects.values()) eff.cleanup?.();
      this.states = [];
      this.effects.clear();
      this.pendingEffects = [];
      this.index = 0;
    },
    depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    },
    flushEffects() {
      const queue = this.pendingEffects.splice(0);
      for (const idx of queue) {
        const slot = this.effects.get(idx);
        if (!slot) continue;
        slot.cleanup?.();
        slot.cleanup = undefined;
        const cleanup = slot.fn();
        if (typeof cleanup === "function") slot.cleanup = cleanup;
      }
    },
  };
});

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const idx = hooks.index++;
      if (!(idx in hooks.states)) {
        hooks.states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hooks.states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(hooks.states[idx] as T) : next;
      };
      return [hooks.states[idx] as T, setState] as const;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hooks.index++;
      const prev = hooks.effects.get(idx);
      if (!prev || hooks.depsChanged(prev.deps, deps)) {
        hooks.effects.set(idx, { deps, fn, cleanup: prev?.cleanup });
        hooks.pendingEffects.push(idx);
      }
    },
  };
});

import { useBotsRailStatus, type RailAmbientStatus } from "./useBotsRailStatus.js";

function renderHook(params: Parameters<typeof useBotsRailStatus>[0]): RailAmbientStatus {
  hooks.index = 0;
  // oxlint-disable-next-line react-hooks/rules-of-hooks -- 纯 Node 测试桩驱动 hook 状态机
  useBotsRailStatus(params);
  hooks.flushEffects();
  hooks.index = 0;
  // oxlint-disable-next-line react-hooks/rules-of-hooks -- 纯 Node 测试桩读取刷新后状态
  return useBotsRailStatus(params);
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeGatewayStatus(overrides: Partial<BotGatewayStatus> = {}): BotGatewayStatus {
  return {
    gatewayUrl: "https://gw-a.example",
    gatewayUrlSource: "saved",
    hasApiToken: true,
    signedIn: true,
    user: {
      id: "user-a",
      username: "alice",
      displayName: "Alice",
      avatarColor: "#3a83f7",
      status: "active",
    },
    streamState: { phase: "connected", error: "" },
    authEpoch: 1,
    ...overrides,
  };
}

function createFakeBots(
  overrides: {
    available?: boolean;
    status?: () => Promise<BotGatewayStatus>;
    listUserApprovals?: BotServices["listUserApprovals"];
  } = {},
) {
  let listener: ((ev: BotEventNotification) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    listener = null;
  });
  const onEvent = vi.fn((fn: (ev: BotEventNotification) => void) => {
    listener = fn;
    return unsubscribe;
  });
  const bots = {
    available: () => overrides.available ?? true,
    status: overrides.status ?? (async () => makeGatewayStatus()),
    ...(overrides.listUserApprovals !== undefined
      ? { listUserApprovals: overrides.listUserApprovals }
      : {}),
    onEvent,
  } as unknown as BotServices;
  return {
    bots,
    onEvent,
    unsubscribe,
    emit(ev: BotEventNotification) {
      listener?.(ev);
    },
  };
}

afterEach(() => {
  hooks.reset();
});

describe("useBotsRailStatus (PR-S2 RFC §3.2.5 + Round 3 N5)", () => {
  it("makes ZERO HTTP requests when gateway is unconfigured or configuration is unknown", async () => {
    const listApprovalsUnconfigured = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { approvals: [{ id: "apr-1", status: "pending" }] },
      error: "",
    }));
    const unconfigured = createFakeBots({
      status: async () =>
        makeGatewayStatus({
          gatewayUrl: "",
          gatewayUrlSource: "unconfigured",
          signedIn: false,
          user: null,
        }),
      listUserApprovals: listApprovalsUnconfigured as unknown as BotServices["listUserApprovals"],
    });
    expect(renderHook({ bots: unconfigured.bots, enabled: true })).toBe("none");
    await flushMicrotasks();
    expect(listApprovalsUnconfigured).not.toHaveBeenCalled();

    // Even if authChanged arrives while gateway configuration is unconfigured, zero HTTP calls!
    unconfigured.emit({
      kind: "authChanged",
      signedIn: true,
      user: makeGatewayStatus().user,
    });
    await flushMicrotasks();
    expect(listApprovalsUnconfigured).not.toHaveBeenCalled();

    hooks.reset();

    // Unknown configuration (status rejects / unavailable) -> zero HTTP calls.
    const listApprovalsUnknown = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { approvals: [] },
      error: "",
    }));
    const unknown = createFakeBots({
      status: async () => {
        throw new Error("host offline");
      },
      listUserApprovals: listApprovalsUnknown as unknown as BotServices["listUserApprovals"],
    });
    expect(renderHook({ bots: unknown.bots, enabled: true })).toBe("none");
    await flushMicrotasks();
    expect(listApprovalsUnknown).not.toHaveBeenCalled();
  });

  it("works cleanly when optional listUserApprovals is absent and reacts to onEvent + unmount cleanup", async () => {
    const fake = createFakeBots({
      status: async () => makeGatewayStatus(),
      // listUserApprovals intentionally omitted
    });
    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("none");
    await flushMicrotasks();
    expect(fake.onEvent).toHaveBeenCalledTimes(1);

    fake.emit({
      kind: "gatewayEvent",
      event: { type: "bot.activity", botId: "b1", payload: { active: true } },
    });
    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("working");

    fake.emit({
      kind: "gatewayEvent",
      event: { type: "approval.created", botId: "b1", payload: { id: "apr-1", status: "pending" } },
    });
    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("attention");

    fake.emit({
      kind: "gatewayEvent",
      event: {
        type: "approval.resolved",
        botId: "b1",
        payload: { id: "apr-1", status: "approved" },
      },
    });
    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("working");

    // Unmount triggers unsubscribe cleanup.
    hooks.reset();
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("discards stale listUserApprovals after account/gateway/serviceGeneration switch and clears on sign-out", async () => {
    const firstList = deferred<{
      ok: boolean;
      status: number;
      data: { approvals: Array<{ id: string; status: string }> };
      error: string;
    }>();
    const secondList = deferred<{
      ok: boolean;
      status: number;
      data: { approvals: Array<{ id: string; status: string }> };
      error: string;
    }>();
    let callCount = 0;
    const listApprovals = vi.fn(() => {
      callCount += 1;
      return callCount === 1 ? firstList.promise : secondList.promise;
    });

    const fake = createFakeBots({
      status: async () => makeGatewayStatus({ gatewayUrl: "https://gw-a.example", authEpoch: 1 }),
      listUserApprovals: listApprovals as unknown as BotServices["listUserApprovals"],
    });

    expect(renderHook({ bots: fake.bots, enabled: true, serviceGeneration: "gen-1" })).toBe("none");
    await flushMicrotasks();
    expect(listApprovals).toHaveBeenCalledTimes(1);

    // Switch account/gateway before firstList resolves.
    fake.emit({
      kind: "configChanged",
      status: makeGatewayStatus({
        gatewayUrl: "https://gw-b.example",
        authEpoch: 2,
        user: {
          id: "user-b",
          username: "bob",
          displayName: "Bob",
          avatarColor: "#1e8a3e",
          status: "active",
        },
      }),
    });
    expect(listApprovals).toHaveBeenCalledTimes(2);

    // Stale firstList resolves with pending approval -> MUST be discarded!
    firstList.resolve({
      ok: true,
      status: 200,
      data: { approvals: [{ id: "stale-apr", status: "pending" }] },
      error: "",
    });
    await flushMicrotasks();
    expect(renderHook({ bots: fake.bots, enabled: true, serviceGeneration: "gen-1" })).toBe("none");

    // Current account resolves with real pending approval -> becomes attention.
    secondList.resolve({
      ok: true,
      status: 200,
      data: { approvals: [{ id: "live-apr", status: "pending" }] },
      error: "",
    });
    await flushMicrotasks();
    expect(renderHook({ bots: fake.bots, enabled: true, serviceGeneration: "gen-1" })).toBe(
      "attention",
    );

    // Sign-out immediately clears status to none.
    fake.emit({ kind: "authChanged", signedIn: false, user: null });
    expect(renderHook({ bots: fake.bots, enabled: true, serviceGeneration: "gen-1" })).toBe("none");
  });

  it("discards late listUserApprovals whose start sequence precedes a newer onEvent", async () => {
    const pendingList = deferred<{
      ok: boolean;
      status: number;
      data: { approvals: Array<{ id: string; status: string }> };
      error: string;
    }>();
    const fake = createFakeBots({
      status: async () => makeGatewayStatus(),
      listUserApprovals: vi.fn(
        () => pendingList.promise,
      ) as unknown as BotServices["listUserApprovals"],
    });

    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("none");
    await flushMicrotasks();

    // Newer approval.resolved arrives while listUserApprovals is still in flight.
    fake.emit({
      kind: "gatewayEvent",
      event: {
        type: "approval.resolved",
        botId: "b1",
        payload: { id: "apr-1", status: "approved" },
      },
    });

    // Late listing containing the already-resolved approval MUST be discarded!
    pendingList.resolve({
      ok: true,
      status: 200,
      data: { approvals: [{ id: "apr-1", status: "pending" }] },
      error: "",
    });
    await flushMicrotasks();
    expect(renderHook({ bots: fake.bots, enabled: true })).toBe("none");
  });
});
