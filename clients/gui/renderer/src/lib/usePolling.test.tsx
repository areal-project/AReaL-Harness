import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PollingOptions } from "./usePolling.js";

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

import { usePolling } from "./usePolling.js";

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
});

function renderPolling(
  task: (signal: AbortSignal) => void | Promise<void>,
  options: PollingOptions,
) {
  hooks.mounted = true;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  function Harness() {
    usePolling(task, options);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
}

describe("usePolling", () => {
  it("runs serially after each async completion and stops cleanly on unmount", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let releaseFirst!: () => void;
    let call = 0;
    const onStop = vi.fn();
    const task = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      call++;
      if (call === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    renderPolling(task, { intervalMs: 2000, onStop });
    expect(task).toHaveBeenCalledTimes(1);

    // 首轮尚未结束时，不会重叠启动第二轮。
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(1);

    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1999);
    expect(task).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(false);

    hooks.reset();
    expect(signals[0]?.aborted).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10000);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("supports immediate: false, error continuation, and restartKey", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onStop = vi.fn();
    let shouldFail = true;
    const task = vi.fn(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient");
      }
    });

    renderPolling(task, {
      intervalMs: 1000,
      immediate: false,
      restartKey: "a",
      onError,
      onStop,
    });
    expect(task).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(task).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // 单次异常不终止后续轮询。
    await vi.advanceTimersByTimeAsync(1000);
    expect(task).toHaveBeenCalledTimes(2);

    // 切换 restartKey 触发旧轮询停止并重新调度。
    renderPolling(task, {
      intervalMs: 1000,
      immediate: true,
      restartKey: "b",
      onError,
      onStop,
    });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it("does not run when enabled is false", async () => {
    vi.useFakeTimers();
    const task = vi.fn();
    renderPolling(task, { intervalMs: 500, enabled: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect(task).not.toHaveBeenCalled();
  });

  it("does not restart polling when rerendered with a fresh inline closure", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const onStop = vi.fn();

    renderPolling(
      () => {
        calls.push("v1");
      },
      { intervalMs: 1000, onStop },
    );
    expect(calls).toEqual(["v1"]);

    // 重渲染传入新闭包时，既不提前重启也不触发 onStop，下一轮应执行最新闭包。
    renderPolling(
      () => {
        calls.push("v2");
      },
      { intervalMs: 1000, onStop },
    );
    expect(onStop).not.toHaveBeenCalled();
    expect(calls).toEqual(["v1"]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(["v1", "v2"]);
  });
});
