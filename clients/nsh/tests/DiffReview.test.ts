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

test("multi-file patches keep literal deletion headers and never join disjoint hunks", () => {
  const multi = patch + ["diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts",
    "@@ -12 +19 @@", "--- literal", "+++ replacement", "@@ -30 +40 @@", "-end", "+last", ""].join("\n");
  const map = buildPatchLineMap(multi);
  expect(patchPaths(multi)).toEqual([{ oldPath: "old.ts", newPath: "old.ts" }, { oldPath: "b.ts", newPath: "b.ts" }]);
  expect(map.oldVirtualToReal).toEqual([3, 4, 5, 12, 30]);
  expect(map.newVirtualToReal).toEqual([4, 5, 6, 7, 19, 40]);
  expect(map.oldLines[3]).toBe("-- literal");
  expect(map.newLines[4]).toBe("++ replacement");
  let blocked = false;
  try {
    captureReviewComment("b.ts", multi, { side: "old", start: 3, end: 4 },
      { root: "/repo", scope: "staged", ref: "", token: "v", head: "head", base: "base" });
  } catch { blocked = true; }
  expect(blocked).toBe(true);
});

test("Git paths preserve mixed literal Unicode, octal bytes and C escapes", () => {
  expect(unquoteGitPath(String.raw`"b/中🦀\346\265\213\r\b\f\v\a"`)).toBe("中🦀测\r\b\f\v\x07");
});

test("review drafts enforce range, field and batch limits without partial writes", () => {
  const key = reviewCommentKey("p", "t", "limit");
  const version = { root: "/", scope: "staged", ref: "", token: "limit", head: "h", base: "b" };
  const large = "@@ -0,0 +1,1001 @@\n" + "+a\n".repeat(1001);
  const capture = (end: number) => captureReviewComment("file", large, { start: 0, end }, version);
  const comment = capture(999);
  const rejects = (fn: () => unknown) => {
    let rejected = false;
    try { fn(); } catch { rejected = true; }
    expect(rejected).toBe(true);
  };
  rejects(() => capture(1000));
  rejects(() => addReviewComment(key, { ...comment, end: 1001 }));
  rejects(() => addReviewComment(key, { ...comment, snippet: "x".repeat(65537) }));
  addReviewComment(key, { ...comment, body: "x".repeat(65536) });
  for (let i = 1; i < 32; i++) addReviewComment(key, { ...comment, id: String(i) });
  rejects(() => addReviewComment(key, { ...comment, id: "33" }));
  expect(readReviewComments(key).comments).toHaveLength(32);
});
