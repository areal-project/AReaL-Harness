export const timelineMessages = {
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
  "chat.timeline.continue": {
    "zh-CN": "继续执行",
    en: "Continue",
  },
  "chat.timeline.retry.showDetail": {
    "zh-CN": "查看报错",
    en: "View error",
  },
  "chat.timeline.retry.hideDetail": {
    "zh-CN": "收起报错",
    en: "Hide error",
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
    "zh-CN": "服务恢复时发现本轮没有终态记录，原始原因未记录。",
    en: "Service recovery found no terminal record for this turn. The original cause is unknown.",
  },
  "chat.timeline.interruption.other": {
    "zh-CN": "本轮已中断，未记录具体原因。",
    en: "This turn was interrupted. No specific cause was recorded.",
  },
  "chat.timeline.interruption.stop": {
    "zh-CN": "本轮已停止。",
    en: "This turn was stopped.",
  },
  "chat.timeline.interruption.managed": {
    "zh-CN": "执行控制器请求停止本轮。",
    en: "The execution controller requested a stop for this turn.",
  },
  "chat.timeline.interruption.goal": {
    "zh-CN": "目标暂停请求中断了本轮。",
    en: "A request to pause the goal interrupted this turn.",
  },
  "chat.timeline.interruption.drain": {
    "zh-CN": "服务正在排空，已按请求停止活动轮次。",
    en: "The service was draining and received a request to stop active turns.",
  },
  "chat.timeline.interruption.worker": {
    "zh-CN": "任务控制器请求停止此工作轮次。",
    en: "The task controller requested a stop for this worker turn.",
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
