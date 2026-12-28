import { expect, test } from "nsh/test";
import {
  buildPatchLineMap,
  isRangeInSinglePatchHunk,
  patchPaths,
  unquoteGitPath,
} from "../features/diff/patchLineMap";
import {
  addReviewComment,
  attachedReviewComments,
  captureReviewComment,
  consumeReviewComments,
  readReviewComments,
  recordUnknownReviewSubmission,
  reconcileReviewSubmission,
  reviewCommentKey,
  reviewCommentText,
} from "../features/diff/reviewComments";

const patch =
  [
    "diff --git a/old.ts b/old.ts",
    "--- a/old.ts",
    "+++ b/old.ts",
    "@@ -3,3 +4,4 @@",
    " context",
    "-removed",
    "+-- literal",
    "+++ literal",
    " context2",
  ].join("\n") + "\n";

test("patchLineMap keeps literal -- and ++ content and maps both sides", () => {
  const map = buildPatchLineMap(patch);
  expect(map.oldVirtualToReal).toEqual([3, 4, 5]);
  expect(map.newVirtualToReal).toEqual([4, 5, 6, 7]);
  expect(map.newLines).toEqual(["context", "-- literal", "++ literal", "context2"]);
  expect(isRangeInSinglePatchHunk(map, "new", 5, 7)).toBe(true);
  expect(patchPaths(patch)).toEqual([{ oldPath: "old.ts", newPath: "old.ts" }]);
});

test("unquoteGitPath decodes prefixes and octal UTF-8 bytes", () => {
  expect(unquoteGitPath("a/src/file.ts")).toBe("src/file.ts");
  expect(unquoteGitPath(String.raw`"a/\346\265\213.ts"`)).toBe("测.ts");
});

test("review comments survive edits, batch attach, and UNKNOWN reconciliation", () => {
  const key = reviewCommentKey("project", "thread", "token");
  const comment = captureReviewComment(
    "old.ts",
    patch,
    { side: "new", start: 1, end: 2 },
    { root: "/repo", scope: "unstaged", ref: "", token: "token", head: "head", base: "base" },
  );
  const saved = addReviewComment(key, { ...comment, body: "Please keep the context" });
  expect(attachedReviewComments(saved)).toHaveLength(1);
  expect(reviewCommentText(saved.comments[0])).toContain("审查反馈：Please keep the context");
  recordUnknownReviewSubmission(key, "req-1", saved.comments);
  reconcileReviewSubmission(key, "other", true);
  expect(readReviewComments(key).comments).toHaveLength(1);
  reconcileReviewSubmission(key, "req-1", true);
  expect(readReviewComments(key).comments).toHaveLength(0);
  consumeReviewComments(key, []);
});
