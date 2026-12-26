import { hasSchedules } from "./hostSchedules";
import { localizedStatus, statusText, tr } from "../../shared/i18n";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { AlertTriangle, CalendarClock, Sparkles } from "nsh-icon-lucide";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  ScrollArea,
  Select,
  Separator,
  Spinner,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import {
  InlinePathField,
  SettingsNotice,
  type SettingsLocale,
} from "../../components/settings-kit";
import { iconClassFor } from "../../ui-kit/design";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import { tasksCopy } from "./copy";
import {
  TaskPreview,
  buildScheduleV2FromForm,
  formatScheduleAsCron,
  formatScheduleSummary,
  formValuesFromTask,
  formatTimestampShort,
  parseCronExpression,
  rememberTaskBinding,
  selectTaskModel,
  taskDetail,
  taskModels,
  taskTarget,
  taskUpdateFields,
  type NativeTaskProjectRef,
  type NativeTaskRecord,
  type PendingTaskCreateSubmission,
  type TaskBinding,
  type TaskFormValues,
  type TaskModelOption,
  type TaskTarget,
} from "./tasksController";

const COMMON_TIME_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "America/Los_Angeles",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
] as const;

function detectLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatLocalTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function splitAt(at?: string): { date: string; time: string } {
  if (at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at)) {
    return { date: at.slice(0, 10), time: at.slice(11, 16) };
  }
  const soon = new Date(Date.now() + 10 * 60 * 1000);
  return { date: formatLocalDate(soon), time: formatLocalTime(soon) };
}

function formatMonthDaysText(days?: (number | "last")[]): { text: string; last: boolean } {
  if (!days || days.length === 0) return { text: "1", last: false };
  const nums = days.filter((d): d is number => typeof d === "number");
  const last = days.includes("last");
  return { text: nums.join(", "), last };
}

