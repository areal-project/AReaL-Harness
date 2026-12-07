import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PlatformServices } from "../services.js";

const hooks = vi.hoisted(() => ({
  states: new Map<number, unknown>(),
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  stateIdx: 0,
  refIdx: 0,
  effectIdx: 0,
  mounted: false,
  dirty: false,
  reset() {
    for (const effect of this.effects) effect.cleanup?.();
    this.states.clear();
    this.refs.clear();
    this.effects = [];
    this.stateIdx = 0;
    this.refIdx = 0;
    this.effectIdx = 0;
    this.mounted = false;
    this.dirty = false;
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
        if (!Object.is(prev, resolved)) {
          hooks.states.set(index, resolved);
          hooks.dirty = true;
        }
      };
      return [hooks.states.get(index), setState];
    },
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

vi.mock("./startupTiming.js", () => ({ markRendererStartup: vi.fn() }));

import { useStartupPresentation } from "./useStartupPresentation.js";

afterEach(() => {
  hooks.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderPresentation(
  gate: Parameters<typeof useStartupPresentation>[1],
  options?: Parameters<typeof useStartupPresentation>[4],
) {
  hooks.mounted = true;
  let result!: ReturnType<typeof useStartupPresentation>;
  // 模拟状态变更触发的连续重渲染，直到本轮 effect 稳定。
  for (let pass = 0; pass < 4; pass++) {
    hooks.dirty = false;
    hooks.stateIdx = 0;
    hooks.refIdx = 0;
    hooks.effectIdx = 0;
    function Harness() {
      result = useStartupPresentation(
        {} as PlatformServices,
        gate,
        undefined,
        { projectId: "p1", threadId: "t1", connectionGeneration: 1 },
        options,
      );
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    if (!hooks.dirty) break;
  }
  return result;
}

describe("useStartupPresentation", () => {
  it("runs onInitialReleased once after initial release and disposes on unmount", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    const cleanup = vi.fn();
    const onInitialReleased = vi.fn(() => cleanup);

    const pending = renderPresentation(
      {
        themeReady: false,
        startupReady: false,
        restorationFailed: false,
        projectFailureReady: false,
      },
      { onInitialReleased },
    );
    expect(pending.initialReleased).toBe(false);
    expect(onInitialReleased).not.toHaveBeenCalled();

    const ready = renderPresentation(
      {
        themeReady: false,
        startupReady: true,
        restorationFailed: false,
        projectFailureReady: false,
      },
      { onInitialReleased },
    );
    expect(ready.initialReleased).toBe(true);
    expect(onInitialReleased).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();

    // 后续重渲染不再重复触发 onInitialReleased。
    renderPresentation(
      {
        themeReady: false,
        startupReady: true,
        restorationFailed: false,
        projectFailureReady: true,
      },
      { onInitialReleased },
    );
    expect(onInitialReleased).toHaveBeenCalledTimes(1);

    hooks.reset();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
