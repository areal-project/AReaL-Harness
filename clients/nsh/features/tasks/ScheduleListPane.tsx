import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import {
  Activity,
  BookOpen,
  CalendarClock,
  FileSearch,
  GitPullRequest,
  ListChecks,
  Newspaper,
  Plus,
  Search,
  X,
} from "nsh-icon-lucide";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  ScrollArea,
} from "nsh-longbridge";
import {
  displayTaskTitle,
  hasUnreadProgress,
  isOverBudgetTask,
  projectAutomations,
  scheduleTimeZone,
  type NormalizedScheduleTask,
  type ScheduleProjectRef,
  type ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import {
  filterActionableScheduleWarnings,
  isFinishedScheduledTask,
  matchesTaskSearchQuery,
  projectHasActiveSchedules,
} from "../../../client-ts/src/task-center-filter/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { iconClassFor } from "../../ui-kit/design";
import { localizedTaskTemplates } from "./catalog";
import { ScheduleWarningsNotice } from "./ScheduleWarningsNotice";
import {
  formatMomentLabel,
  formatScheduleLabel,
  resolveProjectName,
  schedulesCopy,
} from "./schedulesCopy";

const TEMPLATE_ICONS = [
  GitPullRequest,
  ListChecks,
  Newspaper,
  FileSearch,
  BookOpen,
  Activity,
] as const;

export type ScheduleListPaneProps = {
  split: boolean;
  tasks: readonly NormalizedScheduleTask[];
  projects: readonly ScheduleProjectRef[];
  warnings: readonly ScheduleWarningRecord[];
  selectedTaskId: string;
  locale: SettingsLocale;
  connected: boolean;
  catalogSupported: boolean;
  upgradeShown?: boolean;
  loading: boolean;
  loaded: boolean;
  readOnly: boolean;
  createPending?: boolean;
  resumingProjectId: string;
  nowMs?: number;
  currentProjectId?: string;
  tracking?: boolean;
  onSelectTask: (taskId: string) => void;
  onBeginCreate: (initialObjective?: string) => void;
  onResumeProjectScheduling: (projectId: string) => void;
};

type RowSummary = {
  title: string;
  preview: string;
  cadence: string;
  nextRunDisplay: string;
  unread: boolean;
  dotClass: string;
  mutedNext: boolean;
};

function rowPreviewText(row: NormalizedScheduleTask): string {
  return (row.latestFinding || row.completionSummary || row.latestRun?.summary || "").trim();
}

function rowStatusDotClass(
  row: NormalizedScheduleTask,
  unread: boolean,
  finished: boolean,
): string {
  if (unread) return "size-2 rounded-full bg-ring shrink-0 mt-1.5";
  if (row.completionState === "completed" || finished || row.deletedAt != null) {
    return "size-2 rounded-full bg-muted-foreground shrink-0 mt-1.5";
  }
  if (
    row.paused ||
    row.importBlocked ||
    (Boolean(row.healthState) && row.healthState !== "healthy")
  ) {
    return "size-2 rounded-full bg-warning shrink-0 mt-1.5";
  }
  return "size-2 rounded-full bg-success shrink-0 mt-1.5";
}

function computeRowSummary(
  row: NormalizedScheduleTask,
  locale: SettingsLocale,
  nowMs?: number,
): RowSummary {
  const copy = schedulesCopy(locale);
  const unread = hasUnreadProgress(row);
  const finished =
    Boolean(row.cancelled) ||
    row.completionState === "completed" ||
    isFinishedScheduledTask(row);
  const overBudget = isOverBudgetTask(row);
  const cadence = formatScheduleLabel(row, locale);
  const nextMoment =
    !row.paused && !finished && row.nextRunAt != null
      ? formatMomentLabel(row.nextRunAt, locale, scheduleTimeZone(row), nowMs)
      : "";
  const nextRunDisplay =
    row.deletedAt != null
      ? row.deleteRequested
        ? copy.deleting
        : copy.deleted
      : finished
        ? copy.finishedGroup
        : row.paused
          ? overBudget
            ? copy.pausedOverBudget
            : copy.paused
          : nextMoment || copy.waitingToStart;
  const mutedNext = Boolean(row.paused || finished || row.deletedAt != null);
  return {
    title: displayTaskTitle(row),
    preview: rowPreviewText(row),
    cadence,
    nextRunDisplay,
    unread,
    dotClass: rowStatusDotClass(row, unread, finished),
    mutedNext,
  };
}

function sortUnreadFirst(rows: readonly NormalizedScheduleTask[]): NormalizedScheduleTask[] {
  const unreadRows: NormalizedScheduleTask[] = [];
  const readRows: NormalizedScheduleTask[] = [];
  for (const row of rows) {
    if (hasUnreadProgress(row)) unreadRows.push(row);
    else readRows.push(row);
  }
  return [...unreadRows, ...readRows];
}

/** 自动化列表面板（Option A 单排极简 Master-Detail）：统一标题、单排筛选、行内未读收敛。 */
export function ScheduleListPane(props: ScheduleListPaneProps) {
  const search = signal("");
  const completed = signal(false);
  const local = signal(false);
  const groups = () =>
    projectAutomations(props.tasks, local() ? props.currentProjectId : undefined);
  const previewTemplate = signal<{ title: string; objective: string; index: number } | null>(null);

  const copy = () => schedulesCopy(props.locale);
  const hasTasks = () => props.tasks.length > 0;

  // 搜索输入框独立于列表重绘闭包之外，键入任意字符均不失焦、不重建节点。
  const searchControl = () => {
    if (!hasTasks()) return null;
    const c = copy();
    return (
      <View class={props.split ? "flex-1 min-w-0" : "w-[220px] shrink-0"}>
        <InputGroup size="sm" class="rounded-full bg-surface border-border">
          <InputGroupAddon align="inlineStart">
            <Icon icon={Search} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </InputGroupAddon>
          <Input
            testID="tasks.search"
            accessibilityLabel={c.searchLabel}
            placeholder={c.searchPlaceholder}
            value={search()}
            onChange={(ev) => search.set(ev.value)}
            onKeyPress={(ev) => {
              if (ev.key === "Escape") search.set("");
            }}
          />
          {() =>
            search() ? (
              <InputGroupAddon align="inlineEnd">
                <InputGroupButton
                  iconOnly
                  testID="tasks.search.clear"
                  accessibilityLabel={c.clearSearch}
                  onPress={() => search.set("")}
                >
                  <Icon icon={X} size={13} class={iconClassFor(colorScheme(), "muted")} />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null
          }
        </InputGroup>
      </View>
    );
  };

  const addButton = () => {
    if (props.readOnly) return null;
    const c = copy();
    return (
      <Button
        variant="default"
        size="sm"
        testID="tasks.new"
        accessibilityLabel={c.newLabel}
        disabled={!props.connected || !props.catalogSupported || Boolean(props.createPending)}
        class="rounded-full px-3.5 shrink-0"
        onPress={() => props.onBeginCreate("")}
      >
        <View class="flex-row items-center gap-1">
          <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "inverted")} />
          <Text class="text-[13px] font-medium text-primary-foreground">{c.newShort}</Text>
        </View>
      </Button>
    );
  };

  const headingBlock = () => {
    const c = copy();
    const unreadCount = groups().unread;
    return (
      <View class="flex-row items-baseline gap-2.5 min-w-0">
        <Text
          testID="tasks.list.title"
          class={
            props.split
              ? "text-[19px] font-semibold text-foreground truncate"
              : "text-[20px] font-semibold text-foreground truncate"
          }
        >
          {c.title}
        </Text>
        {unreadCount > 0 ? (
          <Text
            testID="tasks.list.unreadSummary"
            class="text-[12.5px] text-muted-foreground tabular-nums shrink-0"
          >
            {c.unreadUpdates(unreadCount)}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <View testID="tasks.list.pane" class="flex-1 min-w-0 h-full flex-col bg-background">
      {/* Header: full-width inline vs split stacked (mounted stably outside search/filter body) */}
      {() =>
        props.split ? (
          <View testID="tasks.list.header" class="flex-col gap-2.5 px-4 pt-4 pb-3 shrink-0">
            <View class="flex-row items-center justify-between gap-2">
              {headingBlock()}
              {addButton()}
            </View>
            {hasTasks() ? (
              <View class="flex-row items-center gap-2">
                {searchControl()}
              </View>
            ) : null}
          </View>
        ) : (
          <View
            testID="tasks.list.header"
            class="flex-row items-center justify-between gap-3 px-8 pt-6 pb-3 shrink-0"
          >
            {headingBlock()}
            <View class="flex-row items-center gap-2.5 shrink-0">
              {searchControl()}
              {addButton()}
            </View>
          </View>
        )
      }

      {/* Collapsible Warnings Bar */}
      {() => {
        const visibleWarnings = filterActionableScheduleWarnings(
          props.warnings,
          props.projects,
          props.tasks,
        );
        if (!visibleWarnings.length) return null;
        return (
          <View class={props.split ? "px-4 pb-2 shrink-0" : "px-8 pb-3 shrink-0"}>
            <ScheduleWarningsNotice
              warnings={visibleWarnings}
              projects={props.projects}
              locale={props.locale}
            />
          </View>
        );
      }}

      {/* Single Filter Row (strictly <= 1 row: Active | Completed on left, This project toggle pill on right) */}
      {() => {
        if (!hasTasks()) return null;
        const c = copy();
        const model = groups();
        const activeUnread = model.active.some(hasUnreadProgress);
        const completedUnread = model.completed.some(hasUnreadProgress);
        return (
          <View
            testID="tasks.filterBar"
            class={
              props.split
                ? "flex-row items-center justify-between gap-2 px-4 pb-2.5 border-b border-border shrink-0"
                : "flex-row items-center justify-between gap-3 px-8 pb-2.5 border-b border-border shrink-0"
            }
          >
            <View class="flex-row items-center gap-1">
              <Button
                size="xs"
                variant="ghost"
                selected={!completed()}
                testID="tasks.active"
                class={!completed() ? "bg-nav-selected" : ""}
                onPress={() => completed.set(false)}
              >
                <View class="flex-row items-center gap-1.5">
                  {activeUnread ? (
                    <View
                      testID="tasks.active.unreadDot"
                      class="size-1.5 rounded-full bg-ring shrink-0"
                    />
                  ) : null}
                  <Text class="text-[12.5px] font-medium text-foreground">{c.tabActive}</Text>
                  <Text class="text-[11.5px] text-muted-foreground tabular-nums">
                    {String(model.active.length)}
                  </Text>
                </View>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                selected={completed()}
                testID="tasks.completed"
                class={completed() ? "bg-nav-selected" : ""}
                onPress={() => completed.set(true)}
              >
                <View class="flex-row items-center gap-1.5">
                  {completedUnread ? (
                    <View
                      testID="tasks.completed.unreadDot"
                      class="size-1.5 rounded-full bg-ring shrink-0"
                    />
                  ) : null}
                  <Text class="text-[12.5px] font-medium text-foreground">{c.tabCompleted}</Text>
                  <Text class="text-[11.5px] text-muted-foreground tabular-nums">
                    {String(model.completed.length)}
                  </Text>
                </View>
              </Button>
            </View>
            {props.currentProjectId ? (
              <Button
                size="xs"
                variant={local() ? "secondary" : "outline"}
                selected={local()}
                testID="tasks.currentProject"
                class={
                  local()
                    ? "rounded-full px-2.5 border-ring bg-nav-selected shrink-0"
                    : "rounded-full px-2.5 border-border shrink-0"
                }
                onPress={() => local.set(!local())}
              >
                <View class="flex-row items-center gap-1.5">
                  <View
                    class={
                      local()
                        ? "size-1.5 rounded-full bg-ring shrink-0"
                        : "size-1.5 rounded-full border border-muted-foreground shrink-0"
                    }
                  />
                  <Text
                    class={
                      local()
                        ? "text-[12px] font-medium text-foreground"
                        : "text-[12px] text-muted-foreground"
                    }
                  >
                    {c.scopeThisProject}
                  </Text>
                </View>
              </Button>
            ) : null}
          </View>
        );
      }}

      {/* Scrollable Body */}
      <ScrollArea class="flex-1 min-h-0">
        {() => {
          const c = copy();
          const scheme = colorScheme();
          const query = search().trim().toLowerCase();
          const allTasks = props.tasks;

          const model = groups();
          const segment = completed() ? model.completed : model.active;
          const filteredRows = segment.filter((row) => {
            if (!query) return true;
            const scopeName =
              row.scopeKind === "global_internal"
                ? c.globalShort
                : resolveProjectName(row.projectId, props.projects);
            return matchesTaskSearchQuery(
              [
                row.title,
                row.objectivePreview ?? row.objective,
                rowPreviewText(row),
                scopeName,
                formatScheduleLabel(row, props.locale),
              ],
              query,
            );
          });
          const visibleRows = sortUnreadFirst(filteredRows);

          const pausedOwners = props.projects.filter(
            (owner) =>
              owner.scheduling?.suppressed === true && projectHasActiveSchedules(owner, allTasks),
          );

          const showEmptyTemplates =
            !props.readOnly &&
            !props.createPending &&
            props.connected &&
            props.catalogSupported &&
            !props.loading &&
            allTasks.length === 0 &&
            !query;

          const templates = localizedTaskTemplates(props.locale);

          return (
            <View class={props.split ? "flex-col gap-2 px-3 pt-2 pb-6" : "flex-col gap-3 px-8 pt-2 pb-8"}>
              {props.readOnly && !props.upgradeShown ? (
                <View
                  testID="tasks.readonly.notice"
                  class="rounded-lg border border-border bg-surface px-3.5 py-2.5"
                >
                  <Text class="text-[12.5px] text-muted-foreground">{c.readOnlyNotice}</Text>
                </View>
              ) : null}

              {props.connected && !props.catalogSupported && !props.upgradeShown ? (
                <Text testID="tasks.unsupported" class="text-[13px] text-muted-foreground py-2">
                  {c.backendUpdateRequired}
                </Text>
              ) : null}

              {!props.connected ? (
                <Text testID="tasks.disconnected" class="text-[13px] text-muted-foreground py-2">
                  {c.disconnectedCatalog}
                </Text>
              ) : null}

              {/* Actionable-only paused project notices */}
              {pausedOwners.length > 0 ? (
                <View testID="tasks.pausedOwners" class="flex-col gap-2">
                  {pausedOwners.map((owner) => (
                    <View
                      testID={`tasks.projectPaused.${owner.id}`}
                      class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2"
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <View class="size-2 rounded-full bg-warning shrink-0" />
                        <Text class="text-[12.5px] text-foreground truncate flex-1">
                          {`${resolveProjectName(owner.id, props.projects)} · ${c.reasonSuppressed}`}
                        </Text>
                      </View>
                      {!props.readOnly ? (
                        <Button
                          variant="outline"
                          size="xs"
                          testID={`tasks.resumeScheduling.${owner.id}`}
                          disabled={
                            !props.connected ||
                            !props.catalogSupported ||
                            props.resumingProjectId === owner.id
                          }
                          onPress={() => props.onResumeProjectScheduling(owner.id)}
                        >
                          {props.resumingProjectId === owner.id
                            ? c.resumingScheduling
                            : c.resumeScheduling}
                        </Button>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}

              {!allTasks.length && props.loading ? (
                <Text testID="tasks.loading" class="text-[13px] text-muted-foreground py-2">
                  {c.readingCatalog}
                </Text>
              ) : null}

              {/* Full-width 3-column borderless table */}
              {visibleRows.length > 0 && !props.split ? (
                <View testID="tasks.table" class="flex-col w-full">
                  <View class="flex-row items-center gap-4 px-2 pb-2 border-b border-border">
                    <Text class="flex-[1.85] text-[12px] font-medium text-muted-foreground">
                      {c.colTask}
                    </Text>
                    <Text class="flex-[0.95] text-[12px] font-medium text-muted-foreground">
                      {c.colNextRun}
                    </Text>
                    <Text class="flex-[0.85] text-[12px] font-medium text-muted-foreground">
                      {c.colSchedule}
                    </Text>
                  </View>
                  <View class="flex-col w-full">
                    {visibleRows.map((row) => {
                      const facts = computeRowSummary(row, props.locale, props.nowMs);
                      const isSelected = row.id === props.selectedTaskId;
                      return (
                        <View class="w-full border-b border-border">
                          <Button
                            variant="ghost"
                            size="sm"
                            selected={isSelected}
                            disabled={!props.connected}
                            testID={`tasks.row.${row.id}`}
                            accessibilityLabel={facts.title}
                            class="w-full rounded-none px-2 py-3 h-auto justify-start"
                            onPress={() => props.onSelectTask(row.id)}
                          >
                            <View class="w-full flex-row items-center gap-4">
                              <View class="flex-[1.85] min-w-0 flex-row items-start gap-2.5">
                                <View
                                  testID={
                                    facts.unread
                                      ? `tasks.row.unreadDot.${row.id}`
                                      : `tasks.row.statusDot.${row.id}`
                                  }
                                  class={facts.dotClass}
                                />
                                <View class="flex-1 min-w-0 flex-col gap-0.5">
                                  <Text class="text-[13.5px] font-medium text-foreground truncate">
                                    {facts.title}
                                  </Text>
                                  {facts.preview ? (
                                    <Text
                                      testID={`tasks.row.preview.${row.id}`}
                                      class={
                                        facts.unread
                                          ? "text-[12px] text-ring truncate"
                                          : "text-[12px] text-muted-foreground truncate"
                                      }
                                    >
                                      {facts.preview}
                                    </Text>
                                  ) : null}
                                </View>
                              </View>
                              <Text class="flex-[0.95] min-w-0 text-[13px] text-muted-foreground truncate tabular-nums">
                                {facts.nextRunDisplay}
                              </Text>
                              <Text class="flex-[0.85] min-w-0 text-[13px] text-muted-foreground truncate">
                                {facts.cadence}
                              </Text>
                            </View>
                          </Button>
                        </View>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {/* Split mode compact 2-line rail */}
              {visibleRows.length > 0 && props.split ? (
                <View testID="tasks.compactList" class="flex-col gap-1 w-full">
                  {visibleRows.map((row) => {
                    const facts = computeRowSummary(row, props.locale, props.nowMs);
                    const isSelected = row.id === props.selectedTaskId;
                    return (
                      <Button
                        variant="ghost"
                        size="sm"
                        selected={isSelected}
                        disabled={!props.connected}
                        testID={`tasks.row.${row.id}`}
                        accessibilityLabel={facts.title}
                        class={
                          isSelected
                            ? "w-full rounded-lg px-3 py-2.5 h-auto justify-start bg-nav-selected"
                            : "w-full rounded-lg px-3 py-2.5 h-auto justify-start"
                        }
                        onPress={() => props.onSelectTask(row.id)}
                      >
                        <View class="w-full flex-row items-start gap-2.5 min-w-0">
                          <View
                            testID={
                              facts.unread
                                ? `tasks.row.unreadDot.${row.id}`
                                : `tasks.row.statusDot.${row.id}`
                            }
                            class={facts.dotClass}
                          />
                          <View class="flex-1 min-w-0 flex-col gap-0.5">
                            <Text class="text-[13.5px] font-medium text-foreground truncate">
                              {facts.title}
                            </Text>
                            {facts.unread && facts.preview ? (
                              <Text
                                testID={`tasks.row.preview.${row.id}`}
                                class="text-[12px] text-ring truncate"
                              >
                                {facts.preview}
                              </Text>
                            ) : (
                              <Text class="text-[12px] text-muted-foreground truncate tabular-nums">
                                {`${facts.nextRunDisplay} · ${facts.cadence}`}
                              </Text>
                            )}
                          </View>
                        </View>
                      </Button>
                    );
                  })}
                </View>
              ) : null}

              {/* Empty State + 2x3 Template Grid */}
              {showEmptyTemplates ? (
                <View testID="tasks.empty" class="w-full flex-col items-center pt-16 pb-8 gap-6">
                  <View class="flex-col items-center gap-2.5">
                    <Icon icon={CalendarClock} size={32} class={iconClassFor(scheme, "muted")} />
                    <Text class="text-[16px] font-semibold text-foreground">{c.emptyTitle}</Text>
                    <Text class="text-[13px] text-muted-foreground">{c.emptyIntro}</Text>
                  </View>

                  <View testID="tasks.templates" class="w-full max-w-[640px] flex-col gap-3">
                    {[0, 2, 4].map((rowStart) => (
                      <View class="flex-row gap-3 w-full">
                        {templates.slice(rowStart, rowStart + 2).map((tpl, offset) => {
                          const index = rowStart + offset;
                          const TemplateIcon = TEMPLATE_ICONS[index] ?? CalendarClock;
                          return (
                            <View class="flex-1 min-w-0">
                              <Button
                                variant="outline"
                                size="md"
                                testID={`tasks.template.${index}`}
                                accessibilityLabel={tpl.title}
                                class="w-full min-h-[92px] h-auto rounded-xl bg-surface border-border px-4 py-4 justify-start items-start overflow-hidden"
                                onPress={() =>
                                  previewTemplate.set({
                                    title: tpl.title,
                                    objective: tpl.objective,
                                    index,
                                  })
                                }
                              >
                                <View class="flex-1 min-w-0 w-full flex-row items-start gap-3">
                                  <View class="pt-0.5 shrink-0">
                                    <Icon
                                      icon={TemplateIcon}
                                      size={17}
                                      class={iconClassFor(scheme, "muted")}
                                    />
                                  </View>
                                  <View class="flex-1 min-w-0 flex-col gap-1">
                                    <Text class="w-full text-[13.5px] font-semibold text-foreground whitespace-normal text-left">
                                      {tpl.title}
                                    </Text>
                                    <Text class="w-full text-[12.5px] text-muted-foreground leading-[18px] whitespace-normal text-left">
                                      {tpl.objective}
                                    </Text>
                                  </View>
                                </View>
                              </Button>
                            </View>
                          );
                        })}
                      </View>
                    ))}
                  </View>
                </View>
              ) : !visibleRows.length &&
                (props.loaded || ((query || local()) && !props.loading)) ? (
                <Empty testID="tasks.noMatches" class="py-12">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon icon={Search} size={20} class={iconClassFor(scheme, "muted")} />
                    </EmptyMedia>
                    <EmptyTitle>
                      {query || local()
                        ? c.noMatches
                        : allTasks.length
                          ? completed()
                            ? c.emptyCompleted
                            : c.emptyActive
                          : c.emptyTitle}
                    </EmptyTitle>
                    {query || local() ? (
                      <EmptyDescription>
                        <Button
                          variant="outline"
                          size="sm"
                          testID="tasks.filter.reset"
                          onPress={() => {
                            search.set("");
                            local.set(false);
                          }}
                        >
                          {query ? c.clearSearch : c.resetFilters}
                        </Button>
                      </EmptyDescription>
                    ) : null}
                  </EmptyHeader>
                </Empty>
              ) : null}
            </View>
          );
        }}
      </ScrollArea>

      {/* Template Preview Dialog */}
      <Dialog
        open={previewTemplate() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) previewTemplate.set(null);
        }}
      >
        {() => {
          const tpl = previewTemplate();
          if (!tpl) return null;
          const c = copy();
          return (
            <DialogContent testID="tasks.template.dialog" class="max-w-[460px]">
              <DialogHeader>
                <DialogTitle>{tpl.title}</DialogTitle>
                <DialogDescription>{c.templateScheduleSummary}</DialogDescription>
              </DialogHeader>
              <View class="flex-col gap-3 py-2">
                <View class="rounded-lg border border-border bg-surface p-3">
                  <Text class="text-[13px] text-foreground leading-[20px]">{tpl.objective}</Text>
                </View>
                <Text class="text-[12px] text-muted-foreground">{c.templateHint}</Text>
              </View>
              <DialogFooter>
                <Button
                  variant="outline"
                  size="sm"
                  class="rounded-full"
                  onPress={() => previewTemplate.set(null)}
                >
                  {c.cancel}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="tasks.template.confirm"
                  class="rounded-full"
                  onPress={() => {
                    const objective = tpl.objective;
                    previewTemplate.set(null);
                    props.onBeginCreate(objective);
                  }}
                >
                  {c.templateConfirm}
                </Button>
              </DialogFooter>
            </DialogContent>
          );
        }}
      </Dialog>
    </View>
  );
}
