import { openUrl } from "nsh";

/** 解析并校验仅限本地回环 127.0.0.1:<port> 的 Host 源地址。 */
export function parseLoopbackOrigin(origin: string): { origin: string; boundPort: number } {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
  const boundPort = match ? Number(match[1]) : 0;
  if (!match || !Number.isSafeInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    throw Error("Invalid Host origin");
  }
  return { origin, boundPort };
}

export type HttpUrlValidationResult =
  | { ok: true; url: string; origin: string }
  | { ok: false; reason: string };

/** 严格校验仅允许 http:/https: 且无控制字符与空主机的 URL。 */
export function validateHttpUrl(raw: string): HttpUrlValidationResult {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw !== raw.trim()) {
    return { ok: false, reason: "Invalid URL format" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "Invalid URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Only http:// and https:// URLs are allowed" };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: "URL must include a hostname" };
  }
  return { ok: true, url: parsed.href, origin: parsed.origin };
}

const externalUrlAttemptListeners = new Set<(url: string) => void>();

/** 订阅所有经 openExternalUrl 发起的系统外跳尝试（供零外跳测试显式断言调用次数为 0）。 */
export function onExternalUrlAttempt(listener: (url: string) => void): () => void {
  externalUrlAttemptListeners.add(listener);
  return () => {
    externalUrlAttemptListeners.delete(listener);
  };
}

/** 安全打开外部 HTTP/HTTPS 链接，拒绝控制字符、空主机与其余协议并反馈明确失败结果。 */
export async function openExternalUrl(
  url: string,
  opener: (target: string) => Promise<{ opened: boolean }> = openUrl,
): Promise<boolean> {
  for (const listener of externalUrlAttemptListeners) {
    listener(url);
  }
  const checked = validateHttpUrl(url);
  if (!checked.ok) return false;
  try {
    const result = await opener(checked.url);
    return result.opened;
  } catch {
    return false;
  }
}
