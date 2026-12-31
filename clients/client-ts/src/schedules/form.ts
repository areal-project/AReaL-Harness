import { scheduleTimeZone } from "./normalize.ts";
import type {
  ScheduleForm,
  WorkbenchDirectoryScheduleDefinition,
  WorkbenchManageInputScheduleDefinition,
} from "./types.ts";

const pad = (value: number): string => String(value).padStart(2, "0");

export function formatLocalDateTimeInput(seconds: number): string {
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 解析当前运行时真实本地 IANA 时区，绝不静默硬编码回退为 UTC（仅在无有效时区时回退 UTC）。 */
export function resolveLocalTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === "string" && resolved.trim()) {
      return resolved.trim();
    }
  } catch {
    // 某些精简运行环境可能抛错，回退至 UTC。
  }
  return "UTC";
}

export type ScheduleFormSource = {
  objective?: string | null;
  scheduleV2?: WorkbenchDirectoryScheduleDefinition | null;
  schedule?: { at?: number; intervalSeconds?: number | null; timeZone?: string | null } | null;
};

/** 从任务规则推导表单初值；未知或空规则默认返回“每 1 小时”（新建调用方默认覆盖为 daily）。 */
export function scheduleForm(
  task: ScheduleFormSource = {},
  now = Date.now(),
): ScheduleForm {
  const rule = task.scheduleV2?.rule;
  const base: ScheduleForm = {
    objective: task.objective ?? "",
    repeat: "interval",
    every: 1,
    unit: "hours",
    time: "09:00",
    weekdays: [1],
    at: formatLocalDateTimeInput(Math.floor(now / 1000) + 3600),
  };

  const intervalSeconds =
    rule?.kind === "interval" ? rule.intervalSeconds : task.schedule?.intervalSeconds ?? undefined;
  if ((!rule || rule.kind === "interval") && intervalSeconds) {
    return intervalSeconds % 3600 === 0
      ? { ...base, every: Math.max(1, intervalSeconds / 3600), unit: "hours" }
      : { ...base, every: Math.max(1, Math.round(intervalSeconds / 60)), unit: "minutes" };
  }

  if (rule?.kind === "once") {
    return { ...base, repeat: "once", at: formatLocalDateTimeInput(rule.at) };
  }
  if (!rule && typeof task.schedule?.at === "number" && Number.isFinite(task.schedule.at)) {
    return { ...base, repeat: "once", at: formatLocalDateTimeInput(task.schedule.at) };
  }

  if (rule?.kind === "calendar" && rule.frequency === "weekly") {
    return {
      ...base,
      repeat: "weekly",
      time: rule.localTime,
      weekdays: Array.isArray(rule.weekdays) && rule.weekdays.length > 0 ? [...rule.weekdays] : [1],
    };
  }

  if (rule?.kind === "calendar" && rule.frequency === "daily") {
    return { ...base, repeat: "daily", time: rule.localTime };
  }

  return base;
}

/** 比较表单计划字段是否变化；未变化时编辑提交省略 schedule 以保留 Core 原秒级锚点。 */
export function scheduleChanged(initial: ScheduleForm, form: ScheduleForm): boolean {
  if (initial.repeat !== form.repeat) return true;
  switch (form.repeat) {
    case "interval":
      return initial.every !== form.every || initial.unit !== form.unit;
    case "once":
      return initial.at !== form.at;
    case "daily":
      return initial.time !== form.time;
    case "weekly": {
      const normalizeDays = (weekdays: number[]) =>
        [...new Set(weekdays)].sort((a, b) => a - b).join(",");
      return (
        initial.time !== form.time ||
        normalizeDays(initial.weekdays) !== normalizeDays(form.weekdays)
      );
    }
  }
}

