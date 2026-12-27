import type { Data } from "../services.js";

const HANDOFF_CONFIG_LIMIT = 32;
// 跨 Draft -> Active 与冷/持久化 -> 在线交接保留同会话已确认的配置快照，
// 避免 session.open 或 refreshInspections 到达前闪现占位条、默认模型未知或思考强度跳变。
const handoffConfigCache = new Map<string, Data>();

function handoffKey(projectId: string, threadId: string) {
  return `${projectId}:${threadId}`;
}

function sameModelIdentity(a: Data | null | undefined, b: Data | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.providerId === b.providerId && a.modelId === b.modelId;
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
  models?: readonly Data[],
): Data | undefined {
  const cached = readComposerConfigHandoff(projectId, threadId);
  if (!authoritative) return cached;

  const sameModel =
    cached &&
    (authoritative.model === undefined || sameModelIdentity(cached.model, authoritative.model));

  let resolvedParameters = authoritative.resolvedParameters;
  if (!resolvedParameters && sameModel && cached?.resolvedParameters) {
    resolvedParameters = {
      ...cached.resolvedParameters,
      ...authoritative.parameters,
    };
  }

  let modelName = authoritative.modelName;
  if (!modelName && authoritative.model === null) {
    const implicitModel = Array.isArray(models)
      ? models.find((item: Data) => !item.providerId)
      : undefined;
    modelName =
      (sameModel ? cached?.modelName : undefined) ??
      implicitModel?.displayName ??
      implicitModel?.modelId;
  }

  const merged: Data =
    resolvedParameters !== authoritative.resolvedParameters || modelName !== authoritative.modelName
      ? {
          ...authoritative,
          ...(resolvedParameters ? { resolvedParameters } : {}),
          ...(modelName ? { modelName } : {}),
        }
      : authoritative;

  recordComposerConfigHandoff(projectId, threadId, merged);
  return merged;
}
