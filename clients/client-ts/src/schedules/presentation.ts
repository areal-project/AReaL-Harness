import { ACTIVE_RUN_STATUSES } from "../task-center-filter/index.ts";
import type {
  BudgetUsageState,
  InstructionSegment,
  MomentDescription,
  NormalizedScheduleRun,
  NormalizedScheduleTask,
  RunStatusKey,
  RunStatusTone,
  ScheduleDescription,
  ScheduledTaskState,
  ScheduleProjectRef,
  WarningReasonKey,
} from "./types.ts";

/** 全部 16 种 Host 运行状态映射为稳定的语义 key 与状态圆点色。 */
export function formatRunStatusKey(status: string | null | undefined): {
  key: RunStatusKey;
  tone: RunStatusTone;
} {
  switch (status) {
    case "completed":
      return { key: "completed", tone: "success" };
    case "running":
      return { key: "running", tone: "running" };
    case "waitingForAgents":
    case "waiting_for_agents":
      return { key: "waitingForAgents", tone: "running" };
    case "queued":
    case "pending":
    case "dispatching":
      return { key: "queued", tone: "info" };
    case "held":
      return { key: "held", tone: "info" };
    case "waitingForInput":
    case "waiting_for_input":
      return { key: "waitingForInput", tone: "warning" };
    case "blocked":
      return { key: "blocked", tone: "warning" };
    case "failed":
      return { key: "failed", tone: "danger" };
    case "paused":
      return { key: "paused", tone: "neutral" };
    case "cancelled":
    case "canceled":
      return { key: "cancelled", tone: "neutral" };
    case "cancelling":
    case "canceling":
      return { key: "cancelling", tone: "neutral" };
    case "skipped":
    case "skipped_overlap":
      return { key: "skipped", tone: "neutral" };
    case "missed":
      return { key: "missed", tone: "warning" };
    case "superseded":
      return { key: "superseded", tone: "neutral" };
    case "unknown_live":
      return { key: "unknown_live", tone: "warning" };
    case "unknown_historical":
      return { key: "unknown_historical", tone: "warning" };
    default:
      return { key: "unknown", tone: "warning" };
  }
}

export function formatWarningReasonKey(reason: string | null | undefined): WarningReasonKey {
  switch (reason) {
    case "workspaceMissing":
    case "workspace_missing":
      return "workspaceMissing";
    case "suppressed":
    case "scheduling_suppressed":
      return "suppressed";
    default:
      return "attention";
  }
}

