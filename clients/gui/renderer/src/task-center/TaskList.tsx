import { projectLabels } from "../projectLabels.js";
import {
  Button,
  EmptyState,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Switch,
  TitleTooltip,
} from "@areal/ui-web";
import type { Data } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useState, type RefObject } from "react";
import { ownerRows, type OwnerRead, type projectCatalog } from "./catalogProjection.js";
import {
  projectLabel,
  taskKey,
  finished,
  taskStatus,
  formatRunStatus,
} from "./taskPresentation.js";
import { scheduledTaskState, describeSchedule, describeMoment } from "../scheduleText.js";
import { ScheduledWorkspace, scheduledTaskStatus } from "../ScheduledTasks.js";
import { scheduleZone } from "../TaskRunConversations.js";
import { TaskCatalogNotice } from "../TaskCatalogNotice.js";
import { ScheduleWarningsNotice } from "./ScheduleWarningsNotice.js";
import { Clock, Folder, Globe, Play, Plus, Search, X } from "lucide-react";
import { useTaskReadOnly } from "../PlatformReadContext.js";
import { ScheduleTemplates, type CreationViewState } from "./ScheduleCreationView.js";

const ACTIVE_RUN_STATUSES = [
  "pending",
  "held",
  "running",
  "dispatching",
  "cancelling",
  "unknown_live",
];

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
  warnings = [],
  selected,
  onSelect,
  onTogglePause,
  onRunNow,
  busyTaskId,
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
  warnings?: Data[];
  selected: string;
  onSelect: (key: string, button: HTMLButtonElement) => void;
  onTogglePause?: (task: Data) => void;
  onRunNow?: (task: Data) => void;
  busyTaskId?: string;
  refresh: (more?: boolean, owner?: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const readOnly = useTaskReadOnly();
  const { listed, catalogSupported, initialLoading, fresh, loading, moreAvailable } = projection;
  const labels = projectLabels(
    projects.filter((owner) => !owner.projectless),
    t,
    projectTitles,
  );
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const scheduledRows = listed.filter((row) => row.mode === "scheduled");
  const visibleRows = scheduledRows.filter((row) => {
    if (!query) return true;
    const text = `${row.title ?? ""} ${row.objectivePreview ?? row.objective ?? ""}`.toLowerCase();
    return text.includes(query);
  });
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
    !loading &&
    !moreAvailable &&
    !listed.length &&
    !search;

  const rowFacts = (row: Data) => {
    const owner = projects.find((project) => project.id === row.projectId);
    const read = catalog[row.projectId];
    const published =
      ownerRows(read)?.source === "published" ||
      (owner?.state?.connected === false && read?.status !== "error");
    const cached = (!row.scopeKind && published) || !connected || read?.status === "error";
    const state = scheduledTaskState(row, owner, t);
    const isFinished = row.cancelled || finished(row);
    const pausedGroupRow = row.paused && !isFinished;
    const cadence =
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
    const isGlobal = row.scopeKind === "global_internal";
    const fullScope = isGlobal
      ? t("operations.schedules.global")
      : owner && !owner.projectless
        ? labels.get(owner.id)
        : undefined;
    const shortScope = isGlobal ? t("operations.schedules.globalShort") : fullScope;
    const needsAttention =
      row.importBlocked ||
      (row.healthState && row.healthState !== "healthy") ||
      state.kind === "attention";
    const workspaceMissing =
      (row.executionWorkspaceAvailable ?? owner?.workspaceAvailable) === false;
    const description = [
      fullScope,
      row.importBlocked || (row.healthState && row.healthState !== "healthy")
        ? t("operations.schedules.attention")
        : null,
      workspaceMissing ? t("operations.schedules.workspaceMissing") : cadence,
      cached && (hasRecord || published) && t("operations.schedules.cached"),
    ]
      .filter(Boolean)
      .join(" · ");
    const hasActiveRun = (Array.isArray(row.runs) ? row.runs : []).some((run: Data) =>
      ACTIVE_RUN_STATUSES.includes(run.status),
    );
    const statusBadge = needsAttention
      ? {
          label: workspaceMissing
            ? t("operations.schedules.workspaceMissing")
            : t("operations.schedules.attention"),
          tone: "warning" as const,
        }
      : lastRun?.status
        ? formatRunStatus(lastRun.status, t)
        : null;
    return {
      state,
      isFinished,
      isGlobal,
      shortScope,
      cadence: describeSchedule(row, t),
      nextMoment:
        !row.paused && !isFinished && row.nextRunAt != null
          ? describeMoment(row.nextRunAt, t, scheduleZone(row))
          : "",
      cached: cached && (hasRecord || published),
      description,
      statusBadge,
      hasActiveRun,
    };
  };

  return (
    <div data-testid="task-center-list" className="task-center-list" hidden={hidden}>
      <header className="task-list-heading">
        <div className="task-list-heading-title">
          <h1>{t("operations.schedules.title")}</h1>
          {scheduledRows.length > 0 && (
            <span className="task-list-total-count" aria-hidden="true">
              {scheduledRows.length}
            </span>
          )}
        </div>
        <div className="task-list-heading-controls">
          {scheduledRows.length > 0 && (
            <div className="task-list-search-box">
              <InputGroup>
                <InputGroupAddon align="inline-start">
                  <Search size={14} aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  size="sm"
                  aria-label={t("operations.schedules.search")}
                  placeholder={t("operations.schedules.search")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setSearch("");
                  }}
                />
                {search && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      aria-label={t("operations.schedules.clearSearch")}
                      onClick={() => setSearch("")}
                    >
                      <X size={13} aria-hidden="true" />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </div>
          )}
          {!readOnly && (
            <Button
              ref={newTaskButton}
              variant="default"
              type="button"
              size="sm"
              shape="pill"
              disabled={!connected || !catalogSupported}
              onClick={() => void beginCreate()}
            >
              <Plus size={15} aria-hidden="true" />
              {t("operations.schedules.newLabel")}
            </Button>
          )}
        </div>
      </header>
      <ScheduleWarningsNotice warnings={warnings} projects={projects} />
      <div className="task-list-scroll">
        {connected && !catalogSupported && (
          <p role="status">{t("operations.schedules.backendUpdateRequired")}</p>
        )}
        {!connected && <p role="status">{t("operations.schedules.disconnectedCatalog")}</p>}
        {projects.map((owner) => {
          const read = catalog[owner.id];
          if (
            owner.workspaceAvailable === false &&
            read?.status === "ready" &&
            ["snapshot", "empty"].includes(read.value.coverage.kind) &&
            !read.value.data.length
          )
            return null;
          return (
            <TaskCatalogNotice
              key={owner.id}
              projectName={labels.get(owner.id) ?? projectLabel(owner)}
              paused={owner.scheduling?.suppressed === true}
              onResume={readOnly ? undefined : () => resumeScheduling(owner.id)}
              error={
                !catalogSupported
                  ? undefined
                  : read?.status === "error"
                    ? read.message || t("operations.schedules.unconfirmedStatus")
                    : read?.status === "ready" &&
                        ["partial", "requiresCore"].includes(read.value.coverage.kind)
                      ? t("operations.schedules.unconfirmedStatus")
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
        {connected && catalogSupported && incompleteRead && !initialLoading && (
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
              <ScheduledWorkspace.Group key={label} label={label} count={rows.length}>
                {rows.map((row) => {
                  const facts = rowFacts(row);
                  const displayTitle = row.title ?? row.objectivePreview ?? row.objective;
                  const rowBusy = busyTaskId === row.id;
                  const showControls = !readOnly && !facts.isFinished && !row.deleteRequested;
                  const canRunNow =
                    connected &&
                    !rowBusy &&
                    !facts.hasActiveRun &&
                    !row.importBlocked &&
                    row.remainingBudget !== 0;
                  return (
                    <ScheduledWorkspace.Item
                      key={taskKey(row)}
                      data-task-id={row.id}
                      aria-label={t("operations.schedules.openLabel", {
                        title: row.objectivePreview ?? row.objective,
                      })}
                      aria-pressed={taskKey(row) === selected}
                      disabled={!connected}
                      state={facts.state.kind}
                      title={displayTitle}
                      description={facts.description}
                      chevron
                      meta={
                        <>
                          {facts.shortScope && (
                            <span className="task-meta-pill">
                              {facts.isGlobal ? (
                                <Globe size={11} aria-hidden="true" />
                              ) : (
                                <Folder size={11} aria-hidden="true" />
                              )}
                              <span>{facts.shortScope}</span>
                            </span>
                          )}
                          <span className="task-meta-cadence">
                            <Clock size={12} aria-hidden="true" />
                            <span>
                              {facts.nextMoment
                                ? `${facts.cadence} · ${t("operations.schedules.nextShort", { time: facts.nextMoment })}`
                                : facts.cadence}
                            </span>
                          </span>
                          {facts.statusBadge && (
                            <span className="task-status-pill" data-tone={facts.statusBadge.tone}>
                              <span className="task-status-dot" aria-hidden="true" />
                              <span>{facts.statusBadge.label}</span>
                            </span>
                          )}
                          {facts.cached && (
                            <span className="task-meta-cached">
                              {t("operations.schedules.cached")}
                            </span>
                          )}
                        </>
                      }
                      actions={
                        showControls && (onRunNow || onTogglePause) ? (
                          <>
                            {onRunNow && (
                              <TitleTooltip title={t("operations.runNow")}>
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost-subtle"
                                  disabled={!canRunNow}
                                  aria-label={t("operations.schedules.runNowLabel", {
                                    title: displayTitle,
                                  })}
                                  data-testid={`task-quick-run-${row.id}`}
                                  onClick={() => onRunNow(row)}
                                >
                                  <Play size={14} aria-hidden="true" />
                                </Button>
                              </TitleTooltip>
                            )}
                            {onTogglePause && (
                              <TitleTooltip
                                title={t(
                                  row.paused
                                    ? "operations.schedules.enable"
                                    : "operations.schedules.pause",
                                )}
                              >
                                <Switch
                                  size="sm"
                                  checked={!row.paused}
                                  disabled={!connected || rowBusy}
                                  aria-label={t("operations.schedules.toggleLabel", {
                                    title: displayTitle,
                                  })}
                                  data-testid={`task-quick-toggle-${row.id}`}
                                  onCheckedChange={() => onTogglePause(row)}
                                />
                              </TitleTooltip>
                            )}
                          </>
                        ) : undefined
                      }
                      onClick={(event) => onSelect(taskKey(row), event.currentTarget)}
                    />
                  );
                })}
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
            <EmptyState
              icon={<Search size={24} aria-hidden="true" />}
              title={
                moreAvailable
                  ? t("operations.schedules.moreNoMatches")
                  : listed.length || search
                    ? t("operations.schedules.noMatches")
                    : t("operations.schedules.catalogEmpty")
              }
              action={
                search ? (
                  <Button variant="outline" size="sm" onClick={() => setSearch("")}>
                    {t("operations.schedules.clearSearch")}
                  </Button>
                ) : undefined
              }
            />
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
