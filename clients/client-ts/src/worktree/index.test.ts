import { currentCheckout, discardDecision, landingActions, landingStatusKey, landingTarget, receiptState, setupGate } from "./index.ts";

function test(name: string, run: () => void) {
  try { run(); } catch (cause) { throw Error(name, { cause }); }
}
function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) throw Error("unexpected value " + String(actual));
}
function deepEqual(actual: unknown, expected: unknown) {
  equal(JSON.stringify(actual), JSON.stringify(expected));
}

const tree = { branchName: "wt-0123456789ab", baseRef: "refs/heads/main", setupState: "none",
  executionProjectId: "execution", threadId: "thread", worktreeId: "tree", lifecycleState: "active",
  landedSourceHead: null, queued: false };
const diff = { headCommit: "head", dirty: false, precheck: "ready" };

test("setup and archived checkouts fence landing", () => {
  equal(currentCheckout([tree], "parent", "thread")?.branchName, tree.branchName);
  equal(currentCheckout([tree], "elsewhere", "another"), undefined);
  equal(landingTarget(tree.baseRef, "other"), "main");
  equal(setupGate({ ...tree, queued: true, setupState: "succeeded" }), "queued");
  equal(setupGate({ ...tree, queued: true, setupState: "running" }), "running");
  equal(landingActions({ ...tree, setupState: "failed" }, diff, false).retry, true);
  deepEqual(landingActions({ ...tree, lifecycleState: "removed" }, diff, false),
    { merge: false, push: false, discard: false, retry: false });
});

test("precheck, ownership and uncommitted changes cannot be bypassed by action eligibility", () => {
  equal(landingActions(tree, diff, false).merge, true);
  equal(landingActions(tree, { ...diff, precheck: "conflict" }, false).merge, false);
  equal(landingActions(tree, { ...diff, precheck: "checked_out_elsewhere" }, false).push, false);
  equal(landingActions(tree, { ...diff, dirty: true }, false).push, false);
  equal(landingActions(tree, diff, true).discard, false);
});

test("the checkout branch is push-only and a refused push has a settled receipt", () => {
  const own = { ...diff, precheck: "self_branch" };
  deepEqual(landingActions(tree, own, false), { merge: false, push: true, discard: true, retry: false });
  const result = { worktreeId: tree.worktreeId, status: "push_rejected" };
  equal(receiptState("c", tree.worktreeId, { commandId: "c", admissionState: "accepted", submissionUnknown: false, result }), "accepted");
});

test("permanent loss requires an explicit confirmation for this tree and unsaved paths", () => {
  const prompt = { worktreeId: tree.worktreeId, paths: ["huge.bin"], confirmed: false };
  equal(discardDecision(tree, prompt), "blocked");
  equal(discardDecision(tree, { ...prompt, paths: [] }), "snapshot");
  equal(discardDecision(tree, { ...prompt, confirmed: true }), "permanent");
  equal(discardDecision(tree, { ...prompt, confirmed: true, worktreeId: "other" }), "ask");
});

test("uncertain commands require original receipt and matching target", () => {
  const r = { commandId: "c", admissionState: "accepted", submissionUnknown: false, result: tree };
  equal(receiptState("c", "tree", r), "accepted");
  equal(receiptState("c", "elsewhere", r), "check");
  equal(receiptState("d", "tree", r), "check");
  equal(receiptState("c", "tree", { ...r, submissionUnknown: true }), "check");
  equal(receiptState("c", "tree", { ...r, admissionState: "rejected", error: { noMutation: true } }), "rejected");
});

test("landingStatusKey prefers transient errors, then authoritative landedState, then diff state", () => {
  equal(landingStatusKey({ landedState: "merged_local" }, "", undefined), "merged_local");
  equal(landingStatusKey({ landedState: "pushed_branch" }, "", undefined), "pushed_branch");
  equal(landingStatusKey({ landedState: "discarded" }, "", undefined), "discarded");
  equal(landingStatusKey({ landedState: "merged_local" }, "push_rejected", diff), "push_rejected");
  equal(landingStatusKey({ landedState: "merged_local" }, "blocked", diff), "blocked");
  equal(landingStatusKey({ landedState: "unlanded" }, "merged_local", undefined), "merged_local");
  equal(landingStatusKey({ landedState: "unlanded" }, "pushed_branch", undefined), "pushed_branch");
  equal(landingStatusKey({ landedState: "unlanded" }, "", { dirty: true, precheck: "ready" }), "dirty");
  equal(landingStatusKey({ landedState: "unlanded" }, "", { dirty: false, precheck: "conflict" }), "conflict");
  equal(landingStatusKey({ landedState: "unlanded" }, "", { dirty: false, precheck: "self_branch" }), "self_branch");
  equal(landingStatusKey({ landedState: "unlanded" }, "", { dirty: false, precheck: "ready" }), "ready");
  equal(landingStatusKey({ landedState: "unlanded" }, "", { dirty: false, precheck: "other" }), "unavailable");
  equal(landingStatusKey({ landedState: "unlanded" }, "", undefined), "check");
});

test("landingStatusKey suppresses stale landed receipts once HEAD advances or worktree becomes dirty", () => {
  const mergedAtA = { landedState: "merged_local", landedSourceHead: "commit-a" };
  const pushedAtA = { landedState: "pushed_branch", landedSourceHead: "commit-a" };

  // New conflicting commit B must not be masked by an earlier merged_local receipt from A.
  const conflictAtB = { headCommit: "commit-b", dirty: false, precheck: "conflict" };
  equal(landingStatusKey(mergedAtA, "", conflictAtB), "conflict");
  equal(landingStatusKey(mergedAtA, "merged_local", conflictAtB), "conflict");

  // New ready commit B must not be masked by an earlier pushed_branch receipt from A.
  const readyAtB = { headCommit: "commit-b", dirty: false, precheck: "ready" };
  equal(landingStatusKey(pushedAtA, "", readyAtB), "ready");
  equal(landingStatusKey(pushedAtA, "pushed_branch", readyAtB), "ready");

  // Dirty working tree at the same landed commit A must show dirty instead of Merged/Pushed.
  const dirtyAtA = { headCommit: "commit-a", dirty: true, precheck: "ready" };
  equal(landingStatusKey(mergedAtA, "", dirtyAtA), "dirty");
  equal(landingStatusKey(mergedAtA, "merged_local", dirtyAtA), "dirty");
  equal(landingStatusKey(pushedAtA, "pushed_branch", dirtyAtA), "dirty");

  // Explicit transient errors still take precedence even when advanced.
  equal(landingStatusKey(mergedAtA, "push_rejected", conflictAtB), "push_rejected");
  equal(landingStatusKey(mergedAtA, "blocked", dirtyAtA), "blocked");

  // Unadvanced clean HEAD (or missing diff during recheck) preserves landed receipt display.
  const cleanAtA = { headCommit: "commit-a", dirty: false, precheck: "ready" };
  equal(landingStatusKey(mergedAtA, "", undefined), "merged_local");
  equal(landingStatusKey(mergedAtA, "", cleanAtA), "merged_local");
  equal(landingStatusKey(pushedAtA, "", cleanAtA), "pushed_branch");
});
