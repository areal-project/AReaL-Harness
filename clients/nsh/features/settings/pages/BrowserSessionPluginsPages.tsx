import { permissionLabelText } from "../../chat/composer/uiHelpers";
import { displayThreadTitle, statusText, tr } from "../../../shared/i18n";
import { Text, View, cleanup, colorScheme, effect, signal } from "nsh";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Checkbox,
  Input,
  Select,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import { SettingsGroup, SettingsNotice, SettingsRow, SettingsSwitch } from "../../../components/settings-kit";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import type { Permission } from "../../chat/types";
import {
  createBrowserController,
  createSessionController,
  type SessionDraft,
} from "../controls";
import { activeServiceGeneration, executeGuardedSettingsWrite, type NativeSettingsProjectItem } from "../settingsController";
import {
  PendingUnknownBannerList,
  type SharedSettingsPageContext,
} from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  buildSettingsContext,
  formatBytes,
  useScopedController,
} from "./slice5aSupport";

type BrowserRuntimePayload = {
  phase?: string;
  reason?: string;
  version?: string | null;
  recoveryAction?: string | null;
  restartRequired?: boolean;
  bytes?: number;
  received?: number;
  operationId?: string | null;
};

type BrowserEffectivePayload = {
  effectiveMode?: string;
  configuredMode?: string | null;
  reason?: string;
  restartRequiredToApply?: boolean;
};

