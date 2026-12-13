import type { BrowserMethod, BrowserUpdated, LoopbackMethodMap } from "../protocol.js";
type Method = Extract<BrowserMethod, `browser.profile.${string}`>;
export const profile = {
  capability: "browserProfileV1",
  prefix: "browser.profile.",
  validate(_params: LoopbackMethodMap[Method]["request"]["params"]): void {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
  event(_event: BrowserUpdated): void {},
};
