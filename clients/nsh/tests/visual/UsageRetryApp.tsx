import { mountSettingsSlice5ADemo } from "./settingsSlice5AFixtures";

let reads = 0;
mountSettingsSlice5ADemo("usage", {
  readOnly: true,
  usageSummary(method) {
    if (method !== "analytics.read" || ++reads === 1 || reads === 3) throw Error("offline");
    return { syncing: reads === 2, days: {}, skills: [], skillCalls: 0 };
  },
});
