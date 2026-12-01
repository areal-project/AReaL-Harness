import React, { useEffect, useState } from "react";
import { Check, ChevronLeft, Copy, Laptop, MoreHorizontal, RefreshCw, Trash2 } from "lucide-react";
import { Badge, Callout, ConfirmDialog } from "@areal/ui";
import { SettingsSegmentedTabs } from "@areal/ui/compositions";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { Input } from "../components/ui/input.js";
import { useI18n, type Translate } from "../i18n/IntlProvider.js";
import { BotErrorCallout } from "./BotErrorCallout.js";
import { BotOAuthConnectorCard } from "./BotOAuthConnectorCard.js";
import { BotServiceIcon, normalizeConnectorIcon } from "./BotServiceIcon.js";
import type { DevicePairingPreview, PlatformConnectorProvider, UserDevice } from "./botTypes.js";
import type { BotsWorkspaceModel } from "./useBotsWorkspace.js";

function sandboxLabel(mode: string, t: Translate): string {
  switch (mode) {
    case "read-only":
      return t("bots.servicesExtra.sandboxReadOnly");
    case "danger-full-access":
      return t("bots.servicesExtra.sandboxFullAccess");
    default:
      return t("bots.servicesExtra.sandboxWorkspaceWrite");
  }
}

export function BotServicesView({
  model,
  focusProvider,
  onClearFocusProvider,
  onMobileBack,
  onSelectBot,
  onOpenExternal,
}: {
  model: BotsWorkspaceModel;
  focusProvider?: PlatformConnectorProvider | null;
  onClearFocusProvider?: () => void;
  onMobileBack?: () => void;
  onSelectBot: (botId: string) => void;
  onOpenExternal?: (url: string) => Promise<void> | void;
}) {
  const { t, locale } = useI18n();
  const [category, setCategory] = useState<"apps" | "builtin">("apps");
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [showAddDevice, setShowAddDevice] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairFeedback, setPairFeedback] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairPreview, setPairPreview] = useState<DevicePairingPreview | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<UserDevice | null>(null);

  useEffect(() => {
    void model.loadAllConnectors("cached");
    void model.loadAllBotsToolOps();
    void model.loadUserDevices();
  }, [model.loadAllBotsToolOps, model.loadAllConnectors, model.loadUserDevices]);

  // 从聊天页的过期横幅点击“重新授权”跳入时，定位并聚焦对应服务的连接卡片。
  useEffect(() => {
    if (!focusProvider) return;
    setCategory("apps");
    if (typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(
        `[data-testid="bot-connector-${focusProvider}-card"]`,
      );
      if (card) {
        card.scrollIntoView?.({ behavior: "smooth", block: "center" });
        const focusTarget =
          card.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? card;
        focusTarget.focus();
      }
      onClearFocusProvider?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusProvider, onClearFocusProvider]);

  const handleRefreshAll = async () => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    try {
      await Promise.all([
        model.loadAllConnectors("verify-active"),
        model.loadAllBotsToolOps(),
        model.loadUserDevices(),
      ]);
    } finally {
      setRefreshingAll(false);
    }
  };

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedId(key);
      window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const handleLookupPairCode = async () => {
    if (!pairCode.trim() || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    setPairError(null);
    const res = await model.lookupDevicePairing(pairCode.trim());
    setPairBusy(false);
    if (res.ok && res.preview) {
      setPairPreview(res.preview);
    } else {
      setPairPreview(null);
      setPairError(res.error || t("bots.servicesExtra.pairCodeInvalid"));
    }
  };

  const handleConfirmPair = async () => {
    if (!pairPreview || pairBusy) return;
    setPairBusy(true);
    setPairFeedback(null);
    setPairError(null);
    const res = await model.confirmDevicePairing(pairPreview.code);
    setPairBusy(false);
    if (res.ok) {
      setPairPreview(null);
      setPairCode("");
      setShowAddDevice(false);
      setPairFeedback(
        t("bots.servicesExtra.pairConfirmed", {
          name: res.deviceName || pairPreview.deviceName,
        }),
      );
    } else {
      setPairError(res.error || t("bots.servicesExtra.pairConfirmFailed"));
    }
  };

  const onlineDeviceCount = model.userDevices.filter((d) => d.online).length;

  return (
    <div className="bot-subpage bot-subpage-quiet" data-testid="bot-services-view">
      <div className="bot-subpage-body bot-svc-col">
        <header className="bot-svc-head">
          <div className="bot-subpage-header-copy">
            {onMobileBack && (
              <span className="bot-mobile-back-btn">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("bots.mobile.backToList")}
                  onClick={onMobileBack}
                  data-testid="bot-mobile-back-services"
                >
                  <ChevronLeft size={15} />
                  <span>{t("bots.mobile.backToList")}</span>
                </Button>
              </span>
            )}
            <h1>{t("bots.services.title")}</h1>
            <p>{t("bots.services.quietSubtitle")}</p>
          </div>
          <div className="bot-subpage-header-actions">
            <SettingsSegmentedTabs
              value={category}
              onValueChange={setCategory}
              ariaLabel={t("bots.services.title")}
              items={[
                { value: "apps", label: t("bots.services.apps") },
                { value: "builtin", label: t("bots.services.builtin") },
              ]}
            />
            <Button
              type="button"
              variant="ghost-subtle"
              size="sm"
              shape="pill"
              disabled={refreshingAll}
              onClick={() => void handleRefreshAll()}
              data-testid="bot-services-refresh-all"
            >
              <RefreshCw size={13} />
              {refreshingAll ? t("bots.servicesExtra.syncing") : t("bots.services.sync")}
            </Button>
          </div>
        </header>

        {category === "apps" ? (
          <>
            {model.connectorDescriptors.length > 0 && (
              <section className="bot-svc-group" data-testid="bot-platform-connectors-group">
                <div className="bot-svc-group-title">{t("bots.services.groupPlatforms")}</div>
                <div className="bot-svc-group-list">
                  {model.connectorDescriptors.map((desc) => (
                    <BotOAuthConnectorCard
                      key={`${desc.provider}:${model.user?.id ?? ""}:${model.gatewayStatus?.authEpoch ?? 0}`}
                      model={model}
                      provider={desc.provider}
                      authMode={desc.authMode}
                      testIdPrefix={`bot-connector-${desc.provider}`}
                      title={desc.title}
                      iconKind={normalizeConnectorIcon(desc.icon)}
                      disconnectedDescription={
                        desc.disconnectedDescription ||
                        t("bots.servicesExtra.connectorDisconnectedFallback")
                      }
                      authGuide={desc.authGuide}
                      disconnectTitle={
                        desc.disconnectTitle ||
                        t("bots.servicesExtra.connectorDisconnectTitle", { title: desc.title })
                      }
                      disconnectDescription={
                        desc.disconnectDescription ||
                        t("bots.servicesExtra.connectorDisconnectDesc", { title: desc.title })
                      }
                      disconnectConfirmLabel={
                        desc.disconnectConfirmLabel ||
                        t("bots.servicesExtra.connectorDisconnectConfirm", { title: desc.title })
                      }
                      scopeHeading={desc.scopeHeading}
                      scopeOptions={desc.scopeOptions}
                      tokenPageUrl={desc.tokenPageUrl}
                      tokenPageLabel={desc.tokenPageLabel}
                      tokenPlaceholder={desc.tokenPlaceholder}
                      tokenHelperText={desc.tokenHelperText}
                      onSelectBot={onSelectBot}
                      onOpenExternal={onOpenExternal}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* 个人电脑（Devices） */}
            <section className="bot-svc-group">
              <div className="bot-svc-group-title">{t("bots.services.groupDevices")}</div>
              <div className="bot-svc-group-list" data-testid="bot-devices-card">
                <div className="bot-svc-row-block">
                  <div className="bot-service-head">
                    <div className="bot-service-identity">
                      <BotServiceIcon kind="devices" />
                      <div className="bot-service-copy">
                        <div className="bot-service-title-row">
                          <h2>{t("bots.servicesExtra.personalComputers")}</h2>
                          {model.userDevices.length > 0 && (
                            <span className="bot-svc-state-inline">
                              <span
                                className={
                                  onlineDeviceCount > 0 ? "bot-cap-dot is-ok" : "bot-cap-dot"
                                }
                                aria-hidden="true"
                              />
                              <span>
                                {onlineDeviceCount > 0
                                  ? t("bots.servicesExtra.devicesOnlineCount", {
                                      count: onlineDeviceCount,
                                    })
                                  : t("bots.servicesExtra.devicesPairedCount", {
                                      count: model.userDevices.length,
                                    })}
                              </span>
                            </span>
                          )}
                        </div>
                        <p className="bot-row-sub">
                          {t("bots.servicesExtra.personalComputersDesc")}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant={showAddDevice ? "outline" : "secondary"}
                      size="sm"
                      shape="pill"
                      onClick={() => setShowAddDevice((open) => !open)}
                      data-testid="bot-devices-add-btn"
                    >
                      {showAddDevice
                        ? t("bots.servicesExtra.collapse")
                        : t("bots.servicesExtra.pairNewComputer")}
                    </Button>
                  </div>

                  {pairFeedback && <Callout tone="info">{pairFeedback}</Callout>}
                  {pairError && (
                    <BotErrorCallout
                      error={pairError}
                      fallbackSummary={t("bots.servicesExtra.pairErrorSummary")}
                      fallbackGuidance={t("bots.servicesExtra.pairErrorGuidance")}
                    />
                  )}

                  {showAddDevice && (
                    <div className="bot-device-flow-box">
                      <div className="bot-field">
                        <span className="bot-field-label">
                          {t("bots.servicesExtra.pairMethodCode")}
                        </span>
                        <div className="bot-code-input-row">
                          <Input
                            value={pairCode}
                            onChange={(e) => setPairCode(e.target.value)}
                            placeholder={t("bots.servicesExtra.pairCodePlaceholder")}
                            data-testid="bot-device-pair-code-input"
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={pairBusy || !pairCode.trim()}
                            onClick={() => void handleLookupPairCode()}
                            data-testid="bot-device-pair-lookup-btn"
                          >
                            {t("bots.servicesExtra.lookupDevice")}
                          </Button>
                        </div>
                      </div>

                      {pairPreview && (
                        <div className="bot-pair-preview">
                          <strong>
                            {t("bots.servicesExtra.pairPreviewTitle", {
                              name: pairPreview.deviceName,
                              hostname: pairPreview.hostname,
                            })}
                          </strong>
                          <p className="bot-row-sub">
                            {t("bots.servicesExtra.pairPreviewMeta", {
                              os: pairPreview.os,
                              arch: pairPreview.arch,
                              sandbox: sandboxLabel(pairPreview.maxSandboxMode, t),
                            })}
                          </p>
                          <p className="bot-row-sub">
                            {t("bots.servicesExtra.pairPreviewDirs", {
                              dirs:
                                pairPreview.allowedDirs.join(locale === "zh-CN" ? "、" : ", ") ||
                                t("bots.servicesExtra.none"),
                            })}
                          </p>
                          <div className="bot-form-row-actions">
                            <Button
                              type="button"
                              size="sm"
                              disabled={pairBusy}
                              onClick={() => void handleConfirmPair()}
                              data-testid="bot-device-pair-confirm-btn"
                            >
                              {t("bots.servicesExtra.confirmPair")}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setPairPreview(null)}
                            >
                              {t("bots.servicesExtra.cancelPair")}
                            </Button>
                          </div>
                        </div>
                      )}

                      <div className="bot-field">
                        <span className="bot-field-label">
                          {t("bots.servicesExtra.pairMethodCli")}
                        </span>
                        <div className="bot-form-row-actions">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={pairBusy}
                            onClick={() => {
                              setPairBusy(true);
                              void model.startAppPairing().finally(() => setPairBusy(false));
                            }}
                            data-testid="bot-device-gen-cli-btn"
                          >
                            {t("bots.servicesExtra.generatePairCommand")}
                          </Button>
                        </div>
                        {model.appPairing && (
                          <div className="bot-cli-cmd-box">
                            <pre className="bot-card-pre">
                              {model.appPairing.oneLineCommand || model.appPairing.command}
                            </pre>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                copyText(
                                  "cli-cmd",
                                  model.appPairing!.oneLineCommand || model.appPairing!.command,
                                )
                              }
                            >
                              {copiedId === "cli-cmd" ? <Check size={13} /> : <Copy size={13} />}
                              {copiedId === "cli-cmd"
                                ? t("bots.servicesExtra.copiedCommand")
                                : t("bots.servicesExtra.copyCommand")}
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {model.userDevices.length > 0 && (
                    <div className="bot-device-list">
                      {model.userDevices.map((dev) => (
                        <div key={dev.id} className="bot-device-row">
                          <div className="bot-device-row-copy">
                            <div className="bot-service-title-row">
                              <Laptop size={15} />
                              <strong>{dev.name}</strong>
                              <span className="bot-svc-state-inline">
                                <span
                                  className={dev.online ? "bot-cap-dot is-ok" : "bot-cap-dot"}
                                  aria-hidden="true"
                                />
                                <span>
                                  {dev.online
                                    ? t("bots.servicesExtra.deviceOnline")
                                    : t("bots.servicesExtra.deviceOffline")}
                                </span>
                              </span>
                              <Badge tone="neutral">{sandboxLabel(dev.maxSandboxMode, t)}</Badge>
                            </div>
                            <p className="bot-row-sub">
                              {t("bots.servicesExtra.deviceMeta", {
                                hostname: dev.hostname,
                                os: dev.os,
                                arch: dev.arch,
                                count: dev.projects.length,
                              })}
                            </p>
                          </div>
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={t("bots.servicesExtra.manageDeviceAria", {
                                    name: dev.name,
                                  })}
                                  data-testid={`user-device-menu-${dev.id}`}
                                >
                                  <MoreHorizontal size={15} />
                                </Button>
                              }
                            />
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                variant="destructive"
                                onClick={() => setRevokeTarget(dev)}
                              >
                                <Trash2 size={14} />
                                {t("bots.servicesExtra.revokeDevice")}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>

            <p className="bot-row-sub">{t("bots.services.securityFooter")}</p>
          </>
        ) : (
          <div className="bot-svc-group-list">
            <div className="bot-svc-row-block">
              <div className="bot-service-identity">
                <BotServiceIcon kind="knowledge" />
                <div className="bot-service-copy">
                  <div className="bot-service-title-row">
                    <h2>{t("bots.servicesExtra.builtinKnowledgeTitle")}</h2>
                    <span className="bot-svc-state-inline">
                      <span className="bot-cap-dot is-ok" aria-hidden="true" />
                      <span>{t("bots.servicesExtra.builtinReady")}</span>
                    </span>
                  </div>
                  <p className="bot-row-sub">{t("bots.servicesExtra.builtinKnowledgeDesc")}</p>
                </div>
              </div>
            </div>

            <div className="bot-svc-row-block">
              <div className="bot-service-identity">
                <BotServiceIcon kind="schedule" />
                <div className="bot-service-copy">
                  <div className="bot-service-title-row">
                    <h2>{t("bots.servicesExtra.builtinScheduleTitle")}</h2>
                    <span className="bot-svc-state-inline">
                      <span className="bot-cap-dot is-ok" aria-hidden="true" />
                      <span>{t("bots.servicesExtra.builtinReady")}</span>
                    </span>
                  </div>
                  <p className="bot-row-sub">{t("bots.servicesExtra.builtinScheduleDesc")}</p>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        tone="destructive"
        title={t("bots.servicesExtra.revokeConfirmTitle", { name: revokeTarget?.name ?? "" })}
        description={t("bots.servicesExtra.revokeConfirmDesc")}
        confirmLabel={t("bots.servicesExtra.revokeConfirmAction")}
        cancelLabel={t("bots.servicesExtra.revokeCancelAction")}
        onConfirm={() => {
          if (revokeTarget) void model.revokeDevice(revokeTarget.id);
          setRevokeTarget(null);
        }}
      />
    </div>
  );
}
