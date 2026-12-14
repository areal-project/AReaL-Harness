import { useEffect } from "react";
import type { DraftComposerProps, PrepareBrowserDraft } from "../draftComposerTypes.js";
import { markSending, sending, stageThreadDraft } from "../Composer.js";
import { moveSnapShotDraft } from "../snapshots/drafts.js";
import { transferNewReviewComments } from "../reviewComments.js";
import { transferComposerSkills } from "../ComposerSkills.js";
import { transferComposerPlugins } from "../ComposerPlugins.js";
import {
  safeRemoveItem,
  safeWritePreference,
  writeSubmissionIdentity,
} from "../resilience/safeStorage.js";
import type { RecoveryFailure } from "../recoveryPresentation.js";
import { makeCreationRequest, readPendingCreateId } from "./creationRequest.js";
import type { DraftEditor } from "./useDraftEditor.js";

export function useBrowserDraftPreparation(
  {
    project,
    readAction,
    worktree,
    prepareBrowserDraft,
    prepareProject,
    onWorktreeCreated,
  }: DraftComposerProps,
  editor: DraftEditor,
  {
    key,
    unknown,
    corruptPendingCreate,
    setUnknown,
  }: {
    key: string;
    unknown: string | null;
    corruptPendingCreate: boolean;
    setUnknown(requestId: string): void;
  },
) {
  const {
    mounted,
    setDraftError,
    conversationCreateReadOnly,
    executionReady,
    text,
    files,
    clear,
    goalMode,
  } = editor;
  useEffect(() => {
    if (!prepareBrowserDraft) return;
    const prepare: PrepareBrowserDraft = async () => {
      if (sending.has(key) || unknown || conversationCreateReadOnly) return;
      const existingCreate = readPendingCreateId(key);
      if (corruptPendingCreate || existingCreate.corrupt) {
        if (mounted.current)
          setDraftError("本地待核对创建记录已损坏，已保留原记录并阻止新建会话。");
        return undefined;
      }
      if (existingCreate.requestId) {
        if (mounted.current) setUnknown(existingCreate.requestId);
        return undefined;
      }
      if (!executionReady && !prepareProject) return { issue: "project" };
      if (!editor.effectiveModel) return { issue: "model" };
      const requestId = crypto.randomUUID();
      let accepted = false;
      markSending(key, true);
      try {
        const owner = prepareProject ? await prepareProject() : project;
        const request = makeCreationRequest(owner, worktree, requestId, editor);
        // 创建前必须落盘原请求身份；存储满时阻断派发，防止丢包后无法核对。
        const persisted = writeSubmissionIdentity(
          `${key}:pending-create-request`,
          JSON.stringify(request),
        );
        if (!persisted.ok) {
          if (mounted.current)
            setDraftError("本地存储已满或不可用，无法安全保存原请求身份，已阻止发送。");
          return undefined;
        }
        const result = await readAction("create", request);
        accepted = true;
        if (!mounted.current) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          return;
        }
        const targetKey = stageThreadDraft(project.id, result.threadId, text, files);
        await moveSnapShotDraft(key, targetKey);
        if (!mounted.current) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          return;
        }
        transferNewReviewComments(project.id, result.threadId);
        transferComposerSkills(key, targetKey);
        transferComposerPlugins(key, targetKey);
        if (goalMode) safeWritePreference(`${targetKey}:goal`, "true");
        safeRemoveItem(`${key}:pending-create-request`);
        onWorktreeCreated?.();
        clear();
        return result.threadId as string;
      } catch (cause) {
        // 只有已明确拒绝的创建可在浏览器面板重试，未知结果仍由创建记录恢复。
        if (accepted || (cause as RecoveryFailure).submissionUnknown) {
          writeSubmissionIdentity(`${key}:pending-create`, requestId);
          if (mounted.current) setUnknown(requestId);
          return;
        }
        safeRemoveItem(`${key}:pending-create-request`);
        if (mounted.current) return { issue: "rejected" };
      } finally {
        markSending(key, false);
      }
    };
    prepareBrowserDraft.current = prepare;
    return () => {
      if (prepareBrowserDraft.current === prepare) prepareBrowserDraft.current = null;
    };
  });
}
