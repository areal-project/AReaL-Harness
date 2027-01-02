import { expect, open, test } from "nsh/test";

const probe = (mode: string) => open("./FirstMessageProbe.tsx", {
  ...(mode === "burst" && { clock: {} }), platform: "macos", width: 1120, height: 860, host: { params: { mode } },
});
type App = Awaited<ReturnType<typeof probe>>;
const counts = (app: App) => JSON.parse(app.texts().find(t => t.startsWith('{"creates"'))!);
async function send(app: App, expectedFirstMessages = 1) {
  await app.type("id:draft.composer.input", "First question");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  expect(counts(app).creates).toBe(1);
  expect(counts(app).firstMessages).toBe(expectedFirstMessages);
}

test("first frame and delayed thread open keep a single optimistic question until the authoritative turn", async () => {
  const app = await probe("success");
  await send(app);
  expect(app.count("id:draft.preview")).toBe(1);
  const bubble = app.layout("id:draft.preview")!;
  expect(bubble.x > 560 && bubble.y < 180).toBe(true);
  expect(app.texts().some(text => text.includes("What should we build") || text.includes("Creating conversation"))).toBe(false);
  expect(app.value("id:draft.composer.input")).toBe("");
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  expect(app.count("id:draft.preview")).toBe(1);
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:draft.preview") === 0);
  expect(app.texts().filter(t => t === "First question").length).toBe(1);
  expect([counts(app).creates, counts(app).firstMessages, counts(app).sends]).toEqual([1, 1, 0]);
});
for (const mode of ["reject", "missing", "unknown", "wrong", "edited"]) {
  test("delayed create preserves the draft and shows one actionable notice: " + mode, async () => {
    const app = await probe(mode);
    await send(app);
    if (mode === "edited") {
      expect(app.value("id:draft.composer.input")).toBe("");
      await app.type("id:draft.composer.input", "New draft");
    }
    await app.press("id:release");
    const rejected = mode === "reject" || mode === "edited";
    await app.waitFor(rejected ? "id:draft.error" : "id:draft.phase.unknown");
    expect(app.count("id:draft.error") + app.count("id:draft.phase.unknown")).toBe(1);
    expect(app.texts().join(" ")).toContain("The project service is unavailable.");
    expect(app.count("id:draft.preview")).toBe(0);
    expect(app.value("id:draft.composer.input")).toBe(mode === "edited" ? "First question\n\nNew draft" : "First question");
    if (mode === "wrong") {
      // 用户在原文已恢复后主动替换正文，保留草稿时不应再拼回原文。
      await app.clear("id:draft.composer.input");
      await app.type("id:draft.composer.input", "New draft");
      await app.press("id:draft.dismissCreate");
      expect(app.value("id:draft.composer.input")).toBe("New draft");
    } else if (!rejected) {
      await app.press("id:draft.checkStatus");
      await app.waitFor("id:composer.input");
      expect(app.value("id:composer.input") ?? "").toBe("");
      expect(app.count("id:draft.preview")).toBe(1);
      expect(counts(app).checks).toBe(1);
    }
    expect([counts(app).creates, counts(app).sends]).toEqual([1, 0]);
  });
}

test("right worktree trigger loads lazily, dismisses on Escape and outside, and opens settings only from Configure", async () => {
  const app = await probe("tree");
  expect(counts(app).options).toBe(0);
  await app.press("id:draft.envSettings");
  expect(counts(app).settings).toBe(0);
  await app.waitFor("id:draft.worktreeBranch.main");
  await app.keyboard.press("escape");
  expect(app.count("id:draft.worktreePopover")).toBe(0);
  await app.press("id:draft.envSettings");
  await app.press("id:release");
  expect(app.count("id:draft.worktreePopover")).toBe(0);
  await app.press("id:draft.envSettings");
  await app.press("id:draft.worktreeBranch.main");
  await app.press("id:draft.worktreeEnv.env-ci");
  expect(app.texts()).toContain("Worktree · main");
  await app.press("id:draft.worktreeConfigureEnv");
  expect([counts(app).options, counts(app).settings]).toEqual([1, 1]);
  await send(app, 0);
  expect(app.texts()).toContain("main/env-ci");
  expect(app.count("id:draft.busy.cancelWorktree")).toBe(1);
});

