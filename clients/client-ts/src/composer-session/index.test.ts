import { ownsSwarmSelection } from "../swarm/index.ts";
import { transportError } from "../host-errors/transport.ts";
import {
  creationMissing, creationNotice, firstMessagePreview, previewEditor, previewMatches, nonGitFolder, selectWorktree,
  activeDraftStop, specificStopTarget, composerReceipt, continuedTurnId, isConfirmedDefiniteRejection,
  nextDraft, nextUnknownRequest, pendingDraftStop, recoveredComposerOutcome,
  retryFailedDraft, unprojectedStopTarget, recoverableSendId, type OutgoingDraft,
  enqueueDraft, settleDraft, captureSteer, acceptedDraft, draftTarget, submitDraft, outboxFrame,
  computeImageDisplaySize, imageHeaderSize, openCreatedThread,
} from "./index.ts";

function test(name: string, run: () => void) {
  try { run(); } catch (cause) { throw Error(name, { cause }); }
}
function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) throw Error("unexpected value: " + String(actual));
}

const a: OutgoingDraft = {
  id: "draft", text: "", context: {}, files: [], requestId: "A", steer: false, status: "active",
};
const b = { ...a, requestId: "B" };

test("Stop marks only the active command and its durable record before acceptance", () => {
  equal(activeDraftStop([a], "B", a.id), undefined);
  equal(pendingDraftStop(a, "B"), false);
  equal(pendingDraftStop(b, "B"), true);
  const rows = activeDraftStop([a, b], "B", a.id);
  equal(rows?.[0], a);
  equal(rows?.[1].stopOnAcceptance, true);
  equal(!!activeDraftStop([{ ...b, requestId: undefined }], "B", a.id), true);
  equal(activeDraftStop([{ ...b, steer: true }], "B"), undefined);
});

test("outbox adds a waiting row and settles only its original ID", () => {
  const row = { ...a, id: "burst", status: "waiting" } as const;
  const items = enqueueDraft([], row);
  equal(items[0].status, "waiting");
  equal(settleDraft(items, "other", "failed"), items);
  equal(settleDraft(items, "burst", "active")[0].status, "active");
});

test("a recovered A never takes Stop or Esc from an unaccepted send B", () => {
  equal(unprojectedStopTarget([], {}, "A"), undefined);
  equal(unprojectedStopTarget([], { accepted: true, turnId: "B" }, "A"), "B");
  equal(unprojectedStopTarget([], undefined, "A"), "A");
  const turns = [{ id: "A", status: "completed" }, { id: "B", status: "inProgress" }];
  equal(specificStopTarget(turns, "A"), undefined);
  equal(specificStopTarget(turns.slice(1), "A")?.turnId, "A");
});

test("UNKNOWN blocks FIFO and retry while live commands are excluded from recovery", () => {
  const unknown = { ...a, status: "unknown" } as const;
  const waiting = { ...b, status: "waiting" } as const;
  equal(nextDraft([unknown, waiting]), undefined);
  equal(retryFailedDraft([unknown], a.id), undefined);
  equal(nextDraft([waiting]), waiting);
  equal(nextUnknownRequest([a], [{ requestId: "A" }, { requestId: "B" }]), "B");
  equal(nextUnknownRequest([unknown], [b]), "A");
  equal(recoverableSendId({ commandId: "A", sending: true }), null);
  equal(recoverableSendId({ commandId: "A", sending: false }), "A");
});

test("only a definite refusal settles this mutation", () => {
  const failure = (phase: "beforeSend" | "sent") => transportError("HOST_CONNECTION_CLOSED", "lost", phase);
  equal(isConfirmedDefiniteRejection(failure("beforeSend"), "A"), true);
  equal(isConfirmedDefiniteRejection(failure("sent"), "A"), false);
  const rpc = { rpcError: true, submissionUnknown: false, commandId: "A" };
  equal(isConfirmedDefiniteRejection(rpc, "A"), true);
  equal(isConfirmedDefiniteRejection(rpc, "B"), false);
  equal(isConfirmedDefiniteRejection(Object.create(rpc), "A"), false);
});

test("Continue accepts only an admitted turn bound to the original request", () => {
  const read = (receipt: unknown) => continuedTurnId(receipt, "A", "thread", "paused");
  const turn = { id: "new" };
  equal(read({ turn }), "new");
  equal(read({ turn, requestId: "A", commandId: "A", threadId: "thread" }), "new");
  for (const invalid of [null, { turnId: "new" }, { turn: { id: " " } }, { turn: { id: 42 } },
    { turn, submissionUnknown: true }, { turn, admissionState: "rejected" }, { turn, turnId: "foreign" },
    { turn, receipt: { commandId: "foreign" } }, { turn: { ...turn, continuedFromTurnId: null } }]) {
    equal(read(invalid), undefined);
  }
});

