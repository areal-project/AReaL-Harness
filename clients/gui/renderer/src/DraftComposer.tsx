import { nextDraftKey, releaseDraftFocus } from "./draft-composer/firstTurn.js";
import {
  enqueueDraft,
  failDraftsForCreation,
  forgetPendingDraft,
  forgetPipelinedPendingDraft,
  listPipelinedPendingDrafts,
  popLastWaitingDraft,
  popWaitingDraftById,
  readOutbox,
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
import type { Data } from "./services.js";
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
  const [creationChecked, setCreationChecked] = useState(false);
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
    canPipeline: boolean;
    pipelineBlocked: boolean;
    creationFailed: boolean;
    firstDispatched: boolean;
    firstSendRequestId?: string;
    firstPromise?: Promise<Data>;
    firstError?: unknown;
    targetKeyRef: { current: string | undefined };
  } | null>(null);
  const editor = useDraftEditor(
    props,
    key,
    !!unknown || corruptPendingCreate,
    busy && activeCreation?.worktree === true,
    busy,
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
  const forgetCreationPipelined = (creationCommandId: string) => {
    for (const saved of listPipelinedPendingDrafts(key)) {
      if (saved.creationCommandId === creationCommandId) {
        forgetPipelinedPendingDraft(key, saved.requestId);
      }
    }
  };
  const focusTarget = useRef<string | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (focusTarget.current) releaseDraftFocus(focusTarget.current, api.current);
    },
    [key],
  );
  const finishRecoveredCreation = async (id: string) => {
    if (acceptedRecovery.current === unknown) return;
    const recoveredRequestId = unknown;
    transferNewReviewComments(project.id, id);
    acceptedRecovery.current = unknown;
    const targetKey = `areal-gui:draft:${project.id}:${id}`;
    stageThreadDraft(
      project.id,
      id,
      composerDraftStorage.getItem(key) ?? "",
      attachmentDrafts.get(key) ?? [],
    );
    await moveSnapShotDraft(key, targetKey);
    transferComposerSkills(key, targetKey);
    transferComposerPlugins(key, targetKey);
    if (recoveredRequestId) {
      transferOutbox(key, targetKey, recoveredRequestId);
      transferPipelinedPendingDrafts(key, targetKey, recoveredRequestId);
    }
    if (goalMode) localStorage.setItem(`${targetKey}:goal`, "true");
    localStorage.removeItem(`${key}:pending-create`);
    localStorage.removeItem(`${key}:pending-create-request`);
    onWorktreeCreated?.();
    setUnknown(null);
    clear();
    void onOpen(project.id, id);
  };
  const checkCreation = async () => {
    if (!unknown || checkingCreation) return;
    const requestId = unknown;
    setCheckingCreation(true);
    setDraftError("");
    try {
      const loadedFrozen = readSubmissionIdentityJson<{ requestId?: unknown; projectId?: unknown }>(
        `${key}:pending-create-request`,
      );
      const frozen = loadedFrozen.status === "ok" ? loadedFrozen.value : null;
      if (frozen && (frozen.requestId !== requestId || frozen.projectId !== project.id))
        throw new UiMessageError({ id: "worktree.recoveryMismatch" });
      const result = await readAction("reconcile", { projectId: project.id, requestId });
      if (!mounted.current || readPendingCreateId(key).requestId !== requestId) return;
      const outcome = recoveredOutcome({ ...project, outcomes: result.outcomes }, requestId, "", {
        requestId,
        method: "areal/thread/start",
        target: { kind: "project" },
      });
      const creationOutcome =
        outcome && (!outcome.operation || outcome.operation.method === "areal/thread/start")
          ? outcome
          : undefined;
      if (creationOutcome?.status === "failed" || creationOutcome?.accepted === false) {
        const failureReason =
          creationOutcome.admissionState === "notAdmitted"
            ? t("recovery.creationNotAdmitted")
            : creationOutcome.message || "创建对话未完成，草稿已保留，请检查后重试。";
        failDraftsForCreation(key, requestId, failureReason);
        forgetCreationPipelined(requestId);
        safeRemoveItem(`${key}:pending-create`);
        safeRemoveItem(`${key}:pending-create-request`);
        setUnknown(null);
        setDraftError(failureReason);
        return;
      }
      const worktreeRecord = await readAction("workspace", {
        projectId: project.id,
        operation: "worktreeRead",
        requestId,
      });
      if (!mounted.current || readPendingCreateId(key).requestId !== requestId) return;
      if (worktreeRecord.state === "ready" && worktreeRecord.threadId) {
        finishRecoveredCreation(worktreeRecord.threadId);
        return;
      }
      if (
        worktreeRecord.state === "missing" &&
        creationOutcome?.accepted === true &&
        creationOutcome.threadId
      ) {
        finishRecoveredCreation(creationOutcome.threadId);
        return;
      }
      setCreationChecked(true);
      setDraftError(t("worktree.unknown"));
    } catch (cause) {
      if (!mounted.current || readPendingCreateId(key).requestId !== requestId) return;
      const failure = cause as RecoveryFailure;
      setDraftError(recoveryMessage(failure));
      if (failure.submissionUnknown === true) setCreationChecked(true);
    } finally {
      setCheckingCreation(false);
    }
  };
  const leaveCreationForInspection = () => {
    if (
      !unknown ||
      checkingCreation ||
      !creationChecked ||
      !window.confirm(t("worktree.leavePendingConfirm"))
    )
      return;
    localStorage.setItem(
      `${key}:retained-create:${unknown}`,
      JSON.stringify({
        requestId: unknown,
        request: localStorage.getItem(`${key}:pending-create-request`),
      }),
    );
    localStorage.removeItem(`${key}:pending-create`);
    localStorage.removeItem(`${key}:pending-create-request`);
    setUnknown(null);
    setActiveCreation(undefined);
    setCreationChecked(false);
    setDraftError("");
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
    if (!unknown || stoppedCreation.current.has(unknown)) return;
    const outcome = recoveredOutcome(project, unknown, "", {
      requestId: unknown,
      method: "areal/thread/start",
      target: { kind: "project" },
    });
    if (!outcome || (outcome.operation && outcome.operation.method !== "areal/thread/start"))
      return;
    if (outcome.status === "failed" || outcome.accepted === false) {
      const failureReason =
        outcome.admissionState === "notAdmitted"
          ? t("recovery.creationNotAdmitted")
          : outcome.message || "创建对话未完成，草稿已保留，请检查后重试。";
      failDraftsForCreation(key, unknown, failureReason);
      forgetCreationPipelined(unknown);
      localStorage.removeItem(`${key}:pending-create`);
      localStorage.removeItem(`${key}:pending-create-request`);
      setUnknown(null);
      setDraftError(failureReason);
      return;
    }
    if (!outcome.threadId || outcome.accepted !== true) return;
    const worktreeRecord = project.worktreeOperations?.findLast(
      (item: Data) => item.requestId === unknown,
    );
    if (worktreeRecord && worktreeRecord.state !== "ready") return;
    try {
      finishRecoveredCreation(outcome.threadId);
    } catch (cause) {
      setDraftError(currentErrorText(cause));
      return;
    }
  }, [unknown, project.pending.length, project.outcomes, project.worktreeOperations]);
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
      if (pending?.firstTurn) {
        composerDraftStorage.removeItem(pending.firstTurn.nextKey);
      }
      api.current?.clear();
      api.current?.focus();
      editor.setText("");
      editor.setFiles([]);
      attachmentDrafts.delete(key);
      editor.skills.clear();
      editor.plugins.clear();
      if (capturedFollowUp.comments.length) detachReviewComments(editor.reviewKey);
      if (capturedFollowUp.references.length)
        consumeConversationSelections(
          conversationSelectionScope(project.id, "new"),
          capturedFollowUp.references,
        );
      // 严格 FIFO：一旦之前存在非纯文本/等待/未决追发项，后续纯文本追发也必须排队在其之后，禁止超车。
      const hasBlockingPrior = readOutbox(key).some(
        (item) =>
          item.creationCommandId === inFlight.creationCommandId &&
          (item.status === "waiting" || item.status === "unknown" || item.status === "failed"),
      );
      const isPureTextFollowUp =
        !followFiles.length &&
        !capturedFollowUp.skills.length &&
        !capturedFollowUp.plugins.length &&
        !capturedFollowUp.comments.length &&
        !capturedFollowUp.references.length;
      enqueueDraft(key, followUp);
      if (!isPureTextFollowUp || hasBlockingPrior) {
        inFlight.pipelineBlocked = true;
      }
      if (inFlight.canPipeline && !inFlight.pipelineBlocked && isPureTextFollowUp) {
        if (!inFlight.firstDispatched) {
          inFlight.firstDispatched = true;
          const firstReqId = crypto.randomUUID();
          inFlight.firstSendRequestId = firstReqId;
          const firstPromise = props.action("send", {
            projectId: inFlight.ownerId,
            creationCommandId: inFlight.creationCommandId,
            requestId: firstReqId,
            text: inFlight.firstText,
          });
          // 防止建会拒绝时首条管线请求先于主流程 await 触发未捕获 rejection；建会成功后仍由主流程 await 抛出。
          void firstPromise.then(
            () => {},
            (cause) => {
              inFlight.firstError = cause;
            },
          );
          inFlight.firstPromise = firstPromise;
        }
        const followReqId = crypto.randomUUID();
        // 派发管线追发前持久化请求身份，确保 UNKNOWN 或刷新后仍可进入 useComposerRecovery 对账恢复。
        const persistedFollow = savePipelinedPendingDraft(key, followReqId, {
          ...followUp,
          requestId: followReqId,
          status: "unknown",
        });
        if (!persistedFollow) {
          inFlight.pipelineBlocked = true;
          return;
        }
        updateDraft(key, followUp.id, { status: "active", requestId: followReqId });
        void props
          .action("send", {
            projectId: inFlight.ownerId,
            creationCommandId: inFlight.creationCommandId,
            requestId: followReqId,
            text: value,
          })
          .then(
            (sent) => {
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
              const target = inFlight.targetKeyRef.current;
              const err = cause as RecoveryFailure;
              if (
                inFlight.creationFailed ||
                stoppedCreation.current.has(inFlight.creationCommandId)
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
    const creationTracker = {
      creationCommandId: creationRequestId,
      ownerId: project.id,
      firstText: value,
      canPipeline: false,
      pipelineBlocked: false,
      creationFailed: false,
      firstDispatched: false,
      firstSendRequestId: undefined as string | undefined,
      firstPromise: undefined as Promise<Data> | undefined,
      targetKeyRef: { current: undefined as string | undefined },
    };
    inFlightCreate.current = creationTracker;
    setHandoff(submittedChoices(creationRequestId, editor));
    markSending(key, true);
    let preview: PendingMessage | undefined;
    if (isRegularFirstTurn && firstContext) {
      preview = {
        text: submittedInput.text,
        files: submittedInput.files,
        previousUserIds: [],
        starting: true,
        firstTurn: { requestId: creationRequestId, nextKey: nextDraftKey(key, creationRequestId) },
      };
      setPendingMessage(key, preview);
      // 首发提交立即捕获并清空正文、附件、Skill、插件、评论与引用，避免追发 2 误复制首发附件或覆盖下一草稿。
      api.current?.clear();
      editor.setText("");
      editor.setFiles([]);
      attachmentDrafts.delete(key);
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
    let inFlightRequestId: string | undefined;
    const settle = () => {
      if (preview && getPendingMessage(key) === preview) setPendingMessage(key);
      setHandoff((current) => (current?.requestId === creationRequestId ? undefined : current));
    };
    try {
      const owner = prepareProject ? await prepareProject() : project;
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
      const creationRequest = makeCreationRequest(owner, selection, creationRequestId, editor);
      // 派发创建请求前必须持久落盘同一权威记录；存储满时阻断发送，避免刷新后丢失请求身份并重复建会。
      const persistedCreation = writeSubmissionIdentity(
        `${key}:pending-create-request`,
        JSON.stringify(creationRequest),
      );
      if (!persistedCreation.ok) {
        setDraftError("本地存储已满或不可用，无法安全保存原请求身份，已阻止发送。");
        return;
      }
      setActiveCreation({
        requestId: creationRequestId,
        text: value,
        worktree: selection?.mode === "worktree",
      });
      creationTracker.ownerId = owner.id;
      creationTracker.canPipeline =
        isRegularFirstTurn &&
        !firstFiles.length &&
        !firstContext?.comments.length &&
        !firstContext?.skills.length &&
        !firstContext?.plugins.length &&
        !firstContext?.references.length;
      inFlightRequestId = creationRequestId;
      const result = await readAction("create", creationRequest);
      inFlightRequestId = undefined;
      if (stoppedCreation.current.has(creationRequestId)) {
        safeRemoveItem(`${key}:pending-create`);
        safeRemoveItem(`${key}:pending-create-request`);
        return;
      }
      safeRemoveItem(`${key}:pending-create`);
      safeRemoveItem(`${key}:pending-create-request`);
      onWorktreeCreated?.();
      if (preview?.firstTurn && firstContext) {
        const handoff = preview.firstTurn;
        const nextText = composerDraftStorage.getItem(handoff.nextKey) ?? "";
        const nextFiles = attachmentDrafts.get(key) ?? [];
        targetKey = stageThreadDraft(owner.id, result.threadId, nextText, nextFiles);
        if (!nextText) composerDraftStorage.removeItem(targetKey);
        if (!nextFiles.length) attachmentDrafts.delete(targetKey);
        composerDraftStorage.removeItem(handoff.nextKey);
        creationTracker.targetKeyRef.current = targetKey;
        await moveSnapShotDraft(key, targetKey);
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
        first = {
          id: handoff.requestId,
          projectId: owner.id,
          threadId: result.threadId,
          text: value,
          files: firstFiles,
          steer: false,
          status: "active",
          context: firstContext,
        };
        handoff.nextKey = targetKey;
        focusTarget.current = targetKey;
        // 将首发纳入 targetKey 的活动 outbox（原子 upsert），防止 Composer 切入时锁死后续输入。
        upsertDraft(targetKey, first);
      } else {
        targetKey = stageThreadDraft(owner.id, result.threadId, value, firstFiles);
        creationTracker.targetKeyRef.current = targetKey;
        await moveSnapShotDraft(key, targetKey);
        transferNewReviewComments(owner.id, result.threadId);
        transferComposerSkills(key, targetKey);
        transferComposerPlugins(key, targetKey);
        if (goalMode) localStorage.setItem(`${targetKey}:goal`, "true");
      }
      transferOutbox(key, targetKey, creationRequestId);
      transferPipelinedPendingDrafts(key, targetKey, creationRequestId);
      const transferredUnknown = readOutbox(targetKey).find(
        (item) => item.status === "unknown" && item.requestId && item.id !== first?.id,
      );
      if (transferredUnknown?.requestId && !safeReadString(`${targetKey}:pending`)) {
        writeSubmissionIdentity(`${targetKey}:pending`, transferredUnknown.requestId);
        savePendingDraft(targetKey, transferredUnknown.requestId, transferredUnknown);
      }
      markSending(targetKey, true);
      if (!goalMode) {
        turnStart = requestTurnStart(owner.id, result.threadId);
        setPendingMessage(targetKey, {
          firstTurn: preview?.firstTurn,
          draftId: first?.id,
          commandId: creationTracker.firstSendRequestId,
          text: submittedInput.text,
          files: submittedInput.files,
          previousUserIds: [],
        });
      }
      clear(!!first);
      // 首条模型请求仍在等待时，也应立即打开已受理的任务。
      if (mounted.current) {
        const opened = Promise.resolve(onOpen(owner.id, result.threadId));
        opening = true;
        void opened.then(settle, settle);
      }
      if (creationTracker.firstDispatched && creationTracker.firstPromise) {
        sendStarted = true;
        inFlightRequestId = creationTracker.firstSendRequestId;
        const sent = await creationTracker.firstPromise;
        inFlightRequestId = undefined;
        acceptPendingMessage(targetKey, {
          commandId: sent?.commandId ?? creationTracker.firstSendRequestId,
          operationId: sent?.operationId,
          turnId: sent?.turnId,
          queueItemId: sent?.queueItemId,
        });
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
      } else {
        composerDraftStorage.removeItem(targetKey);
        window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: targetKey }));
      }
    } catch (e) {
      if (targetKey) setPendingMessage(targetKey);

      const failure = e as RecoveryFailure;
      if (stoppedCreation.current.has(creationRequestId)) return;
      // 建会、首条消息与目标各有自己的回执；附件的未决结果仍留在附件上。
      const requestId =
        failure.submissionUnknown && inFlightRequestId
          ? (failure.requestId ?? inFlightRequestId)
          : undefined;
      if (!sendStarted || !requestId) cancelTurnStart(turnStart);
      if (first && targetKey) {
        if (requestId) savePendingDraft(targetKey, requestId, first);
        else forgetPendingDraft(targetKey);
        if (
          !requestId &&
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
          if (failure.outcome && "operation" in failure.outcome)
            safeWritePreference(
              `${targetKey}:pending-operation`,
              JSON.stringify(failure.outcome.operation),
            );
          if (goalMode) safeWritePreference(`${targetKey}:pending-goal`, requestId);
        } else {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          setUnknown(requestId);
        }
      }
    } finally {
      if (inFlightCreate.current?.creationCommandId === creationRequestId) {
        inFlightCreate.current = null;
      }
      if (!targetKey && preview?.firstTurn) {
        const next = composerDraftStorage.getItem(preview.firstTurn.nextKey);
        const restored = next ? [value, next].join("\n\n") : value;
        composerDraftStorage.setItem(key, restored);
        composerDraftStorage.removeItem(preview.firstTurn.nextKey);
        const existingFiles = attachmentDrafts.get(key) ?? [];
        const restoredFiles = [
          ...firstFiles,
          ...existingFiles.filter((file) => !firstFiles.includes(file)),
        ];
        if (restoredFiles.length) attachmentDrafts.set(key, restoredFiles);
        if (firstContext) {
          restoreMessageContextForKey(key, project.id, "new", firstContext, { merge: true });
        }
        // 仅当常驻编辑器仍由当前草稿页持有时才写入编辑器，绝不覆盖已切往其他线程的共享输入区。
        if (ownsSharedEditor()) {
          api.current?.setText(restored, !api.current.isFocused());
          editor.setText(restored);
          if (restoredFiles.length) editor.setFiles(restoredFiles);
          window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
        }
      }
      if (!opening) settle();
      if (targetKey) {
        markSending(targetKey, false);
      }
      markSending(key, false);
      if (stoppedCreation.current.has(creationRequestId)) {
        setCancellingCreation(false);
      }
      if (targetKey || stoppedCreation.current.has(creationRequestId))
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
    if (inFlightCreate.current?.creationCommandId === activeCreation.requestId) {
      inFlightCreate.current.creationFailed = true;
    }
    failDraftsForCreation(key, activeCreation.requestId, t("chat.turn.stopRequested"));
    forgetCreationPipelined(activeCreation.requestId);
  };
  const restoreOutboxItemToEditor = (item: OutgoingDraft) => {
    const pending = getPendingMessage(key);
    if (pending?.firstTurn) {
      composerDraftStorage.setItem(pending.firstTurn.nextKey, item.text);
    } else {
      composerDraftStorage.setItem(key, item.text);
    }
    if (item.files.length) {
      attachmentDrafts.set(key, item.files);
      editor.setFiles(item.files);
    }
    restoreMessageContextForKey(key, project.id, "new", item.context, { merge: true });
    if (ownsSharedEditor()) {
      api.current?.setText(item.text);
      api.current?.focus();
    }
    editor.setText(item.text);
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
  };
  const recallOutboxDraft = (id?: string) => {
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
    creationChecked,
    checkCreation,
    cancelCreation,
    stopCreation,
    recallOutboxDraft,
    deleteOutboxDraft,
    leaveCreationForInspection,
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
