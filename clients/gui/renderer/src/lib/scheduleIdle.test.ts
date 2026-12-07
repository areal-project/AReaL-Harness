import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { scheduleIdleTask } from "./scheduleIdle.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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
