// Public projections are deliberately structural. No platform or transport dependencies.
export type Checkout = {
  worktreeId: string;
  executionProjectId: string | null;
  threadId: string | null;
  branchName: string;
  baseRef: string | null;
  setupState: string;
  queued: boolean;
  lifecycleState: string;
  landedState?: string;
  landedSourceHead?: string | null;
};

export type LandingStatusKey =
  | "push_rejected"
  | "blocked"
  | "merged_local"
  | "pushed_branch"
  | "discarded"
  | "dirty"
  | "conflict"
  | "self_branch"
  | "ready"
  | "unavailable"
  | "check";

export function landingStatusKey(
  tree: Pick<Checkout, "landedState" | "landedSourceHead">,
  status: string,
  diff?: { dirty: boolean; precheck: string; headCommit?: string | null },
): LandingStatusKey {
  if (status === "push_rejected") return "push_rejected";
  if (status === "blocked") return "blocked";
  const advanced = Boolean(
    diff && (diff.dirty || (tree.landedSourceHead && diff.headCommit && diff.headCommit !== tree.landedSourceHead)),
  );
  if (!advanced) {
    if (status === "merged_local" || tree.landedState === "merged_local") return "merged_local";
    if (status === "pushed_branch" || tree.landedState === "pushed_branch") return "pushed_branch";
  }
  if (tree.landedState === "discarded") return "discarded";
  if (diff?.dirty) return "dirty";
  if (diff?.precheck === "conflict") return "conflict";
  if (diff?.precheck === "self_branch") return "self_branch";
  if (diff?.precheck === "ready") return "ready";
  return diff ? "unavailable" : "check";
}

export function currentCheckout<T extends Checkout>(rows: readonly T[], projectId: string, threadId: string) {
  const matching = rows.filter(row => row.threadId === threadId);
  if (matching.length === 1) return matching[0];
  return rows.find(row => row.executionProjectId === projectId);
}

export function setupGate(tree: Checkout) {
  if (tree.lifecycleState === "removed") return "archived";
  if (tree.lifecycleState !== "active") return "busy";
  if (tree.setupState === "failed") return "failed";
  if (tree.setupState === "running") return "running";
  if (tree.queued) return "queued";
  return "ready";
}

export function landingTarget(baseRef: string | null, fallback: string) {
  return baseRef?.startsWith("refs/heads/") ? baseRef.slice(11) : fallback;
}

export function landingActions(
  tree: Checkout,
  diff: { dirty: boolean; headCommit: string; precheck: string } | undefined,
  busy: boolean,
) {
  const state = setupGate(tree);
  const clean = !busy && state === "ready" && !!diff?.headCommit && !diff.dirty;
  return {
    merge: clean && diff?.precheck === "ready",
    push: clean && diff?.precheck !== "checked_out_elsewhere",
    discard: !busy && (state === "ready" || state === "failed"),
    retry: !busy && state === "failed",
  };
}

export type LossPrompt = { worktreeId: string; paths: readonly string[]; confirmed: boolean };
export function discardDecision(tree: Checkout, prompt?: LossPrompt) {
  if (!prompt || prompt.worktreeId !== tree.worktreeId) return "ask";
  if (!prompt.paths.length) return "snapshot";
  return prompt.confirmed ? "permanent" : "blocked";
}

export function receiptState(
  commandId: string,
  worktreeId: string | undefined,
  receipt: {
    commandId: string;
    submissionUnknown: boolean;
    admissionState: string;
    result?: { worktreeId: string } | null;
    error?: { noMutation?: boolean } | null;
  },
) {
  if (receipt.commandId !== commandId || receipt.submissionUnknown) return "check";
  if (receipt.admissionState === "rejected" && receipt.error?.noMutation) return "rejected";
  if (receipt.admissionState === "accepted" && receipt.result?.worktreeId &&
      (!worktreeId || receipt.result.worktreeId === worktreeId)) return "accepted";
  return "check";
}
