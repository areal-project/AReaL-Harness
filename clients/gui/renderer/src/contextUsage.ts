export { modelUsage, generationStats } from "./services.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { currentErrorText } from "./errors/currentErrorText.js";
import type {
  ContextPartKind,
  ContextUsageResponse,
  GenerationStats,
} from "../../packages/runtime-client/core.js";
import type { Action, Data } from "./services.js";

export const contextLabels: Record<ContextPartKind, string> = {
  systemPrompt: "System prompt",
  rules: "项目与用户规则",
  skills: "Skills",
  toolDefinitions: "工具定义",
  conversation: "对话",
  summary: "压缩摘要",
  attachments: "引用文件与附件",
  toolResults: "工具返回内容",
  other: "其他",
};
const CONTEXT_USAGE_CACHE_LIMIT = 64;
// 按完整 scopeKey 缓存已确认的上下文读数：切走会话再切回时（Composer/ContextMeter 重挂）
// 首帧直接复用同代际同配置读数，避免圆环先闪回 0 再重绘；同时后台仍静默校验更新。
const contextUsageCache = new Map<string, ContextUsageResponse>();

function readCachedContextUsage(scopeKey: string): ContextUsageResponse | null {
  const cached = contextUsageCache.get(scopeKey);
  if (!cached) return null;
  contextUsageCache.delete(scopeKey);
  contextUsageCache.set(scopeKey, cached);
  return cached;
}

function writeCachedContextUsage(scopeKey: string, value: ContextUsageResponse) {
  contextUsageCache.delete(scopeKey);
  contextUsageCache.set(scopeKey, value);
  if (contextUsageCache.size > CONTEXT_USAGE_CACHE_LIMIT) {
    const oldest = contextUsageCache.keys().next().value;
    if (oldest !== undefined) contextUsageCache.delete(oldest);
  }
}

export function resetContextUsageCache() {
  contextUsageCache.clear();
}

// 每轮 usage 可能累计多次模型请求，优先使用末次请求，不能把多次累计量当作窗口占用。
export function historicalContext(
  turns: readonly Data[] | undefined,
  windowTokens: number | undefined,
) {
  const last = turns?.at(-1);
  if (!last || !windowTokens || windowTokens <= 0 || !Number.isFinite(windowTokens)) return;
  const activities = last.trace?.activities;
  const measured = (usage: Data | undefined) => {
    if (!usage || !Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens))
      return;
    const tokens = usage.inputTokens + usage.outputTokens;
    if (tokens > 0 && tokens <= windowTokens) return { tokens, windowTokens };
  };
  if (Array.isArray(activities)) {
    let sawModel = false;
    for (let i = activities.length - 1; i >= 0; i--) {
      const activity = activities[i];
      if (activity.kind !== "model") continue;
      sawModel = true;
      if (activity.status !== "completed") continue;
      const result = measured(activity.usage);
      if (result) return result;
    }
    if (sawModel) return;
  }
  if (last.generation?.usageRequests > 1 || last.generation?.missingUsageRequests > 0) return;
  return measured(last.usage);
}

