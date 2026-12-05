import { recordItems } from "./data-shapes.js";
import { composerUploadOwner, forgetComposerUploads } from "./ComposerUploadState.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useAutoReconcile } from "./errors/autoReconcile.js";
import { wasReported } from "./errors/reported.js";
import type { Attachment } from "./services.js";
import type { QueueEditInput } from "./Queue.js";
import { composerDraftStorage } from "./composerDraftStorage.js";
import { composerPending } from "./composerPending.js";
import {
  imageAnnotationText,
  sentImageAnnotations,
  serializeImageAnnotations,
  snapshotImageAnnotations,
  type SentImageAnnotation,
} from "./imageAnnotations.js";
import { useRef, useState, useEffect } from "react";
import type { RefObject } from "react";
import type { Action, Data } from "./services.js";
import { recoveredOutcome } from "./recoveryPresentation.js";
import type { LexicalChatInputHandle } from "./LexicalChatInput.js";
import {
  composerInput,
  isComposerFile,
  type ComposerDraftAttachment,
} from "./ComposerAttachments.js";

type QueueEdit = {
  id: string;
  revision: number;
  wasPaused: boolean;
  phase: "opening" | "editing" | "saving" | "restoring";
  attachments: Data[];
  imageNotes?: SentImageAnnotation[];
  original: { text: string; skills: string | null; goal: string | null };
  unknown?: { requestId: string; operation: "pause" | "update" | "resume" };
};

