import { expect, open, test, type LayoutTreeNode } from "nsh/test";
import {
  DEV_DEMO_PLUGINS_ENV,
  devDemoPluginsEnabled,
  resolveDefaultProductionWorkbenchTabManifest,
  resolveDesktopFeatureManifest,
  resolveDesktopFeatureModules,
} from "../app-shell/DesktopShell";
import {
  DEFAULT_FEATURE_REGISTRY_MANIFEST,
  resolveDeclarativeSlots,
} from "../shared/slotRegistry";

const EXPECTED_PRODUCTION_WORKBENCH_TABS = [
  "explorer",
  "changes",
  "terminal",
  "browser",
  "side-chat",
  "swarm",
] as const;

const RENDERED_TEST_ID_TO_CANONICAL_TAB: Readonly<Record<string, string>> = {
  "workbench.tab.files": "explorer",
  "workbench.tab.changes": "changes",
  "workbench.tab.terminal": "terminal",
  "workbench.tab.browser": "browser",
  "workbench.tab.side": "side-chat",
  "workbench.tab.swarm": "swarm",
};

function flattenLayout(nodes: readonly LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((node) => [node, ...flattenLayout(node.children)]);
}

test("Pinned production Workbench tab manifest excludes demo/unapproved plugins by default and allows explicit dev opt-in", () => {
  // Default checked-in registry manifest must keep benchmark Bookmarks disabled in production.
  expect(DEFAULT_FEATURE_REGISTRY_MANIFEST.features.bookmarks?.enabled).toBe(false);
  expect(devDemoPluginsEnabled({})).toBe(false);
  expect(devDemoPluginsEnabled({ [DEV_DEMO_PLUGINS_ENV]: "0" })).toBe(false);

  // Default production DesktopShell resolves zero plugin tabs or plugin commands.
  const defaultResolved = resolveDeclarativeSlots({
    manifest: resolveDesktopFeatureManifest(undefined, false),
    modules: resolveDesktopFeatureModules({
      includeDevDemoPlugins: false,
      bookmarksNavigation: { toggleTab() {}, openFile() {} },
    }),
  });
  try {
    expect(defaultResolved.rightPaneTabs).toEqual([]);
    expect(defaultResolved.commandActions).toEqual([]);
  } finally {
    defaultResolved.disposeI18n();
  }

  // Hard-assert exact ordered canonical production Workbench tab manifest under default env.
  expect(resolveDefaultProductionWorkbenchTabManifest({ env: {} })).toEqual([
    ...EXPECTED_PRODUCTION_WORKBENCH_TABS,
  ]);

  // Explicit opt-in flag still unlocks the PR #698 Bookmarks benchmark slot for dev/runway verification.
  expect(devDemoPluginsEnabled({ [DEV_DEMO_PLUGINS_ENV]: "1" })).toBe(true);
  expect(
    resolveDefaultProductionWorkbenchTabManifest({
      env: { [DEV_DEMO_PLUGINS_ENV]: "1" },
    }),
  ).toEqual([...EXPECTED_PRODUCTION_WORKBENCH_TABS, "bookmarks"]);
});

test("Default production DesktopShell renders ONLY the 6 pinned Workbench tabs (incl. Terminal) with full labels", async () => {
  const app = await open("./ProductionWorkbenchTabManifestProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
  });
  await app.waitUntil(() => app.count("id:chat.turn/turn-1/a1") === 1);
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tabbar");
  await app.waitFor("id:workbench.tab.swarm");

  const nodes = flattenLayout(app.layoutTree());
  const tabBar = nodes.find((node) => node.testID === "workbench.tabbar");
  expect(Boolean(tabBar)).toBe(true);

  const renderedTabTestIds = flattenLayout(tabBar!.children)
    .map((node) => node.testID)
    .filter(
      (id): id is string =>
        typeof id === "string" &&
        id.startsWith("workbench.tab.") &&
        !id.endsWith(".badge"),
    );

  const canonicalTabs = renderedTabTestIds.map(
    (id) => RENDERED_TEST_ID_TO_CANONICAL_TAB[id] ?? id.slice("workbench.tab.".length),
  );
  expect(canonicalTabs).toEqual([...EXPECTED_PRODUCTION_WORKBENCH_TABS]);

  // No Bookmarks or unapproved plugin tab may appear in default production UI.
  expect(app.count("id:workbench.tab.plugin:bookmarks")).toBe(0);
  const tabBarText = app.texts("id:workbench.tabbar").join("");
  expect(tabBarText.includes("Bookmarks")).toBe(false);

  // All 6 canonical builtin icon-only tabs (Explorer / Changes / Terminal / Browser / Side Chat / Swarm) expose full accessible names.
  const expectedTabLabels: ReadonlyArray<readonly [string, string]> = [
    ["workbench.tab.files", "Explorer"],
    ["workbench.tab.changes", "Changes"],
    ["workbench.tab.terminal", "Terminal"],
    ["workbench.tab.browser", "Browser"],
    ["workbench.tab.side", "Side Chat"],
    ["workbench.tab.swarm", "Swarm"],
  ];
  for (const [testId, label] of expectedTabLabels) {
    expect(app.accessibility(`id:${testId}`)?.name).toBe(label);
  }
});
