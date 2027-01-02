import {
  describeMomentParts,
  describeScheduleParts,
  formatRunStatusKey,
  formatWarningReasonKey,
  type NormalizedScheduleTask,
  type RunStatusKey,
  type RunStatusTone,
  type ScheduleProjectRef,
  type ScheduledTaskState,
} from "../../../client-ts/src/schedules/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";

export type SchedulesCopy = {
  title: string;
  backToChat: string;
  newShort: string;
  newLabel: string;
  editTitle: string;
  searchPlaceholder: string;
  searchLabel: string;
  clearSearch: string;
  tabActive: string;
  tabCompleted: string;
  scopeThisProject: string;
  unreadUpdates: (count: number) => string;
  latestProgress: string;
  emptyActive: string;
  emptyCompleted: string;
  resetFilters: string;
  colTask: string;
  colNextRun: string;
  colSchedule: string;
  emptyTitle: string;
  emptyIntro: string;
  noMatches: string;
  readingCatalog: string;
  reading: string;
  upgradeHost: string;
  restartHost: string;
  disconnectedCatalog: string;
  backendUpdateRequired: string;
  readOnlyNotice: string;
  retry: string;
  global: string;
  globalShort: string;
  scope: string;
  name: string;
  namePlaceholder: string;
  objective: string;
  objectivePlaceholder: string;
  scheduleSection: string;
  trigger: string;
  triggerSchedule: string;
  repeat: string;
  repeatInterval: string;
  repeatDaily: string;
  repeatWeekly: string;
  repeatOnce: string;
  every: string;
  minutesUnit: string;
  hoursUnit: string;
  at: string;
  onDays: string;
  date: string;
  weekdays: readonly [string, string, string, string, string, string, string];
  daySeparator: string;
  advancedSettings: string;
  tokenUsage: string;
  maxTurns: string;
  budgetReadOnlyNote: string;
  create: string;
  save: string;
  saving: string;
  cancel: string;
  timeRequired: string;
  replaceRule: string;
  invalidEdit: string;
  conflict: string;
  readFailed: string;
  checkReceipt: string;
  unknownOp: string;
  more: string;
  runNow: string;
  stopRun: string;
  pauseTask: string;
  enableTask: string;
  deleteTask: string;
  closeDetail: string;
  backToList: string;
  deleteDialogTitle: string;
  deleteDialogDescription: string;
  deleteDialogConfirm: string;
  deleteDialogCancel: string;
  paused: string;
  enabled: string;
  running: string;
  waitingToStart: string;
  finishedGroup: string;
  deleting: string;
  deleted: string;
  cancelled: string;
  pausedOverBudget: string;
  attention: string;
  workspaceMissing: string;
  reasonSuppressed: string;
  inspectorProjectSuppressedNotice: string;
  runBlockedProjectSuppressed: string;
  resumeScheduling: string;
  resumingScheduling: string;
  budgetAutoPausedNotice: (used: string, budget: string) => string;
  adjustBudget: string;
  warningsSummary: (count: number) => string;
  recovered: (path: string) => string;
  dismissRecovery: string;
  lastRunAt: (time: string) => string;
  openChat: string;
  runHistory: string;
  noRuns: string;
  viewConversation: string;
  viewCurrentRun: string;
  unavailable: string;
  viewInstruction: string;
  instructionTitle: string;
  copyObjective: string;
  copied: string;
  copyFailed: string;
  templateScheduleSummary: string;
  templateHint: string;
  templateConfirm: string;
  closeDialog: string;
  triggerNotice: (name: string) => string;
  nextShort: (time: string) => string;
  today: (time: string) => string;
  tomorrow: (time: string) => string;
  onceAt: string;
  everyMinute: string;
  everyMinutes: (count: number) => string;
  everyHour: string;
  everyHours: (count: number) => string;
  everyDays: (count: number) => string;
  everySeconds: (seconds: number) => string;
  dailyAt: (time: string) => string;
  everyNDaysAt: (interval: number, time: string) => string;
  weeklyAt: (days: string, time: string) => string;
  everyNWeeksAt: (interval: number, days: string, time: string) => string;
  monthlyAt: (days: string, time: string) => string;
  monthDay: (day: number) => string;
  lastDay: string;
  runStatus: Record<RunStatusKey, string>;
  stateReason: {
    workspaceMissing: string;
    suppressed: string;
    activationError: (error: string) => string;
    blocked: string;
    waitingForInput: string;
    interrupted: string;
    failed: string;
  };
};

