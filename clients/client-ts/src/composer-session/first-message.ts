type Content = {
  text: string;
  files?: readonly { name: string }[];
  attachments?: readonly { name: string }[];
  pastedBlocks?: readonly unknown[];
};

export function firstMessagePreview(requestId: string, draftRevision: number, text: string, draft: Content) {
  return Object.freeze({
    requestId, draftRevision, text,
    attachments: Object.freeze([...(draft.files ?? []), ...(draft.attachments ?? [])].map(file => file.name)),
  });
}
export type FirstMessagePreview = ReturnType<typeof firstMessagePreview>;

// 隐藏已提交的修订，保留原稿供失败或未决时恢复，后续输入独立于预览。
export function previewEditor<T extends Content>(draft: T, revision: number, preview?: FirstMessagePreview): T {
  return preview?.draftRevision === revision
    ? { ...draft, text: "", files: [], attachments: [], pastedBlocks: [] }
    : draft;
}

export function creationNotice(state: {
  phase: string;
  pending?: { sending: boolean };
  hasPendingFirstSend?: boolean;
  hasPendingWorktreeCancel?: boolean;
}, error: string) {
  if (state.phase === "creating" || state.phase === "sending") return;
  if (state.phase === "unknown" || state.pending?.sending === false ||
      state.hasPendingFirstSend || state.hasPendingWorktreeCancel) return "unknown";
  return error ? "error" : undefined;
}

export function previewMatches(preview: FirstMessagePreview, userText: string) {
  return preview.text.trim() === userText.trim();
}