test("only a matching terminal receipt can settle a send", () => {
  const p = { commandId: "A", method: "session.send", projectId: "p", threadId: "t", revision: 2 };
  const receipt = { ...p, turnId: "turn", target: { threadId: "t", expectedConfigRevision: 2 },
    submissionUnknown: false, admissionState: "accepted" };
  equal(composerReceipt(p, receipt), "accepted");
  equal(composerReceipt({ ...p, revision: 3 }, receipt), undefined);
  equal(composerReceipt(p, { ...receipt, submissionUnknown: true }), undefined);
  const operation = { requestId: "A", method: "turn/start", target: { kind: "thread", threadId: "t" } };
  const outcome = { operation, accepted: true };
  const project = { outcomes: { A: outcome } };
  equal(recoveredComposerOutcome(null, project, "A", "t"), outcome);
  equal(recoveredComposerOutcome(null, project, "A", "other"), undefined);
  equal(recoveredComposerOutcome(JSON.stringify({ ...operation, requestId: "B" }), project, "A", "t"), undefined);
});

test("a frozen preview clears only its own editor and restores it after rejection", () => {
  const original = { text: "question", files: [{ name: "a.txt" }], attachments: [{ name: "b.png" }] };
  const preview = firstMessagePreview("request", 7, original.text, original);
  equal(preview.requestId, "request");
  equal(preview.draftRevision, 7);
  equal(previewEditor(original, 7, preview).text, "");
  equal(previewEditor(original, 7, preview).files?.length, 0);
  original.files[0].name = "changed";
  equal(preview.attachments.join(","), "a.txt,b.png");
  equal(previewEditor(original, 7, undefined).text, "question");
  const next = { text: "next" };
  equal(previewEditor(next, 8, preview), next);
  equal(previewEditor(next, 8, undefined), next);
  equal(previewMatches(preview, "other"), false);
  equal(previewMatches(preview, "question"), true);
});

test("missing, unknown and mismatched create confirmation use a single unknown card", () => {
  for (const fields of [{}, { submissionUnknown: true }, { submissionUnknown: false, commandId: "other" }]) {
    const error = { rpcError: true, commandId: "request", ...fields };
    const phase = isConfirmedDefiniteRejection(error, "request") ? "failed" : "unknown";
    equal(creationNotice({ phase }, "reason"), "unknown");
  }
  equal(creationNotice({ phase: "failed" }, "reason"), "error");
  equal(creationNotice({ phase: "editing" }, ""), undefined);
  equal(creationNotice({ phase: "creating", pending: { sending: true } }, ""), undefined);
  equal(creationNotice({ phase: "created", hasPendingFirstSend: true }, "reason"), "unknown");
});

test("non-Git options exclude HEAD, valid options preserve ref, environment and its revision", () => {
  const options = { branches: ["main"], worktrees: [], settings: { branchPrefix: "feat", worktreeRoot: "/trees" },
    environments: [{ id: "ci" }], environmentRevision: 4 };
  equal(nonGitFolder(options), false);
  equal(nonGitFolder({ branches: [], worktrees: [{}] }), false);
  const empty = { ...options, branches: [] };
  equal(nonGitFolder(empty), true);
  equal(selectWorktree(empty, "/root", "HEAD"), undefined);
  equal(selectWorktree(options, "/root", "missing"), undefined);
  equal(selectWorktree(options, "/root", "main", "missing"), undefined);
  const selected = selectWorktree(options, "/root", "main", "ci", "feature");
  equal(selected?.ref, "main");
  equal(selected?.environmentId, "ci");
  equal(selected?.environmentRevision, 4);
  equal(selected?.branch, "feature");
});

type ReceiptEvent =
  | { kind: "stop" }
  | { kind: "ack"; commandId: string; projectId: string; unknown?: boolean }
  | { kind: "retry" };

