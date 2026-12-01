import React, { useMemo, useState } from "react";
import { ArrowRight, ChevronLeft, RefreshCw } from "lucide-react";
import { EmptyState, Spinner } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotApprovalCard } from "./BotCards.js";
import { BotMascot } from "./BotMascot.js";
import {
  collectApprovalInboxCategories,
  filterApprovalInboxItems,
  type ApprovalInboxCategory,
  type BotApprovalInboxItem,
} from "./botApprovalStore.js";
import type { ApprovalScope } from "./botTypes.js";

export function BotApprovalInbox({
  items,
  totalPending,
  hydrating,
  resolvingApproval,
  hasAnyBot,
  onMobileBack,
  onRefresh,
  onSelectBot,
  onBackToChat,
  onResolveApproval,
}: {
  items: BotApprovalInboxItem[];
  totalPending: number;
  hydrating: boolean;
  resolvingApproval: Record<string, boolean>;
  hasAnyBot: boolean;
  onMobileBack?: () => void;
  onRefresh: () => void;
  onSelectBot: (botId: string) => void;
  onBackToChat: () => void;
  onResolveApproval: (
    botId: string,
    approvalId: string,
    decision: "approved" | "rejected",
    note: string,
    scope: ApprovalScope,
    editedAction?: string,
  ) => void;
}) {
  const { t } = useI18n();
  const [category, setCategory] = useState<ApprovalInboxCategory>("all");

  const categoryChips = useMemo(() => collectApprovalInboxCategories(items), [items]);

  const filtered = useMemo(() => filterApprovalInboxItems(items, category), [category, items]);

  return (
    <div className="bot-subpage bot-subpage-quiet" data-testid="bot-approval-inbox">
      <div className="bot-subpage-body bot-inbox-col">
        <header className="bot-inbox-head">
          <div className="bot-inbox-title-row">
            {onMobileBack && (
              <span className="bot-mobile-back-btn">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("bots.mobile.backToList")}
                  onClick={onMobileBack}
                  data-testid="bot-mobile-back-inbox"
                >
                  <ChevronLeft size={15} />
                  <span>{t("bots.mobile.backToList")}</span>
                </Button>
              </span>
            )}
            <h1>{t("bots.inbox.title")}</h1>
          </div>

          <div className="bot-subpage-header-actions">
            {items.length > 0 && (
              <div className="bot-inbox-filters" role="group" aria-label={t("bots.inbox.title")}>
                <Button
                  type="button"
                  size="chip"
                  shape="pill"
                  variant={category === "all" ? "secondary" : "ghost"}
                  onClick={() => setCategory("all")}
                  data-testid="bot-inbox-filter-all"
                >
                  {t("bots.inbox.filterAll", { count: items.length })}
                </Button>
                {categoryChips.map((chip) => (
                  <Button
                    key={chip.key}
                    type="button"
                    size="chip"
                    shape="pill"
                    variant={category === chip.key ? "secondary" : "ghost"}
                    onClick={() => setCategory(chip.key)}
                    data-testid={`bot-inbox-filter-${chip.key}`}
                  >
                    {chip.label}（{chip.count}）
                  </Button>
                ))}
              </div>
            )}

            <Button
              type="button"
              variant="ghost-subtle"
              size="icon-sm"
              disabled={hydrating}
              aria-label={t("bots.inbox.refresh")}
              title={t("bots.inbox.refresh")}
              onClick={onRefresh}
              data-testid="bot-inbox-refresh"
            >
              <RefreshCw size={13} />
            </Button>
          </div>
        </header>

        {hydrating && items.length === 0 ? (
          <div className="bot-inbox-loading" role="status">
            <Spinner />
            <span>{t("bots.inbox.loading")}</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="bot-inbox-empty">
            <EmptyState
              icon={<BotMascot shape="mint" color="#10B981" size={44} mood="done" />}
              title={
                totalPending > 0 ? t("bots.inbox.filterEmptyTitle") : t("bots.inbox.emptyTitle")
              }
              description={
                totalPending > 0 ? t("bots.inbox.filterEmptyDesc") : t("bots.inbox.emptyDesc")
              }
              action={
                totalPending > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    shape="pill"
                    onClick={() => setCategory("all")}
                  >
                    {t("bots.inbox.showAll")}
                  </Button>
                ) : hasAnyBot ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    shape="pill"
                    onClick={onBackToChat}
                  >
                    {t("bots.inbox.backToChat")}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            <div className="bot-inbox-list">
              {filtered.map((item) => (
                <div
                  key={item.approval.id}
                  className={item.isHighRisk ? "bot-inbox-entry is-danger" : "bot-inbox-entry"}
                  data-testid={`bot-inbox-item-${item.approval.id}`}
                >
                  <div className="bot-inbox-entry-head">
                    <div className="bot-inbox-origin">
                      <BotMascot
                        shape={item.avatarShape}
                        color={item.avatarColor}
                        size={22}
                        mood="pending"
                      />
                      <strong>{item.botName}</strong>
                      {item.providerLabel && (
                        <span className="bot-inbox-origin-tag">· {item.providerLabel}</span>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="ghost-subtle"
                      size="chip"
                      onClick={() => onSelectBot(item.botId)}
                      data-testid={`bot-inbox-open-chat-${item.approval.id}`}
                    >
                      {t("bots.inbox.openChat")}
                      <ArrowRight size={12} />
                    </Button>
                  </div>

                  <BotApprovalCard
                    approval={item.approval}
                    fallbackTimeMs={item.messageCreatedAt}
                    resolving={Boolean(resolvingApproval[item.approval.id])}
                    onResolve={(decision, note, scope, edited) =>
                      onResolveApproval(item.botId, item.approval.id, decision, note, scope, edited)
                    }
                  />
                </div>
              ))}
            </div>
            <p className="bot-inbox-quiet-foot">{t("bots.inbox.subtitle")}</p>
          </>
        )}
      </div>
    </div>
  );
}
