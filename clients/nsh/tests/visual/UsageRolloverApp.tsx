import type { WorkbenchAnalyticsSummary } from "../../../gui/packages/client/generated/host-protocol";
import { mountSettingsSlice5ADemo } from "./settingsSlice5AFixtures";

let first = true;
mountSettingsSlice5ADemo("usage", {
  usageError: "  ",
  usageSummary: (): Partial<WorkbenchAnalyticsSummary> => {
    if (first) {
      first = false;
      return { days: {} };
    }
    return {
      today: "2026-01-03", yesterday: "2026-01-02",
      days: { "2026-01-03": { activeMs: 240000, tokens: 0, skillCalls: 4 } },
    };
  },
});
