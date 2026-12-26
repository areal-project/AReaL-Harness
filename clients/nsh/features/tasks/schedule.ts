import type {
  LocalDesktopProjectlessResult,
  WorkbenchManageInputModelRef,
  WorkbenchManagedTaskScheduleContextResult,
  WorkbenchManagedTaskSchedulePreviewResult,
  WorkbenchManagedTask,
} from "../../../gui/packages/client/generated/host-protocol";
import type { ShellHostAdapter } from "../chat/types";
import type { NativeTaskRecord, NativeTaskScheduleV2, TaskFormValues } from "./tasksController";

type Calendar = Extract<NativeTaskScheduleV2["rule"], { kind: "calendar" }>;
export type TaskScheduleFields = {
  frequency: "daily" | "weekly" | "monthly" | "once" | "interval";
  localTime: string;
  intervalMinutes: number;
  weekdays?: number[];
  monthDays?: Calendar["monthDays"];
  timeZone?: string;
  calendarInterval?: number;
  anchorDate?: string | null;
  at?: string;
  every?: number;
  unit?: "hours" | "minutes";
  misfire?: NativeTaskScheduleV2["misfire"];
};
export type TaskModel = WorkbenchManageInputModelRef;
export type TaskModelOption = TaskModel & {
  displayName: string;
  providerName?: string;
  efforts: string[];
  defaultEffort?: string | null;
};
export type TaskBinding = { model?: TaskModel | null; reasoningEffort?: string | null };
export type TaskTarget = { projectId: string; sourceId?: string };
export function taskTarget(task: NativeTaskRecord): TaskTarget {
  return {
    projectId: task.executionProjectId || task.projectId,
    ...(task.sourceId ? { sourceId: task.sourceId } : {}),
  };
}
export function taskReader(host: ShellHostAdapter) {
  const read = host.workbenchRead;
  if (!read) throw Error("Host read unavailable");
  return read;
}
export function taskBinding({ model, reasoningEffort }: TaskBinding) {
  if (!model) {
    if (reasoningEffort != null) throw Error("Select a model before choosing a reasoning effort");
    return {};
  }
  if (
    !Object.hasOwn(model, "providerId") ||
    !Object.hasOwn(model, "modelId") ||
    !model.providerId.trim() ||
    !model.modelId.trim()
  )
    throw Error("Invalid task model");
  return {
    model: { providerId: model.providerId, modelId: model.modelId },
    parameters: {
      temperature: null,
      maxOutputTokens: null,
      reasoningEffort: reasoningEffort ?? null,
    },
  };
}
const sameModel = (a?: TaskModel | null, b?: TaskModel | null) =>
  a?.providerId === b?.providerId && a?.modelId === b?.modelId;