export function BrowserPage(props: {
  ctx: SharedSettingsPageContext;
  librarySettings: () => Record<string, unknown>;
  initialProviderEffective?: () => Record<string, unknown> | null | undefined;
  onSavedLibrary: (key: string, value: unknown) => void;
  projects?: () => readonly NativeSettingsProjectItem[];
  activeTarget?: () => { projectId: string; threadId: string } | null | undefined;
}) {
  const resolveBrowserTarget = () => {
    const active = props.activeTarget?.();
    const list = props.projects?.() ?? [];
    const proj =
      (active ? list.find((p) => p.projectId === active.projectId) : null) ?? list[0];
    return buildSettingsContext(props.ctx, {
      projectId: proj?.projectId,
      serviceGeneration: activeServiceGeneration(proj),
      aliasProjectId: proj?.alias?.projectId,
    });
  };

  const profileBusy = signal(false);
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: resolveBrowserTarget,
    create: createBrowserController,
    onStart: async (ctrl, canRemote) => {
      await ctrl.preferences.restore();
      if (!canRemote) return;
      const target = resolveBrowserTarget().context.target;
      const stopWatch = ctrl.watch();
      // 仅在浏览器运行时已就绪时自动探测配置文件状态，避免未安装运行时在首屏误报 SERVICE_UNAVAILABLE。
      await ctrl.refresh();
      const rt = ctrl.snapshot().values.runtime as BrowserRuntimePayload | undefined;
      if (props.ctx.nativeDesktop?.() && !props.ctx.caps().readOnly && rt?.phase==="missing") await ctrl.prefetch();
      if (rt?.phase === "ready" && target.serviceGeneration && !profileBusy()) {
        void ctrl.profile();
      }
      return stopWatch;
    },
  });

  const prefSnap = signal(controller().preferences.snapshot());
  effect(() => {
    const prefs = controller().preferences;
    prefSnap.set(prefs.snapshot());
    cleanup(prefs.subscribe(() => prefSnap.set(prefs.snapshot())));
  });

  const zh = () => props.ctx.locale() === "zh-CN";
  const unavailable = () => (zh() ? "暂不可用" : tr("Unavailable"));
  const labels: Record<string, string> = {
    hostChromium: "Host Chromium",
    disabled: "已停用",
    auto: "自动",
    autoResolved: "自动选择",
    pinnedHostChromium: "指定 Host Chromium",
    disabledByConfig: "配置已停用",
    invalidConfig: "配置无效",
    missing: "未安装",
    installing: "安装中",
    verified: "已验证",
    starting: "启动中",
    ready: "就绪",
    draining: "正在停止",
    failed: "运行失败",
    cancelled: "已取消",
    incompatible: "版本不兼容",
    revoked: "授权已撤销",
    blocked: "已阻止",
  };
  const label = (key?: string | null) =>
    key ? (zh() ? (labels[key] ?? unavailable()) : key === "missing" ? "Not installed" : key === "installing" ? "Downloading and installing" : key) : unavailable();

  const directRuntime = signal<BrowserRuntimePayload | null>(null);
  const effective = signal<BrowserEffectivePayload | null>(
    (props.initialProviderEffective?.() as BrowserEffectivePayload | null) ?? null,
  );
  const busy = signal(false);
  const errorText = signal("");
  const noticeText = signal("");
  const mirrorDraft = signal("");
  const archiveDraft = signal("");
  const descriptorDraft = signal("");
  const confirmClearAllOpen = signal(false);
  // 原生对话框可先关闭再回调确认，单独保留发起时的项目和代际。
  let clearAllOwner: ReturnType<typeof controller> | undefined;

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  if (props.ctx.host.workbenchRead) {
    void props.ctx.host
      .workbenchRead<BrowserEffectivePayload>("browser.provider.effective")
      .then((eff) => {
        if (!disposed && eff) effective.set(eff);
      })
      .catch(error => { if (!disposed) errorText.set(String(error)); });
    if (!transportAvailable()) {
      void props.ctx.host
        .workbenchRead<BrowserRuntimePayload>("browser.runtime.status")
        .then((rt) => {
          if (!disposed && rt) directRuntime.set(rt);
        })
        .catch(error => { if (!disposed) errorText.set(String(error)); });
    }
  }

  const runtime = (): BrowserRuntimePayload | null =>
    transportAvailable()
      ? ((snapshot().values.runtime as BrowserRuntimePayload | undefined) ?? null)
      : directRuntime();

  const progress = () => snapshot().values.progress as number | null | undefined;
  const profile = () =>
    snapshot().values.profile as
      | { busy?: boolean; profileGeneration?: number; target?: { profileId?: string } }
      | null
      | undefined;

  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };

  const runRuntimeAction = async (fn: () => Promise<boolean>) => {
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await fn();
      if (!disposed && ok) noticeText.set(props.ctx.copy().saved);
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const saveBrowserLibrary = async (key: string, value: string | boolean) => {
    const caps = props.ctx.caps();
    const controlKey = `library:${key}`;
    if (!caps.canWriteLibrary || busy() || props.ctx.isLocked(controlKey)) return;
    busy.set(true);
    errorText.set("");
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
    busy.set(false);
    if (outcome.status === "accepted") {
      props.onSavedLibrary(key, value);
      void props.ctx.onRefreshShell?.().catch(() => {});
    } else if (outcome.status === "rejected") {
      errorText.set(outcome.error);
    }
  };

  const browserUnknowns = () =>
    Object.values(props.ctx.pendingUnknowns()).filter(
      (entry) =>
        entry.method === "library.command" && entry.controlKey.startsWith("library:browser"),
    );

  const hasBrowserProject = () => Boolean(resolveBrowserTarget().context.target.projectId);
  const profileAction = async (op?: "clearCache" | "clearAll") => {
    const { target, host } = resolveBrowserTarget().context;
    if (!target.projectId || profileBusy()) return;
    const current = () => {
      if (disposed) return false;
      const next = resolveBrowserTarget().context.target;
      return next.projectId === target.projectId && next.connectionId === target.connectionId &&
        next.generation === target.generation && next.sourceId === target.sourceId;
    };
    errorText.set("");
    noticeText.set("");
    profileBusy.set(true);
    try {
      if (!target.serviceGeneration) {
        if (!host.activateProject) throw Error("CORE_UNAVAILABLE");
        const active = await host.activateProject(target.projectId, current);
        if (!current()) return;
        if (active.connectionId !== target.connectionId ||
            resolveBrowserTarget().context.target.serviceGeneration !== active.serviceGeneration)
          throw Error("RESYNC_REQUIRED");
      }
      const ctrl = controller();
      // 即使从停机状态直接清除，也必须先取得当前配置文件及其代际。
      if (!op || !profile()) {
        if (!await ctrl.profile() || !current() || controller() !== ctrl) return;
      }
      if (op && !actionDisabled("browser.profile.command")) {
        if (profile()?.busy) throw Error(tr("Profile is busy. Try again when it is idle."));
        if (await ctrl.clear(op, op === "clearAll") && current()) noticeText.set(props.ctx.copy().saved);
      }
    } catch (error) {
      if (current()) errorText.set(statusText(error instanceof Error ? error.message : "UNAVAILABLE"));
    } finally {
      if (!disposed) profileBusy.set(false);
    }
  };

  const actionDisabled = (method: string) =>
    !transportAvailable() || opLocked() || props.ctx.caps().readOnly || props.ctx.caps().missingMethod(method);
  const clearDisabled = () => !hasBrowserProject() || profileBusy() ||
    actionDisabled("browser.profile.command") || profile()?.busy === true;

  const disabledFor = (key: string) =>
    !props.ctx.caps().canWriteLibrary || busy() || props.ctx.isLocked(`library:${key}`);

  const setting = (key: string) => props.librarySettings()[key];
  const prefetchEnabled = () =>
    Boolean(
      (prefSnap().values.preferences as { browserPrefetch?: boolean } | undefined)
        ?.browserPrefetch ?? true,
    );

  return (
    <View testID="settings.page.browser" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.browser.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
      />
      {() =>
        transportAvailable() && props.projects?.().length === 0 ? (
          <SettingsNotice
            testID="settings.browser.noProjectNotice"
            tone="info"
            compact
            message={tr("Add a project to manage browser profiles.")}
          />
        ) : null
      }
      {() =>
        browserUnknowns().length > 0 ? (
          <PendingUnknownBannerList
            entries={browserUnknowns()}
            copy={props.ctx.copy()}
            onReconcile={(k) => void props.ctx.reconcileControl(k)}
          />
        ) : null
      }

      <SettingsGroup title={props.ctx.copy().browser.runtimeGroup}>
        <SettingsRow
          testID="settings.browser.runtimePhase"
          title={props.ctx.copy().browser.runtimePhase}
          description={
            runtime()?.reason
              ? label(runtime()?.reason)
              : runtime()?.recoveryAction
                ? props.ctx.copy().browser.recoveryAction(String(runtime()!.recoveryAction))
                : undefined
          }
          control={
            <Badge
              variant={
                runtime()?.phase === "ready"
                  ? "success"
                  : runtime()?.reason === "failed"
                    ? "destructive"
                    : "secondary"
              }
            >
              {label(runtime()?.phase)}
            </Badge>
          }
        />
        {() =>
          typeof progress() === "number" ? (
            <SettingsRow
              testID="settings.browser.runtimeProgress"
              divider
              title={props.ctx.copy().browser.runtimeProgress}
              description={`${formatBytes(Number(runtime()?.received ?? 0))} / ${formatBytes(Number(runtime()?.bytes ?? 0))}`}
              control={
                <Badge variant="info">{`${Math.round((progress() ?? 0) * 100)}%`}</Badge>
              }
            />
          ) : null
        }
        {() =>
          runtime()?.version ? (
            <SettingsRow
              divider
              title={props.ctx.copy().browser.runtimeVersion}
              control={<Badge variant="outline">{String(runtime()!.version)}</Badge>}
            />
          ) : null
        }
        <SettingsRow
          testID="settings.browser.runtimeActions"
          divider
          title={props.ctx.copy().browser.installRuntime}
          control={
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
              <Button
                testID="settings.browser.install"
                variant="default"
                size="xs"
                disabled={actionDisabled("browser.runtime.install")}
                onPress={() =>
                  void runRuntimeAction(() =>
                    controller().install(mirrorDraft().trim() || undefined),
                  )
                }
              >
                {props.ctx.copy().browser.installRuntime}
              </Button>
              {() =>
                runtime()?.operationId ? (
                  <Button
                    testID="settings.browser.cancel"
                    variant="outline"
                    size="xs"
                    disabled={actionDisabled("browser.runtime.cancel")}
                    onPress={() => void runRuntimeAction(() => controller().cancel())}
                  >
                    {props.ctx.copy().browser.cancelInstall}
                  </Button>
                ) : null
              }
              <Button
                testID="settings.browser.prune"
                variant="ghost"
                size="xs"
                disabled={actionDisabled("browser.runtime.prune")}
                onPress={() => void runRuntimeAction(() => controller().prune())}
              >
                {props.ctx.copy().browser.pruneRuntime}
              </Button>
            </View>
          }
          detail={
            <View style={{ gap: tokens.spacing.xs }}>
              <Input
                testID="settings.browser.mirror.input"
                size="sm"
                value={mirrorDraft()}
                placeholder={props.ctx.copy().browser.mirrorPlaceholder}
                disabled={!transportAvailable() || opLocked()}
                accessibilityLabel={props.ctx.copy().browser.mirrorPlaceholder}
                onChange={(e) => mirrorDraft.set(e.value)}
              />
              <View style={{ flexDirection: "row", gap: tokens.spacing.xs, alignItems: "center" }}>
                <Input
                  testID="settings.browser.archive.input"
                  size="sm"
                  style={{ flex: 1 }}
                  value={archiveDraft()}
                  placeholder={props.ctx.copy().browser.archivePlaceholder}
                  disabled={!transportAvailable() || opLocked()}
                  accessibilityLabel={props.ctx.copy().browser.archivePlaceholder}
                  onChange={(e) => archiveDraft.set(e.value)}
                />
                <Input
                  testID="settings.browser.descriptor.input"
                  size="sm"
                  style={{ flex: 1 }}
                  value={descriptorDraft()}
                  placeholder={props.ctx.copy().browser.descriptorPlaceholder}
                  disabled={!transportAvailable() || opLocked()}
                  accessibilityLabel={props.ctx.copy().browser.descriptorPlaceholder}
                  onChange={(e) => descriptorDraft.set(e.value)}
                />
                <Button
                  testID="settings.browser.importArchive"
                  variant="outline"
                  size="xs"
                  disabled={
                    actionDisabled("browser.runtime.import") ||
                    !archiveDraft().trim() ||
                    !descriptorDraft().trim()
                  }
                  onPress={() =>
                    void runRuntimeAction(() =>
                      controller().importArchive(archiveDraft().trim(), descriptorDraft().trim()),
                    )
                  }
                >
                  {props.ctx.copy().browser.importArchive}
                </Button>
              </View>
            </View>
          }
        />
        <SettingsRow
          testID="settings.browser.effectiveMode"
          divider
          title={props.ctx.copy().browser.effectiveMode}
          description={effective()?.reason ? label(effective()?.reason) : undefined}
          control={
            <Badge variant={effective()?.effectiveMode === "disabled" ? "warning" : "info"}>
              {label(effective()?.effectiveMode)}
            </Badge>
          }
        />
        <SettingsRow
          testID="settings.browser.configuredMode"
          divider
          title={props.ctx.copy().browser.configuredMode}
          description={
            effective()?.restartRequiredToApply
              ? props.ctx.copy().browser.restartRequired
              : undefined
          }
          control={
            <Badge variant="outline">
              {effective()?.configuredMode === null
                ? props.ctx.copy().browser.configuredInvalid
                : label(effective()?.configuredMode)}
            </Badge>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().browser.profileGroup}>
        <SettingsRow
          testID="settings.browser.profile"
          title={props.ctx.copy().browser.profileStatus}
          description={
            profile()?.target?.profileId
              ? tr("Profile {0} · gen {1}", statusText(profile()!.target!.profileId ?? ""), profile()!.profileGeneration ?? 0)
              : undefined
          }
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Button
                testID="settings.browser.profile.refresh"
                variant="outline"
                size="xs"
                disabled={!transportAvailable() || !hasBrowserProject() || profileBusy() || opLocked()}
                onPress={() => void profileAction()}
              >
                {props.ctx.copy().browser.loadProfile}
              </Button>
              <Button
                testID="settings.browser.clearCache"
                variant="outline"
                size="xs"
                disabled={clearDisabled()}
                onPress={() => void profileAction("clearCache")}
              >
                {props.ctx.copy().browser.clearCache}
              </Button>
              <Button
                testID="settings.browser.clearAll"
                variant="destructive"
                size="xs"
                disabled={clearDisabled()}
                onPress={() => {
                  clearAllOwner = controller();
                  confirmClearAllOpen.set(true);
                }}
              >
                {props.ctx.copy().browser.clearAll}
              </Button>
            </View>
          }
        />
        <SettingsRow
          testID="settings.browser.prefetch"
          divider
          title={props.ctx.copy().browser.prefetchTitle}
          description={props.ctx.copy().browser.prefetchDesc}
          control={
            <SettingsSwitch
              testID="settings.browser.prefetch.switch"
              size="sm"
              checked={prefetchEnabled()}
              accessibilityLabel={props.ctx.copy().browser.prefetchTitle}
              onChange={(e) => controller().preferences.update({ browserPrefetch: e.checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().browser.linksGroup}>
        <SettingsRow
          testID="settings.browser.webLinks"
          title={props.ctx.copy().browser.webLinksTitle}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <Select
              testID="settings.browser.webLinks.select"
              size="sm"
              value={String(setting("browserLinkTarget") ?? "external")}
              disabled={disabledFor("browserLinkTarget")}
              items={[
                { value: "internal", title: props.ctx.copy().browser.inAppOption },
                { value: "external", title: props.ctx.copy().browser.defaultBrowserOption },
              ]}
              onChange={(e) => {
                if (e.value) void saveBrowserLibrary("browserLinkTarget", e.value);
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.browser.localLinks"
          divider
          title={props.ctx.copy().browser.localLinksTitle}
          description={props.ctx.copy().browser.localLinksDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <Select
              testID="settings.browser.localLinks.select"
              size="sm"
              value={String(setting("browserLocalTarget") ?? "internal")}
              disabled={disabledFor("browserLocalTarget")}
              items={[
                { value: "internal", title: props.ctx.copy().browser.inAppOption },
                { value: "external", title: props.ctx.copy().browser.defaultBrowserOption },
              ]}
              onChange={(e) => {
                if (e.value) void saveBrowserLibrary("browserLocalTarget", e.value);
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.browser.fullUrl"
          divider
          title={props.ctx.copy().browser.fullUrlTitle}
          description={props.ctx.copy().browser.fullUrlDesc}
          disabled={!props.ctx.caps().canWriteLibrary}
          control={
            <SettingsSwitch
              testID="settings.browser.fullUrl.switch"
              size="sm"
              checked={setting("browserFullAddress") === true}
              disabled={disabledFor("browserFullAddress")}
              accessibilityLabel={props.ctx.copy().browser.fullUrlTitle}
              onChange={(e) => void saveBrowserLibrary("browserFullAddress", e.checked)}
            />
          }
        />
      </SettingsGroup>

      <AlertDialog
        open={confirmClearAllOpen() && clearAllOwner === controller()}
        onOpenChange={(e) => {
          if (!e.open) confirmClearAllOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.browser.clearAllDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{props.ctx.copy().browser.clearAllConfirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {props.ctx.copy().browser.clearAllConfirmBody}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmClearAllOpen.set(false)}>
              {props.ctx.copy().cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.browser.clearAllConfirm"
              onPress={() => {
                confirmClearAllOpen.set(false);
                if (clearAllOwner === controller() && !clearDisabled()) void profileAction("clearAll");
              }}
            >
              {props.ctx.copy().confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}

type SessionInspectPayload = {
  configuration?: {
    revision?: number;
    readOnly?: boolean;
    model?: { providerId?: string; modelId?: string } | null;
    options?: {
      permissionPreset?: Permission;
      readOnly?: boolean;
      maxModelRounds?: number | null;
      appendInstructions?: string;
    } | null;
  };
};

function formatSessionTargetLabel(projectName: string, threadTitle: string): string {
  const cleanTitle = displayThreadTitle(threadTitle).replace(/\s+/g, " ").trim();
  const full = `${projectName} / ${cleanTitle}`;
  return full.length > 64 ? `${full.slice(0, 63).trimEnd()}…` : full;
}

export function SessionConfigPage(props: {
  ctx: SharedSettingsPageContext;
  projects: () => readonly NativeSettingsProjectItem[];
  activeTarget?: () => { projectId: string; threadId: string } | null | undefined;
}) {
  const targets = () =>
    props.projects().flatMap((project) =>
      project.threads.map((thread) => ({
        key: `${project.projectId}\0${thread.threadId}`,
        projectId: project.projectId,
        serviceGeneration: activeServiceGeneration(project),
        alias: project.alias,
        threadId: thread.threadId,
        label: formatSessionTargetLabel(project.name, thread.title),
      })),
    );

  const initialKey = () => {
    const active = props.activeTarget?.();
    if (active) {
      const k = `${active.projectId}\0${active.threadId}`;
      if (targets().some((t) => t.key === k)) return k;
    }
    return targets()[0]?.key ?? "";
  };

  const selectedKey = signal(initialKey());
  const effectiveKey = () => {
    const cur = selectedKey();
    if (cur && targets().some((t) => t.key === cur)) return cur;
    return initialKey();
  };
  const activeEntry = () => targets().find((t) => t.key === effectiveKey()) ?? null;

  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => {
      const entry = activeEntry();
      return buildSettingsContext(props.ctx, {
        projectId: entry?.projectId ?? "none",
        serviceGeneration: entry?.serviceGeneration,
        aliasProjectId: entry?.alias?.projectId,
        threadId: entry?.threadId ?? "none",
      });
    },
    create: (ctx) => createSessionController(ctx, () => {
      const entry = activeEntry();
      return !disposed && entry?.projectId === ctx.target.projectId &&
        entry?.threadId === ctx.target.threadId && entry?.serviceGeneration === ctx.target.serviceGeneration;
    }),
    onStart: async (ctrl, canRemote) => {
      await ctrl.restore();
      if (canRemote && activeEntry()) {
        await ctrl.refresh();
      }
    },
  });

  // 兼容无 settingsRequest 的旧版 Slice 2 测试夹具。
  const directInspect = signal<SessionInspectPayload | null>(null);
  const errorText = signal("");
  const savedNotice = signal("");
  const roundsInput = signal<string | null>(null);
  const tempInput = signal<string | null>(null);
  const maxTokensInput = signal<string | null>(null);

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const directSessionRead = props.ctx.host.workbenchRead;
  if (!transportAvailable() && activeEntry() && directSessionRead) {
    const entry = activeEntry()!;
    queueMicrotask(() => {
      if (disposed) return;
      void directSessionRead<SessionInspectPayload>("desktop.command", {
          sourceId: entry.alias?.sourceId,
          command: "manage",
          request: {
            operation: "inspect",
            projectId: entry.alias?.projectId ?? entry.projectId,
            threadId: entry.threadId,
          },
        })
        .then((res) => {
          if (!disposed) directInspect.set(res ?? null);
        })
        .catch((err) => {
          if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
        });
    });
  }

  const draft = () => snapshot().values.draft as SessionDraft | null | undefined;
  const latest = () =>
    snapshot().values.latest as
      | {
          revision?: number;
          profile?: { readOnly?: boolean; skills?: Array<{ id: string; revision: string; name?: string }> };
        }
      | null
      | undefined;
  const profileSkills = () =>
    (snapshot().values.profileSkills as Array<{ id: string; revision: string; name?: string }>) ??
    [];
  const dirty = () => snapshot().values.dirty === true;
  const conflict = () => snapshot().values.conflict === true;
  const running = () => snapshot().values.running === true;
  const loading = () => snapshot().loading.includes("inspect");
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const swarmLocked = () => {
    const target = activeEntry();
    return !!target && props.ctx.host.swarmReadOnly?.(target.projectId, target.threadId) === true;
  };
  const profileReadOnly = () => swarmLocked() || latest()?.profile?.readOnly === true;
  const canEdit = () =>
    transportAvailable() &&
    !props.ctx.caps().readOnly &&
    props.ctx.host.authority?.()?.capabilities.canSend !== false &&
    !running() &&
    !opLocked() &&
    !!draft();

  const applyEdit = (
    changes: Parameters<ReturnType<typeof createSessionController>["edit"]>[0],
  ) => {
    errorText.set("");
    savedNotice.set("");
    try {
      controller().edit(changes);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const runSessionWrite = async (action: "save" | "forceResubmit" | "restoreDefaults") => {
    const owner = controller();
    const target = selectedKey();
    errorText.set("");
    savedNotice.set("");
    const result = owner[action]();
    const requestId = owner.snapshot().operation?.requestId;
    const current = () => !disposed && selectedKey() === target && controller() === owner &&
      (!requestId || owner.snapshot().lastRequestId === requestId);
    try {
      if ((await result) && requestId && current()) {
        roundsInput.set(null);
        tempInput.set(null);
        maxTokensInput.set(null);
        savedNotice.set(props.ctx.copy().saved);
      }
    } catch (err) {
      if (current()) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const palette = () => surfacePalette(colorScheme());

  return (
    <View testID="settings.page.session" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.session.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={savedNotice}
      />

      {() =>
        conflict() ? (
          <SettingsNotice
            testID="settings.session.conflict"
            tone="warning"
            title={props.ctx.copy().session.conflictTitle}
            message={props.ctx.copy().session.conflictBody}
            action={
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
                <Button
                  testID="settings.session.conflict.reload"
                  variant="outline"
                  size="xs"
                  disabled={opLocked()}
                  onPress={() => void controller().reload()}
                >
                  {props.ctx.copy().session.reloadKeepDraft}
                </Button>
                <Button
                  testID="settings.session.conflict.force"
                  variant="destructive"
                  size="xs"
                  disabled={!canEdit()}
                  onPress={() => void runSessionWrite("forceResubmit")}
                >
                  {props.ctx.copy().session.forceResubmit}
                </Button>
                <Button
                  testID="settings.session.conflict.adopt"
                  variant="secondary"
                  size="xs"
                  disabled={opLocked()}
                  onPress={() => {
                    roundsInput.set(null);
                    tempInput.set(null);
                    maxTokensInput.set(null);
                    controller().adoptLatest();
                  }}
                >
                  {props.ctx.copy().session.adoptLatest}
                </Button>
              </View>
            }
          />
        ) : null
      }

      {() => {
        if (loading() || errorText() || snapshot().errors.inspect) return null;
        const readOnlySurface =
          props.ctx.caps().readOnly ||
          props.ctx.host.authority?.()?.capabilities.canSend === false;
        if (readOnlySurface) {
          return (
            <SettingsNotice
              tone="info"
              compact
              message={props.ctx.copy().session.inspectReadOnlyHint}
            />
          );
        }
        if (targets().length === 0 || !latest()) return null;
        return (
          <SettingsNotice
            tone="info"
            compact
            message={
              canEdit()
                ? props.ctx.copy().session.liveEditableHint
                : props.ctx.copy().session.inspectReadOnlyHint
            }
          />
        );
      }}

      <SettingsGroup
        title={props.ctx.copy().session.groupTitle}
        action={
          <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
            {() =>
              dirty() ? (
                <Badge testID="settings.session.localDraft" variant="warning">
                  {props.ctx.copy().session.localDraftBadge}
                </Badge>
              ) : null
            }
            <Button
              testID="settings.session.restoreDefaults"
              variant="ghost"
              size="xs"
              disabled={!canEdit() || swarmLocked()}
              onPress={() => void runSessionWrite("restoreDefaults")}
            >
              {props.ctx.copy().session.restoreDefaults}
            </Button>
            <Button
              testID="settings.session.save"
              variant="default"
              size="xs"
              disabled={!canEdit() || conflict()}
              onPress={() => void runSessionWrite("save")}
            >
              {props.ctx.copy().save}
            </Button>
          </View>
        }
      >
        {() =>
          targets().length === 0 ? (
            <SettingsRow title={props.ctx.copy().session.noTarget} />
          ) : (
            <View>
              <SettingsRow
                testID="settings.session.target"
                title={props.ctx.copy().session.targetTitle}
                control={
                  <View class="w-[360px] max-w-full min-w-0">
                    <Select
                      testID="settings.session.target.select"
                      class="w-full min-w-0"
                      size="sm"
                      value={effectiveKey()}
                      items={targets().map((t) => ({ value: t.key, title: t.label }))}
                      onChange={(e) => {
                        if (e.value && e.value !== effectiveKey()) {
                          errorText.set("");
                          savedNotice.set("");
                          roundsInput.set(null);
                          tempInput.set(null);
                          maxTokensInput.set(null);
                          selectedKey.set(e.value);
                        }
                      }}
                    />
                  </View>
                }
              />
              {() => {
                if (loading()) {
                  return <SettingsRow divider title={props.ctx.copy().loading} />;
                }
                const d = draft();
                if (!d) {
                  const inspected = directInspect()?.configuration;
                  if (!inspected) {
                    return (
                      <SettingsRow divider title={props.ctx.copy().session.inspectUnavailable} />
                    );
                  }
                  const inspectedModel = inspected.model?.modelId
                    ? `${inspected.model.providerId ?? ""} / ${inspected.model.modelId}`
                    : "—";
                  return (
                    <View>
                      <SettingsRow
                        testID="settings.session.model"
                        divider
                        title={props.ctx.copy().session.modelTitle}
                        control={<Badge variant="secondary">{inspectedModel}</Badge>}
                      />
                      <SettingsRow
                        testID="settings.session.permission"
                        divider
                        title={props.ctx.copy().session.permissionTitle}
                        control={
                          <Badge variant="outline">
                            {permissionLabelText("", inspected.options?.permissionPreset ?? "autoReview")}
                          </Badge>
                        }
                      />
                      <SettingsRow
                        testID="settings.session.readOnlyMode"
                        divider
                        title={props.ctx.copy().session.readOnlyModeTitle}
                        control={
                          <Badge variant="outline">
                            {inspected.options?.readOnly ? props.ctx.copy().enabled : props.ctx.copy().disabled}
                          </Badge>
                        }
                      />
                    </View>
                  );
                }

                const modelLabel = d.model?.modelId
                  ? `${d.model.providerId} / ${d.model.modelId}`
                  : tr("Default");
                const allSkillChoices: Array<{ id: string; revision: string; name?: string }> = [
                  ...profileSkills(),
                  ...d.selectedSkills
                    .filter((s) => !profileSkills().some((p) => p.id === s.id))
                    .map((s) => ({ id: s.id, revision: s.revision })),
                ];

                return (
                  <View>
                    <SettingsRow
                      testID="settings.session.model"
                      divider
                      title={props.ctx.copy().session.modelTitle}
                      control={<Badge variant="secondary">{modelLabel}</Badge>}
                    />
                    <SettingsRow
                      testID="settings.session.permission"
                      divider
                      title={props.ctx.copy().session.permissionTitle}
                      description={props.ctx.copy().session.permissionDesc}
                      disabled={!canEdit()}
                      control={
                        <Select
                          testID="settings.session.permission.select"
                          size="sm"
                          value={d.options.permissionPreset ?? "autoReview"}
                          disabled={!canEdit()}
                          items={[
                            { value: "ask", title: props.ctx.copy().session.permAsk },
                            { value: "autoReview", title: props.ctx.copy().session.permAutoReview },
                            { value: "fullAccess", title: props.ctx.copy().session.permFullAccess },
                          ]}
                          onChange={(e) => {
                            if (
                              e.value === "ask" ||
                              e.value === "autoReview" ||
                              e.value === "fullAccess"
                            ) {
                              applyEdit({ options: { permissionPreset: e.value } });
                            }
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      testID="settings.session.readOnlyMode"
                      divider
                      title={props.ctx.copy().session.readOnlyModeTitle}
                      description={swarmLocked() ? tr("This Swarm member is read only until retirement.") : props.ctx.copy().session.readOnlyModeDesc}
                      disabled={!canEdit() || profileReadOnly()}
                      control={
                        <SettingsSwitch
                          testID="settings.session.readOnly.switch"
                          size="sm"
                          checked={swarmLocked() || d.options.readOnly}
                          disabled={!canEdit() || profileReadOnly()}
                          accessibilityLabel={props.ctx.copy().session.readOnlyModeTitle}
                          onChange={(e) => applyEdit({ options: { readOnly: e.checked } })}
                        />
                      }
                    />
                    <SettingsRow
                      testID="settings.session.maxRounds"
                      divider
                      title={props.ctx.copy().session.maxRoundsTitle}
                      description={props.ctx.copy().session.maxRoundsDesc}
                      disabled={!canEdit()}
                      control={
                        <Input
                          testID="settings.session.maxRounds.input"
                          size="sm"
                          style={{ width: 96 }}
                          value={
                            roundsInput() !== null
                              ? roundsInput()!
                              : d.options.maxModelRounds != null
                                ? String(d.options.maxModelRounds)
                                : ""
                          }
                          placeholder="64"
                          disabled={!canEdit()}
                          accessibilityLabel={props.ctx.copy().session.maxRoundsTitle}
                          onChange={(e) => {
                            roundsInput.set(e.value);
                            const trimmed = e.value.trim();
                            if (!trimmed) {
                              applyEdit({ options: { maxModelRounds: null } });
                            } else {
                              const n = Number(trimmed);
                              if (Number.isSafeInteger(n)) {
                                applyEdit({ options: { maxModelRounds: n } });
                              }
                            }
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      testID="settings.session.temperature"
                      divider
                      title={props.ctx.copy().session.temperatureTitle}
                      disabled={!canEdit()}
                      control={
                        <Input
                          testID="settings.session.temperature.input"
                          size="sm"
                          style={{ width: 96 }}
                          value={
                            tempInput() !== null
                              ? tempInput()!
                              : d.parameters.temperature != null
                                ? String(d.parameters.temperature)
                                : ""
                          }
                          placeholder="0.7"
                          disabled={!canEdit()}
                          accessibilityLabel={props.ctx.copy().session.temperatureTitle}
                          onChange={(e) => {
                            tempInput.set(e.value);
                            const trimmed = e.value.trim();
                            if (!trimmed) {
                              applyEdit({ parameters: { temperature: null } });
                            } else {
                              const n = Number(trimmed);
                              if (Number.isFinite(n)) {
                                applyEdit({ parameters: { temperature: n } });
                              }
                            }
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      testID="settings.session.maxOutputTokens"
                      divider
                      title={props.ctx.copy().session.maxOutputTokensTitle}
                      disabled={!canEdit()}
                      control={
                        <Input
                          testID="settings.session.maxOutputTokens.input"
                          size="sm"
                          style={{ width: 112 }}
                          value={
                            maxTokensInput() !== null
                              ? maxTokensInput()!
                              : d.parameters.maxOutputTokens != null
                                ? String(d.parameters.maxOutputTokens)
                                : ""
                          }
                          placeholder="4096"
                          disabled={!canEdit()}
                          accessibilityLabel={props.ctx.copy().session.maxOutputTokensTitle}
                          onChange={(e) => {
                            maxTokensInput.set(e.value);
                            const trimmed = e.value.trim();
                            if (!trimmed) {
                              applyEdit({ parameters: { maxOutputTokens: null } });
                            } else {
                              const n = Number(trimmed);
                              if (Number.isSafeInteger(n)) {
                                applyEdit({ parameters: { maxOutputTokens: n } });
                              }
                            }
                          }}
                        />
                      }
                    />
                    <SettingsRow
                      testID="settings.session.skillsMode"
                      divider
                      title={props.ctx.copy().session.skillsModeTitle}
                      disabled={!canEdit()}
                      control={
                        <ToggleGroup
                          testID="settings.session.skillsMode.toggle"
                          variant="outline"
                          size="sm"
                          role="radiogroup"
                          value={[d.skillMode]}
                          disabled={!canEdit()}
                          onChange={(e) => {
                            const next = e.value[0];
                            if (next === "profile" || next === "custom") {
                              applyEdit({ skillMode: next });
                            }
                          }}
                        >
                          <ToggleGroupItem value="profile">
                            {props.ctx.copy().session.skillsAllProfile}
                          </ToggleGroupItem>
                          <ToggleGroupItem value="custom">
                            {props.ctx.copy().session.skillsCustom}
                          </ToggleGroupItem>
                        </ToggleGroup>
                      }
                      detail={
                        d.skillMode === "custom" ? (
                          <View
                            testID="settings.session.skillsList"
                            style={{ gap: tokens.spacing.xs, paddingTop: tokens.spacing.xs }}
                          >
                            {allSkillChoices.length === 0 ? (
                              <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                                {props.ctx.copy().emptyList}
                              </Text>
                            ) : (
                              allSkillChoices.map((skill) => {
                                const checked = d.selectedSkills.some((s) => s.id === skill.id);
                                return (
                                  <Checkbox
                                    testID={`settings.session.skill.${skill.id}`}
                                    checked={checked}
                                    disabled={!canEdit()}
                                    onChange={(e) => {
                                      const next = e.checked
                                        ? [
                                            ...d.selectedSkills.filter((s) => s.id !== skill.id),
                                            { id: skill.id, revision: skill.revision },
                                          ]
                                        : d.selectedSkills.filter((s) => s.id !== skill.id);
                                      applyEdit({ selectedSkills: next });
                                    }}
                                  >
                                    {`${skill.name ?? skill.id} (${skill.revision})`}
                                  </Checkbox>
                                );
                              })
                            )}
                          </View>
                        ) : undefined
                      }
                    />
                    <SettingsRow
                      testID="settings.session.appendInstructions"
                      divider
                      title={props.ctx.copy().session.appendInstructionsTitle}
                      description={props.ctx.copy().session.appendInstructionsDesc}
                      disabled={!canEdit()}
                      detail={
                        <Textarea
                          testID="settings.session.appendInstructions.input"
                          size="sm"
                          value={d.options.appendInstructions}
                          disabled={!canEdit()}
                          accessibilityLabel={props.ctx.copy().session.appendInstructionsTitle}
                          onChange={(e) =>
                            applyEdit({ options: { appendInstructions: e.value } })
                          }
                        />
                      }
                    />
                  </View>
                );
              }}
            </View>
          )
        }
      </SettingsGroup>
    </View>
  );
}

export { PluginsMcpPage } from "./PluginsMcpWorkbench";
