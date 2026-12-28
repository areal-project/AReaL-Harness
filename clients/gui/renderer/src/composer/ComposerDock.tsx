import { ComposerDock } from "@areal/harness-ui/compositions";
import { FileTrigger, Button } from "@areal/ui-web";
import { ComposerRequestStack } from "@areal/harness-ui/compositions";
import { composerUploads } from "../ComposerUploadState.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { ComposerQueue } from "../ComposerQueue.js";
import { AskUserQuestion } from "../AskUserQuestion.js";
import { ApprovalRequest } from "../ApprovalRequest.js";
import { GoalCard } from "../Goal.js";
import { isTechnicalErrorMessage } from "../recoveryPresentation.js";
import type { ComposerContext, ComposerActions } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";
import type { ComposerRecovery } from "./useComposerRecovery.js";
import type { ReactNode } from "react";

export function renderComposerDock({
  context,
  session,
  recovery,
  submit,
  setMenuAnchor,
  editor,
}: {
  context: ComposerContext;
  session: ComposerSession;
  recovery: ComposerRecovery;
  submit: ComposerActions["submit"];
  setMenuAnchor: (node: HTMLDivElement | null) => void;
  editor: ReactNode;
}) {
  const { project, thread, action, onPanel, executionBlocked } = context;
  const isSide = thread.conversation?.kind === "side";
  const { key, t, desktopUnsupported, queueEditor, activePendingRequest, draft } = session;
  const {
    unresolved,
    unresolvedPending,
    reconcileNoticeAttempt,
    setUnresolved,
    setUnresolvedPending,
  } = recovery;
  const failedAttachment = draft.input.files.find((file) =>
    draft.admissionError.startsWith(`${file.name}:`),
  );
  const unknownAttachment =
    failedAttachment &&
    composerUploads(draft.uploadOwner).states.get(failedAttachment)?.state === "unknown";
  const technicalAdmissionError = isTechnicalErrorMessage(draft.admissionError);
  const content = (
    <>
      {desktopUnsupported && (
        <span id={session.compatibilityDescription} className="sr-only">
          {t("backend.updateRequired")}
        </span>
      )}
      {!isSide && (
        <GoalCard
          project={project}
          thread={thread}
          action={action}
          onEdit={() => onPanel("edit-goal")}
        />
      )}
      <FileTrigger
        ref={draft.upload}
        multiple
        onChange={(e) => {
          const selectedFiles = Array.from(e.currentTarget.files ?? []);
          draft.addFiles(selectedFiles);
          e.currentTarget.value = "";
        }}
      />
      {session.compactionNotice && (
        <FeedbackNotice
          id={`composer-compaction:${key}:${session.compactionNotice.attempt}`}
          transient
          tone="info"
          message={session.compactionNotice.message}
          onDismiss={() => session.setCompactionNotice(null)}
        />
      )}
      {session.deliveryNotice && (
        <FeedbackNotice
          layout={session.deliveryNotice.inline ? "inline" : undefined}
          transient={!session.deliveryNotice.inline}
          tone={session.deliveryNotice.resetSelection ? "info" : "error"}
          actions={
            session.deliveryNotice.resetSelection &&
            session.cold.dirty && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  session.cold.reset();
                  session.setDeliveryNotice(null);
                }}
              >
                {t("chat.queue.resetSelection")}
              </Button>
            )
          }
          message={session.deliveryNotice.message}
          detail={session.deliveryNotice.detail}
          onDismiss={() => session.setDeliveryNotice(null)}
        />
      )}
      {unresolved && (
        <FeedbackNotice
          key={`${unresolved}:${reconcileNoticeAttempt}`}
          transient
          tone="warning"
          requestId={unresolved}
          message={t(unresolvedPending ? "recovery.sendStillPending" : "recovery.sendUnresolved")}
          onDismiss={() => {
            setUnresolved(null);
            setUnresolvedPending(false);
          }}
        />
      )}
      {session.inspection.notice}
      {!session.readOnly && session.planReady && !queueEditor.edit && (
        <section
          className="flex items-center justify-between gap-3 px-3 py-2 text-ui-sm"
          aria-label="计划确认"
        >
          <span className="text-foreground-subtle">计划已完成。批准后将以自动编辑模式执行。</span>
          <Button
            variant="default"
            size="sm"
            disabled={
              session.disabled ||
              desktopUnsupported ||
              !!draft.input.text.trim() ||
              !!draft.input.files.length ||
              !!draft.comments.length
            }
            aria-describedby={desktopUnsupported ? session.compatibilityDescription : undefined}
            title={desktopUnsupported ? t("backend.updateRequired") : undefined}
            onClick={() => void submit("按上方已确认的计划执行。", false, true)}
          >
            批准并执行
          </Button>
        </section>
      )}
      <div className="composer-input-stack">
        <div ref={setMenuAnchor} className="composer-menu-anchor" />
        {/* 待决定事项在队列与输入框之上；多请求并存时通过 ComposerRequestStack 提供 1 / N 切换。 */}
        {activePendingRequest && (
          <ComposerRequestStack
            index={session.safeRequestIndex}
            total={session.pendingRequests.length}
            onIndexChange={session.setRequestIndex}
            label={t("chat.composer.pendingRequests")}
          >
            {activePendingRequest.kind === "approval" ? (
              <ApprovalRequest
                key={activePendingRequest.item.requestId}
                item={activePendingRequest.item}
                projectId={project.id}
                action={action}
              />
            ) : (
              <AskUserQuestion
                key={activePendingRequest.item.requestId}
                item={activePendingRequest.item}
                projectId={project.id}
                action={action}
              />
            )}
          </ComposerRequestStack>
        )}
        {draft.goalError && (
          <FeedbackNotice
            tone="error"
            message={draft.goalError}
            onDismiss={() => draft.setGoalError("")}
          />
        )}
        {draft.admissionError && (
          <FeedbackNotice
            id={`composer-admission:${key}:${draft.admissionAttempt}`}
            tone="error"
            message={
              unknownAttachment
                ? `${failedAttachment.name}: ${t("chat.composer.attachmentUnknown")}`
                : technicalAdmissionError
                  ? `${failedAttachment ? `${failedAttachment.name}: ` : ""}${t("recovery.operationFailed")}`
                  : draft.admissionError
            }
            detail={technicalAdmissionError || unknownAttachment ? draft.admissionError : undefined}
            onDismiss={() => draft.setAdmissionError("")}
          />
        )}
        {draft.reviewDraft.error && (
          <FeedbackNotice tone="error" message={draft.reviewDraft.error} />
        )}
        {thread.desktop?.workflowRun && (
          <div className="flex flex-wrap items-center gap-2 px-3 py-1 text-ui-sm text-foreground-subtle">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                const storageKey = `areal-gui:workgroup:${project.id}`;
                composerDraftStorage.setItem(storageKey, thread.desktop.workflowRun.workgroupId);
                document.dispatchEvent(
                  new CustomEvent("areal:workgroup-operation", {
                    detail: storageKey,
                  }),
                );
                onPanel("workgroups");
              }}
            >
              {t("chat.composer.viewWorkflowResult")}
            </Button>
          </div>
        )}
        <ComposerQueue
          key={key}
          project={project}
          thread={thread}
          action={action}
          disabled={
            session.readOnly ||
            session.editorDisabled ||
            executionBlocked ||
            session.configuring ||
            !!session.activeDraft
          }
          retryDisabled={session.controlsDisabled || desktopUnsupported}
          outbox={session.outbox}
          editingId={queueEditor.edit?.id}
          onEdit={(item) => {
            if (!session.readOnly && !session.disabled) void queueEditor.begin(item);
          }}
        />
        {editor}
      </div>
      <div className="composer-caption sr-only">
        {session.prefs.sendShortcut === "enter" ? "Enter" : "⌘/Ctrl+Enter"} 发送 · Shift+Enter 换行
        · / 命令
      </div>
    </>
  );
  return context.persistentEditor ? content : <ComposerDock>{content}</ComposerDock>;
}
