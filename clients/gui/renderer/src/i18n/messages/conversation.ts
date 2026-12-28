// 对话流活动行与分段标题（CONV-ACTIVITY-01）。verb 与 state 的取值由 conversationPresentation.ts 产生。
export const conversationMessages = {
  "chat.composer.attachmentNeedsReattach": {
    "zh-CN": "文件尚未恢复，请重新添加",
    en: "File needs to be reattached",
  },
  "chat.composer.reattachFile": { "zh-CN": "重新添加", en: "Reattach" },
  "chat.composer.unrestoredAttachment": { "zh-CN": "未恢复的附件", en: "Unrestored attachment" },
  "chat.composer.missingAttachmentsBlockSend": {
    "zh-CN": "请重新添加或移除未恢复的附件后再发送。草稿已保留。",
    en: "Reattach or remove missing files before sending. Your draft has been kept.",
  },
  "chat.submission.starting": { "zh-CN": "正在启动聊天", en: "Starting your chat" },
  "chat.submission.retained": {
    "zh-CN": "消息尚未提交，草稿已保留。",
    en: "Message not submitted. Your draft has been saved.",
  },
  "chat.submission.sending": { "zh-CN": "正在发送消息", en: "Sending your message" },
  "chat.submission.context": { "zh-CN": "附加的上下文", en: "Attached context" },
  "chat.activity.waitingForResponse": {
    "zh-CN": "等待模型响应…",
    en: "Waiting for the model to respond…",
  },
  "chat.activity.waitingForContinuation": {
    "zh-CN": "等待模型继续…",
    en: "Waiting for the model to continue…",
  },
  "chat.activity.thinking": { "zh-CN": "正在思考…", en: "Thinking…" },
  "chat.activity.action": {
    "zh-CN":
      "{tense, select, running {正在} done {已} other {}}{verb, select, stat {检查文件状态} environment {查看运行环境} read {读取} edit {编辑} create {创建} search {搜索} list {列出} command {运行} wait {等待} skillRead {读取 Skills} planRead {读取计划} planUpdate {更新计划} readProcess {读取进程输出} terminateProcess {停止进程} browser {使用浏览器} agentSpawn {创建子代理} agentWait {等待子代理} program {批量执行操作} toolSearch {查找工具} devServiceStart {启动预览服务} devServiceInspect {检查预览服务} image {查看图片} other {调用 {name}}}",
    en: "{tense, select, running {{verb, select, stat {Checking file status} environment {Inspecting environment} read {Reading} edit {Editing} create {Creating} search {Searching} list {Listing} command {Running} wait {Waiting} skillRead {Reading skill} planRead {Reading plan} planUpdate {Updating plan} readProcess {Reading process output} terminateProcess {Stopping process} browser {Using browser} agentSpawn {Creating subagent} agentWait {Waiting for subagent} program {Running batch actions} toolSearch {Searching tools} devServiceStart {Starting preview service} devServiceInspect {Inspecting preview service} image {Viewing image} other {Calling {name}}}} plain {{verb, select, stat {Check file status} environment {Inspect environment} read {Read} edit {Edit} create {Create} search {Search} list {List} command {Run} wait {Wait} skillRead {Read skill} planRead {Read plan} planUpdate {Update plan} readProcess {Read process output} terminateProcess {Stop process} browser {Use browser} agentSpawn {Create subagent} agentWait {Wait for subagent} program {Run batch actions} toolSearch {Search tools} devServiceStart {Start preview service} devServiceInspect {Inspect preview service} image {View image} other {Call {name}}}} other {{verb, select, stat {Checked file status} environment {Inspected environment} read {Read} edit {Edited} create {Created} search {Searched} list {Listed} command {Ran} wait {Waited} skillRead {Read skill} planRead {Read plan} planUpdate {Updated plan} readProcess {Read process output} terminateProcess {Stopped process} browser {Used browser} agentSpawn {Created subagent} agentWait {Waited for subagent} program {Ran batch actions} toolSearch {Searched tools} devServiceStart {Started preview service} devServiceInspect {Inspected preview service} image {Viewed image} other {Called {name}}}}}",
  },
  "chat.activity.run.explore": {
    "zh-CN": "{tense, select, running {正在探索} other {已探索}}",
    en: "{tense, select, running {Exploring} other {Explored}}",
  },
  "chat.activity.run.commands": {
    "zh-CN": "{tense, select, running {正在运行命令} other {已运行命令}}",
    en: "{tense, select, running {Running commands} other {Ran commands}}",
  },
  "chat.activity.run.edits": {
    "zh-CN":
      "{tense, select, running {正在修改文件} other {{count, plural, =0 {已修改文件} other {已修改 # 个文件}}}}",
    en: "{tense, select, running {Editing files} other {{count, plural, =0 {Edited files} one {Edited # file} other {Edited # files}}}}",
  },
  "chat.activity.run.generic": {
    "zh-CN": "{tense, select, running {正在执行活动} other {已执行活动}}",
    en: "{tense, select, running {Working} other {Worked}}",
  },
  "chat.activity.run.withDetails": { "zh-CN": "{action} · {parts}", en: "{action} · {parts}" },
  "chat.activity.run.wait": {
    "zh-CN": "{tense, select, running {正在等待任务} other {已等待任务}}",
    en: "{tense, select, running {Waiting for tasks} other {Waited for tasks}}",
  },
  "chat.activity.part.failures": {
    "zh-CN": "{count} 个失败",
    en: "{count, plural, one {# failure} other {# failures}}",
  },
  "chat.activity.failedExit": { "zh-CN": "失败 · exit {code}", en: "Failed · exit {code}" },
  "chat.activity.part.separator": { "zh-CN": "，", en: ", " },
  "chat.progress.working": { "zh-CN": "已工作 {duration}", en: "Working for {duration}" },
  "chat.progress.worked": { "zh-CN": "工作了 {duration}", en: "Worked for {duration}" },
  "chat.progress.compactionCount": {
    "zh-CN": "已整理上下文 {count} 次",
    en: "Compacted {count}×",
  },
  "chat.timeline.compaction.repeated": {
    "zh-CN": "已整理早期上下文 ×{count}",
    en: "Earlier context organized ×{count}",
  },
  "chat.timeline.compaction.freed": {
    "zh-CN": "释放 {percent}%",
    en: "freed {percent}%",
  },
  "chat.timeline.noticeGroup.summary": {
    "zh-CN": "{first} · 另有 {count} 项",
    en: "{first} · +{count} more",
  },
  "chat.timeline.continuation": {
    "zh-CN": "继续执行",
    en: "Continued",
  },
  "chat.progress.awaiting": { "zh-CN": "等待你批准", en: "Waiting for your approval" },
  "chat.progress.duration": {
    "zh-CN": "{minutes, plural, =0 {} other {# 分 }}{seconds} 秒",
    en: "{minutes, plural, =0 {} other {#m }}{seconds}s",
  },
  "chat.activity.status": {
    "zh-CN":
      "{state, select, awaiting {等待你批准} running {执行中} denied {已拒绝} invalidArguments {参数无效} permissionDenied {权限受限} projectOutputLimit {工作区输出已达上限} scopeOutputLimit {任务输出已达上限} failed {失败} unsettled {结果待确认} stopped {已停止} other {已完成}}",
    en: "{state, select, awaiting {Waiting for your approval} running {Running} denied {Denied} invalidArguments {Invalid arguments} permissionDenied {Permission denied} projectOutputLimit {Workspace output limit reached} scopeOutputLimit {Task output limit reached} failed {Failed} unsettled {Result unconfirmed} stopped {Stopped} other {Completed}}",
  },
  "chat.activity.stillRunning": { "zh-CN": "仍在运行", en: "Still running" },
  "chat.activity.turnFailed": { "zh-CN": "回合失败", en: "Turn failed" },
  "chat.activity.outputRecovery": {
    "zh-CN": "结束本轮后，工作区会在所有任务空闲时自动恢复。",
    en: "End this turn. The workspace will recover automatically once all work has settled.",
  },
  "chat.activity.rawRecord": { "zh-CN": "查看工具原始记录", en: "View raw tool record" },
  "chat.plan.region": { "zh-CN": "执行计划状态", en: "Plan status" },
  "chat.plan.title": { "zh-CN": "执行计划", en: "Plan" },
  "chat.plan.progress": {
    "zh-CN": "{completed} / {total} 已完成",
    en: "{completed} / {total} completed",
  },
  "chat.plan.updating": { "zh-CN": "更新中", en: "Updating" },
  "chat.plan.stepStatus": {
    "zh-CN":
      "{status, select, completed {已完成} inProgress {进行中} canceled {已取消} other {待开始}}",
    en: "{status, select, completed {Completed} inProgress {In progress} canceled {Canceled} other {Pending}}",
  },
  "chat.plan.showAll": {
    "zh-CN": "显示全部 {count} 个步骤",
    en: "Show all {count} steps",
  },
  "chat.plan.showLess": {
    "zh-CN": "收起部分步骤",
    en: "Show fewer steps",
  },
  "chat.activity.openFile": { "zh-CN": "打开 {path}", en: "Open {path}" },
  "chat.command.exitCode": { "zh-CN": "退出码 {code}", en: "exit code {code}" },
  "chat.composer.uploadFiles": { "zh-CN": "上传文件", en: "Upload files" },
  "chat.composer.uploadFilesDescription": {
    "zh-CN": "添加图片、文档或其他文件",
    en: "Add images, documents, or other files",
  },
  "chat.composer.mcpDescription": {
    "zh-CN": "查看服务器与连接状态",
    en: "View servers and connection status",
  },
  "chat.composer.planMode": { "zh-CN": "计划模式", en: "Plan mode" },
  "chat.composer.exitPlanMode": { "zh-CN": "退出计划模式", en: "Exit plan mode" },
  "chat.composer.planModeEnableDescription": {
    "zh-CN": "先规划，再开始执行",
    en: "Plan first before executing",
  },
  "chat.composer.planModeDisableDescription": {
    "zh-CN": "关闭计划模式",
    en: "Turn off plan mode",
  },
  "chat.composer.goalMode": { "zh-CN": "目标", en: "Goal" },
  "chat.composer.exitGoalMode": { "zh-CN": "退出目标模式", en: "Exit goal mode" },
  "chat.composer.setGoal": { "zh-CN": "设置目标", en: "Set goal" },
  "chat.composer.goalModeEnableDescription": {
    "zh-CN": "设置持续目标与停止条件",
    en: "Set an ongoing goal and stopping condition",
  },
  "chat.composer.goalModeDisableDescription": {
    "zh-CN": "关闭目标模式",
    en: "Turn off goal mode",
  },
  "chat.queue.region": { "zh-CN": "待发送消息", en: "Queued messages" },
  "chat.queue.loading": { "zh-CN": "正在载入消息", en: "Loading message" },
  "chat.queue.edit": { "zh-CN": "编辑排队消息", en: "Edit queued message" },
  "chat.queue.saveEdit": { "zh-CN": "保存排队消息", en: "Save queued message" },
  "chat.queue.editItem": { "zh-CN": "编辑 {item}", en: "Edit {item}" },
  "chat.queue.message": { "zh-CN": "消息", en: "Message" },
  "chat.composer.queueSend": { "zh-CN": "排队发送", en: "Queue message" },
  "chat.composer.steerNow": { "zh-CN": "立即引导", en: "Steer now" },
  "chat.composer.enterQueueShortcut": {
    "zh-CN": "Enter · ⌘/Ctrl+Enter 引导",
    en: "Enter · ⌘/Ctrl+Enter to steer",
  },
  "chat.composer.enterSteerShortcut": {
    "zh-CN": "Enter · ⌘/Ctrl+Enter 排队",
    en: "Enter · ⌘/Ctrl+Enter to queue",
  },
  "chat.composer.stop": { "zh-CN": "停止", en: "Stop" },
  "chat.queue.failed": { "zh-CN": "未发出", en: "Not sent" },
  "chat.queue.retryItem": { "zh-CN": "重试 {item}", en: "Retry {item}" },
  "chat.queue.delete": { "zh-CN": "删除", en: "Delete" },
  "chat.queue.more": { "zh-CN": "更多", en: "More" },
  "chat.queue.moreItem": { "zh-CN": "更多操作 {item}", en: "More actions for {item}" },
  "chat.queue.deleteItem": { "zh-CN": "删除 {item}", en: "Delete {item}" },
  "chat.queue.sendNow": { "zh-CN": "立即发送", en: "Send now" },
  "chat.queue.sendNowItem": { "zh-CN": "立即发送 {item}", en: "Send now {item}" },
  "chat.queue.sendNowHint": {
    "zh-CN": "不等这一轮结束，现在就发给正在进行的任务",
    en: "Send to the running task without waiting for this turn to finish",
  },
  "chat.queue.rejected": {
    "zh-CN": "消息未发出，已保留在待发送列表。请检查后重试。",
    en: "Message not sent. Check the saved message in the queue before retrying.",
  },
  "chat.queue.selectionPending": {
    "zh-CN": "选择尚未应用。请先重置选择，再按会话当前设置操作。",
    en: "Your choices haven’t been applied. Reset them to use the current conversation settings.",
  },
  "chat.queue.resetSelection": { "zh-CN": "重置选择", en: "Reset choices" },
  "chat.queue.waitForConfig": {
    "zh-CN": "正在读取会话设置。草稿已保留，请稍后再发送。",
    en: "Loading conversation settings. Your draft is saved. Try sending again shortly.",
  },
  "chat.queue.preparing": { "zh-CN": "准备发送…", en: "Preparing…" },
  "chat.queue.unknown": { "zh-CN": "待确认", en: "Unconfirmed" },
  "chat.queue.configureFailed": {
    "zh-CN": "设置未生效，消息已保留。请确认设置后重试。",
    en: "Settings weren't applied. Your message is saved. Check your settings before retrying.",
  },
  "chat.questions.submittedSummary": {
    "zh-CN": "已提交 {count} 项回答，等待继续执行",
    en: "Submitted {count} answers, waiting to continue",
  },
  "chat.composer.pendingRequests": {
    "zh-CN": "待处理请求",
    en: "Pending requests",
  },
  "chat.draft.promptPrefix": {
    "zh-CN": "你想让我们在",
    en: "What should we build in",
  },
  "chat.draft.promptSuffix": {
    "zh-CN": "中构建什么？",
    en: "?",
  },
  "chat.draft.promptGeneric": {
    "zh-CN": "你想构建什么？",
    en: "What would you like to build?",
  },
  "chat.summary.currentConversation": {
    "zh-CN": "当前会话",
    en: "Current conversation",
  },
  "chat.summary.pendingDecisions": {
    "zh-CN": "待处理确认",
    en: "Pending confirmations",
  },
  "chat.summary.changedFiles": {
    "zh-CN": "本会话变更文件",
    en: "Changed files",
  },
  "chat.summary.turns": {
    "zh-CN": "对话轮次",
    en: "Conversation turns",
  },
  "chat.summary.showPinned": {
    "zh-CN": "显示置顶摘要 · {summary}",
    en: "Show pinned summary · {summary}",
  },
  "chat.find.residentScope": {
    "zh-CN": "仅搜索当前已加载历史",
    en: "Searching loaded history only",
  },
  "chat.find.residentScopeCapped": {
    "zh-CN": "仅搜索当前已加载历史 · 命中已达上限（{max}+）",
    en: "Searching loaded history only · match limit reached ({max}+)",
  },
  "chat.find.matchUnavailable": {
    "zh-CN": "该匹配所在历史已移出当前常驻窗口，暂不可定位。",
    en: "This match is outside the currently loaded history window.",
  },
  "chat.history.loadingInherited": {
    "zh-CN": "正在加载继承历史…",
    en: "Loading inherited history…",
  },
  "chat.history.inheritedFailed": {
    "zh-CN": "未能读取继承历史，当前对话内容不受影响，可点击重试。",
    en: "Couldn't load inherited history. Current messages are intact — try again.",
  },
  "chat.archived.readonlyNotice": {
    "zh-CN": "此任务已归档，历史只读。",
    en: "This task is archived. History is read-only.",
  },
  "chat.turn.pauseRequested": {
    "zh-CN": "已请求暂停，正在等待当前步骤结束",
    en: "Pause requested; waiting for the current step to finish",
  },
  "chat.turn.stopRequested": {
    "zh-CN": "已请求停止，正在等待当前步骤结束",
    en: "Stop requested; waiting for the current step to finish",
  },
  "chat.turn.earlierActivity": {
    "zh-CN": "早前消息与活动",
    en: "Earlier messages and activity",
  },
  "chat.turn.currentProgress": {
    "zh-CN": "本轮过程",
    en: "Turn activity",
  },
  "chat.turn.interruptedProgress": { "zh-CN": "执行过程", en: "Execution" },
  "chat.turn.completedProgress": {
    "zh-CN": "执行过程",
    en: "Completed activity",
  },
  "chat.turn.continuedProgress": {
    "zh-CN": "后续过程",
    en: "Continued activity",
  },
  "chat.turn.statusCompleted": {
    "zh-CN": "已完成",
    en: "Completed",
  },
  "chat.turn.statusInterrupted": {
    "zh-CN": "已停止",
    en: "Stopped",
  },
  "chat.turn.statusFailed": {
    "zh-CN": "本轮未完成。请先检查已有进度。",
    en: "This turn didn’t finish. Check your progress first.",
  },
  "chat.fork.label": {
    "zh-CN": "分支",
    en: "Branch",
  },
  "chat.fork.createFromTurn": {
    "zh-CN": "从此轮创建聊天分支",
    en: "Branch conversation from this turn",
  },
  "chat.composer.archivedPlaceholder": {
    "zh-CN": "已归档任务只读",
    en: "Archived task is read-only",
  },
  "chat.composer.goalPlaceholder": {
    "zh-CN": "描述目标，明确可衡量的结果",
    en: "Describe the goal with a measurable outcome",
  },
  "chat.composer.planPlaceholder": {
    "zh-CN": "描述任务，生成计划…",
    en: "Describe the task to build a plan…",
  },
  "chat.composer.viewWorkflowResult": {
    "zh-CN": "查看关联工作流结果",
    en: "View linked workflow result",
  },
  "chat.composer.annotationEmptyBlocksSend": {
    "zh-CN": "存在空白标注，请补充说明或删除后再发送。",
    en: "Fill in or remove empty annotations before sending.",
  },
  "chat.composer.annotationEditingBlocksSend": {
    "zh-CN": "请先完成或取消当前标注编辑后再发送。",
    en: "Finish or cancel the active annotation edit before sending.",
  },
  "chat.composer.annotationRequiredInline": {
    "zh-CN": "请填写标注说明，或点击右侧删除按钮移除。",
    en: "Add a note for this annotation, or remove it.",
  },
  "chat.composer.annotationEmptyCount": {
    "zh-CN": "{count} 条待补充",
    en: "{count, plural, one {# needs a note} other {# need notes}}",
  },
} as const;
