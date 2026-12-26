import { useSyncExternalStore } from "react";
import type { MessageId } from "./i18n/messages.js";

// 本地输入预览保留到回执与历史投影交接完成；草稿和 Core 回执仍由原提交链路管理。
export type PendingMessage = {
  text: string;
  files: readonly File[];
  previousUserIds: readonly string[];
  starting?: boolean;
  firstTurn?: import("./draft-composer/firstTurn.js").FirstTurn;
  accepted?: boolean;
  commandId?: string;
  operationId?: string;
  turnId?: string;
  queueItemId?: string;
  messageId?: string;
  draftId?: string;
  cancel?: () => void;
  status?: MessageId;
  /** 实时计时起始时间戳（ms），用于云端沙箱启动等长耗时阶段。 */
  startedAt?: number;
  /** 阶段已结算的耗时（秒），如沙箱就绪后进入发送阶段时展示启动用时。 */
  elapsedSeconds?: number;
};
const messages = new Map<string, PendingMessage>();
const listeners = new Set<() => void>();
let pendingVersion = 0;
export function setPendingMessage(key: string, message?: PendingMessage) {
  if (message) messages.set(key, message);
  else messages.delete(key);
  pendingVersion += 1;
  listeners.forEach((listener) => listener());
}
export function pendingMessageVersion() {
  return pendingVersion;
}
type Turns = readonly {
  id?: string;
  requestId?: string;
  commandId?: string;
  items?: readonly { id: string; type?: string; originalType?: string }[];
}[];
// 历史页里体积大的用户消息以 historyDeferred 占位，originalType 保留原类型。
function turnUserMessageIds(turn: Turns[number]): string[] {
  return (turn.items ?? [])
    .filter(
      (item) =>
        item.type === "userMessage" ||
        (item.type === "historyDeferred" && item.originalType === "userMessage"),
    )
    .map((item) => item.id);
}
export function userMessageIds(turns: Turns | undefined) {
  return (turns ?? []).flatMap(turnUserMessageIds);
}
/** 优先按 commandId -> operationId -> turnId -> messageId 严格对账，避免任意新用户项误接管。 */
export function pendingMessageProjected(turns: Turns | undefined, message: PendingMessage) {
  if (message.cancel) return false;
  const list = turns ?? [];
  if (message.messageId) {
    return list.some((turn) => turnUserMessageIds(turn).includes(message.messageId!));
  }
  if (message.turnId) {
    const matched = list.find((turn) => turn.id === message.turnId);
    if (matched) return turnUserMessageIds(matched).length > 0;
  }
  if (message.operationId || message.commandId) {
    const matched = list.find(
      (turn) =>
        (message.operationId && turn.requestId === message.operationId) ||
        (message.commandId &&
          (turn.commandId === message.commandId || turn.requestId === message.commandId)),
    );
    if (matched) return turnUserMessageIds(matched).length > 0;
  }
  if (message.turnId) return false;
  return userMessageIds(list).some((id) => !message.previousUserIds.includes(id));
}
export type PendingMessageReceipt = {
  commandId?: string;
  operationId?: string;
  turnId?: string;
  queueItemId?: string;
  messageId?: string;
};
export function acceptPendingMessage(key: string, receipt?: string | PendingMessageReceipt) {
  const message = messages.get(key);
  if (!message) return;
  const patch: PendingMessageReceipt =
    typeof receipt === "string" ? { turnId: receipt } : (receipt ?? {});
  setPendingMessage(key, { ...message, ...patch, accepted: true });
}
export function getPendingMessage(key: string) {
  return messages.get(key);
}
export function subscribePendingMessages(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function usePendingMessage(key: string) {
  return useSyncExternalStore(
    subscribePendingMessages,
    () => messages.get(key),
    () => messages.get(key),
  );
}
