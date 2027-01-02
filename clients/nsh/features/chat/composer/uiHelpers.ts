import { statusText, tr } from "../../../shared/i18n";
import type { BadgeVariant } from "nsh-longbridge";
import type { ClipboardImage } from "nsh";
import type { ContextPartKind } from "../../../../client-ts/src/usage";
import type {
  Attachment,
  Configuration,
  Permission,
  PersistedPastedBlock,
  ReadingSnapshot,
  Upload,
} from "../types";
import { isPlan, paste, type Candidate, type Catalog, type Effort, type triggerAt } from "./catalog";

export type PastedBlock = PersistedPastedBlock;

export type SelectedReferenceChip = {
  key: string;
  kind: Exclude<Candidate["kind"], "command">;
  id: string;
  label: string;
  revision?: string;
  source?: string;
  description?: string;
};

export const MAX_ATTACHMENTS = 16;
export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const QUEUE_INLINE_EDIT_MAX_BYTES = 1024;

const PERMISSION_LABELS: Record<string, string> = {
  get "chat.permissions.ask"() { return tr("Ask"); },
  get "chat.permissions.autoReview"() { return tr("Auto review"); },
  get "chat.permissions.fullAccess"() { return tr("Full access"); },
};

const PERMISSION_DESCRIPTIONS: Record<string, string> = {
  get "chat.permissions.askDescription"() { return tr("Ask before running tools or edits"); },
  get "chat.permissions.autoReviewDescription"() { return tr("Only risky actions ask"); },
  get "chat.permissions.fullAccessDescription"() { return tr("Run without pausing for approval"); },
};

export function permissionLabelText(labelId: string, preset?: Permission): string {
  if (Object.hasOwn(PERMISSION_LABELS, labelId)) return PERMISSION_LABELS[labelId];
  if (preset === "autoReview") return tr("Auto review");
  if (preset === "fullAccess") return tr("Full access");
  return tr("Ask");
}

export function permissionDescriptionText(
  descriptionId: string,
  options?: { preset?: Permission; permissionsSupported?: boolean; fullAccessAvailable?: boolean },
): string {
  if (
    options?.preset === "fullAccess" &&
    options.permissionsSupported &&
    options.fullAccessAvailable === false
  ) {
    return tr("Unavailable in this runtime");
  }
  if (Object.hasOwn(PERMISSION_DESCRIPTIONS, descriptionId)) {
    return PERMISSION_DESCRIPTIONS[descriptionId];
  }
  return "";
}

const EFFORT_LABEL_MAP: Record<string, string> = {
  get default() { return tr("Default"); },
  get none() { return tr("None"); },
  get minimal() { return tr("Minimal"); },
  get low() { return tr("Low"); },
  get medium() { return tr("Medium"); },
  get high() { return tr("High"); },
  get xhigh() { return tr("XHigh"); },
  get max() { return tr("Max"); },
  get ultra() { return tr("Ultra"); },
};

export function effortLabel(effort: Effort | "default" | undefined): string {
  if (!effort) return tr("Default");
  return Object.hasOwn(EFFORT_LABEL_MAP, effort) ? EFFORT_LABEL_MAP[effort] : effort;
}

const EFFORT_DESCRIPTION_MAP: Record<string, string> = {
  get default() { return tr("Use the model default"); },
  get none() { return tr("Disable extended thinking"); },
  get minimal() { return tr("Fastest with minimal thinking"); },
  get low() { return tr("Quick responses, minimal reasoning"); },
  get medium() { return tr("Balanced speed and depth"); },
  get high() { return tr("Deep reasoning for complex tasks"); },
  get xhigh() { return tr("Extra high reasoning depth"); },
  get max() { return tr("Maximum reasoning depth"); },
  get ultra() { return tr("Maximum reasoning depth"); },
};

export function effortDescriptionText(effort: Effort | "default" | undefined): string {
  if (!effort) return EFFORT_DESCRIPTION_MAP.default;
  return Object.hasOwn(EFFORT_DESCRIPTION_MAP, effort)
    ? EFFORT_DESCRIPTION_MAP[effort]
    : EFFORT_DESCRIPTION_MAP.default;
}

