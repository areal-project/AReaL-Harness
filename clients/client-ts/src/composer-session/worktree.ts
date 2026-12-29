type Options = {
  branches?: readonly string[];
  worktrees?: readonly unknown[];
  settings: { branchPrefix?: string; worktreeRoot?: string };
  environments?: readonly { id: string }[];
  environmentRevision?: number;
};

export function nonGitFolder(options: Pick<Options, "branches" | "worktrees">) {
  return options.branches?.length === 0 && options.worktrees?.length === 0;
}

export function selectWorktree(options: Options, sourceRoot: string, ref: string, environmentId?: string, branch = "") {
  if (nonGitFolder(options) || (ref !== "HEAD" && !options.branches?.includes(ref)) ||
      (environmentId && (!options.environments?.some(env => env.id === environmentId) ||
        !Number.isSafeInteger(options.environmentRevision)))) return;
  return {
    mode: "worktree" as const, sourceRoot, ref, branch,
    branchPrefix: options.settings.branchPrefix,
    worktreeRoot: options.settings.worktreeRoot,
    ...(environmentId && { environmentId, environmentRevision: options.environmentRevision }),
  };
}
