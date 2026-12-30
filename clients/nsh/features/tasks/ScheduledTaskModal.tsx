import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronUp } from "nsh-icon-lucide";
import {
  Button,
  DatePicker,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  NumberInput,
  Select,
  Separator,
  Textarea,
  TimeField,
} from "nsh-longbridge";
import {
  budgetUsageState,
  displayTaskTitle,
  formatCompactTokens,
  isOverBudgetTask,
  scheduleChanged,
  scheduleForm,
  scheduleIntent,
  scheduleTitle,
  type NormalizedScheduleTask,
  type Repeat,
  type ScheduleForm,
  type ScheduleProjectRef,
  type Unit,
  type WorkbenchManageInputScheduleDefinition,
} from "../../../client-ts/src/schedules/index.ts";
import {
  isScheduleTargetProject,
  scheduleProjectId,
} from "../../../client-ts/src/task-center-filter/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { iconClassFor } from "../../ui-kit/design";
import { resolveProjectName, schedulesCopy } from "./schedulesCopy";

export type ScheduledTaskSubmitValues = {
  scopeKind: "global_internal" | "project";
  projectId?: string;
  title: string;
  objective: string;
  schedule?: WorkbenchManageInputScheduleDefinition;
};

export type ScheduledTaskModalProps = {
  open: boolean;
  task?: NormalizedScheduleTask;
  projects: readonly ScheduleProjectRef[];
  locale: SettingsLocale;
  initialObjective?: string;
  initialAdvancedOpen?: boolean;
  onClose: () => void;
  onSubmit: (
    values: ScheduledTaskSubmitValues,
    base?: NormalizedScheduleTask,
  ) => Promise<void>;
  onReloadLatest?: (taskId: string) => Promise<NormalizedScheduleTask>;
};

