import type { BrowserMethod, BrowserUpdated, LoopbackMethodMap } from "../protocol.js";
type Method = Extract<BrowserMethod, `browser.annotation.${string}`>;
export const annotation = {
  capability: "browserAnnotationV1",
  prefix: "browser.annotation.",
  validate(_params: LoopbackMethodMap[Method]["request"]["params"]): void {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
  event(_event: BrowserUpdated): void {},
};
