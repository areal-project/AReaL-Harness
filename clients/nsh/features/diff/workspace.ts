import type { ShellProjectRow, Target } from "../sidebar/index";

export type FileChange = {
  path: string;
  binary?: boolean;
  additions: number;
  deletions: number;
  hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: Array<{ kind: "add" | "del" | "context" | "meta"; text: string }>;
  }>;
};
export type ReviewFileStats = {
  fileCount: number;
  additions: number;
  deletions: number;
};

export function summarizeReviewFiles(files: readonly FileChange[]): ReviewFileStats {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (!file.binary) {
      additions += Math.max(0, file.additions);
      deletions += Math.max(0, file.deletions);
    }
  }
  return { fileCount: files.length, additions, deletions };
}

export type TreeScope = "unstaged" | "staged" | "uncommitted";
export type Review = {
  root?: string;
  scope?: string;
  head?: string;
  base?: string;
  git?: boolean;
  conflicts?: string[];
  token: string;
  files: FileChange[];
  truncated?: boolean;
  turnId?: string;
  notice?: string;
  stale?: boolean;
};
export type Scope = {
  host: {
    request?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
    command?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  };
  target: Target;
  project: ShellProjectRow;
};

export function workspace(scope: Scope, fields: Record<string, unknown>) {
  const { project, target } = scope;
  if (project.projectId !== target.projectId) throw Error("Workspace unavailable");
  return {
    ...target,
    sourceId: project.alias?.sourceId,
    serviceGeneration: project.serviceGeneration,
    command: "workspace",
    request: {
      projectId: project.alias?.projectId ?? target.projectId,
      threadId: target.threadId,
      ...fields,
    },
  };
}

export async function readReview(
  scope: Scope,
  mode: "summary" | "detail" | { turnId: string },
  tree: TreeScope = "unstaged",
): Promise<Review> {
  if (!scope.host.request) throw Error("Review unavailable");
  const review = await scope.host.request<Review>(
    "desktop.command",
    workspace(
      scope,
      typeof mode === "string"
        ? { operation: "review", scope: tree, summaryOnly: mode === "summary" }
        : { operation: "turnReview", turnId: mode.turnId },
    ),
  );
  if (
    !Array.isArray(review.files) ||
    review.stale ||
    (typeof mode === "string" && (review.turnId || (review.scope && review.scope !== tree))) ||
    (typeof mode !== "string" && review.turnId !== mode.turnId)
  )
    throw Error("Stale review");
  return review;
}

export function filePatch(summary: Review, detail: Review, path: string) {
  if (
    !summary.token ||
    detail.stale ||
    summary.token !== detail.token ||
    summary.turnId !== detail.turnId ||
    !summary.files.some((f) => f.path === path)
  )
    throw Error("Stale review");
  const file = detail.files.find((f) => f.path === path);
  if (!file) throw Error("Stale review");
  if (file.binary || !file.hunks.length) return "";
  const prefix = { add: "+", del: "-", context: " ", meta: "\\" };
  // 文件名只作标题，不能让换行或特殊路径改变补丁结构。
  return (
    [
      "--- a/file",
      "+++ b/file",
      ...file.hunks.flatMap((h) => [
        "@@ -" + h.oldStart + "," + h.oldLines + " +" + h.newStart + "," + h.newLines + " @@",
        ...h.lines.map((l) => prefix[l.kind] + l.text),
      ]),
    ].join("\n") + "\n"
  );
}

export type GitState = {
  root: string;
  head: string;
  branch: string;
  token: string;
  staged: string[];
  unstaged: string[];
  remotes: string[];
};
export type GitWrite =
  | { operation: "gitStage" | "gitUnstage" }
  | { operation: "gitCommit"; message: string }
  | { operation: "gitPush"; remote: string; targetBranch: string };

export async function readGitState(scope: Scope) {
  const state = await scope.host.request?.<GitState>(
    "desktop.command",
    workspace(scope, { operation: "gitState" }),
  );
  if (
    !state?.token ||
    !state.root ||
    ![state.token, state.root, state.head, state.branch].every((v) => typeof v === "string") ||
    ![state.staged, state.unstaged, state.remotes].every(
      (v) => Array.isArray(v) && v.every((item) => typeof item === "string"),
    )
  )
    throw Error("Git state unavailable");
  return state;
}

type Applied = { applied: true; head?: string; remote?: string; targetBranch?: string };
export async function writeGit(
  scope: Scope,
  state: GitState,
  review: Review,
  tree: TreeScope,
  action: GitWrite,
  current = () => true,
): Promise<Applied> {
  if (
    !scope.host.command ||
    !state.token ||
    review.turnId ||
    !review.token ||
    review.stale ||
    (review.root && review.root !== state.root) ||
    (review.head !== undefined && review.head !== state.head)
  )
    throw Error("Stale review");
  if (
    action.operation === "gitCommit" &&
    (!state.staged.length ||
      !action.message.trim() ||
      action.message.includes("\0") ||
      action.message.length > 10000)
  )
    throw Error("Invalid commit message");
  if (
    action.operation === "gitPush" &&
    (!state.head ||
      !state.branch ||
      !state.remotes.includes(action.remote) ||
      !action.targetBranch.trim() ||
      action.targetBranch.startsWith("-") ||
      action.targetBranch.length > 512)
  )
    throw Error("Invalid push destination");
  // 审查令牌只覆盖选定范围。写入时 Host 另用涵盖索引、工作树、分支和远端的复合令牌做 CAS。
  const fresh = await readReview(scope, "summary", tree);
  if (!current() || fresh.token !== review.token) throw Error("Stale review");
  if (fresh.conflicts?.length) throw Error("Unresolved merge conflicts");
  const result = await scope.host
    .command<
      Applied & {
        admissionState?: string;
        submissionUnknown?: boolean;
        status?: string;
        error?: { message?: string };
      }
    >("desktop.command", workspace(scope, { ...action, token: state.token }))
    .catch((cause) => {
      if (cause?.notDispatched || cause?.submissionUnknown === false) throw cause;
      throw Error("UNKNOWN");
    });
  if (
    !result ||
    result.submissionUnknown ||
    result.status === "stillUnknown" ||
    (result.admissionState && result.submissionUnknown !== false)
  )
    throw Error("UNKNOWN");
  if (result.admissionState === "rejected" || result.status === "rejected")
    throw Error(result.error?.message ?? "Git operation rejected");
  if (
    (result.admissionState && result.admissionState !== "accepted") ||
    result.applied !== true ||
    (action.operation === "gitCommit" && (typeof result.head !== "string" || !result.head)) ||
    (action.operation === "gitPush" &&
      (result.head !== state.head ||
        result.remote !== action.remote ||
        result.targetBranch !== action.targetBranch))
  )
    throw Error("UNKNOWN");
  return result;
}
