import type { AppUpdates } from "../../shared/appUpdates";
import { tr, uiLocale } from "../../shared/i18n";
import { Icon } from "nsh-icon";
import {
  Activity,
  Anchor,
  AppWindow,
  Beaker,
  Camera,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  Gauge,
  GitFork,
  Plug,
  Server,
  Settings,
  Smartphone,
  Sun,
  Terminal,
} from "nsh-icon-lucide";
import { keymap, Scroll, Text, View, cleanup, colorScheme, computed, effect, signal, untracked } from "nsh";
import type { ManagedSlotContext } from "../../shared/slotContext";
import type { ResolvedSettingsSectionSlot } from "../../shared/slotRegistry";
import { TitleBar } from "nsh/base";
import { Window, windowState } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import {
  SettingsNotice,
  SettingsSearchInput,
  type SettingsLocale,
} from "../../components/settings-kit";
import { AnimatedNavIcon, type NavIconMotion } from "../../ui-kit/AnimatedNavIcon";
import {
  EDGE_FADE,
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_NAV_WIDTH,
  SETTINGS_SECTION_TOP_GAP,
  SIDEBAR_BACKDROP,
  TITLE_BAR_HEIGHT,
  WINDOW_BACKDROP,
  iconClassFor,
  navSelectedFill,
  sidebarSurfaceTint,
} from "../../ui-kit/design";
import { layerStack } from "../../ui-kit/layerStack";
import { materialPalette, transparentNavigation } from "../../ui-kit/material";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import type { ScopedAppearancePreference } from "./settingsController";
import type { SettingsContext, SettingsStorage, SettingsTransport } from "./controls";
import {
  NATIVE_SETTINGS_PAGE_IDS,
  SECONDARY_SETTINGS_PAGE_IDS,
  SETTINGS_NAV_GROUPS,
  settingsCopy,
  olderHostMessage,
  type SettingsPageId,
} from "./copy";
import {
  reconcilePendingSettingsWrite,
  resolveNativeSettingsCapabilities,
  type NativeSettingsSnapshot,
  type PendingSettingsUnknown,
  type SkillDraftBinding,
} from "./settingsController";
import {
  AppearancePage,
  GeneralPage,
  type SharedSettingsPageContext,
} from "./pages/GeneralAndAppearancePages";
import { ModelsPage, WorktreePage } from "./pages/ModelsAndWorktreePages";
import {
  BrowserPage,
  PluginsMcpPage,
  SessionConfigPage,
} from "./pages/BrowserSessionPluginsPages";
import { HooksPage, UsagePage } from "./pages/UsageAndHooksPages";
import { CloudPage, TrajectoryPage } from "./pages/CloudAndTrajectoryPages";
import { MobilePage } from "./pages/MobileAndLabsPages";
import { DiagnosticsPage, SnapShotsPage } from "./pages/DiagnosticsAndSnapshotsPages";

import { Notices } from "../../ui-kit/Workbench";

export const NATIVE_SETTINGS_WINDOW_ID = "native-settings";

/** 设置窗口顶部原生标题栏安全高度（pt），保证侧栏搜索框与右侧页头永不被交通灯或顶栏裁切。 */
export const SETTINGS_TITLEBAR_SAFE_HEIGHT = TITLE_BAR_HEIGHT;

/** 生产设置窗口原生无边框标题栏配置（与主窗口红黄绿交通灯几何对齐）。 */
export const NATIVE_SETTINGS_WINDOW_TITLE_BAR = {
  style: "hidden",
  height: SETTINGS_TITLEBAR_SAFE_HEIGHT,
  controlsOffset: { x: 14, y: 15 },
} as const;

/** 生产设置窗口最小尺寸（pt）。 */
export const NATIVE_SETTINGS_WINDOW_MIN_SIZE = { width: 780, height: 560 } as const;

