import React, { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Maximize2,
  Quote,
  RefreshCw,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Badge, FeedbackNotice, Spinner } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { MessageResponse } from "../components/ai-elements/message.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotMascot } from "./BotMascot.js";
import { BotApprovalCard, BotPromptCardView, BotSurfaceCardView } from "./BotCards.js";
import { foldMessageText, shouldShowTimeDivider, stripMarkdown } from "./botReconcile.js";
import {
  computerFriendlyBanner,
  formatMessageTime,
  type ApprovalScope,
  type BotActivityState,
  type BotInspectorTab,
  type BotItem,
  type BotMessage,
  type BotSendOutcome,
  type BotUnknownSubmission,
  type ReceiptChip,
  type StepSummary,
  type StreamingDraft,
} from "./botTypes.js";

const STARTER_PROMPTS = [
  "帮我后台深度调研一个主题，做好后把精炼结论发给我",
  "帮我持续盯着一件事，没变化保持安静，有进展立刻提醒",
  "先记住我的偏好：结论先行、不超过 3 条要点",
];

function StepsDisclosure({ steps }: { steps: StepSummary[] }) {
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;
  return (
    <div className="bot-steps-disclosure">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Wrench size={12} />
        <span>执行过程（{steps.length} 步）</span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </Button>
      {open && (
        <ul className="bot-activity-list">
          {steps.map((step, idx) => (
            <li key={`${step.label}-${idx}`} className={`bot-activity-item is-${step.status}`}>
              <span className="bot-activity-dot" aria-hidden="true" />
              <span className="bot-activity-label">{step.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function receiptTargetTab(kind: ReceiptChip["kind"]): BotInspectorTab {
  return kind === "routine" || kind === "async_task" ? "routines" : "library";
}

export function BotMessages({
  bot,
  messages,
  streaming,
  activity,
  unknownSubmission,
  reconciling,
  resolvingApproval,
  answeringPrompt,
  onStarterPrompt,
  onRefreshMessages,
  onRecoverUnknown,
  onDismissUnknown,
  onQuote,
  onSendReply,
  onOpenExternal,
  onResolveApproval,
  onAnswerPrompt,
  onOpenInspectorTab,
}: {
  bot: BotItem;
  messages: BotMessage[];
  streaming: StreamingDraft | null;
  activity: BotActivityState | null;
  unknownSubmission: BotUnknownSubmission | null;
  reconciling: boolean;
  resolvingApproval: Record<string, boolean>;
  answeringPrompt: Record<string, boolean>;
  onStarterPrompt: (text: string) => void;
  onRefreshMessages: () => void;
  onRecoverUnknown: () => void;
  onDismissUnknown: () => void;
  onQuote: (text: string) => void;
  onSendReply: (text: string) => Promise<BotSendOutcome>;
  onOpenExternal?: (url: string) => Promise<void> | void;
  onResolveApproval: (
    approvalId: string,
    decision: "approved" | "rejected",
    note: string,
    scope: ApprovalScope,
    editedAction?: string,
  ) => void;
  onAnswerPrompt: (
    promptId: string,
    opts: {
      status?: "answered" | "dismissed";
      selectedKey?: string;
      selectedLabel?: string;
      customText?: string;
    },
  ) => void;
  onOpenInspectorTab: (tab: BotInspectorTab) => void;
}) {
  const { t, locale } = useI18n();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [expandedMsgs, setExpandedMsgs] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [readerMsg, setReaderMsg] = useState<BotMessage | null>(null);

  const lastStreamLen = streaming?.text.length ?? 0;

  // 切换 Bot 时重置吸附底部状态
  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [bot.id]);

  // 仅当用户当前位于底部附近时跟随流式增量滚动，避免把正在回看历史的读者强行拽回底部。
  useEffect(() => {
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, lastStreamLen, activity?.label]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 80;
    stickToBottomRef.current = nearBottom;
    setShowJumpToLatest(!nearBottom);
  };

  const jumpToLatest = () => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  };

  const copyText = (msgId: string, raw: string, plain: boolean) => {
    const out = plain ? stripMarkdown(raw) : raw;
    void navigator.clipboard?.writeText(out).then(() => {
      setCopiedId(msgId);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === msgId ? null : cur));
      }, 1500);
    });
  };

  const coldBanner = computerFriendlyBanner(bot, locale);

  return (
    <div
      ref={scrollContainerRef}
      className="bot-messages-scroll"
      data-testid="bot-messages"
      onScroll={handleScroll}
    >
      <div className="bot-messages-column">
        {coldBanner && (
          <div className="bot-banner is-info" role="status">
            <Spinner />
            <span>{coldBanner}</span>
          </div>
        )}

        {unknownSubmission && (
          <FeedbackNotice
            tone="warning"
            message={unknownSubmission.notice}
            actions={
              <div className="bot-card-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={reconciling}
                  onClick={onRefreshMessages}
                  data-testid="bot-reconcile-btn"
                >
                  <RefreshCw size={13} />
                  {t("bots.chat.refreshMessages")}
                </Button>
                {unknownSubmission.verifiedAbsent && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      onClick={onRecoverUnknown}
                      data-testid="bot-recover-unknown-btn"
                    >
                      恢复草稿重试
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={onDismissUnknown}
                      data-testid="bot-dismiss-unknown-btn"
                    >
                      忽略提示
                    </Button>
                  </>
                )}
              </div>
            }
          />
        )}

        {messages.length === 0 && !streaming && !activity?.active ? (
          <div className="bot-chat-welcome">
            <BotMascot shape={bot.avatarShape} color={bot.avatarColor} size={56} />
            <h2>{bot.name}</h2>
            {bot.tagline && <p className="bot-chat-welcome-desc">{bot.tagline}</p>}
            <div className="bot-starter-grid">
              {STARTER_PROMPTS.map((prompt, idx) => (
                <Button
                  key={idx}
                  type="button"
                  variant="surface"
                  size="auto"
                  align="start"
                  className="w-full gap-2"
                  onClick={() => onStarterPrompt(prompt)}
                >
                  <Sparkles size={13} />
                  <span>{prompt}</span>
                </Button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const prevMs = idx > 0 ? messages[idx - 1]?.createdAt : undefined;
            const showDivider = shouldShowTimeDivider(prevMs, msg.createdAt);
            const fold =
              msg.role === "assistant" && msg.content
                ? foldMessageText(msg.content)
                : { folded: false, preview: msg.content };
            const isExpanded = Boolean(expandedMsgs[msg.id]);
            const renderedContent = fold.folded && !isExpanded ? fold.preview : msg.content;

            return (
              <React.Fragment key={msg.id}>
                {showDivider && (
                  <div className="bot-time-divider">
                    <span>{formatMessageTime(msg.createdAt, locale)}</span>
                  </div>
                )}

                {msg.role === "system" ? (
                  <div className="bot-system-pill" data-testid={`bot-msg-${msg.id}`}>
                    <span>{msg.content}</span>
                  </div>
                ) : msg.role === "user" ? (
                  <div className="bot-msg-row is-user" data-testid={`bot-msg-${msg.id}`}>
                    <div className="bot-user-bubble">
                      <p className="bot-user-text">{msg.content}</p>
                      {msg.localPending && (
                        <span className="bot-user-pending">
                          {unknownSubmission && unknownSubmission.clientMsgId === msg.clientMsgId
                            ? "待核对…"
                            : "发送中…"}
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="bot-msg-row is-assistant" data-testid={`bot-msg-${msg.id}`}>
                    {msg.kind === "bg_report" && (
                      <div className="bot-msg-kind-tag">
                        <Badge tone="info">后台进展简报</Badge>
                      </div>
                    )}
                    {msg.kind === "inbound" && (
                      <div className="bot-msg-kind-tag">
                        <Badge tone="info">外部协同消息</Badge>
                      </div>
                    )}

                    {msg.steps && msg.steps.length > 0 && <StepsDisclosure steps={msg.steps} />}

                    {renderedContent && (
                      <div className="bot-assistant-prose">
                        <MessageResponse>{renderedContent}</MessageResponse>
                      </div>
                    )}

                    {fold.folded && (
                      <div className="bot-fold-controls">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setExpandedMsgs((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                          }
                        >
                          {isExpanded ? t("bots.chat.collapse") : t("bots.chat.expand")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setReaderMsg(msg)}
                        >
                          <Maximize2 size={12} />
                          {t("bots.chat.fullscreen")}
                        </Button>
                      </div>
                    )}

                    {msg.receipts && msg.receipts.length > 0 && (
                      <div className="bot-receipt-chips">
                        {msg.receipts.map((chip, cIdx) => (
                          <Button
                            key={`${chip.kind}-${cIdx}`}
                            type="button"
                            variant="surface"
                            size="chip"
                            onClick={() => onOpenInspectorTab(receiptTargetTab(chip.kind))}
                          >
                            <FileText size={11} />
                            <span>{chip.label}</span>
                          </Button>
                        ))}
                      </div>
                    )}

                    {msg.approval && (
                      <BotApprovalCard
                        approval={msg.approval}
                        fallbackTimeMs={msg.createdAt}
                        resolving={Boolean(resolvingApproval[msg.approval.id])}
                        onResolve={(decision, note, scope, edited) =>
                          onResolveApproval(msg.approval!.id, decision, note, scope, edited)
                        }
                      />
                    )}

                    {msg.prompt && (
                      <BotPromptCardView
                        prompt={msg.prompt}
                        answering={Boolean(answeringPrompt[msg.prompt.id])}
                        onAnswer={(opts) => onAnswerPrompt(msg.prompt!.id, opts)}
                      />
                    )}

                    {msg.card && (
                      <BotSurfaceCardView
                        card={msg.card}
                        fallbackTimeMs={msg.createdAt}
                        disabled={Boolean(unknownSubmission && !unknownSubmission.verifiedAbsent)}
                        onSendReply={onSendReply}
                        onOpenExternal={onOpenExternal}
                      />
                    )}

                    {msg.content && (
                      <div className="bot-assistant-actions">
                        <Button
                          type="button"
                          variant="ghost-subtle"
                          size="icon-sm"
                          aria-label={t("bots.chat.copy")}
                          title={t("bots.chat.copy")}
                          onClick={() => copyText(msg.id, msg.content, false)}
                        >
                          {copiedId === msg.id ? <Check size={13} /> : <Copy size={13} />}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost-subtle"
                          size="icon-sm"
                          aria-label={t("bots.chat.copyPlain")}
                          title={t("bots.chat.copyPlain")}
                          onClick={() => copyText(`${msg.id}-plain`, msg.content, true)}
                        >
                          <FileText size={13} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost-subtle"
                          size="icon-sm"
                          aria-label={t("bots.chat.quote")}
                          title={t("bots.chat.quote")}
                          onClick={() => onQuote(msg.content)}
                        >
                          <Quote size={13} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost-subtle"
                          size="icon-sm"
                          aria-label={t("bots.chat.fullscreen")}
                          title={t("bots.chat.fullscreen")}
                          onClick={() => setReaderMsg(msg)}
                        >
                          <Maximize2 size={13} />
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </React.Fragment>
            );
          })
        )}

        {streaming && (
          <div className="bot-msg-row is-assistant is-streaming" data-testid="bot-streaming-draft">
            {streaming.steps.length > 0 && <StepsDisclosure steps={streaming.steps} />}
            {streaming.text && (
              <div className="bot-assistant-prose">
                <MessageResponse>{streaming.text}</MessageResponse>
              </div>
            )}
          </div>
        )}

        {activity?.active && (
          <div className="bot-live-activity" role="status" data-testid="bot-live-activity">
            <Spinner />
            <span>{activity.label || "正在处理…"}</span>
          </div>
        )}

        {showJumpToLatest && (
          <div className="bot-card-actions">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={jumpToLatest}
              data-testid="bot-jump-latest-btn"
            >
              <ArrowDown size={13} />
              回到底部
            </Button>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      <Dialog open={Boolean(readerMsg)} onOpenChange={(open) => !open && setReaderMsg(null)}>
        <DialogContent data-testid="bot-fullscreen-reader">
          <DialogHeader>
            <DialogTitle>{bot.name}</DialogTitle>
          </DialogHeader>
          <div className="bot-reader-body">
            {readerMsg && <MessageResponse>{readerMsg.content}</MessageResponse>}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
