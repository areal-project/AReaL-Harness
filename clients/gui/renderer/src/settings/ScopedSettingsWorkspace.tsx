import {
  ActionButton,
  Badge,
  Button,
  EmptyState,
  FeedbackNotice,
  Input,
  SegmentedControl,
} from "@areal/ui-web";
import { applyThemeWithoutTransitions } from "@areal/ui-web/theme";
import { SettingsGroupCard, SettingsRow, SettingsSection } from "@areal/harness-ui/compositions";
import { Activity } from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { currentErrorText } from "../errors/currentErrorText.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type {
  Action,
  CommandName,
  CommandParams,
  CommandResponse,
  Data,
  PlatformServices,
  Snapshot,
} from "../services.js";
import { modelRecord, outcomeUnknown, readLibraryRequest } from "../services.js";
import { AppearanceSettings } from "./DisplaySettings.js";
import { NotificationSettings } from "./NotificationSettings.js";
import { SettingsBadge, SettingsSelect, SettingsSwitch } from "./SettingsPageParts.js";
import {
  SettingsNavigation,
  type SettingsNavigationGroup,
  SettingsPage,
} from "./SettingsWorkspace.js";
import {
  setApplicationPreferences,
  useAppearance,
  useApplicationPreferences,
} from "./applicationPreferences.js";
import { settingsLabel, settingsNavigationGroups, settingsSubtitle } from "./settingsNavigation.js";

const UsageDashboard = lazy(() =>
  import("./UsageDashboard.js").then((module) => ({ default: module.UsageDashboard })),
);

const SAFE_FALLBACK_PAGES_READONLY = ["appearance", "Labs"] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export type ScopedWriteDomain = "library" | "worktree" | "providers" | "trajectory";
type ScopedAppearanceToken = "light" | "dark" | "system";
type ScopedThemeId = "system" | "soft-glass" | "data-dense";

export type PendingUnknownEntry = {
  commandId: string;
  domain: ScopedWriteDomain;
  controlKey: string;
  checking: boolean;
  stillPending: boolean;
};

export type ReconcileBanner = {
  tone: "info" | "error";
  message: string;
};

type ScopedAppearanceSyncPayload = {
  theme: ScopedAppearanceToken;
  uiFontSize: number;
  resolvedScheme?: "light" | "dark";
  canChooseTaskFolder?: boolean;
};

type ScopedBridgeWindow = Window & {
  arealApplyScopedAppearance?: (payload: ScopedAppearanceSyncPayload) => boolean;
  __arealPendingScopedAppearance?: ScopedAppearanceSyncPayload;
};

function toAppearanceToken(themeId: string): ScopedAppearanceToken {
  if (themeId === "soft-glass") return "light";
  if (themeId === "data-dense") return "dark";
  return "system";
}

function fromAppearanceToken(token: ScopedAppearanceToken): ScopedThemeId {
  if (token === "light") return "soft-glass";
  if (token === "dark") return "data-dense";
  return "system";
}

function clampFontSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 12 || value > 18) {
    return null;
  }
  return value;
}

function extractUnknownCommandId(cause: unknown): string | null {
  if (!outcomeUnknown(cause) || !cause || typeof cause !== "object") return null;
  const commandId = (cause as { commandId?: unknown }).commandId;
  if (typeof commandId !== "string" || commandId === NIL_UUID || !UUID_PATTERN.test(commandId)) {
    return null;
  }
  return commandId;
}

function applyScopedTheme(theme: { platform?: string; dark: boolean; id: string }) {
  const root = document.documentElement;
  root.classList.toggle("platform-mac-desktop", theme.platform === "darwin");
  applyThemeWithoutTransitions(root, () => {
    root.classList.toggle("dark", theme.dark);
    root.classList.toggle("theme-areal-light", !theme.dark);
    root.classList.toggle("theme-areal-dark", theme.dark);
    root.style.colorScheme = theme.dark ? "dark" : "light";
  });
}

export type ResolvedScopedSettingsCapabilities = {
  pages: readonly string[];
  writableOps: ReadonlySet<string>;
  fromHost: boolean;
};

/**
 * 仅消费 Host 在 hello / shell.subscribe 中显式下发的 scopedSettingsCapabilities，
 * 绝不从 writeMethods 反推页面或写权限；旧 Host 缺字段时收敛到只读最小回退集合且禁止任何写入。
 */
export function resolveScopedSettingsCapabilities(
  services: PlatformServices,
  snapshot?: Snapshot,
): ResolvedScopedSettingsCapabilities {
  const projected = snapshot?.scopedSettingsCapabilities ?? services.capabilities?.scopedSettings;
  if (projected) {
    return {
      pages: projected.pages.filter((page) => page !== "SnapShots"),
      writableOps: new Set(projected.writableOps),
      fromHost: true,
    };
  }
  return {
    pages: SAFE_FALLBACK_PAGES_READONLY,
    writableOps: new Set(),
    fromHost: false,
  };
}

function useScopedCopy() {
  const { t } = useI18n();
  return useMemo(
    () => ({
      readOnlyNotice: t("settings.scoped.readOnlyNotice"),
      taskFolderConfigured: t("settings.scoped.taskFolderConfigured"),
      taskFolderDefault: t("settings.scoped.taskFolderDefault"),
      taskFolderHint: t("settings.scoped.taskFolderHint"),
      taskFolderReadOnlyHint: t("settings.scoped.taskFolderReadOnlyHint"),
      save: t("settings.scoped.save"),
      saved: t("settings.scoped.saved"),
      refresh: t("settings.scoped.refresh"),
      loading: t("settings.scoped.loading"),
      noProjects: t("settings.scoped.noProjects"),
      project: t("settings.scoped.project"),
      plugins: t("settings.scoped.plugins"),
      mcpServers: t("settings.scoped.mcpServers"),
      skills: t("settings.scoped.skills"),
      emptyList: t("settings.scoped.emptyList"),
      pluginsManageHint: t("settings.scoped.pluginsManageHint"),
      browserRuntimeTitle: t("settings.scoped.browserRuntimeTitle"),
      browserRuntimePhase: t("settings.scoped.browserRuntimePhase"),
      browserEffectiveMode: t("settings.scoped.browserEffectiveMode"),
      browserConfiguredMode: t("settings.scoped.browserConfiguredMode"),
      browserConfiguredInvalid: t("settings.scoped.browserConfiguredInvalid"),
      browserDisabledInvalidHint: t("settings.scoped.browserDisabledInvalidHint"),
      browserDisabledByConfigHint: t("settings.scoped.browserDisabledByConfigHint"),
      browserManualPreviewAvailable: t("settings.scoped.browserManualPreviewAvailable"),
      browserRestartRequired: t("settings.scoped.browserRestartRequired"),
      browserManageHint: t("settings.scoped.browserManageHint"),
      worktreePrefixLabel: t("settings.scoped.worktreePrefixLabel"),
      worktreePrefixDesc: t("settings.scoped.worktreePrefixDesc"),
      worktreeRootHint: t("settings.scoped.worktreeRootHint"),
      worktreeDefaultsTitle: t("settings.scoped.worktreeDefaultsTitle"),
      worktreeListTitle: t("settings.scoped.worktreeListTitle"),
      hooksTitle: t("settings.scoped.hooksTitle"),
      hooksManageHint: t("settings.scoped.hooksManageHint"),
      providersDefaultTitle: t("settings.scoped.providersDefaultTitle"),
      providersCatalogTitle: t("settings.scoped.providersCatalogTitle"),
      providersSetDefault: t("settings.scoped.providersSetDefault"),
      providersSetDefaultApply: t("settings.scoped.providersSetDefaultApply"),
      providersManageHint: t("settings.scoped.providersManageHint"),
      providersNoModels: t("settings.scoped.providersNoModels"),
      sessionReadOnlyTitle: t("settings.scoped.sessionReadOnlyTitle"),
      sessionReadOnlyDesc: t("settings.scoped.sessionReadOnlyDesc"),
      cloudTitle: t("settings.scoped.cloudTitle"),
      cloudStatusLabel: t("settings.scoped.cloudStatusLabel"),
      cloudConfigured: t("settings.scoped.cloudConfigured"),
      cloudNotConfigured: t("settings.scoped.cloudNotConfigured"),
      cloudManageHint: t("settings.scoped.cloudManageHint"),
      trajectoryQueueTitle: t("settings.scoped.trajectoryQueueTitle"),
      trajectoryQueueSummary: t("settings.scoped.trajectoryQueueSummary"),
      trajectoryRetry: t("settings.scoped.trajectoryRetry"),
      trajectoryManageHint: t("settings.scoped.trajectoryManageHint"),
      mobileStatusTitle: t("settings.scoped.mobileStatusTitle"),
      mobileDevicesTitle: t("settings.scoped.mobileDevicesTitle"),
      mobileManageHint: t("settings.scoped.mobileManageHint"),
      diagnosticsHostTitle: t("settings.scoped.diagnosticsHostTitle"),
      diagnosticsProjectsTitle: t("settings.scoped.diagnosticsProjectsTitle"),
      diagnosticsManageHint: t("settings.scoped.diagnosticsManageHint"),
      enabled: t("settings.scoped.enabled"),
      disabled: t("settings.scoped.disabled"),
      connected: t("settings.scoped.connected"),
      disconnected: t("settings.scoped.disconnected"),
      busy: t("settings.scoped.busy"),
      idle: t("settings.scoped.idle"),
      unknownOutcomeNotice: t("settings.scoped.unknownOutcomeNotice"),
      unknownStillPending: t("settings.scoped.unknownStillPending"),
      unknownRejected: t("settings.scoped.unknownRejected"),
      unknownConfirmed: t("settings.scoped.unknownConfirmed"),
      checkOriginalStatus: t("settings.scoped.checkOriginalStatus"),
      checkingStatus: t("settings.scoped.checkingStatus"),
      sectionUnavailable: t("settings.scoped.sectionUnavailable"),
      sessionTargetLabel: t("settings.scoped.sessionTargetLabel"),
      sessionNoTarget: t("settings.scoped.sessionNoTarget"),
      sessionInspectUnavailable: t("settings.scoped.sessionInspectUnavailable"),
      sessionModelLabel: t("settings.scoped.sessionModelLabel"),
      sessionPermissionLabel: t("settings.scoped.sessionPermissionLabel"),
      sessionReadOnlyMode: t("settings.scoped.sessionReadOnlyMode"),
      labsEmptyTitle: t("settings.scoped.labsEmptyTitle"),
      labsEmptyDesc: t("settings.scoped.labsEmptyDesc"),
    }),
    [t],
  );
}