test("empty worktree options show a non-Git notice without synthetic HEAD", async () => {
  const app = await probe("plain");
  await app.press("id:draft.worktreeTrigger");
  expect(app.count("id:draft.worktreeNonGit")).toBe(1);
  expect(app.count("id:draft.worktreeBranch.HEAD")).toBe(0);
});
for (const mode of ["fork", "retry"]) {
  test("zero own turns show inherited question and answer on " + mode, async () => {
    const app = await probe(mode);
    if (mode === "retry") {
      await app.waitFor("id:chat.inherited.retry");
      await app.press("id:chat.inherited.retry");
    }
    await app.waitFor("id:chat.inherited.header");
    expect(app.texts()).toContain("Inherited question");
    expect(app.texts()).toContain("Inherited answer");
    expect(counts(app).reads).toBe(mode === "fork" ? 1 : 2);
    expect(counts(app).creates).toBe(0);
  });
}

test("failed jump reopens the confirmed child without a second fork", async () => {
  const app = await probe("reopen");
  await app.press("id:chat.fork.trigger.own");
  expect(counts(app).opens).toBe(1);
  expect(app.count("id:chat.fork.reopen")).toBe(1);
  expect(app.count("id:chat.fork.trigger.own")).toBe(0);
  await app.press("id:chat.fork.reopen");
  expect([counts(app).forks, counts(app).opens]).toEqual([1, 2]);
  expect(app.count("id:chat.fork.reopen")).toBe(0);
});

test("a lagging shell summary does not evict the confirmed child", async () => {
  const app = await open("./ForkHandoffProbe.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("Stage 0 Host history loaded");
  await app.press("id:handoff");
  await app.waitFor("new-child");
  await app.press("id:lateSummary");
  expect(app.texts()).toContain("new-child");
  expect(app.count("id:chat.opening")).toBe(0);
});

async function startOne(app: App) {
  await app.type("id:draft.composer.input", "1");
  await app.waitUntil(() => app.enabled("id:draft.composer.send"));
  await app.press("id:draft.composer.send");
  expect(app.count("id:draft.preview")).toBe(1);
  expect(app.count("id:draft.composer.stop")).toBe(1);
}
async function queueTwo(app: App) {
  await app.type("id:draft.composer.input", "2");
  expect(app.enabled("id:draft.composer.stop")).toBe(true);
  expect(app.enabled("id:draft.composer.send")).toBe(true);
  await app.press("id:draft.composer.send");
  expect(app.value("id:draft.composer.input")).toBe("");
  expect(app.count("id:composer.local.waiting")).toBe(1);
}
async function verifyDelivery(app: App, texts: string[]) {
  await app.waitUntil(() => app.count("id:composer.local.queued") === texts.length);
  const rows = JSON.parse(app.texts().find(t => t.startsWith("sent="))!.slice(5)) as { id: string }[];
  expect(new Set(rows.map(row => row.id)).size).toBe(texts.length);
  expect(rows.map(({ id, ...rest }) => rest)).toEqual(texts.map(text => ({
    text, thread: "thread-draft-new-1", turn: "created-turn", revision: 1, queued: true,
  })));
  expect([counts(app).creates, counts(app).firstMessages, counts(app).sends]).toEqual([1, 1, texts.length]);
}

test("Starting accepts click and Enter locally and transfers the FIFO once across remounts", async () => {
  const app = await probe("success");
  await startOne(app);
  await queueTwo(app);
  await app.type("id:draft.composer.input", "3");
  await app.keyboard.press("enter");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  expect(app.value("id:draft.composer.input")).toBe("");
  expect([counts(app).creates, counts(app).sends]).toEqual([1, 0]);
  await app.press("id:switch");
  await app.press("id:release");
  await app.press("id:switch");
  await app.waitFor("id:composer.input");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  await app.press("id:release");
  await verifyDelivery(app, ["2", "3"]);
  await app.press("id:switch");
  await app.press("id:switch");
  await app.press("id:release");
  // The running turn shows Stop alone until the editor has another draft.
  await app.waitFor("id:composer.interrupt");
  await app.type("id:composer.input", "new draft");
  await app.waitUntil(() => app.enabled("id:composer.send"));
  await verifyDelivery(app, ["2", "3"]);
  expect(app.value("id:composer.input")).toBe("new draft");
});

test("delayed session.open accepts local sends and leaves later edits alone", async () => {
  const app = await probe("success");
  await startOne(app);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "2");
  expect(app.enabled("id:composer.send")).toBe(true);
  await app.press("id:composer.send");
  await app.type("id:composer.input", "3");
  await app.keyboard.press("enter");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  expect(counts(app).sends).toBe(0);
  await app.type("id:composer.input", "23");
  await app.press("id:release");
  await verifyDelivery(app, ["2", "3"]);
  expect(app.value("id:composer.input")).toBe("23");
});

