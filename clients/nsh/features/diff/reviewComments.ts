import { buildPatchLineMap, realLineForVirtual, isRangeInSinglePatchHunk } from "./patchLineMap";

import type { ContextPart, ReviewComment } from "../../../gui/packages/client/generated/host-protocol";
export type { ReviewComment };
export type ReviewBatch = { key: string; comments: ReviewComment[] };
export type ReviewCommentDraft = {
  comments: ReviewComment[];
  editing?: ReviewComment;
  attachedIds?: string[];
  submission?: { requestId: string; comments: ReviewComment[] };
};
export type ReviewVersion = Pick<
  ReviewComment,
  "root" | "scope" | "ref" | "token" | "head" | "base"
>;
const listeners = new Set<(key: string, draft: ReviewCommentDraft) => void>();
export function observeReviewComments(listener: (key: string, draft: ReviewCommentDraft) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const memory = new Map<string, ReviewCommentDraft>();
export const reviewCommentKey = (projectId: string, threadId: string, token?: string) =>
  JSON.stringify([projectId, threadId, token]);
const clone = (value: ReviewCommentDraft): ReviewCommentDraft =>
  JSON.parse(JSON.stringify(value)) as ReviewCommentDraft;
const empty = (): ReviewCommentDraft => ({ comments: [], attachedIds: [] });
export const reviewContextParts = (comments: readonly ReviewComment[]): ContextPart[] => {
  if (!validBatch(comments)) throw Error("Invalid review comment batch");
  return comments.map((comment) => ({ type: "reviewComment", comment }));
};
export const reviewCommentsFromContextParts = (parts: unknown): ReviewComment[] =>
  Array.isArray(parts)
    ? parts.flatMap((part) => {
        const value = part as { type?: unknown; comment?: ReviewComment };
        return value?.type === "reviewComment" && value.comment ? [value.comment] : [];
      })
    : [];
const validComment = (value: unknown): value is ReviewComment => {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    ["id", "path", "root", "scope", "ref", "token", "head", "base", "snippet", "body"].every(
      (key) => typeof v[key] === "string" && (v[key].length <= 65536 || Array.from(v[key]).length <= 65536),
    ) &&
    (v.side === "additions" || v.side === "deletions") &&
    Number.isSafeInteger(v.start) &&
    Number.isSafeInteger(v.end) &&
    Number(v.start) > 0 &&
    Number(v.end) >= Number(v.start) && Number(v.end) - Number(v.start) <= 999
  );
};
const validBatch = (comments: readonly ReviewComment[]) =>
  Array.isArray(comments) && comments.length <= 32 && comments.every(validComment);
const validDraft = (value: unknown): value is ReviewCommentDraft => {
  if (!value || typeof value !== "object") return false;
  const draft = value as ReviewCommentDraft;
  return (
    validBatch(draft.comments) &&
    (!draft.editing || validComment(draft.editing)) &&
    (!draft.attachedIds ||
      draft.attachedIds.every(
        (id) => typeof id === "string" && draft.comments.some((comment) => comment.id === id),
      )) &&
    (!draft.submission ||
      (typeof draft.submission.requestId === "string" &&
        validBatch(draft.submission.comments)))
  );
};
export function readReviewComments(key: string): ReviewCommentDraft {
  const draft = memory.get(key) ?? empty();
  if (!validDraft(draft)) throw Error("Invalid review comment draft");
  return clone(draft);
}
export function writeReviewComments(key: string, draft: ReviewCommentDraft): void {
  if (!validDraft(draft)) throw Error("Invalid review comment draft");
  if (!draft.comments.length && !draft.editing && !draft.submission) memory.delete(key);
  else memory.set(key, clone(draft));
  for (const listener of listeners) listener(key, draft);
}
export function updateReviewComments(
  key: string,
  mutate: (draft: ReviewCommentDraft) => ReviewCommentDraft,
): ReviewCommentDraft {
  const next = mutate(readReviewComments(key));
  writeReviewComments(key, next);
  return next;
}
export function addReviewComment(key: string, comment: ReviewComment): ReviewCommentDraft {
  return updateReviewComments(key, (draft) => ({
    ...draft,
    comments: [...draft.comments, comment],
    attachedIds: [...new Set([...(draft.attachedIds ?? []), comment.id])],
  }));
}
export function editReviewComment(key: string, id: string, body: string): ReviewCommentDraft {
  return updateReviewComments(key, (draft) => ({
    ...draft,
    comments: draft.comments.map((comment) => (comment.id === id ? { ...comment, body } : comment)),
    editing: draft.editing?.id === id ? { ...draft.editing, body } : draft.editing,
  }));
}
export function deleteReviewComment(key: string, id: string): ReviewCommentDraft {
  return updateReviewComments(key, (draft) => ({
    ...draft,
    comments: draft.comments.filter((comment) => comment.id !== id),
    attachedIds: draft.attachedIds?.filter((value) => value !== id),
    editing: draft.editing?.id === id ? undefined : draft.editing,
  }));
}
export const attachedReviewComments = (draft: ReviewCommentDraft): ReviewComment[] =>
  draft.comments.filter((comment) => draft.attachedIds?.includes(comment.id));
