/**
 * 浏览器地址栏纯工具函数（对齐 Electron `browserAddress` / `displayHost`）：
 * - 仅在人类地址栏输入边界归一化裸域名与本地回环地址；
 * - 拒绝非 http(s) 协议、控制字符、空主机与 userinfo（`user:pass@host`）；
 * - 严禁用于管理页、聊天链接或特权回调。
 */
export function normalizeBrowserAddress(
  raw: string,
): { ok: true; url: string; origin: string } | { ok: false; reason: string } {
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, reason: "URL contains control characters" };
  }
  if (raw.length > 4096 || raw.includes("\\")) return { ok: false, reason: "Invalid URL" };
  const value = raw.trim().replace(/^:(?=\d+(?:[/?#]|$))/, "localhost:");
  if (!value) {
    return { ok: false, reason: "Enter a URL or domain" };
  }
  if (/\s/.test(value.split("/")[0])) {
    return { ok: false, reason: "Invalid URL" };
  }
  if (
    /^[a-z][\w+.-]*:/i.test(value) &&
    !/^https?:\/\//i.test(value) &&
    !/^(?:localhost|[a-z\d-]+(?:\.[a-z\d-]+)+):\d+(?:[/?#]|$)/i.test(value)
  ) {
    return { ok: false, reason: "Only http:// and https:// URLs are allowed" };
  }
  const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?:[:/?#]|$)/i.test(value);
  const candidate = /^https?:\/\//i.test(value) ? value : (local ? "http://" : "https://") + value;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: "Invalid URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "Only http:// and https:// URLs are allowed" };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: "URL must include a hostname" };
  }
  if (parsed.username || parsed.password || candidate.split("://")[1]?.split(/[/?#]/)[0]?.includes("@")) {
    return { ok: false, reason: "URLs with credentials are not allowed" };
  }
  return { ok: true, url: parsed.href, origin: parsed.origin };
}

/** 失焦时展示简洁主机名（去掉 `www.` 且绝不暴露查询串，对齐 Electron `displayHost`）。 */
export function displayBrowserHost(url?: string): string {
  if (!url || url === "about:blank") return "";
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}
