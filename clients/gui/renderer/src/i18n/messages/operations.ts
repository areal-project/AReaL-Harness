export const operationMessages = {
  "operations.schedules.global": {
    "zh-CN": "通用任务（不绑定项目）",
    en: "General task (no project)",
  },
  "operations.schedules.scope": { "zh-CN": "任务所属项目", en: "Task project" },
  "operations.schedules.workspaceMissing": {
    "zh-CN": "项目文件夹已移除，恢复到原位置后可继续运行。",
    en: "Restore the missing project folder to its original location to run tasks.",
  },
  "operations.openRunHistory": { "zh-CN": "查看完整运行历史", en: "Open full run history" },
  "operations.closeRunHistory": { "zh-CN": "关闭完整运行历史", en: "Close full run history" },
  "operations.loadingRunHistory": { "zh-CN": "正在读取运行历史…", en: "Loading run history…" },
  "operations.documentFile": { "zh-CN": "HTML 文件：", en: "HTML file: " },
  "operations.documentDirectory": { "zh-CN": "静态资源目录：", en: "Static asset directory: " },
  "operations.documentExactFile": {
    "zh-CN": "仅允许读取该 HTML 文件。",
    en: "Read only this HTML file.",
  },
  "operations.documentStaticScope": {
    "zh-CN": "允许读取该目录树内的 CSS、JavaScript、图片和字体，包括未在 HTML 中引用的同类文件。",
    en: "Read CSS, JavaScript, images and fonts in this directory tree, including files not referenced by the HTML.",
  },
  "operations.inspectionDetails": {
    "zh-CN": "查看原操作与诊断",
    en: "View original operation and diagnostics",
  },
  "operations.browserUnconfirmed": {
    "zh-CN": "浏览器操作未确认，任务已暂停。请查看当前页面后继续。",
    en: "The browser operation is unconfirmed. Check the current page to continue the paused task.",
  },
  "operations.browserInspected": {
    "zh-CN": "已记录页面确认，可继续发送消息，原操作不会重放。",
    en: "Page inspection recorded. You can send another message; the original operation will not be replayed.",
  },
  "operations.browserInspect": { "zh-CN": "查看浏览器结果", en: "Check browser result" },
  "operations.browserInspectionHelp": {
    "zh-CN": "请先查看浏览器当前页面状态，再发送保留的草稿继续。",
    en: "Check the current browser page (signed in? submitted?), then send your saved draft to continue.",
  },
  "operations.browserInspectionPlaceholder": {
    "zh-CN": "例如：已完成登录，当前显示任务列表；没有再次点击提交。",
    en: "For example: Signed in and the task list is visible. I did not submit again.",
  },
  "operations.browserInspectionChecked": {
    "zh-CN": "已查看当前页面及操作结果",
    en: "I checked the current page and operation result",
  },
  "operations.browserRecovery": {
    "zh-CN": "请查看当前页面，需要时先登录，再继续。",
    en: "Check the current page, sign in if needed, then choose “Check to continue”.",
  },
  "operations.toolRecovery": {
    "zh-CN": "上次操作结果待确认。查看实际状态后可继续，草稿已保留。",
    en: "The previous operation needs checking. Inspect its actual result before sending. Your draft is preserved.",
  },
  "operations.inspectToContinue": { "zh-CN": "确认后继续", en: "Check to continue" },
  "operations.inspectBeforeSend": { "zh-CN": "确认后发送", en: "Check before sending" },
  "operations.outputStyles": { "zh-CN": "输出样式", en: "Output styles" },
  "operations.themes": { "zh-CN": "主题", en: "Themes" },
  "operations.languageServers": { "zh-CN": "语言服务器", en: "Language servers" },
  "operations.hostRuntimeUnsupported": {
    "zh-CN": "此组件依赖当前宿主未提供的运行时或 SDK。",
    en: "This component requires a runtime or SDK this host does not provide.",
  },
  "operations.packageDependenciesUnsupported": {
    "zh-CN": "当前宿主不安装或执行此包声明的依赖。",
    en: "This host does not install or execute this package's declared dependencies.",
  },
  "operations.userConfigUnsupported": {
    "zh-CN": "当前宿主不提供此包声明的用户配置接口。",
    en: "This host does not provide this package's declared user configuration interface.",
  },
  "operations.declaredHostTools": {
    "zh-CN": "会话已部署并允许声明的宿主工具",
    en: "Declared host tools deployed and allowed in the session",
  },

  "operations.quitting": {
    "zh-CN": "正在退出 AReaL Harness",
    en: "Quitting AReaL Harness",
  },
  "operations.quit.checking": {
    "zh-CN": "正在检查后台状态…",
    en: "Checking background status…",
  },
  "operations.quit.stopping": {
    "zh-CN": "正在等待后台退出…",
    en: "Waiting for background shutdown…",
  },
  "operations.quit.finishing": {
    "zh-CN": "正在完成退出…",
    en: "Finishing shutdown…",
  },
  "operations.quit.takingLonger": {
    "zh-CN": "退出耗时较长，可继续等待或直接退出。",
    en: "Quitting is taking longer. Keep waiting or force quit.",
  },
  "operations.quit.forceQuit": {
    "zh-CN": "强制退出",
    en: "Force quit",
  },
  "operations.componentIncompatible": {
    "zh-CN": "必需组件不兼容",
    en: "Required components are incompatible",
  },
  "operations.scrollViewport": {
    "zh-CN": "滚动视口：",
    en: "Scroll viewport:",
  },
  "operations.optionValue": {
    "zh-CN": "选项值：",
    en: "Option value:",
  },
  "operations.checked": {
    "zh-CN": "选中：",
    en: "Checked:",
  },
  "operations.yes": {
    "zh-CN": "是",
    en: "Yes",
  },
  "operations.no": {
    "zh-CN": "否",
    en: "No",
  },
  "operations.runNow": {
    "zh-CN": "立即运行",
    en: "Run now",
  },
  "operations.viewCurrentRun": {
    "zh-CN": "查看当前运行",
    en: "View current run",
  },
  "operations.runNowUnsupported": {
    "zh-CN": "当前后台版本尚不支持立即运行。",
    en: "This background service version does not support Run now.",
  },
  "operations.runHistory": {
    "zh-CN": "运行记录",
    en: "Run history",
  },
  "operations.runHistoryCount": {
    "zh-CN": "运行记录 · 共 {count} 次",
    en: "Run history · {count, plural, one {# run} other {# runs}}",
  },
  "operations.showAllRuns": {
    "zh-CN": "查看全部 {count} 次",
    en: "Show all {count, plural, one {# run} other {# runs}}",
  },
  "operations.recentOnly": {
    "zh-CN": "当前仅提供最近运行记录，更新后可读取更早记录。",
    en: "Only recent runs are available. Update the app to read earlier records.",
  },
  "operations.loadingNotification": {
    "zh-CN": "正在读取通知运行…",
    en: "Loading the notified run…",
  },
  "operations.retryNotification": {
    "zh-CN": "重试读取通知运行",
    en: "Retry loading the notified run",
  },
  "operations.retryHistory": {
    "zh-CN": "重试读取运行记录",
    en: "Retry loading run history",
  },
  "operations.historyChanged": {
    "zh-CN": "新增运行超过本次读取范围，请刷新运行记录以读取完整历史。",
    en: "New runs exceed the current read window. Refresh run history to load the complete history.",
  },
  "operations.refreshHistory": {
    "zh-CN": "刷新运行记录",
    en: "Refresh run history",
  },
  "operations.manual": {
    "zh-CN": "手动触发",
    en: "Manual",
  },
  "operations.scheduled": {
    "zh-CN": "计划",
    en: "Scheduled",
  },
  "operations.loadingHistory": {
    "zh-CN": "正在读取运行记录…",
    en: "Loading run history…",
  },
  "operations.loadEarlier": {
    "zh-CN": "加载更早运行",
    en: "Load earlier runs",
  },
  "operations.admissionUnknown": {
    "zh-CN": "提交结果尚未确认，请查看提交状态。",
    en: "Submission is unconfirmed. Check whether it was accepted.",
  },
  "operations.checkAdmission": {
    "zh-CN": "查看提交状态",
    en: "Check submission",
  },
  "operations.schedulePreview": {
    "zh-CN": "后续执行预览",
    en: "Upcoming runs",
  },
  "operations.upcoming": {
    "zh-CN": "后续执行 ·",
    en: "Upcoming runs ·",
  },
  "operations.skipFiveMinutes": {
    "zh-CN": "错过 5 分钟后跳过",
    en: "Skip after five minutes late",
  },
  "operations.coalesceMissed": {
    "zh-CN": "错过时合并执行一次",
    en: "Combine missed runs into one",
  },
  "operations.openingResult": {
    "zh-CN": "正在打开…",
    en: "Opening…",
  },
  "operations.openResult": {
    "zh-CN": "打开交互结果",
    en: "Open interactive result",
  },
  "operations.uiPages": {
    "zh-CN": "UI 页面",
    en: "UI pages",
  },
  "operations.supported": {
    "zh-CN": "解析契约支持",
    en: "Supported by the parsing contract",
  },
  "operations.partial": {
    "zh-CN": "部分支持",
    en: "Partly supported",
  },
  "operations.unsupported": {
    "zh-CN": "尚不支持",
    en: "Unsupported",
  },
  "operations.notImplemented": {
    "zh-CN": "此类声明尚未实现。",
    en: "This declaration kind is not implemented.",
  },
  "operations.invalidMcp": {
    "zh-CN": "MCP 声明结构无效。",
    en: "The MCP declaration has an invalid structure.",
  },
  "operations.emptyMcp": {
    "zh-CN": "MCP 声明未包含服务。",
    en: "The MCP declaration contains no servers.",
  },
  "operations.invalidHook": {
    "zh-CN": "Hook 声明结构无效。",
    en: "The hook declaration has an invalid structure.",
  },
  "operations.emptyHook": {
    "zh-CN": "Hook 声明未包含处理器。",
    en: "The hook declaration contains no handlers.",
  },
  "operations.unsupportedHook": {
    "zh-CN": "Hook 事件或处理器尚不支持。",
    en: "The hook event or handler is unsupported.",
  },
  "operations.invalidConnector": {
    "zh-CN": "Connector 声明结构无效。",
    en: "The connector declaration has an invalid structure.",
  },
  "operations.emptyConnector": {
    "zh-CN": "Connector 声明为空。",
    en: "The connector declaration is empty.",
  },
  "operations.invalidDocument": {
    "zh-CN": "组件文件缺失或格式无效。",
    en: "The component file is missing or invalid.",
  },
  "operations.emptyDeclaration": {
    "zh-CN": "组件声明为空。",
    en: "The component declaration is empty.",
  },
  "operations.installSnapshot": {
    "zh-CN": "安装当前版本",
    en: "Install the current snapshot",
  },
  "operations.enableProject": {
    "zh-CN": "当前项目启用",
    en: "Enable in the current project",
  },
  "operations.profileAllows": {
    "zh-CN": "目标会话 Profile 允许插件",
    en: "Allow plugins in the target conversation profile",
  },
  "operations.trustMcp": {
    "zh-CN": "单独信任 MCP",
    en: "Trust MCP separately",
  },
  "operations.connectMcp": {
    "zh-CN": "连接 MCP 服务",
    en: "Connect MCP servers",
  },
  "operations.authenticate": {
    "zh-CN": "完成认证",
    en: "Complete authentication",
  },
  "operations.declaredAuth": {
    "zh-CN": "按服务声明完成认证",
    en: "Authenticate as declared by the server",
  },
  "operations.connectorMapping": {
    "zh-CN": "配置 Connector 映射",
    en: "Configure connector mappings",
  },
  "operations.trustHooks": {
    "zh-CN": "单独信任 Hook 定义",
    en: "Trust hook definitions separately",
  },
  "operations.readOnlyConsent": {
    "zh-CN": "只读子会话另需命令 Hook 授权",
    en: "Authorize command hooks separately for read-only child conversations",
  },
  "operations.installedSupport": {
    "zh-CN": "已安装组件支持",
    en: "Installed component support",
  },
  "operations.catalogSupport": {
    "zh-CN": "目录组件支持",
    en: "Catalog component support",
  },
  "operations.unverifiedSupport": {
    "zh-CN": "当前版本的兼容性报告尚未确认。",
    en: "The support report for this snapshot is unverified.",
  },
  "operations.blockedSnapshot": {
    "zh-CN": "必需组件不兼容，当前版本暂不可启用。",
    en: "Required components are incompatible. This snapshot cannot be activated.",
  },
  "operations.partialComponents": {
    "zh-CN": "部分组件不受支持",
    en: "Some components are unsupported",
  },
  "operations.declaredSupport": {
    "zh-CN": "已声明组件符合所列解析契约。",
    en: "Declared components satisfy the listed parsing contracts.",
  },
  "operations.profileAdmission": {
    "zh-CN": "当前会话的 Profile 决定实际准入。",
    en: "The current conversation profile determines admission.",
  },
  "operations.separateTrust": {
    "zh-CN": "MCP 连接、认证与 Hook 信任以各自状态为准。",
    en: "MCP connections, authentication, and hook trust retain their separate states.",
  },
  "operations.viewRequirements": {
    "zh-CN": "查看逐项声明与前提",
    en: "View declarations and requirements",
  },
  "operations.snapshot": {
    "zh-CN": "版本记录",
    en: "Snapshot",
  },
  "operations.noComponents": {
    "zh-CN": "此版本未声明可用组件。",
    en: "This snapshot declares no components.",
  },
  "operations.required": {
    "zh-CN": "· 必需",
    en: "· Required",
  },
  "operations.parsingContract": {
    "zh-CN": "解析契约",
    en: "Parsing contract",
  },
  "operations.requirements": {
    "zh-CN": "使用前提为",
    en: "Requirements:",
  },
  "operations.missingKind": {
    "zh-CN": "缺少必需的 {kind} 声明。",
    en: "The required {kind} declaration is missing.",
  },
  "operations.unsupportedKind": {
    "zh-CN": "必需的 {kind} 声明未完全受支持。",
    en: "The required {kind} declaration is not fully supported.",
  },
  "operations.lateSeconds": {
    "zh-CN": "错过 {seconds} 秒后跳过",
    en: "Skip after {seconds} seconds late",
  },
  "operations.schedules.deleting": {
    "zh-CN": "删除中，等待执行结算",
    en: "Deleting, waiting for execution to settle",
  },
  "operations.schedules.deleted": { "zh-CN": "已删除", en: "Deleted" },
  "operations.schedules.cancelled": { "zh-CN": "已取消", en: "Canceled" },
  "operations.schedules.paused": { "zh-CN": "已暂停", en: "Paused" },
  "operations.schedules.enabled": { "zh-CN": "已开启", en: "Enabled" },
  "operations.schedules.none": { "zh-CN": "无后续计划", en: "No future occurrence" },
  "operations.schedules.once": { "zh-CN": "仅一次 · {time}", en: "Once · {time}" },
  "operations.schedules.everySeconds": {
    "zh-CN": "每 {seconds} 秒",
    en: "Every {seconds} seconds",
  },
  "operations.schedules.calendar": {
    "zh-CN": "每 {interval} {unit} · {days} · {time}",
    en: "Every {interval} {unit} · {days} · {time}",
  },
  "operations.schedules.dayUnit": { "zh-CN": "天", en: "days" },
  "operations.schedules.weekUnit": { "zh-CN": "周", en: "weeks" },
  "operations.schedules.monthUnit": { "zh-CN": "月", en: "months" },
  "operations.schedules.monthDay": { "zh-CN": "{day} 日", en: "Day {day}" },
  "operations.schedules.lastDay": { "zh-CN": "最后一天", en: "Last day" },
  "operations.schedules.monday": { "zh-CN": "周一", en: "Mon" },
  "operations.schedules.tuesday": { "zh-CN": "周二", en: "Tue" },
  "operations.schedules.wednesday": { "zh-CN": "周三", en: "Wed" },
  "operations.schedules.thursday": { "zh-CN": "周四", en: "Thu" },
  "operations.schedules.friday": { "zh-CN": "周五", en: "Fri" },
  "operations.schedules.saturday": { "zh-CN": "周六", en: "Sat" },
  "operations.schedules.sunday": { "zh-CN": "周日", en: "Sun" },
  "operations.schedules.next": { "zh-CN": "下次执行：{time}", en: "Next run: {time}" },
  "operations.schedules.independent": { "zh-CN": "独立任务", en: "Independent task" },
  "operations.schedules.defaultModel": {
    "zh-CN": "跟随当前默认模型",
    en: "Use current default model",
  },
  "operations.schedules.latestRun": { "zh-CN": "最近运行：{status}", en: "Latest run: {status}" },
  "operations.schedules.blocked": { "zh-CN": "受阻", en: "Blocked" },
  "operations.schedules.failed": { "zh-CN": "失败", en: "Failed" },
  "operations.schedules.waiting": { "zh-CN": "等待回答", en: "Waiting for an answer" },
  "operations.schedules.enable": { "zh-CN": "开启", en: "Enable" },
  "operations.schedules.pause": { "zh-CN": "暂停", en: "Pause" },
  "operations.schedules.delete": { "zh-CN": "删除", en: "Delete" },
  "operations.schedules.stopRun": { "zh-CN": "停止本次", en: "Stop this run" },
  "operations.schedules.unknown": {
    "zh-CN": "操作结果尚未确认，不会自动重发。",
    en: "The operation is unconfirmed and will not be replayed.",
  },
  "operations.schedules.check": { "zh-CN": "查看任务状态", en: "Check status" },
  "operations.schedules.threadLabel": {
    "zh-CN": "本会话定时任务",
    en: "Schedules in this conversation",
  },
  "operations.schedules.title": { "zh-CN": "定时任务", en: "Scheduled tasks" },
  "operations.schedules.add": { "zh-CN": "添加", en: "Add" },
  "operations.schedules.unavailable": { "zh-CN": "状态暂不可用", en: "State unavailable" },
  "operations.schedules.loading": { "zh-CN": "正在读取安排…", en: "Reading schedules…" },
  "operations.schedules.retry": { "zh-CN": "重新读取", en: "Read again" },
  "operations.schedules.empty": {
    "zh-CN": "本会话暂无定时任务",
    en: "This conversation has no scheduled tasks",
  },
  "operations.schedules.created": { "zh-CN": "已创建定时任务", en: "Scheduled task created" },
  "operations.schedules.updated": { "zh-CN": "已更新定时任务", en: "Scheduled task updated" },
  "operations.schedules.controlled": { "zh-CN": "已保存任务操作", en: "Task control saved" },
  "operations.schedules.current": { "zh-CN": "当前状态：{status}", en: "Current state: {status}" },
  "operations.schedules.reading": { "zh-CN": "正在读取…", en: "Reading…" },
  "operations.schedules.retryStatus": { "zh-CN": "重新读取状态", en: "Read current state" },
  "operations.schedules.filterProject": { "zh-CN": "筛选项目", en: "Filter projects" },
  "operations.schedules.allOwners": {
    "zh-CN": "所有项目与独立任务",
    en: "All projects and independent tasks",
  },
  "operations.schedules.ownerStates": { "zh-CN": "项目加载状态", en: "Project loading status" },
  "operations.schedules.unloaded": { "zh-CN": "未加载", en: "Not loaded" },
  "operations.schedules.ownerLoading": { "zh-CN": "加载中", en: "Loading" },
  "operations.schedules.ownerReady": {
    "zh-CN": "已加载 {count} 个安排",
    en: "Loaded {count} schedules",
  },
  "operations.schedules.newLabel": { "zh-CN": "新建定时任务", en: "New scheduled task" },
  "operations.schedules.newTitle": { "zh-CN": "新建任务", en: "New task" },
  "operations.schedules.openLabel": {
    "zh-CN": "打开定时任务 {title}",
    en: "Open scheduled task {title}",
  },
  "operations.schedules.retryCreation": {
    "zh-CN": "重试或查看原请求",
    en: "Retry or check the original request",
  },
  "operations.schedules.opening": {
    "zh-CN": "正在打开独立会话…",
    en: "Opening an independent conversation…",
  },
  "operations.schedules.retainCreation": {
    "zh-CN": "保留原记录，返回任务列表",
    en: "Keep the original record and return to tasks",
  },
  "operations.schedules.retainCreationConfirm": {
    "zh-CN":
      "原创建结果尚未确认，任务可能已经存在。返回列表后不会重发请求；再次新建会创建另一份。继续吗？",
    en: "The original creation is still unconfirmed and the task may already exist. Returning won't resend it; creating again makes a separate one. Continue?",
  },
  "operations.schedules.conversation": {
    "zh-CN": "定时任务会话",
    en: "Scheduled task conversation",
  },
  "operations.schedules.intro": {
    "zh-CN": "让 AReaL 按计划处理持续性任务。",
    en: "Let AReaL handle ongoing tasks on a schedule.",
  },
  "operations.schedules.backendUpdateRequired": {
    "zh-CN": "当前连接不支持定时任务。请在桌面应用中管理。",
    en: "Scheduled tasks are unavailable on this connection. Manage them in the desktop app.",
  },
  "operations.schedules.partialLoad": {
    "zh-CN": "部分任务未能加载",
    en: "Some tasks could not be loaded",
  },
  "operations.schedules.retryCatalog": { "zh-CN": "重新加载任务", en: "Reload tasks" },
  "operations.schedules.catalogEmpty": { "zh-CN": "尚无定时任务", en: "No scheduled tasks yet" },
  "operations.schedules.updatingStatus": {
    "zh-CN": "正在更新任务状态…",
    en: "Updating task status…",
  },
  "operations.schedules.unconfirmedStatus": {
    "zh-CN": "任务状态尚未确认，请重试更新。",
    en: "Task status is unconfirmed. Retry the update.",
  },
  "operations.schedules.finishedGroup": { "zh-CN": "已结束", en: "Finished" },
  "operations.schedules.backToList": { "zh-CN": "返回任务列表", en: "Back to task list" },
  "operations.schedules.pinnedSummary": { "zh-CN": "定时任务摘要", en: "Schedule summary" },
  "operations.schedules.location": {
    "zh-CN": "工作目录与来源",
    en: "Working directory and source",
  },
  "operations.schedules.openSource": { "zh-CN": "打开来源会话", en: "Open source conversation" },
  "operations.schedules.sourceUnavailable": {
    "zh-CN": "来源会话暂不可用。安排和运行记录仍保留。",
    en: "The source conversation is unavailable. The schedule and run history are retained.",
  },
  "operations.schedules.retrySource": { "zh-CN": "重新读取来源", en: "Read source again" },
  "operations.schedules.readingSource": {
    "zh-CN": "正在读取来源会话…",
    en: "Reading the source conversation…",
  },
  "operations.schedules.sourceMissing": {
    "zh-CN": "来源会话已不可用，可继续管理已保存的安排。",
    en: "The source conversation is unavailable. You can still manage the saved schedule.",
  },
  "operations.schedules.projectFilter": { "zh-CN": "运行位置筛选", en: "Filter by project" },
  "operations.schedules.allProjects": { "zh-CN": "全部项目", en: "All projects" },
  "operations.schedules.readFailed": { "zh-CN": "读取失败", en: "Read failed" },
  "operations.schedules.cached": { "zh-CN": "上次记录", en: "Last saved record" },
  "operations.schedules.readAt": { "zh-CN": "本次读取于 {time}", en: "Read at {time}" },
  "operations.schedules.incomplete": { "zh-CN": "完整性尚未确认", en: "Completeness unconfirmed" },
  "operations.schedules.refreshProject": {
    "zh-CN": "打开项目以更新",
    en: "Open project to update",
  },
  "operations.schedules.center": { "zh-CN": "定时任务中心", en: "Scheduled tasks center" },
  "operations.schedules.forward": { "zh-CN": "前进", en: "Forward" },
  "operations.schedules.toggleSidebar": { "zh-CN": "切换任务侧栏", en: "Toggle task sidebar" },
  "operations.schedules.search": { "zh-CN": "搜索定时任务", en: "Search scheduled tasks" },
  "operations.schedules.catalog": { "zh-CN": "任务目录", en: "Task catalog" },
  "operations.schedules.enabledGroup": { "zh-CN": "运行中", en: "Active" },
  "operations.schedules.pausedGroup": { "zh-CN": "已暂停", en: "Paused" },
  "operations.schedules.readingCatalog": { "zh-CN": "正在读取任务…", en: "Reading tasks…" },
  "operations.schedules.disconnectedCatalog": {
    "zh-CN": "连接后台后可更新任务。",
    en: "Connect to the backend to update tasks.",
  },
  "operations.schedules.moreNoMatches": {
    "zh-CN": "已加载任务中没有匹配项，可展开显示更多。",
    en: "No matches among loaded tasks. Show more to load additional tasks.",
  },
  "operations.schedules.noMatches": {
    "zh-CN": "没有符合筛选条件的定时任务。",
    en: "No scheduled tasks match the filters.",
  },
  "operations.schedules.showMore": { "zh-CN": "展开显示", en: "Show more" },
  "operations.schedules.statusQueued": {
    "zh-CN": "已收到，等待开始",
    en: "Received, waiting to start",
  },
  "operations.schedules.statusRunning": { "zh-CN": "运行中", en: "Running" },
  "operations.schedules.statusWaitingInput": { "zh-CN": "等待回答", en: "Waiting for an answer" },
  "operations.schedules.statusWaitingAgents": { "zh-CN": "等待 worker", en: "Waiting for workers" },
  "operations.schedules.statusBlocked": { "zh-CN": "受阻", en: "Blocked" },
  "operations.schedules.statusCompleted": { "zh-CN": "已完成", en: "Completed" },
  "operations.schedules.statusFailed": { "zh-CN": "失败", en: "Failed" },
  "operations.schedules.statusCancelled": { "zh-CN": "已取消", en: "Canceled" },
  "operations.schedules.statusCancelling": {
    "zh-CN": "正在取消，等待执行结算",
    en: "Canceling, waiting for execution to settle",
  },
  "operations.schedules.statusPausing": {
    "zh-CN": "正在暂停，等待执行结算",
    en: "Pausing, waiting for execution to settle",
  },
  "operations.schedules.statusMissed": { "zh-CN": "已错过", en: "Missed" },
  "operations.schedules.statusScheduled": {
    "zh-CN": "等待计划时间",
    en: "Waiting for scheduled time",
  },
  "operations.schedules.everyMinutes": { "zh-CN": "每 {count} 分钟", en: "Every {count} min" },
  "operations.schedules.everyHours": { "zh-CN": "每 {count} 小时", en: "Every {count} h" },
  "operations.schedules.everyDays": { "zh-CN": "每 {count} 天", en: "Every {count} days" },
  "operations.schedules.everyMinute": { "zh-CN": "每分钟", en: "Every minute" },
  "operations.schedules.everyHour": { "zh-CN": "每小时", en: "Every hour" },
  "operations.schedules.dailyAt": { "zh-CN": "每天 {time}", en: "Daily {time}" },
  "operations.schedules.everyNDaysAt": {
    "zh-CN": "每 {interval} 天 {time}",
    en: "Every {interval} days {time}",
  },
  "operations.schedules.weeklyAt": { "zh-CN": "每{days} {time}", en: "{days} {time}" },
  "operations.schedules.everyNWeeksAt": {
    "zh-CN": "每 {interval} 周的{days} {time}",
    en: "Every {interval} weeks {days} {time}",
  },
  "operations.schedules.monthlyAt": { "zh-CN": "每月 {days} {time}", en: "Monthly {days} {time}" },
  "operations.schedules.onceAt": { "zh-CN": "仅一次", en: "Once" },
  "operations.schedules.today": { "zh-CN": "今天 {time}", en: "Today {time}" },
  "operations.schedules.tomorrow": { "zh-CN": "明天 {time}", en: "Tomorrow {time}" },
  "operations.schedules.nextShort": { "zh-CN": "下次 {time}", en: "Next {time}" },
  "operations.schedules.daySeparator": { "zh-CN": "、", en: ", " },
  "operations.schedules.running": { "zh-CN": "运行中", en: "Running" },
  "operations.schedules.waitingToStart": { "zh-CN": "等待开始", en: "Waiting to start" },
  "operations.schedules.runNotice": { "zh-CN": "定时运行 · {name}", en: "Scheduled run · {name}" },
  "operations.schedules.objectivePlaceholder": { "zh-CN": "要做什么…", en: "What should it do…" },
  "operations.schedules.advanced": { "zh-CN": "高级", en: "Advanced" },
  "operations.schedules.projectless": {
    "zh-CN": "无项目工作区",
    en: "Workspace without a project",
  },
  "operations.schedules.catalogFailed": {
    "zh-CN": "无法读取模型，请关闭后重新打开。",
    en: "Couldn’t load models. Close this dialog and open it again.",
  },
  "operations.schedules.model": { "zh-CN": "模型", en: "Model" },
  "operations.schedules.chooseModel": { "zh-CN": "选择模型", en: "Choose model" },
  "operations.schedules.modelRequired": {
    "zh-CN": "请为定时任务选择一个可用模型。",
    en: "Choose an available model for the scheduled task.",
  },
  "operations.schedules.effort": { "zh-CN": "推理强度", en: "Effort" },
  "operations.schedules.newThreadEachRun": {
    "zh-CN": "每次运行新开对话",
    en: "Start each run in a new conversation",
  },
  "operations.schedules.create": { "zh-CN": "创建", en: "Create" },
  "operations.schedules.revealFolder": { "zh-CN": "在文件夹中显示", en: "Show folder" },
  "operations.schedules.attention": { "zh-CN": "需要处理", en: "Needs attention" },
  "operations.schedules.reasonFailed": { "zh-CN": "上次运行失败", en: "Last run failed" },
  "operations.schedules.reasonInterrupted": {
    "zh-CN": "上次运行被中断",
    en: "Last run was interrupted",
  },
  "operations.schedules.reasonBlocked": {
    "zh-CN": "上次运行受阻，可重试本次",
    en: "Last run is blocked; retry it",
  },
  "operations.schedules.reasonWaiting": {
    "zh-CN": "运行在等你回答",
    en: "A run is waiting for your answer",
  },
  "operations.schedules.reasonSuppressed": {
    "zh-CN": "项目调度已暂停，定时任务不会执行",
    en: "Project scheduling is paused. Scheduled tasks will not run.",
  },
  "operations.schedules.reasonActivation": {
    "zh-CN": "后台没能启动：{error}",
    en: "The backend could not start: {error}",
  },
  "operations.schedules.reasonOffline": {
    "zh-CN": "后台未连接，到点不会执行",
    en: "The backend is not connected; due runs will wait",
  },
  "operations.schedules.retryRun": { "zh-CN": "重试本次", en: "Retry this run" },
  "operations.schedules.edit": { "zh-CN": "编辑…", en: "Edit…" },
  "operations.schedules.openInCenter": { "zh-CN": "在定时任务中打开", en: "Open in Scheduled" },
  "operations.schedules.more": { "zh-CN": "更多操作", en: "More actions" },
  "operations.schedules.deleteAsk": { "zh-CN": "删除…", en: "Delete…" },
  "operations.schedules.deleteConfirm": { "zh-CN": "确认删除", en: "Confirm delete" },
  "operations.schedules.copyObjective": { "zh-CN": "复制指令", en: "Copy instructions" },
  "operations.schedules.history": { "zh-CN": "已{action}：{summary}", en: "{action}: {summary}" },
  "operations.schedules.sentBySchedule": {
    "zh-CN": "由定时任务发送",
    en: "Sent by scheduled task",
  },
  "operations.schedules.editTitle": { "zh-CN": "编辑任务", en: "Edit task" },
  "operations.schedules.objective": { "zh-CN": "指令", en: "Instructions" },
  "operations.schedules.repeat": { "zh-CN": "重复", en: "Repeat" },
  "operations.schedules.repeatInterval": { "zh-CN": "间隔", en: "Interval" },
  "operations.schedules.repeatDaily": { "zh-CN": "每天", en: "Daily" },
  "operations.schedules.repeatWeekly": { "zh-CN": "每周", en: "Weekly" },
  "operations.schedules.repeatOnce": { "zh-CN": "一次", en: "Once" },
  "operations.schedules.every": { "zh-CN": "每", en: "Every" },
  "operations.schedules.minutesUnit": { "zh-CN": "分钟", en: "minutes" },
  "operations.schedules.hoursUnit": { "zh-CN": "小时", en: "hours" },
  "operations.schedules.at": { "zh-CN": "时间", en: "Time" },
  "operations.schedules.onDays": { "zh-CN": "星期", en: "Days" },
  "operations.schedules.date": { "zh-CN": "日期", en: "Date" },
  "operations.schedules.save": { "zh-CN": "保存", en: "Save" },
  "operations.schedules.saving": { "zh-CN": "正在保存…", en: "Saving…" },
  "operations.schedules.cancelEdit": { "zh-CN": "取消", en: "Cancel" },
  "operations.schedules.conflict": {
    "zh-CN": "任务已在别处修改，已载入最新版本，请确认后再保存。",
    en: "The task changed elsewhere. The latest version is loaded; review it and save again.",
  },
  "operations.schedules.timeRequired": {
    "zh-CN": "请选择执行时间。",
    en: "Choose a time to run this task.",
  },
  "operations.schedules.invalidEdit": {
    "zh-CN": "请填写指令，并选择有效的时间。",
    en: "Enter instructions and choose a valid time.",
  },
  "operations.schedules.creationIntent": {
    "zh-CN": "帮我创建一个定时任务：",
    en: "Help me create a scheduled task:",
  },
  "operations.schedules.warningsSummary": {
    "zh-CN": "{count} 个项目配置需检查",
    en: "{count, plural, one {# project configuration needs attention} other {# project configurations need attention}}",
  },
  "operations.schedules.clearSearch": { "zh-CN": "清除搜索", en: "Clear search" },
  "operations.schedules.statusHeld": { "zh-CN": "等待会话空闲", en: "Waiting for thread" },
  "operations.schedules.statusSkipped": { "zh-CN": "已跳过", en: "Skipped" },
  "operations.schedules.statusSuperseded": { "zh-CN": "已被新计划替代", en: "Superseded" },
  "operations.schedules.statusUnknownLive": { "zh-CN": "状态待确认", en: "Status pending" },
  "operations.schedules.statusUnknownHistorical": {
    "zh-CN": "状态未知（历史）",
    en: "Status unknown (historical)",
  },
  "operations.schedules.statusUnknown": { "zh-CN": "状态未知", en: "Status unknown" },
  "operations.schedules.instructionTitle": { "zh-CN": "任务指令", en: "Instructions" },
  "operations.schedules.expandInstruction": { "zh-CN": "展开全部", en: "Show full instructions" },
  "operations.schedules.collapseInstruction": { "zh-CN": "收起", en: "Show less" },
  "operations.schedules.overBudget": { "zh-CN": "已超预算", en: "Over budget" },
  "operations.schedules.budgetRemaining": {
    "zh-CN": "剩余 {remaining}",
    en: "{remaining} remaining",
  },
  "operations.schedules.budgetExhausted": {
    "zh-CN": "已达预算上限，自动触发已暂停",
    en: "Budget limit reached; automatic runs paused",
  },
  "operations.schedules.noRuns": { "zh-CN": "尚无运行记录", en: "No runs yet" },
  "operations.schedules.viewConversation": { "zh-CN": "查看会话", en: "View conversation" },
  "operations.schedules.deleteDialogTitle": {
    "zh-CN": "删除定时任务？",
    en: "Delete scheduled task?",
  },
  "operations.schedules.deleteDialogDescription": {
    "zh-CN": "删除后将停止后续计划执行，已有对话记录仍会保留。",
    en: "Future scheduled runs will stop. Existing conversations remain available.",
  },
  "operations.schedules.deleteDialogConfirm": { "zh-CN": "删除定时任务", en: "Delete task" },
  "operations.schedules.deleteDialogCancel": { "zh-CN": "保留任务", en: "Keep task" },
  "operations.schedules.toggleLabel": {
    "zh-CN": "切换任务开关：{title}",
    en: "Toggle task: {title}",
  },
  "operations.schedules.runNowLabel": {
    "zh-CN": "立即运行：{title}",
    en: "Run now: {title}",
  },
  "operations.schedules.scheduleSection": { "zh-CN": "执行计划", en: "Schedule" },
  "operations.schedules.globalShort": { "zh-CN": "通用任务", en: "General" },
  "operations.schedules.lastRun": { "zh-CN": "上次运行：{time}", en: "Last run: {time}" },
} as const;
