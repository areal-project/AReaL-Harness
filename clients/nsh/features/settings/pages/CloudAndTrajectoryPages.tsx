import { statusText, tr } from "../../../shared/i18n";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Badge, Button, Input } from "nsh-longbridge";
import { SettingsGroup, SettingsNotice, SettingsRow, SettingsSwitch } from "../../../components/settings-kit";
import { surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import { createCloudController, createTrajectoryController } from "../controls";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";
import {
  ControllerOperationBar,
  buildSettingsContext,
  formatBytes,
  useScopedController,
} from "./slice5aSupport";

export function CloudPage(props: { ctx: SharedSettingsPageContext }) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createCloudController,
    onStart: async (ctrl, canRemote) => {
      if (canRemote) {
        await ctrl.refresh();
      }
    },
  });

  const urlDraft = signal<string | null>(null);
  const tokenDraft = signal("");
  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const savedBaseUrl = () => String(snapshot().values.baseURL ?? "");
  const effectiveUrl = () => (urlDraft() !== null ? urlDraft()! : savedBaseUrl());
  const tokenConfigured = () => snapshot().values.tokenConfigured === true;
  const tokenPlaceholder = () => String(snapshot().values.tokenPlaceholder ?? "");
  const urlChanged = () => effectiveUrl().trim() !== savedBaseUrl();
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = () => transportAvailable() && !props.ctx.caps().readOnly && !opLocked();

  const handleSave = async () => {
    if (!canWrite()) return;
    errorText.set("");
    noticeText.set("");
    try {
      const ok = await controller().save(
        effectiveUrl().trim(),
        tokenDraft().trim() || undefined,
      );
      if (!disposed && ok) {
        urlDraft.set(null);
        tokenDraft.set("");
        noticeText.set(props.ctx.copy().saved);
      }
    } catch (err) {
      if (!disposed) errorText.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="settings.page.cloud" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.cloud.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
        canCheckReceipt={false}
      />

      <SettingsGroup
        title={props.ctx.copy().cloud.connectionGroup}
        action={
          <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
            <Button
              testID="settings.cloud.refresh"
              variant="outline"
              size="xs"
              disabled={!transportAvailable() || opLocked()}
              onPress={() => {
                urlDraft.set(null);
                void controller().refresh();
              }}
            >
              {props.ctx.copy().refresh}
            </Button>
            <Button
              testID="settings.cloud.save"
              variant="default"
              size="xs"
              disabled={!canWrite() || !effectiveUrl().trim()}
              onPress={() => void handleSave()}
            >
              {props.ctx.copy().save}
            </Button>
          </View>
        }
      >
        <SettingsRow
          testID="settings.cloud.baseUrl"
          title={props.ctx.copy().cloud.baseUrlTitle}
          description={props.ctx.copy().cloud.baseUrlDesc}
          detail={
            <Input
              testID="settings.cloud.baseUrl.input"
              size="sm"
              value={effectiveUrl()}
              placeholder="https://cloud.example/openapi/v1"
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().cloud.baseUrlTitle}
              onChange={(e) => {
                errorText.set("");
                urlDraft.set(e.value);
              }}
            />
          }
        />
        <SettingsRow
          testID="settings.cloud.token"
          divider
          title={props.ctx.copy().cloud.tokenTitle}
          description={props.ctx.copy().cloud.tokenDesc}
          control={
            <Badge
              testID="settings.cloud.token.badge"
              variant={tokenConfigured() ? "success" : "outline"}
            >
              {tokenConfigured()
                ? props.ctx.copy().cloud.tokenConfigured
                : props.ctx.copy().cloud.tokenNotConfigured}
            </Badge>
          }
          detail={
            <View style={{ gap: tokens.spacing.xs }}>
              <Input
                testID="settings.cloud.token.input"
                size="sm"
                masked
                value={tokenDraft()}
                placeholder={
                  tokenConfigured()
                    ? tokenPlaceholder()
                    : props.ctx.copy().cloud.tokenNotConfigured
                }
                disabled={!canWrite()}
                accessibilityLabel={props.ctx.copy().cloud.tokenTitle}
                onChange={(e) => {
                  errorText.set("");
                  tokenDraft.set(e.value);
                }}
              />
              {() =>
                urlChanged() ? (
                  <SettingsNotice
                    testID="settings.cloud.urlChangedHint"
                    tone="warning"
                    message={props.ctx.copy().cloud.urlChangedHint}
                    compact
                  />
                ) : null
              }
            </View>
          }
        />
      </SettingsGroup>
    </View>
  );
}

