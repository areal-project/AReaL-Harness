import { ComposerActionButton } from "@areal/harness-ui/compositions";
import { Spinner, Button } from "@areal/ui-web";
import { setApplicationPreferences } from "../settings/applicationPreferences.js";
import { ComposerPermissionMenu } from "../ComposerPermissionMenu.js";
import { permissionOptions, planModeOptions } from "../permissions.js";
import { ComposerGoalMode, ComposerPlanMode } from "../ComposerPlanMode.js";
import { ControlHintTooltip } from "../ControlHintTooltip.js";
import { SendMessageIcon, StopIcon, ContinueExecutionIcon } from "../interfaceIcons.js";
import type { Data } from "../services.js";
import { sending } from "../composerDraftAttachments.js";
import type { ComposerContext, ComposerActions } from "./types.js";
import type { ComposerSession } from "./useComposerSession.js";
import type { ComposerRecovery } from "./useComposerRecovery.js";

export function composerLeadingActions({
  session,
  recovery,
  configure,
  project,
}: {
  session: ComposerSession;
  recovery: ComposerRecovery;
  configure: (values: Data) => Promise<void>;
  project: Data;
}) {
  const { key, config, queueEditor, t, draft } = session;
  const { reconciling, reconcileUnknown } = recovery;
  const { cachedPermission } = session;
  return (
    <>
      {session.unknown && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!project.state?.connected || reconciling}
          onClick={() => void reconcileUnknown(true)}
        >
          {t(reconciling ? "recovery.checkingOriginal" : "recovery.checkOriginal")}
        </Button>
      )}
      {!session.readOnly && !session.executionPermission && (
        <span aria-hidden="true" className="w-20" />
      )}
      {!session.readOnly && session.executionPermission && (
        <ComposerPermissionMenu
          value={cachedPermission ?? session.executionPermission}
          configuration={config}
          capabilitiesPending={
            !!cachedPermission || (!project.core?.features && !config?.permissions)
          }
          permissionsSupported={project.core?.features?.permissionPresets === true}
          fullAccessAvailable={project.core?.features?.permissionFullAccess === true}
          disabled={session.controlsDisabled || session.selectorsLocked}
          pending={session.configuring}
          lockedReadOnly={session.taskManagement || session.executionPermission === "readOnly"}
          onClose={() => draft.api.current?.focus()}
          onChange={(mode) => {
            if (
              session.readOnly ||
              session.selectorsLocked ||
              session.disabled ||
              sending.has(key) ||
              !config
            )
              return;
            setApplicationPreferences({ defaultPermissionPreset: mode });
            void configure({
              options: planModeOptions(
                session.planActive,
                permissionOptions(mode, config?.options),
              ),
            });
          }}
        />
      )}
      {session.planActive && (
        <ComposerPlanMode
          disabled={
            session.readOnly ||
            session.controlsDisabled ||
            session.selectorsLocked ||
            config?.profile?.readOnly === true
          }
          pending={session.configuring}
          onExit={() => {
            void configure({
              options: planModeOptions(false, config?.options),
            });
          }}
        />
      )}
      {draft.creatingGoal && (
        <ComposerGoalMode
          disabled={session.controlsDisabled || !!queueEditor.edit}
          onExit={() => draft.changeGoalMode(false)}
        />
      )}
    </>
  );
}
export function composerSubmitControl(
  context: ComposerContext,
  session: ComposerSession,
  submit: ComposerActions["submit"],
  continueExecution: ComposerActions["continueExecution"],
) {
  const { executionBlocked, submitTestId = "chat-send-button" } = context;
  const { queueEditor, ordinary, running, desktopUnsupported, t, draft } = session;
  // 已送出的正文仍在草稿中等待回执，不代表用户又输入了排队内容。
  const hasFollowUp = !session.outgoing && !session.emptyDraft;
  const stopLabel = session.stopping
    ? t(ordinary ? "chat.turn.pauseRequested" : "chat.turn.stopRequested")
    : ordinary
      ? "暂停执行"
      : "停止";
  const stopControl = running && (
    <ControlHintTooltip title={stopLabel} shortcut="Esc">
      <ComposerActionButton
        type="button"
        variant="secondary"
        size="icon"
        mode="stop"
        emphasis={session.activePendingRequest ? "secondary" : "primary"}
        aria-label={stopLabel}
        aria-busy={session.stopping || undefined}
        disabled={executionBlocked || session.stopping}
        onClick={() => {
          session.stop();
          draft.api.current?.focus();
        }}
      >
        {session.stopping ? <Spinner className="size-4" /> : <StopIcon className="size-4" />}
      </ComposerActionButton>
    </ControlHintTooltip>
  );
  const adjacentStopControl = running && (
    <ControlHintTooltip title={stopLabel} shortcut="Esc">
      <ComposerActionButton
        type="button"
        variant="secondary"
        size="icon"
        mode="stop"
        emphasis="secondary"
        data-testid="chat-adjacent-stop-button"
        aria-label={stopLabel}
        aria-busy={session.stopping || undefined}
        disabled={executionBlocked || session.stopping}
        onClick={() => {
          session.stop();
          draft.api.current?.focus();
        }}
      >
        {session.stopping ? <Spinner className="size-4" /> : <StopIcon className="size-3.5" />}
      </ComposerActionButton>
    </ControlHintTooltip>
  );
  const followUpIsSteer = !session.compacting && session.prefs?.followUp === "steer";
  const runningSubmitTitle = desktopUnsupported
    ? t("backend.updateRequired")
    : followUpIsSteer
      ? t("chat.composer.steerNow")
      : t("chat.composer.queueSend");
  const runningSubmitShortcut =
    (session.prefs?.sendShortcut ?? "enter") === "enter"
      ? session.compacting
        ? "Enter"
        : followUpIsSteer
          ? t("chat.composer.enterSteerShortcut")
          : t("chat.composer.enterQueueShortcut")
      : "⌘/Ctrl+Enter";
  return queueEditor.edit ? (
    <ComposerActionButton
      type="button"
      size="icon"
      aria-label="保存排队消息"
      data-testid={submitTestId}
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
      <SendMessageIcon className="size-5" />
    </ComposerActionButton>
  ) : running && !hasFollowUp ? (
    stopControl
  ) : running ? (
    <span className="inline-flex items-center gap-1.5">
      {adjacentStopControl}
      <ControlHintTooltip title={runningSubmitTitle} shortcut={runningSubmitShortcut}>
        <ComposerActionButton
          type="button"
          size="icon"
          aria-label="发送"
          mode="send"
          data-testid={submitTestId}
          aria-describedby={desktopUnsupported ? session.compatibilityDescription : undefined}
          disabled={
            session.controlsDisabled ||
            session.sendingMessage ||
            desktopUnsupported ||
            session.taskManagement ||
            (session.readOnly && draft.creatingGoal) ||
            session.emptyDraft
          }
          onClick={(event) =>
            void submit(
              draft.api.current?.getMarkdown() ?? draft.text,
              event.metaKey || event.ctrlKey,
            )
          }
        >
          <SendMessageIcon className="size-5" />
        </ComposerActionButton>
      </ControlHintTooltip>
    </span>
  ) : session.canContinue ? (
    <ControlHintTooltip title={desktopUnsupported ? t("backend.updateRequired") : "继续执行"}>
      <ComposerActionButton
        type="button"
        size="icon"
        aria-label="继续执行"
        mode="continue"
        data-testid="chat-continue-button"
        aria-describedby={desktopUnsupported ? session.compatibilityDescription : undefined}
        disabled={session.controlsDisabled || desktopUnsupported}
        aria-disabled={session.configuring || undefined}
        onClick={() => void continueExecution()}
      >
        <ContinueExecutionIcon className="size-5" />
      </ComposerActionButton>
    </ControlHintTooltip>
  ) : undefined;
}
