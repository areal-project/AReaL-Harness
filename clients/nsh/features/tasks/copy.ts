import type { SettingsLocale, TaskRunStatus } from "../../components/settings-kit/types";

export interface TasksCopy {
  title: string;
  backToChat: string;
  newTask: string;
  draftWithAi: string;
  backToTasks: string;
  refresh: string;
  loading: string;
  readOnlyTitle: string;
  readOnlyBody: string;
  emptyTitle: string;
  emptyDescription: string;
  searchPlaceholder: string;
  clearSearch: string;
  noSearchMatches: string;
  groupEnabled: string;
  groupPaused: string;
  groupFinished: string;
  showMore: string;
  loadingMore: string;
  retryProject: string;
  schedulingPausedTitle: (projectName: string) => string;
  schedulingPausedBody: string;
  resumeScheduling: string;
  resumingScheduling: string;
  resumePendingNotice: string;
  resumeBlockedNotice: (reason: string) => string;
  templatesHeading: string;
  templateScheduleHint: string;
  templateConfirmHint: string;
  templateUseForm: string;
  templateUseDraft: string;
  generalTask: string;
  scheduleEmpty: string;
  scheduleEditor: string;
  scheduleDetail: string;
  independentWorkspace: string;
  runNow: string;
  pauseTask: string;
  enableTask: string;
  deletingStatus: string;
  edit: string;
  delete: string;
  deleteConfirmTitle: string;
  deleteConfirmBody: string;
  cancel: string;
  confirmDelete: string;
  save: string;
  create: string;
  saving: string;
  chooseFolder: string;
  detailSubtitle: string;
  tabOverview: string;
  tabConversation: string;
  recentRunsTitle: string;
  noRunsYet: string;
  loadMoreRuns: string;
  openInChat: string;
  openingChat: string;
  viewConversation: string;
  hideConversation: string;
  runConversationTitle: string;
  noRunThread: string;
  inspectorOnlyTitle: string;
  inspectorOnlyBody: (reason: string) => string;
  unknownCommandTitle: string;
  unknownCommandBody: string;
  pendingCreateTitle: string;
  pendingCreateBody: string;
  pendingCreateStillPending: string;
  checkReceipt: string;
  checkingReceipt: string;
  dismissLock: string;
  pendingReceiptChip: string;
  metadataObjective: string;
  metadataSchedule: string;
  metadataWorkspace: string;
  metadataDelivery: string;
  metadataNextRun: string;
  metadataRunCount: string;
  metadataTokenBudget: string;
  metadataModel: string;
  metadataTimeZone: string;
  metadataMisfire: string;
  deliveryThread: string;
  deliveryNewThread: string;
  stopRun: string;
  resumeRun: string;
  stoppingRun: string;
  resumingRun: string;
  runActionPendingTitle: string;
  runActionPendingBody: string;
  checkActionStatus: string;
  usageSummaryTitle: string;
  usageDetailsShow: string;
  usageDetailsHide: string;
  usageInput: string;
  usageCached: string;
  usageOutput: string;
  usageConfirmed: string;
  usageReserved: string;
  usageUnknownRequests: string;
  usageUnknownValue: string;
  usageIncompleteNotice: string;
  workersHeading: string;
  workerNoReport: string;
  openWorkerThread: string;
  channelHeading: string;
  reportsHeading: string;
  questionRequired: string;
  questionOptional: string;
  questionNoExpiry: string;
  questionExpiresAt: (ts: string) => string;
  questionSubmit: string;
  questionSubmitting: string;
  questionUnknownNotice: string;
  questionAcceptedAnswers: string;
  questionLoading: string;
  conversationLiveLabel: string;
  conversationHistoryLabel: string;
  conversationLoadEarlier: string;
  conversationLoading: string;
  conversationEmpty: string;
  conversationUnavailable: string;
  conversationSelectRunHint: string;
  draft: {
    title: string;
    subtitle: string;
    placeholder: string;
    send: string;
    starting: string;
    running: string;
    proposalTitle: string;
    proposalObjective: string;
    proposalSchedule: string;
    proposalPreview: string;
    confirm: string;
    confirming: string;
    confirmedNotice: string;
    pendingTitle: string;
    pendingBody: string;
    checkPending: string;
    emptyHint: string;
  };
  editor: {
    createTitle: string;
    editTitle: string;
    description: string;
    loadingDetail: string;
    truncatedBlocked: string;
    objectiveLabel: string;
    objectivePlaceholder: string;
    modelLabel: string;
    modelLoading: string;
    modelEmpty: string;
    modelUnavailableWarning: string;
    effortLabel: string;
    effortDefault: string;
    scheduleTypeLabel: string;
    repeatDaily: string;
    repeatWeekly: string;
    repeatMonthly: string;
    repeatInterval: string;
    repeatOnce: string;
    localTimeLabel: string;
    weekdaysLabel: string;
    weekdayShort: readonly [string, string, string, string, string, string, string];
    monthDaysLabel: string;
    monthDaysPlaceholder: string;
    monthDayLast: string;
    calendarIntervalLabel: string;
    intervalEveryLabel: string;
    intervalUnitLabel: string;
    unitMinutes: string;
    unitHours: string;
    onceDateLabel: string;
    onceTimeLabel: string;
    onceToday: string;
    onceTomorrow: string;
    timeZoneLabel: string;
    misfireLabel: string;
    misfireCoalesce: string;
    misfireSkip: string;
    maxLatenessLabel: string;
    previewTitle: string;
    previewLoading: string;
    previewEmpty: string;
    scheduleSummaryTitle: string;
    cronLabel: string;
    cronPlaceholder: string;
    cronApply: string;
    cronApplied: string;
    cronInvalid: string;
    conflictReloaded: string;
    workspaceLabel: string;
    folderLabel: string;
    folderPlaceholder: string;
    deliveryLabel: string;
    objectiveRequired: string;
  };
  statusLabel: Record<TaskRunStatus, string>;
}

