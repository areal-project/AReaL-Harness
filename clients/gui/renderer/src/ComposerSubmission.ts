import { trackLocalSend } from "./composer/sending.js";
import { snapShotContext, snapShotAttachmentMeta } from "./snapshots/source.js";
import { consumeSnapShotFiles } from "./snapshots/drafts.js";
import { forgetComposerUploads } from "./ComposerUploadState.js";
import { uploadComposerFiles } from "./ComposerUploads.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { writeSubmissionIdentity } from "./resilience/safeStorage.js";
import {
  composerInput,
  hasMissingComposerFiles,
  type ComposerDraftAttachment,
} from "./ComposerAttachments.js";
import {
  conversationSelectionScope,
  readConversationSelections,
  consumeConversationSelections,
} from "./conversationSelectionReference.js";
import {
  revalidateComposerPlugins,
  composerPluginIntent,
  mergeComposerPluginSkills,
} from "./ComposerPlugins.js";
import { composerSkillContent, readComposerSkills } from "./ComposerSkills.js";
import { snapshotImageAnnotations, serializeImageAnnotations } from "./imageAnnotations.js";
import { browserAnnotation, browserAnnotationText } from "./browserAnnotations.js";
import {
  reviewCommentKey,
  attachedReviewComments,
  readReviewComments,
  recordUnknownReviewSubmission,
  consumeReviewComments,
  reviewContextParts,
} from "./reviewComments.js";
import type { Action, CommandParams, Data } from "./services.js";
import {
  commandForSubmission,
  conversationQuotes,
  type ComposerCommand,
} from "./composerCommand.js";

export function persistComposerSend(draftKey: string, requestId: string) {
  if (!writeSubmissionIdentity(`${draftKey}:pending`, requestId).ok)
    throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
  trackLocalSend(draftKey, requestId);
}

// Both the first message and later turns use the same attachment and admission path.
export async function submitMessage(
  action: Action,
  projectId: string,
  threadId: string,
  text: string,
  files: ComposerDraftAttachment[],
  options: Data = {},
) {
  if (hasMissingComposerFiles(files))
    throw new Error("Missing draft attachment; reattach or remove it before sending.");
  const reviewKey = reviewCommentKey(projectId, threadId);
  const comments = options.appMessage ? [] : attachedReviewComments(readReviewComments(reviewKey));
  const key = `areal-gui:draft:${projectId}:${threadId}`;
  const uploadOwner = options.uploadOwner ?? JSON.stringify([projectId, threadId]);
  const selectionScope = conversationSelectionScope(projectId, threadId);
  const capturedReferences = options.appMessage ? [] : readConversationSelections(selectionScope);
  const command: ComposerCommand =
    options.command ??
    (options.steer
      ? { kind: "steer", threadId, expectedTurnId: options.expectedTurnId }
      : { kind: "send", threadId, enqueue: options.enqueue === true });
  const input = composerInput(text, files);
  const imageSnapshot = snapshotImageAnnotations(input.files);
  const skills = options.appMessage ? [] : readComposerSkills(key);
  const plugins = options.appMessage
    ? []
    : await revalidateComposerPlugins(
        options.skillAction ?? action,
        options.pluginContext ?? { kind: "mainThread", projectId, threadId },
        key,
        input.text,
        options.pluginMessages?.unavailable ?? "chat.composer.pluginReferenceUnavailable",
      );
  const pluginIntent = composerPluginIntent(
    plugins,
    options.pluginMessages?.intent ??
      ((name: string) => `Use the selected plugin ${name} for this request.`),
  );
  const skillContent = options.appMessage
    ? ""
    : await composerSkillContent(
        options.skillAction ?? action,
        projectId,
        threadId,
        mergeComposerPluginSkills(skills, plugins),
      );
  const attachments = await uploadComposerFiles(
    action,
    projectId,
    threadId,
    input.files,
    undefined,
    options.uploadOwner,
  );
  input.files.forEach((file, index) => {
    const meta = snapShotAttachmentMeta(file);
    if (meta) attachments[index]._meta = { ...attachments[index]._meta, ...meta };
  });
  const annotationFeedback = input.files
    .flatMap((file, index) => {
      const note = browserAnnotation(file);
      return note ? [browserAnnotationText(note, attachments[index].url)] : [];
    })
    .join("\n\n");
  const feedback = [
    annotationFeedback,
    snapShotContext(input.files, attachments),
    serializeImageAnnotations(imageSnapshot, attachments),
    pluginIntent,
    skillContent,
  ]
    .filter(Boolean)
    .join("\n\n");
  let sent: unknown;
  try {
    const submission = commandForSubmission(command, {
      projectId,
      text: feedback ? (input.text ? `${input.text}\n\n${feedback}` : feedback) : input.text,
      attachments,
      ...(comments.length ? { contextParts: reviewContextParts(comments) } : {}),
      ...(capturedReferences.length
        ? {
            conversationQuotes: conversationQuotes(
              capturedReferences.map((reference) => ({
                kind: "conversationQuote" as const,
                text: reference.text,
                sourceSessionId: reference.sourceSessionId,
                sourceRowId: reference.sourceRowId,
              })),
            ),
          }
        : {}),
      expectedTurnId: options.expectedTurnId,
      enqueue: options.enqueue === true,
      ...(typeof options.requestId === "string" && options.requestId
        ? { requestId: options.requestId }
        : {}),
    });
    // 附件与参数准备完成后才登记消息身份，登记失败不得派发。
    options.onSendStart?.();
    sent =
      submission.action === "send"
        ? await action("send", submission.params as CommandParams<"send">)
        : await action("steer", submission.params as CommandParams<"steer">);
  } catch (cause) {
    const error = cause as Error & { submissionUnknown?: boolean; requestId?: string };
    if (error.submissionUnknown && error.requestId && comments.length) {
      try {
        recordUnknownReviewSubmission(reviewKey, error.requestId, comments);
      } catch {
        error.message += " 评论提交记录无法保存，原评论已保留。"; // raw-error-ok: 补充详情
      }
    }
    throw cause;
  }
  // Only explicit acceptance consumes the captured records. Unknown submissions
  // retain their exact IDs until the existing Core receipt is reconciled.
  await consumeSnapShotFiles(input.files);
  forgetComposerUploads(uploadOwner, input.files);
  consumeReviewComments(reviewKey, comments);
  if (!options.appMessage) {
    consumeConversationSelections(selectionScope, capturedReferences);
  }
  // Host 可能把“立即发”改成排队（对话刚好开始了新一轮）；调用方据此撤掉乐观显示。
  return {
    queued: !!sent && typeof sent === "object" && "queued" in sent && sent.queued === true,
  };
}
