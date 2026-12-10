import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const storeRuntime = vi.hoisted(() => ({
  unsubscribe: null as (() => void) | null,
  subscribeFn: null as ((onStoreChange: () => void) => () => void) | null,
  getSnapshotFn: null as (() => number) | null,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
    ) {
      storeRuntime.subscribeFn = subscribe;
      storeRuntime.getSnapshotFn = getSnapshot as () => number;
      return getSnapshot();
    },
  };
});

import { formatRelativeTimestamp, normalizeTimestampMs, useMinuteTick } from "./useMinuteTick.js";

afterEach(() => {
  storeRuntime.unsubscribe?.();
  storeRuntime.unsubscribe = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useMinuteTick & timestamp normalization (PR-S2)", () => {
  it("normalizes Unix seconds (Core updated_at) and JS milliseconds identically", () => {
    expect(normalizeTimestampMs(1700000000)).toBe(1700000000000);
    expect(normalizeTimestampMs(1700000000000)).toBe(1700000000000);
    expect(normalizeTimestampMs(0)).toBe(0);
    expect(normalizeTimestampMs(undefined)).toBe(0);

    const nowMs = 1700000000000 + 5 * 60_000;
    expect(formatRelativeTimestamp(1700000000, nowMs, "zh-CN")).toBe("5m");
    expect(formatRelativeTimestamp(1700000000000, nowMs, "zh-CN")).toBe("5m");
    expect(formatRelativeTimestamp(1700000000, nowMs, "en")).toBe("5m");
    expect(formatRelativeTimestamp(1700000000000, nowMs, "en")).toBe("5m");
  });

  it("formats compact minute/hour/day/date buckets in zh-CN and en", () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    expect(formatRelativeTimestamp(now - 20_000, now, "zh-CN")).toBe("刚刚");
    expect(formatRelativeTimestamp(now - 20_000, now, "en")).toBe("now");
    expect(formatRelativeTimestamp(now - 14 * 60_000, now, "zh-CN")).toBe("14m");
    expect(formatRelativeTimestamp(now - 3 * 3600_000, now, "en")).toBe("3h");
    expect(formatRelativeTimestamp(now - 2 * 86400_000, now, "zh-CN")).toBe("2d");
    expect(formatRelativeTimestamp(now - 10 * 86400_000, now, "en").length).toBeGreaterThan(0);
  });

  it("ticks every 60s via a single shared timer, pauses on document hidden, and resyncs on visible", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T10:00:00.000Z"));

    const docListeners = new Map<string, Set<() => void>>();
    let visibilityState: "visible" | "hidden" = "visible";
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, fn: () => void) {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    });

    useMinuteTick();
    const onChange = vi.fn();
    storeRuntime.unsubscribe = storeRuntime.subscribeFn!(onChange);
    const initialSnap = storeRuntime.getSnapshotFn!();

    vi.advanceTimersByTime(60_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(storeRuntime.getSnapshotFn!()).toBe(initialSnap + 60_000);

    // Switch to hidden -> timer pauses, zero ticks during hidden period.
    visibilityState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    vi.advanceTimersByTime(5 * 60_000);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Return to visible -> immediately resyncs timestamp and resumes ticking.
    visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(storeRuntime.getSnapshotFn!()).toBe(initialSnap + 6 * 60_000);

    vi.advanceTimersByTime(60_000);
    expect(onChange).toHaveBeenCalledTimes(3);
  });
});
