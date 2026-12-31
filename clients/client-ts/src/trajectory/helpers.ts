import type { TraceData as Data } from "./entries.ts";
import type { TrajectoryEntry } from "./entries.ts";
import type { TraceNode } from "./inspection.ts";

export type TraceStatusTone = "neutral" | "info" | "success" | "warning" | "danger";

export function traceStatusTone(status?: string): TraceStatusTone {
  switch (status) {
    case "inProgress":
    case "running":
      return "info";
    case "completed":
    case "succeeded":
      return "success";
    case "failed":
      return "danger";
    case "interrupted":
    case "unknown":
      return "warning";
    default:
      return "neutral";
  }
}

/** 超过 1 分钟的耗时自动换算为分/小时，避免出现“2,166.3秒”这类难以心算的数字。 */
export function formatTraceDuration(
  ms: number | undefined,
  locale: string,
  unrecordedLabel: string,
): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return unrecordedLabel;
  const totalSeconds = ms / 1000;
  const isZh = locale.toLocaleLowerCase().startsWith("zh");
  if (totalSeconds < 60) {
    // QuickJS builds without Intl still display localized seconds.
    if (typeof Intl === "undefined" || !Intl.NumberFormat) {
      const seconds = Number(totalSeconds.toFixed(totalSeconds < 10 ? 1 : 0));
      return isZh ? seconds + " 秒" : seconds + "s";
    }
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "second",
      maximumFractionDigits: totalSeconds < 10 ? 1 : 0,
    }).format(totalSeconds);
  }
  const roundedSeconds = Math.round(totalSeconds);
  const hours = Math.floor(roundedSeconds / 3600);
  const minutes = Math.floor((roundedSeconds % 3600) / 60);
  const seconds = roundedSeconds % 60;
  if (hours > 0) {
    if (isZh) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (isZh) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function dateParts(ms?: number | null) {
  if (ms == null || !Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return undefined;
  const p2 = (v: number) => String(v).padStart(2, "0");
  return {
    d,
    p2,
    ymd: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
    hms: `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
    millis: `.${String(d.getMilliseconds()).padStart(3, "0")}`,
  };
}

/** 格式化为带本地时区偏移的 RFC3339 毫秒时间戳（如 2026-12-07T16:42:05.123+08:00），缺失值绝不伪造。 */
export function formatTraceIsoTimestamp(ms?: number | null): string | undefined {
  const p = dateParts(ms);
  if (!p) return undefined;
  const offsetMinutes = -p.d.getTimezoneOffset();
  const absOffset = Math.abs(offsetMinutes);
  return `${p.ymd}T${p.hms}${p.millis}${offsetMinutes >= 0 ? "+" : "-"}${p.p2(Math.floor(absOffset / 60))}:${p.p2(absOffset % 60)}`;
}

/** 格式化为本地精确日期与毫秒时间（YYYY-MM-DD HH:mm:ss.SSS）。 */
export function formatTraceExactTime(ms?: number | null): string | undefined {
  const p = dateParts(ms);
  return p ? `${p.ymd} ${p.hms}${p.millis}` : undefined;
}

/** 格式化为紧凑时钟时间（HH:mm:ss 与 .SSS 分离，便于窄屏自适应）。 */
export function formatTraceClockParts(
  ms?: number | null,
): { hms: string; millis: string } | undefined {
  const p = dateParts(ms);
  return p ? { hms: p.hms, millis: p.millis } : undefined;
}

export function isQuietTraceEntry(entry: TrajectoryEntry): boolean {
  return entry.activity?.kind === "retryWait";
}

function compactText(text: string, maxLength = 120): string | undefined {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}…` : singleLine;
}

function summarizeToolArguments(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of [
    "command",
    "path",
    "filePath",
    "file",
    "url",
    "query",
    "pattern",
    "prompt",
    "title",
    "name",
  ]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return compactText(value, 96);
  }
  const keys = Object.keys(record);
  return keys.length ? keys.slice(0, 3).join(", ") : undefined;
}

function summarizeToolResult(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as Data;
    const items = Array.isArray(parsed?.contentItems) ? parsed.contentItems : [];
    for (const item of items) {
      if (typeof item?.text === "string" && item.text.trim()) {
        return compactText(item.text, 96);
      }
    }
  } catch {
    return compactText(text, 96);
  }
  return undefined;
}

/**
 * 为折叠态轨迹行生成单行人类可读摘要，绝不在折叠行里直接拼接活动对象的原始 JSON。
 */
export function traceEntryPreview(
  entry: TrajectoryEntry,
  options: {
    locale: string;
    firstContentLabel: string;
    noContentLabel: string;
    unrecordedLabel: string;
  },
): string | undefined {
  if (entry.activity) {
    if (entry.activity.kind === "retryWait") {
      return typeof entry.activity.retryDelayMs === "number"
        ? formatTraceDuration(entry.activity.retryDelayMs, options.locale, options.unrecordedLabel)
        : undefined;
    }
    if (entry.activity.kind === "model") {
      if (typeof entry.activity.firstContentMs === "number") {
        return `${options.firstContentLabel} ${formatTraceDuration(
          entry.activity.firstContentMs,
          options.locale,
          options.unrecordedLabel,
        )}`;
      }
      if (entry.status === "failed" || entry.status === "completed") {
        return options.noContentLabel;
      }
      return undefined;
    }
    return undefined;
  }
  if (entry.role === "tool-call") {
    try {
      const parsed = JSON.parse(entry.text) as Data;
      return summarizeToolArguments(parsed?.arguments);
    } catch {
      return compactText(entry.text, 96);
    }
  }
  if (entry.role === "tool-result") {
    return summarizeToolResult(entry.text);
  }
  return compactText(entry.text, 120);
}

/** 仅当存在进行中的轮次、未结算子代理、排队项或读取异常时才维持后台轮询。 */
export function traceNeedsPolling(node: TraceNode | undefined): boolean {
  if (!node) return true;
  if (node.errors.length > 0 || node.stateConfirmed === false) return true;
  if (node.turns.some((turn) => turn.status === "inProgress")) return true;
  const queued = Array.isArray(node.queue?.items) ? node.queue.items : [];
  if (queued.some((item: Data) => item?.status === "pending")) return true;
  return node.children.some(
    (child) =>
      !child.execution?.settled ||
      Boolean(child.error) ||
      child.nodes.some((childNode) => traceNeedsPolling(childNode)),
  );
}

export type HighlightSegment = { text: string; match: boolean };

/** 对展开详情中的搜索词分段高亮；超大文本超过上限时跳过切分以保护渲染性能。 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const needle = query.trim();
  if (!needle || !text || text.length > 60_000) return [{ text, match: false }];
  const lowerText = text.toLocaleLowerCase();
  const lowerNeedle = needle.toLocaleLowerCase();
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  let index = lowerText.indexOf(lowerNeedle, cursor);
  while (index >= 0) {
    if (index > cursor) {
      segments.push({ text: text.slice(cursor, index), match: false });
    }
    segments.push({ text: text.slice(index, index + needle.length), match: true });
    cursor = index + needle.length;
    index = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length ? segments : [{ text, match: false }];
}
