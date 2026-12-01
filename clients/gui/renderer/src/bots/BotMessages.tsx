import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Quote,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { HoverActions, Spinner } from "@areal/ui";
import {
  ActivityRow,
  ActivityRowButton,
  ActivityRowChevron,
  ActivityRowStatus,
  ActivityRowText,
} from "@areal/ui/compositions";
import { observeResize } from "@areal/ui/observe-resize";
import { Button } from "../components/ui/button.js";
import { MessageResponse } from "../components/ai-elements/message.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { BotMascot } from "./BotMascot.js";
import { BotApprovalCard, BotPromptCardView, BotSurfaceCardView } from "./BotCards.js";
import { foldMessageText, shouldShowTimeDivider, stripMarkdown } from "./botReconcile.js";
import { useBotLiveTimeline, type BotTimelineStore } from "./botTimelineStore.js";
import {
  formatAssistantWaitHint,
  humanizeBotActivity,
  humanizeErrorMessage,
  humanizeStepLabel,
} from "./botUserCopy.js";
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

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const STARTER_PROMPTS = [
  "帮我后台深度调研一个主题，做好后把精炼结论发给我",
  "帮我持续盯着一件事，没变化保持安静，有进展立刻提醒",
  "先记住我的偏好：结论先行、不超过 3 条要点",
];

