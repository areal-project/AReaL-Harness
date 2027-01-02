import type { AppUpdates } from "../../../shared/appUpdates";
import { statusText, tr } from "../../../shared/i18n";
import { Text, View, cleanup, colorScheme, computed, linkedSignal, signal } from "nsh";
import {
  Accordion, AccordionItem, AccordionPanel, AccordionTrigger,
  Badge,
  Button,
  Checkbox,
  Input,
  Select,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import {
  InlinePathField,
  SettingsGroup,
  SettingsNotice,
  SettingsRow,
  SettingsSwitch,
  settingsIndicators,
  segmentedItemStyle,
  type SettingsLocale,
} from "../../../components/settings-kit";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import { Preferences } from "../../chat/composer/controller";
import type { ShellHostAdapter } from "../../chat/types";
import type { ScopedAppearancePreference } from "../settingsController";
import {
  createAppearanceController,
  createGeneralController,
  type SettingsContext,
  type SettingsStorage,
  type SharedTheme,
} from "../controls";
import type { SettingsCopy, SettingsPageId } from "../copy";
import type { WorkbenchProviderStatus } from "../../../../client-ts/generated/host-protocol";
import {
  ModelsController,
  executeGuardedSettingsWrite,
  type NativeSettingsProjectItem,
  type PendingSettingsUnknown,
  type ResolvedNativeSettingsCapabilities,
  type SkillDraftBinding,
} from "../settingsController";
import {
  ControllerOperationBar,
  NativeCapabilityBadge,
  buildSettingsContext,
  useScopedController,
} from "./slice5aSupport";

export type SharedSettingsPageContext = {
  host: ShellHostAdapter;
  caps: () => ResolvedNativeSettingsCapabilities;
  copy: () => SettingsCopy;
  locale: () => SettingsLocale;
  pendingUnknowns: () => Record<string, PendingSettingsUnknown>;
  isLocked: (controlKey: string) => boolean;
  recordUnknown: (entry: PendingSettingsUnknown) => void;
  reconcileControl: (controlKey: string) => Promise<void>;
  reconcileMessage: () => { tone: "info" | "error" | "success"; text: string } | null;
  onRefreshShell?: () => Promise<void>;
  onModelsChanged?: () => void;
  sourceId?: () => string;
  nativeDesktop?: () => boolean | undefined;
  onWindowBlur?: (listener: () => void) => () => void;
  externalOpener?: (target: string) => Promise<{ opened: boolean }>;
  onPickFolder?: () => Promise<string | null>;
  onTrySkillInDraft?: (binding: SkillDraftBinding) => void;
  storage?: SettingsStorage;
  native?: SettingsContext["native"];
  appUpdates?: AppUpdates;
  networkPolicy?: () => Record<string, unknown> | undefined;
  power?: () => Record<string, unknown> | undefined;
  onNavigate?: (page: SettingsPageId) => void;
};

export function PendingUnknownBannerList(props: {
  entries: readonly PendingSettingsUnknown[];
  copy: SettingsCopy;
  onReconcile: (controlKey: string) => void;
}) {
  return (
    <View style={{ gap: tokens.spacing.sm }}>
      {() =>
        props.entries.map((entry) => (
          <SettingsNotice
            testID={`settings.unknown.${entry.controlKey}`}
            tone="warning"
            title={props.copy.unknownPendingTitle}
            message={
              entry.stillPending ? props.copy.unknownStillPending : props.copy.unknownPendingBody
            }
            action={
              <Button
                testID={`settings.reconcile.${entry.controlKey}`}
                variant="outline"
                size="sm"
                disabled={entry.checking}
                onPress={() => props.onReconcile(entry.controlKey)}
              >
                {entry.checking ? props.copy.checkingStatus : props.copy.checkStatus}
              </Button>
            }
          />
        ))
      }
    </View>
  );
}

const FILE_OPEN_TARGETS = [
  { value: "system", en: "System Default", zh: "系统默认" },
  { value: "finder", en: "Finder", zh: "访达（Finder）" },
  { value: "zed", en: "Zed", zh: "Zed" },
  { value: "vscode", en: "VS Code", zh: "VS Code" },
  { value: "cursor", en: "Cursor", zh: "Cursor" },
] as const;

function AppUpdateRow(props: { updates: AppUpdates; beta: boolean; locked: boolean }) {
  const updates = props.updates;
  const phase = () => {
    const current = updates.state();
    if (!updates.enabled(props.beta)) return "unavailable";
    if (current.beta !== undefined && props.beta !== current.beta) return "idle";
    return current.phase;
  };
  const description = () => {
    const version = updates.state().version;
    switch (phase()) {
      case "unavailable": return tr("This build has no signed update feed for this channel.");
      case "checking": return tr("Checking…");
      case "current": return tr("The app is up to date.");
      case "available": return tr("Version {0} is available.", version);
      case "manual": return tr("Version {0} requires manual installation.", version);
      case "checkFailed": return tr("Could not check for updates. Try again.");
      case "downloading": return tr("Downloading version {0}…", version);
      case "blocked": return tr("Installation blocked. Check the app signature and close other processes using the app.");
      case "restarting": return tr("Restarting the app…");
      case "installFailed": return tr("Could not download or install the update. Check again.");
      case "idle": return props.beta ? tr("Beta channel") : tr("Stable channel");
    }
  };
  return (
    <SettingsRow testID="settings.general.appUpdate" divider title={tr("App updates")}
      description={description()}
      control={
        <Button size="sm" variant="outline"
          testID={phase() === "available" ? "settings.general.appUpdate.install" : "settings.general.appUpdate.check"}
          disabled={props.locked || updates.busy() || !updates.enabled(props.beta)}
          onPress={() => {
            if (phase() === "available") void updates.install(props.beta);
            else void updates.check(props.beta);
          }}>
          {phase() === "available" ? tr("Install and restart") : tr("Check for updates")}
        </Button>
      } />
  );
}

const AUTO_DEFAULT_MODEL_VALUE = "__auto__";

function GeneralModelDefaultsGroup(props: {
  ctx: SharedSettingsPageContext;
  projects?: () => readonly NativeSettingsProjectItem[];
  activeProjectId?: () => string | undefined;
  onError: (msg: string) => void;
  onSaved: (msg: string) => void;
}) {
  const providerStatus = signal<WorkbenchProviderStatus | null>(null);
  const savingDefault = signal(false);

  const resolveTarget = () => {
    const list = props.projects?.() ?? [];
    const active = props.activeProjectId?.();
    const project = (active ? list.find((p) => p.projectId === active) : undefined) ?? list[0];
    return {
      sourceId: props.ctx.sourceId?.() ?? project?.alias?.sourceId ?? "local",
      projectId: project?.alias?.projectId ?? project?.projectId,
    };
  };

  let modelsCtrl = new ModelsController(props.ctx.host, resolveTarget());
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const refreshProviders = async () => {
    if (disposed || !props.ctx.host.workbenchRead) return;
    try {
      const target = resolveTarget();
      if (
        target.sourceId !== modelsCtrl.target.sourceId ||
        target.projectId !== modelsCtrl.target.projectId
      ) {
        modelsCtrl = new ModelsController(props.ctx.host, target);
      }
      const res = await modelsCtrl.list(false);
      if (!disposed) providerStatus.set(res);
    } catch {
      // Fixtures without providers.read stay calmly in automatic mode without error noise.
    }
  };

  queueMicrotask(() => {
    if (!disposed) void refreshProviders();
  });

  const applyDefaultModel = async (next: { providerId: string; modelId: string } | null) => {
    const st = providerStatus();
    if (!st || !props.ctx.caps().canWriteProvidersDefault || savingDefault()) return;
    savingDefault.set(true);
    props.onError("");
    props.onSaved("");
    try {
      const updated = (await modelsCtrl.command({
        operation: "default",
        expectedRevision: st.revision,
        model: next,
      })) as WorkbenchProviderStatus;
      if (disposed) return;
      providerStatus.set(updated);
      props.onSaved(props.ctx.copy().saved);
      props.ctx.onModelsChanged?.();
    } catch (error) {
      if (!disposed) {
        props.onError(statusText(error instanceof Error ? error.message : String(error)));
      }
    } finally {
      if (!disposed) savingDefault.set(false);
    }
  };

  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);

  return (
    <View>
      {() => {
        const st = providerStatus();
        const options: Array<{ value: string; title: string }> = [
          {
            value: AUTO_DEFAULT_MODEL_VALUE,
            title: l("Automatic (remember last used)", "自动（记住上次切换）"),
          },
        ];
        if (st) {
          for (const p of st.data) {
            if (p.enabled === false) continue;
            for (const m of p.models) {
              if (m.enabled === false) continue;
              const label = m.displayName?.trim() || m.id;
              options.push({
                value: `${p.id}::${m.id}`,
                title: `${label} · ${p.name}`,
              });
            }
          }
        }
        const currentDefault = st?.defaultModel ?? null;
        const selectedValue = currentDefault
          ? `${currentDefault.providerId}::${currentDefault.modelId}`
          : AUTO_DEFAULT_MODEL_VALUE;
        if (currentDefault && !options.some((o) => o.value === selectedValue)) {
          options.push({
            value: selectedValue,
            title: `${currentDefault.modelId} · ${currentDefault.providerId}`,
          });
        }
        const disabled =
          !st || !props.ctx.caps().canWriteProvidersDefault || props.ctx.caps().readOnly || savingDefault();

        return (
          <SettingsGroup
            testID="settings.general.modelDefaultsGroup"
            title={l("Model Defaults", "默认模型")}
          >
            <SettingsRow
              testID="settings.general.defaultModel"
              title={l("Default chat model", "默认对话模型")}
              description={l(
                "Used for new conversations; switching in the composer still remembers your last pick.",
                "用于新建对话；在输入框中切换模型时仍会记住上次选择。",
              )}
              disabled={disabled}
              control={
                <View class="flex-row items-center gap-1.5">
                  <Select
                    testID="settings.general.defaultModel.select"
                    size="sm"
                    value={selectedValue}
                    disabled={disabled}
                    items={options}
                    onChange={(e) => {
                      if (!e.value || e.value === selectedValue) return;
                      if (e.value === AUTO_DEFAULT_MODEL_VALUE) {
                        void applyDefaultModel(null);
                        return;
                      }
                      const sep = e.value.indexOf("::");
                      if (sep > 0) {
                        void applyDefaultModel({
                          providerId: e.value.slice(0, sep),
                          modelId: e.value.slice(sep + 2),
                        });
                      }
                    }}
                  />
                  {currentDefault ? (
                    <Button
                      testID="settings.general.defaultModel.clear"
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onPress={() => void applyDefaultModel(null)}
                    >
                      {l("Clear", "清除")}
                    </Button>
                  ) : null}
                </View>
              }
            />
          </SettingsGroup>
        );
      }}
    </View>
  );
}

