import { projectLabels } from "../projectLabels.js";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  EmptyState,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@areal/ui-web";
import type { Data } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useState, type RefObject } from "react";
import { ownerRows, type OwnerRead, type projectCatalog } from "./catalogProjection.js";
import {
  budgetUsageState,
  displayTaskTitle,
  filterActionableScheduleWarnings,
  finished,
  projectHasActiveSchedules,
  projectLabel,
  taskKey,
  taskStatus,
} from "./taskPresentation.js";
import { scheduledTaskState, describeSchedule, describeMoment } from "../scheduleText.js";
import { scheduledTaskStatus } from "../ScheduledTasks.js";
import { scheduleZone } from "../TaskRunConversations.js";
import { TaskCatalogNotice } from "../TaskCatalogNotice.js";
import { ScheduleWarningsNotice } from "./ScheduleWarningsNotice.js";
import { ListFilter, Plus, Search, X } from "lucide-react";
import { useTaskReadOnly } from "../PlatformReadContext.js";
import { ScheduleTemplates, type CreationViewState } from "./ScheduleCreationView.js";

type StatusFilter = "all" | "enabled" | "paused";

export function TaskList({
  hidden = false,
  split = false,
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
  refresh,
}: {
  hidden?: boolean;
  split?: boolean;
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
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const query = search.trim().toLowerCase();
  const scheduledRows = listed.filter((row) => row.mode === "scheduled");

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
    const usage = budgetUsageState(row.tokensUsed, row.tokenBudget);
    const overBudget = usage.overBudget || usage.exhausted || row.remainingBudget === 0;
    const scheduleLabel = describeSchedule(row, t);
    const cadence =
      row.deletedAt != null
        ? scheduledTaskStatus(row, t)
        : state.kind === "attention"
          ? `${t("operations.schedules.attention")} · ${state.reason}`
          : pausedGroupRow
            ? scheduleLabel
            : state.kind === "finished"
              ? taskStatus(row, t)
              : row.nextRunAt != null
                ? `${describeMoment(row.nextRunAt, t, scheduleZone(row))} · ${scheduleLabel}`
                : taskStatus(row, t);
    const lastRun = row.latestRun ?? row.runs?.at(-1);
    const hasRecord = lastRun?.status || lastRun?.startedAt != null || lastRun?.completedAt != null;
    const isGlobal = row.scopeKind === "global_internal";
    const fullScope = isGlobal
      ? t("operations.schedules.global")
      : owner && !owner.projectless
        ? labels.get(owner.id)
        : undefined;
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

    const nextMoment =
      !row.paused && !isFinished && row.nextRunAt != null
        ? describeMoment(row.nextRunAt, t, scheduleZone(row))
        : "";
    const nextRunDisplay =
      row.deletedAt != null
        ? scheduledTaskStatus(row, t)
        : isFinished
          ? t("operations.schedules.finishedGroup")
          : row.paused
            ? overBudget
              ? t("operations.schedules.pausedOverBudget")
              : t("operations.schedules.paused")
            : nextMoment || taskStatus(row, t);
    const mutedNext = Boolean(row.paused || isFinished || row.deletedAt != null);

    return {
      title: displayTaskTitle(row),
      cadence: scheduleLabel,
      nextRunDisplay,
      mutedNext,
      description,
      fullScope: fullScope ?? "",
      isFinished,
    };
  };

  const visibleRows = scheduledRows.filter((row) => {
    const isFinished = row.cancelled || finished(row);
    if (statusFilter === "enabled" && (row.paused || isFinished)) return false;
    if (statusFilter === "paused" && (!row.paused || isFinished)) return false;
    if (!query) return true;
    const owner = projects.find((project) => project.id === row.projectId);
    const scopeName =
      row.scopeKind === "global_internal"
        ? t("operations.schedules.globalShort")
        : ((owner && !owner.projectless ? labels.get(owner.id) : owner?.name) ?? "");
    const text =
      `${row.title ?? ""} ${row.objectivePreview ?? row.objective ?? ""} ${scopeName} ${describeSchedule(row, t)}`.toLowerCase();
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
    !search &&
    statusFilter === "all";

  const filterControl = scheduledRows.length > 0 && (
    <div className="task-filter-anchor">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-subtle"
              aria-label={t("operations.schedules.filterTasks")}
              title={t("operations.schedules.filterTasks")}
              data-testid="task-list-filter-trigger"
            />
          }
        >
          <ListFilter size={15} aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align={split ? "start" : "end"}>
          <DropdownMenuRadioGroup
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(value as StatusFilter)}
          >
            <DropdownMenuRadioItem value="all">
              {t("operations.schedules.filterAll")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="enabled">
              {t("operations.schedules.filterEnabled")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="paused">
              {t("operations.schedules.filterPaused")}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {statusFilter !== "all" && <span className="task-filter-dot" aria-hidden="true" />}
    </div>
  );

  const searchControl = scheduledRows.length > 0 && (
    <div className="task-list-search-box">
      <InputGroup>
        <InputGroupAddon align="inline-start">
          <Search size={14} aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          size="sm"
          aria-label={t("operations.schedules.search")}
          placeholder={t("operations.schedules.searchShort")}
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
  );

  const addButton = !readOnly && (
    <Button
      ref={newTaskButton}
      variant="default"
      type="button"
      size="sm"
      shape="pill"
      aria-label={t("operations.schedules.newLabel")}
      disabled={!connected || !catalogSupported}
      data-testid="task-list-new-button"
      onClick={() => void beginCreate()}
    >
      <Plus size={15} aria-hidden="true" />
      {t("operations.schedules.newShort")}
    </Button>
  );

  const visibleWarnings = filterActionableScheduleWarnings(warnings, projects, scheduledRows);
  const pausedOwners = projects.filter(
    (owner) =>
      owner.scheduling?.suppressed === true && projectHasActiveSchedules(owner, scheduledRows),
  );
  const erroredOwners = projects.filter((owner) => {
    if (!catalogSupported) return false;
    const read = catalog[owner.id];
    if (
      owner.workspaceAvailable === false &&
      read?.status === "ready" &&
      ["snapshot", "empty"].includes(read.value.coverage.kind) &&
      !read.value.data.length
    ) {
      return false;
    }
    return (
      read?.status === "error" ||
      (read?.status === "ready" && ["partial", "requiresCore"].includes(read.value.coverage.kind))
    );
  });

  return (
    <div
      data-testid="task-center-list"
      data-split={split ? "true" : "false"}
      className="task-center-list"
      hidden={hidden}
    >
      {split ? (
        <header className="task-list-heading task-list-heading-split">
          <div className="task-list-heading-split-top">
            <h1>{t("operations.schedules.title")}</h1>
            {addButton}
          </div>
          {(filterControl || searchControl) && (
            <div className="task-list-heading-split-search">
              {filterControl}
              {searchControl}
            </div>
          )}
        </header>
      ) : (
        <header className="task-list-heading task-list-heading-full">
          <h1>{t("operations.schedules.title")}</h1>
          <div className="task-list-heading-controls">
            {filterControl}
            {searchControl}
            {addButton}
          </div>
        </header>
      )}

      <ScheduleWarningsNotice warnings={visibleWarnings} projects={projects} labels={labels} />

      <div className="task-list-scroll">
        {connected && !catalogSupported && (
          <p role="status">{t("operations.schedules.backendUpdateRequired")}</p>
        )}
        {!connected && <p role="status">{t("operations.schedules.disconnectedCatalog")}</p>}
        {pausedOwners.length > 0 && (
          <section
            className="task-paused-notices"
            data-testid="task-paused-notices"
            aria-label={t("operations.schedules.reasonSuppressed")}
          >
            {pausedOwners.map((owner) => {
              const read = catalog[owner.id];
              return (
                <TaskCatalogNotice
                  key={owner.id}
                  projectName={labels.get(owner.id) ?? projectLabel(owner)}
                  paused
                  onResume={readOnly ? undefined : () => resumeScheduling(owner.id)}
                  disabled={!connected || !catalogSupported || read?.status === "pending"}
                  onUpdate={() => void refresh(false, owner.id)}
                />
              );
            })}
          </section>
        )}
        {erroredOwners.map((owner) => {
          const read = catalog[owner.id];
          return (
            <TaskCatalogNotice
              key={owner.id}
              projectName={labels.get(owner.id) ?? projectLabel(owner)}
              error={
                read?.status === "error"
                  ? read.message || t("operations.schedules.unconfirmedStatus")
                  : t("operations.schedules.unconfirmedStatus")
              }
              disabled={!connected || !catalogSupported}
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

        {visibleRows.length > 0 && !split && (
          <div className="task-table" data-testid="task-list-table">
            <div className="task-table-head" aria-hidden="true">
              <span>{t("operations.schedules.colTask")}</span>
              <span>{t("operations.schedules.colNextRun")}</span>
              <span>{t("operations.schedules.colSchedule")}</span>
            </div>
            <div className="task-table-body">
              {visibleRows.map((row) => {
                const facts = rowFacts(row);
                const key = taskKey(row);
                const isSelected = key === selected;
                return (
                  <div
                    key={key}
                    className="task-table-row"
                    data-selected={isSelected ? "true" : "false"}
                  >
                    <Button
                      type="button"
                      variant="row"
                      size="none"
                      data-task-id={row.id}
                      aria-label={t("operations.schedules.openLabel", {
                        title: facts.title,
                      })}
                      aria-description={facts.description}
                      aria-pressed={isSelected}
                      aria-current={isSelected ? "true" : undefined}
                      disabled={!connected}
                      onClick={(event) => onSelect(key, event.currentTarget)}
                    >
                      <span className="task-table-row-grid">
                        <span className="task-table-title">{facts.title}</span>
                        <span
                          className="task-table-cell"
                          data-muted={facts.mutedNext ? "true" : undefined}
                        >
                          {facts.nextRunDisplay}
                        </span>
                        <span className="task-table-cell">{facts.cadence}</span>
                      </span>
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {visibleRows.length > 0 && split && (
          <div className="task-compact-list" data-testid="task-list-compact">
            {visibleRows.map((row) => {
              const facts = rowFacts(row);
              const key = taskKey(row);
              const isSelected = key === selected;
              return (
                <div
                  key={key}
                  className="task-compact-row"
                  data-selected={isSelected ? "true" : "false"}
                >
                  <Button
                    type="button"
                    variant="row"
                    size="none"
                    data-task-id={row.id}
                    aria-label={t("operations.schedules.openLabel", {
                      title: facts.title,
                    })}
                    aria-description={facts.description}
                    aria-pressed={isSelected}
                    aria-current={isSelected ? "true" : undefined}
                    disabled={!connected}
                    onClick={(event) => onSelect(key, event.currentTarget)}
                  >
                    <span className="task-compact-row-inner">
                      <span className="task-compact-title">{facts.title}</span>
                      <span className="task-compact-sub">
                        {facts.nextRunDisplay} · {facts.cadence}
                      </span>
                    </span>
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        {showTemplates ? (
          <ScheduleTemplates
            title={
              fresh ? t("operations.schedules.catalogEmpty") : t("operations.schedules.newTitle")
            }
            beginCreate={beginCreate}
          />
        ) : (
          !visibleRows.length &&
          (fresh || ((search || statusFilter !== "all") && !loading)) && (
            <EmptyState
              icon={<Search size={24} aria-hidden="true" />}
              title={
                moreAvailable
                  ? t("operations.schedules.moreNoMatches")
                  : listed.length || search || statusFilter !== "all"
                    ? t("operations.schedules.noMatches")
                    : t("operations.schedules.catalogEmpty")
              }
              action={
                search || statusFilter !== "all" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("all");
                    }}
                  >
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
