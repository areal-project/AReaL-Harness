import { cleanup } from "nsh";
import { bookmarksPlugin } from "../features/bookmarks/desktop/plugin";
import { ChatFeature } from "../features/chat/ChatFeature";
import defaultRegistryJson from "../features/registry.json" with { type: "json" };
import type { SlotContext } from "../shared/slotContext";
import {
  REGISTERED_FEATURE_MODULES,
  resolveDeclarativeSlots,
  type FeaturePluginModule,
} from "../shared/slotRegistry";
import { AppShell, type AppShellProps, type AppShellSlotObserver } from "./AppShell";
import {
  ObserveWorkbenchMode,
  type BuiltinRightWorkbenchMode,
  type RightWorkbenchMode,
} from "./RightWorkbenchTabBar";

export const DEV_DEMO_PLUGINS_ENV = "AREAL_NSH_DEV_DEMO_PLUGINS";

export type DesktopShellProps = AppShellProps & {
  /** Explicitly opt in to dev/benchmark demo plugins (e.g. PR #698 Bookmarks runway). */
  enableDevDemoPlugins?: boolean;
};

export function devDemoPluginsEnabled(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return env[DEV_DEMO_PLUGINS_ENV] === "1";
}

export function resolveDesktopFeatureManifest(
  manifest: unknown,
  includeDevDemoPlugins: boolean,
): unknown {
  if (manifest !== undefined || !includeDevDemoPlugins) return manifest;
  const rawFeatures = defaultRegistryJson.features as Record<string, Record<string, unknown>>;
  if (!rawFeatures.bookmarks) return defaultRegistryJson;
  return {
    ...defaultRegistryJson,
    features: {
      ...rawFeatures,
      bookmarks: { ...rawFeatures.bookmarks, enabled: true },
    },
  };
}

export function resolveDesktopFeatureModules(options: {
  includeDevDemoPlugins: boolean;
  bookmarksNavigation?: Parameters<typeof bookmarksPlugin>[0];
  featureModules?: Readonly<Record<string, FeaturePluginModule>>;
}): Readonly<Record<string, FeaturePluginModule>> {
  return {
    ...REGISTERED_FEATURE_MODULES,
    ...(options.includeDevDemoPlugins && options.bookmarksNavigation
      ? { bookmarks: bookmarksPlugin(options.bookmarksNavigation) }
      : {}),
    ...options.featureModules,
  };
}

const CANONICAL_BUILTIN_TAB_IDS: Readonly<Record<BuiltinRightWorkbenchMode, string>> = {
  files: "explorer",
  changes: "changes",
  terminal: "terminal",
  browser: "browser",
  side: "side-chat",
  swarm: "swarm",
};

/**
 * Evaluates the ordered canonical right-pane Workbench tab manifest for default production startup.
 */
export function resolveDefaultProductionWorkbenchTabManifest(options?: {
  env?: Record<string, string | undefined>;
  swarmAvailable?: boolean;
}): readonly string[] {
  const includeDevDemoPlugins = devDemoPluginsEnabled(options?.env);
  const manifest = resolveDesktopFeatureManifest(undefined, includeDevDemoPlugins);
  const modules = resolveDesktopFeatureModules({
    includeDevDemoPlugins,
    bookmarksNavigation: includeDevDemoPlugins
      ? { toggleTab() {}, openFile() {} }
      : undefined,
  });
  const resolved = resolveDeclarativeSlots({ manifest, modules });
  try {
    const builtins: BuiltinRightWorkbenchMode[] =
      options?.swarmAvailable === false
        ? ["files", "changes", "terminal", "browser", "side"]
        : ["files", "changes", "terminal", "browser", "side", "swarm"];
    return [
      ...builtins.map((id) => CANONICAL_BUILTIN_TAB_IDS[id]),
      ...resolved.rightPaneTabs.map((tab) => tab.id),
    ];
  } finally {
    resolved.disposeI18n();
  }
}

// Bind the static desktop modules to this window's existing workbench and file navigation.
// No global active project, window or editor is shared between mounts.
export function DesktopShell(props: DesktopShellProps) {
  let controls: Parameters<NonNullable<AppShellSlotObserver["onSlotControlsReady"]>>[0] | undefined;
  let selected: (() => RightWorkbenchMode) | undefined;
  let chat: Parameters<typeof ChatFeature>[0] | undefined;
  const panes = new Map<string, SlotContext>();
  const includeDevDemoPlugins = props.enableDevDemoPlugins ?? devDemoPluginsEnabled();
  const manifest = resolveDesktopFeatureManifest(
    props.featureRegistryManifest,
    includeDevDemoPlugins,
  );
  const modules = resolveDesktopFeatureModules({
    includeDevDemoPlugins,
    bookmarksNavigation: {
      toggleTab(key) {
        if (selected?.() === key && panes.get(key)?.isCurrent()) controls?.closeWorkbench();
        else controls?.openRightPaneTab(key);
      },
      openFile(path, line) { chat?.onOpenFile?.(path, line); },
    },
    featureModules: props.featureModules,
  });
  const observer: AppShellSlotObserver = {
    ...props.slotObserver,
    onSlotControlsReady(value) {
      controls = value;
      props.slotObserver?.onSlotControlsReady?.(value);
    },
    onSlotContextCreated(ctx, handle) {
      if (ctx.slotKind === "RightPaneTab") {
        const key = "plugin:" + ctx.slotId;
        panes.set(key, ctx);
        ctx.onDispose(() => { if (panes.get(key) === ctx) panes.delete(key); });
      }
      props.slotObserver?.onSlotContextCreated?.(ctx, handle);
    },
  };
  const slots = {
    ...props.slots,
    chat(current: Parameters<typeof ChatFeature>[0]) {
      chat = current;
      cleanup(() => { if (chat === current) chat = undefined; });
      return (props.slots?.chat ?? ChatFeature)(current);
    },
  };
  const { enableDevDemoPlugins: _unusedFlag, ...shellProps } = props;
  return (
    <ObserveWorkbenchMode.Provider value={mode => { selected = mode; }}>
      <AppShell
        {...shellProps}
        featureRegistryManifest={manifest}
        featureModules={modules}
        slotObserver={observer}
        slots={slots}
      />
    </ObserveWorkbenchMode.Provider>
  );
}
