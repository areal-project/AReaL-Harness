import type { LexicalChatInputHandle } from "../LexicalChatInput.js";

// 建会确认前原草稿仍是恢复副本。选择提交前后都可能收到按键，始终只向同一请求的下一份草稿写入。
export function nextDraftKey(key: string, requestId: string) {
  return key + ":next:" + requestId;
}

export type FirstTurn = { requestId: string; nextKey: string };

// 仅在草稿页卸载的同一次 React 提交中交接焦点，切走后再访问线程不能抢回焦点。
const focusTransfers = new Set<string>();
export function releaseDraftFocus(target: string, source: LexicalChatInputHandle | null) {
  if (!source?.isFocused()) return;
  focusTransfers.add(target);
  queueMicrotask(() => focusTransfers.delete(target));
}
export function takeDraftFocus(target: string) {
  return focusTransfers.delete(target);
}
