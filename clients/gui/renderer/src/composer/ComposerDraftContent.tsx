import { Button } from "@areal/ui-web";
import { forgetComposerUploads } from "../ComposerUploadState.js";
import { uploadComposerFiles } from "../ComposerUploads.js";
import { ConversationSelectionReferences } from "../ConversationSelectionReferences.js";
import { consumeConversationSelections } from "../conversationSelectionReference.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { ComposerQueueAttachment } from "../ComposerQueueAttachment.js";
import { ComposerFileList, isComposerFile } from "../ComposerAttachments.js";
import { BrowserAnnotationAttachments } from "../BrowserAnnotationAttachments.js";
import { browserAnnotation } from "../browserAnnotations.js";
import { ReviewCommentAttachment } from "../ReviewCommentViews.js";
import { detachReviewComments } from "../reviewComments.js";
import type { ComposerContext } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";

export function ComposerDraftContent({
  context,
  session,
}: {
  context: ComposerContext;
  session: ComposerSession;
}) {
  const { project, thread, executionBlocked, action, readAction, onAnnotate } = context;
  const { key, queueEditor, t, editorDisabled, draft } = session;
  return (
    <div
      hidden={
        !!session.outgoing ||
        (!!session.activeDraft &&
          draft.files.some((file) => session.activeDraft?.files.includes(file)))
      }
    >
      {queueEditor.edit && (
        <div className="composer-queue-edit-banner" aria-label={t("chat.queue.edit")}>
          <span>
            {t(queueEditor.edit.phase === "opening" ? "chat.queue.loading" : "chat.queue.edit")}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={
              queueEditor.busy || !!queueEditor.edit.unknown || session.pending || executionBlocked
            }
            onClick={() => {
              if (!executionBlocked) void queueEditor.cancel();
            }}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              draft.workspaceReferencePending ||
              session.controlsDisabled ||
              queueEditor.saveDisabled ||
              (!draft.input.text.trim() &&
                !draft.input.files.length &&
                !queueEditor.edit.attachments.length)
            }
            aria-disabled={session.configuring || undefined}
            onClick={() => void session.saveQueueEdit()}
          >
            保存
          </Button>
        </div>
      )}
      {queueEditor.feedback && (
        <FeedbackNotice transient tone="error" message={queueEditor.feedback} />
      )}
      {queueEditor.unresolved && (
        <FeedbackNotice
          transient
          tone="warning"
          requestId={queueEditor.unresolved}
          message={t("recovery.operationUnresolved")}
        />
      )}
      {queueEditor.unconfirmed && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={queueEditor.busy || !project.state?.connected}
          onClick={() => void queueEditor.reconcile()}
        >
          {t("recovery.checkOriginal")}
        </Button>
      )}
      {!queueEditor.edit && (
        <ConversationSelectionReferences
          references={draft.references}
          disabled={editorDisabled}
          onRemove={(id) =>
            consumeConversationSelections(
              draft.selectionScope,
              draft.references.filter((reference) => reference.id === id),
            )
          }
        />
      )}
      {!queueEditor.edit && session.skills.tags}
      <BrowserAnnotationAttachments
        files={draft.files}
        disabled={editorDisabled}
        onChange={draft.setFiles}
      />
      <div className="composer-attachment-row">
        {!!queueEditor.edit?.attachments.length && (
          <div className="composer-attachments">
            {queueEditor.edit.attachments.map((part, index) => (
              <ComposerQueueAttachment
                key={`${index}:${part.url}`}
                part={part}
                projectId={project.id}
                threadId={thread.id}
                action={readAction}
                disabled={editorDisabled}
                onRemove={() => queueEditor.removeAttachment(index)}
              />
            ))}
          </div>
        )}
        <ComposerFileList
          files={draft.files}
          onChange={draft.setFiles}
          disabled={editorDisabled}
          editor={draft.api}
          include={(file) => !isComposerFile(file) || !browserAnnotation(file)}
          uploadOwner={draft.uploadOwner}
          onForget={(file) => forgetComposerUploads(draft.uploadOwner, [file])}
          onRetry={async (file) => {
            draft.setAdmissionError("");
            try {
              await uploadComposerFiles(
                action,
                project.id,
                thread.id,
                [file],
                undefined,
                draft.uploadOwner,
              );
            } catch (cause) {
              draft.setAdmissionAttempt((attempt) => attempt + 1);
              draft.setAdmissionError(draft.admissionText(cause));
            }
          }}
          onAnnotate={
            onAnnotate &&
            ((file) =>
              onAnnotate({ draftKey: key, file, returnFocus: () => draft.api.current?.focus() }))
          }
        />
        {!queueEditor.edit && (
          <ReviewCommentAttachment
            comments={draft.comments}
            disabled={editorDisabled}
            onRemove={() => detachReviewComments(draft.reviewKey)}
          />
        )}
      </div>
    </div>
  );
}
