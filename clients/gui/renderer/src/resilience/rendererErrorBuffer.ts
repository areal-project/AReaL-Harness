/**
 * 前端脱敏异常环形缓冲（仅保留结构化字段与可识别的产品源码栈帧，不保存自由文本错误消息或用户路径）。
 */

export type RendererErrorSource =
  | "window-error"
  | "unhandled-rejection"
  | "error-boundary"
  | "storage"
  | "bootstrap"
  | "session-observation";

export type ErrorBoundaryLevel = "root" | "panel" | "item" | "editor";

export interface ProductStackFrame {
  file: string;
  line?: number;
  column?: number;
  fn?: string;
}

export interface RendererErrorRecord {
  id: string;
  at: string;
  source: RendererErrorSource;
  level?: ErrorBoundaryLevel;
  scope?: string;
  errorName: string;
  errorCode?: string;
  frames: ProductStackFrame[];
}

type ErrorSink = (record: RendererErrorRecord) => void;

const MAX_RECORDS = 50;
const MAX_FRAMES = 8;
const ALLOWED_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "QuotaExceededError",
  "SecurityError",
  "DOMException",
  "ChunkLoadError",
  "AbortError",
  "NetworkError",
]);

const records: RendererErrorRecord[] = [];
const sinks = new Set<ErrorSink>();
let installed = false;

const ALLOWED_ERROR_CODES = new Set([
  "STORAGE_QUOTA_EXCEEDED",
  "STORAGE_UNAVAILABLE",
  "STORAGE_JSON_CORRUPT",
  "SUBMISSION_IDENTITY_INVALID",
  "SUBMISSION_IDENTITY_CORRUPT",
  "SESSION_OBSERVATION_INVALID",
  "NATIVE_STATE_INVALID",
  "PRELOAD_ERROR",
  "DID_FAIL_LOAD",
  "STARTUP_PRESENT_TIMEOUT",
  "STARTUP_LOAD_FAILED",
  "RENDERER_CRASH_LOOP",
  "RENDERER_GONE_RELOAD_FAILED",
  "CHUNK_LOAD_FAILED",
  "BOOTSTRAP_FAILED",
  "OFFLINE",
  "REMOTE_WORKBENCH_MOUNT_FAILED",
  "RESIZE_OBSERVER_LOOP",
  "BROWSER_OPEN_SLOW",
  "BROWSER_OPEN_FAILED",
]);

const RESIZE_OBSERVER_LOOP_RE =
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/i;
const RESIZE_OBSERVER_DEDUPE_MS = 5_000;
let lastResizeObserverLoopAt = 0;

function sanitizeErrorName(value: unknown): string {
  if (typeof value !== "string") return "Error";
  return ALLOWED_ERROR_NAMES.has(value) ? value : "Error";
}

function sanitizeErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return ALLOWED_ERROR_CODES.has(value) ? value : undefined;
}

function sanitizeFunctionName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^Object\./, "");
  return /^[A-Za-z0-9_$.<>-]{1,80}$/.test(trimmed) ? trimmed : undefined;
}

const TRUSTED_ORIGIN =
  "(?:areal-ui:\\/\\/app|https?:\\/\\/(?:127\\.0\\.0\\.1|localhost)(?::\\d+)?)";
const PRODUCT_PATH =
  "((?:assets\\/|src\\/|remote-web\\/|packages\\/|app\\/)[^:?\\s)#]+):(\\d+)(?::(\\d+))?";
const V8_FRAME_RE = new RegExp(
  `^at\\s+(?:([^\\s(]+)\\s+\\()?${TRUSTED_ORIGIN}\\/${PRODUCT_PATH}\\)?$`,
);
const WEBKIT_FRAME_RE = new RegExp(`^([^\\s@]*?)@${TRUSTED_ORIGIN}\\/${PRODUCT_PATH}$`);

/**
 * 剥离 `Error.stack` 开头的完整消息头（包含多行 `error.message` 内的换行），
 * 防止攻击性或私有文件名的多行错误消息伪装成 `at ...` 栈帧进入诊断摘要。
 */
function stripStackMessageHeader(stack: string, message?: unknown, name?: unknown): string {
  if (typeof message === "string" && message.length > 0) {
    const rawName = typeof name === "string" && name ? name : "Error";
    const prefixes = [
      `${rawName}: ${message}\n`,
      `${rawName}: ${message}`,
      `${message}\n`,
      message,
    ];
    for (const prefix of prefixes) {
      if (stack.startsWith(prefix)) {
        return stack.slice(prefix.length);
      }
    }
    // 部分引擎仅在首行拼装 `Name: firstLine`，随后保留其余消息行；按实际消息行数跳过头部。
    const messageLineCount = message.split("\n").length;
    const lines = stack.split("\n");
    if (lines.length > messageLineCount) {
      return lines.slice(messageLineCount).join("\n");
    }
    return "";
  }
  const lines = stack.split("\n");
  // 未提供 message 时也至少跳过第 0 行错误头（除非首行本身已是栈帧，如 componentStack）。
  if (
    lines.length > 0 &&
    !V8_FRAME_RE.test(lines[0].trim()) &&
    !WEBKIT_FRAME_RE.test(lines[0].trim())
  ) {
    return lines.slice(1).join("\n");
  }
  return stack;
}

/**
 * 仅提取真实栈帧行中来自可信产品来源（areal-ui://app 或本机开发源）的相对产品路径：
 * 先剥离完整多行错误消息头，绝不让消息文本中的 `/src/...` 泄漏到诊断帧。
 */
