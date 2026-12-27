import { useSyncExternalStore } from "react";
import { recordItems } from "./data-shapes.js";
import type { MessageId } from "./i18n/messages.js";

// 本地输入预览保留到回执与历史投影交接完成；草稿和 Core 回执仍由原提交链路管理。
export type PendingMessage = {
  text: string;
  files: readonly File[];
  previousUserIds: readonly string[];
  starting?: boolean;
  firstTurn?: import("./draft-composer/firstTurn.js").FirstTurn;
  accepted?: boolean;
  steer?: boolean;
  commandId?: string;
  operationId?: string;
  turnId?: string;
  queueItemId?: string;
  messageId?: string;
  draftId?: string;
  cancel?: () => void;
  /** 已派发但回执尚未返回时记录针对本次发送的停止意图，仅用于中断匹配回执产出的轮次。 */
  stopRequested?: boolean;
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
  items?: readonly {
    id: string;
    type?: string;
    originalType?: string;
    content?: readonly unknown[];
    requestId?: string;
    commandId?: string;
  }[];
}[];
function isUserMessageItem(item: NonNullable<Turns[number]["items"]>[number]) {
  return (
    item.type === "userMessage" ||
    (item.type === "historyDeferred" && item.originalType === "userMessage")
  );
}
// 历史页里体积大的用户消息以 historyDeferred 占位，originalType 保留原类型。
function turnUserMessageIds(turn: Turns[number]): string[] {
  return (turn.items ?? []).filter(isUserMessageItem).map((item) => item.id);
}
export function userMessageIds(turns: Turns | undefined) {
  return (turns ?? []).flatMap(turnUserMessageIds);
}
/** 优先按 messageId -> commandId/operationId -> turnId 严格对账，绝不把旧用户消息或失配 requestId 误判为已投影。 */
export function pendingMessageProjected(turns: Turns | undefined, message: PendingMessage) {
  if (message.cancel) return false;
  const list = turns ?? [];
  const matchesCommand = (record: { requestId?: string; commandId?: string }) =>
    [message.commandId, message.operationId].some(
      (id) => id && (record.requestId === id || record.commandId === id),
    );
  return list.some((turn) => {
    if (message.turnId && turn.id !== message.turnId) return false;
    return (turn.items ?? []).some((item) => {
      if (!isUserMessageItem(item) || message.previousUserIds.includes(item.id)) return false;
      if (message.messageId) return item.id === message.messageId;
      if (item.requestId || item.commandId) return matchesCommand(item);
      // 引导追加在已有轮次内，轮次身份只能证明普通首条消息。
      if (message.steer || item !== turn.items?.find(isUserMessageItem)) return false;
      if (turn.commandId || turn.requestId) return matchesCommand(turn);
      return Boolean(message.turnId);
    });
  });
}
// 快照早于回执时，只在显示层折叠相同的纯文本气泡。不得据此释放预览或解除发送状态。
export function duplicatesPendingText(turns: Turns | undefined, message: PendingMessage) {
  if (message.accepted || message.cancel || message.steer || message.files.length || !message.text)
    return false;
  const turn = turns?.at(-1);
  if (!turn || turn.requestId || turn.commandId) return false;
  const item = turn.items?.find(isUserMessageItem);
  const part = recordItems(item?.content)[0];
  return (
    !!item &&
    !item.commandId &&
    !item.requestId &&
    !message.previousUserIds.includes(item.id) &&
    item.content?.length === 1 &&
    part?.type === "text" &&
    part.text === message.text
  );
}
export type PendingMessageReceipt = {
  steer?: boolean;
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
export function requestPendingMessageStop(key: string): boolean {
  const message = messages.get(key);
  if (!message || message.accepted || message.steer) return false;
  if (message.stopRequested) return true;
  setPendingMessage(key, { ...message, stopRequested: true });
  return true;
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
