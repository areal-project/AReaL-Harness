import { visibleDraftError } from "../draftComposerState.js";
import {
  ComposerActionButton,
  ComposerDock,
  UserMessageBubble,
} from "@areal/harness-ui/compositions";
import {
  FileTrigger,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  Button,
  Spinner,
  TitleTooltip,
} from "@areal/ui-web";
import { ControlHintTooltip } from "../ControlHintTooltip.js";
import { SendMessageIcon, StopIcon } from "../interfaceIcons.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { snapShotCommandEntries } from "../snapshots/shortcut.js";
import type { DraftComposerProps } from "../draftComposerTypes.js";
import { PendingMessageView } from "../UserMessageBody.js";
import { getPendingMessage } from "../pendingMessage.js";
import { ContextMeter } from "../ContextMeter.js";
import { ComposerModelMenu } from "../ComposerModelMenu.js";
import { ComposerPermissionMenu } from "../ComposerPermissionMenu.js";
import { type PermissionPreset } from "../permissions.js";
import { ComposerGoalMode, ComposerPlanMode } from "../ComposerPlanMode.js";
import { ChatPromptEditor } from "../prompt-editor/ChatPromptEditor.js";
import {
  usePublishPersistentEditor,
  type PersistentChatPromptEditorProps,
} from "../prompt-editor/PersistentEditorBridge.js";
import type { OutgoingDraft } from "../composer/outbox.js";
import { ComposerFileList, composerPaste } from "../ComposerAttachments.js";
import { composerFeatureEntries } from "../composerFeatures.js";
import { CircleAlert, Pencil, Trash2 } from "lucide-react";
import { FeedbackNotice } from "../FeedbackNotice.js";
import type { Data } from "../services.js";
import { isTechnicalErrorMessage } from "../recoveryPresentation.js";
import { detachReviewComments } from "../reviewComments.js";
import { ReviewCommentAttachment } from "../ReviewCommentViews.js";
import { WorktreeStatus } from "../WorktreeStatus.js";
import type { DraftEditor } from "./useDraftEditor.js";
import type { ActiveCreation } from "./useWorktreeProgress.js";

