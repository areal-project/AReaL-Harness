import type { JSX } from "nsh";
import defaultRegistryJson from "../features/registry.json" with { type: "json" };
import {
  registerFeatureI18n,
  translateFeatureKey,
  translateWithCatalog,
  type FeatureLocaleCatalog,
} from "./featureI18n";
import { isPlainRecord } from "./hostRpcError";
import { uiLocale } from "./i18n";
import type { SlotContext } from "./slotContext";

const FEATURE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SLOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const DOMAIN_REF_PATTERN = /^[a-z_][a-z0-9_-]{0,63}$/;

export type SettingsSlotGroupId = "personal" | "integrations" | "coding" | "labs" | "system";

const VALID_SETTINGS_GROUPS = new Set<SettingsSlotGroupId>([
  "personal",
  "integrations",
  "coding",
  "labs",
  "system",
]);

const RESERVED_RIGHT_PANE_IDS = new Set(["files", "changes", "browser", "side", "swarm"]);
const RESERVED_SETTINGS_SECTION_IDS = new Set([
  "general",
  "appearance",
  "usage",
  "plugins",
  "snapshots",
  "browser",
  "worktree",
  "hooks",
  "models",
  "session",
  "cloud",
  "trajectory",
  "mobile",
  "labs",
  "diagnostics",
]);
const RESERVED_COMMAND_ACTION_IDS = new Set([
  "search",
  "create",
  "find",
  "findNext",
  "findPrev",
]);

export interface RightPaneTabManifestEntry {
  readonly id: string;
  readonly titleKey: string;
  readonly icon?: string;
  readonly order?: number;
  readonly requiresProject?: boolean;
  readonly requiresLiveService?: boolean;
}

export interface SettingsSectionManifestEntry {
  readonly id: string;
  readonly group: SettingsSlotGroupId;
  readonly titleKey: string;
  readonly subtitleKey?: string;
  readonly icon?: string;
  readonly order?: number;
}

export interface CommandActionManifestEntry {
  readonly id: string;
  readonly titleKey: string;
  readonly shortcut?: string;
  readonly order?: number;
  readonly requiresProject?: boolean;
  readonly requiresLiveService?: boolean;
}

export interface FeatureManifestEntry {
  readonly id: string;
  readonly enabled: boolean;
  readonly domains: readonly string[];
  readonly slots: {
    readonly rightPaneTabs: readonly RightPaneTabManifestEntry[];
    readonly settingsSections: readonly SettingsSectionManifestEntry[];
    readonly commandActions: readonly CommandActionManifestEntry[];
  };
}