/** 新建/编辑定时任务弹窗，1:1 对齐 Electron ScheduledTaskEditDialog（渐进式高级设置 + 脏状态门控 + 版本冲突重载）。 */
export function ScheduledTaskModal(props: ScheduledTaskModalProps) {
  const baseTask = signal<NormalizedScheduleTask | undefined>(props.task);
  const makeInitialForm = (task: NormalizedScheduleTask | undefined, objective = ""): ScheduleForm =>
    task
      ? scheduleForm(task)
      : { ...scheduleForm({}), objective, repeat: "daily" };

  const initialForm = signal<ScheduleForm>(makeInitialForm(props.task, props.initialObjective));
  const form = signal<ScheduleForm>({ ...initialForm() });
  const initialTitle = signal<string>(props.task ? displayTaskTitle(props.task) : "");
  const title = signal<string>(initialTitle());
  const projectId = signal<string>(props.task?.projectId ?? "global_internal");
  const advancedOpen = signal<boolean>(Boolean(props.initialAdvancedOpen));
  const saving = signal<boolean>(false);
  const error = signal<string>("");

  const patchForm = (patch: Partial<ScheduleForm>) => {
    form.set({ ...form(), ...patch });
  };

  const resetForTask = (nextTask: NormalizedScheduleTask, conflictMessage?: string) => {
    baseTask.set(nextTask);
    const nextForm = makeInitialForm(nextTask);
    initialForm.set(nextForm);
    form.set({ ...nextForm });
    const nextTitle = displayTaskTitle(nextTask);
    initialTitle.set(nextTitle);
    title.set(nextTitle);
    projectId.set(nextTask.projectId ?? "global_internal");
    error.set(conflictMessage ?? "");
  };

  const submit = async () => {
    const copy = schedulesCopy(props.locale);
    const currentTask = baseTask();
    const editing = Boolean(currentTask);
    const currentForm = form();
    const objective = currentForm.objective.trim();
    const trimmedTitle = title().trim();
    const changed = editing ? scheduleChanged(initialForm(), currentForm) : true;
    const nextSchedule =
      editing && !changed ? undefined : scheduleIntent(currentForm, currentTask ?? {});

    if (!objective || nextSchedule === null) {
      error.set(copy.invalidEdit);
      return;
    }

    const selectedProjectId = projectId();
    const targetProject =
      selectedProjectId === "global_internal"
        ? undefined
        : props.projects.find(
            (p) =>
              (p.id === selectedProjectId || scheduleProjectId(p) === selectedProjectId) &&
              isScheduleTargetProject(p),
          );
    if (!editing && selectedProjectId !== "global_internal" && !targetProject) {
      error.set(copy.invalidEdit);
      return;
    }

    saving.set(true);
    error.set("");
    try {
      await props.onSubmit(
        {
          scopeKind:
            editing && currentTask
              ? currentTask.scopeKind === "global_internal"
                ? "global_internal"
                : "project"
              : targetProject
                ? "project"
                : "global_internal",
          ...(targetProject ? { projectId: scheduleProjectId(targetProject) } : {}),
          title: scheduleTitle(trimmedTitle || currentTask?.title, objective),
          objective,
          ...(nextSchedule ? { schedule: nextSchedule } : {}),
        },
        currentTask,
      );
      props.onClose();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (editing && currentTask && props.onReloadLatest) {
        try {
          const latest = await props.onReloadLatest(currentTask.id);
          if (latest.revision !== currentTask.revision) {
            resetForTask(latest, copy.conflict);
            return;
          }
        } catch (readErr) {
          const readMsg = readErr instanceof Error ? readErr.message : String(readErr);
          error.set(`${message} · ${copy.readFailed} · ${readMsg}`);
          return;
        }
      }
      error.set(message);
    } finally {
      saving.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(ev) => {
        if (!ev.open && !saving()) props.onClose();
      }}
    >
      {() => {
        if (!props.open) return null;
        const copy = schedulesCopy(props.locale);
        const scheme = colorScheme();
        const currentTask = baseTask();
        const editing = Boolean(currentTask);
        const currentForm = form();
        const needsTime = currentForm.repeat === "daily" || currentForm.repeat === "weekly";
        const missingTime = needsTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(currentForm.time);
        const isDirty = editing
          ? title().trim() !== initialTitle().trim() ||
            currentForm.objective.trim() !== initialForm().objective.trim() ||
            scheduleChanged(initialForm(), currentForm)
          : currentForm.objective.trim().length > 0;
        const usage = currentTask
          ? budgetUsageState(currentTask.tokensUsed, currentTask.tokenBudget)
          : undefined;
        const overBudget = currentTask ? isOverBudgetTask(currentTask) : false;
        const hasUsageFacts = Boolean(usage && (usage.budget > 0 || usage.used > 0));
        const hasMaxTurns =
          typeof currentTask?.maxTurns === "number" && currentTask.maxTurns > 0;

        const repeatItems: { value: Repeat; title: string }[] = [
          { value: "interval", title: copy.repeatInterval },
          { value: "daily", title: copy.repeatDaily },
          { value: "weekly", title: copy.repeatWeekly },
          { value: "once", title: copy.repeatOnce },
        ];
        const unitItems: { value: Unit; title: string }[] = [
          { value: "minutes", title: copy.minutesUnit },
          { value: "hours", title: copy.hoursUnit },
        ];
        const scopeItems = [
          { value: "global_internal", title: copy.global },
          ...props.projects.filter(isScheduleTargetProject).map((p) => ({
            value: p.id,
            title: resolveProjectName(p.id, props.projects),
          })),
        ];
        const projectDisplayName =
          currentTask?.scopeKind === "global_internal"
            ? copy.global
            : resolveProjectName(projectId(), props.projects) || copy.global;

        return (
          <DialogContent testID="tasks.modal.dialog" class="max-w-[500px] gap-3.5">
            <DialogHeader>
              <DialogTitle>{editing ? copy.editTitle : copy.newLabel}</DialogTitle>
            </DialogHeader>

            <View class="flex-col gap-3">
              {/* Edit mode puts Task Name on top */}
              {editing ? (
                <Input
                  testID="tasks.modal.title"
                  accessibilityLabel={copy.name}
                  placeholder={copy.namePlaceholder}
                  value={title()}
                  disabled={saving()}
                  onChange={(ev) => title.set(ev.value)}
                />
              ) : null}

              {/* Objective textarea */}
              <Textarea
                testID="tasks.modal.objective"
                accessibilityLabel={copy.objective}
                placeholder={copy.objectivePlaceholder}
                value={currentForm.objective}
                autoFocus={!editing}
                disabled={saving()}
                class="min-h-[96px] max-h-[180px]"
                onChange={(ev) => patchForm({ objective: ev.value })}
              />

              {/* Grouped Schedule Card */}
              <View
                testID="tasks.modal.scheduleGroup"
                class="flex-col rounded-lg border border-border bg-surface overflow-hidden"
              >
                {editing ? (
                  <>
                    <View class="flex-row items-center justify-between px-3.5 py-2.5">
                      <Text class="text-[13px] text-foreground">{copy.trigger}</Text>
                      <Text class="text-[13px] text-muted-foreground">{copy.triggerSchedule}</Text>
                    </View>
                    <Separator />
                  </>
                ) : null}

                <View class="flex-row items-center justify-between px-3.5 py-2">
                  <Text class="text-[13px] text-foreground">{copy.repeat}</Text>
                  <Select
                    testID="tasks.modal.repeat"
                    size="sm"
                    accessibilityLabel={copy.repeat}
                    value={currentForm.repeat}
                    items={repeatItems}
                    disabled={saving()}
                    onChange={(ev) => {
                      if (ev.value) patchForm({ repeat: ev.value as Repeat });
                    }}
                  />
                </View>

                <Separator />

                {currentForm.repeat === "interval" ? (
                  <View class="flex-row items-center justify-between px-3.5 py-2 gap-2">
                    <Text class="text-[13px] text-foreground">{copy.every}</Text>
                    <View class="flex-row items-center gap-2">
                      <NumberInput
                        testID="tasks.modal.every"
                        size="sm"
                        min={1}
                        step={1}
                        accessibilityLabel={copy.every}
                        value={currentForm.every}
                        disabled={saving()}
                        class="w-[96px]"
                        onChange={(ev) => {
                          if (typeof ev.value === "number" && Number.isFinite(ev.value)) {
                            patchForm({ every: ev.value });
                          }
                        }}
                      />
                      <Select
                        testID="tasks.modal.unit"
                        size="sm"
                        accessibilityLabel={copy.every}
                        value={currentForm.unit}
                        items={unitItems}
                        disabled={saving()}
                        onChange={(ev) => {
                          if (ev.value) patchForm({ unit: ev.value as Unit });
                        }}
                      />
                    </View>
                  </View>
                ) : null}

                {currentForm.repeat === "weekly" ? (
                  <>
                    <View
                      testID="tasks.modal.weekdays"
                      class="flex-row items-center justify-between px-3.5 py-2 gap-2"
                    >
                      <Text class="text-[13px] text-foreground shrink-0">{copy.onDays}</Text>
                      <View class="flex-row items-center flex-wrap justify-end gap-1">
                        {copy.weekdays.map((dayLabel, idx) => {
                          const day = idx + 1;
                          const active = currentForm.weekdays.includes(day);
                          return (
                            <Button
                              size="xs"
                              variant={active ? "default" : "ghost"}
                              testID={`tasks.modal.weekday.${day}`}
                              selected={active}
                              disabled={saving()}
                              class="rounded-full px-2"
                              onPress={() =>
                                patchForm({
                                  weekdays: active
                                    ? currentForm.weekdays.filter((v) => v !== day)
                                    : [...currentForm.weekdays, day],
                                })
                              }
                            >
                              {dayLabel}
                            </Button>
                          );
                        })}
                      </View>
                    </View>
                    <Separator />
                  </>
                ) : null}

                {needsTime ? (
                  <View class="flex-row items-center justify-between px-3.5 py-2">
                    <Text class="text-[13px] text-foreground">{copy.at}</Text>
                    <TimeField
                      testID="tasks.modal.time"
                      size="sm"
                      hourCycle="h12"
                      accessibilityLabel={copy.at}
                      value={currentForm.time}
                      disabled={saving()}
                      invalid={missingTime}
                      onChange={(ev) => patchForm({ time: ev.value.slice(0, 5) })}
                    />
                  </View>
                ) : null}

                {currentForm.repeat === "once" ? (
                  <View class="flex-row items-center justify-between px-3.5 py-2">
                    <Text class="text-[13px] text-foreground">{copy.date}</Text>
                    <DatePicker
                      testID="tasks.modal.at"
                      size="sm"
                      timePrecision="minute"
                      accessibilityLabel={copy.date}
                      value={currentForm.at}
                      disabled={saving()}
                      onChange={(ev) => {
                        if (typeof ev.value === "string") patchForm({ at: ev.value });
                      }}
                    />
                  </View>
                ) : null}
              </View>

              {missingTime ? (
                <Text testID="tasks.modal.timeError" class="text-[12px] text-destructive">
                  {copy.timeRequired}
                </Text>
              ) : null}

              {/* Advanced Settings Toggle */}
              <Button
                variant="ghost"
                size="xs"
                expandable
                expanded={advancedOpen()}
                testID="tasks.modal.advancedToggle"
                class="self-start px-1.5 -ml-1.5"
                onPress={() => advancedOpen.set(!advancedOpen())}
              >
                <View class="flex-row items-center gap-1">
                  <Text class="text-[13px] text-muted-foreground">{copy.advancedSettings}</Text>
                  <Icon
                    icon={advancedOpen() ? ChevronUp : ChevronDown}
                    size={14}
                    class={iconClassFor(scheme, "muted")}
                  />
                </View>
              </Button>

              {advancedOpen() ? (
                <View testID="tasks.modal.advancedPanel" class="flex-col gap-2.5">
                  {!editing ? (
                    <View class="flex-col gap-1.5">
                      <Text class="text-[12.5px] font-medium text-muted-foreground">
                        {copy.name}
                      </Text>
                      <Input
                        testID="tasks.modal.title"
                        accessibilityLabel={copy.name}
                        placeholder={copy.namePlaceholder}
                        value={title()}
                        disabled={saving()}
                        onChange={(ev) => title.set(ev.value)}
                      />
                    </View>
                  ) : null}

                  <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5">
                    <Text class="text-[13px] text-foreground">{copy.scope}</Text>
                    {editing ? (
                      <Text
                        testID="tasks.modal.scopeReadonly"
                        class="text-[13px] text-muted-foreground"
                      >
                        {projectDisplayName}
                      </Text>
                    ) : (
                      <Select
                        testID="tasks.modal.scope"
                        size="sm"
                        accessibilityLabel={copy.scope}
                        value={projectId()}
                        items={scopeItems}
                        disabled={saving()}
                        onChange={(ev) => {
                          if (ev.value) projectId.set(ev.value);
                        }}
                      />
                    )}
                  </View>

                  {editing && hasUsageFacts && usage ? (
                    <View
                      testID="tasks.modal.budgetRow"
                      class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                    >
                      <Text class="text-[13px] text-foreground">{copy.tokenUsage}</Text>
                      <Text class="text-[13px] text-muted-foreground tabular-nums">
                        {usage.budget > 0
                          ? `${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.budget)}`
                          : `${formatCompactTokens(usage.used)} tokens`}
                      </Text>
                    </View>
                  ) : null}

                  {editing && overBudget ? (
                    <Text
                      testID="tasks.modal.budgetHint"
                      class="text-[12px] text-muted-foreground px-0.5"
                    >
                      {copy.budgetReadOnlyNote}
                    </Text>
                  ) : null}

                  {editing && hasMaxTurns ? (
                    <View
                      testID="tasks.modal.maxTurnsRow"
                      class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                    >
                      <Text class="text-[13px] text-foreground">{copy.maxTurns}</Text>
                      <Text class="text-[13px] text-muted-foreground tabular-nums">
                        {String(currentTask?.maxTurns)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {error() ? (
                <Text testID="tasks.modal.error" class="text-[12.5px] text-destructive">
                  {error()}
                </Text>
              ) : null}
            </View>

            <DialogFooter>
              <Button
                variant="outline"
                size="sm"
                testID="tasks.modal.cancel"
                disabled={saving()}
                class="rounded-full px-4"
                onPress={props.onClose}
              >
                {copy.cancel}
              </Button>
              <Button
                variant="default"
                size="sm"
                testID="tasks.modal.submit"
                disabled={
                  saving() || missingTime || !currentForm.objective.trim() || !isDirty
                }
                class="rounded-full px-4"
                onPress={() => void submit()}
              >
                {saving() ? copy.saving : editing ? copy.save : copy.create}
              </Button>
            </DialogFooter>
          </DialogContent>
        );
      }}
    </Dialog>
  );
}
