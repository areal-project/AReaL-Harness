import {
  type ScheduleApi,
  scheduleRow,
  scheduleMutation,
  scheduleProjectId,
  scheduleTarget,
  scheduleTitle,
} from "./task-center/scheduleClient.js";
import {
  budgetUsageState,
  displayTaskTitle,
  formatCompactTokens,
} from "./task-center/taskPresentation.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@areal/ui-web";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";

import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import {
  scheduleChanged,
  scheduleForm,
  scheduleIntent,
  type Repeat,
  type ScheduleForm,
  type Unit,
} from "./scheduleText.js";
import type { Action, Data } from "./services.js";

class ScheduleReadbackError extends AggregateError {}

const weekdayIds: MessageId[] = [
  "operations.schedules.monday",
  "operations.schedules.tuesday",
  "operations.schedules.wednesday",
  "operations.schedules.thursday",
  "operations.schedules.friday",
  "operations.schedules.saturday",
  "operations.schedules.sunday",
];
/** 创建与编辑共用的表单值；model 为 null 表示跟随当前默认模型。 */
export type ScheduledTaskValues = {
  projectId?: string;
  title?: string;
  objective: string;
  scheduleV2?: NonNullable<ReturnType<typeof scheduleIntent>>;
  delivery?: "thread" | "newThread";
  model?: { providerId: string; modelId: string } | null;
  reasoningEffort?: string | null;
};

