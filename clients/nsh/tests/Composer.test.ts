import { addReviewComment, deleteReviewComment, editReviewComment, readReviewComments,
  reviewCommentKey, reviewContextParts, reviewCommentText } from "../features/diff/reviewComments";

import { localizedStatus } from "../shared/i18n";
import { test, expect } from "nsh/test";
import { sessionActions } from "../features/chat/actions";
import {
  Composer,
  History,
  Preferences,
  queueControl,
  scopeKey,
  promptHistory,
  enterAction,
  type Queue,
} from "../features/chat/composer/controller";
import {
  loadCatalog,
  loadEntries,
  projectUsage,
  modelGroups,
  displayedPermission,
  permissionMenu,
  requirePreset,
  planModeOptions,
  Reader,
  candidates,
  triggerAt,
  paste,
  expand,
  missingAttachments,
  catalogEntries,
  type Catalog,
} from "../features/chat/composer/catalog";
import { DraftComposer, WorktreeStarter, clearSharedDraftSessions, composeDraftText, creationParams } from "../features/chat/composer/draft";
import {
  canApprovePlan,
  clipboardImageToUpload,
  composeFinalMessageText,
  detectMiddlePaste,
  encodeBytesToBase64,
} from "../features/chat/composer/uiHelpers";
import { decodeBase64Chunks, modelUsageLabel } from "../features/chat/chatFormat";
import { applyThreadDraftMutation } from "../features/chat/drafts";
import { threadOutbox, ThreadOutbox } from "../features/chat/composer/outgoing";
import { ExistingThreadWorkflow } from "../features/chat/workflows";
import type { ReadingSnapshot, ShellHostAdapter, ThreadDraftPayload } from "../features/chat/types";

const owner = {
  projectId: "project",
  threadId: "thread",
  connectionId: "connection",
  serviceGeneration: "core",
  gatewayGeneration: "gw",
  sequence: 1,
  subscriptionId: "sub",
};
const features = {
  permissionPresets: true,
  permissionFullAccess: false,
  goals: true,
} as Catalog["features"];
const catalog: Catalog = {
  projectId: "project",
  serviceGeneration: "core",
  gatewayGeneration: "gw",
  grantRevision: 0,
  features,
  models: [
    {
      providerId: "__proto__",
      modelId: "m",
      available: true,
      reasoningEffortOptions: ["high", "unknown", "low", "high"],
    },
    { providerId: "constructor", modelId: "m", available: false, unavailableReason: "offline" },
  ],
};
const queue: Queue = {
  revision: 3,
  paused: false,
  items: ["a", "b"].map((id) => ({ id, status: "pending", input: [{ type: "text", text: id }] })),
};
function adapter(fields: Record<string, unknown> = {}) {
  return {
    authority: () => ({ hostId: "h", principal: "p" }),
    composerLive: () => true,
    ...fields,
  } as unknown as ShellHostAdapter;
}
async function fails(action: () => unknown, part: string) {
  let message = "";
  try {
    await action();
  } catch (e) {
    message = String(e);
  }
  expect(message.includes(part)).toBe(true);
}
test("provider grouping keeps opaque IDs, known efforts and unavailable reason", () => {
  const groups = modelGroups(catalog);
  expect(groups.get("__proto__")![0].efforts).toEqual(["low", "high"]);
  expect(groups.get("constructor")![0].reason).toBe("offline");
  expect(modelGroups(catalog, "CONSTR").size).toBe(1);
  expect(modelGroups(catalog, "no match").size).toBe(0);
});
test("permission choices fail closed while pending, locked, or inherited", async () => {
  const menu = permissionMenu(features);
  expect(menu.choices.map((c) => c.disabled)).toEqual([false, false, true]);
  expect(menu.choices[1].descriptionId).toBe("chat.permissions.autoReviewDescription");
  expect(permissionMenu(undefined).permissionsSupported).toBe(false);
  expect(permissionMenu(Object.create(features!)).permissionsSupported).toBe(false);
  expect(
    permissionMenu(features, { permissions: { fullAccessAvailable: true } }).fullAccessAvailable,
  ).toBe(true);
  expect(
    permissionMenu(features, { profile: { readOnly: true } }).choices.every((c) => c.disabled),
  ).toBe(true);
  await fails(() => requirePreset(menu, "fullAccess"), "unavailable");
});
test("plan suffix preserves earlier instructions and cannot unlock a read-only profile", async () => {
  const on = planModeOptions(true, "prior");
  expect(planModeOptions(true, on.appendInstructions)).toEqual(on);
  expect(planModeOptions(false, on.appendInstructions)).toEqual({
    readOnly: false,
    appendInstructions: "prior",
  });
  await fails(
    () => new Composer(adapter(), owner).plan({ revision: 2, options: { readOnly: true } }, false),
    "Read only",
  );
});
test("cursor replacement uses UTF-16 and skips emails, paths and invalid positions", () => {
  expect(triggerAt("🧩 @src/name", 6)).toEqual({ symbol: "@", start: 3, end: 12, query: "sr" });
  expect(triggerAt("a@b", 3)).toBe(undefined);
  expect(triggerAt("x/y", 3)).toBe(undefined);
  expect(triggerAt(" /", 3)).toBe(undefined);
  expect(triggerAt("$", 1)?.query).toBe("");
});
test("candidate kinds, current conversation and disabled skills are isolated", () => {
  const skill = {
    id: "s",
    available: true,
    name: "build",
    revision: "1",
    description: "compile",
    resourceRoot: null,
    resources: null,
  };
  const entries = catalogEntries(
    { data: [skill, { ...skill, id: "off", available: false }], loaded: null },
    { data: [], revision: 0, errors: [], marketplaces: [] },
    [
      { threadId: "a", title: "Build" },
      { threadId: "b", title: "Build" },
    ],
    "a",
  );
  expect(candidates(triggerAt("$b", 2), entries).map((c) => c.id)).toEqual(["s"]);
  expect(candidates(triggerAt("@b", 2), entries).map((c) => c.id)).toEqual(["b"]);
  expect(candidates(triggerAt("/bt", 3), entries).map((c) => c.id)).toEqual(["btw"]);
});
test("mentions keep recent sessions ahead of files and filter all sessions on demand", () => {
  const threads = Array.from({ length: 21 }, (_, i) => ({ threadId: String(i), title: "Thread " + i }));
  const entries = [{ kind: "file" as const, id: "doc", label: "doc" }, ...catalogEntries(undefined, undefined, threads)];
  expect(candidates(triggerAt("@", 1), entries).map(c => c.id)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "doc"]);
  expect(candidates(triggerAt("@20", 3), entries).map(c => c.id)).toEqual(["20"]);
});

