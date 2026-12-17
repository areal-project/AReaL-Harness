import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Plus } from "lucide-react";
import { RiEqualizerLine, RiUserSettingsLine } from "@remixicon/react";
import { observeResize } from "@areal/ui/observe-resize";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { partitionBotRoster } from "./botApprovalStore.js";
import { BotMascot, type BotMascotMood } from "./BotMascot.js";
import { BotConnectedServicesStack } from "./BotServiceIcon.js";
import {
  type BotItem,
  type BotWorkspaceView,
  type ConnectorDescriptor,
  type OAuthCLIConnectorState,
  type PlatformConnectorProvider,
} from "./botTypes.js";
import type { BotGatewayStatus, BotUser } from "../host-bots.js";

function userInitial(user: BotUser | null): string {
  const raw = (user?.displayName || user?.username || "").trim();
  return raw ? raw.slice(0, 1).toUpperCase() : "U";
}

function resolveSidebarMascotMood(bot: BotItem): BotMascotMood {
  if (bot.pendingApprovalCount > 0) return "pending";
  if (bot.computerState === "working" || bot.computerState === "waking") return "working";
  if (bot.computerState === "idle" && bot.activeRoutineCount === 0) return "sleep";
  return "idle";
}

export function BotRoster({
  signedIn,
  statusReady = true,
  botsReady = true,
  user,
  gatewayStatus,
  connectorDescriptors = [],
  connectors,
  bots,
  pendingApprovalTotal,
  selectedBotId,
  activeView,
  onSelectBot,
  onOpenInbox,
  onCreate,
  onOpenServices,
  onOpenAccount,
  onReconnectStream,
}: {
  signedIn: boolean;
  statusReady?: boolean;
  botsReady?: boolean;
  user: BotUser | null;
  gatewayStatus: BotGatewayStatus | null;
  connectorDescriptors?: readonly ConnectorDescriptor[];
  connectors?: Record<PlatformConnectorProvider, OAuthCLIConnectorState>;
  bots: BotItem[];
  pendingApprovalTotal: number;
  selectedBotId: string | null;
  activeView: BotWorkspaceView;
  onSelectBot: (id: string) => void;
  onOpenInbox: () => void;
  onCreate: () => void;
  onOpenServices: () => void;
  onOpenAccount: () => void;
  onReconnectStream: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const [fadeEdges, setFadeEdges] = useState({ top: false, bottom: false });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bots;
    return bots.filter(
      (bot) =>
        bot.name.toLowerCase().includes(q) ||
        bot.lastPreview.toLowerCase().includes(q) ||
        bot.tagline.toLowerCase().includes(q),
    );
  }, [bots, query]);

  const roster = useMemo(() => partitionBotRoster(filtered), [filtered]);
  const showThreeGroups = !query.trim() && roster.pending.length > 0 && roster.onDuty.length > 0;
  const showTwoGroups =
    !query.trim() && !showThreeGroups && roster.active.length > 0 && roster.standby.length > 0;
  const showGroups = showThreeGroups || showTwoGroups;

  const updateScrollFades = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const nextTop = el.scrollTop > 4;
    const nextBottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setFadeEdges((prev) =>
      prev.top === nextTop && prev.bottom === nextBottom
        ? prev
        : { top: nextTop, bottom: nextBottom },
    );
  }, []);

  useEffect(() => {
    updateScrollFades();
    const el = listRef.current;
    if (!el) return;
    return observeResize(el, updateScrollFades);
  }, [filtered.length, showGroups, updateScrollFades]);

  const streamPhase = gatewayStatus?.streamState.phase ?? "disconnected";
  const connectedServices = useMemo(() => {
    if (!connectors) return [];
    if (connectorDescriptors.length > 0) {
      return connectorDescriptors
        .filter((desc) => connectors[desc.provider]?.status === "connected")
        .map((desc) => ({ provider: desc.provider, icon: desc.icon }));
    }
    return Object.entries(connectors)
      .filter(([, st]) => st.status === "connected")
      .map(([provider]) => ({ provider }));
  }, [connectorDescriptors, connectors]);

  const allConnectorStates = connectors ? Object.values(connectors) : [];
  const connectedCount = connectedServices.length;
  const hasAttention = allConnectorStates.some(
    (c) => c.status === "pending_auth" || c.status === "expired",
  );
  const servicesTitle = hasAttention
    ? t("bots.sidebar.servicesAttention")
    : connectedCount > 0
      ? t("bots.sidebar.servicesConnected", { count: connectedCount })
      : t("bots.sidebar.services");
  const accountLabel =
    signedIn && user ? user.displayName || user.username : t("bots.sidebar.account");

  const renderBotRow = (bot: BotItem) => {
    const selected = activeView === "chat" && bot.id === selectedBotId;
    const isBusy = bot.computerState === "working" || bot.computerState === "waking";
    const hasApproval = bot.pendingApprovalCount > 0;
    const mood = resolveSidebarMascotMood(bot);
    return (
      <div key={bot.id} className={hasApproval ? "bot-row-wrap is-approval" : "bot-row-wrap"}>
        <Button
          type="button"
          variant="row"
          size="auto"
          active={selected}
          role="option"
          aria-selected={selected}
          data-testid={`bot-row-${bot.id}`}
          className="w-full gap-2.5"
          onClick={() => onSelectBot(bot.id)}
        >
          <div className="bot-list-avatar-wrap">
            <BotMascot
              shape={bot.avatarShape}
              color={bot.avatarColor}
              size={26}
              animated={isBusy}
              mood={mood}
            />
            {hasApproval ? (
              <span className="bot-status-dot is-approval" aria-hidden="true" />
            ) : isBusy ? (
              <span className="bot-status-dot is-working" aria-hidden="true" />
            ) : bot.activeRoutineCount > 0 ? (
              <span className="bot-status-dot is-routine" aria-hidden="true" />
            ) : null}
          </div>
          <div className="bot-list-item-main">
            <div className="min-w-0 flex-1 text-left">
              <div className="bot-list-item-name">{bot.name}</div>
              {bot.tagline && (
                <div className="truncate text-ui-xs text-foreground-subtle">{bot.tagline}</div>
              )}
            </div>
            {(hasApproval || bot.unreadCount > 0) && (
              <div className="bot-list-item-badges">
                {hasApproval && (
                  <span
                    className="bot-sidebar-count is-warning"
                    data-testid={`bot-row-approval-count-${bot.id}`}
                  >
                    {bot.pendingApprovalCount > 99 ? "99+" : bot.pendingApprovalCount}
                  </span>
                )}
                {bot.unreadCount > 0 && (
                  <span
                    className="bot-sidebar-count is-info"
                    data-testid={`bot-row-unread-count-${bot.id}`}
                  >
                    {bot.unreadCount > 99 ? "99+" : bot.unreadCount}
                  </span>
                )}
              </div>
            )}
          </div>
        </Button>
      </div>
    );
  };

  return (
    <div className="bot-roster-panel" data-expanded={signedIn && bots.length >= 6}>
      <div className="bot-sidebar-body">
        <div className="bot-roster-header">
          <strong>
            {t("bots.navigation.label")}
            {signedIn && bots.length >= 6 ? ` · ${bots.length}` : ""}
          </strong>
          {signedIn && (
            <>
              {bots.length > 1 && (
                <div className="bot-sidebar-search" data-testid="bot-sidebar-search">
                  <Input
                    size="sm"
                    type="search"
                    aria-label={t("bots.searchPlaceholder")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t("bots.searchPlaceholder")}
                  />
                </div>
              )}
              <Button size="sm" onClick={onCreate} data-testid="bot-create-trigger">
                <Plus size={15} />
                {t("bots.new")}
              </Button>
            </>
          )}
        </div>

        {signedIn && streamPhase === "error" && (
          <div className="bot-sidebar-banner">
            <Button
              type="button"
              variant="surface"
              size="sm"
              align="start"
              className="w-full"
              onClick={onReconnectStream}
              data-testid="bot-sidebar-reconnect-btn"
            >
              <AlertCircle size={14} />
              <span>{t("bots.sidebar.disconnected")}</span>
            </Button>
          </div>
        )}

        <div
          ref={listRef}
          className="bot-list scrollbar-on-hover"
          data-fade-top={fadeEdges.top ? "" : undefined}
          data-fade-bottom={fadeEdges.bottom ? "" : undefined}
          onScroll={updateScrollFades}
        >
          {/* 与分组标题、Bot 行共享同一滚动容器坐标，确保任何滚动条模式下右侧计数垂直对齐。 */}
          {signedIn && bots.length > 0 && (
            <div
              className={
                pendingApprovalTotal > 0
                  ? activeView === "inbox"
                    ? "bot-sidebar-inbox-wrap is-hot is-selected"
                    : "bot-sidebar-inbox-wrap is-hot"
                  : activeView === "inbox"
                    ? "bot-sidebar-inbox-wrap is-quiet is-selected"
                    : "bot-sidebar-inbox-wrap is-quiet"
              }
            >
              <Button
                type="button"
                variant="row"
                size="sm"
                active={activeView === "inbox"}
                onClick={onOpenInbox}
                data-testid="bot-inbox-nav-btn"
              >
                <span
                  className={
                    pendingApprovalTotal > 0
                      ? "bot-sidebar-inbox-dot is-hot"
                      : "bot-sidebar-inbox-dot is-quiet"
                  }
                  aria-hidden="true"
                />
                <span className="bot-sidebar-inbox-label">
                  {pendingApprovalTotal > 0 ? t("bots.inbox.navLabel") : t("bots.inbox.navQuiet")}
                </span>
                {pendingApprovalTotal > 0 && (
                  <span className="bot-sidebar-count is-warning">
                    {pendingApprovalTotal > 99 ? "99+" : pendingApprovalTotal}
                  </span>
                )}
              </Button>
            </div>
          )}

          <div className="bot-roster-list" role="listbox" aria-label={t("bots.navigation.label")}>
            {!statusReady && !gatewayStatus ? null : !signedIn ? (
              <div className="bot-list-empty">
                <p className="bot-list-empty-hint">{t("bots.auth.subtitle")}</p>
              </div>
            ) : !botsReady && bots.length === 0 ? null : filtered.length === 0 ? (
              <div className="bot-list-empty">
                <p className="bot-list-empty-title">
                  {t(query.trim() ? "bots.noMatches" : "bots.emptyList")}
                </p>
              </div>
            ) : showThreeGroups ? (
              <>
                <div className="bot-roster-group-label" data-testid="bot-roster-group-pending">
                  <span>{t("bots.sidebar.groupPending")}</span>
                  <span className="bot-sidebar-count">{roster.pending.length}</span>
                </div>
                {roster.pending.map(renderBotRow)}
                <div className="bot-roster-group-label" data-testid="bot-roster-group-active">
                  <span>{t("bots.sidebar.groupActive")}</span>
                  <span className="bot-sidebar-count">{roster.onDuty.length}</span>
                </div>
                {roster.onDuty.map(renderBotRow)}
                {roster.standby.length > 0 && (
                  <>
                    <div className="bot-roster-group-label" data-testid="bot-roster-group-standby">
                      <span>{t("bots.sidebar.groupStandby")}</span>
                      <span className="bot-sidebar-count">{roster.standby.length}</span>
                    </div>
                    {roster.standby.map(renderBotRow)}
                  </>
                )}
              </>
            ) : showTwoGroups ? (
              <>
                <div className="bot-roster-group-label" data-testid="bot-roster-group-active">
                  <span>{t("bots.sidebar.groupActive")}</span>
                  <span className="bot-sidebar-count">{roster.active.length}</span>
                </div>
                {roster.active.map(renderBotRow)}
                <div className="bot-roster-group-label" data-testid="bot-roster-group-standby">
                  <span>{t("bots.sidebar.groupStandby")}</span>
                  <span className="bot-sidebar-count">{roster.standby.length}</span>
                </div>
                {roster.standby.map(renderBotRow)}
              </>
            ) : (
              [...roster.active, ...roster.standby].map(renderBotRow)
            )}
          </div>
        </div>
      </div>
      <div className="bot-sidebar-footer">
        <div className="bot-sidebar-account-slot">
          <Button
            type="button"
            variant={activeView === "account" ? "secondary" : "ghost"}
            size="sm"
            align="start"
            className="w-full"
            title={t("bots.account.title")}
            onClick={onOpenAccount}
            data-testid="bot-account-nav-btn"
          >
            {signedIn && user ? (
              <span className="bot-sidebar-avatar-wrap" aria-hidden="true">
                <span className="bot-sidebar-avatar">{userInitial(user)}</span>
                {streamPhase === "connected" && (
                  <span data-layout-role="badge-anchor" className="bot-sidebar-avatar-online" />
                )}
              </span>
            ) : (
              <RiUserSettingsLine size={15} aria-hidden="true" />
            )}
            <span className="bot-sidebar-footer-label">{accountLabel}</span>
            {signedIn && (
              <RiEqualizerLine size={13} className="bot-sidebar-account-gear" aria-hidden="true" />
            )}
          </Button>
        </div>
        {signedIn && (
          <div className="bot-sidebar-services-slot">
            <Button
              type="button"
              variant={activeView === "services" ? "secondary" : "ghost"}
              size="sm"
              aria-label={servicesTitle}
              title={servicesTitle}
              onClick={onOpenServices}
              data-testid="bot-services-nav-btn"
            >
              <BotConnectedServicesStack connectedServices={connectedServices} />
              <span className="bot-service-label">{t("bots.sidebar.services")}</span>
              {hasAttention && <span className="bot-sidebar-dot is-warn" aria-hidden="true" />}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
