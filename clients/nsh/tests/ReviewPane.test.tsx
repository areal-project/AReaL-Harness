import { open, expect, test } from "nsh/test";

test("inline draft stays open across unified, split and unified remounts", async () => {
  const app = await open("./ShellReview.tsx", { platform: "macos", width: 840, height: 720 });
  await app.waitFor("id:review.patch");
  await app.press("id:review.layout.unified");
  await app.press("new");
  await app.waitFor("id:review.comment.draft");
  await app.type("id:review.comment.draft", "preserve this draft");
  for (const mode of ["split", "unified"]) {
    await app.press("id:review.layout." + mode);
    await app.waitFor("id:review.layout.active." + mode);
    await app.waitFor("id:review.comment.draft");
    expect(app.value("id:review.comment.draft")).toBe("preserve this draft");
  }
  await app.press("id:review.comment.save");
  await app.waitFor("preserve this draft");
  await app.press("Edit");
  expect(app.value("id:review.comment.draft")).toBe("preserve this draft");
  await app.press("Cancel");
  await app.press("Delete");
  expect(app.count("preserve this draft")).toBe(0);
});

test("narrow review keeps comments on the correct scope and hands the selected version to Composer", async () => {
  const app = await open("./ShellReview.tsx", { platform: "macos", width: 350, height: 740 });
  await app.waitFor("id:review.layout.active.unified");
  expect(app.accessibility("id:review.layout.split")?.disabled).toBe(true);
  await app.press("new");
  await app.type("id:review.comment.draft", "change this");
  await app.press("id:review.comment.save");
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.staged");
  expect(app.count("id:review.scope.menu")).toBe(1);
  await app.press("id:review.scope.staged");
  await app.waitFor("id:review.scope.menu", { state: "gone" });
  await app.waitFor("staged.ts +1 −1");
  expect(app.count("id:review.comment.send")).toBe(0);
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.unstaged");
  await app.press("id:review.scope.unstaged");
  await app.waitFor("change this");
  await app.press("id:review.comment.send");
  await app.waitFor("sample.ts/1/change this");
  expect(app.count("change this")).toBe(1);
});

test("Git buttons read back the new state and review after each confirmed operation", async () => {
  const app = await open("./ShellReview.tsx", { platform: "macos", width: 860, height: 760 });
  await app.waitFor("id:review.git.stage");
  await app.press("id:review.git.stage");
  await app.waitFor("Staged all changes");
  await app.press("id:review.refresh");
  await app.waitFor("id:review.git.unstage");
  expect(app.count("id:review.git.receipt")).toBe(0);
  await app.press("id:review.git.unstage");
  await app.waitFor("Unstaged all changes");
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.uncommitted");
  await app.press("id:review.scope.uncommitted");
  await app.waitFor("uncommitted.ts +1 −1");
  expect(app.count("id:review.git.receipt")).toBe(0);
  await app.press("id:review.git.commit");
  await app.waitFor("id:review.git.message");
  await app.type("id:review.git.message", "save");
  await app.press("id:review.git.confirm");
  await app.waitFor("Committed head-3");
  await app.press("id:review.git.push");
  await app.waitFor("id:review.git.branch");
  expect(app.value("id:review.git.branch")).toBe("topic");
  await app.press("id:review.git.confirm");
  await app.waitFor("Pushed head-3 to origin/topic");
  await app.press("id:review.scope.trigger");
  await app.waitFor("id:review.scope.turn.original");
  await app.press("id:review.scope.turn.original");
  await app.waitFor("original.ts +1 −1");
  await app.waitFor("id:review.scope.backToUnstaged");
  expect(app.count("id:review.git.stage")).toBe(0);
});

test("AppShell sends structured review comments once and waits for the original Composer receipt", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { platform: "macos", width: 1440, height: 960 });
  await app.waitFor("Loaded thread thread-main");
  await app.type("id:composer.input", "unrelated draft");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.patch");
  await app.press("after");
  await app.type("id:review.comment.draft", "fix this");
  await app.press("id:review.comment.save");
  await app.press("id:review.comment.send");
  const sent = "proj-areal/thread-main/2//1/reviewComment/patch-1/src/file.ts/additions/7/after/fix this";
  await app.waitFor("text:" + sent);
  await app.waitFor("id:composer.submissionCheck");
  expect(app.enabled("id:review.comment.send")).toBe(false);
  await app.press("id:composer.submissionCheck");
  await app.waitFor(sent + ",check-1");
  expect(app.enabled("id:review.comment.send")).toBe(false);
  expect(app.count("fix this")).toBe(1);
  await app.press("id:composer.submissionCheck");
  await app.waitFor("id:composer.submissionLock", { state: "gone" });
  expect(app.texts()).toContain(sent + ",check-1,check-2");
  expect(app.count("id:review.comment.send")).toBe(0);
  expect(app.count("fix this")).toBe(0);
  expect(app.value("id:composer.input")).toBe("unrelated draft");
});

test("Changes can grow past the split threshold without losing a line draft at 1440 pt", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { platform: "macos", width: 1440, height: 900 });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:sidebar.collapse");
  await app.press("id:workbench.toggle");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("id:review.patch");
  await app.press("after");
  await app.type("id:review.comment.draft", "still editing");
  await app.drag("label:Resize panel", { x: -850 });
  const width = app.layout("id:inspector.root")!.width;
  expect(width).toBeGreaterThan(680);
  expect(1440 - width).toBeGreaterThan(379);
  for (const mode of ["split", "unified"]) {
    await app.press("id:review.layout." + mode);
    await app.waitFor("id:review.layout.active." + mode);
    expect(app.value("id:review.comment.draft")).toBe("still editing");
  }
});

test("clean working tree auto-opens latest non-empty turn and Back to Unstaged stays on empty Unstaged", async () => {
  const app = await open("./ShellReview.tsx", {
    platform: "macos",
    width: 350,
    height: 740,
    storage: { scene: "cleanCommitted" },
  });
  await app.waitFor("committed.ts +2 −1");
  await app.waitFor("id:review.scope.backToUnstaged");
  expect(app.texts().join(" ")).toContain(
    "Verified file-tool edits only (shell/external edits excluded).",
  );
  await app.press("id:review.scope.backToUnstaged");
  await app.waitFor("id:review.empty");
  expect(app.count("id:review.scope.backToUnstaged")).toBe(0);
});
