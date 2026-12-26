import { useOpenSettings } from "../settings/openSettingsContext.js";
import { recoveryMessage, type RecoveryFailure } from "../recoveryPresentation.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { useDraftComposerState } from "../draftComposerState.js";
import {
  useReadOnly,
  useConversationSubmitReadOnly,
  useConversationCreateReadOnly,
} from "../PlatformReadContext.js";
import { useSilentHibernatePrewarm } from "../state/useSilentHibernatePrewarm.js";
import { isProjectHibernated } from "../state/userStates.js";
import { useSnapShotCapture } from "../snapshots/captureContext.js";
import { useSnapShotDraft } from "../snapshots/activeDraft.js";
import type { DraftComposerProps } from "../draftComposerTypes.js";
import { usePendingMessage } from "../pendingMessage.js";
import { useComposerWorkspaceFiles } from "../lib/workspaceFileComposer.js";
import { imageAnnotationBlocked, useImageAnnotationRevision } from "../imageAnnotations.js";
import { resolveDraftProfile } from "../ProfileDetails.js";
import { draftModelSelection, draftModelChoices } from "../lib/draftModelSelection.js";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { composerInput } from "../ComposerAttachments.js";
import { useComposerPlugins } from "../ComposerPlugins.js";
import { useComposerSkills } from "../ComposerSkills.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type { LexicalChatInputHandle } from "../LexicalChatInput.js";
import { conversationReferenceEntries } from "../ConversationReferences.js";
import {
  attachedReviewComments,
  detachReviewComments,
  reviewCommentKey,
  useReviewComments,
} from "../reviewComments.js";
import { attachmentDrafts } from "../Composer.js";

export function useDraftEditor(
  {
    project,
    backendReady = false,
    readAction,
    draftKey,
    conversationReferences = [],
    worktree,
    prepareProject,
    restorationBanner,
    modelCatalogReady = false,
    persistentEditor,
  }: DraftComposerProps,
  key: string,
  creationLocked: boolean,
  creatingWorktree: boolean,
  busy: boolean,
  resolveTextKey?: () => string,
) {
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
  useSnapShotDraft(key);
  const snapshotCapture = useSnapShotCapture();
  const reviewKey = reviewCommentKey(project.id, "new");
  const reviewDraft = useReviewComments(reviewKey);
  const comments = attachedReviewComments(reviewDraft.draft);
  const localApi = useRef<LexicalChatInputHandle | null>(null);
  const api = persistentEditor?.apiRef ?? localApi;
  const [workspaceReferencePending, setWorkspaceReferencePending] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const draft = useDraftComposerState(
    key,
    api,
    prefs.defaultPermissionPreset,
    !!project.state?.connected,
    restorationBanner,
    persistentEditor,
    resolveTextKey,
  );
  const openSettings = useOpenSettings();
  const [checkingCredentials, setCheckingCredentials] = useState(false);
  const [credentialError, setCredentialError] = useState("");
  const recheckCredentials = async () => {
    if (checkingCredentials) return;
    setCheckingCredentials(true);
    setCredentialError("");
    try {
      await readAction("providers", { operation: "list", recheck: true });
    } catch (error) {
      setCredentialError(recoveryMessage(error as RecoveryFailure));
    } finally {
      setCheckingCredentials(false);
    }
  };
  const {
    text,
    setText,
    files,
    setFiles,
    profileSelection,
    setProfileSelection,
    efforts,
    setEfforts,
    savedModelEfforts,
    requestedServiceTier,
    setRequestedServiceTier,
    setPermission,
    setPlan,
    changeGoalMode,
  } = draft;
  const input = composerInput(text, files);
  useImageAnnotationRevision();
  const annotationBlocked = imageAnnotationBlocked(key, input.files);
  const chosenProfile = resolveDraftProfile(project, profileSelection);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const [model, setModel] = useState<string | null>(() => localStorage.getItem(`${key}:model`));
  const { effectiveModel, currentModel, effort, serviceTier, notice, credentialBlock } =
    draftModelSelection(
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
  const outgoing = usePendingMessage(key);
  const hibernatedRef = useRef(false);
  hibernatedRef.current = isProjectHibernated(project);
  const [focusSignal, setFocusSignal] = useState(0);
  const onComposerFocus = useCallback(() => {
    if (hibernatedRef.current) setFocusSignal((value) => value + 1);
  }, []);
  useSilentHibernatePrewarm({
    project,
    threadId: draftKey ?? "new",
    text,
    action: readAction,
    prewarmOnEntry: true,
    focusSignal,
    enabled:
      !readOnly &&
      !conversationSubmitReadOnly &&
      !conversationCreateReadOnly &&
      !credentialBlock &&
      backendReady &&
      project.id !== "projectless",
  });
  // 常规草稿建会期间保持输入与提交常驻就绪，允许用户立刻排入下一条追发消息。
  const editLocked = creationLocked || !!reviewDraft.error || creatingWorktree;
  const executionReady = backendReady && !!project.state?.connected;
  const modelReady = executionReady || (backendReady && !!prepareProject && modelCatalogReady);
  const modelSelectionDisabled = editLocked || busy || !modelReady;
  const canQueueDuringCreate = busy && !creatingWorktree && !creationLocked;
  const submitDisabled =
    (busy && !canQueueDuringCreate) ||
    (!canQueueDuringCreate && modelSelectionDisabled) ||
    !!credentialBlock ||
    !effectiveModel;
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
  useEffect(() => {
    attachmentDrafts.set(key, files);
    window.dispatchEvent(new CustomEvent("areal-attachments-change", { detail: key }));
  }, [key, files]);
  const clear = (keepEditor = false) => {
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
    changeGoalMode(false, !keepEditor);
    if (
      !keepEditor &&
      draft.mounted.current &&
      (!persistentEditor || persistentEditor.isOwnedBy(key))
    ) {
      api.current?.clear();
    }
    setText("");
    setFiles([]);
  };

  return {
    ...draft,
    t,
    comments,
    credentialBlock,
    checkingCredentials,
    credentialError,
    recheckCredentials,
    openSettings,
    currentModel,
    effectiveModel,
    effort,
    clear,
    api,
    workspaceReferencePending,
    setWorkspaceReferencePending,
    conversationCreateReadOnly,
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
    reviewDraft,
    setMenuAnchor,
    menuAnchor,
    workspaceFiles,
    prefs,
    referenceEntries,
    snapshotCapture,
    upload,
    reviewKey,
    models,
    serviceTier,
    preferenceNotice,
    outgoing,
    setModel,
    onComposerFocus,
  };
}
export type DraftEditor = ReturnType<typeof useDraftEditor>;
