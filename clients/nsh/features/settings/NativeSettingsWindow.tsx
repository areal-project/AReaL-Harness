import type { AppUpdates } from "../../shared/appUpdates";
import { tr, uiLocale } from "../../shared/i18n";
import { Icon } from "nsh-icon";
import {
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
} from "nsh-icon-lucide";
import { keymap, Scroll, Text, View, cleanup, colorScheme, computed, effect, signal, untracked } from "nsh";
import type { ManagedSlotContext } from "../../shared/slotContext";
import type { ResolvedSettingsSectionSlot } from "../../shared/slotRegistry";
import { TitleBar } from "nsh/base";
import { Window, windowState } from "nsh/desktop";
import { Button } from "nsh-longbridge";
import {
  SettingsNotice,
  type SettingsLocale,
} from "../../components/settings-kit";
import {
  EDGE_FADE,
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_NAV_WIDTH,
  SIDEBAR_BACKDROP,
  TITLE_BAR_HEIGHT,
  WINDOW_BACKDROP,
  iconClassFor,
  navSelectedFill,
  sidebarSurfaceTint,
} from "../../ui-kit/design";
import { layerStack } from "../../ui-kit/layerStack";
import { materialPalette } from "../../ui-kit/material";
import { hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import type { ScopedAppearancePreference } from "../surfaces/ManageWindow";
import type { SettingsContext, SettingsStorage, SettingsTransport } from "./controls";
import {
  NATIVE_SETTINGS_PAGE_IDS,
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
import { LabsPage, MobilePage } from "./pages/MobileAndLabsPages";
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
const SUBTITLE_PAGES = new Set<SettingsPageId>(["browser", "worktree", "hooks", "mobile", "labs"]);

/** 15 个设置页侧栏语义图标（严格 1:1 对齐 Electron ANCHORS 基准，两两互不重复）。 */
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
  labs: { name: "Beaker", icon: Beaker },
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
      class="flex-1 flex-row bg-background"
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
        <View
          style={{
            flex: 1,
            minHeight: 0,
            paddingTop: 4,
            paddingBottom: tokens.spacing.md,
            paddingLeft: tokens.spacing.sm,
            paddingRight: tokens.spacing.sm,
            gap: tokens.spacing.sm,
          }}
        >
          <Text testID="settings.shell.nav.title" role="header" style={{ fontSize: tokens.typography.title, fontWeight: "600", color: navPalette().text, paddingLeft: tokens.spacing.sm, paddingBottom: tokens.spacing.xs }}>
            {locale() === "zh-CN" ? "设置" : "Settings"}
          </Text>
          <Scroll style={{ flex: 1 }} fadingEdgeLength={EDGE_FADE}>
            <View style={{ gap: tokens.spacing.md }}>
              {() => {
                const pluginList = props.pluginSections ?? [];
                const navGroups = pluginList.some((s) => s.group === "system")
                  ? [...SETTINGS_NAV_GROUPS, { id: "system" as const, pages: [] as const }]
                  : SETTINGS_NAV_GROUPS;
                const renderNavButton = (
                  navId: string,
                  iconGlyph: string,
                  label: string,
                  selected: boolean,
                  onSelect: () => void,
                ) => (
                  <Button
                    testID={`settings.nav.${navId}`}
                    variant="ghost"
                    size="sm"
                    selected={selected}
                    accessibilityLabel={label}
                    accessibilityState={{ selected }}
                    onPress={onSelect}
                    style={{
                      justifyContent: "flex-start",
                      height: 32,
                      width: "100%",
                      borderRadius: tokens.radius.sm,
                      borderCurve: "continuous",
                      backgroundColor: selected
                        ? navSelectedFill(colorScheme())
                        : "transparent",
                    }}
                  >
                    <View
                      style={{
                        flex: 1,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: tokens.spacing.sm,
                        minWidth: 0,
                      }}
                    >
                      <Icon
                        icon={iconGlyph}
                        size={15}
                        class={iconClassFor(colorScheme(), selected ? "default" : "muted")}
                      />
                      <Text
                        style={{
                          flex: 1,
                          fontSize: tokens.typography.body - 1,
                          fontWeight: selected ? "500" : "400",
                          color: selected ? navPalette().text : navPalette().mutedInk,
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {label}
                      </Text>
                    </View>
                  </Button>
                );
                return navGroups.map((group) => {
                  const groupPlugins = pluginList.filter((s) => s.group === group.id);
                  return (
                    <View testID={`settings.nav.group.${group.id}`} style={{ gap: 2 }}>
                      <Text
                        style={{
                          fontSize: tokens.typography.micro,
                          fontWeight: "400",
                          color: navPalette().muted,
                          paddingLeft: tokens.spacing.sm,
                          paddingBottom: 2,
                        }}
                      >
                        {copy().navGroups[group.id]}
                      </Text>
                      {group.pages.map((pageId) => {
                        const selected =
                          activePage() === pageId ||
                          (activePage() === "diagnostics" && pageId === "general");
                        const iconEntry = SETTINGS_PAGE_ICONS[pageId];
                        return renderNavButton(
                          pageId,
                          iconEntry.icon,
                          copy().nav[pageId],
                          selected,
                          () => selectPage(pageId),
                        );
                      })}
                      {groupPlugins.map((section) => {
                        const selected = activePage() === section.slotKey;
                        const iconGlyph =
                          (section.iconName && PLUGIN_SETTINGS_ICONS[section.iconName]) || Plug;
                        return renderNavButton(
                          section.slotKey,
                          iconGlyph,
                          section.label(),
                          selected,
                          () => selectAnyPage(section.slotKey),
                        );
                      })}
                    </View>
                  );
                });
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
          <View
            style={{
              paddingTop: tokens.spacing.md,
              paddingBottom: tokens.spacing.xl + tokens.spacing.lg,
              paddingLeft: tokens.spacing.xl,
              paddingRight: tokens.spacing.xl,
              alignItems: "center",
            }}
          >
            <View
              style={{
                width: "100%",
                maxWidth: READING_MAX_WIDTH,
                gap: tokens.spacing.xl,
              }}
            >
              <View testID="settings.shell.header" style={{ gap: tokens.spacing.xs }}>
                <Text
                  role="header"
                  style={{
                    fontSize: tokens.typography.title + 2,
                    fontWeight: "600",
                    color: palette().text,
                  }}
                >
                  {() => {
                    const plugin = activePluginSection();
                    return plugin ? plugin.label() : copy().nav[activePage() as SettingsPageId];
                  }}
                </Text>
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
                        fontSize: tokens.typography.meta + 1,
                        color: palette().muted,
                        lineHeight: 19,
                      }}
                    >
                      {subtitle}
                    </Text>
                  ) : null;
                }}
              </View>

              <View style={{ gap: tokens.spacing.lg }}>
                {() =>
                  caps().olderHost ? (
                    <SettingsNotice testID="settings.olderHost" tone="info" message={olderHostMessage(locale(), props.onRestartHostWhenIdle ? undefined :
                        props.host.authority?.()?.capabilities.restartGuidance)}
                      action={props.onRestartHostWhenIdle ? (
                        <Button size="xs" variant="outline" onPress={props.onRestartHostWhenIdle}>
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
                  if (page === "labs") {
                    return <LabsPage ctx={sharedCtx} />;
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
