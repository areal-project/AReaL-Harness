import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import {
  Activity,
  BookOpen,
  CalendarClock,
  FileSearch,
  GitPullRequest,
  ListChecks,
  ListFilter,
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
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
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
  displayTaskTitle, projectAutomations, hasUnreadProgress,
  isOverBudgetTask,
  scheduleTimeZone,
  type NormalizedScheduleTask,
  type ScheduleProjectRef,
  type ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import {
  filterActionableScheduleWarnings,
  isFinishedScheduledTask,
  matchesTaskSearchQuery,
  matchesTaskStatusFilter,
  projectHasActiveSchedules,
  type TaskStatusFilter,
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
  cadence: string;
  nextRunDisplay: string;
  mutedNext: boolean;
};

function computeRowSummary(
  row: NormalizedScheduleTask,
  locale: SettingsLocale,
  nowMs?: number,
): RowSummary {
  const copy = schedulesCopy(locale);
  const finished = Boolean(row.cancelled) || isFinishedScheduledTask(row);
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
    title: (hasUnreadProgress(row) ? "● " : "") + displayTaskTitle(row),
    cadence,
    nextRunDisplay: row.completionState === "completed" ? copy.finishedGroup : nextRunDisplay,
    mutedNext,
  };
}

/** 左侧定时任务列表面板：全宽 3 列无框表 vs 分栏 2 行紧凑轨道 + 空态 2×3 模板网格，1:1 对齐 Electron TaskList。 */
export function ScheduleListPane(props: ScheduleListPaneProps) {
  const search = signal("");
  const inbox = signal(false);
  const completed = signal(false);
  const local = signal(false);
  const zh = props.locale === "zh-CN";
  const groups = () => projectAutomations(props.tasks, local() ? props.currentProjectId : undefined);
  const statusFilter = signal<TaskStatusFilter>("all");
  const previewTemplate = signal<{ title: string; objective: string; index: number } | null>(null);

  const copy = () => schedulesCopy(props.locale);
  const hasTasks = () => props.tasks.length > 0;

  const filterControl = () => {
    if (!hasTasks()) return null;
    const c = copy();
    return (
      <View class="relative shrink-0">
        <DropdownMenu
          align={props.split ? "start" : "end"}
          size="sm"
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              testID="tasks.list.filter"
              accessibilityLabel={c.filterTasks}
            >
              <Icon icon={ListFilter} size={15} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          }
        >
          <DropdownMenuRadioGroup
            value={statusFilter()}
            onChange={(ev) => statusFilter.set(ev.value as TaskStatusFilter)}
          >
            <DropdownMenuRadioItem testID="tasks.filter.all" value="all">
              {c.filterAll}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem testID="tasks.filter.enabled" value="enabled">
              {c.filterEnabled}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem testID="tasks.filter.paused" value="paused">
              {c.filterPaused}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenu>
        {() =>
          statusFilter() !== "all" ? (
            <View
              testID="tasks.list.filter.activeDot"
              class="absolute top-1 right-1 size-1.5 rounded-full bg-ring pointer-events-none"
            />
          ) : null
        }
      </View>
    );
  };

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

  return (
    <View testID="tasks.list.pane" class="flex-1 min-w-0 h-full flex-col bg-background">
      {/* Header: full-width inline vs split stacked (mounted stably outside search/filter body) */}
      {() =>
        props.split ? (
          <View testID="tasks.list.header" class="flex-col gap-2.5 px-4 pt-4 pb-3 shrink-0">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-[19px] font-semibold text-foreground">{copy().title}</Text>
              {addButton()}
            </View>
            {hasTasks() ? (
              <View class="flex-row items-center gap-2">
                {filterControl()}
                {searchControl()}
              </View>
            ) : null}
          </View>
        ) : (
          <View
            testID="tasks.list.header"
            class="flex-row items-center justify-between gap-3 px-8 pt-6 pb-3 shrink-0"
          >
            <Text class="text-[20px] font-semibold text-foreground">{copy().title}</Text>
            <View class="flex-row items-center gap-2.5">
              {filterControl()}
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

      {() => props.tracking ? (
        <View class="flex-col gap-2 px-4 pb-3">
          <View class="flex-row items-center gap-1">
            <Button size="xs" variant="ghost" selected={inbox()} testID="tasks.inbox" onPress={() => inbox.set(true)}>
              {(zh ? "待阅进展" : "Inbox") + " " + groups().inbox.length}
            </Button>
            <Button size="xs" variant="ghost" selected={!inbox()} testID="tasks.rules" onPress={() => inbox.set(false)}>
              {zh ? "规则库" : "Rules"}
            </Button>
          </View>
          <View class="flex-row items-center gap-1">
            {!inbox() ? <>
              <Button size="xs" variant="ghost" selected={!completed()} testID="tasks.active" onPress={() => completed.set(false)}>
                {zh ? "进行中" : "Active"}
              </Button>
              <Button size="xs" variant="ghost" selected={completed()} testID="tasks.completed" onPress={() => completed.set(true)}>
                {zh ? "已完成" : "Completed"}
              </Button>
            </> : null}
            {props.currentProjectId ? <Button size="xs" variant="ghost" selected={local()} testID="tasks.currentProject" onPress={() => local.set(!local())}>
              {zh ? "当前项目" : "This project"}
            </Button> : null}
          </View>
        </View>
      ) : null}
      {/* Scrollable Body */}
      <ScrollArea class="flex-1 min-h-0">
        {() => {
          const c = copy();
          const scheme = colorScheme();
          const query = search().trim().toLowerCase();
          const filter = statusFilter();
          const allTasks = props.tasks;

          const model = groups();
          const segment = !props.tracking ? allTasks : inbox() ? model.inbox : completed() ? model.completed : model.active;
          const visibleRows = segment.filter((row) => {
            if (!matchesTaskStatusFilter(row, filter)) return false;
            if (!query) return true;
            const scopeName =
              row.scopeKind === "global_internal"
                ? c.globalShort
                : resolveProjectName(row.projectId, props.projects);
            return matchesTaskSearchQuery(
              [
                row.title,
                row.objectivePreview ?? row.objective,
                scopeName,
                formatScheduleLabel(row, props.locale),
              ],
              query,
            );
          });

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
            !inbox() && allTasks.length === 0 &&
            !query &&
            filter === "all";

          const templates = localizedTaskTemplates(props.locale);

          return (
            <View class={props.split ? "flex-col gap-2 px-3 pb-6" : "flex-col gap-3 px-8 pb-8"}>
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
                      {inbox() ? (zh ? "最新进展" : "Latest progress") : c.colSchedule}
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
                            class="w-full rounded-none px-2 py-3.5 h-auto justify-start"
                            onPress={() => props.onSelectTask(row.id)}
                          >
                            <View class="w-full flex-row items-center gap-4">
                              <Text class="flex-[1.85] min-w-0 text-[13.5px] font-medium text-foreground truncate">
                                {facts.title}
                              </Text>
                              <Text class="flex-[0.95] min-w-0 text-[13px] text-muted-foreground truncate tabular-nums">
                                {facts.nextRunDisplay}
                              </Text>
                              <Text class="flex-[0.85] min-w-0 text-[13px] text-muted-foreground truncate">
                                {inbox() ? row.latestFinding || row.completionSummary || row.healthReason || facts.cadence : facts.cadence}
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
                        <View class="w-full flex-col gap-0.5 min-w-0">
                          <Text class="text-[13.5px] font-medium text-foreground truncate">
                            {facts.title}
                          </Text>
                          <Text class="text-[12px] text-muted-foreground truncate tabular-nums">
                            {inbox() ? row.latestFinding || row.completionSummary || row.healthReason || facts.nextRunDisplay : `${facts.nextRunDisplay} · ${facts.cadence}`}
                          </Text>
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
                (props.loaded || ((query || filter !== "all") && !props.loading)) ? (
                <Empty testID="tasks.noMatches" class="py-12">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon icon={Search} size={20} class={iconClassFor(scheme, "muted")} />
                    </EmptyMedia>
                    <EmptyTitle>
                      {allTasks.length || query || filter !== "all" ? c.noMatches : c.emptyTitle}
                    </EmptyTitle>
                    {query || filter !== "all" ? (
                      <EmptyDescription>
                        <Button
                          variant="outline"
                          size="sm"
                          testID="tasks.filter.reset"
                          onPress={() => {
                            search.set("");
                            statusFilter.set("all");
                          }}
                        >
                          {c.clearSearch}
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
