import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ArrowUpRight } from "nsh-icon-lucide";
import { Button, Spinner } from "nsh-longbridge";
import {
  formatCompactTokens,
  formatRunDuration,
  formatRunTimestamp,
  scheduleTimeZone,
  type NormalizedScheduleRun,
  type NormalizedScheduleTask,
  type RunStatusTone,
} from "../../../client-ts/src/schedules/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { iconClassFor } from "../../ui-kit/design";
import { formatLocalizedRunStatus, schedulesCopy } from "./schedulesCopy";

function dotClassForTone(tone: RunStatusTone): string {
  switch (tone) {
    case "success":
      return "size-2 rounded-full bg-success shrink-0";
    case "running":
      return "size-2 rounded-full bg-ring shrink-0";
    case "info":
      return "size-2 rounded-full bg-ring shrink-0";
    case "warning":
      return "size-2 rounded-full bg-warning shrink-0";
    case "danger":
      return "size-2 rounded-full bg-destructive shrink-0";
    case "neutral":
      return "size-2 rounded-full bg-muted-foreground shrink-0";
  }
}

type InternalHistoryState = {
  open: boolean;
  loading: boolean;
  messages?: string[];
  error?: string;
};

export type ScheduleRunHistoryProps = {
  task: NormalizedScheduleTask;
  locale: SettingsLocale;
  connected: boolean;
  highlightUnread?: boolean;
  onOpenThread: (runId: string) => void;
  canResolveRun: boolean;
  onReadInternalHistory: (taskId: string, runId: string) => Promise<string[]>;
};

