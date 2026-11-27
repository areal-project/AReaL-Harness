const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  web_search: "搜索相关资料",
  web_fetch: "阅读网页内容",
  ant_ding_discover: "查看蚂蚁钉可用能力",
  ant_ding_call: "处理蚂蚁钉信息",
  read_file: "查阅相关资料",
  write_file: "整理并保存记录",
  run_shell: "执行操作",
  library_publish: "整理并存入资料库",
  task_dispatch_async: "安排后台任务",
  routine_upsert: "设定持续跟进计划",
  todo_update: "更新进度清单",
  memory_save: "记下你的偏好",
  ask_user: "整理选项",
  dingtalk_query: "查询个人钉钉对话",
  dingtalk_watch: "更新钉钉群聊动态关注",
  dingtalk_read_history: "查看近期钉钉对话",
  dingtalk_list_groups: "检索钉钉群聊",
  dingtalk_read_group: "阅读钉钉群消息",
  dingtalk_watch_group: "开启群聊动态关注",
  dingtalk_unwatch_group: "取消群聊动态关注",
  request_approval: "准备确认卡片",
  prepare_dingtalk_message: "准备钉钉消息确认卡",
  device_list: "查看已授权电脑与项目",
  device_codex_run: "在你的电脑上处理",
  device_codex_status: "查看电脑上的进展",
  device_codex_diff: "查看电脑上的改动",
  device_codex_steer: "调整电脑上的任务",
  device_codex_stop: "停止电脑上的任务",
  prepare_antcode_pr: "整理合并请求确认卡",
  gateway_read_upload: "读取上传的附件",
  jiuzhou_deploy_list: "查询九州发布单",
  jiuzhou_deploy_status: "查看九州发布进度",
  jiuzhou_deploy_create: "准备九州发布单",
  jiuzhou_deploy_start: "准备触发九州发布",
};

function friendlyToolAction(toolName: string): string {
  const key = toolName.trim().toLowerCase();
  if (!key) return "处理中";
  const mapped = TOOL_ACTION_LABELS[key];
  if (mapped) return mapped;
  if (key.startsWith("antcode_")) return "处理代码仓库";
  if (key.startsWith("arena_")) return "处理评测任务";
  if (key.startsWith("jiuzhou_")) return "处理九州发布";
  if (key.startsWith("device_")) return "在你的电脑上处理";
  if (key.startsWith("dingtalk_") || key.startsWith("ant_ding")) return "处理蚂蚁钉信息";
  return "处理相关操作";
}

function stripTechnicalSuffixes(text: string): string {
  return text
    .replace(/（[^）]*(?:Codex|codex|沙箱|sandboxd|Arena|运行时|保活|直连)[^）]*）/g, "")
    .replace(/\([^)]*(?:Codex|codex|沙箱|sandboxd|Arena|运行时|保活|直连)[^)]*\)/g, "")
    .trim();
}

/**
 * 将后端或运行时的活动/状态文案翻译为平静、面向用户的自然中文，避免暴露沙箱、Codex 或运行时黑话。
 */
export function humanizeBotActivity(raw?: string | null, phase?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";

  const lower = trimmed.toLowerCase();

  const gwToolMatch = trimmed.match(/^(?:正在)?调用网关工具\s+([A-Za-z0-9_.:-]+)/);
  if (gwToolMatch?.[1]) {
    return `正在${friendlyToolAction(gwToolMatch[1])}…`;
  }
  const rawCallMatch = trimmed.match(/^正在调用\s+([a-z0-9_.:-]+)…?$/i);
  if (rawCallMatch?.[1]) {
    return `正在${friendlyToolAction(rawCallMatch[1])}…`;
  }

  if (
    lower.includes("pa-sandboxd") ||
    lower.includes("sandboxd") ||
    trimmed.includes("连接云端沙箱") ||
    trimmed.includes("打开专属电脑")
  ) {
    return "正在准备中…";
  }
  if (trimmed.includes("云端沙箱处理") || trimmed.includes("沙箱中处理")) {
    return "正在思考并处理中…";
  }
  if (trimmed.includes("云端沙箱执行命令") || trimmed === "在沙箱执行命令") {
    return "正在执行操作…";
  }
  if (trimmed.includes("云端工作区更新文件") || trimmed === "更新工作区文件") {
    return "正在整理文件…";
  }
  if (trimmed.includes("云端模型连接异常")) {
    return trimmed.replace("云端模型连接异常", "网络波动");
  }
  if (trimmed.includes("专属电脑暂时没启动起来") || trimmed.includes("后台直连保障")) {
    return "在线待命，可直接发消息";
  }
  if (trimmed.includes("专属电脑已就绪")) {
    return "在线待命，发消息即可开始";
  }
  if (trimmed.includes("专属电脑还在准备中")) {
    return "还在准备中，你可以先忙别的，好了我直接继续并通知你";
  }
  if (trimmed.includes("已智能休眠") || trimmed.includes("已休眠")) {
    return "待命中，发消息即响应";
  }
  if (trimmed.includes("外部 Webhook 事件")) {
    return "正在处理外部触发的事件…";
  }
  if (trimmed.includes("0-Token 群聊增量监控")) {
    return "正在开启群聊动态关注…";
  }

  const cleaned = stripTechnicalSuffixes(trimmed)
    .replace(/委派本机\s*Codex\s*执行/gi, "在你的电脑上开始处理")
    .replace(/读取本机\s*Codex\s*状态/gi, "查看电脑上的进展")
    .replace(/更新本机\s*Codex\s*任务/gi, "调整电脑上的任务")
    .replace(/正在启动\s*Codex/gi, "正在连接电脑")
    .replace(/Codex\s*已开始执行/gi, "已开始处理")
    .replace(/Codex\s*正在处理/gi, "正在处理")
    .replace(/本机\s*Codex\s*继续执行中/gi, "电脑继续处理中")
    .replace(/本机\s*Codex/gi, "你的电脑")
    .replace(/云端沙箱/g, "后台")
    .replace(/沙箱/g, "后台")
    .replace(/云端工作区/g, "文件")
    .replace(/工作区文件/g, "相关资料")
    .replace(/工作区记录/g, "记录")
    .replace(/专属云端电脑/g, "助手")
    .replace(/专属电脑/g, "助手")
    .trim();

  if (!cleaned) {
    if (phase === "initializing") return "正在准备中…";
    if (phase === "searching") return "正在查找资料…";
    return "正在处理中…";
  }
  return cleaned;
}