/** 只保存主 Composer 的未提交输入；队列内容、版本和受理结果始终由 Core 确认。 */
export function useComposerQueueEdit({
  project,
  threadId,
  draftKey,
  action,
  readAction,
  api,
  draftFiles,
  setText,
  setFiles,
  setGoalMode,
  uploadFiles,
  inFlight,
  configuring = false,
  setInFlight,
  annotationBlocked,
}: {
  project: Data;
  threadId: string;
  draftKey: string;
  action: Action;
  readAction: Action;
  api: RefObject<LexicalChatInputHandle | null>;
  draftFiles: Map<string, ComposerDraftAttachment[]>;
  setText: (text: string) => void;
  setFiles: (files: ComposerDraftAttachment[]) => void;
  setGoalMode: (enabled: boolean) => void;
  uploadFiles: (files: File[]) => Promise<Attachment[]>;
  inFlight: boolean;
  configuring?: boolean;
  setInFlight: (active: boolean) => void;
  annotationBlocked: boolean;
}) {
  const storageKey = `${draftKey}:queue-edit`;
  const backupKey = `${storageKey}:original`;
  const [edit, setEdit] = useState<QueueEdit | null>(() =>
    JSON.parse(composerDraftStorage.getItem(storageKey) ?? "null"),
  );
  const [localBusy, setLocalBusy] = useState(false);
  const busy = localBusy || inFlight;
  const setBusy = (active: boolean) => {
    setInFlight(active);
    if (owner.current) setLocalBusy(active);
  };
  const [error, setError] = useState("");
  const owner = useRef(true);
  useEffect(() => {
    owner.current = true;
    return () => {
      owner.current = false;
    };
  }, []);
  useEffect(() => {
    const refresh = (event: Event) => {
      if ((event as CustomEvent<string>).detail === draftKey)
        setEdit(JSON.parse(composerDraftStorage.getItem(storageKey) ?? "null"));
    };
    window.addEventListener("areal-draft-change", refresh);
    return () => window.removeEventListener("areal-draft-change", refresh);
  }, [draftKey, storageKey]);
  const queue = project.state?.queues?.[threadId];
  const { pending, configuring: pendingConfigure } = composerPending(
    project.pending ?? [],
    threadId,
    null,
  );
  const configureInFlight = configuring || pendingConfigure;
  const connected = project.state?.connected === true;
  const item = queue?.items?.find((entry: Data) => entry.id === edit?.id);
  const conflict =
    !!edit &&
    edit.phase === "editing" &&
    (!item || item.status !== "pending" || queue?.revision !== edit.revision || !queue?.paused);
  // 请求发出前就记下了原编号；还在等回复时不算“结果未知”，回复确实没回来才开始自动核对。
  const [awaiting, setAwaiting] = useState(false);
  const [unresolved, setUnresolved] = useState<string | null>(null);
  const unconfirmed = !!edit?.unknown && !awaiting;
  const feedback = unconfirmed
    ? ""
    : conflict
      ? "队列或消息已有更新，编辑内容已保留。请取消编辑后核对当前队列；不会覆盖新版本或自动继续。"
      : error;
  const saveRecord = (value: QueueEdit | null) => {
    if (value) composerDraftStorage.setItem(storageKey, JSON.stringify(value));
    else composerDraftStorage.removeItem(storageKey);
    if (owner.current) setEdit(value);
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: draftKey }));
  };
  const sync = () => {
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: draftKey }));
    if (owner.current) {
      const text = composerDraftStorage.getItem(draftKey) ?? "";
      api.current?.setText(text);
      setText(text);
      setFiles(draftFiles.get(draftKey) ?? []);
      setGoalMode(composerDraftStorage.getItem(`${draftKey}:goal`) === "true");
      api.current?.focus();
    }
  };
  const restoreLocal = (record: QueueEdit, message = "") => {
    composerDraftStorage.setItem(draftKey, record.original.text);
    for (const [suffix, value] of [
      ["skills", record.original.skills],
      ["goal", record.original.goal],
    ] as const) {
      if (value !== null) composerDraftStorage.setItem(`${draftKey}:${suffix}`, value);
      else composerDraftStorage.removeItem(`${draftKey}:${suffix}`);
    }
    const originalFiles = draftFiles.get(backupKey) ?? [];
    forgetComposerUploads(
      composerUploadOwner(project, threadId),
      (draftFiles.get(draftKey) ?? []).filter(
        (file): file is File => isComposerFile(file) && !originalFiles.includes(file),
      ),
    );
    draftFiles.set(draftKey, originalFiles);
    draftFiles.delete(backupKey);
    saveRecord(null);
    setUnresolved(null);
    sync();
    if (owner.current) setError(message);
  };
  const enter = (record: QueueEdit, confirmed: Data, input: unknown[]) => {
    if (!confirmed.paused) throw new Error("队列未确认暂停，原草稿已保留");
    const attachments = input.filter(
      (part): part is Data =>
        !!part && typeof part === "object" && "type" in part && part.type !== "text",
    );
    const parsed = sentImageAnnotations(
      input
        .flatMap((part) =>
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join("\n"),
      attachments,
    );
    saveRecord({
      ...record,
      attachments,
      imageNotes: parsed.notes,
      revision: confirmed.revision,
      phase: "editing",
      unknown: undefined,
    });
    setUnresolved(null);
    composerDraftStorage.setItem(draftKey, parsed.text);
    composerDraftStorage.removeItem(`${draftKey}:skills`);
    composerDraftStorage.removeItem(`${draftKey}:goal`);
    draftFiles.set(draftKey, []);
    sync();
  };
  const mutation = (
    record: QueueEdit,
    request: Extract<QueueEditInput, { operation: "pause" | "update" | "resume" }>,
  ) => {
    const requestId = crypto.randomUUID();
    // 请求发出前保留业务键；切换任务或重新挂载后只读核对原请求。
    saveRecord({ ...record, unknown: { requestId, operation: request.operation } });
    setAwaiting(true);
    return action("queueEdit", {
      projectId: project.id,
      threadId,
      expectedRevision: record.revision,
      requestId,
      ...request,
    }).finally(() => setAwaiting(false));
  };
  const unknown = (
    record: QueueEdit,
    cause: Error & { submissionUnknown?: boolean; requestId?: string },
    operation: "pause" | "update" | "resume",
  ) => {
    saveRecord({
      ...record,
      ...(cause.submissionUnknown && cause.requestId
        ? { unknown: { requestId: cause.requestId, operation } }
        : {}),
    });
    // 结果未知时先自动核对，不提示；只有明确的失败才说出来。
    if (owner.current && !cause.submissionUnknown && !wasReported(cause))
      setError(currentErrorText(cause));
  };
  const begin = async (target: Data) => {
    if (edit || busy || pending || annotationBlocked || !connected || target.status !== "pending")
      return;
    const record: QueueEdit = {
      id: target.id,
      revision: queue.revision,
      wasPaused: queue.paused,
      phase: "opening",
      attachments: recordItems(target.input).filter((part: Data) => part.type !== "text"),
      original: {
        text: api.current?.getMarkdown() ?? composerDraftStorage.getItem(draftKey) ?? "",
        skills: composerDraftStorage.getItem(`${draftKey}:skills`),
        goal: composerDraftStorage.getItem(`${draftKey}:goal`),
      },
    };
    saveRecord(record);
    draftFiles.set(backupKey, draftFiles.get(draftKey) ?? []);
    setBusy(true);
    setError("");
    let settled = false;
    try {
      const paused = queue.paused
        ? await readAction("queue", { projectId: project.id, threadId })
        : await mutation(record, { operation: "pause" });
      settled = true;
      // 暂停不比对版本；只要这条消息还在排队，就以暂停后拿到的最新队列为准进入编辑。
      const current = paused.items.find((row: Data) => row.id === target.id);
      if (current?.status !== "pending") throw new Error("这条消息已经不在队列里，原草稿已保留");
      enter(record, paused, current.input);
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean };
      // 暂停被明确拒绝时什么都没发生：直接回到原草稿，不把人留在打不开的编辑状态里。
      if (!settled && !failure.submissionUnknown)
        restoreLocal(record, wasReported(failure) ? "" : currentErrorText(failure));
      else unknown(record, failure, "pause");
    } finally {
      setBusy(false);
    }
  };
  const finish = async (record: QueueEdit) => {
    saveRecord({ ...record, phase: "restoring", unknown: undefined });
    if (record.wasPaused || record.phase === "opening") {
      restoreLocal(record);
      return;
    }
    try {
      const latest = await readAction("queue", { projectId: project.id, threadId });
      // 队列版本已变、已被别处继续或换了暂停原因时不再动它；仍是本次编辑造成的暂停就照常继续。
      if (latest.revision !== record.revision || !latest.paused || latest.pauseReason !== "user") {
        restoreLocal(record);
        return;
      }
      await mutation({ ...record, phase: "restoring" }, { operation: "resume" });
      restoreLocal(record);
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean; requestId?: string };
      if (failure.submissionUnknown) unknown({ ...record, phase: "restoring" }, failure, "resume");
      else restoreLocal(record, `原草稿已恢复；队列未自动继续：${currentErrorText(failure)}`);
    }
  };
  const save = async () => {
    if (
      annotationBlocked ||
      !edit ||
      edit.phase !== "editing" ||
      edit.unknown ||
      conflict ||
      busy ||
      pending ||
      configureInFlight ||
      !connected
    )
      return;
    setBusy(true);
    setError("");
    const record = { ...edit, phase: "saving" as const };
    saveRecord(record);
    try {
      const input = composerInput(
        composerDraftStorage.getItem(draftKey) ?? "",
        draftFiles.get(draftKey) ?? [],
      );
      const imageSnapshot = snapshotImageAnnotations(input.files);
      const additions = await uploadFiles(input.files);
      const updated = await mutation(record, {
        operation: "update",
        queueItemId: record.id,
        text: [
          input.text,
          imageAnnotationText(record.imageNotes ?? []),
          serializeImageAnnotations(imageSnapshot, additions, record.attachments.length),
        ]
          .filter(Boolean)
          .join("\n\n"),
        attachments: additions,
        retainedInput: record.attachments,
      });
      await finish({ ...record, revision: updated.revision });
    } catch (cause) {
      unknown({ ...record, phase: "editing" }, cause as Error, "update");
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!edit || edit.unknown || busy || pending) return;
    setBusy(true);
    try {
      await finish(edit);
    } finally {
      setBusy(false);
    }
  };
  const reconcile = async () => {
    if (!edit?.unknown || busy || !connected) return;
    setBusy(true);
    try {
      const result = await action("reconcile", { projectId: project.id });
      const known = recoveredOutcome(
        { outcomes: result.outcomes },
        edit.unknown.requestId,
        threadId,
        result.outcomes?.[edit.unknown.requestId]?.operation
          ? {
              requestId: edit.unknown.requestId,
              method: `areal/queue/${edit.unknown.operation}`,
              target: { kind: "thread", threadId },
            }
          : undefined,
      );
      const observed = known
        ? null
        : await readAction("queue", {
            projectId: project.id,
            threadId,
            requestId: edit.unknown.requestId,
            operation: edit.unknown.operation,
          });
      const outcome = known ?? (observed?.confirmed ? observed : null);
      if (!outcome) return;
      setUnresolved(null);
      const record = { ...edit, unknown: undefined };
      if (outcome.status === "failed" || outcome.accepted === false) {
        if (edit.unknown.operation === "resume") restoreLocal(record, outcome.message);
        else {
          saveRecord(record);
          setError(outcome.message ?? "队列操作执行失败，编辑内容已保留。");
        }
      } else if (edit.unknown.operation === "pause") {
        // 恢复日志只保留受理版本；完整队列始终从原 Thread 的权威读取获取。
        const revision = outcome.result?.revision;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)
          throw new Error("原队列回执不完整，请继续核对原请求。");
        const latest = await readAction("queue", { projectId: project.id, threadId });
        const item = latest.items.find((row) => row.id === record.id);
        if (latest.revision !== revision || !item || item.status !== "pending") {
          saveRecord(record);
          setError("暂停已确认，但队列随后更新；原草稿已保留，请取消后核对。");
        } else enter(record, latest, item.input);
      } else if (edit.unknown.operation === "update") {
        const revision = outcome.result?.revision;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)
          throw new Error("原队列回执不完整，请继续核对原请求。");
        await finish({ ...record, revision });
      } else restoreLocal(record);
    } finally {
      setBusy(false);
    }
  };
  useAutoReconcile(unconfirmed ? edit?.unknown?.requestId : null, connected, reconcile, () => {
    if (!edit) return;
    // 自动核对结束只提示，保留原请求与编辑草稿等待权威结果。
    setUnresolved(edit.unknown?.requestId ?? null);
  });
  return {
    edit,
    busy,
    conflict,
    feedback,
    unconfirmed,
    unresolved,
    begin,
    save,
    cancel,
    reconcile,
    locked: !!edit && (edit.phase !== "editing" || !!edit.unknown),
    saveDisabled:
      annotationBlocked ||
      localBusy ||
      (inFlight && !configureInFlight) ||
      pending ||
      !connected ||
      conflict ||
      edit?.phase !== "editing" ||
      !!edit?.unknown,
    removeAttachment: (index: number) => {
      if (edit && !busy && !edit.unknown)
        saveRecord({
          ...edit,
          attachments: edit.attachments.filter((_, at) => at !== index),
          imageNotes: (edit.imageNotes ?? [])
            .filter((note) => note.attachmentIndex !== index)
            .map((note) => ({
              ...note,
              attachmentIndex:
                note.attachmentIndex > index ? note.attachmentIndex - 1 : note.attachmentIndex,
            })),
        });
    },
  };
}
