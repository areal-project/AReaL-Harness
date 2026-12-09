import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Data } from "../services.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import type { ReadingPosition } from "./useReadingPosition.js";

const hooks = vi.hoisted(() => ({
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refIdx: 0,
  effectIdx: 0,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.refs.clear();
    this.effects = [];
    this.refIdx = 0;
    this.effectIdx = 0;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useRef: (initial: unknown) => {
      const idx = hooks.refIdx++;
      if (!hooks.refs.has(idx)) hooks.refs.set(idx, { current: initial });
      return hooks.refs.get(idx);
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = hooks.effectIdx++;
      const prev = hooks.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn() || undefined;
        hooks.effects[idx] = { deps, cleanup };
      }
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = hooks.effectIdx++;
      const prev = hooks.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn() || undefined;
        hooks.effects[idx] = { deps, cleanup };
      }
    },
  };
});

import { useOlderHistory } from "./useOlderHistory.js";

function makeRect(top: number, height: number, width = 1): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

function createHarness(options: {
  gaps: Data[];
  readingKind: "following" | "holding";
  sentinelRect?: DOMRect;
}) {
  const observedNodes: unknown[] = [];
  const ioCallbackRef: { current?: () => void } = {};
  const rafQueue: FrameRequestCallback[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: () => void) {
        ioCallbackRef.current = cb;
      }
      observe(node: unknown) {
        observedNodes.push(node);
      }
      disconnect() {}
    },
  );
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  const sentinels = options.gaps
    .filter((gap) => !gap.atTop)
    .map((gap) => ({
      dataset: {
        historyPageId: gap.id,
        ...(gap.newestPageId ? { historyNewestPageId: gap.newestPageId } : {}),
      },
      getBoundingClientRect: () => options.sentinelRect ?? makeRect(400, 1, 1),
      compareDocumentPosition: () => 0,
    }));

  const containerElement = {
    clientHeight: 600,
    scrollTop: 200,
    getBoundingClientRect: () => makeRect(0, 600, 800),
    querySelectorAll: (selector: string) =>
      selector === "[data-history-page-id]" ? sentinels : [],
    querySelector: () => null,
  } as unknown as HTMLDivElement;

  const load = vi.fn().mockResolvedValue(undefined);
  const retain = vi.fn().mockResolvedValue(undefined);
  const readHere = vi.fn();
  const updateReading = vi.fn();

  const history = {
    generation: "gen-1",
    failure: null,
    load,
    retain,
  } as unknown as ReturnType<typeof useConversationHistory>;

  const reading = {
    current:
      options.readingKind === "following"
        ? {
            owner: "owner-1",
            generation: "gen-1",
            revision: 1,
            viewIntentEpoch: 0,
            kind: "following" as const,
          }
        : {
            owner: "owner-1",
            generation: "gen-1",
            revision: 1,
            viewIntentEpoch: 0,
            kind: "holding" as const,
            anchor: { turnId: "t1", itemId: "s0", blockIndex: null, offset: 10 },
          },
  };

  const position = {
    activeOwner: { current: "owner-1" },
    container: { current: containerElement },
    reading,
    clearDisclosure: vi.fn(),
    readHere,
    updateReading,
    returnToBottom: vi.fn(),
    paginationHandlers: {
      current: {
        requestOlderFromInput: () => {},
        requestGapFromDownwardInput: () => {},
        cancelOlderIntent: () => {},
      },
    },
    scrollbarReading: { current: undefined },
  } as unknown as ReadingPosition;

  const localThread: Data = {
    id: "thread-1",
    displayHistory: {
      supported: true,
      viewGeneration: "gen-1",
      complete: false,
      loadingOlder: false,
      loadingLatest: false,
      gaps: options.gaps,
    },
  };

  function RenderHook() {
    hooks.refIdx = 0;
    hooks.effectIdx = 0;
    return useOlderHistory("owner-1", false, localThread, history, position);
  }

  const flushRaf = () => {
    const callbacks = rafQueue.splice(0, rafQueue.length);
    for (const cb of callbacks) cb(0);
  };

  return {
    render: RenderHook,
    flushRaf,
    load,
    retain,
    readHere,
    updateReading,
    reading,
    observedNodes,
    sentinels,
  };
}

beforeEach(() => {
  hooks.reset();
});

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
});

describe("useOlderHistory silent gap sentinel reloading", () => {
  it("silently auto-backfills a disjoint gap near the viewport once while preserving following mode", async () => {
    const h = createHarness({
      gaps: [{ id: "gap-disjoint", beforeItemId: "s99", atTop: false, disjoint: true }],
      readingKind: "following",
    });
    h.render();
    await vi.waitFor(() => {
      expect(h.load).toHaveBeenCalledTimes(1);
    });
    expect(h.load).toHaveBeenCalledWith(undefined, "gap-disjoint", {
      viewIntentEpoch: 0,
      reason: "disjoint",
    });
    // 跟随底部期间补读 disjoint 缺口不打断 following 状态。
    expect(h.readHere).not.toHaveBeenCalled();
    expect(h.reading.current.kind).toBe("following");
    // 同一缺口 ID 不会重复触发循环补读。
    h.flushRaf();
    await Promise.resolve();
    expect(h.load).toHaveBeenCalledTimes(1);
  });

  it("loads one contiguous page when user scrolls down near an eviction gap sentinel without showing a button", async () => {
    const h = createHarness({
      gaps: [{ id: "gap-evicted", beforeItemId: "s22", atTop: false, topologyKnown: false }],
      readingKind: "holding",
    });
    const api = h.render();
    // 非 disjoint 驱逐缺口不会在无用户输入时自行触发，避免驱逐/重读振荡。
    expect(h.load).not.toHaveBeenCalled();

    // 用户向下滚动授权一次接近缺口的自动补读（经统一捕获输入所有者调度）。
    api.requestGapFromDownwardInput();
    h.flushRaf();
    await vi.waitFor(() => {
      expect(h.load).toHaveBeenCalledTimes(1);
    });
    expect(h.load).toHaveBeenCalledWith(undefined, "gap-evicted", {
      viewIntentEpoch: 0,
      reason: "user",
    });
    expect(h.readHere).toHaveBeenCalledTimes(1);

    // 单次输入最多补读一页；后续无新输入时不自动再次触发。
    h.flushRaf();
    await Promise.resolve();
    expect(h.load).toHaveBeenCalledTimes(1);
  });

  it("skips gap sentinels hidden inside a collapsed TurnProgress (0x0 bounding rect)", async () => {
    const h = createHarness({
      gaps: [{ id: "gap-hidden", beforeItemId: "s22", atTop: false, disjoint: true }],
      readingKind: "holding",
      sentinelRect: makeRect(0, 0, 0),
    });
    const api = h.render();
    api.requestGapFromDownwardInput();
    h.flushRaf();
    await Promise.resolve();
    expect(h.load).not.toHaveBeenCalled();
  });

  it("aborts loadOlder after retain await if viewIntentEpoch advanced via End key", async () => {
    let releaseRetain!: () => void;
    const h = createHarness({
      gaps: [],
      readingKind: "holding",
    });
    h.retain.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseRetain = resolve;
        }),
    );
    const api = h.render();
    const loading = api.loadOlder();
    await Promise.resolve();
    // 模拟用户在 retain 等待期间按下 End 键（切换回 following 且递增 viewIntentEpoch）。
    h.reading.current = {
      owner: "owner-1",
      generation: "gen-1",
      revision: 2,
      viewIntentEpoch: 1,
      kind: "following",
    };
    releaseRetain();
    await loading;
    expect(h.load).not.toHaveBeenCalled();
  });
});
