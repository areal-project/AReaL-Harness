import { openUrl } from "nsh";
import type { ModeASurfaceKind } from "../chat/types";
import { keyOf, type Target } from "../sidebar/index";

export type Surface = "bots" | "trajectory";
export type ManageSurface = ModeASurfaceKind;
export type ManageSurfaceTarget =
  | { surface: "settings" | "tasks" | "bots" }
  | { surface: "trajectory"; projectId: string; threadId: string; webProjectId?: string };

export type BoundSession = {
  origin: string;
  generation: string;
  connection: string;
  target: Target | null;
  webProjectId?: string;
};

const MODE_A_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** 解析并校验仅限本地回环 127.0.0.1:<port> 的 Host 源地址。 */
export function parseLoopbackOrigin(origin: string): { origin: string; boundPort: number } {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin);
  const boundPort = match ? Number(match[1]) : 0;
  if (!match || !Number.isSafeInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    throw Error("Invalid Host origin");
  }
  return { origin, boundPort };
}

/** 构造模式 A 独立管理窗允许导航的精确公开静态路径（trajectory 绑定规范 projectId 与 threadId）。 */
export function modeAEmbeddedUrl(boundPort: number, target: ManageSurfaceTarget): string {
  if (!Number.isSafeInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
    throw Error("Invalid Host port");
  }
  const base = `http://127.0.0.1:${boundPort}`;
  if (target.surface === "trajectory") {
    for (const id of [target.projectId, target.threadId]) {
      if (!id || id.length > 256 || !MODE_A_ID_PATTERN.test(id)) {
        throw Error("Invalid trajectory scope");
      }
    }
    return `${base}/trajectory?projectId=${target.projectId}&threadId=${target.threadId}`;
  }
  return `${base}/${target.surface}`;
}

/** 构造限域管理页查询 URL（仅用于路由/来源校验，严禁将管理页跳转至系统外部浏览器）。 */
export function surfaceUrl(kind: Surface, bound: BoundSession, current: BoundSession | null) {
  let origin: string;
  try {
    ({ origin } = parseLoopbackOrigin(bound.origin));
  } catch {
    throw Error("Session expired");
  }
  if (
    !current ||
    !bound.generation ||
    !bound.connection ||
    bound.generation !== current.generation ||
    bound.connection !== current.connection ||
    bound.origin !== current.origin ||
    bound.webProjectId !== current.webProjectId ||
    (bound.target
      ? !current.target || keyOf(bound.target) !== keyOf(current.target)
      : !!current.target)
  )
    throw Error("Session expired");
  const root = origin + "/?surface=";
  if (kind === "bots") return root + "bots";
  if (kind !== "trajectory" || !bound.target) throw Error("Select a conversation");
  const { threadId } = bound.target;
  const projectId = bound.webProjectId ?? bound.target.projectId;
  for (const id of [projectId, threadId]) {
    if (id.length > 256 || !/^[\w.:-]+$/.test(id) || id === "." || id === "..")
      throw Error("Invalid conversation");
  }
  return (
    root +
    "trajectory&projectId=" +
    encodeURIComponent(projectId) +
    "&threadId=" +
    encodeURIComponent(threadId)
  );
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
