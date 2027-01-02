import type {
  Attachment,
  ThreadDraftMutation,
  ThreadDraftPayload,
  ThreadPersistenceStore,
  Upload,
} from "./types";

/** 正文、粘贴块和附件一次进入目标线程的串行写入链，避免打开时只能读到半份草稿。 */
export async function receiveCreatedDraft(
  store: ThreadPersistenceStore,
  target: { projectId: string; threadId: string },
  draft: string | Omit<ThreadDraftPayload, "revision">,
) {
  if (!store.mutateDraft) throw Error("Draft storage unavailable");
  await store.mutateDraft(target.projectId, target.threadId, {
    kind: "handoff",
    draft: typeof draft === "string" ? { text: draft } : draft,
  });
}

/** 选择器每次创建独立 Upload 对象。按对象身份合并，不能按文件名或旧数组下标替换。 */
export function finishUpload<T extends { files?: Upload[]; attachments?: Attachment[] }>(
  current: T,
  file: Upload,
  attachment?: Attachment,
): T {
  const files = [...(current.files ?? [])];
  const index = files.indexOf(file);
  if (index < 0) return current;
  files.splice(index, 1);
  return {
    ...current,
    files,
    ...(attachment && { attachments: [...(current.attachments ?? []), attachment] }),
  };
}

/**
 * 将单次草稿变更（正文、附件或清空）按序合并叠加至基线草稿之上并推进修订号：
 * 供 `ThreadPersistenceStore.mutateDraft` 在按线程串行链中复用，确保异步读盘期间的任意操作组合都不丢不覆写。
 */
export function applyThreadDraftMutation(
  base: ThreadDraftPayload | null,
  mutation: ThreadDraftMutation,
): ThreadDraftPayload {
  const prevText = typeof base?.text === "string" ? base.text : "";
  const prevRevision =
    typeof base?.revision === "number" && Number.isFinite(base.revision) && base.revision >= 1
      ? Math.floor(base.revision)
      : 1;
  const prevAttachments = Array.isArray(base?.attachments) ? [...base.attachments] : [];
  const prevPastedBlocks = Array.isArray(base?.pastedBlocks) ? [...base.pastedBlocks] : [];
  const nextRevision = prevRevision + 1;

  const sends = base?.deferredSends ?? (base?.deferred ? [base.deferred] : []);
  const metadata = {
    ...(sends.length && { deferredSends: sends }),
    ...(base?.recalled && { recalled: base.recalled }),
  };
  const pending = { ...metadata, ...(base?.files?.length && { files: base.files }) };
  switch (mutation.kind) {
    case "defer":
      if (sends.some(row => row.commandId === mutation.pending.commandId)) throw Error("Draft changed");
      // Thread revisions start at one. Creation already consumed these edits.
      if (mutation.pending.draftRevision === 0 && mutation.pending.presentation === "queue")
        return { ...(base ?? { text: "", revision: prevRevision }), deferredSends: [...sends, mutation.pending] };
      if (prevRevision !== mutation.pending.draftRevision || base?.files?.length) throw Error("Draft changed");
      return { ...metadata, text: "", revision: nextRevision, deferredSends: [...sends, mutation.pending] };
    case "progress":
      if (!base || !sends.some(row => row.commandId === mutation.pending.commandId))
        throw Error("Command changed");
      return { ...base, deferred: undefined, deferredSends: sends.map(row =>
        row.commandId === mutation.pending.commandId ? mutation.pending : row) };
    case "settle": {
      const deferred = sends.find(row => row.commandId === mutation.commandId);
      if (!base || !deferred) throw Error("Command changed");
      const { deferred: _legacy, deferredSends: _sends, ...draft } = base;
      const remaining = sends.filter(row => row !== deferred);
      const current = remaining.length ? { ...draft, deferredSends: remaining } : draft;
      if (mutation.accepted) return current;
      // 后续编辑有自己的修订。先保留原消息供用户取回，不能直接替换新稿。
      if (
        (deferred.presentation && (mutation.edited || !deferred.draftRevision || prevRevision !== deferred.draftRevision + 1)) ||
        current.text ||
        current.files?.length ||
        current.attachments?.length ||
        current.pastedBlocks?.length
      )
        return {
          ...current,
          recalled: current.recalled
            ? {
                text: [current.recalled.text, deferred.message.text].filter(Boolean).join("\n"),
                attachments: [
                  ...(current.recalled.attachments ?? []),
                  ...(deferred.message.attachments ?? []),
                ],
              }
            : deferred.message,
        };
      return { ...current, ...deferred.message, revision: nextRevision };
    }
    case "recall": {
      if (!base?.recalled) throw Error("Message unavailable");
      const { recalled, ...current } = base;
      return {
        ...current,
        text: [recalled.text, current.text].filter(Boolean).join("\n"),
        attachments: [...(recalled.attachments ?? []), ...prevAttachments],
        revision: nextRevision,
      };
    }
    case "handoff":
      return { ...metadata, ...mutation.draft, revision: nextRevision };
    case "finish_upload": {
      if (!base) throw Error("Missing upload draft");
      const merged = finishUpload(base, mutation.file, mutation.attachment);
      return merged === base ? base : { ...merged, revision: nextRevision };
    }
    case "set_text":
      return {
        ...pending,
        text: mutation.text,
        revision: nextRevision,
        attachments: prevAttachments,
        pastedBlocks: prevPastedBlocks,
      };
    case "set_attachments":
      return {
        ...pending,
        text: prevText,
        revision: nextRevision,
        attachments: [...mutation.attachments],
        pastedBlocks: prevPastedBlocks,
      };
    case "set_pasted_blocks":
      return {
        ...pending,
        text: prevText,
        revision: nextRevision,
        attachments: prevAttachments,
        pastedBlocks: [...mutation.pastedBlocks],
      };
    case "set_content":
      return {
        ...pending,
        text: mutation.text,
        revision: nextRevision,
        attachments: prevAttachments,
        pastedBlocks: [...mutation.pastedBlocks],
      };
    case "clear":
      // 在同一线程的写入串行链内比较，避免回执到达与落盘之间的编辑被覆盖。
      if (mutation.expectedRevision !== undefined && mutation.expectedRevision !== base?.revision)
        return (
          base ?? {
            text: "",
            revision: prevRevision,
            attachments: [],
            pastedBlocks: [],
          }
        );
      return {
        ...metadata,
        text: "",
        revision: nextRevision,
        attachments: [],
        pastedBlocks: [],
      };
  }
}
