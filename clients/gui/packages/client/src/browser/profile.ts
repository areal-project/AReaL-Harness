import type { BrowserMethod, BrowserUpdated, LoopbackMethodMap } from "../protocol.js";
type Method = Extract<BrowserMethod, `browser.profile.${string}`>;
export const profile = {
  capability: "browserProfileV1",
  prefix: "browser.profile.",
  validate(params: LoopbackMethodMap[Method]["request"]["params"]): void {
    if (params.op === "importChrome") throw Error("importChrome retired");
    if ("fence" in params) {
      if (
        !params.fence.page.pageId ||
        !Number.isSafeInteger(params.fence.controlEpoch) ||
        Object.keys(params).length !== 2
      )
        throw Error("Invalid browser page");
    } else if (
      !params.projectId ||
      !params.serviceGeneration ||
      (params.op !== "status" &&
        (!params.profileId ||
          !Number.isSafeInteger(params.expectedProfileGeneration) ||
          params.expectedProfileGeneration < 1))
    ) {
      throw Error("Invalid profile target");
    }
  },
  event(_event: BrowserUpdated): void {},
};
