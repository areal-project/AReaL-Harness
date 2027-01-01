import { Button } from "@areal/ui-web";
import { sendDeferred, SendCancelled } from "./composer/deferredSubmission.js";
import { scheduleDelayedTask } from "./lib/scheduleIdle.js";
import { renderComposerEditor } from "./composer/ComposerEditor.js";
import { useComposerWorkspaceFiles } from "./lib/workspaceFileComposer.js";
import type { Translate } from "./i18n/uiMessage.js";
import {
  bindOutbox,
  drainOutbox,
  enqueueDraft,
  failWaitingDrafts,
  forgetPendingDraft,
  readOutbox,
  savePendingDraft,
  updateDraft,
  type OutgoingDraft,
} from "./composer/outbox.js";
import { detachReviewComments } from "./reviewComments.js";
import { consumeConversationSelections } from "./conversationSelectionReference.js";
import {
  captureMessageContext,
  restoreMessageContext,
  persistComposerSend,
  submitMessage,
} from "./ComposerSubmission.js";
import { requestTurnStart, cancelTurnStart } from "./readingViews.js";
import {
  acceptPendingMessage,
  getPendingMessage,
  setPendingMessage,
  userMessageIds,
} from "./pendingMessage.js";
import { stopSpecificTurn, turnStoppingSnapshot } from "./conversationStop.js";
import { runningCompaction } from "./conversationEvents.js";
import { parseSideSlashCommand } from "./sideSlashCommand.js";
import { composerDraftStorage } from "./composerDraftStorage.js";
import {
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "./resilience/safeStorage.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { errorCode, presentError, type PresentedError } from "./errors/errorCopy.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { wasReported } from "./errors/reported.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { shouldSteer } from "./settings/applicationSettings.js";
import { planModeOptions } from "./permissions.js";
import { goalControlError } from "./Goal.js";
import {
  composerInput,
  hasMissingComposerFiles,
  type ComposerDraftAttachment,
} from "./ComposerAttachments.js";
import type { Data } from "./services.js";
import { dataItems } from "./data-shapes.js";
import { recoveryMessage, type RecoveryFailure } from "./recoveryPresentation.js";
import { attachmentDrafts, sending } from "./composerDraftAttachments.js";
import type { ComposerContext, ComposerProps } from "./composer/types.js";
import { useComposerSession, type ComposerSession } from "./composer/useComposerSession.js";
import { useComposerRecovery } from "./composer/useComposerRecovery.js";
import { useComposerCatalog } from "./composer/useComposerCatalog.js";
import { renderComposerDock } from "./composer/ComposerDock.js";
import { markSending } from "./composer/sending.js";

export { submitMessage } from "./ComposerSubmission.js";
export { uploadComposerFiles } from "./ComposerUploads.js";
export { attachmentDrafts, sending } from "./composerDraftAttachments.js";
export { attachmentErrors } from "./composer/useComposerDraft.js";
export { subscribeSending, markSending } from "./composer/sending.js";

export function Composer(props: ComposerProps) {
  const { readAction = props.action } = props;
  const context = { ...props, readAction };
  const { project, thread } = context;
  const workspaceFiles = useComposerWorkspaceFiles(context.readAction, project, thread.id);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const session = useComposerSession(context);
  const recovery = useComposerRecovery(context, session);
  useEffect(() => {
    if (thread.goals?.goal && session.draft.goalMode) session.draft.changeGoalMode(false);
  }, [thread.goals?.goal?.id]);
  const commands = useComposerCommands(context, session);
  const catalogs = useComposerCatalog(context, session, commands);
  const worker = useWorkerRunFooter(context, session.t);
  if (worker && context.persistentEditor) {
    // 切到 nativeTaskAgent+goalOwner 等非输入分支时立即清空常驻编辑器槽，防止旧会话表单和提交句柄继续响应按键。
    context.persistentEditor.publish(null, null, null);
  }
  useLayoutEffect(() => {
    if (worker) context.persistentEditor?.notifyIfDirty();
  });
  if (worker) return worker;
  const editor = renderComposerEditor({
    context,
    session,
    commands,
    recovery,
    menuAnchor,
    catalogs,
    workspaceFiles,
  });
  return renderComposerDock({
    context,
    session,
    recovery,
    submit: commands.submit,
    setMenuAnchor,
    editor,
  });
}

function useComposerCommands(context: ComposerContext, session: ComposerSession) {
  const { project, thread, action, readAction, onSide } = context;
  const { key, t, disabled, readOnly, queueEditor, running, config, setDeliveryNotice, draft } =
    session;
  const consumed = useRef<typeof draft | undefined>(undefined);
  useLayoutEffect(() => {
    session.activeKeyRef.current = key;
    return () => {
      session.activeKeyRef.current = "";
      const preview = getPendingMessage(key);
      if (!preview?.draftId) preview?.cancel?.();
    };
  }, [key]);
  const isSide = thread.conversation?.kind === "side";
  function blockUnappliedSelection() {
    if (!session.cold.dirty) return false;
    setDeliveryNotice({
      inline: true,
      resetSelection: true,
      message: t("chat.queue.selectionPending"),
    });
    return true;
  }
  function freezeSelection() {
    const owner = session.cold.local;
    if (!owner) return;
    const version = Number(composerDraftStorage.getItem(key + ":version"));
    return {
      ...owner,
      delta: session.cold.delta,
      clearSelection: session.cold.reset,
      draftRevision: Number.isSafeInteger(version) && version >= 0 ? version : 0,
    };
  }
  const submit = async (value: string, invert = false, approvePlan = false) => {
    if (
      consumed.current === draft ||
      draft.workspaceReferencePending ||
      (readOnly && (draft.creatingGoal || approvePlan || queueEditor.edit))
    )
      return;
    if (session.desktopUnsupported && !draft.creatingGoal && !queueEditor.edit) return;
    const submittedInput = composerInput(value, draft.files);
    if (
      session.controlsDisabled ||
      // Esc 与发送可在 React 提交禁用状态之前连续触发。
      turnStoppingSnapshot(project, thread.id, running) ||
      draft.annotationEditing ||
      draft.invalidAnnotation ||
      (sending.has(key) && !session.activeDraft && !session.configuring)
    )
      return;
    if (hasMissingComposerFiles(draft.files)) {
      draft.setAdmissionError(t("chat.composer.missingAttachmentsBlockSend"));
      return;
    }
    if (queueEditor.edit) {
      await session.saveQueueEdit();
      return;
    }
    if (
      !submittedInput.text.trim() &&
      !submittedInput.files.length &&
      !draft.comments.length &&
      !session.skills.selected.length &&
      !draft.references.length
    )
      return;
    if (
      approvePlan &&
      (session.compacting ||
        !session.planReady ||
        draft.input.text.trim() ||
        draft.input.files.length ||
        draft.comments.length)
    )
      return;
    if (
      draft.creatingGoal &&
      (running || session.compacting || thread.parentThreadId || !submittedInput.text.trim())
    )
      return;
    if (!running && session.inspection.request()) return;
    const sideCommand = parseSideSlashCommand(
      submittedInput.text,
      submittedInput.files,
      session.sideContextCount,
      !!onSide &&
        !isSide &&
        !draft.creatingGoal &&
        !session.taskManagement &&
        !matchMedia("(max-width: 640px)").matches,
      [],
    );
    if (!sideCommand && !approvePlan && !draft.creatingGoal && !session.taskManagement) {
      let captured: ReturnType<typeof captureMessageContext>;
      try {
        captured = captureMessageContext(project.id, thread.id);
      } catch (cause) {
        session.showDeliveryNotice(cause);
        return;
      }
      // 引用与批注只有实时发送协议能完整表达，不能把它们从请求中裁掉。
      const owner =
        !captured.comments.length && !captured.references.length ? freezeSelection() : undefined;
      if (!owner && blockUnappliedSelection()) return;
      if (owner && owner.delta.expectedConfigRevision === undefined) {
        draft.setAdmissionError(t("chat.queue.waitForConfig"));
        return;
      }
      setDeliveryNotice(null);
      const isSlashCommand = /^\/[A-Za-z0-9_-]/.test(submittedInput.text.trimStart());
      const prior = getPendingMessage(key);
      const acceptedTurn =
        prior?.accepted &&
        prior.turnId &&
        !thread.turns?.some((turn: Data) => turn.id === prior.turnId)
          ? prior.turnId
          : undefined;
      const capturedTurnId = running?.id ?? acceptedTurn;
      // 同一连发突发中，若尚无服务器轮次但本地已有未完成的起轮草稿，只绑定该起轮草稿 ID，绝不放开通配 steer。
      const priorDraftTargetId = !capturedTurnId
        ? readOutbox(key).find(
            (item) => (item.status === "active" || item.status === "waiting") && !item.steer,
          )?.id
        : undefined;
      const wantSteer =
        !owner &&
        Boolean(capturedTurnId || priorDraftTargetId) &&
        !session.compacting &&
        !isSlashCommand &&
        shouldSteer(session.prefs.followUp, invert);
      // Lexical 与 React 都会延迟提交清空，先同步消费这一版输入（含纯附件和引用）。
      consumed.current = draft;
      enqueueDraft(key, {
        id: crypto.randomUUID(),
        ...(owner ? { deferred: owner } : {}),
        text: value,
        files: [...draft.files],
        context: captured,
        steer: wantSteer,
        expectedTurnId: wantSteer ? capturedTurnId : undefined,
        steerTargetDraftId: wantSteer && !capturedTurnId ? priorDraftTargetId : undefined,
        status: "waiting",
      });
      // 输入区立即移交给下一份草稿。上传、回执、重试均只使用点击时的副本。
      draft.api.current?.clear();
      draft.api.current?.focus();
      draft.setText("");
      composerDraftStorage.removeItem(key);
      draft.setFiles([]);
      // 文件移交给上传流程，草稿 effect 在本次提交渲染后同步新文件列表。
      session.skills.clear();
      session.plugins.clear();
      if (captured.comments.length) detachReviewComments(draft.reviewKey);
      consumeConversationSelections(draft.selectionScope, captured.references);
      return drain();
    }
    if (disabled || sending.has(key)) return;
    return deliver(value, invert, approvePlan, sideCommand);
  };
  const drain = async () => {
    if (
      disabled ||
      sending.has(key) ||
      queueEditor.edit ||
      session.desktopUnsupported ||
      turnStoppingSnapshot(project, thread.id, running)
    )
      return;
    await drainOutbox(key, (job) => deliver(job.text, false, false, null, job));
  };
  useLayoutEffect(() => bindOutbox(key, drain));
  useEffect(() => {
    void drain();
  }, [key, session.outbox, disabled, session.busy, queueEditor.edit, session.desktopUnsupported]);
  const deliver = async (
    value: string,
    invert: boolean,
    approvePlan: boolean,
    sideCommand: ReturnType<typeof parseSideSlashCommand> | null,
    job?: OutgoingDraft,
  ) => {
    const deferred = job?.retryDeferred ? freezeSelection() : job?.deferred;
    if (job?.retryDeferred) {
      if (deferred && deferred.delta.expectedConfigRevision === undefined) {
        updateDraft(key, job.id, { status: "failed", reason: t("chat.queue.waitForConfig") });
        return;
      }
      updateDraft(key, job.id, { status: "active", deferred, retryDeferred: false });
    }
    const files = job?.files ?? draft.files;
    const submittedInput = composerInput(value, files);
    const prior = getPendingMessage(key);
    const acceptedTurn =
      prior?.accepted &&
      prior.turnId &&
      !thread.turns?.some((turn: Data) => turn.id === prior.turnId)
        ? prior.turnId
        : undefined;
    const turnId = running?.id ?? acceptedTurn;
    const isCurrent = () => session.activeKeyRef.current === key;
    if (isCurrent()) {
      draft.setAdmissionError("");
      draft.messageSendingRef.current = true;
      draft.setGoalError("");
      if (!job) setDeliveryNotice(null);
    }
    markSending(key, true);
    const draftVersion = () => composerDraftStorage.getItem(`${key}:version`) ?? "0";
    const submittedDraftVersion = draftVersion();
    let configurationRequestId: string | undefined;
    let submissionPrepared = false;
    let sendStarted = false;
    const isSlashCommand = /^\/[A-Za-z0-9_-]/.test(submittedInput.text.trimStart());
    // 仅当 steer 意图显式锁定了具体目标轮次（或同一连发中绑定了刚起轮的草稿所产出的 acceptedTurn）且当前活动轮未切换时允许引导；绝不以缺失 target 充当通配 steer。
    const resolvedPinnedTurnId = job
      ? (job.expectedTurnId ??
        (job.steerTargetDraftId && prior?.draftId === job.steerTargetDraftId
          ? acceptedTurn
          : undefined))
      : turnId;
    const pinnedTurnMatches = Boolean(resolvedPinnedTurnId && resolvedPinnedTurnId === turnId);
    const steer =
      !session.taskManagement &&
      !!turnId &&
      !session.compacting &&
      !isSlashCommand &&
      pinnedTurnMatches &&
      (job?.steer ?? shouldSteer(session.prefs.followUp, invert));
    const enqueue =
      !deferred && !session.taskManagement && (!!turnId || session.compacting) && !steer;
    const turnStart =
      !sideCommand && (job || !draft.creatingGoal) && !steer && !enqueue
        ? requestTurnStart(project.id, thread.id, thread.turns?.at(-1)?.id)
        : undefined;
    const origin =
      job && !isSide && thread.executionCore?.serviceGeneration && config
        ? {
            projectId: thread.executionProjectId,
            generation: thread.executionCore.serviceGeneration,
            configuration: config,
            steer,
          }
        : undefined;
    const controller =
      !deferred && context.stageSend && (turnStart || origin) && !approvePlan
        ? new AbortController()
        : undefined;
    let cancelTimeout: (() => void) | undefined;
    const ownsPreview =
      !deferred &&
      !sideCommand &&
      (job || !draft.creatingGoal) &&
      !enqueue &&
      !(steer && prior?.accepted);
    if (ownsPreview) {
      setPendingMessage(key, {
        draftId: job?.id,
        steer,
        text: submittedInput.text,
        files: submittedInput.files,
        previousUserIds: userMessageIds(thread.turns),
        cancel: controller
          ? () => {
              if (!sendStarted) controller.abort();
            }
          : undefined,
      });
      // 与待发气泡同一帧清空编辑器，失败时在 catch 中恢复原文；只跳过本次程序清空的空值回写。
      if (!job) {
        draft.clearingPending.current = true;
        draft.api.current?.clear();
        queueMicrotask(() => {
          draft.clearingPending.current = false;
        });
      }
    }
    let preDispatchPendingId: string | undefined;
    let preDispatchKeyKind: "send" | "configure" | "goal" | undefined;
    try {
      if (sideCommand && onSide) {
        await onSide(sideCommand.text);
        if (
          (draft.ownsSharedEditor()
            ? draft.api.current?.getMarkdown()
            : composerDraftStorage.getItem(key)) === value
        )
          draft.clearText();
        return;
      }
      if (!job && draft.creatingGoal) {
        const goalRequestId = crypto.randomUUID();
        const persistedGoal = writeSubmissionIdentity(`${key}:pending`, goalRequestId);
        if (!persistedGoal.ok) {
          draft.setGoalError("本地存储已满或不可用，无法安全记录本次操作身份，已阻止发送。");
          return;
        }
        preDispatchPendingId = goalRequestId;
        preDispatchKeyKind = "goal";
        safeWritePreference(`${key}:pending-goal`, goalRequestId);
        safeWritePreference(`${key}:pending-draft-version`, submittedDraftVersion);
        await action("manage", {
          projectId: project.id,
          threadId: thread.id,
          operation: "goalCreate",
          requestId: goalRequestId,
          expectedRevision: thread.goals?.revision ?? 0,
          objective: submittedInput.text,
          inferLimits: true,
        });
        safeRemoveItem(`${key}:pending`);
        safeRemoveItem(`${key}:pending-goal`);
        safeRemoveItem(`${key}:pending-draft-version`);
        preDispatchPendingId = undefined;
        draft.clearText();
        draft.changeGoalMode(false);
        return;
      }
      if (approvePlan) {
        configurationRequestId = crypto.randomUUID();
        const persistedConfigure = writeSubmissionIdentity(
          `${key}:pending`,
          configurationRequestId,
        );
        if (!persistedConfigure.ok) {
          setPendingMessage(key);
          cancelTurnStart(turnStart);
          if (!enqueue && value && draft.ownsSharedEditor()) draft.api.current?.setText(value);
          draft.setAdmissionError(
            "本地存储已满或不可用，无法安全记录本次配置切换身份，已阻止发送。",
          );
          return;
        }
        preDispatchPendingId = configurationRequestId;
        preDispatchKeyKind = "configure";
        safeWritePreference(`${key}:pending-configure`, configurationRequestId);
        safeWritePreference(`${key}:pending-draft-version`, submittedDraftVersion);
        await action("configure", {
          projectId: project.id,
          threadId: thread.id,
          requestId: configurationRequestId,
          expectedRevision: config?.revision,
          options: planModeOptions(false, config?.options),
        });
        safeRemoveItem(`${key}:pending`);
        safeRemoveItem(`${key}:pending-configure`);
        safeRemoveItem(`${key}:pending-draft-version`);
        preDispatchPendingId = undefined;
        configurationRequestId = undefined;
      }
      const sendRequestId = crypto.randomUUID();
      const dispatch = (
        previousUserIds: readonly string[] = userMessageIds(session.threadRef.current.turns),
      ) => {
        controller?.signal.throwIfAborted();
        if (!job && draftVersion() !== submittedDraftVersion)
          throw new UiMessageError({ id: "chat.submission.retained" });
        const preview = getPendingMessage(key);
        if (job) {
          const stopRequested = Boolean(preview?.stopRequested);
          const previousQueueIds = Array.from(
            new Set([
              ...dataItems(session.projectRef.current.state?.queues?.[thread.id]?.items)
                .map((item: Data) => item.id)
                .filter((id: unknown): id is string => typeof id === "string" && id.length > 0),
              ...readOutbox(key)
                .map((row) => row.queueItemId)
                .filter((id): id is string => typeof id === "string" && id.length > 0),
            ]),
          );
          savePendingDraft(
            key,
            sendRequestId,
            stopRequested ? { ...job, stopOnAcceptance: true } : job,
          );
          updateDraft(key, job.id, {
            status: "active",
            requestId: sendRequestId,
            previousQueueIds,
            ...(stopRequested ? { stopOnAcceptance: true } : {}),
          });
        }
        persistComposerSend(key, sendRequestId);
        preDispatchPendingId = sendRequestId;
        preDispatchKeyKind = "send";
        safeWritePreference(`${key}:pending-draft-version`, submittedDraftVersion);
        sendStarted = true;
        cancelTimeout?.();
        if (ownsPreview && preview)
          setPendingMessage(key, {
            ...preview,
            commandId: sendRequestId,
            cancel: undefined,
            previousUserIds,
          });
      };
      const release =
        controller &&
        context.stageSend?.(
          project.id,
          thread.id,
          sendRequestId,
          dispatch,
          controller.signal,
          isSide,
          origin,
        );
      const submission = submitMessage(action, project.id, thread.id, value, [...files], {
        captured: job?.context,
        deferred:
          deferred && job
            ? (text: string, files: import("./services.js").Attachment[]) =>
                sendDeferred(key, job.id, sendRequestId, thread.id, deferred, text, files)
            : undefined,
        requestId: sendRequestId,
        onSendStart: () => {
          controller?.signal.throwIfAborted();
          submissionPrepared = true;
          if (!release) dispatch();
        },
        uploadOwner: draft.uploadOwner,
        steer,
        expectedTurnId: steer ? resolvedPinnedTurnId : turnId,
        enqueue,
        skillAction: readAction,
        pluginContext: session.pluginContext,
        pluginMessages: {
          unavailable: t("chat.composer.pluginReferenceUnavailable"),
          intent: (name: string) => t("chat.composer.pluginReferenceIntent", { name }),
        },
      }).finally(release);
      // 唤醒可以被其他读取者共享。取消只终止本次意图，迟到的准备结果仍须通过 dispatch 检查。
      const sent = controller
        ? await Promise.race([
            submission,
            new Promise<never>((_, reject) => {
              controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
                once: true,
              });
              cancelTimeout = scheduleDelayedTask(
                () => controller.abort(new DOMException("Timeout", "TimeoutError")),
                30000,
              );
            }),
          ])
        : await submission;
      safeRemoveItem(`${key}:pending`);
      safeRemoveItem(`${key}:pending-draft-version`);
      preDispatchPendingId = undefined;
      if (job) {
        forgetPendingDraft(key, sendRequestId);
        if (sent?.queued && sent.queueItemId) {
          // 保留本地排队占位行直至服务端队列或历史投影反映同一 queueItemId，避免回执到投影之间闪烁消失。
          updateDraft(key, job.id, {
            status: "queued",
            queueItemId: sent.queueItemId,
            requestId: sent.commandId ?? sendRequestId,
          });
        } else {
          updateDraft(key, job.id);
        }
      } else if (draftVersion() === submittedDraftVersion) session.clear();
      if (deferred && sent.turnId)
        setPendingMessage(key, {
          text: submittedInput.text,
          files: submittedInput.files,
          previousUserIds: userMessageIds(thread.turns),
          commandId: sendRequestId,
          turnId: sent.turnId,
          accepted: true,
        });
      const stopRequested = Boolean(ownsPreview && getPendingMessage(key)?.stopRequested);
      if (sent?.queued) {
        if (ownsPreview) setPendingMessage(key);
        cancelTurnStart(turnStart);
      } else if (ownsPreview) {
        const acceptedTurnId = sent.turnId ?? turnId;
        acceptPendingMessage(key, {
          commandId: sent.commandId ?? sendRequestId,
          operationId: sent.operationId,
          // 引导只能注入锁定轮次。回执返回另一轮次时，空闲降级已启动普通首条消息。
          steer: steer && (!sent.turnId || sent.turnId === turnId || !!sent.messageId),
          turnId: acceptedTurnId,
          messageId: sent.messageId,
          queueItemId: sent.queueItemId,
        });
        // 派发后至首回执之间已请求停止：立即对匹配回执产出的确切轮次发起中断，不波及其他轮次。
        if (stopRequested && acceptedTurnId) {
          void stopSpecificTurn(action, project, session.threadRef.current, acceptedTurnId).catch(
            (cause: unknown) => {
              if (!wasReported(cause) && isCurrent()) setDeliveryNotice(presentError(t, cause));
            },
          );
        }
      }
    } catch (e) {
      const stopRequested = Boolean(ownsPreview && getPendingMessage(key)?.stopRequested);
      if (ownsPreview) setPendingMessage(key);
      if (
        !job &&
        isCurrent() &&
        !sideCommand &&
        !draft.creatingGoal &&
        !enqueue &&
        value &&
        draftVersion() === submittedDraftVersion &&
        draft.ownsSharedEditor()
      )
        draft.api.current?.setText(value);
      const error = e as RecoveryFailure;
      const isUnknown = Boolean(error.submissionUnknown);
      if (
        deferred &&
        sendStarted &&
        !isUnknown &&
        ["TARGET_CHANGED", "CORE_INCOMPATIBLE", "EXPIRED", "FORBIDDEN"].includes(
          errorCode(error) ?? "",
        )
      )
        deferred.clearSelection();
      // 准备附件可能抛出它自己的 UNKNOWN；只有已派发的操作才有可核对的消息、配置或目标回执。
      const resolvedRequestId = preDispatchPendingId
        ? (error.requestId ?? preDispatchPendingId)
        : undefined;
      if (job && !(isUnknown && resolvedRequestId)) forgetPendingDraft(key, preDispatchPendingId);
      if (!sendStarted || !isUnknown) cancelTurnStart(turnStart);
      else if (turnStart) turnStart.requestId = resolvedRequestId;
      const unsupportedEffort =
        !isUnknown && errorCode(error) === "MODEL_REASONING_EFFORT_UNSUPPORTED";
      const preDispatchAbortOrBlock =
        !isUnknown &&
        ((!sendStarted &&
          (Boolean(controller?.signal.aborted) ||
            submissionPrepared ||
            error.activationIntent === "submit")) ||
          errorCode(error) === "ACTIVATION_BLOCKED");
      if (
        job &&
        (deferred ||
          unsupportedEffort ||
          preDispatchAbortOrBlock ||
          (!sendStarted && files.length)) &&
        (!!deferred || isCurrent()) &&
        draftVersion() === submittedDraftVersion &&
        !composerDraftStorage.getItem(key) &&
        !attachmentDrafts.get(key)?.some((file) => !files.includes(file)) &&
        restoreMessageContext(project.id, thread.id, job.context)
      ) {
        // 派发前取消/超时/唤醒受阻或强度被拒绝时恢复到未编辑的草稿，不丢用户输入。
        updateDraft(key, job.id);
        composerDraftStorage.setItem(key, value);
        attachmentDrafts.set(key, files);
        if (isCurrent()) {
          draft.setFiles(files);
          draft.setText(value);
        }
        if (draft.ownsSharedEditor()) draft.api.current?.setText(value);
        window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
        if (deferred && !sendStarted && files.length) {
          if (isCurrent()) draft.setAdmissionError(draft.admissionText(error, job.files));
        } else if (deferred) {
          if (!(e instanceof SendCancelled) && isCurrent())
            setDeliveryNotice({ ...presentError(t, error), inline: true });
        } else if (unsupportedEffort) session.showDeliveryNotice(error);
        else if (preDispatchAbortOrBlock) {
          if (
            !wasReported(error) &&
            (!controller?.signal.aborted || controller.signal.reason?.name === "TimeoutError")
          ) {
            const presented = presentError(t, error);
            setDeliveryNotice({
              inline: true,
              message:
                error instanceof UiMessageError ? presented.message : t("chat.submission.retained"),
              detail: presented.detail,
            });
          }
        } else draft.setAdmissionError(draft.admissionText(error, job.files));
      } else if (job && deferred && e instanceof SendCancelled) {
        updateDraft(key, job.id);
      } else if (job) {
        updateDraft(
          key,
          job.id,
          isUnknown && resolvedRequestId
            ? {
                status: "unknown",
                requestId: resolvedRequestId,
                ...(stopRequested ? { stopOnAcceptance: true } : {}),
              }
            : {
                status: "failed",
                reason: draft.admissionText(error, job.files),
                ...(deferred
                  ? { deferred: undefined, preparation: undefined, retryDeferred: true }
                  : {}),
              },
        );
        if (isCurrent() && !(e instanceof SendCancelled) && !(isUnknown && resolvedRequestId))
          session.showDeliveryNotice(error);
      } else if (
        controller &&
        !sendStarted &&
        !isUnknown &&
        // 插件、技能和附件准备失败时保留具体原因，不能按附件数量推断唤醒失败。
        (controller.signal.aborted || submissionPrepared || error.activationIntent === "submit")
      ) {
        if (
          !wasReported(error) &&
          (!controller.signal.aborted || controller.signal.reason.name === "TimeoutError")
        ) {
          const presented = presentError(t, error);
          setDeliveryNotice({
            inline: true,
            message:
              error instanceof UiMessageError ? presented.message : t("chat.submission.retained"),
            detail: presented.detail,
          });
        }
      } else if (draft.creatingGoal) draft.setGoalError(goalControlError(error));
      else if (!(isUnknown && resolvedRequestId)) {
        if (draft.files.length > 0) {
          draft.setAdmissionAttempt((attempt) => attempt + 1);
          draft.setAdmissionError(draft.admissionText(error));
        } else if (!isUnknown) session.showDeliveryNotice(error);
        else draft.setAdmissionError(recoveryMessage(error, "operation", t));
      }
      if (isUnknown && resolvedRequestId) {
        const outcome = error.outcome;
        if (outcome && "operation" in outcome)
          safeWritePreference(`${key}:pending-operation`, JSON.stringify(outcome.operation));
        if (configurationRequestId || preDispatchKeyKind === "configure")
          safeWritePreference(`${key}:pending-configure`, resolvedRequestId);
        if ((!job && draft.creatingGoal) || preDispatchKeyKind === "goal")
          safeWritePreference(`${key}:pending-goal`, resolvedRequestId);
        safeWritePreference(`${key}:pending-draft-version`, submittedDraftVersion);
        if (resolvedRequestId !== preDispatchPendingId) {
          writeSubmissionIdentity(`${key}:pending`, resolvedRequestId);
        }
        if (job && (stopRequested || resolvedRequestId !== preDispatchPendingId)) {
          savePendingDraft(
            key,
            resolvedRequestId,
            stopRequested ? { ...job, stopOnAcceptance: true } : job,
          );
        }
        if (isCurrent()) session.setUnknown(resolvedRequestId);
      } else if (preDispatchPendingId) {
        // 明确未发送或已确定拒绝时清理发送前预登记的 pending 标识。
        safeRemoveItem(`${key}:pending`);
        safeRemoveItem(`${key}:pending-configure`);
        safeRemoveItem(`${key}:pending-goal`);
        safeRemoveItem(`${key}:pending-draft-version`);
      }
    } finally {
      cancelTimeout?.();
      if (isCurrent()) draft.messageSendingRef.current = false;
      markSending(key, false);
    }
  };
  const continueExecution = async () => {
    if (session.desktopUnsupported || !session.canContinue || disabled || sending.has(key)) return;
    if (blockUnappliedSelection() || session.inspection.request()) return;
    markSending(key, true);
    setDeliveryNotice(null);
    try {
      await action("continue", {
        projectId: project.id,
        threadId: thread.id,
        expectedTurnId: session.interrupted!.id,
        expectedConfigRevision: config?.revision,
      });
    } catch (cause) {
      const error = cause as RecoveryFailure;
      const isUnknown = Boolean(error.submissionUnknown);
      if (!isUnknown) session.showDeliveryNotice(error);
      if (isUnknown && error.requestId) {
        writeSubmissionIdentity(`${key}:pending`, error.requestId);
        safeWritePreference(`${key}:pending-continue`, error.requestId);
        session.setUnknown(error.requestId);
      }
    } finally {
      markSending(key, false);
    }
  };

  const configure = async (values: Data) => {
    if (
      (readOnly && !session.cold.local) ||
      session.selectorsLocked ||
      disabled ||
      sending.has(key) ||
      !config
    )
      return;
    if (session.cold.local) {
      session.cold.edit(values);
      return;
    }
    const requestId = session.configuration.begin(config.revision);
    markSending(key, true);
    try {
      await action("configure", {
        projectId: project.id,
        threadId: thread.id,
        requestId,
        expectedRevision: config?.revision,
        ...values,
      });
    } catch (cause) {
      const failure = cause as RecoveryFailure;
      if (failure.submissionUnknown) {
        const originalId = failure.requestId ?? requestId;
        writeSubmissionIdentity(`${key}:pending`, originalId);
        safeWritePreference(`${key}:pending-configure`, originalId);
        const outcome = failure.outcome;
        if (outcome && "operation" in outcome)
          safeWritePreference(`${key}:pending-operation`, JSON.stringify(outcome.operation));
        // 先持久化再原地转为 UNKNOWN，确保切走再切回的重挂载实例立即收到未确认屏障。
        session.configuration.markUnknown(originalId);
        session.setUnknown(originalId);
      } else {
        failWaitingDrafts(key, t("chat.queue.configureFailed"));
        session.configuration.clear(requestId);
        draft.setAdmissionError(recoveryMessage(failure, "operation", t));
      }
    } finally {
      markSending(key, false);
    }
  };
  const runManualCompaction = async () => {
    if (
      session.compactingRef.current ||
      disabled ||
      readOnly ||
      !!running ||
      session.compacting ||
      thread.goals?.goal?.status === "active"
    )
      return;
    const startedKey = key;
    const previousCompactions = thread.contextCheckpoint?.compactions ?? 0;
    session.compactingRef.current = true;
    session.setCompactingLocally(true);
    session.setCompactionNotice(null);
    setDeliveryNotice(null);
    try {
      const result = await action("manage", {
        projectId: project.id,
        threadId: thread.id,
        operation: "contextCompact",
      });
      if (session.activeKeyRef.current !== startedKey) return;
      const nextCompactions = result?.checkpoint?.compactions ?? 0;
      session.setCompactionNotice({
        message: t(
          nextCompactions > previousCompactions
            ? "chat.compaction.completed"
            : "chat.compaction.noOp",
        ),
        attempt: ++session.compactionAttemptRef.current,
      });
    } catch (cause) {
      if (session.activeKeyRef.current !== startedKey) return;
      const error = cause as RecoveryFailure;
      const compactionActive = (session.threadRef.current.turns ?? []).some((item: Data) =>
        runningCompaction(item),
      );
      if (!(error.submissionUnknown && compactionActive) && !wasReported(cause)) {
        setDeliveryNotice(presentError(t, cause));
      }
    } finally {
      if (session.activeKeyRef.current === startedKey) {
        session.compactingRef.current = false;
        session.setCompactingLocally(false);
      }
    }
  };
  return { submit, continueExecution, configure, runManualCompaction };
}

