import { Text, View, colorScheme } from "nsh";
import { Icon } from "nsh-icon";
import { Clock } from "nsh-icon-lucide";
import { Button } from "nsh-longbridge";
import {
  classifyScheduledTaskState,
  scheduleTimeZone,
  scheduledTaskName,
  type NormalizedScheduleTask,
  type ScheduledTaskState,
} from "../../../client-ts/src/schedules/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { iconClassFor } from "../../ui-kit/design";
import {
  formatMomentLabel,
  formatScheduleLabel,
  formatStateLabel,
  formatStateReason,
  schedulesCopy,
} from "../tasks/schedulesCopy";
import { isScheduleMutationTool } from "./projection";
import type { TimelineItem, TimelineTurn } from "./types";

export type SavedScheduleToolReceipt = {
  task: {
    id: string;
    title?: string;
    objective: string;
    objectivePreview?: string;
    mode: "scheduled";
    paused?: boolean;
    cancelled?: boolean;
    deletedAt?: number | null;
    nextRunAt?: number | null;
    scheduleV2: NormalizedScheduleTask["scheduleV2"];
  };
  receipt: {
    requestId: string;
    method: string;
  };
};

const RECEIPT_METHOD_RE =
  /^areal\/task\/(create|update|pause|resume|runNow|delete|stopRun)$/;

/** 解析 `scheduled_task_create/update/control` 工具调用的结构化回执，对齐 Electron `savedSchedule`。 */
export function parseSavedScheduleToolItem(
  item: TimelineItem | undefined,
): SavedScheduleToolReceipt | undefined {
  if (
    !item ||
    item.type !== "dynamicToolCall" ||
    item.status !== "completed" ||
    item.success !== true ||
    !item.tool ||
    !isScheduleMutationTool(item.tool)
  ) {
    return undefined;
  }
  for (const content of item.contentItems ?? []) {
    if (content.type !== "inputText" || typeof content.text !== "string") continue;
    try {
      const value = JSON.parse(content.text) as Record<string, unknown>;
      const task = value?.task as Record<string, unknown> | undefined;
      const receipt = value?.receipt as Record<string, unknown> | undefined;
      const result = value?.result as Record<string, unknown> | undefined;
      if (
        value?.error || result?.error ||
        (result?.status !== undefined && result.status !== "completed") ||
        typeof task?.id !== "string" || !task.id ||
        (result?.taskId !== undefined && result.taskId !== task.id) ||
        typeof task.objective !== "string" ||
        typeof receipt?.requestId !== "string" || !receipt.requestId ||
        typeof receipt.method !== "string" || !RECEIPT_METHOD_RE.test(receipt.method)
      ) continue;
      const hostSchedule = task.scopeKind === "project" || task.scopeKind === "global_internal";
      const schedule = hostSchedule ? task.schedule : undefined;
      const scheduleV2 = (schedule ?? (task.mode === "scheduled" ? task.scheduleV2 : undefined)) as
        NormalizedScheduleTask["scheduleV2"] | undefined;
      if (!scheduleV2?.rule || !["calendar", "once", "interval"].includes(scheduleV2.rule.kind)) continue;
      return {
        task: {
          ...task, id: task.id, objective: task.objective, mode: "scheduled", scheduleV2,
          cancelled: Boolean(task.cancelled || task.deleteRequested),
        },
        receipt: { requestId: receipt.requestId, method: receipt.method },
      };
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
    }
  }
  return undefined;
}

/** Host schedules expose the execution thread, distinct from the creation/source thread. */
export function resolveScheduledTurnTaskName(
  turn: TimelineTurn | undefined,
  scheduledTasks: readonly NormalizedScheduleTask[] | undefined,
  threadId: string,
): string | undefined {
  if (turn?.goal?.origin !== "initial" || !threadId) return undefined;
  const matches = scheduledTasks?.filter((task) =>
    task.runs.some((run) => run.threadId === threadId),
  );
  return matches?.length === 1 ? scheduledTaskName(matches[0]) : undefined;
}