export function selectTaskModel(
  models: readonly TaskModelOption[],
  model: TaskModel,
  effort?: string | null,
): Required<TaskBinding> {
  const row = models.find((m) => sameModel(m, model));
  if (!row || (effort != null && !row.efforts.includes(effort)))
    throw Error("Model or reasoning effort unavailable");
  return {
    model: { providerId: row.providerId, modelId: row.modelId },
    reasoningEffort: effort ?? null,
  };
}
const accepted = new Map<string, Required<TaskBinding>>();
function identityKey(host: ShellHostAdapter) {
  const authority = host.authority?.();
  return authority ? JSON.stringify([authority.hostId, authority.principal]) : undefined;
}
// 本进程仅记忆已获明确回执的选择，冷启动仍由 Host 提供上次受理模型。
export function rememberTaskBinding(host: ShellHostAdapter, binding: TaskBinding) {
  const key = identityKey(host);
  if (key && binding.model)
    accepted.set(key, {
      model: { ...binding.model },
      reasoningEffort: binding.reasoningEffort ?? null,
    });
}
export async function taskModels(
  host: ShellHostAdapter,
  project?: { projectId: string; serviceGeneration: string; sourceId?: string },
  task?: NativeTaskRecord,
) {
  const identity = host.connectionIdentity?.();
  const catalog = await taskReader(host)<
    Extract<LocalDesktopProjectlessResult, { models: unknown }>
  >("desktop.command", {
    command: "projectless",
    ...(project?.sourceId ? { sourceId: project.sourceId } : {}),
    request: { operation: "catalog" },
  });
  if (project && !host.composerModels) throw Error("Project models unavailable");
  const full = project
    ? await host.composerModels!(project.projectId, project.serviceGeneration)
    : undefined;
  if (identity?.connectionId !== host.connectionIdentity?.()?.connectionId)
    throw Error("Host changed");
  const models: TaskModelOption[] = [];
  for (const row of full?.models ?? catalog.models) {
    if (
      !Object.hasOwn(row, "providerId") ||
      !row.providerId ||
      !Object.hasOwn(row, "modelId") ||
      !row.modelId ||
      row.unavailableReason ||
      row.availability === "unavailable"
    )
      continue;
    const source = catalog.models.find(
      (m) => m.providerId === row.providerId && m.modelId === row.modelId,
    );
    if ((row.available ?? source?.available) !== true || source?.unavailableReason) continue;
    models.push({
      providerId: row.providerId,
      modelId: row.modelId,
      displayName: row.displayName || row.modelId,
      providerName: row.providerName,
      efforts:
        row.capabilities?.reasoning === false
          ? []
          : (row.reasoningEffortOptions ??
            row.capabilities?.reasoningEffortOptions ??
            source?.reasoningEffortOptions ??
            []),
      defaultEffort: row.parameters?.reasoningEffort ?? source?.parameters?.reasoningEffort,
    });
  }
  const last = full?.lastAcceptedModel ?? catalog.lastAcceptedModel;
  const saved = accepted.get(identityKey(host) ?? "");
  const recent = saved?.model && models.find((m) => sameModel(m, saved.model));
  const remembered = models.find(
    (m) => m.providerId === last?.model?.providerId && m.modelId === last?.modelId,
  );
  const row = recent ?? remembered ?? models[0];
  const effort = recent
    ? saved?.reasoningEffort
    : ((remembered && last?.reasoningEffort) ?? row?.defaultEffort);
  const initial: TaskBinding = task?.model
    ? { model: task.model, reasoningEffort: task.parameters?.reasoningEffort ?? null }
    : row
      ? selectTaskModel(models, row, effort && row.efforts.includes(effort) ? effort : null)
      : {};
  return { models, initial, lastAcceptedModel: last };
}

