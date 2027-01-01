import { nextDraftKey, releaseDraftFocus } from "./draft-composer/firstTurn.js";
import {
  enqueueDraft,
  failDraftsForCreation,
  forgetPendingDraft,
  forgetPipelinedPendingDraft,
  listPipelinedPendingDrafts,
  markPipelinedStop,
  popLastWaitingDraft,
  popWaitingDraftById,
  readOutbox,
  retainPipelinedPendingDrafts,
  restorePipelinedFollowUps,
  savePendingDraft,
  savePipelinedPendingDraft,
  transferOutbox,
  transferPipelinedPendingDrafts,
  updateDraft,
  upsertDraft,
  useOutbox,
  type OutgoingDraft,
} from "./composer/outbox.js";
import {
  captureMessageContextForKey,
  restoreMessageContext,
  restoreMessageContextForKey,
} from "./ComposerSubmission.js";
import {
  addConversationSelection,
  consumeConversationSelections,
  conversationSelectionScope,
  readConversationSelections,
} from "./conversationSelectionReference.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { composerDraftStorage } from "./composerDraftStorage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { recordRendererError } from "./resilience/rendererErrorBuffer.js";
import {
  readSubmissionIdentityJson,
  safeReadString,
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "./resilience/safeStorage.js";
import { consumeSnapShotFiles, moveSnapShotDraft } from "./snapshots/drafts.js";
import { requestTurnStart, cancelTurnStart, type TurnStartRequest } from "./readingViews.js";
import type { DraftComposerProps } from "./draftComposerTypes.js";
import {
  acceptPendingMessage,
  getPendingMessage,
  setPendingMessage,
  type PendingMessage,
} from "./pendingMessage.js";
import { setApplicationPreferences } from "./settings/applicationPreferences.js";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  composerInput,
  hasMissingComposerFiles,
  isComposerFile,
  type ComposerDraftAttachment,
} from "./ComposerAttachments.js";
import { transferComposerPlugins } from "./ComposerPlugins.js";
import { transferComposerSkills } from "./ComposerSkills.js";
import { outcomeUnknown, type Data } from "./services.js";
import { recoveredOutcome, recoveryMessage, type RecoveryFailure } from "./recoveryPresentation.js";
import { detachReviewComments, transferNewReviewComments } from "./reviewComments.js";
import {
  attachmentDrafts,
  attachmentErrors,
  sending,
  subscribeSending,
  markSending,
  stageThreadDraft,
} from "./Composer.js";
import { recordComposerConfigHandoff } from "./composer/handoffConfig.js";
import { stopSpecificTurn } from "./conversationStop.js";
import { useBrowserDraftPreparation } from "./draft-composer/useBrowserDraftPreparation.js";
import { renderDraftComposerSurface } from "./draft-composer/DraftComposerSurface.js";
import { useDraftEditor, type DraftEditor } from "./draft-composer/useDraftEditor.js";
import {
  makeCreationRequest,
  readPendingCreateId,
  validateDraftReferences,
} from "./draft-composer/creationRequest.js";
import { sendFirstDraftTurn } from "./draft-composer/sendFirstDraftTurn.js";
import { useWorktreeProgress, type ActiveCreation } from "./draft-composer/useWorktreeProgress.js";

export { validateDraftCreation } from "./draft-composer/creationRequest.js";

// 清除持久草稿后，旧视图只展示原请求的选择，直到导航完成或被另一次选择取代。
function submittedChoices(requestId: string, editor: DraftEditor) {
  return {
    requestId,
    effectiveModel: editor.effectiveModel,
    currentModel: editor.currentModel,
    effort: editor.effort,
    serviceTier: editor.serviceTier,
    models: editor.models,
    modelReady: editor.modelReady,
    permission: editor.permission,
    plan: editor.plan,
    chosenProfile: editor.chosenProfile,
    preferenceNotice: editor.preferenceNotice,
  };
}

