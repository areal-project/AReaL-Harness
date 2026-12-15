import { describe, expect, it } from "vite-plus/test";
import { isRepeatedSendClick } from "./useSendClickGuard.js";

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
});
