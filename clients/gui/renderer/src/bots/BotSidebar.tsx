import React, { useMemo, useState } from "react";
import { AlertCircle, Plug, Plus, Search, User, X } from "lucide-react";
import { Badge } from "@areal/ui";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotMascot } from "./BotMascot.js";
import { stripMarkdown } from "./botReconcile.js";
import {
  formatRelativeTime,
  type BotItem,
  type BotWorkspaceView,
  type DingTalkConnectorState,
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
  user,
  gatewayStatus,
  dingTalk,
  bots,
  selectedBotId,
  activeView,
  onSelectBot,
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
  user: BotUser | null;
  gatewayStatus: BotGatewayStatus | null;
  dingTalk: DingTalkConnectorState;
  bots: BotItem[];
  selectedBotId: string | null;
  activeView: BotWorkspaceView;
  onSelectBot: (id: string) => void;
  onCreate: () => void;
  onOpenServices: () => void;
  onOpenAccount: () => void;
  onReconnectStream: () => void;
}) {
  const { t, locale } = useI18n();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");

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

  const streamPhase = gatewayStatus?.streamState.phase ?? "disconnected";
  const dtDotClass =
    dingTalk.status === "connected"
      ? "bot-sidebar-dot is-ok"
      : dingTalk.status === "pending_auth" || dingTalk.status === "expired"
        ? "bot-sidebar-dot is-warn"
        : null;
  const servicesTitle =
    dingTalk.status === "connected"
      ? `${t("bots.sidebar.services")} · 钉钉已连接`
      : dingTalk.status === "pending_auth"
        ? `${t("bots.sidebar.services")} · 钉钉待确认`
        : t("bots.sidebar.services");
  const accountLabel =
    signedIn && user ? user.displayName || user.username : t("bots.sidebar.account");

  return (
    <NavigationSidebar
      chrome={chrome ?? null}
      rail={rail}
      width={width}
      onWidthChange={onWidthChange}
      aria-label={t("bots.navigation.label")}
      className="bot-sidebar"
      footer={
        // 方案 A：单行 44px 底栏（左账号头像+名 / 右连接服务按钮），严格贴合 NavigationSidebar .sidebar-footer 高度，绝不遮挡列表末项。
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

        <div className="bot-list" role="listbox" aria-label={t("bots.navigation.label")}>
          {!signedIn ? (
            <div className="bot-list-empty">
              <p className="bot-list-empty-hint">{t("bots.auth.subtitle")}</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="bot-list-empty">
              <p className="bot-list-empty-title">{t("bots.emptyList")}</p>
            </div>
          ) : (
            filtered.map((bot) => {
              const selected = activeView === "chat" && bot.id === selectedBotId;
              const isBusy = bot.computerState === "working" || bot.computerState === "waking";
              const hasApproval = bot.pendingApprovalCount > 0;
              const rawPreview = hasApproval
                ? t("bots.sidebar.awaitingApproval")
                : bot.computerState === "working"
                  ? bot.computerDetail || t("bots.sidebar.working")
                  : bot.lastPreview || bot.tagline || t("bots.sidebar.defaultPreview");
              const preview = hasApproval
                ? rawPreview
                : stripMarkdown(rawPreview).replace(/\s+/g, " ").trim();
              const time = formatRelativeTime(bot.updatedAt, locale);
              return (
                <div
                  key={bot.id}
                  className={hasApproval ? "bot-row-wrap is-approval" : "bot-row-wrap"}
                >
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
                        size={36}
                        animated={isBusy}
                      />
                      {isBusy && <span className="bot-status-dot is-working" aria-hidden="true" />}
                    </div>
                    <div className="bot-list-item-main">
                      <div className="bot-list-item-top">
                        <span className="bot-list-item-name">{bot.name}</span>
                        {time && <span className="bot-list-item-time">{time}</span>}
                      </div>
                      <div className="bot-list-item-bottom">
                        <p
                          className={
                            hasApproval
                              ? "bot-list-item-preview is-approval"
                              : "bot-list-item-preview"
                          }
                        >
                          {preview}
                        </p>
                        <div className="bot-list-item-badges">
                          {bot.activeRoutineCount > 0 && (
                            <Badge tone="neutral" size="sm">
                              {t("bots.sidebar.activeRoutines", { count: bot.activeRoutineCount })}
                            </Badge>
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
            })
          )}
        </div>
      </div>
    </NavigationSidebar>
  );
}
