import { statusText, tr } from "../../../shared/i18n";
import { View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ArrowLeft } from "nsh-icon-lucide";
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
  Input,
  Select,
} from "nsh-longbridge";
import type {
  WorkbenchSnapShotSettings,
  WorkbenchSnapShotShortcut,
} from "../../../../gui/packages/client/generated/host-protocol";
import { SettingsGroup, SettingsNotice, SettingsRow, SettingsSwitch } from "../../../components/settings-kit";
import { iconClassFor } from "../../../ui-kit/design";
import { tokens } from "../../../ui-kit/desktopTokens";
import {
  checkSnapShotShortcut,
  createDiagnosticsController,
  createSnapShotsController,
  settingsPreviewCapture,
} from "../controls";
import { activeServiceGeneration, type NativeSettingsProjectItem } from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  NativeCapabilityBadge,
  buildSettingsContext,
  formatBytes,
  useScopedController,
} from "./slice5aSupport";

export function DiagnosticsPage(props: {
  ctx: SharedSettingsPageContext;
  projects?: () => readonly NativeSettingsProjectItem[];
  activeTarget?: () => { projectId: string; threadId: string } | null | undefined;
}) {
  const resolveTarget = () => {
    const active = props.activeTarget?.();
    const list = props.projects?.() ?? [];
    const proj =
      (active ? list.find((p) => p.projectId === active.projectId) : null) ?? list[0];
    return buildSettingsContext(props.ctx, {
      projectId: proj?.projectId,
      serviceGeneration: activeServiceGeneration(proj),
      aliasProjectId: proj?.alias?.projectId,
      threadId: active?.threadId ?? proj?.threads[0]?.threadId,
    });
  };

  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: resolveTarget,
    create: createDiagnosticsController,
    onStart: async (ctrl, canRemote) => {
      if (!canRemote) return;
      void ctrl.health();
      const target = resolveTarget().context.target;
      if (target.projectId) {
        if (target.serviceGeneration) void ctrl.server();
        void ctrl.plugins();
      }
      return ctrl.watch();
    },
  });

  const confirmDrainOpen = signal(false);
  const confirmGcOpen = signal(false);
  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const service = () =>
    (snapshot().values.service as
      | { connected?: boolean; busy?: boolean; starting?: number; canStop?: boolean }
      | undefined) ?? {};
  const health = () =>
    (snapshot().values.health as
      | {
          degraded?: boolean;
          recentPanicCount?: number;
          recentCrashCount?: number;
          quarantinedCount?: number;
        }
      | undefined) ?? {};
  const bundle = () =>
    snapshot().values.bundle as { path?: string; sizeBytes?: number } | undefined;
  const reclamation = () =>
    snapshot().values.reclamation as
      | {
          draining?: boolean;
          restartSafe?: boolean;
          deletedBlobs?: number;
          reclaimedBytes?: number;
          retainedBytes?: number;
        }
      | undefined;
  const plugins = () =>
    (snapshot().values.plugins as Array<{ id: string; displayName?: string; enabled?: boolean }> | undefined) ??
    [];
  const unhealthyCount = () => Number(snapshot().values.unhealthy ?? 0);
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = () => transportAvailable() && !opLocked() &&
    !props.ctx.caps().readOnly && !props.ctx.caps().missingMethod("manage.command");
  const hasProject = () => Boolean(resolveTarget().context.target.projectId);
  const idle = () => hasProject() && !resolveTarget().context.target.serviceGeneration;
  const drainReadyForGc = () =>
    reclamation()?.draining === true && reclamation()?.restartSafe === true;

  const runAction = async (fn: () => Promise<boolean>) => {
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await fn();
      if (!disposed && ok) noticeText.set(props.ctx.copy().saved);
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="settings.page.diagnostics" style={{ gap: tokens.spacing.lg }}>
      {props.ctx.onNavigate ? (
        <View style={{ alignItems: "flex-start" }}>
          <Button
            testID="settings.diagnostics.backToGeneral"
            variant="outline"
            size="xs"
            onPress={() => props.ctx.onNavigate?.("general")}
          >
            <Icon icon={ArrowLeft} size={13} class={iconClassFor(colorScheme(), "muted")} />
            {tr("Back to General")}
          </Button>
        </View>
      ) : null}

      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.diagnostics.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
      />

      <SettingsGroup
        title={props.ctx.copy().diagnostics.serviceGroup}
        action={
          <Button
            testID="settings.diagnostics.refresh"
            variant="outline"
            size="xs"
            disabled={!transportAvailable() || opLocked()}
            onPress={() => {
              void controller().refresh();
              void controller().health();
            }}
          >
            {props.ctx.copy().refresh}
          </Button>
        }
      >
        <SettingsRow
          testID="settings.diagnostics.service"
          title={props.ctx.copy().diagnostics.connectionStatus}
          description={(service().starting ?? 0) > 0 ? tr("Starting ({0})", service().starting ?? 0)
            : service().connected ? [tr("Connected"), service().busy ? tr("Busy") : tr("Idle")].join(" · ")
            : tr("Disconnected")}
          control={
            <Badge variant={service().connected ? "success" : "warning"}>
              {service().connected ? props.ctx.copy().enabled : props.ctx.copy().disabled}
            </Badge>
          }
        />
        <SettingsRow
          testID="settings.diagnostics.health"
          divider
          title={props.ctx.copy().diagnostics.healthStatus}
          description={tr("panics {0} · crashes {1} · quarantined {2}", health().recentPanicCount ?? 0, health().recentCrashCount ?? 0, health().quarantinedCount ?? 0)}
          control={
            <Badge variant={health().degraded ? "warning" : "success"}>
              {health().degraded ? tr("Degraded") : tr("Healthy")}
            </Badge>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={tr("Local diagnostics")}>
        <SettingsRow
          testID="settings.diagnostics.collect"
          title={tr("Diagnostics archive")}
          description={
            bundle()?.path
              ? `${bundle()!.path}`
              : tr("Save local connection and process failure records, exportable even when offline.")
          }
          control={
            <Button
              testID="settings.diagnostics.collect.button"
              variant="outline"
              size="xs"
              disabled={!transportAvailable() || props.ctx.caps().readOnly || opLocked() || props.ctx.caps().missingMethod("diagnostics.collect")}
              onPress={() => void runAction(() => controller().collect())}
            >
              {props.ctx.copy().diagnostics.exportAction}
            </Button>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={tr("Storage maintenance")}>
        <SettingsRow
          testID="settings.diagnostics.reclaim"
          title={props.ctx.copy().diagnostics.reclaimGroup}
          description={
            idle() ? tr("Project idle — no active Core process") : reclamation()?.reclaimedBytes !== undefined
              ? tr("reclaimed {0} · retained {1}", formatBytes(reclamation()!.reclaimedBytes!), formatBytes(reclamation()!.retainedBytes ?? 0))
              : props.ctx.copy().diagnostics.drainFirstHint
          }
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Button
                testID="settings.diagnostics.drain"
                variant="outline"
                size="xs"
                disabled={!canWrite() || !hasProject() || idle()}
                onPress={() => confirmDrainOpen.set(true)}
              >
                {props.ctx.copy().diagnostics.drainStep}
              </Button>
              <Button
                testID="settings.diagnostics.gc"
                variant="outline"
                size="xs"
                disabled={!canWrite() || !hasProject() || idle() || !drainReadyForGc()}
                onPress={() => confirmGcOpen.set(true)}
              >
                {props.ctx.copy().diagnostics.gcStep}
              </Button>
            </View>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().plugins.pluginsGroup}>
        <SettingsRow
          testID="settings.diagnostics.plugins"
          title={props.ctx.copy().diagnostics.pluginsGroup}
          description={plugins().length === 1 ? tr("1 plugin · {0} unhealthy", unhealthyCount())
            : tr("{0} plugins · {1} unhealthy", plugins().length, unhealthyCount())}
          control={
            <Button
              testID="settings.diagnostics.doctor"
              variant="outline"
              size="xs"
              disabled={!transportAvailable() || opLocked() || !hasProject()}
              onPress={() => void runAction(() => controller().doctor())}
            >
              {props.ctx.copy().diagnostics.doctorAction}
            </Button>
          }
        />
      </SettingsGroup>

      <AlertDialog
        open={confirmDrainOpen()}
        onOpenChange={(e) => {
          if (!e.open) confirmDrainOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.diagnostics.drainDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{props.ctx.copy().diagnostics.drainConfirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {props.ctx.copy().diagnostics.drainConfirmBody}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmDrainOpen.set(false)}>
              {props.ctx.copy().cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.diagnostics.drainConfirm"
              onPress={() => {
                confirmDrainOpen.set(false);
                void runAction(() => controller().reclaim("serverDrain", true));
              }}
            >
              {props.ctx.copy().confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirmGcOpen()}
        onOpenChange={(e) => {
          if (!e.open) confirmGcOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.diagnostics.gcDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{props.ctx.copy().diagnostics.gcConfirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {props.ctx.copy().diagnostics.gcConfirmBody}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmGcOpen.set(false)}>
              {props.ctx.copy().cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.diagnostics.gcConfirm"
              onPress={() => {
                confirmGcOpen.set(false);
                void runAction(() => controller().reclaim("serverGc", true));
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

const SOUND_CHOICES: Array<{ value: WorkbenchSnapShotSettings["snapShotSound"]; title: string }> = [
  { value: "soft-pop", get title() { return tr("Soft Pop"); } },
  { value: "camera-shutter", get title() { return tr("Camera Shutter"); } },
];

export function SnapShotsPage(props: {
  ctx: SharedSettingsPageContext;
  librarySettings: () => Record<string, unknown>;
  onSavedLibrary?: (key: string, value: unknown) => void;
}) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createSnapShotsController,
    onStart: async (ctrl) => {
      const caps = ctrl.snapshot().native;
      if (caps.includes("screenAccess")) await ctrl.screenAccess().catch(() => {});
      if (caps.includes("accessibility")) await ctrl.accessibility().catch(() => {});
    },
  });

  const initialCapture = (): WorkbenchSnapShotSettings => {
    const fromCtrl = (snapshot().values.settings as { snapShot?: WorkbenchSnapShotSettings } | undefined)
      ?.snapShot;
    const fromLib = props.librarySettings().snapShot as WorkbenchSnapShotSettings | undefined;
    return fromCtrl ?? fromLib ?? settingsPreviewCapture;
  };

  const draft = signal<WorkbenchSnapShotSettings>(initialCapture());
  const customKey = signal("S");
  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = () =>
    transportAvailable() && props.ctx.caps().canWriteLibrary && !props.ctx.caps().readOnly && !opLocked();
  const hasNative = (cap: string) => snapshot().native.includes(cap);

  const shortcutMode = (): string => {
    const s = draft().snapShotShortcut;
    if ("kind" in s) {
      return s.kind === "both-shift-keys" ? "both-shift-keys" : `modifier-pair:${s.modifier}`;
    }
    return "custom";
  };

  const saveSettings = async (next: WorkbenchSnapShotSettings) => {
    draft.set(next);
    if (!canWrite()) return;
    errorText.set("");
    noticeText.set("");
    try {
      checkSnapShotShortcut(next.snapShotShortcut);
      const ok = await controller().save(next);
      if (!disposed && ok) {
        props.onSavedLibrary?.("snapShot", next);
        noticeText.set(props.ctx.copy().saved);
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  const runNative = async (fn: () => Promise<boolean>) => {
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await fn();
      if (!disposed && !ok) errorText.set(statusText(Object.values(snapshot().errors).at(-1) ?? "UNAVAILABLE"));
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="settings.page.snapshots" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.snapshots.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
      />

      <SettingsGroup title={props.ctx.copy().snapshots.generalGroup}>
        <SettingsRow
          testID="settings.snapshots.enabled"
          title={props.ctx.copy().snapshots.enableTitle}
          description={props.ctx.copy().snapshots.enableDesc}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              testID="settings.snapshots.enabled.switch"
              size="sm"
              checked={draft().snapShotEnabled}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().snapshots.enableTitle}
              onChange={(e) => void saveSettings({ ...draft(), snapShotEnabled: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.snapshots.includeAccessibility"
          divider
          title={props.ctx.copy().snapshots.includeAccessibilityTitle}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              size="sm"
              checked={draft().snapShotIncludeAccessibility}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().snapshots.includeAccessibilityTitle}
              onChange={(e) =>
                void saveSettings({ ...draft(), snapShotIncludeAccessibility: e.checked })
              }
            />
          }
        />
        <SettingsRow
          testID="settings.snapshots.flash"
          divider
          title={props.ctx.copy().snapshots.flashTitle}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              size="sm"
              checked={draft().snapShotFlash}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().snapshots.flashTitle}
              onChange={(e) => void saveSettings({ ...draft(), snapShotFlash: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.snapshots.animations"
          divider
          title={props.ctx.copy().snapshots.animationsTitle}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              size="sm"
              checked={draft().snapShotAnimations}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().snapshots.animationsTitle}
              onChange={(e) => void saveSettings({ ...draft(), snapShotAnimations: e.checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().snapshots.shortcutGroup}>
        <SettingsRow
          testID="settings.snapshots.shortcut"
          title={props.ctx.copy().snapshots.shortcutPresetTitle}
          control={
            <Select
              testID="settings.snapshots.shortcut.select"
              size="sm"
              value={shortcutMode()}
              disabled={!canWrite()}
              items={[
                { value: "both-shift-keys", title: tr("Both Shift keys") },
                { value: "modifier-pair:alt", title: tr("Double Alt / Option") },
                { value: "custom", title: tr("Cmd + Shift + Key") },
              ]}
              onChange={(e) => {
                let nextShortcut: WorkbenchSnapShotShortcut;
                if (e.value === "both-shift-keys") {
                  nextShortcut = { kind: "both-shift-keys" };
                } else if (e.value === "modifier-pair:alt") {
                  nextShortcut = { kind: "modifier-pair", modifier: "alt" };
                } else {
                  nextShortcut = {
                    key: customKey().trim() || "K",
                    metaKey: true,
                    shiftKey: true,
                    ctrlKey: false,
                    altKey: false,
                    modKey: false,
                  };
                }
                void saveSettings({ ...draft(), snapShotShortcut: nextShortcut });
              }}
            />
          }
          detail={
            shortcutMode() === "custom" ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                <Input
                  testID="settings.snapshots.shortcut.key"
                  size="sm"
                  style={{ width: 72 }}
                  value={customKey()}
                  maxLength={1}
                  accessibilityLabel={tr("SnapShots custom key")}
                  onChange={(e) => customKey.set(e.value.slice(-1).toUpperCase())}
                />
                <Button
                  testID="settings.snapshots.shortcut.saveCustom"
                  variant="outline"
                  size="xs"
                  disabled={!canWrite()}
                  onPress={() =>
                    void saveSettings({
                      ...draft(),
                      snapShotShortcut: {
                        key: customKey().trim() || "K",
                        metaKey: true,
                        shiftKey: true,
                        ctrlKey: false,
                        altKey: false,
                        modKey: false,
                      },
                    })
                  }
                >
                  {props.ctx.copy().save}
                </Button>
              </View>
            ) : undefined
          }
        />
        <SettingsRow
          testID="settings.snapshots.registerShortcut"
          divider
          title={props.ctx.copy().snapshots.registerShortcut}
          control={
            hasNative("registerShortcut") ? (
              <Button
                testID="settings.snapshots.registerShortcut.button"
                variant="outline"
                size="xs"
                disabled={opLocked() || !canWrite()}
                onPress={() =>
                  void runNative(() => controller().registerShortcut(draft().snapShotShortcut))
                }
              >
                {props.ctx.copy().snapshots.registerShortcut}
              </Button>
            ) : (
              <NativeCapabilityBadge
                testID="settings.snapshots.registerShortcut.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().snapshots.permissionsGroup}>
        <SettingsRow
          testID="settings.snapshots.screenAccess"
          title={props.ctx.copy().snapshots.screenRecordingTitle}
          control={
            hasNative("screenAccess") ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                {() => {
                  const res = snapshot().values.screenAccess as { granted?: boolean } | undefined;
                  if (typeof res?.granted !== "boolean") return null;
                  return (
                    <Badge
                      testID="settings.snapshots.screenAccess.status"
                      variant={res.granted ? "success" : "warning"}
                    >
                      {res.granted ? tr("Granted") : tr("Not granted")}
                    </Badge>
                  );
                }}
                <Button
                  testID="settings.snapshots.screenAccess.button"
                  variant="outline"
                  size="xs"
                  onPress={() => void runNative(() => controller().screenAccess())}
                >
                  {props.ctx.copy().snapshots.checkPermission}
                </Button>
              </View>
            ) : (
              <NativeCapabilityBadge
                testID="settings.snapshots.screenAccess.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
        <SettingsRow
          testID="settings.snapshots.accessibility"
          divider
          title={props.ctx.copy().snapshots.accessibilityTitle}
          control={
            hasNative("accessibility") ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                {() => {
                  const res = snapshot().values.accessibility as { granted?: boolean } | undefined;
                  if (typeof res?.granted !== "boolean") return null;
                  return (
                    <Badge
                      testID="settings.snapshots.accessibility.status"
                      variant={res.granted ? "success" : "warning"}
                    >
                      {res.granted ? tr("Granted") : tr("Not granted")}
                    </Badge>
                  );
                }}
                <Button
                  testID="settings.snapshots.accessibility.button"
                  variant="outline"
                  size="xs"
                  onPress={() => void runNative(() => controller().accessibility())}
                >
                  {props.ctx.copy().snapshots.checkPermission}
                </Button>
              </View>
            ) : (
              <NativeCapabilityBadge
                testID="settings.snapshots.accessibility.unavailable"
                available={false}
                copy={props.ctx.copy()}
              />
            )
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().snapshots.soundGroup}>
        <SettingsRow
          testID="settings.snapshots.playSound"
          title={props.ctx.copy().snapshots.playSoundTitle}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              size="sm"
              checked={draft().snapShotPlaySound}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().snapshots.playSoundTitle}
              onChange={(e) => void saveSettings({ ...draft(), snapShotPlaySound: e.checked })}
            />
          }
        />
        <SettingsRow
          testID="settings.snapshots.soundChoice"
          divider
          title={props.ctx.copy().snapshots.soundChoiceTitle}
          control={
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              <Select
                testID="settings.snapshots.sound.select"
                size="sm"
                value={draft().snapShotSound}
                disabled={!canWrite()}
                items={SOUND_CHOICES}
                onChange={(e) => {
                  const chosen = SOUND_CHOICES.find((s) => s.value === e.value);
                  if (chosen) void saveSettings({ ...draft(), snapShotSound: chosen.value });
                }}
              />
              {hasNative("previewSound") ? (
                <Button
                  testID="settings.snapshots.previewSound.button"
                  variant="outline"
                  size="xs"
                  onPress={() =>
                    void runNative(() => controller().previewSound(draft().snapShotSound))
                  }
                >
                  {props.ctx.copy().snapshots.previewSound}
                </Button>
              ) : (
                <NativeCapabilityBadge
                  testID="settings.snapshots.previewSound.unavailable"
                  available={false}
                  copy={props.ctx.copy()}
                />
              )}
            </View>
          }
        />
      </SettingsGroup>
    </View>
  );
}
