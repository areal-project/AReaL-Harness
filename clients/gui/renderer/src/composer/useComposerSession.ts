import { composerControls } from "@areal/client-ts/composer-session";
import { nextUnknownDraftRequestId, updateDraft, useOutbox } from "./outbox.js";
import { useReadOnly, useConversationSubmitReadOnly } from "../PlatformReadContext.js";
import { uploadComposerFiles } from "../ComposerUploads.js";
import { pendingMessageProjected, usePendingMessage } from "../pendingMessage.js";
import { parseMentionMarkdown } from "../mentions/mentionMarkdown.js";
import { runningCompaction } from "../conversationEvents.js";
import {
  effectiveRunningTurn,
  stopConversationTurn,
  releaseSettledStops,
  useTurnStopping,
} from "../conversationStop.js";
import { safeReadString } from "../resilience/safeStorage.js";
import { dataItems } from "../data-shapes.js";
import { composerPending } from "../composerPending.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { presentError, type PresentedError } from "../errors/errorCopy.js";
import { wasReported } from "../errors/reported.js";
import { useToolInspection } from "../UnknownToolInspection.js";
import { useComposerPrediction } from "../useComposerPrediction.js";
import { isOrdinaryConversation, interruptedConversationTurn } from "../ordinaryConversation.js";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
import {
  canExecutePlan,
  permissionChoices,
  permissionMode,
  planModeOptions,
} from "../permissions.js";
import { useComposerQueueEdit } from "../useComposerQueueEdit.js";
import { useComposerConfiguration } from "../useComposerConfiguration.js";
import { useComposerPlugins } from "../ComposerPlugins.js";
import { useComposerSkills } from "../ComposerSkills.js";
import type { Data } from "../services.js";
import { canWakeForChat, isProjectHibernated } from "../state/userStates.js";
import { useSilentHibernatePrewarm } from "../state/useSilentHibernatePrewarm.js";
import { recoveryMessage, type RecoveryFailure } from "../recoveryPresentation.js";
import { attachmentDrafts, sending } from "../composerDraftAttachments.js";
import type { ComposerContext } from "./types.js";
import { useComposerDraft, useComposerDraftRestoration } from "./useComposerDraft.js";
import { isLocalSend, markSending, subscribeSending, unknownSendId } from "./sending.js";
import { useColdConfiguration } from "./coldConfiguration.js";
import { resolveComposerConfig } from "./handoffConfig.js";

