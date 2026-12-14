import { threadStructuralRevision, type JsonObject } from "@areal/client";
import {
  activityStage,
  activityStageIcon,
  planUpdateSummary,
} from "../conversationPresentation.js";
import { errorCode } from "../errors/errorCopy.js";
import type { Data } from "../services.js";
import type { ConversationUserState } from "./userStates.js";

export type ConversationStageKind =
  | "none"
  | "needsYou"
  | "approval"
  | "question"
  | "plan"
  | "tool"
  | "working"
  | "failed";

export type ConversationStageToolCategory =
  | "explore"
  | "command"
  | "edit"
  | "browser"
  | "image"
  | "wait"
  | "tool";

export type ConversationStageDescriptor = {
  stageKind: ConversationStageKind;
  stageStepDone?: number;
  stageStepTotal?: number;
  stageToolCategory?: ConversationStageToolCategory;
  stageErrorCode?: string;
};

const NONE_STAGE: ConversationStageDescriptor = Object.freeze({ stageKind: "none" });
const GENERIC_NEEDS_YOU_STAGE: ConversationStageDescriptor = Object.freeze({
  stageKind: "needsYou",
});
const GENERIC_WORKING_STAGE: ConversationStageDescriptor = Object.freeze({
  stageKind: "working",
});
const GENERIC_FAILED_STAGE: ConversationStageDescriptor = Object.freeze({
  stageKind: "failed",
});
const APPROVAL_STAGE: ConversationStageDescriptor = Object.freeze({ stageKind: "approval" });
const QUESTION_STAGE: ConversationStageDescriptor = Object.freeze({ stageKind: "question" });

type StageCacheEntry = {
  activeTurnId: string | undefined;
  structuralRevision: number;
  interactionsRevision: number;
  interactionData: unknown;
  statusKind: ConversationUserState["kind"];
  descriptor: ConversationStageDescriptor;
};

const MAX_STAGE_CACHE_ENTRIES = 512;
const stageCache = new Map<string, StageCacheEntry>();
let totalStageScans = 0;

/** 返回累计执行的阶段扫描次数，用于测试验证流式纯文本帧零重扫。 */
export function conversationStageScanCount(): number {
  return totalStageScans;
}

/** 仅供测试清理缓存与扫描计数。 */
export function resetConversationStageCache(): void {
  stageCache.clear();
  totalStageScans = 0;
}

function isToolStageItem(item: Data | undefined): boolean {
  if (!item || typeof item !== "object") return false;
  const type = item.type;
  return (
    type !== "userMessage" &&
    type !== "agentMessage" &&
    type !== "reasoning" &&
    type !== "historyDeferred"
  );
}

function resolveToolCategory(item: Data): ConversationStageToolCategory {
  if (item.type === "commandExecution") return "command";
  if (item.type === "fileChange") return "edit";
  const icon = activityStageIcon(activityStage(item));
  switch (icon) {
    case "search":
      return "explore";
    case "command":
      return "command";
    case "edit":
      return "edit";
    case "globe":
      return "browser";
    case "image":
      return "image";
    case "wait":
      return "wait";
    default:
      return "tool";
  }
}

function rememberStage(key: string, entry: StageCacheEntry): ConversationStageDescriptor {
  if (stageCache.size >= MAX_STAGE_CACHE_ENTRIES && !stageCache.has(key)) {
    const oldest = stageCache.keys().next().value;
    if (oldest !== undefined) stageCache.delete(oldest);
  }
  stageCache.set(key, entry);
  return entry.descriptor;
}