test("an accepted creation follow-up cannot clear a matching thread draft revision on recovery", async () => {
  const app = await probe("collision");
  await startOne(app);
  await queueTwo(app);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "h");
  await app.type("id:composer.input", "i");
  await app.press("id:release");
  await app.waitFor("id:composer.local.unknown");
  expect(app.texts()).toContain("sent 2@3 with draft hi@3");
  await app.press("id:switch");
  await app.press("id:switch");
  await app.waitUntil(() => app.value("id:composer.input") === "hi");
  await app.press("id:release");
  await app.waitUntil(() => counts(app).checks === 1 && !app.count("id:composer.local.unknown"));
  expect(app.value("id:composer.input")).toBe("hi");
  await app.press("id:switch");
  await app.press("id:switch");
  await app.waitFor("id:composer.input");
  expect(app.value("id:composer.input")).toBe("hi");
  expect(counts(app).sends).toBe(1);
});

for (const mode of ["collision", "lost-bridge"]) {
  test("a pending bridge receipt holds dispatch but keeps accepting later revisions on " + mode, async () => {
    const app = await probe(mode);
    await startOne(app);
    await queueTwo(app);
    await app.press("id:release");
    await app.waitFor("id:composer.input");
    await app.press("id:release");
    await app.waitFor("id:composer.unknownAlert");
    for (const text of ["3", "4", "5"]) {
      await app.type("id:composer.input", text);
      expect(app.enabled("id:composer.send")).toBe(true);
      await app.keyboard.press("enter");
      expect(app.value("id:composer.input") ?? "").toBe("");
    }
    expect(app.count("id:composer.local.waiting")).toBe(3);
    expect(counts(app).sends).toBe(1);
    await app.type("id:composer.input", "not submitted");
    await app.press("id:composer.checkReceipt");
    if (mode === "lost-bridge") await app.press("id:release");
    await app.waitUntil(() => counts(app).sends === 4);
    expect(counts(app).checks).toBe(1);
    expect(app.value("id:composer.input")).toBe("not submitted");
  });
}

test("cold session.open cannot queue through pending model and permission edits", async () => {
  const app = await probe("cold");
  await startOne(app);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "safe");
  await app.press("id:composer.modelMenu");
  await app.press("id:composer.modelOption.openai.gpt-5.4-mini");
  await app.keyboard.press("escape");
  await app.press("id:composer.permissionMenu");
  await app.press("id:composer.permission.ask");
  await app.keyboard.press("enter");
  expect(app.count("id:composer.local.waiting")).toBe(0);
  expect(app.enabled("id:composer.send")).toBe(false);
  expect(app.value("id:composer.input")).toBe("safe");
  expect(counts(app).sends).toBe(0);
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:chat.opening") === 0 && app.enabled("id:composer.send"));
  await app.press("id:composer.send");
  await app.waitFor("id:composer.deferredCancel");
  expect(app.texts()).toContain("safe/gpt-5.4-mini/ask/1");
  expect(counts(app).sends).toBe(1);
});

