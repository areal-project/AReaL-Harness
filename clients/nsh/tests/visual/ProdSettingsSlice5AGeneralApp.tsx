import { mountSettingsSlice5ADemo } from "./settingsSlice5AFixtures";

mountSettingsSlice5ADemo("general", {
  networkPolicy: { state: "degraded", detail: "Proxy probe timed out on system route." },
});