const MODEL_UNAVAILABLE_LABELS: Record<string, string> = {
  get quota_exceeded() { return tr("Quota exceeded"); },
  get rate_limited() { return tr("Rate limited"); },
  get auth_required() { return tr("Sign-in required"); },
  get missing_key() { return tr("API key required"); },
  get offline() { return tr("Offline"); },
  get checking() { return tr("Checking…"); },
  get unavailable() { return tr("Unavailable"); },
  get unsupported() { return tr("Unsupported"); },
};

export function modelUnavailableLabel(reason: string | undefined): string {
  if (!reason) return tr("Unavailable");
  const key = reason.trim().toLowerCase();
  if (Object.hasOwn(MODEL_UNAVAILABLE_LABELS, key)) return MODEL_UNAVAILABLE_LABELS[key];
  const translated = statusText(reason);
  if (translated !== reason) return translated;
  return reason
    .replace(/[_-]+/g, " ")
    .replace(/^\w/, (ch) => ch.toUpperCase());
}

const CANDIDATE_KIND_LABELS: Record<Candidate["kind"], string> = {
  get command() { return tr("Command"); },
  get file() { return tr("File"); },
  get skill() { return tr("Skill"); },
  get plugin() { return tr("Plugin"); },
  get conversation() { return tr("Thread"); },
};

export function candidateKindLabel(kind: Candidate["kind"]): string {
  return Object.hasOwn(CANDIDATE_KIND_LABELS, kind) ? CANDIDATE_KIND_LABELS[kind] : kind;
}

const CANDIDATE_ERROR_MESSAGES: Record<string, string> = {
  get "optional-marketplace-offline"() { return tr("Marketplace catalog is offline; local plugins remain available."); },
  get "plugins-unavailable"() { return tr("Plugin catalog is temporarily unavailable."); },
  get "skills-unavailable"() { return tr("Skills catalog is temporarily unavailable."); },
};

export function candidateErrorMessage(raw: string): string {
  const key = raw.trim();
  if (Object.hasOwn(CANDIDATE_ERROR_MESSAGES, key)) return CANDIDATE_ERROR_MESSAGES[key];
  if (key === "stopInProgress") return statusText(key);
  return tr("Some suggestions are unavailable. Try again.");
}

const CONTEXT_PART_LABELS: Record<string, string> = {
  get systemPrompt() { return tr("System prompt"); },
  get rules() { return tr("Rules & instructions"); },
  get skills() { return tr("Skills"); },
  get toolDefinitions() { return tr("Tool schemas"); },
  get conversation() { return tr("Conversation history"); },
  get summary() { return tr("Compacted summary"); },
  get attachments() { return tr("Attachments"); },
  get toolResults() { return tr("Tool results"); },
  get other() { return tr("Other"); },
};

export function contextPartLabel(kind: ContextPartKind, name: string): string {
  if (name && name.trim()) return name.trim();
  return Object.hasOwn(CONTEXT_PART_LABELS, kind) ? CONTEXT_PART_LABELS[kind] : kind;
}

