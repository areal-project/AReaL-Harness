import { currentErrorText } from "./errors/currentErrorText.js";
import { observeResize } from "@areal/ui-web/observe-resize";
import { Textarea, Button } from "@areal/ui-web";
import { errorText } from "./errors/errorCopy.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ThumbsDown, ThumbsUp, Sparkles, X, Send, Square } from "lucide-react";
import { MessageResponse } from "./components/ai-elements/message.js";
import { ControlHintTooltip } from "./ControlHintTooltip.js";
import { useFeedbackAvailability } from "./user-feedback-status.js";
import type { Action, Data } from "./services.js";
import "./user-feedback.layout.css";
import "@areal/harness-ui/feedback.css";
import { Disclosure } from "@areal/ui-web";
import {
  isStaleTurnResourceError,
  turnResourceCache,
  type TurnResourceKey,
} from "./messages/turnResourceCache.js";
import { turnUiStateStore, useDraftLease } from "./messages/turnUiStateStore.js";
import {
  resolveConnectionId,
  usePinTurnWhile,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";

type UserFeedbackDraftLease = {
  draft?: Data;
  rating: "up" | "down";
  reason: string;
  analysis: string;
  followup: string;
  lastAnswer: string;
  open: boolean;
  dirty: boolean;
};

function readStoredFeedbackId(storageKey: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(storageKey) : null;
  } catch {
    return null;
  }
}

function writeStoredFeedbackId(storageKey: string, id: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (id === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, id);
  } catch {}
}

const isSubmissionLocked = (value?: Data) => Boolean(value?.submissionUnknown);
const isConfirmedSubmitted = (value?: Data) =>
  value?.state === "submitted" && !isSubmissionLocked(value);

