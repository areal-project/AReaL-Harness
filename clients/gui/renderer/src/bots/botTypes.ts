import { humanizeBotActivity } from "./botUserCopy.js";

export type AvatarShape =
  | "cloud"
  | "blob"
  | "house"
  | "pumpkin"
  | "drop"
  | "berry"
  | "star"
  | "mint";

export type BotStreamPhase = "disconnected" | "connecting" | "connected" | "error";

export interface BotStreamState {
  phase: BotStreamPhase;
  error: string;
}

export type BotGatewayUrlSource = "saved" | "env" | "unconfigured";

export interface BotUser {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  status: string;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  timezone?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface BotUserIdentity {
  id: string;
  userId: string;
  provider: string;
  externalId: string;
  verified: boolean;
}

export interface BotGatewayStatus {
  gatewayUrl: string;
  gatewayUrlSource: BotGatewayUrlSource;
  hasApiToken: boolean;
  signedIn: boolean;
  user: BotUser | null;
  streamState: BotStreamState;
  authEpoch?: number;
}

export type BotSendOutcome = "sent" | "failed" | "unknown";

export interface BotUnknownSubmission {
  clientMsgId: string;
  commandId: string;
  content: string;
  notice: string;
  verifiedAbsent: boolean;
}

export interface BotProbeResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  version: string;
  arenaEnabled: boolean;
  modelEnabled: boolean;
  mcpEnabled: boolean;
  pushEnabled: boolean;
  keepAliveMode: string;
  message: string;
}

export interface UsernameCheckResult {
  username: string;
  exists: boolean;
  unclaimed: boolean;
  botCount: number;
}