const EN_TASKS: TasksCopy = {
  title: "Tasks",
  backToChat: "Chat",
  newTask: "New task",
  draftWithAi: "Draft with AI",
  backToTasks: "Back to tasks",
  refresh: "Refresh",
  loading: "Loading tasks…",
  readOnlyTitle: "Read-only tasks view",
  readOnlyBody:
    "Connected Host permissions do not allow task mutations. Existing schedules and run history remain visible.",
  emptyTitle: "No scheduled tasks yet",
  emptyDescription:
    "Create a recurring or one-time task to run work automatically in a project or standalone workspace.",
  searchPlaceholder: "Search tasks by objective…",
  clearSearch: "Clear",
  noSearchMatches: "No tasks match your search.",
  groupEnabled: "Enabled",
  groupPaused: "Paused",
  groupFinished: "Finished",
  showMore: "Show more",
  loadingMore: "Loading more…",
  retryProject: "Retry",
  schedulingPausedTitle: (name) => `Scheduling paused for ${name}`,
  schedulingPausedBody:
    "Automatic triggers are suppressed for this project until scheduling is resumed.",
  resumeScheduling: "Resume scheduling",
  resumingScheduling: "Resuming…",
  resumePendingNotice: "Scheduling activation is in progress. Refresh shortly to confirm.",
  resumeBlockedNotice: (reason) => `Could not resume scheduling: ${reason}`,
  templatesHeading: "Start from a template",
  templateScheduleHint: "Configure schedule on next step · Pause or edit anytime after creation",
  templateConfirmHint: "Use this prompt as the starting objective for your scheduled task.",
  templateUseForm: "Open in form",
  templateUseDraft: "Refine with AI draft",
  generalTask: "General task (no project)",
  scheduleEmpty: "Schedule a task to run once or repeatedly, with or without a project.",
  scheduleEditor: "Describe the task and choose when it should run.",
  scheduleDetail: "Review the schedule, manage runs, and read past conversations.",
  independentWorkspace: "Independent",
  runNow: "Run now",
  pauseTask: "Pause",
  enableTask: "Enable",
  deletingStatus: "Deleting scheduled task…",
  edit: "Edit",
  delete: "Delete",
  deleteConfirmTitle: "Delete scheduled task?",
  deleteConfirmBody: "This removes the schedule and stops future runs. Existing threads stay intact.",
  cancel: "Cancel",
  confirmDelete: "Delete task",
  save: "Save changes",
  create: "Create task",
  saving: "Saving…",
  chooseFolder: "Choose…",
  detailSubtitle: "Schedule metadata, runs, usage, channel questions, and task conversation.",
  tabOverview: "Overview & Runs",
  tabConversation: "Conversation",
  recentRunsTitle: "Run history",
  noRunsYet: "No runs recorded yet.",
  loadMoreRuns: "Show more runs",
  openInChat: "Open in Chat",
  openingChat: "Opening…",
  viewConversation: "View conversation",
  hideConversation: "Hide conversation",
  runConversationTitle: "Run conversation",
  noRunThread: "No conversation recorded",
  inspectorOnlyTitle: "Inspection-only run",
  inspectorOnlyBody: (reason) =>
    `Host resolved this run as inspection-only (${reason}). Full run details are shown below.`,
  unknownCommandTitle: "Previous task change unconfirmed",
  unknownCommandBody:
    "Host did not confirm the last task command. Refresh and verify before repeating the mutation.",
  pendingCreateTitle: "Task creation awaiting receipt confirmation",
  pendingCreateBody:
    "Host did not confirm the last create request. Check the original receipt before creating another task to avoid duplicates.",
  pendingCreateStillPending:
    "Host has not settled the original create request yet. Creation remains locked.",
  checkReceipt: "Check receipt",
  checkingReceipt: "Checking…",
  dismissLock: "Hide notice",
  pendingReceiptChip: "Pending receipt",
  metadataObjective: "Task objective",
  metadataSchedule: "Schedule",
  metadataWorkspace: "Workspace",
  metadataDelivery: "Delivery",
  metadataNextRun: "Next run",
  metadataRunCount: "Total runs",
  metadataTokenBudget: "Token usage",
  metadataModel: "Model",
  metadataTimeZone: "Time zone",
  metadataMisfire: "Misfire policy",
  deliveryThread: "Reuse task thread",
  deliveryNewThread: "New thread per run",
  stopRun: "Stop run",
  resumeRun: "Resume run",
  stoppingRun: "Stopping…",
  resumingRun: "Resuming…",
  runActionPendingTitle: "Run action awaiting Host confirmation",
  runActionPendingBody:
    "Host has not confirmed the previous run command. Check status before retrying.",
  checkActionStatus: "Check status",
  usageSummaryTitle: "Run usage",
  usageDetailsShow: "Usage details",
  usageDetailsHide: "Hide usage details",
  usageInput: "Input tokens",
  usageCached: "Cached input",
  usageOutput: "Output tokens",
  usageConfirmed: "Confirmed tokens",
  usageReserved: "Reserved tokens",
  usageUnknownRequests: "Unknown requests",
  usageUnknownValue: "Unknown",
  usageIncompleteNotice:
    "Accounting is still settling; confirmed totals are shown and reserved tokens are not final consumption.",
  workersHeading: "Sub-workers",
  workerNoReport: "Worker report not published yet.",
  openWorkerThread: "Open worker thread",
  channelHeading: "Channel activity",
  reportsHeading: "Run reports",
  questionRequired: "Response required",
  questionOptional: "Optional response",
  questionNoExpiry: "No expiration",
  questionExpiresAt: (ts) => `Expires ${ts}`,
  questionSubmit: "Submit answers",
  questionSubmitting: "Submitting…",
  questionUnknownNotice:
    "Reply outcome is unconfirmed by Host. Check the original command receipt before retrying.",
  questionAcceptedAnswers: "Accepted answers",
  questionLoading: "Loading authoritative question…",
  conversationLiveLabel: "Live task thread (read-only preview)",
  conversationHistoryLabel: "Run conversation playback (read-only)",
  conversationLoadEarlier: "Load earlier messages",
  conversationLoading: "Loading conversation…",
  conversationEmpty: "No messages recorded in this task conversation yet.",
  conversationUnavailable: "No bound conversation thread is available for this task yet.",
  conversationSelectRunHint: "Expand a run below to inspect its recorded conversation.",
  draft: {
    title: "Draft scheduled task with AI",
    subtitle: "Describe what should happen and when; review the proposed schedule before confirming.",
    placeholder: "e.g., Every weekday at 09:00 Asia/Shanghai, summarize open PRs and report blockers…",
    send: "Send",
    starting: "Starting draft session…",
    running: "Drafting schedule proposal…",
    proposalTitle: "Proposed task schedule",
    proposalObjective: "Objective",
    proposalSchedule: "Schedule",
    proposalPreview: "Upcoming runs",
    confirm: "Confirm & create task",
    confirming: "Confirming…",
    confirmedNotice: "Scheduled task created from draft.",
    pendingTitle: "Draft submission awaiting Host receipt",
    pendingBody:
      "Previous draft action was not confirmed by Host. Check receipt status before sending again.",
    checkPending: "Check receipt",
    emptyHint: "Send a message below to start shaping your automation schedule.",
  },
  editor: {
    createTitle: "New scheduled task",
    editTitle: "Edit scheduled task",
    description: "Configure objective, model binding, schedule rules, and delivery.",
    loadingDetail: "Loading full task details…",
    truncatedBlocked:
      "This task objective is truncated in the directory summary. Full details must load before editing.",
    objectiveLabel: "Task objective",
    objectivePlaceholder: "Describe what the scheduled task should inspect, build, or report…",
    modelLabel: "Model",
    modelLoading: "Loading available models…",
    modelEmpty: "No explicit model catalog available; Host default will be used.",
    modelUnavailableWarning:
      "The previously bound model is no longer available. Select an available model before saving.",
    effortLabel: "Reasoning effort",
    effortDefault: "Default",
    scheduleTypeLabel: "Frequency",
    repeatDaily: "Daily",
    repeatWeekly: "Weekly",
    repeatMonthly: "Monthly",
    repeatInterval: "Interval",
    repeatOnce: "One-time",
    localTimeLabel: "Local time (HH:MM)",
    weekdaysLabel: "Days of week",
    weekdayShort: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    monthDaysLabel: "Days of month (1–31)",
    monthDaysPlaceholder: "e.g., 1, 15",
    monthDayLast: "Last day",
    calendarIntervalLabel: "Repeat every",
    intervalEveryLabel: "Every",
    intervalUnitLabel: "Unit",
    unitMinutes: "Minutes",
    unitHours: "Hours",
    onceDateLabel: "Date (YYYY-MM-DD)",
    onceTimeLabel: "Time (HH:MM)",
    onceToday: "Today",
    onceTomorrow: "Tomorrow",
    timeZoneLabel: "Time zone (IANA)",
    misfireLabel: "If missed",
    misfireCoalesce: "Run once (coalesce)",
    misfireSkip: "Skip if late",
    maxLatenessLabel: "Max lateness (sec)",
    previewTitle: "Upcoming trigger preview",
    previewLoading: "Computing upcoming runs…",
    previewEmpty: "Adjust schedule fields to preview upcoming trigger times.",
    scheduleSummaryTitle: "Schedule summary",
    cronLabel: "Cron expression (quick input)",
    cronPlaceholder: "e.g., 0 9 * * 1-5 or */30 * * * *",
    cronApply: "Apply",
    cronApplied: "Schedule updated from cron expression.",
    cronInvalid: "Enter a valid 5-field cron expression (e.g., 0 9 * * 1-5 or */30 * * * *).",
    conflictReloaded: "This task was updated elsewhere. Latest values loaded — review and save again.",
    workspaceLabel: "Workspace",
    folderLabel: "Working directory (optional)",
    folderPlaceholder: "Leave empty to use Host default folder",
    deliveryLabel: "Thread delivery",
    objectiveRequired: "Please enter a task objective.",
  },
  statusLabel: {
    queued: "Queued",
    running: "Running",
    waitingForInput: "Needs input",
    waitingForAgents: "Waiting",
    paused: "Paused",
    blocked: "Blocked",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    idle: "Scheduled",
  },
};

