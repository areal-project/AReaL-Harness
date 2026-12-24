import { projectLabels } from "../projectLabels.js";
import { Button, Disclosure, Input } from "@areal/ui-web";
import type { Data } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useState, type RefObject } from "react";
import { ownerRows, type OwnerRead, type projectCatalog } from "./catalogProjection.js";
import { projectLabel, taskKey, finished, taskStatus } from "./taskPresentation.js";
import { scheduledTaskState, describeSchedule, describeMoment } from "../scheduleText.js";
import { ScheduledWorkspace, scheduledTaskStatus } from "../ScheduledTasks.js";
import { scheduleZone } from "../TaskRunConversations.js";
import { TaskCatalogNotice } from "../TaskCatalogNotice.js";
import { Plus, Search } from "lucide-react";
import { useTaskReadOnly } from "../PlatformReadContext.js";
import { ScheduleTemplates, type CreationViewState } from "./ScheduleCreationView.js";

export function TaskList({
  hidden,
  newTaskButton,
  connected,
  beginCreate,
  resumeScheduling,
  projects,
  projectTitles,
  projection,
  catalog,
  selected,
  onSelect,
  refresh,
}: {
  hidden: boolean;
  newTaskButton: RefObject<HTMLButtonElement | null>;
  connected: boolean;
  beginCreate: CreationViewState["beginCreate"];
  resumeScheduling: (projectId: string) => Promise<void>;
  projects: Data[];
  projectTitles?: Parameters<typeof projectLabels>[2];
  projection: ReturnType<typeof projectCatalog>;
  catalog: Record<string, OwnerRead>;
  selected: string;
  onSelect: (key: string, button: HTMLButtonElement) => void;
  refresh: (more?: boolean, owner?: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const readOnly = useTaskReadOnly();
  const { listed, catalogSupported, initialLoading, fresh, loading, moreAvailable } = projection;
  const unavailable = (p: Data) => p.state?.connected === false || !!p.scheduling?.activationError;
  const disconnected = projects.filter(unavailable);
  const incomplete = disconnected.length > 0;
  const labels = projectLabels(
    projects.filter((owner) => !owner.projectless),
    t,
    projectTitles,
  );
  const [searching, setSearching] = useState(false),
    [search, setSearch] = useState("");
  const visibleRows = listed.filter(
    (row) =>
      row.mode === "scheduled" &&
      (row.objectivePreview ?? row.objective).toLowerCase().includes(search.toLowerCase()),
  );
  const incompleteRead = projects.some(({ id }) => {
    const read = catalog[id];
    return (
      read?.status === "error" ||
      (read?.status === "ready" && ["partial", "requiresCore"].includes(read.value.coverage.kind))
    );
  });
  const showTemplates =
    !incompleteRead &&
    !readOnly &&
    connected &&
    catalogSupported &&
    (!incomplete ||
      (!projects.some((p) => unavailable(p) && p.hasTaskHistory) &&
        projects.some((p) => p.state?.connected && !p.scheduling?.activationError))) &&
    !loading &&
    !moreAvailable &&
    !listed.length &&
    !search;
  const rowDescription = (row: Data) => {
    const owner = projects.find((project) => project.id === row.projectId);
    const cached =
      ownerRows(catalog[row.projectId])?.source === "published" ||
      owner?.state?.connected === false ||
      !connected ||
      catalog[row.projectId]?.status === "error";
    const state = scheduledTaskState(row, owner, t);
    const pausedGroupRow = row.paused && !row.cancelled && !finished(row);
    const text =
      row.deletedAt != null
        ? scheduledTaskStatus(row, t)
        : state.kind === "attention"
          ? `${t("operations.schedules.attention")} · ${state.reason}`
          : pausedGroupRow
            ? describeSchedule(row, t)
            : state.kind === "finished"
              ? taskStatus(row, t)
              : row.nextRunAt != null
                ? `${describeMoment(row.nextRunAt, t, scheduleZone(row))} · ${describeSchedule(row, t)}`
                : taskStatus(row, t);
    const lastRun = row.latestRun ?? row.runs?.at(-1);
    const hasRecord = lastRun?.status || lastRun?.startedAt != null || lastRun?.completedAt != null;
    return [
      owner && !owner.projectless && labels.get(owner.id),
      text,
      cached && hasRecord && t("operations.schedules.cached"),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <div data-testid="task-center-list" className="task-center-list" hidden={hidden}>
      <header className="task-list-heading">
        <h1>{t("operations.schedules.title")}</h1>
        <Button
          variant="ghost-subtle"
          size="icon"
          type="button"
          aria-expanded={searching}
          aria-label={t("operations.schedules.search")}
          onClick={() => {
            setSearching(!searching);
            setSearch("");
          }}
        >
          <Search size={16} />
        </Button>
        {!readOnly && (
          <Button
            ref={newTaskButton}
            type="button"
            size="sm"
            disabled={!connected}
            onClick={() => void beginCreate()}
          >
            <Plus size={16} />
            {t("operations.schedules.newLabel")}
          </Button>
        )}
      </header>
      {searching && (
        <Input
          size="sm"
          autoFocus
          aria-label={t("operations.schedules.search")}
          placeholder={t("operations.schedules.search")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setSearching(false);
              setSearch("");
            }
          }}
        />
      )}
      <div className="task-list-scroll">
        {connected && !catalogSupported && (
          <p role="status">{t("operations.schedules.backendUpdateRequired")}</p>
        )}
        {connected && incomplete && (
          <Disclosure variant="text-action" title={t("operations.schedules.disconnectedProjects")}>
            <ul>
              {disconnected.map((owner) => (
                <li key={owner.id}>
                  {owner.projectless ? t("common.conversation.projectless") : labels.get(owner.id)}
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
        {!connected && <p role="status">{t("operations.schedules.disconnectedCatalog")}</p>}
        {projects.map((owner) => {
          const read = catalog[owner.id];
          return (
            <TaskCatalogNotice
              key={owner.id}
              projectName={labels.get(owner.id) ?? projectLabel(owner)}
              paused={owner.scheduling?.suppressed === true}
              onResume={readOnly ? undefined : () => resumeScheduling(owner.id)}
              error={
                catalogSupported &&
                read?.status === "error" &&
                (read.explicit || (owner.state?.connected && !owner.scheduling?.activationError))
                  ? read.message || t("operations.schedules.readFailed")
                  : undefined
              }
              disabled={!connected || !catalogSupported || read?.status === "pending"}
              onUpdate={() => void refresh(false, owner.id)}
            />
          );
        })}
        {!listed.length && initialLoading && (
          <p role="status">{t("operations.schedules.readingCatalog")}</p>
        )}
        {connected && catalogSupported && (incompleteRead || incomplete) && !initialLoading && (
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void refresh()}>
            {t("operations.schedules.retryCatalog")}
          </Button>
        )}
        {(
          [
            [
              t("operations.schedules.enabledGroup"),
              (row: Data) => !row.paused && !row.cancelled && !finished(row),
            ],
            [
              t("operations.schedules.pausedGroup"),
              (row: Data) => row.paused && !row.cancelled && !finished(row),
            ],
            [
              t("operations.schedules.finishedGroup"),
              (row: Data) => row.cancelled || finished(row),
            ],
          ] as const
        ).map(([label, matches]) => {
          const rows = visibleRows.filter(matches);
          return (
            rows.length > 0 && (
              <ScheduledWorkspace.Group key={label} label={label}>
                {rows.map((row) => (
                  <ScheduledWorkspace.Item
                    key={taskKey(row)}
                    data-task-id={row.id}
                    aria-label={t("operations.schedules.openLabel", {
                      title: row.objectivePreview ?? row.objective,
                    })}
                    aria-pressed={taskKey(row) === selected}
                    disabled={!connected}
                    title={row.objectivePreview ?? row.objective}
                    description={rowDescription(row)}
                    onClick={(event) => onSelect(taskKey(row), event.currentTarget)}
                  />
                ))}
              </ScheduledWorkspace.Group>
            )
          );
        })}
        {showTemplates ? (
          <ScheduleTemplates
            title={
              fresh ? t("operations.schedules.catalogEmpty") : t("operations.schedules.newTitle")
            }
            beginCreate={beginCreate}
          />
        ) : (
          !visibleRows.length &&
          (fresh || (search && !loading)) && (
            <p>
              {moreAvailable
                ? t("operations.schedules.moreNoMatches")
                : listed.length || search
                  ? t("operations.schedules.noMatches")
                  : t("operations.schedules.catalogEmpty")}
            </p>
          )
        )}
        {moreAvailable && (
          <Button
            variant="ghost"
            disabled={!connected || loading}
            onClick={() => void refresh(true)}
          >
            {t("operations.schedules.showMore")}
          </Button>
        )}
      </div>
    </div>
  );
}
