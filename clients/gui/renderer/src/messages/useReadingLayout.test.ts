import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { useConversationHistory } from "../ConversationHistory.js";
import type { Data } from "../services.js";

const hooks = vi.hoisted(() => ({
  resize: () => {},
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  layouts: [] as Array<() => void>,
  refIdx: 0,
  effectIdx: 0,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.refs.clear();
    this.effects = [];
    this.layouts = [];
    this.refIdx = 0;
    this.effectIdx = 0;
  },
  beginRender() {
    this.refIdx = 0;
    this.effectIdx = 0;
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
        // React 先清理所有旧布局副作用，再执行新布局，避免旧会话清理覆盖新阅读状态。
        hooks.layouts.push(() => {
          const cleanup = fn() || undefined;
          hooks.effects[idx] = { deps, cleanup };
        });
      }
    },
  };
});

vi.mock("@areal/ui-web/observe-resize", () => ({
  observeResize: (_targets: unknown, callback: () => void) => {
    hooks.resize = callback;
    return () => {
      hooks.resize = () => {};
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
      const offset = mock.anchorDocTop - mock.scrollTop;
      return {
        turnId: "turn-0",
        itemId: "item-0",
        blockIndex: 0,
        offset,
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
    },
    positionTurnStart: () => "placed",
  };
});

import { readingViews } from "../readingViews.js";
import { useReadingPosition } from "./useReadingPosition.js";
import { useReadingLayout, type VirtualReadingOptions } from "./useReadingLayout.js";

type Listener = (event: unknown) => void;

type MockScroller = {
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  anchorDocTop: number;
  writes: Array<{ before: number; after: number; delta: number }>;
  listeners: Map<string, Listener[]>;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  addEventListener: (type: string, cb: Listener) => void;
  removeEventListener: (type: string, cb: Listener) => void;
  querySelector: (selector: string) => unknown;
  querySelectorAll: () => unknown[];
  getBoundingClientRect: () => DOMRect;
  contains: () => boolean;
  setRawScrollTop: (value: number) => void;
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
  const writes: Array<{ before: number; after: number; delta: number }> = [];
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
    },
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(value: number) {
      const before = _scrollTop;
      const maxTop = Math.max(0, _scrollHeight - scroller.clientHeight);
      const next = Math.max(0, Math.min(maxTop, value));
      _scrollTop = next;
      writes.push({ before, after: next, delta: next - before });
    },
    setRawScrollTop(value: number) {
      const maxTop = Math.max(0, _scrollHeight - scroller.clientHeight);
      _scrollTop = Math.max(0, Math.min(maxTop, value));
    },
    anchorDocTop: initial.anchorDocTop ?? 3000,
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
    return [];
  }
}

