import { batch } from "nsh";
import type { Attachment, ReadingSnapshot } from "../types";
import type { Message } from "./controller";
import type { ThreadOutbox } from "./outgoing";

export type OptimisticSendTransaction = {
  outgoing: Pick<ThreadOutbox, "enqueue">;
  message: Message;
  configRevision: number;
  steer: boolean;
  runningTurnId?: string;
  consumeReferences?: () => void;
  clearDraft: () => void;
  clearError: () => void;
};

/**
 * 单一同步响应式发送事务（Frame-0 防闪烁契约）：
 * 在同一个 `batch(...)` 中原子提交「入队本地乐观轮次 + 消费引用 + 清空草稿 + 清空错误」，
 * 确保任意订阅者都不会观察到「输入框已清空但乐观用户气泡与 Working… 尚未出现」的中间帧。
 */
export function commitOptimisticSendTransaction(tx: OptimisticSendTransaction): void {
  batch(() => {
    tx.outgoing.enqueue(tx.message, tx.configRevision, tx.steer, tx.runningTurnId);
    tx.consumeReferences?.();
    tx.clearDraft();
    tx.clearError();
  });
}

/**
 * 将本地乐观在途行投影为 `status: "starting"` 的 Frame-0 乐观轮次（驱动用户气泡与 Working…）。
 */
export function projectOptimisticTranscript(
  live: ReadingSnapshot,
  optimistic: { id: string; text: string; files: readonly Attachment[] } | undefined,
): ReadingSnapshot {
  if (!optimistic) return live;
  const id = `local-${optimistic.id}`;
  const content = [{ type: "text" as const, text: optimistic.text }, ...optimistic.files];
  const user = { id, type: "userMessage" as const, text: optimistic.text, content };
  return {
    ...live,
    turns: [...live.turns, { id, status: "starting", items: [user] }],
  };
}
