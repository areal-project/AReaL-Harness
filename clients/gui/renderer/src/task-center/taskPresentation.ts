import { dataItems } from "../data-shapes.js";
import type { Data } from "../services.js";
import type { Translate } from "../i18n/IntlProvider.js";
import { taskUserState } from "../state/userStates.js";
import { hasUnsettledWorkers } from "../ScheduledTasks.js";
import { scheduleProject, scheduleProjectId } from "./scheduleProject.js";

const ACTIVE_RUN_STATUSES = new Set([
  "pending",
  "queued",
  "held",
  "dispatching",
  "running",
  "waitingForInput",
  "waiting_for_input",
  "waitingForAgents",
  "waiting_for_agents",
  "cancelling",
  "canceling",
  "unknown_live",
]);

export const terminal = (run?: Data) =>
  !!run &&
  [
    "completed",
    "failed",
    "cancelled",
    "canceled",
    "missed",
    "skipped",
    "skipped_overlap",
    "superseded",
    "unknown_historical",
  ].includes(run.status);

/** 判断任务当前是否存在在途运行（含待派发、等待与状态待确认）。 */
export function hasActiveRun(task: Data): boolean {
  if (task.activeRun && ACTIVE_RUN_STATUSES.has(task.activeRun.status)) return true;
  if (task.latestRun && ACTIVE_RUN_STATUSES.has(task.latestRun.status)) return true;
  return dataItems(task.runs).some((run: Data) => ACTIVE_RUN_STATUSES.has(run.status));
}
const missedOnce = (task: Data) =>
  task.lastTriggerDecision?.outcome?.kind === "missedWindow" &&
  task.nextRunAt == null &&
  !(task.hasUnsettledWork ?? dataItems(task.runs).some((run: Data) => !terminal(run)));
export const finished = (task: Data) =>
  (terminal(task.latestRun ?? task.runs?.at(-1)) || missedOnce(task)) && task.nextRunAt == null;
// Task flags acknowledge durable control intent. Run and worker facts describe
// whether execution has actually stopped; a receipt alone cannot settle it.
const stopping = (task: Data) =>
  task.cancelled &&
  (task.hasUnsettledWork ??
    dataItems(task.runs).some(
      (run: Data) =>
        hasUnsettledWorkers(run) || (!terminal(run) && (task.cancelled || run.status !== "paused")),
    ));
export type RunStatusTone = "success" | "running" | "info" | "warning" | "danger" | "neutral";

/** 所有运行状态统一映射为本地化文案与语义色，避免向界面透出原始枚举名。 */
export function formatRunStatus(
  status: string | null | undefined,
  t: Translate,
): { label: string; tone: RunStatusTone } {
  switch (status) {
    case "completed":
      return { label: t("operations.schedules.statusCompleted"), tone: "success" };
    case "running":
      return { label: t("operations.schedules.statusRunning"), tone: "running" };
    case "waitingForAgents":
    case "waiting_for_agents":
      return { label: t("operations.schedules.statusWaitingAgents"), tone: "running" };
    case "queued":
    case "pending":
    case "dispatching":
      return { label: t("operations.schedules.statusQueued"), tone: "info" };
    case "held":
      return { label: t("operations.schedules.statusHeld"), tone: "info" };
    case "waitingForInput":
    case "waiting_for_input":
      return { label: t("operations.schedules.statusWaitingInput"), tone: "warning" };
    case "blocked":
      return { label: t("operations.schedules.statusBlocked"), tone: "warning" };
    case "failed":
      return { label: t("operations.schedules.statusFailed"), tone: "danger" };
    case "paused":
      return { label: t("operations.schedules.paused"), tone: "neutral" };
    case "cancelled":
    case "canceled":
      return { label: t("operations.schedules.statusCancelled"), tone: "neutral" };
    case "cancelling":
    case "canceling":
      return { label: t("operations.schedules.statusCancelling"), tone: "neutral" };
    case "skipped":
    case "skipped_overlap":
      return { label: t("operations.schedules.statusSkipped"), tone: "neutral" };
    case "missed":
      return { label: t("operations.schedules.statusMissed"), tone: "warning" };
    case "superseded":
      return { label: t("operations.schedules.statusSuperseded"), tone: "neutral" };
    case "unknown_live":
      return { label: t("operations.schedules.statusUnknownLive"), tone: "warning" };
    case "unknown_historical":
      return { label: t("operations.schedules.statusUnknownHistorical"), tone: "warning" };
    default:
      return { label: t("operations.schedules.statusUnknown"), tone: "warning" };
  }
}

export function formatWarningReason(reason: string | null | undefined, t: Translate) {
  switch (reason) {
    case "workspaceMissing":
    case "workspace_missing":
      return t("operations.schedules.workspaceMissing");
    case "suppressed":
    case "scheduling_suppressed":
      return t("operations.schedules.reasonSuppressed");
    default:
      return t("operations.schedules.attention");
  }
}