export function UserFeedback({
  project,
  thread,
  turn,
  item,
  action,
  dark,
}: {
  project: Data;
  thread: Data;
  turn: Data;
  item: Data;
  action: Action;
  dark: boolean;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const ownerKey = scope.ownerKey ?? JSON.stringify([project.id, thread.id]);
  const connected =
    !!project.state?.connected && project.desktopCapabilities?.currentCommands !== false;
  const availability = useFeedbackAvailability(action, connected);
  const supported = connected && availability.supported;
  const anchor = useRef<HTMLSpanElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const lastTriggerRef = useRef<HTMLButtonElement | null>(null);
  const key = `areal-feedback:${JSON.stringify([project.id, thread.id, turn.id, item.id])}`;
  const draftLeaseKey = `user-feedback:${project.id}:${thread.id}:${turn.id}:${item.id}`;
  const draftLease = useDraftLease<UserFeedbackDraftLease>(
    scope.viewId,
    ownerKey,
    draftLeaseKey,
    store,
  );
  const storedId = readStoredFeedbackId(key);
  const connectionId = resolveConnectionId(scope.connectionId, {
    projectId: project.id,
    connectionGeneration: project.core?.connectionGeneration,
    fallbackObject: action,
  });
  const feedbackReadKey = useMemo<TurnResourceKey | undefined>(
    () =>
      storedId
        ? {
            connectionId,
            projectId: project.id,
            sourceThreadId: thread.id,
            resourceKind: "user-feedback",
            generation: String(project.core?.connectionGeneration ?? scope.generation ?? ""),
            turnId: String(turn.id ?? ""),
            itemId: String(item.id ?? ""),
            identitySig: storedId,
          }
        : undefined,
    [
      storedId,
      connectionId,
      project.id,
      thread.id,
      project.core?.connectionGeneration,
      scope.generation,
      turn.id,
      item.id,
    ],
  );
  const cachedFeedback = (() => {
    if (!supported || !feedbackReadKey) return undefined;
    const entry = turnResourceCache.get<Data>(feedbackReadKey);
    return entry?.status === "ready" ? entry.value : undefined;
  })();
  const initialLease = draftLease.value;
  const [draft, setDraft] = useState<Data | undefined>(() => initialLease?.draft ?? cachedFeedback);
  const [rating, setRating] = useState<"up" | "down">(
    () => initialLease?.rating ?? cachedFeedback?.rating ?? "up",
  );
  const [reason, setReason] = useState(() => initialLease?.reason ?? cachedFeedback?.reason ?? ""),
    [analysis, setAnalysis] = useState(
      () => initialLease?.analysis ?? cachedFeedback?.analysis ?? "",
    ),
    [followup, setFollowup] = useState(() => initialLease?.followup ?? "");
  const [open, setOpen] = useState(
      () =>
        initialLease?.open ??
        (cachedFeedback ? !cachedFeedback.closed && cachedFeedback.state !== "submitted" : false),
    ),
    [visible, setVisible] = useState(true),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [position, setPosition] = useState({ left: 16, top: 16, maxHeight: 680 });
  const lastAnswer = useRef(initialLease?.lastAnswer ?? cachedFeedback?.analysisItemId ?? "");
  const mounted = useRef(true);
  const prevOpenRef = useRef(open);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 门户展开或网络提交期间固定当前轮次，防止虚拟化卸载破坏弹窗定位与焦点返回。
  usePinTurnWhile(turn.id, "portal", open);
  usePinTurnWhile(turn.id, "draft", busy);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open && lastTriggerRef.current?.isConnected) {
      lastTriggerRef.current.focus({ preventScroll: true });
    }
  }, [open]);

  const submissionLocked = isSubmissionLocked(draft);
  const persistLease = (overrides?: Partial<UserFeedbackDraftLease>) => {
    const nextDraft = overrides && "draft" in overrides ? overrides.draft : draft;
    if (!nextDraft || isConfirmedSubmitted(nextDraft)) return;
    const nextRating = overrides?.rating ?? rating;
    const nextReason = overrides?.reason ?? reason;
    const nextAnalysis = overrides?.analysis ?? analysis;
    const nextFollowup = overrides?.followup ?? followup;
    const nextLastAnswer = overrides?.lastAnswer ?? lastAnswer.current;
    const nextOpen = overrides?.open ?? open;
    const nextDirty = overrides?.dirty ?? true;
    draftLease.setDraft({
      draft: nextDraft,
      rating: nextRating,
      reason: nextReason,
      analysis: nextAnalysis,
      followup: nextFollowup,
      lastAnswer: nextLastAnswer,
      open: nextOpen,
      dirty: nextDirty,
    });
  };
  const accept = (value: Data, nextOpen?: boolean) => {
    lastAnswer.current = value.analysisItemId ?? "";
    setDraft(value);
    setRating(value.rating);
    setReason(value.reason ?? "");
    setAnalysis(value.analysis ?? "");
    if (isConfirmedSubmitted(value)) {
      draftLease.releaseDraft();
    } else if (value && !value.closed) {
      draftLease.setDraft({
        draft: value,
        rating: value.rating,
        reason: value.reason ?? "",
        analysis: value.analysis ?? "",
        followup,
        lastAnswer: value.analysisItemId ?? "",
        open: nextOpen ?? open,
        dirty: false,
      });
    }
  };
  useEffect(() => {
    if (!supported || !storedId || !feedbackReadKey) return;
    if (draftLease.value?.dirty && draftLease.value.draft?.id === storedId) {
      return;
    }
    const cached = turnResourceCache.get<Data>(feedbackReadKey);
    if (cached?.status === "ready") {
      accept(cached.value, !cached.value.closed && cached.value.state !== "submitted");
      setOpen(!cached.value.closed && cached.value.state !== "submitted");
      return;
    }
    let live = true;
    void turnResourceCache
      .fetch<Data>(feedbackReadKey, () =>
        action("feedback", {
          operation: "read",
          projectId: project.id,
          threadId: thread.id,
          id: storedId,
        }),
      )
      .then((value) => {
        if (!live) return;
        const shouldOpen = !value.closed && value.state !== "submitted";
        accept(value, shouldOpen);
        setOpen(shouldOpen);
      })
      .catch((cause) => {
        if (isStaleTurnResourceError(cause)) return;
        /* 未连接时保留草稿身份，恢复后可重新打开。 */
      });
    return () => {
      live = false;
    };
  }, [key, storedId, feedbackReadKey, action, project.id, thread.id, supported]);
  const side = draft?.sideThreadId ? project.state?.threads?.[draft.sideThreadId] : undefined;
  const active = side?.turns?.find((value: Data) => value.status === "inProgress");
  const answers = (side?.turns ?? []).flatMap((value: Data) =>
    (value.items ?? []).filter(
      (entry: Data) => entry.type === "agentMessage" && entry.phase !== "commentary",
    ),
  );
  const latest = answers.at(-1);
  useEffect(() => {
    if (!active && latest?.text && latest.id !== lastAnswer.current) {
      lastAnswer.current = latest.id;
      setAnalysis(latest.text);
      persistLease({ analysis: latest.text, lastAnswer: latest.id });
    }
  }, [latest?.id, latest?.text, active]);
  useEffect(() => {
    if (!supported || !draft || draft.state === "submitted" || busy || submissionLocked) return;
    const timer = setTimeout(() => {
      void action("feedback", {
        operation: "draft",
        projectId: project.id,
        threadId: thread.id,
        id: draft.id,
        rating,
        reason,
        analysis,
        analysisItemId: lastAnswer.current,
      }).catch(() => {
        /* 显式提交仍会携带最新草稿；不将后台保存失败误报为已发布。 */
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [
    draft?.id,
    draft?.state,
    busy,
    rating,
    reason,
    analysis,
    action,
    project.id,
    thread.id,
    supported,
  ]);
  useLayoutEffect(() => {
    if (!open || !anchor.current) return;
    const trigger = anchor.current;
    const composer = document
      .querySelector('[data-testid="chat-input"]')
      ?.closest(".composer-dock");
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const width = Math.min(380, window.innerWidth - 32);
      const composerTop = composer?.getBoundingClientRect().top;
      const bottom =
        composerTop && composerTop > 220
          ? Math.min(window.innerHeight - 16, composerTop - 12)
          : window.innerHeight - 16;
      const maxHeight = Math.min(680, Math.max(180, bottom - 16));
      const height = Math.min(panel.current?.getBoundingClientRect().height ?? 360, maxHeight);
      const left =
        rect.right + 16 + width <= window.innerWidth - 16
          ? rect.right + 16
          : Math.max(16, Math.min(rect.left, window.innerWidth - width - 16));
      setPosition({
        left,
        top: Math.max(16, Math.min(rect.top, bottom - height)),
        maxHeight,
      });
    };
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible(entries[0].isIntersecting);
        if (entries[0].isIntersecting) place();
      },
      { threshold: 0.1 },
    );
    observer.observe(trigger);
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    const stopResize = observeResize(
      [panel.current, composer].filter((element): element is Element => !!element),
      place,
    );
    reasonInput.current?.focus();
    return () => {
      observer.disconnect();
      stopResize();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);
  const choose = async (value: "up" | "down", trigger?: HTMLButtonElement | null) => {
    if (trigger) lastTriggerRef.current = trigger;
    if (!supported || busy) return;
    if (submissionLocked) {
      setOpen(true);
      persistLease({ open: true });
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (draft && draft.state !== "submitted" && !draft.closed) {
        setRating(value);
        setOpen(true);
        persistLease({ rating: value, open: true });
        return;
      }
      const valueDraft = await action("feedback", {
        operation: "prepare",
        projectId: project.id,
        threadId: thread.id,
        turnId: turn.id,
        itemId: item.id,
        rating: value,
      });
      writeStoredFeedbackId(key, valueDraft.id);
      turnResourceCache.set(
        {
          connectionId,
          projectId: project.id,
          sourceThreadId: thread.id,
          resourceKind: "user-feedback",
          generation: String(project.core?.connectionGeneration ?? scope.generation ?? ""),
          turnId: String(turn.id ?? ""),
          itemId: String(item.id ?? ""),
          identitySig: String(valueDraft.id),
        },
        valueDraft,
      );
      if (mounted.current) {
        accept(valueDraft, true);
        setOpen(true);
      }
    } catch (cause) {
      if (mounted.current) setError(currentErrorText(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const command = async (operation: "refine" | "submit") => {
    if (!supported || !draft || busy || active) return;
    setBusy(true);
    setError("");
    try {
      const value = await action("feedback", {
        operation,
        projectId: project.id,
        threadId: thread.id,
        id: draft.id,
        rating,
        reason,
        analysis,
        analysisItemId: lastAnswer.current,
        ...(operation === "refine" && draft.sideThreadId ? { text: followup } : {}),
      });
      if (feedbackReadKey) {
        turnResourceCache.set(feedbackReadKey, value);
      }
      if (mounted.current) {
        if (operation === "submit") {
          accept(value, false);
          draftLease.releaseDraft();
          setOpen(false);
        } else {
          setDraft(value);
          persistLease({ draft: value, followup: "" });
        }
        setFollowup("");
      } else if (operation === "submit" && value.state === "submitted") {
        draftLease.releaseDraft();
      }
    } catch (cause) {
      if (mounted.current) {
        setError(currentErrorText(cause));
        if ((cause as Data).submissionUnknown) {
          const unknownDraft = { ...draft, submissionUnknown: true };
          setDraft(unknownDraft);
          persistLease({ draft: unknownDraft, dirty: true });
        }
      }
      if (operation === "refine") {
        try {
          const value = await action("feedback", {
            operation: "read",
            projectId: project.id,
            threadId: thread.id,
            id: draft.id,
          });
          if (feedbackReadKey) turnResourceCache.set(feedbackReadKey, value);
          if (mounted.current) {
            setDraft(value);
            persistLease({ draft: value });
          }
        } catch {
          /* 保留原始失败，不重复发送润色首问。 */
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const close = () => {
    setOpen(false);
    if (supported && draft)
      void action("feedback", {
        operation: "close",
        projectId: project.id,
        threadId: thread.id,
        id: draft.id,
      }).catch((cause: Error) => setError(errorText(t, cause)));
    if (supported && !submissionLocked) {
      writeStoredFeedbackId(key, null);
      if (feedbackReadKey) turnResourceCache.delete(feedbackReadKey);
      draftLease.releaseDraft();
      setDraft(undefined);
    } else if (submissionLocked) {
      persistLease({ open: false, dirty: true });
    }
  };
  if (
    !supported ||
    !availability.enabled ||
    !availability.connected ||
    !availability.opted_in ||
    thread.conversation?.kind === "side"
  )
    return null;
  return (
    <span className="user-feedback-anchor" data-open={open} ref={anchor}>
      {(["up", "down"] as const).map((value) => (
        <ControlHintTooltip key={value} title={value === "up" ? "回答得好" : "回答不好"}>
          <Button
            variant="ghost-subtle"
            size="icon-sm"
            type="button"
            aria-label={value === "up" ? "点赞" : "点踩"}
            aria-pressed={!!draft && rating === value}
            disabled={busy}
            onClick={(event) => void choose(value, event.currentTarget)}
          >
            {value === "up" ? <ThumbsUp size={14} /> : <ThumbsDown size={14} />}
          </Button>
        </ControlHintTooltip>
      ))}
      {!open && draft?.state === "submitted" && (
        <span className="sr-only" role="status">
          评价已提交
        </span>
      )}
      {!open && error && (
        <span className="feedback-inline-error" role="alert">
          {error}
        </span>
      )}
      {open &&
        createPortal(
          <div
            ref={panel}
            className="user-feedback-panel"
            hidden={!visible}
            style={position}
            role="dialog"
            aria-modal="false"
            aria-label={rating === "up" ? "点赞反馈" : "点踩反馈"}
          >
            <header>
              <span>
                {rating === "up" ? <ThumbsUp size={17} /> : <ThumbsDown size={17} />}
                <strong>{rating === "up" ? "哪里做得好？" : "哪里需要改进？"}</strong>
              </span>
              <Button
                variant="ghost-subtle"
                size="icon"
                type="button"
                aria-label="关闭评价"
                onClick={close}
              >
                <X size={16} />
              </Button>
            </header>
            <div className="user-feedback-body">
              <p className="user-feedback-description">{t("common.feedback.contextHelp")}</p>
              <label>
                你的理由
                <Textarea
                  variant="bare"
                  ref={reasonInput}
                  rows={3}
                  value={reason}
                  disabled={submissionLocked || busy}
                  maxLength={10000}
                  placeholder={rating === "up" ? "哪些地方对你有帮助？" : "哪里不符合你的预期？"}
                  onChange={(event) => {
                    const nextReason = event.target.value;
                    setReason(nextReason);
                    persistLease({ reason: nextReason, dirty: true });
                  }}
                />
              </label>
              {!draft?.sideThreadId && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    !reason.trim() ||
                    busy ||
                    submissionLocked ||
                    project.core?.features?.sidePreview !== true
                  }
                  onClick={() => void command("refine")}
                >
                  <Sparkles size={14} />
                  {draft?.refinementUnknown ? "恢复润色" : "Agent 润色"}
                </Button>
              )}
              {draft?.sideThreadId && (
                <section className="feedback-refinement" aria-label="评价润色讨论">
                  <div className="feedback-refinement-heading">
                    <Sparkles size={14} />
                    <span>一起完善评价</span>
                    {active && (
                      <Button
                        variant="ghost-subtle"
                        size="icon"
                        type="submit"
                        aria-label="停止润色"
                        onClick={() =>
                          void action("stop", {
                            projectId: project.id,
                            threadId: draft.sideThreadId,
                            turnId: active.id,
                            requestId: crypto.randomUUID(),
                          }).catch((cause: Error) => setError(errorText(t, cause)))
                        }
                      >
                        <Square size={12} />
                      </Button>
                    )}
                  </div>
                  {side?.turns?.length > 0 && (
                    <div className="feedback-discussion">
                      <Disclosure variant="text-action" title="查看润色讨论">
                        {side.turns.flatMap((value: Data, turnIndex: number) =>
                          (value.items ?? [])
                            .filter(
                              (entry: Data) =>
                                (turnIndex > 0 && entry.type === "userMessage") ||
                                (entry.type === "agentMessage" && entry.phase !== "commentary"),
                            )
                            .map((entry: Data) => (
                              <div key={entry.id}>
                                <strong>
                                  {entry.type === "userMessage" ? "你的意见" : "Agent"}
                                </strong>
                                <MessageResponse
                                  className="conversation-markdown"
                                  theme={dark ? "dark" : "light"}
                                >
                                  {entry.text ??
                                    entry.content
                                      ?.filter((part: Data) => part.type === "text")
                                      .map((part: Data) => part.text)
                                      .join("\n") ??
                                    ""}
                                </MessageResponse>
                              </div>
                            )),
                        )}
                      </Disclosure>
                    </div>
                  )}
                  {active && (
                    <div className="feedback-progress" role="status">
                      <span />
                      {"正在理解你的意见…"}
                    </div>
                  )}
                  {active && latest?.text && (
                    <MessageResponse
                      className="conversation-markdown"
                      theme={dark ? "dark" : "light"}
                    >
                      {latest.text}
                    </MessageResponse>
                  )}
                  {!active && side?.turns?.at(-1)?.error && (
                    <p role="alert">润色未完成，可修改意见后重试。</p>
                  )}
                  <label>
                    补充意见
                    <Textarea
                      variant="bare"
                      rows={2}
                      value={followup}
                      maxLength={4096}
                      disabled={active || busy || submissionLocked}
                      placeholder="例如：强调重复尝试的问题，语气再客观一些"
                      onChange={(event) => {
                        const nextFollowup = event.target.value;
                        setFollowup(nextFollowup);
                        persistLease({ followup: nextFollowup, dirty: true });
                      }}
                    />
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!followup.trim() || active || busy || submissionLocked}
                    onClick={() => void command("refine")}
                  >
                    <Send size={13} />
                    继续调整
                  </Button>
                </section>
              )}
              {(analysis || draft?.sideThreadId) && (
                <label>
                  提交的分析
                  <Textarea
                    variant="bare"
                    rows={5}
                    value={analysis}
                    disabled={active || busy || !!draft?.submissionUnknown}
                    placeholder="润色完成后会出现在这里，你可以直接修改。"
                    maxLength={20000}
                    onChange={(event) => {
                      const nextAnalysis = event.target.value;
                      setAnalysis(nextAnalysis);
                      persistLease({ analysis: nextAnalysis, dirty: true });
                    }}
                  />
                </label>
              )}
              {error && (
                <p className="text-destructive" role="alert">
                  {error}
                </p>
              )}
            </div>
            <footer>
              <span>润色独立进行，主聊天可继续使用。</span>
              <Button
                size="sm"
                disabled={busy || active || !!draft?.refinementUnknown}
                onClick={() => void command("submit")}
              >
                {busy ? "处理中…" : submissionLocked ? "重试原评价" : "提交评价"}
              </Button>
            </footer>
          </div>,
          document.body,
        )}
    </span>
  );
}
