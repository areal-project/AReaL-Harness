import { canRestoreSidePrompt, getWatchableChildId } from "@areal/client/side-chat-session";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { captureMessageContext } from "../ComposerSubmission.js";
import { UiMessageError } from "../i18n/uiMessage.js";
import { useRef } from "react";
import { errorText } from "../errors/errorCopy.js";
import { sending, attachmentDrafts } from "../Composer.js";
import {
  addConversationSelection,
  conversationSelectionScope,
  selectionLimitMessage,
  type ConversationSelectionReference,
} from "../conversationSelectionReference.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type { RecoveryFailure } from "../recoveryPresentation.js";
import type { Action, Data, Snapshot } from "../services.js";
import { executionGeneration, serviceGeneration } from "../serviceGeneration.js";
import { useSideChatTabs, type SideChatTab } from "../useSideChatTabs.js";
import { projectExecutionBlocked } from "./projectExecution.js";
import type { useWorkspacePanels } from "./useWorkspacePanels.js";

export function useSideConversations(
  project: Data | undefined,
  thread: Data | undefined,
  threadId: string,
  snapshot: Snapshot,
  resourceAction: Action,
  workspacePanels: ReturnType<typeof useWorkspacePanels>,
  annotationVisible: boolean,
  viewRefreshing: boolean,
  rememberPanelTrigger: () => void,
  setError: (message: string) => void,
) {
  const { t } = useI18n();
  const { panel, workspaceView } = workspacePanels.view;
  const panelOwner = `${project?.id ?? ""}:${threadId}`;
  const sideChats = useSideChatTabs(
    resourceAction,
    snapshot.projects,
    snapshot.sideConnectionId,
    workspacePanels.replaceSideTab,
    workspacePanels.surfaceSideTab,
  );
  const coreGeneration = serviceGeneration(project?.core);
  const sideSource = useRef({ owner: panelOwner, instanceId: coreGeneration });
  sideSource.current = { owner: panelOwner, instanceId: coreGeneration };
  const canCreateSide =
    !!project &&
    !!thread &&
    project.core?.features?.sideExecutableV2 === true &&
    !!project.state?.connected &&
    !thread.desktop?.archived &&
    !thread.parentThreadId &&
    thread.conversation?.kind !== "side" &&
    !project.configurations?.[thread.id]?.options?.appendInstructions?.startsWith(
      "AREAL_TASK_DRAFT_V1\n",
    ) &&
    !matchMedia("(max-width: 640px)").matches;
  const revealSide = (tab: SideChatTab) => {
    if (!sideChats.hasChild(tab.projectId, tab.childId)) return;
    workspacePanels.revealSide(tab, matchMedia("(max-width: 1200px)").matches);
  };
  const openSideResource = (tab: SideChatTab, resource: string) => {
    if (!sideChats.hasChild(tab.projectId, tab.childId)) return;
    workspacePanels.openSideResource(tab, resource);
  };
  const removeSideResource = workspacePanels.removeSideResource;
  const submitSide = (text: string, retry?: SideChatTab) => {
    if (!canCreateSide || !project || !thread)
      throw new UiMessageError({ id: "chat.side.unavailable" });
    rememberPanelTrigger();
    const result = sideChats.begin(project.id, thread.id, text, retry?.slotId);
    if (result.tab) revealSide(result.tab);
    if (!result.accepted) throw new UiMessageError({ id: "chat.side.busy" });
    // 只有本地接收决定是否消费输入，网络失败交给原标签处理。
    void result.completion.catch(() => {});
    return result;
  };
  const newSide = () => {
    if (!project || !thread) return;
    const { id } = project;
    const cleanup = sideChats.cleanup(id, thread.id);
    const report = (cause: unknown) => setError(errorText(t, cause));
    if (sideChats.pendingCreation(id, thread.id)) {
      const owner = sideSource.current;
      void sideChats
        .recoverCreation(id, thread.id)
        .then((tab) => {
          if (
            tab &&
            sideSource.current.owner === owner.owner &&
            owner.instanceId !== undefined &&
            sideSource.current.instanceId === owner.instanceId
          )
            revealSide(tab);
        })
        .catch(report);
    } else if (cleanup) void sideChats.inspectCleanup(cleanup).catch(report);
    else {
      try {
        submitSide("");
      } catch (cause) {
        report(cause);
      }
    }
  };
  const restore = (tab: SideChatTab) => {
    const key = `areal-gui:draft:${tab.projectId}:${tab.parentId}`;
    if (
      !canCreateSide ||
      !workspacePanels.isActiveOwner(panelOwner) ||
      tab.projectId !== project?.id ||
      tab.parentId !== threadId ||
      sideChats.getTab(tab.projectId, tab.childId)?.status !== "failed" ||
      sending.has(key) ||
      ["goal", "pending", "queue-edit"].some((suffix) =>
        composerDraftStorage.getItem(key + ":" + suffix),
      )
    )
      return false;
    try {
      if (
        !canRestoreSidePrompt({
          text: composerDraftStorage.getItem(key) ?? "",
          hasFiles: !!attachmentDrafts.get(key)?.length,
          hasContextSelections: Object.values(
            captureMessageContext(tab.projectId, tab.parentId),
          ).some((entries) => entries.length > 0),
        })
      )
        return false;
      composerDraftStorage.scheduleItem(key, "/side " + tab.prompt);
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
      removeSideTab(tab);
      return true;
    } catch (cause) {
      setError(errorText(t, cause));
      return false;
    }
  };
  const removeSideTab = (tab: SideChatTab) => {
    sideChats.forget(tab);
    workspacePanels.removeSide(tab);
  };
  const reconcileClosedTabs = () => {
    for (const tab of sideChats.tabs) {
      const owner = snapshot.projects.find((project) => project.id === tab.projectId);
      const observed = owner?.state?.threads?.[tab.childId];
      if (
        observed?.conversation?.policy?.kind === "sideExecutableV2" &&
        observed.desktop?.archived &&
        Object.values<Data>(owner?.outcomes ?? {}).some(
          (outcome) =>
            outcome.method === "areal/side/close" &&
            outcome.threadId === tab.childId &&
            outcome.accepted === true &&
            outcome.cleanupConfirmed === true,
        )
      )
        removeSideTab(tab);
    }
  };
  const canStageSelection =
    !!project &&
    !!thread &&
    !thread.desktop?.archived &&
    !thread.parentThreadId &&
    thread.conversation?.kind !== "side" &&
    !!project.state?.connected &&
    !project.observationErrors?.[thread.id] &&
    snapshot.connection?.state === "ready" &&
    !viewRefreshing &&
    !projectExecutionBlocked(snapshot.lifecycle, project.id);
  const pending = Array.isArray(project?.pending) ? project.pending : [];
  const addSelectionToChat = (reference: ConversationSelectionReference) => {
    if (!canStageSelection || !project || !thread) return;
    const key = `areal-gui:draft:${project.id}:${thread.id}`;
    if (
      sending.has(key) ||
      localStorage.getItem(`${key}:pending`) ||
      localStorage.getItem(`${key}:queue-edit`) ||
      pending.some((request: Data) => request.params?.threadId === thread.id)
    )
      return;
    const result = addConversationSelection(
      conversationSelectionScope(project.id, thread.id),
      reference,
    );
    if (!result.ok) setError(selectionLimitMessage(t, result.reason));
  };
  const openSideSelection = (
    _selection: Data,
    _excerpt: string,
    _anchor?: Data,
    reference?: ConversationSelectionReference,
  ) => {
    if (!canStageSelection || !canCreateSide || !project || !thread || !reference) return;
    const owner = {
      projectId: project.id,
      parentId: thread.id,
      coreInstanceId: coreGeneration,
    };
    const sourceOwner = `${owner.projectId}:${owner.parentId}`;
    const sourceCurrent = () =>
      sideSource.current.owner === sourceOwner &&
      owner.coreInstanceId !== undefined &&
      sideSource.current.instanceId === owner.coreInstanceId;
    const active =
      workspaceView !== "conversation" && !annotationVisible
        ? sideChats.tabs.find(
            (tab) =>
              tab.id === panel &&
              tab.projectId === owner.projectId &&
              tab.parentId === owner.parentId,
          )
        : undefined;
    if (active && (active.closeRequestId || !getWatchableChildId(active))) return;
    void (async () => {
      let tab = active;
      if (tab) {
        try {
          const snapshot = await resourceAction("open", {
            projectId: tab.projectId,
            threadId: tab.childId,
          });
          const current = sideChats.getTab(tab.projectId, tab.childId);
          const observedProject = snapshot.projects?.find(
            (item: Data) => item.id === tab!.projectId,
          );
          const observed = observedProject?.state?.threads?.[tab.childId];
          if (
            !current ||
            current.closeRequestId ||
            !sourceCurrent() ||
            executionGeneration(observedProject, tab.childId) !== owner.coreInstanceId ||
            observed?.desktop?.archived ||
            (observed?.conversation?.origin &&
            typeof observed.conversation.origin === "object" &&
            "sourceThreadId" in observed.conversation.origin
              ? observed.conversation.origin.sourceThreadId
              : undefined) !== owner.parentId
          )
            return;
          tab = current;
        } catch (cause) {
          const failure = cause as RecoveryFailure;
          if (
            failure.code !== -32004 &&
            failure.code !== "THREAD_NOT_FOUND" &&
            failure.reason !== "thread_not_found"
          )
            throw cause;
          const current = sideChats.getTab(tab.projectId, tab.childId);
          if (!current || current.closeRequestId || !sourceCurrent()) return;
          removeSideTab(current);
          tab = undefined;
        }
      }
      if (!sourceCurrent()) return;
      tab ??= await submitSide("").completion;
      if (!tab) return;
      const current = sideChats.getTab(tab.projectId, tab.childId);
      if (!current || current.closeRequestId || !sourceCurrent()) return;
      const key = `areal-gui:draft:${tab.projectId}:${tab.childId}`;
      if (
        sending.has(key) ||
        pending.some((request: Data) => request.params?.threadId === tab.childId)
      )
        return;
      const result = addConversationSelection(
        conversationSelectionScope(tab.projectId, tab.childId),
        reference,
      );
      if (!result.ok) setError(selectionLimitMessage(t, result.reason));
      revealSide(tab);
    })().catch((cause) => setError(errorText(t, cause)));
  };
  return {
    sideChats,
    canCreateSide,
    revealSide,
    openSideResource,
    removeSideResource,
    submitSide,
    restore,
    newSide,
    removeSideTab,
    reconcileClosedTabs,
    canStageSelection,
    addSelectionToChat,
    openSideSelection,
  };
}
