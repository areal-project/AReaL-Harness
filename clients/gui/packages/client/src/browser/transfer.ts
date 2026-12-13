import type { BrowserMethod, BrowserUpdated, LoopbackMethodMap } from "../protocol.js";
type Method = Extract<BrowserMethod, `browser.transfer.${string}`>;
export const transfer = {
  capability: "browserTransferV1",
  prefix: "browser.transfer.",
  validate(_params: LoopbackMethodMap[Method]["request"]["params"]): void {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
  event(_event: BrowserUpdated): void {},
};