export interface ParsedFeatureRegistryManifest {
  readonly schemaVersion: 1;
  readonly features: Readonly<Record<string, FeatureManifestEntry>>;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Invalid feature registry key "${key}" in ${context}`);
    }
  }
}

function requireNonEmptyString(value: unknown, field: string, context: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim() !== value) {
    throw new Error(`Expected trimmed non-empty string for "${field}" in ${context}`);
  }
  return value;
}

function optionalOrder(value: unknown, context: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Expected safe integer "order" in ${context}`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string, context: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Expected boolean "${field}" in ${context}`);
  }
  return value;
}

/**
 * Strictly parses and validates the pure data-only `clients/nsh/features/registry.json` manifest (`G3`, `D4`).
 * Rejects executable values, unknown fields, invalid identifiers, and reserved/duplicate slot IDs.
 */
export function parseFeatureRegistryManifest(raw: unknown): ParsedFeatureRegistryManifest {
  if (!isPlainRecord(raw)) {
    throw new Error("Feature registry manifest must be a plain JSON object");
  }
  assertAllowedKeys(raw, ["schemaVersion", "features"], "registry root");
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported feature registry schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!isPlainRecord(raw.features)) {
    throw new Error('Feature registry "features" must be a plain JSON object');
  }

  const seenRightPaneIds = new Set<string>();
  const seenSettingsIds = new Set<string>();
  const seenCommandIds = new Set<string>();
  const parsedFeatures: Record<string, FeatureManifestEntry> = {};

  for (const [featureId, entry] of Object.entries(raw.features)) {
    if (!FEATURE_ID_PATTERN.test(featureId)) {
      throw new Error(`Invalid feature ID "${featureId}" in registry manifest`);
    }
    if (!isPlainRecord(entry)) {
      throw new Error(`Feature "${featureId}" entry must be a plain JSON object`);
    }
    const ctx = `features.${featureId}`;
    assertAllowedKeys(entry, ["id", "enabled", "domains", "slots"], ctx);
    if (entry.id !== undefined && entry.id !== featureId) {
      throw new Error(`Feature "${featureId}" id field "${String(entry.id)}" must match key`);
    }
    const enabled = entry.enabled === undefined ? true : optionalBoolean(entry.enabled, "enabled", ctx)!;

    const domains: string[] = [];
    if (entry.domains !== undefined) {
      if (!Array.isArray(entry.domains)) {
        throw new Error(`Expected string array "domains" in ${ctx}`);
      }
      for (const d of entry.domains) {
        if (typeof d !== "string" || !DOMAIN_REF_PATTERN.test(d)) {
          throw new Error(`Invalid domain reference "${String(d)}" in ${ctx}`);
        }
        domains.push(d);
      }
    }

    const slotsObj = entry.slots ?? {};
    if (!isPlainRecord(slotsObj)) {
      throw new Error(`Expected plain object "slots" in ${ctx}`);
    }
    assertAllowedKeys(
      slotsObj,
      ["rightPaneTabs", "settingsSections", "commandActions"],
      `${ctx}.slots`,
    );

    const parseRightPaneTabs = (): RightPaneTabManifestEntry[] => {
      const list = slotsObj.rightPaneTabs;
      if (list === undefined) return [];
      if (!Array.isArray(list)) {
        throw new Error(`Expected array "rightPaneTabs" in ${ctx}.slots`);
      }
      return list.map((item, idx) => {
        const itemCtx = `${ctx}.slots.rightPaneTabs[${idx}]`;
        if (!isPlainRecord(item)) throw new Error(`Expected plain object in ${itemCtx}`);
        assertAllowedKeys(
          item,
          ["id", "titleKey", "icon", "order", "requiresProject", "requiresLiveService"],
          itemCtx,
        );
        const id = requireNonEmptyString(item.id, "id", itemCtx);
        if (!SLOT_ID_PATTERN.test(id) || RESERVED_RIGHT_PANE_IDS.has(id)) {
          throw new Error(`Invalid or reserved RightPaneTab id "${id}" in ${itemCtx}`);
        }
        if (seenRightPaneIds.has(id)) {
          throw new Error(`Duplicate RightPaneTab id "${id}" in ${itemCtx}`);
        }
        seenRightPaneIds.add(id);
        const titleKey = requireNonEmptyString(item.titleKey, "titleKey", itemCtx);
        const icon =
          item.icon !== undefined ? requireNonEmptyString(item.icon, "icon", itemCtx) : undefined;
        const order = optionalOrder(item.order, itemCtx);
        const requiresProject = optionalBoolean(item.requiresProject, "requiresProject", itemCtx);
        const requiresLiveService = optionalBoolean(
          item.requiresLiveService,
          "requiresLiveService",
          itemCtx,
        );
        return Object.freeze({
          id,
          titleKey,
          ...(icon ? { icon } : {}),
          ...(order !== undefined ? { order } : {}),
          ...(requiresProject !== undefined ? { requiresProject } : {}),
          ...(requiresLiveService !== undefined ? { requiresLiveService } : {}),
        });
      });
    };

    const parseSettingsSections = (): SettingsSectionManifestEntry[] => {
      const list = slotsObj.settingsSections;
      if (list === undefined) return [];
      if (!Array.isArray(list)) {
        throw new Error(`Expected array "settingsSections" in ${ctx}.slots`);
      }
      return list.map((item, idx) => {
        const itemCtx = `${ctx}.slots.settingsSections[${idx}]`;
        if (!isPlainRecord(item)) throw new Error(`Expected plain object in ${itemCtx}`);
        assertAllowedKeys(
          item,
          ["id", "group", "titleKey", "subtitleKey", "icon", "order"],
          itemCtx,
        );
        const id = requireNonEmptyString(item.id, "id", itemCtx);
        if (!SLOT_ID_PATTERN.test(id) || RESERVED_SETTINGS_SECTION_IDS.has(id)) {
          throw new Error(`Invalid or reserved SettingsSection id "${id}" in ${itemCtx}`);
        }
        if (seenSettingsIds.has(id)) {
          throw new Error(`Duplicate SettingsSection id "${id}" in ${itemCtx}`);
        }
        seenSettingsIds.add(id);
        const group = requireNonEmptyString(item.group, "group", itemCtx) as SettingsSlotGroupId;
        if (!VALID_SETTINGS_GROUPS.has(group)) {
          throw new Error(`Invalid SettingsSection group "${group}" in ${itemCtx}`);
        }
        const titleKey = requireNonEmptyString(item.titleKey, "titleKey", itemCtx);
        const subtitleKey =
          item.subtitleKey !== undefined
            ? requireNonEmptyString(item.subtitleKey, "subtitleKey", itemCtx)
            : undefined;
        const icon =
          item.icon !== undefined ? requireNonEmptyString(item.icon, "icon", itemCtx) : undefined;
        const order = optionalOrder(item.order, itemCtx);
        return Object.freeze({
          id,
          group,
          titleKey,
          ...(subtitleKey ? { subtitleKey } : {}),
          ...(icon ? { icon } : {}),
          ...(order !== undefined ? { order } : {}),
        });
      });
    };

    const parseCommandActions = (): CommandActionManifestEntry[] => {
      const list = slotsObj.commandActions;
      if (list === undefined) return [];
      if (!Array.isArray(list)) {
        throw new Error(`Expected array "commandActions" in ${ctx}.slots`);
      }
      return list.map((item, idx) => {
        const itemCtx = `${ctx}.slots.commandActions[${idx}]`;
        if (!isPlainRecord(item)) throw new Error(`Expected plain object in ${itemCtx}`);
        assertAllowedKeys(
          item,
          ["id", "titleKey", "shortcut", "order", "requiresProject", "requiresLiveService"],
          itemCtx,
        );
        const id = requireNonEmptyString(item.id, "id", itemCtx);
        if (!SLOT_ID_PATTERN.test(id) || RESERVED_COMMAND_ACTION_IDS.has(id)) {
          throw new Error(`Invalid or reserved CommandAction id "${id}" in ${itemCtx}`);
        }
        if (seenCommandIds.has(id)) {
          throw new Error(`Duplicate CommandAction id "${id}" in ${itemCtx}`);
        }
        seenCommandIds.add(id);
        const titleKey = requireNonEmptyString(item.titleKey, "titleKey", itemCtx);
        const shortcut =
          item.shortcut !== undefined
            ? requireNonEmptyString(item.shortcut, "shortcut", itemCtx)
            : undefined;
        const order = optionalOrder(item.order, itemCtx);
        const requiresProject = optionalBoolean(item.requiresProject, "requiresProject", itemCtx);
        const requiresLiveService = optionalBoolean(
          item.requiresLiveService,
          "requiresLiveService",
          itemCtx,
        );
        return Object.freeze({
          id,
          titleKey,
          ...(shortcut ? { shortcut } : {}),
          ...(order !== undefined ? { order } : {}),
          ...(requiresProject !== undefined ? { requiresProject } : {}),
          ...(requiresLiveService !== undefined ? { requiresLiveService } : {}),
        });
      });
    };

    parsedFeatures[featureId] = Object.freeze({
      id: featureId,
      enabled,
      domains: Object.freeze(domains),
      slots: Object.freeze({
        rightPaneTabs: Object.freeze(parseRightPaneTabs()),
        settingsSections: Object.freeze(parseSettingsSections()),
        commandActions: Object.freeze(parseCommandActions()),
      }),
    });
  }

  return Object.freeze({
    schemaVersion: 1,
    features: Object.freeze(parsedFeatures),
  });
}

export type RightPaneSlotRenderer = (ctx: SlotContext) => JSX.Element;
export type SettingsSectionSlotRenderer = (ctx: SlotContext) => JSX.Element;
export type CommandActionSlotHandler = (ctx: SlotContext) => void | Promise<void>;

export interface FeaturePluginModule {
  readonly i18n?: FeatureLocaleCatalog;
  readonly rightPaneTabs?: Readonly<Record<string, RightPaneSlotRenderer>>;
  readonly settingsSections?: Readonly<Record<string, SettingsSectionSlotRenderer>>;
  readonly commandActions?: Readonly<Record<string, CommandActionSlotHandler>>;
}

export interface ResolvedRightPaneTabSlot {
  readonly featureId: string;
  readonly id: string;
  readonly slotKey: `plugin:${string}`;
  readonly iconName?: string;
  readonly order: number;
  readonly requiresProject: boolean;
  readonly requiresLiveService: boolean;
  readonly i18nCatalog?: FeatureLocaleCatalog;
  label(): string;
  render: RightPaneSlotRenderer;
}

export interface ResolvedSettingsSectionSlot {
  readonly featureId: string;
  readonly id: string;
  readonly slotKey: `plugin:${string}`;
  readonly group: SettingsSlotGroupId;
  readonly iconName?: string;
  readonly order: number;
  readonly i18nCatalog?: FeatureLocaleCatalog;
  label(): string;
  subtitle(): string | undefined;
  render: SettingsSectionSlotRenderer;
}

export interface ResolvedCommandActionSlot {
  readonly featureId: string;
  readonly id: string;
  readonly slotKey: `plugin:${string}`;
  readonly shortcut?: string;
  readonly order: number;
  readonly requiresProject: boolean;
  readonly requiresLiveService: boolean;
  readonly i18nCatalog?: FeatureLocaleCatalog;
  label(): string;
  run: CommandActionSlotHandler;
}

export interface ResolvedDeclarativeSlots {
  readonly manifest: ParsedFeatureRegistryManifest;
  readonly rightPaneTabs: readonly ResolvedRightPaneTabSlot[];
  readonly settingsSections: readonly ResolvedSettingsSectionSlot[];
  readonly commandActions: readonly ResolvedCommandActionSlot[];
  disposeI18n(): void;
}

/** Static map of checked-in plugin feature modules (keyed by `<feat>` in `features/registry.json`). */
export const REGISTERED_FEATURE_MODULES: Readonly<Record<string, FeaturePluginModule>> = Object.freeze(
  {},
);

export const DEFAULT_FEATURE_REGISTRY_MANIFEST: ParsedFeatureRegistryManifest =
  parseFeatureRegistryManifest(defaultRegistryJson);

export function resolveDeclarativeSlots(options?: {
  readonly manifest?: unknown;
  readonly modules?: Readonly<Record<string, FeaturePluginModule>>;
}): ResolvedDeclarativeSlots {
  const manifest =
    options?.manifest !== undefined
      ? parseFeatureRegistryManifest(options.manifest)
      : DEFAULT_FEATURE_REGISTRY_MANIFEST;
  const modules = options?.modules ?? REGISTERED_FEATURE_MODULES;

  const rightPaneTabs: ResolvedRightPaneTabSlot[] = [];
  const settingsSections: ResolvedSettingsSectionSlot[] = [];
  const commandActions: ResolvedCommandActionSlot[] = [];
  const i18nCleanups: Array<() => void> = [];

  const labelFor = (featureId: string, catalog: FeatureLocaleCatalog | undefined, key: string) => {
    if (catalog) {
      return translateWithCatalog(catalog, key, uiLocale());
    }
    return translateFeatureKey(featureId, key);
  };

  for (const feature of Object.values(manifest.features)) {
    if (!feature.enabled) continue;
    const mod = modules[feature.id];
    if (!mod) continue;
    if (mod.i18n) {
      i18nCleanups.push(registerFeatureI18n(feature.id, mod.i18n));
    }

    for (const tab of feature.slots.rightPaneTabs) {
      const render = mod.rightPaneTabs?.[tab.id];
      if (typeof render !== "function") continue;
      rightPaneTabs.push({
        featureId: feature.id,
        id: tab.id,
        slotKey: `plugin:${tab.id}`,
        iconName: tab.icon,
        order: tab.order ?? 100,
        requiresProject: tab.requiresProject ?? true,
        requiresLiveService: tab.requiresLiveService ?? false,
        i18nCatalog: mod.i18n,
        label: () => labelFor(feature.id, mod.i18n, tab.titleKey),
        render,
      });
    }

    for (const section of feature.slots.settingsSections) {
      const render = mod.settingsSections?.[section.id];
      if (typeof render !== "function") continue;
      settingsSections.push({
        featureId: feature.id,
        id: section.id,
        slotKey: `plugin:${section.id}`,
        group: section.group,
        iconName: section.icon,
        order: section.order ?? 100,
        i18nCatalog: mod.i18n,
        label: () => labelFor(feature.id, mod.i18n, section.titleKey),
        subtitle: () =>
          section.subtitleKey
            ? labelFor(feature.id, mod.i18n, section.subtitleKey)
            : undefined,
        render,
      });
    }

    for (const action of feature.slots.commandActions) {
      const run = mod.commandActions?.[action.id];
      if (typeof run !== "function") continue;
      commandActions.push({
        featureId: feature.id,
        id: action.id,
        slotKey: `plugin:${action.id}`,
        shortcut: action.shortcut,
        order: action.order ?? 100,
        requiresProject: action.requiresProject ?? false,
        requiresLiveService: action.requiresLiveService ?? false,
        i18nCatalog: mod.i18n,
        label: () => labelFor(feature.id, mod.i18n, action.titleKey),
        run,
      });
    }
  }

  rightPaneTabs.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  settingsSections.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  commandActions.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  return {
    manifest,
    rightPaneTabs,
    settingsSections,
    commandActions,
    disposeI18n() {
      for (const fn of i18nCleanups.splice(0)) fn();
    },
  };
}