function integer(n: number, min: number, max: number, label: string) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error("Invalid " + label);
  return n;
}
function localInput(seconds: number) {
  const d = new Date(seconds * 1000),
    pad = (n: number) => String(n).padStart(2, "0");
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    "T" +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}
function days(f: TaskScheduleFields) {
  const monthly = f.frequency === "monthly";
  const values = monthly ? (f.monthDays ?? [1]) : (f.weekdays ?? [1]);
  if (!values.length) throw Error("Select at least one day");
  const rank = (x: number | "last") =>
    x === "last" && monthly ? 32 : integer(Number(x), 1, monthly ? 31 : 7, "day");
  for (const d of values) {
    if (typeof d !== "number" && d !== "last") throw Error("Invalid day");
    rank(d);
  }
  return [...new Set(values)].sort((a, b) => rank(a) - rank(b));
}
function duration(f: TaskScheduleFields) {
  if (f.unit !== undefined && f.unit !== "minutes" && f.unit !== "hours")
    throw Error("Invalid interval unit");
  return integer(
    integer(f.every ?? f.intervalMinutes, 1, 525600, "interval") * (f.unit === "hours" ? 3600 : 60),
    1,
    31536000,
    "interval",
  );
}
function policy(f: TaskScheduleFields): NativeTaskScheduleV2["misfire"] {
  const p = f.misfire ?? { kind: "skip", maxLatenessSeconds: 300 };
  if (p.kind === "coalesce") return { kind: "coalesce" };
  if (p.kind !== "skip") throw Error("Invalid misfire policy");
  return { kind: "skip", maxLatenessSeconds: integer(p.maxLatenessSeconds, 0, 86400, "lateness") };
}
export function buildScheduleV2FromForm(
  f: TaskScheduleFields,
  nowMs = Date.now(),
): NativeTaskScheduleV2 {
  const now = Math.floor(nowMs / 1000);
  const base = { version: 1, overlap: "skip" as const, misfire: policy(f) };
  if (f.frequency === "interval") {
    const intervalSeconds = duration(f);
    // 原生旧表单仅传分钟，沿用当前秒锚点。显式单位按编辑器的首个间隔起算。
    return {
      ...base,
      rule: {
        kind: "interval",
        intervalSeconds,
        anchorAt: now + (f.every === undefined && f.unit === undefined ? 0 : intervalSeconds),
      },
    };
  }
  if (f.frequency === "once") {
    const at = f.at === undefined ? now + 600 : Math.floor(new Date(f.at).getTime() / 1000);
    if (
      !Number.isSafeInteger(at) ||
      at <= now ||
      (f.at !== undefined && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(f.at) || localInput(at) !== f.at))
    )
      throw Error("Select a valid future date and time");
    return { ...base, rule: { kind: "once", at } };
  }
  if (
    !["daily", "weekly", "monthly"].includes(f.frequency) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(f.localTime)
  )
    throw Error("Invalid calendar time");
  const timeZone = f.timeZone ?? (new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  if (!timeZone?.trim()) throw Error("Missing time zone");
  new Intl.DateTimeFormat("en", { timeZone });
  if (
    f.anchorDate &&
    (!/^\d{4}-\d\d-\d\d$/.test(f.anchorDate) ||
      new Date(f.anchorDate).toISOString().slice(0, 10) !== f.anchorDate)
  )
    throw Error("Invalid anchor date");
  return {
    ...base,
    rule: {
      kind: "calendar",
      frequency: f.frequency,
      localTime: f.localTime,
      timeZone,
      interval: integer(f.calendarInterval ?? 1, 1, 366, "calendar interval"),
      ...(f.anchorDate ? { anchorDate: f.anchorDate } : {}),
      ...(f.frequency === "weekly"
        ? { weekdays: days(f) as number[] }
        : f.frequency === "monthly"
          ? { monthDays: days(f) }
          : {}),
    },
  };
}

export function formValuesFromTask(task?: NativeTaskRecord): TaskFormValues {
  const rule = task?.scheduleV2?.rule;
  const f: TaskFormValues = {
    objective: task?.objective ?? "",
    frequency: "daily",
    localTime: "09:00",
    intervalMinutes: 60,
    projectId: task?.scope === "project" ? task.projectId : "__independent__",
    cwd: "",
    delivery: task?.delivery ?? "thread",
    misfire: task?.scheduleV2?.misfire,
    model: task?.model,
    reasoningEffort: task?.parameters?.reasoningEffort,
  };
  if (rule?.kind === "calendar")
    Object.assign(f, {
      frequency: rule.frequency,
      localTime: rule.localTime,
      timeZone: rule.timeZone,
      calendarInterval: rule.interval,
      anchorDate: rule.anchorDate,
      weekdays: rule.weekdays?.slice(),
      monthDays: rule.monthDays?.slice(),
    });
  if (rule?.kind === "interval") {
    const hours = rule.intervalSeconds % 3600 === 0;
    f.frequency = "interval";
    f.intervalMinutes = Math.max(1, Math.round(rule.intervalSeconds / 60));
    f.unit = hours ? "hours" : "minutes";
    f.every = hours ? rule.intervalSeconds / 3600 : f.intervalMinutes;
  }
  if (rule?.kind === "once") {
    f.frequency = "once";
    f.at = localInput(rule.at);
  }
  return f;
}

