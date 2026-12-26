import { mountSettingsWorkbenchProbe } from "../SettingsWorkbenchUIProbe";

mountSettingsWorkbenchProbe("plugins", {
  zeroThreadProject: true,
  unknownNextMethod: "plugins.command",
  reconcileOutcome: "accepted",
});