function ScopedReadOnlyHint({ text }: { text: string }) {
  return (
    <p className="settings-section-desc" data-scoped-readonly-hint="true">
      {text}
    </p>
  );
}

function ScopedUnknownNotices({
  entries,
  banner,
  onReconcile,
}: {
  entries: PendingUnknownEntry[];
  banner?: ReconcileBanner;
  onReconcile: (controlKey: string) => void;
}) {
  const copy = useScopedCopy();
  return (
    <>
      {banner && <FeedbackNotice tone={banner.tone} layout="stacked" message={banner.message} />}
      {entries.map((entry) => (
        <div key={entry.controlKey} data-scoped-unknown-command={entry.commandId}>
          <FeedbackNotice
            tone="warning"
            layout="stacked"
            message={entry.stillPending ? copy.unknownStillPending : copy.unknownOutcomeNotice}
            actions={
              <Button
                variant="outline"
                size="sm"
                disabled={entry.checking}
                onClick={() => onReconcile(entry.controlKey)}
              >
                {entry.checking ? copy.checkingStatus : copy.checkOriginalStatus}
              </Button>
            }
          />
        </div>
      ))}
    </>
  );
}

function ScopedGeneralPage({
  settings,
  action,
  services,
  canWriteLibrary,
  canChooseTaskFolder,
  onSavedLibrarySetting,
  pendingUnknowns,
  reconcileBanner,
  onUnknownWrite,
  onReconcile,
  onDiagnostics,
}: {
  settings: Data;
  action: Action;
  services: PlatformServices;
  canWriteLibrary: boolean;
  canChooseTaskFolder: boolean;
  onSavedLibrarySetting: (key: string, value: unknown) => void;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanner?: ReconcileBanner;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
  onDiagnostics?: () => void;
}) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const prefs = useApplicationPreferences();
  const [projectlessSummary, setProjectlessSummary] = useState<{
    directoryConfigured: boolean;
  } | null>(null);
  const [projectlessFailed, setProjectlessFailed] = useState(false);
  const [terminalFontDraft, setTerminalFontDraft] = useState(
    String(settings.terminalFontFamily ?? ""),
  );
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [savedKey, setSavedKey] = useState("");
  const pending = useRef(false);

  const generalUnknowns = useMemo(
    () =>
      Object.values(pendingUnknowns).filter(
        (entry) => entry.domain === "library" && !entry.controlKey.startsWith("library:browser"),
      ),
    [pendingUnknowns],
  );
  const isControlLocked = useCallback(
    (key: string) => Boolean(pendingUnknowns[`library:${key}`] || pendingUnknowns["library:*"]),
    [pendingUnknowns],
  );
  const hasNotificationUnknown = useMemo(
    () =>
      Boolean(pendingUnknowns["library:*"]) ||
      [
        "turnNotifications",
        "notificationSound",
        "permissionNotifications",
        "questionNotifications",
        "taskNotifications",
      ].some((key) => Boolean(pendingUnknowns[`library:${key}`])),
    [pendingUnknowns],
  );

  useEffect(() => {
    setTerminalFontDraft(String(settings.terminalFontFamily ?? ""));
  }, [settings.terminalFontFamily]);

  useEffect(() => {
    if (!services.scopedSettingsRead) return;
    let active = true;
    void services
      .scopedSettingsRead("projectless.summary")
      .then((res) => {
        if (active && res && typeof res.directoryConfigured === "boolean") {
          setProjectlessSummary({ directoryConfigured: res.directoryConfigured });
          setProjectlessFailed(false);
        }
      })
      .catch(() => {
        if (active) setProjectlessFailed(true);
      });
    return () => {
      active = false;
    };
  }, [services]);

  const saveLibrary = useCallback(
    async (key: string, value: string | boolean) => {
      if (!canWriteLibrary || pending.current || isControlLocked(key)) return;
      pending.current = true;
      setSavingKey(key);
      setError("");
      setSavedKey("");
      try {
        await action("library", readLibraryRequest({ operation: "settings", key, value }));
        onSavedLibrarySetting(key, value);
        setSavedKey(key);
      } catch (cause) {
        const unknownId = extractUnknownCommandId(cause);
        if (unknownId) {
          onUnknownWrite(`library:${key}`, "library", unknownId);
        } else {
          setError(currentErrorText(cause));
        }
      } finally {
        pending.current = false;
        setSavingKey(null);
      }
    },
    [action, canWriteLibrary, isControlLocked, onSavedLibrarySetting, onUnknownWrite],
  );

  // 透传给 NotificationSettings 的受控 action，保存后同步更新本地覆盖值；丢失回执时锁定原操作等待父连接核对。
  const libraryAction = useCallback<Action>(
    async <N extends CommandName, P extends CommandParams<N>>(
      name: N,
      params: P,
    ): Promise<CommandResponse<N, P>> => {
      const key =
        name === "library" && params && typeof params === "object" && "key" in params
          ? String(params.key)
          : "";
      if (key && isControlLocked(key)) {
        throw new Error(copy.unknownOutcomeNotice);
      }
      try {
        const result = await action(name, params);
        if (
          name === "library" &&
          params &&
          typeof params === "object" &&
          "key" in params &&
          typeof params.key === "string" &&
          "value" in params
        ) {
          onSavedLibrarySetting(params.key, params.value);
        }
        return result;
      } catch (cause) {
        const unknownId = extractUnknownCommandId(cause);
        if (unknownId && key) {
          onUnknownWrite(`library:${key}`, "library", unknownId);
          throw new Error(copy.unknownOutcomeNotice);
        }
        throw cause;
      }
    },
    [action, copy.unknownOutcomeNotice, isControlLocked, onSavedLibrarySetting, onUnknownWrite],
  );

  return (
    <div className="settings-sections" data-scoped-settings-page="general">
      <ScopedUnknownNotices
        entries={generalUnknowns}
        banner={reconcileBanner}
        onReconcile={onReconcile}
      />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection title={t("settings.language")}>
        <SettingsGroupCard>
          <SettingsRow
            label={t("settings.language")}
            description={t("settings.language.description")}
            control={
              <SettingsSelect
                aria-label={t("settings.language")}
                value={prefs.locale}
                onValueChange={(locale) =>
                  setApplicationPreferences({ locale: locale as "zh-CN" | "en" })
                }
              >
                <option value="zh-CN">简体中文</option>
                <option value="en">English</option>
              </SettingsSelect>
            }
          />
        </SettingsGroupCard>
      </SettingsSection>

      {services.scopedSettingsRead && !projectlessFailed && (
        <SettingsSection title={t("settings.displaySettings.filesAndOpening")}>
          <SettingsGroupCard>
            <SettingsRow
              label={t("settings.projectlessDirectorySetting.folderForTasksOutsideProjects")}
              description={canChooseTaskFolder ? copy.taskFolderHint : copy.taskFolderReadOnlyHint}
              control={
                <SettingsBadge>
                  {projectlessSummary
                    ? projectlessSummary.directoryConfigured
                      ? copy.taskFolderConfigured
                      : copy.taskFolderDefault
                    : copy.loading}
                </SettingsBadge>
              }
            />
          </SettingsGroupCard>
        </SettingsSection>
      )}

      <SettingsSection title={t("settings.desktop.terminal")}>
        <SettingsGroupCard>
          <SettingsRow
            label={t("settings.desktop.inheritTerminal")}
            description={t("settings.desktop.inheritTerminalDescription")}
            control={
              <SettingsSwitch
                aria-label={t("settings.desktop.inheritTerminal")}
                checked={settings.terminalInheritSystemProfile !== false}
                disabled={
                  !canWriteLibrary ||
                  savingKey !== null ||
                  isControlLocked("terminalInheritSystemProfile")
                }
                onCheckedChange={(value) => void saveLibrary("terminalInheritSystemProfile", value)}
              />
            }
          />
          <SettingsRow
            label={t("settings.desktop.terminalFont")}
            description={t("settings.desktop.terminalFontDescription")}
            control={
              canWriteLibrary ? (
                <ActionButton
                  disabled={
                    savingKey !== null ||
                    isControlLocked("terminalFontFamily") ||
                    terminalFontDraft.trim() === String(settings.terminalFontFamily ?? "")
                  }
                  onClick={() => void saveLibrary("terminalFontFamily", terminalFontDraft.trim())}
                >
                  {copy.save}
                </ActionButton>
              ) : undefined
            }
            detail={
              <>
                <Input
                  aria-label={t("settings.desktop.terminalFont")}
                  value={terminalFontDraft}
                  placeholder={t("settings.desktop.terminalFontPlaceholder")}
                  disabled={
                    !canWriteLibrary || savingKey !== null || isControlLocked("terminalFontFamily")
                  }
                  spellCheck={false}
                  onChange={(event) => {
                    setTerminalFontDraft(event.target.value);
                    setSavedKey("");
                    setError("");
                  }}
                />
                {savedKey === "terminalFontFamily" && (
                  <p role="status" className="settings-section-desc">
                    {copy.saved}
                  </p>
                )}
              </>
            }
          />
        </SettingsGroupCard>
      </SettingsSection>

      <SettingsSection title={t("settings.displaySettings.power")}>
        <SettingsGroupCard>
          <SettingsRow
            label={t("settings.displaySettings.preventSystemSleepWhileRunning")}
            description={t("settings.displaySettings.keepTheSystemAwakeWhileTasksRun")}
            control={
              <SettingsSwitch
                aria-label={t("settings.displaySettings.preventSystemSleepWhileRunning")}
                checked={settings.preventSleep !== false}
                disabled={!canWriteLibrary || savingKey !== null || isControlLocked("preventSleep")}
                onCheckedChange={(value) => void saveLibrary("preventSleep", value)}
              />
            }
          />
          <SettingsRow
            label={t("settings.displaySettings.followUpBehavior")}
            description={t("settings.displaySettings.howNewMessagesAreSentWhileRunning")}
            control={
              <SegmentedControl
                ariaLabel={t("settings.displaySettings.followUpBehavior")}
                items={[
                  { label: t("settings.displaySettings.queue"), value: "queue" },
                  { label: t("settings.displaySettings.steer"), value: "steer" },
                ]}
                value={settings.busyEnter === "steer" ? "steer" : "queue"}
                disabled={!canWriteLibrary || savingKey !== null || isControlLocked("busyEnter")}
                onValueChange={(value) => void saveLibrary("busyEnter", value)}
              />
            }
          />
        </SettingsGroupCard>
      </SettingsSection>

      <NotificationSettings
        settings={settings}
        action={canWriteLibrary && !hasNotificationUnknown ? libraryAction : undefined}
        connected={canWriteLibrary && !hasNotificationUnknown}
      />

      {onDiagnostics && (
        <SettingsSection title={t("settings.service.title")}>
          <SettingsGroupCard>
            <SettingsRow
              label={t("settings.diagnostics.details")}
              description={t("settings.diagnostics.description")}
              control={
                <ActionButton onClick={onDiagnostics}>
                  {t("settings.diagnostics.open")}
                </ActionButton>
              }
            />
          </SettingsGroupCard>
        </SettingsSection>
      )}
    </div>
  );
}

