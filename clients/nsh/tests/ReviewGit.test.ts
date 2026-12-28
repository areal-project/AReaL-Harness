import { expect, test } from "nsh/test";
import { readGitState, readReview, writeGit, type Scope } from "../features/diff/workspace";

const state = {
  root: "/repo",
  token: "composite",
  head: "abc",
  branch: "topic",
  staged: ["a"],
  unstaged: ["b"],
  remotes: ["origin"],
};
function fixture() {
  const calls: Record<string, unknown>[] = [];
  let current = "patch",
    result: unknown = { applied: true };
  const scope: Scope = {
    target: { projectId: "project", threadId: "thread" },
    project: {
      projectId: "project",
      alias: { projectId: "alias", sourceId: "source" },
      serviceGeneration: "gen",
    },
    host: {
      async request<T>(method: string, fields?: Record<string, unknown>) {
        expect(method).toBe("desktop.command");
        expect(fields?.command).toBe("workspace");
        const r = fields?.request as Record<string, unknown>;
        calls.push(r);
        return (
          r.operation === "gitState"
            ? state
            : { token: current, scope: r.scope, turnId: r.turnId, files: [] }
        ) as T;
      },
      async command<T>(method: string, fields?: Record<string, unknown>) {
        expect(method).toBe("desktop.command");
        expect(fields?.sourceId).toBe("source");
        expect(fields?.serviceGeneration).toBe("gen");
        expect(fields?.command).toBe("workspace");
        calls.push(fields?.request as Record<string, unknown>);
        if (result instanceof Error) throw result;
        return result as T;
      },
    },
  };
  return {
    scope,
    calls,
    respond(value: unknown) {
      result = value;
    },
    change() {
      current = "stale";
    },
  };
}
const target = { projectId: "alias", threadId: "thread" };
const review = { token: "patch", files: [] };
async function failure(action: () => Promise<unknown>, expected: string) {
  let problem = "";
  try {
    await action();
  } catch (cause) {
    problem = String(cause);
  }
  expect(problem).toContain(expected);
}
test("workspace scopes request the selected index, working tree and original Turn", async () => {
  const f = fixture();
  for (const scope of ["unstaged", "staged", "uncommitted"] as const) {
    await readReview(f.scope, "detail", scope);
    expect(f.calls.at(-1)).toEqual({ ...target, operation: "review", scope, summaryOnly: false });
  }
  await readReview(f.scope, { turnId: "original" });
  expect(f.calls.at(-1)).toEqual({ ...target, operation: "turnReview", turnId: "original" });
});
test("Git checks scoped review freshness separately from whole repository stage and unstage CAS", async () => {
  const f = fixture();
  expect(await readGitState(f.scope)).toEqual(state);
  for (const operation of ["gitStage", "gitUnstage"] as const) {
    await writeGit(f.scope, state, review, "staged", { operation });
    expect(f.calls.at(-2)).toEqual({
      ...target,
      operation: "review",
      scope: "staged",
      summaryOnly: true,
    });
    expect(f.calls.at(-1)).toEqual({ ...target, operation, token: state.token });
  }
  f.change();
  await failure(
    () => writeGit(f.scope, state, review, "staged", { operation: "gitCommit", message: "save" }),
    "Stale",
  );
  expect(f.calls.at(-1)?.operation).toBe("review");
});
test("Git commit rejects blanks, unmerged files, rejection and UNKNOWN without claiming success", async () => {
  const f = fixture();
  const run = (message: string) =>
    writeGit(f.scope, state, review, "staged", { operation: "gitCommit", message });
  await failure(() => run("  "), "message");
  expect(f.calls).toHaveLength(0);
  f.respond({
    admissionState: "rejected",
    submissionUnknown: false,
    error: { message: "unmerged" },
  });
  await failure(() => run("save"), "unmerged");
  for (const reply of [
    { admissionState: "accepted", submissionUnknown: true },
    { status: "stillUnknown" },
    {},
    { applied: false },
  ]) {
    f.respond(reply);
    await failure(() => run("save"), "UNKNOWN");
  }
  f.respond({ applied: true, head: "new" });
  expect((await run("save")).head).toBe("new");
  expect(f.calls.at(-1)).toEqual({
    ...target,
    operation: "gitCommit",
    message: "save",
    token: state.token,
  });
});
test("Git push pins destination and head and never retries a failed push", async () => {
  const f = fixture();
  const push = { operation: "gitPush" as const, remote: "origin", targetBranch: "other" };
  const run = () => writeGit(f.scope, state, review, "uncommitted", push);
  f.respond(Object.assign(Error("remote refused"), { submissionUnknown: false }));
  await failure(run, "remote refused");
  expect(f.calls.filter((c) => c.operation === "gitPush")).toEqual([
    { ...target, ...push, token: state.token },
  ]);
  f.respond({ applied: true, head: "other", remote: "origin", targetBranch: "other" });
  await failure(run, "UNKNOWN");
  f.respond({ applied: true, head: "abc", remote: "origin", targetBranch: "other" });
  expect((await run()).head).toBe("abc");
});