test("unsubmitted text stays a draft across creation and open", async () => {
  const app = await probe("success");
  await startOne(app);
  await app.type("id:draft.composer.input", "23");
  await app.press("id:release");
  await app.waitUntil(() => app.value("id:composer.input") === "23");
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:draft.preview") === 0);
  expect(app.value("id:composer.input")).toBe("23");
  expect([counts(app).creates, counts(app).sends]).toEqual([1, 0]);
});

for (const mode of ["stop", "reject", "unknown"]) {
  test("creation follow-ups stay scoped and recoverable on " + mode, async () => {
    const app = await probe(mode === "stop" ? "success" : mode);
    await startOne(app);
    await queueTwo(app);
    if (mode === "stop") await app.press("id:draft.composer.stop");
    await app.press("id:release");
    if (mode === "reject") {
      await app.waitFor("id:draft.error");
      expect(app.value("id:draft.composer.input")).toBe("1");
      expect(app.count("id:composer.local.failed")).toBe(1);
      await app.press("id:draft.composer.send");
      expect(counts(app).creates).toBe(2);
      expect(app.count("id:composer.local.waiting")).toBe(0);
      await app.press("id:release");
      await app.waitFor("id:draft.error");
      await app.press("id:draft.restoreFollowUp");
      expect(app.value("id:draft.composer.input")).toBe("1\n\n2");
      expect(counts(app).sends).toBe(0);
      return;
    }
    if (mode === "unknown") {
      await app.waitFor("id:draft.phase.unknown");
      expect(app.count("id:composer.local.unknown")).toBe(1);
      expect(app.count("id:draft.dismissCreate")).toBe(0);
      await app.keyboard.press("enter");
      expect([counts(app).creates, counts(app).sends]).toEqual([1, 0]);
      await app.press("id:draft.checkStatus");
      expect(counts(app).checks).toBe(1);
    }
    await app.waitFor("id:composer.input");
    expect(counts(app).sends).toBe(0);
    await app.press("id:release");
    if (mode === "unknown") await verifyDelivery(app, ["2"]);
    else {
      await app.waitUntil(() => app.count("id:draft.preview") === 0);
      expect(app.count("id:composer.local.failed")).toBe(1);
      expect(app.texts()).toContain("2");
      expect([counts(app).creates, counts(app).stops, counts(app).sends]).toEqual([1, 1, 0]);
    }
  });
}

test("a send during draft persistence replaces the stale handoff without replay", async () => {
  const app = await probe("handoff");
  await startOne(app);
  await app.type("id:draft.composer.input", "2");
  await app.press("id:release");
  await app.waitFor("id:draft.phase.sent");
  expect(app.enabled("id:draft.composer.send")).toBe(true);
  await app.press("id:draft.composer.send");
  expect(app.count("id:composer.local.waiting")).toBe(1);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  expect(app.value("id:composer.input") ?? "").toBe("");
  await app.type("id:composer.input", "3");
  await app.press("id:composer.send");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  await app.press("id:release");
  await verifyDelivery(app, ["2", "3"]);
});

test("Stop after create cancels waiting rows and targets the accepted turn before open resolves", async () => {
  const app = await probe("success");
  await startOne(app);
  await queueTwo(app);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "3");
  await app.keyboard.press("enter");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  await app.press("id:composer.interrupt");
  expect(app.count("id:composer.local.failed")).toBe(2);
  expect([counts(app).stops, counts(app).sends]).toEqual([1, 0]);
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:draft.preview") === 0);
  expect([counts(app).stops, counts(app).sends]).toEqual([1, 0]);
});