type TrajectoryRecord = {
  id: string;
  status: string;
  attempts?: number;
  bytes?: number;
  error?: string | null;
};

type TrajectoryStatusObj = {
  enabled?: boolean;
  state?: string;
  endpoint?: string;
  worker_running?: boolean;
  queue?: {
    pending?: number;
    uploading?: number;
    failed?: number;
    uploaded?: number;
    bytes?: number;
  };
  records?: TrajectoryRecord[];
};

export function TrajectoryPage(props: { ctx: SharedSettingsPageContext }) {
  const { controller, snapshot, transportAvailable } = useScopedController({
    resolve: () => buildSettingsContext(props.ctx),
    create: createTrajectoryController,
    onStart: async (ctrl, canRemote) => {
      if (!canRemote) return;
      void ctrl.feedback();
      return ctrl.watch();
    },
  });

  const errorText = signal("");
  const noticeText = signal("");

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const statusObj = () =>
    (snapshot().values.status as TrajectoryStatusObj | undefined) ?? {};
  const feedbackObj = () =>
    (snapshot().values.feedback as { opted_in?: boolean } | undefined) ?? {};
  const rows = () => ((snapshot().values.rows as TrajectoryRecord[] | undefined) ?? []);
  const page = () => Number(snapshot().values.page ?? 1);
  const pages = () => Number(snapshot().values.pages ?? 1);
  const totalRecords = () => (statusObj().records?.length ?? rows().length);
  const opLocked = () => {
    const st = snapshot().operation?.state;
    return st === "pending" || st === "unknown";
  };
  const canWrite = (method = "trajectory.command") => transportAvailable() && !opLocked() &&
    !props.ctx.caps().readOnly && !props.ctx.caps().missingMethod(method);

  const zh = () => props.ctx.locale() === "zh-CN";
  const stateLabel = (st?: string) => {
    const map: Record<string, [string, string]> = {
      disabled: ["Disabled", "已停用"],
      ready: ["Ready", "就绪"],
      degraded: ["Degraded", "降级"],
      invalid: ["Invalid config", "配置无效"],
      uploaded: ["Uploaded", "已上传"],
      pending: ["Pending", "等待上传"],
      uploading: ["Uploading", "上传中"],
      failed: ["Failed", "失败"],
      evicted: ["Evicted", "已淘汰"],
    };
    const hit = st ? map[st] : undefined;
    return hit ? (zh() ? hit[1] : hit[0]) : st || props.ctx.copy().unavailable;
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

  const palette = () => surfacePalette(colorScheme());

  return (
    <View testID="settings.page.trajectory" style={{ gap: tokens.spacing.lg }}>
      <ControllerOperationBar
        olderHost={props.ctx.caps().olderHost}
        testIDPrefix="settings.trajectory.ctrl"
        controller={controller}
        snapshot={snapshot}
        copy={props.ctx.copy}
        locale={props.ctx.locale}
        localError={errorText}
        localNotice={noticeText}
      />

      <SettingsGroup title={props.ctx.copy().trajectory.feedbackGroup}>
        <SettingsRow
          testID="settings.trajectory.feedback"
          title={props.ctx.copy().trajectory.feedbackTitle}
          description={props.ctx.copy().trajectory.feedbackDesc}
          disabled={!canWrite("feedback.command")}
          control={
            <SettingsSwitch
              testID="settings.trajectory.feedback.switch"
              size="sm"
              checked={feedbackObj().opted_in === true}
              disabled={!canWrite("feedback.command")}
              accessibilityLabel={props.ctx.copy().trajectory.feedbackTitle}
              onChange={(e) => void runAction(() => controller().setFeedback(e.checked))}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={props.ctx.copy().trajectory.flywheelGroup}>
        <SettingsRow
          testID="settings.trajectory.enabled"
          title={props.ctx.copy().trajectory.flywheelTitle}
          description={props.ctx.copy().trajectory.flywheelDesc}
          disabled={!canWrite()}
          control={
            <SettingsSwitch
              testID="settings.trajectory.enabled.switch"
              size="sm"
              checked={statusObj().enabled === true}
              disabled={!canWrite()}
              accessibilityLabel={props.ctx.copy().trajectory.flywheelTitle}
              onChange={(e) => void runAction(() => controller().setEnabled(e.checked))}
            />
          }
        />
        <SettingsRow
          testID="settings.trajectory.state"
          divider
          title={props.ctx.copy().trajectory.statusTitle}
          description={statusObj().endpoint || undefined}
          control={
            <Badge
              variant={
                statusObj().state === "ready"
                  ? "success"
                  : statusObj().state === "degraded"
                    ? "warning"
                    : "secondary"
              }
            >
              {stateLabel(statusObj().state)}
            </Badge>
          }
        />
        <SettingsRow
          testID="settings.trajectory.queue"
          divider
          title={props.ctx.copy().trajectory.queueTitle}
          description={tr("uploaded {0} · pending {1} · failed {2}", statusObj().queue?.uploaded ?? 0, statusObj().queue?.pending ?? 0, statusObj().queue?.failed ?? 0)}
          control={
            <Badge variant="outline">{formatBytes(statusObj().queue?.bytes ?? 0)}</Badge>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={props.ctx.copy().trajectory.recordsGroup}
        subtitle={props.ctx.copy().trajectory.pageInfo(page(), pages(), totalRecords())}
        action={
          <Button
            testID="settings.trajectory.retryAll"
            variant="outline"
            size="xs"
            disabled={!canWrite() || (statusObj().queue?.pending ?? 0) + (statusObj().queue?.failed ?? 0) === 0}
            onPress={() => void runAction(() => controller().retry())}
          >
            {props.ctx.copy().trajectory.retryUpload}
          </Button>
        }
      >
        {() =>
          rows().length === 0 ? (
            <SettingsRow title={tr("No trajectory uploads yet.")} />
          ) : (
            <View>
              {rows().map((row, idx) => (
                <SettingsRow
                  testID={`settings.trajectory.row.${row.id}`}
                  divider={idx > 0}
                  title={/^[a-f0-9-]{9,}$/i.test(row.id) ? row.id.slice(0, 8) : row.id}
                  description={tr("{0} · attempts {1}{2}", formatBytes(row.bytes ?? 0), row.attempts ?? 0, row.error ? ` · ${statusText(row.error)}` : "")}
                  control={
                    <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                      <Badge
                        variant={
                          row.status === "uploaded"
                            ? "success"
                            : row.status === "failed"
                              ? "destructive"
                              : "secondary"
                        }
                      >
                        {stateLabel(row.status)}
                      </Badge>
                      <Button
                        testID={`settings.trajectory.retry.${row.id}`}
                        variant="ghost"
                        size="xs"
                        disabled={!canWrite()}
                        onPress={() => void runAction(() => controller().retry())}
                      >
                        {props.ctx.copy().trajectory.retryRow}
                      </Button>
                    </View>
                  }
                />
              ))}
              <View
                testID="settings.trajectory.pagination"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingTop: tokens.spacing.md,
                  paddingBottom: tokens.spacing.md,
                }}
              >
                <Button
                  testID="settings.trajectory.prevPage"
                  variant="outline"
                  size="xs"
                  disabled={page() <= 1}
                  onPress={() => controller().selectPage(page() - 1)}
                >
                  {props.ctx.copy().trajectory.prevPage}
                </Button>
                <Text
                  testID="settings.trajectory.pageLabel"
                  style={{ fontSize: tokens.typography.meta, color: palette().muted }}
                >
                  {props.ctx.copy().trajectory.pageInfo(page(), pages(), totalRecords())}
                </Text>
                <Button
                  testID="settings.trajectory.nextPage"
                  variant="outline"
                  size="xs"
                  disabled={page() >= pages()}
                  onPress={() => controller().selectPage(page() + 1)}
                >
                  {props.ctx.copy().trajectory.nextPage}
                </Button>
              </View>
            </View>
          )
        }
      </SettingsGroup>
    </View>
  );
}