export function GeneralPage(props: {
  ctx: SharedSettingsPageContext;
  librarySettings: () => Record<string, unknown>;
  projects?: () => readonly NativeSettingsProjectItem[];
  activeProjectId?: () => string | undefined;
  onSavedLibrary: (key: string, value: unknown) => void;
  onLocaleChange: (locale: SettingsLocale) => void;
  onPickFolder?: () => Promise<string | null>;
}) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createGeneralController,
    onStart: async (ctrl, canRemote) => {
      await ctrl.restore();
      ctrl.applyShell(
        props.librarySettings(),
        props.ctx.networkPolicy?.() ?? { state: "ready" },
        props.ctx.power?.() ?? {},
      );
      const native = ctrl.snapshot().native;
      if (native.includes("loginItem")) void ctrl.loginItem();
      if (native.includes("notificationStatus")) void ctrl.notificationStatus();
      if (canRemote) {
        if (ctrl.snapshot().localAvailable) {
          void ctrl.status();
        }
        void ctrl.diagnostics();
      }
    },
  });

  const savingKey = signal<string | null>(null);
  const errorText = signal("");
  const savedNotice = signal("");
  const composerPrefs = new Preferences(props.ctx.storage);
  const sendShortcut = signal<"enter" | "modifier">("enter");
  const shortcutError = (e: unknown) => {
    if (!disposed) errorText.set(e instanceof Error ? e.message : String(e));
  };
  cleanup(composerPrefs.watchSendShortcut((value) => sendShortcut.set(value), shortcutError));
  const taskFolder = signal(String(props.librarySettings().projectlessDirectory ?? ""));
  const taskFolderConfigured = signal(
    String(props.librarySettings().projectlessDirectory ?? "").startsWith("/"),
  );
  const terminalFontDraft = signal(String(props.librarySettings().terminalFontFamily ?? ""));

  const initialProxy = String(props.librarySettings().httpProxy ?? "");
  const proxyMode = signal<"system" | "custom">(initialProxy ? "custom" : "system");
  const proxyUrlDraft = signal(initialProxy);
  const proxyNoProxyDraft = signal(String(props.librarySettings().httpProxyNoProxy ?? ""));
  const proxyCaDraft = signal(String(props.librarySettings().httpProxyCaCertPath ?? ""));

  const recordingTarget = signal<"pinSummary" | "threadFind" | null>(null);
  const recKey = signal("J");
  const recMeta = signal(true);
  const recShift = signal(true);
  const recCtrl = signal(false);
  const recAlt = signal(false);

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  if (props.ctx.host.workbenchRead) {
    void props.ctx.host
      .workbenchRead<{ directoryConfigured?: boolean; directory?: string }>("projectless.summary")
      .then((res) => {
        if (disposed || !res) return;
        if (typeof res.directoryConfigured === "boolean") {
          taskFolderConfigured.set(res.directoryConfigured);
        }
        if (typeof res.directory === "string" && res.directory) {
          taskFolder.set(res.directory);
        }
      })
      .catch(error => { if(!disposed) errorText.set(String(error)); });
  }

  const effectiveSettings = () => ({
    ...props.librarySettings(),
    ...((snapshot().values.settings as Record<string, unknown> | undefined) ?? {}),
  });

  const setting = (key: string) => effectiveSettings()[key];
  const prefs = () =>
    (snapshot().values.preferences as {
      pinSummary: string;
      threadFind: string;
      nextPromptSuggestions: boolean;
      terminalLocation: "right" | "bottom";
      showBottomPanelControl: boolean;
    }) ?? {
      pinSummary: "⌘+⇧+S",
      threadFind: "⌘+F",
      nextPromptSuggestions: true,
      terminalLocation: "right",
      showBottomPanelControl: true,
    };

  const opLocked = () => {
    const state = snapshot().operation?.state;
    return state === "pending" || state === "unknown";
  };

  const saveGeneralKey = async (
    key:
      | "httpProxy"
      | "httpProxyNoProxy"
      | "httpProxyCaCertPath"
      | "hardwareAcceleration"
      | "betaUpdates"
      | "showInMenuBar"
      | "fileOpenTarget",
    value: string | boolean,
  ) => {
    if (!props.ctx.caps().canWriteLibrary || opLocked()) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const ok = await controller().save(key as never, value as never);
      if (disposed) return;
      if (ok) {
        props.onSavedLibrary(key, value);
        savedNotice.set(props.ctx.copy().saved);
        void props.ctx.onRefreshShell?.().catch(shortcutError);
      }
    } catch (error) {
      if (!disposed) {
        errorText.set(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const saveLibraryPreference = async (key: string, value: string | boolean) => {
    const caps = props.ctx.caps();
    const controlKey = `library:${key}`;
    if (!caps.canWriteLibrary || savingKey() !== null || props.ctx.isLocked(controlKey)) return;
    savingKey.set(key);
    errorText.set("");
    savedNotice.set("");
    const outcome = await executeGuardedSettingsWrite({
      host: props.ctx.host,
      allowed: caps.canWriteLibrary,
      controlKey,
      method: "library.command",
      payload: { operation: "settings", key, value },
      isLocked: props.ctx.isLocked,
      onUnknown: props.ctx.recordUnknown,
    });
    if (disposed) return;
    savingKey.set(null);
    if (outcome.status === "accepted") {
      props.onSavedLibrary(key, value);
      savedNotice.set(props.ctx.copy().saved);
      void props.ctx.onRefreshShell?.().catch(() => {});
    } else if (outcome.status === "rejected") {
      errorText.set(outcome.error);
    }
  };

  const pickTaskFolder = async () => {
    const caps = props.ctx.caps();
    if (
      !caps.canChooseTaskFolder ||
      !props.onPickFolder ||
      !props.ctx.host.setProjectlessDirectory
    ) {
      return;
    }
    const identity = props.ctx.host.connectionIdentity?.();
    if (!identity) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const picked = await props.onPickFolder();
      if (disposed || !picked) return;
      const latest = props.ctx.host.connectionIdentity?.();
      if (!latest || latest.connectionId !== identity.connectionId) {
        errorText.set(tr("Host connection changed; retry choosing folder."));
        return;
      }
      const res = await props.ctx.host.setProjectlessDirectory(picked, identity.connectionId);
      if (disposed) return;
      taskFolder.set(res.directory);
      taskFolderConfigured.set(true);
      savedNotice.set(props.ctx.copy().saved);
      void props.ctx.onRefreshShell?.().catch(() => {});
    } catch (error) {
      if (!disposed) {
        errorText.set(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const generalUnknowns = () =>
    Object.values(props.ctx.pendingUnknowns()).filter(
      (entry) =>
        entry.method === "library.command" && !entry.controlKey.startsWith("library:browser"),
    );

  const disabledFor = (key: string) =>
    !props.ctx.caps().canWriteLibrary ||
    savingKey() !== null ||
    props.ctx.isLocked(`library:${key}`);

  const generalDisabled = () =>
    !props.ctx.caps().canWriteLibrary || opLocked() || !transportAvailable();

  const hasNative = (cap: string) => snapshot().native.includes(cap);
  const notification = () =>
    (snapshot().values.notificationStatus as { permission?: string } | undefined)?.permission;
  const networkPolicy = () =>
    (snapshot().values.networkPolicy as { state?: string; detail?: string } | undefined) ??
    props.ctx.networkPolicy?.();
  const networkDegraded = () => {
    const st = networkPolicy()?.state;
    return typeof st === "string" && st !== "ready" && st !== "ok";
  };

  const applyRecordedShortcut = () => {
    const target = recordingTarget();
    if (!target) return;
    errorText.set("");
    try {
      controller().recordShortcut(target, {
        key: recKey().trim(),
        metaKey: recMeta(),
        shiftKey: recShift(),
        ctrlKey: recCtrl(),
        altKey: recAlt(),
      });
      recordingTarget.set(null);
      savedNotice.set(props.ctx.copy().saved);
    } catch (error) {
      errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const triggerNative = async (fn: () => Promise<boolean>) => {
    errorText.set("");
    savedNotice.set("");
    try {
      const ok = await fn();
      if (!disposed && !ok) errorText.set(statusText(Object.values(snapshot().errors).at(-1) ?? "UNAVAILABLE"));
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <View testID="settings.page.general" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.general.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={savedNotice}
      />
      {() => {
        const msg = props.ctx.reconcileMessage();
        return msg ? <SettingsNotice tone={msg.tone} message={msg.text} compact /> : null;
      }}
      {() =>
        generalUnknowns().length > 0 ? (
          <PendingUnknownBannerList
            entries={generalUnknowns()}
            copy={props.ctx.copy()}
            onReconcile={(k) => void props.ctx.reconcileControl(k)}
          />
        ) : null
      }

      <SettingsGroup title={props.ctx.copy().general.localeGroup}>
        <SettingsRow
          testID="settings.general.locale"
          title={props.ctx.copy().general.localeTitle}
          description={props.ctx.copy().general.localeDesc}
          control={
            <Select
              testID="settings.general.locale.select"
              size="sm"
              value={props.ctx.locale()}
              items={[
                { value: "en", title: "English" },
                { value: "zh-CN", title: "简体中文" },
              ]}
              onChange={(e) => {
                if (e.value === "en" || e.value === "zh-CN") {
                  props.onLocaleChange(e.value);
                }
              }}
            />
          }
        />
      </SettingsGroup>

      <GeneralModelDefaultsGroup
        ctx={props.ctx}
        projects={props.projects}
        activeProjectId={props.activeProjectId}
        onError={(msg) => errorText.set(msg)}
        onSaved={(msg) => savedNotice.set(msg)}
      />

      <SettingsGroup title={props.ctx.copy().general.workspaceGroup}>
        <SettingsRow
          testID="settings.general.taskFolder"
          title={props.ctx.copy().general.taskFolderTitle}
          description={props.ctx.copy().general.taskFolderDesc}
          control={
            <View style={{ width: 232 }}>
            <InlinePathField
              testID="settings.general.taskFolder.field"
              value={taskFolderConfigured() ? taskFolder() : ""}
              placeholder={props.ctx.copy().general.taskFolderPlaceholder}
              browseLabel={props.ctx.copy().chooseFolder}
              readonly
              disabled={!props.ctx.caps().canChooseTaskFolder}
              onPickFolder={props.onPickFolder ? () => void pickTaskFolder() : undefined}
            />
            </View>
          }
        />
        <SettingsRow
          testID="settings.general.fileOpenTarget"
          divider
          title={props.ctx.copy().general.fileOpenTitle}
          description={props.ctx.copy().general.fileOpenDesc}
          disabled={generalDisabled()}
          control={
            <Select
              testID="settings.general.fileOpenTarget.select"
              size="sm"
              value={String(setting("fileOpenTarget") ?? "system")}
              disabled={generalDisabled()}
              items={FILE_OPEN_TARGETS.map((item) => ({
                value: item.value,
                title: props.ctx.locale() === "zh-CN" ? item.zh : item.en,
              }))}
              onChange={(e) => {
                if (e.value) void saveGeneralKey("fileOpenTarget", e.value);
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.networkGroup}>
        {() =>
          hasNative("retryNetworkPolicy") ? (
            <SettingsRow testID="settings.general.proxyCheck" title={tr("Proxy configuration")}
              description={snapshot().errors.retryNetworkPolicy ? statusText(snapshot().errors.retryNetworkPolicy)
                : snapshot().values.retryNetworkPolicy ? tr("Configuration and CA checks passed.")
                : networkDegraded() ? String(networkPolicy()?.detail ?? props.ctx.copy().general.networkDegradedTitle) : undefined}
              control={<Button testID="settings.general.retryNetwork" variant="outline" size="sm"
                disabled={opLocked() || snapshot().loading.includes("retryNetworkPolicy") || !transportAvailable()}
                onPress={() => void triggerNative(() => controller().retryNetworkPolicy())}>
                {tr("Check proxy settings")}
              </Button>} />
          ) : networkDegraded() ? (
            <View style={{ paddingTop: tokens.spacing.md }}>
              <SettingsNotice
                testID="settings.general.networkDegraded"
                tone="warning"
                title={props.ctx.copy().general.networkDegradedTitle}
                message={String(
                  networkPolicy()?.detail || props.ctx.copy().general.proxyDirectUnsupported,
                )}
                action={
                  <Button
                    testID="settings.general.retryNetwork"
                    accessibilityHint={hasNative("retryNetworkPolicy") ? undefined : props.ctx.copy().nativeUnavailable}
                    variant="outline"
                    size="sm"
                    disabled={!hasNative("retryNetworkPolicy") || opLocked()}
                    onPress={() => void triggerNative(() => controller().retryNetworkPolicy())}
                  >
                    {hasNative("retryNetworkPolicy")
                      ? props.ctx.copy().general.retryNetwork
                      : props.ctx.copy().nativeUnavailableLabel}
                  </Button>
                }
              />
            </View>
          ) : null
        }
        <SettingsRow
          testID="settings.general.proxyMode"
          title={props.ctx.copy().general.proxyModeTitle}
          description={props.ctx.copy().general.proxyModeDesc}
          disabled={generalDisabled()}
          control={
            <ToggleGroup
              testID="settings.general.proxyMode.toggle"
              variant="outline"
              size="sm"
              role="radiogroup"
              value={[proxyMode()]}
              disabled={generalDisabled()}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "system") {
                  proxyMode.set("system");
                  proxyUrlDraft.set("");
                  void saveGeneralKey("httpProxy", "");
                } else if (next === "custom") {
                  proxyMode.set("custom");
                }
              }}
            >
              <ToggleGroupItem testID="settings.general.proxyMode.system" value="system" {...segmentedItemStyle(proxyMode() === "system")}>
                {props.ctx.copy().general.proxySystem}
              </ToggleGroupItem>
              <ToggleGroupItem testID="settings.general.proxyMode.custom" value="custom" {...segmentedItemStyle(proxyMode() === "custom")}>
                {props.ctx.copy().general.proxyCustom}
              </ToggleGroupItem>
            </ToggleGroup>
          }
        />
        {() =>
          proxyMode() === "custom" ? (
            <SettingsRow
              testID="settings.general.proxyUrl"
              divider
              title={props.ctx.copy().general.proxyUrlTitle}
              disabled={generalDisabled()}
              control={
                <Button
                  testID="settings.general.proxyUrl.save"
                  variant="outline"
                  size="sm"
                  disabled={generalDisabled() || !proxyUrlDraft().trim()}
                  onPress={() => void saveGeneralKey("httpProxy", proxyUrlDraft().trim())}
                >
                  {props.ctx.copy().save}
                </Button>
              }
              detail={
                <Input
                  testID="settings.general.proxyUrl.input"
                  size="sm"
                  value={proxyUrlDraft()}
                  placeholder="http://127.0.0.1:7890"
                  disabled={generalDisabled()}
                  accessibilityLabel={props.ctx.copy().general.proxyUrlTitle}
                  onChange={(e) => proxyUrlDraft.set(e.value)}
                />
              }
            />
          ) : null
        }
        <SettingsRow
          testID="settings.general.proxyNoProxy"
          divider
          title={props.ctx.copy().general.proxyNoProxyTitle}
          disabled={generalDisabled()}
          control={proxyNoProxyDraft().trim() !== String(setting("httpProxyNoProxy") ?? "") ? (
            <Button
              testID="settings.general.proxyNoProxy.save"
              variant="outline"
              size="sm"
              disabled={generalDisabled()}
              onPress={() => void saveGeneralKey("httpProxyNoProxy", proxyNoProxyDraft().trim())}
            >
              {props.ctx.copy().save}
            </Button>
          ) : undefined}
          detail={
            <Input
              testID="settings.general.proxyNoProxy.input"
              size="sm"
              value={proxyNoProxyDraft()}
              placeholder="localhost,127.0.0.1"
              disabled={generalDisabled()}
              accessibilityLabel={props.ctx.copy().general.proxyNoProxyTitle}
              onChange={(e) => proxyNoProxyDraft.set(e.value)}
            />
          }
        />
        <SettingsRow
          testID="settings.general.proxyCaCert"
          divider
          title={props.ctx.copy().general.proxyCaCertTitle}
          disabled={generalDisabled()}
          control={proxyCaDraft().trim() !== String(setting("httpProxyCaCertPath") ?? "") ? (
            <Button
              testID="settings.general.proxyCaCert.save"
              variant="outline"
              size="sm"
              disabled={generalDisabled()}
              onPress={() => void saveGeneralKey("httpProxyCaCertPath", proxyCaDraft().trim())}
            >
              {props.ctx.copy().save}
            </Button>
          ) : undefined}
          detail={
            <Input
              testID="settings.general.proxyCaCert.input"
              size="sm"
              value={proxyCaDraft()}
              placeholder="/path/to/custom-ca.pem"
              disabled={generalDisabled()}
              accessibilityLabel={props.ctx.copy().general.proxyCaCertTitle}
              onChange={(e) => proxyCaDraft.set(e.value)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.powerGroup}>
        <SettingsRow
          testID="settings.general.preventSleep"
          title={props.ctx.copy().general.preventSleepTitle}
          description={props.ctx.copy().general.preventSleepDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <SettingsSwitch
              testID="settings.general.preventSleep.switch"
              size="sm"
              checked={setting("preventSleep") !== false}
              disabled={disabledFor("preventSleep")}
              accessibilityLabel={props.ctx.copy().general.preventSleepTitle}
              onChange={(e) => void saveLibraryPreference("preventSleep", e.checked)}
            />
          }
        />
        <SettingsRow
          testID="settings.general.busyEnter"
          divider
          title={props.ctx.copy().general.busyEnterTitle}
          description={props.ctx.copy().general.busyEnterDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <ToggleGroup
              testID="settings.general.busyEnter.toggle"
              variant="outline"
              size="sm"
              role="radiogroup"
              accessibilityLabel={props.ctx.copy().general.busyEnterTitle}
              value={[setting("busyEnter") === "steer" ? "steer" : "queue"]}
              disabled={disabledFor("busyEnter")}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "queue" || next === "steer") {
                  void saveLibraryPreference("busyEnter", next);
                }
              }}
            >
              <ToggleGroupItem value="queue" {...segmentedItemStyle(setting("busyEnter") !== "steer")}>
                {props.ctx.copy().general.queueOption}
              </ToggleGroupItem>
              <ToggleGroupItem value="steer" {...segmentedItemStyle(setting("busyEnter") === "steer")}>
                {props.ctx.copy().general.steerOption}
              </ToggleGroupItem>
            </ToggleGroup>
          }
        />
        <SettingsRow
          testID="settings.general.hardwareAcceleration"
          divider
          title={props.ctx.copy().general.hardwareAccelTitle}
          description={props.ctx.copy().general.hardwareAccelDesc}
          disabled={generalDisabled()}
          control={
            <SettingsSwitch
              testID="settings.general.hardwareAcceleration.switch"
              size="sm"
              checked={setting("hardwareAcceleration") !== false}
              disabled={generalDisabled()}
              accessibilityLabel={props.ctx.copy().general.hardwareAccelTitle}
              onChange={(e) => void saveGeneralKey("hardwareAcceleration", e.checked)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.editorGroup}>
        <SettingsRow
          testID="settings.general.sendShortcut"
          title={props.ctx.copy().general.sendShortcutTitle}
          description={props.ctx.copy().general.sendShortcutDesc}
          control={
            <ToggleGroup
              testID="settings.general.sendShortcut.toggle"
              variant="outline"
              size="sm"
              role="radiogroup"
              value={[sendShortcut()]}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "enter" || next === "modifier") {
                  void composerPrefs.save("sendShortcut", next).catch(shortcutError);
                }
              }}
            >
              <ToggleGroupItem value="enter">
                {props.ctx.copy().general.sendEnter}
              </ToggleGroupItem>
              <ToggleGroupItem value="modifier" testID="settings.general.sendModifier">
                {props.ctx.copy().general.sendModifier}
              </ToggleGroupItem>
            </ToggleGroup>
          }
        />
        <SettingsRow
          testID="settings.general.nextPromptSuggestions"
          divider
          title={props.ctx.copy().general.nextPromptTitle}
          description={props.ctx.copy().general.nextPromptDesc}
          control={
            <SettingsSwitch
              testID="settings.general.nextPromptSuggestions.switch"
              size="sm"
              checked={prefs().nextPromptSuggestions}
              accessibilityLabel={props.ctx.copy().general.nextPromptTitle}
              onChange={(e) => controller().update({ nextPromptSuggestions: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.general.terminalLocation"
          divider
          title={props.ctx.copy().general.terminalLocationTitle}
          control={
            <ToggleGroup
              testID="settings.general.terminalLocation.toggle"
              variant="outline"
              size="sm"
              role="radiogroup"
              value={[prefs().terminalLocation]}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "right" || next === "bottom") {
                  controller().update({ terminalLocation: next });
                }
              }}
            >
              <ToggleGroupItem value="right">
                {props.ctx.copy().general.terminalLocationRight}
              </ToggleGroupItem>
              <ToggleGroupItem value="bottom">
                {props.ctx.copy().general.terminalLocationBottom}
              </ToggleGroupItem>
            </ToggleGroup>
          }
        />
        <SettingsRow
          testID="settings.general.showBottomPanelControl"
          divider
          title={props.ctx.copy().general.bottomPanelTitle}
          description={props.ctx.copy().general.bottomPanelDesc}
          control={
            <SettingsSwitch
              testID="settings.general.showBottomPanelControl.switch"
              size="sm"
              checked={prefs().showBottomPanelControl}
              accessibilityLabel={props.ctx.copy().general.bottomPanelTitle}
              onChange={(e) => controller().update({ showBottomPanelControl: e.checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.shortcutsGroup}>
        {(
          [
            ["pinSummary", props.ctx.copy().general.pinSummaryTitle],
            ["threadFind", props.ctx.copy().general.threadFindTitle],
          ] as const
        ).map(([key, title], index) => (
          <SettingsRow
            testID={`settings.general.shortcut.${key}`}
            divider={index > 0}
            title={title}
            control={
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                <Badge testID={`settings.general.shortcut.${key}.value`} variant="secondary">
                  {prefs()[key]}
                </Badge>
                <Button
                  testID={`settings.general.shortcut.${key}.record`}
                  variant="outline"
                  size="sm"
                  onPress={() => recordingTarget.set(recordingTarget() === key ? null : key)}
                >
                  {props.ctx.copy().general.recordShortcut}
                </Button>
                <Button
                  testID={`settings.general.shortcut.${key}.reset`}
                  variant="ghost"
                  size="sm"
                  onPress={() => {
                    errorText.set("");
                    controller().resetShortcut(key);
                  }}
                >
                  {props.ctx.copy().reset}
                </Button>
              </View>
            }
            detail={
              recordingTarget() === key ? (
                <View
                  testID={`settings.general.shortcut.${key}.editor`}
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: tokens.spacing.sm,
                    paddingTop: tokens.spacing.xs,
                  }}
                >
                  <Checkbox checked={recMeta()} onChange={(e) => recMeta.set(e.checked)}>
                    ⌘
                  </Checkbox>
                  <Checkbox checked={recShift()} onChange={(e) => recShift.set(e.checked)}>
                    ⇧
                  </Checkbox>
                  <Checkbox checked={recCtrl()} onChange={(e) => recCtrl.set(e.checked)}>
                    Ctrl
                  </Checkbox>
                  <Checkbox checked={recAlt()} onChange={(e) => recAlt.set(e.checked)}>
                    ⌥
                  </Checkbox>
                  <Input
                    testID={`settings.general.shortcut.${key}.keyInput`}
                    size="xs"
                    value={recKey()}
                    maxLength={1}
                    style={{ width: 48 }}
                    accessibilityLabel={tr("Shortcut key")}
                    onChange={(e) => recKey.set(e.value.slice(-1).toUpperCase())}
                  />
                  <Button
                    testID={`settings.general.shortcut.${key}.apply`}
                    variant="default"
                    size="sm"
                    onPress={applyRecordedShortcut}
                  >
                    {props.ctx.copy().general.applyShortcut}
                  </Button>
                </View>
              ) : undefined
            }
          />
        ))}
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.terminalGroup}>
        <SettingsRow
          testID="settings.general.inheritTerminal"
          title={props.ctx.copy().general.inheritTerminalTitle}
          description={props.ctx.copy().general.inheritTerminalDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <SettingsSwitch
              testID="settings.general.inheritTerminal.switch"
              size="sm"
              checked={setting("terminalInheritSystemProfile") !== false}
              disabled={disabledFor("terminalInheritSystemProfile")}
              accessibilityLabel={props.ctx.copy().general.inheritTerminalTitle}
              onChange={(e) => void saveLibraryPreference("terminalInheritSystemProfile", e.checked)}
            />
          }
        />
        <SettingsRow
          testID="settings.general.terminalFont"
          divider
          title={props.ctx.copy().general.terminalFontTitle}
          description={props.ctx.copy().general.terminalFontDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <Button
              testID="settings.general.terminalFont.save"
              variant="outline"
              size="sm"
              disabled={
                disabledFor("terminalFontFamily") ||
                terminalFontDraft().trim() === String(setting("terminalFontFamily") ?? "")
              }
              onPress={() =>
                void saveLibraryPreference("terminalFontFamily", terminalFontDraft().trim())
              }
            >
              {props.ctx.copy().save}
            </Button>
          }
          detail={
            <Input
              testID="settings.general.terminalFont.input"
              size="sm"
              value={terminalFontDraft()}
              placeholder={props.ctx.copy().general.terminalFontPlaceholder}
              disabled={disabledFor("terminalFontFamily")}
              accessibilityLabel={props.ctx.copy().general.terminalFontTitle}
              onChange={(e) => terminalFontDraft.set(e.value)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.notificationsGroup}>
        {(["turnNotifications", "notificationSound"] as const).map((key, index) => {
          const items =
            key === "turnNotifications"
              ? [
                  { value: "always", title: tr("Always") },
                  { value: "unfocused", title: tr("When unfocused") },
                  { value: "never", title: tr("Never") },
                ]
              : [
                  { value: "default", title: tr("Default") },
                  { value: "silent", title: tr("Silent") },
                ];
          return (
            <SettingsRow
              testID={`settings.general.${key}`}
              divider={index > 0}
              title={props.ctx.copy().general[key]}
              control={
                <Select
                  testID={`settings.general.${key}.select`}
                  size="sm"
                  value={String(
                    setting(key) ?? (key === "turnNotifications" ? "unfocused" : "default"),
                  )}
                  disabled={disabledFor(key)}
                  items={items}
                  onChange={(e) => {
                    const choice = items.find((item) => item.value === e.value);
                    if (choice) void saveLibraryPreference(key, choice.value);
                  }}
                />
              }
            />
          );
        })}
        {(
          [
            ["permissionNotifications", () => props.ctx.copy().general.permissionNotifications],
            ["questionNotifications", () => props.ctx.copy().general.questionNotifications],
            ["taskNotifications", () => props.ctx.copy().general.taskNotifications],
          ] as const
        ).map(([key, labelFn]) => (
          <SettingsRow
            testID={`settings.general.${key}`}
            divider
            title={labelFn()}
            disabled={!props.ctx.caps().canWriteLibrary}
            control={
              <SettingsSwitch
                testID={`settings.general.${key}.switch`}
                size="sm"
                checked={setting(key) !== false}
                disabled={disabledFor(key)}
                accessibilityLabel={labelFn()}
                onChange={(e) => void saveLibraryPreference(key, e.checked)}
              />
            }
          />
        ))}
        <SettingsRow
          testID="settings.general.notificationStatus"
          divider
          title={props.ctx.copy().general.systemNotificationStatus}
          description={snapshot().errors.notificationStatus ? statusText(snapshot().errors.notificationStatus)
            : notification() === "granted" ? tr("Granted")
            : notification() === "denied" ? tr("Denied")
            : notification() === "default" ? tr("Not requested") : undefined}
          control={
            hasNative("notificationStatus") ? (
              <Button
                testID="settings.general.notificationStatus.check"
                variant="outline"
                size="sm"
                disabled={opLocked() || snapshot().loading.includes("notificationStatus")}
                onPress={() => void triggerNative(() => controller().notificationStatus(true))}
              >
                {notification() === "denied" ? tr("Open System Settings")
                  : notification() === "default" ? tr("Allow notifications") : props.ctx.copy().refresh}
              </Button>
            ) : (
              <NativeCapabilityBadge
                testID="settings.general.notificationStatus.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().general.appGroup}>
        <SettingsRow
          testID="settings.general.loginItem"
          title={props.ctx.copy().general.loginItemTitle}
          description={props.ctx.copy().general.loginItemDesc}
          control={
            hasNative("loginItem") ? (
              <SettingsSwitch
                testID="settings.general.loginItem.switch"
                size="sm"
                checked={
                  Boolean(
                    (snapshot().values.loginItem as { enabled?: boolean } | undefined)?.enabled,
                  )
                }
                disabled={opLocked() || snapshot().loading.includes("loginItem") || !snapshot().values.loginItem}
                accessibilityLabel={props.ctx.copy().general.loginItemTitle}
                onChange={(e) => void triggerNative(() => controller().loginItem(e.checked))}
              />
            ) : (
              <NativeCapabilityBadge
                testID="settings.general.loginItem.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
        <SettingsRow
          testID="settings.general.betaUpdates"
          divider
          title={props.ctx.copy().general.betaUpdatesTitle}
          description={props.ctx.copy().general.betaUpdatesDesc}
          disabled={generalDisabled()}
          control={
            <SettingsSwitch
              testID="settings.general.betaUpdates.switch"
              size="sm"
              checked={setting("betaUpdates") === true}
              disabled={generalDisabled() || !!props.ctx.appUpdates?.busy()}
              accessibilityLabel={props.ctx.copy().general.betaUpdatesTitle}
              onChange={(e) => void saveGeneralKey("betaUpdates", e.checked)}
            />
          }
        />
        {props.ctx.appUpdates ? (
          <AppUpdateRow updates={props.ctx.appUpdates} beta={setting("betaUpdates") === true} locked={opLocked()} />
        ) : null}
        <SettingsRow
          testID="settings.general.hostUpdates"
          divider
          title={props.ctx.copy().general.hostUpdateTitle}
          description={
            snapshot().localAvailable
              ? String(
                  (snapshot().values.updates as { targetVersion?: string } | undefined)
                    ?.targetVersion
                    ? tr("Target: {0}", (snapshot().values.updates as { targetVersion?: string }).targetVersion)
                    : props.ctx.copy().enabled,
                )
              : props.ctx.copy().localBridgeUnavailable
          }
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Badge variant={snapshot().localAvailable ? "secondary" : "outline"}>
                {snapshot().localAvailable
                  ? statusText(
                      (snapshot().values.update as { state?: string } | undefined)?.state ??
                        "ready",
                    )
                  : props.ctx.copy().unavailable}
              </Badge>
              {props.ctx.onNavigate ? (
                <Button
                  testID="settings.general.openDiagnostics"
                  variant="outline"
                  size="sm"
                  onPress={() => props.ctx.onNavigate?.("diagnostics")}
                >
                  {props.ctx.copy().general.openDiagnostics}
                </Button>
              ) : null}
            </View>
          }
        />
      </SettingsGroup>
    </View>
  );
}

const UI_FONT_ITEMS = () => ["system", "Arial", "Georgia", "PingFang"].map((v) => ({
  value: v,
  title: v === "system" ? tr("System") : v,
}));

const CONTENT_FONT_ITEMS = () => ["inherit", "system", "Arial", "Georgia", "PingFang"].map((v) => ({
  value: v,
  title: v === "inherit" ? tr("Inherit UI") : v === "system" ? tr("System") : v,
}));

const CODE_FONT_ITEMS = () => ["system", "Menlo", "Courier"].map((v) => ({
  value: v,
  title: v === "system" ? tr("System Mono") : v,
}));

const CODE_THEME_ITEMS = [
  "areal-light",
  "areal-dark",
  "github-light",
  "github-dark",
  "vitesse-light",
  "vitesse-dark",
  "min-light",
  "min-dark",
  "github-light-high-contrast",
  "github-dark-high-contrast",
  "catppuccin-latte",
  "catppuccin-mocha",
].map((v) => ({ value: v, title: v }));

function ThemeMiniHalf(props: { dark: boolean }) {
  const p = surfacePalette(props.dark ? "dark" : "light");
  return <View style={{ flex: 1, flexDirection: "row", height: "100%", backgroundColor: p.bg }}>
    <View style={{ width: "28%", backgroundColor: p.sidebarBg }} />
    <View style={{ flex: 1, justifyContent: "center", gap: tokens.spacing.xs, paddingHorizontal: 6 }}>
      {(["70%", "90%", "50%"] as const).map((width, i) =>
        <View style={{ height: 3, width, borderRadius: 2, backgroundColor: i === 1 ? p.focusBorder : p.borderStrong }} />)}
    </View>
  </View>;
}

function AppearanceSegment(props: {
  group: string;
  value: string;
  selected: string;
  children: string;
}) {
  const active = () => props.value === props.selected;
  const preview = props.group === "theme";
  return (
    <ToggleGroupItem
      testID={`settings.appearance.${props.group}.${props.value}`}
      value={props.value}
      accessibilityLabel={props.children}
      style={preview ? {
        width: 72, height: 66, padding: 0, borderRadius: 10, overflow: "hidden",
        borderWidth: active() ? 2 : 1, borderColor: active() ? settingsIndicators(colorScheme()).outline : hairlineTokens(colorScheme()).strong,
      } : segmentedItemStyle(active()).style}
      labelStyle={segmentedItemStyle(active()).labelStyle}
    >
      {preview ? <View style={{ width: "100%", alignItems: "center", gap: 3 }}>
        <View style={{ flexDirection: "row", width: "100%", height: 42 }}>
          {props.value !== "dark" ? <ThemeMiniHalf dark={false} /> : null}
          {props.value !== "light" ? <ThemeMiniHalf dark={true} /> : null}
        </View>
        <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).text,
          fontWeight: active() ? "600" : "400" }}>{props.children}</Text>
      </View> : props.children}
    </ToggleGroupItem>
  );
}

export function AppearancePage(props: {
  ctx?: SharedSettingsPageContext;
  copy: () => SettingsCopy;
  appearance: () => ScopedAppearancePreference;
  onAppearanceChange: (next: ScopedAppearancePreference) => void;
}) {
  const expanded = signal<string[]>([]);
  const { controller, snapshot } = useScopedController({
    resolve: () =>
      props.ctx
        ? buildSettingsContext(props.ctx)
        : {
            context: {
              host: {
                connectionIdentity: () => ({ connectionId: "local", generation: "local" }),
                async settingsRequest() {
                  throw new Error(tr("Local appearance only"));
                },
              },
              target: {
                hostId: "local",
                generation: "local",
                connectionId: "local",
                sourceId: "local",
              },
            },
            targetKey: "appearance-standalone",
            transportAvailable: false,
          },
    create: createAppearanceController,
    onStart: async (ctrl) => {
      await ctrl.restore();
    },
  });

  const editingVariant = signal<"light" | "dark">("light");
  const initialPalette = (
    snapshot().values.preferences as { light: SharedTheme }
  ).light.palette;
  const bgDraft = signal(initialPalette.background);
  const fgDraft = signal(initialPalette.foreground);
  const accentDraft = signal(initialPalette.accent);
  const importDraft = signal("");
  const exportedText = signal("");
  const errorText = signal("");
  const noticeText = signal("");

  const prefs = () =>
    snapshot().values.preferences as {
      light: SharedTheme;
      dark: SharedTheme;
      contentSize: number;
      fontSizePx: number;
      showLineNumbers: boolean;
      wrapLongLines: boolean;
      reducedMotion: "system" | "on" | "off";
      pointerCursor: boolean;
      fontSmoothing: boolean;
      diffMarkers: "color" | "signs";
    };

  const activeTheme = () => prefs()[editingVariant()];
  const contrast = computed(() => String(activeTheme().palette.contrast));
  const contrastDraft = linkedSignal(contrast);
  const preview = () => controller().preview(editingVariant());
  const palette = () => surfacePalette(colorScheme());

  const syncPaletteDrafts = (variant: "light" | "dark") => {
    const t = prefs()[variant];
    contrastDraft.set(String(t.palette.contrast));
    bgDraft.set(t.palette.background);
    fgDraft.set(t.palette.foreground);
    accentDraft.set(t.palette.accent);
  };

  const updateVariant = (patch: Partial<SharedTheme>) => {
    errorText.set("");
    noticeText.set("");
    const v = editingVariant();
    const current = prefs()[v];
    try {
      controller().update({
        [v]: {
          ...current,
          ...patch,
          palette: { ...current.palette, ...(patch.palette ?? {}) },
          fonts: { ...current.fonts, ...(patch.fonts ?? {}) },
        },
      });
    } catch (error) {
      errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const applyPaletteColors = () => {
    updateVariant({
      palette: {
        ...activeTheme().palette,
        background: bgDraft().trim(),
        foreground: fgDraft().trim(),
        accent: accentDraft().trim(),
      },
    });
  };

  const fontItems = [12, 13, 14, 15, 16, 17, 18].map((pt) => ({
    value: String(pt),
    title: tr("{0} px", pt),
  }));
  const contentSizeItems = [12, 13, 14, 15, 16, 18, 20, 24].map((pt) => ({
    value: String(pt),
    title: tr("{0} px", pt),
  }));
  const codeSizeItems = [10, 11, 12, 13, 14, 16, 18, 20].map((px) => ({
    value: String(px),
    title: tr("{0} px", px),
  }));

  return (
    <View testID="settings.page.appearance" style={{ gap: tokens.spacing.lg }}>
      {() =>
        errorText() ? (
          <SettingsNotice testID="settings.appearance.error" tone="error" message={errorText()} compact />
        ) : null
      }
      {() =>
        noticeText() ? (
          <SettingsNotice testID="settings.appearance.notice" tone="success" message={noticeText()} compact />
        ) : null
      }

      <SettingsGroup title={props.copy().appearance.themeGroup}>
        <SettingsRow
          testID="settings.appearance.theme"
          title={props.copy().appearance.themeTitle}
          description={props.copy().appearance.themeDesc}
          control={
            <ToggleGroup
              testID="settings.appearance.theme.toggle"
              spacing={2}
              size="sm"
              role="radiogroup"
              accessibilityLabel={props.copy().appearance.themeTitle}
              value={[props.appearance().theme]}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "system" || next === "light" || next === "dark") {
                  props.onAppearanceChange({
                    ...props.appearance(),
                    theme: next,
                  });
                }
              }}
            >
              <AppearanceSegment group="theme" value="system" selected={props.appearance().theme}>
                {props.copy().appearance.themeSystem}
              </AppearanceSegment>
              <AppearanceSegment group="theme" value="light" selected={props.appearance().theme}>
                {props.copy().appearance.themeLight}
              </AppearanceSegment>
              <AppearanceSegment group="theme" value="dark" selected={props.appearance().theme}>
                {props.copy().appearance.themeDark}
              </AppearanceSegment>
            </ToggleGroup>
          }
        />
        <SettingsRow
          testID="settings.appearance.fontSize"
          divider
          title={props.copy().appearance.fontSizeTitle}
          description={props.copy().appearance.fontSizeDesc}
          control={
            <Select
              testID="settings.appearance.fontSize.select"
              size="sm"
              value={String(props.appearance().uiFontSize)}
              items={fontItems}
              onChange={(e) => {
                const num = Number(e.value);
                if (Number.isInteger(num) && num >= 12 && num <= 18) {
                  props.onAppearanceChange({
                    ...props.appearance(),
                    uiFontSize: num,
                  });
                }
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.copy().appearance.readingGroup}>
        <SettingsRow
          testID="settings.appearance.contentSize"
          title={props.copy().appearance.contentSizeTitle}
          detail={<Text testID="settings.appearance.readingSample" style={{ fontSize: prefs().contentSize, color: palette().muted }}>{(props.ctx?.locale() ?? "en") === "zh-CN" ? "阅读示例。清晨的阳光穿过树叶。" : "Reading sample. Morning light filters through the leaves."}</Text>}
          control={
            <Select
              testID="settings.appearance.contentSize.select"
              size="sm"
              value={String(prefs().contentSize)}
              items={contentSizeItems}
              onChange={(e) => {
                const n = Number(e.value);
                if (Number.isSafeInteger(n)) controller().update({ contentSize: n });
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.codeSize"
          divider
          title={props.copy().appearance.codeSizeTitle}
          control={
            <Select
              testID="settings.appearance.codeSize.select"
              size="sm"
              value={String(prefs().fontSizePx)}
              items={codeSizeItems}
              onChange={(e) => {
                const n = Number(e.value);
                if (Number.isSafeInteger(n)) controller().update({ fontSizePx: n });
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.lineNumbers"
          divider
          title={props.copy().appearance.lineNumbersTitle}
          control={
            <SettingsSwitch
              testID="settings.appearance.lineNumbers.switch"
              size="sm"
              checked={prefs().showLineNumbers}
              accessibilityLabel={props.copy().appearance.lineNumbersTitle}
              onChange={(e) => controller().update({ showLineNumbers: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.wrapLines"
          divider
          title={props.copy().appearance.wrapLinesTitle}
          control={
            <SettingsSwitch
              testID="settings.appearance.wrapLines.switch"
              size="sm"
              checked={prefs().wrapLongLines}
              accessibilityLabel={props.copy().appearance.wrapLinesTitle}
              onChange={(e) => controller().update({ wrapLongLines: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.reducedMotion"
          divider
          title={props.copy().appearance.reducedMotionTitle}
          control={
            <Select
              testID="settings.appearance.reducedMotion.select"
              size="sm"
              value={prefs().reducedMotion}
              items={[
                { value: "system", title: props.copy().appearance.themeSystem },
                { value: "on", title: props.copy().enabled },
                { value: "off", title: props.copy().disabled },
              ]}
              onChange={(e) => {
                if (e.value === "system" || e.value === "on" || e.value === "off") {
                  controller().update({ reducedMotion: e.value });
                }
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.diffMarkers"
          divider
          title={props.copy().appearance.diffMarkersTitle}
          control={
            <ToggleGroup
              testID="settings.appearance.diffMarkers.toggle"
              variant="outline"
              size="sm"
              role="radiogroup"
              value={[prefs().diffMarkers]}
              onChange={(e) => {
                const next = e.value[0];
                if (next === "color" || next === "signs") {
                  controller().update({ diffMarkers: next });
                }
              }}
            >
              <AppearanceSegment group="diffMarkers" value="color" selected={prefs().diffMarkers}>
                {props.copy().appearance.diffMarkersColor}
              </AppearanceSegment>
              <AppearanceSegment group="diffMarkers" value="signs" selected={prefs().diffMarkers}>
                {props.copy().appearance.diffMarkersSigns}
              </AppearanceSegment>
            </ToggleGroup>
          }
        />
      </SettingsGroup>

      <Accordion value={expanded()} onChange={e => expanded.set(e.value)}>
      <AccordionItem value="colors">
      <AccordionTrigger testID="settings.appearance.customizeColors.toggle">{props.copy().appearance.modeProfileGroup}</AccordionTrigger>
      <AccordionPanel style={{ gap: tokens.spacing.lg }}>
      <SettingsGroup
        title={props.copy().appearance.modeProfileGroup}
        action={
          <ToggleGroup
            testID="settings.appearance.variant.toggle"
            variant="outline"
            size="xs"
            role="radiogroup"
            value={[editingVariant()]}
            onChange={(e) => {
              const next = e.value[0];
              if (next === "light" || next === "dark") {
                editingVariant.set(next);
                syncPaletteDrafts(next);
              }
            }}
          >
            <AppearanceSegment group="variant" value="light" selected={editingVariant()}>
              {props.copy().appearance.editingLight}
            </AppearanceSegment>
            <AppearanceSegment group="variant" value="dark" selected={editingVariant()}>
              {props.copy().appearance.editingDark}
            </AppearanceSegment>
          </ToggleGroup>
        }
      >
        <SettingsRow
          testID="settings.appearance.uiFont"
          title={props.copy().appearance.uiFontTitle}
          control={
            <Select
              size="sm"
              value={activeTheme().fonts.uiFont}
              items={UI_FONT_ITEMS()}
              onChange={(e) => {
                if (e.value) updateVariant({ fonts: { ...activeTheme().fonts, uiFont: e.value } });
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.contentFont"
          divider
          title={props.copy().appearance.contentFontTitle}
          control={
            <Select
              size="sm"
              value={activeTheme().fonts.contentFont}
              items={CONTENT_FONT_ITEMS()}
              onChange={(e) => {
                if (e.value) {
                  updateVariant({ fonts: { ...activeTheme().fonts, contentFont: e.value } });
                }
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.codeFont"
          divider
          title={props.copy().appearance.codeFontTitle}
          control={
            <Select
              size="sm"
              value={activeTheme().fonts.codeFont}
              items={CODE_FONT_ITEMS()}
              onChange={(e) => {
                if (e.value) {
                  updateVariant({ fonts: { ...activeTheme().fonts, codeFont: e.value } });
                }
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.codeTheme"
          divider
          title={props.copy().appearance.codeThemeTitle}
          control={
            <Select
              size="sm"
              value={activeTheme().codeTheme}
              items={CODE_THEME_ITEMS}
              onChange={(e) => {
                if (e.value) updateVariant({ codeTheme: e.value });
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={props.copy().appearance.paletteGroup}
        action={
          <Button
            testID="settings.appearance.palette.apply"
            variant="outline"
            size="sm"
            onPress={applyPaletteColors}
          >
            {props.copy().save}
          </Button>
        }
      >
        <SettingsRow
          testID="settings.appearance.contrastRatio"
          title={props.copy().appearance.contrastRatioLabel}
          control={
            <Badge
              testID="settings.appearance.contrastRatio.badge"
              variant={preview().warning ? "warning" : "success"}
            >
              {`${preview().ratio.toFixed(2)}:1`}
            </Badge>
          }
          detail={
            preview().warning ? (
              <SettingsNotice
                testID="settings.appearance.contrastWarning"
                tone="warning"
                message={props.copy().appearance.contrastLowWarning}
                compact
              />
            ) : undefined
          }
        />
        <SettingsRow
          testID="settings.appearance.palette.background"
          divider
          title={props.copy().appearance.backgroundTitle}
          control={
            <Input
              testID="settings.appearance.palette.background.input"
              size="sm"
              style={{ width: 120 }}
              value={bgDraft()}
              placeholder={tr("Hex color")}
              accessibilityLabel={props.copy().appearance.backgroundTitle}
              onChange={(e) => bgDraft.set(e.value)}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.palette.foreground"
          divider
          title={props.copy().appearance.foregroundTitle}
          control={
            <Input
              testID="settings.appearance.palette.foreground.input"
              size="sm"
              style={{ width: 120 }}
              value={fgDraft()}
              placeholder={tr("Hex color")}
              accessibilityLabel={props.copy().appearance.foregroundTitle}
              onChange={(e) => fgDraft.set(e.value)}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.palette.accent"
          divider
          title={props.copy().appearance.accentTitle}
          control={
            <Input
              testID="settings.appearance.palette.accent.input"
              size="sm"
              style={{ width: 120 }}
              value={accentDraft()}
              placeholder={tr("Hex color")}
              accessibilityLabel={props.copy().appearance.accentTitle}
              onChange={(e) => accentDraft.set(e.value)}
            />
          }
        />
        <SettingsRow
          testID="settings.appearance.palette.contrast"
          divider
          title={props.copy().appearance.contrastTitle}
          control={
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              <Button
                variant="outline"
                size="sm"
                onPress={() =>
                  updateVariant({
                    palette: {
                      ...activeTheme().palette,
                      contrast: Math.max(0, activeTheme().palette.contrast - 5),
                    },
                  })
                }
              >
                -5
              </Button>
              <Input
                testID="settings.appearance.palette.contrast.input"
                size="sm"
                style={{ width: 64 }}
                value={contrastDraft()}
                onBlur={() => contrastDraft.set(contrast())}
                accessibilityLabel={props.copy().appearance.contrastTitle}
                onChange={(e) => {
                  const val = Number(e.value);
                  if (e.value.trim() && Number.isFinite(val) && val >= 0 && val <= 100) {
                    updateVariant({ palette: { ...activeTheme().palette, contrast: val } });
                  }
                  contrastDraft.set(e.value);
                }}
              />
              <Button
                variant="outline"
                size="sm"
                onPress={() =>
                  updateVariant({
                    palette: {
                      ...activeTheme().palette,
                      contrast: Math.min(100, activeTheme().palette.contrast + 5),
                    },
                  })
                }
              >
                +5
              </Button>
            </View>
          }
        />
        <SettingsRow
          testID="settings.appearance.palette.translucent"
          divider
          title={props.copy().appearance.translucentSidebarTitle}
          control={
            <SettingsSwitch
              size="sm"
              checked={activeTheme().palette.translucentSidebar}
              accessibilityLabel={props.copy().appearance.translucentSidebarTitle}
              onChange={(e) =>
                updateVariant({
                  palette: { ...activeTheme().palette, translucentSidebar: e.checked },
                })
              }
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.copy().appearance.diffPreviewGroup}>
        <View
          testID="settings.appearance.diffPreview"
          style={{
            paddingTop: tokens.spacing.md,
            paddingBottom: tokens.spacing.md,
            gap: tokens.spacing.xs,
          }}
        >
          {(
            [
              { ln: "14", kind: "ctx", text: "function format(mode: string) {" },
              { ln: "15", kind: "del", text: "  return mode || 'auto';" },
              { ln: "16", kind: "add", text: "  return mode === 'dark' ? 'dark' : 'light';" },
              { ln: "17", kind: "ctx", text: "}" },
            ] as const
          ).map((line) => (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: tokens.spacing.sm,
                paddingLeft: tokens.spacing.sm,
                paddingRight: tokens.spacing.sm,
                paddingTop: 3,
                paddingBottom: 3,
                borderRadius: tokens.radius.sm,
                backgroundColor:
                  line.kind === "add"
                    ? palette().successBg
                    : line.kind === "del"
                      ? palette().warningBg
                      : "transparent",
              }}
            >
              {prefs().showLineNumbers ? (
                <Text
                  style={{
                    width: 24,
                    fontSize: prefs().fontSizePx,
                    color: palette().muted,
                  }}
                >
                  {line.ln}
                </Text>
              ) : null}
              <Text
                style={{
                  fontSize: prefs().fontSizePx,
                  color:
                    line.kind === "add"
                      ? palette().successText
                      : line.kind === "del"
                        ? palette().warningText
                        : palette().text,
                }}
              >
                {`${prefs().diffMarkers === "signs" ? (line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  ") : ""}${line.text}`}
              </Text>
            </View>
          ))}
        </View>
      </SettingsGroup>

      <SettingsGroup title={props.copy().appearance.sharingGroup}>
        <SettingsRow
          testID="settings.appearance.sharing"
          title={props.copy().appearance.exportTheme}
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Button
                testID="settings.appearance.export"
                variant="outline"
                size="sm"
                onPress={() => {
                  exportedText.set(controller().exportTheme(editingVariant()));
                  noticeText.set(props.copy().saved);
                }}
              >
                {props.copy().appearance.exportTheme}
              </Button>
              <Button
                testID="settings.appearance.resetTheme"
                variant="ghost"
                size="sm"
                onPress={() => {
                  controller().resetTheme(editingVariant());
                  syncPaletteDrafts(editingVariant());
                  noticeText.set(props.copy().reset);
                }}
              >
                {props.copy().appearance.resetTheme}
              </Button>
            </View>
          }
          detail={
            exportedText() ? (
              <Textarea
                testID="settings.appearance.exportedValue"
                size="sm"
                readonly
                value={exportedText()}
                accessibilityLabel={props.copy().appearance.exportTheme}
              />
            ) : undefined
          }
        />
        <SettingsRow
          testID="settings.appearance.importRow"
          divider
          title={props.copy().appearance.importTheme}
          control={
            <Button
              testID="settings.appearance.import.apply"
              variant="outline"
              size="sm"
              disabled={!importDraft().trim()}
              onPress={() => {
                errorText.set("");
                noticeText.set("");
                try {
                  controller().importTheme(editingVariant(), importDraft());
                  syncPaletteDrafts(editingVariant());
                  importDraft.set("");
                  noticeText.set(props.copy().saved);
                } catch (error) {
                  errorText.set(error instanceof Error ? error.message : String(error));
                }
              }}
            >
              {props.copy().appearance.importTheme}
            </Button>
          }
          detail={
            <Input
              testID="settings.appearance.import.input"
              size="sm"
              value={importDraft()}
              placeholder={props.copy().appearance.importPlaceholder}
              accessibilityLabel={props.copy().appearance.importTheme}
              onChange={(e) => importDraft.set(e.value)}
            />
          }
        />
      </SettingsGroup>
      </AccordionPanel>
      </AccordionItem>
      </Accordion>
    </View>
  );
}
