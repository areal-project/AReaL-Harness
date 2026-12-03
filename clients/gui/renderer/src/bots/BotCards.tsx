import React, { useEffect, useId, useRef, useState } from "react";
import {
  Check,
  Clock,
  ExternalLink,
  MessageCircleQuestion,
  Pencil,
  Send,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import { Badge, Callout } from "@areal/ui";
import { DecisionCard } from "@areal/ui/compositions";
import "@areal/ui/conversation.css";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import { useI18n, type Translate } from "../i18n/IntlProvider.js";
import { classifyApprovalCard, formatSubmittedCardFields } from "./botReconcile.js";
import {
  formatMessageTime,
  type ApprovalScope,
  type BotApproval,
  type BotPromptCard,
  type BotPromptOption,
  type BotSendOutcome,
  type CardAction,
  type CardBlock,
  type CardChecklistItem,
  type SurfaceCard,
} from "./botTypes.js";

const ALLOWED_SURFACE_BLOCKS = new Set([
  "summary",
  "key_values",
  "checklist",
  "code_diff",
  "editable_fields",
  "notice",
]);

function isCustomPromptOption(prompt: BotPromptCard, opt: BotPromptOption, index: number): boolean {
  if (!prompt.allowCustom) return false;
  if (index !== prompt.options.length - 1) return false;
  const label = opt.label.toLowerCase();
  return (
    label.includes("其他") ||
    label.includes("其它") ||
    label.includes("自定义") ||
    label.includes("别的") ||
    label.includes("else") ||
    label.includes("other") ||
    label.includes("custom")
  );
}

export function BotApprovalCard({
  approval,
  fallbackTimeMs,
  resolving,
  onResolve,
}: {
  approval: BotApproval;
  fallbackTimeMs?: number;
  resolving: boolean;
  onResolve: (
    decision: "approved" | "rejected",
    note: string,
    scope: ApprovalScope,
    editedAction?: string,
  ) => void;
}) {
  const { t, locale } = useI18n();
  const draftInputId = useId();
  const draftTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftText, setDraftText] = useState(approval.proposedAction ?? "");
  const [rejecting, setRejecting] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [settledExpanded, setSettledExpanded] = useState(false);

  useEffect(() => {
    setDraftText(approval.proposedAction ?? "");
  }, [approval.id, approval.proposedAction]);

  const finishEditingDraft = (restoreOriginal = false) => {
    if (restoreOriginal) {
      setDraftText(approval.proposedAction ?? "");
    }
    setEditingDraft(false);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        draftTriggerRef.current?.focus();
      });
    }
  };

  const meta = classifyApprovalCard(approval);
  const timeLabel = formatMessageTime(approval.createdAt || fallbackTimeMs || 0, locale);
  const canEditDraft =
    approval.status === "pending" && Boolean(approval.editableDraft && approval.proposedAction);
  const trimmedDraft = draftText.trim();
  const trimmedOriginal = (approval.proposedAction ?? "").trim();
  const draftEmpty = Boolean(canEditDraft && trimmedDraft.length === 0);
  const draftDirty = Boolean(
    canEditDraft && trimmedDraft.length > 0 && trimmedDraft !== trimmedOriginal,
  );

  const IconComp = meta.icon === "send" ? Send : meta.icon === "terminal" ? Terminal : ShieldAlert;

  if (approval.status !== "pending") {
    const settledLabel =
      approval.status === "approved"
        ? approval.decisionScope === "routine"
          ? "已批准（本专项免再问）"
          : approval.decisionScope === "bot_rule"
            ? "已批准（长期规则）"
            : "已批准执行"
        : "已暂缓";
    const hasSettledDetail =
      meta.summaryFields.length > 0 ||
      Boolean(approval.proposedAction) ||
      Boolean(approval.decisionNote);
    return (
      <div
        className={`bot-approval-settled-wrap is-${approval.status}`}
        data-testid={`approval-card-${approval.id}`}
      >
        <div className="bot-approval-settled-line">
          <span
            className={
              approval.status === "approved"
                ? "bot-approval-settled-dot is-ok"
                : "bot-approval-settled-dot is-muted"
            }
            aria-hidden="true"
          />
          <span className="bot-approval-settled-copy">
            <strong>{settledLabel}</strong>
            <span> · {approval.actionTitle}</span>
          </span>
          {timeLabel && <span className="bot-card-time">{timeLabel}</span>}
          {hasSettledDetail && (
            <Button
              type="button"
              variant="ghost-subtle"
              size="chip"
              aria-expanded={settledExpanded}
              onClick={() => setSettledExpanded((prev) => !prev)}
            >
              {settledExpanded ? t("bots.approval.collapseDetail") : t("bots.approval.showDetail")}
            </Button>
          )}
        </div>
        {settledExpanded && hasSettledDetail && (
          <div className="bot-card bot-approval-card bot-approval-settled">
            {meta.summaryFields.length > 0 && (
              <dl className="bot-approval-fields" data-testid={`approval-fields-${approval.id}`}>
                {meta.summaryFields.map((field, idx) => (
                  <div key={`${idx}:${field.label}`} className="bot-approval-field-row">
                    <dt>{field.label}</dt>
                    <dd
                      className={
                        field.highlight
                          ? "bot-approval-field-val is-highlight"
                          : "bot-approval-field-val"
                      }
                    >
                      {field.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {approval.proposedAction && (
              <pre className="bot-card-pre">{approval.proposedAction}</pre>
            )}
            {approval.decisionNote && (
              <div className="bot-card-resolved">
                <span className="bot-card-resolved-note">{approval.decisionNote}</span>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const extraDetails = meta.hasExtraDetails ? (
    <div className="bot-card-body-copy">
      {approval.proposedAction && approval.actionDetail && (
        <p className="bot-card-detail">{approval.actionDetail}</p>
      )}
      {approval.impact && (
        <p className="bot-card-impact">
          {t("bots.cardsExtra.impactPrefix", { impact: approval.impact })}
        </p>
      )}
    </div>
  ) : undefined;

  return (
    <div
      className={meta.isHighRisk ? "bot-approval-lite-host is-danger" : "bot-approval-lite-host"}
      data-testid={`approval-card-${approval.id}`}
    >
      <DecisionCard
        kind={meta.kind}
        label={meta.tagLabel}
        icon={<IconComp size={15} />}
        regionLabel={approval.actionTitle}
        busy={resolving}
        headerActions={
          <div className="bot-approval-head-meta">
            {canEditDraft && !editingDraft && (
              <Button
                type="button"
                variant="ghost-subtle"
                size="chip"
                onClick={() => setEditingDraft(true)}
                data-testid={`approval-edit-btn-${approval.id}`}
              >
                <Pencil size={11} />
                {t("bots.cardsExtra.editDraft")}
              </Button>
            )}
            {timeLabel && (
              <span className="bot-card-time">
                <Clock size={11} aria-hidden="true" />
                {timeLabel}
              </span>
            )}
          </div>
        }
        details={extraDetails}
        detailsLabel="查看完整说明"
        footer={
          rejecting ? (
            <div className="bot-card-reject-box w-full">
              <Input
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder={t("bots.approval.rejectNotePlaceholder")}
                data-testid={`approval-reject-note-${approval.id}`}
              />
              <div className="bot-card-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  shape="pill"
                  disabled={resolving}
                  onClick={() => setRejecting(false)}
                >
                  {t("bots.cardsExtra.backToApproval")}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  shape="pill"
                  disabled={resolving}
                  onClick={() => onResolve("rejected", rejectNote.trim(), "once")}
                  data-testid={`approval-confirm-reject-${approval.id}`}
                >
                  {t("bots.cardsExtra.confirmReject")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="bot-approval-footer-row">
              <div className="bot-approval-footer-btns">
                <Button
                  type="button"
                  variant={meta.isHighRisk ? "destructive" : "default"}
                  size="sm"
                  shape="pill"
                  disabled={resolving || draftEmpty}
                  onClick={() => {
                    if (draftEmpty) return;
                    onResolve("approved", "", "once", draftDirty ? trimmedDraft : undefined);
                  }}
                  data-testid={`approval-approve-${approval.id}`}
                >
                  <Check size={13} />
                  {draftDirty
                    ? t("bots.cardsExtra.approveEditedDraft")
                    : meta.isHighRisk
                      ? t("bots.approval.confirmProceed")
                      : t("bots.cardsExtra.approveAction")}
                </Button>
                {approval.routineId && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    shape="pill"
                    disabled={resolving || draftEmpty}
                    onClick={() => {
                      if (draftEmpty) return;
                      onResolve("approved", "", "routine", draftDirty ? trimmedDraft : undefined);
                    }}
                    data-testid={`approval-approve-routine-${approval.id}`}
                  >
                    {t("bots.cardsExtra.approveRoutine")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  disabled={resolving}
                  onClick={() => setRejecting(true)}
                  data-testid={`approval-reject-${approval.id}`}
                >
                  <X size={13} />
                  {t("bots.approval.defer")}
                </Button>
              </div>
              {canEditDraft && !editingDraft && (
                <span className="bot-approval-edit-hint">{t("bots.approval.clickToEditHint")}</span>
              )}
            </div>
          )
        }
      >
        <div className="bot-card-body-copy">
          <h3 className="bot-card-title">{approval.actionTitle}</h3>

          {meta.warnings.length > 0 && (
            <div
              className={
                meta.isHighRisk ? "bot-approval-risk-line is-danger" : "bot-approval-risk-line"
              }
              data-testid={`approval-warnings-${approval.id}`}
            >
              <span
                className={
                  meta.isHighRisk ? "bot-approval-risk-dot is-danger" : "bot-approval-risk-dot"
                }
                aria-hidden="true"
              />
              <div className="bot-approval-warnings">
                {meta.warnings.map((warn, idx) => (
                  <p key={`${idx}:${warn}`}>{warn}</p>
                ))}
              </div>
            </div>
          )}

          {meta.summaryFields.length > 0 && (
            <dl className="bot-approval-fields" data-testid={`approval-fields-${approval.id}`}>
              {meta.summaryFields.map((field, idx) => (
                <div key={`${idx}:${field.label}`} className="bot-approval-field-row">
                  <dt>{field.label}</dt>
                  <dd
                    className={
                      field.highlight
                        ? "bot-approval-field-val is-highlight"
                        : "bot-approval-field-val"
                    }
                  >
                    {field.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {meta.contextText && (
            <p className="bot-approval-context-line">
              {t("bots.cardsExtra.contextPrefix", { context: meta.contextText })}
            </p>
          )}

          {editingDraft ? (
            <div className="bot-card-draft-editor">
              <label htmlFor={draftInputId} className="bot-field-label">
                {approval.draftLabel || meta.sectionLabel}
              </label>
              <Textarea
                id={draftInputId}
                rows={4}
                autoFocus
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                data-testid={`approval-draft-input-${approval.id}`}
              />
              {draftEmpty && (
                <p className="bot-draft-empty-error" role="alert">
                  {t("bots.approval.emptyDraftError")}
                </p>
              )}
              <div className="bot-card-inline-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => finishEditingDraft(true)}
                >
                  {t("bots.cardsExtra.restoreOriginal")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => finishEditingDraft(false)}
                >
                  {t("bots.cardsExtra.finishEditing")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              {approval.proposedAction && (
                <div className="bot-card-proposed">
                  {canEditDraft ? (
                    <>
                      <Button
                        ref={draftTriggerRef}
                        type="button"
                        variant="ghost"
                        size="auto"
                        align="start"
                        className="w-full"
                        aria-label={t("bots.approval.clickToEditAria")}
                        onClick={() => setEditingDraft(true)}
                      >
                        <span className="bot-approval-draft-box">
                          <span className="bot-approval-draft-text">
                            {draftEmpty ? "" : draftDirty ? draftText : approval.proposedAction}
                          </span>
                          {draftDirty && (
                            <Badge tone="info">{t("bots.cardsExtra.draftEdited")}</Badge>
                          )}
                        </span>
                      </Button>
                      {draftEmpty && (
                        <p className="bot-draft-empty-error" role="alert">
                          {t("bots.approval.emptyDraftError")}
                        </p>
                      )}
                    </>
                  ) : (
                    <pre className="bot-card-pre">{approval.proposedAction}</pre>
                  )}
                </div>
              )}

              {!approval.proposedAction && approval.actionDetail && (
                <p className="bot-card-detail">{approval.actionDetail}</p>
              )}
            </>
          )}
        </div>
      </DecisionCard>
    </div>
  );
}

export function BotPromptCardView({
  prompt,
  answering,
  onAnswer,
}: {
  prompt: BotPromptCard;
  answering: boolean;
  onAnswer: (opts: {
    status?: "answered" | "dismissed";
    selectedKey?: string;
    selectedLabel?: string;
    customText?: string;
  }) => void;
}) {
  const { t } = useI18n();
  const [customOpen, setCustomOpen] = useState(
    () => prompt.options.length === 0 && Boolean(prompt.allowCustom),
  );
  const [customOption, setCustomOption] = useState<BotPromptOption | null>(null);
  const [customText, setCustomText] = useState("");
  const [showSettledQuestion, setShowSettledQuestion] = useState(false);

  if (prompt.status !== "pending") {
    const answerText =
      prompt.customText ||
      prompt.selectedLabel ||
      (prompt.status === "dismissed" ? "已跳过" : "已回答");
    return (
      <div className="bot-prompt-settled-wrap" data-testid={`prompt-card-${prompt.id}`}>
        <div
          className={
            prompt.status === "answered" ? "bot-prompt-settled is-answered" : "bot-prompt-settled"
          }
        >
          {prompt.status === "answered" && (
            <Check size={12} className="bot-receipt-check" aria-hidden="true" />
          )}
          <span className="bot-prompt-settled-copy">
            {prompt.status === "answered" ? (
              <>
                {t("bots.cardsExtra.selectedPrefix")} <strong>「{answerText}」</strong>
              </>
            ) : (
              answerText
            )}
          </span>
          {prompt.question && (
            <Button
              type="button"
              variant="ghost-subtle"
              size="chip"
              aria-expanded={showSettledQuestion}
              onClick={() => setShowSettledQuestion((prev) => !prev)}
            >
              {showSettledQuestion
                ? t("bots.cardsExtra.hideQuestion")
                : t("bots.cardsExtra.viewQuestion")}
            </Button>
          )}
        </div>
        {showSettledQuestion && prompt.question && (
          <p className="bot-prompt-settled-question">{prompt.question}</p>
        )}
      </div>
    );
  }

  // 选项末尾已包含「其他 / 自定义」入口时，不再在底栏重复渲染「填写其他回复…」。
  const hasCustomOption = prompt.options.some((opt, idx) => isCustomPromptOption(prompt, opt, idx));
  const showStandaloneCustomTrigger = Boolean(
    prompt.allowCustom && !customOpen && !hasCustomOption,
  );

  const submitCustomReply = () => {
    const trimmed = customText.trim();
    if (answering || !trimmed) return;
    onAnswer({
      status: "answered",
      selectedKey: customOption?.key ?? "custom",
      selectedLabel: customOption?.label ?? "自定义",
      customText: trimmed,
    });
  };

  const promptFooter = customOpen ? (
    <div className="bot-prompt-footer-row">
      {prompt.dismissible ? (
        <Button
          type="button"
          variant="ghost-subtle"
          size="sm"
          disabled={answering}
          onClick={() => onAnswer({ status: "dismissed" })}
        >
          {t("bots.cardsExtra.skipQuestion")}
        </Button>
      ) : (
        <span />
      )}
      <div className="bot-prompt-footer-actions">
        {prompt.options.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={answering}
            onClick={() => {
              setCustomOpen(false);
              setCustomOption(null);
              setCustomText("");
            }}
          >
            {t("bots.cardsExtra.backToOptions")}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={answering || !customText.trim()}
          onClick={submitCustomReply}
          data-testid={`prompt-custom-submit-${prompt.id}`}
        >
          {t("bots.cardsExtra.submitReply")}
        </Button>
      </div>
    </div>
  ) : showStandaloneCustomTrigger || prompt.dismissible ? (
    <div className="bot-prompt-footer-row">
      {showStandaloneCustomTrigger ? (
        <Button
          type="button"
          variant="ghost-subtle"
          size="sm"
          disabled={answering}
          onClick={() => {
            setCustomOption(null);
            setCustomOpen(true);
          }}
        >
          {t("bots.cardsExtra.otherReply")}
        </Button>
      ) : (
        <span />
      )}
      {prompt.dismissible && (
        <Button
          type="button"
          variant="ghost-subtle"
          size="sm"
          disabled={answering}
          onClick={() => onAnswer({ status: "dismissed" })}
        >
          {t("bots.cardsExtra.skipQuestion")}
        </Button>
      )}
    </div>
  ) : null;

  return (
    <div className="bot-prompt-host" data-testid={`prompt-card-${prompt.id}`}>
      <DecisionCard
        kind="question"
        label={t("bots.cardsExtra.awaitingChoice")}
        icon={<MessageCircleQuestion size={15} />}
        regionLabel={prompt.question || t("bots.cardsExtra.awaitingChoice")}
        busy={answering}
        footer={promptFooter}
      >
        <h3 className="decision-card-title">{prompt.question}</h3>
        {!customOpen && prompt.options.length > 0 && (
          <div className="bot-prompt-options">
            {prompt.options.map((opt, idx) => {
              const isCustom = isCustomPromptOption(prompt, opt, idx);
              return (
                <Button
                  key={opt.key}
                  type="button"
                  variant="surface"
                  size="auto"
                  align="start"
                  disabled={answering}
                  className="w-full"
                  data-testid={`prompt-option-${prompt.id}-${opt.key}`}
                  onClick={() => {
                    if (isCustom) {
                      setCustomOption(opt);
                      setCustomOpen(true);
                    } else {
                      onAnswer({
                        status: "answered",
                        selectedKey: opt.key,
                        selectedLabel: opt.label,
                      });
                    }
                  }}
                >
                  <span className="bot-prompt-option-row">
                    <span className="bot-prompt-option-index" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span className="bot-prompt-option-inner">
                      <span className="bot-prompt-option-label">{opt.label}</span>
                      {opt.hint && <span className="bot-prompt-option-hint">{opt.hint}</span>}
                    </span>
                  </span>
                </Button>
              );
            })}
          </div>
        )}

        {customOpen && (
          <div className="bot-prompt-custom-box">
            <Input
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submitCustomReply();
                }
              }}
              placeholder={t("bots.cardsExtra.customReplyPlaceholder")}
              autoFocus
              data-testid={`prompt-custom-input-${prompt.id}`}
            />
          </div>
        )}
      </DecisionCard>
    </div>
  );
}

function checklistTone(status: CardChecklistItem["status"], t: Translate) {
  switch (status) {
    case "done":
      return { tone: "success" as const, label: t("bots.cardsExtra.statusDone") };
    case "in_progress":
      return { tone: "info" as const, label: t("bots.cardsExtra.statusInProgress") };
    case "blocked":
      return { tone: "danger" as const, label: t("bots.cardsExtra.statusBlocked") };
    default:
      return { tone: "neutral" as const, label: t("bots.cardsExtra.statusPending") };
  }
}

export function BotSurfaceCardView({
  card,
  fallbackTimeMs,
  disabled,
  onSendReply,
  onOpenExternal,
}: {
  card: SurfaceCard;
  fallbackTimeMs?: number;
  disabled?: boolean;
  onSendReply: (text: string) => Promise<BotSendOutcome>;
  onOpenExternal?: (url: string) => Promise<void> | void;
}) {
  const { t, locale } = useI18n();
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const blk of card.blocks ?? []) {
      if (blk.type !== "editable_fields" || !blk.fields) continue;
      for (const f of blk.fields) out[f.key] = f.value ?? "";
    }
    return out;
  });
  const [expandedDiffs, setExpandedDiffs] = useState<Record<number, boolean>>({});
  const [validationError, setValidationError] = useState<string | null>(null);
  const [failedExternalUrl, setFailedExternalUrl] = useState<string | null>(null);
  const [submittingActionId, setSubmittingActionId] = useState<string | null>(null);
  const [submissionOutcome, setSubmissionOutcome] = useState<{
    status: "sent" | "unknown";
    label: string;
  } | null>(null);

  const safeBlocks = (card.blocks ?? []).filter((b) => ALLOWED_SURFACE_BLOCKS.has(b.type));
  const timeLabel = fallbackTimeMs ? formatMessageTime(fallbackTimeMs, locale) : "";

  const handleAction = async (action: CardAction) => {
    if (disabled || submittingActionId !== null) return;
    setValidationError(null);
    setFailedExternalUrl(null);
    if (action.kind === "open_url") {
      const url = (action.url ?? "").trim();
      if (!url.startsWith("https://") && !url.startsWith("http://")) {
        setValidationError("该链接地址不受支持，仅允许 http/https 链接。");
        return;
      }
      try {
        if (onOpenExternal) {
          await onOpenExternal(url);
        } else {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      } catch {
        setFailedExternalUrl(url);
        setValidationError("打开外部链接失败，可复制链接手动打开。");
      }
      return;
    }

    if (submissionOutcome !== null) return;

    let replyText = "";
    if (action.kind === "submit_fields") {
      for (const blk of safeBlocks) {
        if (blk.type !== "editable_fields" || !blk.fields) continue;
        for (const f of blk.fields) {
          if (f.required && !(fieldValues[f.key] ?? f.value ?? "").trim()) {
            setValidationError(`请先填写“${f.label}”`);
            return;
          }
        }
      }
      replyText = formatSubmittedCardFields(card, action, fieldValues);
    } else {
      replyText = (action.promptText || action.label).trim();
    }
    if (!replyText) return;

    setSubmittingActionId(action.id);
    try {
      const outcome = await onSendReply(replyText);
      if (outcome === "sent") {
        setSubmissionOutcome({ status: "sent", label: action.label });
      } else if (outcome === "unknown") {
        setSubmissionOutcome({ status: "unknown", label: action.label });
      } else {
        setValidationError("提交失败，请检查网络或状态后重试。");
      }
    } catch {
      setValidationError("提交状态未知，请刷新消息确认是否送达。");
      setSubmissionOutcome({ status: "unknown", label: action.label });
    } finally {
      setSubmittingActionId(null);
    }
  };

  const renderBlock = (blk: CardBlock, idx: number) => {
    switch (blk.type) {
      case "summary":
        return (
          <div key={idx} className="bot-surface-block">
            {blk.title && <span className="bot-field-label">{blk.title}</span>}
            <p className="bot-surface-summary">{blk.text ?? ""}</p>
          </div>
        );
      case "key_values":
        return (
          <div key={idx} className="bot-surface-block">
            {blk.title && <span className="bot-field-label">{blk.title}</span>}
            <dl className="bot-surface-kv-list">
              {(blk.items ?? []).map((it, i) => (
                <div key={i} className="bot-surface-kv-row">
                  <dt>{it.label}</dt>
                  <dd className={it.tone ? `is-tone-${it.tone}` : undefined}>{it.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        );
      case "checklist":
        return (
          <div key={idx} className="bot-surface-block">
            {blk.title && <span className="bot-field-label">{blk.title}</span>}
            <ul className="bot-surface-checklist">
              {(blk.checks ?? []).map((item, i) => {
                const meta = checklistTone(item.status, t);
                return (
                  <li key={item.id || i} className="bot-surface-check-item">
                    <div className="bot-surface-check-left">
                      <span
                        className={`bot-surface-check-dot is-${item.status}`}
                        aria-hidden="true"
                      />
                      <div className="bot-surface-check-copy">
                        <span>{item.label}</span>
                        {item.detail && <small>{item.detail}</small>}
                      </div>
                    </div>
                    <span className={`bot-surface-check-status is-${item.status}`}>
                      {meta.label}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      case "code_diff": {
        const raw = blk.diff ?? "";
        const lines = raw.split("\n");
        const isLong = lines.length > 10;
        const expanded = Boolean(expandedDiffs[idx]);
        const visibleLines = isLong && !expanded ? lines.slice(0, 10) : lines;
        return (
          <div key={idx} className="bot-surface-block">
            <div className="bot-surface-diff-head">
              <span className="bot-field-label">
                {blk.title || t("bots.cardsExtra.codeDiffSummary")}
              </span>
              {blk.summary && <span className="bot-surface-diff-stat">{blk.summary}</span>}
            </div>
            <div
              className="bot-card-diff-box"
              role="region"
              aria-label={blk.title || t("bots.card.codeDiff")}
            >
              {visibleLines.map((line, lIdx) => {
                const cls = line.startsWith("@@")
                  ? "bot-diff-line is-ctx"
                  : line.startsWith("+") && !line.startsWith("+++")
                    ? "bot-diff-line is-add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "bot-diff-line is-del"
                      : "bot-diff-line";
                return (
                  <div key={lIdx} className={cls}>
                    {line || " "}
                  </div>
                );
              })}
              {isLong && !expanded && <div className="bot-diff-line is-ctx">…</div>}
            </div>
            {isLong && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setExpandedDiffs((prev) => ({ ...prev, [idx]: !prev[idx] }))}
              >
                {expanded
                  ? t("bots.cardsExtra.collapseDiff")
                  : t("bots.cardsExtra.expandAllLines", { count: lines.length })}
              </Button>
            )}
          </div>
        );
      }
      case "editable_fields":
        return (
          <div key={idx} className="bot-surface-block">
            {blk.title && <span className="bot-field-label">{blk.title}</span>}
            <div className="bot-form-stack">
              {(blk.fields ?? []).map((f) => (
                <label key={f.key} className="bot-field">
                  <span className="bot-field-label">
                    {f.label}
                    {f.required ? " *" : ""}
                  </span>
                  {f.multiline ? (
                    <Textarea
                      rows={3}
                      value={fieldValues[f.key] ?? ""}
                      readOnly={f.readOnly}
                      placeholder={f.placeholder}
                      onChange={(e) => {
                        setValidationError(null);
                        setFieldValues((prev) => ({ ...prev, [f.key]: e.target.value }));
                      }}
                    />
                  ) : (
                    <Input
                      value={fieldValues[f.key] ?? ""}
                      readOnly={f.readOnly}
                      placeholder={f.placeholder}
                      onChange={(e) => {
                        setValidationError(null);
                        setFieldValues((prev) => ({ ...prev, [f.key]: e.target.value }));
                      }}
                    />
                  )}
                </label>
              ))}
            </div>
          </div>
        );
      case "notice":
        return (
          <Callout
            key={idx}
            tone={blk.tone === "danger" ? "danger" : blk.tone === "warning" ? "warning" : "info"}
          >
            {blk.title && <strong>{blk.title}</strong>}
            {(blk.description || blk.text) && <p>{blk.description || blk.text}</p>}
          </Callout>
        );
      default:
        return null;
    }
  };

  return (
    <div
      className={`bot-card bot-surface-card is-tone-${card.tone ?? "neutral"}`}
      data-testid={`surface-card-${card.cardId}`}
    >
      <div className="bot-card-meta">
        <div className="bot-surface-header-copy">
          <h3 className="bot-card-title">{card.title}</h3>
          {card.subtitle && <p className="bot-surface-subtitle">{card.subtitle}</p>}
        </div>
        {timeLabel && <span className="bot-card-time">{timeLabel}</span>}
      </div>

      <div className="bot-surface-blocks">{safeBlocks.map(renderBlock)}</div>

      {validationError && (
        <Callout tone="danger">
          <p>{validationError}</p>
          {failedExternalUrl && (
            <div className="bot-card-actions">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void navigator.clipboard?.writeText(failedExternalUrl)}
              >
                {t("bots.cardsExtra.copyLink")}
              </Button>
            </div>
          )}
        </Callout>
      )}

      {card.actions && card.actions.length > 0 && (
        <div className="bot-card-actions">
          {card.actions.map((action) => {
            const actionDisabled =
              disabled ||
              submittingActionId !== null ||
              (action.kind !== "open_url" && submissionOutcome !== null);
            return (
              <Button
                key={action.id}
                type="button"
                size="sm"
                variant={
                  action.variant === "destructive"
                    ? "destructive"
                    : action.variant === "secondary"
                      ? "outline"
                      : "default"
                }
                disabled={actionDisabled}
                data-testid={`surface-action-${card.cardId}-${action.id}`}
                onClick={() => void handleAction(action)}
              >
                {action.kind === "open_url" && <ExternalLink size={12} />}
                {submittingActionId === action.id ? t("bots.cardsExtra.submitting") : action.label}
              </Button>
            );
          })}
        </div>
      )}

      {submissionOutcome && (
        <div className="bot-card-resolved">
          <Badge tone={submissionOutcome.status === "sent" ? "success" : "warning"}>
            {submissionOutcome.status === "sent"
              ? `已提交：${submissionOutcome.label}`
              : `待确认：${submissionOutcome.label}（请刷新消息核对）`}
          </Badge>
        </div>
      )}
    </div>
  );
}