export interface BotItem {
  id: string;
  ownerUserId?: string;
  conversationId?: string;
  name: string;
  avatarShape: AvatarShape;
  avatarColor: string;
  tagline: string;
  workspace: string;
  activeThreadId?: string;
  computerState: "idle" | "waking" | "ready" | "working" | "error";
  computerStage: string;
  computerDetail: string;
  arenaProviderState: string;
  notificationsEnabled: boolean;
  keepAlive: boolean;
  lastPreview: string;
  unreadCount: number;
  activeRoutineCount: number;
  pendingApprovalCount: number;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface StepSummary {
  label: string;
  status: "running" | "done" | "error";
}

export interface ReceiptChip {
  kind: "memory" | "routine" | "async_task" | "library";
  label: string;
  targetId?: string;
}

export type ApprovalScope = "once" | "routine" | "bot_rule";

export interface ApprovalSummaryField {
  label: string;
  value: string;
  highlight?: boolean;
}

export interface ApprovalPresentation {
  provider?: string;
  providerLabel?: string;
  riskLevel?: "low" | "normal" | "high" | string;
  tone?: CardTone | string;
  icon?: "send" | "shield" | "terminal" | string;
  tagLabel?: string;
  sectionLabel?: string;
  summaryFields?: ApprovalSummaryField[];
  warnings?: string[];
}

export interface BotApproval {
  id: string;
  botId: string;
  routineId?: string;
  messageId?: string;
  actionTitle: string;
  actionDetail: string;
  proposedAction?: string;
  editableDraft?: boolean;
  draftLabel?: string;
  actionKind?: string;
  presentation?: ApprovalPresentation | null;
  impact: string;
  status: "pending" | "approved" | "rejected";
  decisionScope?: ApprovalScope;
  decisionNote?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface BotPromptOption {
  key: string;
  label: string;
  hint?: string;
}

export interface BotPromptCard {
  id: string;
  botId: string;
  messageId?: string;
  question: string;
  options: BotPromptOption[];
  allowCustom?: boolean;
  dismissible?: boolean;
  status: "pending" | "answered" | "dismissed";
  selectedKey?: string;
  selectedLabel?: string;
  customText?: string;
  createdAt: number;
  answeredAt?: number;
}

export interface BotActivityState {
  active: boolean;
  phase: string;
  label: string;
  at?: number;
}

export type CardTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface CardKeyValue {
  label: string;
  value: string;
  tone?: CardTone;
}

export interface CardChecklistItem {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "done" | "blocked";
  detail?: string;
}

export interface CardField {
  key: string;
  label: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  required?: boolean;
  readOnly?: boolean;
}

export type CardBlockType =
  | "summary"
  | "key_values"
  | "checklist"
  | "code_diff"
  | "editable_fields"
  | "notice";

export interface CardBlock {
  type: CardBlockType;
  title?: string;
  text?: string;
  description?: string;
  tone?: CardTone;
  summary?: string;
  diff?: string;
  items?: CardKeyValue[];
  checks?: CardChecklistItem[];
  fields?: CardField[];
}

export interface CardAction {
  id: string;
  label: string;
  variant?: "primary" | "secondary" | "destructive";
  kind: "reply" | "submit_fields" | "open_url";
  promptText?: string;
  url?: string;
}

export interface SurfaceCard {
  version: string;
  cardId: string;
  title: string;
  subtitle?: string;
  tone?: CardTone;
  blocks: CardBlock[];
  actions?: CardAction[];
}

export interface BotMessage {
  id: string;
  botId: string;
  role: "user" | "assistant" | "system";
  kind: "chat" | "progress" | "bg_report" | "approval" | "prompt" | "card" | "inbound" | "error";
  content: string;
  steps?: StepSummary[];
  receipts?: ReceiptChip[];
  approval?: BotApproval | null;
  prompt?: BotPromptCard | null;
  card?: SurfaceCard | null;
  clientMsgId?: string;
  createdAt: number;
  localPending?: boolean;
}

export interface BotTodoItem {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "blocked" | "done";
  detail?: string;
  owner?: string;
  updatedAt?: number;
}

export interface BotRoutine {
  id: string;
  botId: string;
  title: string;
  goal: string;
  doneCriteria?: string;
  kind: "async_once" | "followup_at" | "recurring";
  scheduleLabel: string;
  intervalSec: number;
  timeOfDay?: string;
  timezone?: string;
  weekdays?: number[];
  autonomyLevel?: "L1_digest" | "L2_ask" | "L3_auto";
  cooldownSec?: number;
  lastReportAt?: number;
  maxRunsPerDay?: number;
  runsToday?: number;
  runsDayKey?: string;
  trustScope?: string;
  status: "active" | "running" | "waiting_external" | "paused" | "done" | "cancelled";
  phase?: string;
  todoItems?: BotTodoItem[];
  consecutiveErrors?: number;
  maxSilentSec?: number;
  lastObservedAt?: number;
  nextCheckReason?: string;
  probeCommand?: string;
  nextRunAt: number;
  lastRunAt: number;
  lastSummary: string;
  runCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface BotExternalThread {
  id: string;
  botId: string;
  routineId?: string;
  channel: string;
  peerName: string;
  peerId?: string;
  role?: string;
  purpose: string;
  urgency?: string;
  status: "awaiting_reply" | "watching" | "replied" | "escalated" | "closed";
  replySummary?: string;
  sentAt: number;
  lastCheckedAt?: number;
  nextCheckAt?: number;
  updatedAt: number;
}

export type BotMemoryScope =
  | "goal"
  | "done_criteria"
  | "process"
  | "anti_job"
  | "truth_priority"
  | "stakeholder"
  | "identity"
  | "preference"
  | "fact"
  | "rule";

export interface BotMemoryItem {
  id: string;
  botId: string;
  scope: BotMemoryScope;
  summary: string;
  content: string;
  filePath: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotArtifact {
  id: string;
  botId: string;
  routineId?: string;
  title: string;
  mimeType: string;
  summary: string;
  content?: string;
  createdAt: number;
}

export interface BotLibraryData {
  memories: BotMemoryItem[];
  artifacts: BotArtifact[];
  soulMd?: string;
  agentsMd: string;
  stakeholdersMd?: string;
  memoryMd?: string;
  skillsIndex?: string;
}

export interface BotRunManifest {
  runtime?: string;
  model?: string;
  reasoningEffort?: string;
  soulSha256?: string;
  agentsSha256?: string;
  stakeholdersSha256?: string;
  memorySha256?: string;
  skillsCount?: number;
  mcpEnabled?: boolean;
  dingTalkScopes?: string[];
  autonomyLevel?: string;
  trustScope?: string;
  runsToday?: number;
  maxRunsPerDay?: number;
  snapshotAt?: number;
}

export interface BotComputerRun {
  id: string;
  botId: string;
  taskId?: string;
  trigger: string;
  title: string;
  outcome: string;
  steps?: StepSummary[];
  summary: string;
  durationMs: number;
  manifest?: BotRunManifest;
  createdAt: number;
}

export interface BotComputerData {
  bot: BotItem;
  runs: BotComputerRun[];
  arenaEnabled: boolean;
  keepAliveMode: string;
}

export const ANTCODE_PAT_SETTINGS_URL = "https://code.alipay.com/profile/personal_access_tokens";

export type ConnectorAuthMode = "oauth_browser" | "oauth_device" | "pat";

export type PlatformConnectorProvider = "dingtalk" | "antcode" | "arena" | "jiuzhou";

export const PLATFORM_CONNECTOR_PROVIDERS: readonly PlatformConnectorProvider[] = [
  "dingtalk",
  "antcode",
  "arena",
  "jiuzhou",
];

export function isPlatformConnectorProvider(value: unknown): value is PlatformConnectorProvider {
  return value === "dingtalk" || value === "antcode" || value === "arena" || value === "jiuzhou";
}

export interface OAuthCLIPendingAuth {
  loginId?: string;
  verificationUrl?: string;
  userCode?: string;
  rawPrompt?: string;
  startedAt: number;
  expiresAt: number;
  authGeneration?: number;
}

export interface OAuthCLIConnectorState {
  provider: string;
  authMode?: ConnectorAuthMode;
  available: boolean;
  status: "disconnected" | "pending_auth" | "connected" | "expired" | "error";
  accountName?: string;
  externalUserId?: string;
  orgName?: string;
  email?: string;
  baseUrl?: string;
  tokenHint?: string;
  scopes?: string[];
  lastError?: string;
  connectedAt?: number;
  lastVerifiedAt?: number;
  pendingAuth?: OAuthCLIPendingAuth | null;
}

export interface BotToolOp {
  id: string;
  botId: string;
  provider: string;
  opId: string;
  approvalId?: string;
  targetSummary?: string;
  externalRefId?: string;
  externalSubRefId?: string;
  status: "awaiting_approval" | "dispatched" | "succeeded" | "failed" | "unknown" | "cancelled";
  errorMsg?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotAsyncWatch {
  id: string;
  botId: string;
  ownerUserId: string;
  provider: string;
  watchKind: string;
  externalRefId: string;
  externalSubRefId?: string;
  scopeKey?: string;
  targetSummary?: string;
  metaJson?: string;
  lastStatus?: string;
  lastCursor?: string;
  lastCheckedAt?: number;
  pollIntervalSec?: number;
  nextPollAt?: number;
  revision?: number;
  active: boolean;
  startedAt: number;
  updatedAt: number;
  expiresAt: number;
}

/**
 * 按网关 revision / updatedAt 合并同一条异步监听记录，防止过期轮询或延迟快照把已停止的监听复活为 active。
 */
export function mergeWatchEntry(
  existing: BotAsyncWatch | undefined,
  incoming: BotAsyncWatch,
): BotAsyncWatch {
  if (!existing) return incoming;
  const exRev = typeof existing.revision === "number" ? existing.revision : null;
  const inRev = typeof incoming.revision === "number" ? incoming.revision : null;
  if (exRev !== null && inRev !== null) {
    if (inRev > exRev) return incoming;
    if (inRev < exRev) return existing;
    if (!existing.active && incoming.active) return existing;
    if (existing.active && !incoming.active) return incoming;
    return incoming.updatedAt >= existing.updatedAt ? incoming : existing;
  }
  if (incoming.updatedAt > existing.updatedAt) return incoming;
  if (incoming.updatedAt < existing.updatedAt) return existing;
  if (!existing.active && incoming.active) return existing;
  return incoming;
}

/**
 * 严格校验外部授权/配置链接：仅允许 HTTPS 或精确回环 HTTP（localhost / 127.0.0.1 / [::1]），并拒绝含 userinfo 的 URL。
 */
export function validateSafeExternalAuthUrl(rawUrl?: string | null): string | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") {
    return parsed.hostname ? parsed.toString() : null;
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") {
      return parsed.toString();
    }
  }
  return null;
}

export interface BotToolOpsSummary {
  provider?: string;
  watches: BotAsyncWatch[];
  ops: BotToolOp[];
}

export function createDefaultConnectorState(
  provider: PlatformConnectorProvider,
): OAuthCLIConnectorState {
  switch (provider) {
    case "dingtalk":
      return {
        provider: "dingtalk",
        authMode: "oauth_device",
        available: true,
        status: "disconnected",
        scopes: ["dm_send", "dm_read"],
        pendingAuth: null,
      };
    case "antcode":
      return {
        provider: "antcode",
        authMode: "pat",
        available: true,
        status: "disconnected",
        pendingAuth: null,
      };
    case "arena":
      return {
        provider: "arena",
        authMode: "pat",
        available: true,
        status: "disconnected",
        pendingAuth: null,
      };
    case "jiuzhou":
      return {
        provider: "jiuzhou",
        authMode: "oauth_browser",
        available: true,
        status: "disconnected",
        pendingAuth: null,
      };
  }
}

export function createDefaultConnectorsMap(): Record<
  PlatformConnectorProvider,
  OAuthCLIConnectorState
> {
  return {
    dingtalk: createDefaultConnectorState("dingtalk"),
    antcode: createDefaultConnectorState("antcode"),
    arena: createDefaultConnectorState("arena"),
    jiuzhou: createDefaultConnectorState("jiuzhou"),
  };
}

/** 将统一异步监听记录投影为钉钉协同跟进视图模型（兼容单聊与群聊监控）。 */
export function asyncWatchToExternalThread(w: BotAsyncWatch): BotExternalThread {
  let meta: {
    peerName?: string;
    groupName?: string;
    role?: string;
    purpose?: string;
    urgency?: string;
    routineId?: string;
    sentAt?: number;
    replySummary?: string;
  } = {};
  if (w.metaJson) {
    try {
      meta = JSON.parse(w.metaJson) as typeof meta;
    } catch {
      // 忽略格式异常的 metaJson
    }
  }
  const isGroupWatch = w.watchKind === "group_watch";
  const rawStatus = (w.lastStatus || "").toLowerCase();
  const status: BotExternalThread["status"] =
    !w.active && (isGroupWatch || (rawStatus !== "replied" && rawStatus !== "escalated"))
      ? "closed"
      : rawStatus === "replied"
        ? "replied"
        : rawStatus === "escalated"
          ? "escalated"
          : rawStatus === "watching" || isGroupWatch
            ? "watching"
            : "awaiting_reply";
  return {
    id: w.id,
    botId: w.botId,
    routineId: meta.routineId || w.scopeKey || undefined,
    channel: w.watchKind === "group_watch" ? "dingtalk_group_watch" : "dingtalk_dm",
    peerName: meta.peerName || meta.groupName || w.targetSummary || w.externalRefId || "同事",
    peerId: w.externalRefId,
    role: meta.role,
    purpose: meta.purpose || w.targetSummary || "钉钉跟进",
    urgency: meta.urgency,
    status,
    replySummary: meta.replySummary,
    sentAt: meta.sentAt || w.startedAt,
    lastCheckedAt: w.lastCheckedAt,
    nextCheckAt: w.nextPollAt,
    updatedAt: w.updatedAt,
  };
}

export type DeviceSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface DeviceProjectInfo {
  name: string;
  path: string;
  branch?: string;
  dirty?: boolean;
  kind?: string;
}

export interface UserDevice {
  id: string;
  userId: string;
  name: string;
  hostname: string;
  os: string;
  arch: string;
  maxSandboxMode: DeviceSandboxMode;
  allowedDirs: string[];
  projects: DeviceProjectInfo[];
  codexVersion?: string;
  online: boolean;
  lastSeenAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface BotDeviceGrantView {
  device: UserDevice;
  granted: boolean;
  sandboxMode: DeviceSandboxMode;
  effectiveMode: DeviceSandboxMode;
  defaultProject?: string;
}

export interface DeviceCodexJob {
  id: string;
  botId: string;
  deviceId: string;
  routineId?: string;
  projectName: string;
  projectPath: string;
  prompt: string;
  sandboxMode: DeviceSandboxMode;
  effort?: string;
  codexThreadId?: string;
  codexTurnId?: string;
  status:
    | "queued_offline"
    | "pending_approval"
    | "running"
    | "awaiting_approval"
    | "completed"
    | "failed"
    | "interrupted"
    | "cancelled";
  lastStep?: string;
  outputText?: string;
  diffStat?: string;
  diffArtifactId?: string;
  errorText?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface DevicePairingAppInit {
  pairingId: string;
  code: string;
  command: string;
  installCommand?: string;
  oneLineCommand?: string;
  expiresAt: number;
}

export interface DevicePairingPreview {
  code: string;
  deviceName: string;
  hostname: string;
  os: string;
  arch: string;
  allowedDirs: string[];
  maxSandboxMode: DeviceSandboxMode;
  expiresAt: number;
}

export interface StreamingDraft {
  messageId: string;
  text: string;
  steps: StepSummary[];
}

export type BotWorkspaceView = "chat" | "inbox" | "services" | "account";
export type BotInspectorTab = "overview" | "routines" | "library" | "computer";

export interface QuickBotTemplate {
  key: string;
  title: string;
  subtitle: string;
  shape: AvatarShape;
  color: string;
  requiresDingTalk?: boolean;
}

export const AVATAR_SHAPES: readonly AvatarShape[] = [
  "cloud",
  "blob",
  "house",
  "pumpkin",
  "drop",
  "berry",
  "star",
  "mint",
];

export const AVATAR_COLORS: readonly string[] = [
  "#FF6B1A",
  "#10B981",
  "#0A84FF",
  "#F97316",
  "#EF4444",
  "#EC4899",
  "#8B5CF6",
  "#14B8A6",
];

export const QUICK_BOT_TEMPLATES: readonly QuickBotTemplate[] = [
  {
    key: "dingtalk-assistant",
    title: "蚂蚁钉工作管家",
    subtitle: "帮我联系同事、跟进答复与推进跨团队协作",
    shape: "cloud",
    color: "#0A84FF",
    requiresDingTalk: true,
  },
  {
    key: "research",
    title: "深度调研助手",
    subtitle: "丢给它主题，后台调研并产出结构化简报",
    shape: "cloud",
    color: "#FF6B1A",
  },
  {
    key: "watch",
    title: "持续跟进观察员",
    subtitle: "盯住某件事，没变化保持安静，有进展立刻通知",
    shape: "blob",
    color: "#10B981",
  },
  {
    key: "digest",
    title: "每日情报整理",
    subtitle: "沉淀你的关注偏好，定期整理核心动态",
    shape: "house",
    color: "#8B5CF6",
  },
];

export function detectDeviceTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions()?.timeZone;
    if (typeof tz === "string") {
      const clean = tz.trim();
      if (clean === "UTC" || clean.includes("/")) return clean;
    }
  } catch {
    // Ignore Intl limitations in headless test environments.
  }
  return "";
}

export function formatRelativeTime(ms: number, locale = "zh-CN"): string {
  if (!ms) return "";
  const now = Date.now();
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return locale === "zh-CN" ? "刚刚" : "now";
  const d = new Date(ms);
  const nowDate = new Date(now);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const yesterday = new Date(now - 86_400_000);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return locale === "zh-CN" ? "昨天" : "Yesterday";
  if (diffSec < 7 * 86_400) {
    const days =
      locale === "zh-CN"
        ? ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return days[d.getDay()] ?? `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return locale === "zh-CN"
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatMessageTime(ms: number, locale = "zh-CN"): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const nowDate = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const yesterday = new Date(nowDate.getTime() - 86_400_000);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return locale === "zh-CN" ? `昨天 ${hh}:${mm}` : `Yesterday ${hh}:${mm}`;
  if (d.getFullYear() === nowDate.getFullYear()) {
    return locale === "zh-CN"
      ? `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
      : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function formatNextRunTime(ms: number, nowMs = Date.now(), locale = "zh-CN"): string {
  if (!ms || ms <= 0) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const nowDate = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate();
  if (sameDay) return locale === "zh-CN" ? `今天 ${hh}:${mm}` : `Today ${hh}:${mm}`;
  const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();
  if (isTomorrow) return locale === "zh-CN" ? `明天 ${hh}:${mm}` : `Tomorrow ${hh}:${mm}`;
  if (d.getFullYear() === nowDate.getFullYear()) {
    return locale === "zh-CN"
      ? `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
      : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function computerFriendlyBanner(bot: BotItem | null | undefined, locale = "zh-CN"): string {
  if (!bot) return "";
  if (bot.computerState === "waking") {
    if (bot.computerStage === "still_booting") {
      return locale === "zh-CN"
        ? "还在准备中，你可以先忙别的，好了我直接继续并通知你"
        : "Still getting ready. You can switch away and I will continue in the background.";
    }
    if (bot.computerStage === "loading_memory") {
      return locale === "zh-CN" ? "正在回顾之前的记忆…" : "Loading previous memory…";
    }
    if (locale === "zh-CN") {
      return humanizeBotActivity(bot.computerDetail, "initializing") || "正在准备中…";
    }
    return bot.computerDetail || "Getting ready…";
  }
  if (bot.computerState === "working") {
    if (locale === "zh-CN") {
      return (
        humanizeBotActivity(bot.computerDetail, "working") || "正在后台处理中，你可以随时切换页面…"
      );
    }
    return bot.computerDetail || "Working in the background…";
  }
  return "";
}

export function resolveDingTalkAuthUrls(
  verificationUrl?: string,
  userCode?: string,
): { webUrl: string; appUrl: string } {
  let webUrl = (verificationUrl ?? "").trim();
  const code = (userCode ?? "").trim();
  if (!/^https?:\/\//i.test(webUrl)) {
    return { webUrl: "", appUrl: "" };
  }
  if (
    code &&
    /^https:\/\/login\.dingtalk\.com\/oauth2\/device\/verify\.htm(?:[?#]|$)/i.test(webUrl) &&
    !/[?&](?:user_code|code)=/i.test(webUrl)
  ) {
    const hashIdx = webUrl.indexOf("#");
    const base = hashIdx >= 0 ? webUrl.slice(0, hashIdx) : webUrl;
    const hash = hashIdx >= 0 ? webUrl.slice(hashIdx) : "";
    const sep = base.includes("?") ? "&" : "?";
    webUrl = `${base}${sep}user_code=${encodeURIComponent(code)}${hash}`;
  }
  const isDingTalkHost = /^https:\/\/([a-z0-9-]+\.)*dingtalk\.com(?:[:/]|$)/i.test(webUrl);
  const appUrl = isDingTalkHost
    ? `dingtalk://dingtalkclient/page/link?url=${encodeURIComponent(webUrl)}`
    : "";
  return { webUrl, appUrl };
}