export function contextUnavailableText(
  reason: "awaitingRequest" | "modelUnavailable" | "instructionBasisChanged",
): string {
  switch (reason) {
    case "awaitingRequest":
      return tr("Context usage will appear after the first model request.");
    case "modelUnavailable":
      return tr("Selected model is currently unavailable for context estimation.");
    case "instructionBasisChanged":
      return tr("Instructions or configuration changed; send a message or refresh to recalculate.");
    default:
      return String(reason);
  }
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function worktreePhaseMeta(state: string | undefined): {
  label: string;
  variant: BadgeVariant;
} {
  switch (state) {
    case "creating":
      return { label: tr("Creating"), variant: "info" };
    case "created":
      return { label: tr("Created"), variant: "info" };
    case "binding":
      return { label: tr("Binding"), variant: "info" };
    case "settingUp":
      return { label: tr("Setting up"), variant: "info" };
    case "ready":
      return { label: tr("Ready"), variant: "success" };
    case "cancelled":
      return { label: tr("Cancelled"), variant: "secondary" };
    case "failed":
      return { label: tr("Failed"), variant: "destructive" };
    case "unknown":
      return { label: tr("Unconfirmed"), variant: "warning" };
    default:
      return { label: state || tr("Idle"), variant: "secondary" };
  }
}

export type ModeRestrictions = {
  planDisabledReason?: string;
  goalDisabledReason?: string;
};

/** 对齐 Electron `useComposerCatalog.tsx`：汇总 Plan / Goal 入口限制，供按钮禁用与提示共用。 */
export function computeModeRestrictions(input: {
  running?: boolean;
  readOnly?: boolean;
  profileReadOnly?: boolean;
  isPlanActive?: boolean;
  isSideConversation?: boolean;
  isTaskSession?: boolean;
  hasActiveGoal?: boolean;
  hasAttachments?: boolean;
  goalsSupported?: boolean;
  canSend?: boolean;
  pendingLock?: boolean;
}): ModeRestrictions {
  let planDisabledReason: string | undefined;
  let goalDisabledReason: string | undefined;

  if (input.pendingLock) {
    planDisabledReason = tr("Confirm pending submission first");
    goalDisabledReason = tr("Confirm pending submission first");
  } else if (input.canSend === false) {
    planDisabledReason = tr("Sending is unavailable");
    goalDisabledReason = tr("Sending is unavailable");
  } else if (input.profileReadOnly || (input.readOnly && !input.isPlanActive)) {
    planDisabledReason = tr("Read-only session");
    goalDisabledReason = tr("Read-only session");
  } else if (input.isSideConversation) {
    planDisabledReason = tr("Unavailable in side conversations");
    goalDisabledReason = tr("Unavailable in side conversations");
  } else if (input.isTaskSession) {
    planDisabledReason = tr("Unavailable in scheduled task sessions");
    goalDisabledReason = tr("Unavailable in scheduled task sessions");
  }

  if (!planDisabledReason && input.running) {
    planDisabledReason = tr("Wait for current turn to finish");
  }

  if (!goalDisabledReason) {
    if (input.goalsSupported === false) {
      goalDisabledReason = tr("Goals are not enabled in this runtime");
    } else if (input.hasActiveGoal) {
      goalDisabledReason = tr("A goal is already active in this thread");
    } else if (input.isPlanActive) {
      goalDisabledReason = tr("Exit Plan mode to start a Goal");
    } else if (input.running) {
      goalDisabledReason = tr("Wait for current turn to finish");
    } else if (input.hasAttachments) {
      goalDisabledReason = tr("Goal mode accepts text only (remove attachments)");
    }
  }

  return { planDisabledReason, goalDisabledReason };
}

/**
 * 严格对齐 Electron `permissions.ts:99-113` 与 `Composer.tsx:124-130`：
 * 仅当当前处于 Plan 模式、末轮由真实 Plan 配置产生且包含非空助手回复、无排队项、无未决写、可发送且草稿为空时才允许批准执行。
 */
export function canApprovePlan(input: {
  config:
    | (Parameters<typeof isPlan>[0] & { profile?: { readOnly?: boolean } | null })
    | undefined;
  snapshot: ReadingSnapshot;
  draftText: string;
  pastedBlocks: readonly PastedBlock[];
  attachments: readonly Attachment[];
  chips: readonly SelectedReferenceChip[];
  pendingLock: boolean;
  canSendCapability: boolean;
}): boolean {
  const { config, snapshot } = input;
  if (!config || !isPlan(config) || config.profile?.readOnly === true) return false;
  if (!input.canSendCapability || !snapshot.canSend) return false;
  if (input.pendingLock || snapshot.pendingUnknownCount > 0) return false;
  if (
    input.draftText.trim().length > 0 ||
    input.pastedBlocks.length > 0 ||
    input.attachments.length > 0 ||
    input.chips.length > 0
  )
    return false;
  const queueItems = snapshot.desktop?.queue?.items ?? [];
  if (queueItems.some((item) => item.status === "pending" || item.status === "running"))
    return false;
  const lastTurn = snapshot.turns.at(-1);
  if (!lastTurn || lastTurn.status !== "completed") return false;
  if (!lastTurn.configuration || !isPlan(lastTurn.configuration)) return false;
  return lastTurn.items.some(
    (item) => item.type === "agentMessage" && typeof item.text === "string" && item.text.trim().length > 0,
  );
}

/** 检测单次粘贴插入（支持首尾/中间粘贴），仅抽离新增粘贴段，避免普通逐键输入触发全量换行扫描。 */
export function detectMiddlePaste(
  prev: string,
  next: string,
): { inserted: string; kept: string; cursor: number } | null {
  const delta = next.length - prev.length;
  if (delta <= 4) return null;
  // 快路径：短单行增量直接跳过，避免逐键全量 split。
  if (delta <= 200 && !next.includes("\n") && !next.includes("\r")) return null;

  let prefix = 0;
  const minLen = Math.min(prev.length, next.length);
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  const inserted = next.slice(prefix, next.length - suffix);
  if (paste(inserted).kind !== "pasted-text") return null;
  const kept = next.slice(0, prefix) + next.slice(next.length - suffix);
  return { inserted, kept, cursor: prefix };
}

export function replaceTriggerRange(
  text: string,
  trigger: NonNullable<ReturnType<typeof triggerAt>>,
  replacement: string,
): { text: string; cursor: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const next = before + replacement + after;
  return { text: next, cursor: before.length + replacement.length };
}

export function formatReferenceTag(chip: SelectedReferenceChip): string {
  const prefix = chip.kind === "skill" ? "$" : "@";
  return `${prefix}${chip.label}`;
}

/** 生成跨挂载唯一粘贴块 ID，杜绝恢复旧草稿或删除空号后与既有块碰撞。 */
export function createPastedBlockId(): string {
  return `paste-${crypto.randomUUID()}`;
}

export function providerDisplayName(
  providerId: string,
  options?: readonly { providerName?: string }[],
): string {
  const fromCatalog = options?.find((o) => typeof o.providerName === "string" && o.providerName.trim())?.providerName;
  if (fromCatalog) return fromCatalog;
  const known: Record<string, string> = {
    openai: "OpenAI",
    anthropic: "Anthropic",
    google: "Google",
    gemini: "Google Gemini",
    deepseek: "DeepSeek",
    xai: "xAI",
    ollama: "Ollama",
    openrouter: "OpenRouter",
    bedrock: "Amazon Bedrock",
    vertex: "Google Vertex AI",
  };
  const key = providerId.toLowerCase();
  if (Object.hasOwn(known, key)) return known[key];
  return providerId.length > 0
    ? providerId.charAt(0).toUpperCase() + providerId.slice(1)
    : providerId;
}

/** 保留引用结构化元信息摘要（kind / id / revision）并在发送前无损合并正文与粘贴块。 */
export function composeFinalMessageText(
  text: string,
  pastedBlocks: readonly PastedBlock[],
  chips: readonly SelectedReferenceChip[],
): string {
  const sections: string[] = [];
  if (chips.length > 0) {
    const refEntries: string[] = [];
    for (const chip of chips) {
      const tag = formatReferenceTag(chip);
      const hasMeta = Boolean(chip.revision || chip.id !== chip.label);
      const metaToken = chip.revision
        ? `(${chip.kind}:${chip.id}@${chip.revision})`
        : `(${chip.kind}:${chip.id})`;
      if (hasMeta) {
        if (!text.includes(metaToken)) {
          refEntries.push(`${tag} ${metaToken}`);
        }
      } else if (!text.includes(tag)) {
        refEntries.push(tag);
      }
    }
    if (refEntries.length > 0) {
      sections.push(refEntries.join(" "));
    }
  }
  if (text.trim()) {
    sections.push(text.trim());
  }
  for (const block of pastedBlocks) {
    if (block.text) sections.push(block.text);
  }
  return sections.join("\n\n");
}

export function catalogSupportsGoals(catalog: Catalog | null): boolean | undefined {
  if (!catalog?.features) return undefined;
  return catalog.features.goals === true;
}

export function pastedBlockSummary(block: PastedBlock): string {
  const lines = block.text.split(/\r\n?|\n/).length;
  return tr("Pasted text · {0} chars · {1} lines", block.text.length, lines);
}

/** 原生 QueueItem 附件可体现在 input 非文本条目或投影 hasAttachments 标记上。 */
export function queueItemHasAttachments(item: {
  input: { type: string; text?: string }[];
  hasAttachments?: boolean;
}): boolean {
  return Boolean(item.hasAttachments || item.input.some((part) => part.type !== "text"));
}

function readableQueueInputPart(part: { type: string; text?: string; name?: string }): string {
  if (part.type === "text") return part.text ?? "";
  if (part.name && part.name.trim()) return part.name.trim();
  const normalized = part.type.toLowerCase();
  if (normalized.includes("image")) return tr("Image");
  if (normalized.includes("file") || normalized.includes("attachment")) return tr("File attachment");
  if (normalized.includes("mention") || normalized.includes("ref")) return tr("Reference");
  return tr("Attachment");
}

export function queueItemEditText(item: { input: { type: string; text?: string }[] }): string {
  return item.input.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
}

export function queueItemPreviewText(item: {
  input: { type: string; text?: string; name?: string }[];
  hasAttachments?: boolean;
  truncated?: boolean;
}): string {
  const textParts = item.input
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .filter(Boolean);
  const text = textParts.join(" ").trim();
  if (text) return text;
  const nonText = item.input
    .filter((part) => part.type !== "text")
    .map((part) => readableQueueInputPart(part));
  if (nonText.length > 0) return nonText.join(", ");
  if (item.hasAttachments) return tr("Attachment");
  return tr("(Empty item)");
}

/** 与 `core/host/src/gateway/projection.rs:27-30,436` 及 `controls.rs:362-391` 对齐：多文本段按空串拼接并校验 <= 1024 UTF-8 字节。 */
export function canInlineEditQueueItem(item: {
  input: { type: string; text?: string }[];
  hasAttachments?: boolean;
  truncated?: boolean;
}): boolean {
  if (queueItemHasAttachments(item) || item.truncated) {
    return false;
  }
  const text = queueItemEditText(item);
  return new TextEncoder().encode(text).length <= QUEUE_INLINE_EDIT_MAX_BYTES;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 63] : "=";
  }
  return out;
}

/** 将 `Clipboard.readImage()` 返回的本地图片 URL 转为标准分片 `Upload`（校验 16 MiB 上限，仅用户主动粘贴时调用）。 */
export async function clipboardImageToUpload(img: ClipboardImage): Promise<Upload> {
  const response = await fetch(img.url);
  if (!response.ok) {
    throw Error(tr("Could not read clipboard image ({0})", response.status));
  }
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw Error(tr("Clipboard image exceeds 16 MiB limit"));
  }
  const rawMime = response.headers.get("content-type")?.split(";")[0]?.trim();
  const mimeType = rawMime && rawMime.startsWith("image/") ? rawMime : "image/png";
  const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
  return bytesToUpload(bytes, "image", mimeType, `clipboard-${img.size.width}x${img.size.height}.${ext}`);
}

export function bytesToUpload(bytes: Uint8Array, type: Upload["type"], mimeType: string, name: string): Upload {
  const chunkSize = 48 * 1024;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(encodeBytesToBase64(bytes.subarray(offset, offset + chunkSize)));
  }
  return { type, name, mimeType, sizeBytes: bytes.byteLength, chunks };
}
