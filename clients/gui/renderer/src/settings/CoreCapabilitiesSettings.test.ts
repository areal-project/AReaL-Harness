import { expect, it } from "vite-plus/test";
import { runtimeUsage } from "./CoreCapabilitiesSettings.js";

it("shows all counters from a single matching runtime sample, including zero usage", () => {
  const sample = {
    runtimeEpoch: "a",
    outputBytes: { used: 0, limit: 134217728 },
    operations: { used: 8, limit: 4096 },
    scopes: { used: 2, limit: 256 },
  };
  expect(runtimeUsage(sample, "a")).toEqual({
    epoch: "a",
    rows: [
      { metric: "outputBytes", ...sample.outputBytes },
      { metric: "operations", ...sample.operations },
      { metric: "scopes", ...sample.scopes },
    ],
  });
  expect(runtimeUsage(sample, "b")).toBeNull();
  expect(runtimeUsage({ ...sample, state: "unavailable" })).toBeNull();
  expect(runtimeUsage({ ...sample, scopes: null })).toBeNull();
  expect(runtimeUsage(null)).toBeNull();
});