/** 将表单转换为 Host `schedules.create` / `schedules.edit` 所需的 ScheduleDefinition；非法返回 null。 */
export function scheduleIntent(
  form: ScheduleForm,
  task: ScheduleFormSource = {},
  now = Date.now(),
  fallbackTimeZone?: string,
): WorkbenchManageInputScheduleDefinition | null {
  const zone = scheduleTimeZone(task) ?? fallbackTimeZone ?? resolveLocalTimeZone();
  const misfire = task.scheduleV2?.misfire ?? { kind: "skip" as const, maxLatenessSeconds: 300 };
  const definition = (
    rule: WorkbenchManageInputScheduleDefinition["rule"],
  ): WorkbenchManageInputScheduleDefinition => ({
    version: 1,
    rule,
    misfire,
    overlap: "skip",
  });

  const original = task.scheduleV2?.rule;
  const seconds = Math.floor(now / 1000);
  if (form.repeat === "interval") {
    const every = Math.floor(form.every);
    if (!Number.isFinite(every) || every < 1) return null;
    const intervalSeconds = every * (form.unit === "hours" ? 3600 : 60);
    return definition({
      kind: "interval",
      anchorAt: original?.kind === "interval" ? original.anchorAt : seconds + intervalSeconds,
      intervalSeconds,
    });
  }

  if (form.repeat === "once") {
    const parsedMs = new Date(form.at).getTime();
    const at = Math.floor(parsedMs / 1000);
    return Number.isFinite(at) && at > seconds ? definition({ kind: "once", at }) : null;
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(form.time)) return null;

  if (form.repeat === "weekly") {
    const weekdays = [...new Set(form.weekdays)]
      .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      .sort((a, b) => a - b);
    if (weekdays.length === 0) return null;
    if (original?.kind === "calendar" && original.frequency === "weekly") {
      return definition({ ...original, localTime: form.time, weekdays });
    }
    return definition({
      kind: "calendar",
      timeZone: zone,
      frequency: "weekly",
      interval: 1,
      localTime: form.time,
      weekdays,
    });
  }

  if (original?.kind === "calendar" && original.frequency === "daily") {
    return definition({ ...original, localTime: form.time });
  }
  return definition({
    kind: "calendar",
    timeZone: zone,
    frequency: "daily",
    interval: 1,
    localTime: form.time,
  });
}

export type TrackingWindow = {
  timeZone: string;
  startLocalTime: string;
  endLocalTime: string;
  weekdays?: number[];
};
export type TrackingOptions = {
  cron: boolean;
  expr: string;
  zone: string;
  windowEnabled: boolean;
  windowZone: string;
  start: string;
  end: string;
  days: string;
  worktree: boolean;
  base: string;
};
export type TrackingPlan = Omit<WorkbenchManageInputScheduleDefinition, "rule"> & {
  rule: (WorkbenchManageInputScheduleDefinition["rule"] | { kind: "cron"; expr: string; timeZone: string }) &
    { activeWindow?: TrackingWindow };
};

export function trackingOptions(task?: { scheduleV2?: TrackingPlan; workspacePreference?: string; workspaceBaseRef?: string | null }): TrackingOptions {
  const rule = task?.scheduleV2?.rule;
  const active = rule?.activeWindow;
  const zone = rule?.kind === "cron" ? rule.timeZone : resolveLocalTimeZone();
  return {
    cron: rule?.kind === "cron", expr: rule?.kind === "cron" ? rule.expr : "0 9 * * 1-5", zone,
    windowEnabled: !!active, windowZone: active?.timeZone ?? zone,
    start: active?.startLocalTime ?? "09:00", end: active?.endLocalTime ?? "18:00",
    days: active?.weekdays?.join(",") ?? "", worktree: task?.workspacePreference === "worktree",
    base: task?.workspaceBaseRef ?? "",
  };
}

export function trackingIntent(form: ScheduleForm, options: TrackingOptions, task?: ScheduleFormSource): TrackingPlan | null {
  const { cron, expr, zone, windowEnabled, windowZone, start, end, days } = options;
  const plan: TrackingPlan | null = cron ? {
    version: 1, overlap: "skip", misfire: task?.scheduleV2?.misfire ?? { kind: "coalesce" },
    rule: { kind: "cron", expr: expr.trim(), timeZone: zone.trim() },
  } : scheduleIntent(form, task);
  if (!plan || (cron && (expr.trim().split(/\s+/).length !== 5 || !zone.trim()))) return null;
  if (windowEnabled && (plan.rule.kind === "cron" || plan.rule.kind === "interval")) {
    const validTime = /^([01]\d|2[0-3]):[0-5]\d$/;
    const weekdays = days.trim() ? [...new Set(days.split(",").map(Number))].sort((a, b) => a - b) : undefined;
    if (!windowZone.trim() || !validTime.test(start) || !validTime.test(end) ||
        weekdays?.some(day => !Number.isInteger(day) || day < 1 || day > 7)) return null;
    plan.rule.activeWindow = { timeZone: windowZone.trim(), startLocalTime: start, endLocalTime: end, weekdays };
  }
  return plan;
}