for (const seed of [0, 1]) {
  test(`stopped A settles only on its own refusal before retry, seed ${seed}`, () => {
    const submission = { commandId: "A", method: "session.send", projectId: "p", threadId: "t", revision: 2 };
    const waiting = { ...b, id: "B", text: "draft B", status: "waiting" } as const;
    let rows: OutgoingDraft[] = [{ ...a, id: "A", text: "message A" }, waiting];
    const stale = [
      { kind: "ack", commandId: "B", projectId: "p" },
      { kind: "ack", commandId: "A", projectId: "other" },
    ] as const;
    const trace: ReceiptEvent[] = [
      { kind: "stop" }, stale[seed],
      { kind: "ack", commandId: "A", projectId: "p", unknown: true },
      { kind: "retry" }, stale[1 - seed],
      { kind: "ack", commandId: "A", projectId: "p" }, { kind: "retry" },
    ];
    for (const event of trace) {
      switch (event.kind) {
        case "stop":
          rows = activeDraftStop(rows, "A")!;
          equal(rows[0].stopOnAcceptance, true);
          break;
        case "ack": {
          const result = composerReceipt(submission, {
            ...submission, commandId: event.commandId, admissionState: "rejected",
            submissionUnknown: !!event.unknown,
            target: { projectId: event.projectId, threadId: "t", expectedConfigRevision: 2 },
          });
          if (result === "rejected") rows[0] = { ...rows[0], status: "failed" };
          else if (event.unknown) rows[0] = { ...rows[0], status: "unknown" };
          if (event.unknown || event.commandId !== "A" || event.projectId !== "p")
            equal(nextDraft(rows), undefined);
          break;
        }
        case "retry": {
          const wasUnknown = rows[0].status === "unknown";
          const retried = retryFailedDraft(rows, "A");
          if (wasUnknown) {
            equal(retried, undefined);
            equal(nextDraft(rows), undefined);
          } else if (retried) rows = retried;
          break;
        }
        default: event satisfies never;
      }
    }
    equal(nextDraft(rows), waiting);
    equal(rows[1].id, "A");
    equal(rows[1].requestId, undefined);
    equal(rows[1].stopOnAcceptance, undefined);
  });
}

test("a steer burst follows only its originating draft, including idle fallback", () => {
  const start = { ...a, id: "start", status: "active" } as const;
  const follow = { ...a, id: "follow", ...captureSteer([start], true) };
  equal(follow.steerTargetDraftId, start.id);
  const accepted = acceptedDraft(start, undefined, { turnId: "T" });
  equal(draftTarget(follow, undefined, accepted)?.mode, "steer");
  equal(draftTarget(follow, "T", accepted)?.mode, "steer");
  equal(draftTarget(follow, "other", accepted)?.mode, "queue");
  equal(draftTarget(follow, "T", { turnId: "T", draftId: "other" })?.mode, "queue");
  equal(draftTarget(follow, undefined, undefined), undefined);
  const fallback = acceptedDraft(follow, "T", { turnId: "B" });
  equal(fallback?.turnId, "B");
  equal(fallback?.draftId, "follow");
  equal(draftTarget(follow, undefined, fallback)?.mode, "queue");
  equal(acceptedDraft(follow, "T", { turnId: "B", messageId: "u" }), undefined);
  equal(acceptedDraft(follow, "T", { queueItemId: "q" }), undefined);
});

test("a negative create lookup must be bare and on a new healthy connection", () => {
  const miss = { commandId: "create", admissionState: "notFound", submissionUnknown: true };
  equal(creationMissing(miss, "create", "a", "b"), true);
  equal(creationMissing({ ...miss, submissionUnknown: false }, "create", "a", "b"), true);
  equal(creationMissing({ ...miss, submissionUnknown: false }, "create", "a", "a"), false);
  equal(creationMissing(miss, "create", "a", "a"), false);
  equal(creationMissing(miss, "create", "a"), false);
  equal(creationMissing(miss, "other", "a", "b"), false);
  for (const extra of [{ threadId: "existing" }, { operationId: "op" }, { admissionState: "unknown" }])
    equal(creationMissing({ ...miss, ...extra }, "create", "a", "b"), false);
});

function same(actual: unknown, expected: unknown) {
  equal(JSON.stringify(actual), JSON.stringify(expected));
}

const message: OutgoingDraft = {
  id: "first", text: "same", files: [], steer: false, status: "waiting", context: {},
};

test("idle submit has a transcript bubble from frame zero through ack and no queue frame", () => {
  const submitted = submitDraft([], message, false);
  const active = settleDraft(submitted, "first", "active");
  const pending = settleDraft(active, "first", "active", { requestId: "send-1" });
  const echo = { row: pending[0], turnId: "new" };
  const frames = [
    outboxFrame(submitted), outboxFrame(active), outboxFrame(pending),
    outboxFrame([], echo), outboxFrame([], echo, "old"), outboxFrame([], echo, "new"),
  ];
  for (const [index, frame] of frames.entries()) {
    equal(frame.queuedMessages.length, 0);
    equal(frame.optimistic?.text, index === frames.length - 1 ? undefined : "same");
  }
  for (const starting of [submitted, active, pending]) {
    const next = outboxFrame(submitDraft(starting, { ...message, id: "follow" }, false));
    equal(next.optimistic?.id, "first");
    same(next.queuedMessages.map(row => row.id), ["follow"]);
  }
  const running = outboxFrame(submitDraft([], message, true));
  equal(running.optimistic, undefined);
  same(running.queuedMessages.map(row => row.id), ["first"]);
});

