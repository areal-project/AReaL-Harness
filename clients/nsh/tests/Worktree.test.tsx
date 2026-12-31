import { expect, open, test } from "nsh/test";

test("worktree starter, setup fence, branch chip and permanent discard", async () => {
  const app = await open("./WorktreeProbe.tsx", { platform: "macos", width: 780, height: 980 });
  await app.waitFor("id:worktree.retry");
  expect(app.texts("id:draft.worktreeTrigger").join(" ")).toContain("main");
  expect(app.texts("id:overview.worktree").join(" ")).toContain("wt-0123456789ab");
  expect(app.texts("id:worktree.banner").join(" ")).toContain("setup error");
  expect(app.accessibility("id:worktree.merge")?.disabled).toBe(true);
  await app.press("id:worktree.retry");
  await app.waitUntil(() => app.accessibility("id:worktree.merge")?.disabled === false);
  await app.press("id:check.conflict");
  expect(app.accessibility("id:worktree.merge")?.disabled).toBe(true);
  await app.press("id:worktree.precheck");
  await app.waitUntil(() => app.accessibility("id:worktree.merge")?.disabled === false);
  await app.press("id:worktree.merge");
  await app.waitUntil(() => app.texts("id:log").join(" ").includes("merge_local"));
  await app.press("id:worktree.discard");
  await app.press("id:worktree.confirm");
  await app.waitFor("id:worktree.permanent");
  expect(app.texts().join(" ")).toContain("large.bin");
  expect(app.accessibility("id:worktree.confirm")?.disabled).toBe(true);
  await app.press("id:worktree.permanent");
  await app.press("id:worktree.confirm");
  await app.waitFor("id:worktree.continue");
  await app.press("id:worktree.continue");
  expect(app.texts("id:log").join(" ")).toContain("continue");
});
