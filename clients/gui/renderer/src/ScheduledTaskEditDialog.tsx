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
  Switch,
  Textarea,
} from "@areal/ui-web";
import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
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
import { sortReasoningEfforts } from "./lib/draftModelSelection.js";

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
const effortIds: Record<string, MessageId> = {
  none: "chat.composer.effort.none",
  minimal: "chat.composer.effort.minimal",
  low: "chat.composer.effort.low",
  medium: "chat.composer.effort.medium",
  high: "chat.composer.effort.high",
  xhigh: "chat.composer.effort.xhigh",
  max: "chat.composer.effort.max",
};
type CatalogModel = {
  providerId: string | null;
  modelId: string;
  displayName: string;
  available: boolean;
  isDefault: boolean;
  parameters?: { reasoningEffort?: string | null };
  reasoningEffortOptions: string[];
};
const modelKey = (model: { providerId: string | null; modelId: string }) =>
  JSON.stringify([model.providerId, model.modelId]);

/** 创建与编辑共用的表单值；model 为 null 表示跟随当前默认模型。 */
export type ScheduledTaskValues = {
  objective: string;
  scheduleV2?: NonNullable<ReturnType<typeof scheduleIntent>>;
  delivery: "thread" | "newThread";
  model: { providerId: string; modelId: string } | null;
  reasoningEffort: string | null;
};

