import React, { useEffect, useState } from "react";
import { CheckCircle2, ChevronLeft, LogOut, RefreshCw, Server, User } from "lucide-react";
import { Badge, Callout, ConfirmDialog } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotColorSwatch } from "./BotMascot.js";
import { AVATAR_COLORS, type BotProbeResult } from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

export function BotAccountView({
  model,
  onMobileBack,
}: {
  model: BotsWorkspaceModel;
  onMobileBack?: () => void;
}) {
  const { t } = useI18n();
  const [gatewayUrl, setGatewayUrl] = useState(model.gatewayStatus?.gatewayUrl ?? "");
  const [apiToken, setApiToken] = useState("");
  const [savingGateway, setSavingGateway] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<BotProbeResult | null>(null);
  const [gatewaySavedMsg, setGatewaySavedMsg] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState(model.user?.displayName ?? "");
  const [avatarColor, setAvatarColor] = useState(model.user?.avatarColor ?? AVATAR_COLORS[0]!);
  const [quietStart, setQuietStart] = useState(model.user?.quietHoursStart ?? "");
  const [quietEnd, setQuietEnd] = useState(model.user?.quietHoursEnd ?? "");
  const [timezone, setTimezone] = useState(model.user?.timezone ?? "");
  const [savingProfile, setSavingProfile] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);

  useEffect(() => {
    setGatewayUrl(model.gatewayStatus?.gatewayUrl ?? "");
  }, [model.gatewayStatus?.gatewayUrl]);

  useEffect(() => {
    if (!model.user) return;
    setDisplayName(model.user.displayName ?? "");
    setAvatarColor(model.user.avatarColor || AVATAR_COLORS[0]!);
    setQuietStart(model.user.quietHoursStart ?? "");
    setQuietEnd(model.user.quietHoursEnd ?? "");
    setTimezone(model.user.timezone ?? "");
  }, [model.user]);

  const handleSaveGateway = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingGateway) return;
    setSavingGateway(true);
    setGatewaySavedMsg(null);
    const ok = await model.configureGateway({
      gatewayUrl: gatewayUrl.trim() || null,
      ...(apiToken.trim() ? { apiToken: apiToken.trim() } : {}),
    });
    setSavingGateway(false);
    if (ok) {
      setApiToken("");
      setGatewaySavedMsg(t("bots.gateway.saved"));
    }
  };

  const handleClearToken = async () => {
    setSavingGateway(true);
    await model.configureGateway({ clearApiToken: true });
    setSavingGateway(false);
  };

  const handleProbe = async () => {
    if (probing) return;
    setProbing(true);
    const res = await model.probeGateway({
      gatewayUrl: gatewayUrl.trim() || undefined,
      apiToken: apiToken.trim() || undefined,
    });
    setProbeResult(res);
    setProbing(false);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingProfile) return;
    setSavingProfile(true);
    await model.updateProfile({
      displayName: displayName.trim(),
      avatarColor,
      quietHoursStart: quietStart.trim(),
      quietHoursEnd: quietEnd.trim(),
      timezone: timezone.trim(),
    });
    setSavingProfile(false);
  };

  const streamPhase = model.gatewayStatus?.streamState.phase ?? "disconnected";

  return (
    <div className="bot-subpage" data-testid="bot-account-view">
      <header className="bot-subpage-header">
        <div className="bot-subpage-header-copy">
          {onMobileBack && (
            <span className="bot-mobile-back-btn">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t("bots.mobile.backToList")}
                onClick={onMobileBack}
                data-testid="bot-mobile-back-account"
              >
                <ChevronLeft size={15} />
                <span>{t("bots.mobile.backToList")}</span>
              </Button>
            </span>
          )}
          <h1>{t("bots.account.title")}</h1>
          <p>{t("bots.gateway.desc")}</p>
        </div>
        <div className="bot-subpage-header-actions">
          <Badge
            tone={
              streamPhase === "connected"
                ? "success"
                : streamPhase === "error"
                  ? "warning"
                  : "neutral"
            }
          >
            {streamPhase === "connected"
              ? t("bots.accountExtra.streamConnected")
              : streamPhase === "connecting"
                ? t("bots.accountExtra.streamConnecting")
                : streamPhase === "error"
                  ? t("bots.accountExtra.streamError")
                  : t("bots.accountExtra.streamDisconnected")}
          </Badge>
          {model.signedIn && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void model.reconnectStream()}
            >
              <RefreshCw size={14} />
              {t("bots.accountExtra.reconnectStream")}
            </Button>
          )}
        </div>
      </header>

      <div className="bot-subpage-body">
        <section className="bot-panel-card">
          <div className="bot-panel-card-head">
            <Server size={16} />
            <h2>{t("bots.gateway.title")}</h2>
            {model.gatewayStatus?.gatewayUrlSource === "env" && (
              <Badge tone="info">{t("bots.gateway.sourceEnv")}</Badge>
            )}
            {model.gatewayStatus?.gatewayUrlSource === "default" && (
              <Badge tone="info">{t("bots.gateway.sourceDefault")}</Badge>
            )}
          </div>

          <form className="bot-form-stack" onSubmit={(e) => void handleSaveGateway(e)}>
            <label className="bot-field">
              <span className="bot-field-label">{t("bots.gateway.urlLabel")}</span>
              <Input
                value={gatewayUrl}
                onChange={(e) => setGatewayUrl(e.target.value)}
                placeholder={t("bots.gateway.urlPlaceholder")}
                data-testid="bot-gateway-url-input"
              />
            </label>

            <label className="bot-field">
              <span className="bot-field-label">{t("bots.gateway.tokenLabel")}</span>
              <Input
                type="password"
                value={apiToken}
                onChange={(e) => setApiToken(e.target.value)}
                placeholder={
                  model.gatewayStatus?.hasApiToken
                    ? t("bots.gateway.tokenConfigured")
                    : t("bots.gateway.tokenPlaceholder")
                }
                data-testid="bot-gateway-token-input"
              />
            </label>

            <div className="bot-form-row-actions">
              <Button type="submit" disabled={savingGateway} data-testid="bot-gateway-save-btn">
                {t("bots.gateway.save")}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={probing || !gatewayUrl.trim()}
                onClick={() => void handleProbe()}
                data-testid="bot-gateway-probe-btn"
              >
                {probing ? t("bots.gateway.probing") : t("bots.gateway.probe")}
              </Button>
              {model.gatewayStatus?.hasApiToken && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={savingGateway}
                  onClick={() => void handleClearToken()}
                >
                  {t("bots.gateway.clearToken")}
                </Button>
              )}
            </div>
          </form>

          {gatewaySavedMsg && (
            <Callout tone="info">
              <CheckCircle2 size={14} /> {gatewaySavedMsg}
            </Callout>
          )}

          {probeResult && (
            <Callout tone={probeResult.ok ? "info" : "danger"}>
              <div className="bot-probe-summary">
                <strong>{probeResult.message}</strong>
                {probeResult.ok && (
                  <div className="bot-probe-badges">
                    {probeResult.version && (
                      <Badge tone="neutral">
                        {t("bots.accountExtra.versionTag", { version: probeResult.version })}
                      </Badge>
                    )}
                    {probeResult.arenaEnabled && (
                      <Badge tone="success">{t("bots.accountExtra.cloudAssistant")}</Badge>
                    )}
                    {probeResult.mcpEnabled && (
                      <Badge tone="success">{t("bots.accountExtra.mcpTools")}</Badge>
                    )}
                    {probeResult.keepAliveMode && (
                      <Badge tone="neutral">
                        {t("bots.accountExtra.keepAliveBadge", { mode: probeResult.keepAliveMode })}
                      </Badge>
                    )}
                  </div>
                )}
              </div>
            </Callout>
          )}
        </section>

        {model.signedIn && model.user && (
          <section className="bot-panel-card">
            <div className="bot-panel-card-head">
              <User size={16} />
              <h2>{t("bots.account.profileTitle")}</h2>
              <Badge tone="neutral">@{model.user.username}</Badge>
              {model.activeSessions > 0 && (
                <Badge tone="info">
                  {t("bots.accountExtra.activeDevices", { count: model.activeSessions })}
                </Badge>
              )}
            </div>

            <form className="bot-form-stack" onSubmit={(e) => void handleSaveProfile(e)}>
              <label className="bot-field">
                <span className="bot-field-label">{t("bots.auth.displayName")}</span>
                <Input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  data-testid="bot-profile-display-name"
                />
              </label>

              <div className="bot-field">
                <span className="bot-field-label">{t("bots.create.colorLabel")}</span>
                <div className="bot-color-grid">
                  {AVATAR_COLORS.map((col) => (
                    <Button
                      key={col}
                      type="button"
                      variant="ghost"
                      size="icon"
                      active={avatarColor === col}
                      aria-label={col}
                      aria-pressed={avatarColor === col}
                      onClick={() => setAvatarColor(col)}
                    >
                      <BotColorSwatch color={col} selected={avatarColor === col} size={18} />
                    </Button>
                  ))}
                </div>
              </div>

              <div className="bot-field-grid">
                <label className="bot-field">
                  <span className="bot-field-label">{t("bots.account.quietStart")}</span>
                  <Input
                    value={quietStart}
                    onChange={(e) => setQuietStart(e.target.value)}
                    placeholder="22:30"
                  />
                </label>
                <label className="bot-field">
                  <span className="bot-field-label">{t("bots.account.quietEnd")}</span>
                  <Input
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(e.target.value)}
                    placeholder="08:30"
                  />
                </label>
              </div>

              <label className="bot-field">
                <span className="bot-field-label">{t("bots.account.timezone")}</span>
                <Input
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  placeholder={t("bots.accountExtra.timezonePlaceholder")}
                />
              </label>

              <div className="bot-form-row-actions">
                <Button type="submit" disabled={savingProfile} data-testid="bot-profile-save-btn">
                  {t("bots.account.saveProfile")}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => setLogoutConfirmOpen(true)}
                  data-testid="bot-logout-btn"
                >
                  <LogOut size={14} />
                  {t("bots.account.logout")}
                </Button>
              </div>
            </form>
          </section>
        )}
      </div>

      <ConfirmDialog
        open={logoutConfirmOpen}
        onOpenChange={setLogoutConfirmOpen}
        tone="warning"
        title={t("bots.account.logoutConfirmTitle")}
        description={t("bots.account.logoutConfirmDesc")}
        confirmLabel={t("bots.account.logoutConfirmAction")}
        cancelLabel={t("bots.account.logoutCancelAction")}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          void model.logout();
        }}
      />
    </div>
  );
}
