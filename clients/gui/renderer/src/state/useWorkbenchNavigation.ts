import { currentErrorText } from "../errors/currentErrorText.js";
import { errorCode } from "../errors/errorCopy.js";
import { useChooseProject } from "../ProjectPathDialog.js";
import { useCallback } from "react";
import { type PlatformServices } from "../services.js";
import type { ResourceDraftSeed } from "../settings/PluginSkillsPage.js";
import { useGuardedNavigation } from "../settings/UnsavedChanges.js";
import { useNavigationWorkspace } from "../state/navigationWorkspace.js";
import { prepareResourceDraft } from "../state/resourceDraft.js";
import { useTaskWorkspace } from "../state/taskWorkspace.js";
import { useSessionNavigation } from "../state/useSessionNavigation.js";
import { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
import { useWorkspacePanels } from "../state/useWorkspacePanels.js";
export function useWorkbenchNavigation(
  services: PlatformServices,
  session: ReturnType<typeof useSessionNavigation>,
  surfaces: ReturnType<typeof useWorkbenchSurfaces>,
  tasks: ReturnType<typeof useTaskWorkspace>["workspace"],
  workspacePanels: ReturnType<typeof useWorkspacePanels>,
  navigation: ReturnType<typeof useNavigationWorkspace>["workspace"],
  initialReleased: boolean,
  taskCenterOpen: boolean,
  requestNavigation: ReturnType<typeof useGuardedNavigation>,
  setSidebar: (show: boolean) => void,
  setError: (message: string) => void,
  onResetDraftEnvironment?: () => void,
) {
  const {
    resourceAction,
    project,
    snapshot,
    setSnapshot,
    recordWorkspaceLocation,
    restoreConversation,
    workspaceHistory,
  } = session;
  const chooseProject = useChooseProject();
  const { settingsOpen, leaveWorkspacePages } = surfaces;
  const showConversation = useCallback(() => {
    leaveWorkspacePages();
    if (matchMedia("(max-width: 640px)").matches) setSidebar(false);
  }, [leaveWorkspacePages, setSidebar]);
  const choose = async (destination: "current" | "conversation" = "current") => {
    if (!initialReleased || services.capabilities?.mutations === false) return;
    try {
      const id = await chooseProject();
      if (id) {
        onResetDraftEnvironment?.();
        workspacePanels.selectPanel("");
        recordWorkspaceLocation({
          projectId: id,
          threadId:
            id === project?.id ? "" : (localStorage.getItem(`areal-gui:thread:${id}`) ?? ""),
        });
        session.beginChosenProject(id);
        if (destination === "conversation") showConversation();
        setSnapshot(await services.snapshot());
      }
    } catch (e) {
      setError(
        errorCode(e) === "CAPABILITY_UNAVAILABLE" ? currentErrorText(e) : (e as Error).message,
      );
    }
  };
  const open = useCallback(
    async (pid: string, id: string, navigation: "push" | "replace" | "restore" = "push") => {
      if (!initialReleased) return;
      onResetDraftEnvironment?.();
      if (navigation !== "restore")
        recordWorkspaceLocation({ projectId: pid, threadId: id }, navigation === "replace");
      showConversation();
      await session.selectConversation(pid, id, { waitForReady: navigation === "replace" });
    },
    [
      initialReleased,
      snapshot.projects,
      restoreConversation,
      recordWorkspaceLocation,
      showConversation,
      onResetDraftEnvironment,
    ],
  );
  const newTask = (pid = project?.id, record = true) => {
    if (
      !initialReleased ||
      (services.capabilities?.conversationCreate ?? services.capabilities?.mutations) === false
    )
      return;
    if (!pid || snapshot.projects.find((p) => p.id === pid)?.projectless) {
      leaveProject(record);
      return;
    }
    requestNavigation(() => {
      onResetDraftEnvironment?.();
      if (record) recordWorkspaceLocation({ projectId: pid, threadId: "" });
      showConversation();
      session.selectDraft(pid);
      workspacePanels.selectPanel("");
      surfaces.leaveSettings();
    });
  };
  const leaveProject = (record = true) => {
    if (!initialReleased) return;
    requestNavigation(() => {
      onResetDraftEnvironment?.();
      if (record) recordWorkspaceLocation({ projectId: "", threadId: "" });
      showConversation();
      surfaces.leaveSettings();
      session.selectDraft(undefined);
      workspacePanels.selectPanel("");
    });
  };
  const traverseWorkspaceHistory = (delta: -1 | 1) => {
    if (!initialReleased || settingsOpen || taskCenterOpen) return;
    const index = workspaceHistory.index + delta;
    const next = workspaceHistory.entries[index];
    if (!next) return;
    requestNavigation(() => {
      // 切走后正文可被释放；与侧栏共用目录判断归属，仍拒绝已移除的目标。
      const owner = snapshot.projects.find((p) => p.id === next.projectId);
      const available =
        !next.threadId ||
        owner?.state?.threads[next.threadId] ||
        session.summaries.some(
          (row) => row.owner.id === next.projectId && row.summary.id === next.threadId,
        );
      if (next.projectId && (!owner || !available)) {
        setError("该导航位置的项目或任务已不可用。");
        return;
      }
      session.traverse(index);
      if (next.threadId) void open(next.projectId, next.threadId, "restore");
      else if (next.projectId) newTask(next.projectId, false);
      else leaveProject(false);
    });
  };
  const startResourceDraft = async (seed: ResourceDraftSeed) => {
    if (!initialReleased || services.capabilities?.mutations === false) return;
    const { owner, key } = await prepareResourceDraft(
      seed,
      project,
      snapshot,
      services,
      resourceAction,
      setSnapshot,
    );
    requestNavigation(() => {
      showConversation();
      surfaces.leaveSettings();
      workspacePanels.selectPanel("");
      session.selectDraft(owner?.id);
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
    });
  };
  const subscribeNotifications = () => {
    if (!initialReleased) return;
    return services.onNotificationOpen?.((target) =>
      requestNavigation(() => {
        surfaces.leaveSettings();
        navigation.hideSearch();
        if (target.taskId !== undefined) {
          surfaces.leaveBots();
          surfaces.leavePlugins();
          if (matchMedia("(max-width: 640px)").matches) setSidebar(false);
          tasks.openTarget({
            projectId: target.projectId,
            taskId: target.taskId,
            runId: target.runId,
            questionId: target.questionId,
            eventId: crypto.randomUUID(),
          });
        } else void open(target.projectId, target.threadId);
      }),
    );
  };
  return {
    choose,
    chooseWorkspace: () => choose("conversation"),
    open,
    newTask,
    leaveProject,
    traverseWorkspaceHistory,
    startResourceDraft,
    subscribeNotifications,
  };
}
