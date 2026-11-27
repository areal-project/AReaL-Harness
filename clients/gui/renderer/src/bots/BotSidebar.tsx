import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Inbox, Plug, Plus, Search, User, X } from "lucide-react";
import { Badge } from "@areal/ui";
import { observeResize } from "@areal/ui/observe-resize";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { partitionBotRoster } from "./botApprovalStore.js";
import { BotMascot } from "./BotMascot.js";
import { stripMarkdown } from "./botReconcile.js";
import { humanizeBotActivity } from "./botUserCopy.js";
import {
  formatRelativeTime,
  type BotItem,
  type BotWorkspaceView,
  type OAuthCLIConnectorState,
  type PlatformConnectorProvider,
} from "./botTypes.js";
import type { BotGatewayStatus, BotUser } from "../host-bots.js";

function userInitial(user: BotUser | null): string {
  const raw = (user?.displayName || user?.username || "").trim();
  return raw ? raw.slice(0, 1).toUpperCase() : "U";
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
  dingTalk,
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
  dingTalk: OAuthCLIConnectorState;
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
  const { t, locale } = useI18n();
  const [searchOpen, setSearchOpen] = useState(false);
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
  const showGroups = !query.trim() && roster.active.length > 0 && roster.standby.length > 0;
  // 顶部置顶网格展示前 6 个值班运行中的 Bot，高频切换无需拉滚轮；超出部分顺延至列表顶部。
  const pinnedActiveBots = showGroups ? roster.active.slice(0, 6) : [];
  const overflowActiveBots = showGroups ? roster.active.slice(6) : [];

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

  const streamPhase = gatewayStatus?.streamState.phase ?? "disconnected";
  const allConnectorStates = connectors ? Object.values(connectors) : [dingTalk];
  const connectedCount = allConnectorStates.filter((c) => c.status === "connected").length;
  const hasAttention = allConnectorStates.some(
    (c) => c.status === "pending_auth" || c.status === "expired",
  );
  const dtDotClass = hasAttention
    ? "bot-sidebar-dot is-warn"
    : connectedCount > 0
      ? "bot-sidebar-dot is-ok"
      : null;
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
    const rawPreview = hasApproval
      ? t("bots.sidebar.awaitingApproval")
      : bot.computerState === "working"
        ? humanizeBotActivity(bot.computerDetail, "working") || t("bots.sidebar.working")
        : bot.lastPreview || bot.tagline || t("bots.sidebar.defaultPreview");
    const preview = hasApproval
      ? rawPreview
      : stripMarkdown(rawPreview).replace(/\s+/g, " ").trim();
    const time = formatRelativeTime(bot.updatedAt, locale);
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
              size={34}
              animated={isBusy}
            />
            {hasApproval ? (
              <span className="bot-status-dot is-approval" aria-hidden="true" />
            ) : isBusy ? (
              <span className="bot-status-dot is-working" aria-hidden="true" />
            ) : null}
          </div>
          <div className="bot-list-item-main">
            <div className="bot-list-item-top">
              <span className="bot-list-item-name">{bot.name}</span>
              {time && <span className="bot-list-item-time">{time}</span>}
            </div>
            <div className="bot-list-item-bottom">
              <p
                className={
                  hasApproval ? "bot-list-item-preview is-approval" : "bot-list-item-preview"
                }
              >
                {preview}
              </p>
              <div className="bot-list-item-badges">
                {hasApproval ? (
                  <Badge tone="warning" size="sm">
                    {bot.pendingApprovalCount}
                  </Badge>
                ) : (
                  bot.activeRoutineCount > 0 && (
                    <Badge tone="neutral" size="sm">
                      {t("bots.sidebar.activeRoutines", { count: bot.activeRoutineCount })}
                    </Badge>
                  )
                )}
                {bot.unreadCount > 0 && (
                  <Badge tone="info" size="sm">
                    {bot.unreadCount > 99 ? "99+" : bot.unreadCount}
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </Button>
      </div>
    );
  };

  const renderPinnedTile = (bot: BotItem) => {
    const selected = activeView === "chat" && bot.id === selectedBotId;
    const isBusy = bot.computerState === "working" || bot.computerState === "waking";
    const hasApproval = bot.pendingApprovalCount > 0;
    const rawPreview = hasApproval
      ? t("bots.sidebar.awaitingApproval")
      : bot.computerState === "working"
        ? humanizeBotActivity(bot.computerDetail, "working") || t("bots.sidebar.working")
        : bot.lastPreview || bot.tagline || t("bots.sidebar.defaultPreview");
    const tooltip = `${bot.name} · ${stripMarkdown(rawPreview).replace(/\s+/g, " ").trim()}`;
    return (
      <div
        key={bot.id}
        className={hasApproval ? "bot-pinned-tile-wrap is-approval" : "bot-pinned-tile-wrap"}
      >
        <Button
          type="button"
          variant="row"
          size="auto"
          active={selected}
          role="option"
          aria-selected={selected}
          title={tooltip}
          data-testid={`bot-row-${bot.id}`}
          className="w-full"
          onClick={() => onSelectBot(bot.id)}
        >
          <span className="bot-pinned-tile-inner">
            <span className="bot-list-avatar-wrap">
              <BotMascot
                shape={bot.avatarShape}
                color={bot.avatarColor}
                size={38}
                animated={isBusy}
              />
              {hasApproval ? (
                <span className="bot-pinned-approval-badge" aria-hidden="true">
                  {bot.pendingApprovalCount > 9 ? "9+" : bot.pendingApprovalCount}
                </span>
              ) : isBusy ? (
                <span className="bot-status-dot is-working" aria-hidden="true" />
              ) : bot.activeRoutineCount > 0 ? (
                <span className="bot-status-dot is-routine" aria-hidden="true" />
              ) : null}
            </span>
            <span className="bot-pinned-tile-name">{bot.name}</span>
          </span>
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
        // 单行 44px 底栏（左账号头像+名 / 右连接服务按钮），严格贴合 NavigationSidebar .sidebar-footer 高度，绝不遮挡列表末项。
        <div className="bot-sidebar-footer">
          <div className="bot-sidebar-account-slot">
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
              {signedIn && user ? (
                <span className="bot-sidebar-avatar" aria-hidden="true">
                  {userInitial(user)}
                </span>
              ) : (
                <User size={14} />
              )}
              <span className="bot-sidebar-footer-label">{accountLabel}</span>
            </Button>
          </div>
          {signedIn && (
            <div className="bot-sidebar-services-slot">
              <Button
                type="button"
                variant={activeView === "services" ? "secondary" : "surface"}
                size="sm"
                title={servicesTitle}
                onClick={onOpenServices}
                data-testid="bot-services-nav-btn"
              >
                {dtDotClass ? (
                  <span className={dtDotClass} aria-hidden="true" />
                ) : (
                  <Plug size={13} />
                )}
                <span>{t("bots.sidebar.services")}</span>
              </Button>
            </div>
          )}
        </div>
      }
    >
      <div className="bot-sidebar-body">
        <div className="sidebar-workspace-header">
          <strong>{t("bots.title")}</strong>
          {signedIn && (
            <div className="bot-sidebar-header-actions">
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

        {signedIn && searchOpen && (
          <div className="bot-sidebar-search">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("bots.searchPlaceholder")}
              autoFocus
            />
          </div>
        )}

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
              variant={activeView === "inbox" ? "secondary" : "ghost"}
              size="sm"
              align="start"
              className="w-full"
              onClick={onOpenInbox}
              data-testid="bot-inbox-nav-btn"
            >
              {pendingApprovalTotal > 0 ? (
                <Inbox size={14} className="bot-sidebar-inbox-icon is-hot" />
              ) : (
                <CheckCircle2 size={14} className="bot-sidebar-inbox-icon is-quiet" />
              )}
              <span className="bot-sidebar-inbox-label">
                {pendingApprovalTotal > 0 ? t("bots.inbox.navLabel") : t("bots.inbox.navQuiet")}
              </span>
              {pendingApprovalTotal > 0 && (
                <Badge tone="warning" size="sm">
                  {pendingApprovalTotal > 99 ? "99+" : pendingApprovalTotal}
                </Badge>
              )}
            </Button>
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

        {signedIn && showGroups && pinnedActiveBots.length > 0 && (
          <div className="bot-pinned-section" data-testid="bot-pinned-section">
            <div className="bot-roster-group-label" data-testid="bot-roster-group-active">
              <span>{t("bots.sidebar.groupActive")}</span>
              <span>{roster.active.length}</span>
            </div>
            <div
              className="bot-pinned-grid"
              role="listbox"
              aria-label={t("bots.sidebar.groupActive")}
              data-testid="bot-pinned-grid"
            >
              {pinnedActiveBots.map(renderPinnedTile)}
            </div>
          </div>
        )}

        <div
          ref={listRef}
          className="bot-list scrollbar-on-hover"
          role="listbox"
          aria-label={t("bots.navigation.label")}
          data-fade-top={fadeEdges.top ? "" : undefined}
          data-fade-bottom={fadeEdges.bottom ? "" : undefined}
          onScroll={updateScrollFades}
        >
          {!statusReady && !gatewayStatus ? null : !signedIn ? (
            <div className="bot-list-empty">
              <p className="bot-list-empty-hint">{t("bots.auth.subtitle")}</p>
            </div>
          ) : !botsReady && bots.length === 0 ? null : filtered.length === 0 ? (
            <div className="bot-list-empty">
              <p className="bot-list-empty-title">{t("bots.emptyList")}</p>
            </div>
          ) : showGroups ? (
            <>
              {overflowActiveBots.map(renderBotRow)}
              <div className="bot-roster-group-label" data-testid="bot-roster-group-standby">
                <span>{t("bots.sidebar.groupStandby")}</span>
                <span>{roster.standby.length}</span>
              </div>
              {roster.standby.map(renderBotRow)}
            </>
          ) : (
            [...roster.active, ...roster.standby].map(renderBotRow)
          )}
        </div>
      </div>
    </NavigationSidebar>
  );
}
