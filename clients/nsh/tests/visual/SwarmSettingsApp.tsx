import { mountSettingsSlice5ADemo } from "./settingsSlice5AFixtures";
mountSettingsSlice5ADemo("session", {
    swarmReadOnly: (project, thread) => project === "project" && thread === "thread",
});
