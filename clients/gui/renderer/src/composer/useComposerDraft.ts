import { takeDraftFocus } from "../draft-composer/firstTurn.js";
import type { PendingMessage } from "../pendingMessage.js";
import { useSnapShotDraft } from "../snapshots/activeDraft.js";
import { consumeSnapShotFiles } from "../snapshots/drafts.js";
import { composerUploadOwner, forgetComposerUploads } from "../ComposerUploadState.js";
import {
  conversationSelectionScope,
  useConversationSelections,
  consumeConversationSelections,
} from "../conversationSelectionReference.js";
import { composerDraftStorage, flushComposerDrafts } from "../composerDraftStorage.js";
import { errorText, rawText } from "../errors/errorCopy.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  composerInput,
  isComposerFile,
  type ComposerDraftAttachment,
} from "../ComposerAttachments.js";
import { imageAnnotationBlocked, useImageAnnotationRevision } from "../imageAnnotations.js";
import { browserAnnotation, useBrowserAnnotationEditing } from "../browserAnnotations.js";
import { attachedReviewComments, reviewCommentKey, useReviewComments } from "../reviewComments.js";
import type { LexicalChatInputHandle } from "../LexicalChatInput.js";
import type { PersistentEditorBridge } from "../prompt-editor/PersistentEditorBridge.js";
import type { Data } from "../services.js";
import { recoveryMessage, type RecoveryFailure } from "../recoveryPresentation.js";
import { attachmentDrafts } from "../composerDraftAttachments.js";
import type { Translate } from "../i18n/uiMessage.js";

export const attachmentErrors = new Map<string, string>();

export function useComposerDraft(
  key: string,
  project: Data,
  thread: Data,
  sendingMessage: boolean,
  outgoing: PendingMessage | undefined,
  t: Translate,
  persistentEditor?: PersistentEditorBridge,
) {
  useEffect(() => flushComposerDrafts, [key]);
  useSnapShotDraft(key);
  const uploadOwner = composerUploadOwner(project, thread.id);
  const selectionScope = conversationSelectionScope(project.id, thread.id);
  const references = useConversationSelections(selectionScope);
  const reviewKey = reviewCommentKey(project.id, thread.id);
  const reviewDraft = useReviewComments(reviewKey);
  const comments = attachedReviewComments(reviewDraft.draft);
  const localApi = useRef<LexicalChatInputHandle | null>(null);
  const api = persistentEditor?.apiRef ?? localApi;
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const ownsSharedEditor = () =>
    mountedRef.current &&
    activeKeyRef.current === key &&
    (!persistentEditor || persistentEditor.isOwnedBy(key));
  useEffect(() => {
    // 待提交预览只清空现有编辑器，保留 Enter 发送时的焦点与选区所有权。
    if (outgoing && !outgoing.firstTurn && ownsSharedEditor()) api.current?.clear();
  }, [outgoing]);
  const clearingPending = useRef(false);
  const [workspaceReferencePending, setWorkspaceReferencePending] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(() => composerDraftStorage.getItem(key) ?? "");
  const transferredFocus = useRef(false);
  useLayoutEffect(() => {
    // 在同一次提交中领取焦点，等子组件的被动副作用安装编辑器 API 后再使用。
    transferredFocus.current = takeDraftFocus(key);
  }, [key]);
  useEffect(() => {
    const focus = transferredFocus.current;
    transferredFocus.current = false;
    if (ownsSharedEditor()) {
      if (outgoing?.firstTurn && text) api.current?.setText(text, !focus);
      if (focus) api.current?.focus();
    }
  }, [key]);
  const [goalMode, setGoalMode] = useState(
    () => composerDraftStorage.getItem(`${key}:goal`) === "true",
  );
  const [goalError, setGoalError] = useState("");
  const isSide = thread.conversation?.kind === "side";
  const creatingGoal = !isSide && goalMode && !thread.goals?.goal;
  const changeGoalMode = (enabled: boolean) => {
    if (enabled) composerDraftStorage.setItem(`${key}:goal`, "true");
    else composerDraftStorage.removeItem(`${key}:goal`);
    if (mountedRef.current && activeKeyRef.current === key) {
      setGoalMode(enabled);
      setGoalError("");
    }
    if (ownsSharedEditor()) api.current?.focus();
  };
  const [files, setFiles] = useState<ComposerDraftAttachment[]>(
    () => attachmentDrafts.get(key) ?? [],
  );
  const input = composerInput(text, files);
  useImageAnnotationRevision();
  const imageEditing = imageAnnotationBlocked(key, input.files);
  const annotationEditing = useBrowserAnnotationEditing(key) || imageEditing;
  const invalidAnnotation = input.files.some(
    (file) => browserAnnotation(file)?.comment.trim() === "",
  );
  const [admissionError, setAdmissionError] = useState(() => attachmentErrors.get(key) ?? "");
  const [admissionAttempt, setAdmissionAttempt] = useState(0);
  useEffect(() => {
    attachmentDrafts.set(key, files);
    window.dispatchEvent(new CustomEvent("areal-attachments-change", { detail: key }));
  }, [key, files]);
  // 附件拒绝与释放提交锁可能同时发生，必须先写入本次错误，再由下方的布局副作用恢复草稿。
  useLayoutEffect(() => {
    if (admissionError) attachmentErrors.set(key, admissionError);
    else attachmentErrors.delete(key);
  }, [key, admissionError]);
  // 附件失败以“文件名: 原因”标出是哪个附件；原因同样取自错误文案表。
  const admissionText = (cause: unknown, submittedFiles = files) => {
    const message = rawText(cause) ?? "";
    const file = submittedFiles
      .filter(isComposerFile)
      .find((file) => message.startsWith(`${file.name}:`));
    return file
      ? `${file.name}: ${errorText(t, cause)}`
      : recoveryMessage(cause as RecoveryFailure, "operation", t);
  };
  const sendingMessageRef = useRef(sendingMessage);
  sendingMessageRef.current = sendingMessage;
  const messageSendingRef = useRef(false);
  const clearText = () => {
    if (ownsSharedEditor()) api.current?.clear();
    const remaining = (attachmentDrafts.get(key) ?? files).filter(
      (file) => !("kind" in file && file.kind === "pasted-text"),
    );
    if (remaining.length) attachmentDrafts.set(key, remaining);
    else attachmentDrafts.delete(key);
    composerDraftStorage.removeItem(key);
    if (mountedRef.current && activeKeyRef.current === key) {
      setText("");
      setFiles(remaining);
    }
  };
  const clear = (clearCatalog: () => void) => {
    if (ownsSharedEditor()) api.current?.clear();
    const remaining = (attachmentDrafts.get(key) ?? []).filter((file) => !files.includes(file));
    // 后续消费操作会同步通知草稿监听器，先完成存储结算以免读回已发送内容。
    if (remaining.length) attachmentDrafts.set(key, remaining);
    else attachmentDrafts.delete(key);
    composerDraftStorage.removeItem(key);
    window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
    forgetComposerUploads(uploadOwner, files.filter(isComposerFile));
    clearCatalog();
    consumeConversationSelections(selectionScope, references);
    void consumeSnapShotFiles(files.filter(isComposerFile));
    if (mountedRef.current && activeKeyRef.current === key) {
      setText("");
      setFiles(remaining);
      setAdmissionError("");
    }
  };
  const onTextChange = (value: string) => {
    if (clearingPending.current && !value) {
      clearingPending.current = false;
      return;
    }
    clearingPending.current = false;
    setText(value);
    // 恢复编辑器原文也会通知 onChange，只有内容变化才推进草稿版本。
    if (value === (composerDraftStorage.getItem(key) ?? "")) return;
    composerDraftStorage.scheduleItem(key, value);
    composerDraftStorage.scheduleItem(
      `${key}:version`,
      String(Number(composerDraftStorage.getItem(`${key}:version`) ?? 0) + 1),
    );
  };
  const addFiles = (added: ComposerDraftAttachment[]) =>
    setFiles((current) => [...current, ...added]);
  return {
    api,
    ownsSharedEditor,
    upload,
    uploadOwner,
    selectionScope,
    references,
    reviewKey,
    reviewDraft,
    comments,
    clearingPending,
    workspaceReferencePending,
    setWorkspaceReferencePending,
    text,
    setText,
    goalMode,
    setGoalMode,
    goalError,
    setGoalError,
    creatingGoal,
    changeGoalMode,
    input,
    files,
    setFiles,
    addFiles,
    annotationEditing,
    invalidAnnotation,
    admissionError,
    setAdmissionError,
    admissionAttempt,
    setAdmissionAttempt,
    admissionText,
    messageSendingRef,
    sendingMessageRef,
    clearText,
    clear,
    onTextChange,
  };
}