const ZH_COPY: SchedulesCopy = {
  title: "自动化",
  backToChat: "对话",
  newShort: "新建",
  newLabel: "新建定时任务",
  editTitle: "编辑任务",
  searchPlaceholder: "搜索自动化",
  searchLabel: "搜索自动化",
  clearSearch: "清除搜索",
  tabActive: "进行中",
  tabCompleted: "已完成",
  scopeThisProject: "当前项目",
  unreadUpdates: (count) => `${count} 条未读更新`,
  latestProgress: "最新进展",
  emptyActive: "暂无进行中的自动化任务。",
  emptyCompleted: "暂无已完成的自动化任务。",
  resetFilters: "重置筛选",
  colTask: "任务",
  colNextRun: "下次运行",
  colSchedule: "计划",
  emptyTitle: "尚无定时任务",
  emptyIntro: "让 AReaL 按计划处理持续性任务。",
  noMatches: "没有符合筛选条件的定时任务。",
  readingCatalog: "正在读取任务…",
  reading: "正在读取…",
  upgradeHost: "当前后台服务版本较旧，请更新后使用自动化任务。",
  restartHost: "空闲时重启后台服务",
  disconnectedCatalog: "连接后台后可更新任务。",
  backendUpdateRequired: "当前连接不支持定时任务。请在桌面应用中管理。",
  readOnlyNotice: "当前会话为只读权限，任务变更已禁用。",
  retry: "重新读取",
  global: "通用任务（不绑定项目）",
  globalShort: "通用任务",
  scope: "任务所属项目",
  name: "任务名称",
  namePlaceholder: "任务名称（留空将自动生成）",
  objective: "指令",
  objectivePlaceholder: "要做什么…",
  scheduleSection: "执行计划",
  trigger: "触发方式",
  triggerSchedule: "定时",
  repeat: "重复",
  repeatInterval: "间隔",
  repeatDaily: "每天",
  repeatWeekly: "每周",
  repeatOnce: "一次",
  every: "每",
  minutesUnit: "分钟",
  hoursUnit: "小时",
  at: "时间",
  onDays: "星期",
  date: "日期",
  weekdays: ["周一", "周二", "周三", "周四", "周五", "周六", "周日"],
  daySeparator: "、",
  advancedSettings: "高级设置",
  tokenUsage: "Token 用量",
  maxTurns: "单次轮数上限",
  budgetReadOnlyNote: "当前任务配额已用完，可新建任务继续执行。",
  create: "创建",
  save: "保存",
  saving: "正在保存…",
  cancel: "取消",
  timeRequired: "请选择执行时间。",
  replaceRule: "保存后，新计划将替换原有的重复规则和起始日期。",
  invalidEdit: "请填写指令，并选择有效的时间。",
  conflict: "任务已在别处修改，已载入最新版本，请确认后再保存。",
  readFailed: "读取失败",
  checkReceipt: "查询创建回执",
  unknownOp: "操作结果尚未确认，不会自动重发。",
  more: "更多操作",
  runNow: "立即运行",
  stopRun: "停止本次",
  pauseTask: "暂停任务",
  enableTask: "开启任务",
  deleteTask: "删除任务",
  closeDetail: "关闭详情",
  backToList: "返回任务列表",
  deleteDialogTitle: "删除定时任务？",
  deleteDialogDescription: "删除后将停止后续计划执行，已有对话记录仍会保留。",
  deleteDialogConfirm: "删除定时任务",
  deleteDialogCancel: "保留任务",
  paused: "已暂停",
  enabled: "已启用",
  running: "运行中",
  waitingToStart: "等待开始",
  finishedGroup: "已结束",
  deleting: "删除中，等待执行结算",
  deleted: "已删除",
  cancelled: "已取消",
  pausedOverBudget: "已暂停 · 超预算",
  attention: "需要处理",
  workspaceMissing: "项目文件夹已移除，恢复到原位置后可继续运行。",
  reasonSuppressed: "项目调度已暂停，定时任务不会执行",
  inspectorProjectSuppressedNotice: "项目调度已暂停，自动与手动运行均已阻止",
  runBlockedProjectSuppressed: "项目调度已暂停，请先恢复调度后再运行",
  resumeScheduling: "恢复调度",
  resumingScheduling: "恢复中…",
  budgetAutoPausedNotice: (used, budget) => `已达用量上限（${used} / ${budget}），任务已自动暂停`,
  adjustBudget: "调整预算",
  warningsSummary: (count) => `${count} 个项目配置需检查`,
  recovered: (path) => `已重建定时任务列表。原任务未自动运行，备份保存在 ${path}`,
  dismissRecovery: "知道了",
  lastRunAt: (time) => `上次运行于 ${time}`,
  openChat: "打开会话",
  runHistory: "运行记录",
  noRuns: "尚无运行记录",
  viewConversation: "查看会话",
  viewCurrentRun: "查看当前运行",
  unavailable: "状态暂不可用",
  viewInstruction: "查看指令",
  instructionTitle: "任务指令",
  copyObjective: "复制指令",
  copied: "已复制",
  copyFailed: "复制失败",
  templateScheduleSummary: "按需配置运行频率 · 创建后可随时暂停或修改",
  templateHint: "确认后将以此模板作为任务提示词进入创建流程。",
  templateConfirm: "使用此模板",
  closeDialog: "关闭",
  triggerNotice: (name) => `由定时任务「${name}」触发`,
  nextShort: (time) => `下次 ${time}`,
  today: (time) => `今天 ${time}`,
  tomorrow: (time) => `明天 ${time}`,
  onceAt: "仅一次",
  everyMinute: "每分钟",
  everyMinutes: (count) => `每 ${count} 分钟`,
  everyHour: "每小时",
  everyHours: (count) => `每 ${count} 小时`,
  everyDays: (count) => `每 ${count} 天`,
  everySeconds: (seconds) => `每 ${seconds} 秒`,
  dailyAt: (time) => `每天 ${time}`,
  everyNDaysAt: (interval, time) => `每 ${interval} 天 ${time}`,
  weeklyAt: (days, time) => `每${days} ${time}`,
  everyNWeeksAt: (interval, days, time) => `每 ${interval} 周的${days} ${time}`,
  monthlyAt: (days, time) => `每月 ${days} ${time}`,
  monthDay: (day) => `${day} 日`,
  lastDay: "最后一天",
  runStatus: {
    completed: "已完成",
    running: "运行中",
    waitingForAgents: "等待 worker",
    queued: "已收到，等待开始",
    held: "等待会话空闲",
    waitingForInput: "等待回答",
    blocked: "受阻",
    failed: "失败",
    paused: "已暂停",
    cancelled: "已取消",
    cancelling: "正在取消，等待执行结算",
    skipped: "已跳过",
    missed: "已错过",
    superseded: "已被新计划替代",
    unknown_live: "状态待确认",
    unknown_historical: "状态未知（历史）",
    unknown: "状态未知",
  },
  stateReason: {
    workspaceMissing: "项目文件夹已移除，恢复到原位置后可继续运行。",
    suppressed: "项目调度已暂停，定时任务不会执行",
    activationError: (error) => `后台没能启动：${error}`,
    blocked: "上次运行受阻，可重试本次",
    waitingForInput: "运行在等你回答",
    interrupted: "上次运行被中断",
    failed: "上次运行失败",
  },
};

