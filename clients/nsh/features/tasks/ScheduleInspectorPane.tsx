import { Text, View, colorScheme, signal, cleanup } from "nsh";
import { TextView, type TextViewDocument, type TextViewInline } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  ArrowUpRight,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Info,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Square,
  Trash2,
  X,
} from "nsh-icon-lucide";
import {
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  ScrollArea,
} from "nsh-longbridge";
import {
  budgetUsageState,
  classifyScheduledTaskState,
  displayTaskTitle,
  findActiveScheduleRun,
  formatCompactTokens,
  formatRunTimestamp,
  hasUnreadProgress,
  isOverBudgetTask,
  scheduleTimeZone,
  tokenizeInstructionProse,
  type NormalizedScheduleTask,
  type ScheduleProjectRef,
  type ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import { findScheduleProject } from "../../../client-ts/src/task-center-filter/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { CopyFeedbackController, type ClipboardWriter, type CopyFeedbackState } from "../chat/copy";
import { iconClassFor, markdownViewStyles } from "../../ui-kit/design";
import { floatingMaterialStyle } from "../../ui-kit/material";
import { ScheduleRunHistory } from "./ScheduleRunHistory";
import { ScheduleWarningsNotice } from "./ScheduleWarningsNotice";
import { formatScheduleLabel, resolveProjectName, schedulesCopy } from "./schedulesCopy";

export type ScheduleInspectorPaneProps = {
  task: NormalizedScheduleTask | undefined;
  loading: boolean;
  projects: readonly ScheduleProjectRef[];
  warnings: readonly ScheduleWarningRecord[];
  locale: SettingsLocale;
  connected: boolean;
  readOnly: boolean;
  busy: boolean;
  resumingProjectId: string;
  initialPromptExpanded?: boolean;
  initialMenuOpen?: boolean;
  clipboardWriter?: ClipboardWriter;
  onClose: () => void;
  onEdit: (task: NormalizedScheduleTask, openAdvanced: boolean) => void;
  onRunNow: (task: NormalizedScheduleTask) => void;
  onStopRun: (task: NormalizedScheduleTask, runId: string) => void;
  onTogglePause: (task: NormalizedScheduleTask) => void;
  onRequestDelete: (task: NormalizedScheduleTask) => void;
  onResumeProjectScheduling: (projectId: string) => void;
  onOpenThread: (runId: string) => void;
  canResolveRun: boolean;
  onReadInternalHistory: (taskId: string, runId: string) => Promise<string[]>;
};

function buildInstructionDocument(raw: string): TextViewDocument {
  const segments = tokenizeInstructionProse(raw);
  const content: TextViewInline[] = segments.map((seg) =>
    seg.kind === "text" ? { type: "text", text: seg.text } : { type: "code", code: seg.text },
  );
  return {
    blocks: [{ type: "paragraph", content }],
  };
}

/** 右侧任务详情检视器（Sticky Header + 冷静异常提示 + 上次运行 + 无框运行历史 + 折叠指令），1:1 对齐 Electron。 */
export function ScheduleInspectorPane(props: ScheduleInspectorPaneProps) {
  const promptExpanded = signal(Boolean(props.initialPromptExpanded));
  const menuOpen = signal(Boolean(props.initialMenuOpen));
  const copyFeedback = signal<CopyFeedbackState | null>(null);
  const copyController = new CopyFeedbackController((state) => copyFeedback.set(state));
  let lastTaskId = props.task?.id ?? "";
  let openedUnreadTaskId = props.task && hasUnreadProgress(props.task) ? props.task.id : "";

  cleanup(() => {
    copyController.dispose();
  });

  return (
    <View
      testID="tasks.inspector.root"
      class="flex-1 min-w-0 h-full flex-col bg-background"
    >
      {() => {
        const task = props.task;
        const currentId = task?.id ?? "";
        if (currentId !== lastTaskId) {
          lastTaskId = currentId;
          openedUnreadTaskId = task && hasUnreadProgress(task) ? task.id : "";
          promptExpanded.set(Boolean(props.initialPromptExpanded));
          menuOpen.set(Boolean(props.initialMenuOpen));
          copyFeedback.set(null);
        }
        const highlightUnread = Boolean(
          task && (hasUnreadProgress(task) || openedUnreadTaskId === task.id),
        );

        const copy = schedulesCopy(props.locale);
        const scheme = colorScheme();
        const isGlobal = task?.scopeKind === "global_internal";
        const taskProject =
          task && !isGlobal
            ? findScheduleProject(props.projects, task.projectId) ??
              props.projects.find((p) => p.id === task.projectId)
            : undefined;
        const projectSuppressed = Boolean(
          task && !isGlobal && taskProject?.scheduling?.suppressed === true && !task.deleteRequested,
        );
        const detailWarnings = task
          ? props.warnings.filter((w) => {
              if (
                projectSuppressed &&
                (w.reason === "suppressed" || w.reason === "scheduling_suppressed")
              ) {
                return false;
              }
              const mapped = findScheduleProject(props.projects, w.projectId);
              return mapped?.id === task.projectId || w.projectId === task.projectId;
            })
          : [];
        const activeRun = findActiveScheduleRun(task);
        const detailState = task ? classifyScheduledTaskState(task, taskProject) : undefined;
        const usage = task ? budgetUsageState(task.tokensUsed, task.tokenBudget) : undefined;
        const overBudget = task ? isOverBudgetTask(task) : false;
        const objectiveText = String(task?.objective ?? "");
        const runsDescending = task ? [...task.runs].reverse() : [];
        const lastRun = runsDescending[0] ?? task?.latestRun;
        const latestThreadRun = runsDescending.find((entry) => Boolean(entry.threadId));
        const lastRunText =
          lastRun?.scheduledAt != null
            ? formatRunTimestamp(lastRun.scheduledAt, props.locale, scheduleTimeZone(task ?? {}))
            : "";
        const scopeLabel = task
          ? isGlobal
            ? copy.globalShort
            : resolveProjectName(task.projectId, props.projects)
          : "";
        const statusTail = task
          ? task.deleteRequested
            ? copy.deleting
            : task.completionState === "completed" ? copy.finishedGroup : task.paused
              ? copy.paused
              : detailState?.kind === "finished"
                ? copy.finishedGroup
                : detailState?.kind === "running"
                  ? copy.running
                  : null
          : null;
        const subtitleParts = task
          ? [formatScheduleLabel(task, props.locale), scopeLabel, statusTail].filter(Boolean)
          : [];
        const canRunNow = Boolean(
          task &&
            props.connected &&
            !props.busy &&
            !activeRun &&
            !task.importBlocked &&
            task.remainingBudget !== 0 &&
            !overBudget,
        );
        const feedback = copyFeedback();
        const copyLabel = feedback
          ? feedback.ok
            ? copy.copied
            : copy.copyFailed
          : copy.copyObjective;

        return (
          <View class="flex-1 min-w-0 h-full flex-col">
            {/* Sticky Header */}
            <View
              testID="tasks.inspector.header"
              class="flex-row items-center justify-between gap-3 px-6 py-3.5 border-b border-border shrink-0"
            >
              <View class="flex-1 min-w-0 flex-row items-start gap-2.5">
                <View class="pt-0.5 shrink-0">
                  <Icon
                    icon={CalendarClock}
                    size={16}
                    class={iconClassFor(scheme, "muted")}
                  />
                </View>
                <View class="flex-1 min-w-0 flex-col gap-0.5">
                  <Text
                    testID="tasks.inspector.title"
                    class="text-[15px] font-semibold text-foreground truncate"
                  >
                    {task ? displayTaskTitle(task) : props.loading === true ? copy.reading : copy.unavailable}
                  </Text>
                  {subtitleParts.length > 0 ? (
                    <Text
                      testID="tasks.inspector.subtitle"
                      class="text-[12.5px] text-muted-foreground truncate"
                    >
                      {subtitleParts.join(" · ")}
                    </Text>
                  ) : null}
                </View>
              </View>

              <View class="flex-row items-center gap-1 shrink-0">
                {task && !props.readOnly && !task.deleteRequested ? (
                  <>
                    <DropdownMenu
                      contentStyle={floatingMaterialStyle(scheme, "native")}
                      open={menuOpen()}
                      onOpenChange={(ev) => menuOpen.set(ev.open)}
                      align="end"
                      size="sm"
                      contentClass="min-w-[168px]"
                      trigger={
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          testID="tasks.inspector.more"
                          accessibilityLabel={copy.more}
                          disabled={props.busy}
                        >
                          <Icon
                            icon={MoreHorizontal}
                            size={16}
                            class={iconClassFor(scheme, "muted")}
                          />
                        </Button>
                      }
                    >
                      <DropdownMenuItem
                        testID="tasks.inspector.action.runNow"
                        disabled={!canRunNow || task.completionState === "completed"}
                        onSelect={() => props.onRunNow(task)}
                      >
                        <Icon icon={Play} size={14} class={iconClassFor(scheme, "default")} />
                        {copy.runNow}
                      </DropdownMenuItem>
                      {activeRun ? (
                        <DropdownMenuItem
                          testID="tasks.inspector.action.stopRun"
                          disabled={
                            !props.connected || props.busy || Boolean(activeRun.cancelRequested)
                          }
                          onSelect={() => props.onStopRun(task, activeRun.runId)}
                        >
                          <Icon icon={Square} size={13} class={iconClassFor(scheme, "default")} />
                          {copy.stopRun}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem
                        testID="tasks.inspector.action.togglePause"
                        disabled={!props.connected || props.busy || task.cancelled}
                        onSelect={() => props.onTogglePause(task)}
                      >
                        <Icon
                          icon={task.paused ? Play : Pause}
                          size={14}
                          class={iconClassFor(scheme, "default")}
                        />
                        {task.completionState === "completed" ? (props.locale === "zh-CN" ? "重新启用" : "Reopen") : task.paused ? copy.enableTask : copy.pauseTask}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        testID="tasks.inspector.action.delete"
                        disabled={!props.connected || props.busy}
                        onSelect={() => props.onRequestDelete(task)}
                      >
                        <Icon icon={Trash2} size={14} class="text-destructive" />
                        {copy.deleteTask}
                      </DropdownMenuItem>
                    </DropdownMenu>

                    <Button
                      variant="ghost"
                      size="xs"
                      iconOnly
                      testID="tasks.inspector.edit"
                      accessibilityLabel={copy.editTitle}
                      disabled={!props.connected || props.busy}
                      onPress={() => props.onEdit(task, false)}
                    >
                      <Icon icon={Pencil} size={14} class={iconClassFor(scheme, "muted")} />
                    </Button>
                  </>
                ) : null}

                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  testID="tasks.inspector.close"
                  accessibilityLabel={copy.closeDetail}
                  onPress={props.onClose}
                >
                  <Icon icon={X} size={16} class={iconClassFor(scheme, "muted")} />
                </Button>
              </View>
            </View>

            {/* Scrollable Body */}
            <ScrollArea class="flex-1 min-h-0">
              <View class="flex-col gap-5 px-7 py-5 max-w-[760px]">
                <ScheduleWarningsNotice
                  warnings={detailWarnings}
                  projects={props.projects}
                  locale={props.locale}
                  testID="tasks.inspector.warnings"
                />

                {!task ? (
                  <Text class="text-[13px] text-muted-foreground">{props.loading === true ? copy.reading : copy.unavailable}</Text>
                ) : (
                  <>
                    {task.latestFinding || task.completionSummary ? (
                      <View
                        testID="tasks.inspector.findingCard"
                        class={
                          highlightUnread
                            ? "flex-col gap-1 rounded-lg border border-ring bg-surface px-3.5 py-2.5"
                            : "flex-col gap-1 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                        }
                      >
                        <View class="flex-row items-center gap-1.5">
                          {highlightUnread ? (
                            <View
                              testID="tasks.inspector.findingUnreadDot"
                              class="size-1.5 rounded-full bg-ring shrink-0"
                            />
                          ) : null}
                          <Text class="text-xs font-medium text-muted-foreground">
                            {task.completionState === "completed"
                              ? copy.finishedGroup
                              : copy.latestProgress}
                          </Text>
                        </View>
                        <Text testID="tasks.inspector.finding" class="text-sm text-foreground">
                          {task.latestFinding || task.completionSummary}
                        </Text>
                      </View>
                    ) : null}
                    {/* Calm project-suppressed notice */}
                    {projectSuppressed && taskProject ? (
                      <View
                        testID="tasks.inspector.projectSuppressed"
                        class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                      >
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <View class="size-2 rounded-full bg-warning shrink-0" />
                          <Text class="text-[13px] text-foreground flex-1">
                            {copy.inspectorProjectSuppressedNotice}
                          </Text>
                        </View>
                        {!props.readOnly ? (
                          <Button
                            variant="outline"
                            size="xs"
                            testID="tasks.inspector.resumeScheduling"
                            disabled={
                              !props.connected ||
                              props.busy ||
                              props.resumingProjectId === taskProject.id
                            }
                            onPress={() => props.onResumeProjectScheduling(taskProject.id)}
                          >
                            {props.resumingProjectId === taskProject.id
                              ? copy.resumingScheduling
                              : copy.resumeScheduling}
                          </Button>
                        ) : null}
                      </View>
                    ) : null}

                    {/* Calm over-budget notice */}
                    {overBudget && usage ? (
                      <View
                        testID="tasks.inspector.budgetNotice"
                        class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                      >
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <Icon icon={Info} size={14} class={iconClassFor(scheme, "muted")} />
                          <Text class="text-[13px] text-foreground flex-1">
                            {copy.budgetAutoPausedNotice(
                              formatCompactTokens(usage.used),
                              formatCompactTokens(usage.budget),
                            )}
                          </Text>
                        </View>
                        {!props.readOnly && !task.deleteRequested ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            testID="tasks.inspector.adjustBudget"
                            disabled={!props.connected || props.busy}
                            onPress={() => props.onEdit(task, true)}
                          >
                            {copy.adjustBudget}
                          </Button>
                        ) : null}
                      </View>
                    ) : null}

                    {/* Last Run + Open Chat */}
                    {runsDescending.length > 0 ? (
                      <>
                        <View class="flex-col gap-1.5">
                          {lastRunText ? (
                            <Text
                              testID="tasks.inspector.lastRun"
                              class="text-[13px] text-muted-foreground tabular-nums"
                            >
                              {copy.lastRunAt(lastRunText)}
                            </Text>
                          ) : null}
                          {latestThreadRun?.threadId && !isGlobal ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              testID="tasks.inspector.openChat"
                              disabled={!props.connected}
                              class="self-start px-1.5 -ml-1.5"
                              onPress={() => props.onOpenThread(latestThreadRun.runId)}
                            >
                              <View class="flex-row items-center gap-1">
                                <Text class="text-[13px] text-muted-foreground">
                                  {copy.openChat}
                                </Text>
                                <Icon
                                  icon={ArrowUpRight}
                                  size={14}
                                  class={iconClassFor(scheme, "muted")}
                                />
                              </View>
                            </Button>
                          ) : null}
                        </View>

                        {/* Run History */}
                        <View class="flex-col gap-2">
                          <View class="flex-row items-center gap-2">
                            <Text class="text-[13px] font-medium text-muted-foreground">
                              {copy.runHistory}
                            </Text>
                            <Text class="text-[12.5px] text-muted-foreground tabular-nums">
                              {String(runsDescending.length)}
                            </Text>
                          </View>
                          <ScheduleRunHistory
                            task={task}
                            locale={props.locale}
                            connected={props.connected}
                            highlightUnread={highlightUnread}
                            onOpenThread={props.onOpenThread}
                            canResolveRun={props.canResolveRun}
                            onReadInternalHistory={props.onReadInternalHistory}
                          />
                        </View>
                      </>
                    ) : (
                      <Text testID="tasks.runs.empty" class="text-[13px] text-muted-foreground">
                        {copy.noRuns}
                      </Text>
                    )}

                    {/* Collapsed-by-default View Instructions Disclosure */}
                    {objectiveText ? (
                      <View class="flex-col gap-2.5 pt-2">
                        <View class="flex-row items-center justify-between gap-2">
                          <Button
                            variant="ghost"
                            size="xs"
                            expandable
                            expanded={promptExpanded()}
                            testID="tasks.inspector.instructionToggle"
                            class="self-start px-1.5 -ml-1.5"
                            onPress={() => promptExpanded.set(!promptExpanded())}
                          >
                            <View class="flex-row items-center gap-1">
                              <Text class="text-[13px] text-muted-foreground">
                                {copy.viewInstruction}
                              </Text>
                              <Icon
                                icon={promptExpanded() ? ChevronUp : ChevronDown}
                                size={14}
                                class={iconClassFor(scheme, "muted")}
                              />
                            </View>
                          </Button>

                          {promptExpanded() ? (
                            <Button
                              variant="secondary"
                              size="xs"
                              testID="tasks.inspector.copyObjective"
                              onPress={() =>
                                void copyController.copy(
                                  task.id,
                                  objectiveText,
                                  props.clipboardWriter,
                                )
                              }
                            >
                              <View class="flex-row items-center gap-1">
                                <Icon
                                  icon={feedback?.ok ? Check : Copy}
                                  size={12}
                                  class={iconClassFor(scheme, "muted")}
                                />
                                <Text class="text-[12px] text-foreground">{copyLabel}</Text>
                              </View>
                            </Button>
                          ) : null}
                        </View>

                        {promptExpanded() ? (
                          <View
                            testID="tasks.inspector.instructionProse"
                            class="max-w-[540px]"
                          >
                            <TextView
                              selectable
                              document={buildInstructionDocument(objectiveText)}
                              styles={markdownViewStyles(scheme)}
                            />
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </>
                )}
              </View>
            </ScrollArea>
          </View>
        );
      }}
    </View>
  );
}
