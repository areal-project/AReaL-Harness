import { test } from "node:test";
import { equal, deepEqual } from "node:assert/strict";
import { currentCheckout, discardDecision, landingActions, landingTarget, receiptState, setupGate } from "./index.ts";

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