const CRON_WEEKDAY_NAMES: Readonly<Record<string, number>> = {
  SUN: 7,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

function parseCronFieldValues(
  field: string,
  min: number,
  max: number,
  options?: { allowZeroAsSeven?: boolean; allowLast?: boolean; names?: Readonly<Record<string, number>> },
): (number | "last")[] {
  const out: (number | "last")[] = [];
  const seen = new Set<number | "last">();
  for (const part of field.split(",")) {
    const token = part.trim().toUpperCase();
    if (!token) throw Error("Invalid cron expression");
    if (options?.allowLast && token === "L") {
      if (!seen.has("last")) {
        seen.add("last");
        out.push("last");
      }
      continue;
    }
    const parseAtom = (raw: string): number => {
      if (options?.names && Object.hasOwn(options.names, raw)) return options.names[raw];
      if (!/^\d+$/.test(raw)) throw Error("Invalid cron expression");
      let n = Number(raw);
      if (options?.allowZeroAsSeven && n === 0) n = 7;
      if (!Number.isSafeInteger(n) || n < min || n > max) throw Error("Invalid cron expression");
      return n;
    };
    const rangeMatch = /^([A-Z0-9]+)-([A-Z0-9]+)$/.exec(token);
    if (rangeMatch) {
      const start = parseAtom(rangeMatch[1]);
      const end = parseAtom(rangeMatch[2]);
      if (start > end) throw Error("Invalid cron expression");
      for (let v = start; v <= end; v++) {
        if (!seen.has(v)) {
          seen.add(v);
          out.push(v);
        }
      }
    } else {
      const v = parseAtom(token);
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  if (out.length === 0) throw Error("Invalid cron expression");
  return out;
}

/**
 * 将标准 5 段 Cron 表达式（分 时 日 月 周）解析为宿主 ScheduleV2 对应的表单字段。
 * 仅接受可无损映射到 interval / daily / weekly / monthly 的规则，不支持的表达式显式报错。
 */
export function parseCronExpression(raw: string): Partial<TaskScheduleFields> {
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 5) throw Error("Invalid cron expression");
  const [minField, hourField, domField, monthField, dowField] = parts;
  if (monthField !== "*") throw Error("Unsupported cron expression");

  // 每 N 分钟：*/N * * * *
  const everyMin = /^\*\/(\d+)$/.exec(minField);
  if (everyMin && hourField === "*" && domField === "*" && dowField === "*") {
    const n = integer(Number(everyMin[1]), 1, 59, "interval");
    return { frequency: "interval", every: n, unit: "minutes", intervalMinutes: n };
  }
  // 每 N 小时：0 */N * * *
  const everyHour = /^\*\/(\d+)$/.exec(hourField);
  if (minField === "0" && everyHour && domField === "*" && dowField === "*") {
    const n = integer(Number(everyHour[1]), 1, 23, "interval");
    return { frequency: "interval", every: n, unit: "hours", intervalMinutes: n * 60 };
  }

  if (!/^\d+$/.test(minField) || !/^\d+$/.test(hourField)) {
    throw Error("Unsupported cron expression");
  }
  const minute = integer(Number(minField), 0, 59, "minute");
  const hour = integer(Number(hourField), 0, 23, "hour");
  const localTime = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  if (domField === "*" && dowField === "*") {
    return { frequency: "daily", localTime, calendarInterval: 1 };
  }
  const everyDays = /^\*\/(\d+)$/.exec(domField);
  if (everyDays && dowField === "*") {
    const interval = integer(Number(everyDays[1]), 1, 31, "calendar interval");
    return { frequency: "daily", localTime, calendarInterval: interval };
  }
  if (domField === "*" && dowField !== "*") {
    const weekdays = (
      parseCronFieldValues(dowField, 1, 7, {
        allowZeroAsSeven: true,
        names: CRON_WEEKDAY_NAMES,
      }) as number[]
    ).sort((a, b) => a - b);
    return { frequency: "weekly", localTime, weekdays, calendarInterval: 1 };
  }
  if (domField !== "*" && dowField === "*") {
    const monthDays = parseCronFieldValues(domField, 1, 31, { allowLast: true });
    monthDays.sort((a, b) => (a === "last" ? 32 : a) - (b === "last" ? 32 : b));
    return { frequency: "monthly", localTime, monthDays, calendarInterval: 1 };
  }
  throw Error("Unsupported cron expression");
}

/** 将结构化调度字段格式化为标准 5 段 Cron 表达式（仅当可精确表达时返回）。 */
export function formatScheduleAsCron(f: TaskScheduleFields): string | null {
  if (f.frequency === "once") return null;
  if (f.frequency === "interval") {
    const unit = f.unit ?? "minutes";
    const every = f.every ?? f.intervalMinutes;
    if (!Number.isSafeInteger(every) || every < 1) return null;
    if (unit === "minutes" && every <= 59) return `*/${every} * * * *`;
    if (unit === "hours" && every <= 23) return `0 */${every} * * *`;
    return null;
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(f.localTime)) return null;
  const [hStr, mStr] = f.localTime.split(":");
  const hour = Number(hStr);
  const minute = Number(mStr);
  const calInt = f.calendarInterval ?? 1;
  if (f.frequency === "daily") {
    if (calInt === 1) return `${minute} ${hour} * * *`;
    if (calInt >= 2 && calInt <= 31) return `${minute} ${hour} */${calInt} * *`;
    return null;
  }
  if (calInt !== 1) return null;
  if (f.frequency === "weekly") {
    const w = [...new Set(f.weekdays ?? [1])].filter((n) => n >= 1 && n <= 7).sort((a, b) => a - b);
    if (!w.length) return null;
    const isContiguous = w.length >= 3 && w.every((n, i) => i === 0 || n === w[i - 1] + 1);
    const dow = isContiguous ? `${w[0]}-${w[w.length - 1]}` : w.join(",");
    return `${minute} ${hour} * * ${dow}`;
  }
  if (f.frequency === "monthly") {
    const md = f.monthDays ?? [1];
    if (!md.length) return null;
    const dom = md.map((d) => (d === "last" ? "L" : String(d))).join(",");
    return `${minute} ${hour} ${dom} * *`;
  }
  return null;
}

function active(f: TaskScheduleFields) {
  if (f.frequency === "interval") return [f.frequency, duration(f)];
  if (f.frequency === "once") return [f.frequency, f.at];
  return [
    f.frequency,
    f.timeZone,
    f.calendarInterval ?? 1,
    f.anchorDate ?? null,
    f.localTime,
    f.frequency === "daily" ? null : days(f),
  ];
}
export function taskUpdateFields(
  task: NativeTaskRecord,
  patch: Partial<TaskFormValues>,
  nowMs = Date.now(),
) {
  const before = formValuesFromTask(task),
    f = { ...before, ...patch };
  const changes: Partial<
    Pick<WorkbenchManagedTask, "objective" | "delivery" | "model" | "parameters">
  > & { scheduleV2?: NativeTaskScheduleV2 } = {};
  if (f.objective.trim() !== before.objective.trim()) {
    if (!f.objective.trim()) throw Error("Missing objective");
    changes.objective = f.objective.trim();
  }
  if (f.delivery !== before.delivery) changes.delivery = f.delivery;
  if (
    !sameModel(f.model, before.model) ||
    (f.reasoningEffort ?? null) !== (before.reasoningEffort ?? null)
  ) {
    if (!f.model) throw Error("Choose an available model");
    if (sameModel(f.model, before.model)) {
      const preserved = task.parameters ? { ...task.parameters } : {};
      // Core 要求携带 parameters 时必须同时提供原 model（core/engine/src/task_mode/mod.rs:667-672,691）
      changes.model = { ...f.model };
      changes.parameters = {
        ...preserved,
        reasoningEffort: f.reasoningEffort ?? null,
      };
    } else {
      Object.assign(changes, taskBinding(f));
    }
  }
  if (
    f.frequency === "interval" &&
    patch.intervalMinutes !== undefined &&
    patch.intervalMinutes !== before.intervalMinutes &&
    patch.every === undefined
  ) {
    f.unit = "minutes";
    f.every = patch.intervalMinutes;
  }
  if (JSON.stringify(active(f)) !== JSON.stringify(active(before)))
    changes.scheduleV2 = buildScheduleV2FromForm(f, nowMs);
  else if (task.scheduleV2 && JSON.stringify(policy(f)) !== JSON.stringify(policy(before)))
    changes.scheduleV2 = { ...task.scheduleV2, misfire: policy(f) };
  return changes;
}
export function scheduleContext(host: ShellHostAdapter, target: TaskTarget, timeZone: string) {
  return taskReader(host)<WorkbenchManagedTaskScheduleContextResult>("manage.read", {
    projectId: target.projectId,
    sourceId: target.sourceId,
    operation: "taskScheduleContext",
    timeZone,
  });
}
const WARNING_MESSAGES_ZH = new Map([
  ["dstGapSkipped", "夏令时跳过的当地时间不会执行。"],
  ["dstFoldEarlier", "重复的当地时间仅在较早时刻执行一次。"],
  ["missingMonthDaySkipped", "不存在的日期已跳过。"],
]);
const WARNING_MESSAGES_EN = new Map([
  ["dstGapSkipped", "Skipped local time during a daylight saving transition will not run."],
  ["dstFoldEarlier", "Repeated local time during a daylight saving transition runs once at the earlier instant."],
  ["missingMonthDaySkipped", "Non-existent calendar dates in shorter months are skipped."],
]);
export function formatScheduleWarning(code: string, locale: "en" | "zh-CN" = "zh-CN"): string {
  const map = locale === "en" ? WARNING_MESSAGES_EN : WARNING_MESSAGES_ZH;
  return (
    map.get(code) ??
    (locale === "en"
      ? "Some trigger times are adjusted by schedule rules."
      : "部分触发时间受调度规则影响。")
  );
}
export async function previewTaskSchedule(
  host: ShellHostAdapter,
  target: TaskTarget,
  schedule: NativeTaskScheduleV2,
  count = 5,
  from?: number,
  locale: "en" | "zh-CN" = "zh-CN",
) {
  const result = await taskReader(host)<WorkbenchManagedTaskSchedulePreviewResult>("manage.read", {
    projectId: target.projectId,
    sourceId: target.sourceId,
    operation: "taskSchedulePreview",
    schedule,
    count: integer(count, 1, 10, "preview count"),
    ...(from === undefined ? {} : { from }),
  });
  const warnings = result.warnings.map((w) => formatScheduleWarning(w, locale));
  if (schedule.misfire.kind === "skip") {
    warnings.push(
      locale === "en"
        ? `Missed triggers older than ${schedule.misfire.maxLatenessSeconds}s are skipped.`
        : "错过触发时间超过 " + schedule.misfire.maxLatenessSeconds + " 秒将跳过。",
    );
  } else {
    warnings.push(
      locale === "en"
        ? "Missed triggers are coalesced into a single catch-up run."
        : "错过的触发将合并补跑一次。",
    );
  }
  return { ...result, warningText: warnings };
}

// 预览和提交使用同一差量规则。仅改说明时不能将秒级计划舍入后再向用户展示。
export class TaskPreview {
  private epoch = 0;
  state:
    | { kind: "idle" | "loading" }
    | { kind: "ready"; value: Awaited<ReturnType<typeof previewTaskSchedule>> }
    | { kind: "error"; message: string } = { kind: "idle" };
  constructor(private host: ShellHostAdapter) {}
  invalidate() {
    this.epoch++;
    this.state = { kind: "idle" };
  }
  async load(
    target: TaskTarget,
    form: TaskFormValues,
    task?: NativeTaskRecord,
    count = 5,
    from?: number,
    locale: "en" | "zh-CN" = "zh-CN",
  ) {
    const epoch = ++this.epoch,
      connection = this.host.connectionIdentity?.()?.connectionId;
    this.state = { kind: "loading" };
    try {
      const schedule =
        (task && (taskUpdateFields(task, form).scheduleV2 ?? task.scheduleV2)) ||
        buildScheduleV2FromForm(form);
      const value = await previewTaskSchedule(this.host, target, schedule, count, from, locale);
      if (this.epoch !== epoch) return;
      if (connection !== this.host.connectionIdentity?.()?.connectionId)
        throw Error("Host changed");
      this.state = { kind: "ready", value };
    } catch (error) {
      if (this.epoch === epoch)
        this.state = {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
        };
    }
  }
}