const EN_COPY: SchedulesCopy = {
  title: "Automations",
  backToChat: "Chat",
  newShort: "Add",
  newLabel: "New scheduled task",
  editTitle: "Edit task",
  searchPlaceholder: "Search automations",
  searchLabel: "Search automations",
  clearSearch: "Clear search",
  tabActive: "Active",
  tabCompleted: "Completed",
  scopeThisProject: "This project",
  unreadUpdates: (count) => (count === 1 ? "1 unread update" : `${count} unread updates`),
  latestProgress: "Latest progress",
  emptyActive: "No active automations.",
  emptyCompleted: "No completed automations.",
  resetFilters: "Reset filters",
  colTask: "Task",
  colNextRun: "Next run",
  colSchedule: "Scheduled",
  emptyTitle: "No scheduled tasks yet",
  emptyIntro: "Let AReaL handle ongoing tasks on a schedule.",
  noMatches: "No scheduled tasks match the filters.",
  readingCatalog: "Reading tasks…",
  reading: "Reading…",
  upgradeHost: "This Host is too old for Automations. Update the Host to continue.",
  restartHost: "Restart Host when idle",
  disconnectedCatalog: "Connect to the backend to update tasks.",
  backendUpdateRequired: "Scheduled tasks are unavailable on this connection. Manage them in the desktop app.",
  readOnlyNotice: "This session is read-only. Task mutations are disabled.",
  retry: "Read again",
  global: "General task (no project)",
  globalShort: "General",
  scope: "Task project",
  name: "Task name",
  namePlaceholder: "Task name (auto-generated if blank)",
  objective: "Instructions",
  objectivePlaceholder: "What should it do…",
  scheduleSection: "Schedule",
  trigger: "Trigger",
  triggerSchedule: "Schedule",
  repeat: "Repeat",
  repeatInterval: "Interval",
  repeatDaily: "Daily",
  repeatWeekly: "Weekly",
  repeatOnce: "Once",
  every: "Every",
  minutesUnit: "minutes",
  hoursUnit: "hours",
  at: "Time",
  onDays: "Days",
  date: "Date",
  weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  daySeparator: ", ",
  advancedSettings: "Advanced",
  tokenUsage: "Token usage",
  maxTurns: "Max turns per run",
  budgetReadOnlyNote: "This task's quota is exhausted. Create a new task to continue.",
  create: "Create",
  save: "Save",
  saving: "Saving…",
  cancel: "Cancel",
  timeRequired: "Choose a time to run this task.",
  replaceRule: "Saving will replace the existing recurrence and its start date.",
  invalidEdit: "Enter instructions and choose a valid time.",
  conflict: "The task changed elsewhere. The latest version is loaded; review it and save again.",
  readFailed: "Read failed",
  checkReceipt: "Check creation receipt",
  unknownOp: "The operation is unconfirmed and will not be replayed.",
  more: "More actions",
  runNow: "Run now",
  stopRun: "Stop this run",
  pauseTask: "Pause task",
  enableTask: "Enable task",
  deleteTask: "Delete task",
  closeDetail: "Close details",
  backToList: "Back to task list",
  deleteDialogTitle: "Delete scheduled task?",
  deleteDialogDescription: "Future scheduled runs will stop. Existing conversations remain available.",
  deleteDialogConfirm: "Delete task",
  deleteDialogCancel: "Keep task",
  paused: "Paused",
  enabled: "Enabled",
  running: "Running",
  waitingToStart: "Waiting to start",
  finishedGroup: "Finished",
  deleting: "Deleting, waiting for execution to settle",
  deleted: "Deleted",
  cancelled: "Canceled",
  pausedOverBudget: "Paused · Over budget",
  attention: "Needs attention",
  workspaceMissing: "Restore the missing project folder to its original location to run tasks.",
  reasonSuppressed: "Project scheduling is paused. Scheduled tasks will not run.",
  inspectorProjectSuppressedNotice: "Project scheduling is paused; automatic and manual runs are blocked.",
  runBlockedProjectSuppressed: "Project scheduling is paused. Resume scheduling before running this task.",
  resumeScheduling: "Resume scheduling",
  resumingScheduling: "Resuming…",
  budgetAutoPausedNotice: (used, budget) => `Usage limit reached (${used} / ${budget}); task paused automatically`,
  adjustBudget: "Adjust budget",
  warningsSummary: (count) =>
    count === 1 ? "1 project configuration needs attention" : `${count} project configurations need attention`,
  recovered: (path) =>
    `The schedule was rebuilt. Previous tasks were not restarted. Backup saved at ${path}`,
  dismissRecovery: "Dismiss",
  lastRunAt: (time) => `Last ran ${time}`,
  openChat: "Open chat",
  runHistory: "Run history",
  noRuns: "No runs yet",
  viewConversation: "View conversation",
  viewCurrentRun: "View current run",
  unavailable: "State unavailable",
  viewInstruction: "View instructions",
  instructionTitle: "Instructions",
  copyObjective: "Copy instructions",
  copied: "Copied",
  copyFailed: "Copy failed",
  templateScheduleSummary: "Configure frequency on next step · Pause or edit anytime",
  templateHint: "This template will pre-fill the scheduled task instructions.",
  templateConfirm: "Use template",
  closeDialog: "Close",
  triggerNotice: (name) => `Triggered by scheduled task "${name}"`,
  nextShort: (time) => `Next ${time}`,
  today: (time) => `Today ${time}`,
  tomorrow: (time) => `Tomorrow ${time}`,
  onceAt: "Once",
  everyMinute: "Every minute",
  everyMinutes: (count) => `Every ${count} min`,
  everyHour: "Every hour",
  everyHours: (count) => `Every ${count} h`,
  everyDays: (count) => `Every ${count} days`,
  everySeconds: (seconds) => `Every ${seconds} seconds`,
  dailyAt: (time) => `Daily ${time}`,
  everyNDaysAt: (interval, time) => `Every ${interval} days ${time}`,
  weeklyAt: (days, time) => `${days} ${time}`,
  everyNWeeksAt: (interval, days, time) => `Every ${interval} weeks ${days} ${time}`,
  monthlyAt: (days, time) => `Monthly ${days} ${time}`,
  monthDay: (day) => `Day ${day}`,
  lastDay: "Last day",
  runStatus: {
    completed: "Completed",
    running: "Running",
    waitingForAgents: "Waiting for workers",
    queued: "Received, waiting to start",
    held: "Waiting for thread",
    waitingForInput: "Waiting for an answer",
    blocked: "Blocked",
    failed: "Failed",
    paused: "Paused",
    cancelled: "Canceled",
    cancelling: "Canceling, waiting for execution to settle",
    skipped: "Skipped",
    missed: "Missed",
    superseded: "Superseded",
    unknown_live: "Status pending",
    unknown_historical: "Status unknown (historical)",
    unknown: "Status unknown",
  },
  stateReason: {
    workspaceMissing: "Restore the missing project folder to its original location to run tasks.",
    suppressed: "Project scheduling is paused. Scheduled tasks will not run.",
    activationError: (error) => `The backend could not start: ${error}`,
    blocked: "Last run is blocked; retry it",
    waitingForInput: "A run is waiting for your answer",
    interrupted: "Last run was interrupted",
    failed: "Last run failed",
  },
};

