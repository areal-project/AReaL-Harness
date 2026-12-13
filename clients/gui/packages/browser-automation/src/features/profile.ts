import type { FeatureContext } from "./context.js";
export const profile = {
  prefix: "browser.profile.",
  enabled: false,
  async handle(_context: FeatureContext): Promise<Record<string, unknown>> {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
};
