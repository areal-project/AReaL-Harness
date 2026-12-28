import type { useComposerWorkspaceFiles } from "../lib/workspaceFileComposer.js";
import { ContextMeter } from "../ContextMeter.js";
import { ConversationComposer } from "../ConversationComposer.js";
import { composerPaste } from "../ComposerAttachments.js";
import type { ComposerContext, ComposerActions } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";
import type { ComposerRecovery } from "./useComposerRecovery.js";
import type { useComposerCatalog } from "./useComposerCatalog.js";
import { composerLeadingActions, composerSubmitControl } from "./ComposerToolbar.js";
import { ComposerDraftContent } from "./ComposerDraftContent.js";
import { composerPromptHistory } from "./promptHistory.js";
import { popLastWaitingDraft } from "./outbox.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { attachmentDrafts } from "../composerDraftAttachments.js";
import { restoreMessageContextForKey } from "../ComposerSubmission.js";
import type { Data } from "../services.js";

export function renderComposerEditor({
  context,
  session,
  commands,
  recovery,
  menuAnchor,
  catalogs,
  workspaceFiles,
}: {
  context: ComposerContext;
  session: ComposerSession;
  commands: ComposerActions;
  recovery: ComposerRecovery;
  menuAnchor: HTMLDivElement | null;
  workspaceFiles: ReturnType<typeof useComposerWorkspaceFiles>;
  catalogs: ReturnType<typeof useComposerCatalog>;
}) {
  const {
    project,
    thread,
    readAction,
    surfaceLayout = "default",
    surfacePlacement,
    inputTestId = "chat-input",
    submitTestId = "chat-send-button",
    executionBlocked,
  } = context;
  const { draft, queueEditor, config, editorDisabled, running, t, prefs, canContinue } = session;
  const { api, input, creatingGoal } = draft;
  const { submit, continueExecution, configure } = commands;
  return (
    <ConversationComposer
      persistentEditor={context.persistentEditor}
      nextPrompt={session.predictionVisible ? session.nextPrompt : undefined}
      surfaceLayout={!queueEditor.edit && session.hasRequests ? "decision" : surfaceLayout}
      surfacePlacement={surfacePlacement}
      project={project}
      contextControl={
        !session.readOnly && (
          <ContextMeter
            key="context-meter"
            project={project}
            thread={thread}
            action={readAction}
            anchor={menuAnchor}
          />
        )
      }
      deferredConfig={!!session.cold.local}
      allowImplicitReset={session.cold.implicit}
      modelConfig={config}
      modelControl={
        config ? undefined : (
          <span aria-hidden="true" data-testid="composer-placeholder" className="w-32" />
        )
      }
      modelDisabled={
        (session.readOnly && !session.cold.local) ||
        editorDisabled ||
        executionBlocked ||
        session.compacting ||
        session.selectorsLocked ||
        !config
      }
      modelPending={session.configuring}
      onConfigureModel={configure}
      triggerPanelContainer={menuAnchor}
      className={
        !queueEditor.edit && session.hasRequests ? "interaction-composer-compact" : undefined
      }
      shellClassName="@container/composer"
      workspacePath={project.root}
      referenceScope={
        queueEditor.edit ? `${queueEditor.edit.id}:${queueEditor.edit.phase}` : "draft"
      }
      enableWorkspaceFileDrop={!!project.root && !editorDisabled}
      enableExternalFileDrop={!editorDisabled}
      validateWorkspaceFile={workspaceFiles?.validate}
      resolveWorkspaceDirectory={workspaceFiles?.directory}
      onFileDrop={draft.addFiles}
      onWorkspaceReferencePendingChange={draft.setWorkspaceReferencePending}
      editorOwnerKey={session.key}
      taskId={thread.id}
      initialValue={session.outgoing && !session.outgoing.firstTurn ? "" : draft.text}
      guardPendingSubmit={!!session.unknown}
      inputApiRef={api}
      inputTestId={inputTestId}
      submitTestId={submitTestId}
      hasDraftContent={
        !session.outgoing &&
        (!!draft.files.length ||
          !!draft.comments.length ||
          !!session.skills.selected.length ||
          !!draft.references.length ||
          !!queueEditor.edit?.attachments.length)
      }
      placeholder={
        session.archived
          ? t("chat.composer.archivedPlaceholder")
          : creatingGoal
            ? t("chat.composer.goalPlaceholder")
            : session.planActive
              ? t("chat.composer.planPlaceholder")
              : session.hasRequests
                ? t(
                    running && prefs.followUp === "steer"
                      ? "chat.composer.runningSteerPlaceholder"
                      : "chat.composer.approvalPlaceholder",
                  )
                : running
                  ? t(
                      prefs.followUp === "steer"
                        ? "chat.composer.runningSteerPlaceholder"
                        : "chat.composer.runningPlaceholder",
                    )
                  : t("chat.composer.placeholder")
      }
      disabled={session.draftDisabled}
      submitPending={session.configuring && (canContinue || !!queueEditor.edit || creatingGoal)}
      blockedSubmitMessage={
        session.stopping
          ? t(session.ordinary ? "chat.turn.pauseRequested" : "chat.turn.stopRequested")
          : undefined
      }
      submitDisabled={
        draft.workspaceReferencePending ||
        session.controlsDisabled ||
        session.sendingMessage ||
        (session.desktopUnsupported && !queueEditor.edit && !creatingGoal) ||
        (session.readOnly && creatingGoal) ||
        (session.taskManagement && !!running) ||
        draft.annotationEditing ||
        draft.invalidAnnotation ||
        (queueEditor.edit
          ? queueEditor.saveDisabled ||
            (!input.text.trim() && !input.files.length && !queueEditor.edit.attachments.length)
          : creatingGoal
            ? !input.text.trim() || !!running
            : !canContinue && session.emptyDraft)
      }
      // 压缩上下文状态已由对话时间线与 TurnActivity 表达，不在 composer 上方重复弹出阻断提示。
      submitDisabledReason={
        session.desktopUnsupported && !queueEditor.edit && !creatingGoal
          ? t("backend.updateRequired")
          : draft.invalidAnnotation
            ? t("chat.composer.annotationEmptyBlocksSend")
            : draft.annotationEditing
              ? t("chat.composer.annotationEditingBlocksSend")
              : undefined
      }
      submitting={false}
      submitLabel={session.inspection.submitLabel(!!queueEditor.edit, creatingGoal, canContinue)}
      enterSubmits={prefs.sendShortcut === "enter"}
      enableMentionPanel={false}
      workspaceFiles={workspaceFiles}
      {...catalogs}
      onChange={(value) => {
        draft.onTextChange(value);
      }}
      onFocus={session.onComposerFocus}
      allowSubmitWhenEmpty={canContinue || !!draft.references.length}
      onSubmit={(value) => {
        if (canContinue) void continueExecution();
        else void submit(value);
        return false;
      }}
      onModifiedSubmit={
        prefs.sendShortcut === "enter"
          ? (value) => {
              if (canContinue) void continueExecution();
              else void submit(value, true);
              return false;
            }
          : undefined
      }
      onPaste={(event) => !editorDisabled && composerPaste(event, draft.addFiles)}
      topContent={<ComposerDraftContent context={context} session={session} />}
      promptHistory={composerPromptHistory(thread.turns ?? [])}
      onRecallQueued={() => {
        if (session.readOnly || session.disabled || queueEditor.edit) return false;
        // 优先召回最新的本地待发送行，并完整恢复文本、附件、Skill、插件、评审评论与引用快照；
        // 仅当本地无 waiting 行时才回退到更早的服务端排队消息。
        const localWaiting = popLastWaitingDraft(session.key);
        if (localWaiting) {
          composerDraftStorage.setItem(session.key, localWaiting.text);
          if (localWaiting.files.length) {
            attachmentDrafts.set(session.key, localWaiting.files);
            draft.setFiles(localWaiting.files);
          }
          restoreMessageContextForKey(session.key, project.id, thread.id, localWaiting.context, {
            merge: true,
          });
          draft.api.current?.setText(localWaiting.text);
          draft.onTextChange(localWaiting.text);
          window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: session.key }));
          return true;
        }
        const pendingItems: Data[] = (project.state?.queues?.[thread.id]?.items ?? []).filter(
          (item: Data) => item.status === "pending",
        );
        const lastServer = pendingItems.at(-1);
        if (lastServer) {
          void queueEditor.begin(lastServer);
          return true;
        }
        return false;
      }}
      leadingActions={composerLeadingActions({ project, session, recovery, configure })}
      onCancel={
        queueEditor.edit
          ? () => {
              if (!executionBlocked) void queueEditor.cancel();
            }
          : running || session.startingTurn
            ? session.stop
            : undefined
      }
      submitControl={composerSubmitControl(context, session, submit, continueExecution)}
    />
  );
}