export function DraftComposer(props: DraftComposerProps) {
  const { project, draftKey, readAction, onOpen, onWorktreeCreated, worktree, prepareProject } =
    props;
  const key = draftKey ?? `areal-gui:draft:${project.id}:new`;
  const [initialPendingCreate] = useState(() => readPendingCreateId(key));
  const [unknown, setUnknown] = useState<string | null>(initialPendingCreate.requestId);
  const corruptPendingCreate = initialPendingCreate.corrupt;
  const [checkingCreation, setCheckingCreation] = useState(false);
  const creationCheck = useRef<symbol | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const acceptedRecovery = useRef<string | null>(null);
  const [handoff, setHandoff] = useState<ReturnType<typeof submittedChoices>>();
  const [activeCreation, setActiveCreation] = useState<ActiveCreation>();
  const stoppedCreation = useRef(new Set<string>());
  const [cancellingCreation, setCancellingCreation] = useState(false);
  const [sourceRetry, setSourceRetry] = useState<string>();
  const busy = useSyncExternalStore(subscribeSending, () => sending.has(key));
  const outbox = useOutbox(key);
  const inFlightCreate = useRef<{
    creationCommandId: string;
    ownerId: string;
    firstText: string;
    firstContext?: ReturnType<typeof captureMessageContextForKey>;
    oneRtt: boolean;
    canPipeline: boolean;
    pipelineBlocked: boolean;
    creationFailed: boolean;
    stopRequested: boolean;
    stopDispatched: boolean;
    stopSettlement?: Promise<boolean>;
    firstDispatched: boolean;
    firstSendRequestId?: string;
    firstTurnId?: string;
    firstPromise?: Promise<Data>;
    firstError?: unknown;
    dispatchedFollowUpIds: Set<string>;
    threadId?: string;
    outboxTransferred: boolean;
    targetKeyRef: { current: string | undefined };
  } | null>(null);
  const draftGenerationRef = useRef(0);
  const stashedDraftRef = useRef<{
    text: string;
    files: ComposerDraftAttachment[];
    context: ReturnType<typeof captureMessageContextForKey>;
    editingItem?: OutgoingDraft;
  } | null>(null);
  const isPendingCreationDispatched = (requestId: string) => {
    const loadedFrozen = readSubmissionIdentityJson<{
      requestId?: unknown;
      firstMessage?: unknown;
    }>(`${key}:pending-create-request`);
    const hadOneRttFirstMessage =
      loadedFrozen.status === "ok" &&
      loadedFrozen.value.requestId === requestId &&
      loadedFrozen.value.firstMessage !== undefined;
    return (
      hadOneRttFirstMessage ||
      listPipelinedPendingDrafts(key).some(
        (row) => row.creationCommandId === requestId && row.id === requestId,
      )
    );
  };
  const resolveDraftTextKey = () => {
    const pendingId = readPendingCreateId(key).requestId;
    return pendingId && isPendingCreationDispatched(pendingId) ? nextDraftKey(key, pendingId) : key;
  };
  const editor = useDraftEditor(
    props,
    key,
    !!unknown || corruptPendingCreate,
    busy && activeCreation?.worktree === true,
    busy,
    resolveDraftTextKey,
  );
  const {
    t,
    api,
    files,
    comments,
    profileSelection,
    goalMode,
    clear,
    mounted,
    workspaceReferencePending,
    setDraftError,
    readOnly,
    desktopUnsupported,
    executionReady,
    submitDisabled,
    annotationBlocked,
    skills,
  } = editor;
  const ownsSharedEditor = () =>
    mounted.current && (!props.persistentEditor || props.persistentEditor.isOwnedBy(key));
  const stopCommandKey = `${key}:pending-create-stop-command`;
  const readPendingCreateStopCommand = (
    creationRequestId: string,
    threadId?: string,
    turnId?: string,
  ) => {
    const loaded = readSubmissionIdentityJson<{
      creationRequestId?: unknown;
      threadId?: unknown;
      turnId?: unknown;
      stopCommandId?: unknown;
    }>(stopCommandKey);
    if (loaded.status === "missing") return undefined;
    if (loaded.status !== "ok") return null;
    const value = loaded.value;
    if (
      value.creationRequestId !== creationRequestId ||
      typeof value.threadId !== "string" ||
      !value.threadId ||
      typeof value.turnId !== "string" ||
      !value.turnId ||
      typeof value.stopCommandId !== "string" ||
      !value.stopCommandId
    )
      return null;
    if (threadId && value.threadId !== threadId) return null;
    if (turnId && value.turnId !== turnId) return null;
    return {
      creationRequestId,
      threadId: value.threadId,
      turnId: value.turnId,
      stopCommandId: value.stopCommandId,
    };
  };
  const ensurePendingCreateStopCommand = (
    creationRequestId: string,
    threadId: string,
    turnId: string,
  ) => {
    const existing = readPendingCreateStopCommand(creationRequestId, threadId, turnId);
    // 仅确认记录不存在时才分配编号，读失败或身份不符时禁止覆盖原命令。
    if (existing !== undefined) return existing?.stopCommandId ?? null;
    const stopCommandId = crypto.randomUUID();
    const persisted = writeSubmissionIdentity(
      stopCommandKey,
      JSON.stringify({ creationRequestId, threadId, turnId, stopCommandId }),
    );
    return persisted.ok ? stopCommandId : null;
  };
  const clearPendingCreateStop = () => {
    safeRemoveItem(`${key}:pending-create-stop`);
    safeRemoveItem(stopCommandKey);
  };
  const isTurnAlreadyTerminal = (threadId: string, turnId: string) => {
    const thread = project.threads?.[threadId];
    const turn = Array.isArray(thread?.turns)
      ? thread.turns.find((item: Data) => item?.id === turnId)
      : undefined;
    return (
      typeof turn?.status === "string" &&
      (turn.status === "completed" || turn.status === "interrupted" || turn.status === "failed")
    );
  };
  const isStopOutcomeAccepted = (
    outcomes: Record<string, Data> | undefined,
    stopCommandId: string,
    threadId: string,
  ) => {
    const mergedOutcomes = { ...project.outcomes, ...outcomes };
    const settled = recoveredOutcome(
      { ...project, outcomes: mergedOutcomes },
      stopCommandId,
      threadId,
      {
        requestId: stopCommandId,
        method: "turn/interrupt",
        target: { kind: "thread", threadId },
      },
    );
    if (settled?.accepted === true || settled?.status === "completed") return true;
    const direct = mergedOutcomes[stopCommandId];
    return Boolean(
      direct &&
      (!direct.operation ||
        (direct.operation.requestId === stopCommandId &&
          direct.operation.method === "turn/interrupt")) &&
      (!direct.threadId || direct.threadId === threadId) &&
      (direct.accepted === true || direct.status === "completed"),
    );
  };
  const hasUnsettledCreateStop = Boolean(
    unknown && safeReadString(`${key}:pending-create-stop`) === unknown,
  );
  const forgetCreationPipelined = (creationCommandId: string) => {
    for (const saved of listPipelinedPendingDrafts(key)) {
      if (saved.creationCommandId === creationCommandId) {
        forgetPipelinedPendingDraft(key, saved.requestId);
      }
    }
  };
  const requestStopOnCreatedThread = (
    ownerId: string,
    threadId: string,
    tracker: NonNullable<typeof inFlightCreate.current>,
  ) => {
    if (tracker.stopDispatched) return;
    tracker.stopDispatched = true;
    void props
      .action("queueEdit", {
        projectId: ownerId,
        threadId,
        operation: "pause",
        requestId: crypto.randomUUID(),
        expectedRevision: 0,
      })
      .catch((cause: unknown) => {
        recordRendererError({
          source: "session-observation",
          scope: "draft.stopCreation.queuePause",
          cause,
        });
      });
    const interruptTurn = async (turnId: string | undefined) => {
      if (!turnId) return false;
      const stopCommandId = tracker.oneRtt
        ? safeReadString(`${key}:pending-create-stop`) === tracker.creationCommandId &&
          ensurePendingCreateStopCommand(tracker.creationCommandId, threadId, turnId)
        : crypto.randomUUID();
      if (!stopCommandId) {
        if (mounted.current) setDraftError(t("chat.composer.sendIdentityUnavailable"));
        return false;
      }
      try {
        await props.action("stop", {
          projectId: ownerId,
          threadId,
          turnId,
          requestId: stopCommandId,
        });
        return true;
      } catch (cause) {
        const failure = cause as RecoveryFailure;
        if (failure.code === "TARGET_CHANGED" && !outcomeUnknown(failure)) return true;
        recordRendererError({
          source: "session-observation",
          scope: "draft.stopCreation.interrupt",
          cause,
        });
        if (mounted.current) setDraftError(recoveryMessage(failure));
        return false;
      }
    };
    if (tracker.oneRtt || tracker.firstTurnId) {
      tracker.stopSettlement = interruptTurn(tracker.firstTurnId);
    } else if (tracker.firstPromise) {
      void tracker.firstPromise.then(
        (sent) => {
          const receipt = sent as Data | undefined;
          const turnId =
            receipt && typeof receipt === "object" && typeof receipt.turnId === "string"
              ? receipt.turnId
              : undefined;
          void interruptTurn(turnId);
        },
        (cause: unknown) => {
          recordRendererError({
            source: "session-observation",
            scope: "draft.stopCreation.awaitFirst",
            cause,
          });
        },
      );
    }
  };
  const focusTarget = useRef<string | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (focusTarget.current) releaseDraftFocus(focusTarget.current, api.current);
    },
    [key],
  );
  const recoveredDraftText = (nextKey: string, dispatched: boolean) =>
    [dispatched ? null : composerDraftStorage.getItem(key), composerDraftStorage.getItem(nextKey)]
      .filter(Boolean)
      .join("\n\n");
  const failRecoveredCreation = (requestId: string, outcome: Data) => {
    const reason =
      outcome.admissionState === "notAdmitted"
        ? t("recovery.creationNotAdmitted")
        : outcome.message || "创建对话未完成，草稿已保留，请检查后重试。";
    const nextKey = nextDraftKey(key, requestId);
    if (composerDraftStorage.getItem(nextKey) !== null) {
      const restored = recoveredDraftText(nextKey, false);
      if (composerDraftStorage.setItem(key, restored)) composerDraftStorage.removeItem(nextKey);
    }
    failDraftsForCreation(key, requestId, reason);
    forgetCreationPipelined(requestId);
    safeRemoveItem(`${key}:pending-create`);
    safeRemoveItem(`${key}:pending-create-request`);
    clearPendingCreateStop();
    setUnknown(null);
    const restoredText = composerDraftStorage.getItem(key) ?? "";
    editor.setText(restoredText);
    if (ownsSharedEditor()) {
      api.current?.setText(restoredText, !api.current.isFocused());
    }
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
    setDraftError(reason);
  };
  const finishRecoveredCreation = async (
    id: string,
    creationOutcome?: Data,
    worktreeRecord?: Data,
    retryStop = false,
  ) => {
    if (!unknown || acceptedRecovery.current === unknown) return;
    const recoveredRequestId = unknown;
    const nextKey = nextDraftKey(key, recoveredRequestId);
    const recoveredTurnId =
      typeof creationOutcome?.turnId === "string" && creationOutcome.turnId
        ? creationOutcome.turnId
        : typeof worktreeRecord?.turnId === "string" && worktreeRecord.turnId
          ? worktreeRecord.turnId
          : undefined;
    const loadedFrozen = readSubmissionIdentityJson<{
      requestId?: unknown;
      firstMessage?: unknown;
    }>(`${key}:pending-create-request`);
    const hadOneRttFirstMessage =
      (loadedFrozen.status === "ok" && loadedFrozen.value.firstMessage !== undefined) ||
      Boolean(recoveredTurnId);
    const stopOnAcceptance = safeReadString(`${key}:pending-create-stop`) === recoveredRequestId;
    if (stopOnAcceptance && hadOneRttFirstMessage && !recoveredTurnId) {
      // 已请求停止 1-RTT 建会但尚未对账出真实 turnId：保留恢复锁与停止标记，禁止跳过中断直接放行。
      setDraftError(t("recovery.sendStillPending"));
      return;
    }
    acceptedRecovery.current = recoveredRequestId;
    if (stopOnAcceptance) {
      const existingStop = recoveredTurnId
        ? readPendingCreateStopCommand(recoveredRequestId, id, recoveredTurnId)
        : undefined;
      if (!existingStop)
        void props
          .action("queueEdit", {
            projectId: project.id,
            threadId: id,
            operation: "pause",
            requestId: crypto.randomUUID(),
            expectedRevision: 0,
          })
          .catch((cause: unknown) => {
            recordRendererError({
              source: "session-observation",
              scope: "draft.recoverStopCreation.queuePause",
              cause,
            });
          });
      if (recoveredTurnId) {
        let stopSettled = isTurnAlreadyTerminal(id, recoveredTurnId);
        if (!stopSettled && existingStop) {
          if (isStopOutcomeAccepted(undefined, existingStop.stopCommandId, id)) {
            stopSettled = true;
          } else {
            try {
              const reconciledStop = await readAction("reconcile", {
                projectId: project.id,
                requestId: existingStop.stopCommandId,
              });
              if (!mounted.current || readPendingCreateId(key).requestId !== recoveredRequestId) {
                acceptedRecovery.current = null;
                return;
              }
              if (
                isStopOutcomeAccepted(
                  reconciledStop?.outcomes as Record<string, Data> | undefined,
                  existingStop.stopCommandId,
                  id,
                )
              ) {
                stopSettled = true;
              }
            } catch (cause) {
              if (acceptedRecovery.current === recoveredRequestId) acceptedRecovery.current = null;
              if (!mounted.current || readPendingCreateId(key).requestId !== recoveredRequestId)
                return;
              recordRendererError({
                source: "session-observation",
                scope: "draft.recoverStopCreation.reconcile",
                cause,
              });
              setDraftError(recoveryMessage(cause as RecoveryFailure));
              return;
            }
          }
        }
        // 重连只查已发出的停止请求。只有用户主动检查时才允许沿用原编号再次停止。
        if (!stopSettled && existingStop && !retryStop) {
          acceptedRecovery.current = null;
          return;
        }
        if (!stopSettled) {
          const stopCommandId = ensurePendingCreateStopCommand(
            recoveredRequestId,
            id,
            recoveredTurnId,
          );
          if (!stopCommandId) {
            acceptedRecovery.current = null;
            if (mounted.current) {
              setDraftError(t("chat.composer.sendIdentityUnavailable"));
            }
            return;
          }
          try {
            await props.action("stop", {
              projectId: project.id,
              threadId: id,
              turnId: recoveredTurnId,
              requestId: stopCommandId,
            });
          } catch (cause) {
            const failure = cause as RecoveryFailure;
            // 原 stopCommandId 已被 Host 明确判定 TARGET_CHANGED 说明该首轮已终态，无需再阻塞放行。
            const settledByTerminal = failure.code === "TARGET_CHANGED" && !outcomeUnknown(failure);
            if (!settledByTerminal) {
              recordRendererError({
                source: "session-observation",
                scope: "draft.recoverStopCreation.interrupt",
                cause,
              });
              acceptedRecovery.current = null;
              if (mounted.current) {
                setDraftError(recoveryMessage(failure));
              }
              return;
            }
          }
          if (!mounted.current || readPendingCreateId(key).requestId !== recoveredRequestId) {
            acceptedRecovery.current = null;
            return;
          }
        }
      }
    }
    transferNewReviewComments(project.id, id);
    const targetKey = `areal-gui:draft:${project.id}:${id}`;
    const genBeforeAwait = draftGenerationRef.current;
    // 原键保留首发的恢复副本。已派发时（含 1-RTT session.create(firstMessage)），即使下一份草稿为空也不能取回首发。
    const dispatched =
      hadOneRttFirstMessage ||
      listPipelinedPendingDrafts(key).some(
        (row) => row.creationCommandId === recoveredRequestId && row.id === recoveredRequestId,
      );
    stageThreadDraft(
      project.id,
      id,
      recoveredDraftText(nextKey, dispatched),
      attachmentDrafts.get(key) ?? [],
    );
    await moveSnapShotDraft(key, targetKey);
    if (!mounted.current || readPendingCreateId(key).requestId !== recoveredRequestId) return;
    if (draftGenerationRef.current !== genBeforeAwait && !dispatched) {
      composerDraftStorage.setItem(targetKey, recoveredDraftText(nextKey, false));
      const latestFiles = attachmentDrafts.get(key) ?? [];
      if (latestFiles.length) {
        const existing = attachmentDrafts.get(targetKey) ?? [];
        attachmentDrafts.set(targetKey, [
          ...existing,
          ...latestFiles.filter((file) => !existing.includes(file)),
        ]);
      }
    }
    composerDraftStorage.removeItem(nextKey);
    transferComposerSkills(key, targetKey);
    transferComposerPlugins(key, targetKey);
    transferOutbox(key, targetKey, recoveredRequestId);
    transferPipelinedPendingDrafts(key, targetKey, recoveredRequestId);
    if (goalMode) localStorage.setItem(`${targetKey}:goal`, "true");
    localStorage.removeItem(`${key}:pending-create`);
    localStorage.removeItem(`${key}:pending-create-request`);
    clearPendingCreateStop();
    onWorktreeCreated?.();
    setUnknown(null);
    clear();
    void onOpen(project.id, id);
  };
  const checkCreation = async (automatic = false) => {
    if (!unknown || creationCheck.current || acceptedRecovery.current === unknown) return;
    const requestId = unknown;
    const check = Symbol();
    creationCheck.current = check;
    const current = () =>
      mounted.current &&
      creationCheck.current === check &&
      acceptedRecovery.current !== requestId &&
      readPendingCreateId(key).requestId === requestId;
    setCheckingCreation(true);
    if (!automatic) setDraftError("");
    try {
      const loaded = readSubmissionIdentityJson<{
        requestId?: unknown;
        projectId?: unknown;
        worktree?: { mode?: unknown };
      }>(`${key}:pending-create-request`);
      const frozen = loaded.status === "ok" ? loaded.value : null;
      if (
        loaded.status === "corrupt" ||
        (frozen && (frozen.requestId !== requestId || frozen.projectId !== project.id))
      )
        throw new UiMessageError({ id: "worktree.recoveryMismatch" });
      const result = await readAction("reconcile", { projectId: project.id, requestId });
      if (!current()) return;
      const outcome = recoveredOutcome({ ...project, outcomes: result.outcomes }, requestId, "", {
        requestId,
        method: "areal/thread/start",
        target: { kind: "project" },
      });
      if (outcome?.status === "failed" || outcome?.accepted === false) {
        failRecoveredCreation(requestId, outcome);
        return;
      }
      // 空响应和未决回执都不能证明缺失。普通建会的 notFound 只有原编号，没有 operation。
      const receipt = result.outcomes?.[requestId];
      const missing =
        receipt?.admissionState === "notFound" &&
        !receipt.operation &&
        receipt.accepted === undefined &&
        !receipt.status &&
        !receipt.threadId;
      const worktreeRequested =
        !frozen || (frozen.worktree !== undefined && frozen.worktree?.mode !== "source");
      // 旧记录、未决停止或日志仍为 unknown 时，工作区可能已有独立的完成记录。
      if (
        worktreeRequested ||
        (hasUnsettledCreateStop && !outcome?.turnId) ||
        receipt?.admissionState === "unknown"
      ) {
        const record = await readAction("workspace", {
          projectId: project.id,
          operation: "worktreeRead",
          requestId,
        });
        if (!current()) return;
        if (record.state !== "missing") {
          if (
            record.kind === "thread" &&
            record.requestId === requestId &&
            record.projectId === project.id &&
            record.state === "ready" &&
            record.threadId &&
            (!outcome?.threadId || outcome.threadId === record.threadId)
          )
            await finishRecoveredCreation(record.threadId, outcome, record, !automatic);
          return;
        }
      }
      if (outcome?.accepted === true && outcome.threadId) {
        await finishRecoveredCreation(outcome.threadId, outcome, undefined, !automatic);
      } else if (missing && frozen && !hasUnsettledCreateStop) {
        retainCreation(true);
      }
    } catch (cause) {
      if (!current()) return;
      if (automatic)
        recordRendererError({
          source: "session-observation",
          scope: "draft.reconcileCreation",
          cause,
        });
      else setDraftError(recoveryMessage(cause as RecoveryFailure));
    } finally {
      if (creationCheck.current === check) {
        creationCheck.current = null;
        setCheckingCreation(false);
      }
    }
  };
  const retainCreation = (restoreFirst: boolean) => {
    if (
      !unknown ||
      acceptedRecovery.current === unknown ||
      readPendingCreateId(key).requestId !== unknown ||
      safeReadString(`${key}:pending-create-stop`) === unknown
    )
      return;
    const retainedRequestId = unknown;
    const nextKey = nextDraftKey(key, retainedRequestId);
    const dispatched = !restoreFirst && isPendingCreationDispatched(retainedRequestId);
    const promotedText = recoveredDraftText(nextKey, dispatched);
    const pipelinedRetention = retainPipelinedPendingDrafts(key, retainedRequestId);
    if (!pipelinedRetention.ok) {
      setDraftError(t("chat.composer.sendIdentityUnavailable"));
      return;
    }
    const persistedRetained = writeSubmissionIdentity(
      `${key}:retained-create:${retainedRequestId}`,
      JSON.stringify({
        requestId: retainedRequestId,
        request: localStorage.getItem(`${key}:pending-create-request`),
        ...(pipelinedRetention.retained.length ? { pipelined: pipelinedRetention.retained } : {}),
      }),
    );
    if (!persistedRetained.ok) {
      setDraftError(t("chat.composer.sendIdentityUnavailable"));
      return;
    }
    if (promotedText && !composerDraftStorage.setItem(key, promotedText)) {
      setDraftError(t("chat.composer.sendIdentityUnavailable"));
      return;
    }
    if (!promotedText) composerDraftStorage.removeItem(key);
    composerDraftStorage.removeItem(nextKey);
    failDraftsForCreation(key, retainedRequestId, t("recovery.createUnconfirmed"), {
      waitingOnly: true,
    });
    if (restoreFirst) {
      restorePipelinedFollowUps(key, pipelinedRetention.retained, t("chat.queue.rejected"));
    } else {
      // 用户主动离开未决建会时，已派发的追发仍只保留原请求记录，不能换号重放。
      for (const item of readOutbox(key)) {
        if (
          item.creationCommandId === retainedRequestId &&
          pipelinedRetention.retained.some((saved) => saved.requestId === item.requestId)
        ) {
          updateDraft(key, item.id);
        }
      }
    }
    localStorage.removeItem(`${key}:pending-create`);
    localStorage.removeItem(`${key}:pending-create-request`);
    setUnknown(null);
    setActiveCreation(undefined);
    setDraftRestored(restoreFirst);
    setDraftError("");
    editor.setText(promotedText);
    if (ownsSharedEditor()) {
      api.current?.setText(promotedText, !api.current.isFocused());
    }
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
    onWorktreeCreated?.();
  };
  useBrowserDraftPreparation(props, editor, {
    key,
    unknown,
    corruptPendingCreate,
    setUnknown,
    onFailure(requestId, accepted, failure) {
      if (accepted || failure.submissionUnknown) {
        writeSubmissionIdentity(`${key}:pending-create`, requestId);
        if (mounted.current) setUnknown(requestId);
      } else {
        safeRemoveItem(`${key}:pending-create-request`);
        if (mounted.current) return { issue: "rejected" };
      }
    },
  });
  useEffect(() => {
    if (!unknown || readPendingCreateId(key).requestId !== unknown) return;
    if (
      stoppedCreation.current.has(unknown) &&
      safeReadString(`${key}:pending-create-stop`) !== unknown
    )
      return;
    const outcome = recoveredOutcome(project, unknown, "", {
      requestId: unknown,
      method: "areal/thread/start",
      target: { kind: "project" },
    });
    const worktreeRecord = project.worktreeOperations?.findLast(
      (item: Data) => item.requestId === unknown,
    );
    if (outcome && (!outcome.operation || outcome.operation.method === "areal/thread/start")) {
      if (outcome.status === "failed" || outcome.accepted === false) {
        failRecoveredCreation(unknown, outcome);
        return;
      }
      if (outcome.threadId && outcome.accepted === true) {
        if (
          worktreeRecord &&
          (worktreeRecord.state !== "ready" || worktreeRecord.threadId !== outcome.threadId)
        )
          return;
        void finishRecoveredCreation(outcome.threadId, outcome, worktreeRecord).catch((cause) => {
          if (mounted.current) setDraftError(currentErrorText(cause));
        });
        return;
      }
    }
    if (worktreeRecord?.state === "ready" && worktreeRecord.threadId) {
      void finishRecoveredCreation(worktreeRecord.threadId, undefined, worktreeRecord).catch(
        (cause) => {
          if (mounted.current) setDraftError(currentErrorText(cause));
        },
      );
    }
  }, [unknown, project.pending.length, project.outcomes, project.worktreeOperations]);
  // 每次进入未决状态或连接恢复只读一次。断线、切换代际和离开草稿后，迟到的查询不能解锁新请求。
  useEffect(() => {
    if (
      !unknown ||
      !executionReady ||
      busy ||
      cancellingCreation ||
      readPendingCreateId(key).requestId !== unknown
    )
      return;
    void checkCreation(true);
    return () => {
      creationCheck.current = null;
      setCheckingCreation(false);
    };
  }, [
    unknown,
    executionReady,
    busy,
    cancellingCreation,
    project.id,
    project.core?.connectionGeneration,
  ]);
  const submit = async (value: string, selection = worktree) => {
    if (workspaceReferencePending) return;
    if (hasMissingComposerFiles(files)) {
      setDraftError(t("chat.composer.missingAttachmentsBlockSend"));
      return;
    }
    const submittedInput = composerInput(value, files);
    // 建会进行中（非 worktree / 非 goalMode）：立刻接收追发消息，清框保焦并入队 / 经 creationCommandId 管线化。
    if (sending.has(key)) {
      if (
        desktopUnsupported ||
        activeCreation?.worktree ||
        cancellingCreation ||
        goalMode ||
        unknown ||
        corruptPendingCreate ||
        annotationBlocked ||
        (!submittedInput.text.trim() &&
          !submittedInput.files.length &&
          !comments.length &&
          !skills.selected.length)
      )
        return;
      const inFlight = inFlightCreate.current;
      if (
        !inFlight ||
        inFlight.creationFailed ||
        stoppedCreation.current.has(inFlight.creationCommandId)
      )
        return;
      let capturedFollowUp: ReturnType<typeof captureMessageContextForKey>;
      try {
        capturedFollowUp = captureMessageContextForKey(key, project.id, "new");
      } catch (cause) {
        setDraftError(currentErrorText(cause));
        return;
      }
      const followFiles = [...files];
      const followUp: OutgoingDraft = {
        id: crypto.randomUUID(),
        text: value,
        files: followFiles,
        steer: false,
        status: "waiting",
        creationCommandId: inFlight.creationCommandId,
        context: capturedFollowUp,
      };
      const pending = getPendingMessage(key);
      draftGenerationRef.current += 1;
      if (pending?.firstTurn) {
        composerDraftStorage.removeItem(pending.firstTurn.nextKey);
      }
      if (inFlight.targetKeyRef.current) {
        composerDraftStorage.removeItem(inFlight.targetKeyRef.current);
        attachmentDrafts.delete(inFlight.targetKeyRef.current);
      }
      api.current?.clear();
      api.current?.focus();
      editor.setText("");
      editor.setFiles([]);
      attachmentDrafts.delete(key);
      void consumeSnapShotFiles(followFiles.filter(isComposerFile));
      editor.skills.clear();
      editor.plugins.clear();
      if (capturedFollowUp.comments.length) detachReviewComments(editor.reviewKey);
      if (capturedFollowUp.references.length)
        consumeConversationSelections(
          conversationSelectionScope(project.id, "new"),
          capturedFollowUp.references,
        );
      // 若之前因编辑排队行暂存了未发送草稿，提交完编辑行后立刻无损恢复原草稿。
      const stashed = stashedDraftRef.current;
      if (stashed) {
        stashedDraftRef.current = null;
        const restoreKey = pending?.firstTurn ? pending.firstTurn.nextKey : key;
        if (stashed.text) composerDraftStorage.setItem(restoreKey, stashed.text);
        if (stashed.files.length) {
          attachmentDrafts.set(key, stashed.files);
          editor.setFiles(stashed.files);
        }
        restoreMessageContextForKey(key, project.id, "new", stashed.context, { merge: true });
        if (ownsSharedEditor()) {
          api.current?.setText(stashed.text);
          api.current?.focus();
          queueMicrotask(() => {
            if (ownsSharedEditor()) api.current?.focus();
          });
        }
        editor.setText(stashed.text);
        window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
      }
      // 交接已完成（waitForReady 期间）：直接写入目标线程 outbox，绝不在 :new 遗留等待行。
      const outboxKey =
        inFlight.outboxTransferred && inFlight.targetKeyRef.current
          ? inFlight.targetKeyRef.current
          : key;
      // 严格 FIFO：一旦之前存在非纯文本/等待/未决追发项，后续纯文本追发也必须排队在其之后，禁止超车。
      const hasBlockingPrior = (outboxKey === key ? [key] : [key, outboxKey]).some((slot) =>
        readOutbox(slot).some(
          (item) =>
            item.creationCommandId === inFlight.creationCommandId &&
            (item.status === "waiting" || item.status === "unknown" || item.status === "failed"),
        ),
      );
      const isPureTextFollowUp =
        !followFiles.length &&
        !capturedFollowUp.skills.length &&
        !capturedFollowUp.plugins.length &&
        !capturedFollowUp.comments.length &&
        !capturedFollowUp.references.length;
      enqueueDraft(outboxKey, followUp);
      if (!isPureTextFollowUp || hasBlockingPrior) {
        inFlight.pipelineBlocked = true;
      }
      if (inFlight.canPipeline && !inFlight.pipelineBlocked && isPureTextFollowUp) {
        if (!inFlight.firstDispatched) {
          const firstReqId = crypto.randomUUID();
          const persistedFirst = savePipelinedPendingDraft(outboxKey, firstReqId, {
            id: inFlight.creationCommandId,
            text: inFlight.firstText,
            files: [],
            steer: false,
            status: "unknown",
            requestId: firstReqId,
            creationCommandId: inFlight.creationCommandId,
            context: inFlight.firstContext ?? {
              skills: [],
              plugins: [],
              references: [],
              comments: [],
            },
          });
          // 派发首条管线请求前必须持久化其恢复身份，防止刷新后丢失 send 1 对账记录。
          if (!persistedFirst) {
            inFlight.pipelineBlocked = true;
            return;
          }
          inFlight.firstDispatched = true;
          inFlight.firstSendRequestId = firstReqId;
          const firstPromise = props.action("send", {
            projectId: inFlight.ownerId,
            creationCommandId: inFlight.creationCommandId,
            requestId: firstReqId,
            text: inFlight.firstText,
          });
          // 防止建会拒绝时首条管线请求先于主流程 await 触发未捕获 rejection；建会成功后仍由主流程 await 抛出。
          void firstPromise.then(
            (sent) => {
              const receipt = sent as Data | undefined;
              if (receipt && typeof receipt === "object" && typeof receipt.turnId === "string") {
                inFlight.firstTurnId = receipt.turnId;
              }
            },
            (cause) => {
              inFlight.firstError = cause;
            },
          );
          inFlight.firstPromise = firstPromise;
        }
        const followReqId = crypto.randomUUID();
        // 派发管线追发前持久化请求身份，确保 UNKNOWN 或刷新后仍可进入 useComposerRecovery 对账恢复。
        const persistedFollow = savePipelinedPendingDraft(outboxKey, followReqId, {
          ...followUp,
          requestId: followReqId,
          status: "unknown",
        });
        if (!persistedFollow) {
          inFlight.pipelineBlocked = true;
          return;
        }
        // 建会缺失后追发已退回草稿，旧连接的迟到结果不能删除或重新锁定它。
        const stillPending = () =>
          inFlight.targetKeyRef.current ||
          listPipelinedPendingDrafts(key).some((saved) => saved.requestId === followReqId);
        inFlight.dispatchedFollowUpIds.add(followUp.id);
        const previousQueueIds = readOutbox(outboxKey)
          .map((row) => row.queueItemId)
          .filter((id): id is string => typeof id === "string" && id.length > 0);
        updateDraft(outboxKey, followUp.id, {
          status: "active",
          requestId: followReqId,
          previousQueueIds,
        });
        void props
          .action("send", {
            projectId: inFlight.ownerId,
            creationCommandId: inFlight.creationCommandId,
            requestId: followReqId,
            text: value,
          })
          .then(
            (sent) => {
              if (!stillPending()) return;
              const target = inFlight.targetKeyRef.current;
              forgetPipelinedPendingDraft(key, followReqId);
              if (target) forgetPipelinedPendingDraft(target, followReqId);
              const receipt = sent as Data | undefined;
              const queueItemId =
                receipt && typeof receipt === "object" && typeof receipt.queueItemId === "string"
                  ? receipt.queueItemId
                  : undefined;
              const queued = Boolean(
                receipt && typeof receipt === "object" && (receipt.queued === true || queueItemId),
              );
              if (queued && queueItemId) {
                const patch = {
                  status: "queued" as const,
                  queueItemId,
                  requestId:
                    receipt && typeof receipt === "object" && typeof receipt.commandId === "string"
                      ? receipt.commandId
                      : followReqId,
                };
                updateDraft(key, followUp.id, patch);
                if (target) updateDraft(target, followUp.id, patch);
              } else {
                updateDraft(key, followUp.id);
                if (target) updateDraft(target, followUp.id);
              }
            },
            (cause) => {
              if (!stillPending()) return;
              const target = inFlight.targetKeyRef.current;
              const err = cause as RecoveryFailure;
              if (
                inFlight.creationFailed ||
                (stoppedCreation.current.has(inFlight.creationCommandId) &&
                  !inFlight.dispatchedFollowUpIds.has(followUp.id))
              ) {
                forgetPipelinedPendingDraft(key, followReqId);
                if (target) forgetPipelinedPendingDraft(target, followReqId);
                return;
              }
              const unknownReqId = err.submissionUnknown
                ? (err.requestId ?? followReqId)
                : undefined;
              if (unknownReqId) {
                const dest = target ?? key;
                const unknownRow: OutgoingDraft = {
                  ...followUp,
                  status: "unknown",
                  requestId: unknownReqId,
                };
                savePipelinedPendingDraft(dest, unknownReqId, unknownRow);
                if (unknownReqId !== followReqId) {
                  forgetPipelinedPendingDraft(key, followReqId);
                  if (target) forgetPipelinedPendingDraft(target, followReqId);
                }
                if (target && !safeReadString(`${target}:pending`)) {
                  writeSubmissionIdentity(`${target}:pending`, unknownReqId);
                  savePendingDraft(target, unknownReqId, unknownRow);
                  if (err.outcome && "operation" in err.outcome) {
                    safeWritePreference(
                      `${target}:pending-operation`,
                      JSON.stringify(err.outcome.operation),
                    );
                  } else {
                    safeWritePreference(
                      `${target}:pending-operation`,
                      JSON.stringify({
                        method: "turn/start",
                        requestId: unknownReqId,
                        target: { kind: "project" },
                      }),
                    );
                  }
                }
                const patch = { status: "unknown" as const, requestId: unknownReqId };
                updateDraft(key, followUp.id, patch);
                if (target) updateDraft(target, followUp.id, patch);
                return;
              }
              forgetPipelinedPendingDraft(key, followReqId);
              if (target) forgetPipelinedPendingDraft(target, followReqId);
              const patch = { status: "failed" as const, reason: recoveryMessage(err) };
              updateDraft(key, followUp.id, patch);
              if (target) updateDraft(target, followUp.id, patch);
            },
          );
      }
      return;
    }
    if (
      desktopUnsupported ||
      (readOnly && goalMode) ||
      submitDisabled ||
      annotationBlocked ||
      (!submittedInput.text.trim() &&
        !submittedInput.files.length &&
        !comments.length &&
        !skills.selected.length) ||
      (goalMode && !submittedInput.text.trim())
    )
      return;
    setDraftRestored(false);
    const creationRequestId = crypto.randomUUID();
    const firstFiles: ComposerDraftAttachment[] = [...files];
    let firstContext: ReturnType<typeof captureMessageContextForKey> | undefined;
    const isRegularFirstTurn = !goalMode && selection?.mode !== "worktree";
    if (isRegularFirstTurn) {
      try {
        firstContext = captureMessageContextForKey(key, project.id, "new");
      } catch (cause) {
        setDraftError(currentErrorText(cause));
        return;
      }
    }
    const canOneRttFirstMessage =
      isRegularFirstTurn &&
      !firstFiles.length &&
      !firstContext?.comments.length &&
      !firstContext?.skills.length &&
      !firstContext?.plugins.length &&
      !firstContext?.references.length &&
      submittedInput.text.trim().length > 0;
    const creationTracker = {
      creationCommandId: creationRequestId,
      ownerId: project.id,
      firstText: value,
      firstContext,
      oneRtt: canOneRttFirstMessage,
      canPipeline: false,
      pipelineBlocked: false,
      creationFailed: false,
      stopRequested: false,
      stopDispatched: false,
      stopSettlement: undefined as Promise<boolean> | undefined,
      firstDispatched: false,
      firstSendRequestId: undefined as string | undefined,
      firstTurnId: undefined as string | undefined,
      firstPromise: undefined as Promise<Data> | undefined,
      firstError: undefined as unknown,
      dispatchedFollowUpIds: new Set<string>(),
      threadId: undefined as string | undefined,
      outboxTransferred: false,
      targetKeyRef: { current: undefined as string | undefined },
    };
    inFlightCreate.current = creationTracker;
    const submitted = submittedChoices(creationRequestId, editor);
    setHandoff(submitted);
    if (selection?.mode !== "worktree") {
      // 常规首发提交同步进入可停止态，直接从发送过渡到停止，消除预检异步期间的置灰发送闪变。
      setActiveCreation({
        requestId: creationRequestId,
        text: value,
        worktree: false,
      });
    }
    markSending(key, true);
    let preview: PendingMessage | undefined;
    if (isRegularFirstTurn && firstContext) {
      draftGenerationRef.current += 1;
      preview = {
        text: submittedInput.text,
        files: submittedInput.files,
        previousUserIds: [],
        // 1-RTT 建会附带首条消息时直接展示“正在发送消息”，消除“正在启动聊天”->“正在发送消息”的两段跳变。
        starting: !canOneRttFirstMessage,
        firstTurn: { requestId: creationRequestId, nextKey: nextDraftKey(key, creationRequestId) },
      };
      setPendingMessage(key, preview);
      // 首发提交立即捕获并清空正文、附件、Skill、插件、评论与引用，避免追发 2 误复制首发附件或覆盖下一草稿。
      api.current?.clear();
      editor.setText("");
      editor.setFiles([]);
      attachmentDrafts.delete(key);
      void consumeSnapShotFiles(firstFiles.filter(isComposerFile));
      editor.skills.clear();
      editor.plugins.clear();
      if (firstContext.comments.length) detachReviewComments(editor.reviewKey);
      if (firstContext.references.length)
        consumeConversationSelections(
          conversationSelectionScope(project.id, "new"),
          firstContext.references,
        );
    }
    setDraftError("");
    let turnStart: TurnStartRequest | undefined;
    let sendStarted = false;
    let targetKey: string | undefined;
    let first: (OutgoingDraft & { projectId: string; threadId: string }) | undefined;
    let opening = false;
    let markedTargetSending = false;
    let inFlightRequestId: string | undefined;
    const settle = () => {
      if (preview && getPendingMessage(key) === preview) setPendingMessage(key);
      setHandoff((current) => (current?.requestId === creationRequestId ? undefined : current));
    };
    try {
      const owner = prepareProject ? await prepareProject() : project;
      if (creationTracker.stopRequested || stoppedCreation.current.has(creationRequestId)) return;
      if (!readOnly && owner.desktopCapabilities?.currentCommands === false && !goalMode)
        throw new UiMessageError({ id: "backend.updateRequired" });
      await validateDraftReferences(
        readAction,
        owner,
        key,
        submittedInput.text,
        profileSelection,
        selection,
        t,
        firstContext ? { skills: firstContext.skills, plugins: firstContext.plugins } : undefined,
      );
      if (creationTracker.stopRequested || stoppedCreation.current.has(creationRequestId)) return;
      const creationRequest = makeCreationRequest(
        owner,
        selection,
        creationRequestId,
        editor,
        canOneRttFirstMessage ? { text: submittedInput.text } : undefined,
      );
      // 派发创建请求前必须持久落盘同一权威记录；存储满时阻断发送，避免刷新后丢失请求身份并重复建会。
      const persistedCreation = writeSubmissionIdentity(
        `${key}:pending-create-request`,
        JSON.stringify(creationRequest),
      );
      if (!persistedCreation.ok) {
        setDraftError("本地存储已满或不可用，无法安全保存原请求身份，已阻止发送。");
        return;
      }
      if (selection?.mode === "worktree") {
        setActiveCreation({
          requestId: creationRequestId,
          text: value,
          worktree: true,
        });
      }
      creationTracker.ownerId = owner.id;
      creationTracker.canPipeline =
        isRegularFirstTurn &&
        !firstFiles.length &&
        !firstContext?.comments.length &&
        !firstContext?.skills.length &&
        !firstContext?.plugins.length &&
        !firstContext?.references.length;
      if (creationTracker.oneRtt) {
        creationTracker.firstDispatched = true;
        creationTracker.firstSendRequestId = creationRequestId;
      }
      inFlightRequestId = creationRequestId;
      const result = await readAction("create", creationRequest);
      const oneRttTurnId =
        typeof result.turnId === "string" && result.turnId ? result.turnId : undefined;
      const oneRttQueueItemId =
        typeof result.queueItemId === "string" && result.queueItemId
          ? result.queueItemId
          : undefined;
      if (creationTracker.oneRtt && !oneRttTurnId && !oneRttQueueItemId) {
        throw Object.assign(new Error("创建结果尚未确认，草稿已保留。"), {
          requestId: creationRequestId,
          submissionUnknown: true,
        });
      }
      inFlightRequestId = undefined;
      creationTracker.threadId = result.threadId;
      // 交接前写入本次已提交的配置快照，防止进入新会话后在 session.open / inspect 返回前闪现占位条、丢失只读预设或默认思考强度跳变。
      recordComposerConfigHandoff(owner.id, result.threadId, {
        fromDraft: true,
        model: creationRequest.model ?? null,
        modelName: submitted.currentModel?.displayName ?? submitted.currentModel?.modelId,
        parameters: creationRequest.parameters,
        resolvedParameters: {
          ...(submitted.effort ? { reasoningEffort: submitted.effort } : {}),
          ...(submitted.serviceTier ? { serviceTier: submitted.serviceTier } : {}),
        },
        options: creationRequest.options,
        ...(submitted.chosenProfile
          ? {
              profile: {
                id: submitted.chosenProfile.id,
                revision: submitted.chosenProfile.revision,
                readOnly: submitted.chosenProfile.readOnly === true,
              },
              ...(submitted.chosenProfile.readOnly === true ? { readOnly: true } : {}),
            }
          : {}),
        ...(owner.core?.features?.permissionPresets === true
          ? {
              permissions: {
                reviewer: "model",
                fullAccessAvailable: owner.core.features.permissionFullAccess === true,
                resources: "deployment",
              },
            }
          : {}),
      });
      if (oneRttTurnId) creationTracker.firstTurnId = oneRttTurnId;
      if (creationTracker.stopRequested) {
        if (!creationTracker.firstDispatched) {
          safeRemoveItem(`${key}:pending-create`);
          safeRemoveItem(`${key}:pending-create-request`);
          clearPendingCreateStop();
          return;
        }
        // 已派发的请求仍走同一交接和核对路径，保留下一草稿与未决身份。
        requestStopOnCreatedThread(owner.id, result.threadId, creationTracker);
      }
      onWorktreeCreated?.();
      const handoff = preview?.firstTurn;
      const nextFiles = attachmentDrafts.get(key) ?? [];
      targetKey = handoff
        ? `areal-gui:draft:${owner.id}:${result.threadId}`
        : stageThreadDraft(owner.id, result.threadId, value, firstFiles);
      if (handoff) attachmentDrafts.set(targetKey, nextFiles);
      creationTracker.targetKeyRef.current = targetKey;
      // 截图迁移期间编辑器继续独占 nextKey，所有首发路径都须在迁移后重新检查停止请求。
      await moveSnapShotDraft(key, targetKey);
      // Esc 可能发生在建会或截图搬运期间。停止未结算时保留原建会身份和下一草稿。
      if (creationTracker.oneRtt && creationTracker.stopSettlement) {
        const settled = await creationTracker.stopSettlement;
        if (!settled || readPendingCreateId(key).requestId !== creationRequestId) {
          await moveSnapShotDraft(targetKey, key);
          attachmentDrafts.delete(targetKey);
          targetKey = undefined;
          if (readPendingCreateId(key).requestId === creationRequestId) {
            writeSubmissionIdentity(`${key}:pending-create`, creationRequestId);
            if (mounted.current) setUnknown(creationRequestId);
          }
          return;
        }
      }
      if (stoppedCreation.current.has(creationRequestId) && !creationTracker.firstDispatched) {
        await moveSnapShotDraft(targetKey, key);
        attachmentDrafts.delete(targetKey);
        composerDraftStorage.removeItem(targetKey);
        targetKey = undefined;
        // 工作树取消仍由原取消请求核对结果。
        if (selection?.mode !== "worktree") {
          safeRemoveItem(`${key}:pending-create`);
          safeRemoveItem(`${key}:pending-create-request`);
        }
        return;
      }
      if (handoff && firstContext) {
        const oldNextKey = handoff.nextKey;
        const nextText = composerDraftStorage.getItem(oldNextKey) ?? "";
        const stashed = stashedDraftRef.current;
        const mergedText = [nextText, stashed?.text].filter(Boolean).join("\n\n");
        if (mergedText) composerDraftStorage.setItem(targetKey, mergedText);
        else composerDraftStorage.removeItem(targetKey);
        composerDraftStorage.removeItem(oldNextKey);
        handoff.nextKey = targetKey;
        // 预放的附件可能已被用户移除，目标侧只补入迁移期间新到达的截图。
        const movedFiles = (attachmentDrafts.get(targetKey) ?? []).filter(
          (file) => !nextFiles.includes(file),
        );
        const mergedFiles = [
          ...new Set([
            ...movedFiles,
            ...(attachmentDrafts.get(key) ?? []),
            ...(stashed?.files ?? []),
          ]),
        ];
        if (mergedFiles.length) attachmentDrafts.set(targetKey, mergedFiles);
        else attachmentDrafts.delete(targetKey);
        if (stashed) {
          restoreMessageContextForKey(targetKey, owner.id, result.threadId, stashed.context, {
            merge: true,
          });
          stashedDraftRef.current = null;
        }
        // transferNewReviewComments 同时搬运首发已解绑的评论记录与下一草稿新挂载的评论。
        transferNewReviewComments(owner.id, result.threadId);
        transferComposerSkills(key, targetKey);
        transferComposerPlugins(key, targetKey);
        const nextReferences = readConversationSelections(
          conversationSelectionScope(owner.id, "new"),
        );
        for (const reference of nextReferences) {
          addConversationSelection(
            conversationSelectionScope(owner.id, result.threadId),
            reference,
          );
        }
        if (nextReferences.length) {
          consumeConversationSelections(
            conversationSelectionScope(owner.id, "new"),
            nextReferences,
          );
        }
        if (!creationTracker.oneRtt) {
          first = {
            id: handoff.requestId,
            projectId: owner.id,
            threadId: result.threadId,
            text: value,
            files: firstFiles,
            steer: false,
            status: "active",
            ...(creationTracker.firstSendRequestId
              ? { requestId: creationTracker.firstSendRequestId }
              : {}),
            context: firstContext,
          };
          // 将首发纳入 targetKey 的活动 outbox（原子 upsert），防止 Composer 切入时锁死后续输入。
          upsertDraft(targetKey, first);
        }
        focusTarget.current = targetKey;
      } else {
        transferNewReviewComments(owner.id, result.threadId);
        transferComposerSkills(key, targetKey);
        transferComposerPlugins(key, targetKey);
        if (goalMode) localStorage.setItem(`${targetKey}:goal`, "true");
      }
      transferOutbox(key, targetKey, creationRequestId);
      transferPipelinedPendingDrafts(key, targetKey, creationRequestId);
      creationTracker.outboxTransferred = true;
      const transferredUnknown = readOutbox(targetKey).find(
        (item) => item.status === "unknown" && item.requestId && item.id !== first?.id,
      );
      if (transferredUnknown?.requestId && !safeReadString(`${targetKey}:pending`)) {
        writeSubmissionIdentity(`${targetKey}:pending`, transferredUnknown.requestId);
        savePendingDraft(targetKey, transferredUnknown.requestId, transferredUnknown);
        if (!safeReadString(`${targetKey}:pending-operation`)) {
          safeWritePreference(
            `${targetKey}:pending-operation`,
            JSON.stringify({
              method: "turn/start",
              requestId: transferredUnknown.requestId,
              target: { kind: "project" },
            }),
          );
        }
      }
      // 仅在 outbox 与管线恢复身份完成搬运到 targetKey 后才清理原建会记录 C0，确保交接中途刷新不丢 send 1/2。
      safeRemoveItem(`${key}:pending-create`);
      safeRemoveItem(`${key}:pending-create-request`);
      clearPendingCreateStop();
      if (!creationTracker.oneRtt) {
        markSending(targetKey, true);
        markedTargetSending = true;
      }
      if (!goalMode) {
        turnStart = requestTurnStart(owner.id, result.threadId);
        setPendingMessage(targetKey, {
          firstTurn: preview?.firstTurn,
          draftId: first?.id ?? handoff?.requestId,
          commandId: creationTracker.oneRtt
            ? (result.commandId ?? creationRequestId)
            : creationTracker.firstSendRequestId,
          ...(creationTracker.oneRtt && typeof result.operationId === "string"
            ? { operationId: result.operationId }
            : {}),
          ...(creationTracker.oneRtt && oneRttTurnId ? { turnId: oneRttTurnId } : {}),
          ...(creationTracker.oneRtt && oneRttQueueItemId
            ? { queueItemId: oneRttQueueItemId }
            : {}),
          ...(creationTracker.oneRtt ? { accepted: true } : {}),
          text: submittedInput.text,
          files: submittedInput.files,
          previousUserIds: [],
        });
      }
      clear(Boolean(handoff && firstContext));
      // 首条模型请求仍在等待时，也应立即打开已受理的任务。
      let opened: Promise<void> | undefined;
      if (mounted.current) {
        opened = Promise.resolve(onOpen(owner.id, result.threadId)).then(settle, settle);
        opening = true;
      }
      if (creationTracker.oneRtt) {
        sendStarted = true;
        if (opened) await opened;
      } else if (creationTracker.firstDispatched && creationTracker.firstPromise) {
        sendStarted = true;
        inFlightRequestId = creationTracker.firstSendRequestId;
        const sent = await creationTracker.firstPromise;
        inFlightRequestId = undefined;
        if (creationTracker.firstSendRequestId) {
          forgetPipelinedPendingDraft(key, creationTracker.firstSendRequestId);
          forgetPipelinedPendingDraft(targetKey, creationTracker.firstSendRequestId);
        }
        const stopRequested = Boolean(
          creationTracker.stopRequested || getPendingMessage(targetKey)?.stopRequested,
        );
        acceptPendingMessage(targetKey, {
          commandId: sent?.commandId ?? creationTracker.firstSendRequestId,
          operationId: sent?.operationId,
          turnId: sent?.turnId,
          queueItemId: sent?.queueItemId,
        });
        if (!sent?.queued && stopRequested && typeof sent?.turnId === "string" && sent.turnId) {
          void stopSpecificTurn(
            props.action,
            owner,
            owner.state?.threads?.[result.threadId] ?? { id: result.threadId, turns: [] },
            sent.turnId,
          ).catch((cause: unknown) => {
            recordRendererError({
              source: "session-observation",
              scope: "draft.pipelinedFirstTurn.stop",
              cause,
            });
          });
        }
      } else {
        await sendFirstDraftTurn(props, {
          first,
          owner,
          threadId: result.threadId,
          value,
          files: firstFiles,
          submittedInput,
          targetKey,
          t,
          goalMode,
          onDispatch(requestId) {
            inFlightRequestId = requestId;
            if (!goalMode && requestId) sendStarted = true;
          },
        });
      }
      if (first) {
        forgetPendingDraft(targetKey);
        updateDraft(targetKey, first.id);
      } else if (!creationTracker.oneRtt) {
        composerDraftStorage.removeItem(targetKey);
        window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: targetKey }));
      }
    } catch (e) {
      const targetStopRequested = Boolean(targetKey && getPendingMessage(targetKey)?.stopRequested);
      if (targetKey) setPendingMessage(targetKey);

      const failure = e as RecoveryFailure;
      if (stoppedCreation.current.has(creationRequestId) && !creationTracker.firstDispatched)
        return;
      // 建会、首条消息与目标各有自己的回执；附件的未决结果仍留在附件上。
      const requestId =
        failure.submissionUnknown && inFlightRequestId
          ? (failure.requestId ?? inFlightRequestId)
          : undefined;
      if (!sendStarted || !requestId) cancelTurnStart(turnStart);
      if (!requestId && creationTracker.firstSendRequestId) {
        forgetPipelinedPendingDraft(key, creationTracker.firstSendRequestId);
        if (targetKey) forgetPipelinedPendingDraft(targetKey, creationTracker.firstSendRequestId);
      }
      if (first && targetKey) {
        if (requestId) {
          first = {
            ...first,
            stopOnAcceptance: Boolean(creationTracker.stopRequested || targetStopRequested),
          };
          savePendingDraft(targetKey, requestId, first);
        } else forgetPendingDraft(targetKey);
        if (
          !requestId &&
          !creationTracker.stopRequested &&
          !composerDraftStorage.getItem(targetKey) &&
          !attachmentDrafts.get(targetKey)?.length &&
          restoreMessageContext(first.projectId, first.threadId, first.context)
        ) {
          // 明确拒绝并回填草稿前，原子移除 outbox 中对应的 active 首发行，避免残留幽灵 active 卡死队列。
          updateDraft(targetKey, first.id);
          composerDraftStorage.setItem(targetKey, value);
          attachmentDrafts.set(targetKey, firstFiles);
          window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: targetKey }));
        } else {
          // 原子替换 active 首发行（而非 enqueue 重复 ID），确保 takeDraft 和重试永不卡死。
          upsertDraft(targetKey, {
            ...first,
            requestId,
            status: requestId ? "unknown" : "failed",
            reason: recoveryMessage(failure),
          });
        }
      }
      if (!requestId) {
        safeRemoveItem(`${key}:pending-create`);
        safeRemoveItem(`${key}:pending-create-request`);
        clearPendingCreateStop();
        if (targetKey) {
          if (inFlightRequestId) {
            safeRemoveItem(`${targetKey}:pending`);
            if (goalMode) safeRemoveItem(`${targetKey}:pending-goal`);
          }
          attachmentErrors.set(targetKey, currentErrorText(failure));
        } else {
          creationTracker.creationFailed = true;
          failDraftsForCreation(key, creationRequestId, recoveryMessage(failure));
          forgetCreationPipelined(creationRequestId);
          setDraftError(recoveryMessage(failure));
        }
      }
      if (turnStart && sendStarted && requestId) turnStart.requestId = requestId;
      if (requestId) {
        if (targetKey) {
          writeSubmissionIdentity(`${targetKey}:pending`, requestId);
          safeWritePreference(
            `${targetKey}:pending-operation`,
            JSON.stringify(
              failure.outcome && "operation" in failure.outcome
                ? failure.outcome.operation
                : {
                    method: "turn/start",
                    requestId,
                    target: { kind: "project" },
                  },
            ),
          );
          if (goalMode) safeWritePreference(`${targetKey}:pending-goal`, requestId);
        } else {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          setUnknown(requestId);
        }
      }
    } finally {
      if (targetKey && !creationTracker.creationFailed) {
        transferOutbox(key, targetKey, creationRequestId);
        transferPipelinedPendingDrafts(key, targetKey, creationRequestId);
      }
      if (inFlightCreate.current?.creationCommandId === creationRequestId) {
        inFlightCreate.current = null;
      }
      if (!opening) settle();
      const mayHaveExecuted =
        (creationTracker.firstDispatched || creationTracker.dispatchedFollowUpIds.size > 0) &&
        !creationTracker.creationFailed;
      if (!targetKey && preview?.firstTurn && !mayHaveExecuted) {
        const next = composerDraftStorage.getItem(preview.firstTurn.nextKey);
        const stashed = stashedDraftRef.current;
        stashedDraftRef.current = null;
        const parts = [value, next, stashed?.text].filter(
          (part): part is string => typeof part === "string" && part.length > 0,
        );
        const restored = parts.join("\n\n");
        composerDraftStorage.setItem(key, restored);
        composerDraftStorage.removeItem(preview.firstTurn.nextKey);
        const existingFiles = attachmentDrafts.get(key) ?? [];
        const restoredFiles = [
          ...firstFiles,
          ...existingFiles.filter((file) => !firstFiles.includes(file)),
          ...(stashed?.files ?? []).filter(
            (file) => !firstFiles.includes(file) && !existingFiles.includes(file),
          ),
        ];
        if (restoredFiles.length) attachmentDrafts.set(key, restoredFiles);
        if (firstContext) {
          restoreMessageContextForKey(key, project.id, "new", firstContext, { merge: true });
        }
        if (stashed) {
          restoreMessageContextForKey(key, project.id, "new", stashed.context, { merge: true });
        }
        // 仅当常驻编辑器仍由当前草稿页持有时才写入编辑器，绝不覆盖已切往其他线程的共享输入区。
        if (ownsSharedEditor()) {
          api.current?.setText(restored, !api.current.isFocused());
          editor.setText(restored);
          if (restoredFiles.length) editor.setFiles(restoredFiles);
          window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
        }
      }
      if (targetKey && markedTargetSending) {
        markSending(targetKey, false);
      }
      markSending(key, false);
      if (stoppedCreation.current.has(creationRequestId)) {
        setCancellingCreation(false);
      }
      if (
        targetKey ||
        stoppedCreation.current.has(creationRequestId) ||
        selection?.mode !== "worktree"
      )
        setActiveCreation((previous) =>
          previous?.requestId === creationRequestId ? undefined : previous,
        );
    }
  };
  const cancelCreation = async (useSource: boolean) => {
    if (!activeCreation || cancellingCreation) return;
    const current = activeCreation;
    stoppedCreation.current.add(current.requestId);
    localStorage.setItem(`${key}:pending-create`, current.requestId);
    setCancellingCreation(true);
    setDraftError("");
    try {
      const result = await readAction("workspace", {
        projectId: project.id,
        operation: "worktreeCancel",
        requestId: crypto.randomUUID(),
        worktreeRequestId: current.requestId,
      });
      const record = result;
      if (record.requestId !== current.requestId || record.projectId !== project.id)
        throw new UiMessageError({ id: "recovery.createUnconfirmed" });
      setObservedCreation(record);
      if (record.state !== "cancelled") {
        localStorage.setItem(`${key}:pending-create`, current.requestId);
        setUnknown(current.requestId);
        setDraftError(t("worktree.cancelTooLate"));
        return;
      }
      localStorage.removeItem(`${key}:pending-create`);
      localStorage.removeItem(`${key}:pending-create-request`);
      setUnknown(null);
      setDraftError(t("worktree.cancelled"));
      if (useSource) setSourceRetry(current.text);
    } catch (cause) {
      localStorage.setItem(`${key}:pending-create`, current.requestId);
      setUnknown(current.requestId);
      setDraftError(recoveryMessage(cause as RecoveryFailure));
    } finally {
      setCancellingCreation(false);
    }
  };
  const stopCreation = () => {
    if (!activeCreation || cancellingCreation) return;
    if (activeCreation.worktree) {
      void cancelCreation(false);
      return;
    }
    stoppedCreation.current.add(activeCreation.requestId);
    setCancellingCreation(true);
    const inFlight =
      inFlightCreate.current?.creationCommandId === activeCreation.requestId
        ? inFlightCreate.current
        : null;
    // 截图迁移期间目标键已分配，但恢复记录和等待行仍可能在原键。
    const targetKey = inFlight?.targetKeyRef.current;
    const hasDispatched = Boolean(
      inFlight && (inFlight.firstDispatched || inFlight.dispatchedFollowUpIds.size > 0),
    );
    if (inFlight) {
      inFlight.stopRequested = true;
      if (!hasDispatched) {
        inFlight.creationFailed = true;
      } else if (inFlight.oneRtt) {
        if (!writeSubmissionIdentity(`${key}:pending-create-stop`, activeCreation.requestId).ok) {
          setDraftError(t("chat.composer.sendIdentityUnavailable"));
        }
      } else if (
        inFlight.firstSendRequestId &&
        !(
          targetKey &&
          markPipelinedStop(targetKey, activeCreation.requestId, inFlight.firstSendRequestId)
        ) &&
        !markPipelinedStop(key, activeCreation.requestId, inFlight.firstSendRequestId)
      ) {
        setDraftError(t("chat.composer.sendIdentityUnavailable"));
      }
    }
    if (hasDispatched) {
      // 已有请求派发给 Host：保留在途/UNKNOWN 恢复状态，仅停止未派发的 waiting 行；若线程已就绪则立即暂停队列与中断轮次。
      for (const draftKey of targetKey ? [key, targetKey] : [key]) {
        failDraftsForCreation(draftKey, activeCreation.requestId, t("chat.turn.stopRequested"), {
          waitingOnly: true,
        });
      }
      if (inFlight?.threadId) {
        requestStopOnCreatedThread(inFlight.ownerId, inFlight.threadId, inFlight);
      }
      return;
    }
    failDraftsForCreation(key, activeCreation.requestId, t("chat.turn.stopRequested"));
    forgetCreationPipelined(activeCreation.requestId);
  };
  const restoreOutboxItemToEditor = (item: OutgoingDraft) => {
    draftGenerationRef.current += 1;
    const pending = getPendingMessage(key);
    if (pending?.firstTurn) {
      composerDraftStorage.setItem(pending.firstTurn.nextKey, item.text);
    } else {
      composerDraftStorage.setItem(key, item.text);
    }
    attachmentDrafts.set(key, item.files);
    editor.setFiles(item.files);
    restoreMessageContextForKey(key, project.id, "new", item.context, { merge: true });
    if (ownsSharedEditor()) {
      api.current?.setText(item.text);
      api.current?.focus();
      queueMicrotask(() => {
        if (ownsSharedEditor()) api.current?.focus();
      });
    }
    editor.setText(item.text);
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
  };
  const recallOutboxDraft = (id?: string) => {
    const candidate = id
      ? readOutbox(key).find(
          (row) => row.id === id && (row.status === "waiting" || row.recoverableText),
        )
      : [...readOutbox(key)].reverse().find((row) => row.status === "waiting");
    if (!candidate) return false;
    const pending = getPendingMessage(key);
    const liveText =
      ownsSharedEditor() && api.current
        ? api.current.getMarkdown()
        : ((pending?.firstTurn
            ? composerDraftStorage.getItem(pending.firstTurn.nextKey)
            : composerDraftStorage.getItem(key)) ?? editor.text);
    if (candidate.recoverableText) {
      if (busy || editor.editLocked || !ownsSharedEditor()) return false;
      // 追发只包含正文，追加到现有草稿，不能覆盖刚恢复的首条或用户的新输入。
      const text = [liveText, candidate.text].filter(Boolean).join("\n\n");
      if (!composerDraftStorage.setItem(key, text)) {
        setDraftError(t("chat.composer.sendIdentityUnavailable"));
        return false;
      }
      editor.setText(text);
      api.current?.setText(text);
      api.current?.focus();
      updateDraft(key, candidate.id);
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
      return true;
    }
    const liveFiles = [...files];
    const liveRefs = readConversationSelections(conversationSelectionScope(project.id, "new"));
    const hasLiveContent = Boolean(
      liveText.trim() ||
      liveFiles.length ||
      skills.selected.length ||
      comments.length ||
      liveRefs.length,
    );
    if (id && hasLiveContent) {
      let liveContext: ReturnType<typeof captureMessageContextForKey>;
      try {
        liveContext = captureMessageContextForKey(key, project.id, "new");
      } catch (cause) {
        setDraftError(currentErrorText(cause));
        return false;
      }
      if (stashedDraftRef.current?.editingItem) {
        // 已在编辑另一条排队行时切换编辑：将先前召回的行带当前修改放回 waiting，同时保留用户原始未发草稿。
        enqueueDraft(key, {
          ...stashedDraftRef.current.editingItem,
          text: liveText,
          files: liveFiles,
          context: liveContext,
          status: "waiting",
        });
        stashedDraftRef.current = { ...stashedDraftRef.current, editingItem: candidate };
      } else {
        stashedDraftRef.current = {
          text: liveText,
          files: liveFiles,
          context: liveContext,
          editingItem: candidate,
        };
      }
      attachmentDrafts.delete(key);
      editor.setFiles([]);
      editor.skills.clear();
      editor.plugins.clear();
      if (liveContext.comments.length) detachReviewComments(editor.reviewKey);
      if (liveContext.references.length) {
        consumeConversationSelections(
          conversationSelectionScope(project.id, "new"),
          liveContext.references,
        );
      }
    }
    const target = id ? popWaitingDraftById(key, id) : popLastWaitingDraft(key);
    if (!target) return false;
    restoreOutboxItemToEditor(target);
    return true;
  };
  const deleteOutboxDraft = (item: OutgoingDraft) => {
    if (item.requestId) forgetPipelinedPendingDraft(key, item.requestId);
    void consumeSnapShotFiles(item.files.filter(isComposerFile));
    updateDraft(key, item.id);
  };
  useEffect(() => {
    if (sourceRetry === undefined || busy || cancellingCreation) return;
    const value = sourceRetry;
    setSourceRetry(undefined);
    void submit(value, {
      sourceRoot: project.logicalRoot ?? project.root,
      ref: "HEAD",
      worktreeRoot: "",
      branch: "",
      branchPrefix: "areal",
      mode: "source",
    });
  }, [sourceRetry, busy, cancellingCreation]);
  const { creationStatus, setObservedCreation } = useWorktreeProgress(
    readAction,
    project.id,
    busy,
    activeCreation,
  );
  return renderDraftComposerSurface(props, handoff ? { ...editor, ...handoff } : editor, {
    key,
    busy,
    outbox,
    activeCreation,
    unknown,
    creationStatus,
    cancellingCreation,
    checkingCreation,
    canLeaveCreation: !hasUnsettledCreateStop,
    draftRestored,
    dismissRestored: () => setDraftRestored(false),
    checkCreation,
    cancelCreation,
    stopCreation,
    recallOutboxDraft,
    deleteOutboxDraft,
    leaveCreationForInspection: () => retainCreation(false),
    onDraftTextChange() {
      draftGenerationRef.current += 1;
    },
    submit,
    setPlanMode(enabled) {
      editor.setPlan(enabled);
      localStorage.setItem(`${key}:plan`, String(enabled));
    },
    changePermission(value) {
      editor.setPermission(value);
      localStorage.setItem(`${key}:permission`, value);
      if (executionReady && project.core?.features != null) {
        setApplicationPreferences({
          defaultPermissionPreset: value,
        });
      }
    },
    changeServiceTier(value) {
      editor.setRequestedServiceTier(value);
      localStorage.setItem(`${key}:service-tier`, value);
    },
    changeEffort(value) {
      const { effectiveModel, efforts, setModel, setEfforts, rememberModelEffort } = editor;
      setModel(effectiveModel);
      localStorage.setItem(`${key}:model`, effectiveModel);
      const next = { ...efforts, [effectiveModel]: value };
      setEfforts(next);
      localStorage.setItem(`${key}:efforts`, JSON.stringify(next));
      rememberModelEffort(effectiveModel, value);
    },
    changeModel(value) {
      editor.setModel(value);
      localStorage.setItem(`${key}:model`, value);
    },
  });
}