/** 仅存在未来自动触发时间或在途运行、且未暂停/未取消/未删除的定时任务会受项目调度暂停影响。 */
export function isActiveScheduledTask(task: Data): boolean {
  return (
    task.mode === "scheduled" &&
    task.deletedAt == null &&
    !task.deleteRequested &&
    !task.cancelled &&
    !task.paused &&
    (task.nextRunAt != null || hasActiveRun(task))
  );
}

/** 判断项目是否存在启用中的定时任务；0 任务或仅已结束/已暂停任务时无需提示“项目调度已暂停”。 */
export function projectHasActiveSchedules(project: Data, tasks: readonly Data[]): boolean {
  const hostId = scheduleProjectId(project);
  return tasks.some(
    (task) =>
      isActiveScheduledTask(task) && (task.projectId === project.id || task.projectId === hostId),
  );
}

/** 过滤仅属于“零启用任务的项目调度暂停”噪音告警，保留真实配置或受影响项目的异常提示。 */
export function filterActionableScheduleWarnings(
  warnings: readonly Data[],
  projects: Data[],
  tasks: readonly Data[],
): Data[] {
  return warnings.filter((warning) => {
    if (warning.reason !== "suppressed" && warning.reason !== "scheduling_suppressed") {
      return true;
    }
    const matched = scheduleProject(projects, warning.projectId);
    if (matched) {
      // 项目本身已标记 paused 时由带“恢复调度”按钮的受影响项目提示栏展示，避免重复提示。
      if (matched.scheduling?.suppressed === true) return false;
      return projectHasActiveSchedules(matched, tasks);
    }
    return tasks.some(
      (task) => isActiveScheduledTask(task) && task.projectId === warning.projectId,
    );
  });
}

const activeLocale = () =>
  typeof document !== "undefined" && document.documentElement?.lang
    ? document.documentElement.lang
    : "zh-CN";

/** 按应用语言格式化运行时间，中文输出 YYYY-MM-DD HH:mm，英文输出紧凑 24 小时制。 */
export function formatRunTimestamp(
  seconds: number | null | undefined,
  locale: string = activeLocale(),
  zone?: string,
) {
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
    let parts;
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

export const date = (seconds: number | null, zone?: string, locale?: string) =>
  formatRunTimestamp(seconds, locale ?? activeLocale(), zone);

/** 紧凑展示 Token 数量（例如 90442762 -> 90.4M，200000 -> 200K）。 */
export function formatCompactTokens(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return "0";
  const n = Math.max(0, value);
  const trim = (scaled: number) =>
    scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, "");
  if (n >= 1_000_000_000) return `${trim(n / 1_000_000_000)}B`;
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}K`;
  return String(Math.round(n));
}

export function formatExactTokens(value: number | null | undefined, locale = activeLocale()) {
  if (value == null || !Number.isFinite(value)) return "0";
  return new Intl.NumberFormat(locale || "en-US").format(Math.max(0, Math.round(value)));
}

export function budgetUsageState(
  tokensUsed: number | null | undefined,
  tokenBudget: number | null | undefined,
) {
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

// Shutdown can retain a paused flag on finished tasks. Preserve the outcome;
// a recurring schedule with another run still has a meaningful paused state.
// 列表只显示用户状态（state/userStates.ts）；停止或暂停还在结算时如实说“正在…”。
export const taskStatus = (task: Data, t: Translate) =>
  t(
    stopping(task)
      ? task.cancelled
        ? "operations.schedules.statusCancelling"
        : "operations.schedules.statusPausing"
      : taskUserState(task).message,
  );
export const taskKey = (task: Data) => `${task.projectId}:${task.id}`;
/** 无项目任务的子目录名：日期、指令开头几个字和短 id，例如 2026-11-03-每天review代码-1a2b3c4d。 */
export function taskFolderName(objective: string, requestId: string, now = new Date()) {
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const words = objective
    .split(/\r?\n/, 1)[0]
    .replace(/[\\/:*?"<>|.\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return [date, words, requestId.replace(/-/g, "").slice(0, 8)].filter(Boolean).join("-");
}

export const projectLabel = (project: Data) =>
  project.name ?? project.root?.split(/[\\/]/).pop() ?? "项目";

/** 将超长原始指令优雅收敛为可读的单行短标题，避免在列表或详情顶栏倾倒多行全文。 */
export function displayTaskTitle(task: Data, maxChars = 56): string {
  const raw = String(task.title || task.objectivePreview || task.objective || "").trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/, 1)[0].trim();
  if (firstLine.length <= maxChars) return firstLine;
  const sentenceBreak = firstLine.search(/[。！？；;!?\n]|(?:\.\s)/);
  if (sentenceBreak >= 6 && sentenceBreak <= maxChars) {
    return firstLine.slice(0, sentenceBreak).trim();
  }
  return `${firstLine.slice(0, maxChars - 1).trimEnd()}…`;
}

/** 根据运行起止时间戳计算紧凑耗时文本（如 2m 14s、42s）；未结算时返回空串。 */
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
