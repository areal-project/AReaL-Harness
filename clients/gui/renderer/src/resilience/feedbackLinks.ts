/**
 * GitHub Issues 脱敏诊断摘要与预填链接构造器。
 *
 * 约束：
 * - 所有诊断字段均经白名单与 token 校验提取（版本、OS/架构、连接与宿主态、异常检查项、
 *   隔离计数、脱敏 panic 位置帧、Main 失败操作、模型请求失败分布、Renderer 产品栈帧），
 *   绝不把完整诊断包、聊天正文、凭据、供应商域名、模型名或本机路径塞入 URL。
 * - `userDescription` 仅由用户在反馈弹窗主动输入并点击“前往 GitHub 反馈”时传入；
 *   自动崩溃/ErrorBoundary 入口绝不传入任何自由文本。
 * - 摘要与预填正文均严格有界，保证最终 URL 远低于 GitHub 限制。
 */
import { getRendererErrorRecords } from "./rendererErrorBuffer.js";

const GITHUB_NEW_ISSUE_BASE = "https://github.com/areal-project/AReaL-Harness/issues/new";
const MAX_SUMMARY_CHARS = 1800;
const MAX_DESCRIPTION_CHARS = 1400;
const ALLOWED_SURFACE = new Set(["desktop", "web", "remote", "startup", "boundary"]);
const SAFE_TOKEN = /^[A-Za-z0-9_.:/@-]{1,80}$/;
const SAFE_LOCATION = /^[A-Za-z0-9_./-]{1,120}(?::\d{1,6}){0,2}$/;

type ExternalOpener = (url: string) => Promise<void> | void;
let registeredExternalOpener: ExternalOpener | null = null;

/** 由 desktop-services.ts 在桌面端注册原生 openExternal 适配器，避免 ErrorBoundary 落入被拒绝的 window.open。 */
export function registerExternalOpener(opener: ExternalOpener | null): () => void {
  registeredExternalOpener = opener;
  return () => {
    if (registeredExternalOpener === opener) {
      registeredExternalOpener = null;
    }
  };
}

