import {
  failWaitingDrafts,
  forgetPendingDraft,
  nextUnknownDraftRequestId,
  recoverPendingDraft,
  updateDraft,
} from "./outbox.js";
import { cancelTurnStart, readingViews } from "../readingViews.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import {
  safeReadString,
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "../resilience/safeStorage.js";
import { presentError } from "../errors/errorCopy.js";
import { useAutoReconcile } from "../errors/autoReconcile.js";
import { wasReported } from "../errors/reported.js";
import { useEffect, useRef, useState } from "react";
import { reconcileReviewSubmission } from "../reviewComments.js";
import type { Data } from "../services.js";
import { dataItems } from "../data-shapes.js";
import { stopConversationTurn } from "../conversationStop.js";
import { recoveredComposerOutcome } from "./recoveredComposerOutcome.js";
import type { ComposerContext } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";

export function useComposerRecovery(
  { project, thread, readAction, action }: ComposerContext,
  session: ComposerSession,
) {
  const { key, unknown, t, setDeliveryNotice, draft } = session;
  // 核对不出结果的那次发送；提示用原编号做键，和全局提示合并成一条。
  const [unresolved, setUnresolved] = useState<string | null>(null);
  const [unresolvedPending, setUnresolvedPending] = useState(false);
  const [reconcileNoticeAttempt, setReconcileNoticeAttempt] = useState(0);
  const [reconciling, setReconciling] = useState(false);
  const reconcilingRef = useRef(false);
  useEffect(() => {
    setReconciling(false);
    reconcilingRef.current = false;
    setUnresolved(null);
    setUnresolvedPending(false);
    setReconcileNoticeAttempt(0);
  }, [key]);
  useEffect(() => {
    if (!unknown) return;
    const queued = recoverPendingDraft(key, unknown);
    const pendingOperation = project.pending.find(
      (entry: Data) => entry.params?.requestId === unknown,
    )?.operation;
    if (pendingOperation)
      safeWritePreference(`${key}:pending-operation`, JSON.stringify(pendingOperation));
    if (session.pending) return;
    const outcome = recoveredComposerOutcome(key, project, unknown, thread.id);
    if (!outcome) return;
    const turnStart = readingViews.get(
      JSON.stringify([project.id, thread.id, false]),
    )?.pendingTurnStart;
    if (outcome.accepted === false && turnStart?.requestId === unknown) cancelTurnStart(turnStart);
    const draftUnchanged =
      safeReadString(`${key}:pending-draft-version`) ===
      (composerDraftStorage.getItem(`${key}:version`) ?? "0");
    safeRemoveItem(`${key}:pending-draft-version`);
    safeRemoveItem(`${key}:pending`);
    safeRemoveItem(`${key}:pending-operation`);
    window.dispatchEvent(new Event("areal-snapshot-drain"));
    session.setUnknown(null);
    session.configuration.clear(unknown);
    setUnresolved(null);
    setUnresolvedPending(false);
    reconcileReviewSubmission(draft.reviewKey, unknown, outcome.accepted !== false);
    const wasGoal = safeReadString(`${key}:pending-goal`) === unknown;
    safeRemoveItem(`${key}:pending-goal`);
    const wasContinue = safeReadString(`${key}:pending-continue`) === unknown;
    safeRemoveItem(`${key}:pending-continue`);
    const wasConfigure = safeReadString(`${key}:pending-configure`) === unknown;
    safeRemoveItem(`${key}:pending-configure`);

    if (queued) {
      forgetPendingDraft(key, unknown);
      // 建会时已请求停止，只有原发送的权威回执能指定要中断的轮次。
      if (
        queued.stopOnAcceptance &&
        outcome.accepted === true &&
        outcome.threadId === thread.id &&
        outcome.operation?.method === "turn/start" &&
        typeof outcome.turnId === "string" &&
        outcome.turnId
      ) {
        const acceptedTurnId = outcome.turnId;
        const turns = dataItems(thread.turns);
        void stopConversationTurn(action, project, {
          ...thread,
          turns: turns.some((item: Data) => item.id === acceptedTurnId)
            ? turns
            : [...turns, { id: acceptedTurnId, status: "inProgress" }],
        }).catch(session.showDeliveryNotice);
      }
      updateDraft(
        key,
        queued.id,
        outcome.accepted === false
          ? { status: "failed", reason: t("chat.queue.rejected") }
          : undefined,
      );
    } else {
      forgetPendingDraft(key, unknown);
    }
    const nextUnknown = nextUnknownDraftRequestId(key);
    if (nextUnknown && nextUnknown !== unknown) {
      writeSubmissionIdentity(`${key}:pending`, nextUnknown);
      session.setUnknown(nextUnknown);
    }
    if (wasConfigure && (outcome.status === "failed" || outcome.accepted === false))
      failWaitingDrafts(key, t("chat.queue.configureFailed"));
    if (outcome.status === "failed")
      setDeliveryNotice({ message: t("errors.turnFailed"), detail: outcome.message || undefined });
    else if (outcome.accepted === false)
      setDeliveryNotice({
        message: t(queued ? "chat.queue.rejected" : "errors.turnRejected"),
        detail: outcome.message || undefined,
      });
    else if (queued || wasContinue || wasConfigure) setDeliveryNotice(null);
    else if (wasGoal && draftUnchanged) {
      draft.clearText();
      draft.changeGoalMode(false);
    } else if (draftUnchanged) session.clear();
  }, [key, unknown, session.pending, session.outbox, project.pending, project.outcomes]);
  const reconcileUnknown = async (manual = false) => {
    const requestId = unknown;
    if (!requestId) return;
    if (manual) {
      if (reconcilingRef.current) return;
      reconcilingRef.current = true;
      setReconciling(true);
      setDeliveryNotice(null);
    }
    const startedKey = key;
    try {
      const result = await readAction("reconcile", {
        projectId: project.id,
        requestId,
      });
      if (!manual || session.activeKeyRef.current !== startedKey) return;
      const returnedOutcomes =
        result &&
        typeof result === "object" &&
        "outcomes" in result &&
        result.outcomes &&
        typeof result.outcomes === "object"
          ? (result.outcomes as Record<string, Data>)
          : undefined;
      const mergedOutcomes = { ...project.outcomes, ...returnedOutcomes };
      const outcome = mergedOutcomes[requestId];
      const settled = recoveredComposerOutcome(
        startedKey,
        { ...project, outcomes: mergedOutcomes },
        requestId,
        thread.id,
      );
      if (!settled) {
        setUnresolvedPending(outcome?.admissionState === "pending");
        setUnresolved(requestId);
        setReconcileNoticeAttempt((attempt) => attempt + 1);
      }
    } catch (cause) {
      if (!manual || session.activeKeyRef.current !== startedKey) return;
      if (!wasReported(cause)) setDeliveryNotice(presentError(t, cause));
    } finally {
      if (manual && session.activeKeyRef.current === startedKey) {
        reconcilingRef.current = false;
        setReconciling(false);
      }
    }
  };
  useAutoReconcile(
    unknown,
    project.state?.connected === true,
    () => reconcileUnknown(false),
    () => {
      // 自动核对结束只提示；原身份和草稿仍由权威回执结算。
      setUnresolvedPending(
        unknown ? project.outcomes?.[unknown]?.admissionState === "pending" : false,
      );
      setUnresolved(unknown);
    },
  );
  return {
    unresolved,
    unresolvedPending,
    reconcileNoticeAttempt,
    setUnresolved,
    setUnresolvedPending,
    reconciling,
    reconcileUnknown,
  };
}
export type ComposerRecovery = ReturnType<typeof useComposerRecovery>;