/** 仅新建时允许选择项目。编辑不能改变执行边界。 */
export function ScheduledTaskDialog({
  task,
  projects,
  initialObjective = "",
  initialAdvancedOpen = false,
  initialError,
  onClose,
  onSubmit,
}: {
  task?: Data;
  projects: Data[];
  initialObjective?: string;
  initialAdvancedOpen?: boolean;
  initialError?: UiMessageError;
  action: Action;
  onClose: () => void;
  onSubmit: (values: ScheduledTaskValues, base: Data | undefined) => Promise<void>;
}) {
  const { t } = useI18n();
  const editing = !!task;
  const [projectId, setProjectId] = useState<string>(task?.projectId ?? "global_internal");
  const initialTitle = editing ? displayTaskTitle(task) : "";
  const [title, setTitle] = useState<string>(initialTitle);
  const [form, setForm] = useState<ScheduleForm>(() =>
    task
      ? scheduleForm(task)
      : { ...scheduleForm({}), objective: initialObjective, repeat: "daily" },
  );
  const [initialForm] = useState(form);
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const [saving, setSaving] = useState(false),
    [error, setError] = useState(() => (initialError ? currentErrorText(initialError) : ""));
  const set = (patch: Partial<ScheduleForm>) => setForm((value) => ({ ...value, ...patch }));
  const needsTime = form.repeat === "daily" || form.repeat === "weekly";
  const missingTime = needsTime && !form.time;
  const isDirty = editing
    ? title.trim() !== initialTitle.trim() ||
      form.objective.trim() !== initialForm.objective.trim() ||
      scheduleChanged(initialForm, form)
    : form.objective.trim().length > 0;
  const usage = task ? budgetUsageState(task.tokensUsed, task.tokenBudget) : undefined;
  const hasUsageFacts = Boolean(usage && (usage.budget > 0 || usage.used > 0));
  const hasMaxTurns = typeof task?.maxTurns === "number" && task.maxTurns > 0;

  const save = async () => {
    const objective = form.objective.trim();
    const trimmedTitle = title.trim();
    const scheduleV2 =
      editing && !scheduleChanged(initialForm, form) ? undefined : scheduleIntent(form, task ?? {});
    if (!objective || scheduleV2 === null) {
      setError(t("operations.schedules.invalidEdit"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const target = projects.find((p) => p.id === projectId && scheduleTarget(p));
      if (!target && projectId !== "global_internal")
        throw new UiMessageError({ id: "errors.scheduleIdentity" });
      await onSubmit(
        {
          projectId: target ? scheduleProjectId(target) : "global_internal",
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          objective,
          scheduleV2,
        },
        task,
      );
      onClose();
    } catch (cause) {
      setError(
        cause instanceof ScheduleReadbackError
          ? [
              currentErrorText(cause.errors[0]),
              t("operations.schedules.readFailed"),
              currentErrorText(cause.errors[1]),
            ].join(" · ")
          : currentErrorText(cause),
      );
    } finally {
      setSaving(false);
    }
  };
  const repeatOptions: [Repeat, MessageId][] = [
    ["interval", "operations.schedules.repeatInterval"],
    ["daily", "operations.schedules.repeatDaily"],
    ["weekly", "operations.schedules.repeatWeekly"],
    ["once", "operations.schedules.repeatOnce"],
  ];
  const projectLabelText =
    projects.find((p) => p.id === projectId)?.name ?? t("operations.schedules.global");

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent size="md" data-scheduled-edit={task?.id ?? "new"}>
        <div className="scheduled-edit-shell">
          <DialogTitle>
            {t(editing ? "operations.schedules.editTitle" : "operations.schedules.newLabel")}
          </DialogTitle>

          <div className="scheduled-edit-body">
            {editing && (
              <div className="scheduled-edit-field">
                <Input
                  id="scheduled-edit-title"
                  aria-label={t("operations.schedules.name")}
                  placeholder={t("operations.schedules.namePlaceholder")}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
            )}

            <div className="scheduled-edit-field">
              <Textarea
                id="scheduled-edit-objective"
                aria-label={t("operations.schedules.objective")}
                placeholder={t("operations.schedules.objectivePlaceholder")}
                value={form.objective}
                rows={5}
                autoFocus={!editing}
                onChange={(event) => set({ objective: event.target.value })}
              />
            </div>

            <div
              className="scheduled-edit-group"
              aria-label={t("operations.schedules.scheduleSection")}
            >
              {editing && (
                <div className="scheduled-edit-row">
                  <span>{t("operations.schedules.trigger")}</span>
                  <span className="scheduled-edit-row-value">
                    {t("operations.schedules.triggerSchedule")}
                  </span>
                </div>
              )}
              <div className="scheduled-edit-row">
                <span id="scheduled-edit-repeat">{t("operations.schedules.repeat")}</span>
                <Select
                  value={form.repeat}
                  onValueChange={(value) => value && set({ repeat: value as Repeat })}
                >
                  <SelectTrigger aria-labelledby="scheduled-edit-repeat">
                    <SelectValue>
                      {(value: string) =>
                        t(repeatOptions.find(([key]) => key === value)?.[1] ?? repeatOptions[0][1])
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {repeatOptions.map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {t(label)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {form.repeat === "interval" && (
                <div className="scheduled-edit-row">
                  <span id="scheduled-edit-every">{t("operations.schedules.every")}</span>
                  <span className="scheduled-edit-inline-controls">
                    <Input
                      id="scheduled-edit-every-count"
                      className="w-20"
                      aria-labelledby="scheduled-edit-every"
                      type="number"
                      min={1}
                      value={form.every}
                      onChange={(event) => set({ every: Number(event.target.value) })}
                    />
                    <Select
                      value={form.unit}
                      onValueChange={(value) => value && set({ unit: value as Unit })}
                    >
                      <SelectTrigger aria-label={t("operations.schedules.every")}>
                        <SelectValue>
                          {(value: string) =>
                            t(
                              value === "hours"
                                ? "operations.schedules.hoursUnit"
                                : "operations.schedules.minutesUnit",
                            )
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="minutes">
                          {t("operations.schedules.minutesUnit")}
                        </SelectItem>
                        <SelectItem value="hours">{t("operations.schedules.hoursUnit")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </span>
                </div>
              )}
              {form.repeat === "weekly" && (
                <div
                  className="scheduled-edit-row"
                  role="group"
                  aria-label={t("operations.schedules.onDays")}
                >
                  <span>{t("operations.schedules.onDays")}</span>
                  <span className="scheduled-edit-inline-controls">
                    {weekdayIds.map((id, index) => {
                      const day = index + 1;
                      const on = form.weekdays.includes(day);
                      return (
                        <Button
                          key={id}
                          size="xs"
                          variant={on ? "default" : "ghost"}
                          shape="pill"
                          aria-pressed={on}
                          onClick={() =>
                            set({
                              weekdays: on
                                ? form.weekdays.filter((value) => value !== day)
                                : [...form.weekdays, day],
                            })
                          }
                        >
                          {t(id)}
                        </Button>
                      );
                    })}
                  </span>
                </div>
              )}
              {needsTime && (
                <label className="scheduled-edit-row">
                  <span>{t("operations.schedules.at")}</span>
                  <Input
                    id="scheduled-edit-time"
                    className="w-auto shrink-0"
                    type="time"
                    required
                    aria-invalid={missingTime}
                    aria-describedby={missingTime ? "scheduled-edit-time-error" : undefined}
                    value={form.time}
                    onChange={(event) => set({ time: event.target.value })}
                  />
                </label>
              )}
              {missingTime && (
                <p id="scheduled-edit-time-error" role="alert" className="scheduled-edit-error">
                  {t("operations.schedules.timeRequired")}
                </p>
              )}
              {form.repeat === "once" && (
                <label className="scheduled-edit-row">
                  <span>{t("operations.schedules.date")}</span>
                  <Input
                    id="scheduled-edit-at"
                    className="w-auto shrink-0"
                    type="datetime-local"
                    value={form.at}
                    onChange={(event) => set({ at: event.target.value })}
                  />
                </label>
              )}
            </div>

            <div className="scheduled-edit-advanced-toggle">
              <Button
                type="button"
                variant="ghost-subtle"
                size="sm"
                aria-expanded={advancedOpen}
                data-testid="scheduled-edit-advanced-toggle"
                onClick={() => setAdvancedOpen((value) => !value)}
              >
                {t("operations.schedules.advancedSettings")}
                {advancedOpen ? (
                  <ChevronUp size={14} aria-hidden="true" />
                ) : (
                  <ChevronDown size={14} aria-hidden="true" />
                )}
              </Button>
            </div>

            {advancedOpen && (
              <div
                className="scheduled-edit-advanced-stack"
                data-testid="scheduled-edit-advanced-panel"
              >
                {!editing && (
                  <div className="scheduled-edit-field">
                    <label htmlFor="scheduled-create-title" className="scheduled-edit-label">
                      {t("operations.schedules.name")}
                    </label>
                    <Input
                      id="scheduled-create-title"
                      aria-label={t("operations.schedules.name")}
                      placeholder={t("operations.schedules.namePlaceholder")}
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                    />
                  </div>
                )}

                <div className="scheduled-edit-row-card">
                  <span id="scheduled-edit-scope-label">{t("operations.schedules.scope")}</span>
                  {editing ? (
                    <span className="scheduled-edit-row-value">{projectLabelText}</span>
                  ) : (
                    <Select
                      value={projectId}
                      disabled={saving}
                      onValueChange={(value) => value && setProjectId(value)}
                    >
                      <SelectTrigger
                        aria-labelledby="scheduled-edit-scope-label"
                        aria-label={t("operations.schedules.scope")}
                      >
                        <SelectValue>
                          {(id: string) =>
                            projects.find((p) => p.id === id)?.name ??
                            t("operations.schedules.global")
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="global_internal">
                          {t("operations.schedules.global")}
                        </SelectItem>
                        {projects.filter(scheduleTarget).map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name ?? p.root}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>

                {editing && hasUsageFacts && usage && (
                  <div className="scheduled-edit-row-card" data-testid="scheduled-edit-budget-row">
                    <span>{t("operations.schedules.tokenUsage")}</span>
                    <span className="scheduled-edit-row-value">
                      {usage.budget > 0
                        ? `${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.budget)}`
                        : `${formatCompactTokens(usage.used)} tokens`}
                    </span>
                  </div>
                )}

                {editing &&
                  usage &&
                  usage.budget > 0 &&
                  (usage.overBudget || usage.exhausted || task?.remainingBudget === 0) && (
                    <p className="scheduled-edit-hint" role="status">
                      {t("operations.schedules.budgetReadOnlyNote")}
                    </p>
                  )}

                {editing && hasMaxTurns && (
                  <div className="scheduled-edit-row-card">
                    <span>{t("operations.schedules.maxTurns")}</span>
                    <span className="scheduled-edit-row-value">{task?.maxTurns}</span>
                  </div>
                )}
              </div>
            )}

            {error && (
              <p role="alert" className="scheduled-edit-error">
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" shape="pill" disabled={saving} onClick={onClose}>
              {t("operations.schedules.cancelEdit")}
            </Button>
            <Button
              shape="pill"
              variant="default"
              disabled={saving || missingTime || !form.objective.trim() || !isDirty}
              data-testid="scheduled-edit-submit"
              onClick={() => void save()}
            >
              {saving
                ? t("operations.schedules.saving")
                : t(editing ? "operations.schedules.save" : "operations.schedules.create")}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 编辑已有任务：只提交改动过的字段，版本冲突时载入最新内容让用户重试。 */
export function ScheduledTaskEditDialog({
  schedules,
  task,
  project,
  action,
  onClose,
  onChanged,
}: {
  schedules: ScheduleApi;
  task: Data;
  project: Data;
  action: Action;
  onClose: () => void;
  onChanged?: (task: Data) => void;
}) {
  const [{ base, conflict }, setBase] = useState<{ base: Data; conflict?: UiMessageError }>({
    base: task,
  });
  return (
    <ScheduledTaskDialog
      key={base.revision}
      task={base}
      initialError={conflict}
      projects={[project]}
      action={action}
      onClose={onClose}
      onSubmit={async (values) => {
        const titleChanged =
          values.title != null && values.title.trim() !== String(base.title ?? "").trim();
        if (
          !titleChanged &&
          values.objective === (base.objective ?? "").trim() &&
          !values.scheduleV2
        )
          return;
        const target = { taskId: base.id };
        try {
          const result = await scheduleMutation(schedules, "edit", {
            ...target,
            requestId: crypto.randomUUID(),
            expectedRevision: base.revision,
            title: scheduleTitle(values.title ?? base.title, values.objective),
            objective: values.objective,
            ...(values.scheduleV2 ? { schedule: values.scheduleV2 } : {}),
          });
          if (result.status !== "completed") throw new Error(result.error);
          if (onChanged)
            onChanged(scheduleRow((await schedules.call("read", target)).task, [project]));
          window.dispatchEvent(
            new CustomEvent("areal-scheduled-tasks-changed", { detail: project.id }),
          );
        } catch (cause) {
          const latest = await schedules
            .call("read", target)
            .then((value) => scheduleRow(value.task, [project]))
            .catch((failure) => {
              throw new ScheduleReadbackError([cause, failure]);
            });
          if (latest && latest.revision !== base.revision) {
            // 版本变化会重建表单，新表单也需要显示这次冲突。
            const conflict = new UiMessageError({ id: "operations.schedules.conflict" });
            setBase({ base: latest, conflict });
            throw conflict;
          }
          throw cause;
        }
      }}
    />
  );
}
