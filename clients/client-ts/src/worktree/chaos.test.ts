import { landingActions, landingStatusKey, setupGate, type Checkout } from "./index.ts";
import { SeededRandom } from "../testing/deterministicSim.ts";

const random = new SeededRandom(404);
let step = 0;
function check(ok: boolean, message: string) {
  if (!ok) throw Error(`seed ${random.seed}, step ${step}: ${message}`);
}

const actions = [
  "create",
  "dirty_edit",
  "clean_commit",
  "land_local_success",
  "push_branch_success",
  "push_rejected",
  "blocked",
  "new_commit_after_land",
  "archive",
  "remove",
] as const;
const covered = new Set<string>();
let tree: Checkout = {
  worktreeId: "",
  executionProjectId: "project",
  threadId: "thread",
  branchName: "branch",
  baseRef: "main",
  setupState: "none",
  queued: false,
  lifecycleState: "removed",
};
let diff = { headCommit: "", dirty: false, precheck: "ready" };
for (; step < 500; step++) {
  const action =
    tree.lifecycleState === "removed"
      ? "create"
      : tree.lifecycleState === "removing"
        ? "remove"
        : random.pick(
            actions.filter((a) => a !== "new_commit_after_land" || tree.landedSourceHead),
          );
  covered.add(action);
  let status = "";
  switch (action) {
    case "create":
      tree = {
        ...tree,
        worktreeId: String(step),
        lifecycleState: "active",
        landedState: undefined,
        landedSourceHead: null,
      };
      diff = { headCommit: "base", dirty: false, precheck: "ready" };
      break;
    case "dirty_edit":
      diff.dirty = true;
      break;
    case "clean_commit":
    case "new_commit_after_land":
      diff = { ...diff, headCommit: "commit-" + step, dirty: false };
      break;
    case "land_local_success":
    case "push_branch_success":
      diff.dirty = false;
      tree.landedSourceHead = diff.headCommit;
      tree.landedState = action === "land_local_success" ? "merged_local" : "pushed_branch";
      break;
    case "push_rejected":
    case "blocked":
      status = action;
      if (tree.landedSourceHead) covered.add("stale-" + status);
      break;
    case "archive":
      tree.lifecycleState = "removing";
      break;
    case "remove":
      tree.lifecycleState = "removed";
      break;
  }

  const key = landingStatusKey(tree, status, diff);
  const advanced = diff.dirty || diff.headCommit !== tree.landedSourceHead;
  if (status) check(key === status, "transient error masked by landing");
  if (advanced) {
    check(key !== "merged_local" && key !== "pushed_branch", "stale landing");
    if (tree.landedSourceHead) {
      const stale = landingStatusKey(tree, tree.landedState!, diff);
      check(stale === (diff.dirty ? "dirty" : "ready"), "stale receipt masked changes");
      covered.add(diff.dirty ? "edited" : "advanced");
    }
  } else if (!status) {
    check(key === tree.landedState, "matching landing disappeared");
    covered.add(key);
  }
  const available = tree.lifecycleState === "active";
  const buttons = landingActions(tree, diff, false);
  check((setupGate(tree) === "ready") === available, "setup fence");
  check(
    buttons.merge === (available && !diff.dirty) &&
      buttons.push === buttons.merge &&
      buttons.discard === available &&
      !buttons.retry,
    "invalid lifecycle actions",
  );
}
for (const name of [
  ...actions,
  "stale-push_rejected",
  "stale-blocked",
  "edited",
  "advanced",
  "merged_local",
  "pushed_branch",
])
  check(covered.has(name), "missed " + name);
