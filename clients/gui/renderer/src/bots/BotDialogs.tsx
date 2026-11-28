import React, { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Callout } from "@areal/ui";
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
import { BotMascot } from "./BotMascot.js";
import {
  AVATAR_COLORS,
  AVATAR_SHAPES,
  QUICK_BOT_TEMPLATES,
  type AvatarShape,
  type BotProbeResult,
  type OAuthCLIConnectorState,
  type PlatformConnectorProvider,
  type QuickBotTemplate,
  type UserDevice,
} from "./botTypes.js";
import type { ConfigureGatewayParams, CreateBotParams } from "../host-bots.js";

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
  onCancel,
  onCreate,
}: {
  initialCount: number;
  resetKey?: number;
  connectors?: Record<PlatformConnectorProvider, OAuthCLIConnectorState>;
  userDevices?: UserDevice[];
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
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    setName("");
    setTagline("");
    setShape(AVATAR_SHAPES[initialCount % AVATAR_SHAPES.length] ?? "cloud");
    setColor(AVATAR_COLORS[initialCount % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!);
    setSelectedDeviceIds([]);
  }, [initialCount, resetKey]);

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
    setCreating(true);
    try {
      const created = await onCreate(
        {
          name: name.trim() || undefined,
          avatarShape: shape,
          avatarColor: color,
          tagline: tagline.trim() || undefined,
          autoGreet: true,
        },
        selectedDeviceIds,
      );
      if (created && onCancel) onCancel();
    } finally {
      setCreating(false);
    }
  };

  return (
    <form className="bot-form-stack" onSubmit={(e) => void handleSubmit(e)}>
      <div className="bot-create-preview">
        <BotMascot shape={shape} color={color} size={60} interactive />
      </div>

      <div className="bot-ceremony-pickers">
        <div className="bot-shape-grid" role="group" aria-label={t("bots.create.shapeLabel")}>
          {AVATAR_SHAPES.map((sh) => (
            <Button
              key={sh}
              type="button"
              variant={shape === sh ? "outline" : "ghost"}
              size="icon"
              aria-label={sh}
              aria-pressed={shape === sh}
              onClick={() => setShape(sh)}
            >
              <BotMascot shape={sh} color={color} size={26} />
            </Button>
          ))}
        </div>

        <div className="bot-color-grid" role="group" aria-label={t("bots.create.colorLabel")}>
          {AVATAR_COLORS.map((col) => (
            <Button
              key={col}
              type="button"
              variant={color === col ? "outline" : "ghost"}
              size="icon"
              aria-label={col}
              aria-pressed={color === col}
              onClick={() => setColor(col)}
            >
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <circle cx="9" cy="9" r="7" fill={col} />
              </svg>
              {color === col && <Check size={11} />}
            </Button>
          ))}
        </div>
      </div>

      <label className="bot-field">
        <span className="bot-field-label">{t("bots.create.nameLabel")}</span>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("bots.create.namePlaceholder")}
          autoFocus
          data-testid="create-bot-name-input"
        />
      </label>

      <div className="bot-ceremony-tpl-row">
        {QUICK_BOT_TEMPLATES.map((tpl) => (
          <Button
            key={tpl.key}
            type="button"
            variant={name === tpl.title ? "secondary" : "ghost-subtle"}
            size="chip"
            shape="pill"
            disabled={creating}
            data-testid={`create-bot-template-${tpl.key}`}
            onClick={() => applyTemplate(tpl)}
          >
            {tpl.title}
          </Button>
        ))}
      </div>

      {(connectedPlatforms.length > 0 || userDevices.length > 0) && (
        <div className="bot-field">
          <span className="bot-field-label">{t("bots.create.grantsLabel")}</span>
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
        </div>
      )}

      <DialogFooter>
        {onCancel && (
          <Button type="button" variant="ghost" shape="pill" disabled={creating} onClick={onCancel}>
            暂不创建
          </Button>
        )}
        <Button type="submit" shape="pill" disabled={creating} data-testid="create-bot-submit">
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
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  initialCount: number;
  connectors?: Record<PlatformConnectorProvider, OAuthCLIConnectorState>;
  userDevices?: UserDevice[];
  onOpenChange: (open: boolean) => void;
  onCreate: (params: CreateBotParams, grantDeviceIds?: string[]) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [openSeq, setOpenSeq] = useState(0);

  useEffect(() => {
    if (open) setOpenSeq((seq) => seq + 1);
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="create-bot-dialog">
        <DialogHeader>
          <DialogTitle>{t("bots.create.title")}</DialogTitle>
          <DialogDescription>{t("bots.create.subtitle")}</DialogDescription>
        </DialogHeader>
        <CreateBotCeremonyForm
          initialCount={initialCount}
          resetKey={openSeq}
          connectors={connectors}
          userDevices={userDevices}
          onCancel={() => onOpenChange(false)}
          onCreate={onCreate}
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
      <DialogContent data-testid="bot-gateway-dialog">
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