export function useComposerDraftRestoration(
  key: string,
  sendingMessage: boolean,
  draft: ReturnType<typeof useComposerDraft>,
) {
  const {
    api,
    ownsSharedEditor,
    setGoalMode,
    setText,
    setFiles,
    setAdmissionError,
    messageSendingRef,
    sendingMessageRef,
  } = draft;
  // 首发的回执由草稿页消费，目标会话的本地输入可能仍是转存的原文。
  // 释放提交锁时在绘制前同步已结算的草稿，避免把它显示成下一条排队消息。
  useLayoutEffect(() => {
    setGoalMode(composerDraftStorage.getItem(`${key}:goal`) === "true");
    if (!sendingMessage) {
      const draft = composerDraftStorage.getItem(key) ?? "";
      if (ownsSharedEditor() && api.current && api.current.getMarkdown() !== draft)
        api.current.syncText(draft);
      setText(draft);
      setFiles(attachmentDrafts.get(key) ?? []);
      setAdmissionError(attachmentErrors.get(key) ?? "");
    }
  }, [key, sendingMessage]);
  useEffect(() => {
    const refreshDraft = (event: Event) => {
      if (
        (event as CustomEvent<string>).detail !== key ||
        messageSendingRef.current ||
        sendingMessageRef.current
      )
        return;
      const draft = composerDraftStorage.getItem(key) ?? "";
      setText(draft);
      setFiles(attachmentDrafts.get(key) ?? []);
      if (ownsSharedEditor()) {
        api.current?.setText(draft);
        api.current?.focus();
      }
    };
    window.addEventListener("areal-draft-change", refreshDraft);
    return () => window.removeEventListener("areal-draft-change", refreshDraft);
  }, [key]);
}