test("retry stays queued behind a waiting or active optimistic draft", () => {
  const failed = settleDraft(submitDraft([], message, false), message.id, "failed");
  for (const status of ["waiting", "active"] as const) {
    const rows = settleDraft(submitDraft(failed, { ...message, id: "second" }, false), "second", status);
    const retried = retryFailedDraft(rows, message.id, false)!;
    const frame = outboxFrame(retried);
    equal(frame.optimistic?.id, "second");
    same(frame.queuedMessages.map(row => row.id), [message.id]);
    equal(frame.queuedMessages[0].optimistic, false);
    equal(frame.queuedMessages[0].status, "waiting");
  }
});

test("retry during a running turn clears the failed idle draft's optimistic bubble", () => {
  const failed = settleDraft(submitDraft([], message, false), message.id, "failed");
  const retried = retryFailedDraft(failed, message.id, true)!;
  const frame = outboxFrame(retried);
  equal(frame.optimistic, undefined);
  same(frame.queuedMessages.map(row => row.id), [message.id]);
  equal(frame.queuedMessages[0].optimistic, false);
});

test("only the first inline candidate is removed from the queue", () => {
  const first = { ...message, optimistic: true };
  const second = { ...first, id: "second" };
  const frame = outboxFrame([first, second]);
  equal(frame.optimistic, first);
  same(frame.queuedMessages, [second]);
});

test("rejections and unknown submissions remain actionable without a second bubble", () => {
  for (const status of ["failed", "unknown"] as const) {
    const frame = outboxFrame(settleDraft(submitDraft([], message, false), message.id, status));
    equal(frame.optimistic, undefined);
    equal(frame.queuedMessages[0].status, status);
  }
});

test("landscape, portrait and missing dimensions reserve stable bounded boxes", () => {
  same(computeImageDisplaySize(1600, 900, 320, 224), { width: 320, height: 180 });
  same(computeImageDisplaySize(600, 1200, 320, 224), { width: 112, height: 224 });
  same(computeImageDisplaySize(0, 0, 320, 224), { width: 320, height: 224 });
});

test("draft ownership permits only the receipt target during Swarm binding", () => {
  const prior = { projectId: "p", threadId: "old" };
  const created = { projectId: "p", threadId: "new" };
  equal(true, ownsSwarmSelection(prior, prior, created));
  equal(true, ownsSwarmSelection(null, { ...created }, created));
  equal(false, ownsSwarmSelection(prior, null, created));
  equal(false, ownsSwarmSelection(prior, { ...created, projectId: "another" }, created));
  equal(false, ownsSwarmSelection(prior, { ...created, threadId: "another" }, created));
  equal(false, ownsSwarmSelection(prior, created));
});

// A stale read gets one refresh. Navigation cancels its retry.
{
  const stale = Object.assign(Error(), { code: "TARGET_CHANGED" });
  let current = true;
  const calls: string[] = [];
  const options = {
    generation: "previous",
    current: () => current,
    async open(generation: string) { calls.push(generation); throw stale; },
    async refresh() { calls.push("refresh"); return "latest"; },
  };
  equal(await openCreatedThread(options).catch(e => e), stale);
  same(calls.splice(0), ["previous", "refresh", "latest"]);
  equal(await openCreatedThread({ ...options, async open() { throw Error("disconnected"); } }).catch(e => e.message), "disconnected");
  equal(calls.length, 0);
  await openCreatedThread({ ...options, async refresh() { current = false; return "latest"; } });
  same(calls, ["previous"]);
}

test("attachment headers recover dimensions before the native decoder runs", () => {
  same(imageHeaderSize("\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x04\0\0\0\x02\0"), { width: 1024, height: 512 });
  same(imageHeaderSize("GIF89a\x80\0\x40\0"), { width: 128, height: 64 });
  same(imageHeaderSize("\xff\xd8\xff\xe1\0\x02\xff\xc2\0\x0b\x08\x01\0\x02\0"), { width: 512, height: 256 });
  same(imageHeaderSize("RIFF....WEBPVP8X........\xff\0\0\x7f\0\0"), { width: 256, height: 128 });
  equal(imageHeaderSize("GIF87a"), undefined);
});
