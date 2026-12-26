import { describe, expect, it } from "vite-plus/test";
import {
  STOP_LANDED_CLICK_GUARD_MS,
  isPostStopGuardedClick,
  isRepeatedSendClick,
} from "./useSendClickGuard.js";

describe("Send → Stop", () => {
  const send = { timeStamp: 100, detail: 1, clientX: 60, clientY: 70 };
  it("recognizes a double click even when replacing the button resets the count", () => {
    expect(isRepeatedSendClick(send, { ...send, detail: 2, timeStamp: 450 })).toBe(true);
    expect(isRepeatedSendClick(send, { ...send, timeStamp: 231, clientX: 62 })).toBe(true);
  });
  it("lets keyboard activation, a moved pointer and independent clicks through", () => {
    expect(isRepeatedSendClick(send, { ...send, detail: 0 })).toBe(false);
    expect(isRepeatedSendClick({ ...send, detail: 0 }, send)).toBe(false);
    expect(isRepeatedSendClick(send, { ...send, clientX: 68 })).toBe(false);
    expect(isRepeatedSendClick(send, { ...send, timeStamp: 351 })).toBe(false);
    expect(isRepeatedSendClick(send, { ...send, detail: 2, timeStamp: 601 })).toBe(false);
  });
  it("enforces the 500ms post-Stop click guard regardless of click detail", () => {
    expect(STOP_LANDED_CLICK_GUARD_MS).toBe(500);
    const stop = { timeStamp: 1000, detail: 1, clientX: 80, clientY: 80 };
    expect(isPostStopGuardedClick(stop, { ...stop, timeStamp: 1200 })).toBe(true);
    expect(isPostStopGuardedClick(stop, { ...stop, timeStamp: 1500 })).toBe(true);
    expect(isPostStopGuardedClick(stop, { ...stop, timeStamp: 1501 })).toBe(false);
    // 异步停机超过 500ms 才落地切出 Continue 时，保护窗从落地时刻起算 500ms。
    const delayedStop = { ...stop, landedAt: 2300 };
    expect(isPostStopGuardedClick(delayedStop, { ...stop, timeStamp: 2450 })).toBe(true);
    expect(isPostStopGuardedClick(delayedStop, { ...stop, timeStamp: 2800 })).toBe(true);
    expect(isPostStopGuardedClick(delayedStop, { ...stop, timeStamp: 2801 })).toBe(false);
  });
});
