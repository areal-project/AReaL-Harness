import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Plus, Search, X } from "lucide-react";
import { RiEqualizerLine, RiUserSettingsLine } from "@remixicon/react";
import { observeResize } from "@areal/ui/observe-resize";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../components/ui/popover.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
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

export function BotSidebar({
  chrome,
  rail,
  width,
  onWidthChange,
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
  chrome?: React.ReactNode;
  rail: React.ReactNode;
  width: number;
  onWidthChange: (width: number) => void;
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
  // 订阅应用偏好变化，确保在设置里调大界面字号（如 18px）时底栏同步切换紧凑态。
  const appPrefs = useApplicationPreferences();
  const [searchOpen, setSearchOpen] = useState(false);
  const [accountPopOpen, setAccountPopOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const [fadeEdges, setFadeEdges] = useState({ top: false, bottom: false });
  const [footerWidth, setFooterWidth] = useState(0);

  // 多 Bot 扩容场景（≥ 6 个）常显轻搜索框，快速筛选定位。
  const showSearchInput = signedIn && (searchOpen || bots.length >= 6);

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
  }, [filtered.length, showGroups, searchOpen, updateScrollFades]);

  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const syncWidth = () => setFooterWidth(el.clientWidth);
    syncWidth();
    return observeResize(el, syncWidth);
  }, []);

  const prefFontSize = typeof appPrefs?.contentSize === "number" ? appPrefs.contentSize : 0;
  const computedFontPx =
    typeof window !== "undefined" && typeof document !== "undefined"
      ? Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 14
      : 14;
  const rootFontPx = Math.max(prefFontSize, computedFontPx);
  // 按可用底栏宽度与字号自适应收敛服务按钮文字，保证 240px 最窄侧栏与 18px 大字号下绝不越过右边界。
  const effectiveFooterWidth = footerWidth > 0 ? footerWidth : Math.max(0, width - 16);
  const compactServices = effectiveFooterWidth < rootFontPx * 19;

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
    ? `${t("bots.sidebar.services")} · 有待确认授权`
    : connectedCount > 0
      ? `${t("bots.sidebar.services")} · 已连接 ${connectedCount} 项服务`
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
            <span className="bot-list-item-name">{bot.name}</span>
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
    <NavigationSidebar
      chrome={chrome ?? null}
      rail={rail}
      width={width}
      onWidthChange={onWidthChange}
      aria-label={t("bots.navigation.label")}
      className="bot-sidebar"
      footer={
        // 单行 44px 极简底栏：左个人暖感首字章 + 设置微标 / 右微叠已连服务章入口（窄栏或大字号自动收敛文字防溢出）。
        <div ref={footerRef} className="bot-sidebar-footer">
          <div className="bot-sidebar-account-slot">
            {signedIn && user ? (
              <Popover open={accountPopOpen} onOpenChange={setAccountPopOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant={activeView === "account" || accountPopOpen ? "secondary" : "ghost"}
                      size="sm"
                      align="start"
                      className="w-full"
                      title={accountLabel}
                      data-testid="bot-account-nav-btn"
                    >
                      <span className="bot-sidebar-avatar-wrap" aria-hidden="true">
                        <span className="bot-sidebar-avatar">{userInitial(user)}</span>
                        {streamPhase === "connected" && (
                          <span className="bot-sidebar-avatar-online" />
                        )}
                      </span>
                      <span className="bot-sidebar-footer-label">{accountLabel}</span>
                      {!compactServices && (
                        <RiEqualizerLine
                          size={13}
                          className="bot-sidebar-account-gear"
                          aria-hidden="true"
                        />
                      )}
                    </Button>
                  }
                />
                <PopoverContent align="start" side="top">
                  <div className="bot-account-popover" data-testid="bot-account-popover">
                    <div className="bot-account-popover-head">
                      <PopoverTitle>{accountLabel}</PopoverTitle>
                      <span>@{user.username}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      align="start"
                      className="w-full"
                      onClick={() => {
                        setAccountPopOpen(false);
                        onOpenAccount();
                      }}
                    >
                      <span className="bot-header-popover-label">
                        {t("bots.account.popoverGateway")}
                      </span>
                      <span className="bot-header-popover-meta">
                        {streamPhase === "connected"
                          ? t("bots.stream.connectedShort")
                          : streamPhase === "connecting"
                            ? t("bots.stream.connectingShort")
                            : t("bots.stream.disconnectedShort")}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      align="start"
                      className="w-full"
                      onClick={() => {
                        setAccountPopOpen(false);
                        onOpenAccount();
                      }}
                    >
                      <span className="bot-header-popover-label">
                        {t("bots.account.popoverQuietHours")}
                      </span>
                      <span className="bot-header-popover-meta">
                        {user.quietHoursStart && user.quietHoursEnd
                          ? `${user.quietHoursStart} – ${user.quietHoursEnd}`
                          : t("bots.account.popoverQuietUnset")}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      align="start"
                      className="w-full"
                      onClick={() => {
                        setAccountPopOpen(false);
                        onOpenAccount();
                      }}
                      data-testid="bot-account-popover-settings"
                    >
                      <span className="bot-header-popover-label">
                        {t("bots.account.popoverSettings")}
                      </span>
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            ) : (
              <Button
                type="button"
                variant={activeView === "account" ? "secondary" : "ghost"}
                size="sm"
                align="start"
                className="w-full"
                title={accountLabel}
                onClick={onOpenAccount}
                data-testid="bot-account-nav-btn"
              >
                <RiUserSettingsLine size={15} aria-hidden="true" />
                <span className="bot-sidebar-footer-label">{accountLabel}</span>
              </Button>
            )}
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
                {!compactServices && <span>{t("bots.sidebar.services")}</span>}
                {hasAttention && <span className="bot-sidebar-dot is-warn" aria-hidden="true" />}
              </Button>
            </div>
          )}
        </div>
      }
    >
      <div className="bot-sidebar-body">
        <div className="sidebar-workspace-header">
          <strong>
            {t("bots.title")}
            {signedIn && bots.length >= 6 ? ` · ${bots.length}` : ""}
          </strong>
          {signedIn && (
            <div className="bot-sidebar-header-actions">
              {bots.length < 6 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("bots.searchPlaceholder")}
                  title={t("bots.searchPlaceholder")}
                  onClick={() => {
                    setSearchOpen((open) => {
                      if (open) setQuery("");
                      return !open;
                    });
                  }}
                >
                  {searchOpen ? <X size={15} /> : <Search size={15} />}
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("bots.new")}
                title={t("bots.new")}
                onClick={onCreate}
                data-testid="bot-create-trigger"
              >
                <Plus size={16} />
              </Button>
            </div>
          )}
        </div>

        {showSearchInput && (
          <div className="bot-sidebar-search" data-testid="bot-sidebar-search">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                bots.length >= 6 ? `筛选 ${bots.length} 位数字同事…` : t("bots.searchPlaceholder")
              }
              autoFocus={searchOpen && bots.length < 6}
            />
          </div>
        )}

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
                <p className="bot-list-empty-title">{t("bots.emptyList")}</p>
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
    </NavigationSidebar>
  );
}
