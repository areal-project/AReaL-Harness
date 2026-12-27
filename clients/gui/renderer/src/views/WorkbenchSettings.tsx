import { ArrowLeft } from "lucide-react";
export { BugReportDialog } from "../BugReportDialog.js";
import { Button } from "@areal/ui-web";
import { useChooseProject } from "../ProjectPathDialog.js";
import { HostServiceSettings } from "../settings/HostServiceSettings.js";
import { UpdateIndicator } from "../UpdateIndicator.js";
import { SnapShotSettings } from "../snapshots/SnapShotSettings.js";
import { BackendServiceStatus, type BackendStatusProps } from "../BackendStatusNotice.js";
import { lazy, Suspense, type ReactNode } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import type {
  Action,
  ManagementRequest,
  ManagementResponse,
  PlatformServices,
} from "../services.js";
import { BrowserSettings } from "../settings/BrowserSettings.js";
import { CloudSettings } from "../settings/CloudSettings.js";
import { CoreCapabilitiesSettings } from "../settings/CoreCapabilitiesSettings.js";
import { PluginDoctorSummary } from "../settings/PluginDoctorSummary.js";
import { AppearanceSettings, GeneralSettings } from "../settings/DisplaySettings.js";
import { HooksSettings } from "../settings/HooksSettings.js";
import { MobileSettings } from "../settings/MobileSettings.js";
import { ModelSettings } from "../settings/ModelSettings.js";
import { LabsSettings } from "../settings/LabsSettings.js";
import { SessionSettings } from "../settings/ResourceSettings.js";
import { ServiceStatusSettings } from "../settings/ServiceStatusSettings.js";
import { SettingsPage } from "../settings/SettingsWorkspace.js";
import { TrajectorySettings } from "../settings/TrajectorySettings.js";
import { WorktreesSettings } from "../settings/WorktreesSettings.js";
import { settingsLabel, settingsSubtitle } from "../settings/settingsNavigation.js";
import type { useTaskWorkspace } from "../state/taskWorkspace.js";
import type { useBackendRecovery } from "../state/useBackendRecovery.js";
import type { useSessionNavigation } from "../state/useSessionNavigation.js";
import type { useWorkbenchAppearance } from "../state/useWorkbenchAppearance.js";
import type { useWorkbenchNavigation } from "../state/useWorkbenchNavigation.js";
import type { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
import type { useWorkspacePanels } from "../state/useWorkspacePanels.js";

const UsageDashboard = lazy(() =>
  import("../settings/UsageDashboard.js").then((module) => ({ default: module.UsageDashboard })),
);

type Props = {
  session: ReturnType<typeof useSessionNavigation>;
  surfaces: ReturnType<typeof useWorkbenchSurfaces>;
  tasks: ReturnType<typeof useTaskWorkspace>["workspace"];
  workspacePanels: ReturnType<typeof useWorkspacePanels>;
  navigationCommands: ReturnType<typeof useWorkbenchNavigation>;
  services: PlatformServices;
  action: Action;
  appearance: ReturnType<typeof useWorkbenchAppearance>;
  backend: ReturnType<typeof useBackendRecovery>;
  reconnectService: () => Promise<void>;
  initialReleased: boolean;
  panelBody: (name: string) => ReactNode;
};
export function WorkbenchSettings({
  session,
  surfaces,
  tasks,
  workspacePanels,
  navigationCommands,
  services,
  action,
  appearance,
  backend,
  reconnectService,
  initialReleased,
  panelBody,
}: Props) {
  const { snapshot, project, thread, projects, resourceAction, contextualFileOpen, setSnapshot } =
    session;
  const { settingsTab, setSettingsTab, worktreeSettingsTarget, onTrajectoryStatus } = surfaces;
  const chooseProject = useChooseProject();
  const { choose, open } = navigationCommands;
  const onTask = (projectId: string, taskId: string) => {
    surfaces.leaveSettings();
    tasks.openTarget({ projectId, taskId });
  };
  const onOpen = (pid: string, tid: string, panelName?: string) => {
    surfaces.leaveSettings();
    void open(pid, tid).then(() => {
      if (panelName) workspacePanels.selectPanel(panelName);
    });
  };
  const { t } = useI18n();
  const library = snapshot.library ?? {};
  const { theme, setTheme, uiFontSize, setUiFontSize } = appearance;
  const { backendActionPending, backendActionError, runBackendAction } = backend;
  const backendStatus: BackendStatusProps = {
    connection: snapshot.connection,
    lifecycle: snapshot.lifecycle,
    summary: snapshot.serviceSummary,
    currentCommands:
      snapshot.desktopCapabilities?.currentCommands ??
      project?.desktopCapabilities?.currentCommands,
    pending: backendActionPending,
    error: backendActionError,
    detail: project?.error || project?.state?.error,
    onAction: (kind) => void runBackendAction(kind),
  };
  const pageClass = ["plugins", "Skills", "MCP"].includes(settingsTab)
    ? "plugins-settings-page"
    : settingsTab === "providers"
      ? "model-settings-page"
      : undefined;
  return (
    <SettingsPage
      key={settingsTab}
      width={pageClass === "model-settings-page" || settingsTab === "usage" ? "wide" : "default"}
      className={pageClass}
      title={settingsLabel(settingsTab, t)}
      subtitle={settingsSubtitle(settingsTab, t)}
    >
      {!["diagnostics", "service"].includes(settingsTab) &&
        snapshot.connection?.state === "unavailable" && <BackendServiceStatus {...backendStatus} />}
      {settingsTab === "appearance" ? (
        <AppearanceSettings
          theme={theme}
          setTheme={setTheme}
          fontSize={uiFontSize}
          setFontSize={setUiFontSize}
        />
      ) : settingsTab === "general" ? (
        <GeneralSettings
          settings={library.settings}
          power={snapshot.power}
          menuBar={snapshot.menuBar}
          networkPolicy={snapshot.networkPolicy}
          retryNetworkPolicy={services.retryNetworkPolicy}
          projectlessDirectory={snapshot.projectless?.directory}
          chooseProjectlessDirectory={services.chooseProjectlessDirectory}
          fileOpen={contextualFileOpen}
          action={resourceAction}
          connected={snapshot.connection?.state === "ready"}
          loginSetting={services.updateState && <HostServiceSettings action={resourceAction} />}
          updates={Boolean(services.updateState)}
          updateDetails={<UpdateIndicator services={services} settings />}
          onDiagnostics={() => setSettingsTab("diagnostics")}
        />
      ) : settingsTab === "SnapShots" ? (
        <SnapShotSettings
          bridge={services.snapShots}
          settings={library.settings?.snapShot}
          action={resourceAction}
          connected={snapshot.connection?.state === "ready"}
        />
      ) : settingsTab === "browser" ? (
        <BrowserSettings
          prefetchAllowed={services.browserRuntime && services.browserPrefetchAllowed}
          runtime={
            services.browserRuntime && project?.id && thread?.id
              ? { request: services.browserRuntime, projectId: project.id, threadId: thread.id }
              : undefined
          }
          profile={
            services.browserProfile && project?.id && thread?.id
              ? (operation) =>
                  services.browserProfile!({
                    projectId: project.id,
                    threadId: thread.id,
                    operation,
                  })
              : undefined
          }
          key={JSON.stringify([project?.id, thread?.id])}
          settings={library.settings}
          action={resourceAction}
          connected={snapshot.connection?.state === "ready"}
        />
      ) : settingsTab === "Cloud" ? (
        <CloudSettings action={resourceAction} />
      ) : settingsTab === "Worktrees" ? (
        <WorktreesSettings
          onAddProject={async () => {
            const id = await chooseProject();
            if (id) setSnapshot(await services.snapshot());
            return id || undefined;
          }}
          action={resourceAction}
          projects={projects}
          initialProjectId={worktreeSettingsTarget.projectId}
          initialTab={worktreeSettingsTarget.tab}
        />
      ) : settingsTab === "hooks" ? (
        <HooksSettings
          action={resourceAction}
          connected={snapshot.connection?.state === "ready"}
          onConnect={reconnectService}
        />
      ) : settingsTab === "providers" ? (
        <ModelSettings
          action={action}
          subscription={snapshot.subscription}
          providerRevision={snapshot.providerRevision}
          connectionState={snapshot.connection?.state ?? "connecting"}
        />
      ) : settingsTab === "session" ? (
        <SessionSettings
          key={`${project?.id}:${thread?.id}`}
          project={project}
          thread={thread}
          action={resourceAction}
        />
      ) : settingsTab === "mobile" ? (
        <MobileSettings action={resourceAction} projects={snapshot.projects} bots={services.bots} />
      ) : settingsTab === "trajectory" ? (
        <TrajectorySettings
          action={resourceAction}
          connected={snapshot.connection?.state === "ready"}
          onStatus={onTrajectoryStatus}
        />
      ) : settingsTab === "Labs" ? (
        <LabsSettings />
      ) : ["diagnostics", "service"].includes(settingsTab) ? (
        <>
          <Button
            variant="outline"
            size="sm"
            className="self-start justify-self-start"
            onClick={() => setSettingsTab("general")}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            {t("settings.diagnostics.back")}
          </Button>
          <p className="settings-section-desc">{t("settings.diagnostics.description")}</p>
          <ServiceStatusSettings
            backendStatus={backendStatus}
            host={snapshot.verifiedDesktopHost}
            runningState={snapshot.serviceSummary?.state}
            connected={snapshot.connection?.state === "ready"}
            action={resourceAction}
            onConnect={reconnectService}
            onTask={initialReleased ? onTask : undefined}
            onOpen={initialReleased ? onOpen : undefined}
          />
          <CoreCapabilitiesSettings
            selectedProjectId={project?.id}
            action={resourceAction}
            projects={snapshot.projects}
            connected={snapshot.connection?.state === "ready"}
          />
          <PluginDoctorSummary
            command={<P extends ManagementRequest>(request: P) =>
              resourceAction("manage", request) as Promise<ManagementResponse<P>>
            }
          />
        </>
      ) : settingsTab === "usage" ? (
        <Suspense fallback={<div className="settings-empty">{t("common.loading")}</div>}>
          <UsageDashboard action={resourceAction} />
        </Suspense>
      ) : !project ? (
        <div className="settings-empty">
          <p>{t("settings.chooseProject")}</p>
          <Button variant="outline" size="sm" onClick={() => void choose()}>
            {t("settings.openProject")}
          </Button>
        </div>
      ) : (
        panelBody(settingsTab)
      )}
    </SettingsPage>
  );
}