describe("useReadingLayout streaming upward scroll and scrollbar grab regressions", () => {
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

  function mountReadingPair(
    scroller: MockScroller,
    owner: string,
    reflow?: VirtualReadingOptions["widthReflow"],
    initial?: "decision" | "tool" | "turnStart",
  ) {
    const history = {
      generation: "gen-1",
      retain: vi.fn().mockResolvedValue(undefined),
      ensure: vi.fn().mockResolvedValue("ready"),
    } as unknown as ReturnType<typeof useConversationHistory>;
    const spacer = {
      style: { height: "0px" },
      get offsetHeight() {
        return Number.parseFloat(spacer.style.height);
      },
    } as unknown as HTMLDivElement;

    const makeThread = (streamTick: number): Data => ({
      id: "thread-1",
      status: "active",
      turns: [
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
    function RenderReadingHarness(
      streamTick: number,
      tool: boolean | "concurrent" = false,
      awaitingApproval = false,
      nextOwner = owner,
      turnId = "turn-1",
    ) {
      const thread = makeThread(streamTick);
      thread.turns[1].id = turnId;
      if (tool)
        thread.turns[1].items.splice(tool === "concurrent" ? 1 : 2, 0, {
          type: "dynamicToolCall",
          status: "inProgress",
          id: "new-tool",
        });
      if (initial === "turnStart") thread.turns.shift();
      hooks.beginRender();
      position = useReadingPosition(nextOwner, history, turnId);
      position.container.current = scroller as unknown as HTMLDivElement;
      position.responseSpace.current = spacer;
      useReadingLayout(
        nextOwner,
        false,
        !!reflow,
        thread,
        thread,
        history,
        position,
        undefined,
        reflow ? { widthReflow: reflow } : undefined,
        awaitingApproval,
      );
      for (const layout of hooks.layouts.splice(0)) layout();
      return position;
    }

    RenderReadingHarness(0, initial === "tool", initial === "decision" || initial === "turnStart");
    return { render: RenderReadingHarness, getPosition: () => position, history };
  }

  it("holds an in-progress tool followed by concurrent commentary", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1200, scrollTop: 600 });
    const { render } = mountReadingPair(scroller, "concurrent");
    scroller.scrollHeight += 32;
    render(0, "concurrent");
    hooks.resize();
    expect(scroller.scrollTop).toBe(600);
  });
  it.each(["decision", "tool"] as const)(
    "lands at the tail on cold mount with an existing %s, then holds the reading line",
    (initial) => {
      const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1340, scrollTop: 0 });
      const { getPosition } = mountReadingPair(scroller, "cold", undefined, initial);
      expect(scroller.scrollTop).toBe(740);
      scroller.clientHeight -= 140;
      hooks.resize();
      expect(scroller.scrollTop).toBe(740);
      expect(getPosition().reading.current.kind).toBe("following");
    },
  );

  it("lands at the new owner's tail before holding through decision growth and refresh", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1200, scrollTop: 600 });
    const { render, history, getPosition } = mountReadingPair(scroller, "old");
    scroller.scrollHeight += 140;
    render(0, false, true, "new");
    expect(scroller.scrollTop).toBe(740);
    scroller.clientHeight -= 140;
    hooks.resize();
    expect(scroller.scrollTop).toBe(740);
    history.generation = "gen-2";
    render(1, false, true, "new");
    expect(scroller.scrollTop).toBe(740);
    expect(getPosition().reading.current.kind).toBe("following");
  });

  it("keeps a remembered position during history restore even with an existing decision", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1340 });
    readingViews.set("saved", {
      top: 275,
      following: false,
      atTail: false,
      anchor: { turnId: "older", itemId: "earlier", blockIndex: 0, offset: 20 },
    });
    const { getPosition } = mountReadingPair(scroller, "saved", undefined, "decision");
    expect(getPosition().reading.current.kind).toBe("restoring");
    expect(scroller.scrollTop).toBe(275);
  });

  it("leaves the first turn start target in charge on entry", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1340 });
    scroller.querySelectorAll = () => [
      { dataset: { turnId: "turn-1" }, querySelector: () => ({}) },
    ];
    readingViews.set("fresh", {
      top: 0,
      following: true,
      atTail: true,
      pendingTurnStart: { owner: "fresh" },
    });
    const { getPosition } = mountReadingPair(scroller, "fresh", undefined, "turnStart");
    expect(getPosition().reading.current).toMatchObject({
      kind: "following",
      target: { kind: "turnStart", turnId: "turn-1" },
    });
    expect(scroller.writes).toEqual([]);
  });

  it("discards stale response space on a new turn while holding", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1400 });
    const { render, getPosition } = mountReadingPair(scroller, "response");
    scroller.setRawScrollTop(400);
    getPosition().updateReading();
    const spacer = getPosition().responseSpace.current!;
    spacer.style.height = "90px";
    render(1, false, false, "response", "turn-2");
    hooks.resize();
    expect(spacer.style.height).toBe("0px");
  });
  it("reclaims only the outstanding reflow deficit as content grows", () => {
    let active = false;
    const reflow = {
      cancel: vi.fn(),
      captureProactive: vi.fn(),
      observeWidth: () => active,
      isActive: () => active,
      getAnchor: () => ({ kind: "block-fallback", paragraph: true }),
      reconcile: (_el: HTMLElement, write: (v: number) => void) => {
        write(920);
        return true;
      },
    } as unknown as NonNullable<VirtualReadingOptions["widthReflow"]>;
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1400 });
    const { getPosition } = mountReadingPair(scroller, "resize", reflow);
    scroller.setRawScrollTop(400);
    getPosition().updateReading();
    const spacer = getPosition().responseSpace.current!;
    active = true;
    hooks.resize();
    expect(spacer.style.height).toBe("120px");
    active = false;
    scroller.scrollHeight = 1400 + spacer.offsetHeight + 50;
    hooks.resize();
    expect(spacer.style.height).toBe("70px");
    scroller.scrollHeight = 1400 + spacer.offsetHeight + 150;
    hooks.resize();
    expect(spacer.style.height).toBe("0px");
  });

  it("holds the reading line through tool admission and approval, then follows new content", () => {
    const scroller = createMockScroller({
      clientHeight: 630,
      scrollHeight: 1234,
      scrollTop: 604,
      anchorDocTop: 810,
    });
    const { render, getPosition } = mountReadingPair(scroller, "owner-approval");
    const line = () => scroller.anchorDocTop - scroller.scrollTop;
    scroller.scrollHeight += 41;
    render(0, true);
    hooks.resize();
    expect(line()).toBe(206);
    scroller.scrollHeight -= 41;
    scroller.clientHeight -= 173;
    render(0, true, true);
    hooks.resize();
    expect(line()).toBe(206);
    expect(getPosition().reading.current.kind).toBe("following");
    scroller.clientHeight += 173;
    scroller.scrollHeight += 87;
    render(1);
    hooks.resize();
    expect(scroller.scrollTop).toBe(691);
  });

  it("follows measured height immediately after a cached tool survives a history refresh", () => {
    const scroller = createMockScroller({ clientHeight: 600, scrollHeight: 1200, scrollTop: 600 });
    const { render, history } = mountReadingPair(scroller, "old");
    render(0, true, false, "cached");
    history.generation = "fresh";
    render(1, true, false, "cached");
    scroller.scrollHeight += 96;
    hooks.resize();
    expect(scroller.scrollTop).toBe(696);
  });

  it("resumes following an ordinary tool without waiting for another update", () => {
    vi.useFakeTimers();
    try {
      const scroller = createMockScroller({
        clientHeight: 630,
        scrollHeight: 1234,
        scrollTop: 604,
        anchorDocTop: 810,
      });
      const { render } = mountReadingPair(scroller, "owner-running-tool");
      scroller.scrollHeight += 41;
      render(0, true);
      hooks.resize();
      expect(scroller.scrollTop).toBe(604);
      vi.advanceTimersByTime(200);
      expect(scroller.scrollTop).toBe(645);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps upward wheel gesture unconsumed before scrollTop moves and prevents reverse pull-back on streaming commit", () => {
    const scroller = createMockScroller({
      clientWidth: 1000,
      clientHeight: 800,
      scrollHeight: 4000,
      scrollTop: 3200,
      anchorDocTop: 2950,
    });
    const { render, getPosition } = mountReadingPair(scroller, "owner-wheel");
    const position = getPosition();

    // 模拟真实 useOlderHistory.requestOlderFromInput 在 wheel 捕获期同步调用 updateReading({ fromUserGesture: "up" })。
    position.paginationHandlers.current.requestOlderFromInput = () => {
      position.updateReading({ fromUserGesture: "up" });
    };

    // 先向上滚离底部进入 holding 并稳定在 2800px。
    scroller.setRawScrollTop(2800);
    position.updateReading();
    expect(position.reading.current.kind).toBe("holding");

    scroller.writes.length = 0;

    // 1. 派发向上 wheel 事件（此时浏览器尚未移动 scrollTop，仍为 2800）。
    scroller.dispatch("wheel", {
      deltaY: -100,
      deltaMode: 0,
      preventDefault: () => {},
    });

    // 关键回归断言：wheel 捕获期 scrollTop 尚未变化时，不得提前消费向上手势！
    expect(position.hasUnconsumedUserUpwardInput()).toBe(true);

    // 2. 浏览器随后应用滚轮位移（2800 -> 2700），在异步 scroll 事件尚未触发前，Turn 1 流式增量触发 React 提交。
    scroller.setRawScrollTop(2700);
    scroller.scrollHeight = 4120;
    render(1);

    // 不得反向拉回 2800！
    expect(scroller.scrollTop).toBe(2700);
    expect(scroller.writes.filter((w) => w.delta > 2)).toEqual([]);

    // 3. 多帧惯性滚轮保护：即便第 1 帧已经消费了 inputSeq，惯性窗口内第 2 帧继续上移并与流式提交碰撞时也不得反向拉回。
    position.updateReading();
    expect(position.hasUnconsumedUserUpwardInput()).toBe(false);
    expect(position.isWheelMomentumActive()).toBe(true);
    expect(position.hasActiveUserUpwardGesture()).toBe(true);

    scroller.writes.length = 0;
    scroller.setRawScrollTop(2620);
    scroller.scrollHeight = 4240;
    render(2);

    expect(scroller.scrollTop).toBe(2620);
    expect(scroller.writes.filter((w) => w.delta > 2)).toEqual([]);
  });

  it.each([-80, 80])("applies a %ipx wheel movement once across successive resizes", (deltaY) => {
    const scroller = createMockScroller({ anchorDocTop: 2900 });
    const { getPosition } = mountReadingPair(scroller, "owner-wheel-resize");
    const position = getPosition();
    scroller.setRawScrollTop(2800);
    position.updateReading();
    scroller.writes.length = 0;

    // 文字重排后段落锚点已过时。若尺寸回调早于原生滚轮位移，不能拉回旧段落或提前消费输入。
    scroller.anchorDocTop += 36;
    scroller.dispatch("wheel", { deltaY, deltaMode: 0 });
    scroller.clientWidth = 1020;
    hooks.resize();
    expect(scroller.scrollTop).toBe(2800);

    // 下一帧 scroll 先于尺寸对账，须保留滚轮位移。
    scroller.clientWidth = 1040;
    scroller.setRawScrollTop(2800 + deltaY);
    position.updateReading();
    hooks.resize();
    expect(scroller.scrollTop).toBe(2800 + deltaY);
    expect(scroller.writes).toEqual([]);

    // 同一个惯性窗口内继续改变宽度，正文换行必须仍能恢复锚点。
    expect(position.isWheelMomentumActive()).toBe(true);
    scroller.clientWidth = 840;
    scroller.anchorDocTop += 1060;
    scroller.scrollHeight += 1060;
    hooks.resize();
    expect(scroller.scrollTop).toBe(2800 + deltaY + 1060);
  });

  it("detaches immediately to holding when grabbing the scrollbar thumb at the tail while streaming", () => {
    const scroller = createMockScroller({
      clientWidth: 1000,
      clientHeight: 800,
      scrollHeight: 4000,
      scrollTop: 3200,
      anchorDocTop: 3300,
    });
    const { render, getPosition } = mountReadingPair(scroller, "owner-scrollbar");
    const position = getPosition();

    expect(position.reading.current.kind).toBe("following");
    scroller.writes.length = 0;

    // 在贴底状态下按住右侧滚动条滑块（clientX >= rect.right - 16）。
    scroller.dispatch("pointerdown", {
      pointerType: "mouse",
      clientX: 994,
    });

    // 必须立刻脱离 following 进入 holding。
    expect(position.reading.current.kind).toBe("holding");

    // 随后的流式 Turn 1 高度增长不得触发 scrollToTail 把滑块拉回底部。
    scroller.scrollHeight = 4280;
    render(1);

    expect(scroller.scrollTop).toBe(3200);
    expect(scroller.writes).toEqual([]);
  });
});