/** 紧凑展示 Token 数量（例如 90442762 -> 90.4M，200000 -> 200K）。 */
export function formatCompactTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "0";
  const n = Math.max(0, value);
  const trim = (scaled: number) =>
    scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, "");
  if (n >= 1_000_000_000) return `${trim(n / 1_000_000_000)}B`;
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}K`;
  return String(Math.round(n));
}

export function formatExactTokens(
  value: number | null | undefined,
  locale = "zh-CN",
): string {
  if (value == null || !Number.isFinite(value)) return "0";
  return new Intl.NumberFormat(locale || "en-US").format(Math.max(0, Math.round(value)));
}

export function budgetUsageState(
  tokensUsed: number | null | undefined,
  tokenBudget: number | null | undefined,
): BudgetUsageState {
  const used =
    typeof tokensUsed === "number" && Number.isFinite(tokensUsed) ? Math.max(0, tokensUsed) : 0;
  const budget =
    typeof tokenBudget === "number" && Number.isFinite(tokenBudget) ? Math.max(0, tokenBudget) : 0;
  const ratio = budget > 0 ? used / budget : 0;
  const percent = budget > 0 ? Math.min(100, Math.round(ratio * 100)) : 0;
  const overBudget = budget > 0 && used > budget;
  const exhausted = budget > 0 && used >= budget;
  const tone: "normal" | "warning" | "danger" = overBudget
    ? "danger"
    : ratio >= 0.85
      ? "warning"
      : "normal";
  return { used, budget, ratio, percent, overBudget, exhausted, tone };
}

export function isOverBudgetTask(task: {
  tokensUsed?: number | null;
  tokenBudget?: number | null;
  remainingBudget?: number | null;
}): boolean {
  const usage = budgetUsageState(task.tokensUsed, task.tokenBudget);
  return usage.budget > 0 && (usage.overBudget || usage.exhausted || task.remainingBudget === 0);
}

/** 仅返回处于在途状态的运行（绝不把 unknown_historical / skipped / missed 当成运行中）。 */
export function findActiveScheduleRun(
  task: Pick<NormalizedScheduleTask, "runs" | "activeRun" | "latestRun"> | null | undefined,
): NormalizedScheduleRun | undefined {
  if (!task) return undefined;
  if (task.activeRun && ACTIVE_RUN_STATUSES.has(task.activeRun.status)) return task.activeRun;
  for (let i = task.runs.length - 1; i >= 0; i--) {
    const entry = task.runs[i];
    if (entry && ACTIVE_RUN_STATUSES.has(entry.status)) return entry;
  }
  if (task.latestRun && ACTIVE_RUN_STATUSES.has(task.latestRun.status)) return task.latestRun;
  return undefined;
}

/** 根据运行起止时间戳计算紧凑耗时（如 2m 14s、42s）；未结算返回空串。 */
export function formatRunDuration(
  scheduledAt: number | null | undefined,
  completedAt: number | null | undefined,
): string {
  if (
    typeof scheduledAt !== "number" ||
    typeof completedAt !== "number" ||
    !Number.isFinite(scheduledAt) ||
    !Number.isFinite(completedAt) ||
    completedAt < scheduledAt
  ) {
    return "";
  }
  const totalSeconds = Math.round(completedAt - scheduledAt);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** 按语言格式化运行时间：中文输出 YYYY-MM-DD HH:mm，英文输出紧凑 24 小时制。 */
export function formatRunTimestamp(
  seconds: number | null | undefined,
  locale = "zh-CN",
  zone?: string,
): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const at = new Date(seconds * 1000);
  if (locale.toLowerCase().startsWith("zh")) {
    const formatParts = (timeZone?: string) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(at);
    let parts: Intl.DateTimeFormatPart[];
    try {
      parts = formatParts(zone);
    } catch {
      parts = formatParts("UTC");
    }
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
  }
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  try {
    return new Intl.DateTimeFormat(locale || "en-US", {
      ...options,
      ...(zone ? { timeZone: zone } : {}),
    }).format(at);
  } catch {
    return new Intl.DateTimeFormat(locale || "en-US", { ...options, timeZone: "UTC" }).format(at);
  }
}

export function describeScheduleParts(task: {
  scheduleV2?: {
    rule?: {
      kind?: string;
      intervalSeconds?: number;
      frequency?: string;
      interval?: number;
      localTime?: string;
      weekdays?: unknown;
      monthDays?: unknown;
    };
  } | null;
  schedule?: { intervalSeconds?: number | null } | null;
}): ScheduleDescription {
  const rule = task.scheduleV2?.rule;
  if (!rule || rule.kind === "interval") {
    const seconds = rule?.intervalSeconds ?? task.schedule?.intervalSeconds ?? 0;
    if (!seconds || !Number.isFinite(seconds)) return { kind: "once" };
    if (seconds % 86400 === 0) return { kind: "everyDays", count: seconds / 86400 };
    if (seconds % 3600 === 0) {
      return seconds === 3600
        ? { kind: "everyHour" }
        : { kind: "everyHours", count: seconds / 3600 };
    }
    if (seconds % 60 === 0) {
      return seconds === 60
        ? { kind: "everyMinute" }
        : { kind: "everyMinutes", count: seconds / 60 };
    }
    return { kind: "everySeconds", seconds };
  }
  if (rule.kind === "once") return { kind: "once" };

  const time = rule.localTime ?? "00:00";
  const interval = typeof rule.interval === "number" && rule.interval > 0 ? rule.interval : 1;

  if (rule.frequency === "weekly") {
    const weekdays = (Array.isArray(rule.weekdays) ? rule.weekdays : [])
      .filter(
        (day): day is number =>
          typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 7,
      )
      .sort((a, b) => a - b);
    return interval === 1
      ? { kind: "weeklyAt", weekdays, time }
      : { kind: "everyNWeeksAt", interval, weekdays, time };
  }

  if (rule.frequency === "monthly") {
    const monthDays = (Array.isArray(rule.monthDays) ? rule.monthDays : []).filter(
      (day): day is number | "last" =>
        day === "last" ||
        (typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 31),
    );
    return { kind: "monthlyAt", monthDays, time };
  }

  return interval === 1
    ? { kind: "dailyAt", time }
    : { kind: "everyNDaysAt", interval, time };
}

function datePartsInZone(date: Date, zone?: string): { day: string; time: string } {
  const format = (timeZone?: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
  let values: Intl.DateTimeFormatPart[];
  try {
    values = format(zone);
  } catch {
    values = format("UTC");
  }
  const pick = (type: string) => values.find((part) => part.type === type)?.value ?? "";
  return {
    day: `${pick("year")}-${pick("month")}-${pick("day")}`,
    time: `${pick("hour")}:${pick("minute")}`,
  };
}

/** 将时间戳转为相对日期描述符（今天 / 明天 / 短月日），与 Electron describeMoment 对齐。 */
export function describeMomentParts(
  seconds: number | null | undefined,
  zone?: string,
  now = Date.now(),
  locale?: string,
): MomentDescription {
  if (seconds == null || !Number.isFinite(seconds)) return { kind: "empty" };
  const at = new Date(seconds * 1000);
  const target = datePartsInZone(at, zone);
  if (target.day === datePartsInZone(new Date(now), zone).day) {
    return { kind: "today", time: target.time };
  }
  if (target.day === datePartsInZone(new Date(now + 86_400_000), zone).day) {
    return { kind: "tomorrow", time: target.time };
  }
  try {
    const formatted = new Intl.DateTimeFormat(locale || "en-US", {
      timeZone: zone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
    return { kind: "date", formatted, day: target.day, time: target.time };
  } catch {
    return { kind: "date", formatted: `${target.day} ${target.time}`, day: target.day, time: target.time };
  }
}

const SETTLED_STATE_RUNS = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "skipped",
  "skipped_overlap",
  "missed",
  "superseded",
  "unknown_historical",
]);

function canRetryRun(
  task: Pick<NormalizedScheduleTask, "deletedAt" | "cancelled">,
  run: NormalizedScheduleRun | undefined,
): boolean {
  if (!run || task.deletedAt != null || task.cancelled) return false;
  if (run.status !== "blocked" && run.status !== "paused") return false;
  const reason = run.reasonPreview ?? run.reason;
  return reason !== "stopRequested" && reason !== "resumeRequested";
}

/** 汇总任务、最近运行与项目调度状态为单一可区分状态，对齐 Electron scheduledTaskState。 */
export function classifyScheduledTaskState(
  task: Pick<
    NormalizedScheduleTask,
    | "deletedAt"
    | "cancelled"
    | "nextRunAt"
    | "paused"
    | "executionWorkspaceAvailable"
    | "activeRun"
    | "latestRun"
    | "runs"
  >,
  project?: ScheduleProjectRef,
): ScheduledTaskState {
  const run = task.activeRun ?? task.latestRun ?? task.runs.at(-1);
  if (task.deletedAt != null) return { kind: "deleted" };
  if (task.cancelled || (task.nextRunAt == null && (!run || SETTLED_STATE_RUNS.has(run.status)))) {
    return { kind: "finished" };
  }
  if ((task.executionWorkspaceAvailable ?? project?.workspaceAvailable) === false) {
    return { kind: "attention", reasonKind: "workspaceMissing" };
  }
  if (task.paused) return { kind: "paused" };
  const activation = project?.scheduling?.activationError;
  if (project?.scheduling?.suppressed) {
    return { kind: "attention", reasonKind: "suppressed" };
  }
  if (activation) {
    return { kind: "attention", reasonKind: "activationError", error: activation };
  }
  switch (run?.status) {
    case "blocked":
      return {
        kind: "attention",
        reasonKind: "blocked",
        ...(canRetryRun(task, run) ? { retryRunId: run.id } : {}),
      };
    case "waitingForInput":
    case "waiting_for_input":
      return { kind: "attention", reasonKind: "waitingForInput" };
    case "paused":
      return {
        kind: "attention",
        reasonKind: "interrupted",
        ...(canRetryRun(task, run) ? { retryRunId: run.id } : {}),
      };
    case "failed": {
      const reason = run.reasonPreview ?? run.reason;
      return {
        kind: "attention",
        reasonKind:
          reason === "serverRestarted" || reason === "hostUnavailable" ? "interrupted" : "failed",
      };
    }
    case "queued":
    case "pending":
    case "dispatching":
    case "held":
      return { kind: "waiting" };
    case "running":
    case "waitingForAgents":
    case "waiting_for_agents":
      return { kind: "running" };
  }
  return { kind: "enabled" };
}

const INLINE_TOKEN_RE =
  /(`[^`]+`|\/(?:Users|workspace|private\/tmp|opt|etc|var)\/[^\s，。；、）)]+|\b(?:AGENTS\.override\.md|AGENTS\.md|git status|staged|unstaged|untracked|diff|push|pnpm\s+\S+)\b|--[a-z][a-z0-9-]*)/g;

const CODE_KEYWORD_RE =
  /^(?:AGENTS\.override\.md|AGENTS\.md|git status|staged|unstaged|untracked|diff|push|pnpm\s+\S+)$/;

/** 将任务指令切分为纯文本 / 行内代码 / 路径 / 参数片段，供 DOM 与 NSH 共享渲染。 */
export function tokenizeInstructionProse(raw: string): InstructionSegment[] {
  if (!raw) return [];
  const parts = raw.split(INLINE_TOKEN_RE);
  const segments: InstructionSegment[] = [];
  for (const segment of parts) {
    if (!segment) continue;
    if (segment.startsWith("`") && segment.endsWith("`") && segment.length >= 2) {
      segments.push({ kind: "code", text: segment.slice(1, -1) });
    } else if (segment.startsWith("/")) {
      segments.push({ kind: "path", text: segment });
    } else if (segment.startsWith("--")) {
      segments.push({ kind: "flag", text: segment });
    } else if (CODE_KEYWORD_RE.test(segment)) {
      segments.push({ kind: "code", text: segment });
    } else {
      segments.push({ kind: "text", text: segment });
    }
  }
  return segments;
}
