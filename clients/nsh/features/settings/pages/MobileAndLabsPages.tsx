import { PairingQR } from "./PairingQR";
import { statusText, tr } from "../../../shared/i18n";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Badge, Button, Input } from "nsh-longbridge";
import { SettingsGroup, SettingsNotice, SettingsRow, SettingsSwitch } from "../../../components/settings-kit";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import { createLabsController, createMobileController } from "../controls";
import type { NativeSettingsProjectItem } from "../settingsController";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  buildSettingsContext,
  useScopedController,
} from "./slice5aSupport";

type GatewaySnapshot = {
  enabled?: boolean;
  connected?: boolean;
  directEnabled?: boolean;
  deviceGrants?: Array<{
    devicePeerId: string; displayName?: string; status: string; online: boolean; revision: number;
  }>;
  pending?: Array<{ id?: string; requestId?: string; name?: string }>;
  network?: { kind?: string; publicOrigin?: string; phoneAccess?: string };
};

type BotsSnapshot = {
  gatewayUrl?: string;
  gatewayUrlSource?: string;
  signedIn?: boolean;
  streamState?: { phase?: string; error?: string };
};

export function MobilePage(props: {
  ctx: SharedSettingsPageContext;
  activeProject: () => NativeSettingsProjectItem | undefined;
}) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createMobileController,
    onStart: async (ctrl, canRemote) => {
      if (!canRemote) return;
      void ctrl.bots();
      if (ctrl.snapshot().localAvailable) {
        void ctrl.read();
        void ctrl.devices();
        void ctrl.endpoint();
      }
      return ctrl.watch();
    },
  });

  // 敏感配对邀请正文与租约 ID 仅驻留内存瞬态信号，绝不落盘或进入快照。
  const transientInvite = signal<string | null>(null);
  const transientLease = signal<string | null>(null);
  const nowTick = signal(Date.now());
  const botGatewayDraft = signal<string | null>(null);
  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  const timer = setInterval(() => {
    if (disposed) return;
    if (transientInvite()) {
      const remaining = controller().secondsRemaining(Date.now());
      nowTick.set(Date.now());
      if (remaining <= 0) transientInvite.set(null);
    }
  }, 1000);

  cleanup(() => {
    disposed = true;
    clearInterval(timer);
    transientInvite.set(null);
    transientLease.set(null);
  });

  const gateway = () => (snapshot().values.gateway as GatewaySnapshot | undefined) ?? {};
  const gatewayDescription = () => {
    const { enabled, network } = gateway();
    const access = network?.phoneAccess;
    const detail = network?.publicOrigin ||
      (access === "unknown" ? tr("Phone access status unknown") : access && statusText(access));
    return [enabled ? props.ctx.copy().enabled : props.ctx.copy().disabled, detail].filter(Boolean).join(" · ");
  };
  const webDevices = () =>
    (snapshot().values.devices as Array<{ deviceId: string; scopes?: string[] }> | undefined) ??
    [];
  const endpointObj = () =>
    snapshot().values.endpoint as { origin?: string; websocketUrl?: string } | undefined;
  const botsObj = () => (snapshot().values.bots as BotsSnapshot | undefined) ?? {};
  const localAvailable = () => snapshot().localAvailable;
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = () => transportAvailable() && !props.ctx.caps().readOnly && !opLocked();
  const remainingSeconds = () => {
    nowTick();
    return controller().secondsRemaining(Date.now());
  };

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

  const startPairing = () =>
    runAction(() =>
      controller().control({ operation: "pair" }, (payload) => {
        if (!disposed) {
          transientInvite.set(payload);
          nowTick.set(Date.now());
        }
      }),
    );

  const cancelPairing = async () => {
    transientInvite.set(null);
    await runAction(() => controller().control({ operation: "cancelPair" }));
  };

  const acquireLease = () =>
    runAction(() =>
      controller().acquire((leaseId) => {
        if (!disposed) transientLease.set(leaseId);
      }),
    );

  const palette = () => surfacePalette(colorScheme());

  return (
    <View testID="settings.page.mobile" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.mobile.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
      />

      <SettingsGroup title={props.ctx.copy().mobile.connectionGroup}>
        <SettingsRow
          testID="settings.mobile.gatewayStatus"
          title={props.ctx.copy().mobile.gatewayStatus}
          description={gatewayDescription()}
          control={
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              <Badge variant={gateway().connected ? "success" : "secondary"}>
                {gateway().connected ? tr("Connected") : tr("Disconnected")}
              </Badge>
              <Button
                testID="settings.mobile.toggleGateway"
                variant="outline"
                size="xs"
                disabled={!canWrite()}
                onPress={() =>
                  void runAction(() =>
                    controller().control({
                      operation: gateway().enabled ? "disable" : "enable",
                    }),
                  )
                }
              >
                {gateway().enabled
                  ? tr("Disable")
                  : tr("Enable")}
              </Button>
            </View>
          }
        />
        <SettingsRow
          testID="settings.mobile.directMode"
          divider
          title={props.ctx.copy().mobile.directMode}
          control={
            <SettingsSwitch
              testID="settings.mobile.directMode.switch"
              size="sm"
              checked={gateway().directEnabled === true}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().mobile.directMode}
              onChange={(e) =>
                void runAction(() =>
                  controller().control({
                    operation: e.checked ? "enableDirect" : "disableDirect",
                  }),
                )
              }
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().mobile.pairingGroup}>
        <SettingsRow
          testID="settings.mobile.pair"
          title={props.ctx.copy().mobile.startPair}
          description={props.ctx.copy().mobile.inviteTransientNote}
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Button
                testID="settings.mobile.pair.start"
                variant="default"
                size="xs"
                disabled={!canWrite()}
                onPress={() => void startPairing()}
              >
                {props.ctx.copy().mobile.startPair}
              </Button>
              {() =>
                transientInvite() ? (
                  <Button
                    testID="settings.mobile.pair.cancel"
                    variant="outline"
                    size="xs"
                    disabled={!canWrite()}
                    onPress={() => void cancelPairing()}
                  >
                    {props.ctx.copy().mobile.cancelPair}
                  </Button>
                ) : null
              }
            </View>
          }
          detail={
            transientInvite() ? (
              <View
                testID="settings.mobile.pair.invite" selectable
                style={{
                  paddingTop: tokens.spacing.xs,
                  gap: tokens.spacing.xs,
                }}
              >
                <PairingQR payload={transientInvite()!} />
                <Badge testID="settings.mobile.pair.countdown" variant="info">
                  {props.ctx.copy().mobile.expiresIn(remainingSeconds())}
                </Badge>
                <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                  {transientInvite()}
                </Text>
              </View>
            ) : undefined
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().mobile.devicesGroup}>
        {() => {
          const pending = (gateway().pending ?? []).map(req => ({ ...req, id: req.id || req.requestId }));
          const project = props.activeProject();
          const projectId = project?.projectId;
          const paired = [
            ...(gateway().deviceGrants ?? []).filter(d => d.devicePeerId && d.status !== "revoked").map((d) => ({
              id: d.devicePeerId,
              label: d.displayName || d.devicePeerId,
              sub: [d.status, d.online ? "online" : "offline"].join(", "),
              viaWeb: false,
            })),
            ...webDevices().map((d) => ({
              id: d.deviceId,
              label: d.deviceId,
              sub: (d.scopes ?? []).join(", "),
              viaWeb: true,
            })),
          ];
          if (pending.length === 0 && paired.length === 0) {
            return <SettingsRow title={tr("No devices or pending approvals.")} />;
          }
          return (
            <View>
              {pending.map((req, idx) => (
                <SettingsRow
                  testID={`settings.mobile.pending.${req.id || idx}`}
                  divider={idx > 0}
                  title={req.name || tr("Pending device")}
                  description={projectId ? tr("Observer access to {0}", project?.name || projectId) : tr("Select a project to approve pairing.")}
                  control={
                    <Button
                      testID={`settings.mobile.approve.${req.id || idx}`}
                      variant="default"
                      size="xs"
                      disabled={!canWrite() || !req.id || !projectId}
                      onPress={() => {
                        const id = req.id;
                        if (!id || !projectId || projectId !== props.activeProject()?.projectId) return;
                        void runAction(() => controller().control({
                          operation: "approve", id, projects: [projectId], preset: "Observer",
                        }));
                      }}
                    >
                      {props.ctx.copy().mobile.approve}
                    </Button>
                  }
                />
              ))}
              {paired.map((dev, idx) => (
                <SettingsRow
                  testID={`settings.mobile.device.${dev.id}`}
                  divider={pending.length > 0 || idx > 0}
                  title={statusText(dev.label)}
                  description={dev.sub.split(", ").map(statusText).join(", ")}
                  control={
                    <Button
                      testID={`settings.mobile.revoke.${dev.id}`}
                      variant="destructive"
                      size="xs"
                      disabled={!canWrite() || (dev.viaWeb && !localAvailable())}
                      onPress={() =>
                        void runAction(() =>
                          dev.viaWeb
                            ? controller().revoke(dev.id)
                            : controller().control({ operation: "revoke", id: dev.id }),
                        )
                      }
                    >
                      {props.ctx.copy().mobile.revoke}
                    </Button>
                  }
                />
              ))}
            </View>
          );
        }}
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().mobile.localGatewayGroup}>
        {() =>
          !localAvailable() ? (
            <SettingsRow
              testID="settings.mobile.localUnavailable"
              title={props.ctx.copy().localBridgeUnavailable}
              control={<Badge variant="outline">{props.ctx.copy().unavailable}</Badge>}
            />
          ) : (
            <View>
              <SettingsRow
                testID="settings.mobile.endpoint"
                title={endpointObj()?.origin || tr("Local endpoint")}
                description={endpointObj()?.websocketUrl || undefined}
                control={
                  <Button
                    testID="settings.mobile.acquireLease"
                    variant="outline"
                    size="xs"
                    disabled={!canWrite()}
                    onPress={() => void acquireLease()}
                  >
                    {props.ctx.copy().mobile.acquireLease}
                  </Button>
                }
                detail={
                  transientLease() ? (
                    <SettingsNotice
                      testID="settings.mobile.leaseNotice"
                      tone="info"
                      message={`${props.ctx.copy().mobile.leaseTransientNote} (${transientLease()})`}
                      compact
                    />
                  ) : undefined
                }
              />
            </View>
          )
        }
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().mobile.botsGroup}>
        <SettingsRow
          testID="settings.mobile.botsStatus"
          title={tr("Connection status")}
          description={statusText(botsObj().streamState?.phase || botsObj().gatewayUrlSource || "")}
          control={
            <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
              <Badge variant={botsObj().signedIn ? "success" : "secondary"}>
                {botsObj().signedIn ? props.ctx.copy().enabled : props.ctx.copy().disabled}
              </Badge>
              <Button
                testID="settings.mobile.bots.reconnect"
                variant="outline"
                size="xs"
                disabled={!canWrite()}
                onPress={() =>
                  void runAction(() => controller().botCommand({ operation: "reconnectStream" }))
                }
              >
                {props.ctx.copy().mobile.botsReconnect}
              </Button>
              {botsObj().signedIn ? (
                <Button
                  testID="settings.mobile.bots.logout"
                  variant="ghost"
                  size="xs"
                  disabled={!canWrite()}
                  onPress={() =>
                    void runAction(() => controller().botCommand({ operation: "logout" }))
                  }
                >
                  {props.ctx.copy().mobile.botsLogout}
                </Button>
              ) : null}
            </View>
          }
        />
        <SettingsRow
          testID="settings.mobile.botsGateway"
          divider
          title={props.ctx.copy().mobile.botsGatewayUrl}
          control={
            <Button
              testID="settings.mobile.botsGateway.save"
              variant="outline"
              size="xs"
              disabled={
                !canWrite() || !(botGatewayDraft() ?? botsObj().gatewayUrl ?? "").trim()
              }
              onPress={() =>
                void runAction(() =>
                  controller().botCommand({
                    operation: "configureGateway",
                    gatewayUrl: (botGatewayDraft() ?? botsObj().gatewayUrl ?? "").trim(),
                  }),
                )
              }
            >
              {props.ctx.copy().save}
            </Button>
          }
          detail={
            <Input
              testID="settings.mobile.botsGateway.input"
              size="sm"
              value={botGatewayDraft() ?? botsObj().gatewayUrl ?? ""}
              placeholder="https://bots.example"
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().mobile.botsGatewayUrl}
              onChange={(e) => botGatewayDraft.set(e.value)}
            />
          }
        />
      </SettingsGroup>
    </View>
  );
}

export function LabsPage(props: { ctx: SharedSettingsPageContext }) {
  const { controller, snapshot } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: ctx => createLabsController(ctx, false),
    onStart: async (ctrl) => {
      await ctrl.restore();
    },
  });

  const botsEnabled = () =>
    Boolean((snapshot().values.preferences as { bots?: boolean } | undefined)?.bots);

  return (
    <View testID="settings.page.labs" style={{ gap: tokens.spacing.lg }}>
      <SettingsGroup
        title={props.ctx.copy().labs.featuresGroup}
        action={
          <Button
            testID="settings.labs.reset"
            variant="ghost"
            size="xs"
            onPress={() => controller().reset()}
          >
            {props.ctx.copy().labs.resetDefaults}
          </Button>
        }
      >
        <SettingsRow
          testID="settings.labs.bots"
          title={props.ctx.copy().labs.botsTitle}
          description={props.ctx.copy().labs.botsDesc}
          control={
            <SettingsSwitch
              testID="settings.labs.bots.switch"
              size="sm"
              checked={botsEnabled()}
              accessibilityLabel={props.ctx.copy().labs.botsTitle}
              onChange={(e) => controller().update({ bots: e.checked })}
            />
          }
        />
      </SettingsGroup>
    </View>
  );
}
