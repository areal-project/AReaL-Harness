import { PluginCenter } from "../settings/PluginCenter.js";
import type { useSessionNavigation } from "../state/useSessionNavigation.js";
import type { useWorkbenchNavigation } from "../state/useWorkbenchNavigation.js";
import type { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
export function WorkbenchPlugins({
  session,
  surfaces,
  navigationCommands,
  surface,
  active,
  chrome,
}: {
  session: ReturnType<typeof useSessionNavigation>;
  surfaces: ReturnType<typeof useWorkbenchSurfaces>;
  navigationCommands: ReturnType<typeof useWorkbenchNavigation>;
  surface?: "workspace" | "settings";
  active?: boolean;
  chrome?: React.ReactNode;
}) {
  const { project, snapshot, thread, threadId, resourceAction } = session;
  const {
    pluginCenterActive,
    pluginSettingsOpen,
    pluginMarketRequest,
    settingsTab,
    pluginTaskOrigin,
    returnToPluginTask,
  } = surfaces;
  const { open, choose, startResourceDraft } = navigationCommands;
  const resolvedSurface = surface ?? (pluginSettingsOpen ? "settings" : "workspace");
  const resolvedActive = active ?? pluginCenterActive;
  return (
    <PluginCenter
      active={resolvedActive}
      chrome={chrome}
      marketRequest={pluginMarketRequest}
      surface={resolvedSurface}
      initialTab={settingsTab === "Skills" ? "skills" : settingsTab === "MCP" ? "mcp" : "plugins"}
      project={project}
      projects={snapshot.projects}
      projectTitles={session.library.projects}
      thread={thread}
      action={resourceAction}
      onOpenThread={(pid, tid) => {
        surfaces.leavePlugins();
        surfaces.leaveSettings();
        void open(pid, tid);
      }}
      onSettings={() => {
        surfaces.openPluginSettings();
      }}
      onMarket={(preserveDetail) => {
        surfaces.openMarketplace(preserveDetail);
      }}
      onChooseProject={() => void choose()}
      onSelectProject={(id) => {
        session.selectProject(id);
      }}
      onReturnToTask={pluginTaskOrigin ? () => returnToPluginTask() : undefined}
      onRunCommand={
        thread?.id && project
          ? async (command) => {
              await resourceAction("send", {
                projectId: project.id,
                threadId,
                text: "",
                command,
                requestId: crypto.randomUUID(),
              });
              returnToPluginTask({ projectId: project.id, threadId });
            }
          : undefined
      }
      onStartDraft={startResourceDraft}
    />
  );
}