/** 无框紧凑运行历史列表，对齐 Electron RunHistory：项目任务整行打开会话，通用任务行内展开 schedules.runHistory。 */
export function ScheduleRunHistory(props: ScheduleRunHistoryProps) {
  const internalStates = signal<Record<string, InternalHistoryState>>({});

  const toggleInternalHistory = async (run: NormalizedScheduleRun) => {
    const key = run.runId;
    const prev = internalStates()[key];
    if (prev?.loading) return;
    if (prev?.open && prev.messages) {
      internalStates.set({ ...internalStates(), [key]: { ...prev, open: false } });
      return;
    }
    internalStates.set({
      ...internalStates(),
      [key]: { open: true, loading: true, messages: prev?.messages, error: undefined },
    });
    try {
      const messages = await props.onReadInternalHistory(props.task.id, run.runId);
      internalStates.set({
        ...internalStates(),
        [key]: { open: true, loading: false, messages },
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      internalStates.set({
        ...internalStates(),
        [key]: { open: true, loading: false, error: message },
      });
    }
  };

  return (
    <>
      {() => {
        const copy = schedulesCopy(props.locale);
        const scheme = colorScheme();
        const runs = [...props.task.runs].reverse();
        const zone = scheduleTimeZone(props.task);
        const isGlobal = props.task.scopeKind === "global_internal";
        const hasTarget = (run: (typeof runs)[number]) =>
          Boolean(run.threadId || (props.canResolveRun && run.status === "completed"));
        const hasThreadAction = !isGlobal && runs.some(hasTarget);

        if (!runs.length) {
          return (
            <Text testID="tasks.runs.empty" class="text-[13px] text-muted-foreground py-2">
              {copy.noRuns}
            </Text>
          );
        }

        return (
          <View testID="tasks.runs.list" class="flex-col gap-0.5">
            {runs.map((run, index) => {
              const isUnreadRun = Boolean(props.highlightUnread && index === 0);
              const status = formatLocalizedRunStatus(run.status, props.locale);
              const timestamp = formatRunTimestamp(run.scheduledAt, props.locale, zone);
              const duration = formatRunDuration(run.scheduledAt, run.completedAt);
              const tokensText =
                typeof run.tokensUsed === "number" && Number.isFinite(run.tokensUsed)
                  ? formatCompactTokens(run.tokensUsed)
                  : "";
              const summaryText =
                typeof run.summary === "string" && run.summary.trim()
                  ? run.summary.trim()
                  : status.label;
              const canOpenProjectThread = hasTarget(run) && !isGlobal && props.connected;
              const actionLabel =
                run.status === "running" ? copy.viewCurrentRun : copy.viewConversation;
              const internalState = internalStates()[run.runId];

              const rowInner = (
                <View class="w-full flex-row items-center gap-3 py-2">
                  <Text class="w-[136px] shrink-0 text-[13px] text-muted-foreground tabular-nums">
                    {timestamp}
                  </Text>
                  <View class="flex-1 min-w-0 flex-row items-center gap-2">
                    {status.tone === "running" ? (
                      <Spinner size="xs" />
                    ) : (
                      <View
                        testID={isUnreadRun ? `tasks.run.unread.${run.runId}` : undefined}
                        class={
                          isUnreadRun
                            ? "size-2 rounded-full bg-ring shrink-0"
                            : dotClassForTone(status.tone)
                        }
                      />
                    )}
                    <Text class="text-[13px] text-foreground truncate flex-1">{summaryText}</Text>
                  </View>
                  {duration ? (
                    <Text
                      testID={`tasks.run.duration.${run.runId}`}
                      class="w-[56px] shrink-0 text-right text-[12.5px] text-muted-foreground tabular-nums"
                    >
                      {duration}
                    </Text>
                  ) : (
                    <View class="w-[56px] shrink-0" />
                  )}
                  {tokensText ? (
                    <Text class="w-[52px] shrink-0 text-right text-[12.5px] text-muted-foreground tabular-nums">
                      {tokensText}
                    </Text>
                  ) : null}
                  {hasThreadAction ? (
                    <View
                      class={`shrink-0 flex-row items-center justify-end gap-1 ${hasTarget(run) ? "" : "opacity-0"}`}
                      accessibilityElementsHidden={!hasTarget(run)}
                    >
                      <Text
                        testID={hasTarget(run) ? `tasks.run.action.${run.runId}` : undefined}
                        class="text-[12.5px] text-muted-foreground"
                      >
                        {actionLabel}
                      </Text>
                      <Icon icon={ArrowUpRight} size={13} class={iconClassFor(scheme, "muted")} />
                    </View>
                  ) : null}
                </View>
              );

              return (
                <View
                  testID={`tasks.run.${run.runId}`}
                  class={
                    isUnreadRun
                      ? "flex-col rounded-md border border-ring bg-surface px-2 -mx-2"
                      : "flex-col"
                  }
                >
                  {canOpenProjectThread ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      testID={`tasks.run.open.${run.runId}`}
                      accessibilityLabel={`${timestamp} ${summaryText} ${actionLabel}`}
                      class="w-full px-2 -mx-2 rounded-md justify-start h-auto"
                      onPress={() => props.onOpenThread(run.runId)}
                    >
                      {rowInner}
                    </Button>
                  ) : (
                    <View class="w-full px-2 -mx-2 flex-col">
                      {rowInner}
                      {isGlobal && run.threadId ? (
                        <View class="flex-col gap-1.5 pb-2 pl-[148px]">
                          <Button
                            variant="ghost"
                            size="xs"
                            testID={`tasks.run.history.${run.runId}`}
                            disabled={!props.connected || Boolean(internalState?.loading)}
                            class="self-start px-1.5"
                            onPress={() => void toggleInternalHistory(run)}
                          >
                            <View class="flex-row items-center gap-1">
                              <Text class="text-[12.5px] text-muted-foreground">
                                {copy.viewConversation}
                              </Text>
                              <Icon
                                icon={ArrowUpRight}
                                size={13}
                                class={iconClassFor(scheme, "muted")}
                              />
                            </View>
                          </Button>
                          {internalState?.loading ? <Spinner size="xs" /> : null}
                          {internalState?.error ? (
                            <Text
                              testID={`tasks.run.history.error.${run.runId}`}
                              class="text-[12px] text-destructive"
                            >
                              {internalState.error}
                            </Text>
                          ) : null}
                          {internalState?.open && internalState.messages ? (
                            <View
                              testID={`tasks.run.history.messages.${run.runId}`}
                              class="rounded-md border border-border bg-surface p-2.5"
                            >
                              <Text class="text-[12.5px] text-foreground">
                                {internalState.messages.join("\n") || copy.unavailable}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        );
      }}
    </>
  );
}
