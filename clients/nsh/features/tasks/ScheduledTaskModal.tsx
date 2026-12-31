import { Text, View, colorScheme, signal, computed } from "nsh";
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
  formatCompactTokens,
  isOverBudgetTask,
  scheduleChanged,
  scheduleForm,
  trackingIntent, trackingOptions, type TrackingOptions, type TrackingPlan,
  scheduleTitle,
  type NormalizedScheduleTask,
  type Repeat,
  type ScheduleForm,
  type ScheduleProjectRef,
  type Unit,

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
  schedule?: TrackingPlan;
  workspacePreference: "local" | "worktree";
  workspaceBaseRef: string | null;
};

export type ScheduledTaskModalProps = {
  open: boolean;
  tracking?: boolean;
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
    task ? scheduleForm(task) : { ...scheduleForm({}), objective, repeat: "daily" };

  const initialForm = signal<ScheduleForm>(makeInitialForm(props.task, props.initialObjective));
  const form = signal<ScheduleForm>({ ...initialForm() });
  const initialOptions = signal(trackingOptions(props.task));
  const options = signal(initialOptions());
  // Structural switches must not subscribe to every text keystroke. Remounting
  // a native Input while typing drops focus after the first character.
  const cron = computed(() => options().cron);
  const windowEnabled = computed(() => options().windowEnabled);
  const worktree = computed(() => options().worktree);
  const patch = (fields: Partial<TrackingOptions>) => options.set({ ...options(), ...fields });
  const advancedChanged = () => JSON.stringify(options()) !== JSON.stringify(initialOptions());
  const timingChanged = () => {
    const {worktree,base,...timing} = options();
    return JSON.stringify({ ...timing, worktree, base }) !== JSON.stringify({ ...initialOptions(), worktree, base });
  };
  const zh = props.locale === "zh-CN";
  const initialTitle = signal<string>(props.task?.title ?? "");
  const title = signal<string>(initialTitle());
  const projectId = signal<string>(props.task?.projectId ?? "global_internal");
  const advancedOpen = signal<boolean>(Boolean(props.initialAdvancedOpen));
  const saving = signal<boolean>(false);
  const error = signal<string>("");

  const copy = () => schedulesCopy(props.locale);
  const isEditing = () => Boolean(baseTask());
  const patchForm = (patch: Partial<ScheduleForm>) => {
    form.set({ ...form(), ...patch });
  };

  const resetForTask = (nextTask: NormalizedScheduleTask, conflictMessage?: string) => {
    baseTask.set(nextTask);
    initialOptions.set(trackingOptions(nextTask));
    options.set(initialOptions());
    const nextForm = makeInitialForm(nextTask);
    initialForm.set(nextForm);
    form.set({ ...nextForm });
    const nextTitle = nextTask.title;
    initialTitle.set(nextTitle);
    title.set(nextTitle);
    projectId.set(nextTask.projectId ?? "global_internal");
    error.set(conflictMessage ?? "");
  };

  const isMissingTime = () => {
    const f = form();
    return (f.repeat === "daily" || f.repeat === "weekly") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(f.time);
  };

  const isDirty = () => {
    const f = form();
    return isEditing()
      ? title().trim() !== initialTitle().trim() ||
          f.objective.trim() !== initialForm().objective.trim() ||
          scheduleChanged(initialForm(), f) || advancedChanged()
      : f.objective.trim().length > 0;
  };

  const submit = async () => {
    const c = copy();
    const currentTask = baseTask();
    const editing = Boolean(currentTask);
    const currentForm = form();
    const objective = currentForm.objective.trim();
    const trimmedTitle = title().trim();
    const changed = editing ? scheduleChanged(initialForm(), currentForm) || timingChanged() : true;
    const nextSchedule =
      editing && !changed ? undefined : trackingIntent(currentForm, options(), currentTask);

    if (!objective || nextSchedule === null) {
      error.set(c.invalidEdit);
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
      error.set(c.invalidEdit);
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
          workspacePreference: worktree() ? "worktree" : "local",
          workspaceBaseRef: worktree() ? options().base.trim() || null : null,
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
            resetForTask(latest, c.conflict);
            return;
          }
        } catch (readErr) {
          const readMsg = readErr instanceof Error ? readErr.message : String(readErr);
          error.set(`${message} · ${c.readFailed} · ${readMsg}`);
          return;
        }
      }
      error.set(message);
    } finally {
      saving.set(false);
    }
  };

  const c0 = copy();
  const repeatItems: { value: Repeat | "cron"; title: string }[] = [
    { value: "interval", title: c0.repeatInterval },
    { value: "daily", title: c0.repeatDaily },
    { value: "weekly", title: c0.repeatWeekly },
    { value: "once", title: c0.repeatOnce },
  ];
  if (props.tracking) repeatItems.push({ value: "cron", title: "Cron" });
  const unitItems: { value: Unit; title: string }[] = [
    { value: "minutes", title: c0.minutesUnit },
    { value: "hours", title: c0.hoursUnit },
  ];
  const scopeItems = [
    { value: "global_internal", title: c0.global },
    ...props.projects.filter(isScheduleTargetProject).map((p) => ({
      value: p.id,
      title: resolveProjectName(p.id, props.projects),
    })),
  ];

  // 输入框（标题/指令）保持稳定挂载，仅随表单细粒度属性更新，绝不因键入重建导致失焦。
  return (
    <Dialog
      open={props.open}
      onOpenChange={(ev) => {
        if (!ev.open && !saving()) props.onClose();
      }}
    >
      <DialogContent testID="tasks.modal.dialog" class="max-w-[500px] gap-3.5">
        <DialogHeader>
          <DialogTitle>{() => (isEditing() ? copy().editTitle : copy().newLabel)}</DialogTitle>
        </DialogHeader>

        <View class="flex-col gap-3">
          {() =>
            isEditing() ? (
              <Input
                testID="tasks.modal.title"
                accessibilityLabel={copy().name}
                placeholder={copy().namePlaceholder}
                value={title()}
                disabled={saving()}
                onChange={(ev) => title.set(ev.value)}
              />
            ) : null
          }

          <Textarea
            testID="tasks.modal.objective"
            accessibilityLabel={c0.objective}
            placeholder={c0.objectivePlaceholder}
            value={form().objective}
            autoFocus={!props.task}
            disabled={saving()}
            class="min-h-[96px] max-h-[180px]"
            onChange={(ev) => patchForm({ objective: ev.value })}
          />

          {/* Grouped Schedule Card */}
          <View
            testID="tasks.modal.scheduleGroup"
            class="flex-col rounded-lg border border-border bg-surface overflow-hidden"
          >
            {() =>
              isEditing() ? (
                <>
                  <View class="flex-row items-center justify-between px-3.5 py-2.5">
                    <Text class="text-[13px] text-foreground">{copy().trigger}</Text>
                    <Text class="text-[13px] text-muted-foreground">{copy().triggerSchedule}</Text>
                  </View>
                  <Separator />
                </>
              ) : null
            }

            <View class="flex-row items-center justify-between px-3.5 py-2">
              <Text class="text-[13px] text-foreground">{c0.repeat}</Text>
              <Select
                testID="tasks.modal.repeat"
                size="sm"
                accessibilityLabel={c0.repeat}
                value={cron() ? "cron" : form().repeat}
                items={repeatItems}
                disabled={saving()}
                onChange={(ev) => {
                  if (!ev.value) return;
                  patch({ cron: ev.value === "cron" });
                  patchForm({ repeat: ev.value === "cron" ? "interval" : ev.value as Repeat });
                }}
              />
            </View>

            <Separator />

            {() => {
              const currentForm = form();
              const c = copy();
              const needsTime = currentForm.repeat === "daily" || currentForm.repeat === "weekly";
              return (
                <>
                  {cron() ? (
                    <View class="flex-row items-center gap-2 px-3 py-2">
                      <Input testID="tasks.modal.cron" class="flex-1" accessibilityLabel="Cron" value={options().expr}
                        placeholder="0 9 * * 1-5" onChange={ev => patch({expr: ev.value})} />
                      <Input testID="tasks.modal.cronZone" class="flex-1" accessibilityLabel={zh ? "时区" : "Time zone"}
                        value={options().zone} onChange={ev => patch({zone: ev.value})} />
                    </View>
                  ) : currentForm.repeat === "interval" ? (
                    <View class="flex-row items-center justify-between px-3.5 py-2 gap-2">
                      <Text class="text-[13px] text-foreground">{c.every}</Text>
                      <View class="flex-row items-center gap-2">
                        <NumberInput
                          testID="tasks.modal.every"
                          size="sm"
                          min={1}
                          step={1}
                          accessibilityLabel={c.every}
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
                          accessibilityLabel={c.every}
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
                        <Text class="text-[13px] text-foreground shrink-0">{c.onDays}</Text>
                        <View class="flex-row items-center flex-wrap justify-end gap-1">
                          {c.weekdays.map((dayLabel, idx) => {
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
                      <Text class="text-[13px] text-foreground">{c.at}</Text>
                      <TimeField
                        testID="tasks.modal.time"
                        size="sm"
                        hourCycle="h12"
                        accessibilityLabel={c.at}
                        value={currentForm.time}
                        disabled={saving()}
                        invalid={isMissingTime()}
                        onChange={(ev) => patchForm({ time: ev.value.slice(0, 5) })}
                      />
                    </View>
                  ) : null}

                  {currentForm.repeat === "once" ? (
                    <View class="flex-row items-center justify-between px-3.5 py-2">
                      <Text class="text-[13px] text-foreground">{c.date}</Text>
                      <DatePicker
                        testID="tasks.modal.at"
                        size="sm"
                        timePrecision="minute"
                        accessibilityLabel={c.date}
                        value={currentForm.at}
                        disabled={saving()}
                        onChange={(ev) => {
                          if (typeof ev.value === "string") patchForm({ at: ev.value });
                        }}
                      />
                    </View>
                  ) : null}
                </>
              );
            }}
          </View>

          {() =>
            isMissingTime() ? (
              <Text testID="tasks.modal.timeError" class="text-[12px] text-destructive">
                {copy().timeRequired}
              </Text>
            ) : null
          }

          {() => props.tracking && (cron() || form().repeat === "interval") ? (
            <View class="flex-col gap-2">
              <Button size="xs" variant="outline" selected={windowEnabled()} testID="tasks.modal.window"
                onPress={() => patch({windowEnabled: !windowEnabled()})}>
                {zh ? "限制运行时段" : "Limit to an active window"}
              </Button>
              {windowEnabled() ? (
                <View class="flex-col gap-2">
                  <View class="flex-row gap-2">
                    <Input class="flex-1" testID="tasks.modal.windowZone" accessibilityLabel={zh ? "时段时区" : "Window time zone"}
                      value={options().windowZone} onChange={ev => patch({windowZone: ev.value})}/>
                    <Input class="flex-1" testID="tasks.modal.windowStart" accessibilityLabel={zh ? "开始" : "Start"}
                      value={options().start} onChange={ev => patch({start: ev.value})}/>
                    <Input class="flex-1" testID="tasks.modal.windowEnd" accessibilityLabel={zh ? "结束" : "End"}
                      value={options().end} onChange={ev => patch({end: ev.value})}/>
                  </View>
                  <Input testID="tasks.modal.windowDays" accessibilityLabel={zh ? "星期" : "Weekdays"}
                    placeholder={zh ? "周一至周日填 1–7，逗号分隔，留空为每天" : "Weekdays 1–7, comma separated. Blank for every day."}
                    value={options().days} onChange={ev => patch({days: ev.value})}/>
                </View>
              ) : null}
            </View>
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
            {() => (
              <View class="flex-row items-center gap-1">
                <Text class="text-[13px] text-muted-foreground">{copy().advancedSettings}</Text>
                <Icon
                  icon={advancedOpen() ? ChevronUp : ChevronDown}
                  size={14}
                  class={iconClassFor(colorScheme(), "muted")}
                />
              </View>
            )}
          </Button>

          {() => {
            if (!advancedOpen()) return null;
            const c = copy();
            const currentTask = baseTask();
            const editing = Boolean(currentTask);
            const usage = currentTask
              ? budgetUsageState(currentTask.tokensUsed, currentTask.tokenBudget)
              : undefined;
            const overBudget = currentTask ? isOverBudgetTask(currentTask) : false;
            const hasUsageFacts = Boolean(usage && (usage.budget > 0 || usage.used > 0));
            const hasMaxTurns =
              typeof currentTask?.maxTurns === "number" && currentTask.maxTurns > 0;
            const projectDisplayName =
              currentTask?.scopeKind === "global_internal"
                ? c.global
                : resolveProjectName(projectId(), props.projects) || c.global;

            return (
              <View testID="tasks.modal.advancedPanel" class="flex-col gap-2.5">
                {props.tracking ? (
                  <View class="flex-col gap-2">
                    <Select testID="tasks.modal.workspace" size="sm" accessibilityLabel={zh ? "工作目录" : "Workspace"}
                      value={worktree() ? "worktree" : "local"}
                      items={[{value:"local",title:zh ? "本地目录" : "Local directory"},{value:"worktree",title:zh ? "新建工作树" : "New Worktree"}]}
                      onChange={ev => patch({worktree:ev.value === "worktree"})} />
                    {worktree() ? <Input testID="tasks.modal.base" accessibilityLabel={zh ? "基准分支" : "Base branch"}
                      placeholder={zh ? "基准分支（可选）" : "Base branch (optional)"} value={options().base}
                      onChange={ev => patch({base:ev.value})}/> : null}
                  </View>
                ) : null}
                {!editing ? (
                  <View class="flex-col gap-1.5">
                    <Text class="text-[12.5px] font-medium text-muted-foreground">{c.name}</Text>
                    <Input
                      testID="tasks.modal.title"
                      accessibilityLabel={c.name}
                      placeholder={c.namePlaceholder}
                      value={title()}
                      disabled={saving()}
                      onChange={(ev) => title.set(ev.value)}
                    />
                  </View>
                ) : null}

                <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5">
                  <Text class="text-[13px] text-foreground">{c.scope}</Text>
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
                      accessibilityLabel={c.scope}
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
                    <Text class="text-[13px] text-foreground">{c.tokenUsage}</Text>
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
                    {c.budgetReadOnlyNote}
                  </Text>
                ) : null}

                {editing && hasMaxTurns ? (
                  <View
                    testID="tasks.modal.maxTurnsRow"
                    class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5"
                  >
                    <Text class="text-[13px] text-foreground">{c.maxTurns}</Text>
                    <Text class="text-[13px] text-muted-foreground tabular-nums">
                      {String(currentTask?.maxTurns)}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          }}

          {() => {
            const rule = baseTask()?.scheduleV2.rule;
            if (!rule || !scheduleChanged(initialForm(), form())) return null;
            const previous = rule.kind === "calendar" ? rule.frequency : rule.kind;
            return previous !== form().repeat ? (
              <Text testID="tasks.modal.replaceRule" class="text-[12px] text-muted-foreground">
                {copy().replaceRule}
              </Text>
            ) : null;
          }}
          {() =>
            error() ? (
              <Text testID="tasks.modal.error" class="text-[12.5px] text-destructive">
                {error()}
              </Text>
            ) : null
          }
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
            {c0.cancel}
          </Button>
          <Button
            variant="default"
            size="sm"
            testID="tasks.modal.submit"
            disabled={saving() || isMissingTime() || !form().objective.trim() || !isDirty()}
            class="rounded-full px-4"
            onPress={() => void submit()}
          >
            {() => (saving() ? copy().saving : isEditing() ? copy().save : copy().create)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