export function schedulesCopy(locale: SettingsLocale): SchedulesCopy {
  return locale === "zh-CN" ? ZH_COPY : EN_COPY;
}

export function formatScheduleLabel(
  task: Pick<NormalizedScheduleTask, "scheduleV2">,
  locale: SettingsLocale,
): string {
  const copy = schedulesCopy(locale);
  const rule = task.scheduleV2.rule as { kind: string; expr?: string; timeZone?: string };
  if (rule.kind === "cron") return [rule.expr, rule.timeZone].filter(Boolean).join(" · ");
  const desc = describeScheduleParts(task);
  switch (desc.kind) {
    case "once":
      return copy.onceAt;
    case "everyDays":
      return copy.everyDays(desc.count);
    case "everyHour":
      return copy.everyHour;
    case "everyHours":
      return copy.everyHours(desc.count);
    case "everyMinute":
      return copy.everyMinute;
    case "everyMinutes":
      return copy.everyMinutes(desc.count);
    case "everySeconds":
      return copy.everySeconds(desc.seconds);
    case "dailyAt":
      return copy.dailyAt(desc.time);
    case "everyNDaysAt":
      return copy.everyNDaysAt(desc.interval, desc.time);
    case "weeklyAt": {
      const days = desc.weekdays
        .map((day) => copy.weekdays[day - 1] ?? String(day))
        .join(copy.daySeparator);
      return copy.weeklyAt(days, desc.time);
    }
    case "everyNWeeksAt": {
      const days = desc.weekdays
        .map((day) => copy.weekdays[day - 1] ?? String(day))
        .join(copy.daySeparator);
      return copy.everyNWeeksAt(desc.interval, days, desc.time);
    }
    case "monthlyAt": {
      const days = desc.monthDays
        .map((day) => (day === "last" ? copy.lastDay : copy.monthDay(day)))
        .join(copy.daySeparator);
      return copy.monthlyAt(days, desc.time);
    }
  }
}