function StepsDisclosure({
  steps,
  compact = false,
  defaultOpen = false,
}: {
  steps: StepSummary[];
  compact?: boolean;
  defaultOpen?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  if (steps.length === 0) return null;
  const hasRunning = steps.some((step) => step.status === "running");
  const failedCount = steps.filter((step) => step.status === "error").length;
  const doneCount = steps.filter((step) => step.status === "done").length;
  const label = hasRunning
    ? `正在执行（${Math.min(steps.length, doneCount + 1)} / ${steps.length} 步）`
    : `${steps.length} 步过程`;
  return (
    <div
      className={compact ? "bot-steps-disclosure is-compact" : "bot-steps-disclosure"}
      data-testid="bot-steps-disclosure"
    >
      <ActivityRowButton aria-expanded={open} onClick={() => setOpen((prev) => !prev)}>
        <ActivityRowText
          action={label}
          detail={failedCount > 0 ? `${failedCount} 步失败` : undefined}
          running={hasRunning}
        />
        <ActivityRowChevron open={open} />
      </ActivityRowButton>
      {open && (
        <div className="bot-steps-list">
          {steps.map((step, idx) => (
            <ActivityRow key={`${step.label}-${idx}`}>
              <ActivityRowText
                action={humanizeStepLabel(step.label) || step.label}
                running={step.status === "running"}
              />
              {step.status === "error" && (
                <ActivityRowStatus tone="failed">
                  {t("bots.messagesExtra.stepFailed")}
                </ActivityRowStatus>
              )}
              {step.status === "running" && (
                <ActivityRowStatus>{t("bots.messagesExtra.stepRunning")}</ActivityRowStatus>
              )}
            </ActivityRow>
          ))}
        </div>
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
  timelineStore,
  streaming: streamingProp,
  activity: activityProp,
  unknownSubmission,
  reconciling,
  resolvingApproval,
  answeringPrompt,
  streamDisconnected = false,
  expiredService = null,
  steeredMsgIds,
  onReconnectStream,
  onReauthExpiredService,
  onDismissExpiredService,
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
  timelineStore?: BotTimelineStore;
  streaming?: StreamingDraft | null;
  activity?: BotActivityState | null;
  unknownSubmission: BotUnknownSubmission | null;
  reconciling: boolean;
  resolvingApproval: Record<string, boolean>;
  answeringPrompt: Record<string, boolean>;
  streamDisconnected?: boolean;
  expiredService?: { provider: string; label: string } | null;
  steeredMsgIds?: ReadonlySet<string>;
  onReconnectStream?: () => void;
  onReauthExpiredService?: (provider: string) => void;
  onDismissExpiredService?: (provider: string) => void;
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
  const live = useBotLiveTimeline(timelineStore, bot.id);
  const streaming = streamingProp !== undefined ? streamingProp : live.streaming;
  const activity = activityProp !== undefined ? activityProp : live.activity;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contentColumnRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const initialPlacedBotRef = useRef<string | null>(null);
  const initialPlacementTsRef = useRef(0);
  const isLiveStreamingRef = useRef(false);
  const seenIdsByBotRef = useRef<Map<string, Set<string>>>(new Map());
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [expandedMsgs, setExpandedMsgs] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [waitElapsedSec, setWaitElapsedSec] = useState(0);
  const waitAnchorMsRef = useRef<number | null>(null);
  const initialActivityAtRef = useRef<number | undefined>(activity?.at);
  initialActivityAtRef.current = activity?.at;

  const activityActive = Boolean(activity?.active);
  useEffect(() => {
    if (!activityActive) {
      waitAnchorMsRef.current = null;
      setWaitElapsedSec(0);
      return;
    }
    // 锚定到进入活跃态时的起始时间，避免后续阶段更新刷新 activity.at 导致等待计时被重置或回退。
    if (waitAnchorMsRef.current === null) {
      const now = Date.now();
      const candidate = initialActivityAtRef.current;
      waitAnchorMsRef.current = candidate && candidate > 0 ? Math.min(candidate, now) : now;
    }
    const startedAt = waitAnchorMsRef.current;
    const updateElapsed = () => {
      setWaitElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [activityActive, bot.id]);

  // 切换 Bot 时重置等待计时锚点，防止上一个 Bot 的等待时长串到当前 Bot。
  useEffect(() => {
    waitAnchorMsRef.current = null;
    setWaitElapsedSec(0);
  }, [bot.id]);

  const lastStreamLen = streaming?.text.length ?? 0;
  isLiveStreamingRef.current = Boolean(streaming || activity?.active);
  const messagesLenRef = useRef(messages.length);
  messagesLenRef.current = messages.length;

  // 仅对首次加载后新抵达的消息启用轻落位动效，切换 Bot 时保持瞬时稳定不闪烁。
  const arrivingIds = new Set<string>();
  const seenForBot = seenIdsByBotRef.current.get(bot.id);
  if (!seenForBot) {
    if (messages.length > 0) {
      seenIdsByBotRef.current.set(bot.id, new Set(messages.map((m) => m.id)));
    }
  } else {
    for (const m of messages) {
      if (!seenForBot.has(m.id)) {
        arrivingIds.add(m.id);
        seenForBot.add(m.id);
      }
    }
  }

  // 切换 Bot 时重置吸附底部状态；若已有缓存消息，绘制前直接瞬时置底，彻底消除从上到下的滚屏动画。
  useIsomorphicLayoutEffect(() => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const el = scrollContainerRef.current;
    if (el && messagesLenRef.current > 0) {
      el.scrollTop = el.scrollHeight;
      initialPlacedBotRef.current = bot.id;
      initialPlacementTsRef.current = Date.now();
    } else {
      initialPlacedBotRef.current = null;
    }
  }, [bot.id]);

  // 首次加载完某 Bot 的历史消息，或在用户位于底部时有新消息/流式增量到达：同步瞬时贴底，不触发 smooth 动画。
  useIsomorphicLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (initialPlacedBotRef.current !== bot.id && messages.length > 0) {
      el.scrollTop = el.scrollHeight;
      initialPlacedBotRef.current = bot.id;
      initialPlacementTsRef.current = Date.now();
      stickToBottomRef.current = true;
      setShowJumpToLatest(false);
      return;
    }
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [bot.id, messages.length, lastStreamLen, activity?.label]);

  // 仅在刚切入 Bot 后的初次排版期或正在流式输出时随高度补齐贴底，避免用户手动展开步骤/全文时被强拉回底。
  useEffect(() => {
    const col = contentColumnRef.current;
    if (!col) return;
    return observeResize(col, () => {
      const el = scrollContainerRef.current;
      if (!el || !stickToBottomRef.current) return;
      const withinInitialWindow = Date.now() - initialPlacementTsRef.current < 500;
      if (!isLiveStreamingRef.current && !withinInitialWindow) return;
      el.scrollTop = el.scrollHeight;
    });
  }, [bot.id]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    // 尚未完成该 Bot 首次历史落位前，忽略空白占位态产生的滚动事件。
    if (initialPlacedBotRef.current !== bot.id && messages.length === 0) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 80;
    stickToBottomRef.current = nearBottom;
    setShowJumpToLatest(!nearBottom);
  };

  const jumpToLatest = () => {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const el = scrollContainerRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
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
  const showCenteredWaking =
    bot.computerState === "waking" && messages.length === 0 && !streaming && !activity?.active;

  return (
    <div className="bot-messages-stage">
      <div
        ref={scrollContainerRef}
        className="bot-messages-scroll scrollbar-on-hover"
        data-testid="bot-messages"
        onScroll={handleScroll}
      >
        <div ref={contentColumnRef} className="bot-messages-column">
          {coldBanner && !showCenteredWaking && (
            <div className="bot-banner is-info" role="status">
              <Spinner />
              <span>{coldBanner}</span>
            </div>
          )}

          {streamDisconnected && (
            <div
              className="bot-quiet-notice"
              role="status"
              data-testid="bot-ws-disconnected-notice"
            >
              <div className="bot-quiet-notice-row">
                <span className="bot-cap-dot is-error" aria-hidden="true" />
                <strong>{t("bots.resilience.wsDisconnectedTitle")}</strong>
              </div>
              <p className="bot-quiet-notice-desc">{t("bots.resilience.wsDisconnectedHint")}</p>
              {onReconnectStream && (
                <div className="bot-quiet-notice-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    shape="pill"
                    onClick={onReconnectStream}
                    data-testid="bot-ws-reconnect-btn"
                  >
                    <RefreshCw size={12} />
                    {t("bots.resilience.wsReconnectNow")}
                  </Button>
                </div>
              )}
            </div>
          )}

          {expiredService && (
            <div
              className="bot-quiet-notice"
              role="status"
              data-testid="bot-expired-service-notice"
            >
              <div className="bot-quiet-notice-row">
                <span className="bot-cap-dot is-warn" aria-hidden="true" />
                <strong>
                  {t("bots.resilience.serviceExpiredTitle", { service: expiredService.label })}
                </strong>
              </div>
              <p className="bot-quiet-notice-desc">{t("bots.resilience.serviceExpiredDesc")}</p>
              <div className="bot-quiet-notice-actions">
                {onReauthExpiredService && (
                  <Button
                    type="button"
                    size="sm"
                    shape="pill"
                    onClick={() => onReauthExpiredService(expiredService.provider)}
                    data-testid="bot-expired-service-reauth-btn"
                  >
                    {t("bots.resilience.serviceReauth", { service: expiredService.label })}
                  </Button>
                )}
                {onDismissExpiredService && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    shape="pill"
                    onClick={() => onDismissExpiredService(expiredService.provider)}
                    data-testid="bot-expired-service-dismiss-btn"
                  >
                    {t("bots.resilience.later")}
                  </Button>
                )}
              </div>
            </div>
          )}

          {unknownSubmission && (
            <div className="bot-quiet-notice" role="status" data-testid="bot-unknown-notice">
              <div className="bot-quiet-notice-row">
                <span
                  className={
                    unknownSubmission.verifiedAbsent ? "bot-cap-dot is-ok" : "bot-cap-dot is-warn"
                  }
                  aria-hidden="true"
                />
                <strong>{unknownSubmission.notice}</strong>
              </div>
              <div className="bot-quiet-notice-actions">
                <Button
                  type="button"
                  size="sm"
                  variant={unknownSubmission.verifiedAbsent ? "outline" : "default"}
                  shape="pill"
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
                      shape="pill"
                      onClick={onRecoverUnknown}
                      data-testid="bot-recover-unknown-btn"
                    >
                      {t("bots.messagesExtra.recoverDraftRetry")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      shape="pill"
                      onClick={onDismissUnknown}
                      data-testid="bot-dismiss-unknown-btn"
                    >
                      {t("bots.toast.dismiss")}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}

          {showCenteredWaking ? (
            <div className="bot-waking-center" role="status" data-testid="bot-waking-stage">
              <BotMascot shape={bot.avatarShape} color={bot.avatarColor} size={52} mood="working" />
              <div className="bot-waking-title">{t("bots.resilience.wakingTitle")}</div>
              <p className="bot-waking-sub">{t("bots.resilience.wakingDesc")}</p>
            </div>
          ) : messages.length === 0 && !streaming && !activity?.active ? (
            <div className="bot-chat-welcome">
              <BotMascot shape={bot.avatarShape} color={bot.avatarColor} size={56} interactive />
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
              const displayContent =
                msg.role === "assistant" && msg.kind === "error"
                  ? humanizeErrorMessage(msg.content, msg.steps?.length ?? 0)
                  : msg.content;
              const fold =
                msg.role === "assistant" && displayContent
                  ? foldMessageText(displayContent)
                  : { folded: false, preview: displayContent };
              const isExpanded = Boolean(expandedMsgs[msg.id]);
              const renderedContent = fold.folded && !isExpanded ? fold.preview : displayContent;
              const isSteerMsg = Boolean(
                msg.role === "user" &&
                steeredMsgIds &&
                (steeredMsgIds.has(msg.id) ||
                  (msg.clientMsgId && steeredMsgIds.has(msg.clientMsgId))),
              );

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
                    <div
                      className={
                        arrivingIds.has(msg.id)
                          ? "bot-msg-row is-user is-arriving"
                          : "bot-msg-row is-user"
                      }
                      data-testid={`bot-msg-${msg.id}`}
                    >
                      {isSteerMsg && (
                        <span className="bot-steer-tag">{t("bots.chat.steerTag")}</span>
                      )}
                      <div className="bot-user-bubble">
                        <p className="bot-user-text">{msg.content}</p>
                        {msg.localPending && (
                          <span className="bot-user-pending">
                            {unknownSubmission && unknownSubmission.clientMsgId === msg.clientMsgId
                              ? t("bots.chat.pendingConfirm")
                              : t("bots.messagesExtra.sending")}
                          </span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div
                      className={
                        arrivingIds.has(msg.id)
                          ? "bot-msg-row is-assistant is-arriving"
                          : "bot-msg-row is-assistant"
                      }
                      data-testid={`bot-msg-${msg.id}`}
                    >
                      {msg.kind === "bg_report" && (
                        <div className="bot-source-eyebrow">
                          <span className="bot-source-eyebrow-dot is-info" aria-hidden="true" />
                          <span>{t("bots.messagesExtra.bgReportEyebrow")}</span>
                        </div>
                      )}
                      {msg.kind === "inbound" && (
                        <div className="bot-source-eyebrow">
                          <span className="bot-source-eyebrow-dot is-ok" aria-hidden="true" />
                          <span>{t("bots.messagesExtra.inboundEyebrow")}</span>
                        </div>
                      )}

                      {renderedContent && (
                        <div
                          className={
                            fold.folded && !isExpanded
                              ? "bot-assistant-bubble is-folded"
                              : "bot-assistant-bubble"
                          }
                        >
                          <div className="bot-assistant-prose-wrap">
                            <div className="bot-assistant-prose">
                              <MessageResponse preserveLineBreaks={msg.kind === "error"}>
                                {renderedContent}
                              </MessageResponse>
                            </div>
                            {fold.folded && !isExpanded && (
                              <div className="bot-fold-fade" aria-hidden="true" />
                            )}
                          </div>
                          {fold.folded && (
                            <div className="bot-fold-controls">
                              <Button
                                type="button"
                                variant="ghost-subtle"
                                size="sm"
                                aria-expanded={isExpanded}
                                data-testid={`bot-fold-toggle-${msg.id}`}
                                onClick={() =>
                                  setExpandedMsgs((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                                }
                              >
                                <span>
                                  {isExpanded ? t("bots.chat.collapse") : t("bots.chat.expand")}
                                </span>
                                <ChevronDown
                                  size={13}
                                  className={
                                    isExpanded
                                      ? "rotate-180 transition-transform"
                                      : "transition-transform"
                                  }
                                  aria-hidden="true"
                                />
                              </Button>
                            </div>
                          )}
                        </div>
                      )}

                      {((msg.steps && msg.steps.length > 0) ||
                        (msg.receipts && msg.receipts.length > 0)) && (
                        <div className="bot-msg-meta-footer">
                          {msg.steps && msg.steps.length > 0 && (
                            <StepsDisclosure steps={msg.steps} compact />
                          )}
                          {msg.receipts && msg.receipts.length > 0 && (
                            <div className="bot-receipt-chips">
                              {msg.receipts.map((chip, cIdx) => (
                                <span key={`${chip.kind}-${cIdx}`} className="bot-memory-pill-wrap">
                                  <Button
                                    type="button"
                                    variant="ghost-subtle"
                                    size="chip"
                                    shape="pill"
                                    title={chip.label}
                                    onClick={() => onOpenInspectorTab(receiptTargetTab(chip.kind))}
                                  >
                                    <Check size={11} className="bot-receipt-check" />
                                    <span className="bot-memory-pill-text">{chip.label}</span>
                                  </Button>
                                </span>
                              ))}
                            </div>
                          )}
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

                      {displayContent && (
                        <HoverActions>
                          <Button
                            type="button"
                            variant="ghost-subtle"
                            size="icon-sm"
                            aria-label={t("bots.chat.copy")}
                            title={t("bots.chat.copy")}
                            onClick={() => copyText(msg.id, displayContent, false)}
                          >
                            {copiedId === msg.id ? <Check size={13} /> : <Copy size={13} />}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost-subtle"
                            size="icon-sm"
                            aria-label={t("bots.chat.copyPlain")}
                            title={t("bots.chat.copyPlain")}
                            onClick={() => copyText(`${msg.id}-plain`, displayContent, true)}
                          >
                            <FileText size={13} />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost-subtle"
                            size="icon-sm"
                            aria-label={t("bots.chat.quote")}
                            title={t("bots.chat.quote")}
                            onClick={() => onQuote(displayContent)}
                          >
                            <Quote size={13} />
                          </Button>
                        </HoverActions>
                      )}
                    </div>
                  )}
                </React.Fragment>
              );
            })
          )}

          {streaming && (
            <div
              className="bot-msg-row is-assistant is-streaming"
              data-testid="bot-streaming-draft"
            >
              {streaming.steps.length > 0 && (
                <StepsDisclosure steps={streaming.steps} compact defaultOpen />
              )}
              {streaming.text && (
                <div className="bot-assistant-bubble">
                  <div className="bot-assistant-prose">
                    <MessageResponse>{streaming.text}</MessageResponse>
                    <span className="bot-stream-cursor" aria-hidden="true" />
                  </div>
                </div>
              )}
            </div>
          )}

          {activity?.active && (
            <div className="bot-live-activity" role="status" data-testid="bot-live-activity">
              <Spinner />
              <div className="bot-live-activity-copy">
                <span key={activity.label || "working"} className="bot-live-activity-label">
                  {humanizeBotActivity(activity.label, activity.phase) ||
                    t("bots.messagesExtra.processing")}
                </span>
                {formatAssistantWaitHint(waitElapsedSec) && (
                  <span
                    className="bot-live-activity-wait-hint"
                    data-testid="bot-live-activity-wait-hint"
                  >
                    {formatAssistantWaitHint(waitElapsedSec)}
                  </span>
                )}
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      <div className="bot-messages-composer-fade" aria-hidden="true" />

      {showJumpToLatest && (
        <div className="bot-jump-latest-float">
          <Button
            type="button"
            size="icon"
            variant="outline"
            shape="pill"
            aria-label={t("bots.chat.jumpLatest")}
            title={t("bots.chat.jumpLatest")}
            onClick={jumpToLatest}
            data-testid="bot-jump-latest-btn"
          >
            <ArrowDown size={15} />
          </Button>
        </div>
      )}
    </div>
  );
}
