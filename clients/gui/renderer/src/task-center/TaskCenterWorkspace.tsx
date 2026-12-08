import { useI18n } from "../i18n/IntlProvider.js";
import { Button } from "../components/ui/button.js";
import {
  useRef,
  useState,
  useLayoutEffect,
  useCallback,
  type ReactNode,
  type RefObject,
} from "react";
import type { TaskCenterProps } from "./types.js";
import type { projectCatalog, OwnerRead } from "./catalogProjection.js";
import type { useTaskDetails } from "./useTaskDetails.js";
import { ScheduleCreationView, type CreationViewState } from "./ScheduleCreationView.js";
import { TaskList } from "./TaskList.js";
import { ScheduledWorkspace } from "../ScheduledTasks.js";
import { SidebarToggleIcon } from "../homeChromeIcons.js";
import { NavigationBackIcon } from "../interfaceIcons.js";
import { scheduledTaskName } from "../scheduleText.js";
import { ScheduledTaskConversation } from "../ScheduledTaskConversation.js";
import { ScheduledTaskDialog } from "../ScheduledTaskEditDialog.js";
import { TaskDraft } from "../TaskDraft.js";
import { Spinner } from "../components/ui/spinner.js";
import { finished, taskStatus } from "./taskPresentation.js";
import { errorText } from "../errors/errorCopy.js";
import { TitleTooltip } from "@areal/ui";
import { observeResize } from "@areal/ui/observe-resize";
import { ArrowRight } from "lucide-react";