export function formatMomentLabel(
  seconds: number | null | undefined,
  locale: SettingsLocale,
  zone?: string,
  now = Date.now(),
): string {
  const copy = schedulesCopy(locale);
  const moment = describeMomentParts(seconds, zone, now, "en-US");
  switch (moment.kind) {
    case "empty":
      return "";
    case "today":
      return copy.today(moment.time);
    case "tomorrow":
      return copy.tomorrow(moment.time);
    case "date":
      return moment.formatted;
  }
}

export function formatLocalizedRunStatus(
  status: string | null | undefined,
  locale: SettingsLocale,
): { label: string; tone: RunStatusTone } {
  const copy = schedulesCopy(locale);
  const mapped = formatRunStatusKey(status);
  return { label: copy.runStatus[mapped.key], tone: mapped.tone };
}

export function formatLocalizedWarningReason(
  reason: string | null | undefined,
  locale: SettingsLocale,
): string {
  const copy = schedulesCopy(locale);
  const key = formatWarningReasonKey(reason);
  if (key === "workspaceMissing") return copy.workspaceMissing;
  if (key === "suppressed") return copy.reasonSuppressed;
  return copy.attention;
}

export function formatStateLabel(state: ScheduledTaskState, locale: SettingsLocale): string {
  const copy = schedulesCopy(locale);
  switch (state.kind) {
    case "enabled":
      return copy.enabled;
    case "running":
      return copy.running;
    case "waiting":
      return copy.waitingToStart;
    case "paused":
      return copy.paused;
    case "attention":
      return copy.attention;
    case "finished":
      return copy.finishedGroup;
    case "deleted":
      return copy.deleted;
  }
}

export function formatStateReason(
  state: Extract<ScheduledTaskState, { kind: "attention" }>,
  locale: SettingsLocale,
): string {
  const copy = schedulesCopy(locale);
  switch (state.reasonKind) {
    case "workspaceMissing":
      return copy.stateReason.workspaceMissing;
    case "suppressed":
      return copy.stateReason.suppressed;
    case "activationError":
      return copy.stateReason.activationError(state.error ?? "");
    case "blocked":
      return copy.stateReason.blocked;
    case "waitingForInput":
      return copy.stateReason.waitingForInput;
    case "interrupted":
      return copy.stateReason.interrupted;
    case "failed":
      return copy.stateReason.failed;
  }
}

export function resolveProjectName(
  projectId: string | null | undefined,
  projects: readonly ScheduleProjectRef[],
): string {
  if (!projectId) return "";
  const found = projects.find((p) => p.id === projectId || p.hostProjectId === projectId);
  return found?.name?.trim() || found?.root?.split(/[\\/]/).pop() || projectId;
}
