/**
 * 浏览器导航白名单：只允许 http/https 与精确的 about:blank。
 * 不能放行任意 about:*。
 */
export function isAllowedBrowserUrl(rawUrl: string): boolean {
  if (rawUrl === "about:blank") return true;
  try {
    const u = new URL(rawUrl);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
