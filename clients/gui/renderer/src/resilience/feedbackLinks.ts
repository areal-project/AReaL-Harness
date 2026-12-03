/**
 * 双轨反馈最小脱敏摘要与预填 GitHub Issue 链接构造器。
 *
 * 约束：
 * - GitHub Issue URL 仅携带经白名单构造的最小脱敏摘要（版本、平台、错误码、最近产品帧），
 *   绝不塞入完整诊断包、用户描述原文、原始路径、聊天正文或凭据。
 * - URL 总长度与摘要正文均严格有界。
 */
import { getRendererErrorRecords } from "./rendererErrorBuffer.js";

const GITHUB_NEW_ISSUE_BASE = "https://github.com/areal-project/AReaL-Harness/issues/new";
const MAX_SUMMARY_CHARS = 1200;
const ALLOWED_SURFACE = new Set(["desktop", "web", "remote", "startup", "boundary"]);
const SAFE_TOKEN = /^[A-Za-z0-9_.:/-]{1,80}$/;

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

export interface MinimalFeedbackContext {
  surface?: "desktop" | "web" | "remote" | "startup" | "boundary";
  reportId?: string;
  boundaryLevel?: string;
  boundaryScope?: string;
  incidentId?: string;
  reasons?: readonly string[];
  clientVersion?: string;
}

function safeToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_TOKEN.test(trimmed) ? trimmed : undefined;
}

export function buildMinimalRedactedSummary(context: MinimalFeedbackContext = {}): string {
  const surface =
    context.surface && ALLOWED_SURFACE.has(context.surface) ? context.surface : "desktop";
  const version = safeToken(context.clientVersion) ?? "0.1.25";
  const platform =
    typeof navigator !== "undefined" && typeof navigator.platform === "string"
      ? (safeToken(navigator.platform.replace(/\s+/g, "_")) ?? "unknown")
      : "unknown";
  const lines = [
    `AReaL Harness Redacted Diagnostic Summary`,
    `- Surface: ${surface}`,
    `- Version: ${version}`,
    `- Platform: ${platform}`,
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
  const reasons = (context.reasons ?? [])
    .map((r) => safeToken(r))
    .filter((r): r is string => Boolean(r))
    .slice(0, 8);
  if (reasons.length > 0) {
    lines.push(`- Signals: ${reasons.join(", ")}`);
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
  return joined.length > MAX_SUMMARY_CHARS ? joined.slice(0, MAX_SUMMARY_CHARS) : joined;
}

export function buildPrefilledGithubIssueUrl(context: MinimalFeedbackContext = {}): string {
  const summary = buildMinimalRedactedSummary(context);
  const titleCode =
    safeToken(context.boundaryScope) ??
    safeToken(context.reasons?.[0]) ??
    getRendererErrorRecords().at(-1)?.errorCode ??
    "issue";
  const title = `[Feedback] ${titleCode}`.slice(0, 100);
  const body = [
    "### Description",
    "<!-- Describe what happened and steps to reproduce -->",
    "",
    "### Redacted Diagnostic Summary",
    "```text",
    summary,
    "```",
    "",
    "<!-- Optional: attach the exported full redacted diagnostics JSON if needed -->",
  ].join("\n");
  const params = new URLSearchParams({ title, body });
  return `${GITHUB_NEW_ISSUE_BASE}?${params.toString()}`;
}
