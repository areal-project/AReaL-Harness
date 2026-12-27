import { UiMessageError } from "../i18n/uiMessage.js";
import { composerUploadOwner } from "../ComposerUploadState.js";
import { savePendingDraft, updateDraft, type OutgoingDraft } from "../composer/outbox.js";
import { persistComposerSend } from "../ComposerSubmission.js";
import type { DraftComposerProps } from "../draftComposerTypes.js";
import type { Data } from "../services.js";
import { attachmentDrafts, submitMessage } from "../Composer.js";
import type { composerInput, ComposerDraftAttachment } from "../ComposerAttachments.js";
import type { Translate } from "../i18n/uiMessage.js";
import {
  safeRemoveItem,
  writeSubmissionIdentity,
  safeWritePreference,
} from "../resilience/safeStorage.js";
import { clearComposerSkills } from "../ComposerSkills.js";
import { clearComposerPlugins } from "../ComposerPlugins.js";
import { acceptPendingMessage, getPendingMessage, setPendingMessage } from "../pendingMessage.js";
import { stopSpecificTurn } from "../conversationStop.js";
import { recordRendererError } from "../resilience/rendererErrorBuffer.js";

export async function sendFirstDraftTurn(
  { action, readAction }: Pick<DraftComposerProps, "action" | "readAction">,
  {
    owner,
    first,
    threadId,
    value,
    files,
    submittedInput,
    targetKey,
    t,
    goalMode,
    onDispatch,
  }: {
    owner: Data;
    first?: OutgoingDraft;
    threadId: string;
    value: string;
    files: ComposerDraftAttachment[];
    submittedInput: ReturnType<typeof composerInput>;
    targetKey: string;
    t: Translate;
    goalMode: boolean;
    /** 仅在持久化派发身份后登记本次请求；收到答复即清除，后续清理失败不能冒充请求丢包。 */
    onDispatch: (requestId: string | undefined) => void;
  },
) {
  if (goalMode) {
    const latest = await action("manage", {
      projectId: owner.id,
      threadId,
      operation: "goal",
    });
    const goalRequestId = crypto.randomUUID();
    const persistedGoal = writeSubmissionIdentity(`${targetKey}:pending`, goalRequestId);
    if (!persistedGoal.ok) {
      throw new UiMessageError({ id: "errors.draftStorage" });
    }
    safeWritePreference(`${targetKey}:pending-goal`, goalRequestId);
    onDispatch(goalRequestId);
    await action("manage", {
      projectId: owner.id,
      threadId,
      operation: "goalCreate",
      requestId: goalRequestId,
      objective: submittedInput.text,
      expectedRevision: latest.revision ?? 0,
      inferLimits: true,
    });
    onDispatch(undefined);
    safeRemoveItem(`${targetKey}:pending`);
    safeRemoveItem(`${targetKey}:pending-goal`);
    safeRemoveItem(`${targetKey}:goal`);
    attachmentDrafts.set(targetKey, submittedInput.files);
    return;
  }
  const attachmentOwner = submittedInput.files.length
    ? (
        await readAction("open", {
          projectId: owner.id,
          threadId,
        })
      ).projects.find((project) => project.id === owner.id)
    : owner;
  if (!attachmentOwner) throw new UiMessageError({ id: "errors.draftAttachmentOwner" });
  const firstSendRequestId = crypto.randomUUID();

  const sent = await submitMessage(action, owner.id, threadId, value, files, {
    captured: first?.context,
    requestId: firstSendRequestId,
    onSendStart: () => {
      const preview = getPendingMessage(targetKey);
      if (first) {
        const stopRequested = Boolean(first.stopOnAcceptance || preview?.stopRequested);
        savePendingDraft(
          targetKey,
          firstSendRequestId,
          stopRequested ? { ...first, stopOnAcceptance: true } : first,
        );
        updateDraft(targetKey, first.id, {
          status: "active",
          requestId: firstSendRequestId,
          ...(stopRequested ? { stopOnAcceptance: true } : {}),
        });
      }
      if (preview && !preview.accepted) {
        setPendingMessage(targetKey, { ...preview, commandId: firstSendRequestId });
      }
      persistComposerSend(targetKey, firstSendRequestId);
      onDispatch(firstSendRequestId);
    },
    uploadOwner: composerUploadOwner(attachmentOwner, threadId),
    skillAction: readAction,
    pluginContext: {
      kind: "mainThread",
      projectId: owner.id,
      threadId,
      coreInstanceId: owner.core?.instanceId,
      connectionGeneration: owner.core?.connectionGeneration,
    },
    pluginMessages: {
      unavailable: t("chat.composer.pluginReferenceUnavailable"),
      intent: (name: string) => t("chat.composer.pluginReferenceIntent", { name }),
    },
  });
  onDispatch(undefined);
  safeRemoveItem(`${targetKey}:pending`);
  if (!first) {
    const remaining = (attachmentDrafts.get(targetKey) ?? []).filter(
      (file) => !files.includes(file),
    );
    if (remaining.length) attachmentDrafts.set(targetKey, remaining);
    else attachmentDrafts.delete(targetKey);
    clearComposerSkills(targetKey);
    clearComposerPlugins(targetKey);
  }
  const stopRequested = Boolean(getPendingMessage(targetKey)?.stopRequested);
  acceptPendingMessage(targetKey, {
    commandId: sent.commandId ?? firstSendRequestId,
    operationId: sent.operationId,
    turnId: sent.turnId,
    queueItemId: sent.queueItemId,
  });
  // 两步 Draft->Active 首发等待回执期间已请求停止：仅精确中断本次回执产出的轮次。
  if (!sent.queued && stopRequested && typeof sent.turnId === "string" && sent.turnId) {
    void stopSpecificTurn(
      action,
      owner,
      owner.state?.threads?.[threadId] ?? { id: threadId, turns: [] },
      sent.turnId,
    ).catch((cause: unknown) => {
      recordRendererError({
        source: "session-observation",
        scope: "draft.sendFirstTurn.stop",
        cause,
      });
    });
  }
}
