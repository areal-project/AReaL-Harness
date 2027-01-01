import { SUBTLE_OPACITY_TRANSITION } from "../../ui-kit/design";
import type { AdvancedSnapshot } from "./advancedController";

/**
 * 判断助手回复页脚的次级操作区是否需要立即常显（不等待 hover）：
 * - 当前行 Usage 弹层处于打开态；
 * - 刚触发 Copy 反馈；
 * - 正在或已选中/提交/编辑/核对 Feedback，或反馈可用性读取失败需展示 Retry；
 * - Fork 处于 pending / unknown 写锁态。
 */
export function isAssistantFooterActionsPinned(options: {
  rowKey: string;
  turnId: string;
  itemId: string;
  copiedKey?: string | null;
  usageOpen?: boolean;
  advanced?: AdvancedSnapshot | null;
}): boolean {
  if (options.usageOpen) return true;
  if (options.copiedKey && options.copiedKey === options.rowKey) return true;
  const snap = options.advanced;
  if (!snap) return false;
  if (
    snap.operations.some(
      (op) =>
        (op.lane === "fork" || op.lane === "feedback") &&
        (op.state === "pending" || op.state === "unknown"),
    )
  ) {
    return true;
  }
  if (snap.reads.availability === "failed") return true;
  const feedbackEntry = snap.feedback.find(
    (entry) => entry.turnId === options.turnId && entry.itemId === options.itemId,
  );
  if (feedbackEntry && (feedbackEntry.rating || feedbackEntry.draft)) return true;
  return false;
}

/**
 * 助手页脚次级操作容器语义类：
 * - 常态 `opacity-0` 保持挂载（零高度/宽度跳变、testID 与键盘焦点始终可达）；
 * - 行 hover / 自身 hover / focus-within 时按 100ms ease-out 平滑显现（遵循 Reduce Motion）；
 * - 命中 active/selected/copied 状态时立即 `opacity-100` 常显。
 */
export function assistantFooterActionsClass(pinnedVisible: boolean): string {
  return pinnedVisible
    ? `flex-row items-center flex-wrap gap-1 opacity-100 ${SUBTLE_OPACITY_TRANSITION}`
    : `flex-row items-center flex-wrap gap-1 opacity-0 group-hover:opacity-100 hover:opacity-100 focus-within:opacity-100 ${SUBTLE_OPACITY_TRANSITION}`;
}
