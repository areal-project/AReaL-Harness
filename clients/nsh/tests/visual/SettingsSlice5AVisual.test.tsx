import { expect, open, test } from "nsh/test";

const OUT =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.SLICE5A_SCREENS_OUT ?? ".nsh/visual/item204-s5a-capture";

const GROUPS = [
  {
    name: "settings-general-deep",
    app: "./ProdSettingsSlice5AGeneralApp.tsx",
    waitId: "id:settings.general.networkDegraded",
    height: 980,
  },
  {
    name: "settings-session-deep",
    app: "./ProdSettingsSlice5ASessionApp.tsx",
    waitId: "id:settings.session.maxRounds.input",
    height: 920,
  },
  {
    name: "settings-usage",
    app: "./ProdSettingsSlice5AUsageApp.tsx",
    waitId: "id:settings.usage.skill.Review",
    height: 860,
  },
  {
    name: "settings-hooks",
    app: "./ProdSettingsSlice5AHooksApp.tsx",
    waitId: "id:settings.hooks.item.1",
    height: 860,
  },
  {
    name: "settings-trajectory",
    app: "./ProdSettingsSlice5ATrajectoryApp.tsx",
    waitId: "id:settings.trajectory.row.entry-0",
    height: 960,
  },
  {
    name: "settings-mobile-diag",
    app: "./ProdSettingsSlice5AMobileDiagApp.tsx",
    waitId: "id:settings.mobile.gatewayStatus",
    height: 960,
  },
] as const;

for (const theme of ["light", "dark"] as const) {
  for (const group of GROUPS) {
    test(`Slice 5A 2x Retina capture: ${group.name} (${theme})`, async () => {
      const app = await open(group.app, {
        platform: "macos",
        width: 1140,
        height: group.height,
        colorScheme: theme,
      });

      await app.waitFor("id:native.settings.shell");
      await app.waitFor(group.waitId);
      const isSecondaryGroup =
        group.name === "settings-trajectory" || group.name === "settings-mobile-diag";
      expect(app.count("id:settings.nav.diagnostics")).toBe(isSecondaryGroup ? 1 : 0);
      expect(app.count("id:settings.shell.nav.title")).toBe(1);
      await app.screenshot(`${OUT}/${group.name}-${theme}.png`);
    });
  }
}
