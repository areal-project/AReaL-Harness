import { tr } from "../../shared/i18n";
import { signal } from "nsh";
import type { BadgeVariant } from "nsh-longbridge";
import type { ExecutionGroup, ToolEvent } from "./projection";
import type { ChangedFile, Preview, TimelineItem, TimelineTurn } from "./types";

/** 按稳定业务键隔离的细粒度响应式存储，防止 List 单元格复用串态或整表重绘。 */
export class KeyedStore<T> {
  private readonly cells = new Map<string, ReturnType<typeof signal<T | undefined>>>();

  private cell(key: string) {
    let entry = this.cells.get(key);
    if (!entry) {
      entry = signal<T | undefined>(undefined);
      this.cells.set(key, entry);
    }
    return entry;
  }

  get(key: string): T | undefined {
    return this.cell(key)();
  }

  peek(key: string): T | undefined {
    return this.cells.get(key)?.();
  }

  set(key: string, value: T): void {
    this.cell(key).set(value);
  }

  delete(key: string): void {
    const entry = this.cells.get(key);
    if (entry) entry.set(undefined);
  }

  forget(key: string): void {
    this.delete(key);
    this.cells.delete(key);
  }

  clear(): void {
    for (const entry of this.cells.values()) entry.set(undefined);
    this.cells.clear();
  }
}

export function formatDurationMs(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTokenCount(count?: number | null): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(Math.round(count));
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function decodeBase64Single(chunk: string): Uint8Array {
  const clean = chunk.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("Invalid base64 chunk length");
  }
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const outLength = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLength);
  let outPos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2] : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3] : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error("Invalid base64 character");
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outPos < outLength) out[outPos++] = (triple >> 16) & 0xff;
    if (outPos < outLength) out[outPos++] = (triple >> 8) & 0xff;
    if (outPos < outLength) out[outPos++] = triple & 0xff;
  }
  return out;
}

/** 逐片解码 base64 chunks 后拼接原始字节，严禁直接拼接可能含 `=` 填充的编码串。 */
export function decodeBase64Chunks(chunks: readonly string[]): Uint8Array {
  const decoded = chunks.map(decodeBase64Single);
  const total = decoded.reduce((sum, part) => sum + part.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of decoded) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      BASE64_ALPHABET[(triple >> 18) & 0x3f] +
        BASE64_ALPHABET[(triple >> 12) & 0x3f] +
        (has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : "=") +
        (has2 ? BASE64_ALPHABET[triple & 0x3f] : "="),
    );
  }
  return parts.join("");
}

export function previewToDataUrl(preview: Preview): string {
  const bytes = decodeBase64Chunks(preview.chunks);
  return `data:${preview.mimeType};base64,${encodeBase64Bytes(bytes)}`;
}

