import type { ImageSize } from "./image.ts";

export type LocalImage = { src: string; size?: ImageSize; uri?: string };

type Content = {
  text: string;
  files?: readonly { name: string; type?: string }[];
  attachments?: readonly { name: string; type?: string }[];
  pastedBlocks?: readonly unknown[];
};

export function firstMessagePreview(requestId: string, draftRevision: number, text: string, draft: Content, images: readonly LocalImage[] = []) {
  return Object.freeze({
    requestId, draftRevision, text, images,
    attachments: Object.freeze([...(draft.files ?? []), ...(draft.attachments ?? [])]
      .filter(file => file.type !== "image").map(file => file.name)),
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

// A created thread is already durable. Only its live read may be retried, never creation or send.
export async function openCreatedThread<T>(options: {
  generation: string;
  current: () => boolean;
  open: (generation: string) => Promise<T>;
  refresh: () => Promise<string | null | undefined>;
}) {
  if (!options.current()) return;
  try {
    return await options.open(options.generation);
  } catch (cause) {
    if (!cause || typeof cause !== "object" || !("code" in cause) ||
        (cause.code !== "STALE_SERVICE_GENERATION" && cause.code !== "TARGET_CHANGED")) throw cause;
    if (!options.current()) return;
    const generation = await options.refresh();
    if (!options.current()) return;
    if (!generation) throw cause;
    return options.open(generation);
  }
}