export function useComposerSession({
  project,
  thread,
  action,
  readAction,
  executionBlocked,
  persistentEditor,
  deferred,
}: ComposerContext) {
  const readOnly = useReadOnly();
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const { t } = useI18n();
  const prefs = useApplicationPreferences();
  const key = `areal-gui:draft:${project.id}:${thread.id}`;
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;
  const threadRef = useRef(thread);
  threadRef.current = thread;
  const busy = useSyncExternalStore(subscribeSending, () => sending.has(key));
  const outbox = useOutbox(key);
  const activeDraft = outbox.find((row) => row.status === "active");
  const configuration = useComposerConfiguration(project, thread.id, busy);
  const { configuring, pending } = composerPending(
    project.pending.filter((entry: Data) => !isLocalSend(key, entry.params?.requestId ?? null)),
    thread.id,
    configuration.requestId ?? null,
  );
  const pendingMessage = usePendingMessage(key);
  // 仅用于锁定模型/权限选择器避免回合中途抖动；绝不阻塞后续消息提交或队列出队。
  const projectionPending =
    pendingMessage?.accepted === true && !pendingMessageProjected(thread.turns, pendingMessage);
  const outgoing = busy && !activeDraft ? pendingMessage : undefined;
  // 配置请求也占用提交锁，但不应刷新消息草稿。
  const sendingMessage = busy && !configuring && !activeDraft;
  const draft = useComposerDraft(
    key,
    project,
    thread,
    sendingMessage,
    outgoing,
    t,
    persistentEditor,
  );
  const { api, input } = draft;
  const readUnknown = () =>
    unknownSendId(key, safeReadString(`${key}:pending`) || nextUnknownDraftRequestId(key));
  const [storedUnknown, setUnknown] = useState(readUnknown);
  const unknown = storedUnknown ?? configuration.unknownId ?? null;
  const [compactingLocally, setCompactingLocally] = useState(false);
  const compactingRef = useRef(false);
  const compactionAttemptRef = useRef(0);
  const [compactionNotice, setCompactionNotice] = useState<{
    message: string;
    attempt: number;
  } | null>(null);
  const [deliveryNotice, setDeliveryNotice] = useState<
    | (Pick<PresentedError, "message" | "detail"> & { inline?: boolean; resetSelection?: boolean })
    | null
  >(null);
  // 已有专门说明的失败（待确认、需要设置等）用 recoveryMessage，原始文字只进详情。
  const showDeliveryNotice = (cause: unknown) => {
    if (wasReported(cause)) return;
    setDeliveryNotice({
      message: recoveryMessage(cause as RecoveryFailure, "operation", t),
      detail: presentError(t, cause).detail,
    });
  };
  const inspection = useToolInspection(project, thread, action, () => api.current?.focus());
  // Host 投影会在换代或缓存预览时撤下交互。同代重连保留卡片和草稿，但不能把旧轮次用于发送或停止。
  const turns = thread.persistedHistory ? [] : dataItems(thread.turns);
  const interactionTurn = turns.find((t) => t.status === "inProgress");
  const running = thread.staleHistory ? undefined : interactionTurn;
  const stopTargetTurn = running ?? effectiveRunningTurn(project.id, thread);
  const stopping = useTurnStopping(project, thread.id, stopTargetTurn);
  const compacting = compactingLocally || (!thread.staleHistory && turns.some(runningCompaction));
  useEffect(() => {
    releaseSettledStops(project.id, thread, project.outcomes);
  }, [project.id, project.outcomes, thread]);
  const archived = thread.desktop?.archived;
  const requests =
    interactionTurn?.id && !archived
      ? dataItems(project.state?.interactions?.[thread.id]?.data).filter(
          (item: Data) =>
            item.status === "pending" &&
            item.turnId === interactionTurn.id &&
            item.threadId === thread.id,
        )
      : [];
  const questions = requests.filter((item: Data) => item.kind !== "approval");
  const approvals = requests.filter((item: Data) => item.kind === "approval");
  const [requestIndex, setRequestIndex] = useState(0);
  const pendingRequests = [
    ...approvals.map((item: Data) => ({ kind: "approval" as const, item })),
    ...questions.map((item: Data) => ({ kind: "question" as const, item })),
  ];
  const safeRequestIndex =
    pendingRequests.length > 0 ? Math.min(requestIndex, pendingRequests.length - 1) : 0;
  const activePendingRequest = pendingRequests[safeRequestIndex];
  const hadQuestion = useRef(false);
  useEffect(() => {
    if (hadQuestion.current && !questions.length) api.current?.focus();
    hadQuestion.current = questions.length > 0;
  }, [questions.length]);
  const wakeable = canWakeForChat(project);
  const hibernatedRef = useRef(false);
  hibernatedRef.current = isProjectHibernated(project);
  const [focusSignal, setFocusSignal] = useState(0);
  const onComposerFocus = useCallback(() => {
    if (hibernatedRef.current) setFocusSignal((value) => value + 1);
  }, []);
  const authoritativeConfig = project.configurations?.[thread.id];
  const live = resolveComposerConfig(project.id, thread.id, authoritativeConfig);
  const summary =
    deferred && !authoritativeConfig
      ? dataItems(project.summaries).find((item: Data) => item.id === thread.id)
      : undefined;
  const base =
    deferred && !authoritativeConfig
      ? (thread.desktop?.configuration ?? summary?.desktop?.configuration ?? live)
      : live;
  const cached = thread.persistedHistory === true || thread.staleHistory === true;
  const canDefer =
    !conversationSubmitReadOnly &&
    !thread.cloud &&
    !draft.creatingGoal &&
    isOrdinaryConversation(thread, base) &&
    !compacting;
  const silentWarming = useSilentHibernatePrewarm({
    project,
    threadId: thread.id,
    text: draft.text,
    action: readAction,
    focusSignal,
    // 预热和待发送共享串行写队列。已有配置版本时由 Host 在落盘后唤醒，避免先等 Core 启动。
    enabled:
      !(deferred && canDefer && !running && Number.isSafeInteger(base?.revision)) &&
      !readOnly &&
      !conversationSubmitReadOnly &&
      !archived &&
      !thread.cloud &&
      !deliveryNotice,
  });
  const cold = useColdConfiguration(
    canDefer ? deferred : undefined,
    thread.id,
    project,
    base,
    !running &&
      (cached ||
        wakeable ||
        silentWarming ||
        !project.state?.connected ||
        (thread.executionLocalReady ?? project.localExecutionReady) === false ||
        !base),
  );
  const config = cold.local ? cold.config : live;
  const connectionUnavailable =
    !cold.local &&
    ((!project.state?.connected &&
      !wakeable &&
      !silentWarming &&
      !("persistedHistory" in thread && thread.persistedHistory === true)) ||
      !!project.observationErrors?.[thread.id]);
  const baseDisabled = archived || !!draft.reviewDraft.error;
  const queueEditor = useComposerQueueEdit({
    project,
    threadId: thread.id,
    draftKey: key,
    action,
    readAction,
    api,
    draftFiles: attachmentDrafts,
    setText: draft.setText,
    setFiles: draft.setFiles,
    setGoalMode: draft.setGoalMode,
    annotationBlocked: draft.annotationEditing || draft.invalidAnnotation,
    inFlight: busy && !activeDraft,
    configuring,
    setInFlight: (active) => markSending(key, active),
    uploadFiles: (selected) =>
      uploadComposerFiles(action, project.id, thread.id, selected, undefined, draft.uploadOwner),
  });
  // 配置写入仍占用提交锁，但不把草稿编辑和模型浮层切成消息发送态。
  const draftDisabled = baseDisabled || (queueEditor.busy && !configuring) || queueEditor.locked;
  const editorDisabled = draftDisabled || connectionUnavailable || pending || !!unknown;
  const localExecutionBlocked =
    !cold.local &&
    (thread.executionLocalReady ?? project.localExecutionReady) === false &&
    !wakeable &&
    !silentWarming;
  // 配置写入只阻断提交与重复配置，不把权限/发送/继续按钮整排置灰闪烁。
  // 上下文压缩期间保持输入可提交并平滑降级为 Queue，不再禁用发送。
  const controlsDisabled =
    !!activeDraft?.deferred ||
    editorDisabled ||
    executionBlocked ||
    localExecutionBlocked ||
    stopping;
  const disabled = controlsDisabled || configuring;
  const compatibilityDescription = useId();
  const desktopUnsupported =
    conversationSubmitReadOnly ||
    (!cold.local && !readOnly && project.desktopCapabilities?.currentCommands === false);
  const { startingTurn: pendingTurn, selectorsLocked } = composerControls({
    activeDraft,
    projectionPending,
    compacting,
    running,
    editing: !!queueEditor.edit,
    cached: cached && !cold.local,
  });
  const startingTurn = pendingTurn && !activeDraft?.deferred;
  const stop = () => {
    if (executionBlocked) return;
    if (running || startingTurn) {
      void stopConversationTurn(action, project, thread).catch((cause: unknown) => {
        if (!wasReported(cause)) setDeliveryNotice(presentError(t, cause));
      });
    }
  };
  const saveQueueEdit = async () => {
    if (disabled || draft.workspaceReferencePending || sending.has(key)) return;
    await queueEditor.save();
  };

  const skills = useComposerSkills({
    project,
    threadId: thread.id,
    draftKey: key,
    action: readAction,
    disabled: editorDisabled,
  });
  const pluginContext = {
    kind: "mainThread" as const,
    projectId: project.id,
    threadId: thread.id,
    coreInstanceId: project.core?.instanceId,
    connectionGeneration: project.core?.connectionGeneration,
    configurationRevision: config?.revision,
  };
  const plugins = useComposerPlugins({
    project,
    context: pluginContext,
    draftKey: key,
    text: input.text,
    action: readAction,
  });
  const taskManagement =
    config?.options?.appendInstructions?.startsWith("AREAL_TASK_DRAFT_V1\n") === true;
  const ordinary = isOrdinaryConversation(thread, config);
  const sideContextCount =
    draft.comments.length +
    skills.selected.length +
    draft.references.length +
    parseMentionMarkdown(input.text).filter(
      (part) => part.type !== "text" && part.type !== "command",
    ).length;
  const interrupted =
    ordinary && project.core?.features?.ordinaryTurnSubmit === true
      ? interruptedConversationTurn(thread)
      : undefined;
  const emptyDraft =
    !input.text.trim() &&
    !input.files.length &&
    !draft.comments.length &&
    !skills.selected.length &&
    !draft.references.length;
  const nextPrompt = useComposerPrediction({
    project,
    thread,
    action,
    enabled: prefs.nextPromptSuggestions,
    eligible:
      (ordinary || thread.conversation?.policy?.kind === "sideExecutableV2") &&
      !controlsDisabled &&
      !compacting &&
      !running &&
      !questions.length &&
      !approvals.length &&
      !draft.creatingGoal &&
      !queueEditor.edit,
  });
  const predictionVisible =
    !input.files.length &&
    !draft.comments.length &&
    !skills.selected.length &&
    !draft.references.length &&
    !draft.annotationEditing;
  const canContinue =
    !readOnly &&
    !compacting &&
    !!interrupted &&
    emptyDraft &&
    !draft.creatingGoal &&
    !queueEditor.edit;
  const permission =
    cold.local && !base && !cold.preset ? "custom" : config ? permissionMode(config) : undefined;
  const planActive = permission === "plan";
  const executionPermission = planActive
    ? permissionMode({
        ...config,
        readOnly: false,
        options: planModeOptions(false, config?.options),
      })
    : permission;
  // 持久快照或冷启切在线尚未回填 permissions 时保留已知预设展示，不误闪“不支持”。
  const cachedPermission =
    cold.preset ??
    (executionPermission === "unsupported" &&
    (thread.persistedHistory ||
      thread.staleHistory ||
      (!config?.permissions && project.core?.features?.permissionPresets === true))
      ? permissionChoices.find((choice) => choice.id === config?.options?.permissionPreset)?.id
      : undefined);
  const planReady = canExecutePlan(config ?? {}, thread, project.state?.queues?.[thread.id]);
  const clear = () =>
    draft.clear(() => {
      skills.clear();
      plugins.clear();
    });
  useEffect(() => {
    draft.setGoalError("");
    setCompactingLocally(false);
    compactingRef.current = false;
    setCompactionNotice(null);
  }, [key]);
  useEffect(() => {
    // 提交身份统一走持久存储 safeStorage，不受侧聊临时草稿内存存储影响。
    setUnknown(readUnknown());
  }, [key, busy, sendingMessage, outbox]);
  const serverQueueItems = dataItems(project.state?.queues?.[thread.id]?.items);
  useEffect(() => {
    for (const row of outbox) {
      if (row.status !== "queued" || !row.queueItemId) continue;
      const inQueue = serverQueueItems.some((item: Data) => item.id === row.queueItemId);
      const inHistory = dataItems(thread.turns).some(
        (turn: Data) =>
          turn.queueItemId === row.queueItemId ||
          (row.requestId &&
            (turn.commandId === row.requestId || turn.requestId === row.requestId)) ||
          dataItems(turn.items).some(
            (item: Data) =>
              item.id === row.queueItemId ||
              item.queueItemId === row.queueItemId ||
              (row.requestId &&
                (item.commandId === row.requestId || item.requestId === row.requestId)),
          ),
      );
      if (inQueue || inHistory) updateDraft(key, row.id);
    }
  }, [key, outbox, serverQueueItems, thread.turns]);
  useComposerDraftRestoration(key, sendingMessage, draft);
  return {
    draft,
    key,
    t,
    readOnly,
    prefs,
    activeKeyRef,
    threadRef,
    busy,
    outbox,
    activeDraft,
    configuration,
    configuring,
    pending,
    // 严格按 commandId/operationId/turnId 对账后不再用 awaitingProjection 二次锁死提交与出队。
    awaitingProjection: false,
    outgoing,
    sendingMessage,
    unknown,
    setUnknown,
    setCompactingLocally,
    compactingRef,
    compactionAttemptRef,
    compactionNotice,
    setCompactionNotice,
    deliveryNotice,
    setDeliveryNotice,
    showDeliveryNotice,
    inspection,
    running,
    startingTurn,
    stopping,
    compacting,
    archived,
    hasRequests: Boolean(questions.length || approvals.length),
    pendingRequests,
    safeRequestIndex,
    setRequestIndex,
    activePendingRequest,
    queueEditor,
    draftDisabled:
      outgoing?.firstTurn && !unknown ? baseDisabled || queueEditor.locked : draftDisabled,
    editorDisabled,
    controlsDisabled,
    selectorsLocked,
    disabled,
    compatibilityDescription,
    desktopUnsupported,
    stop,
    saveQueueEdit,
    authoritativeConfig,
    cold,
    config,
    skills,
    plugins,
    pluginContext,
    taskManagement,
    ordinary,
    sideContextCount,
    interrupted,
    emptyDraft,
    nextPrompt,
    predictionVisible,
    canContinue,
    planActive,
    executionPermission,
    cachedPermission,
    planReady,
    clear,
    onComposerFocus,
  };
}
export type ComposerSession = ReturnType<typeof useComposerSession>;
