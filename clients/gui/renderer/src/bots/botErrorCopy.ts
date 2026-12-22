import { safeDiagnostic } from "../errors/errorCopy.js";
/**
 * 三段式面向用户的报错格式化器（对齐 DESIGN.md UX Writing 铁律）：
 * 1. 发生了什么（自然语言，不暴露内部术语或堆栈）
 * 2. 数据是否安全
 * 3. 下一步怎么处理
 * 原始技术信息仅放入 detail 字段，供页面折叠展示。
 */
export interface UserErrorCopy {
  summary: string;
  guidance: string;
  detail?: string;
}

const RAW_TECH_RE =
  /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|HTTP\s*[45]\d\d|502|503|504|500|429|EOF|TLS|SSL|panic|stack|TypeError|ReferenceError|SyntaxError|Host command failed|RESYNC_REQUIRED|FORBIDDEN|UNAUTHORIZED|context deadline exceeded|deadline exceeded|rate limit)\b|https?:\/\/|:\d{2,5}\b|\b[A-Z]{3,}(?:_[A-Z]+)+\b/i;

export function formatUserError(
  rawInput: unknown,
  fallback?: { summary?: string; guidance?: string },
): UserErrorCopy {
  const raw =
    safeDiagnostic(
      (rawInput instanceof Error
        ? rawInput.message
        : typeof rawInput === "string"
          ? rawInput
          : rawInput == null
            ? ""
            : String(rawInput)
      ).trim(),
    ) ?? "";

  const lower = raw.toLowerCase();

  if (!raw) {
    return {
      summary: fallback?.summary ?? "操作暂时未能完成",
      guidance: fallback?.guidance ?? "已有内容未受影响，请稍后重试。",
    };
  }

  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid token") ||
    lower.includes("登录已过期") ||
    lower.includes("未登录")
  ) {
    return {
      summary: "登录状态已失效或账号凭据未通过验证",
      guidance: "已有数据安全保存在服务端，重新登录或检查连接凭据即可恢复。",
      detail: raw,
    };
  }

  if (lower.includes("403") || lower.includes("forbidden") || lower.includes("无权限")) {
    return {
      summary: "当前账号没有执行该操作的权限",
      guidance: "未产生任何修改，请确认授权范围或联系管理员。",
      detail: raw,
    };
  }

  if (
    lower.includes("econnrefused") ||
    lower.includes("network") ||
    lower.includes("fetch failed") ||
    lower.includes("connect") ||
    lower.includes("无法连接") ||
    lower.includes("connection refused") ||
    lower.includes("offline") ||
    lower.includes("断开")
  ) {
    return {
      summary: "暂时无法连接到服务",
      guidance: "你的输入与历史记录已保留，请检查网络或服务地址后重试。",
      detail: raw,
    };
  }

  if (
    lower.includes("deadline exceeded") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("超时")
  ) {
    return {
      summary: "本次处理时间较长已自动暂停",
      guidance: "已完成的内容已保留，回复「继续」或稍后重试即可接着推进。",
      detail: raw,
    };
  }

  if (
    lower.includes("rate limit") ||
    lower.includes("tpm") ||
    lower.includes("429") ||
    raw.includes("额度超限")
  ) {
    return {
      summary: "当前请求较密集，触发了短暂限流",
      guidance: "已有进展已保留，稍等片刻后回复「继续」即可接着处理。",
      detail: raw,
    };
  }

  if (
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("500")
  ) {
    return {
      summary: "服务端暂时繁忙",
      guidance: "你的操作与数据安全，请等待几秒后重试。",
      detail: raw,
    };
  }

  if (lower.includes("revoked") || lower.includes("撤销")) {
    return {
      summary: "当前设备授权已失效",
      guidance: "本地缓存不会影响电脑端文件，请重新配对设备。",
      detail: raw,
    };
  }

  if (!RAW_TECH_RE.test(raw) && raw.length <= 72 && /[\u4e00-\u9fff]/.test(raw)) {
    return {
      summary: raw,
      guidance: fallback?.guidance ?? "已有内容未受影响，请检查后重试。",
    };
  }

  return {
    summary: fallback?.summary ?? "操作未能完成",
    guidance: fallback?.guidance ?? "已有内容未受影响，请稍后重试；如需排查可展开技术详情。",
    detail: raw,
  };
}
