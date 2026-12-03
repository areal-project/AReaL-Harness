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
]);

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
 * 仅提取真实栈帧行中来自可信产品来源（areal-ui://app 或本机开发源）的相对产品路径：
 * 绝不扫描第 0 行错误消息文本，避免用户自由文本里的 `/src/...` 被误识别为栈帧泄漏。
 */
export function extractProductStackFrames(stack: unknown): ProductStackFrame[] {
  if (typeof stack !== "string" || !stack) return [];
  const frames: ProductStackFrame[] = [];
  for (const rawLine of stack.split("\n")) {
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
      frames: extractProductStackFrames(cause.stack),
    };
  }
  if (cause && typeof cause === "object") {
    const candidate = cause as { name?: unknown; code?: unknown; stack?: unknown };
    return {
      errorName: sanitizeErrorName(candidate.name),
      errorCode: sanitizeErrorCode(candidate.code),
      frames: extractProductStackFrames(candidate.stack),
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
    recordRendererError({
      source: "window-error",
      cause: event.error ?? {
        name: "Error",
        stack: event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : "",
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
