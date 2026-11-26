import React, { useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, RefreshCw } from "lucide-react";
import { Badge, EmptyState, Spinner } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotApprovalCard } from "./BotCards.js";
import { BotMascot } from "./BotMascot.js";
import {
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

  const counts = useMemo(() => {
    let dingtalk = 0;
    let device = 0;
    for (const item of items) {
      if (item.category === "dingtalk") dingtalk += 1;
      else if (item.category === "device") device += 1;
    }
    return { all: items.length, dingtalk, device };
  }, [items]);

  const filtered = useMemo(() => filterApprovalInboxItems(items, category), [category, items]);

  return (
    <div className="bot-subpage" data-testid="bot-approval-inbox">
      <header className="bot-subpage-header">
        <div className="bot-subpage-header-copy">
          <div className="bot-inbox-title-row">
            <h1>{t("bots.inbox.title")}</h1>
            {totalPending > 0 && <Badge tone="warning">{totalPending}</Badge>}
          </div>
          <p>{t("bots.inbox.subtitle")}</p>
        </div>

        <div className="bot-subpage-header-actions">
          {items.length > 0 && (
            <div className="bot-inbox-filters" role="group" aria-label={t("bots.inbox.title")}>
              <Button
                type="button"
                size="chip"
                variant={category === "all" ? "secondary" : "ghost"}
                onClick={() => setCategory("all")}
                data-testid="bot-inbox-filter-all"
              >
                {t("bots.inbox.filterAll", { count: counts.all })}
              </Button>
              {counts.dingtalk > 0 && (
                <Button
                  type="button"
                  size="chip"
                  variant={category === "dingtalk" ? "secondary" : "ghost"}
                  onClick={() => setCategory("dingtalk")}
                  data-testid="bot-inbox-filter-dingtalk"
                >
                  {t("bots.inbox.filterDingtalk", { count: counts.dingtalk })}
                </Button>
              )}
              {counts.device > 0 && (
                <Button
                  type="button"
                  size="chip"
                  variant={category === "device" ? "secondary" : "ghost"}
                  onClick={() => setCategory("device")}
                  data-testid="bot-inbox-filter-device"
                >
                  {t("bots.inbox.filterDevice", { count: counts.device })}
                </Button>
              )}
            </div>
          )}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={hydrating}
            onClick={onRefresh}
            data-testid="bot-inbox-refresh"
          >
            <RefreshCw size={13} />
            {t("bots.inbox.refresh")}
          </Button>
        </div>
      </header>

      <div className="bot-subpage-body">
        {hydrating && items.length === 0 ? (
          <div className="bot-inbox-loading" role="status">
            <Spinner />
            <span>{t("bots.inbox.loading")}</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="bot-inbox-empty">
            <EmptyState
              icon={<CheckCircle2 size={28} />}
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
                    onClick={() => setCategory("all")}
                  >
                    {t("bots.inbox.showAll")}
                  </Button>
                ) : hasAnyBot ? (
                  <Button type="button" variant="outline" size="sm" onClick={onBackToChat}>
                    {t("bots.inbox.backToChat")}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="bot-inbox-list">
            {filtered.map((item) => (
              <div
                key={item.approval.id}
                className="bot-inbox-entry"
                data-testid={`bot-inbox-item-${item.approval.id}`}
              >
                <div className="bot-inbox-entry-head">
                  <div className="bot-inbox-origin">
                    <BotMascot shape={item.avatarShape} color={item.avatarColor} size={22} />
                    <strong>{item.botName}</strong>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onSelectBot(item.botId)}
                    data-testid={`bot-inbox-open-chat-${item.approval.id}`}
                  >
                    {t("bots.inbox.openChat")}
                    <ArrowRight size={13} />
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
        )}
      </div>
    </div>
  );
}
