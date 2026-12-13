import type { FeatureContext } from "./context.js";
export const transfer = {
  prefix: "browser.transfer.",
  enabled: false,
  async handle(_context: FeatureContext): Promise<Record<string, unknown>> {
    throw Error("CAPABILITY_UNAVAILABLE");
  },
};
