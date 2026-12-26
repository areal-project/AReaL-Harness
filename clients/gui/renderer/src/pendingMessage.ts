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
  steer?: boolean;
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
  items?: readonly {
    id: string;
    type?: string;
    originalType?: string;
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
  const hasNewUserMessage = (turn: Turns[number]) =>
    turnUserMessageIds(turn).some((id) => !message.previousUserIds.includes(id));

  if (message.messageId) {
    return list.some((turn) => turnUserMessageIds(turn).includes(message.messageId!));
  }

  const hasCommandIdentity = Boolean(message.operationId || message.commandId);
  if (hasCommandIdentity) {
    const matchesCommand = (record: { requestId?: string; commandId?: string }) =>
      Boolean(
        (message.operationId &&
          (record.requestId === message.operationId || record.commandId === message.operationId)) ||
        (message.commandId &&
          (record.commandId === message.commandId || record.requestId === message.commandId)),
      );

    // 1. 用户消息项本身带精确 commandId/requestId
    if (
      list.some((turn) =>
        (turn.items ?? []).some(
          (item) =>
            isUserMessageItem(item) &&
            !message.previousUserIds.includes(item.id) &&
            matchesCommand(item),
        ),
      )
    ) {
      return true;
    }

    // 2. 轮次本身带精确 commandId/requestId（steer 与原轮次共享 turn，不按轮次 ID 兜底）
    if (!message.steer) {
      const byCommand = list.find(matchesCommand);
      if (byCommand) {
        return hasNewUserMessage(byCommand);
      }

      // 3. 若已绑定 turnId，仅允许在对应轮次且轮次身份不冲突时出现新用户消息成立
      if (message.turnId) {
        const byTurn = list.find((turn) => turn.id === message.turnId);
        if (!byTurn) return false;
        const turnIdentity = byTurn.commandId ?? byTurn.requestId;
        if (turnIdentity && !matchesCommand(byTurn)) {
          return false;
        }
        return hasNewUserMessage(byTurn);
      }

      // 4. 快照先于回执到达（尚无 turnId）且轮次未携带 commandId/requestId 时，
      // 仅在无身份冲突的未标记轮次出现无身份冲突的新用户消息时接管，避免双气泡跳动；
      // 带失配 requestId/commandId 的轮次或用户消息项仍严格拒绝。
      return list.some((turn) => {
        const turnIdentity = turn.commandId ?? turn.requestId;
        if (turnIdentity) return false;
        return (turn.items ?? []).some((item) => {
          if (!isUserMessageItem(item) || message.previousUserIds.includes(item.id)) return false;
          const itemIdentity = item.commandId ?? item.requestId;
          return !itemIdentity || matchesCommand(item);
        });
      });
    }

    return false;
  }

  if (message.turnId) {
    const byTurn = list.find((turn) => turn.id === message.turnId);
    return byTurn ? hasNewUserMessage(byTurn) : false;
  }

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