/** 会话流内居中分割线提示：「由定时任务「{name}」触发」，1:1 对齐 Electron TimelineNotice。 */
export function ScheduledTriggerNotice(props: {
  name: string;
  locale: SettingsLocale;
  testID?: string;
}) {
  const copy = schedulesCopy(props.locale);
  return (
    <View
      testID={props.testID ?? "chat.scheduledTriggerNotice"}
      class="w-full flex-row items-center gap-3 py-2"
    >
      <View class="flex-1 h-px bg-border" />
      <Text class="text-[12.5px] text-muted-foreground shrink-0">
        {copy.triggerNotice(props.name)}
      </Text>
      <View class="flex-1 h-px bg-border" />
    </View>
  );
}

function stateDotClass(kind: ScheduledTaskState["kind"]): string {
  switch (kind) {
    case "enabled":
      return "size-2 rounded-full bg-success shrink-0";
    case "running":
    case "waiting":
      return "size-2 rounded-full bg-ring shrink-0";
    case "attention":
      return "size-2 rounded-full bg-warning shrink-0";
    case "paused":
    case "finished":
    case "deleted":
      return "size-2 rounded-full bg-muted-foreground shrink-0";
  }
}

export type ScheduledTaskCardProps = {
  task: Pick<
    NormalizedScheduleTask,
    | "id"
    | "title"
    | "objective"
    | "objectivePreview"
    | "paused"
    | "cancelled"
    | "deletedAt"
    | "nextRunAt"
    | "scheduleV2"
  > & {
    runs?: NormalizedScheduleTask["runs"];
    latestRun?: NormalizedScheduleTask["latestRun"];
    activeRun?: NormalizedScheduleTask["activeRun"];
  };
  locale: SettingsLocale;
  nowMs?: number;
  testID?: string;
  onOpen?: (taskId: string) => void;
};

/** 会话内定时任务卡片（variant="card"），1:1 对齐 Electron ScheduledWorkspace.TaskRow。 */
export function ScheduledTaskCard(props: ScheduledTaskCardProps) {
  const copy = schedulesCopy(props.locale);
  const scheme = colorScheme();
  const state = classifyScheduledTaskState({
    deletedAt: props.task.deletedAt,
    cancelled: Boolean(props.task.cancelled),
    nextRunAt: props.task.nextRunAt ?? null,
    paused: Boolean(props.task.paused),
    executionWorkspaceAvailable: undefined,
    activeRun: props.task.activeRun,
    latestRun: props.task.latestRun,
    runs: props.task.runs ?? [],
  });
  const title = scheduledTaskName(props.task);
  const cadence = props.task.scheduleV2 ? formatScheduleLabel(props.task, props.locale) : copy.onceAt;
  const nextMoment =
    !props.task.paused && state.kind !== "finished" && state.kind !== "deleted" && props.task.nextRunAt != null
      ? formatMomentLabel(props.task.nextRunAt, props.locale, scheduleTimeZone(props.task), props.nowMs)
      : "";
  const summary =
    state.kind === "attention"
      ? formatStateReason(state, props.locale)
      : nextMoment
        ? `${cadence} · ${copy.nextShort(nextMoment)}`
        : cadence;
  const stateLabel = formatStateLabel(state, props.locale);

  const cardInner = (
    <View class="w-full flex-row items-center justify-between gap-3">
      <View class="flex-1 min-w-0 flex-row items-center gap-3">
        <Icon icon={Clock} size={16} class={iconClassFor(scheme, "muted")} />
        <View class="flex-1 min-w-0 flex-col gap-0.5">
          <Text class="text-[13.5px] font-medium text-foreground truncate">{title}</Text>
          <Text class="text-[12.5px] text-muted-foreground truncate tabular-nums">
            {summary}
          </Text>
        </View>
      </View>
      <View class="flex-row items-center gap-1.5 shrink-0">
        <View class={stateDotClass(state.kind)} />
        <Text class="text-[12.5px] text-muted-foreground">{stateLabel}</Text>
      </View>
    </View>
  );

  if (props.onOpen) {
    return (
      <Button
        variant="outline"
        size="md"
        testID={props.testID ?? `chat.scheduledTaskCard.${props.task.id}`}
        accessibilityLabel={title}
        class="w-full h-auto rounded-xl border-border bg-surface px-4 py-3 justify-start"
        onPress={() => props.onOpen?.(props.task.id)}
      >
        {cardInner}
      </Button>
    );
  }

  return (
    <View
      testID={props.testID ?? `chat.scheduledTaskCard.${props.task.id}`}
      class="w-full rounded-xl border border-border bg-surface px-4 py-3"
    >
      {cardInner}
    </View>
  );
}