function useWorkerRunFooter(
  { project, thread, action, onOpenTask }: ComposerContext,
  t: Translate,
) {
  const [returnNotice, setReturnNotice] = useState<PresentedError | null>(null);
  const [returning, setReturning] = useState(false);
  const returnToRun = async () => {
    if (returning) return;
    setReturning(true);
    setReturnNotice(null);
    try {
      const listed = await action("tasks", {
        operation: "observe",
        projectId: project.id,
        limit: 1024,
      });
      if (listed.errors.length) throw listed.errors[0];
      const candidates = [...listed.data].sort(
        (a, b) =>
          Number(
            b.threadId === thread.goalOwner.threadId ||
              b.latestRun?.threadId === thread.goalOwner.threadId ||
              b.activeRun?.threadId === thread.goalOwner.threadId,
          ) -
          Number(
            a.threadId === thread.goalOwner.threadId ||
              a.latestRun?.threadId === thread.goalOwner.threadId ||
              a.activeRun?.threadId === thread.goalOwner.threadId,
          ),
      );
      for (const summary of candidates) {
        const task = await action("manage", {
          projectId: project.id,
          operation: "task",
          taskId: summary.id,
        });
        const run = task.runs.find((run) =>
          run.workers?.some((worker) => worker.threadId === thread.id),
        );
        if (!run || !onOpenTask) continue;
        onOpenTask({ projectId: project.id, taskId: task.id, runId: run.id });
        return;
      }
      throw new UiMessageError({ id: "errors.workerRunMissing" });
    } catch (cause) {
      setReturnNotice(presentError(t, cause));
    } finally {
      setReturning(false);
    }
  };
  if (thread.source === "nativeTaskAgent" && thread.goalOwner)
    return (
      <div className="composer-dock" data-v4-composer-dock="true">
        <p role="status" className="px-3 pt-3 text-ui-sm text-foreground-subtle">
          此 worker 由原 TaskRun 管理。打开历史不会重新执行已结束的工作。
        </p>
        {returnNotice && (
          <FeedbackNotice
            tone="error"
            message={returnNotice.message}
            detail={returnNotice.detail}
            onDismiss={() => setReturnNotice(null)}
          />
        )}
        <div className="px-3 py-3">
          <Button
            size="sm"
            variant="outline"
            disabled={returning}
            onClick={() => void returnToRun()}
          >
            {returning ? "正在返回…" : "返回原运行"}
          </Button>
        </div>
      </div>
    );
  return null;
}

export function stageThreadDraft(
  projectId: string,
  threadId: string,
  text: string,
  files: ComposerDraftAttachment[],
) {
  const key = `areal-gui:draft:${projectId}:${threadId}`;
  composerDraftStorage.setItem(key, text);
  attachmentDrafts.set(key, files);
  return key;
}