test("paste and attachment boundaries are lossless", () => {
  expect(paste("a".repeat(200)).kind).toBe("text");
  expect(paste("a".repeat(201)).kind).toBe("pasted-text");
  expect(paste("1\n2\n3\n4").kind).toBe("text");
  const block = paste("1\r\n2\r\n3\r\n4\r\n");
  expect(block.kind).toBe("pasted-text");
  expect(expand("ab", 1, block).text).toBe("a" + block.text + "b");
  expect(missingAttachments([{ name: "gone" }, { url: "areal://blob/" + "a".repeat(64) }])).toEqual(
    [{ name: "gone", action: "re-attach" }],
  );
});
test("reader drops late subscriptions and exposes errors", async () => {
  const reader = new Reader<number>();
  let finish!: (n: number) => void;
  const late = reader.read(
    () => new Promise((resolve) => (finish = resolve)),
    () => true,
  );
  expect(reader.state.kind).toBe("loading");
  await reader.read(
    async () => 2,
    () => true,
  );
  finish(1);
  await late;
  expect(reader.state).toEqual({ kind: "ready", value: 2 });
  await reader.read(
    async () => {
      throw Error("offline");
    },
    () => true,
  );
  expect(reader.state.kind).toBe("error");
  await reader.read(
    async () => 3,
    () => false,
  );
  expect(reader.state.kind).toBe("idle");
});
test("queue control refuses incomplete, duplicate, stale and attachment edits", async () => {
  await fails(() => queueControl("t", queue, { kind: "reorder", ids: ["a", "a"] }), "changed");
  await fails(
    () => queueControl("t", { ...queue, complete: false }, { kind: "reorder", ids: ["b", "a"] }),
    "changed",
  );
  await fails(() => queueControl("t", queue, { kind: "delete", id: "c" }), "changed");
  await fails(
    () =>
      queueControl(
        "t",
        { ...queue, items: [{ ...queue.items[0], hasAttachments: true }] },
        { kind: "edit", id: "a", text: "new" },
      ),
    "Cannot",
  );
  expect(queueControl("t", queue, { kind: "steer", id: "a", turnId: "active" })).toEqual({
    threadId: "t",
    operation: "queueSteer",
    expectedRevision: 3,
    values: { queueItemId: "a", expectedTurnId: "active" },
  });
});
test("UNKNOWN survives remount and ignores foreign receipts and prototype fields", async () => {
  let writes = 0,
    reads = 0,
    id = "";
  let response: unknown;
  const host = adapter({
    composerControl: async (_: unknown, commandId: string) => {
      id = commandId;
      writes++;
      throw Error("disconnect");
    },
    readFrozenReceipt: async (_: string, cmd: string) => {
      reads++;
      expect(cmd).toBe(id);
      return response;
    },
  });
  const first = new Composer(host, owner);
  await fails(() => first.edit(queue, { kind: "pause" }), "disconnect");
  const second = new Composer(host, { ...owner, subscriptionId: "new" });
  await fails(() => second.edit(queue, { kind: "resume" }), "pending");
  expect(new Composer(host, { ...owner, threadId: "other" }).submissions.pending).toBe(undefined);
  const target = { operation: "queuePause", expectedRevision: 3, threadId: owner.threadId };
  const accepted = {
    commandId: id,
    method: "session.control",
    target,
    submissionUnknown: false,
    admissionState: "accepted",
  };
  for (response of [
    Object.create(accepted),
    { ...accepted, commandId: "x" },
    { ...accepted, target: { ...target, threadId: "other" } },
    { ...accepted, target: { ...target, expectedRevision: 4 } },
    { ...accepted, submissionUnknown: true },
  ]) {
    expect(await second.check()).toBe(undefined);
    expect(second.submissions.pending?.commandId).toBe(id);
  }
  response = accepted;
  expect((await second.check())?.commandId).toBe(id);
  expect(writes).toBe(1);
  expect(reads).toBe(6);
  expect(first.submissions.pending).toBe(undefined);
});
test("accepted send clears only matching persisted revision on the target thread", async () => {
  let base = { revision: 7, text: "new text" };
  const host = adapter({
    composerSend: async (_: unknown, commandId: string) => ({
      commandId,
      method: "session.send",
      turnId: "accepted-turn",
      target: { threadId: owner.threadId, expectedConfigRevision: 2 },
      submissionUnknown: false,
      admissionState: "accepted",
    }),
  });
  const composer = new Composer(host, owner, undefined, {
    mutateDraft: async (p, t, m) => {
      expect(p).toBe(owner.projectId);
      expect(t).toBe(owner.threadId);
      return (base = applyThreadDraftMutation(base, m));
    },
  });
  await composer.send(2, { text: "old", draftRevision: 6 });
  expect(base.text).toBe("new text");
  await composer.send(2, { text: base.text, draftRevision: 7 });
  expect(base.text).toBe("");
  expect(base.revision).toBe(8);
});
test("IME, modified Enter, busy inversion and scratch history", () => {
  const enter = { key: "Enter" };
  expect(enterAction({ ...enter, isComposing: true }, "enter", "queue")).toBe("ignore");
  expect(enterAction(enter, "modifier")).toBe("newline");
  expect(enterAction({ ...enter, metaKey: true }, "enter", "queue")).toBe("steer");
  expect(enterAction(enter, "enter", "queue")).toBe("queue");
  const item = { type: "userMessage", content: [{ type: "text", text: "last" }] };
  const entries = promptHistory([
    { items: [item] },
    { continuedFromTurnId: "a", items: [item] },
    { goal: { origin: "continuation" }, items: [item] },
  ]);
  expect(entries).toEqual(["last"]);
  const history = new History(entries);
  expect(history.move("up", "draft")).toBe("last");
  expect(history.move("down", "last")).toBe("draft");
});
test("preferences round trip and reject prototype keys", async () => {
  const data = new Map<string, string>();
  const store = {
    getItem: async (k: string) => data.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      data.set(k, v);
    },
  };
  const a = new Preferences(store);
  await a.save("sendShortcut", "modifier");
  await a.save("permission", "autoReview");
  expect(await new Preferences(store).load("sendShortcut")).toBe("modifier");
  expect(await a.load("permission")).toBe("autoReview");
  await fails(() => a.load("busy" as "permission"), "Invalid");
  await fails(() => a.load("__proto__" as "permission"), "Invalid");
});
test("new draft never creates on edit or for invalid combinations", async () => {
  let calls = 0;
  const d = new DraftComposer(adapter({ command: () => calls++ }), owner, "/root");
  d.change({ text: "draft", plan: true, goal: true });
  await fails(() => d.submit(catalog), "Goal");
  await fails(() => creationParams({ ...d.draft, goal: false, tier: "fast" }, catalog), "model");
  expect(calls).toBe(0);
});
test("late creation retains edited text and cannot create twice", async () => {
  const project = { ...owner, projectId: "draft" };
  let finish!: () => void;
  const host = adapter({
    command: async (_: string, { commandId }: { commandId: string }) => {
      await new Promise<void>((r) => (finish = r));
      return {
        commandId,
        method: "session.create",
        target: { requestId: commandId },
        threadId: "created",
        turnId: "first-turn",
        submissionUnknown: false,
        admissionState: "accepted",
      };
    },
  });
  const d = new DraftComposer(host, project, "/root");
  d.change({ text: "original" });
  const pending = d.submit({ ...catalog, projectId: "draft" });
  d.change({ text: "new" });
  finish();
  await pending;
  expect(d.created?.threadId).toBe("created");
  expect(d.draft.text).toBe("new");
  await fails(() => d.submit(catalog), "unavailable");
});
test("worktree selection validates environment revision and refuses fallback while unknown", async () => {
  const tree = new WorktreeStarter(
    adapter({
      workbenchRead: async () => ({
        branches: ["main", "feature"],
        settings: { branchPrefix: "dev", worktreeRoot: "" },
        environmentRevision: 8,
        environments: [{ id: "env" }],
      }),
    }),
    owner,
    "/root",
  );
  await tree.load();
  expect(tree.branches("FEA")).toEqual(["feature"]);
  await fails(() => tree.choose("bad"), "unavailable");
  tree.choose("main", "env");
  expect(tree.selection?.environmentRevision).toBe(8);
  tree.track("creation");
  await fails(() => tree.fallback(), "unsettled");
});

test("[R1 P1-1] DraftComposer preserves created target, first-send UNKNOWN lock, and edited draft across remount without double-create", async () => {
  const project = { ...owner, projectId: "draft-remount-p1-1" };
  const projectCatalog = { ...catalog, projectId: project.projectId };
  let createCalls = 0;
  let sendCalls = 0;
  let finishCreate!: () => void;
  const host = adapter({
    command: async (_: string, { commandId }: { commandId: string }) => {
      createCalls++;
      await new Promise<void>((r) => (finishCreate = r));
      return {
        commandId,
        method: "session.create",
        target: { projectId: project.projectId, requestId: commandId },
        threadId: "created-once-1",
        submissionUnknown: false,
        admissionState: "accepted",
      };
    },
    openThread: async (_pid: string, tid: string) => ({
      identity: { ...owner, projectId: project.projectId, threadId: tid },
      access: { kind: "live" },
      snapshot: { thread: { desktop: { configuration: { revision: 1 } }, goals: { revision: 0 } } },
    }),
    composerSend: async () => {
      sendCalls++;
      throw Object.assign(new Error("socket dropped"), { submissionUnknown: true });
    },
  });

  // 附件需要创建后再发送，创建在途卸载不能清除尚未发送的原稿。
  const firstInst = new DraftComposer(host, project, "/root");
  firstInst.change({ text: "initial draft text", attachments: [
    { type: "file", name: "a.txt", mimeType: "text/plain", url: "areal://blob/" + "a".repeat(64) },
  ] });
  const pendingCreate = firstInst.submit(projectCatalog);
  firstInst.dispose();
  finishCreate();
  await pendingCreate;
  expect(createCalls).toBe(1);
  expect(sendCalls).toBe(0);

  const remounted = new DraftComposer(host, project, "/root");
  expect(remounted.created?.threadId).toBe("created-once-1");
  expect(remounted.phase).toBe("created");
  expect(remounted.draft.text).toBe("initial draft text");
  await fails(() => remounted.submit(projectCatalog), "unavailable");
  expect(createCalls).toBe(1);
});