const NAV_RAIL_WIDTH = SETTINGS_NAV_WIDTH;
const READING_MAX_WIDTH = SETTINGS_CONTENT_MAX_WIDTH;
const PROVIDERS_MAX_WIDTH = 960;
const SUBTITLE_PAGES = new Set<SettingsPageId>(["browser", "worktree", "hooks", "mobile"]);
const SECONDARY_SETTINGS_PAGE_SET = new Set<SettingsPageId>(SECONDARY_SETTINGS_PAGE_IDS);

function navIconMotionFor(navId: string): NavIconMotion {
  switch (navId) {
    case "general":
      return "spin";
    case "appearance":
    case "plugins":
    case "hooks":
    case "snapshots":
      return "tilt";
    case "usage":
    case "models":
    case "diagnostics":
      return "pop";
    default:
      return "nudge";
  }
}

function SidebarNavItemButton(props: {
  navId: string;
  iconGlyph: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const hovered = signal(false);
  const scheme = () => colorScheme();
  const navPalette = () => materialPalette(scheme(), windowState()?.focused ?? true);

  return (
    <Button
      testID={`settings.nav.${props.navId}`}
      variant="ghost"
      size="sm"
      selected={props.selected}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onPress={props.onSelect}
      style={{
        justifyContent: "flex-start",
        height: 31,
        width: "100%",
        borderRadius: tokens.radius.sm,
        borderCurve: "continuous",
        backgroundColor: props.selected ? navSelectedFill(scheme()) : "transparent",
      }}
    >
      <View class="flex-1 flex-row items-center gap-2 min-w-0">
        <AnimatedNavIcon
          testID={`settings.nav.icon.${props.navId}`}
          icon={props.iconGlyph}
          size={15}
          motion={navIconMotionFor(props.navId)}
          hovered={hovered()}
          class={iconClassFor(scheme(), props.selected || hovered() ? "default" : "muted")}
        />
        <Text
          style={{
            flex: 1,
            fontSize: tokens.typography.body - 1,
            fontWeight: props.selected ? "500" : "400",
            color: props.selected ? navPalette().text : navPalette().mutedInk,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {props.label}
        </Text>
      </View>
    </Button>
  );
}

/** 14 个设置页侧栏语义图标（严格对齐 Electron ANCHORS 基准，两两互不重复）。 */
export const SETTINGS_PAGE_ICONS: Readonly<
  Record<SettingsPageId, { readonly name: string; readonly icon: string }>
> = {
  general: { name: "Settings", icon: Settings },
  appearance: { name: "Sun", icon: Sun },
  usage: { name: "Gauge", icon: Gauge },
  plugins: { name: "Plug", icon: Plug },
  snapshots: { name: "Camera", icon: Camera },
  browser: { name: "AppWindow", icon: AppWindow },
  worktree: { name: "GitFork", icon: GitFork },
  hooks: { name: "Anchor", icon: Anchor },
  models: { name: "Cpu", icon: Cpu },
  session: { name: "Terminal", icon: Terminal },
  cloud: { name: "Server", icon: Server },
  trajectory: { name: "Database", icon: Database },
  mobile: { name: "Smartphone", icon: Smartphone },
  diagnostics: { name: "Activity", icon: Activity },
};

export type ActiveSettingsPageId = SettingsPageId | `plugin:${string}`;

const PLUGIN_SETTINGS_ICONS: Readonly<Record<string, string>> = {
  Activity,
  Anchor,
  AppWindow,
  Beaker,
  Camera,
  Cpu,
  Database,
  Gauge,
  GitFork,
  Plug,
  Server,
  Settings,
  Smartphone,
  Sun,
  Terminal,
};

export type NativeSettingsViewProps = {
  host: ShellHostAdapter & Partial<SettingsTransport>;
  snapshot: NativeSettingsSnapshot;
  appearance: ScopedAppearancePreference;
  locale?: SettingsLocale;
  initialPage?: ActiveSettingsPageId;
  readOnly?: boolean;
  storage?: SettingsStorage;
  native?: SettingsContext["native"];
  appUpdates?: AppUpdates;
  networkPolicy?: Record<string, unknown>;
  power?: Record<string, unknown>;
  pluginSections?: readonly ResolvedSettingsSectionSlot[];
  createSettingsSlotContext?: (section: ResolvedSettingsSectionSlot) => ManagedSlotContext;
  onAppearanceChange: (pref: ScopedAppearancePreference) => void;
  onLocaleChange?: (locale: SettingsLocale) => void;
  onPickFolder?: () => Promise<string | null>;
  onRestartHostWhenIdle?: () => void;
  onRefreshShell?: () => Promise<void>;
  onModelsChanged?: () => void;
  onTrySkillInDraft?: (binding: SkillDraftBinding) => void;
  onEscape?: () => void;
  onWindowBlur?: (listener: () => void) => () => void;
};

export function NativeSettingsView(props: NativeSettingsViewProps) {
  if (props.onEscape) {
    const close = props.onEscape;
    keymap.bind("escape", () => {
      if (layerStack.top()) layerStack.dismissTop("escape-key");
      else close();
    }, { when: "always" });
  }
  const activePage = signal<ActiveSettingsPageId>(props.initialPage ?? "general");
  const navSearch = signal("");
  const moreExpanded = signal(false);
  const locale = uiLocale;
  if (props.locale) locale.set(props.locale);
  const localAppearance = signal<ScopedAppearancePreference>(props.appearance);
  const libraryOverrides = signal<Record<string, unknown>>({});
  const pendingUnknowns = signal<Record<string, PendingSettingsUnknown>>({});
  const reconcileBanner = signal<{ tone: "info" | "error" | "success"; text: string } | null>(
    null,
  );

  let disposed = false;
  let activePluginSlotHandle: ManagedSlotContext | null = null;
  let activePluginScopeKey = "";
  const disposePluginSlotHandle = () => {
    const prev = activePluginSlotHandle;
    activePluginSlotHandle = null;
    activePluginScopeKey = "";
    prev?.dispose();
  };
  cleanup(() => {
    disposed = true;
    disposePluginSlotHandle();
  });

  const activePluginSection = () => {
    const current = activePage();
    if (!current.startsWith("plugin:")) return undefined;
    return (props.pluginSections ?? []).find((s) => s.slotKey === current);
  };

  const activeTargetGeneration = () => {
    const pid = props.snapshot.activeTarget?.projectId;
    const projected = pid
      ? (props.snapshot.projects.find((p) => p.projectId === pid)?.serviceGeneration ?? null)
      : null;
    if (!pid) return null;
    if (props.host.liveServiceGeneration) {
      return props.host.liveServiceGeneration(pid);
    }
    return projected;
  };

  const activePluginMountKey = computed(() => {
    const section = activePluginSection();
    if (!section) return "";
    const pid = props.snapshot.activeTarget?.projectId ?? null;
    const svcGen = activeTargetGeneration();
    return JSON.stringify([section.slotKey, pid, svcGen]);
  });

  effect(() => {
    const nextKey = activePluginMountKey();
    if (!nextKey || activePluginScopeKey !== nextKey) {
      disposePluginSlotHandle();
    }
  });

  const hasAuthority = computed(() => Boolean(props.host.authority?.()));
  const caps = () => {
    const page = activePage();
    const builtinPage: SettingsPageId = page.startsWith("plugin:")
      ? "plugins"
      : (page as SettingsPageId);
    return resolveNativeSettingsCapabilities({
      capabilities: props.host.authority?.()?.capabilities,
      page: builtinPage,
      readOnly: props.readOnly,
      hasSetProjectlessDirectory: Boolean(props.host.setProjectlessDirectory),
    });
  };

  const copy = () => settingsCopy(locale());
  const palette = () => surfacePalette(colorScheme());
  const navPalette = () => materialPalette(colorScheme(), windowState()?.focused ?? true);
  const hairline = () => hairlineTokens(colorScheme());

  const effectiveLibrary = () => ({
    ...props.snapshot.librarySettings,
    ...libraryOverrides(),
  });

  const recordUnknown = (entry: PendingSettingsUnknown) => {
    pendingUnknowns.set({
      ...pendingUnknowns(),
      [entry.controlKey]: entry,
    });
    reconcileBanner.set(null);
  };

  const reconcileControl = async (controlKey: string) => {
    const entry = pendingUnknowns()[controlKey];
    if (!entry || entry.checking) return;
    pendingUnknowns.set({
      ...pendingUnknowns(),
      [controlKey]: { ...entry, checking: true },
    });
    const status = await reconcilePendingSettingsWrite({
      host: props.host,
      entry,
      canReconcile: caps().canReconcile,
    });
    if (disposed) return;
    if (status === "accepted") {
      const next = { ...pendingUnknowns() };
      delete next[controlKey];
      pendingUnknowns.set(next);
      reconcileBanner.set({ tone: "success", text: copy().unknownConfirmed });
      void props.onRefreshShell?.().catch(() => {});
    } else if (status === "rejected") {
      const next = { ...pendingUnknowns() };
      delete next[controlKey];
      pendingUnknowns.set(next);
      reconcileBanner.set({ tone: "error", text: copy().unknownRejected });
    } else {
      pendingUnknowns.set({
        ...pendingUnknowns(),
        [controlKey]: { ...entry, checking: false, stillPending: true },
      });
    }
  };

  const selectPage = (id: SettingsPageId) => {
    if (NATIVE_SETTINGS_PAGE_IDS.includes(id)) {
      reconcileBanner.set(null);
      activePage.set(id);
    }
  };

  const selectAnyPage = (id: ActiveSettingsPageId) => {
    if (id.startsWith("plugin:")) {
      if ((props.pluginSections ?? []).some((s) => s.slotKey === id)) {
        reconcileBanner.set(null);
        activePage.set(id);
      }
      return;
    }
    selectPage(id as SettingsPageId);
  };

  const sharedCtx: SharedSettingsPageContext = {
    host: props.host,
    caps,
    copy,
    locale,
    pendingUnknowns,
    isLocked: (key) => Boolean(pendingUnknowns()[key]),
    recordUnknown,
    reconcileControl,
    reconcileMessage: reconcileBanner,
    onRefreshShell: props.onRefreshShell,
    onModelsChanged: props.onModelsChanged,
    sourceId: () =>
      props.snapshot.sourceId ?? props.snapshot.projects[0]?.alias?.sourceId ?? "local",
    nativeDesktop: () => props.snapshot.nativeDesktop,
    onWindowBlur: props.onWindowBlur,
    onPickFolder: props.onPickFolder,
    onTrySkillInDraft: props.onTrySkillInDraft,
    storage: props.storage,
    native: props.native,
    appUpdates: props.appUpdates,
    networkPolicy: () => props.networkPolicy,
    power: () => props.power,
    onNavigate: selectPage,
  };

  const handleAppearanceChange = (pref: ScopedAppearancePreference) => {
    localAppearance.set(pref);
    props.onAppearanceChange(pref);
  };

  const handleLocaleChange = (next: SettingsLocale) => {
    locale.set(next);
    props.onLocaleChange?.(next);
  };

  return (
    <View
      testID="native.settings.shell"
      class={transparentNavigation() ? "flex-1 flex-row" : "flex-1 flex-row bg-background"}
    >
      <View
        testID="settings.shell.nav"
        role="navigation"
        accessibilityLabel={tr("Settings sections")}
        macos={{ backdrop: SIDEBAR_BACKDROP }}
        style={{
          width: NAV_RAIL_WIDTH,
          flexShrink: 0,
          borderRightWidth: hairline().width,
          borderColor: hairline().resting,
          backgroundColor: sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
        }}
      >
        <TitleBar
          testID="settings.shell.nav.titlebar"
          style={{
            height: SETTINGS_TITLEBAR_SAFE_HEIGHT,
            flexShrink: 0,
          }}
        />
        <View class="flex-1 min-h-0 pt-1 pb-3 px-2 gap-2">
          <Text
            testID="settings.shell.nav.title"
            role="header"
            style={{
              fontSize: tokens.typography.meta,
              fontWeight: "600",
              color: navPalette().muted,
              paddingLeft: tokens.spacing.sm,
            }}
          >
            {locale() === "zh-CN" ? "设置" : "Settings"}
          </Text>
          <SettingsSearchInput
            testID="settings.nav.search"
            size="sm"
            accessibilityLabel={copy().searchPlaceholder}
            placeholder={copy().searchPlaceholder}
            value={navSearch()}
            onChange={(e) => navSearch.set(e.value)}
          />
          <Scroll style={{ flex: 1 }} fadingEdgeLength={EDGE_FADE}>
            <View class="gap-3">
              {() => {
                const query = navSearch().trim().toLowerCase();
                const enCopy = settingsCopy("en");
                const zhCopy = settingsCopy("zh-CN");
                const matchesPage = (pageId: SettingsPageId) => {
                  if (!query) return true;
                  return [
                    pageId,
                    enCopy.nav[pageId],
                    zhCopy.nav[pageId],
                    enCopy.subtitles[pageId],
                    zhCopy.subtitles[pageId],
                  ].some((text) => text.toLowerCase().includes(query));
                };
                const matchesPlugin = (section: ResolvedSettingsSectionSlot) => {
                  if (!query) return true;
                  return [
                    section.slotKey,
                    section.label(),
                    section.subtitle() ?? "",
                  ].some((text) => text.toLowerCase().includes(query));
                };

                const pluginList = props.pluginSections ?? [];
                const navGroups = pluginList.some((s) => s.group === "system")
                  ? [...SETTINGS_NAV_GROUPS, { id: "system" as const, pages: [] as const }]
                  : SETTINGS_NAV_GROUPS;

                const secondaryPages = NATIVE_SETTINGS_PAGE_IDS.filter((p) =>
                  SECONDARY_SETTINGS_PAGE_SET.has(p),
                );
                const matchingSecondary = secondaryPages.filter(matchesPage);
                const activeIsSecondary =
                  !activePage().startsWith("plugin:") &&
                  SECONDARY_SETTINGS_PAGE_SET.has(activePage() as SettingsPageId) &&
                  secondaryPages.includes(activePage() as SettingsPageId);
                const showMore =
                  moreExpanded() ||
                  activeIsSecondary ||
                  (query.length > 0 && matchingSecondary.length > 0);

                const primarySections = navGroups
                  .map((group) => {
                    const visiblePages = group.pages.filter(
                      (p) => !SECONDARY_SETTINGS_PAGE_SET.has(p) && matchesPage(p),
                    );
                    const visiblePlugins = pluginList.filter(
                      (s) => s.group === group.id && matchesPlugin(s),
                    );
                    if (visiblePages.length === 0 && visiblePlugins.length === 0) return null;
                    return (
                      <View testID={`settings.nav.group.${group.id}`} class="gap-0.5">
                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            fontWeight: "500",
                            color: navPalette().muted,
                            paddingLeft: tokens.spacing.sm,
                            paddingBottom: 2,
                          }}
                        >
                          {copy().navGroups[group.id]}
                        </Text>
                        {visiblePages.map((pageId) => {
                          const selected = activePage() === pageId;
                          const iconEntry = SETTINGS_PAGE_ICONS[pageId];
                          return (
                            <SidebarNavItemButton
                              navId={pageId}
                              iconGlyph={iconEntry.icon}
                              label={copy().nav[pageId]}
                              selected={selected}
                              onSelect={() => selectPage(pageId)}
                            />
                          );
                        })}
                        {visiblePlugins.map((section) => {
                          const selected = activePage() === section.slotKey;
                          const iconGlyph =
                            (section.iconName && PLUGIN_SETTINGS_ICONS[section.iconName]) || Plug;
                          return (
                            <SidebarNavItemButton
                              navId={section.slotKey}
                              iconGlyph={iconGlyph}
                              label={section.label()}
                              selected={selected}
                              onSelect={() => selectAnyPage(section.slotKey)}
                            />
                          );
                        })}
                      </View>
                    );
                  })
                  .filter(Boolean);

                const hasAnyMatch = primarySections.length > 0 || matchingSecondary.length > 0;
                if (!hasAnyMatch) {
                  return (
                    <Text
                      testID="settings.nav.empty"
                      class="text-xs text-muted-foreground px-2 py-2"
                    >
                      {locale() === "zh-CN" ? "无匹配设置项" : "No matching settings"}
                    </Text>
                  );
                }

                return (
                  <View class="gap-3">
                    {primarySections}
                    {matchingSecondary.length > 0 ? (
                      <View testID="settings.nav.moreGroup" class="gap-0.5">
                        <Button
                          testID="settings.nav.more"
                          variant="ghost"
                          size="sm"
                          expandable
                          expanded={showMore}
                          accessibilityLabel={locale() === "zh-CN" ? "更多" : "More"}
                          onPress={() => moreExpanded.set(!moreExpanded())}
                          class="w-full justify-start px-2"
                        >
                          <View class="flex-row items-center gap-1.5">
                            <Icon
                              icon={showMore ? ChevronDown : ChevronRight}
                              size={13}
                              class={iconClassFor(colorScheme(), "muted")}
                            />
                            <Text class="text-xs font-medium text-muted-foreground">
                              {locale() === "zh-CN" ? "更多" : "More"}
                            </Text>
                          </View>
                        </Button>
                        {showMore
                          ? matchingSecondary.map((pageId) => {
                              const selected = activePage() === pageId;
                              const iconEntry = SETTINGS_PAGE_ICONS[pageId];
                              return (
                                <SidebarNavItemButton
                                  navId={pageId}
                                  iconGlyph={iconEntry.icon}
                                  label={copy().nav[pageId]}
                                  selected={selected}
                                  onSelect={() => selectPage(pageId)}
                                />
                              );
                            })
                          : null}
                      </View>
                    ) : null}
                  </View>
                );
              }}
            </View>
          </Scroll>
        </View>
      </View>

      <View
        testID="settings.shell.body"
        class="flex-1 min-w-0 bg-background"
      >
        <TitleBar
          testID="settings.shell.body.titlebar"
          style={{
            height: SETTINGS_TITLEBAR_SAFE_HEIGHT,
            flexShrink: 0,
          }}
        />
        <Scroll testID="settings.shell.body.scroll" style={{ flex: 1 }} fadingEdgeLength={{ ...EDGE_FADE, end: tokens.spacing.xl }}>
          <View class="pt-3 pb-10 px-6 items-center">
            <View
              style={{
                width: "100%",
                maxWidth: activePage() === "models" ? PROVIDERS_MAX_WIDTH : READING_MAX_WIDTH,
                gap: tokens.spacing.md,
              }}
            >
              <View testID="settings.shell.header" class="gap-1">
                <View class="flex-row items-center gap-1.5">
                  <Text
                    style={{
                      fontSize: 13.5,
                      fontWeight: "400",
                      color: palette().muted,
                    }}
                  >
                    {locale() === "zh-CN" ? "设置" : "Settings"}
                  </Text>
                  <Text
                    style={{
                      fontSize: 13.5,
                      color: palette().faint,
                    }}
                  >
                    {"/"}
                  </Text>
                  <Text
                    testID="settings.shell.breadcrumb.page"
                    role="header"
                    style={{
                      fontSize: 13.5,
                      fontWeight: "600",
                      color: palette().text,
                    }}
                  >
                    {() => {
                      const plugin = activePluginSection();
                      return plugin ? plugin.label() : copy().nav[activePage() as SettingsPageId];
                    }}
                  </Text>
                </View>
                {() => {
                  const plugin = activePluginSection();
                  const subtitle = plugin
                    ? plugin.subtitle()
                    : SUBTITLE_PAGES.has(activePage() as SettingsPageId)
                      ? copy().subtitles[activePage() as SettingsPageId]
                      : undefined;
                  return subtitle ? (
                    <Text
                      style={{
                        fontSize: tokens.typography.meta,
                        color: palette().muted,
                        lineHeight: 18,
                      }}
                    >
                      {subtitle}
                    </Text>
                  ) : null;
                }}
              </View>

              <View style={{ gap: SETTINGS_SECTION_TOP_GAP }}>
                {() =>
                  caps().olderHost ? (
                    <SettingsNotice testID="settings.olderHost" tone="info" message={olderHostMessage(locale(), props.onRestartHostWhenIdle ? undefined :
                        props.host.authority?.()?.capabilities.restartGuidance)}
                      action={props.onRestartHostWhenIdle ? (
                        <Button size="sm" variant="outline" onPress={props.onRestartHostWhenIdle}>
                          {tr("Restart Host if idle")}
                        </Button>
                      ) : undefined}
                    />
                  ) : hasAuthority() && caps().readOnly && activePage() !== "plugins" ? (
                    <SettingsNotice
                      testID="settings.readonly.notice"
                      tone="info"
                      title={copy().readOnlyTitle}
                      message={copy().readOnlyBody}
                    />
                  ) : null
                }
                {() => {
                  const nextKey = activePluginMountKey();
                  if (nextKey) {
                    return untracked(() => {
                      const plugin = activePluginSection();
                      if (!plugin) return null;
                      if (
                        activePluginScopeKey !== nextKey ||
                        !activePluginSlotHandle ||
                        activePluginSlotHandle.isDisposed()
                      ) {
                        disposePluginSlotHandle();
                        activePluginScopeKey = nextKey;
                        activePluginSlotHandle = props.createSettingsSlotContext
                          ? props.createSettingsSlotContext(plugin)
                          : null;
                      }
                      return activePluginSlotHandle
                        ? plugin.render(activePluginSlotHandle.context)
                        : null;
                    });
                  }
                  const page = activePage();
                  if (page === "general") {
                    return (
                      <GeneralPage
                        ctx={sharedCtx}
                        librarySettings={effectiveLibrary}
                        projects={() => props.snapshot.projects}
                        activeProjectId={() => props.snapshot.activeTarget?.projectId}
                        onSavedLibrary={(key, value) =>
                          libraryOverrides.set({ ...libraryOverrides(), [key]: value })
                        }
                        onLocaleChange={handleLocaleChange}
                        onPickFolder={props.onPickFolder}
                      />
                    );
                  }
                  if (page === "appearance") {
                    return (
                      <AppearancePage
                        ctx={sharedCtx}
                        copy={copy}
                        appearance={localAppearance}
                        onAppearanceChange={handleAppearanceChange}
                      />
                    );
                  }
                  if (page === "usage") {
                    return <UsagePage ctx={sharedCtx} />;
                  }
                  if (page === "plugins") {
                    // 握手完成前没有可靠的身份或写权限，不能提前构造绑定所有者的控制器。
                    if (!hasAuthority()) return <SettingsNotice tone="info" testID="settings.plugins.connecting" message={copy().loading} />;
                    return (
                      <PluginsMcpPage
                        ctx={sharedCtx}
                        projects={() => props.snapshot.projects}
                        activeTarget={() => props.snapshot.activeTarget}
                      />
                    );
                  }
                  if (page === "snapshots") {
                    return (
                      <SnapShotsPage
                        ctx={sharedCtx}
                        librarySettings={effectiveLibrary}
                        onSavedLibrary={(key, value) =>
                          libraryOverrides.set({ ...libraryOverrides(), [key]: value })
                        }
                      />
                    );
                  }
                  if (page === "browser") {
                    return (
                      <BrowserPage
                        ctx={sharedCtx}
                        librarySettings={effectiveLibrary}
                        initialProviderEffective={() => props.snapshot.browserProviderEffective}
                        onSavedLibrary={(key, value) =>
                          libraryOverrides.set({ ...libraryOverrides(), [key]: value })
                        }
                        projects={() => props.snapshot.projects}
                        activeTarget={() => props.snapshot.activeTarget}
                      />
                    );
                  }
                  if (page === "worktree") {
                    return <WorktreePage ctx={sharedCtx} onPickFolder={props.onPickFolder} />;
                  }
                  if (page === "hooks") {
                    return <HooksPage ctx={sharedCtx} />;
                  }
                  if (page === "models") {
                    return (
                      <ModelsPage
                        ctx={sharedCtx}
                        projects={() => props.snapshot.projects}
                        activeProjectId={() => props.snapshot.activeTarget?.projectId}
                      />
                    );
                  }
                  if (page === "session") {
                    return (
                      <SessionConfigPage
                        ctx={sharedCtx}
                        projects={() => props.snapshot.projects}
                        activeTarget={() => props.snapshot.activeTarget}
                      />
                    );
                  }
                  if (page === "cloud") {
                    return <CloudPage ctx={sharedCtx} />;
                  }
                  if (page === "trajectory") {
                    return <TrajectoryPage ctx={sharedCtx} />;
                  }
                  if (page === "mobile") {
                    return <MobilePage ctx={sharedCtx} activeProject={() =>
                      props.snapshot.projects.find(p => p.projectId === props.snapshot.activeTarget?.projectId)
                    } />;
                  }
                  return (
                    <DiagnosticsPage
                      ctx={sharedCtx}
                      projects={() => props.snapshot.projects}
                      activeTarget={() => props.snapshot.activeTarget}
                    />
                  );
                }}
              </View>
            </View>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

export type NativeSettingsWindowProps = NativeSettingsViewProps & {
  onClose: () => void;
};

export function NativeSettingsWindow(props: NativeSettingsWindowProps) {
  const blurListeners = new Set<() => void>();
  const notifyBlur = () => {
    for (const listener of [...blurListeners]) listener();
  };
  const subscribeWindowBlur = (listener: () => void) => {
    blurListeners.add(listener);
    return () => {
      blurListeners.delete(listener);
    };
  };
  cleanup(() => {
    notifyBlur();
    blurListeners.clear();
  });

  return (
    <Window
      id={NATIVE_SETTINGS_WINDOW_ID}
      title={settingsCopy(uiLocale()).windowTitle}
      titleBar={NATIVE_SETTINGS_WINDOW_TITLE_BAR}
      backdrop={WINDOW_BACKDROP}
      transparent={transparentNavigation()}
      defaultSize={{ width: 1080, height: 760 }}
      defaultPosition="center"
      minSize={NATIVE_SETTINGS_WINDOW_MIN_SIZE}
      open={true}
      closeOnPress={true}
      onFocusChange={(event) => {
        if (!event.focused) notifyBlur();
      }}
      onOpenChange={(event) => {
        if (!event.open) {
          notifyBlur();
          props.onClose();
        }
      }}
    >
      <NativeSettingsView
        host={props.host}
        snapshot={props.snapshot}
        appearance={props.appearance}
        locale={props.locale}
        initialPage={props.initialPage}
        readOnly={props.readOnly}
        storage={props.storage}
        native={props.native}
        appUpdates={props.appUpdates}
        networkPolicy={props.networkPolicy}
        power={props.power}
        pluginSections={props.pluginSections}
        createSettingsSlotContext={props.createSettingsSlotContext}
        onAppearanceChange={props.onAppearanceChange}
        onLocaleChange={props.onLocaleChange}
        onPickFolder={props.onPickFolder}
        onRestartHostWhenIdle={props.onRestartHostWhenIdle}
        onRefreshShell={props.onRefreshShell}
        onModelsChanged={props.onModelsChanged}
        onTrySkillInDraft={props.onTrySkillInDraft}
        onEscape={props.onClose}
        onWindowBlur={subscribeWindowBlur}
      />
      <Notices windowId={NATIVE_SETTINGS_WINDOW_ID} />
    </Window>
  );
}
