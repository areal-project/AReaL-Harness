import type { Data } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { Button } from "../components/ui/button.js";
import { useState, type RefObject } from "react";
import { ownerRows, type OwnerRead, type projectCatalog } from "./catalogProjection.js";
import { projectLabel, taskKey, finished, taskStatus } from "./taskPresentation.js";
import { scheduledTaskState, describeSchedule, describeMoment } from "../scheduleText.js";
import { ScheduledWorkspace, scheduledTaskStatus } from "../ScheduledTasks.js";
import { scheduleZone } from "../TaskRunConversations.js";
import { TaskCatalogNotice } from "../TaskCatalogNotice.js";
import { Input, DelayedVisible } from "@areal/ui";
import { Plus, Search } from "lucide-react";

export function TaskList({
  hidden,
  newTaskButton,
  connected,
  creating,
  beginCreate,
  pending,
  busy,
  error,
  onCheckAdmission,
  projects,
  projection,
  catalog,
  selected,
  onSelect,
  refresh,
}: {
  hidden: boolean;
  newTaskButton: RefObject<HTMLButtonElement | null>;
  connected: boolean;
  creating: boolean;
  beginCreate: () => Promise<void>;
  pending: Data[];
  busy: boolean;
  error: string;
  onCheckAdmission: () => void;
  projects: Data[];
  projection: ReturnType<typeof projectCatalog>;
  catalog: Record<string, OwnerRead>;
  selected: string;
  onSelect: (key: string) => void;
  refresh: (more?: boolean, owner?: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const { listed, catalogSupported, initialLoading, fresh, loading, moreAvailable } = projection;
  const [searching, setSearching] = useState(false),
    [search, setSearch] = useState("");
  const visibleRows = listed.filter(
    (row) =>
      row.mode === "scheduled" &&
      (row.objectivePreview ?? row.objective).toLowerCase().includes(search.toLowerCase()),
  );
  const rowDescription = (row: Data) => {
    const cached =
      ownerRows(catalog[row.projectId])?.source === "published" ||
      !connected ||
      catalog[row.projectId]?.status === "error";
    const state = scheduledTaskState(
      row,
      projects.find((owner) => owner.id === row.projectId),
      t,
    );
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
    return cached ? `${text} · ${t("operations.schedules.cached")}` : text;
  };
  return (
    <div data-testid="task-center-list" className="task-center-list" hidden={hidden}>
      <header className="task-list-heading">
        <h1>{t("operations.schedules.title")}</h1>
        <Button
          unstyled
          data-slot={undefined}
          type="submit"
          aria-label={t("operations.schedules.search")}
          onClick={() => setSearching(!searching)}
        >
          <Search size={16} />
        </Button>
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
      <Button
        ref={newTaskButton}
        type="button"
        variant="row"
        size="lg"
        active={creating}
        className="w-full shrink-0"
        aria-label={t("operations.schedules.newLabel")}
        aria-pressed={creating}
        disabled={!connected}
        onClick={() => void beginCreate()}
      >
        <Plus size={18} />
        {t("operations.schedules.newLabel")}
      </Button>

      <div className="task-list-subheading">
        <span>{t("operations.schedules.catalog")}</span>
      </div>
      <div className="task-list-scroll">
        {pending.length > 0 && (
          <div>
            <p role="alert">{t("operations.admissionUnknown")}</p>
            {pending.some((entry: Data) => entry.method === "areal/task/runNow") && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!connected || busy}
                onClick={onCheckAdmission}
              >
                {t("operations.checkAdmission")}
              </Button>
            )}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {connected && !catalogSupported && (
          <p role="status">{t("operations.schedules.backendUpdateRequired")}</p>
        )}
        {!connected && <p role="status">{t("operations.schedules.disconnectedCatalog")}</p>}
        {projects.map((owner) => {
          const read = catalog[owner.id];
          const relevant =
            (read?.status === "error" && read.explicit) ||
            Boolean(owner.state?.connected) ||
            Boolean(owner.hasTaskHistory) ||
            Boolean(ownerRows(read)?.data.length) ||
            Object.values<Data>(owner.state?.tasks ?? {}).some(
              (entry) => entry.mode === "scheduled",
            );
          return (
            <TaskCatalogNotice
              key={owner.id}
              projectName={projectLabel(owner)}
              error={
                catalogSupported && read?.status === "error" && relevant
                  ? read.message || t("operations.schedules.readFailed")
                  : undefined
              }
              disabled={!connected || !catalogSupported || read?.status === "pending"}
              onUpdate={() => void refresh(false, owner.id)}
            />
          );
        })}
        {!listed.length && (
          <DelayedVisible active={initialLoading}>
            <p role="status">{t("operations.schedules.readingCatalog")}</p>
          </DelayedVisible>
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
                    onClick={() => onSelect(taskKey(row))}
                  />
                ))}
              </ScheduledWorkspace.Group>
            )
          );
        })}
        {fresh && !visibleRows.length && (
          <p>
            {moreAvailable
              ? t("operations.schedules.moreNoMatches")
              : listed.length || search
                ? t("operations.schedules.noMatches")
                : t("operations.schedules.catalogEmpty")}
          </p>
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
