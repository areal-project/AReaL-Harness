import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { useConversationHistory } from "../ConversationHistory.js";
import type { Data } from "../services.js";

const hooks = vi.hoisted(() => ({
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  resizeCallbacks: new Set<() => void>(),
  mutationRecords: [] as Array<{ type: string }>,
  refIdx: 0,
  effectIdx: 0,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.refs.clear();
    this.effects = [];
    this.resizeCallbacks.clear();
    this.mutationRecords = [];
    this.refIdx = 0;
    this.effectIdx = 0;
  },
  beginRender() {
    this.refIdx = 0;
    this.effectIdx = 0;
  },
  recordDomMutation(type: "childList" | "characterData" = "childList") {
    this.mutationRecords.push({ type });
  },
  triggerResizeObservers() {
    for (const cb of this.resizeCallbacks) cb();
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hooks.refIdx++;
      if (!hooks.refs.has(idx)) {
        const value = typeof initial === "function" ? (initial as () => T)() : initial;
        hooks.refs.set(idx, { current: value });
      }
      const ref = hooks.refs.get(idx)!;
      return [
        ref.current as T,
        (next: T | ((prev: T) => T)) => {
          ref.current =
            typeof next === "function" ? (next as (prev: T) => T)(ref.current as T) : next;
        },
      ] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hooks.refIdx++;
      if (!hooks.refs.has(idx)) hooks.refs.set(idx, { current: initial });
      return hooks.refs.get(idx) as { current: T };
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

vi.mock("@areal/ui-web/observe-resize", () => ({
  observeResize: (_target: Element, callback: () => void) => {
    hooks.resizeCallbacks.add(callback);
    return () => {
      hooks.resizeCallbacks.delete(callback);
    };
  },
}));

vi.mock("@areal/client", () => ({
  sessionLoadTiming: () => undefined,
}));

vi.mock("../conversationReadingDom.js", async () => {
  return {
    messageResponseSettled: "areal:message-response-settled",
    readingSmoothNavigate: "areal:reading-smooth-navigate",
    pendingTurnTarget: "__pending__",
    responseSection: () => undefined,
    readingAnchor: (element: HTMLElement) => {
      const mock = element as unknown as MockScroller;
      return {
        turnId: "turn-0",
        itemId: "item-0",
        blockIndex: 0,
        offset: mock.anchorDocTop - mock.scrollTop,
      };
    },
    measureReadingAnchorTop: (element: HTMLElement) => {
      const mock = element as unknown as MockScroller;
      return {
        top: mock.anchorDocTop - mock.scrollTop,
      };
    },
    restoreReadingAnchor: (
      element: HTMLElement,
      anchor: { offset: number },
      writeTop: (nextTop: number) => void,
    ) => {
      const mock = element as unknown as MockScroller;
      const measuredTop = mock.anchorDocTop - mock.scrollTop;
      const delta = measuredTop - anchor.offset;
      if (Math.abs(delta) > 0.5) {
        writeTop(mock.scrollTop + delta);
      }
      return true;
    },
    scrollTurnStart: () => {},
  };
});

import { classifyScrollEvent } from "../conversationReading.js";
import { readingViews } from "../readingViews.js";
import { useReadingLayout } from "./useReadingLayout.js";
import { useReadingPosition } from "./useReadingPosition.js";
import { evaluateResidualHold } from "./virtualSpacerMath.js";

type Listener = (event: unknown) => void;

type ScrollWrite = {
  before: number;
  after: number;
  delta: number;
  source: string;
};

type MockScroller = {
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  anchorDocTop: number;
  currentSource: string;
  writes: ScrollWrite[];
  listeners: Map<string, Listener[]>;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  addEventListener: (type: string, cb: Listener) => void;
  removeEventListener: (type: string, cb: Listener) => void;
  querySelector: (selector: string) => unknown;
  querySelectorAll: () => unknown[];
  getBoundingClientRect: () => DOMRect;
  contains: () => boolean;
  setRawScrollTop: (value: number) => void;
  setRawScrollHeight: (value: number) => void;
};

function createMockScroller(initial: {
  clientWidth?: number;
  clientHeight?: number;
  scrollHeight?: number;
  scrollTop?: number;
  anchorDocTop?: number;
}): MockScroller {
  let _scrollTop = initial.scrollTop ?? 0;
  let _scrollHeight = initial.scrollHeight ?? 4000;
  const _clientWidth = initial.clientWidth ?? 1000;
  const _clientHeight = initial.clientHeight ?? 800;
  const listeners = new Map<string, Listener[]>();
  const writes: ScrollWrite[] = [];
  const column = {
    getBoundingClientRect: () => ({
      top: 0,
      bottom: _scrollHeight,
      left: 0,
      right: _clientWidth,
      width: _clientWidth,
      height: _scrollHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  };

  const scroller: MockScroller = {
    clientWidth: _clientWidth,
    clientHeight: _clientHeight,
    get scrollHeight() {
      return _scrollHeight;
    },
    set scrollHeight(value: number) {
      _scrollHeight = value;
      const maxTop = Math.max(0, _scrollHeight - _clientHeight);
      if (_scrollTop > maxTop) _scrollTop = maxTop;
    },
    setRawScrollHeight(value: number) {
      _scrollHeight = value;
      const maxTop = Math.max(0, _scrollHeight - _clientHeight);
      if (_scrollTop > maxTop) _scrollTop = maxTop;
    },
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(value: number) {
      const before = _scrollTop;
      const maxTop = Math.max(0, _scrollHeight - _clientHeight);
      const next = Math.max(0, Math.min(maxTop, value));
      _scrollTop = next;
      writes.push({ before, after: next, delta: next - before, source: scroller.currentSource });
    },
    setRawScrollTop(value: number) {
      const maxTop = Math.max(0, _scrollHeight - _clientHeight);
      _scrollTop = Math.max(0, Math.min(maxTop, value));
    },
    anchorDocTop: initial.anchorDocTop ?? 2950,
    currentSource: "init",
    writes,
    listeners,
    dispatch(type: string, event: Record<string, unknown>) {
      for (const cb of listeners.get(type) ?? []) {
        cb(event);
      }
    },
    addEventListener(type: string, cb: Listener) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    removeEventListener(type: string, cb: Listener) {
      const list = listeners.get(type) ?? [];
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
    querySelector(selector: string) {
      if (selector === ".message-column") return column;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return {
        top: 0,
        bottom: _clientHeight,
        left: 0,
        right: _clientWidth,
        width: _clientWidth,
        height: _clientHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    },
    contains() {
      return true;
    },
  };
  return scroller;
}

class MockMutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() {
    return hooks.mutationRecords.splice(0);
  }
}

type BrowserStep = "WheelCapture" | "BrowserAppliesScrollTop" | "AsyncScrollEvent";
type InterleavedEvent = "StreamingCommit" | "ResizeObserver" | "PrependCommit";
type TraceStep = BrowserStep | InterleavedEvent;

/**
 * 枚举固定偏序 `browserSteps` 与 `extras` 的全部交错排列（保留 `browserSteps` 内部严格顺序）。
 */
function enumerateInterleavings(
  browserSteps: readonly BrowserStep[],
  extras: readonly InterleavedEvent[],
): TraceStep[][] {
  const results: TraceStep[][] = [];
  const walk = (bIdx: number, remainingExtras: readonly InterleavedEvent[], acc: TraceStep[]) => {
    if (bIdx === browserSteps.length && remainingExtras.length === 0) {
      results.push([...acc]);
      return;
    }
    if (bIdx < browserSteps.length) {
      acc.push(browserSteps[bIdx]);
      walk(bIdx + 1, remainingExtras, acc);
      acc.pop();
    }
    const seen = new Set<InterleavedEvent>();
    for (let i = 0; i < remainingExtras.length; i += 1) {
      const item = remainingExtras[i];
      if (seen.has(item)) continue;
      seen.add(item);
      acc.push(item);
      walk(bIdx, [...remainingExtras.slice(0, i), ...remainingExtras.slice(i + 1)], acc);
      acc.pop();
    }
  };
  walk(0, extras, []);
  return results;
}

describe("useReadingLayout async 3-step wheel/scroll interleaving & G8 shrink-clamp mutual exclusion", () => {
  const originalMutationObserver = globalThis.MutationObserver;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    hooks.reset();
    readingViews.clear();
    globalThis.MutationObserver = MockMutationObserver as unknown as typeof MutationObserver;
    globalThis.requestAnimationFrame = (() => 1) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    hooks.reset();
    readingViews.clear();
    globalThis.MutationObserver = originalMutationObserver;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  function mountReadingPair(scroller: MockScroller, owner: string) {
    const history = {
      generation: "gen-1",
      retain: vi.fn().mockResolvedValue(undefined),
      ensure: vi.fn().mockResolvedValue("ready"),
    } as unknown as ReturnType<typeof useConversationHistory>;
    const spacer = { style: { height: "0px" } } as unknown as HTMLDivElement;

    const makeThread = (streamTick: number, prependCount: number): Data => ({
      id: "thread-1",
      status: "active",
      turns: [
        ...Array.from({ length: prependCount }, (_, i) => ({
          id: `older-${i}`,
          status: "completed",
          items: [{ id: `older-item-${i}`, type: "agentMessage", text: `Older ${i}` }],
        })),
        {
          id: "turn-0",
          status: "completed",
          items: [{ id: "item-0", type: "agentMessage", phase: "final_answer", text: "Done" }],
        },
        {
          id: "turn-1",
          status: "inProgress",
          items: [
            { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Continue" }] },
            {
              id: `stream-${streamTick}`,
              type: "agentMessage",
              phase: "commentary",
              text: `Streaming delta ${streamTick}`,
            },
          ],
        },
      ],
    });

    let position!: ReturnType<typeof useReadingPosition>;
    let streamTick = 0;
    let prependCount = 0;

    function RenderReadingHarness(source: string) {
      scroller.currentSource = source;
      const thread = makeThread(streamTick, prependCount);
      hooks.beginRender();
      position = useReadingPosition(owner, history, "turn-1");
      position.container.current = scroller as unknown as HTMLDivElement;
      position.responseSpace.current = spacer;
      useReadingLayout(owner, false, false, thread, thread, history, position);
      return position;
    }

    RenderReadingHarness("mount");
    return {
      getPosition: () => position,
      streamingCommit(deltaHeight = 120) {
        streamTick += 1;
        scroller.scrollHeight += deltaHeight;
        hooks.recordDomMutation("childList");
        RenderReadingHarness("StreamingCommit");
      },
      prependCommit(prependHeight = 320) {
        prependCount += 1;
        scroller.anchorDocTop += prependHeight;
        scroller.scrollHeight += prependHeight;
        hooks.recordDomMutation("childList");
        RenderReadingHarness("PrependCommit");
      },
      resizeObserver(deltaHeight = 96) {
        scroller.currentSource = "ResizeObserver";
        scroller.scrollHeight += deltaHeight;
        hooks.triggerResizeObservers();
      },
    };
  }

  it("holds the reading anchor across 820px before the resize observer runs", () => {
    const view = new EventTarget();
    const scroller = createMockScroller({ clientWidth: 780, anchorDocTop: 2900 });
    Object.assign(scroller, { ownerDocument: { defaultView: view } });
    const harness = mountReadingPair(scroller, "owner-window-resize");
    scroller.setRawScrollTop(2800);
    harness.getPosition().updateReading();
    for (const [width, delta] of [
      [920, -100],
      [780, 100],
    ]) {
      scroller.clientWidth = width;
      scroller.anchorDocTop += delta;
      scroller.scrollHeight += delta;
      view.dispatchEvent(new Event("resize"));
      expect(scroller.anchorDocTop - scroller.scrollTop).toBe(100);
      hooks.triggerResizeObservers();
      expect(scroller.anchorDocTop - scroller.scrollTop).toBe(100);
    }
    expect(scroller.writes.slice(-2).map((write) => write.delta)).toEqual([-100, 100]);
  });

  it("exhaustively preserves upward user scroll across every 3-step (WheelCapture -> BrowserAppliesScrollTop -> AsyncScrollEvent) interleaving with StreamingCommit, ResizeObserver, and PrependCommit", () => {
    const browserSteps: readonly BrowserStep[] = [
      "WheelCapture",
      "BrowserAppliesScrollTop",
      "AsyncScrollEvent",
    ];
    const eventSubsets: readonly (readonly InterleavedEvent[])[] = [
      ["StreamingCommit"],
      ["ResizeObserver"],
      ["PrependCommit"],
      ["StreamingCommit", "ResizeObserver"],
      ["StreamingCommit", "PrependCommit"],
      ["ResizeObserver", "PrependCommit"],
      ["StreamingCommit", "StreamingCommit"],
    ];

    const wheelStepPx = 95;
    const initialHoldingTop = 2800;
    const initialAnchorDocTop = 2950;
    const expectedPostWheelAnchorTop = initialAnchorDocTop - (initialHoldingTop - wheelStepPx);
    let checkedTraces = 0;

    for (const subset of eventSubsets) {
      const traces = enumerateInterleavings(browserSteps, subset);
      for (const trace of traces) {
        checkedTraces += 1;
        hooks.reset();
        readingViews.clear();

        const scroller = createMockScroller({
          clientWidth: 1000,
          clientHeight: 800,
          scrollHeight: 4000,
          scrollTop: 3200,
          anchorDocTop: initialAnchorDocTop,
        });
        const harness = mountReadingPair(scroller, `owner-${checkedTraces}`);
        const position = harness.getPosition();

        // 模拟生产 useOlderHistory.requestOlderFromInput 在 wheel 捕获期同步触发 updateReading。
        position.paginationHandlers.current.requestOlderFromInput = () => {
          position.updateReading({ fromUserGesture: "up" });
        };

        // 先稳定进入 holding 态（scrollTop=2800，锚点相对视口顶部 150px）。
        scroller.setRawScrollTop(initialHoldingTop);
        position.updateReading();
        expect(position.reading.current.kind).toBe("holding");
        scroller.writes.length = 0;

        let wheelApplied = false;
        let prependedTotal = 0;

        for (const step of trace) {
          switch (step) {
            case "WheelCapture":
              scroller.currentSource = "WheelCapture";
              scroller.dispatch("wheel", {
                deltaY: -wheelStepPx,
                deltaMode: 0,
                preventDefault: () => {},
              });
              // wheel 捕获期 scrollTop 尚未变化时，向上手势必须保持未消费状态。
              expect(position.hasUnconsumedUserUpwardInput(), `trace=${trace.join(" -> ")}`).toBe(
                true,
              );
              break;
            case "BrowserAppliesScrollTop":
              scroller.currentSource = "BrowserAppliesScrollTop";
              scroller.setRawScrollTop(scroller.scrollTop - wheelStepPx);
              wheelApplied = true;
              break;
            case "AsyncScrollEvent":
              scroller.currentSource = "AsyncScrollEvent";
              position.updateReading();
              break;
            case "StreamingCommit": {
              const beforeTop = scroller.scrollTop;
              const writeCountBefore = scroller.writes.length;
              harness.streamingCommit(120);
              const streamWrites = scroller.writes.slice(writeCountBefore);
              // 核心不变量：任何流式提交绝不得向下方回拉用户的向上滚动。
              expect(
                streamWrites.filter((w) => w.delta > 0.5),
                `StreamingCommit reverted upward scroll in trace=${trace.join(" -> ")}`,
              ).toEqual([]);
              if (wheelApplied) {
                expect(
                  scroller.scrollTop,
                  `StreamingCommit shifted applied upward scroll in trace=${trace.join(" -> ")}`,
                ).toBeLessThanOrEqual(beforeTop + 0.5);
              }
              break;
            }
            case "ResizeObserver": {
              const writeCountBefore = scroller.writes.length;
              harness.resizeObserver(96);
              const roWrites = scroller.writes.slice(writeCountBefore);
              // 尾部高度增长的 ResizeObserver 也不得反向回拉用户向上滚动。
              expect(
                roWrites.filter((w) => w.delta > 0.5),
                `ResizeObserver reverted upward scroll in trace=${trace.join(" -> ")}`,
              ).toEqual([]);
              break;
            }
            case "PrependCommit":
              prependedTotal += 320;
              harness.prependCommit(320);
              break;
          }
        }

        // 整个交错序列落定后，相对视口的锚点位置必须精确保留用户向上滚动的 wheelStepPx 位移，
        // 即便中间叠加了 PrependCommit(+320px)、StreamingCommit(+120px) 与 ResizeObserver(+96px)。
        const finalAnchorViewportTop = scroller.anchorDocTop - scroller.scrollTop;
        expect(
          Math.abs(finalAnchorViewportTop - expectedPostWheelAnchorTop),
          `final anchor drift in trace=${trace.join(" -> ")} (prepended=${prependedTotal}, scrollTop=${scroller.scrollTop})`,
        ).toBeLessThanOrEqual(0.5);
        expect(position.reading.current.kind, `trace=${trace.join(" -> ")}`).toBe("holding");
      }
    }

    // 确认覆盖了全部单事件与双事件排列（4+4+4 + 20+20+20 + 10 = 82 条交错路径）。
    expect(checkedTraces).toBe(82);
  });

  it("enforces G8 near-bottom shrink-clamp mutual exclusion: consumed upward gesture never misclassifies native shrink-clamp as user motion, while unconsumed upward input wins", () => {
    const scroller = createMockScroller({
      clientWidth: 1000,
      clientHeight: 800,
      scrollHeight: 4000,
      scrollTop: 3200,
      anchorDocTop: 3300,
    });
    const harness = mountReadingPair(scroller, "owner-g8-mutual-exclusion");
    const position = harness.getPosition();

    position.paginationHandlers.current.requestOlderFromInput = () => {
      position.updateReading({ fromUserGesture: "up" });
    };

    // 1. 用户在贴底附近上滚 10px（3200 -> 3190）并完成完整的 3 步异步序列，消费 inputSeq。
    scroller.dispatch("wheel", { deltaY: -10, deltaMode: 0, preventDefault: () => {} });
    expect(position.hasUnconsumedUserUpwardInput()).toBe(true);
    scroller.setRawScrollTop(3190);
    position.updateReading();
    expect(position.reading.current.kind).toBe("holding");
    expect(position.hasUnconsumedUserUpwardInput()).toBe(false);
    // 250ms 惯性手势窗口仍活跃，但本次独立用户输入已被消费。
    expect(position.hasActiveUserUpwardGesture()).toBe(true);
    expect(position.isWheelMomentumActive()).toBe(true);

    const anchorBeforeShrink =
      position.reading.current.kind === "holding" ? position.reading.current.anchor : undefined;
    expect(anchorBeforeShrink).toBeDefined();

    // 2. 随后内容收缩触发浏览器原生近底夹紧（scrollHeight: 4000 -> 3940, maxScrollTop: 3200 -> 3140, scrollTop 被原生夹到 3140）。
    const prevMax = scroller.scrollHeight - scroller.clientHeight; // 3200
    const prevTop = scroller.scrollTop; // 3190
    scroller.setRawScrollHeight(3940); // scrollTop 原生夹紧至 3140
    const curMax = scroller.scrollHeight - scroller.clientHeight; // 3140
    expect(scroller.scrollTop).toBe(3140);

    // 互斥断言 A：已消费手势窗口内的原生近底收缩夹紧必须判为 shrinkClamp，而非 user！
    const classifiedAfterConsumed = classifyScrollEvent({
      pending: undefined,
      owner: position.reading.current.owner,
      generation: position.reading.current.generation,
      curTop: scroller.scrollTop,
      curMaxScrollTop: curMax,
      prevTop,
      prevMaxScrollTop: prevMax,
      hasUserUpwardIntent: position.hasUnconsumedUserUpwardInput(),
    });
    expect(classifiedAfterConsumed.provenance).toBe("shrinkClamp");

    // 对应的 G8 残差吸收判定在 provenanceProven=true 下必须进入 absorb（零 scrollTop 回写）。
    const holdDecision = evaluateResidualHold({
      holding: true,
      wheelMomentumActive: true,
      ownerOrGenerationChanged: false,
      firstRunChanged: false,
      provenanceProven: true,
      displacementAboveReadingPoint: true,
      currentAnchorTop: 100,
      intendedAnchorTop: 110,
      firstMountedIndex: 5,
      layoutTopSpacerPx: 2000,
      holdOffset: 0,
      preFlushNativeTop: 3140,
      clientHeight: 800,
    });
    expect(holdDecision.action).toBe("absorb");

    // 真实 updateReading 消费该 shrinkClamp scroll 事件时，必须保留原 holding 锚点而不将其改写为用户上滚。
    position.updateReading();
    expect(position.reading.current.kind).toBe("holding");
    if (position.reading.current.kind === "holding") {
      expect(position.reading.current.anchor).toEqual(anchorBeforeShrink);
    }

    // 3. 互斥断言 B：若同帧存在新的未消费向上 wheel 输入（hasUnconsumedUserUpwardInput() === true）与收缩夹紧碰撞，
    // 必须判为 user 意图（不得被吞成 shrinkClamp），且残差吸收必须因归因模糊退回 fallback-reconcile。
    scroller.dispatch("wheel", { deltaY: -40, deltaMode: 0, preventDefault: () => {} });
    expect(position.hasUnconsumedUserUpwardInput()).toBe(true);
    const prevTop2 = scroller.scrollTop;
    const prevMax2 = scroller.scrollHeight - scroller.clientHeight;
    scroller.setRawScrollHeight(3900);
    const curMax2 = scroller.scrollHeight - scroller.clientHeight;

    const classifiedWithUnconsumed = classifyScrollEvent({
      pending: undefined,
      owner: position.reading.current.owner,
      generation: position.reading.current.generation,
      curTop: scroller.scrollTop,
      curMaxScrollTop: curMax2,
      prevTop: prevTop2,
      prevMaxScrollTop: prevMax2,
      hasUserUpwardIntent: position.hasUnconsumedUserUpwardInput(),
    });
    expect(classifiedWithUnconsumed.provenance).toBe("user");

    const ambiguousDecision = evaluateResidualHold({
      holding: true,
      wheelMomentumActive: true,
      ownerOrGenerationChanged: false,
      firstRunChanged: false,
      provenanceProven: false,
      displacementAboveReadingPoint: true,
      currentAnchorTop: 100,
      intendedAnchorTop: 110,
      firstMountedIndex: 5,
      layoutTopSpacerPx: 2000,
      holdOffset: 0,
      preFlushNativeTop: scroller.scrollTop,
      clientHeight: 800,
    });
    expect(ambiguousDecision.action).toBe("fallback-reconcile");
  });
});
