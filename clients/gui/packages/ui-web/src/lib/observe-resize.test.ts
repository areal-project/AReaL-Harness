import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { flushSyncSpy } = vi.hoisted(() => ({
  flushSyncSpy: vi.fn((fn: () => void) => fn()),
}));

vi.mock("react-dom", () => ({
  flushSync: flushSyncSpy,
}));

import { observeResize } from "./observe-resize.js";

describe("observeResize", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    flushSyncSpy.mockClear();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function installFakeResizeObserver() {
    const instances: Array<{
      callback: ResizeObserverCallback;
      observed: Array<{ target: Element; options?: ResizeObserverOptions }>;
      disconnected: boolean;
    }> = [];

    class FakeResizeObserver implements ResizeObserver {
      private record: (typeof instances)[number];
      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, observed: [], disconnected: false };
        instances.push(this.record);
      }
      observe(target: Element, options?: ResizeObserverOptions) {
        this.record.observed.push({ target, options });
      }
      unobserve() {}
      disconnect() {
        this.record.disconnected = true;
      }
    }

    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    return instances;
  }

  it("uses flushSync by default to preserve the pre-paint contract", () => {
    const instances = installFakeResizeObserver();
    const target = {} as Element;
    const calls: number[] = [];
    const stop = observeResize(target, () => {
      calls.push(1);
    });

    expect(instances).toHaveLength(1);
    expect(instances[0].observed).toEqual([{ target, options: undefined }]);

    instances[0].callback([], instances[0] as unknown as ResizeObserver);
    expect(calls).toEqual([1]);
    expect(flushSyncSpy).toHaveBeenCalledTimes(1);

    stop();
    expect(instances[0].disconnected).toBe(true);
  });

  it("bypasses flushSync when flush is 'none' and forwards ResizeObserverOptions cleanly", () => {
    const instances = installFakeResizeObserver();
    const targetA = { id: "a" } as unknown as Element;
    const targetB = { id: "b" } as unknown as Element;
    const calls: number[] = [];

    const stop = observeResize(
      [targetA, targetB],
      () => {
        calls.push(2);
      },
      { flush: "none", box: "border-box" },
    );

    expect(instances).toHaveLength(1);
    expect(instances[0].observed).toEqual([
      { target: targetA, options: { box: "border-box" } },
      { target: targetB, options: { box: "border-box" } },
    ]);

    instances[0].callback([], instances[0] as unknown as ResizeObserver);
    expect(calls).toEqual([2]);
    expect(flushSyncSpy).not.toHaveBeenCalled();

    stop();
    expect(instances[0].disconnected).toBe(true);
  });
});
