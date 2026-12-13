import type { FeatureContext } from "./context.js";
export const annotation = {
  prefix: "browser.annotation.",
  enabled: false,
  async handle(_context: FeatureContext): Promise<Record<string, unknown>> {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
};
