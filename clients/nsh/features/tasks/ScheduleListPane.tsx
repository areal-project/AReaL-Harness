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
  displayTaskTitle,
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
  loading: boolean;
  loaded: boolean;
  readOnly: boolean;
  resumingProjectId: string;
  nowMs?: number;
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
    title: displayTaskTitle(row),
    cadence,
    nextRunDisplay,
    mutedNext,
  };
}

/** 左侧定时任务列表面板：全宽 3 列无框表 vs 分栏 2 行紧凑轨道 + 空态 2×3 模板网格，1:1 对齐 Electron TaskList。 */
export function ScheduleListPane(props: ScheduleListPaneProps) {
  const search = signal("");
  const statusFilter = signal<TaskStatusFilter>("all");
  const previewTemplate = signal<{ title: string; objective: string; index: number } | null>(null);

  return (
    <View
      testID="tasks.list.pane"
      class="flex-1 min-w-0 h-full flex-col bg-background"
    >
      {() => {
        const copy = schedulesCopy(props.locale);
        const scheme = colorScheme();
        const query = search().trim().toLowerCase();
        const filter = statusFilter();
        const allTasks = props.tasks;

        const visibleRows = allTasks.filter((row) => {
          if (!matchesTaskStatusFilter(row, filter)) return false;
          if (!query) return true;
          const scopeName =
            row.scopeKind === "global_internal"
              ? copy.globalShort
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

        const visibleWarnings = filterActionableScheduleWarnings(
          props.warnings,
          props.projects,
          allTasks,
        );
        const pausedOwners = props.projects.filter(
          (owner) =>
            owner.scheduling?.suppressed === true && projectHasActiveSchedules(owner, allTasks),
        );

        const showEmptyTemplates =
          !props.readOnly &&
          props.connected &&
          props.catalogSupported &&
          !props.loading &&
          allTasks.length === 0 &&
          !query &&
          filter === "all";

        const templates = localizedTaskTemplates(props.locale);

        const filterControl =
          allTasks.length > 0 ? (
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
                    accessibilityLabel={copy.filterTasks}
                  >
                    <Icon
                      icon={ListFilter}
                      size={15}
                      class={iconClassFor(scheme, "muted")}
                    />
                  </Button>
                }
              >
                <DropdownMenuRadioGroup
                  value={filter}
                  onChange={(ev) => statusFilter.set(ev.value as TaskStatusFilter)}
                >
                  <DropdownMenuRadioItem testID="tasks.filter.all" value="all">
                    {copy.filterAll}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem testID="tasks.filter.enabled" value="enabled">
                    {copy.filterEnabled}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem testID="tasks.filter.paused" value="paused">
                    {copy.filterPaused}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenu>
              {filter !== "all" ? (
                <View
                  testID="tasks.list.filter.activeDot"
                  class="absolute top-1 right-1 size-1.5 rounded-full bg-ring pointer-events-none"
                />
              ) : null}
            </View>
          ) : null;

        const searchControl =
          allTasks.length > 0 ? (
            <View class={props.split ? "flex-1 min-w-0" : "w-[220px] shrink-0"}>
              <InputGroup size="sm" class="rounded-full bg-surface border-border">
                <InputGroupAddon align="inlineStart">
                  <Icon icon={Search} size={14} class={iconClassFor(scheme, "muted")} />
                </InputGroupAddon>
                <Input
                  testID="tasks.search"
                  accessibilityLabel={copy.searchLabel}
                  placeholder={copy.searchPlaceholder}
                  value={search()}
                  onChange={(ev) => search.set(ev.value)}
                  onKeyPress={(ev) => {
                    if (ev.key === "Escape") search.set("");
                  }}
                />
                {search() ? (
                  <InputGroupAddon align="inlineEnd">
                    <InputGroupButton
                      iconOnly
                      testID="tasks.search.clear"
                      accessibilityLabel={copy.clearSearch}
                      onPress={() => search.set("")}
                    >
                      <Icon icon={X} size={13} class={iconClassFor(scheme, "muted")} />
                    </InputGroupButton>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
            </View>
          ) : null;

        const addButton = !props.readOnly ? (
          <Button
            variant="default"
            size="sm"
            testID="tasks.new"
            accessibilityLabel={copy.newLabel}
            disabled={!props.connected || !props.catalogSupported}
            class="rounded-full px-3.5 shrink-0"
            onPress={() => props.onBeginCreate("")}
          >
            <View class="flex-row items-center gap-1">
              <Icon icon={Plus} size={14} class={iconClassFor(scheme, "inverted")} />
              <Text class="text-[13px] font-medium text-primary-foreground">{copy.newShort}</Text>
            </View>
          </Button>
        ) : null;

        return (
          <View class="flex-1 min-w-0 h-full flex-col">
            {/* Header: full-width inline vs split stacked */}
            {props.split ? (
              <View
                testID="tasks.list.header"
                class="flex-col gap-2.5 px-4 pt-4 pb-3 shrink-0"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-[19px] font-semibold text-foreground">{copy.title}</Text>
                  {addButton}
                </View>
                {filterControl || searchControl ? (
                  <View class="flex-row items-center gap-2">
                    {filterControl}
                    {searchControl}
                  </View>
                ) : null}
              </View>
            ) : (
              <View
                testID="tasks.list.header"
                class="flex-row items-center justify-between gap-3 px-8 pt-6 pb-3 shrink-0"
              >
                <Text class="text-[20px] font-semibold text-foreground">{copy.title}</Text>
                <View class="flex-row items-center gap-2.5">
                  {filterControl}
                  {searchControl}
                  {addButton}
                </View>
              </View>
            )}

            {/* Collapsible Warnings Bar */}
            {visibleWarnings.length > 0 ? (
              <View class={props.split ? "px-4 pb-2 shrink-0" : "px-8 pb-3 shrink-0"}>
                <ScheduleWarningsNotice
                  warnings={visibleWarnings}
                  projects={props.projects}
                  locale={props.locale}
                />
              </View>
            ) : null}

            {/* Scrollable Body */}
            <ScrollArea class="flex-1 min-h-0">
              <View
                class={
                  props.split
                    ? "flex-col gap-2 px-3 pb-6"
                    : "flex-col gap-3 px-8 pb-8"
                }
              >
                {props.readOnly ? (
                  <View
                    testID="tasks.readonly.notice"
                    class="rounded-lg border border-border bg-surface px-3.5 py-2.5"
                  >
                    <Text class="text-[12.5px] text-muted-foreground">{copy.readOnlyNotice}</Text>
                  </View>
                ) : null}

                {props.connected && !props.catalogSupported ? (
                  <Text testID="tasks.unsupported" class="text-[13px] text-muted-foreground py-2">
                    {copy.backendUpdateRequired}
                  </Text>
                ) : null}

                {!props.connected ? (
                  <Text testID="tasks.disconnected" class="text-[13px] text-muted-foreground py-2">
                    {copy.disconnectedCatalog}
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
                            {`${resolveProjectName(owner.id, props.projects)} · ${copy.reasonSuppressed}`}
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
                              ? copy.resumingScheduling
                              : copy.resumeScheduling}
                          </Button>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}

                {!allTasks.length && props.loading ? (
                  <Text testID="tasks.loading" class="text-[13px] text-muted-foreground py-2">
                    {copy.readingCatalog}
                  </Text>
                ) : null}

                {/* Full-width 3-column borderless table */}
                {visibleRows.length > 0 && !props.split ? (
                  <View testID="tasks.table" class="flex-col w-full">
                    <View class="flex-row items-center gap-4 px-2 pb-2 border-b border-border">
                      <Text class="flex-[1.85] text-[12px] font-medium text-muted-foreground">
                        {copy.colTask}
                      </Text>
                      <Text class="flex-[0.95] text-[12px] font-medium text-muted-foreground">
                        {copy.colNextRun}
                      </Text>
                      <Text class="flex-[0.85] text-[12px] font-medium text-muted-foreground">
                        {copy.colSchedule}
                      </Text>
                    </View>
                    <View class="flex-col w-full">
                      {visibleRows.map((row) => {
                        const facts = computeRowSummary(row, props.locale, props.nowMs);
                        const isSelected = row.id === props.selectedTaskId;
                        return (
                          <View
                            class="w-full border-b border-border"
                          >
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
                                <Text
                                  class={
                                    facts.mutedNext
                                      ? "flex-[0.95] min-w-0 text-[13px] text-muted-foreground truncate tabular-nums"
                                      : "flex-[0.95] min-w-0 text-[13px] text-muted-foreground truncate tabular-nums"
                                  }
                                >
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
                          <View class="w-full flex-col gap-0.5 min-w-0">
                            <Text class="text-[13.5px] font-medium text-foreground truncate">
                              {facts.title}
                            </Text>
                            <Text class="text-[12px] text-muted-foreground truncate tabular-nums">
                              {`${facts.nextRunDisplay} · ${facts.cadence}`}
                            </Text>
                          </View>
                        </Button>
                      );
                    })}
                  </View>
                ) : null}

                {/* Empty State + 2x3 Template Grid */}
                {showEmptyTemplates ? (
                  <View
                    testID="tasks.empty"
                    class="w-full flex-col items-center pt-16 pb-8 gap-6"
                  >
                    <View class="flex-col items-center gap-2.5">
                      <Icon
                        icon={CalendarClock}
                        size={32}
                        class={iconClassFor(scheme, "muted")}
                      />
                      <Text class="text-[16px] font-semibold text-foreground">
                        {copy.emptyTitle}
                      </Text>
                      <Text class="text-[13px] text-muted-foreground">
                        {copy.emptyIntro}
                      </Text>
                    </View>

                    <View
                      testID="tasks.templates"
                      class="w-full max-w-[640px] flex-col gap-3"
                    >
                      {[0, 2, 4].map((rowStart) => (
                        <View class="flex-row gap-3 w-full">
                          {templates.slice(rowStart, rowStart + 2).map((tpl, offset) => {
                            const index = rowStart + offset;
                            const TemplateIcon = TEMPLATE_ICONS[index] ?? CalendarClock;
                            return (
                              <Button
                                variant="outline"
                                size="md"
                                testID={`tasks.template.${index}`}
                                accessibilityLabel={tpl.title}
                                class="flex-1 min-w-0 h-auto rounded-xl bg-surface border-border px-4 py-3.5 justify-start items-start"
                                onPress={() =>
                                  previewTemplate.set({
                                    title: tpl.title,
                                    objective: tpl.objective,
                                    index,
                                  })
                                }
                              >
                                <View class="flex-row items-start gap-3 w-full">
                                  <View class="pt-0.5 shrink-0">
                                    <Icon
                                      icon={TemplateIcon}
                                      size={17}
                                      class={iconClassFor(scheme, "muted")}
                                    />
                                  </View>
                                  <View class="flex-1 min-w-0 flex-col gap-1">
                                    <Text class="text-[13.5px] font-semibold text-foreground">
                                      {tpl.title}
                                    </Text>
                                    <Text class="text-[12.5px] text-muted-foreground leading-[18px]">
                                      {tpl.objective}
                                    </Text>
                                  </View>
                                </View>
                              </Button>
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
                        {allTasks.length || query || filter !== "all"
                          ? copy.noMatches
                          : copy.emptyTitle}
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
                            {copy.clearSearch}
                          </Button>
                        </EmptyDescription>
                      ) : null}
                    </EmptyHeader>
                  </Empty>
                ) : null}
              </View>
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
                return (
                  <DialogContent testID="tasks.template.dialog" class="max-w-[460px]">
                    <DialogHeader>
                      <DialogTitle>{tpl.title}</DialogTitle>
                      <DialogDescription>{copy.templateScheduleSummary}</DialogDescription>
                    </DialogHeader>
                    <View class="flex-col gap-3 py-2">
                      <View class="rounded-lg border border-border bg-surface p-3">
                        <Text class="text-[13px] text-foreground leading-[20px]">
                          {tpl.objective}
                        </Text>
                      </View>
                      <Text class="text-[12px] text-muted-foreground">{copy.templateHint}</Text>
                    </View>
                    <DialogFooter>
                      <Button
                        variant="outline"
                        size="sm"
                        class="rounded-full"
                        onPress={() => previewTemplate.set(null)}
                      >
                        {copy.cancel}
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
                        {copy.templateConfirm}
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                );
              }}
            </Dialog>
          </View>
        );
      }}
    </View>
  );
}
