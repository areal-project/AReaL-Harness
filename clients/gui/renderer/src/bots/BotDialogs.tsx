import React, { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Badge, Callout } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotColorSwatch, BotMascot } from "./BotMascot.js";
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  QUICK_BOT_TEMPLATES,
  type AvatarShape,
  type BotDeviceGrantView,
  type BotProbeResult,
  type OAuthCLIConnectorState,
  type PlatformConnectorProvider,
  type QuickBotTemplate,
  type UserDevice,
} from "./botTypes.js";
import type { ConfigureGatewayParams, CreateBotParams } from "../host-bots.js";

export type CreateBotDeviceGrantStatus = "pending" | "granted" | "failed" | "unknown";

export interface CreateBotDeviceGrantResult {
  deviceId: string;
  deviceName: string;
  status: CreateBotDeviceGrantStatus;
  error?: string;
}

export interface CreateBotGrantStepProps {
  bot: { id: string; name: string };
  results: CreateBotDeviceGrantResult[];
  busyDeviceId: string | null;
  verifying: boolean;
  onRetryDevice: (deviceId: string) => void;
  onVerifyAll: () => void;
  onEnterChat: () => void;
}

const PLATFORM_GRANT_KEYS: Array<{
  key: PlatformConnectorProvider;
  labelKey:
    | "bots.create.grantDingtalk"
    | "bots.create.grantJiuzhou"
    | "bots.create.grantAntcode"
    | "bots.create.grantArena";
}> = [
  { key: "dingtalk", labelKey: "bots.create.grantDingtalk" },
  { key: "jiuzhou", labelKey: "bots.create.grantJiuzhou" },
  { key: "antcode", labelKey: "bots.create.grantAntcode" },
  { key: "arena", labelKey: "bots.create.grantArena" },
];