/** 定时页新建、编辑任务共用的弹框：模型与工作区始终可见，推理强度与投递方式收进“高级”。 */
export function ScheduledTaskDialog({
  task,
  project,
  initialObjective = "",
  initialError,
  action,
  onClose,
  onSubmit,
}: {
  task?: Data;
  project?: Data;
  initialObjective?: string;
  initialError?: UiMessageError;
  action: Action;
  onClose: () => void;
  onSubmit: (values: ScheduledTaskValues, base: Data | undefined) => Promise<void>;
}) {
  const { t } = useI18n();
  const editing = !!task;
  const [form, setForm] = useState<ScheduleForm>(() =>
    task
      ? scheduleForm(task)
      : { ...scheduleForm({}), objective: initialObjective, repeat: "daily" },
  );
  const [initialForm] = useState(form);
  const [advanced, setAdvanced] = useState(false);
  const [models, setModels] = useState<CatalogModel[] | null>(null);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [model, setModel] = useState<string>(() => (task?.model ? modelKey(task.model) : ""));
  const [effort, setEffort] = useState<string>(task?.parameters?.reasoningEffort ?? "default");
  const [newThread, setNewThread] = useState(editing && task.delivery !== "thread");
  const [saving, setSaving] = useState(false),
    [error, setError] = useState(() => (initialError ? currentErrorText(initialError) : ""));
  useEffect(() => {
    let live = true;
    setModels(null);
    setCatalogFailed(false);
    void action("projectless", { operation: "catalog" })
      .then((value) => {
        if (!live) return;
        const catalog = value as Data;
        const data = ((catalog?.models ?? []) as CatalogModel[]).filter(
          (entry) => entry.available && entry.providerId,
        );
        setModels(data);
        // 定时任务显式绑定模型：新建（或未绑定模型的旧任务）按上次受理模型 > 首个可用模型预填，不再跟随全局默认。
        if (!task?.model) {
          const last = catalog?.lastAcceptedModel;
          const remembered = last
            ? data.find(
                (entry) =>
                  entry.providerId === last.model?.providerId && entry.modelId === last.modelId,
              )
            : undefined;
          const initial = remembered ?? data[0];
          if (initial) {
            setModel(modelKey(initial));
            setEffort(
              (remembered ? last?.reasoningEffort : undefined) ??
                initial.parameters?.reasoningEffort ??
                "default",
            );
          }
        }
      })
      .catch(() => {
        if (!live) return;
        setCatalogFailed(true);
        setModels([]);
      });
    return () => {
      live = false;
    };
  }, [action, task]);
  const selected = models?.find((entry) => modelKey(entry) === model);
  const set = (patch: Partial<ScheduleForm>) => setForm((value) => ({ ...value, ...patch }));
  const needsTime = form.repeat === "daily" || form.repeat === "weekly";
  const missingTime = needsTime && !form.time;
  const save = async () => {
    const objective = form.objective.trim();
    const scheduleV2 =
      editing && !scheduleChanged(initialForm, form) ? undefined : scheduleIntent(form, task ?? {});
    if (!objective || scheduleV2 === null) {
      setError(t("operations.schedules.invalidEdit"));
      return;
    }
    if (!selected?.providerId) {
      setAdvanced(true);
      setError(t("operations.schedules.modelRequired"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSubmit(
        {
          objective,
          scheduleV2,
          delivery: newThread ? "newThread" : "thread",
          model: selected?.providerId
            ? { providerId: selected.providerId, modelId: selected.modelId }
            : null,
          reasoningEffort: selected && effort !== "default" ? effort : null,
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
  const effortName = (value: string) => (effortIds[value] ? t(effortIds[value]) : value);
  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent size="sm" data-scheduled-edit={task?.id ?? "new"}>
        <div className="scheduled-edit grid gap-field">
          <DialogTitle>
            {t(editing ? "operations.schedules.editTitle" : "operations.schedules.newLabel")}
          </DialogTitle>
          <div className="text-ui-sm text-foreground-subtle break-words">
            {project && !project.projectless ? project.root : t("operations.schedules.projectless")}
          </div>
          <Textarea
            id="scheduled-edit-objective"
            aria-label={t("operations.schedules.objective")}
            placeholder={t("operations.schedules.objectivePlaceholder")}
            value={form.objective}
            rows={5}
            autoFocus={!editing}
            onChange={(event) => set({ objective: event.target.value })}
          />
          <div className="scheduled-edit-group">
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
              <span id="scheduled-edit-model">{t("operations.schedules.model")}</span>
              <Select
                value={model}
                disabled={!models?.length || saving}
                onValueChange={(value) => {
                  if (!value) return;
                  setModel(value);
                  setEffort("default");
                }}
              >
                <SelectTrigger aria-labelledby="scheduled-edit-model">
                  <SelectValue>
                    {(value: string) =>
                      models?.find((entry) => modelKey(entry) === value)?.displayName ||
                      t("operations.schedules.chooseModel")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(models ?? []).map((entry) => (
                    <SelectItem key={modelKey(entry)} value={modelKey(entry)}>
                      {entry.displayName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {!selected && (
              <div role="status" className="text-ui-sm">
                {models === null
                  ? t("operations.schedules.reading")
                  : catalogFailed
                    ? t("operations.schedules.catalogFailed")
                    : models.length
                      ? t("operations.schedules.modelRequired")
                      : t("chat.composer.noModelsGuidance")}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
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
              <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                <span id="scheduled-edit-every">{t("operations.schedules.every")}</span>
                <span className="flex flex-wrap items-center gap-1">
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
                className="flex flex-wrap items-center justify-between gap-2 text-ui-sm"
                role="group"
                aria-label={t("operations.schedules.onDays")}
              >
                <span>{t("operations.schedules.onDays")}</span>
                <span className="flex flex-wrap items-center gap-1">
                  {weekdayIds.map((id, index) => {
                    const day = index + 1;
                    const on = form.weekdays.includes(day);
                    return (
                      <Button
                        key={id}
                        size="xs"
                        variant={on ? "secondary" : "ghost"}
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
              <label className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                <span>{t("operations.schedules.at")}</span>
                <Input
                  id="scheduled-edit-time"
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
              <p id="scheduled-edit-time-error" role="alert">
                {t("operations.schedules.timeRequired")}
              </p>
            )}
            {form.repeat === "once" && (
              <label className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                <span>{t("operations.schedules.date")}</span>
                <Input
                  id="scheduled-edit-at"
                  type="datetime-local"
                  value={form.at}
                  onChange={(event) => set({ at: event.target.value })}
                />
              </label>
            )}
          </div>
          <div>
            <Button
              size="sm"
              variant="ghost-subtle"
              aria-expanded={advanced}
              aria-controls="scheduled-edit-advanced"
              onClick={() => setAdvanced(!advanced)}
            >
              <span>{t("operations.schedules.advanced")}</span>
              <ChevronDown
                className={
                  advanced
                    ? "size-3.5 rotate-180 transition-transform"
                    : "size-3.5 transition-transform"
                }
                aria-hidden="true"
              />
            </Button>
          </div>
          {advanced && (
            <div id="scheduled-edit-advanced" className="scheduled-edit-group">
              {!!selected?.reasoningEffortOptions.length && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                  <span id="scheduled-edit-effort">{t("operations.schedules.effort")}</span>
                  <Select value={effort} onValueChange={(value) => value && setEffort(value)}>
                    <SelectTrigger aria-labelledby="scheduled-edit-effort">
                      <SelectValue>
                        {(value: string) =>
                          value === "default"
                            ? t("chat.composer.serviceDefault")
                            : effortName(value)
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">{t("chat.composer.serviceDefault")}</SelectItem>
                      {sortReasoningEfforts(selected.reasoningEffortOptions).map((option) => (
                        <SelectItem key={option} value={option}>
                          {effortName(option)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <label className="flex flex-wrap items-center justify-between gap-2 text-ui-sm">
                <span>{t("operations.schedules.newThreadEachRun")}</span>
                <Switch checked={newThread} onCheckedChange={setNewThread} />
              </label>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          <DialogFooter>
            <Button variant="secondary" shape="pill" disabled={saving} onClick={onClose}>
              {t("operations.schedules.cancelEdit")}
            </Button>
            <Button
              shape="pill"
              variant="default"
              disabled={saving || missingTime || !form.objective.trim() || !selected?.providerId}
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
  task,
  project,
  action,
  onClose,
  onChanged,
}: {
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
      project={project}
      action={action}
      onClose={onClose}
      onSubmit={async (values) => {
        const modelChanged =
          values.model?.providerId !== base.model?.providerId ||
          values.model?.modelId !== base.model?.modelId ||
          values.reasoningEffort !== (base.parameters?.reasoningEffort ?? null);
        const changes = {
          ...(values.objective !== (base.objective ?? "").trim()
            ? { objective: values.objective }
            : {}),
          ...(values.scheduleV2 ? { scheduleV2: values.scheduleV2 } : {}),
          ...(values.delivery !== (base.delivery ?? "newThread")
            ? { delivery: values.delivery }
            : {}),
          ...(modelChanged && values.model
            ? {
                model: values.model,
                parameters: modelParameters(values.reasoningEffort),
              }
            : {}),
        };
        if (!Object.keys(changes).length) return;
        const target = {
          projectId: project.id,
          ...(task.executionProjectId ? { executionProjectId: task.executionProjectId } : {}),
          taskId: base.id,
        };
        try {
          const result = await action("manage", {
            ...target,
            operation: "taskUpdate",
            expectedRevision: base.revision,
            ...changes,
          });
          if (result && "id" in result && result.id === base.id) onChanged?.(result as Data);
          window.dispatchEvent(
            new CustomEvent("areal-scheduled-tasks-changed", { detail: project.id }),
          );
        } catch (cause) {
          const latest = await action("manage", {
            ...target,
            operation: "task",
          }).catch((failure) => {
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

/** Core 的 ModelParameters 要求列出可空字段；只固定推理强度。 */
export function modelParameters(reasoningEffort: string | null) {
  return { temperature: null, maxOutputTokens: null, reasoningEffort };
}
