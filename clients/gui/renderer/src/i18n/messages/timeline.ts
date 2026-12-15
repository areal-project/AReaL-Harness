export const timelineMessages = {
  "chat.navigation.turn": { "zh-CN": "第 {number} 轮", en: "Turn {number}" },
  "chat.navigation.position": {
    "zh-CN": "第 {number} / {total} 轮",
    en: "Turn {number} of {total}",
  },
  "chat.navigation.continue": { "zh-CN": "继续第 {number} 轮", en: "Continue turn {number}" },
  "chat.navigation.resume": { "zh-CN": "继续之前的任务", en: "Continue previous work" },
  "chat.navigation.running": { "zh-CN": "正在执行…", en: "Running…" },
  "chat.navigation.failed": { "zh-CN": "本轮执行失败", en: "Turn failed" },
  "chat.navigation.stopped": { "zh-CN": "本轮已停止", en: "Turn stopped" },
  "chat.navigation.noReply": { "zh-CN": "暂无助手回复", en: "No reply yet" },
  "chat.timeline.messageTime": { "zh-CN": "消息时间 {time}", en: "Message time {time}" },
  "chat.timeline.modelChange": {
    "zh-CN": "模型 {from} → {to}，下轮生效",
    en: "Model {from} → {to}, effective next turn",
  },
  "chat.timeline.retry.waiting": {
    "zh-CN": "正在等待重试，已尝试 {attempts} 次。",
    en: "Waiting to retry after {attempts} attempts.",
  },
  "chat.timeline.retry.retrying": {
    "zh-CN": "正在重试，当前第 {attempts} 次尝试。",
    en: "Retrying, attempt {attempts}.",
  },
  "chat.timeline.retry.attempts": { "zh-CN": "共尝试 {attempts} 次", en: "{attempts} attempts" },
  "chat.timeline.retry.recovered.label": { "zh-CN": "重试后已恢复", en: "Recovered after retry" },
  "chat.timeline.retry.exhausted.label": { "zh-CN": "回复未完成", en: "Reply incomplete" },
  "chat.timeline.retry.stopped.label": { "zh-CN": "重试已停止", en: "Retry stopped" },
  "chat.timeline.retry.recovered": {
    "zh-CN": "模型请求已恢复，共尝试 {attempts} 次。",
    en: "Model request recovered after {attempts} attempts.",
  },
  "chat.timeline.retry.exhausted": {
    "zh-CN": "自动重试未成功，共尝试 {attempts} 次。",
    en: "Automatic retry failed after {attempts} attempts.",
  },
  "chat.timeline.retry.stopped": {
    "zh-CN": "重试已停止，共尝试 {attempts} 次。",
    en: "Retry stopped after {attempts} attempts.",
  },
  "chat.timeline.retry.delay": {
    "zh-CN": "计划等待 {seconds} 秒。",
    en: "Scheduled wait {seconds} seconds.",
  },
  "chat.timeline.retry.showDetail": {
    "zh-CN": "查看报错",
    en: "View error",
  },
  "chat.timeline.retry.hideDetail": {
    "zh-CN": "收起报错",
    en: "Hide error",
  },
  "chat.timeline.resumed": {
    "zh-CN": "{reason} · 随后已继续",
    en: "{reason} · Resumed later",
  },
  "chat.timeline.failure.model": {
    "zh-CN": "模型未能完成回复。请先查看进度，再决定是否继续。",
    en: "The model couldn't finish its reply. Check your progress before continuing.",
  },
  "chat.timeline.failure.timeout": {
    "zh-CN": "等待模型回复超时。请先查看进度，稍后再试。",
    en: "The model took too long to respond. Check progress before trying again.",
  },
  "chat.timeline.failure.context": {
    "zh-CN": "对话超出了模型能处理的长度。请精简内容或新建会话。",
    en: "This conversation is too long for the model. Shorten it or start a new chat.",
  },
  "chat.timeline.failure.output": {
    "zh-CN": "回复已达到长度上限。可以分几次提问。",
    en: "The reply reached its length limit. Try asking in smaller parts.",
  },
  "chat.timeline.failure.image": {
    "zh-CN": "模型未能处理消息。请检查模型是否支持图片，或移除图片后再试。",
    en: "The model couldn't process the message. Check image support or remove the image and try again.",
  },
  "chat.timeline.failure.effort": {
    "zh-CN": "模型不支持当前思考强度。请在模型菜单中选择其他强度。",
    en: "The model doesn't support this reasoning effort. Choose another level in the model menu.",
  },
  "chat.timeline.failure.steps": {
    "zh-CN": "已达到执行步数上限。请查看进度，分步处理剩余任务。",
    en: "The step limit was reached. Check progress and break up the remaining work.",
  },
  "chat.timeline.failure.duration": {
    "zh-CN": "已达到执行时间上限。请查看进度，分步处理剩余任务。",
    en: "The time limit was reached. Check progress and break up the remaining work.",
  },
  "chat.timeline.failure.hide": {
    "zh-CN": "收起详情",
    en: "Hide details",
  },
  "chat.trace.model": {
    "zh-CN": "请求模型",
    en: "Model request",
  },
  "chat.trace.compaction": {
    "zh-CN": "整理上下文",
    en: "Compacting context",
  },
  "chat.trace.capacityWait": {
    "zh-CN": "排队等待模型",
    en: "Waiting for model slot",
  },
  "chat.timeline.interruption.userPause": {
    "zh-CN": "本轮执行已暂停",
    en: "This turn was paused",
  },
  "chat.timeline.interruption.coreRecovery": {
    "zh-CN": "服务恢复后，无法确认上次执行结果。请先检查进度。",
    en: "After recovery, the last result is still unknown. Check your progress first.",
  },
  "chat.timeline.interruption.other": {
    "zh-CN": "本轮已中断，原因不明。",
    en: "This turn was interrupted. No specific cause was recorded.",
  },
  "chat.timeline.interruption.stop": {
    "zh-CN": "本轮已停止。",
    en: "This turn was stopped.",
  },
  "chat.timeline.interruption.managed": {
    "zh-CN": "系统请求停止，本轮已结束。",
    en: "The system requested a stop, so this turn ended.",
  },
  "chat.timeline.interruption.goal": {
    "zh-CN": "目标暂停请求中断了本轮。",
    en: "A request to pause the goal interrupted this turn.",
  },
  "chat.timeline.interruption.drain": {
    "zh-CN": "服务暂停接收任务，本轮已停止",
    en: "This turn stopped while the service was winding down",
  },
  "chat.timeline.interruption.worker": {
    "zh-CN": "任务请求停止，本轮已结束。",
    en: "The task requested a stop, so this turn ended.",
  },
  "chat.timeline.interruption.side": {
    "zh-CN": "关闭侧边聊天的请求中断了本轮。",
    en: "A request to close the side conversation interrupted this turn.",
  },
  "chat.timeline.interruption.approval": {
    "zh-CN": "定时任务的审批已过期，本轮已停止。",
    en: "The scheduled task’s approval expired and the turn stopped.",
  },
  "chat.timeline.interruption.parent": {
    "zh-CN": "本轮停止时，上一级任务的取消请求已生效。",
    en: "A cancellation request for the parent task was active when this turn stopped.",
  },
  "chat.timeline.interruption.persist": {
    "zh-CN": "停止请求未能保存，本轮执行已停止。",
    en: "The stop request could not be saved. Execution stopped.",
  },
  "chat.timeline.interruption.shutdown": {
    "zh-CN": "本轮停止时，执行服务正在关闭。",
    en: "The service was shutting down when this turn stopped.",
  },
  "chat.timeline.interruption.toolUnknown": {
    "zh-CN": "无法确认工具操作的结果。请先检查工作区，再决定是否继续。",
    en: "The tool outcome is unknown. Check the workspace before continuing.",
  },
  "chat.timeline.interruption.processUnknown": {
    "zh-CN": "无法确认进程是否已结束。请先检查进程及其影响，再决定是否继续。",
    en: "The process outcome is unknown. Check the process and its effects before continuing.",
  },
  "chat.timeline.interruption.hookUnknown": {
    "zh-CN": "扩展钩子的结果未确认。继续前请检查它可能产生的更改。",
    en: "The hook outcome is unknown. Check the changes it may have made before continuing.",
  },
  "chat.timeline.interruption.cleanup": {
    "zh-CN": "还有执行结果或清理状态未确认。重试前请检查进程和工作区。",
    en: "Some execution results or resource cleanup could not be confirmed either. Check the processes and workspace before retrying.",
  },
} as const;
