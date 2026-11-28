import React, { useEffect, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import { Callout } from "@areal/ui";
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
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
  type QuickBotTemplate,
} from "./botTypes.js";
import type { ConfigureGatewayParams, CreateBotParams } from "../host-bots.js";

export function CreateBotDialog({
  open,
  initialCount,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  initialCount: number;
  onOpenChange: (open: boolean) => void;
  onCreate: (params: CreateBotParams) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"custom" | "templates">("custom");
  const [name, setName] = useState("");
  const [shape, setShape] = useState<AvatarShape>("cloud");
  const [color, setColor] = useState<string>(AVATAR_COLORS[0]!);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab("custom");
    setName("");
    setShape(AVATAR_SHAPES[initialCount % AVATAR_SHAPES.length] ?? "cloud");
    setColor(AVATAR_COLORS[initialCount % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!);
  }, [initialCount, open]);

  const handleSubmitCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const created = await onCreate({
        name: name.trim() || undefined,
        avatarShape: shape,
        avatarColor: color,
        autoGreet: true,
      });
      if (created) onOpenChange(false);
    } finally {
      setCreating(false);
    }
  };

  const handleSelectTemplate = async (tpl: QuickBotTemplate) => {
    if (creating) return;
    setCreating(true);
    try {
      const created = await onCreate({
        name: tpl.title,
        avatarShape: tpl.shape,
        avatarColor: tpl.color,
        tagline: tpl.subtitle,
        autoGreet: true,
      });
      if (created) onOpenChange(false);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="create-bot-dialog">
        <DialogHeader>
          <DialogTitle>{t("bots.create.title")}</DialogTitle>
          <DialogDescription>{t("bots.create.subtitle")}</DialogDescription>
        </DialogHeader>

        <SettingsSegmentedTabs
          value={tab}
          onValueChange={setTab}
          ariaLabel={t("bots.create.title")}
          items={[
            { value: "custom", label: t("bots.create.tabCustom") },
            { value: "templates", label: t("bots.create.tabTemplates") },
          ]}
        />

        {tab === "custom" ? (
          <form className="bot-form-stack" onSubmit={(e) => void handleSubmitCustom(e)}>
            <div className="bot-create-preview">
              <BotMascot shape={shape} color={color} size={56} interactive />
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

            <div className="bot-field">
              <span className="bot-field-label">{t("bots.create.shapeLabel")}</span>
              <div className="bot-shape-grid">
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
            </div>

            <div className="bot-field">
              <span className="bot-field-label">{t("bots.create.colorLabel")}</span>
              <div className="bot-color-grid">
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
                    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                      <circle cx="10" cy="10" r="8" fill={col} />
                    </svg>
                    {color === col && <Check size={12} />}
                  </Button>
                ))}
              </div>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={creating}
                onClick={() => onOpenChange(false)}
              >
                暂不创建
              </Button>
              <Button type="submit" disabled={creating} data-testid="create-bot-submit">
                {creating ? t("bots.create.creating") : t("bots.create.submit")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="bot-template-list">
            {QUICK_BOT_TEMPLATES.map((tpl) => (
              <Button
                key={tpl.key}
                type="button"
                variant="surface"
                size="auto"
                align="start"
                disabled={creating}
                className="w-full gap-3"
                data-testid={`create-bot-template-${tpl.key}`}
                onClick={() => void handleSelectTemplate(tpl)}
              >
                <BotMascot shape={tpl.shape} color={tpl.color} size={36} />
                <div className="bot-template-copy">
                  <strong>{tpl.title}</strong>
                  <span>{tpl.subtitle}</span>
                </div>
                <ChevronRight size={15} />
              </Button>
            ))}
          </div>
        )}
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