export function renderDraftComposerSurface(
  {
    project,
    readAction,
    onPanel,
    appEntries = [],
    surfaceLayout = "default",
    onAnnotate,
    restorationBanner,
    preparationStatus,
    persistentEditor,
  }: DraftComposerProps,
  editor: DraftEditor,
  {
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
    onDraftTextChange,
    submit,
    ...controls
  }: {
    key: string;
    busy: boolean;
    outbox: readonly OutgoingDraft[];
    activeCreation?: ActiveCreation;
    unknown: string | null;
    creationStatus?: Data;
    cancellingCreation: boolean;
    checkingCreation: boolean;
    creationChecked: boolean;
    checkCreation(): Promise<void>;
    cancelCreation(useSource: boolean): Promise<void>;
    stopCreation(): void;
    recallOutboxDraft(id?: string): boolean;
    deleteOutboxDraft(item: OutgoingDraft): void;
    leaveCreationForInspection(): void;
    onDraftTextChange?: (value: string) => void;
    submit(value: string): Promise<void>;
    setPlanMode(enabled: boolean): void;
    changePermission(value: PermissionPreset): void;
    changeModel(value: string): void;
    changeEffort(value: string): void;
    changeServiceTier(value: "fast" | "default"): void;
  },
) {
  const { setPlanMode } = controls;
  const {
    t,
    outgoing,
    text,
    files,
    comments,
    permission,
    plan,
    goalMode,
    api,
    workspaceReferencePending,
    setWorkspaceReferencePending,
    setDraftError,
    readOnly,
    desktopUnsupported,
    executionReady,
    editLocked,
    modelReady,
    submitDisabled,
    modelSelectionDisabled,
    annotationBlocked,
    skills,
    plugins,
    chosenProfile,
    input,
    setFiles,
    reviewDraft,
    draftError,
    setMenuAnchor,
    menuAnchor,
    workspaceFiles,
    prefs,
    referenceEntries,
    snapshotCapture,
    upload,
    setText,
    reviewKey,
    changeGoalMode,
    models,
    effectiveModel,
    effort,
    serviceTier,
    preferenceNotice,
  } = editor;
  const nextDraft = !unknown && !reviewDraft.error ? outgoing?.firstTurn : undefined;
  const content = (
    <>
      {outgoing && (
        <div className="draft-message-preview">
          <PendingMessageView message={outgoing} fileReferenceRoot={project.root} />
        </div>
      )}
      {activeCreation?.worktree && (busy || creationStatus) && (
        <div className="worktree-creation-preview min-w-0" data-testid="worktree-creation-progress">
          <div className="user-message">
            <div className="user-message-content">
              <UserMessageBubble>{activeCreation.text}</UserMessageBubble>
            </div>
          </div>
          <WorktreeStatus
            events={creationStatus?.events}
            current={{
              ...(creationStatus ?? {
                requestId: activeCreation.requestId,
                state: "creating",
              }),
              ...(cancellingCreation ? { state: "cancelling" } : {}),
            }}
            controls={
              busy ? (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={cancellingCreation}
                    onClick={() => void cancelCreation(true)}
                  >
                    {t("worktree.useOriginal")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={cancellingCreation}
                    onClick={() => void cancelCreation(false)}
                  >
                    {t("worktree.cancelCreation")}
                  </Button>
                </>
              ) : undefined
            }
          />
        </div>
      )}
      <FileTrigger
        ref={upload}
        multiple
        disabled={editLocked}
        onChange={(e) => {
          const selectedFiles = Array.from(e.currentTarget.files ?? []);
          if (!editLocked) setFiles((f) => [...f, ...selectedFiles]);
          e.currentTarget.value = "";
        }}
      />
      {unknown && (
        <FeedbackNotice
          tone="warning"
          message={t("recovery.createUnconfirmed")}
          requestId={unknown}
          detail={t("recovery.requestId", { id: unknown })}
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={checkingCreation}
                onClick={() => void checkCreation()}
              >
                {t("recovery.checkOriginal")}
              </Button>
              {creationChecked && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={checkingCreation}
                  onClick={leaveCreationForInspection}
                >
                  {t("worktree.leavePending")}
                </Button>
              )}
            </>
          }
        />
      )}

      {editor.credentialBlock && !restorationBanner && !readOnly && (
        <FeedbackNotice
          tone="warning"
          message={editor.credentialError || editor.credentialBlock}
          actions={
            <>
              {editor.openSettings && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => editor.openSettings?.("providers")}
                >
                  {t("recovery.openModelSettings")}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={editor.checkingCredentials}
                onClick={() => void editor.recheckCredentials()}
              >
                {t("settings.modelSettings.retryCredentialCheck")}
              </Button>
            </>
          }
        />
      )}
      {visibleDraftError(draftError, restorationBanner) && (
        <FeedbackNotice
          tone="error"
          message={isTechnicalErrorMessage(draftError) ? t("recovery.operationFailed") : draftError}
          detail={isTechnicalErrorMessage(draftError) ? draftError : undefined}
        />
      )}
      {reviewDraft.error && <FeedbackNotice tone="error" message={reviewDraft.error} />}
      <div className="composer-input-stack">
        <div ref={setMenuAnchor} className="composer-menu-anchor" />
        {outbox.length > 0 && (
          <section className="composer-queue" aria-label={t("chat.queue.region")}>
            <div className="composer-queue-rows">
              {outbox.map((item) => {
                const file = item.files[0];
                const label =
                  item.text ||
                  (file && ("name" in file ? file.name : file.text)) ||
                  t("chat.queue.message");
                return (
                  <div key={item.id} className="composer-queue-row" data-delivery={item.status}>
                    <span className="composer-queue-handle" aria-hidden="true">
                      {item.status === "failed" ? "!" : item.status === "unknown" ? "?" : "…"}
                    </span>
                    <TitleTooltip title={label}>
                      <span className="composer-queue-copy">{label}</span>
                    </TitleTooltip>
                    {item.status === "unknown" && (
                      <small className="composer-queue-status">{t("chat.queue.unknown")}</small>
                    )}
                    {item.status === "failed" && (
                      <TitleTooltip title={item.reason ?? t("chat.queue.failed")}>
                        <small className="composer-queue-status" aria-label={item.reason}>
                          {t("chat.queue.failed")}
                        </small>
                      </TitleTooltip>
                    )}
                    {(item.status === "waiting" || item.status === "failed") && (
                      <span className="composer-queue-actions composer-queue-tail">
                        {item.status === "waiting" && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("chat.queue.editItem", { item: label })}
                            title={t("chat.queue.edit")}
                            onClick={() => void recallOutboxDraft(item.id)}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("chat.queue.deleteItem", { item: label })}
                          title={t("chat.queue.delete")}
                          onClick={() => deleteOutboxDraft(item)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}
        {(() => {
          const canQueueFollowUp = busy && !activeCreation?.worktree && !goalMode && !unknown;
          const hasFollowUpDraft = Boolean(
            input.text.trim() || input.files.length || comments.length || skills.selected.length,
          );
          const stopLabel = cancellingCreation
            ? t("chat.turn.stopRequested")
            : t("chat.composer.stop");
          const canStopCreation = Boolean(busy && activeCreation && !unknown);
          const submitIsDisabled =
            workspaceReferencePending ||
            submitDisabled ||
            cancellingCreation ||
            annotationBlocked ||
            desktopUnsupported ||
            (readOnly && goalMode) ||
            (goalMode ? !input.text.trim() : !hasFollowUpDraft);
          const creationSubmitControl =
            canQueueFollowUp && canStopCreation ? (
              !hasFollowUpDraft ? (
                <ControlHintTooltip title={stopLabel} shortcut="Esc">
                  <ComposerActionButton
                    type="button"
                    variant="secondary"
                    size="icon"
                    mode="stop"
                    aria-label={stopLabel}
                    aria-busy={cancellingCreation || undefined}
                    disabled={cancellingCreation}
                    onClick={() => {
                      stopCreation();
                      api.current?.focus();
                    }}
                  >
                    {cancellingCreation ? (
                      <Spinner className="size-4" />
                    ) : (
                      <StopIcon className="size-4" />
                    )}
                  </ComposerActionButton>
                </ControlHintTooltip>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <ControlHintTooltip title={stopLabel} shortcut="Esc">
                    <ComposerActionButton
                      type="button"
                      variant="secondary"
                      size="icon"
                      mode="stop"
                      emphasis="secondary"
                      data-testid="chat-adjacent-stop-button"
                      aria-label={stopLabel}
                      aria-busy={cancellingCreation || undefined}
                      disabled={cancellingCreation}
                      onClick={() => {
                        stopCreation();
                        api.current?.focus();
                      }}
                    >
                      {cancellingCreation ? (
                        <Spinner className="size-4" />
                      ) : (
                        <StopIcon className="size-3.5" />
                      )}
                    </ComposerActionButton>
                  </ControlHintTooltip>
                  <ControlHintTooltip
                    title={
                      desktopUnsupported
                        ? t("backend.updateRequired")
                        : t("chat.composer.queueSend")
                    }
                    shortcut={prefs.sendShortcut === "enter" ? "Enter" : "⌘/Ctrl+Enter"}
                  >
                    <ComposerActionButton
                      type="submit"
                      size="icon"
                      mode="send"
                      data-testid="chat-send-button"
                      aria-label={t("chat.composer.queueSend")}
                      disabled={submitIsDisabled}
                    >
                      <SendMessageIcon className="size-5" />
                    </ComposerActionButton>
                  </ControlHintTooltip>
                </span>
              )
            ) : undefined;
          const editorProps: PersistentChatPromptEditorProps = {
            surfaceLayout,
            surfacePlacement: "home",
            triggerPanelContainer: menuAnchor,
            shellClassName: "@container/composer",
            workspacePath: project.root,
            enableWorkspaceFileDrop: !!project.root && !editLocked,
            enableExternalFileDrop: !editLocked,
            validateWorkspaceFile: workspaceFiles?.validate,
            resolveWorkspaceDirectory: workspaceFiles?.directory,
            onFileDrop: (dropped) => setFiles((current) => [...current, ...dropped]),
            onWorkspaceReferencePendingChange: setWorkspaceReferencePending,
            editorOwnerKey: key,
            taskId: null,
            initialValue: nextDraft
              ? (composerDraftStorage.getItem(nextDraft.nextKey) ?? "")
              : outgoing || (activeCreation?.worktree && busy)
                ? ""
                : text,
            inputApiRef: api,
            inputTestId: "chat-input",
            submitTestId: "chat-send-button",
            hasDraftContent:
              (!outgoing || canQueueFollowUp) &&
              (!!files.length || !!comments.length || !!skills.selected.length),
            placeholder:
              activeCreation?.worktree && busy
                ? t("worktree.waitSetup")
                : canQueueFollowUp
                  ? t("chat.composer.runningPlaceholder")
                  : goalMode
                    ? "描述目标，明确可衡量的结果"
                    : plan
                      ? "描述任务，生成计划…"
                      : t("chat.composer.placeholder"),
            disabled: editLocked && !nextDraft,
            guardPendingSubmit: !!unknown,
            submitDisabled: submitIsDisabled,
            blockedSubmitMessage:
              modelReady &&
              project.modelCatalogReady &&
              !project.models.length &&
              !desktopUnsupported
                ? t("chat.composer.connectBeforeSending")
                : undefined,
            submitDisabledReason:
              desktopUnsupported && !goalMode ? t("backend.updateRequired") : undefined,
            submitting: false,
            submitLabel: canQueueFollowUp
              ? t("chat.composer.queueSend")
              : goalMode
                ? "开始目标"
                : "发送",
            submitControl: creationSubmitControl,
            onCancel: canStopCreation && !cancellingCreation ? stopCreation : undefined,
            enterSubmits: prefs.sendShortcut === "enter",
            enableMentionPanel: false,
            workspaceFiles,
            pluginMentionCatalog: {
              ...plugins.catalog,
              entries: [...plugins.catalog.entries, ...referenceEntries],
              searchLabel: t("chat.composer.searchReferences"),
              label: t("chat.composer.references"),
              appGroupLabel: plugins.catalog.label,
            },
            composerCatalog: {
              ...skills.catalog,
              loading: executionReady && skills.catalog.loading,
              error: executionReady ? skills.catalog.error : undefined,
              refresh: () => {
                if (executionReady && !editLocked) skills.catalog.refresh();
              },
              entries: [
                ...snapShotCommandEntries(snapshotCapture, t, setDraftError),
                ...composerFeatureEntries(t, {
                  upload: {
                    disabled: editLocked,
                    run: () => {
                      if (!editLocked) upload.current?.click();
                    },
                  },
                  files: project.root
                    ? {
                        disabled: !executionReady,
                        run: () => {
                          if (executionReady) onPanel("files");
                        },
                      }
                    : undefined,
                  plan: {
                    active: plan,
                    disabled: editLocked || chosenProfile?.readOnly === true,
                    run: () => {
                      if (!editLocked) setPlanMode(!plan);
                    },
                  },
                  goal: !readOnly
                    ? {
                        active: goalMode,
                        disabled: editLocked,
                        run: () => {
                          if (!editLocked) changeGoalMode(!goalMode);
                        },
                      }
                    : undefined,
                }),
                ...referenceEntries,
                ...appEntries.map((entry) => ({
                  ...entry,
                  disabled: entry.disabled || !executionReady,
                })),
                ...skills.catalog.entries.map((entry) => ({
                  ...entry,
                  disabled: entry.disabled || !executionReady,
                })),
              ],
            },
            onChange: (value) => {
              const pending = getPendingMessage(key);
              if (pending?.firstTurn) {
                onDraftTextChange?.(value);
                setText(value);
                if (value !== (composerDraftStorage.getItem(pending.firstTurn.nextKey) ?? "")) {
                  composerDraftStorage.scheduleItem(pending.firstTurn.nextKey, value);
                }
                return;
              }
              if (outgoing || pending || (activeCreation?.worktree && busy)) return;
              onDraftTextChange?.(value);
              setText(value);
              if (value !== (composerDraftStorage.getItem(key) ?? "")) {
                composerDraftStorage.scheduleItem(key, value);
              }
            },
            onRecallQueued: () => recallOutboxDraft(),
            onFocus: editor.onComposerFocus,
            onSubmit: (value) => {
              void submit(value);
              return false;
            },
            onPaste: (event) => {
              if (!editLocked)
                composerPaste(event, (pasted) => setFiles((current) => [...current, ...pasted]));
            },
            topContent: (
              <div hidden={!!outgoing && !canQueueFollowUp}>
                {skills.tags}
                <div className="composer-attachment-row">
                  <ComposerFileList
                    files={files}
                    onChange={setFiles}
                    disabled={editLocked}
                    editor={api}
                    onAnnotate={
                      onAnnotate &&
                      ((file) =>
                        onAnnotate({
                          draftKey: key,
                          file,
                          returnFocus: () => api.current?.focus(),
                        }))
                    }
                  />
                  <ReviewCommentAttachment
                    comments={comments}
                    disabled={editLocked}
                    onRemove={() => detachReviewComments(reviewKey)}
                  />
                </div>
              </div>
            ),
            leadingActions: (
              <>
                {unknown && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("recovery.pendingAction")}
                          title={t("recovery.checkOriginal")}
                        >
                          <CircleAlert size={16} />
                        </Button>
                      }
                    />
                    <DropdownMenuContent>
                      <DropdownMenuItem
                        disabled={checkingCreation}
                        onClick={() => void checkCreation()}
                      >
                        {t("recovery.checkOriginal")}
                      </DropdownMenuItem>
                      {creationChecked && (
                        <DropdownMenuItem
                          disabled={checkingCreation}
                          onClick={leaveCreationForInspection}
                        >
                          {t("worktree.leavePending")}
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {!executionReady && preparationStatus}
                {!readOnly && (
                  <ComposerPermissionMenu
                    value={chosenProfile?.readOnly ? "readOnly" : permission}
                    disabled={editLocked}
                    capabilitiesPending={!executionReady || project.core?.features == null}
                    permissionsSupported={project.core?.features?.permissionPresets === true}
                    fullAccessAvailable={project.core?.features?.permissionFullAccess === true}
                    lockedReadOnly={chosenProfile?.readOnly === true}
                    onChange={controls.changePermission}
                    onClose={() => api.current?.focus()}
                  />
                )}
                {goalMode && (
                  <ComposerGoalMode disabled={editLocked} onExit={() => changeGoalMode(false)} />
                )}
                {plan && (
                  <ComposerPlanMode
                    disabled={editLocked || chosenProfile?.readOnly === true}
                    onExit={() => setPlanMode(false)}
                  />
                )}
              </>
            ),
            betweenCancelAndSubmitAction: modelReady && (
              <>
                <ComposerModelMenu
                  value={effectiveModel}
                  disabled={modelSelectionDisabled}
                  effort={effort}
                  serviceTier={serviceTier}
                  onServiceTierChange={controls.changeServiceTier}
                  onEffortChange={controls.changeEffort}
                  options={models.options}
                  onChange={controls.changeModel}
                  onClose={() => api.current?.focus()}
                />
                {!readOnly && (
                  <ContextMeter project={project} action={readAction} anchor={menuAnchor} />
                )}
              </>
            ),
          };
          usePublishPersistentEditor(persistentEditor, persistentEditor ? editorProps : null, key);
          return persistentEditor ? null : <ChatPromptEditor {...editorProps} />;
        })()}
      </div>
      {modelReady && preferenceNotice && (
        <p className="composer-preference-notice" role="status">
          {preferenceNotice}
        </p>
      )}
    </>
  );
  return persistentEditor ? content : <ComposerDock>{content}</ComposerDock>;
}