export function TaskCenterWorkspace({
  projects,
  action,
  connected,
  navigation,
  onOpenThread,
  onOpenModelSettings,
  renderConversation,
  renderResources,
  creating,
  setCreating,
  selected,
  onSelect,
  newTaskButton,
  closeDetails,
  projection,
  catalog,
  refresh,
  error,
  setError,
  creation,
  details,
  revealKey,
  runHistory,
}: TaskCenterProps & {
  creating: boolean;
  setCreating: (v: boolean) => void;
  selected: string;
  onSelect: (key: string) => void;
  newTaskButton: RefObject<HTMLButtonElement | null>;
  closeDetails: () => void;
  projection: ReturnType<typeof projectCatalog>;
  catalog: Record<string, OwnerRead>;
  refresh: (more?: boolean, retryProjectId?: string, executionProjectId?: string) => Promise<void>;
  error: string;
  setError: (text: string) => void;
  creation: CreationViewState;
  details: ReturnType<typeof useTaskDetails>;
  revealKey?: string;
  runHistory: ReactNode;
}) {
  const { t } = useI18n();
  const {
    task,
    project,
    detailsReady,
    taskConnected,
    executionProjectId,
    ownerFailed,
    disabled,
    control,
    busy,
    pending,
  } = details;
  const { composer, setComposer, createScheduled, beginCreate } = creation;
  const layout = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!layout.current) return;
    return observeResize(layout.current, ([entry]) => setNarrow(entry.contentRect.width < 760));
  }, []);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const detailOpen = creating || (!!task && !!project);
  const updatedTask = useCallback(() => {
    void refresh();
  }, [refresh]);
  return (
    <section
      ref={layout}
      aria-label={t("operations.schedules.center")}
      className={`task-center text-ui-base ${detailOpen ? "has-detail" : ""} ${narrow ? "is-narrow" : ""}`}
    >
      <div className="task-center-toolbar">
        <Button
          variant="ghost-subtle"
          size="icon"
          type="button"
          aria-label={t("operations.schedules.toggleSidebar")}
          aria-expanded={!navCollapsed}
          onClick={() => setNavCollapsed(!navCollapsed)}
        >
          <SidebarToggleIcon />
        </Button>
        {navigation}
        <Button
          variant="ghost-subtle"
          size="icon"
          type="button"
          aria-label={t("operations.schedules.forward")}
          disabled
        >
          <ArrowRight size={16} />
        </Button>
      </div>
      <ScheduledWorkspace>
        <TaskList
          hidden={navCollapsed || (narrow && detailOpen)}
          newTaskButton={newTaskButton}
          connected={connected}
          creating={creating}
          beginCreate={beginCreate}
          pending={pending}
          busy={busy}
          error={error}
          onCheckAdmission={() => {
            setError("");
            void action("reconcile", { projectId: project?.id }).catch((cause) =>
              setError(errorText(t, cause)),
            );
          }}
          projects={projects}
          projection={projection}
          catalog={catalog}
          selected={selected}
          onSelect={onSelect}
          refresh={refresh}
        />
        <ScheduleCreationView
          state={creation}
          creating={creating}
          connected={connected}
          detailOpen={detailOpen}
          setCreating={setCreating}
        />
        {task && project && !creating && !detailsReady && (
          <main
            className="task-conversation"
            aria-label={t("operations.schedules.conversation")}
            data-task-id={task.id}
          >
            <header>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("operations.schedules.backToList")}
                onClick={closeDetails}
              >
                <NavigationBackIcon />
              </Button>
              <TitleTooltip title={task.objective}>
                <h2>{scheduledTaskName(task)}</h2>
              </TitleTooltip>
            </header>
            {ownerFailed ? (
              <p role="status" className="task-plan-note">
                {t("operations.schedules.unconfirmedStatus")}
              </p>
            ) : !error ? (
              <div className="task-conversation-pending flex items-center justify-center">
                <Spinner label={t("operations.schedules.updatingStatus")} className="size-5" />
              </div>
            ) : null}
            {!taskConnected && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!connected || catalog[project.id]?.status === "pending"}
                onClick={() => {
                  setError("");
                  void refresh(false, project.id, executionProjectId);
                }}
              >
                {t("operations.schedules.refreshProject")}
              </Button>
            )}
            {error && (
              <p role="alert" className="task-plan-note">
                {error}
              </p>
            )}
          </main>
        )}
        {composer && (
          <ScheduledTaskDialog
            initialObjective={composer.text}
            action={action}
            onClose={() => setComposer(null)}
            onSubmit={(values) => createScheduled(values, composer.requestId)}
          />
        )}
        {task &&
          project &&
          !creating &&
          detailsReady &&
          (task.sourceThreadId ||
            task.delivery === "thread" ||
            project.projectlessRequestId === "00000000-0000-4000-a000-5c4a7c400001") && (
            <ScheduledTaskConversation
              task={task}
              project={project}
              action={action}
              disabled={disabled}
              history={runHistory}
              onClose={closeDetails}
              onOpenThread={onOpenThread}
              onResumeRun={(runId) => control({ operation: "taskResumeRun", runId })}
              renderConversation={renderConversation}
              renderResources={(owner, thread) =>
                renderResources(owner, thread, { ...task, controlDisabled: disabled }, revealKey)
              }
            />
          )}
        {task &&
          project &&
          !creating &&
          detailsReady &&
          !task.sourceThreadId &&
          task.delivery !== "thread" &&
          project.projectlessRequestId !== "00000000-0000-4000-a000-5c4a7c400001" && (
            <TaskDraft
              key={selected}
              projects={projects}
              initialProjectId={project.id}
              task={task}
              action={action}
              disabled={disabled}
              onClose={closeDetails}
              onCreated={updatedTask}
              onOpenModelSettings={onOpenModelSettings}
              renderConversation={renderConversation}
              renderResources={(owner, thread) =>
                renderResources(
                  owner,
                  thread,
                  {
                    ...task,
                    controlDisabled: disabled,
                    displayStatus:
                      task.paused || task.cancelled || finished(task)
                        ? taskStatus(task, t)
                        : t("operations.schedules.enabledGroup"),
                  },
                  revealKey,
                )
              }
            />
          )}
      </ScheduledWorkspace>
    </section>
  );
}