export function openFeedbackUrl(url: string): void {
  if (registeredExternalOpener) {
    void Promise.resolve(registeredExternalOpener(url)).catch(() => {});
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export interface RuntimeSnapshotHints {
  connectionState?: string;
  hostVersion?: string;
  serviceState?: string;
  lifecyclePhase?: string;
  networkPolicyStatus?: string;
  networkPolicyReason?: string;
  updateState?: string;
  recallReasons?: readonly string[];
}

export interface MinimalFeedbackContext {
  surface?: "desktop" | "web" | "remote" | "startup" | "boundary";
  reportId?: string;
  boundaryLevel?: string;
  boundaryScope?: string;
  incidentId?: string;
  reasons?: readonly string[];
  clientVersion?: string;
  /** 仅限用户在反馈弹窗主动填写并点击“前往 GitHub 反馈”时传入。 */
  userDescription?: string;
  /** 仅含当前内存快照中的安全枚举与版本号（绝不含路径/项目名/对话）。 */
  runtime?: RuntimeSnapshotHints;
  /** 可选的经 Main/Host 白名单脱敏后的诊断 JSON 字符串，仅提炼其中高信噪比排查信号。 */
  diagnosticsJson?: string | null;
}

interface ExtractedDiagnosticsDigest {
  appVersion?: string;
  osArch?: string;
  osRelease?: string;
  electron?: string;
  packaged?: boolean;
  hostMode?: string;
  hostVersion?: string;
  hostService?: string;
  updateState?: string;
  stopState?: string;
  failingChecks: string[];
  quarantines: string[];
  faultEvents: string[];
  panics: string[];
  mainEvents: string[];
  modelFailures: string[];
  primaryCode?: string;
}

function safeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_TOKEN.test(trimmed) ? trimmed : undefined;
}

function safeLocation(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..")) return undefined;
  return SAFE_LOCATION.test(trimmed) ? trimmed : undefined;
}

function safeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 从已经白名单投影的诊断 JSON 中进一步提炼高信噪比排查摘要；所有标量再次过白名单正则校验。 */
function extractDiagnosticsDigest(
  diagnosticsJson: string | null | undefined,
): ExtractedDiagnosticsDigest | null {
  if (!diagnosticsJson || typeof diagnosticsJson !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticsJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const digest: ExtractedDiagnosticsDigest = {
    failingChecks: [],
    quarantines: [],
    faultEvents: [],
    panics: [],
    mainEvents: [],
    modelFailures: [],
  };

  // 1. 从 runs 读取最新 Main 运行头与近期失败/崩溃事件
  const runs = Array.isArray(parsed.runs) ? parsed.runs.filter(isRecord) : [];
  const mainRuns = runs
    .filter((run) => isRecord(run.header) && run.header.role === "main")
    .sort((a, b) =>
      String((b.header as Record<string, unknown>).startedAt ?? "").localeCompare(
        String((a.header as Record<string, unknown>).startedAt ?? ""),
      ),
    );
  const latestMainHeader = isRecord(mainRuns[0]?.header) ? mainRuns[0].header : undefined;
  if (latestMainHeader) {
    digest.appVersion = safeToken(latestMainHeader.appVersion);
    const plat = safeToken(latestMainHeader.platform);
    const arch = safeToken(latestMainHeader.arch);
    if (plat && arch) digest.osArch = `${plat}/${arch}`;
    else if (plat) digest.osArch = plat;
    digest.osRelease = safeToken(latestMainHeader.osRelease);
    digest.electron = safeToken(latestMainHeader.electron);
    if (typeof latestMainHeader.packaged === "boolean") {
      digest.packaged = latestMainHeader.packaged;
    }
  }

  const seenMainEvents = new Set<string>();
  for (const run of runs.slice(0, 4)) {
    const header = isRecord(run.header) ? run.header : undefined;
    const role = safeToken(header?.role) ?? "app";
    if (run.status === "termination-unconfirmed") {
      const item = `${role}:termination-unconfirmed`;
      if (!seenMainEvents.has(item)) {
        seenMainEvents.add(item);
        digest.mainEvents.push(item);
      }
    }
    const events = Array.isArray(run.events) ? run.events : [];
    for (let i = events.length - 1; i >= 0 && digest.mainEvents.length < 4; i--) {
      const ev = events[i];
      if (!isRecord(ev)) continue;
      const type = safeToken(ev.type);
      if (!type) continue;
      let label: string | undefined;
      if (
        (type === "operation" || type === "command-complete" || type === "model-configuration") &&
        (ev.outcome === "failed" || ev.outcome === "unknown")
      ) {
        const name = safeToken(ev.name) ?? safeToken(ev.command) ?? safeToken(ev.phase) ?? type;
        const code = safeToken(ev.code) ?? safeToken(ev.outcome) ?? "failed";
        label = `${name}:${code}`;
        if (!digest.primaryCode && code !== "failed" && code !== "unknown") {
          digest.primaryCode = code;
        }
      } else if (
        [
          "renderer-gone",
          "child-process-gone",
          "uncaught-exception",
          "unhandled-rejection",
          "desktop-exit-timeout",
          "socket-error",
          "desktop-spawn-error",
        ].includes(type)
      ) {
        const detail =
          safeToken(ev.code) ?? safeToken(ev.reason) ?? safeToken(ev.stage) ?? safeToken(ev.cause);
        label = detail ? `${type}:${detail}` : type;
        if (!digest.primaryCode) digest.primaryCode = type;
      }
      if (label && !seenMainEvents.has(label)) {
        seenMainEvents.add(label);
        digest.mainEvents.push(label);
      }
    }
  }

  // 2. Host 诊断摘要（在线或离线兜底）
  if (isRecord(parsed.host)) {
    const host = parsed.host;
    digest.hostMode = safeToken(host.mode);
    digest.hostVersion = safeToken(host.hostVersion);
    if (!digest.osArch) {
      const hos = safeToken(host.os);
      const harch = safeToken(host.arch);
      if (hos && harch) digest.osArch = `${hos}/${harch}`;
    }
    if (isRecord(host.serviceRun)) {
      const sr = host.serviceRun;
      const parts: string[] = [];
      if (typeof sr.active === "boolean") parts.push(sr.active ? "active" : "inactive");
      const crashes = safeCount(sr.crashCount);
      if (crashes && crashes > 0) parts.push(`crashes=${crashes}`);
      if (sr.crashLoopStopped === true) {
        parts.push("crashLoopStopped");
        if (!digest.primaryCode) digest.primaryCode = "crashLoopStopped";
      }
      const lastExit = safeToken(sr.lastExitKind);
      if (lastExit) parts.push(`lastExit=${lastExit}`);
      if (parts.length > 0) digest.hostService = parts.join(",");
    }
    const upd = safeToken(host.updateState);
    if (upd && upd !== "none") digest.updateState = upd;
    const stp = safeToken(host.stopState);
    if (stp && stp !== "none" && stp !== "completed") digest.stopState = stp;

    if (Array.isArray(host.checks)) {
      for (const check of host.checks) {
        if (!isRecord(check)) continue;
        const id = safeToken(check.id);
        const status = safeToken(check.status);
        if (!id || !status || status === "ok" || status === "notConfigured") continue;
        const code = safeToken(check.code);
        digest.failingChecks.push(code ? `${id}:${status}:${code}` : `${id}:${status}`);
        if (!digest.primaryCode && status === "error") {
          digest.primaryCode = code ?? id;
        }
        if (digest.failingChecks.length >= 6) break;
      }
    }

    if (isRecord(host.quarantines)) {
      for (const key of [
        "projectRegistrations",
        "journals",
        "operations",
        "vaultOperations",
        "subscriptionOperations",
        "other",
      ]) {
        const n = safeCount(host.quarantines[key]);
        if (n && n > 0) digest.quarantines.push(`${key}=${n}`);
      }
    }

    if (Array.isArray(host.faultEvents)) {
      for (const ev of host.faultEvents.slice(-3)) {
        if (!isRecord(ev)) continue;
        const code = safeToken(ev.code);
        const scope = safeToken(ev.scope);
        if (!code) continue;
        digest.faultEvents.push(scope ? `${code}@${scope}` : code);
        if (!digest.primaryCode) digest.primaryCode = code;
      }
    }

    if (Array.isArray(host.panics)) {
      for (const panic of host.panics.slice(0, 2)) {
        if (!isRecord(panic)) continue;
        const role = safeToken(panic.role) ?? "host";
        const loc = safeLocation(panic.location);
        const frames = Array.isArray(panic.frames) ? panic.frames : [];
        const firstFrame = isRecord(frames[0]) ? frames[0] : undefined;
        const frameFile = safeLocation(firstFrame?.file);
        const frameLine = safeCount(firstFrame?.line);
        const frameLoc = frameFile ? `${frameFile}${frameLine ? `:${frameLine}` : ""}` : undefined;
        const where = loc ?? frameLoc ?? "unknown";
        digest.panics.push(`${role}@${where}`);
        if (!digest.primaryCode) digest.primaryCode = "hostPanic";
      }
    }
  }

  // 3. 模型请求近期失败分类聚合（绝不含域名、模型名、提示词）
  if (Array.isArray(parsed.modelRequests)) {
    const counts = new Map<string, number>();
    for (const req of parsed.modelRequests) {
      if (!isRecord(req)) continue;
      const outcome = safeToken(req.outcome);
      if (outcome !== "failed" && outcome !== "interrupted_or_unfinished") continue;
      const status = safeCount(req.httpStatus);
      const errObj = isRecord(req.error) ? req.error : undefined;
      const errCode =
        safeToken(errObj?.code) ?? safeToken(errObj?.type) ?? safeToken(errObj?.reason) ?? outcome;
      const bucket = status ? `http_${status}/${errCode}` : errCode;
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    digest.modelFailures = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([bucket, count]) => `${bucket} x${count}`);
  }

  return digest;
}

export function buildMinimalRedactedSummary(context: MinimalFeedbackContext = {}): string {
  const surface =
    context.surface && ALLOWED_SURFACE.has(context.surface) ? context.surface : "desktop";
  const digest = extractDiagnosticsDigest(context.diagnosticsJson);
  const version = safeToken(context.clientVersion) ?? digest?.appVersion ?? "0.1.27";
  const fallbackPlatform =
    typeof navigator !== "undefined" && typeof navigator.platform === "string"
      ? (safeToken(navigator.platform.replace(/\s+/g, "_")) ?? "unknown")
      : "unknown";
  const platformParts = [
    digest?.osArch ?? fallbackPlatform,
    digest?.osRelease ? `os/${digest.osRelease}` : undefined,
    digest?.electron ? `electron/${digest.electron}` : undefined,
    digest?.packaged === true ? "packaged" : digest?.packaged === false ? "dev" : undefined,
  ].filter((part): part is string => Boolean(part));

  const lines = [
    `AReaL Harness Redacted Diagnostic Summary`,
    `- Surface: ${surface}`,
    `- Version: ${version}`,
    `- Platform: ${platformParts.join(" ")}`,
    `- Timestamp: ${new Date().toISOString()}`,
  ];

  const reportId = safeToken(context.reportId);
  if (reportId) lines.push(`- ReportId: ${reportId}`);
  const incidentId = safeToken(context.incidentId);
  if (incidentId) lines.push(`- IncidentId: ${incidentId}`);
  const level = safeToken(context.boundaryLevel);
  const scope = safeToken(context.boundaryScope);
  if (level || scope) {
    lines.push(`- Boundary: ${level ?? "unknown"}/${scope ?? "unknown"}`);
  }

  // 运行态安全枚举（来自实时内存快照 + 脱敏诊断包）
  const rt = context.runtime;
  const hostVersion = safeToken(rt?.hostVersion) ?? digest?.hostVersion;
  const connState = safeToken(rt?.connectionState);
  const svcState = safeToken(rt?.serviceState);
  const lifecyclePhase = safeToken(rt?.lifecyclePhase);
  const hostMeta = [
    hostVersion ? `v${hostVersion}` : undefined,
    digest?.hostMode ? `mode=${digest.hostMode}` : undefined,
    connState ? `conn=${connState}` : undefined,
    svcState ? `service=${svcState}` : undefined,
    lifecyclePhase ? `lifecycle=${lifecyclePhase}` : undefined,
  ].filter((item): item is string => Boolean(item));
  if (hostMeta.length > 0) {
    lines.push(`- Host: ${hostMeta.join(", ")}`);
  }

  const netStatus = safeToken(rt?.networkPolicyStatus);
  const netReason = safeToken(rt?.networkPolicyReason);
  if (netStatus && netStatus !== "applied") {
    lines.push(`- NetworkPolicy: ${netReason ? `${netStatus} (${netReason})` : netStatus}`);
  }
  const updateState = safeToken(rt?.updateState) ?? digest?.updateState;
  if (updateState && updateState !== "idle" && updateState !== "none") {
    lines.push(`- UpdateState: ${updateState}`);
  }
  if (digest?.stopState) {
    lines.push(`- StopState: ${digest.stopState}`);
  }
  if (digest?.hostService) {
    lines.push(`- HostService: ${digest.hostService}`);
  }

  const mergedReasons = [...(context.reasons ?? []), ...(rt?.recallReasons ?? [])]
    .map((r) => safeToken(r))
    .filter((r): r is string => Boolean(r));
  const uniqueReasons = [...new Set(mergedReasons)].slice(0, 8);
  if (uniqueReasons.length > 0) {
    lines.push(`- Signals: ${uniqueReasons.join(", ")}`);
  }

  if (digest && digest.failingChecks.length > 0) {
    lines.push(`- HostChecks: ${digest.failingChecks.join(", ")}`);
  }
  if (digest && digest.quarantines.length > 0) {
    lines.push(`- Quarantines: ${digest.quarantines.join(", ")}`);
  }
  if (digest && digest.faultEvents.length > 0) {
    lines.push(`- FaultEvents: ${digest.faultEvents.join(", ")}`);
  }
  if (digest && digest.panics.length > 0) {
    lines.push(`- HostPanics: ${digest.panics.join(", ")}`);
  }
  if (digest && digest.mainEvents.length > 0) {
    lines.push(`- MainEvents: ${digest.mainEvents.join(", ")}`);
  }
  if (digest && digest.modelFailures.length > 0) {
    lines.push(`- ModelFailures: ${digest.modelFailures.join(", ")}`);
  }

  const recent = getRendererErrorRecords().slice(-3);
  if (recent.length > 0) {
    lines.push("- RecentErrors:");
    for (const rec of recent) {
      const topFrame = rec.frames[0]
        ? `${rec.frames[0].file}${rec.frames[0].line ? `:${rec.frames[0].line}` : ""}`
        : "no-product-frame";
      const codePart = rec.errorCode ? `/${rec.errorCode}` : "";
      lines.push(
        `  - [${rec.source}] ${rec.errorName}${codePart} (${rec.scope ?? "global"} @ ${topFrame})`,
      );
    }
  }

  const joined = lines.join("\n");
  return joined.length > MAX_SUMMARY_CHARS
    ? `${joined.slice(0, MAX_SUMMARY_CHARS - 3)}...`
    : joined;
}

function formatUserDescription(raw: string | undefined): string {
  if (!raw) return "<!-- Describe what happened and steps to reproduce -->";
  const trimmed = raw.trim();
  if (!trimmed) return "<!-- Describe what happened and steps to reproduce -->";
  if (trimmed.length <= MAX_DESCRIPTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_DESCRIPTION_CHARS)}\n\n<!-- Truncated for URL length; paste remaining details or attach the exported report JSON. -->`;
}

export function buildPrefilledGithubIssueUrl(context: MinimalFeedbackContext = {}): string {
  const digest = extractDiagnosticsDigest(context.diagnosticsJson);
  const summary = buildMinimalRedactedSummary(context);
  const version = safeToken(context.clientVersion) ?? digest?.appVersion ?? "0.1.27";
  const osTag = digest?.osArch;
  const envSuffix = osTag ? `(${version}, ${osTag})` : `(${version})`;

  const primarySignal =
    safeToken(context.boundaryScope) ??
    digest?.primaryCode ??
    safeToken(context.reasons?.[0]) ??
    safeToken(context.runtime?.recallReasons?.[0]) ??
    getRendererErrorRecords().at(-1)?.errorCode;

  const firstDescLine = context.userDescription
    ?.trim()
    .split(/\r?\n/, 1)[0]
    ?.replace(/\s+/g, " ")
    .trim();

  const titleSubject =
    firstDescLine && firstDescLine.length > 0
      ? firstDescLine.slice(0, 60)
      : (primarySignal ?? "issue");
  const title = `[Bug] ${titleSubject} ${envSuffix}`.slice(0, 120);

  const body = [
    "### Description",
    formatUserDescription(context.userDescription),
    "",
    "### Redacted Diagnostic Summary",
    "```text",
    summary,
    "```",
    "",
    "<!-- Optional: drag & drop screenshots or the exported redacted report JSON here -->",
  ].join("\n");
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_NEW_ISSUE_BASE}?${params.toString()}`;
}