export function CreateBotCeremonyForm({
  initialCount,
  resetKey = 0,
  connectors,
  userDevices = [],
  devicesLoadState = "ready",
  submitting = false,
  grantStep = null,
  onReloadDevices,
  onCancel,
  onCreate,
}: {
  initialCount: number;
  resetKey?: number;
  connectors?: Record<PlatformConnectorProvider, OAuthCLIConnectorState>;
  userDevices?: UserDevice[];
  devicesLoadState?: "idle" | "loading" | "ready" | "error";
  submitting?: boolean;
  grantStep?: CreateBotGrantStepProps | null;
  onReloadDevices?: () => void;
  onCancel?: () => void;
  onCreate: (params: CreateBotParams, grantDeviceIds?: string[]) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [tagline, setTagline] = useState("");
  const [shape, setShape] = useState<AvatarShape>(
    AVATAR_SHAPES[initialCount % AVATAR_SHAPES.length] ?? "cloud",
  );
  const [color, setColor] = useState<string>(
    AVATAR_COLORS[initialCount % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!,
  );
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([]);
  const [localCreating, setLocalCreating] = useState(false);

  useEffect(() => {
    setName("");
    setTagline("");
    setShape(AVATAR_SHAPES[initialCount % AVATAR_SHAPES.length] ?? "cloud");
    setColor(AVATAR_COLORS[initialCount % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!);
    setSelectedDeviceIds([]);
  }, [initialCount, resetKey]);

  const creating = Boolean(submitting || localCreating);
  const connectedPlatforms = PLATFORM_GRANT_KEYS.filter(
    (item) => connectors?.[item.key]?.status === "connected",
  );

  const toggleDevice = (deviceId: string) => {
    setSelectedDeviceIds((prev) =>
      prev.includes(deviceId) ? prev.filter((id) => id !== deviceId) : [...prev, deviceId],
    );
  };

  const applyTemplate = (tpl: QuickBotTemplate) => {
    setName(tpl.title);
    setTagline(tpl.subtitle);
    setShape(tpl.shape);
    setColor(tpl.color);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setLocalCreating(true);
    try {
      await onCreate(
        {
          name: name.trim() || undefined,
          avatarShape: shape,
          avatarColor: color,
          tagline: tagline.trim() || undefined,
          autoGreet: true,
        },
        selectedDeviceIds,
      );
    } finally {
      setLocalCreating(false);
    }
  };

  if (grantStep) {
    const hasUnknown = grantStep.results.some((r) => r.status === "unknown");
    const hasUnresolved = grantStep.results.some((r) => r.status !== "granted");
    return (
      <div className="bot-form-stack" data-testid="create-bot-grant-results">
        <Callout tone={hasUnresolved ? "warning" : "info"}>
          {t("bots.create.grantResultTitle", { name: grantStep.bot.name })}
        </Callout>
        <div className="bot-grant-result-list">
          {grantStep.results.map((item) => {
            const busyThis = grantStep.busyDeviceId === item.deviceId;
            return (
              <div
                key={item.deviceId}
                className="bot-grant-result-row"
                data-testid={`create-bot-grant-result-${item.deviceId}`}
              >
                <div className="bot-grant-result-copy">
                  <strong>{item.deviceName}</strong>
                  {item.error && <span className="bot-row-sub">{item.error}</span>}
                </div>
                <div className="bot-grant-result-actions">
                  <Badge
                    tone={
                      item.status === "granted"
                        ? "success"
                        : item.status === "failed"
                          ? "danger"
                          : "warning"
                    }
                  >
                    {item.status === "granted"
                      ? t("bots.create.grantStatusOk")
                      : item.status === "failed"
                        ? t("bots.create.grantStatusFailed")
                        : t("bots.create.grantStatusUnknown")}
                  </Badge>
                  {item.status === "failed" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyThis || grantStep.verifying}
                      onClick={() => grantStep.onRetryDevice(item.deviceId)}
                      data-testid={`create-bot-grant-retry-${item.deviceId}`}
                    >
                      {t("bots.create.grantRetry")}
                    </Button>
                  )}
                  {item.status === "unknown" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={grantStep.verifying}
                      onClick={grantStep.onVerifyAll}
                      data-testid={`create-bot-grant-verify-${item.deviceId}`}
                    >
                      <RefreshCw size={12} />
                      {t("bots.create.grantVerify")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <DialogFooter>
          {hasUnknown && (
            <Button
              type="button"
              variant="outline"
              disabled={grantStep.verifying}
              onClick={grantStep.onVerifyAll}
              data-testid="create-bot-grant-verify-all"
            >
              <RefreshCw size={13} />
              {t("bots.create.grantVerify")}
            </Button>
          )}
          <Button
            type="button"
            onClick={grantStep.onEnterChat}
            data-testid="create-bot-grant-enter-chat"
          >
            {t("bots.create.enterChat")}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  const showGrantsSection =
    connectedPlatforms.length > 0 ||
    userDevices.length > 0 ||
    devicesLoadState === "loading" ||
    devicesLoadState === "error";
  const previewName = name.trim();
  const previewTagline = tagline.trim();

  return (
    <form className="bot-form-stack" onSubmit={(e) => void handleSubmit(e)}>
      <section className="bot-ceremony-identity-card">
        <div className="bot-ceremony-hero">
          <div className="bot-ceremony-avatar-stage">
            <BotMascot shape={shape} color={color} size={46} interactive />
          </div>
          <div className="bot-ceremony-identity-copy">
            <strong
              className={
                previewName
                  ? "bot-ceremony-preview-name"
                  : "bot-ceremony-preview-name is-placeholder"
              }
            >
              {previewName || t("bots.create.previewFallbackName")}
            </strong>
            <span className="bot-ceremony-preview-tagline">
              {previewTagline || t("bots.create.previewFallbackTagline")}
            </span>
          </div>
        </div>

        <div className="bot-ceremony-pickers">
          <div className="bot-ceremony-picker-row">
            <span className="bot-ceremony-picker-label">{t("bots.create.shapeShort")}</span>
            <div
              className="bot-ceremony-picker-grid"
              role="group"
              aria-label={t("bots.create.shapeLabel")}
            >
              {AVATAR_SHAPES.map((sh) => (
                <Button
                  key={sh}
                  type="button"
                  variant="ghost"
                  size="icon"
                  active={shape === sh}
                  aria-label={sh}
                  aria-pressed={shape === sh}
                  disabled={creating}
                  onClick={() => setShape(sh)}
                >
                  <BotMascot shape={sh} color={color} size={22} />
                </Button>
              ))}
            </div>
          </div>

          <div className="bot-ceremony-picker-row">
            <span className="bot-ceremony-picker-label">{t("bots.create.colorShort")}</span>
            <div
              className="bot-ceremony-picker-grid"
              role="group"
              aria-label={t("bots.create.colorLabel")}
            >
              {AVATAR_COLORS.map((col) => (
                <Button
                  key={col}
                  type="button"
                  variant="ghost"
                  size="icon"
                  active={color === col}
                  aria-label={col}
                  aria-pressed={color === col}
                  disabled={creating}
                  onClick={() => setColor(col)}
                >
                  <BotColorSwatch color={col} selected={color === col} size={18} />
                </Button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <label className="bot-field">
        <span className="bot-field-label">{t("bots.create.nameLabel")}</span>
        <Input
          value={name}
          disabled={creating}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("bots.create.namePlaceholder")}
          autoFocus
          data-testid="create-bot-name-input"
        />
      </label>

      <div className="bot-field">
        <span className="bot-field-label">{t("bots.create.presetsLabel")}</span>
        <div className="bot-ceremony-tpl-grid">
          {QUICK_BOT_TEMPLATES.map((tpl) => {
            const selected = name === tpl.title;
            return (
              <Button
                key={tpl.key}
                type="button"
                variant={selected ? "secondary" : "outline"}
                size="auto"
                align="start"
                className="w-full"
                aria-pressed={selected}
                disabled={creating}
                data-testid={`create-bot-template-${tpl.key}`}
                onClick={() => applyTemplate(tpl)}
              >
                <span className="bot-ceremony-tpl-card">
                  <span className="bot-ceremony-tpl-head">
                    <BotMascot shape={tpl.shape} color={tpl.color} size={18} />
                    <span className="bot-ceremony-tpl-title">{tpl.title}</span>
                  </span>
                  <span className="bot-ceremony-tpl-sub">{tpl.subtitle}</span>
                </span>
              </Button>
            );
          })}
        </div>
      </div>

      {showGrantsSection && (
        <div className="bot-field">
          <span className="bot-field-label">{t("bots.create.grantsLabel")}</span>
          {(connectedPlatforms.length > 0 || userDevices.length > 0) && (
            <div className="bot-ceremony-grants">
              {connectedPlatforms.map((item) => (
                <span key={item.key} className="bot-ceremony-grant-badge">
                  <span className="bot-cap-dot is-ok" aria-hidden="true" />
                  <span>{t(item.labelKey)}</span>
                </span>
              ))}
              {userDevices.map((dev) => {
                const granted = selectedDeviceIds.includes(dev.id);
                return (
                  <Button
                    key={dev.id}
                    type="button"
                    size="chip"
                    shape="pill"
                    variant={granted ? "secondary" : "outline"}
                    aria-pressed={granted}
                    disabled={creating}
                    data-testid={`create-bot-device-grant-${dev.id}`}
                    onClick={() => toggleDevice(dev.id)}
                  >
                    <span
                      className={granted ? "bot-cap-dot is-ok" : "bot-cap-dot"}
                      aria-hidden="true"
                    />
                    <span>{dev.name}</span>
                  </Button>
                );
              })}
            </div>
          )}
          {devicesLoadState === "loading" && userDevices.length === 0 && (
            <div
              className="bot-ceremony-devices-status"
              role="status"
              data-testid="create-bot-devices-loading"
            >
              <span>{t("bots.create.loadingDevices")}</span>
            </div>
          )}
          {devicesLoadState === "error" && (
            <div
              className="bot-ceremony-devices-status is-error"
              role="alert"
              data-testid="create-bot-devices-error"
            >
              <span>{t("bots.create.devicesLoadFailed")}</span>
              {onReloadDevices && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={creating}
                  onClick={onReloadDevices}
                  data-testid="create-bot-devices-retry"
                >
                  {t("bots.create.retryLoadDevices")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      <DialogFooter className="mt-1">
        {onCancel && (
          <Button type="button" variant="ghost" disabled={creating} onClick={onCancel}>
            {t("bots.create.cancel")}
          </Button>
        )}
        <Button type="submit" disabled={creating} data-testid="create-bot-submit">
          {creating ? t("bots.create.creating") : t("bots.create.startWorking")}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function CreateBotDialog({
  open,
  initialCount,
  connectors,
  userDevices = [],
  devicesLoadState = "ready",
  onReloadDevices,
  onOpenChange,
  onCreate,
  onGrantDevice,
  onVerifyDeviceGrants,
  onEnterCreatedBot,
}: {
  open: boolean;
  initialCount: number;
  connectors?: Record<PlatformConnectorProvider, OAuthCLIConnectorState>;
  userDevices?: UserDevice[];
  devicesLoadState?: "idle" | "loading" | "ready" | "error";
  onReloadDevices?: () => void;
  onOpenChange: (open: boolean) => void;
  onCreate: (
    params: CreateBotParams,
    grantDeviceIds?: string[],
  ) => Promise<{ id: string; name: string } | null | unknown>;
  onGrantDevice?: (
    botId: string,
    deviceId: string,
  ) => Promise<{ ok: boolean; unknown?: boolean; error?: string }>;
  onVerifyDeviceGrants?: (botId: string) => Promise<BotDeviceGrantView[] | null>;
  onEnterCreatedBot?: (botId: string) => void;
}) {
  const { t } = useI18n();
  // 提交锁与弹窗代际放在 DialogContent 之外：即便弹窗关闭后重开，在途创建也不会被重复提交或误关新弹窗。
  const submittingRef = useRef(false);
  const dialogSessionRef = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const [grantStep, setGrantStep] = useState<{
    bot: { id: string; name: string };
    results: CreateBotDeviceGrantResult[];
  } | null>(null);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [verifyingGrants, setVerifyingGrants] = useState(false);

  useEffect(() => {
    dialogSessionRef.current += 1;
    if (open && !submittingRef.current && !grantStep) {
      setOpenSeq((seq) => seq + 1);
    }
  }, [grantStep, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      dialogSessionRef.current += 1;
      if (!submittingRef.current && grantStep) {
        setGrantStep(null);
      }
    }
    onOpenChange(nextOpen);
  };

  const handleCreate = async (params: CreateBotParams, grantDeviceIds?: string[]) => {
    if (submittingRef.current) return null;
    const capturedSession = dialogSessionRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const createdRaw = await onCreate(params, onGrantDevice ? undefined : grantDeviceIds);
      const createdRecord =
        createdRaw && typeof createdRaw === "object"
          ? (createdRaw as Record<string, unknown>)
          : null;
      const created =
        createdRecord && typeof createdRecord.id === "string"
          ? {
              id: createdRecord.id,
              name:
                typeof createdRecord.name === "string" ? createdRecord.name : params.name || "Bot",
            }
          : null;
      if (!createdRaw) return null;

      if (created && onGrantDevice && grantDeviceIds && grantDeviceIds.length > 0) {
        const deviceNameById = new Map(userDevices.map((d) => [d.id, d.name]));
        const results: CreateBotDeviceGrantResult[] = await Promise.all(
          grantDeviceIds.map(async (deviceId) => {
            const res = await onGrantDevice(created.id, deviceId);
            return {
              deviceId,
              deviceName: deviceNameById.get(deviceId) ?? deviceId,
              status: res.ok ? "granted" : res.unknown ? "unknown" : "failed",
              error: res.error,
            };
          }),
        );
        const hasIssues = results.some((r) => r.status !== "granted");
        if (hasIssues) {
          setGrantStep({ bot: created, results });
          return createdRaw;
        }
      }

      if (dialogSessionRef.current === capturedSession) {
        onOpenChange(false);
      }
      return createdRaw;
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleRetryDevice = async (deviceId: string) => {
    if (!grantStep || !onGrantDevice || busyDeviceId || verifyingGrants) return;
    setBusyDeviceId(deviceId);
    try {
      const res = await onGrantDevice(grantStep.bot.id, deviceId);
      setGrantStep((prev) => {
        if (!prev || prev.bot.id !== grantStep.bot.id) return prev;
        return {
          ...prev,
          results: prev.results.map((item) =>
            item.deviceId === deviceId
              ? {
                  ...item,
                  status: res.ok ? "granted" : res.unknown ? "unknown" : "failed",
                  error: res.error,
                }
              : item,
          ),
        };
      });
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleVerifyAll = async () => {
    if (!grantStep || !onVerifyDeviceGrants || verifyingGrants) return;
    setVerifyingGrants(true);
    try {
      const authoritative = await onVerifyDeviceGrants(grantStep.bot.id);
      if (!authoritative) return;
      const grantedSet = new Set(authoritative.filter((g) => g.granted).map((g) => g.device.id));
      setGrantStep((prev) => {
        if (!prev || prev.bot.id !== grantStep.bot.id) return prev;
        return {
          ...prev,
          results: prev.results.map((item) =>
            grantedSet.has(item.deviceId)
              ? { ...item, status: "granted", error: undefined }
              : item.status === "unknown"
                ? { ...item, status: "failed", error: undefined }
                : item,
          ),
        };
      });
    } finally {
      setVerifyingGrants(false);
    }
  };

  const handleEnterChat = () => {
    const botId = grantStep?.bot.id;
    setGrantStep(null);
    onOpenChange(false);
    if (botId && onEnterCreatedBot) onEnterCreatedBot(botId);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="sm"
        className="w-[min(28rem,calc(100%-var(--spacing-field)*2))] max-h-[calc(100dvh-var(--spacing-8))] overflow-y-auto"
        data-testid="create-bot-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("bots.create.title")}</DialogTitle>
          <DialogDescription>{t("bots.create.subtitle")}</DialogDescription>
        </DialogHeader>
        <CreateBotCeremonyForm
          initialCount={initialCount}
          resetKey={openSeq}
          connectors={connectors}
          userDevices={userDevices}
          devicesLoadState={devicesLoadState}
          submitting={submitting}
          grantStep={
            grantStep
              ? {
                  bot: grantStep.bot,
                  results: grantStep.results,
                  busyDeviceId,
                  verifying: verifyingGrants,
                  onRetryDevice: (id) => void handleRetryDevice(id),
                  onVerifyAll: () => void handleVerifyAll(),
                  onEnterChat: handleEnterChat,
                }
              : null
          }
          onReloadDevices={onReloadDevices}
          onCancel={() => handleOpenChange(false)}
          onCreate={handleCreate}
        />
      </DialogContent>
    </Dialog>
  );
}

export function GatewayConfigDialog({
  open,
  initialUrl,
  hasApiToken,
  onOpenChange,
  onSave,
  onProbe,
}: {
  open: boolean;
  initialUrl: string;
  hasApiToken: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (params: ConfigureGatewayParams) => Promise<boolean>;
  onProbe: (params: { gatewayUrl?: string; apiToken?: string }) => Promise<BotProbeResult | null>;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState(initialUrl);
  const [apiToken, setApiToken] = useState("");
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState<BotProbeResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrl(initialUrl);
    setApiToken("");
    setProbeResult(null);
  }, [initialUrl, open]);

  const handleProbe = async () => {
    if (probing || !url.trim()) return;
    setProbing(true);
    const res = await onProbe({
      gatewayUrl: url.trim(),
      apiToken: apiToken.trim() || undefined,
    });
    setProbeResult(res);
    setProbing(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    const ok = await onSave({
      gatewayUrl: url.trim() || null,
      ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
    });
    setSaving(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="sm"
        className="w-[min(28rem,calc(100%-var(--spacing-field)*2))]"
        data-testid="bot-gateway-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("bots.gateway.title")}</DialogTitle>
          <DialogDescription>{t("bots.gateway.desc")}</DialogDescription>
        </DialogHeader>

        <form className="bot-form-stack" onSubmit={(e) => void handleSubmit(e)}>
          <label className="bot-field">
            <span className="bot-field-label">{t("bots.gateway.urlLabel")}</span>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t("bots.gateway.urlPlaceholder")}
              autoFocus
              data-testid="bot-gateway-dialog-url"
            />
          </label>

          <label className="bot-field">
            <span className="bot-field-label">{t("bots.gateway.tokenLabel")}</span>
            <Input
              type="password"
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              placeholder={
                hasApiToken ? t("bots.gateway.tokenConfigured") : t("bots.gateway.tokenPlaceholder")
              }
              data-testid="bot-gateway-dialog-token"
            />
          </label>

          {probeResult && (
            <Callout tone={probeResult.ok ? "info" : "danger"}>{probeResult.message}</Callout>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={probing || !url.trim()}
              onClick={() => void handleProbe()}
              data-testid="bot-gateway-dialog-probe"
            >
              {probing ? t("bots.gateway.probing") : t("bots.gateway.probe")}
            </Button>
            <Button type="submit" disabled={saving} data-testid="bot-gateway-dialog-save">
              {t("bots.gateway.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