function computeLiveStage(
  owner: Data | undefined,
  threadId: string,
  statusKind: Exclude<ConversationUserState["kind"], "idle">,
  turns: readonly Data[],
  activeTurn: Data | undefined,
): ConversationStageDescriptor {
  if (statusKind === "needsYou") {
    const rawInteractions = owner?.state?.interactions?.[threadId]?.data;
    const pending = Array.isArray(rawInteractions)
      ? rawInteractions.filter((item: Data) => item?.status === "pending")
      : [];
    if (pending.some((item: Data) => item.kind === "approval")) return APPROVAL_STAGE;
    if (
      pending.some(
        (item: Data) =>
          item.kind === "question" || item.kind === "userInput" || item.kind === "user_input",
      )
    ) {
      return QUESTION_STAGE;
    }
    return GENERIC_NEEDS_YOU_STAGE;
  }

  if (statusKind === "failed") {
    const code = errorCode(turns.at(-1)?.error);
    return code ? { stageKind: "failed", stageErrorCode: code } : GENERIC_FAILED_STAGE;
  }

  const items: readonly Data[] = Array.isArray(activeTurn?.items) ? activeTurn.items : [];
  let latestRunningTool: Data | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const plan = planUpdateSummary(item);
    if (plan && plan.totalCount > 0) {
      return {
        stageKind: "plan",
        stageStepDone: Math.min(
          plan.completedCount + (plan.inProgressCount > 0 ? 1 : 0),
          plan.totalCount,
        ),
        stageStepTotal: plan.totalCount,
      };
    }
    if (!latestRunningTool && item?.status === "inProgress" && isToolStageItem(item)) {
      latestRunningTool = item;
    }
  }
  if (latestRunningTool) {
    return {
      stageKind: "tool",
      stageToolCategory: resolveToolCategory(latestRunningTool),
    };
  }
  return GENERIC_WORKING_STAGE;
}

/**
 * 纯语义阶段投影器：
 * - 空闲行返回 `stageKind: "none"`（保证空闲行严格保持单行）；
 * - 后台摘要行不猜测审批/提问子类型，统一给出通用状态（Round 3 N5）；
 * - 在线实时行严格按 `(threadId, activeTurnId, structuralRevision, interactionsRevision, statusKind)`
 *   缓存，纯文本/思考流式增量零扫描、零重渲染。
 */
export function projectConversationStage(
  owner: Data | undefined,
  threadId: string,
  status: ConversationUserState,
  live: Data | undefined,
): ConversationStageDescriptor {
  if (status.kind === "idle") return NONE_STAGE;
  if (!live) {
    if (status.kind === "needsYou") return GENERIC_NEEDS_YOU_STAGE;
    if (status.kind === "failed") return GENERIC_FAILED_STAGE;
    return GENERIC_WORKING_STAGE;
  }

  // 与 host-snapshot.ts 透传的 structuralRevision 保持同一轮次真源，避免历史翻页造成误失效。
  const turns: readonly Data[] = Array.isArray(live.rawTurns)
    ? live.rawTurns
    : Array.isArray(live.turns)
      ? live.turns
      : [];
  let activeTurn: Data | undefined;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]?.status === "inProgress") {
      activeTurn = turns[index];
      break;
    }
  }
  if (!activeTurn) activeTurn = turns.at(-1);
  const activeTurnId = typeof activeTurn?.id === "string" ? activeTurn.id : undefined;
  const structuralRevision =
    typeof live.structuralRevision === "number"
      ? live.structuralRevision
      : threadStructuralRevision(live as JsonObject);
  const interactionEntry = owner?.state?.interactions?.[threadId];
  const interactionsRevision =
    typeof interactionEntry?.revision === "number"
      ? interactionEntry.revision
      : Array.isArray(interactionEntry?.data)
        ? interactionEntry.data.length
        : 0;
  const interactionData = interactionEntry?.data;
  const cacheKey = `${owner?.id ?? ""}:${threadId}`;
  const cached = stageCache.get(cacheKey);
  if (
    cached &&
    cached.activeTurnId === activeTurnId &&
    cached.structuralRevision === structuralRevision &&
    cached.interactionsRevision === interactionsRevision &&
    cached.statusKind === status.kind &&
    (status.kind !== "needsYou" || cached.interactionData === interactionData)
  ) {
    return cached.descriptor;
  }

  totalStageScans += 1;
  const descriptor = computeLiveStage(owner, threadId, status.kind, turns, activeTurn);
  return rememberStage(cacheKey, {
    activeTurnId,
    structuralRevision,
    interactionsRevision,
    interactionData,
    statusKind: status.kind,
    descriptor,
  });
}
