import { safeDiagnostic } from "../errors/errorCopy.js";
import type { Translate } from "../i18n/uiMessage.js";

export function botStatusText(t: Translate, status: string) {
  switch (status.toLowerCase()) {
    case "running":
      return t("bots.progressExtra.platformRunning");
    case "awaiting_reply":
      return t("bots.progressExtra.threadAwaitingReply");
    case "watching":
      return t("bots.progressExtra.threadGroupWatching");
    case "escalated":
      return t("bots.progressExtra.threadEscalated");
    case "replied":
      return t("bots.progressExtra.threadReplied");
    case "wait_gray_confirm":
    case "pending_approval":
      return t("bots.progressExtra.awaitingConfirmation");
    case "failed":
      return t("userState.task.failed");
    case "completed":
    case "closed":
    case "stopped":
      return t("userState.task.finished");
    default:
      return /^[a-z0-9_.-]+$/i.test(status) || !safeDiagnostic(status)
        ? t("errors.unknownStatus")
        : status;
  }
}

const DEFAULT_TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  web_search: "搜索相关资料",
  web_fetch: "阅读网页内容",
  read_file: "查阅相关资料",
  write_file: "整理并保存记录",
  run_shell: "执行操作",
  library_publish: "整理并存入资料库",
  task_dispatch_async: "安排后台任务",
  routine_upsert: "设定持续跟进计划",
  todo_update: "更新进度清单",
  memory_save: "记下你的偏好",
  ask_user: "整理选项",
  request_approval: "准备确认卡片",
  device_list: "查看已授权电脑与项目",
  device_codex_run: "在你的电脑上处理",
  device_codex_status: "查看电脑上的进展",
  device_codex_diff: "查看电脑上的改动",
  device_codex_steer: "调整电脑上的任务",
  device_codex_stop: "停止电脑上的任务",
  gateway_read_upload: "读取上传的附件",
};

// 由已登录网关动态下发的工具中文标签表，登出或切换账号时清空，不在开源源码中硬编码私有平台工具名。
let gatewayToolLabels: Readonly<Record<string, string>> = {};

export function setGatewayToolLabels(labels?: Record<string, string> | null): void {
  if (!labels || typeof labels !== "object") {
    gatewayToolLabels = {};
    return;
  }
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) {
    const key = k.trim().toLowerCase();
    const val = typeof v === "string" ? v.trim() : "";
    if (key && val) normalized[key] = val;
  }
  gatewayToolLabels = normalized;
}

function friendlyToolAction(
  toolName: string,
  customLabels?: Readonly<Record<string, string>>,
): string {
  const key = toolName.trim().toLowerCase();
  if (!key) return "处理中";
  const fromCustom = customLabels?.[key];
  if (fromCustom) return fromCustom;
  const fromGateway = gatewayToolLabels[key];
  if (fromGateway) return fromGateway;
  const mapped = DEFAULT_TOOL_ACTION_LABELS[key];
  if (mapped) return mapped;
  if (key.startsWith("device_")) return "在你的电脑上处理";
  return "处理相关操作";
}

function stripTechnicalSuffixes(text: string): string {
  return text
    .replace(/（[^）]*(?:Codex|codex|沙箱|sandboxd|运行时|保活|直连)[^）]*）/g, "")
    .replace(/\([^)]*(?:Codex|codex|沙箱|sandboxd|运行时|保活|直连)[^)]*\)/g, "")
    .trim();
}

/**
 * 将后端或运行时的活动/状态文案翻译为平静、面向用户的自然中文，避免暴露沙箱、Codex 或运行时黑话。
 */
export function humanizeBotActivity(
  raw?: string | null,
  phase?: string,
  customLabels?: Readonly<Record<string, string>>,
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";

  const lower = trimmed.toLowerCase();

  const gwToolMatch = trimmed.match(/^(?:正在)?调用网关工具\s+([A-Za-z0-9_.:-]+)/);
  if (gwToolMatch?.[1]) {
    return `正在${friendlyToolAction(gwToolMatch[1], customLabels)}…`;
  }

  const execToolMatch = trimmed.match(/^执行\s+([A-Za-z0-9_.:-]+)/);
  if (execToolMatch?.[1]) {
    return `正在${friendlyToolAction(execToolMatch[1], customLabels)}…`;
  }

  if (
    lower.includes("sandboxd") ||
    lower.includes("正在唤醒") ||
    trimmed.includes("连接云端沙箱") ||
    trimmed.includes("启动远程运行时")
  ) {
    return "正在准备中…";
  }

  if (
    trimmed.includes("正在启动") ||
    trimmed.includes("启动中") ||
    trimmed.includes("唤醒中") ||
    phase === "initializing"
  ) {
    return "正在准备中…";
  }

  if (trimmed.includes("后台直连保障") || trimmed.includes("远程环境暂时不可用")) {
    return "正在为你切换处理通道，你可以先忙别的";
  }

  if (trimmed.includes("工作环境已就绪")) {
    return "已就绪";
  }

  if (trimmed.includes("工作环境还在准备中")) {
    return "正在准备中…";
  }

  if (trimmed.includes("正在加载长期记忆") || trimmed.includes("回顾之前的记忆")) {
    return "正在回顾之前的记忆…";
  }

  if (
    trimmed.includes("Codex") ||
    trimmed.includes("codex") ||
    trimmed.includes("工作区") ||
    trimmed.includes("容器")
  ) {
    if (trimmed.includes("本机") || trimmed.includes("电脑")) {
      return "正在你的电脑上处理…";
    }
    return "正在思考并处理中…";
  }

  const cleaned = stripTechnicalSuffixes(trimmed)
    .replace(/云端沙箱/g, "后台")
    .replace(/沙箱/g, "后台")
    .replace(/运行时/g, "助手")
    .trim();

  return cleaned || "正在处理中…";
}

/**
 * 将折叠轨迹里的单步标签翻译为可读步骤，去掉底层命令路径与运行时术语。
 */
export function humanizeStepLabel(
  raw?: string | null,
  customLabels?: Readonly<Record<string, string>>,
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";

  const gwToolMatch = trimmed.match(/^(?:正在)?调用网关工具\s+([A-Za-z0-9_.:-]+)/);
  if (gwToolMatch?.[1]) {
    return friendlyToolAction(gwToolMatch[1], customLabels);
  }

  if (trimmed.startsWith("执行命令：")) {
    const cmd = trimmed.slice("执行命令：".length).trim();
    if (cmd.includes("curl") || cmd.includes("http")) return "请求外部数据";
    if (cmd.includes("python") || cmd.includes("node") || cmd.includes("sh "))
      return "运行脚本整理结果";
    if (cmd.includes("git ")) return "查看代码仓库变更";
    if (cmd.length > 48) return "执行后台命令";
    return `执行：${cmd}`;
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
