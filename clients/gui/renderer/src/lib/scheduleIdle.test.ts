import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { UseIdleTaskOptions } from "./scheduleIdle.js";

const hooks = vi.hoisted(() => ({
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refIdx: 0,
  effectIdx: 0,
  mounted: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.refs.clear();
    this.effects = [];
    this.refIdx = 0;
    this.effectIdx = 0;
    this.mounted = false;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useRef: (initial: unknown) => {
      if (!hooks.mounted) return react.useRef(initial);
      const index = hooks.refIdx++;
      if (!hooks.refs.has(index)) hooks.refs.set(index, { current: initial });
      return hooks.refs.get(index);
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      if (!hooks.mounted) return react.useEffect(fn, deps);
      const index = hooks.effectIdx++;
      const prev = hooks.effects[index];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn() || undefined;
        hooks.effects[index] = { deps, cleanup };
      }
    },
  };
});

import { scheduleIdleTask, useIdleTask } from "./scheduleIdle.js";

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderIdleTask(task: () => void, options?: UseIdleTaskOptions) {
  hooks.mounted = true;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  function Harness() {
    useIdleTask(task, options);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
}

describe("scheduleIdleTask", () => {
  it("uses requestIdleCallback when available and cancels cleanly", () => {
    let scheduled: IdleRequestCallback | undefined;
    let receivedOptions: IdleRequestOptions | undefined;
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("window", {
      requestIdleCallback: vi.fn((cb: IdleRequestCallback, opts?: IdleRequestOptions) => {
        scheduled = cb;
        receivedOptions = opts;
        return 42;
      }),
      cancelIdleCallback,
    });

    const task = vi.fn();
    const cancel = scheduleIdleTask(task, { timeoutMs: 800 });
    expect(receivedOptions).toEqual({ timeout: 800 });
    expect(task).not.toHaveBeenCalled();

    cancel();
    // 取消后重复取消幂等，且迟到的底层回调不会再执行任务。
    cancel();
    expect(cancelIdleCallback).toHaveBeenCalledTimes(1);
    expect(cancelIdleCallback).toHaveBeenCalledWith(42);
    scheduled?.({ didTimeout: false, timeRemaining: () => 50 });
    expect(task).not.toHaveBeenCalled();
  });

  it("omits timeout option when timeoutMs is explicitly 0", () => {
    const requestIdleCallback = vi.fn(() => 11);
    vi.stubGlobal("window", {
      requestIdleCallback,
      cancelIdleCallback: vi.fn(),
    });

    scheduleIdleTask(() => {}, { timeoutMs: 0 });
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function));
  });

  it("runs requestIdleCallback task once and ignores later cancel", () => {
    let scheduled: IdleRequestCallback | undefined;
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("window", {
      requestIdleCallback: vi.fn((cb: IdleRequestCallback) => {
        scheduled = cb;
        return 7;
      }),
      cancelIdleCallback,
    });

    const task = vi.fn();
    const cancel = scheduleIdleTask(task);
    scheduled?.({ didTimeout: true, timeRemaining: () => 0 });
    scheduled?.({ didTimeout: false, timeRemaining: () => 10 });
    cancel();

    expect(task).toHaveBeenCalledTimes(1);
    expect(cancelIdleCallback).not.toHaveBeenCalled();
  });

  it("falls back to setTimeout when requestIdleCallback is unavailable", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});

    const task = vi.fn();
    scheduleIdleTask(task);
    vi.advanceTimersByTime(149);
    expect(task).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("cancels fallback timer before it fires", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});

    const task = vi.fn();
    const cancel = scheduleIdleTask(task, { fallbackDelayMs: 200 });
    vi.advanceTimersByTime(100);
    cancel();
    vi.advanceTimersByTime(500);
    expect(task).not.toHaveBeenCalled();
  });
});

describe("useIdleTask", () => {
  it("schedules once on enable, ignores fresh inline closures on rerender, and cancels on unmount", () => {
    let scheduled: IdleRequestCallback | undefined;
    const requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      scheduled = cb;
      return 99;
    });
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("window", { requestIdleCallback, cancelIdleCallback });

    const calls: string[] = [];
    renderIdleTask(() => calls.push("v0"), { enabled: false });
    expect(requestIdleCallback).not.toHaveBeenCalled();

    renderIdleTask(() => calls.push("v1"), { enabled: true });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);

    // 生产组件每次重渲染都会传入新闭包，不应反复取消并重排空闲任务，且执行时应读到最新闭包。
    renderIdleTask(() => calls.push("v2"), { enabled: true });
    renderIdleTask(() => calls.push("v3"), { enabled: true });
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(cancelIdleCallback).not.toHaveBeenCalled();

    scheduled?.({ didTimeout: false, timeRemaining: () => 50 });
    expect(calls).toEqual(["v3"]);

    // 卸载前若尚未执行，应取消并且迟到回调不得运行。
    hooks.reset();
    renderIdleTask(() => calls.push("unmounted"), { enabled: true });
    expect(requestIdleCallback).toHaveBeenCalledTimes(2);
    hooks.reset();
    expect(cancelIdleCallback).toHaveBeenCalledWith(99);
    scheduled?.({ didTimeout: false, timeRemaining: () => 50 });
    expect(calls).toEqual(["v3"]);
  });
});