export function previewToUtf8Text(preview: Preview): string {
  const bytes = decodeBase64Chunks(preview.chunks);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function isTextPreviewMime(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase().split(";")[0].trim();
  return (
    normalized.startsWith("text/") ||
    normalized === "application/json" ||
    normalized === "application/xml" ||
    normalized === "application/javascript" ||
    normalized === "application/typescript"
  );
}

/** 将 Host 返回的 `ChangedFile.hunks` 组装为 `<DiffView layout="unified" />` 可读补丁。 */
export function changedFileToPatch(file: ChangedFile): string {
  if (!file.hunks.length) return "";
  const prefix: Record<"add" | "del" | "context" | "meta", string> = {
    add: "+",
    del: "-",
    context: " ",
    meta: "\\",
  };
  return (
    [
      "--- a/file",
      "+++ b/file",
      ...file.hunks.flatMap((hunk) => [
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        ...hunk.lines.map((line) => prefix[line.kind] + line.text),
      ]),
    ].join("\n") + "\n"
  );
}

export function estimateDiffViewHeight(patch: string, maxHeight = 260): number {
  const lines = patch ? patch.split("\n").length : 4;
  return Math.min(maxHeight, Math.max(108, lines * 20 + 24));
}

export function shortFileName(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function safeOwnGet<T>(dict: Record<string, T> | undefined, key: string): T | undefined {
  return dict && Object.hasOwn(dict, key) ? dict[key] : undefined;
}

export function safeOwnSet<T>(
  dict: Record<string, T> | undefined,
  key: string,
  value: T,
): Record<string, T> {
  const next = Object.create(null) as Record<string, T>;
  if (dict) {
    for (const k of Object.keys(dict)) {
      Object.defineProperty(next, k, {
        value: dict[k],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  Object.defineProperty(next, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return next;
}

export function toolStatusPresentation(tool: ToolEvent): {
  label: string;
  variant: BadgeVariant;
  failed: boolean;
  running: boolean;
} {
  const outcome = tool.execution?.outcome ?? tool.status;
  const cmd = tool.command;

  if (outcome === "denied" || tool.status === "denied") {
    return { label: tr("Denied"), variant: "warning", failed: true, running: false };
  }
  if (outcome === "rejected" || tool.status === "rejected") {
    return { label: tr("Rejected"), variant: "warning", failed: true, running: false };
  }

  // 与 Electron conversationPresentation.ts:657-693 对齐：优先核对最新有效进程状态。
  const stopped =
    ["interrupted", "cancelled"].includes(outcome) ||
    cmd?.stopReason === "process terminated" ||
    ["interrupted", "cancelled"].includes(cmd?.commandStatus ?? "") ||
    (cmd?.commandStatus === "terminated" &&
      cmd?.stopReason == null &&
      tool.success !== false &&
      !["failed", "error"].includes(outcome));
  if (stopped) {
    return { label: tr("Stopped"), variant: "secondary", failed: false, running: false };
  }

  const unsettled =
    cmd?.state === "unknown" ||
    cmd?.commandStatus === "unknown" ||
    ["unknown", "pending"].includes(outcome);
  if (unsettled) {
    return { label: tr("Unconfirmed"), variant: "warning", failed: false, running: false };
  }

  const failed =
    cmd?.stopReason != null ||
    cmd?.commandStatus === "terminated" ||
    cmd?.commandStatus === "failed" ||
    ["failed", "error"].includes(outcome) ||
    tool.success === false ||
    (typeof cmd?.exitCode === "number" && cmd.exitCode !== 0) ||
    (typeof tool.execution?.exitCode === "number" && tool.execution.exitCode !== 0);
  if (failed) {
    return { label: tr("Failed"), variant: "destructive", failed: true, running: false };
  }

  const hasActiveProcessRecord =
    ["run_command", "verify_command"].includes(tool.toolName) &&
    cmd?.state !== "exited" &&
    cmd?.exitCode === undefined &&
    Boolean(
      cmd?.processRecords.some(
        (r) => r.status === "inProgress" || r.status === "running" || r.status === "pending",
      ),
    );
  const processRunning =
    ["run_command", "verify_command"].includes(tool.toolName) &&
    (cmd?.commandStatus === "running" || cmd?.state === "running" || hasActiveProcessRecord);
  if (
    tool.status === "inProgress" ||
    tool.status === "running" ||
    tool.status === "pending" ||
    processRunning
  ) {
    return { label: tr("Running"), variant: "info", failed: false, running: true };
  }

  if (tool.status === "completed") {
    return { label: tr("Done"), variant: "success", failed: false, running: false };
  }
  return { label: tool.status || tr("Done"), variant: "secondary", failed: false, running: false };
}

export function toolPrimaryTarget(tool: ToolEvent): string {
  if (tool.command?.commandLine) return tool.command.commandLine;
  const args = tool.arguments;
  const path = args.path ?? args.file_path;
  if (typeof path === "string" && path.trim()) return path.trim();
  if (Array.isArray(args.files)) {
    const names = args.files
      .map((entry) =>
        entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).path === "string"
          ? String((entry as Record<string, unknown>).path)
          : "",
      )
      .filter(Boolean);
    if (names.length === 1) return names[0];
    if (names.length > 1) return `${shortFileName(names[0])} +${names.length - 1} more`;
  }
  if (typeof args.query === "string" && args.query.trim()) return args.query.trim();
  if (typeof args.pattern === "string" && args.pattern.trim()) return args.pattern.trim();
  if (typeof args.url === "string" && args.url.trim()) return args.url.trim();
  if (typeof args.operation === "string" && args.operation.trim()) return args.operation.trim();
  if (typeof args.task === "string" && args.task.trim()) return args.task.trim();
  if (typeof args.prompt === "string" && args.prompt.trim()) return args.prompt.trim();
  if (typeof args.title === "string" && args.title.trim()) return args.title.trim();
  return "";
}

export function toolVerbLabel(tool: ToolEvent): string {
  if (tool.toolName === "read_history") return tr("Read history");
  switch (tool.category) {
    case "command":
      return tool.toolName === "verify_command" ? tr("Verify") : tr("Run");
    case "fileEdit":
      if (tool.toolName === "fs_create") return tr("Create");
      if (tool.toolName === "edit_files") return tr("Edit files");
      if (tool.toolName === "fs_apply_patch" || tool.toolName === "fs_apply_patches") return tr("Patch");
      return tr("Edit");
    case "fileRead":
      if (tool.toolName === "fs_list") return tr("List");
      if (tool.toolName === "fs_stat") return tr("Inspect");
      return tr("Read");
    case "search":
      return tool.toolName === "web_search" ? tr("Web search") : tr("Search");
    case "browser":
      return tr("Browser");
    case "subagent":
      return tr("Subagent");
    case "plan":
      return tr("Plan");
    default: {
      const cleaned = tool.toolName.replace(/[_-]+/g, " ").trim();
      return cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) : tool.toolName;
    }
  }
}

export function executionGroupHeading(group: ExecutionGroup): string {
  const parts: string[] = [];
  if (group.filesEdited > 0) {
    parts.push(group.filesEdited === 1 ? tr("Edited 1 file") : tr("Edited {0} files", group.filesEdited));
  }
  if (group.explored > 0) {
    parts.push(group.explored === 1 ? tr("Explored 1 item") : tr("Explored {0} items", group.explored));
  }
  if (group.commandsRun > 0) {
    parts.push(group.commandsRun === 1 ? tr("Ran 1 command") : tr("Ran {0} commands", group.commandsRun));
  }
  if (parts.length === 0) {
    const count = group.tools.length || group.items.length;
    parts.push(count === 1 ? tr("1 tool call") : tr("{0} tool calls", count));
  }
  return parts.join(" · ");
}

export interface ExecutionGroupSearchSegment {
  tool: ToolEvent;
  text: string;
  startUtf16: number;
  endUtf16: number;
}

/** 构造工具组搜索文本与每个成员的 UTF-16 偏移区间，供查找索引与 hit.startUtf16 反查共用同一权威布局。 */
export function executionGroupSearchLayout(group: ExecutionGroup): {
  text: string;
  segments: ExecutionGroupSearchSegment[];
} {
  const heading = executionGroupHeading(group);
  const parts: string[] = [heading];
  const segments: ExecutionGroupSearchSegment[] = [];
  let offset = heading.length;
  for (const tool of group.tools) {
    const line = [tool.toolName, toolPrimaryTarget(tool), tool.status].filter(Boolean).join(" ");
    if (!line) continue;
    // 前置换行符占 1 个 UTF-16 码元。
    offset += 1;
    const startUtf16 = offset;
    const endUtf16 = startUtf16 + line.length;
    segments.push({ tool, text: line, startUtf16, endUtf16 });
    parts.push(line);
    offset = endUtf16;
  }
  return { text: parts.join("\n"), segments };
}

export function executionGroupSearchText(group: ExecutionGroup): string {
  return executionGroupSearchLayout(group).text;
}

export function findToolAtSearchOffset(
  group: ExecutionGroup,
  startUtf16: number,
): ToolEvent | undefined {
  const { segments } = executionGroupSearchLayout(group);
  return segments.find((seg) => startUtf16 >= seg.startUtf16 && startUtf16 < seg.endUtf16)?.tool;
}

export function hasTurnActivityData(turn: TimelineTurn): boolean {
  return (
    turn.status === "inProgress" ||
    Boolean(turn.modelRetry) ||
    Boolean(turn.usage) ||
    turn.durationMs !== undefined ||
    Boolean(turn.interruption) ||
    Boolean(turn.trace?.activities?.length)
  );
}

export function formatToolResultText(tool: ToolEvent): string {
  const raw = tool.contentItems
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.text === "string") return parsed.text;
      if (Array.isArray(parsed.files)) {
        const lines = parsed.files.map((entry: Record<string, unknown>, i: number) => {
          const status = typeof entry.status === "string" ? entry.status : "CHANGED";
          const filePath = typeof entry.path === "string" ? entry.path : `#${i + 1}`;
          return `${status} · ${filePath}`;
        });
        if (lines.length) return lines.join("\n");
      }
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // 非 JSON 回执保持原始可读文本。
  }
  return raw;
}

export function extractPlanSteps(
  tool: ToolEvent,
): Array<{ label: string; status: string }> {
  const candidates = [tool.arguments.plan, tool.arguments.steps, tool.arguments.items];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    const steps: Array<{ label: string; status: string }> = [];
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) {
        steps.push({ label: entry.trim(), status: "pending" });
      } else if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const label = String(rec.step ?? rec.title ?? rec.text ?? rec.label ?? "").trim();
        if (label) {
          steps.push({
            label,
            status: typeof rec.status === "string" ? rec.status : "pending",
          });
        }
      }
    }
    if (steps.length) return steps;
  }
  return [];
}

export function deferredRecordItems(item: TimelineItem): TimelineItem[] {
  const list: TimelineItem[] = [];
  if (item.type === "historyDeferred") list.push(item);
  for (const record of item.processRecords ?? []) {
    if (record.type === "historyDeferred" && record !== item) {
      list.push(record);
    }
  }
  return list;
}

/** 未能解析供应商时，只保留可读短名称，避免向用户展示内部标识。 */
export function modelUsageLabel(
  model?: { providerId?: string; modelId?: string },
  resolve?: (id: string) => string | undefined,
) {
  const id = model?.providerId;
  const name = id && resolve?.(id)?.trim();
  const provider = id && ((name && name !== id ? name : undefined) || (/^[a-z][a-z0-9-]{0,22}$/i.test(id) ? id : undefined));
  return [provider, model?.modelId].filter(Boolean).join(" / ");
}
