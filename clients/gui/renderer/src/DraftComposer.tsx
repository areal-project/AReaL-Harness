import { composerDraftStorage } from "./composerDraftStorage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useDraftComposerState } from "./draftComposerState.js";
import {
  readSubmissionIdentityJson,
  safeReadString,
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "./resilience/safeStorage.js";
import {
  useReadOnly,
  useConversationSubmitReadOnly,
  useConversationCreateReadOnly,
} from "./PlatformReadContext.js";
import { useSilentHibernatePrewarm } from "./state/useSilentHibernatePrewarm.js";
import { snapShotCommandEntries } from "./snapshots/shortcut.js";
import { useSnapShotCapture } from "./snapshots/captureContext.js";
import { useSnapShotDraft } from "./snapshots/activeDraft.js";
import { moveSnapShotDraft } from "./snapshots/drafts.js";
import { requestTurnStart, cancelTurnStart, type TurnStartRequest } from "./readingViews.js";
import { composerUploadOwner } from "./ComposerUploadState.js";
import { persistComposerSend } from "./ComposerSubmission.js";
import type { DraftComposerProps } from "./draftComposerTypes.js";
import { PendingMessageView } from "./UserMessageBody.js";
import {
  acceptPendingMessage,
  getPendingMessage,
  setPendingMessage,
  usePendingMessage,
} from "./pendingMessage.js";
import { Input } from "@areal/ui";
import { useComposerWorkspaceFiles } from "./lib/workspaceFileComposer.js";
import { imageAnnotationBlocked, useImageAnnotationRevision } from "./imageAnnotations.js";
import { resolveDraftProfile } from "./ProfileDetails.js";
import { draftModelSelection, draftModelChoices, modelValue } from "./lib/draftModelSelection.js";
import {
  setApplicationPreferences,
  useApplicationPreferences,
} from "./settings/applicationPreferences.js";
import { ComposerModelMenu } from "./ComposerModelMenu.js";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu.js";
import { permissionOptions, planModeOptions, type PermissionPreset } from "./permissions.js";
import { ComposerGoalMode, ComposerPlanMode } from "./ComposerPlanMode.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChatPromptEditor } from "./prompt-editor/ChatPromptEditor.js";

import {
  ComposerFileList,
  composerInput,
  composerPaste,
  hasMissingComposerFiles,
} from "./ComposerAttachments.js";
import {
  useComposerPlugins,
  revalidateComposerPlugins,
  clearComposerPlugins,
  transferComposerPlugins,
} from "./ComposerPlugins.js";
import {
  useComposerSkills,
  draftSkillsAvailable,
  transferComposerSkills,
  clearComposerSkills,
  readComposerSkills,
} from "./ComposerSkills.js";
import { composerFeatureEntries } from "./composerFeatures.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { CircleAlert } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "./components/ui/dropdown-menu.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { Button } from "./components/ui/button.js";
import type { LexicalChatInputHandle } from "./LexicalChatInput.js";
import type { Data } from "./services.js";
import { conversationReferenceEntries } from "./ConversationReferences.js";
import {
  isTechnicalErrorMessage,
  recoveredOutcome,
  recoveryMessage,
  type RecoveryFailure,
} from "./recoveryPresentation.js";
import {
  attachedReviewComments,
  detachReviewComments,
  reviewCommentKey,
  transferNewReviewComments,
  useReviewComments,
} from "./reviewComments.js";
import { ReviewCommentAttachment } from "./ReviewCommentViews.js";
import { WorktreeStatus } from "./WorktreeStatus.js";
import {
  attachmentDrafts,
  attachmentErrors,
  sending,
  subscribeSending,
  markSending,
  stageThreadDraft,
  submitMessage,
} from "./Composer.js";

/** 发送或准备浏览器草稿前，按当前服务代际核对权限能力与显式 Profile，避免丢失配置或误发越权预设。 */
export function validateDraftCreation(
  owner: Data,
  profileSelection: string,
  permission: PermissionPreset,
): void {
  const features = owner.core?.features;
  if (!features) {
    throw new Error("项目能力信息尚未同步完成，草稿已保留，请稍后重试。");
  }
  const profile = resolveDraftProfile(owner, profileSelection);
  if (profileSelection && !profile) {
    throw new Error("所选任务配置尚未加载或已失效，草稿已保留，请重新确认后再发送。");
  }
  if (profile?.readOnly === true) return;
  if (features.permissionPresets !== true) {
    throw new Error("当前项目后台不支持权限模式，草稿已保留，请更新后再试。");
  }
  if (permission === "fullAccess" && features.permissionFullAccess !== true) {
    throw new Error("当前项目未启用完全访问权限，草稿已保留，请切换权限后再发送。");
  }
}

export function DraftComposer({
  project,
  backendReady = false,
  action,
  readAction,
  onOpen,
  onPanel,
  appEntries = [],
  conversationReferences = [],
  draftKey,
  prepareProject,
  preparationStatus,
  modelCatalogReady = false,
  onAnnotate,
  surfaceLayout = "default",
  worktree,
  onWorktreeCreated,
  prepareBrowserDraft,
}: DraftComposerProps) {
  const readOnly = useReadOnly();
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const workspaceFiles = useComposerWorkspaceFiles(readAction, project, draftKey ?? "new");
  const { t } = useI18n();
  const referenceEntries = conversationReferenceEntries(
    conversationReferences,
    t("chat.composer.conversationReference"),
  );
  const prefs = useApplicationPreferences();
  const defaultPermissionPreset = useRef(prefs.defaultPermissionPreset);
  defaultPermissionPreset.current = prefs.defaultPermissionPreset;
  const key = draftKey ?? `areal-gui:draft:${project.id}:new`;
  useSnapShotDraft(key);
  const snapshotCapture = useSnapShotCapture();
  const reviewKey = reviewCommentKey(project.id, "new");
  const reviewDraft = useReviewComments(reviewKey);
  const comments = attachedReviewComments(reviewDraft.draft);
  const api = useRef<LexicalChatInputHandle | null>(null);
  const [workspaceReferencePending, setWorkspaceReferencePending] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const {
    text,
    setText,
    draftError,
    setDraftError,
    files,
    setFiles,
    profileSelection,
    setProfileSelection,
    efforts,
    setEfforts,
    savedModelEfforts,
    rememberModelEffort,
    requestedServiceTier,
    setRequestedServiceTier,
    mounted,
    permission,
    setPermission,
    plan,
    setPlan,
    goalMode,
    changeGoalMode,
  } = useDraftComposerState(key, api, prefs.defaultPermissionPreset);
  const input = composerInput(text, files);
  useImageAnnotationRevision();
  const annotationBlocked = imageAnnotationBlocked(key, input.files);
  const chosenProfile = resolveDraftProfile(project, profileSelection);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const setPlanMode = (enabled: boolean) => {
    setPlan(enabled);
    localStorage.setItem(`${key}:plan`, String(enabled));
  };
  const [model, setModel] = useState<string | null>(() => localStorage.getItem(`${key}:model`));
  const { effectiveModel, currentModel, effort, serviceTier, notice } = draftModelSelection(
    project,
    chosenProfile,
    model,
    efforts,
    requestedServiceTier,
    savedModelEfforts,
  );
  const preferenceNotice =
    notice === "remembered-unavailable"
      ? t("chat.composer.previousModelUnavailable")
      : notice === "effort-unsupported"
        ? t("chat.composer.previousEffortUnsupported")
        : "";
  /** 从单一权威记录读取未结算的草稿创建请求 ID（优先 `:pending-create-request`，兼容旧 `:pending-create`）。 */
  function readPendingCreateId(key: string): { requestId: string | null; corrupt: boolean } {
    const loaded = readSubmissionIdentityJson<{ requestId?: unknown }>(
      `${key}:pending-create-request`,
      (value): value is { requestId?: unknown } =>
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof (value as { requestId?: unknown }).requestId === "string" &&
        (value as { requestId: string }).requestId.trim().length > 0,
    );
    if (loaded.status === "ok" && typeof loaded.value.requestId === "string") {
      return { requestId: loaded.value.requestId, corrupt: false };
    }
    // 过渡：到 0.2.0 删 — 读取旧版纯字符串 :pending-create 未结算创建请求键
    const legacy = safeReadString(`${key}:pending-create`);
    if (legacy) return { requestId: legacy, corrupt: false };
    if (loaded.status === "corrupt") return { requestId: null, corrupt: true };
    return { requestId: null, corrupt: false };
  }

  const [initialPendingCreate] = useState(() => readPendingCreateId(key));
  const [unknown, setUnknown] = useState<string | null>(initialPendingCreate.requestId);
  const corruptPendingCreate = initialPendingCreate.corrupt;
  const [checkingCreation, setCheckingCreation] = useState(false);
  const [creationChecked, setCreationChecked] = useState(false);
  const acceptedRecovery = useRef<string | null>(null);
  const [activeCreation, setActiveCreation] = useState<{
    requestId: string;
    text: string;
    worktree: boolean;
  }>();
  const stoppedCreation = useRef(new Set<string>());
  const [cancellingCreation, setCancellingCreation] = useState(false);
  const [sourceRetry, setSourceRetry] = useState<string>();
  const busy = useSyncExternalStore(subscribeSending, () => sending.has(key));
  const outgoing = usePendingMessage(key);
  useSilentHibernatePrewarm({
    project,
    threadId: draftKey ?? "new",
    text,
    action: readAction,
    enabled:
      !readOnly &&
      !conversationSubmitReadOnly &&
      !conversationCreateReadOnly &&
      backendReady &&
      project.id !== "projectless",
  });
  // 常规草稿发送只锁提交防重入，不把编辑区和底部工具栏集体置灰，避免 50ms 往返造成整块闪烁。
  const editLocked =
    !!unknown ||
    corruptPendingCreate ||
    !!reviewDraft.error ||
    (busy && activeCreation?.worktree === true);
  const executionReady = backendReady && !!project.state?.connected;
  const modelReady = executionReady || (backendReady && !!prepareProject && modelCatalogReady);
  const modelSelectionDisabled = editLocked || !modelReady;
  const submitDisabled = busy || modelSelectionDisabled || !effectiveModel;
  const models = draftModelChoices(project, effectiveModel, currentModel);
  const desktopUnsupported =
    conversationSubmitReadOnly ||
    conversationCreateReadOnly ||
    (!readOnly && project.desktopCapabilities?.currentCommands === false);
  const skills = useComposerSkills({
    project: executionReady
      ? project
      : { ...project, state: { ...project.state, connected: false } },
    profile: chosenProfile,
    useDefaultSelection: !profileSelection && worktree?.mode !== "worktree",
    draftKey: key,
    action: readAction,
    disabled: editLocked || !executionReady,
  });
  const pluginContext = {
    kind: "mainDraft" as const,
    projectId: project.id,
    coreInstanceId: project.core?.instanceId,
    connectionGeneration: project.core?.connectionGeneration,
    ...(chosenProfile
      ? { profile: { id: chosenProfile.id, revision: chosenProfile.revision } }
      : {}),
  };
  const plugins = useComposerPlugins({
    project,
    context: pluginContext,
    draftKey: key,
    text: input.text,
    action: readAction,
  });
  const finishRecoveredCreation = async (id: string) => {
    if (acceptedRecovery.current === unknown) return;
    transferNewReviewComments(project.id, id);
    acceptedRecovery.current = unknown;
    stageThreadDraft(
      project.id,
      id,
      composerDraftStorage.getItem(key) ?? "",
      attachmentDrafts.get(key) ?? [],
    );
    await moveSnapShotDraft(key, `areal-gui:draft:${project.id}:${id}`);
    transferComposerSkills(key, `areal-gui:draft:${project.id}:${id}`);
    transferComposerPlugins(key, `areal-gui:draft:${project.id}:${id}`);
    if (goalMode) localStorage.setItem(`areal-gui:draft:${project.id}:${id}:goal`, "true");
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
        throw new Error(t("worktree.recoveryMismatch"));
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
        safeRemoveItem(`${key}:pending-create`);
        safeRemoveItem(`${key}:pending-create-request`);
        setUnknown(null);
        setDraftError(
          creationOutcome.admissionState === "notAdmitted"
            ? t("recovery.creationNotAdmitted")
            : creationOutcome.message || "创建对话未完成，草稿已保留，请检查后重试。",
        );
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
  useEffect(() => {
    attachmentDrafts.set(key, files);
    window.dispatchEvent(new CustomEvent("areal-attachments-change", { detail: key }));
  }, [key, files]);
  const clear = () => {
    detachReviewComments(reviewKey);
    composerDraftStorage.removeItem(key);
    localStorage.removeItem(`${key}:permission`);
    localStorage.removeItem(`${key}:plan`);
    localStorage.removeItem(`${key}:model`);
    localStorage.removeItem(`${key}:efforts`);
    localStorage.removeItem(`${key}:service-tier`);
    localStorage.removeItem(`${key}:profile`);
    setModel(null);
    setEfforts({});
    setRequestedServiceTier(undefined);
    setPermission(defaultPermissionPreset.current);
    setPlan(false);
    setProfileSelection("");
    attachmentDrafts.delete(key);
    skills.clear();
    plugins.clear();
    changeGoalMode(false);
    api.current?.clear();
    setText("");
    setFiles([]);
  };
  const makeCreationRequest = (owner: Data, selection: typeof worktree, requestId: string) => {
    validateDraftCreation(owner, profileSelection, permission);
    const profile = resolveDraftProfile(owner, profileSelection);
    const separator = effectiveModel.indexOf("/");
    const chosen = owner.models.find((item: Data) => modelValue(item) === effectiveModel) ??
      currentModel ?? {
        providerId: effectiveModel.slice(0, separator) || null,
        modelId: effectiveModel.slice(separator + 1),
      };
    const parameters = { ...chosen.parameters };
    delete parameters.reasoningEffort;
    if (effort) parameters.reasoningEffort = effort;
    if (requestedServiceTier) parameters.serviceTier = requestedServiceTier;
    if (chosen.capabilities?.reasoning === false) delete parameters.reasoningSummary;
    return {
      projectId: owner.id,
      requestId,
      parameters,
      options: planModeOptions(plan, permissionOptions(permission)),
      ...(profileSelection && profile
        ? { profile: { id: profile.id, revision: profile.revision } }
        : {}),
      ...(effectiveModel && chosen.providerId
        ? { model: { providerId: chosen.providerId, modelId: chosen.modelId } }
        : {}),
      ...(selection ? { worktree: { ...selection } } : {}),
    };
  };
  useEffect(() => {
    if (!prepareBrowserDraft) return;
    const prepare = async () => {
      if (sending.has(key) || unknown || conversationCreateReadOnly) return;
      const existingCreate = readPendingCreateId(key);
      if (corruptPendingCreate || existingCreate.corrupt) {
        if (mounted.current)
          setDraftError("本地待核对创建记录已损坏，已保留原记录并阻止新建会话。");
        return undefined;
      }
      if (existingCreate.requestId) {
        if (mounted.current) setUnknown(existingCreate.requestId);
        return undefined;
      }
      if (!executionReady && !prepareProject) {
        setDraftError("项目连接尚未就绪，请稍后打开浏览器。");
        return;
      }
      const requestId = crypto.randomUUID();
      let accepted = false;
      markSending(key, true);
      setDraftError("");
      try {
        const owner = prepareProject ? await prepareProject() : project;
        const request = makeCreationRequest(owner, worktree, requestId);
        // 创建前必须落盘原请求身份；存储满时阻断派发，防止丢包后无法核对。
        const persisted = writeSubmissionIdentity(
          `${key}:pending-create-request`,
          JSON.stringify(request),
        );
        if (!persisted.ok) {
          if (mounted.current)
            setDraftError("本地存储已满或不可用，无法安全保存原请求身份，已阻止发送。");
          return undefined;
        }
        const result = await readAction("create", request);
        accepted = true;
        if (!mounted.current) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          return;
        }
        const targetKey = stageThreadDraft(project.id, result.threadId, text, files);
        await moveSnapShotDraft(key, targetKey);
        if (!mounted.current) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          return;
        }
        transferNewReviewComments(project.id, result.threadId);
        transferComposerSkills(key, targetKey);
        transferComposerPlugins(key, targetKey);
        if (goalMode) safeWritePreference(`${targetKey}:goal`, "true");
        safeRemoveItem(`${key}:pending-create-request`);
        onWorktreeCreated?.();
        clear();
        return result.threadId as string;
      } catch (cause) {
        const failure = cause as RecoveryFailure;
        if (accepted || failure.submissionUnknown) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          if (mounted.current) setUnknown(requestId);
        } else {
          safeRemoveItem(`${key}:pending-create-request`);
          if (mounted.current) setDraftError(recoveryMessage(failure));
        }
        return undefined;
      } finally {
        markSending(key, false);
      }
    };
    prepareBrowserDraft.current = prepare;
    return () => {
      if (prepareBrowserDraft.current === prepare) prepareBrowserDraft.current = null;
    };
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
      localStorage.removeItem(`${key}:pending-create`);
      localStorage.removeItem(`${key}:pending-create-request`);
      setUnknown(null);
      setDraftError(
        outcome.admissionState === "notAdmitted"
          ? t("recovery.creationNotAdmitted")
          : outcome.message || "创建对话未完成，草稿已保留，请检查后重试。",
      );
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
      setDraftError((cause as Error).message);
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
    if (
      desktopUnsupported ||
      (readOnly && goalMode) ||
      submitDisabled ||
      annotationBlocked ||
      sending.has(key) ||
      (!submittedInput.text.trim() &&
        !submittedInput.files.length &&
        !comments.length &&
        !skills.selected.length) ||
      (goalMode && !submittedInput.text.trim())
    )
      return;
    markSending(key, true);
    if (!goalMode && selection?.mode !== "worktree") {
      setPendingMessage(key, {
        text: submittedInput.text,
        files: submittedInput.files,
        previousUserIds: [],
        starting: true,
      });
      // 就地清空输入内容，不再通过切换 ChatPromptEditor key 强制卸载重挂载编辑器。
      api.current?.clear();
    }
    setDraftError("");
    let turnStart: TurnStartRequest | undefined;
    let sendStarted = false;
    let targetKey: string | undefined;
    let opening: Promise<unknown> | undefined;
    let inFlightRequestId: string | undefined;
    const creationRequestId = crypto.randomUUID();
    try {
      const owner = prepareProject ? await prepareProject() : project;
      if (!readOnly && owner.desktopCapabilities?.currentCommands === false && !goalMode)
        throw new Error(t("backend.updateRequired"));
      const profile = resolveDraftProfile(owner, profileSelection);
      await revalidateComposerPlugins(
        readAction,
        {
          kind: "mainDraft",
          projectId: owner.id,
          coreInstanceId: owner.core?.instanceId,
          connectionGeneration: owner.core?.connectionGeneration,
          ...(profile ? { profile: { id: profile.id, revision: profile.revision } } : {}),
        },
        key,
        submittedInput.text,
        t("chat.composer.pluginReferenceUnavailable"),
      );
      const selectedSkills = readComposerSkills(key);
      if (
        selectedSkills.length &&
        !(await draftSkillsAvailable(
          readAction,
          owner.id,
          profile,
          selectedSkills,
          !profileSelection && selection?.mode !== "worktree",
        ))
      )
        throw new Error("当前任务配置未提供所选 Skill 的确切版本，草稿已保留。");
      const creationRequest = makeCreationRequest(owner, selection, creationRequestId);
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
      inFlightRequestId = creationRequestId;
      const result = await readAction("create", creationRequest);
      inFlightRequestId = undefined;
      if (stoppedCreation.current.has(creationRequestId)) return;
      safeRemoveItem(`${key}:pending-create`);
      safeRemoveItem(`${key}:pending-create-request`);
      onWorktreeCreated?.();
      targetKey = stageThreadDraft(owner.id, result.threadId, value, files);
      await moveSnapShotDraft(key, targetKey);
      transferNewReviewComments(owner.id, result.threadId);
      transferComposerSkills(key, targetKey);
      transferComposerPlugins(key, targetKey);
      if (goalMode) localStorage.setItem(`${targetKey}:goal`, "true");
      markSending(targetKey, true);
      if (!goalMode) {
        turnStart = requestTurnStart(owner.id, result.threadId);
        setPendingMessage(targetKey, {
          text: submittedInput.text,
          files: submittedInput.files,
          previousUserIds: [],
        });
      }
      clear();
      // Show the accepted task immediately, including while the first model request waits.
      if (mounted.current) opening = Promise.resolve(onOpen(owner.id, result.threadId));
      if (goalMode) {
        const latest = await action("manage", {
          projectId: owner.id,
          threadId: result.threadId,
          operation: "goal",
        });
        const goalRequestId = crypto.randomUUID();
        const persistedGoal = writeSubmissionIdentity(`${targetKey}:pending`, goalRequestId);
        if (!persistedGoal.ok) {
          throw new Error("本地存储已满或不可用，无法安全记录目标创建身份，已阻止发送。");
        }
        safeWritePreference(`${targetKey}:pending-goal`, goalRequestId);
        inFlightRequestId = goalRequestId;
        await action("manage", {
          projectId: owner.id,
          threadId: result.threadId,
          operation: "goalCreate",
          requestId: goalRequestId,
          objective: submittedInput.text,
          expectedRevision: latest.revision ?? 0,
          inferLimits: true,
        });
        inFlightRequestId = undefined;
        safeRemoveItem(`${targetKey}:pending`);
        safeRemoveItem(`${targetKey}:pending-goal`);
        safeRemoveItem(`${targetKey}:goal`);
        attachmentDrafts.set(targetKey, submittedInput.files);
      } else {
        const attachmentOwner = submittedInput.files.length
          ? (
              await readAction("open", {
                projectId: owner.id,
                threadId: result.threadId,
              })
            ).projects.find((project) => project.id === owner.id)
          : owner;
        if (!attachmentOwner) throw new Error("无法确认附件所属的执行会话，草稿已保留。");
        const firstSendRequestId = crypto.randomUUID();
        const firstSendKey = targetKey;
        await submitMessage(action, owner.id, result.threadId, value, files, {
          requestId: firstSendRequestId,
          onSendStart: () => {
            persistComposerSend(firstSendKey, firstSendRequestId);
            inFlightRequestId = firstSendRequestId;
            sendStarted = true;
          },
          uploadOwner: composerUploadOwner(attachmentOwner, result.threadId),
          skillAction: readAction,
          pluginContext: {
            kind: "mainThread",
            projectId: owner.id,
            threadId: result.threadId,
            coreInstanceId: owner.core?.instanceId,
            connectionGeneration: owner.core?.connectionGeneration,
          },
          pluginMessages: {
            unavailable: t("chat.composer.pluginReferenceUnavailable"),
            intent: (name: string) => t("chat.composer.pluginReferenceIntent", { name }),
          },
        });
        inFlightRequestId = undefined;
        safeRemoveItem(`${targetKey}:pending`);
        const remaining = (attachmentDrafts.get(targetKey) ?? []).filter(
          (file) => !files.includes(file),
        );
        if (remaining.length) attachmentDrafts.set(targetKey, remaining);
        else attachmentDrafts.delete(targetKey);
        clearComposerSkills(targetKey);
        clearComposerPlugins(targetKey);
        acceptPendingMessage(targetKey);
      }
      composerDraftStorage.removeItem(targetKey);
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: targetKey }));
    } catch (e) {
      if (targetKey) setPendingMessage(targetKey);
      else if (!goalMode && selection?.mode !== "worktree") api.current?.setText(value);
      const failure = e as RecoveryFailure;
      if (stoppedCreation.current.has(creationRequestId)) return;
      // 建会、首条消息与目标各有自己的回执；附件的未决结果仍留在附件上。
      const requestId =
        failure.submissionUnknown && inFlightRequestId
          ? (failure.requestId ?? inFlightRequestId)
          : undefined;
      if (!sendStarted || !requestId) cancelTurnStart(turnStart);
      if (!requestId) {
        safeRemoveItem(`${key}:pending-create`);
        safeRemoveItem(`${key}:pending-create-request`);
        if (targetKey) {
          if (inFlightRequestId) {
            safeRemoveItem(`${targetKey}:pending`);
            if (goalMode) safeRemoveItem(`${targetKey}:pending-goal`);
          }
          attachmentErrors.set(targetKey, currentErrorText(failure));
        } else setDraftError(recoveryMessage(failure));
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
      if (targetKey && opening) void opening.finally(() => setPendingMessage(key));
      else setPendingMessage(key);
      if (targetKey) {
        markSending(targetKey, false);
      }
      markSending(key, false);
      if (targetKey)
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
        throw new Error(t("recovery.createUnconfirmed"));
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
  const readCreationProgress = useRef(readAction);
  readCreationProgress.current = readAction;
  const [observedCreation, setObservedCreation] = useState<Data>();
  const progressRequest = busy && activeCreation?.worktree ? activeCreation.requestId : undefined;
  const progressProject = project.id;
  useEffect(() => {
    if (!progressRequest) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const record = await readCreationProgress.current("workspace", {
          projectId: progressProject,
          operation: "worktreeRead",
          requestId: progressRequest,
          snapshotOnly: true,
        });
        if (!active) return;
        if (
          "requestId" in record &&
          record.requestId === progressRequest &&
          record.projectId === progressProject
        ) {
          setObservedCreation((previous) =>
            previous?.requestId === record.requestId &&
            previous?.projectId === record.projectId &&
            previous.recordRevision > (("recordRevision" in record && record.recordRevision) || 0)
              ? previous
              : record,
          );
          if (["ready", "failed", "cancelled"].includes(record.state)) return;
        }
      } catch {
        // 短暂断线保留最后一次观察，原提交独立结算。
      }
      if (active) timer = setTimeout(refresh, 500);
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [progressProject, progressRequest]);
  const creationStatus =
    observedCreation?.requestId === activeCreation?.requestId &&
    observedCreation?.projectId === progressProject
      ? observedCreation
      : undefined;
  return (
    <div className="composer-dock" data-v4-composer-dock="true">
      {outgoing && (
        <div className="draft-message-preview">
          <PendingMessageView message={outgoing} fileReferenceRoot={project.root} />
        </div>
      )}
      {activeCreation?.worktree && (busy || creationStatus) && (
        <div className="worktree-creation-preview min-w-0" data-testid="worktree-creation-progress">
          <div className="user-message">
            <div className="user-message-content">
              <div className="user-bubble">{activeCreation.text}</div>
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
      <Input
        unstyled
        data-slot={undefined}
        ref={upload}
        type="file"
        multiple
        hidden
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

      {draftError && (
        <FeedbackNotice
          tone="error"
          message={isTechnicalErrorMessage(draftError) ? t("recovery.operationFailed") : draftError}
          detail={isTechnicalErrorMessage(draftError) ? draftError : undefined}
        />
      )}
      {reviewDraft.error && <FeedbackNotice tone="error" message={reviewDraft.error} />}
      <div className="composer-input-stack">
        <div ref={setMenuAnchor} className="composer-menu-anchor" />
        <ChatPromptEditor
          surfaceLayout={surfaceLayout}
          surfacePlacement="home"
          triggerPanelContainer={menuAnchor}
          shellClassName="@container/composer"
          workspacePath={project.root}
          enableWorkspaceFileDrop={!!project.root && !editLocked}
          enableExternalFileDrop={!editLocked}
          validateWorkspaceFile={workspaceFiles?.validate}
          resolveWorkspaceDirectory={workspaceFiles?.directory}
          onFileDrop={(files) => setFiles((current) => [...current, ...files])}
          onWorkspaceReferencePendingChange={setWorkspaceReferencePending}
          taskId={null}
          initialValue={outgoing || (activeCreation?.worktree && busy) ? "" : text}
          inputApiRef={api}
          inputTestId="chat-input"
          submitTestId="chat-send-button"
          hasDraftContent={
            !outgoing && (!!files.length || !!comments.length || !!skills.selected.length)
          }
          placeholder={
            activeCreation?.worktree && busy
              ? t("worktree.waitSetup")
              : goalMode
                ? "描述目标，明确可衡量的结果"
                : plan
                  ? "描述任务，生成计划…"
                  : t("chat.composer.placeholder")
          }
          disabled={editLocked}
          submitDisabled={
            workspaceReferencePending ||
            submitDisabled ||
            annotationBlocked ||
            desktopUnsupported ||
            (readOnly && goalMode) ||
            (goalMode
              ? !input.text.trim()
              : !input.text.trim() &&
                !input.files.length &&
                !comments.length &&
                !skills.selected.length)
          }
          submitDisabledReason={
            desktopUnsupported && !goalMode ? t("backend.updateRequired") : undefined
          }
          submitting={busy}
          submitLabel={goalMode ? "开始目标" : "发送"}
          enterSubmits={prefs.sendShortcut === "enter"}
          enableMentionPanel={false}
          workspaceFiles={workspaceFiles}
          pluginMentionCatalog={{
            ...plugins.catalog,
            entries: [...plugins.catalog.entries, ...referenceEntries],
            searchLabel: t("chat.composer.searchReferences"),
            label: t("chat.composer.references"),
            appGroupLabel: plugins.catalog.label,
          }}
          composerCatalog={{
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
          }}
          onChange={(value) => {
            if (outgoing || getPendingMessage(key) || (activeCreation?.worktree && busy)) return;
            setText(value);
            composerDraftStorage.scheduleItem(key, value);
          }}
          onSubmit={(value) => {
            void submit(value);
            return false;
          }}
          onPaste={(event) => {
            if (!editLocked)
              composerPaste(event, (pasted) => setFiles((current) => [...current, ...pasted]));
          }}
          topContent={
            <div hidden={!!outgoing}>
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
          }
          leadingActions={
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
                  onChange={(value) => {
                    setPermission(value);
                    localStorage.setItem(`${key}:permission`, value);
                    if (executionReady && project.core?.features != null) {
                      setApplicationPreferences({
                        defaultPermissionPreset: value,
                      });
                    }
                  }}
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
          }
          betweenCancelAndSubmitAction={
            modelReady && (
              <ComposerModelMenu
                value={effectiveModel}
                disabled={modelSelectionDisabled}
                effort={effort}
                serviceTier={serviceTier}
                onServiceTierChange={(value) => {
                  setRequestedServiceTier(value);
                  localStorage.setItem(`${key}:service-tier`, value);
                }}
                onEffortChange={(value) => {
                  setModel(effectiveModel);
                  localStorage.setItem(`${key}:model`, effectiveModel);
                  const next = { ...efforts, [effectiveModel]: value };
                  setEfforts(next);
                  localStorage.setItem(`${key}:efforts`, JSON.stringify(next));
                  rememberModelEffort(effectiveModel, value);
                }}
                options={models.options}
                onChange={(value) => {
                  setModel(value);
                  localStorage.setItem(`${key}:model`, value);
                }}
                onClose={() => api.current?.focus()}
              />
            )
          }
        />
      </div>
      {modelReady && preferenceNotice && (
        <p className="composer-preference-notice" role="status">
          {preferenceNotice}
        </p>
      )}
    </div>
  );
}