export function extractProductStackFrames(
  stack: unknown,
  message?: unknown,
  name?: unknown,
): ProductStackFrame[] {
  if (typeof stack !== "string" || !stack) return [];
  const body = stripStackMessageHeader(stack, message, name);
  if (!body) return [];
  const frames: ProductStackFrame[] = [];
  for (const rawLine of body.split("\n")) {
    if (frames.length >= MAX_FRAMES) break;
    const line = rawLine.trim();
    if (!line) continue;
    const match = V8_FRAME_RE.exec(line) ?? WEBKIT_FRAME_RE.exec(line);
    if (!match) continue;
    const [, fn, file, lineNum, colNum] = match;
    if (!file || file.includes("..")) continue;
    frames.push({
      file: file.slice(0, 160),
      line: Number.parseInt(lineNum, 10) || undefined,
      column: colNum ? Number.parseInt(colNum, 10) || undefined : undefined,
      fn: sanitizeFunctionName(fn),
    });
  }
  return frames;
}

export function extractErrorMeta(cause: unknown): {
  errorName: string;
  errorCode?: string;
  frames: ProductStackFrame[];
} {
  if (cause instanceof Error) {
    const withCode = cause as Error & { code?: unknown };
    return {
      errorName: sanitizeErrorName(cause.name),
      errorCode: sanitizeErrorCode(withCode.code),
      frames: extractProductStackFrames(
        cause.stack,
        cause.message, // raw-error-ok: 仅用于从 stack 头部剥离多行错误消息，绝不渲染或导出
        cause.name,
      ),
    };
  }
  if (cause && typeof cause === "object") {
    const candidate = cause as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    // 非 Error 对象的无消息头保守处理：只有在明确提供可信栈结构时才提取。
    return {
      errorName: sanitizeErrorName(candidate.name),
      errorCode: sanitizeErrorCode(candidate.code),
      frames:
        typeof candidate.stack === "string"
          ? extractProductStackFrames(candidate.stack, candidate.message, candidate.name)
          : [],
    };
  }
  return { errorName: "Error", frames: [] };
}

export function recordRendererError(input: {
  source: RendererErrorSource;
  level?: ErrorBoundaryLevel;
  scope?: string;
  cause?: unknown;
  errorCode?: string;
  componentStack?: string;
}): RendererErrorRecord {
  const meta = extractErrorMeta(input.cause);
  const componentFrames = extractProductStackFrames(input.componentStack);
  const frames = [...meta.frames, ...componentFrames].slice(0, MAX_FRAMES);
  const record: RendererErrorRecord = {
    id:
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `err-${Date.now()}-${records.length}`,
    at: new Date().toISOString(),
    source: input.source,
    ...(input.level ? { level: input.level } : {}),
    ...(input.scope && /^[A-Za-z0-9_.:-]{1,64}$/.test(input.scope) ? { scope: input.scope } : {}),
    errorName: meta.errorName,
    ...((input.errorCode ?? meta.errorCode)
      ? { errorCode: input.errorCode ?? meta.errorCode }
      : {}),
    frames,
  };
  records.push(record);
  if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
  for (const sink of sinks) {
    try {
      sink(record);
    } catch {
      // 诊断下沉失败绝不能反向打崩调用方。
    }
  }
  return record;
}

export function getRendererErrorRecords(): readonly RendererErrorRecord[] {
  return [...records];
}

export function clearRendererErrorRecords(): void {
  records.length = 0;
  lastResizeObserverLoopAt = 0;
}

export function subscribeRendererErrors(sink: ErrorSink): () => void {
  sinks.add(sink);
  return () => {
    sinks.delete(sink);
  };
}

export function formatRedactedDiagnosticSummary(extra?: Record<string, string | number | boolean>) {
  const payload = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    ...(extra ? { context: extra } : {}),
    recentErrors: records.slice(-15),
  };
  return JSON.stringify(payload, null, 2);
}

/** 安装窗口级全局错误监听，确保未捕获异常与 Promise 拒绝进入黑匣子。 */
export function installGlobalRendererErrorCapture(): () => void {
  if (installed || typeof window === "undefined") return () => {};
  installed = true;
  const onError = (event: ErrorEvent) => {
    const rawMessage = typeof event.message === "string" ? event.message : ""; // raw-error-ok: 仅匹配静态浏览器 ResizeObserver 告警，不渲染也不导出自由文本
    const isResizeObserverLoop = !event.error && RESIZE_OBSERVER_LOOP_RE.test(rawMessage.trim());
    if (isResizeObserverLoop) {
      const now = Date.now();
      // 同运行期连续布局帧内的 ResizeObserver 良性告警合并节流，防止刷爆黑匣子挤掉真实崩溃。
      if (now - lastResizeObserverLoopAt < RESIZE_OBSERVER_DEDUPE_MS) return;
      lastResizeObserverLoopAt = now;
      recordRendererError({
        source: "window-error",
        errorCode: "RESIZE_OBSERVER_LOOP",
        cause: { name: "Error" },
      });
      return;
    }
    const syntheticStack = event.filename
      ? `Error\n    at ${event.filename}:${event.lineno}:${event.colno}`
      : "";
    recordRendererError({
      source: "window-error",
      cause: event.error ?? {
        name: "Error",
        stack: syntheticStack,
      },
    });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    recordRendererError({
      source: "unhandled-rejection",
      cause: event.reason,
    });
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    installed = false;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