function parseMonthDaysStrict(text: string, includeLast: boolean): (number | "last")[] {
  const out: (number | "last")[] = [];
  const seen = new Set<number>();
  const trimmed = text.trim();
  if (trimmed) {
    for (const part of trimmed.split(/[,\s]+/)) {
      if (!part) continue;
      if (!/^\d+$/.test(part)) {
        throw Error(tr("Invalid month day: {0}", part));
      }
      const n = Number(part);
      if (!Number.isSafeInteger(n) || n < 1 || n > 31) {
        throw Error(tr("Month day must be between 1 and 31: {0}", part));
      }
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  out.sort((a, b) => Number(a) - Number(b));
  if (includeLast) out.push("last");
  if (out.length === 0) {
    throw Error(tr("Select at least one day of month (1-31) or Last day"));
  }
  return out;
}

function parseStrictInt(raw: string, min: number, max: number, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw Error(tr("Invalid {0}", label));
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw Error(tr("{0} must be between {1} and {2}", label, min, max));
  }
  return n;
}

export type TaskEditorDialogProps = {
  open: boolean;
  host?: ShellHostAdapter;
  task?: NativeTaskRecord | null;
  projects: readonly NativeTaskProjectRef[];
  locale: SettingsLocale;
  context?: {
    initialObjective?: string;
    pendingSubmission?: PendingTaskCreateSubmission | null;
    onCheckPending?: () => void;
    onDismissPending?: () => void;
    onPickFolder?: () => Promise<string | null>;
  };
  actions: {
    onOpenChange: (open: boolean) => void;
    onSubmit: (
      values: TaskFormValues,
      editingTask?: NativeTaskRecord | null,
    ) => Promise<string | null>;
  };
};

export function TaskEditorDialog(props: TaskEditorDialogProps) {
  const palette = () => surfacePalette(colorScheme());
  const copy = () => tasksCopy(props.locale);

  const scheduled = Boolean(props.host && hasSchedules(props.host));
  const initial = formValuesFromTask(props.task ?? undefined);
  const initialAt = splitAt(initial.at);
  const initialMd = formatMonthDaysText(initial.monthDays);
  const localTz = detectLocalTimeZone();

  const fullTask = signal<NativeTaskRecord | null>(props.task ?? null);
  const loadingDetail = signal(Boolean(props.task && props.host));
  const detailError = signal("");

  const objective = signal(
    props.task ? initial.objective : (props.context?.initialObjective ?? initial.objective),
  );
  const frequency = signal<TaskFormValues["frequency"]>(initial.frequency);
  const localTime = signal(initial.localTime);
  const weekdays = signal<string[]>((initial.weekdays ?? [1]).map(String));
  const monthDaysText = signal(initialMd.text);
  const monthDayLast = signal(initialMd.last);
  const calendarInterval = signal(String(initial.calendarInterval ?? 1));
  const intervalEvery = signal(String(initial.every ?? initial.intervalMinutes ?? 60));
  const intervalUnit = signal<"minutes" | "hours">(initial.unit ?? "minutes");
  const onceDate = signal(initialAt.date);
  const onceTime = signal(initialAt.time);
  const timeZone = signal(initial.timeZone || localTz);
  const misfireKind = signal<"coalesce" | "skip">(initial.misfire?.kind ?? "coalesce");
  const maxLateness = signal(
    initial.misfire?.kind === "skip" ? String(initial.misfire.maxLatenessSeconds) : "300",
  );
  const projectId = signal(initial.projectId);
  const cwd = signal(initial.cwd);
  const delivery = signal<TaskFormValues["delivery"]>(initial.delivery);
  const cronInput = signal(formatScheduleAsCron(initial) ?? "");
  const cronFeedback = signal<{ tone: "info" | "error"; text: string } | null>(null);

  const models = signal<TaskModelOption[]>([]);
  const modelsStatus = signal<"loading" | "ready" | "error">(props.host && !scheduled ? "loading" : "ready");
  const modelsLoading = () => modelsStatus() === "loading";
  const modelsError = signal("");
  const boundModelUnavailable = signal(false);
  const modelTouched = signal(false);
  const selectedModelKey = signal(
    initial.model ? `${initial.model.providerId}::${initial.model.modelId}` : "",
  );
  const selectedEffort = signal<string | null>(initial.reasoningEffort ?? null);

  const saving = signal(false);
  const errorText = signal("");
  const previewTick = signal(0);

  const preview = props.host && !scheduled ? new TaskPreview(props.host) : null;
  let disposed = false;
  let detailEpoch = 0;
  let modelsEpoch = 0;
  let previewTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    disposed = true;
    detailEpoch += 1;
    modelsEpoch += 1;
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    preview?.invalidate();
  });

  const applyFormFromRecord = (rec: NativeTaskRecord) => {
    const f = formValuesFromTask(rec);
    const sp = splitAt(f.at);
    const md = formatMonthDaysText(f.monthDays);
    objective.set(f.objective);
    frequency.set(f.frequency);
    localTime.set(f.localTime);
    weekdays.set((f.weekdays ?? [1]).map(String));
    monthDaysText.set(md.text);
    monthDayLast.set(md.last);
    calendarInterval.set(String(f.calendarInterval ?? 1));
    intervalEvery.set(String(f.every ?? f.intervalMinutes ?? 60));
    intervalUnit.set(f.unit ?? "minutes");
    onceDate.set(sp.date);
    onceTime.set(sp.time);
    timeZone.set(f.timeZone || localTz);
    misfireKind.set(f.misfire?.kind ?? "coalesce");
    maxLateness.set(f.misfire?.kind === "skip" ? String(f.misfire.maxLatenessSeconds) : "300");
    projectId.set(f.projectId);
    cwd.set(f.cwd);
    delivery.set(f.delivery);
    cronInput.set(formatScheduleAsCron(f) ?? "");
    cronFeedback.set(null);
    if (f.model) {
      selectedModelKey.set(`${f.model.providerId}::${f.model.modelId}`);
      selectedEffort.set(f.reasoningEffort ?? null);
    } else {
      selectedModelKey.set("");
      selectedEffort.set(null);
    }
  };

  const resolvePreviewTarget = (): TaskTarget | null => {
    const rec = fullTask();
    if (rec) return taskTarget(rec);
    const pid = projectId();
    if (pid === "__independent__") {
      const p = props.projects.find((item) => item.projectless) ?? props.projects[0];
      return p
        ? { projectId: p.alias?.projectId ?? p.projectId, sourceId: p.alias?.sourceId }
        : null;
    }
    const proj = props.projects.find((item) => item.projectId === pid);
    if (!proj) return null;
    return {
      projectId: proj.alias?.projectId ?? proj.projectId,
      sourceId: proj.alias?.sourceId,
    };
  };

  const buildCurrentValues = (): TaskFormValues => {
    const freq = frequency();
    const unit = intervalUnit();
    let everyNum = 60;
    let intervalMinutes = 60;
    if (freq === "interval") {
      const maxEvery = unit === "hours" ? 24 * 365 : 60 * 24 * 365;
      everyNum = parseStrictInt(intervalEvery(), 1, maxEvery, tr("interval"));
      intervalMinutes = unit === "hours" ? everyNum * 60 : everyNum;
    }
    let calInt: number | undefined;
    if (freq === "daily" || freq === "weekly" || freq === "monthly") {
      calInt = parseStrictInt(calendarInterval(), 1, 366, tr("calendar interval"));
    }
    let parsedWeekdays: number[] | undefined;
    if (freq === "weekly") {
      parsedWeekdays = weekdays()
        .map((d) => Number(d))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7);
      if (parsedWeekdays.length === 0) {
        throw Error(tr("Select at least one weekday"));
      }
    }
    const parsedDays =
      freq === "monthly" ? parseMonthDaysStrict(monthDaysText(), monthDayLast()) : undefined;
    let atValue: string | undefined;
    if (freq === "once") {
      const d = onceDate().trim();
      const t = onceTime().trim();
      if (!/^\d{4}-\d\d-\d\d$/.test(d) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) {
        throw Error(tr("Enter a valid date (YYYY-MM-DD) and time (HH:MM)"));
      }
      atValue = `${d}T${t}`;
    }
    const misfire: TaskFormValues["misfire"] =
      misfireKind() === "skip"
        ? {
            kind: "skip",
            maxLatenessSeconds: parseStrictInt(maxLateness(), 0, 86400, tr("max lateness seconds")),
          }
        : { kind: "coalesce" };

    const list = models();
    const key = selectedModelKey();
    const matched = list.find((m) => `${m.providerId}::${m.modelId}` === key);
    const existingRec = fullTask();
    let binding: TaskBinding = {};
    if (matched) {
      binding = selectTaskModel(
        list,
        { providerId: matched.providerId, modelId: matched.modelId },
        selectedEffort(),
      );
    } else if (existingRec?.model && !modelTouched()) {
      binding = {
        model: {
          providerId: existingRec.model.providerId,
          modelId: existingRec.model.modelId,
        },
        reasoningEffort: selectedEffort(),
      };
    }

    return {
      objective: objective().trim(),
      frequency: freq,
      localTime: localTime().trim(),
      intervalMinutes,
      every: everyNum,
      unit,
      weekdays: parsedWeekdays,
      monthDays: parsedDays,
      calendarInterval: calInt,
      timeZone: timeZone().trim() || localTz,
      at: atValue,
      misfire,
      projectId: projectId(),
      cwd: cwd().trim(),
      delivery: delivery(),
      ...(binding.model ? { model: binding.model, reasoningEffort: binding.reasoningEffort } : {}),
    };
  };

  const invalidatePreviewNow = () => {
    if (previewTimer !== null) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    if (preview) {
      preview.invalidate();
      if (!disposed) previewTick.set(previewTick() + 1);
    }
  };

  const schedulePreviewRefresh = (immediateInvalidate = false) => {
    if (!preview || disposed) return;
    if (immediateInvalidate) {
      invalidatePreviewNow();
    } else if (previewTimer !== null) {
      clearTimeout(previewTimer);
    }
    const targetNow = resolvePreviewTarget();
    if (!targetNow) {
      invalidatePreviewNow();
      return;
    }
    previewTimer = setTimeout(() => {
      previewTimer = null;
      if (disposed || !preview) return;
      const target = resolvePreviewTarget();
      if (!target) {
        invalidatePreviewNow();
        return;
      }
      let values: TaskFormValues;
      try {
        values = buildCurrentValues();
        const existing = fullTask();
        if (existing) {
          taskUpdateFields(existing, values);
        } else {
          buildScheduleV2FromForm(values);
        }
      } catch (err) {
        preview.invalidate();
        preview.state = {
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        };
        previewTick.set(previewTick() + 1);
        return;
      }
      previewTick.set(previewTick() + 1);
      void preview
        .load(target, values, fullTask() ?? undefined, 5, undefined, props.locale)
        .finally(() => {
          if (!disposed) previewTick.set(previewTick() + 1);
        });
    }, 60);
  };

  const loadModelsCatalog = async (rec?: NativeTaskRecord | null) => {
    if (!props.host) return;
    const myEpoch = ++modelsEpoch;
    modelsStatus.set("loading");
    modelsError.set("");
    boundModelUnavailable.set(false);
    const pid = rec?.projectId ?? projectId();
    const proj =
      pid && pid !== "__independent__"
        ? props.projects.find((p) => p.projectId === pid)
        : undefined;
    const gen = proj ? props.host.liveServiceGeneration?.(proj.projectId) : undefined;
    try {
      const cat = await taskModels(
        props.host,
        proj && gen
          ? { projectId: proj.projectId, serviceGeneration: gen, sourceId: proj.alias?.sourceId }
          : undefined,
        rec ?? undefined,
      );
      if (disposed || myEpoch !== modelsEpoch) return;
      models.set(cat.models);
      modelsStatus.set("ready");
      const isEditing = Boolean(props.task || rec);
      const existingModel = rec?.model;
      if (isEditing) {
        if (existingModel) {
          const exists = cat.models.some(
            (m) => m.providerId === existingModel.providerId && m.modelId === existingModel.modelId,
          );
          if (!exists) {
            boundModelUnavailable.set(true);
            selectedModelKey.set("");
          } else {
            selectedModelKey.set(`${existingModel.providerId}::${existingModel.modelId}`);
            selectedEffort.set(rec?.parameters?.reasoningEffort ?? null);
          }
        } else if (!modelTouched()) {
          // 编辑无绑定任务时保持未绑定，绝不自动预填默认模型
          selectedModelKey.set("");
          selectedEffort.set(null);
        }
      } else if (!modelTouched()) {
        // 仅新建模式预填默认/最近模型
        if (cat.initial.model) {
          selectedModelKey.set(`${cat.initial.model.providerId}::${cat.initial.model.modelId}`);
          selectedEffort.set(cat.initial.reasoningEffort ?? null);
        } else if (cat.models[0]) {
          selectedModelKey.set(`${cat.models[0].providerId}::${cat.models[0].modelId}`);
          selectedEffort.set(cat.models[0].defaultEffort ?? null);
        } else {
          selectedModelKey.set("");
          selectedEffort.set(null);
        }
      }
    } catch (error) {
      if (!disposed && myEpoch === modelsEpoch) {
        modelsStatus.set("error");
        modelsError.set(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const initEditor = async () => {
    const myEpoch = ++detailEpoch;
    let resolved = props.task ?? null;
    if (props.task && props.host) {
      loadingDetail.set(true);
      detailError.set("");
      try {
        const loaded = await taskDetail(props.host, props.task);
        if (disposed || myEpoch !== detailEpoch) return;
        resolved = loaded;
        fullTask.set(loaded);
        applyFormFromRecord(loaded);
      } catch (error) {
        if (!disposed && myEpoch === detailEpoch) {
          detailError.set(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!disposed && myEpoch === detailEpoch) loadingDetail.set(false);
      }
    }
    if (!scheduled) await loadModelsCatalog(resolved);
    if (!disposed && myEpoch === detailEpoch) {
      schedulePreviewRefresh();
    }
  };

  queueMicrotask(() => {
    if (!disposed) void initEditor();
  });

  const workspaceItems = () => [
    { value: "__independent__", title: scheduled ? copy().generalTask : copy().independentWorkspace },
    ...props.projects
      .filter((p) => !p.projectless && (!scheduled || !p.projectId.startsWith("cloud-session:")))
      .map((p) => ({ value: p.projectId, title: p.name })),
  ];

  const timeZoneItems = () => {
    const set = new Set<string>([localTz, ...COMMON_TIME_ZONES]);
    const current = timeZone().trim();
    if (current) set.add(current);
    return Array.from(set).map((zone) => ({ value: zone, title: zone }));
  };

  const createLocked = () => !props.task && Boolean(props.context?.pendingSubmission);
  const truncatedBlocked = () => Boolean(fullTask()?.objectiveTruncated);
  const detailLoadFailed = () => Boolean(props.task && detailError());

  const handleSubmit = async () => {
    if (
      saving() ||
      createLocked() ||
      loadingDetail() ||
      truncatedBlocked() ||
      detailLoadFailed()
    ) {
      return;
    }
    if (!objective().trim()) {
      errorText.set(copy().editor.objectiveRequired);
      return;
    }
    const existingRec = fullTask();
    // 区分目录未验证（加载中/失败）与已就绪可用：旧绑定在未验证前禁止覆盖或误判提交。
    if (props.host && existingRec?.model) {
      if (modelsStatus() === "loading") {
        errorText.set(copy().editor.modelLoading);
        return;
      }
      if (modelsStatus() === "error") {
        errorText.set(modelsError() || copy().editor.modelUnavailableWarning);
        return;
      }
      if (boundModelUnavailable() && !selectedModelKey()) {
        errorText.set(copy().editor.modelUnavailableWarning);
        return;
      }
    }
    let values: TaskFormValues;
    try {
      values = buildCurrentValues();
      if (existingRec) {
        taskUpdateFields(existingRec, values);
      } else {
        buildScheduleV2FromForm(values);
      }
    } catch (error) {
      errorText.set(error instanceof Error ? error.message : String(error));
      return;
    }
    saving.set(true);
    errorText.set("");
    const err = await props.actions.onSubmit(values, fullTask());
    if (disposed) return;
    saving.set(false);
    if (err) {
      if (scheduled && existingRec && props.host && /conflict|revision/i.test(err)) {
        try {
          const latest = await taskDetail(props.host, existingRec);
          if (!disposed && latest.revision !== existingRec.revision) {
            fullTask.set(latest);
            applyFormFromRecord(latest);
            errorText.set(copy().editor.conflictReloaded);
            return;
          }
        } catch {
          // 回读失败时保留原冲突提示。
        }
      }
      errorText.set(err);
    } else {
      if (props.host && values.model) {
        rememberTaskBinding(props.host, {
          model: values.model,
          reasoningEffort: values.reasoningEffort ?? null,
        });
      }
      props.actions.onOpenChange(false);
    }
  };

  const syncCronFromForm = () => {
    try {
      const current = buildCurrentValues();
      cronInput.set(formatScheduleAsCron(current) ?? "");
      cronFeedback.set(null);
    } catch {
      // 表单尚未填完时保持当前 Cron 输入不动。
    }
  };

  const handleApplyCron = () => {
    const raw = cronInput().trim();
    if (!raw) {
      cronFeedback.set({ tone: "error", text: copy().editor.cronInvalid });
      return;
    }
    try {
      const parsed = parseCronExpression(raw);
      if (parsed.frequency) frequency.set(parsed.frequency);
      if (parsed.localTime !== undefined) localTime.set(parsed.localTime);
      if (parsed.calendarInterval !== undefined)
        calendarInterval.set(String(parsed.calendarInterval));
      if (parsed.weekdays) weekdays.set(parsed.weekdays.map(String));
      if (parsed.monthDays) {
        const md = formatMonthDaysText(parsed.monthDays);
        monthDaysText.set(md.text);
        monthDayLast.set(md.last);
      }
      if (parsed.every !== undefined) intervalEvery.set(String(parsed.every));
      if (parsed.unit) intervalUnit.set(parsed.unit);
      errorText.set("");
      cronFeedback.set({ tone: "info", text: copy().editor.cronApplied });
      schedulePreviewRefresh();
    } catch {
      cronFeedback.set({ tone: "error", text: copy().editor.cronInvalid });
    }
  };

  const liveScheduleSummary = () => {
    try {
      const vals = buildCurrentValues();
      const scheduleV2 = buildScheduleV2FromForm(vals);
      const cron = formatScheduleAsCron(vals);
      const misfireText =
        vals.misfire?.kind === "skip"
          ? `${copy().editor.misfireSkip} (${vals.misfire.maxLatenessSeconds}s)`
          : copy().editor.misfireCoalesce;
      return {
        summary: `${formatScheduleSummary({ scheduleV2, nextRunAt: null }, props.locale)} · ${misfireText}`,
        cron,
      };
    } catch (error) {
      return {
        error: localizedStatus(error instanceof Error ? error.message : String(error), props.locale),
      };
    }
  };

  const handlePickFolder = async () => {
    if (!props.context?.onPickFolder || saving()) return;
    const picked = await props.context.onPickFolder();
    if (picked) cwd.set(picked);
  };

  const selectedModelOption = () =>
    models().find((m) => `${m.providerId}::${m.modelId}` === selectedModelKey());

  const fieldLabelStyle = () => ({
    fontSize: tokens.typography.micro,
    fontWeight: "600" as const,
    color: palette().muted,
  });

  useLayerEntry({
    id: "tasks.editor.dialog",
    kind: "dialog",
    open: () => props.open,
    dismissible: () => !saving(),
    onDismiss: () => props.actions.onOpenChange(false),
  });

  return (
    <Dialog
      open={props.open}
      onOpenChange={(e) => {
        if (!saving()) props.actions.onOpenChange(e.open);
      }}
    >
      <DialogContent testID="tasks.editor.dialog" style={{ width: 620, maxWidth: "94%" }}>
        <DialogHeader>
          <DialogTitle>
            {props.task ? copy().editor.editTitle : copy().editor.createTitle}
          </DialogTitle>
          <DialogDescription>{scheduled ? copy().scheduleEditor : copy().editor.description}</DialogDescription>
        </DialogHeader>

        <ScrollArea style={{ maxHeight: 720 }}>
          <View style={{ gap: tokens.spacing.xs, paddingRight: tokens.spacing.xs }}>
            {() =>
              loadingDetail() ? (
                <View
                  testID="tasks.editor.loadingDetail"
                  style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}
                >
                  <Spinner size="sm" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                    {copy().editor.loadingDetail}
                  </Text>
                </View>
              ) : null
            }
            {() =>
              detailError() ? (
                <SettingsNotice
                  testID="tasks.editor.detailError"
                  tone="error"
                  compact
                  message={detailError()}
                />
              ) : null
            }
            {() =>
              truncatedBlocked() ? (
                <SettingsNotice
                  testID="tasks.editor.truncatedBlocked"
                  tone="warning"
                  compact
                  message={copy().editor.truncatedBlocked}
                />
              ) : null
            }
            {() => {
              const pending = props.context?.pendingSubmission;
              return createLocked() && pending && !pending.noticeDismissed ? (
                <SettingsNotice
                  testID="tasks.editor.pendingCreate"
                  tone="warning"
                  compact
                  title={copy().pendingCreateTitle}
                  message={
                    pending.stillPending
                      ? copy().pendingCreateStillPending
                      : copy().pendingCreateBody
                  }
                  action={
                    <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                      {props.context?.onCheckPending ? (
                        <Button
                          testID="tasks.editor.checkReceipt"
                          variant="outline"
                          size="xs"
                          disabled={pending.checking}
                          onPress={props.context.onCheckPending}
                        >
                          {pending.checking ? copy().checkingReceipt : copy().checkReceipt}
                        </Button>
                      ) : null}
                      {pending.stillPending &&
                      !pending.checking &&
                      props.context?.onDismissPending ? (
                        <Button
                          testID="tasks.editor.dismissPending"
                          variant="ghost"
                          size="xs"
                          onPress={props.context.onDismissPending}
                        >
                          {copy().dismissLock}
                        </Button>
                      ) : null}
                    </View>
                  }
                />
              ) : null;
            }}
            {() =>
              errorText() ? (
                <SettingsNotice
                  testID="tasks.editor.error"
                  tone="error"
                  message={localizedStatus(errorText(), props.locale)}
                  compact
                />
              ) : null
            }

            <Field>
              <Text style={fieldLabelStyle()}>{copy().editor.objectiveLabel}</Text>
              <Textarea
                testID="tasks.editor.objective"
                size="sm"
                autoFocus={!props.task}
                value={objective()}
                placeholder={copy().editor.objectivePlaceholder}
                accessibilityLabel={copy().editor.objectiveLabel}
                disabled={saving() || loadingDetail() || truncatedBlocked()}
                onChange={(e) => {
                  objective.set(e.value);
                  errorText.set("");
                }}
                style={{ maxHeight: 130 }}
              />
            </Field>

            {/* 显式模型与推理强度绑定 */}
            {() => {
              if (!props.host || scheduled) return null;
              const list = models();
              const chosen = selectedModelOption();

              return (
                <View testID="tasks.editor.modelSection" style={{ gap: tokens.spacing.sm }}>
                  {boundModelUnavailable() ? (
                    <SettingsNotice
                      testID="tasks.editor.modelUnavailable"
                      tone="warning"
                      compact
                      message={copy().editor.modelUnavailableWarning}
                    />
                  ) : null}
                  {modelsError() ? (
                    <SettingsNotice
                      testID="tasks.editor.modelsError"
                      tone="warning"
                      compact
                      message={modelsError()}
                    />
                  ) : null}
                  <View style={{ flexDirection: "row", gap: tokens.spacing.sm, alignItems: "flex-start" }}>
                    <View style={{ flex: 1 }}>
                      <Field>
                        <Text style={fieldLabelStyle()}>{copy().editor.modelLabel}</Text>
                        {modelsLoading() && list.length === 0 ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Spinner size="sm" />
                            <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                              {copy().editor.modelLoading}
                            </Text>
                          </View>
                        ) : list.length === 0 ? (
                          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                            {copy().editor.modelEmpty}
                          </Text>
                        ) : (
                          <Select
                            testID="tasks.editor.model"
                            size="sm"
                            value={selectedModelKey() || null}
                            disabled={saving() || loadingDetail()}
                            items={list.map((m) => ({
                              value: `${m.providerId}::${m.modelId}`,
                              title: m.providerName ? `${m.providerName} / ${m.displayName}` : m.displayName,
                            }))}
                            onChange={(e) => {
                              if (!e.value) return;
                              modelTouched.set(true);
                              selectedModelKey.set(e.value);
                              boundModelUnavailable.set(false);
                              const next = list.find((m) => `${m.providerId}::${m.modelId}` === e.value);
                              if (next && selectedEffort() && !next.efforts.includes(selectedEffort()!)) {
                                selectedEffort.set(next.defaultEffort ?? null);
                              }
                            }}
                          />
                        )}
                      </Field>
                    </View>

                    {chosen && chosen.efforts.length > 0 ? (
                      <View style={{ flex: 1 }}>
                        <Field>
                          <Text style={fieldLabelStyle()}>{copy().editor.effortLabel}</Text>
                          <ToggleGroup
                            testID="tasks.editor.effort"
                            variant="outline"
                            size="xs"
                            value={[selectedEffort() ?? "__default__"]}
                            onChange={(e) => {
                              const v = e.value?.[0];
                              selectedEffort.set(!v || v === "__default__" ? null : v);
                            }}
                          >
                            <ToggleGroupItem
                              value="__default__"
                              testID="tasks.editor.effort.default"
                            >
                              {copy().editor.effortDefault}
                            </ToggleGroupItem>
                            {chosen.efforts.map((eff) => (
                              <ToggleGroupItem
                                value={eff}
                                testID={`tasks.editor.effort.${eff}`}
                              >
                                {eff}
                              </ToggleGroupItem>
                            ))}
                          </ToggleGroup>
                        </Field>
                      </View>
                    ) : null}
                  </View>
                </View>
              );
            }}

            <Separator />

            {/* 完整 scheduleV2 规则（新建与编辑均可无损配置） */}
            <View style={{ gap: tokens.spacing.sm }}>
              <View style={{ flexDirection: "row", gap: tokens.spacing.md }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Field>
                    <Text style={fieldLabelStyle()}>{copy().editor.scheduleTypeLabel}</Text>
                    <Select
                      testID="tasks.editor.frequency"
                      size="sm"
                      value={frequency()}
                      disabled={saving() || loadingDetail()}
                      items={[
                        { value: "daily", title: copy().editor.repeatDaily },
                        { value: "weekly", title: copy().editor.repeatWeekly },
                        { value: "monthly", title: copy().editor.repeatMonthly },
                        { value: "interval", title: copy().editor.repeatInterval },
                        { value: "once", title: copy().editor.repeatOnce },
                      ]}
                      onChange={(e) => {
                        if (
                          e.value === "daily" ||
                          e.value === "weekly" ||
                          e.value === "monthly" ||
                          e.value === "interval" ||
                          e.value === "once"
                        ) {
                          frequency.set(e.value);
                          syncCronFromForm();
                          schedulePreviewRefresh();
                        }
                      }}
                    />
                  </Field>
                </View>

                <View style={{ flex: 1, minWidth: 0 }}>
                  <Field>
                    <Text style={fieldLabelStyle()}>{copy().editor.timeZoneLabel}</Text>
                    <Select
                      testID="tasks.editor.timeZone"
                      size="sm"
                      value={timeZone()}
                      disabled={saving() || loadingDetail()}
                      items={timeZoneItems()}
                      onChange={(e) => {
                        if (e.value) {
                          timeZone.set(e.value);
                          schedulePreviewRefresh();
                        }
                      }}
                    />
                  </Field>
                </View>
              </View>

              {() => {
                const freq = frequency();
                if (freq === "interval") {
                  return (
                    <View style={{ flexDirection: "row", gap: tokens.spacing.md, alignItems: "flex-end" }}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Field>
                          <Text style={fieldLabelStyle()}>{copy().editor.intervalEveryLabel}</Text>
                          <Input
                            testID="tasks.editor.interval"
                            size="sm"
                            value={intervalEvery()}
                            disabled={saving() || loadingDetail()}
                            accessibilityLabel={copy().editor.intervalEveryLabel}
                            onChange={(e) => {
                              intervalEvery.set(e.value);
                              syncCronFromForm();
                              schedulePreviewRefresh();
                            }}
                          />
                        </Field>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Field>
                          <Text style={fieldLabelStyle()}>{copy().editor.intervalUnitLabel}</Text>
                          <ToggleGroup
                            testID="tasks.editor.intervalUnit"
                            variant="outline"
                            size="sm"
                            value={[intervalUnit()]}
                            onChange={(e) => {
                              const v = e.value?.[0];
                              if (v === "minutes" || v === "hours") {
                                intervalUnit.set(v);
                                syncCronFromForm();
                                schedulePreviewRefresh();
                              }
                            }}
                          >
                            <ToggleGroupItem value="minutes" testID="tasks.editor.unit.minutes">
                              {copy().editor.unitMinutes}
                            </ToggleGroupItem>
                            <ToggleGroupItem value="hours" testID="tasks.editor.unit.hours">
                              {copy().editor.unitHours}
                            </ToggleGroupItem>
                          </ToggleGroup>
                        </Field>
                      </View>
                    </View>
                  );
                }

                if (freq === "once") {
                  return (
                    <View style={{ gap: tokens.spacing.xs }}>
                      <View style={{ flexDirection: "row", gap: tokens.spacing.md }}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Field>
                            <Text style={fieldLabelStyle()}>{copy().editor.onceDateLabel}</Text>
                            <Input
                              testID="tasks.editor.onceDate"
                              size="sm"
                              value={onceDate()}
                              placeholder="YYYY-MM-DD"
                              accessibilityLabel={copy().editor.onceDateLabel}
                              disabled={saving() || loadingDetail()}
                              onChange={(e) => {
                                onceDate.set(e.value);
                                schedulePreviewRefresh();
                              }}
                            />
                          </Field>
                        </View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Field>
                            <Text style={fieldLabelStyle()}>{copy().editor.onceTimeLabel}</Text>
                            <Input
                              testID="tasks.editor.onceTime"
                              size="sm"
                              value={onceTime()}
                              placeholder="HH:MM"
                              accessibilityLabel={copy().editor.onceTimeLabel}
                              disabled={saving() || loadingDetail()}
                              onChange={(e) => {
                                onceTime.set(e.value);
                                schedulePreviewRefresh();
                              }}
                            />
                          </Field>
                        </View>
                      </View>
                      <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                        <Button
                          testID="tasks.editor.onceToday"
                          variant="outline"
                          size="xs"
                          disabled={saving() || loadingDetail()}
                          onPress={() => {
                            const d = new Date(Date.now() + 15 * 60 * 1000);
                            onceDate.set(formatLocalDate(d));
                            onceTime.set(formatLocalTime(d));
                            schedulePreviewRefresh();
                          }}
                        >
                          {copy().editor.onceToday}
                        </Button>
                        <Button
                          testID="tasks.editor.onceTomorrow"
                          variant="outline"
                          size="xs"
                          disabled={saving() || loadingDetail()}
                          onPress={() => {
                            const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
                            onceDate.set(formatLocalDate(d));
                            onceTime.set("09:00");
                            schedulePreviewRefresh();
                          }}
                        >
                          {copy().editor.onceTomorrow}
                        </Button>
                      </View>
                    </View>
                  );
                }

                return (
                  <View style={{ gap: tokens.spacing.sm }}>
                    <View style={{ flexDirection: "row", gap: tokens.spacing.md }}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Field>
                          <Text style={fieldLabelStyle()}>{copy().editor.localTimeLabel}</Text>
                          <Input
                            testID="tasks.editor.localTime"
                            size="sm"
                            value={localTime()}
                            placeholder="09:00"
                            disabled={saving() || loadingDetail()}
                            accessibilityLabel={copy().editor.localTimeLabel}
                            onChange={(e) => {
                              localTime.set(e.value);
                              syncCronFromForm();
                              schedulePreviewRefresh();
                            }}
                          />
                        </Field>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Field>
                          <Text style={fieldLabelStyle()}>{copy().editor.calendarIntervalLabel}</Text>
                          <Input
                            testID="tasks.editor.calendarInterval"
                            size="sm"
                            value={calendarInterval()}
                            placeholder="1"
                            accessibilityLabel={copy().editor.calendarIntervalLabel}
                            disabled={saving() || loadingDetail()}
                            onChange={(e) => {
                              calendarInterval.set(e.value);
                              syncCronFromForm();
                              schedulePreviewRefresh();
                            }}
                          />
                        </Field>
                      </View>
                    </View>

                    {freq === "weekly" ? (
                      <Field>
                        <Text style={fieldLabelStyle()}>{copy().editor.weekdaysLabel}</Text>
                        <ToggleGroup
                          testID="tasks.editor.weekdays"
                          multiple
                          variant="outline"
                          size="xs"
                          value={weekdays()}
                          onChange={(e) => {
                            if (Array.isArray(e.value) && e.value.length > 0) {
                              weekdays.set(e.value);
                              syncCronFromForm();
                              schedulePreviewRefresh();
                            }
                          }}
                        >
                          {[1, 2, 3, 4, 5, 6, 7].map((dayNum, idx) => (
                            <ToggleGroupItem
                              value={String(dayNum)}
                              testID={`tasks.editor.weekday.${dayNum}`}
                            >
                              {copy().editor.weekdayShort[idx]}
                            </ToggleGroupItem>
                          ))}
                        </ToggleGroup>
                      </Field>
                    ) : null}

                    {freq === "monthly" ? (
                      <View style={{ flexDirection: "row", gap: tokens.spacing.sm, alignItems: "flex-end" }}>
                        <View style={{ flex: 1 }}>
                          <Field>
                            <Text style={fieldLabelStyle()}>{copy().editor.monthDaysLabel}</Text>
                            <Input
                              testID="tasks.editor.monthDays"
                              size="sm"
                              value={monthDaysText()}
                              placeholder={copy().editor.monthDaysPlaceholder}
                              accessibilityLabel={copy().editor.monthDaysLabel}
                              disabled={saving() || loadingDetail()}
                              onChange={(e) => {
                                monthDaysText.set(e.value);
                                syncCronFromForm();
                                schedulePreviewRefresh();
                              }}
                            />
                          </Field>
                        </View>
                        <Button
                          testID="tasks.editor.monthDayLast"
                          variant={monthDayLast() ? "default" : "outline"}
                          size="sm"
                          disabled={saving() || loadingDetail()}
                          onPress={() => {
                            monthDayLast.set(!monthDayLast());
                            syncCronFromForm();
                            schedulePreviewRefresh();
                          }}
                        >
                          {copy().editor.monthDayLast}
                        </Button>
                      </View>
                    ) : null}
                  </View>
                );
              }}

              {/* Cron 表达式快捷输入（映射到标准 ScheduleV2 规则，双向同步） */}
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", gap: tokens.spacing.sm, alignItems: "flex-end" }}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Field>
                      <Text style={fieldLabelStyle()}>{copy().editor.cronLabel}</Text>
                      <Input
                        testID="tasks.editor.cron"
                        size="sm"
                        value={cronInput()}
                        placeholder={copy().editor.cronPlaceholder}
                        accessibilityLabel={copy().editor.cronLabel}
                        disabled={saving() || loadingDetail()}
                        onChange={(e) => {
                          cronInput.set(e.value);
                          cronFeedback.set(null);
                        }}
                        onSubmit={() => handleApplyCron()}
                      />
                    </Field>
                  </View>
                  <Button
                    testID="tasks.editor.cronApply"
                    variant="outline"
                    size="sm"
                    disabled={saving() || loadingDetail() || !cronInput().trim()}
                    onPress={handleApplyCron}
                  >
                    {copy().editor.cronApply}
                  </Button>
                </View>
                {() => {
                  const fb = cronFeedback();
                  if (!fb) return null;
                  return (
                    <Text
                      testID="tasks.editor.cronFeedback"
                      style={{
                        fontSize: tokens.typography.micro,
                        color: fb.tone === "error" ? palette().warningText : palette().muted,
                      }}
                    >
                      {fb.text}
                    </Text>
                  );
                }}
              </View>

              {/* 错过策略 */}
              <View style={{ flexDirection: "row", gap: tokens.spacing.md, alignItems: "flex-end" }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Field>
                    <Text style={fieldLabelStyle()}>{copy().editor.misfireLabel}</Text>
                    <ToggleGroup
                      testID="tasks.editor.misfire"
                      variant="outline"
                      size="xs"
                      value={[misfireKind()]}
                      onChange={(e) => {
                        const v = e.value?.[0];
                        if (v === "coalesce" || v === "skip") {
                          misfireKind.set(v);
                          schedulePreviewRefresh();
                        }
                      }}
                    >
                      <ToggleGroupItem value="coalesce" testID="tasks.editor.misfire.coalesce">
                        {copy().editor.misfireCoalesce}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="skip" testID="tasks.editor.misfire.skip">
                        {copy().editor.misfireSkip}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </Field>
                </View>
                {() =>
                  misfireKind() === "skip" ? (
                    <View style={{ width: 160 }}>
                      <Field>
                        <Text style={fieldLabelStyle()}>{copy().editor.maxLatenessLabel}</Text>
                        <Input
                          testID="tasks.editor.maxLateness"
                          size="sm"
                          value={maxLateness()}
                          accessibilityLabel={copy().editor.maxLatenessLabel}
                          disabled={saving() || loadingDetail()}
                          onChange={(e) => {
                            maxLateness.set(e.value);
                            schedulePreviewRefresh();
                          }}
                        />
                      </Field>
                    </View>
                  ) : null
                }
              </View>

              {/* 未来触发时间实时预览与 DST 警告（schedules.* 模式展示本地实时调度摘要 + Cron 预览） */}
              {() => {
                void previewTick();
                if (!preview) {
                  const live = liveScheduleSummary();
                  return (
                    <Card
                      testID="tasks.editor.scheduleSummary"
                      style={{
                        backgroundColor: palette().surface,
                        borderColor: palette().border,
                        borderWidth: 1,
                        borderRadius: tokens.radius.sm,
                      }}
                    >
                      <CardContent style={{ padding: tokens.spacing.sm, gap: 4 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Icon icon={CalendarClock} size={13} class={iconClassFor(colorScheme(), "muted")} />
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().text }}>
                              {copy().editor.scheduleSummaryTitle}
                            </Text>
                          </View>
                          {"cron" in live && live.cron ? (
                            <Badge variant="outline">{live.cron}</Badge>
                          ) : null}
                        </View>
                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            color: "error" in live ? palette().warningText : palette().muted,
                          }}
                        >
                          {"error" in live ? live.error : live.summary}
                        </Text>
                      </CardContent>
                    </Card>
                  );
                }
                const st = preview.state;
                return (
                  <Card
                    testID="tasks.editor.preview"
                    style={{
                      backgroundColor: palette().surface,
                      borderColor: palette().border,
                      borderWidth: 1,
                      borderRadius: tokens.radius.sm,
                    }}
                  >
                    <CardContent style={{ padding: tokens.spacing.sm, gap: 6 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Icon icon={CalendarClock} size={13} class={iconClassFor(colorScheme(), "muted")} />
                        <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette().text }}>
                          {copy().editor.previewTitle}
                        </Text>
                        {st.kind === "ready" ? (
                          <Badge variant="outline">{st.value.timeZone}</Badge>
                        ) : null}
                      </View>
                      {st.kind === "loading" ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Spinner size="sm" />
                          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                            {copy().editor.previewLoading}
                          </Text>
                        </View>
                      ) : st.kind === "error" ? (
                        <Text
                          testID="tasks.editor.previewError"
                          style={{ fontSize: tokens.typography.micro, color: palette().warningText }}
                        >
                          {statusText(st.message)}
                        </Text>
                      ) : st.kind === "ready" ? (
                        <View style={{ gap: 4 }}>
                          {st.value.occurrences.length > 0 ? (
                            st.value.occurrences.map((occ) => (
                              <Text style={{ fontSize: tokens.typography.micro, color: palette().text }}>
                                {`• ${occ.localTime || formatTimestampShort(occ.at, props.locale)}`}
                              </Text>
                            ))
                          ) : (
                            <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                              {copy().editor.previewEmpty}
                            </Text>
                          )}
                          {st.value.warningText.length > 0 ? (
                            <View
                              testID="tasks.editor.previewWarnings"
                              style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingTop: 2 }}
                            >
                              <Icon icon={AlertTriangle} size={13} class={iconClassFor(colorScheme(), "muted")} />
                              <Text style={{ flex: 1, fontSize: tokens.typography.micro, color: palette().warningText }}>
                                {st.value.warningText.join(" · ")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      ) : (
                        <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                          {copy().editor.previewEmpty}
                        </Text>
                      )}
                    </CardContent>
                  </Card>
                );
              }}
            </View>

            {() =>
              !props.task ? (
                <View style={{ gap: tokens.spacing.md }}>
                  <Field>
                    <Text style={fieldLabelStyle()}>{copy().editor.workspaceLabel}</Text>
                    <Select
                      testID="tasks.editor.workspace"
                      size="sm"
                      value={projectId()}
                      disabled={saving()}
                      items={workspaceItems()}
                      onChange={(e) => {
                        if (e.value) {
                          projectId.set(e.value);
                          if (!scheduled) void loadModelsCatalog(null);
                          schedulePreviewRefresh(true);
                        }
                      }}
                    />
                  </Field>

                  {!scheduled ? (<Field>
                    <Text style={fieldLabelStyle()}>{copy().editor.folderLabel}</Text>
                    <InlinePathField
                      testID="tasks.editor.folder"
                      value={cwd()}
                      placeholder={copy().editor.folderPlaceholder}
                      browseLabel={copy().chooseFolder}
                      disabled={saving()}
                      onChange={(next) => cwd.set(next)}
                      onPickFolder={props.context?.onPickFolder ? () => void handlePickFolder() : undefined}
                    />
                  </Field>) : null}
                </View>
              ) : null
            }

            {!scheduled ? (<Field>
              <Text style={fieldLabelStyle()}>{copy().editor.deliveryLabel}</Text>
              <Select
                testID="tasks.editor.delivery"
                size="sm"
                value={delivery()}
                disabled={saving() || loadingDetail()}
                items={[
                  { value: "thread", title: copy().deliveryThread },
                  { value: "newThread", title: copy().deliveryNewThread },
                ]}
                onChange={(e) => {
                  if (e.value === "thread" || e.value === "newThread") {
                    delivery.set(e.value);
                  }
                }}
              />
            </Field>) : null}
          </View>
        </ScrollArea>

        <DialogFooter>
          <Button
            testID="tasks.editor.cancel"
            variant="outline"
            size="sm"
            disabled={saving()}
            onPress={() => props.actions.onOpenChange(false)}
          >
            {copy().cancel}
          </Button>
          <Button
            testID="tasks.editor.submit"
            variant="default"
            size="sm"
            loading={saving()}
            disabled={
              saving() ||
              createLocked() ||
              loadingDetail() ||
              truncatedBlocked() ||
              detailLoadFailed()
            }
            onPress={() => void handleSubmit()}
          >
            <Icon icon={Sparkles} size={13} class={iconClassFor(colorScheme(), "inverted")} />
            {saving() ? copy().saving : props.task ? copy().save : copy().create}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
