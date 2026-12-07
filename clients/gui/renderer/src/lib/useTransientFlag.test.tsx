import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { TransientFlagHandle, TransientValueHandle } from "./useTransientFlag.js";

const hooks = vi.hoisted(() => ({
  states: new Map<number, unknown>(),
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  stateIdx: 0,
  refIdx: 0,
  effectIdx: 0,
  mounted: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.states.clear();
    this.refs.clear();
    this.effects = [];
    this.stateIdx = 0;
    this.refIdx = 0;
    this.effectIdx = 0;
    this.mounted = false;
  },
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      if (!hooks.mounted) return react.useState(initial);
      const index = hooks.stateIdx++;
      if (!hooks.states.has(index)) {
        hooks.states.set(
          index,
          typeof initial === "function" ? (initial as () => unknown)() : initial,
        );
      }
      const setState = (next: unknown) => {
        const prev = hooks.states.get(index);
        const resolved =
          typeof next === "function" ? (next as (value: unknown) => unknown)(prev) : next;
        hooks.states.set(index, resolved);
      };
      return [hooks.states.get(index), setState];
    },
    useRef: (initial: unknown) => {
      if (!hooks.mounted) return react.useRef(initial);
      const index = hooks.refIdx++;
      if (!hooks.refs.has(index)) hooks.refs.set(index, { current: initial });
      return hooks.refs.get(index);
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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

import { useTransientFlag, useTransientValue } from "./useTransientFlag.js";

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
});

function renderValue(durationMs?: number): TransientValueHandle<string> {
  hooks.mounted = true;
  hooks.stateIdx = 0;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  let handle!: TransientValueHandle<string>;
  function Harness() {
    handle = useTransientValue<string>(durationMs);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return handle;
}

function renderFlag(durationMs?: number): TransientFlagHandle {
  hooks.mounted = true;
  hooks.stateIdx = 0;
  hooks.refIdx = 0;
  hooks.effectIdx = 0;
  let handle!: TransientFlagHandle;
  function Harness() {
    handle = useTransientFlag(durationMs);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return handle;
}

describe("useTransientValue", () => {
  it("resets timer on repeated trigger and clears after duration", () => {
    vi.useFakeTimers();
    let handle = renderValue(1500);
    expect(handle.value).toBeNull();

    handle.trigger("first");
    handle = renderValue(1500);
    expect(handle.value).toBe("first");

    vi.advanceTimersByTime(1000);
    handle.trigger("second");
    handle = renderValue(1500);
    expect(handle.value).toBe("second");

    // 原先 first 的 1500ms 到达时，不得误清除 second。
    vi.advanceTimersByTime(1000);
    handle = renderValue(1500);
    expect(handle.value).toBe("second");

    vi.advanceTimersByTime(500);
    handle = renderValue(1500);
    expect(handle.value).toBeNull();
  });

  it("ignores triggers after unmount and cancels pending timer", () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const handle = renderValue(1500);
    handle.trigger("key");

    hooks.reset();
    expect(clearSpy).toHaveBeenCalled();

    // 卸载后的异步回调（如 clipboard.writeText().then）不得再创建新定时器。
    const timerCountBefore = vi.getTimerCount();
    handle.trigger("late");
    expect(vi.getTimerCount()).toBe(timerCountBefore);
  });
});

describe("useTransientFlag", () => {
  it("activates and resets automatically or via clear", () => {
    vi.useFakeTimers();
    let handle = renderFlag(500);
    expect(handle.active).toBe(false);

    handle.trigger();
    handle = renderFlag(500);
    expect(handle.active).toBe(true);

    handle.clear();
    handle = renderFlag(500);
    expect(handle.active).toBe(false);

    handle.trigger(300);
    handle = renderFlag(500);
    expect(handle.active).toBe(true);
    vi.advanceTimersByTime(300);
    handle = renderFlag(500);
    expect(handle.active).toBe(false);
  });
});