function ScopedAppearancePage({
  theme,
  fontSize,
  setTheme,
  setFontSize,
}: {
  theme: ScopedThemeId;
  fontSize: number;
  setTheme: (next: string) => void;
  setFontSize: (next: number) => void;
}) {
  return (
    <div data-scoped-settings-page="appearance">
      <AppearanceSettings
        theme={theme}
        setTheme={setTheme}
        fontSize={fontSize}
        setFontSize={setFontSize}
      />
    </div>
  );
}

function ScopedBrowserPage({
  settings,
  action,
  services,
  snapshot,
  canWriteLibrary,
  onSavedLibrarySetting,
  pendingUnknowns,
  reconcileBanner,
  onUnknownWrite,
  onReconcile,
}: {
  settings: Data;
  action: Action;
  services: PlatformServices;
  snapshot?: Snapshot;
  canWriteLibrary: boolean;
  onSavedLibrarySetting: (key: string, value: unknown) => void;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanner?: ReconcileBanner;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
}) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const [runtime, setRuntime] = useState<Data | null>(null);
  const [effective, setEffective] = useState<Data | null>(
    (snapshot?.browserProviderEffective as Data | undefined) ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const browserUnknowns = useMemo(
    () =>
      Object.values(pendingUnknowns).filter(
        (entry) =>
          entry.domain === "library" &&
          (entry.controlKey.startsWith("library:browser") || entry.controlKey === "library:*"),
      ),
    [pendingUnknowns],
  );
  const isControlLocked = useCallback(
    (key: string) => Boolean(pendingUnknowns[`library:${key}`] || pendingUnknowns["library:*"]),
    [pendingUnknowns],
  );

  useEffect(() => {
    if (snapshot?.browserProviderEffective) {
      setEffective(snapshot.browserProviderEffective as Data);
    }
  }, [snapshot?.browserProviderEffective]);

  useEffect(() => {
    if (!services.scopedSettingsRead) return;
    let active = true;
    void Promise.allSettled([
      services.scopedSettingsRead("browser.runtime.status"),
      services.scopedSettingsRead("browser.provider.effective"),
    ]).then(([runtimeRes, providerRes]) => {
      if (!active) return;
      if (runtimeRes.status === "fulfilled" && runtimeRes.value) setRuntime(runtimeRes.value);
      if (providerRes.status === "fulfilled" && providerRes.value) setEffective(providerRes.value);
    });
    return () => {
      active = false;
    };
  }, [services]);

  const save = async (key: string, value: string | boolean) => {
    if (!canWriteLibrary || pending.current || isControlLocked(key)) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action("library", readLibraryRequest({ operation: "settings", key, value }));
      onSavedLibrarySetting(key, value);
    } catch (cause) {
      const unknownId = extractUnknownCommandId(cause);
      if (unknownId) {
        onUnknownWrite(`library:${key}`, "library", unknownId);
      } else {
        setError(currentErrorText(cause));
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="settings-sections" data-scoped-settings-page="browser">
      <ScopedUnknownNotices
        entries={browserUnknowns}
        banner={reconcileBanner}
        onReconcile={onReconcile}
      />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      {(runtime || effective) && (
        <SettingsSection title={copy.browserRuntimeTitle}>
          <SettingsGroupCard>
            {runtime && (
              <SettingsRow
                label={copy.browserRuntimePhase}
                description={
                  runtime.recoveryAction
                    ? t("settings.scoped.browserRecoveryAction", {
                        action: String(runtime.recoveryAction),
                      })
                    : undefined
                }
                control={<SettingsBadge>{String(runtime.phase ?? "unknown")}</SettingsBadge>}
              />
            )}
            {effective && (
              <>
                <SettingsRow
                  label={copy.browserEffectiveMode}
                  description={[
                    String(effective.reason ?? ""),
                    effective.effectiveMode === "disabled"
                      ? effective.reason === "invalidConfig"
                        ? copy.browserDisabledInvalidHint
                        : copy.browserDisabledByConfigHint
                      : "",
                    effective.effectiveMode === "disabled" && runtime?.phase === "ready"
                      ? copy.browserManualPreviewAvailable
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  control={
                    <SettingsBadge>{String(effective.effectiveMode ?? "disabled")}</SettingsBadge>
                  }
                />
                <SettingsRow
                  label={copy.browserConfiguredMode}
                  description={
                    effective.restartRequiredToApply ? copy.browserRestartRequired : undefined
                  }
                  control={
                    <SettingsBadge>
                      {effective.configuredMode === null
                        ? copy.browserConfiguredInvalid
                        : String(effective.configuredMode ?? "auto")}
                    </SettingsBadge>
                  }
                />
              </>
            )}
          </SettingsGroupCard>
          <ScopedReadOnlyHint text={copy.browserManageHint} />
        </SettingsSection>
      )}
      <SettingsSection title={t("settings.browserSettings.general")}>
        <SettingsGroupCard>
          <SettingsRow
            label={t("settings.browserSettings.openWebURLsAndLinksIn")}
            control={
              <SettingsSelect
                aria-label={t("settings.browserSettings.openWebURLsAndLinksIn")}
                value={settings.browserLinkTarget ?? "external"}
                disabled={!canWriteLibrary || busy || isControlLocked("browserLinkTarget")}
                onValueChange={(value) => void save("browserLinkTarget", value)}
              >
                <option value="internal">{t("settings.browserSettings.inApp")}</option>
                <option value="external">{t("settings.browserSettings.defaultBrowser")}</option>
              </SettingsSelect>
            }
          />
          <SettingsRow
            label={t("settings.browserSettings.openLocalURLsIn")}
            description={t("settings.browserSettings.forLocalDevelopmentSites")}
            control={
              <SettingsSelect
                aria-label={t("settings.browserSettings.openLocalURLsIn")}
                value={settings.browserLocalTarget ?? "internal"}
                disabled={!canWriteLibrary || busy || isControlLocked("browserLocalTarget")}
                onValueChange={(value) => void save("browserLocalTarget", value)}
              >
                <option value="internal">{t("settings.browserSettings.inApp")}</option>
                <option value="external">{t("settings.browserSettings.defaultBrowser")}</option>
              </SettingsSelect>
            }
          />
          <SettingsRow
            label={t("settings.browserSettings.showFullURL")}
            description={t("settings.browserSettings.showPathsQueryParametersAndFragmentsIn")}
            control={
              <SettingsSwitch
                aria-label={t("settings.browserSettings.showFullURL")}
                checked={settings.browserFullAddress === true}
                disabled={!canWriteLibrary || busy || isControlLocked("browserFullAddress")}
                onCheckedChange={(value) => void save("browserFullAddress", value)}
              />
            }
          />
        </SettingsGroupCard>
        {!canWriteLibrary && <ScopedReadOnlyHint text={copy.readOnlyNotice} />}
      </SettingsSection>
    </div>
  );
}

type ScopedPluginSectionState = {
  items: Data[];
  error: string;
};

// 限域 Host 按项目返回技能摘要，不要求桌面管理命令的线程或 Agent 配置身份。
async function readScopedSkills(
  workbench: PlatformServices["workbench"],
  projectId: string,
  unavailable: string,
) {
  const result = await workbench?.call("manage", { operation: "skills", projectId });
  const value = result?.value;
  if (!modelRecord(value) || !Array.isArray(value.data) || !value.data.every(modelRecord)) {
    throw new Error(unavailable);
  }
  return value.data;
}

function ScopedPluginsPage({
  action,
  workbench,
}: {
  action: Action;
  workbench: PlatformServices["workbench"];
}) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const [projects, setProjects] = useState<Array<{ id: string; name?: string }>>([]);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [pluginsSection, setPluginsSection] = useState<ScopedPluginSectionState>({
    items: [],
    error: "",
  });
  const [mcpSection, setMcpSection] = useState<ScopedPluginSectionState>({
    items: [],
    error: "",
  });
  const [skillsSection, setSkillsSection] = useState<ScopedPluginSectionState>({
    items: [],
    error: "",
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestSeq = useRef(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void action("workspace", { operation: "worktreeList" })
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.projects)
          ? (res.projects as Array<{ id: string; name?: string }>)
          : [];
        setProjects(list);
        setSelectedProjectId((current) =>
          current && list.some((p) => p.id === current) ? current : (list[0]?.id ?? ""),
        );
      })
      .catch((cause) => {
        if (active) setError(currentErrorText(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [action]);

  useEffect(() => {
    // 切换项目立即清空三个列表与分项错误，杜绝项目 B 查询失败时残留显示项目 A 数据。
    const seq = ++requestSeq.current;
    setPluginsSection({ items: [], error: "" });
    setMcpSection({ items: [], error: "" });
    setSkillsSection({ items: [], error: "" });
    if (!selectedProjectId) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError("");
    void Promise.allSettled([
      action("manage", { operation: "plugins", projectId: selectedProjectId }),
      action("manage", { operation: "mcp", projectId: selectedProjectId }),
      readScopedSkills(workbench, selectedProjectId, copy.sectionUnavailable),
    ]).then(([pluginsRes, mcpRes, skillsRes]) => {
      if (!active || seq !== requestSeq.current) return;
      setPluginsSection(
        pluginsRes.status === "fulfilled"
          ? {
              items: Array.isArray(pluginsRes.value?.data) ? pluginsRes.value.data : [],
              error: "",
            }
          : {
              items: [],
              error: currentErrorText(pluginsRes.reason) || copy.sectionUnavailable,
            },
      );
      setMcpSection(
        mcpRes.status === "fulfilled"
          ? {
              items: Array.isArray(mcpRes.value?.data) ? mcpRes.value.data : [],
              error: "",
            }
          : {
              items: [],
              error: currentErrorText(mcpRes.reason) || copy.sectionUnavailable,
            },
      );
      setSkillsSection(
        skillsRes.status === "fulfilled"
          ? {
              items: skillsRes.value,
              error: "",
            }
          : {
              items: [],
              error: currentErrorText(skillsRes.reason) || copy.sectionUnavailable,
            },
      );
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [action, copy.sectionUnavailable, selectedProjectId, workbench]);

  return (
    <div className="settings-sections" data-scoped-settings-page="plugins">
      <ScopedReadOnlyHint text={copy.pluginsManageHint} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      {projects.length > 0 ? (
        <SettingsSection title={copy.project}>
          <SettingsGroupCard>
            <SettingsRow
              label={copy.project}
              control={
                <SettingsSelect
                  aria-label={copy.project}
                  value={selectedProjectId}
                  onValueChange={setSelectedProjectId}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || p.id}
                    </option>
                  ))}
                </SettingsSelect>
              }
            />
          </SettingsGroupCard>
        </SettingsSection>
      ) : (
        !loading && <p className="settings-section-desc">{copy.noProjects}</p>
      )}
      <SettingsSection title={copy.plugins}>
        <SettingsGroupCard>
          {pluginsSection.error ? (
            <SettingsRow
              label={copy.sectionUnavailable}
              description={pluginsSection.error}
              control={null}
            />
          ) : pluginsSection.items.length ? (
            pluginsSection.items.map((item) => (
              <SettingsRow
                key={`${selectedProjectId}:${String(item.id)}`}
                label={String(item.displayName || item.name || item.id)}
                description={
                  item.version
                    ? t("settings.scoped.versionTag", { version: String(item.version) })
                    : undefined
                }
                control={
                  <SettingsBadge>{item.enabled ? copy.enabled : copy.disabled}</SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={copy.mcpServers}>
        <SettingsGroupCard>
          {mcpSection.error ? (
            <SettingsRow
              label={copy.sectionUnavailable}
              description={mcpSection.error}
              control={null}
            />
          ) : mcpSection.items.length ? (
            mcpSection.items.map((item) => (
              <SettingsRow
                key={`${selectedProjectId}:${String(item.id || item.name)}`}
                label={String(item.displayName || item.name || item.id)}
                control={
                  <SettingsBadge>{item.enabled ? copy.enabled : copy.disabled}</SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={copy.skills}>
        <SettingsGroupCard>
          {skillsSection.error ? (
            <SettingsRow
              label={copy.sectionUnavailable}
              description={skillsSection.error}
              control={null}
            />
          ) : skillsSection.items.length ? (
            skillsSection.items.map((item) => (
              <SettingsRow
                key={`${selectedProjectId}:${item.id}:${item.revision ?? ""}`}
                label={String(item.name || item.id)}
                control={
                  <SettingsBadge>{item.available ? copy.enabled : copy.disabled}</SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedWorktreesPage({
  action,
  canWriteSettings,
  pendingUnknowns,
  reconcileBanner,
  reconcileRefreshSeq,
  onUnknownWrite,
  onReconcile,
}: {
  action: Action;
  canWriteSettings: boolean;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanner?: ReconcileBanner;
  reconcileRefreshSeq: number;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
}) {
  const copy = useScopedCopy();
  const [listing, setListing] = useState<Data | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [branchPrefix, setBranchPrefix] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const worktreeUnknowns = useMemo(
    () => Object.values(pendingUnknowns).filter((entry) => entry.domain === "worktree"),
    [pendingUnknowns],
  );
  const locked = Boolean(pendingUnknowns["worktree:branchPrefix"] || pendingUnknowns["worktree:*"]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const value = await action("workspace", { operation: "worktreeList" });
      setListing(value);
      setBranchPrefix(String(value?.settings?.branchPrefix ?? ""));
      const projects = Array.isArray(value?.projects)
        ? (value.projects as Array<{ id: string; name?: string }>)
        : [];
      setSelectedProjectId((current) =>
        current && projects.some((p) => p.id === current) ? current : (projects[0]?.id ?? ""),
      );
    } catch (cause) {
      setError(currentErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    void load();
  }, [load, reconcileRefreshSeq]);

  const projects: Array<{ id: string; name?: string }> = Array.isArray(listing?.projects)
    ? listing.projects
    : [];
  const worktrees: Data[] = Array.isArray(listing?.worktrees) ? listing.worktrees : [];
  const currentPrefix = String(listing?.settings?.branchPrefix ?? "");

  const savePrefix = async () => {
    if (!canWriteSettings || !selectedProjectId || saving || locked) return;
    const trimmed = branchPrefix.trim();
    if (!trimmed) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const receipt = await action("workspace", {
        operation: "worktreeSettings",
        projectId: selectedProjectId,
        expectedRevision: Number(listing?.revision ?? 0),
        branchPrefix: trimmed,
      } as never);
      setNotice(copy.saved);
      if (receipt && typeof receipt === "object" && "branchPrefix" in receipt) {
        setBranchPrefix(String((receipt as Data).branchPrefix ?? trimmed));
      }
      await load();
    } catch (cause) {
      const unknownId = extractUnknownCommandId(cause);
      if (unknownId) {
        onUnknownWrite("worktree:branchPrefix", "worktree", unknownId);
      } else {
        setError(currentErrorText(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-sections" data-scoped-settings-page="Worktrees">
      <ScopedUnknownNotices
        entries={worktreeUnknowns}
        banner={reconcileBanner}
        onReconcile={onReconcile}
      />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      {notice && <FeedbackNotice tone="info" layout="stacked" message={notice} />}
      <SettingsSection title={copy.worktreeDefaultsTitle}>
        <SettingsGroupCard>
          {projects.length > 0 && (
            <SettingsRow
              label={copy.project}
              control={
                <SettingsSelect
                  aria-label={copy.project}
                  value={selectedProjectId}
                  onValueChange={setSelectedProjectId}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name || p.id}
                    </option>
                  ))}
                </SettingsSelect>
              }
            />
          )}
          <SettingsRow
            label={copy.worktreePrefixLabel}
            description={copy.worktreePrefixDesc}
            control={
              canWriteSettings && selectedProjectId ? (
                <ActionButton
                  disabled={
                    loading ||
                    saving ||
                    locked ||
                    !branchPrefix.trim() ||
                    branchPrefix.trim() === currentPrefix
                  }
                  onClick={() => void savePrefix()}
                >
                  {copy.save}
                </ActionButton>
              ) : undefined
            }
            detail={
              <Input
                aria-label={copy.worktreePrefixLabel}
                value={branchPrefix}
                disabled={!canWriteSettings || !selectedProjectId || loading || saving || locked}
                spellCheck={false}
                onChange={(event) => {
                  setBranchPrefix(event.target.value);
                  setNotice("");
                  setError("");
                }}
              />
            }
          />
        </SettingsGroupCard>
        <ScopedReadOnlyHint text={copy.worktreeRootHint} />
      </SettingsSection>
      <SettingsSection title={copy.worktreeListTitle}>
        <SettingsGroupCard>
          {worktrees.length ? (
            worktrees.map((item) => (
              <SettingsRow
                key={String(item.requestId || item.branch)}
                label={String(item.branch || item.requestId)}
                description={item.projectId ? String(item.projectId) : undefined}
                control={<SettingsBadge>{String(item.state || "ready")}</SettingsBadge>}
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedHooksPage({ action }: { action: Action }) {
  const copy = useScopedCopy();
  const [hooks, setHooks] = useState<Data[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const value = await action("resources", { operation: "hooks" });
      setHooks(Array.isArray(value?.hooks) ? value.hooks : []);
    } catch (cause) {
      setError(currentErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="settings-sections" data-scoped-settings-page="hooks">
      <ScopedReadOnlyHint text={copy.hooksManageHint} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection
        title={copy.hooksTitle}
        action={
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
            {copy.refresh}
          </Button>
        }
      >
        <SettingsGroupCard>
          {hooks.length ? (
            hooks.map((hook, idx) => (
              <SettingsRow
                key={`${hook.name ?? idx}`}
                label={String(hook.name ?? `Hook ${idx + 1}`)}
                description={[hook.event, hook.timeoutMs ? `${hook.timeoutMs} ms` : null]
                  .filter(Boolean)
                  .join(" · ")}
                control={
                  <SettingsBadge>
                    {hook.enabled === false ? copy.disabled : copy.enabled}
                  </SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedProvidersPage({
  action,
  canDefault,
  canDefaultAndApply,
  pendingUnknowns,
  reconcileBanner,
  reconcileRefreshSeq,
  onUnknownWrite,
  onReconcile,
}: {
  action: Action;
  canDefault: boolean;
  canDefaultAndApply: boolean;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanner?: ReconcileBanner;
  reconcileRefreshSeq: number;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
}) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const [catalog, setCatalog] = useState<Data | null>(null);
  const [selectedValue, setSelectedValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const providerUnknowns = useMemo(
    () => Object.values(pendingUnknowns).filter((entry) => entry.domain === "providers"),
    [pendingUnknowns],
  );
  const locked = Boolean(pendingUnknowns["providers:default"] || pendingUnknowns["providers:*"]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const value = await action("providers", { operation: "list" });
      setCatalog(value);
      const def = value?.defaultModel;
      if (def?.providerId && def?.modelId) {
        setSelectedValue(`${def.providerId}\0${def.modelId}`);
      } else {
        setSelectedValue("");
      }
    } catch (cause) {
      setError(currentErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    void load();
  }, [load, reconcileRefreshSeq]);

  const providers: Data[] = Array.isArray(catalog?.data) ? catalog.data : [];
  const options = providers.flatMap((provider) =>
    (Array.isArray(provider.models) ? provider.models : [])
      .filter((model: Data) => provider.enabled !== false && model.enabled !== false)
      .map((model: Data) => ({
        key: `${provider.id}\0${model.id}`,
        providerId: String(provider.id),
        modelId: String(model.id),
        label: `${provider.name || provider.id} / ${model.name || model.id}`,
      })),
  );
  const currentKey =
    catalog?.defaultModel?.providerId && catalog?.defaultModel?.modelId
      ? `${catalog.defaultModel.providerId}\0${catalog.defaultModel.modelId}`
      : "";
  const revision = String(catalog?.providerRevision ?? catalog?.revision ?? "");

  const saveDefault = async (operation: "default" | "defaultAndApply") => {
    const chosen = options.find((opt) => opt.key === selectedValue);
    if (!chosen || !revision || saving || locked) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const receipt = await action("providers", {
        operation,
        model: { providerId: chosen.providerId, modelId: chosen.modelId },
        expectedRevision: revision,
      });
      if (receipt && typeof receipt === "object") {
        setCatalog((prev) =>
          prev
            ? {
                ...prev,
                revision: receipt.revision ?? prev.revision,
                providerRevision: receipt.revision ?? prev.providerRevision,
                defaultModel: receipt.defaultModel ?? {
                  providerId: chosen.providerId,
                  modelId: chosen.modelId,
                },
              }
            : prev,
        );
      }
      setNotice(copy.saved);
    } catch (cause) {
      const unknownId = extractUnknownCommandId(cause);
      if (unknownId) {
        onUnknownWrite("providers:default", "providers", unknownId);
      } else {
        setError(currentErrorText(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-sections" data-scoped-settings-page="providers">
      <ScopedReadOnlyHint text={copy.providersManageHint} />
      <ScopedUnknownNotices
        entries={providerUnknowns}
        banner={reconcileBanner}
        onReconcile={onReconcile}
      />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      {notice && <FeedbackNotice tone="info" layout="stacked" message={notice} />}
      <SettingsSection title={copy.providersDefaultTitle}>
        <SettingsGroupCard>
          <SettingsRow
            label={copy.providersDefaultTitle}
            control={
              options.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <SettingsSelect
                    aria-label={copy.providersDefaultTitle}
                    value={selectedValue}
                    disabled={(!canDefault && !canDefaultAndApply) || loading || saving || locked}
                    onValueChange={(value) => {
                      setSelectedValue(value);
                      setNotice("");
                      setError("");
                    }}
                  >
                    {!selectedValue && <option value="">—</option>}
                    {options.map((opt) => (
                      <option key={opt.key} value={opt.key}>
                        {opt.label}
                      </option>
                    ))}
                  </SettingsSelect>
                  {canDefault && (
                    <ActionButton
                      disabled={
                        loading ||
                        saving ||
                        locked ||
                        !selectedValue ||
                        selectedValue === currentKey ||
                        !revision
                      }
                      onClick={() => void saveDefault("default")}
                    >
                      {copy.providersSetDefault}
                    </ActionButton>
                  )}
                  {canDefaultAndApply && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        loading ||
                        saving ||
                        locked ||
                        !selectedValue ||
                        selectedValue === currentKey ||
                        !revision
                      }
                      onClick={() => void saveDefault("defaultAndApply")}
                    >
                      {copy.providersSetDefaultApply}
                    </Button>
                  )}
                </div>
              ) : (
                <span className="settings-section-desc">
                  {loading ? copy.loading : copy.providersNoModels}
                </span>
              )
            }
          />
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={copy.providersCatalogTitle}>
        <SettingsGroupCard>
          {providers.length ? (
            providers.map((provider) => (
              <SettingsRow
                key={String(provider.id)}
                label={String(provider.name || provider.id)}
                description={t("settings.scoped.providersModelCount", {
                  protocol: String(provider.protocol ?? ""),
                  count: Array.isArray(provider.models) ? provider.models.length : 0,
                })}
                control={
                  <SettingsBadge>
                    {provider.enabled === false ? copy.disabled : copy.enabled}
                  </SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

type ScopedSessionTarget = {
  key: string;
  projectId: string;
  threadId: string;
  label: string;
};

function ScopedSessionPage({ action, snapshot }: { action: Action; snapshot?: Snapshot }) {
  const copy = useScopedCopy();
  const targets = useMemo<ScopedSessionTarget[]>(() => {
    const rows: ScopedSessionTarget[] = [];
    for (const project of snapshot?.projects ?? []) {
      const projectName = String(project.name || project.id);
      const summaries = Array.isArray(project.summaries) ? project.summaries : [];
      for (const summary of summaries) {
        if (typeof summary?.id === "string" && summary.id) {
          rows.push({
            key: `${project.id}\0${summary.id}`,
            projectId: project.id,
            threadId: summary.id,
            label: `${projectName} / ${String(summary.name || summary.title || summary.id)}`,
          });
        }
      }
    }
    return rows;
  }, [snapshot?.projects]);
  const [selectedKey, setSelectedKey] = useState("");
  const [inspectData, setInspectData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setSelectedKey((current) =>
      current && targets.some((item) => item.key === current) ? current : (targets[0]?.key ?? ""),
    );
  }, [targets]);

  const activeTarget = useMemo(
    () => targets.find((item) => item.key === selectedKey) ?? null,
    [selectedKey, targets],
  );

  useEffect(() => {
    setInspectData(null);
    setError("");
    if (!activeTarget) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void action("manage", {
      operation: "inspect",
      projectId: activeTarget.projectId,
      threadId: activeTarget.threadId,
    })
      .then((value) => {
        if (active) setInspectData((value as Data) ?? null);
      })
      .catch((cause) => {
        if (active) {
          setInspectData(null);
          setError(currentErrorText(cause) || copy.sessionInspectUnavailable);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [action, activeTarget, copy.sessionInspectUnavailable]);

  const config = (inspectData?.configuration as Data | undefined) ?? undefined;
  const model = config?.model as { providerId?: string; modelId?: string } | undefined;
  const options = config?.options as { permissionPreset?: string; readOnly?: boolean } | undefined;

  return (
    <div className="settings-sections" data-scoped-settings-page="session">
      <ScopedReadOnlyHint text={copy.sessionReadOnlyDesc} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection title={copy.sessionReadOnlyTitle}>
        <SettingsGroupCard>
          {targets.length === 0 ? (
            <SettingsRow label={copy.sessionNoTarget} control={null} />
          ) : (
            <>
              <SettingsRow
                label={copy.sessionTargetLabel}
                control={
                  <SettingsSelect
                    aria-label={copy.sessionTargetLabel}
                    value={selectedKey}
                    onValueChange={setSelectedKey}
                  >
                    {targets.map((target) => (
                      <option key={target.key} value={target.key}>
                        {target.label}
                      </option>
                    ))}
                  </SettingsSelect>
                }
              />
              {loading ? (
                <SettingsRow label={copy.loading} control={null} />
              ) : inspectData ? (
                <>
                  {model?.modelId && (
                    <SettingsRow
                      label={copy.sessionModelLabel}
                      control={
                        <SettingsBadge>
                          {model.providerId
                            ? `${model.providerId} / ${model.modelId}`
                            : model.modelId}
                        </SettingsBadge>
                      }
                    />
                  )}
                  {options?.permissionPreset && (
                    <SettingsRow
                      label={copy.sessionPermissionLabel}
                      control={<SettingsBadge>{String(options.permissionPreset)}</SettingsBadge>}
                    />
                  )}
                  <SettingsRow
                    label={copy.sessionReadOnlyMode}
                    control={
                      <SettingsBadge>
                        {options?.readOnly === true || config?.readOnly === true
                          ? copy.enabled
                          : copy.disabled}
                      </SettingsBadge>
                    }
                  />
                </>
              ) : (
                <SettingsRow label={copy.sessionInspectUnavailable} control={null} />
              )}
            </>
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedLabsPage() {
  const copy = useScopedCopy();
  return (
    <div className="settings-sections" data-scoped-settings-page="Labs">
      <SettingsSection title={copy.labsEmptyTitle}>
        <SettingsGroupCard>
          <SettingsRow
            label={copy.labsEmptyTitle}
            description={copy.labsEmptyDesc}
            control={null}
          />
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedCloudPage({ action }: { action: Action }) {
  const copy = useScopedCopy();
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void action("cloud", { operation: "status" })
      .then((value) => {
        if (active) setConfigured(Boolean(value?.tokenConfigured));
      })
      .catch((cause) => {
        if (active) setError(currentErrorText(cause));
      });
    return () => {
      active = false;
    };
  }, [action]);

  return (
    <div className="settings-sections" data-scoped-settings-page="Cloud">
      <ScopedReadOnlyHint text={copy.cloudManageHint} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection title={copy.cloudTitle}>
        <SettingsGroupCard>
          <SettingsRow
            label={copy.cloudStatusLabel}
            control={
              <SettingsBadge>
                {configured === null
                  ? copy.loading
                  : configured
                    ? copy.cloudConfigured
                    : copy.cloudNotConfigured}
              </SettingsBadge>
            }
          />
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedTrajectoryPage({
  action,
  canSetEnabled,
  canRetry,
  pendingUnknowns,
  reconcileBanner,
  reconcileRefreshSeq,
  onUnknownWrite,
  onReconcile,
}: {
  action: Action;
  canSetEnabled: boolean;
  canRetry: boolean;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanner?: ReconcileBanner;
  reconcileRefreshSeq: number;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
}) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const [status, setStatus] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const trajectoryUnknowns = useMemo(
    () => Object.values(pendingUnknowns).filter((entry) => entry.domain === "trajectory"),
    [pendingUnknowns],
  );
  const setEnabledLocked = Boolean(
    pendingUnknowns["trajectory:setEnabled"] || pendingUnknowns["trajectory:*"],
  );
  const retryLocked = Boolean(
    pendingUnknowns["trajectory:retry"] || pendingUnknowns["trajectory:*"],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const value = await action("trajectory", { operation: "status" });
      setStatus(value);
    } catch (cause) {
      setError(currentErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    void load();
  }, [load, reconcileRefreshSeq]);

  const toggleEnabled = async (enabled: boolean) => {
    const expectedRevision = String(status?.config_revision ?? "");
    if (!canSetEnabled || !expectedRevision || saving || setEnabledLocked) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const receipt = await action("trajectory", {
        operation: "setEnabled",
        enabled,
        expectedRevision,
      });
      if (receipt && typeof receipt === "object") setStatus(receipt);
      setNotice(copy.saved);
    } catch (cause) {
      const unknownId = extractUnknownCommandId(cause);
      if (unknownId) {
        onUnknownWrite("trajectory:setEnabled", "trajectory", unknownId);
      } else {
        setError(currentErrorText(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const retryFailed = async () => {
    if (!canRetry || saving || retryLocked) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const receipt = await action("trajectory", { operation: "retry" });
      if (receipt && typeof receipt === "object") setStatus(receipt);
      setNotice(copy.saved);
    } catch (cause) {
      const unknownId = extractUnknownCommandId(cause);
      if (unknownId) {
        onUnknownWrite("trajectory:retry", "trajectory", unknownId);
      } else {
        setError(currentErrorText(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const queue = (status?.queue as Data | undefined) ?? {};
  const hasValidRevision =
    typeof status?.config_revision === "string" &&
    status.config_revision.length > 0 &&
    status.config_revision !== "missing";

  return (
    <div className="settings-sections" data-scoped-settings-page="trajectory">
      <ScopedReadOnlyHint text={copy.trajectoryManageHint} />
      <ScopedUnknownNotices
        entries={trajectoryUnknowns}
        banner={reconcileBanner}
        onReconcile={onReconcile}
      />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      {notice && <FeedbackNotice tone="info" layout="stacked" message={notice} />}
      <SettingsSection
        title={t("settings.trajectorySettings.trajectoryUploads")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={loading || saving}
            onClick={() => void load()}
          >
            {copy.refresh}
          </Button>
        }
      >
        <SettingsGroupCard>
          <SettingsRow
            label={t("settings.trajectorySettings.dataFlywheel")}
            description={
              status
                ? t("settings.scoped.trajectoryState", {
                    state: String(status.state ?? "disabled"),
                  })
                : copy.loading
            }
            control={
              <SettingsSwitch
                aria-label={t("settings.trajectorySettings.dataFlywheel")}
                checked={status?.enabled === true}
                disabled={
                  !canSetEnabled || !hasValidRevision || loading || saving || setEnabledLocked
                }
                onCheckedChange={(enabled) => void toggleEnabled(enabled)}
              />
            }
          />
        </SettingsGroupCard>
      </SettingsSection>
      {status && (
        <SettingsSection
          title={copy.trajectoryQueueTitle}
          action={
            canRetry && Number(queue.failed ?? 0) > 0 ? (
              <Button
                size="sm"
                variant="outline"
                disabled={saving || retryLocked}
                onClick={() => void retryFailed()}
              >
                {copy.trajectoryRetry}
              </Button>
            ) : undefined
          }
        >
          <SettingsGroupCard>
            <SettingsRow
              label={copy.trajectoryQueueSummary}
              control={
                <SettingsBadge>
                  {`${queue.pending ?? 0} / ${queue.uploading ?? 0} / ${queue.failed ?? 0} / ${queue.uploaded ?? 0}`}
                </SettingsBadge>
              }
            />
          </SettingsGroupCard>
        </SettingsSection>
      )}
    </div>
  );
}

function ScopedMobilePage({ action }: { action: Action }) {
  const copy = useScopedCopy();
  const [status, setStatus] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void action("remoteControl", { operation: "status" })
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((cause) => {
        if (active) setError(currentErrorText(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [action]);

  const devices: Data[] = Array.isArray(status?.deviceGrants) ? status.deviceGrants : [];
  return (
    <div className="settings-sections" data-scoped-settings-page="mobile">
      <ScopedReadOnlyHint text={copy.mobileManageHint} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection title={copy.mobileStatusTitle}>
        <SettingsGroupCard>
          <SettingsRow
            label={copy.mobileStatusTitle}
            control={
              <SettingsBadge>
                {loading
                  ? copy.loading
                  : status?.connected
                    ? copy.connected
                    : status?.enabled
                      ? copy.enabled
                      : copy.disabled}
              </SettingsBadge>
            }
          />
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={copy.mobileDevicesTitle}>
        <SettingsGroupCard>
          {devices.length ? (
            devices.map((device, idx) => (
              <SettingsRow
                key={`${device.displayName ?? idx}`}
                label={String(device.displayName ?? `Device ${idx + 1}`)}
                description={device.status ? String(device.status) : undefined}
                control={
                  <SettingsBadge>
                    {device.online ? copy.connected : copy.disconnected}
                  </SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

function ScopedDiagnosticsPage({ action }: { action: Action }) {
  const { t } = useI18n();
  const copy = useScopedCopy();
  const [status, setStatus] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const value = await action("serviceStatus", {});
      setStatus(value);
    } catch (cause) {
      setError(currentErrorText(cause));
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    void load();
  }, [load]);

  const projects: Data[] = Array.isArray(status?.projects) ? status.projects : [];
  return (
    <div className="settings-sections" data-scoped-settings-page="diagnostics">
      <ScopedReadOnlyHint text={copy.diagnosticsManageHint} />
      {error && <FeedbackNotice tone="error" layout="stacked" message={error} />}
      <SettingsSection
        title={copy.diagnosticsHostTitle}
        action={
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
            {copy.refresh}
          </Button>
        }
      >
        <SettingsGroupCard>
          <SettingsRow
            label={copy.diagnosticsHostTitle}
            description={
              status?.host
                ? t("settings.scoped.diagnosticsHostMeta", {
                    version: String(status.host.executableVersion ?? "?"),
                    instance: String(status.host.generation ?? "").slice(0, 8),
                  })
                : undefined
            }
            control={
              <div className="flex items-center gap-2">
                <SettingsBadge>
                  {loading ? copy.loading : status?.connected ? copy.connected : copy.disconnected}
                </SettingsBadge>
                {status && (
                  <Badge tone={status.busy ? "warning" : "neutral"} size="sm">
                    {status.busy ? copy.busy : copy.idle}
                  </Badge>
                )}
              </div>
            }
          />
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={copy.diagnosticsProjectsTitle}>
        <SettingsGroupCard>
          {projects.length ? (
            projects.map((project) => (
              <SettingsRow
                key={String(project.projectId)}
                label={String(project.projectId)}
                description={t("settings.scoped.diagnosticsProjectMeta", {
                  turns: Number(project.activeTurns ?? 0),
                  tasks: Number(project.activeTasks ?? 0),
                  unresolved: Number(project.unresolvedTools ?? 0),
                })}
                control={
                  <SettingsBadge>{project.started ? copy.enabled : copy.disabled}</SettingsBadge>
                }
              />
            ))
          ) : (
            <SettingsRow label={loading ? copy.loading : copy.emptyList} control={null} />
          )}
        </SettingsGroupCard>
      </SettingsSection>
    </div>
  );
}

type PendingLibraryOverride = {
  value: unknown;
  savedAtSettingsRef: Data | undefined;
};

export function ScopedSettingsWorkspace({
  services,
  snapshot,
  action,
  pendingUnknowns,
  reconcileBanners,
  reconcileRefreshSeq,
  onUnknownWrite,
  onReconcile,
  onExit,
}: {
  services: PlatformServices;
  snapshot?: Snapshot;
  action: Action;
  pendingUnknowns: Record<string, PendingUnknownEntry>;
  reconcileBanners: Partial<Record<ScopedWriteDomain, ReconcileBanner>>;
  reconcileRefreshSeq: number;
  onUnknownWrite: (controlKey: string, domain: ScopedWriteDomain, commandId: string) => void;
  onReconcile: (controlKey: string) => void;
  onExit: () => void;
}) {
  const { t } = useI18n();
  const caps = useMemo(
    () => resolveScopedSettingsCapabilities(services, snapshot),
    [services, snapshot],
  );
  const allowedSet = useMemo(() => new Set(caps.pages), [caps.pages]);
  const [activeTab, setActiveTab] = useState<string>(() => caps.pages[0] ?? "appearance");
  const [pendingOverrides, setPendingOverrides] = useState<Record<string, PendingLibraryOverride>>(
    {},
  );

  // 外观状态提升到工作台根部，切换设置子页绝不重置，且全程不写 localStorage（由原生外壳持久化并同步）。
  const [themeError, setThemeError] = useState("");
  const [themeRequest, setThemeRequest] = useState<{
    theme: ScopedThemeId;
    scheme: "light" | "dark" | null;
    notify: boolean;
  }>({ theme: "system", scheme: null, notify: false });
  const [appearanceTheme, setAppearanceTheme] = useState<ScopedThemeId>("system");
  const [uiFontSize, setUiFontSize] = useState(14);
  const [nativeSchemeHint, setNativeSchemeHint] = useState<"light" | "dark" | null>(null);
  const [dark, setDark] = useState(false);
  useAppearance(dark);

  const emitAppearanceHint = useCallback((nextTheme: ScopedThemeId, nextFontSize: number) => {
    const token = toAppearanceToken(nextTheme);
    window.nsh?.postMessage(`hint:appearance:${token}:${nextFontSize}`);
  }, []);

  // 仅在主题确认后同步到原生外壳，字号使用请求完成时的最新值。
  const currentAppearance = useEffectEvent(() => ({ themeRequest, appearanceTheme, uiFontSize }));
  useEffect(() => {
    let active = true;
    void services
      .theme(themeRequest.theme)
      .then((resolved) => {
        if (!active) return;
        const current = currentAppearance();
        if (current.themeRequest !== themeRequest) return;
        const { theme, scheme, notify } = themeRequest;
        const effectiveDark =
          theme === "system" && scheme !== null ? scheme === "dark" : resolved.dark;
        const applied = {
          ...resolved,
          dark: effectiveDark,
          id: effectiveDark ? "data-dense" : "soft-glass",
        };
        setThemeError("");
        setDark(applied.dark);
        applyScopedTheme(applied);
        setAppearanceTheme(theme);
        setNativeSchemeHint(scheme);
        if (notify && theme !== current.appearanceTheme)
          emitAppearanceHint(theme, current.uiFontSize);
      })
      .catch((cause) => {
        if (active && currentAppearance().themeRequest === themeRequest)
          setThemeError(currentErrorText(cause));
      });
    return () => {
      active = false;
    };
  }, [services, themeRequest, emitAppearanceHint]);

  useEffect(
    () =>
      services.onTheme((next) => {
        if (appearanceTheme !== "system" || nativeSchemeHint !== null) return;
        setDark(next.dark);
        applyScopedTheme(next);
      }),
    [appearanceTheme, nativeSchemeHint, services],
  );

  useEffect(() => {
    document.documentElement.style.setProperty("--ui-font-size", `${uiFontSize}px`);
  }, [uiFontSize]);

  const handleAppearanceThemeChange = useCallback(
    (next: string) => {
      const normalized: ScopedThemeId =
        next === "soft-glass" || next === "data-dense" ? next : "system";
      setThemeRequest({
        theme: normalized,
        scheme: normalized === "system" ? nativeSchemeHint : null,
        notify: true,
      });
    },
    [nativeSchemeHint],
  );

  const handleAppearanceFontSizeChange = useCallback(
    (next: number) => {
      const clamped = clampFontSize(Math.round(next));
      if (clamped === null) return;
      setUiFontSize(clamped);
      emitAppearanceHint(appearanceTheme, clamped);
    },
    [appearanceTheme, emitAppearanceHint],
  );

  const [canChooseTaskFolder, setCanChooseTaskFolder] = useState(false);

  useEffect(() => {
    const bridgeWindow = window as ScopedBridgeWindow;
    const applyAppearance = (payload: ScopedAppearanceSyncPayload) => {
      if (!payload || typeof payload !== "object") return false;
      if (payload.theme !== "light" && payload.theme !== "dark" && payload.theme !== "system") {
        return false;
      }
      const clamped = clampFontSize(payload.uiFontSize);
      if (clamped === null) return false;
      const scheme =
        payload.resolvedScheme === "light" || payload.resolvedScheme === "dark"
          ? payload.resolvedScheme
          : null;
      setThemeRequest({
        theme: fromAppearanceToken(payload.theme),
        scheme: payload.theme === "system" ? scheme : null,
        notify: false,
      });
      setUiFontSize(clamped);
      if (typeof payload.canChooseTaskFolder === "boolean") {
        setCanChooseTaskFolder(payload.canChooseTaskFolder);
      }
      return true;
    };
    bridgeWindow.arealApplyScopedAppearance = applyAppearance;
    if (bridgeWindow.__arealPendingScopedAppearance) {
      const pendingAppearance = bridgeWindow.__arealPendingScopedAppearance;
      delete bridgeWindow.__arealPendingScopedAppearance;
      applyAppearance(pendingAppearance);
    }
    return () => {
      if (bridgeWindow.arealApplyScopedAppearance === applyAppearance) {
        delete bridgeWindow.arealApplyScopedAppearance;
      }
    };
  }, []);

  useEffect(() => {
    if (caps.pages.length > 0 && !allowedSet.has(activeTab)) {
      setActiveTab(caps.pages[0]);
    }
  }, [activeTab, allowedSet, caps.pages]);

  // 只要保存之后到达更新的权威 library.settings 快照引用，立即清除本地暂存覆盖；
  // 即使外部端将值改回原值（true -> false -> true 合并跳过中间态）也绝不遮盖权威值。
  useEffect(() => {
    const authoritative = snapshot?.library?.settings;
    if (!authoritative) return;
    setPendingOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, PendingLibraryOverride> = {};
      for (const key of keys) {
        const entry = prev[key];
        if (authoritative !== entry.savedAtSettingsRef) {
          changed = true;
        } else {
          next[key] = entry;
        }
      }
      return changed ? next : prev;
    });
  }, [snapshot?.library?.settings]);

  const effectiveSettings = useMemo(() => {
    const merged: Data = { ...snapshot?.library?.settings };
    for (const [key, entry] of Object.entries(pendingOverrides)) {
      merged[key] = entry.value;
    }
    return merged;
  }, [pendingOverrides, snapshot?.library?.settings]);

  const onSavedLibrarySetting = useCallback(
    (key: string, value: unknown) => {
      const savedAtSettingsRef = snapshot?.library?.settings;
      setPendingOverrides((prev) => ({ ...prev, [key]: { value, savedAtSettingsRef } }));
    },
    [snapshot?.library?.settings],
  );

  const navGroups = useMemo(() => {
    const groups: SettingsNavigationGroup[] = settingsNavigationGroups
      .map((group) => ({
        ...group,
        label: t(group.label),
        items: group.items
          .filter((item) => allowedSet.has(item.id))
          .map((item) => ({
            ...item,
            keywords: "keywords" in item ? t(item.keywords) : undefined,
            label: t(item.label),
          })),
      }))
      .filter((group) => group.items.length > 0);
    if (allowedSet.has("diagnostics")) {
      const diagnosticsItem = {
        id: "diagnostics",
        label: t("settings.service.title"),
        icon: <Activity size={16} aria-hidden="true" />,
      };
      const labsGroup = groups.find((group) => group.id === "labs");
      if (labsGroup) {
        labsGroup.items = [...labsGroup.items, diagnosticsItem];
      } else {
        groups.push({
          id: "diagnostics",
          label: t("settings.service.title"),
          items: [diagnosticsItem],
        });
      }
    }
    return groups;
  }, [allowedSet, t]);

  const canWriteLibrary = caps.writableOps.has("library.command.settings");

  if (!caps.pages.length) {
    return (
      <div className="flex h-screen items-center justify-center p-6">
        <EmptyState
          title={t("settings.title")}
          action={
            <Button variant="outline" onClick={onExit}>
              {t("common.close")}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div
      className="flex h-screen w-screen overflow-hidden bg-background"
      data-scoped-settings-shell="true"
    >
      <SettingsNavigation
        variant="modal"
        activeId={activeTab}
        onSelect={setActiveTab}
        onBack={onExit}
        groups={navGroups}
      />
      <div className="settings-modal-body">
        <SettingsPage
          key={activeTab}
          width={activeTab === "usage" ? "wide" : "default"}
          title={settingsLabel(activeTab, t)}
          subtitle={settingsSubtitle(activeTab, t)}
        >
          {activeTab === "general" ? (
            <ScopedGeneralPage
              settings={effectiveSettings}
              action={action}
              services={services}
              canWriteLibrary={canWriteLibrary}
              canChooseTaskFolder={canWriteLibrary && canChooseTaskFolder}
              onSavedLibrarySetting={onSavedLibrarySetting}
              pendingUnknowns={pendingUnknowns}
              reconcileBanner={reconcileBanners.library}
              onUnknownWrite={onUnknownWrite}
              onReconcile={onReconcile}
              onDiagnostics={
                allowedSet.has("diagnostics") ? () => setActiveTab("diagnostics") : undefined
              }
            />
          ) : activeTab === "appearance" ? (
            <>
              {themeError && (
                <FeedbackNotice
                  layout="stacked"
                  tone="error"
                  message={themeError}
                  actions={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setThemeRequest((request) => ({ ...request }))}
                    >
                      {t("review.error.retry")}
                    </Button>
                  }
                />
              )}
              <ScopedAppearancePage
                theme={appearanceTheme}
                fontSize={uiFontSize}
                setTheme={handleAppearanceThemeChange}
                setFontSize={handleAppearanceFontSizeChange}
              />
            </>
          ) : activeTab === "usage" ? (
            <Suspense fallback={<div className="settings-empty">{t("common.loading")}</div>}>
              <UsageDashboard action={action} readOnly />
            </Suspense>
          ) : activeTab === "plugins" ? (
            <ScopedPluginsPage action={action} workbench={services.workbench} />
          ) : activeTab === "browser" ? (
            <ScopedBrowserPage
              settings={effectiveSettings}
              action={action}
              services={services}
              snapshot={snapshot}
              canWriteLibrary={canWriteLibrary}
              onSavedLibrarySetting={onSavedLibrarySetting}
              pendingUnknowns={pendingUnknowns}
              reconcileBanner={reconcileBanners.library}
              onUnknownWrite={onUnknownWrite}
              onReconcile={onReconcile}
            />
          ) : activeTab === "Worktrees" ? (
            <ScopedWorktreesPage
              action={action}
              canWriteSettings={caps.writableOps.has("worktree.command.worktreeSettings")}
              pendingUnknowns={pendingUnknowns}
              reconcileBanner={reconcileBanners.worktree}
              reconcileRefreshSeq={reconcileRefreshSeq}
              onUnknownWrite={onUnknownWrite}
              onReconcile={onReconcile}
            />
          ) : activeTab === "hooks" ? (
            <ScopedHooksPage action={action} />
          ) : activeTab === "providers" ? (
            <ScopedProvidersPage
              action={action}
              canDefault={caps.writableOps.has("providers.command.default")}
              canDefaultAndApply={caps.writableOps.has("providers.command.defaultAndApply")}
              pendingUnknowns={pendingUnknowns}
              reconcileBanner={reconcileBanners.providers}
              reconcileRefreshSeq={reconcileRefreshSeq}
              onUnknownWrite={onUnknownWrite}
              onReconcile={onReconcile}
            />
          ) : activeTab === "session" ? (
            <ScopedSessionPage action={action} snapshot={snapshot} />
          ) : activeTab === "Cloud" ? (
            <ScopedCloudPage action={action} />
          ) : activeTab === "trajectory" ? (
            <ScopedTrajectoryPage
              action={action}
              canSetEnabled={caps.writableOps.has("trajectory.command.setEnabled")}
              canRetry={caps.writableOps.has("trajectory.command.retry")}
              pendingUnknowns={pendingUnknowns}
              reconcileBanner={reconcileBanners.trajectory}
              reconcileRefreshSeq={reconcileRefreshSeq}
              onUnknownWrite={onUnknownWrite}
              onReconcile={onReconcile}
            />
          ) : activeTab === "mobile" ? (
            <ScopedMobilePage action={action} />
          ) : activeTab === "Labs" ? (
            <ScopedLabsPage />
          ) : activeTab === "diagnostics" ? (
            <ScopedDiagnosticsPage action={action} />
          ) : null}
        </SettingsPage>
      </div>
    </div>
  );
}