/**
 * 将折叠步骤列表里的后端操作标签转换为用户可理解的自然语言。
 */
export function humanizeStepLabel(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";

  const gwToolMatch = trimmed.match(/^调用网关工具\s+([A-Za-z0-9_.:-]+)/);
  if (gwToolMatch?.[1]) {
    return friendlyToolAction(gwToolMatch[1]);
  }
  if (trimmed === "在沙箱执行命令") return "执行操作";
  if (trimmed === "云端工作区更新文件" || trimmed === "更新工作区文件") return "更新文件";
  if (trimmed.startsWith("云端沙箱执行：")) {
    return `执行操作：${trimmed.slice("云端沙箱执行：".length)}`;
  }
  if (trimmed.startsWith("执行命令：")) {
    return `执行操作：${trimmed.slice("执行命令：".length)}`;
  }

  return stripTechnicalSuffixes(trimmed)
    .replace(/·\s*Codex\s*已完成/gi, "· 已完成处理")
    .replace(/本机\s*Codex\s*调用失败/gi, "电脑任务调用失败")
    .replace(/已查看本机\s*Codex\s*任务进度/gi, "已查看电脑任务进度")
    .replace(/已查看近期本机\s*Codex\s*任务/gi, "已查看近期电脑任务")
    .replace(/已向本机\s*Codex\s*追加指令/gi, "已向电脑任务补充说明")
    .replace(/已停止本机\s*Codex\s*任务/gi, "已停止电脑任务")
    .replace(/本机\s*Codex/gi, "你的电脑")
    .replace(/云端沙箱/g, "后台")
    .replace(/沙箱/g, "后台")
    .replace(/云端工作区/g, "文件")
    .replace(/工作区/g, "资料")
    .trim();
}

/**
 * 将轮次级错误消息（超时、限流或瞬时服务波动）翻译为带进度保留说明与继续指引的温和文案。
 */
export function humanizeErrorMessage(raw?: string | null, completedSteps = 0): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return "这次处理暂时中断，已有内容未受影响。回复「继续」即可重试。";
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("deadline exceeded") ||
    lower.includes("timed out") ||
    lower.includes("timeout")
  ) {
    if (completedSteps > 0) {
      return `这次处理时间较长已自动暂停（已完成 ${completedSteps} 步操作，当前进展已保留）。回复「继续」即可接着推进，或把范围缩小一点让我更快交付。`;
    }
    return "这次等待时间较长已自动暂停，已有内容未受影响。回复「继续」即可接着推进。";
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("tpm") ||
    lower.includes("429") ||
    trimmed.includes("额度超限")
  ) {
    return "当前请求较密集，触发了短暂限流，已有进展已保留。稍等片刻后回复「继续」即可接着处理。";
  }
  if (
    lower.includes("sandboxd") ||
    lower.includes("arena") ||
    lower.includes("codex") ||
    lower.includes("http 4") ||
    lower.includes("http 5") ||
    lower.includes("eof") ||
    lower.includes("lost contact")
  ) {
    return "刚才服务出现短暂波动，已有进展已保留。回复「继续」即可接着处理。";
  }
  return trimmed;
}

/**
 * 当任务持续时间超过 12 秒时提供平和安抚提示，让用户知道可随时切换页面。
 */
export function formatAssistantWaitHint(elapsedSec: number): string {
  if (elapsedSec < 12) return "";
  if (elapsedSec < 60) {
    return `已进行 ${elapsedSec} 秒 · 可随时离开，完成后通知你`;
  }
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  const dur = secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  return `正在持续处理（已 ${dur}）· 可先忙别的，好了会自动发消息给你`;
}
