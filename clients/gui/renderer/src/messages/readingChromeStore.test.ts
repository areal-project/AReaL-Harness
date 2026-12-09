import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  ReadingChromeStore,
  createReadingChromeStore,
  useReadingChrome,
} from "./readingChromeStore.js";

describe("ReadingChromeStore", () => {
  it("emits notifications and allocates a new snapshot ONLY when a boolean flips", () => {
    const store = createReadingChromeStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    const initial = store.getSnapshot();
    expect(initial).toEqual({ readingHistory: false, overflowBelow: false });

    // No-op updates return false, preserve referential identity, and do not notify.
    expect(store.update({ readingHistory: false, overflowBelow: false })).toBe(false);
    expect(store.setReadingHistory(false)).toBe(false);
    expect(store.setOverflowBelow(false)).toBe(false);
    expect(store.getSnapshot()).toBe(initial);
    expect(listener).toHaveBeenCalledTimes(0);

    // Flipping readingHistory notifies once.
    expect(store.setReadingHistory(true)).toBe(true);
    const second = store.getSnapshot();
    expect(second).toEqual({ readingHistory: true, overflowBelow: false });
    expect(second).not.toBe(initial);
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeated same value does not notify.
    expect(store.setReadingHistory(true)).toBe(false);
    expect(store.getSnapshot()).toBe(second);
    expect(listener).toHaveBeenCalledTimes(1);

    // Flipping overflowBelow notifies once.
    expect(store.setOverflowBelow(true)).toBe(true);
    expect(store.getSnapshot()).toEqual({ readingHistory: true, overflowBelow: true });
    expect(listener).toHaveBeenCalledTimes(2);

    // Resetting flips both booleans in a single atomic notification.
    expect(store.reset()).toBe(true);
    expect(store.getSnapshot()).toEqual({ readingHistory: false, overflowBelow: false });
    expect(listener).toHaveBeenCalledTimes(3);

    // Resetting when already false is a no-op.
    expect(store.reset()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    expect(store.setReadingHistory(true)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("integrates with useSyncExternalStore via useReadingChrome", () => {
    const store = new ReadingChromeStore({ readingHistory: true, overflowBelow: false });
    function ChromeProbe() {
      const state = useReadingChrome(store);
      return createElement("span", null, `${state.readingHistory}:${state.overflowBelow}`);
    }
    expect(renderToStaticMarkup(createElement(ChromeProbe))).toContain("true:false");
  });
});