export const reviewCommentLabel = (comment: ReviewComment) =>
  comment.path +
  " " +
  (comment.side === "additions" ? "新版" : "旧版") +
  "第 " +
  comment.start +
  (comment.end === comment.start ? "" : "–" + comment.end) +
  " 行";
export function reviewCommentText(comment: ReviewComment): string {
  const scopes: Record<string, string> = {
    turn: "指定轮次文件工具修改",
    "last-turn": "上一轮文件工具修改",
    unstaged: "未暂存的更改",
    staged: "已暂存的更改",
    uncommitted: "未提交的更改",
    task: "任务工作区更改",
    branch: "分支比较",
    commit: "指定提交",
  };
  const versionKind = ["last-turn", "turn"].includes(comment.scope) ? "版本" : "提交";
  return (
    "审查反馈：" +
    comment.body +
    "\n\n位置：" +
    comment.root +
    "/" +
    comment.path +
    "\n" +
    reviewCommentLabel(comment) +
    "\n原始代码：\n" +
    comment.snippet +
    "\n\n比较范围：" +
    (scopes[comment.scope] ?? comment.scope) +
    (["branch", "commit", "turn"].includes(comment.scope) ? "（" + comment.ref + "）" : "") +
    "\n基准" +
    versionKind +
    "：" +
    comment.base +
    "\n当前" +
    versionKind +
    "：" +
    comment.head +
    "\n审查版本：" +
    comment.token +
    "\n以上代码来自采集时的版本，请核对当前文件再修改。"
  );
}
export function captureReviewComment(
  path: string,
  patch: string,
  range: { side?: "old" | "new" | "additions" | "deletions"; start: number; end: number },
  version: ReviewVersion,
  historicalText?: string,
): ReviewComment {
  const side = range.side === "old" || range.side === "deletions" ? "deletions" : "additions",
    mapSide = side === "deletions" ? "old" : "new",
    map = buildPatchLineMap(patch),
    loVirtual = Math.min(range.start, range.end),
    hiVirtual = Math.max(range.start, range.end),
    first = realLineForVirtual(map, mapSide, loVirtual),
    last = realLineForVirtual(map, mapSide, hiVirtual);
  if (hiVirtual - loVirtual > 999) throw Error("Select at most 1,000 lines");
  if (first === undefined || last === undefined || last - first !== hiVirtual - loVirtual ||
      !isRangeInSinglePatchHunk(map, mapSide, first, last))
    throw Error("Selected review lines are not in the patch");
  const lines =
    historicalText === undefined
      ? (mapSide === "old" ? map.oldLines : map.newLines).slice(loVirtual, hiVirtual + 1)
      : historicalText.split("\n").slice(first - 1, last);
  if (lines.length !== hiVirtual - loVirtual + 1)
    throw Error("Selected review lines are not in the patch");
  const comment: ReviewComment = {
    ...version,
    id: "review-" + Date.now() + "-" + Math.random().toString(36).slice(2),
    path,
    side,
    start: Math.min(first, last),
    end: Math.max(first, last),
    snippet: lines.join("\n"),
    body: "",
  };
  if (!validComment(comment)) throw Error("Select a shorter snippet (65,536 characters maximum)");
  return comment;
}
export function detachReviewComments(key: string): void {
  updateReviewComments(key, (draft) => ({ ...draft, attachedIds: [] }));
}
export function consumeReviewComments(key: string, submitted: readonly ReviewComment[]): void {
  if (!submitted.length) return;
  updateReviewComments(key, (draft) => {
    const ids = new Set(submitted.map((comment) => comment.id + ":" + reviewCommentText(comment)));
    const matches = (comment: ReviewComment) =>
      ids.has(comment.id + ":" + reviewCommentText(comment));
    const comments = draft.comments.filter((comment) => !matches(comment));
    return {
      ...draft,
      comments,
      editing: draft.editing && matches(draft.editing) ? undefined : draft.editing,
      attachedIds: draft.attachedIds?.filter((id) => comments.some((comment) => comment.id === id)),
      submission: undefined,
    };
  });
}
export function recordUnknownReviewSubmission(
  key: string,
  requestId: string,
  comments: ReviewComment[],
): void {
  updateReviewComments(key, (draft) => ({ ...draft, submission: { requestId, comments } }));
}
export function reconcileReviewSubmission(key: string, requestId: string, accepted: boolean): void {
  const draft = readReviewComments(key);
  if (draft.submission?.requestId !== requestId) return;
  accepted
    ? consumeReviewComments(key, draft.submission.comments)
    : updateReviewComments(key, (value) => ({ ...value, submission: undefined }));
}
