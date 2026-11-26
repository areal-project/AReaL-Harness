import React, { useMemo, useState } from "react";
import { AlertCircle, Plug, Plus, Search, User, X } from "lucide-react";
import { Badge } from "@areal/ui";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotMascot } from "./BotMascot.js";
import {
  formatRelativeTime,
  type BotItem,
  type BotWorkspaceView,
  type DingTalkConnectorState,
} from "./botTypes.js";
import type { BotGatewayStatus, BotUser } from "../host-bots.js";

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
  const dtTone =
    dingTalk.status === "connected"
      ? "success"
      : dingTalk.status === "pending_auth" || dingTalk.status === "expired"
        ? "warning"
        : null;

  return (
    <NavigationSidebar
      chrome={chrome ?? null}
      rail={rail}
      width={width}
      onWidthChange={onWidthChange}
      aria-label={t("bots.navigation.label")}
      className="bot-sidebar"
      footer={
        <div className="bot-sidebar-footer">
          {signedIn && streamPhase === "error" && (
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
          )}
          {signedIn && (
            <Button
              type="button"
              variant={activeView === "services" ? "secondary" : "surface"}
              size="sm"
              align="start"
              className="w-full"
              onClick={onOpenServices}
              data-testid="bot-services-nav-btn"
            >
              <Plug size={14} />
              <span className="bot-sidebar-footer-label">{t("bots.sidebar.services")}</span>
              {dtTone && (
                <Badge tone={dtTone} size="sm">
                  {dingTalk.status === "connected" ? "钉钉" : "待确认"}
                </Badge>
              )}
            </Button>
          )}
          <Button
            type="button"
            variant={activeView === "account" ? "secondary" : "surface"}
            size="sm"
            align="start"
            className="w-full"
            onClick={onOpenAccount}
            data-testid="bot-account-nav-btn"
          >
            <User size={14} />
            <span className="bot-sidebar-footer-label">
              {signedIn && user ? user.displayName || user.username : t("bots.sidebar.account")}
            </span>
          </Button>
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
              const preview = hasApproval
                ? t("bots.sidebar.awaitingApproval")
                : bot.computerState === "working"
                  ? bot.computerDetail || t("bots.sidebar.working")
                  : bot.lastPreview || bot.tagline || t("bots.sidebar.defaultPreview");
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