test("[R1 P1-4] actions.upload advances by exact base64 chunk byte lengths (>48 KiB multi-chunk)", async () => {
  const seenOffsets: number[] = [];
  const totalBytes = 49152 + 16384; // 64 KiB across two chunks (48 KiB + 16 KiB)
  const chunk1 = "A".repeat((49152 / 3) * 4);
  const chunk2 = "B".repeat(Math.ceil(16384 / 3) * 4 - 2) + "==";
  const decoded2 = (chunk2.length / 4) * 3 - 2;
  const exactTotal = 49152 + decoded2;

  const actions = sessionActions(
    owner,
    async <T,>(method: string, params: Record<string, unknown>) => {
      expect(method).toBe("attachment.upload");
      const off = Number(params.offset);
      seenOffsets.push(off);
      const b64 = String(params.base64);
      const bytes = (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
      const received = off + bytes;
      return {
        uploadId: params.uploadId,
        receivedBytes: received,
        ...(received === exactTotal
          ? {
              attachment: {
                uri: "areal://blob/" + "a".repeat(64),
                mimeType: "image/png",
                sizeBytes: exactTotal,
              },
            }
          : {}),
      } as T;
    },
    async () => {
      throw Error("no write");
    },
  );
  const uploaded = await actions.upload({
    type: "image",
    name: "clip-64k.png",
    mimeType: "image/png",
    sizeBytes: exactTotal,
    chunks: [chunk1, chunk2],
  });
  expect(seenOffsets).toEqual([0, 49152]);
  expect(uploaded.url).toBe("areal://blob/" + "a".repeat(64));
  expect(totalBytes).toBeGreaterThan(49152);
});

test("[R1 P1-6] /side and /compact share pending replay locks and reject attachments", async () => {
  const threadOwner = { ...owner, threadId: "thread-p1-6-lock" };
  let sideStarts = 0;
  let compactWrites = 0;
  const host = adapter({
    sideCommand: async () => {
      sideStarts++;
      throw Object.assign(new Error("connection dropped"), { submissionUnknown: true });
    },
    workbenchWrite: async () => {
      compactWrites++;
      throw Object.assign(new Error("connection dropped"), { submissionUnknown: true });
    },
  });
  const c1 = new Composer(host, threadOwner);
  await fails(() => c1.side("explain auth"), "dropped");
  const c2 = new Composer(host, { ...threadOwner, subscriptionId: "sub-2" });
  await fails(() => c2.side("explain auth"), "pending");
  expect(sideStarts).toBe(1);

  await fails(() => c1.compact(), "dropped");
  await fails(() => c2.compact(), "pending");
  expect(compactWrites).toBe(1);
});

test("[R1 P2-1] WorktreeStarter cancel UNKNOWN preserves cancelCommandId and blocks fallback; dispose invalidates progress", async () => {
  const project = { ...owner, projectId: "wt-p2-1" };
  const tree = new WorktreeStarter(
    adapter({
      workbenchWrite: async () => {
        throw Object.assign(new Error("cancel lost"), { submissionUnknown: true });
      },
      workbenchRead: async () => ({
        kind: "thread",
        requestId: "req-wt-1",
        projectId: project.projectId,
        parameters: {},
        state: "failed",
        recordRevision: 2,
      }),
    }),
    project,
    "/root",
  );
  tree.track("req-wt-1");
  await fails(() => tree.cancel(), "cancel lost");
  expect(Boolean(tree.cancelCommandId)).toBe(true);
  // 即使创建随后读到 failed，只要 cancelCommandId 未确认仍严禁 fallback
  await tree.progress();
  await fails(() => tree.fallback(), "unsettled");
});

test("[R1 P2-2] settle rejects inherited target.requestId, non-string threadId, and foreign exception unlocks", async () => {
  const threadOwner = { ...owner, projectId: "proj-p2-2", threadId: "t-p2-2" };
  let capturedId = "";
  let receipt: unknown;
  const host = adapter({
    command: async (_: string, { commandId }: { commandId: string }) => {
      capturedId = commandId;
      // 模拟带有继承 submissionUnknown=false 与 commandId 的外来异常，绝不能误删锁！
      const proto = { submissionUnknown: false, commandId };
      const err = new Error("foreign proto error");
      Object.setPrototypeOf(err, Object.assign(Object.create(Error.prototype), proto));
      throw err;
    },
    readFrozenReceipt: async () => receipt,
  });
  const d = new DraftComposer(host, threadOwner, "/root");
  d.change({ text: "hello" });
  await fails(() => d.submit({ ...catalog, projectId: threadOwner.projectId }), "foreign");
  expect(d.submissions.pending?.commandId).toBe(capturedId);

  // 继承的 target.requestId 与非字符串 threadId 均不得解锁
  const inheritedTarget = Object.create({ requestId: capturedId, projectId: threadOwner.projectId });
  receipt = {
    commandId: capturedId,
    method: "session.create",
    target: inheritedTarget,
    threadId: "t-real",
    submissionUnknown: false,
    admissionState: "accepted",
  };
  expect(await d.submissions.check()).toBe(undefined);
  expect(d.submissions.pending?.commandId).toBe(capturedId);

  receipt = {
    commandId: capturedId,
    method: "session.create",
    target: { requestId: capturedId, projectId: threadOwner.projectId },
    threadId: 123 as unknown as string,
    submissionUnknown: false,
    admissionState: "accepted",
  };
  expect(await d.submissions.check()).toBe(undefined);
  expect(d.submissions.pending?.commandId).toBe(capturedId);
  // 仅有建会确认时，不能把首条消息视为已送达。
  receipt = { commandId: capturedId, method: "session.create", target: { requestId: capturedId },
    threadId: "t-real", submissionUnknown: false, admissionState: "accepted" };
  expect(await d.check()).toBe(undefined);
  expect(d.submissions.pending?.commandId).toBe(capturedId);
  receipt = { ...receipt as object, receipt: { result: { turnId: "confirmed" } } };
  await d.check();
  expect(d.phase).toBe("sent");
  expect(d.pendingHandoff()).toBe(undefined);
});

test("[R1 P2-3] queueControl forbids inline edit when preview exceeds 1024 UTF-8 bytes even without explicit truncated flag", () => {
  const bigQueue: Queue = {
    revision: 5,
    paused: false,
    items: [
      {
        id: "big",
        status: "pending",
        input: [{ type: "text", text: "x".repeat(1025) }],
      },
    ],
  };
  let err = "";
  try {
    queueControl("t", bigQueue, { kind: "edit", id: "big", text: "short" });
  } catch (e) {
    err = String(e);
  }
  expect(err.includes("Cannot edit")).toBe(true);
  // 冻结 revision 冲突拒绝修改
  let revErr = "";
  try {
    queueControl(
      "t",
      {
        revision: 6,
        paused: false,
        items: [{ id: "q1", status: "pending", input: [{ type: "text", text: "ok" }] }],
      },
      { kind: "edit", id: "q1", text: "edited", expectedRevision: 5 },
    );
  } catch (e) {
    revErr = String(e);
  }
  expect(revErr.includes("Queue changed")).toBe(true);
});

test("[R1 P1-2] clear on accepted respects original expectedRevision and preserves newer edits", async () => {
  const threadOwner = { ...owner, threadId: "t-p1-2-clear" };
  let draftState: ThreadDraftPayload = { text: "first msg", revision: 1, attachments: [] };
  const store = {
    async mutateDraft(_p: string, _t: string, m: Parameters<typeof applyThreadDraftMutation>[1]) {
      draftState = applyThreadDraftMutation(draftState, m);
      return draftState;
    },
  };
  let releaseSend!: (r: unknown) => void;
  let capturedCmd = "";
  const host = adapter({
    composerSend: (_id: unknown, cmdId: string) => {
      capturedCmd = cmdId;
      return new Promise((r) => {
        releaseSend = r;
      });
    },
    readFrozenReceipt: async () => ({
      commandId: capturedCmd,
      method: "session.send",
      turnId: "accepted-turn",
      submissionUnknown: false,
      admissionState: "accepted",
      target: { projectId: owner.projectId, threadId: threadOwner.threadId, expectedConfigRevision: 2 },
    }),
  });
  const c = new Composer(host, threadOwner, undefined, store);
  const p = c.send(2, { text: "first msg", draftRevision: 1 });
  // 发送在途时用户键入新草稿，revision 推进至 2
  draftState = applyThreadDraftMutation(draftState, { kind: "set_text", text: "typing next" });
  releaseSend({
    commandId: capturedCmd,
    method: "session.send",
    turnId: "accepted-turn",
    submissionUnknown: false,
    admissionState: "accepted",
    target: { projectId: owner.projectId, threadId: threadOwner.threadId, expectedConfigRevision: 2 },
  });
  await p;
  expect(draftState.text).toBe("typing next");

  // UNKNOWN 查回执 accepted 时，若草稿修订仍等于原 draftRevision 则必须清空
  const threadOwner2 = { ...owner, threadId: "t-p1-2-unknown" };
  let draft2: ThreadDraftPayload = { text: "old msg", revision: 3, attachments: [] };
  let cmd2 = "";
  const store2 = {
    async mutateDraft(_p: string, _t: string, m: Parameters<typeof applyThreadDraftMutation>[1]) {
      draft2 = applyThreadDraftMutation(draft2, m);
      return draft2;
    },
  };
  const host2 = adapter({
    composerSend: async (_id: unknown, cmdId: string) => {
      cmd2 = cmdId;
      throw Object.assign(new Error("dropped"), { submissionUnknown: true });
    },
    readFrozenReceipt: async () => ({
      commandId: cmd2,
      method: "session.send",
      turnId: "accepted-turn",
      submissionUnknown: false,
      admissionState: "accepted",
      target: { projectId: owner.projectId, threadId: threadOwner2.threadId, expectedConfigRevision: 4 },
    }),
  });
  const c2 = new Composer(host2, threadOwner2, undefined, store2);
  await fails(() => c2.send(4, { text: "old msg", draftRevision: 3 }), "dropped");
  expect(draft2.text).toBe("old msg");
  await c2.check();
  expect(draft2.text).toBe("");
});

test("[R1 P1-3] canApprovePlan requires real Plan turn configuration, non-empty reply, empty draft, empty queue, and idle state", () => {
  const planSuffix =
    "\n\n[AReaL Harness: plan mode]\n当前处于计划模式。只进行读取、分析、澄清和计划整理，不修改文件、不执行有副作用的操作、不启动写入任务。给出可执行的计划后结束本轮，等待用户批准。用户在界面点击批准并执行后才会切换到执行模式。\n[/AReaL Harness: plan mode]";
  const planConfig = {
    revision: 3,
    options: { readOnly: true, appendInstructions: planSuffix },
  };
  const makeSnap = (turns: ReadingSnapshot["turns"]): ReadingSnapshot => ({
    threadId: "t",
    turns,
    freshness: "fresh",
    canSend: true,
    pendingUnknownCount: 0,
  });
  const normalTurn: ReadingSnapshot["turns"][number] = {
    id: "t1",
    status: "completed",
    configuration: { revision: 2, options: { readOnly: false } },
    items: [{ id: "a1", type: "agentMessage", text: "Normal answer" }],
  };
  const planTurn: ReadingSnapshot["turns"][number] = {
    id: "t2",
    status: "completed",
    configuration: { revision: 3, options: { readOnly: true, appendInstructions: planSuffix } },
    items: [{ id: "a2", type: "agentMessage", text: "Step 1: ship fix" }],
  };
  // 普通回答后切 Plan 绝不可显批准条
  expect(
    canApprovePlan({
      config: planConfig,
      snapshot: makeSnap([normalTurn]),
      draftText: "",
      pastedBlocks: [],
      attachments: [],
      chips: [],
      pendingLock: false,
      canSendCapability: true,
    }),
  ).toBe(false);
  // 真实 Plan 轮次但草稿非空不可批准
  expect(
    canApprovePlan({
      config: planConfig,
      snapshot: makeSnap([planTurn]),
      draftText: "wait revise step 2",
      pastedBlocks: [],
      attachments: [],
      chips: [],
      pendingLock: false,
      canSendCapability: true,
    }),
  ).toBe(false);
  // 真实 Plan 轮次 + 空草稿 + 空队列 + 空闲允许批准
  expect(
    canApprovePlan({
      config: planConfig,
      snapshot: makeSnap([planTurn]),
      draftText: "",
      pastedBlocks: [],
      attachments: [],
      chips: [],
      pendingLock: false,
      canSendCapability: true,
    }),
  ).toBe(true);
});

test("[R1 P1-4] multi-chunk base64 preview merges exact bytes and clipboard image >16 MiB is rejected", async () => {
  const bytes = new Uint8Array(64 * 1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
  // 切分出非 3 的倍数长度块，确保含 "=" 填充的多片也能无损合并
  const c1 = encodeBytesToBase64(bytes.slice(0, 49150));
  const c2 = encodeBytesToBase64(bytes.slice(49150));
  const merged = decodeBase64Chunks([c1, c2]);
  expect(merged.length).toBe(bytes.length);
  expect(merged[0]).toBe(0);
  expect(merged[49150]).toBe(49150 & 0xff);
  expect(merged[bytes.length - 1]).toBe((bytes.length - 1) & 0xff);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Uint8Array(16 * 1024 * 1024 + 1), {
      status: 200,
      headers: { "content-type": "image/png" },
    })) as typeof fetch;
  try {
    await fails(
      () => clipboardImageToUpload({ url: "file:///tmp/huge.png", size: { width: 10, height: 10 } }),
      "16 MiB",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("[R1 P1-5] middle paste keeps surrounding text, persisted blocks survive mutation, and failed draft retry does not duplicate blocks", async () => {
  const bigInsert = "a\nb\nc\nd\ne\nf";
  const detected = detectMiddlePaste("Hello world!", `Hello ${bigInsert}world!`);
  expect(detected).toEqual({
    inserted: bigInsert,
    kept: "Hello world!",
    cursor: 6,
  });

  // 草稿块持久化
  let state = applyThreadDraftMutation(null, {
    kind: "set_content",
    text: "Hello world!",
    pastedBlocks: [{ id: "p1", kind: "pasted-text", text: bigInsert }],
  });
  expect(state.pastedBlocks?.length).toBe(1);
  state = applyThreadDraftMutation(state, { kind: "set_text", text: "Hello edited world!" });
  expect(state.pastedBlocks?.length).toBe(1);

  // DraftComposer 提交组合不回写 draft.text，重试绝不二次拼入
  clearSharedDraftSessions();
  const proj = { ...owner, projectId: "proj-p1-5-nodup" };
  let attempts = 0;
  const host = adapter({
    command: async () => {
      attempts++;
      throw Object.assign(new Error("rejected"), { notDispatched: true });
    },
  });
  const d = new DraftComposer(host, proj, "/root");
  d.change({
    text: "Check log",
    pastedBlocks: [{ id: "p1", kind: "pasted-text", text: bigInsert }],
  });
  expect(composeDraftText(d.draft)).toBe(`Check log\n\n${bigInsert}`);
  await fails(() => d.submit({ ...catalog, projectId: proj.projectId }), "rejected");
  expect(d.draft.text).toBe("Check log");
  expect(d.draft.pastedBlocks?.length).toBe(1);
  expect(composeDraftText(d.draft)).toBe(`Check log\n\n${bigInsert}`);
  expect(attempts).toBe(1);
});

test("[R1 P1-6/P1-7/P2-1/P2-4/P2-5] Fast inspect re-read, Submissions live notify, cancel-while-create-unknown, workflow top-level goals & onIdentityChange, structured refs", async () => {
  // P1-6: Fast 配置回包丢失/未确认时经 inspect() 校验并拒绝未确认
  const fastOwner = { ...owner, threadId: "t-fast-inspect" };
  const hostFast = adapter({
    composerConfigure: async () => {},
    workbenchRead: async () => ({
      configuration: {
        revision: 3, // 未递增到 4
        model: { providerId: "openai", modelId: "gpt-5" },
        parameters: { serviceTier: "default" },
      },
    }),
  });
  const cFast = new Composer(hostFast, fastOwner);
  await fails(
    () =>
      cFast.model(
        { revision: 3, model: { providerId: "openai", modelId: "gpt-5" } },
        { providerId: "openai", modelId: "gpt-5", label: "GPT-5", available: true, efforts: ["high"], fast: true },
        "high",
        "fast",
      ),
    "unconfirmed",
  );

  // P1-7: 旧实例在途发送结束/超时实时通知重挂载后的订阅者
  const subOwner = { ...owner, threadId: "t-p1-7-notify" };
  let rejectInFlight!: (e: unknown) => void;
  const hostSub = adapter({
    composerSend: () =>
      new Promise((_, reject) => {
        rejectInFlight = reject;
      }),
  });
  const oldCtrl = new Composer(hostSub, subOwner);
  const inFlight = oldCtrl.send(1, { text: "hi", draftRevision: 1 });
  const newCtrl = new Composer(hostSub, { ...subOwner, subscriptionId: "sub-new" });
  let notifications = 0;
  const unsub = newCtrl.submissions.subscribe(() => {
    notifications++;
  });
  expect(newCtrl.submissions.pending?.sending).toBe(true);
  rejectInFlight(Object.assign(new Error("timeout"), { submissionUnknown: true }));
  await fails(() => inFlight, "timeout");
  expect(notifications).toBeGreaterThan(0);
  expect(newCtrl.submissions.pending?.sending).toBe(false);
  unsub();

  // P1-7 + P2-4: ExistingThreadWorkflow onIdentityChange 与顶层 goals/conversation 投影
  let openCalls = 0;
  let idNotifies = 0;
  const wf = new ExistingThreadWorkflow(
    {
      openThread: async () => ({
        identity: { ...owner, subscriptionId: `sub-${++openCalls}` },
        access: { kind: "live" },
        writable: true,
        snapshot: {
          thread: {
            id: owner.threadId,
            turns: [],
            goals: { revision: 7, eventSequence: 2, goal: { id: "g1", objective: "Ship", status: "active" } },
            conversation: { kind: "side" },
            desktop: { configuration: { revision: 1 } },
          },
          history: { view: "own", complete: true },
        },
      }),
      sendTurn: async () => ({ outcome: "accepted" }),
      checkCommandReceipt: async () => ({ outcome: "accepted" }),
      onSessionEvent: () => () => {},
    },
    owner.projectId,
    owner.threadId,
  );
  const unsubWf = wf.onIdentityChange(() => {
    idNotifies++;
  });
  const snap = await wf.open(() => {});
  expect(idNotifies).toBe(1);
  expect(snap.goals?.revision).toBe(7);
  expect(snap.goals?.goal?.id).toBe("g1");
  expect(snap.conversation?.kind).toBe("side");
  unsubWf();
  wf.dispose();

  // P2-1: 取消先确认但原 session.create 仍 UNKNOWN 时保持 phase="unknown" 且禁止 fallback
  clearSharedDraftSessions();
  const wtProj = { ...owner, projectId: "proj-p2-1-cancel-while-unknown" };
  let wtReq = "";
  const hostWt = adapter({
    command: async (_m: string, p: { commandId: string }) => {
      wtReq = p.commandId;
      throw Object.assign(new Error("create dropped"), { submissionUnknown: true });
    },
    workbenchRead: async () => ({
      defaultRoot: "/wt",
      settings: { branchPrefix: "areal", worktreeRoot: "/wt", fetchBeforeCreate: true, autoCleanup: true, keepCount: 5 },
      worktrees: [],
      branches: ["main"],
      environments: [],
      environmentRevision: 1,
    }),
    workbenchWrite: async () => ({
      commandId: "cancel-cmd",
      method: "worktree.command",
      admissionState: "accepted",
      submissionUnknown: false,
      receipt: {
        kind: "thread",
        requestId: wtReq,
        projectId: wtProj.projectId,
        parameters: {},
        state: "cancelled",
        recordRevision: 2,
      },
    }),
  });
  const dWt = new DraftComposer(hostWt, wtProj, "/root");
  await dWt.tree.load();
  dWt.tree.choose("main");
  dWt.change({ text: "hello" });
  await fails(() => dWt.submit({ ...catalog, projectId: wtProj.projectId }), "create dropped");
  await dWt.cancel();
  expect(dWt.phase).toBe("unknown");
  await fails(() => dWt.fallback(), "Check original creation");

  // P2-5: 引用保留结构化元信息
  const refText = composeFinalMessageText("Review", [], [
    { key: "skill:s1", kind: "skill", id: "s1", label: "verify", revision: "r9" },
  ]);
  expect(refText).toBe("$verify (skill:s1@r9)\n\nReview");
});

test("[R2 P1-1] DraftComposer first-send completes after unmount: remounted view can claim sent handoff and upload failure preserves full files+attachments", async () => {
  clearSharedDraftSessions();
  const proj = { ...owner, projectId: "proj-r2-p1-1-sent" };
  let releaseSend!: (v: unknown) => void;
  let sendCmdId = "";
  const host = adapter({
    command: async (_m: string, p: { commandId: string }) => ({
      commandId: p.commandId,
      method: "session.create",
      submissionUnknown: false,
      admissionState: "accepted",
      threadId: "t-sent-after-unmount",
      target: { projectId: proj.projectId, requestId: p.commandId },
    }),
    openThread: async (_pid: string, tid: string) => ({
      identity: { ...owner, projectId: proj.projectId, threadId: tid },
      access: { kind: "live" },
      writable: true,
      snapshot: {
        thread: { id: tid, turns: [], desktop: { configuration: { revision: 1 } } },
        history: { view: "own", complete: true },
      },
    }),
    composerSend: (_id: unknown, cmdId: string) => {
      sendCmdId = cmdId;
      return new Promise((r) => {
        releaseSend = r;
      });
    },
  });

  const d1 = new DraftComposer(host, proj, "/root");
  d1.change({ text: "hello first", attachments: [
    { type: "file", name: "a.txt", mimeType: "text/plain", url: "areal://blob/" + "a".repeat(64) },
  ] });
  const pendingSubmit = d1.submit({ ...catalog, projectId: proj.projectId });
  await new Promise((r) => setTimeout(r, 10));
  // 首发在途时卸载旧视图
  d1.dispose();
  releaseSend({
    commandId: sendCmdId,
    method: "session.send",
    turnId: "accepted-turn",
    submissionUnknown: false,
    admissionState: "accepted",
    target: { projectId: proj.projectId, threadId: "t-sent-after-unmount", expectedConfigRevision: 1 },
  });
  await pendingSubmit;

  // 重挂载新视图：必须处于 phase="sent" 且有 created，且未完成认领前绝不自动清空
  const d2 = new DraftComposer(host, proj, "/root");
  expect(d2.phase).toBe("sent");
  expect(d2.created?.threadId).toBe("t-sent-after-unmount");
  // 新视图认领完成后再新建草稿必须回到干净 editing 状态（绝不卡死项目新建入口）
  d2.completeHandoff();
  const d3 = new DraftComposer(host, proj, "/root");
  expect(d3.phase).toBe("editing");
  expect(d3.created).toBe(undefined);

  // 上传失败后保留完整 files + attachments + pastedBlocks
  clearSharedDraftSessions();
  const proj2 = { ...owner, projectId: "proj-r2-p1-1-upload-fail" };
  const fileUpload = {
    type: "file" as const,
    name: "spec.txt",
    mimeType: "text/plain",
    sizeBytes: 3,
    chunks: ["YWJj"],
  };
  const existingAtt = {
    type: "file" as const,
    name: "old.txt",
    url: "areal://blob/" + "b".repeat(64),
    mimeType: "text/plain",
  };
  const hostFail = adapter({
    command: async (_m: string, p: { commandId: string }) => ({
      commandId: p.commandId,
      method: "session.create",
      submissionUnknown: false,
      admissionState: "accepted",
      threadId: "t-upload-fail",
      target: { projectId: proj2.projectId, requestId: p.commandId },
    }),
    openThread: async (_pid: string, tid: string) => ({
      identity: { ...owner, projectId: proj2.projectId, threadId: tid },
      access: { kind: "live" },
      writable: true,
      snapshot: {
        thread: { id: tid, turns: [], desktop: { configuration: { revision: 1 } } },
        history: { view: "own", complete: true },
      },
    }),
    actions: () => ({
      upload: async () => {
        throw Error("upload failed");
      },
    }),
  });
  const df = new DraftComposer(hostFail, proj2, "/root");
  df.change({
    text: "keep me",
    pastedBlocks: [{ id: "pb-1", kind: "pasted-text", text: "l1\nl2\nl3\nl4\nl5" }],
    files: [fileUpload],
    attachments: [existingAtt],
  });
  await fails(() => df.submit({ ...catalog, projectId: proj2.projectId }), "upload failed");
  expect(df.phase).toBe("created");
  expect(df.draft.files?.length).toBe(1);
  expect(df.draft.attachments?.length).toBe(1);
  expect(df.draft.pastedBlocks?.length).toBe(1);
  expect((df as unknown as { pendingHandoff?: () => unknown }).pendingHandoff?.()).toBeTruthy();
});

test("[R2 P1-3] out-of-order /side and /compact recovery never deletes newer operation lock and rejects incomplete side payload", async () => {
  const threadOwner = { ...owner, threadId: "t-r2-p1-3-race" };
  let sideReqCount = 0;
  let resolveStaleSide!: (v: unknown) => void;
  let recoverCall = 0;
  const host = adapter({
    sideCommand: async ({ request }: { request: { operation: string; requestId: string } }) => {
      if (request.operation === "start") {
        sideReqCount++;
        throw Object.assign(new Error("side dropped"), { submissionUnknown: true });
      }
      recoverCall++;
      if (recoverCall === 1) {
        // 缺失 requestId / status / threadId 的不完整 confirmed=true 响应，绝不可解锁！
        return { confirmed: true };
      }
      if (recoverCall === 2) {
        // 迟到的旧 A 恢复请求
        return new Promise((r) => {
          resolveStaleSide = r;
        });
      }
      // 第 3 次：明确返回 A 失败终态
      return { confirmed: true, requestId: request.requestId, status: "failed", accepted: false };
    },
  });

  const c = new Composer(host, threadOwner);
  await fails(() => c.side("side A"), "side dropped");
  const reqA = c.pendingSide!.requestId;

  // 1. 不完整 confirmed=true 绝不解锁
  const incomplete = await c.recoverSide();
  expect(incomplete.confirmed).toBe(false);
  expect(c.pendingSide?.requestId).toBe(reqA);

  // 2. 乱序恢复：旧 A 恢复在途 -> 第二次恢复先确认 A 失败释放锁 -> 用户发起新 B（也 UNKNOWN）-> 迟到旧 A 返回绝不可删 B 锁！
  const staleRecover = c.recoverSide();
  const confirmedA = await c.recoverSide();
  expect(confirmedA.confirmed).toBe(true);
  expect(c.pendingSide).toBe(undefined);

  await fails(() => c.side("side B"), "side dropped");
  const reqB = c.pendingSide!.requestId;
  expect(reqB === reqA).toBe(false);

  resolveStaleSide({ confirmed: true, requestId: reqA, threadId: "side-old-a" });
  await staleRecover;
  expect(c.pendingSide?.requestId).toBe(reqB);
  expect(sideReqCount).toBe(2);

  // compact 乱序恢复同样不得删新 B 锁
  const compactOwner = { ...owner, threadId: "t-r2-p1-3-compact-race" };
  let compactRecoverCall = 0;
  let resolveStaleCompact!: (v: unknown) => void;
  const hostCompact = adapter({
    workbenchWrite: async () => {
      throw Object.assign(new Error("compact dropped"), { submissionUnknown: true });
    },
    readWorkbenchCommandReceipt: async () => {
      compactRecoverCall++;
      if (compactRecoverCall === 1) {
        return new Promise((r) => {
          resolveStaleCompact = r;
        });
      }
      return { status: "rejected" };
    },
  });
  const cc = new Composer(hostCompact, compactOwner);
  await fails(() => cc.compact(), "compact dropped");
  const cReqA = cc.pendingCompact!.commandId;
  const staleCheck = cc.checkCompact();
  expect(await cc.checkCompact()).toBe("rejected");
  expect(cc.pendingCompact).toBe(undefined);
  await fails(() => cc.compact(), "compact dropped");
  const cReqB = cc.pendingCompact!.commandId;
  resolveStaleCompact({ status: "accepted" });
  await staleCheck;
  expect(cc.pendingCompact?.commandId).toBe(cReqB);
  expect(cReqB === cReqA).toBe(false);
});

test("[R2 P1-4] Submissions notifies remounted listeners with confirmed draftRevision on late success", async () => {
  const threadOwner = { ...owner, threadId: "t-r2-p1-4-broadcast" };
  let releaseSend!: (v: unknown) => void;
  let cmdId = "";
  const host = adapter({
    composerSend: (_id: unknown, id: string) => {
      cmdId = id;
      return new Promise((r) => {
        releaseSend = r;
      });
    },
  });
  const c1 = new Composer(host, threadOwner);
  const inFlight = c1.send(1, { text: "queued msg", draftRevision: 9 });
  const c2 = new Composer(host, { ...threadOwner, subscriptionId: "sub-remount" });
  const events: unknown[] = [];
  const unsub = c2.submissions.subscribe((ev?: unknown) => {
    if (ev) events.push(ev);
  });
  releaseSend({
    commandId: cmdId,
    method: "session.send",
    turnId: "accepted-turn",
    submissionUnknown: false,
    admissionState: "accepted",
    target: { projectId: owner.projectId, threadId: threadOwner.threadId, expectedConfigRevision: 1 },
  });
  await inFlight;
  unsub();
  expect(
    events.some(
      (e) =>
        Boolean(e) &&
        typeof e === "object" &&
        (e as { kind?: string; draftRevision?: number }).kind === "accepted" &&
        (e as { draftRevision?: number }).draftRevision === 9,
    ),
  ).toBe(true);
});

test("[R2 P2-1] WorktreeStarter clears requestId on definite notDispatched and surfaces checkCancel progress errors", async () => {
  clearSharedDraftSessions();
  const proj = { ...owner, projectId: "proj-r2-p2-1-notdispatched" };
  const host = adapter({
    command: async () => {
      throw Object.assign(new Error("transport closed before send"), { notDispatched: true });
    },
    workbenchRead: async () => ({
      defaultRoot: "/wt",
      settings: { branchPrefix: "areal", worktreeRoot: "/wt", fetchBeforeCreate: true, autoCleanup: true, keepCount: 5 },
      worktrees: [],
      branches: ["main"],
      environments: [],
      environmentRevision: 1,
    }),
  });
  const d = new DraftComposer(host, proj, "/root");
  await d.tree.load();
  d.tree.choose("main");
  d.change({ text: "hello" });
  await fails(() => d.submit({ ...catalog, projectId: proj.projectId }), "before send");
  // 明确未派发后必须清理 requestId，允许直接 fallback 回原目录
  expect(d.tree.requestId).toBe(undefined);
  d.fallback();
  expect(d.tree.selection).toBe(undefined);

  // checkCancel 在 progress() 失败时必须显式报错，绝不静默吞错
  const tree2 = new WorktreeStarter(
    adapter({
      workbenchWrite: async () => {
        throw Object.assign(new Error("cancel dropped"), { submissionUnknown: true });
      },
      readWorkbenchCommandReceipt: async () => ({ status: "accepted" }),
      workbenchRead: async () => {
        throw Error("progress read failed");
      },
    }),
    proj,
    "/root",
  );
  tree2.track("req-check-err");
  await fails(() => tree2.cancel(), "cancel dropped");
  await fails(() => tree2.checkCancel(), "progress read failed");

  // dispose() 失效在途 progress() 请求，迟到回包不得污染 record
  let resolveProgress!: (v: unknown) => void;
  const tree3 = new WorktreeStarter(
    adapter({
      workbenchRead: () =>
        new Promise((r) => {
          resolveProgress = r;
        }),
    }),
    proj,
    "/root",
  );
  tree3.track("req-dispose-1");
  const inFlightProgress = tree3.progress();
  tree3.dispose();
  resolveProgress({
    kind: "thread",
    requestId: "req-dispose-1",
    projectId: proj.projectId,
    parameters: {},
    state: "ready",
    recordRevision: 3,
  });
  await inFlightProgress;
  expect(tree3.record).toBe(undefined);
});

test("[R2 P2-3/P2-5/P2-6] queue byte count joins with empty string, /snapshot hidden, structured ref preserved even with inline tag, and native QueueItem attachments", () => {
  // P2-3: 两段 512 B 文本按空串拼接为 1024 B（对齐 Host projection.rs），允许行内编辑；512 + 513 = 1025 B 禁编
  const q1024: Queue = {
    revision: 2,
    paused: false,
    items: [
      {
        id: "q-ok",
        status: "pending",
        input: [
          { type: "text", text: "a".repeat(512) },
          { type: "text", text: "b".repeat(512) },
        ],
      },
    ],
  };
  expect(queueControl("t", q1024, { kind: "edit", id: "q-ok", text: "ok" }).operation).toBe("queueUpdate");

  // P2-5: catalogEntries 不暴露无实现的 /snapshot；正文已含标签时仍保留结构化元数据
  const entries = catalogEntries(
    { loaded: {}, data: [] },
    { revision: 0, marketplaces: [], data: [], errors: [] },
    [],
  );
  expect(entries.some((e) => e.kind === "command" && e.id === "snapshot")).toBe(false);

  const inlineRefText = composeFinalMessageText("Review $verify now", [], [
    { key: "skill:s1", kind: "skill", id: "s1", label: "verify", revision: "r9" },
  ]);
  expect(inlineRefText.includes("skill:s1@r9")).toBe(true);
});

for (const removeUploading of [false, true]) {
  test(`[R3 P1-1c] upload merges latest changes, remove in-flight = ${removeUploading}`, async () => {
    clearSharedDraftSessions();
    const a = { type: "file" as const, name: "same", mimeType: "text/plain", sizeBytes: 1, chunks: ["YQ=="] };
    const b = { ...a, chunks: ["Yg=="] };
    const c = { ...a, name: "removed" };
    const uploaded = { type: a.type, name: a.name, mimeType: a.mimeType, url: "areal://blob/" + "a".repeat(64) };
    let release!: () => void;
    let started!: () => void;
    const uploading = new Promise<void>((r) => { started = r; });
    const host = adapter({
      command: async (_m: string, p: { commandId: string }) => ({
        commandId: p.commandId, method: "session.create", submissionUnknown: false,
        admissionState: "accepted", threadId: owner.threadId,
        target: { projectId: owner.projectId, requestId: p.commandId },
      }),
      openThread: async () => ({ identity: owner, snapshot: { thread: {} } }),
      actions: () => ({
        upload: async () => {
          started();
          await new Promise<void>((r) => { release = r; });
          return uploaded;
        },
      }),
    });
    const draft = new DraftComposer(host, owner, "/");
    draft.change({ text: "keep", files: [a, c], attachments: [{ ...uploaded, name: "old" }] });
    const pending = draft.submit(catalog);
    await uploading;
    draft.change({ files: removeUploading ? [b] : [a, b], attachments: [] });
    release();
    await pending;
    draft.dispose();
    const next = new DraftComposer(host, owner, "/");
    const handoff = next.pendingHandoff()!;
    expect(handoff.files).toEqual([b]);
    expect(handoff.attachments ?? []).toEqual(removeUploading ? [] : [uploaded]);
    expect(next.phase).toBe("created");
    next.completeHandoff();
  });
}

test("Project read and model errors do not leak transport terminology", () => {
  for (const raw of ["Host write failed", "Catalog changed", "Permission unavailable",
    "session.control", "desktop.command", "methodNotFound", "queueRemove", "TARGET_CHANGED", "CAPABILITY_UNAVAILABLE"]) {
    expect(localizedStatus(raw, "zh-CN") === raw).toBe(false);
    expect(localizedStatus(raw, "en") === raw).toBe(false);
  }
});

test("Changed catalog refreshes the shell and re-reads the same project once", async () => {
  const calls: string[] = [];
  const host = adapter({
    composerModels: async (id: string, generation: string) => {
      calls.push(id + "/" + generation);
      if (calls.length === 1) throw Error("Catalog changed");
      return catalog;
    },
    refreshShell: async () => { calls.push("sync"); },
  });
  expect((await loadCatalog(host, owner)).projectId).toBe("project");
  expect(calls).toEqual(["project/core", "sync", "project/core"]);
});

test("Catalog retry takes the refreshed generation and never reuses the rejected one", async () => {
  const calls: string[] = [];
  const host = adapter({
    liveServiceGeneration: (id: string) => id === owner.projectId && calls.includes("sync") ? "core-2" : "core",
    composerModels: async (id: string, generation: string) => {
      calls.push(id + "/" + generation);
      if (generation !== "core-2") throw Error("Stale project serviceGeneration; resync required");
      return { ...catalog, serviceGeneration: generation };
    },
    refreshShell: async () => { calls.push("sync"); },
  });
  expect((await loadCatalog(host, owner)).projectId).toBe("project");
  expect(calls).toEqual(["project/core", "sync", "project/core-2"]);
});

test("Draft refuses an old catalog before the shell has redrawn the new generation", async () => {
  let writes = 0;
  const host = adapter({ liveServiceGeneration: () => "core-2", command: async () => { writes++; } });
  const draft = new DraftComposer(host, { ...owner }, "/");
  draft.change({ text: "keep this" });
  await fails(() => draft.submit(catalog), "Draft unavailable");
  expect(writes).toBe(0);
  expect(draft.draft.text).toBe("keep this");
  draft.dispose();
});

test("Context distinguishes the last single request from cumulative or changed usage", () => {
  const response = { contextUsage: {
    kind: "unavailable", reason: "instructionBasisChanged",
    basis: { provider: "p", model: "m", turnId: "t", configurationRevision: 2 },
    budget: { windowTokens: 100000 },
  } } as Parameters<typeof projectUsage>[0];
  const last = { id: "t", status: "completed", items: [{ id: "a", type: "agentMessage", text: "ok" }],
    configuration: { revision: 2, model: { providerId: "p", modelId: "m" } },
    usage: { inputTokens: 19390, outputTokens: 10 } };
  const u = projectUsage(response, last);
  expect(u.kind === "ready" && u.used).toBe(19400);
  const noBudget = { ...response, contextUsage: { ...response.contextUsage, budget: null } } as typeof response;
  expect(projectUsage(noBudget, last, 100000).kind).toBe("ready");
  expect(projectUsage(noBudget, last).kind).toBe("unavailable");
  expect(projectUsage(response, { ...last, id: "old" }).kind).toBe("unavailable");
  expect(projectUsage(response, { ...last, configuration: { revision: 3 } }).kind).toBe("unavailable");
  expect(projectUsage(response, { ...last, items: [{ id: "call", type: "toolCall", text: "" }] }).kind).toBe("unavailable");

  // Multi-tool turn with trace.activities falls back to last completed model activity on awaitingRequest
  const awaiting = {
    contextUsage: {
      kind: "unavailable",
      reason: "awaitingRequest",
      basis: { provider: "p", model: "m", turnId: "t-multi", configurationRevision: 2 },
      budget: { windowTokens: 200_000 },
    },
  } as Parameters<typeof projectUsage>[0];
  const multiToolTurn = {
    id: "t-multi",
    status: "completed",
    items: [
      { id: "u1", type: "userMessage", text: "fix" },
      { id: "c1", type: "toolCall", text: "" },
      { id: "a1", type: "agentMessage", text: "done" },
    ],
    configuration: { revision: 2, model: { providerId: "p", modelId: "m" } },
    generation: {
      usageRequests: 4,
      missingUsageRequests: 0,
      measuredRequests: 4,
      unmeasuredRequests: 0,
      outputTokens: 1500,
      durationMs: 2000,
    },
    usage: { inputTokens: 60_000, outputTokens: 1500 },
    trace: {
      activities: [
        { id: "m1", kind: "model", status: "completed", usage: { inputTokens: 10_000, outputTokens: 300 } },
        { id: "t1", kind: "tool", status: "completed" },
        { id: "m2", kind: "model", status: "completed", usage: { inputTokens: 20_500, outputTokens: 1_000 } },
        { id: "m3", kind: "model", status: "failed", usage: { inputTokens: 99_000, outputTokens: 100 } },
      ],
    },
  };
  const multi = projectUsage(awaiting, multiToolTurn);
  expect(multi.kind).toBe("ready");
  expect(multi.kind === "ready" && "historical" in multi && multi.historical).toBe(true);
  expect(multi.kind === "ready" && multi.used).toBe(21_500);
  expect(multi.kind === "ready" && multi.window).toBe(200_000);

  // modelUnavailable never falls back to historical usage
  const modelUnavailable = {
    contextUsage: {
      ...awaiting.contextUsage,
      reason: "modelUnavailable",
    },
  } as Parameters<typeof projectUsage>[0];
  expect(projectUsage(modelUnavailable, multiToolTurn).kind).toBe("unavailable");
});

test("Usage and trajectory labels resolve catalog names without internal IDs", () => {
  const model = { providerId: "app_12345678901234567890", modelId: "model" };
  expect(modelUsageLabel(model, () => "Cloud")).toBe("Cloud / model");
  expect(modelUsageLabel(model)).toBe("model");
  expect(modelUsageLabel(model, id => id)).toBe("model");
  expect(modelUsageLabel({ ...model, providerId: "internal_service" })).toBe("model");
});

test("partial catalog failure retains commands and sibling threads without leaking lifecycle codes", async () => {
  const result = await loadEntries({
    ...adapter(),
    async workbenchRead() { throw Error("stopInProgress"); },
  }, { projectId: "p", serviceGeneration: "s" }, [{ threadId: "other", title: "讨论" }]);
  expect(candidates(triggerAt("请看，@讨。", 5), result.entries).map(row => row.id)).toEqual(["other"]);
  expect(candidates(triggerAt("试试 /pl", 6), result.entries).map(row => row.id)).toEqual(["plan"]);
  expect(result.errors.includes("stopInProgress")).toBe(false);
  for (const code of ["Operation unavailable", "stopInProgress"]) {
    expect(/[\u4e00-\u9fff]/.test(localizedStatus(code, "zh-CN"))).toBe(true);
    expect(localizedStatus(code, "en").includes(code)).toBe(false);
  }
});

test("permission label follows effective restrictions without granting a preset", () => {
  expect(displayedPermission(undefined)).toBe(undefined);
  expect(displayedPermission({ options: { approvalTools: [], preapprovedTools: [] } })).toBe("fullAccess");
  expect(displayedPermission({ readOnly: true, options: {} })).toBe("readOnly");
  expect(displayedPermission({ options: { permissionPreset: "fullAccess" }, permissions: { resources: "workspace" } })).toBe("restricted");
  expect(displayedPermission({ options: { permissionPreset: "autoReview" }, permissions: { reviewer: "human" } })).toBe("ask");
  expect(displayedPermission({ options: { permissionPreset: "autoReview" }, permissions: { reviewer: "model" } })).toBe("autoReview");
  expect(displayedPermission({ options: { approvalTools: ["exec"] } })).toBe("custom");
  expect(displayedPermission({ options: { approvalTools: ["*"] } })).toBe("custom");
});

test("a previous rejection cannot settle a different send", async () => {
  const threadId = "foreign-rejection";
  let previous: unknown;
  let current = "";
  const composer = new Composer(adapter({
    composerSend: async (_: unknown, commandId: string) => {
      current = commandId;
      if (previous) throw previous;
      return { commandId, method: "session.send", submissionUnknown: false,
        target: { threadId, expectedConfigRevision: 2 }, admissionState: "rejected" };
    },
  }), { ...owner, threadId });
  previous = await composer.send(2, { text: "A", draftRevision: 1 }).catch((error) => error);
  expect(composer.submissions.pending).toBe(undefined);
  await fails(() => composer.send(2, { text: "B", draftRevision: 2 }), "Rejected");
  expect(composer.submissions.pending?.commandId).toBe(current);
});

test("Composer sends review context across files once and reconciles only the matching UNKNOWN", async () => {
  const key = reviewCommentKey(owner.projectId, owner.threadId, "version");
  const first = { id: "one", path: "a.ts", root: "/repo", scope: "unstaged", ref: "", token: "version",
    head: "head", base: "base", side: "deletions" as const, start: 5, end: 6, snippet: "a\nb", body: "old" };
  addReviewComment(key, first);
  addReviewComment(key, { ...first, id: "remove" });
  deleteReviewComment(key, "remove");
  editReviewComment(key, "one", "keep");
  const { comments } = addReviewComment(key, { ...first, id: "two", path: "b.ts", side: "additions" });
  expect(comments).toHaveLength(2);
  expect(reviewCommentText(comments[0])).toBe("审查反馈：keep\n\n位置：/repo/a.ts\na.ts 旧版第 5–6 行\n原始代码：\na\nb\n\n比较范围：未暂存的更改\n基准提交：base\n当前提交：head\n审查版本：version\n以上代码来自采集时的版本，请核对当前文件再修改。");
  let writes = 0, id = "", receiptId = "foreign";
  let sent: unknown;
  const host = adapter({
    composerSend: async (_: unknown, commandId: string, params: unknown) => {
      writes++; id = commandId; sent = params; throw Error("disconnect");
    },
    readFrozenReceipt: async () => ({ commandId: receiptId, method: "session.send", admissionState: "accepted", turnId: "review-turn",
      submissionUnknown: false, target: { threadId: owner.threadId, expectedConfigRevision: 2 } }),
  });
  const message = { text: "", draftRevision: 9, review: { key, comments } };
  await fails(() => new Composer(host, owner).send(2, message), "disconnect");
  expect((sent as { contextParts: unknown }).contextParts).toEqual(reviewContextParts(comments));
  expect(readReviewComments(key).submission?.requestId).toBe(id);
  const next = new Composer(host, { ...owner, subscriptionId: "again" });
  await next.check();
  expect(readReviewComments(key).comments).toHaveLength(2);
  editReviewComment(key, "two", "newer draft");
  receiptId = id;
  await next.check();
  expect(readReviewComments(key).comments.map(c => c.body)).toEqual(["newer draft"]);
  expect(readReviewComments(key).submission).toBe(undefined);
  expect(writes).toBe(1);
});

test("review-only steer omits blank text and consumes the batch on admission", async () => {
  const key = reviewCommentKey(owner.projectId, owner.threadId, "patch");
  const { comments } = addReviewComment(key, {
    id: "review-1", path: "file.ts", root: "/repo", scope: "unstaged", ref: "", token: "patch",
    head: "head", base: "base", side: "additions", start: 7, end: 7, snippet: "after", body: "fix this",
  });
  let sent: unknown;
  const target = { threadId: owner.threadId, operation: "steer", expectedRevision: 2 };
  const host = adapter({
    composerControl: async (_: unknown, commandId: string, params: unknown) => {
      sent = JSON.parse(JSON.stringify(params));
      return { commandId, method: "session.control", target, admissionState: "accepted", submissionUnknown: false };
    },
  });
  await new Composer(host, owner).send(2, { review: { key, comments } }, { turnId: "active", mode: "steer" });
  expect(sent).toEqual({ ...target, values: { expectedTurnId: "active", contextParts: reviewContextParts(comments) } });
  expect(readReviewComments(key).comments).toHaveLength(0);
});

test("idle Send now pins idle or resumes only a confirmed reorder revision", async () => {
  const calls: unknown[] = [];
  let receipt: { revision?: number; queueRevision?: number } | undefined;
  const composer = new Composer(adapter({
    composerControl: async (_: unknown, commandId: string, params: { operation: string; expectedRevision: number }) => {
      calls.push(params);
      return { commandId, method: "session.control", admissionState: "accepted", submissionUnknown: false,
        target: { threadId: owner.threadId, operation: params.operation, expectedRevision: params.expectedRevision },
        receipt: params.operation === "queueReorder" ? receipt : undefined };
    },
  }), owner);
  const paused = { ...queue, paused: true };
  const edit = { kind: "sendNow", id: "b" } as const;
  await composer.edit(paused, edit, true);
  await composer.edit(paused, edit, false);
  expect(calls).toEqual([
    { threadId: "thread", operation: "queueSteer", expectedRevision: 3, values: { queueItemId: "b", expectedTurnId: "idle" } },
    { threadId: "thread", operation: "queueReorder", expectedRevision: 3, values: { queueItemIds: ["b", "a"] } },
    { threadId: "thread", operation: "queueResume", expectedRevision: 4, values: {} },
  ]);
  receipt = { queueRevision: 8 };
  await composer.edit(paused, edit);
  expect(calls.at(-1)).toEqual({ threadId: "thread", operation: "queueResume", expectedRevision: 8, values: {} });
  receipt = { revision: 3 };
  await fails(() => composer.edit(paused, edit), "revision");
  expect(calls.length).toBe(6);
});

test("every outbox publication keeps an idle send inline until its own user item arrives", () => {
  const outbox = new ThreadOutbox();
  const live: ReadingSnapshot = {
    threadId: "t", freshness: "fresh", canSend: true, pendingUnknownCount: 0,
    turns: [{ id: "old", status: "completed", items: [{ id: "old-u", type: "userMessage", text: "same" }] }],
  };
  const frames: ReturnType<ThreadOutbox["frame"]>[] = [];
  const record = () => frames.push(outbox.frame(live));
  const unsubscribe = outbox.subscribe(record);
  outbox.enqueue({ text: "same", draftRevision: 1 }, 1, false);
  const { row } = outbox.take()!;
  outbox.pending(row.id, "send");
  outbox.reconcile("send", { outcome: "accepted", turnId: "new" });
  live.turns.push({ id: "new", status: "inProgress", items: [] });
  outbox.project(live);
  record();
  expect(frames.length).toBeGreaterThan(4);
  for (const frame of frames) {
    expect(frame.queuedMessages.length).toBe(0);
    expect(frame.optimistic?.id).toBe(row.id);
  }
  unsubscribe();
  live.turns[1].items.push({ id: "new-u", type: "userMessage", text: "same" });
  outbox.project(live);
  expect(outbox.frame(live).optimistic).toBe(undefined);
  outbox.enqueue({ text: "next", draftRevision: 2 }, 1, false, "new");
  expect(outbox.frame(live).queuedMessages.map(item => item.text)).toEqual(["next"]);
});

test("a recovered Stop never switches to a different running turn or replays on an unknown receipt", async () => {
  const outbox = new ThreadOutbox();
  outbox.enqueue({ text: "first", draftRevision: 1 }, 3, false);
  const { row } = outbox.take()!;
  outbox.pending(row.id, "send-a");
  outbox.requestStop();
  outbox.reject(row.id, "timeout", "send-a");
  outbox.reconcile("send-b", { outcome: "accepted", turnId: "b" });
  expect(outbox.turnStoppingSnapshot()).toBe(true);
  outbox.reconcile("send-a", { outcome: "accepted", turnId: "a" });
  const calls: string[] = [];
  const interrupt = async (turn: string) => { calls.push(turn); throw Error("lost"); };
  outbox.dispatchStop(interrupt);
  await Promise.resolve();
  outbox.dispatchStop(interrupt);
  expect(calls).toEqual(["a"]);
  const read = (expectedTurnId: string) => outbox.checkStop("thread", async commandId => ({
    commandId, method: "turn.stop", admissionState: "rejected", submissionUnknown: false,
    target: { threadId: "thread", expectedTurnId },
  }));
  await read("b");
  expect(outbox.turnStoppingSnapshot()).toBe(true);
  await read("a");
  expect(outbox.turnStoppingSnapshot()).toBe(false);
});

test("Continue reconciles only the original turn submission without a second write", async () => {
  let writes = 0, requestId = "", threadId = "foreign";
  const ctrl = new Composer(adapter({
    workbenchWrite: async (_: string, params: { request: { requestId: string } }) => {
      writes++;
      requestId = params.request.requestId;
      throw Error("lost");
    },
    workbenchRead: async () => ({ outcomes: { [requestId]: {
      operation: { method: "areal/turn/submit", requestId, target: { kind: "thread", threadId } },
      accepted: true, status: "completed", threadId, turnId: "continued",
    } } }),
  }), { ...owner, threadId: "paused" });
  await fails(() => ctrl.continueExecution("paused-turn", 3), "lost");
  expect(await ctrl.check()).toBe(undefined);
  expect(ctrl.submissions.pending?.commandId).toBe(requestId);
  threadId = "paused";
  expect((await ctrl.check())?.turnId).toBe("continued");
  expect(ctrl.submissions.pending).toBe(undefined);
  expect(writes).toBe(1);
});

for (const check of [false, true]) {
  test("definite creation rejection preserves the first message and follow-up on " + (check ? "check" : "submit"), async () => {
    clearSharedDraftSessions();
    const host = adapter({
      command: async () => {
        if (check) throw Error("timeout");
        throw Object.assign(Error("offline"), { notDispatched: true });
      },
      readFrozenReceipt: async (_: string, commandId: string) => ({
        commandId, method: "session.create", target: { requestId: commandId },
        admissionState: "rejected", submissionUnknown: false,
      }),
    });
    const draft = new DraftComposer(host, owner, "/");
    draft.change({ text: "first" });
    const pending = draft.submit(catalog);
    draft.change({ text: "later" });
    await fails(() => pending, check ? "timeout" : "offline");
    if (check) await fails(() => draft.check(), "Rejected");
    expect(draft.editor.text).toBe("first\n\nlater");
    expect(draft.phase).toBe("failed");
    draft.dispose();
  });
}

test("accepted Stop survives a pre-dispatch disconnect until the created thread opens", async () => {
  clearSharedDraftSessions();
  const host = adapter({
    command: async () => { throw Error("timeout"); },
    readFrozenReceipt: async (_: string, commandId: string) => ({
      commandId, method: "session.create", target: { requestId: commandId },
      admissionState: "accepted", submissionUnknown: false, threadId: "created", turnId: "original",
    }),
    interruptAccepted: async () => { throw Object.assign(Error("offline"), { notDispatched: true }); },
  });
  const draft = new DraftComposer(host, owner, "/");
  draft.change({ text: "first" });
  const pending = draft.submit(catalog);
  draft.requestStop();
  await fails(() => pending, "timeout");
  await draft.check();
  const outbox = threadOutbox(scopeKey(host, owner, "created"));
  const turns: string[] = [];
  const interrupt = async (turn: string) => { turns.push(turn); };
  outbox.dispatchStop(interrupt);
  outbox.dispatchStop(interrupt);
  expect(turns).toEqual(["original"]);
  draft.completeHandoff();
  draft.dispose();
});

test("unconfirmed queue rows survive remount independently and never hold sends or configuration", async () => {
  const writes: string[] = [];
  const identity = { ...owner, threadId: "scope-split" };
  const host = adapter({
    composerControl: async (_: unknown, commandId: string, params: { operation: string; expectedRevision: number; values: object }) => {
      writes.push(params.operation);
      if (params.operation !== "configure") throw Error("UNKNOWN");
      expect(params.values).toEqual({ model: { providerId: "p", modelId: "m" }, parameters: { reasoningEffort: "default", serviceTier: "fast" } });
      return { commandId, method: "session.control", target: { threadId: identity.threadId, operation: params.operation, expectedRevision: 3 },
        admissionState: "accepted", submissionUnknown: false, receipt: { configRevision: 4 } };
    },
    composerSend: async (_: unknown, commandId: string) => {
      writes.push("send");
      return { commandId, method: "session.send", target: { threadId: identity.threadId, expectedConfigRevision: 4 },
        admissionState: "accepted", submissionUnknown: false, turnId: "new-turn" };
    },
  });
  const first = new Composer(host, identity);
  await fails(() => first.edit(queue, { kind: "delete", id: "a" }), "UNKNOWN");
  const second = new Composer(host, { ...identity, subscriptionId: "new" });
  await fails(() => second.edit(queue, { kind: "edit", id: "a", text: "again" }), "pending");
  await fails(() => second.edit(queue, { kind: "edit", id: "b", text: "second" }), "UNKNOWN");
  expect(second.submissions.sendPending).toBe(undefined);
  await second.model({ revision: 3 }, { providerId: "p", modelId: "m", label: "M", available: true, efforts: [], fast: true }, "default", "fast");
  await second.send(4, { text: "next", draftRevision: 1 });
  expect(writes).toEqual(["queueRemove", "queueUpdate", "configure", "send"]);
  for (const stale of [{ revision: 2 }, { revision: 4, complete: false }]) {
    second.submissions.reconcileQueue(identity.threadId, { ...queue, ...stale, items: [] });
    expect(first.submissions.queuePending.length).toBe(2);
  }
  second.submissions.reconcileQueue(identity.threadId, { ...queue, revision: 4, items: queue.items.slice(1) });
  expect(first.submissions.queuePending.map(p => p.targetQueueItemId)).toEqual(["b"]);
  second.submissions.reconcileQueue(identity.threadId, { ...queue, revision: 5, items: [] });
  expect(first.submissions.pending).toBe(undefined);
});

test("a command event wakes one original read and a replaced connection cannot admit its reply", async () => {
  const threadId = "watch-send";
  const outbox = new ThreadOutbox();
  const message = { text: "2", draftRevision: 2 };
  outbox.enqueue(message, 1, false, "running");
  const { row, target } = outbox.take("running")!;
  let command = "", connectionId = "old", reads = 0, writes = 0;
  let event!: () => void, release!: () => void;
  let unwatched = false;
  const host = adapter({
    connectionIdentity: () => ({ connectionId }),
    composerSend: async (_: unknown, id: string) => { command = id; writes++; throw Error("lost"); },
    readFrozenReceipt: async (project: string, id: string) => {
      if (project !== owner.projectId || id !== command) throw Error("wrong command");
      reads++;
      await new Promise<void>(resolve => { release = resolve; });
      return { commandId: id, method: "session.send", admissionState: "accepted", submissionUnknown: false,
        target: { threadId, expectedConfigRevision: 1 }, turnId: connectionId + "-" + reads };
    },
    deferred: () => ({
      watch(id: string, target: object, wake: () => void) {
        expect(id).toBe(command);
        expect(target).toEqual({ executionProjectId: owner.projectId, threadId });
        event = wake;
        return () => { unwatched = true; };
      },
    }),
  });
  const composer = new Composer(host, { ...owner, threadId });
  await fails(() => composer.send(1, message, target, row.id), "lost");
  outbox.reject(row.id, "lost", command);
  const watch = composer.submissions.watchSend(command, outbox, () => {})!;
  expect(reads).toBe(1);
  connectionId = "new";
  event();
  watch.wake();
  expect(reads).toBe(1);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(reads).toBe(2);
  expect(outbox.rows[0].status).toBe("unknown");
  expect(composer.submissions.sendPending?.commandId).toBe(command);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(outbox.acceptedTurn).toBe("new-2");
  expect(composer.submissions.sendPending).toBe(undefined);
  watch.stop();
  event();
  expect(unwatched).toBe(true);
  expect([reads, writes]).toEqual([2, 1]);
});
