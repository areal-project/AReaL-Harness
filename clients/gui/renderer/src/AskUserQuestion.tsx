import { isImeEvent } from "./shortcuts/bindings.js";
import { useImeEnterGuard } from "./prompt-editor/useImeEnterGuard.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { FeedbackNotice, Button, Textarea } from "@areal/ui-web";
import { QuestionCard, QuestionSummary } from "@areal/harness-ui/compositions";
import { feedbackProps } from "./i18n/IntlProvider.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, MessageCircleQuestion, Pencil, X } from "lucide-react";

import { useApplicationPreferences } from "./settings/applicationPreferences.js";
import type { Action, Data } from "./services.js";
import { usePlatformReads } from "./PlatformReadContext.js";
import { errorText } from "./errors/errorCopy.js";
import "@areal/harness-ui/conversation.css";

type Draft = { mode: "option" | "custom"; option: string; text: string };
const empty: Draft = { mode: "option", option: "", text: "" };
const answer = (draft?: Draft) =>
  draft?.mode === "custom" ? draft.text.trim() : (draft?.option ?? "");

/** Core owns completion. Selection edits the draft; only explicit submit sends it. */
export function AskUserQuestion({
  item,
  projectId,
  action,
}: {
  item: Data;
  projectId: string;
  action: Action;
}) {
  const { t } = useI18n();
  const reads = usePlatformReads();
  const prefs = useApplicationPreferences();
  const imeGuard = useImeEnterGuard();
  const [collapsed, setCollapsed] = useState(false);
  const questionsDeferred =
    item.effectivePermissions?.questionsDeferred === true &&
    (!Array.isArray(item.questions) || item.questions.length === 0);
  const [detailState, setDetailState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    questions?: Data[];
    reviewToken?: string;
    error?: string;
  }>({ key: "", status: "idle" });
  const [detailReloadNonce, setDetailReloadNonce] = useState(0);
  const detailKey = `${projectId}:${item.threadId}:${item.turnId}:${item.requestId}`;
  useEffect(() => {
    if (!questionsDeferred) return;
    if (!reads?.readInteractionDetail) {
      setDetailState({
        key: detailKey,
        status: "error",
        error: t("decision.loadQuestionsFailed"),
      });
      return;
    }
    let cancelled = false;
    setDetailState({ key: detailKey, status: "loading" });
    void reads
      .readInteractionDetail({
        projectId,
        threadId: item.threadId,
        turnId: item.turnId,
        requestId: item.requestId,
      })
      .then((detail) => {
        if (cancelled) return;
        const loaded = Array.isArray(detail?.body?.questions)
          ? (detail.body.questions as Data[])
          : [];
        if (!loaded.length) {
          throw new UiMessageError({ id: "decision.loadQuestionsFailed" });
        }
        setDetailState({
          key: detailKey,
          status: "ready",
          questions: loaded,
          reviewToken: detail.reviewToken,
        });
      })
      .catch((cause) => {
        if (cancelled) return;
        setDetailState({
          key: detailKey,
          status: "error",
          error: errorText(t, cause),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    detailKey,
    detailReloadNonce,
    item.requestId,
    item.threadId,
    item.turnId,
    projectId,
    questionsDeferred,
    reads,
    t,
  ]);
  const currentDetail = detailState.key === detailKey ? detailState : undefined;
  const questions = questionsDeferred
    ? currentDetail?.status === "ready"
      ? (currentDetail.questions ?? [])
      : []
    : ((item.questions as Data[] | undefined) ?? []);
  const detailPending = questionsDeferred && currentDetail?.status !== "ready";
  const detailFailed = questionsDeferred && currentDetail?.status === "error";
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const inFlight = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const deferred = useRef<HTMLButtonElement>(null);
  const question = questions[index];
  useEffect(() => {
    if (collapsed) deferred.current?.focus({ preventScroll: true });
    if (!collapsed) title.current?.focus({ preventScroll: true });
  }, [index, collapsed]);
  if (detailPending) {
    return (
      <QuestionCard
        title={t("decision.loadingQuestionsTitle")}
        options={[]}
        disabled
        titleRef={title}
        onSelect={() => {}}
        busy={!detailFailed}
        feedback={
          <FeedbackNotice
            layout="stacked"
            {...feedbackProps(
              t,
              detailFailed ? currentDetail?.error || t("decision.loadQuestionsFailed") : "",
              detailFailed ? undefined : t("decision.loadingQuestions"),
            )}
          />
        }
        footer={
          detailFailed ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDetailReloadNonce((n) => n + 1)}
            >
              {t("decision.reloadDetails")}
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (!question) return null;
  const options: string[] = question.options ?? [];
  const draft = drafts[question.id] ?? {
    ...empty,
    mode: options.length ? "option" : "custom",
  };
  const custom = !options.length || draft.mode === "custom";
  const complete = questions.every((q) => !!answer(drafts[q.id]));
  const answered = questions.filter((q) => !!answer(drafts[q.id])).length;
  const locked = busy || submitted || unknown;
  const single = questions.length === 1;
  const update = (values: Partial<Draft>) => {
    setDrafts((old) => ({ ...old, [question.id]: { ...draft, ...values } }));
    setError("");
  };
  const submit = async (answers = drafts) => {
    if (
      inFlight.current ||
      submitted ||
      unknown ||
      !questions.every((q) => !!answer(answers[q.id]))
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await action("respond", {
        projectId,
        threadId: item.threadId,
        requestId: item.requestId,
        answers: Object.fromEntries(questions.map((q) => [q.id, answer(answers[q.id])])),
        ...(questionsDeferred && currentDetail?.status === "ready" && currentDetail.reviewToken
          ? { reviewToken: currentDetail.reviewToken }
          : {}),
      });
      setSubmitted(true);
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean; code?: string };
      if (failure.submissionUnknown) setUnknown(true);
      else if (
        questionsDeferred &&
        (failure.code === "TARGET_CHANGED" || failure.code === "REVIEW_INCOMPLETE")
      ) {
        // 令牌失效时保留已填草稿并作废旧审阅详情，重新加载新题目与新 reviewToken 后再让用户确认提交。
        setDetailState({ key: "", status: "idle" });
        setDetailReloadNonce((n) => n + 1);
      }
      setError(
        failure.submissionUnknown
          ? "回答结果未确认，已填内容已保留。请先核对问题状态。"
          : "回答提交失败，请重试。已填写的内容已保留。",
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const refresh = async () => {
    setBusy(true);
    try {
      await action("manage", { projectId, threadId: item.threadId, operation: "interactions" });
      setUnknown(false);
      setError("");
    } catch (cause) {
      setError(`无法核对问题状态。${currentErrorText(cause)}`);
    } finally {
      setBusy(false);
    }
  };
  // Retain the ZCode elicitation state mechanism with Codex bottom-dock layout.
  // Core receives the original option string or explicit custom text, never a skip.
  if (submitted) {
    return (
      <QuestionSummary
        summary={t("chat.questions.submittedSummary", { count: questions.length })}
        items={questions.map((entry) => ({
          question: String(entry.title ?? ""),
          answer: answer(drafts[entry.id]),
        }))}
      />
    );
  }
  return (
    <>
      {collapsed && (
        <Button
          ref={deferred}
          type="button"
          className="mb-(--spacing-inline)"
          variant="outline"
          aria-label="展开待回答问题"
          onClick={() => setCollapsed(false)}
        >
          <MessageCircleQuestion />
          问题等待回答<span className="ml-3">展开</span>
        </Button>
      )}
      <form
        hidden={collapsed}
        className="ask-user-form"
        onKeyDown={(e) => {
          if (locked || isImeEvent(e.nativeEvent)) return;
          if (
            (e.key === "ArrowDown" || e.key === "ArrowUp") &&
            options.length > 0 &&
            !(e.target as HTMLElement).closest('textarea, input[type="radio"]')
          ) {
            e.preventDefault();
            const currentIndex = custom ? -1 : options.indexOf(draft.option);
            const delta = e.key === "ArrowDown" ? 1 : -1;
            const nextIndex =
              currentIndex === -1
                ? delta > 0
                  ? 0
                  : options.length - 1
                : (currentIndex + delta + options.length) % options.length;
            const option = options[nextIndex];
            if (option) update({ mode: "option", option });
            return;
          }
          if (
            !/^[1-9]$/.test(e.key) ||
            (e.target as HTMLElement).closest("input, textarea, button")
          )
            return;
          const option = options[Number(e.key) - 1];
          if (!option) return;
          e.preventDefault();
          const next = { ...drafts, [question.id]: { ...draft, mode: "option" as const, option } };
          setDrafts(next);
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (locked || !answer(draft)) return;
          if (index < questions.length - 1) setIndex(index + 1);
          else void submit();
        }}
      >
        <QuestionCard
          title={question.title}
          options={options}
          selected={custom ? undefined : draft.option}
          disabled={locked}
          titleRef={title}
          onSelect={(option) => update({ mode: "option", option })}
          busy={busy}
          feedback={
            <FeedbackNotice
              layout="stacked"
              {...feedbackProps(t, error, submitted ? "回答已提交，等待执行状态更新。" : undefined)}
            />
          }
          onKeyDown={(event) => {
            if (
              event.key !== "Escape" ||
              event.repeat ||
              event.defaultPrevented ||
              isImeEvent(event.nativeEvent) ||
              busy ||
              submitted
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            setCollapsed(true);
          }}
          headerActions={
            <>
              {questions.length > 1 && (
                <nav className="ask-user-navigation" aria-label="问题导航">
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="icon-sm"
                    aria-label="上一题"
                    disabled={locked || index === 0}
                    onClick={() => setIndex(index - 1)}
                  >
                    <ChevronLeft className="size-3.5" />
                  </Button>
                  <span aria-live="polite">
                    {index + 1} / {questions.length}
                  </span>
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="icon-sm"
                    aria-label="查看下一题"
                    disabled={locked || index === questions.length - 1}
                    onClick={() => setIndex(index + 1)}
                  >
                    <ChevronRight className="size-3.5" />
                  </Button>
                </nav>
              )}
              <Button
                type="button"
                variant="ghost-subtle"
                size="icon-sm"
                aria-label="收起问题"
                disabled={busy || submitted}
                onClick={() => setCollapsed(true)}
              >
                <X className="size-3.5" />
              </Button>
            </>
          }
          footer={
            <>
              {(!options.length || question.allowFreeText) && (
                <div className="ask-user-custom" data-selected={custom}>
                  <Pencil size={14} aria-hidden="true" />
                  <Textarea
                    {...imeGuard}
                    aria-label={`自定义回答：${question.title}`}
                    placeholder={options.length ? "或自行撰写回复" : "输入你的回答…"}
                    rows={1}
                    disabled={locked}
                    value={draft.text}
                    onChange={(e) => update({ mode: "custom", text: e.target.value })}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (isImeEvent(e.nativeEvent)) return;
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        (prefs.sendShortcut === "enter" || e.metaKey || e.ctrlKey)
                      ) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                </div>
              )}
              {!single && (
                <span className="ask-user-progress" role="status">
                  已回答 {answered} / {questions.length}
                </span>
              )}
              {unknown ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void refresh()}
                >
                  核对待回答状态
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || submitted}
                    onClick={() => setCollapsed(true)}
                  >
                    {t("decision.answerLater")}
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      locked || !answer(draft) || (index === questions.length - 1 && !complete)
                    }
                  >
                    {busy
                      ? "提交中…"
                      : submitted
                        ? "已提交"
                        : index < questions.length - 1
                          ? "下一题"
                          : "发送"}
                  </Button>
                </>
              )}
            </>
          }
        ></QuestionCard>
      </form>
    </>
  );
}