test("discarding local follow-ups before and after creation leaves only the remaining FIFO", async () => {
  const app = await probe("success");
  await startOne(app);
  await queueTwo(app);
  await app.press("id:composer.local.discard");
  expect(app.count("id:composer.local.waiting")).toBe(0);
  await app.type("id:draft.composer.input", "3");
  await app.keyboard.press("enter");
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  expect(app.count("id:composer.local.waiting")).toBe(1);
  await app.press("id:composer.local.discard");
  expect(app.count("id:composer.local.waiting")).toBe(0);
  await app.type("id:composer.input", "4");
  await app.keyboard.press("enter");
  await app.press("id:release");
  await verifyDelivery(app, ["4"]);
});

for (const mode of ["other-thread", "other-project"]) {
  test("a late create receipt never routes waiting rows into " + mode, async () => {
    const app = await probe(mode);
    await startOne(app);
    await queueTwo(app);
    await app.press("id:switch");
    await app.waitFor("id:composer.input");
    await app.press("id:release");
    await app.waitUntil(() => app.enabled("id:composer.send"));
    expect(app.count("id:composer.local.waiting")).toBe(0);
    expect(app.count("id:draft.preview")).toBe(0);
    expect(counts(app).sends).toBe(0);
    await app.press("id:switch");
    await app.waitFor("id:composer.local.waiting");
    await app.press("id:release");
    await verifyDelivery(app, ["2"]);
  });
}

test("a live thread continues to queue ordinary sends after the creation batch", async () => {
  const app = await probe("success");
  await startOne(app);
  await queueTwo(app);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.press("id:release");
  await verifyDelivery(app, ["2"]);
  await app.type("id:composer.input", "3");
  await app.keyboard.press("enter");
  await verifyDelivery(app, ["2", "3"]);
});

test("Stop stays available while the accepted draft is being handed off", async () => {
  const app = await probe("handoff");
  await startOne(app);
  await queueTwo(app);
  await app.press("id:release");
  await app.waitFor("id:draft.phase.sent");
  await app.press("id:draft.composer.stop");
  expect([counts(app).stops, counts(app).sends]).toEqual([1, 0]);
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.press("id:release");
  await app.waitUntil(() => app.count("id:draft.preview") === 0);
  expect(app.count("id:composer.local.failed")).toBe(1);
  expect([counts(app).stops, counts(app).sends]).toEqual([1, 0]);
});

test("new conversation hands creation and opening text to the persistent FIFO during the first turn", async () => {
  const app = await probe("burst");
  const confirmed = () => {
    expect(app.count("id:composer.submissionLock")).toBe(0);
    expect(app.texts().includes("Checking whether your previous message was delivered.")).toBe(false);
    expect(app.count("id:composer.local.unknown")).toBe(0);
    expect(app.count("id:composer.local.failed")).toBe(0);
  };
  await startOne(app);
  await queueTwo(app);
  confirmed();
  await app.press("id:release");
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "3");
  await app.keyboard.press("enter");
  expect(app.count("id:composer.local.waiting")).toBe(2);
  expect(counts(app).sends).toBe(0);
  confirmed();
  await app.press("id:release");
  await app.waitUntil(() => !app.count("id:chat.opening"));
  for (const text of ["4", "5", "6"]) {
    await app.type("id:composer.input", text);
    await app.keyboard.press("enter");
    expect(app.value("id:composer.input") ?? "").toBe("");
    confirmed();
  }
  await app.type("id:composer.input", "keep");
  await app.clock!.runFor(5000);
  confirmed();
  expect(app.count("id:composer.interrupt")).toBe(1);
  expect(app.value("id:composer.input")).toBe("keep");
  const { creates, firstMessages, sends, checks } = counts(app);
  expect([creates, firstMessages, sends, checks]).toEqual([1, 1, 5, 0]);
  const rows = JSON.parse(app.texts().find(t => t.startsWith("sent="))!.slice(5)) as { id: string }[];
  expect(new Set(rows.map(row => row.id)).size).toBe(5);
  expect(rows.map(({ id, ...rest }) => rest)).toEqual(["2", "3", "4", "5", "6"].map(text => ({
    text, thread: "thread-draft-new-1", revision: 1, deferred: true,
  })));
});