const ZH_TASKS: TasksCopy = {
  title: "定时任务",
  backToChat: "对话",
  newTask: "新建任务",
  draftWithAi: "AI 对话创建",
  backToTasks: "返回任务列表",
  refresh: "刷新",
  loading: "正在读取定时任务…",
  readOnlyTitle: "只读任务视图",
  readOnlyBody: "当前连接未授予任务写入权限，可查看任务与运行历史，创建/修改/运行操作已禁用。",
  emptyTitle: "暂无定时任务",
  emptyDescription: "创建周期性或单次定时任务，在指定项目或独立工作区自动执行。",
  searchPlaceholder: "按任务目标搜索…",
  clearSearch: "清空",
  noSearchMatches: "没有匹配搜索条件的定时任务。",
  groupEnabled: "已启用",
  groupPaused: "已暂停",
  groupFinished: "已结束",
  showMore: "加载更多",
  loadingMore: "加载中…",
  retryProject: "重试",
  schedulingPausedTitle: (name) => `${name} 的自动调度已暂停`,
  schedulingPausedBody: "该项目当前已抑制定时触发，恢复调度后将按计划执行。",
  resumeScheduling: "恢复调度",
  resumingScheduling: "恢复中…",
  resumePendingNotice: "项目调度恢复中，请稍候刷新确认状态。",
  resumeBlockedNotice: (reason) => `无法恢复调度：${reason}`,
  templatesHeading: "从内置模板快速开始",
  templateScheduleHint: "按需配置运行频率 · 创建后可随时暂停或修改",
  templateConfirmHint: "确认后将以此模板作为任务提示词进入创建流程。",
  templateUseForm: "带入表单新建",
  templateUseDraft: "进入 AI 对话创建",
  generalTask: "通用任务（不绑定项目）",
  scheduleEmpty: "创建单次或周期性任务，可以绑定项目，也可以作为通用任务运行。",
  scheduleEditor: "填写任务目标，设置运行时间和频率。",
  scheduleDetail: "查看调度规则、管理运行状态和查阅历史对话。",
  independentWorkspace: "独立工作区",
  runNow: "立即运行",
  pauseTask: "暂停任务",
  enableTask: "启用任务",
  deletingStatus: "正在删除该定时任务…",
  edit: "编辑",
  delete: "删除",
  deleteConfirmTitle: "确认删除定时任务？",
  deleteConfirmBody: "删除后将停止后续调度，已生成的历史对话会保留。",
  cancel: "取消",
  confirmDelete: "确认删除",
  save: "保存修改",
  create: "创建任务",
  saving: "保存中…",
  chooseFolder: "选择目录…",
  detailSubtitle: "调度元信息、运行控制、用量明细、通道问答与内嵌任务对话。",
  tabOverview: "概览与运行",
  tabConversation: "任务对话",
  recentRunsTitle: "运行历史",
  noRunsYet: "暂无运行记录。",
  loadMoreRuns: "加载更多运行",
  openInChat: "在对话中打开",
  openingChat: "正在打开…",
  viewConversation: "查看对话",
  hideConversation: "收起对话",
  runConversationTitle: "运行对话记录",
  noRunThread: "暂无关联对话",
  inspectorOnlyTitle: "仅详情可查运行",
  inspectorOnlyBody: (reason) =>
    `Host 将本次运行解析为仅检查模式（${reason}），以下展示完整运行元信息。`,
  unknownCommandTitle: "上一笔任务操作待核对",
  unknownCommandBody: "未收到 Host 对上次任务命令的确认，请先刷新核实后再操作。",
  pendingCreateTitle: "任务创建待核对回执",
  pendingCreateBody:
    "未收到 Host 对上次创建请求的确认，已锁定重复提交；请先核对原单回执以免重复创建。",
  pendingCreateStillPending: "Host 尚未结算原创建请求，提交锁继续保留。",
  checkReceipt: "核对回执",
  checkingReceipt: "核对中…",
  dismissLock: "隐藏提示",
  pendingReceiptChip: "待核对回执",
  metadataObjective: "任务目标",
  metadataSchedule: "调度规则",
  metadataWorkspace: "工作区",
  metadataDelivery: "投递方式",
  metadataNextRun: "下次运行",
  metadataRunCount: "累计运行",
  metadataTokenBudget: "Token 用量",
  metadataModel: "绑定模型",
  metadataTimeZone: "时区",
  metadataMisfire: "错过策略",
  deliveryThread: "复用任务对话",
  deliveryNewThread: "每次新建对话",
  stopRun: "停止运行",
  resumeRun: "继续运行",
  stoppingRun: "停止中…",
  resumingRun: "恢复中…",
  runActionPendingTitle: "运行控制等待 Host 确认",
  runActionPendingBody: "上一次运行控制命令尚未确认，请先核对原单状态后再重试。",
  checkActionStatus: "核对状态",
  usageSummaryTitle: "运行用量",
  usageDetailsShow: "展开用量明细",
  usageDetailsHide: "收起用量明细",
  usageInput: "输入 Token",
  usageCached: "缓存输入",
  usageOutput: "输出 Token",
  usageConfirmed: "已确认 Token",
  usageReserved: "预留 Token",
  usageUnknownRequests: "未知请求",
  usageUnknownValue: "未知",
  usageIncompleteNotice: "消费尚未结算完整；以上为已确认用量，预留不等于实际消费。",
  workersHeading: "子 Worker",
  workerNoReport: "工作记录尚未发布。",
  openWorkerThread: "打开 Worker 会话",
  channelHeading: "通道记录",
  reportsHeading: "运行报告",
  questionRequired: "需要回答",
  questionOptional: "可补充回答",
  questionNoExpiry: "无截止时间",
  questionExpiresAt: (ts) => `截止 ${ts}`,
  questionSubmit: "提交回答",
  questionSubmitting: "提交中…",
  questionUnknownNotice: "回答回执尚未确认，请核对原命令状态后再决定是否重发。",
  questionAcceptedAnswers: "已接受的回答",
  questionLoading: "正在读取权威问题…",
  conversationLiveLabel: "实时任务对话（只读预览）",
  conversationHistoryLabel: "单次运行对话回放（只读）",
  conversationLoadEarlier: "加载更早消息",
  conversationLoading: "正在加载任务对话…",
  conversationEmpty: "该任务对话暂无消息记录。",
  conversationUnavailable: "该任务尚未绑定可查看的执行会话。",
  conversationSelectRunHint: "展开下方某次运行以查看其历史对话。",
  draft: {
    title: "AI 对话式创建定时任务",
    subtitle: "用自然语言描述任务目标与时间规则，核对提案与触发预览后再确认创建。",
    placeholder: "例如：每个工作日 09:00（Asia/Shanghai）巡检未合并 PR 并汇总阻塞项…",
    send: "发送",
    starting: "正在初始化草稿会话…",
    running: "正在生成调度提案…",
    proposalTitle: "结构化调度提案",
    proposalObjective: "任务目标",
    proposalSchedule: "调度规则",
    proposalPreview: "即将触发预览",
    confirm: "确认并创建任务",
    confirming: "确认中…",
    confirmedNotice: "已按提案创建定时任务。",
    pendingTitle: "草稿操作等待 Host 回执确认",
    pendingBody: "上一笔草稿操作尚未确认，请先核对原单回执以免重复提交。",
    checkPending: "核对回执",
    emptyHint: "在下方输入需求，开始通过对话打磨定时任务计划。",
  },
  editor: {
    createTitle: "新建定时任务",
    editTitle: "编辑定时任务",
    description: "配置任务目标、模型与推理强度、调度规则及对话投递方式。",
    loadingDetail: "正在读取完整任务详情…",
    truncatedBlocked: "目录摘要中的指令已被截断，请等待完整详情加载后再编辑保存。",
    objectiveLabel: "任务目标",
    objectivePlaceholder: "描述希望定时执行的检查、构建或汇报任务…",
    modelLabel: "绑定模型",
    modelLoading: "正在加载可用模型…",
    modelEmpty: "暂无显式模型目录，将沿用 Host 默认模型。",
    modelUnavailableWarning: "原有绑定模型已不可用，保存前请重新选择可用模型。",
    effortLabel: "推理强度",
    effortDefault: "默认",
    scheduleTypeLabel: "执行频率",
    repeatDaily: "每天",
    repeatWeekly: "每周",
    repeatMonthly: "每月",
    repeatInterval: "固定间隔",
    repeatOnce: "仅一次",
    localTimeLabel: "本地时间（HH:MM）",
    weekdaysLabel: "每周重复日",
    weekdayShort: ["一", "二", "三", "四", "五", "六", "日"],
    monthDaysLabel: "每月日期（1–31）",
    monthDaysPlaceholder: "例如：1, 15",
    monthDayLast: "月末最后一天",
    calendarIntervalLabel: "每隔",
    intervalEveryLabel: "每隔",
    intervalUnitLabel: "单位",
    unitMinutes: "分钟",
    unitHours: "小时",
    onceDateLabel: "日期（YYYY-MM-DD）",
    onceTimeLabel: "时间（HH:MM）",
    onceToday: "今天",
    onceTomorrow: "明天",
    timeZoneLabel: "时区（IANA）",
    misfireLabel: "错过触发策略",
    misfireCoalesce: "补跑一次（合并）",
    misfireSkip: "超时跳过",
    maxLatenessLabel: "最大宽限（秒）",
    previewTitle: "未来触发时间预览",
    previewLoading: "正在计算未来触发时间…",
    previewEmpty: "调整调度规则后将实时预览未来触发时间。",
    scheduleSummaryTitle: "调度摘要",
    cronLabel: "Cron 表达式（快捷输入）",
    cronPlaceholder: "例如：0 9 * * 1-5 或 */30 * * * *",
    cronApply: "应用",
    cronApplied: "已按 Cron 表达式更新调度规则。",
    cronInvalid: "请输入有效的 5 段标准 Cron 表达式（如 0 9 * * 1-5 或 */30 * * * *）。",
    conflictReloaded: "该任务已在别处更新，已重新载入最新内容，请核对后再保存。",
    workspaceLabel: "所属工作区",
    folderLabel: "工作目录（可选）",
    folderPlaceholder: "留空则使用 Host 默认目录",
    deliveryLabel: "对话投递方式",
    objectiveRequired: "请输入任务目标。",
  },
  statusLabel: {
    queued: "排队中",
    running: "运行中",
    waitingForInput: "待回复",
    waitingForAgents: "等待代理",
    paused: "已暂停",
    blocked: "受阻",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
    idle: "已调度",
  },
};

export function tasksCopy(locale: SettingsLocale): TasksCopy {
  return locale === "zh-CN" ? ZH_TASKS : EN_TASKS;
}
