import type { Data } from "../services.js";

const HANDOFF_CONFIG_LIMIT = 32;
// 跨 Draft -> Active 与冷/持久化 -> 在线交接保留同会话已确认的配置快照，
// 避免 session.open 或 refreshInspections 到达前闪现占位条、默认模型未知或思考强度跳变。
const handoffConfigCache = new Map<string, Data>();

function handoffKey(projectId: string, threadId: string) {
  return `${projectId}:${threadId}`;
}

function sameModelConfig(cached: Data | undefined, authoritative: Data): boolean {
  if (!cached) return false;
  if (authoritative.model === undefined) return true;
  if (cached.model === null && authoritative.model === null) {
    // 隐式默认模型须按 defaultModelRevision 围栏隔离，不得跨默认版本复用旧名称或旧解析参数；
    // 仅刚由草稿创建交接（尚未拿到权威 defaultModelRevision）的首个快照可承接一次并绑定当前版本。
    if (cached.defaultModelRevision != null || authoritative.defaultModelRevision != null) {
      if (cached.fromDraft === true && cached.defaultModelRevision == null) return true;
      return cached.defaultModelRevision === authoritative.defaultModelRevision;
    }
    return cached.fromDraft === true;
  }
  if (!cached.model || !authoritative.model) return false;
  return (
    cached.model.providerId === authoritative.model.providerId &&
    cached.model.modelId === authoritative.model.modelId
  );
}

export function recordComposerConfigHandoff(projectId: string, threadId: string, config: Data) {
  if (!projectId || !threadId) return;
  const key = handoffKey(projectId, threadId);
  handoffConfigCache.delete(key);
  handoffConfigCache.set(key, config);
  if (handoffConfigCache.size > HANDOFF_CONFIG_LIMIT) {
    const oldest = handoffConfigCache.keys().next().value;
    if (oldest !== undefined) handoffConfigCache.delete(oldest);
  }
}

export function readComposerConfigHandoff(projectId: string, threadId: string): Data | undefined {
  if (!projectId || !threadId) return undefined;
  return handoffConfigCache.get(handoffKey(projectId, threadId));
}

export function clearComposerConfigHandoff() {
  handoffConfigCache.clear();
}

export function resolveComposerConfig(
  projectId: string,
  threadId: string,
  authoritative: Data | undefined,
): Data | undefined {
  const cached = readComposerConfigHandoff(projectId, threadId);
  if (!authoritative) return cached;

  const sameModel = sameModelConfig(cached, authoritative);

  let resolvedParameters = authoritative.resolvedParameters;
  if (!resolvedParameters && sameModel && cached?.resolvedParameters) {
    resolvedParameters = {
      ...cached.resolvedParameters,
      ...authoritative.parameters,
    };
  }

  let modelName = authoritative.modelName;
  if (!modelName && authoritative.model === null && sameModel && cached?.modelName) {
    modelName = cached.modelName;
  }

  const merged: Data =
    resolvedParameters !== authoritative.resolvedParameters || modelName !== authoritative.modelName
      ? {
          ...authoritative,
          ...(resolvedParameters ? { resolvedParameters } : {}),
          ...(modelName ? { modelName } : {}),
        }
      : authoritative;

  // 权威快照落库后清除一次性草稿交接标记，后续仅允许同 defaultModelRevision 复用。
  const nextCached = merged.fromDraft ? { ...merged, fromDraft: false } : merged;
  recordComposerConfigHandoff(projectId, threadId, nextCached);
  return merged;
}