export function useContextUsage(
  project: Data,
  thread: Data | undefined,
  action: Action,
  enabled = true,
) {
  const last = thread?.turns?.at(-1),
    config = project.configurations?.[thread?.id ?? ""] ?? thread?.desktop?.configuration;
  const active = last?.status === "inProgress";
  const selectedModel = Array.isArray(project.models)
    ? project.models.find((model: Data) =>
        config?.model
          ? model.providerId === config.model.providerId && model.modelId === config.model.modelId
          : !model.providerId,
      )
    : undefined;
  const modelCapacity = selectedModel && [
    selectedModel.providerRevision,
    selectedModel.contextWindowTokens,
    selectedModel.effectiveContextWindowTokens,
    selectedModel.reportedWindowTokens,
    selectedModel.reportedWindowSource,
    selectedModel.userBudgetTokens,
    selectedModel.windowSource,
  ];
  const effectiveWindowTokens =
    last?.configuration?.contextWindow?.windowTokens ??
    config?.contextWindow?.windowTokens ??
    selectedModel?.effectiveContextWindowTokens ??
    config?.resolvedParameters?.contextWindowTokens ??
    selectedModel?.contextWindowTokens ??
    selectedModel?.parameters?.contextWindowTokens;
  // 身份、连接代际或模型/容量配置变更必须立即失效旧读数；仅补齐默认思考强度等 inspection 字段不重置读数。
  const scopeKey = JSON.stringify([
    project.id,
    project.state?.connected,
    project.core?.instanceId,
    project.core?.connectionGeneration,
    thread?.id,
    config?.revision,
    config?.model,
    effectiveWindowTokens,
    modelCapacity,
  ]);
  // 跨冷启连接切换与新轮次首请求组装期间按同会话同模型保留最近确认读数，避免圆环先闪回 0% 再恢复。
  const retentionIdentity = JSON.stringify([
    project.id,
    thread?.id ?? null,
    config?.model ?? null,
    effectiveWindowTokens ?? null,
  ]);
  const initialCached = readCachedContextUsage(scopeKey);
  const [result, setResult] = useState<ContextUsageResponse | null>(initialCached),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const retainedReadingRef = useRef<{
    identity: string;
    tokens: number;
    windowTokens: number;
  } | null>(null);
  const acceptedScope = useRef<string | null>(initialCached ? scopeKey : null);
  const scopeGeneration = useRef(0),
    inFlight = useRef<{ generation: number; scope: string } | null>(null),
    pendingRefresh = useRef(false);
  const refreshKey = JSON.stringify([
    last?.id,
    last?.status,
    last?.items?.length,
    thread?.contextCheckpoint?.compactions,
    thread?.toolsetRevision,
  ]);
  const latest = useRef({
    action,
    projectId: project.id,
    connected: Boolean(project.state?.connected),
    threadId: thread?.id,
    active,
    configRevision: config?.revision,
    enabled,
    scopeKey,
  });
  latest.current = {
    action,
    projectId: project.id,
    connected: Boolean(project.state?.connected),
    threadId: thread?.id,
    active,
    configRevision: config?.revision,
    enabled,
    scopeKey,
  };
  const read = useCallback(async () => {
    const snap = latest.current;
    if (!snap.threadId || !snap.connected) return;
    const generation = scopeGeneration.current;
    if (inFlight.current?.generation === generation) {
      pendingRefresh.current = true;
      return;
    }
    const requestedScope = snap.scopeKey;
    const requestedThreadId = snap.threadId;
    const initialLoad = acceptedScope.current !== requestedScope;
    inFlight.current = { generation, scope: requestedScope };
    pendingRefresh.current = false;
    if (initialLoad) setBusy(true);
    setError("");
    try {
      const value = await snap.action("manage", {
        projectId: snap.projectId,
        threadId: requestedThreadId,
        operation: "context",
        offset: 0,
        limit: 1,
      });
      const current = latest.current;
      if (
        generation !== scopeGeneration.current ||
        requestedScope !== current.scopeKey ||
        value.threadId !== current.threadId
      )
        return;
      if (
        !current.active &&
        typeof current.configRevision === "number" &&
        value.contextUsage.basis.configurationRevision !== current.configRevision
      )
        return;
      const hadAccepted = acceptedScope.current === requestedScope;
      acceptedScope.current = requestedScope;
      setResult((previous) => {
        // 同会话同模型新轮次尚未组装首请求时，保留已确认的 Ready 读数，避免进度环与提示闪回空态。
        const keepReady =
          hadAccepted &&
          previous?.contextUsage.kind === "ready" &&
          value.contextUsage.kind === "unavailable" &&
          value.contextUsage.reason === "awaitingRequest";
        const next = keepReady ? { ...value, contextUsage: previous.contextUsage } : value;
        writeCachedContextUsage(requestedScope, next);
        return next;
      });
    } catch (cause) {
      if (generation === scopeGeneration.current && requestedScope === latest.current.scopeKey)
        setError(currentErrorText(cause));
    } finally {
      if (inFlight.current?.generation === generation) {
        inFlight.current = null;
        if (generation === scopeGeneration.current) setBusy(false);
        if (
          pendingRefresh.current &&
          generation === scopeGeneration.current &&
          latest.current.enabled
        ) {
          pendingRefresh.current = false;
          void read();
        }
      }
    }
  }, []);
  useEffect(() => {
    scopeGeneration.current++;
    inFlight.current = null;
    pendingRefresh.current = false;
    const cached = readCachedContextUsage(scopeKey);
    acceptedScope.current = cached ? scopeKey : null;
    setBusy(false);
    setResult(cached);
    setError("");
    return () => {
      scopeGeneration.current++;
      inFlight.current = null;
      pendingRefresh.current = false;
    };
  }, [scopeKey]);
  useEffect(() => {
    if (!enabled) return;
    void read();
  }, [enabled, scopeKey, refreshKey, read]);
  useEffect(() => {
    if (!enabled || !active) return;
    const timer = window.setInterval(() => void read(), 1500);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, active, scopeKey, read]);
  const current = acceptedScope.current === scopeKey ? result : initialCached;
  const unavailableReason =
    current?.contextUsage.kind === "unavailable" ? current.contextUsage.reason : undefined;
  if (
    retainedReadingRef.current &&
    (retainedReadingRef.current.identity !== retentionIdentity ||
      unavailableReason === "instructionBasisChanged" ||
      unavailableReason === "modelUnavailable")
  ) {
    retainedReadingRef.current = null;
  }
  if (
    current?.contextUsage.kind === "ready" &&
    current.contextUsage.budget?.windowTokens &&
    current.contextUsage.budget.windowTokens > 0
  ) {
    retainedReadingRef.current = {
      identity: retentionIdentity,
      tokens: current.contextUsage.estimate.tokens,
      windowTokens: current.contextUsage.budget.windowTokens,
    };
  }
  const directHistorical =
    !active &&
    current?.contextUsage.kind !== "ready" &&
    unavailableReason !== "instructionBasisChanged"
      ? historicalContext(
          thread?.turns,
          current?.contextUsage.budget?.windowTokens ?? effectiveWindowTokens,
        )
      : undefined;
  if (directHistorical) {
    retainedReadingRef.current = {
      identity: retentionIdentity,
      tokens: directHistorical.tokens,
      windowTokens: directHistorical.windowTokens,
    };
  }
  const historical =
    directHistorical ??
    (current?.contextUsage.kind !== "ready" &&
    unavailableReason !== "instructionBasisChanged" &&
    unavailableReason !== "modelUnavailable" &&
    retainedReadingRef.current?.identity === retentionIdentity
      ? {
          tokens: retainedReadingRef.current.tokens,
          windowTokens: retainedReadingRef.current.windowTokens,
        }
      : undefined);
  return { result: current, historical, error, busy, read };
}

export const tokenCount = (value: number) =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
export const generationRate = (value: GenerationStats | null | undefined) =>
  value && value.measuredRequests > 0 && value.durationMs > 0
    ? (value.outputTokens * 1000) / value.durationMs
    : null;
