import { hostRpcError, preDispatchError, transportError } from "../host-errors/index.ts";
import { ReceiptReconciler, canCapture, canDispatch, composerReceipt, isConfirmedDefiniteRejection, nextDraft, settleDraft, submitDraft,
  type OutgoingDraft } from "./index.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

const pending = { projectId: "project", threadId: "t", method: "session.send", revision: 1, commandId: "original" };
const receipt = { method: pending.method, commandId: pending.commandId, submissionUnknown: false,
  target: { projectId: "project", threadId: "t", expectedConfigRevision: 1 }, admissionState: "accepted" };
const accepted = { ...receipt, receipt: { result: { queueItemId: "q" } } };
const rejected = { ...receipt, admissionState: "rejected" };
const missing = { commandId: "original", admissionState: "notFound", submissionUnknown: false };
const rpc = (code: string, fields = {}) => hostRpcError("session.send", { code, ...fields });
const cases: [string, unknown, "queued" | "failed" | "unknown"][] = [
  ["queued", accepted, "queued"],
  ["TARGET_CHANGED", rpc("TARGET_CHANGED", { commandId: "original", submissionUnknown: false }), "failed"],
  ["notDispatched", preDispatchError("offline"), "failed"],
  ["rejected", rejected, "failed"],
  ["PendingTarget", rpc("SUBMISSION_UNKNOWN"), "unknown"],
  ["commandQueueFull", rpc("LIMIT_EXCEEDED", { reason: "commandQueueFull", submissionUnknown: false }), "unknown"],
  ["RESYNC_REQUIRED", rpc("RESYNC_REQUIRED"), "unknown"],
  ["revision", { ...accepted, target: { ...receipt.target, expectedConfigRevision: 2 } }, "unknown"],
  ["write", Error("write"), "unknown"],
  ["unknown", { ...accepted, submissionUnknown: true }, "unknown"],
  ["notFound", missing, "unknown"],
  ["timeout", transportError("HOST_REQUEST_TIMEOUT", "timeout", "sent"), "unknown"],
  ["accepted without admission ID", receipt, "unknown"],
];

function draft(id: string): OutgoingDraft {
  return { id, text: id, context: {}, status: "waiting", files: [], steer: false };
}

class Clock {
  time = 0;
  timers = new Map<() => void, number>();
  now() { return this.time; }
  after(ms: number, callback: () => void) {
    this.timers.set(callback, this.time + ms);
    return () => this.timers.delete(callback);
  }
  async advance(ms: number) {
    const end = this.time + ms;
    await Promise.resolve();
    while (this.timers.size) {
      const [run, at] = [...this.timers].sort((a, b) => a[1] - b[1])[0];
      if (at > end) break;
      this.timers.delete(run);
      this.time = at;
      run();
      await Promise.resolve();
    }
    this.time = end;
  }
}

const input = { hasContent: true, composing: false, invalidAttachment: false, writable: true,
  permitted: true, localOutbox: true, dispatchReady: false };
for (const guard of [{ hasContent: false }, { composing: true }, { invalidAttachment: true },
  { archived: true }, { writable: false }, { permitted: false }, { localOutbox: false }]) {
  check(!canCapture({ ...input, ...guard }), "invalid capture " + JSON.stringify(guard));
}
check(!canDispatch([], true) && !canDispatch([], false, 1) && canCapture(input), "control and bridge barriers");
for (const malformed of [{ ...accepted, commandId: "foreign" }, { ...receipt, turnId: "  " },
  { ...rejected, target: undefined }, { ...accepted, target: { ...receipt.target, threadId: "other" } },
  { ...accepted, target: { ...receipt.target, projectId: "other" } }]) {
  check(composerReceipt(pending, malformed) === undefined, "invalid terminal receipt");
}
check(composerReceipt(pending, { ...receipt, turnId: "turn" }) === "accepted", "turn admission");

for (const [name, response, expected] of cases) {
  let rows: readonly OutgoingDraft[] = settleDraft(submitDraft([], draft("2"), true), "2", "active");
  const settle = (result: unknown) => {
    const outcome = composerReceipt(pending, result);
    if (outcome === "accepted") rows = settleDraft(rows, "2", "queued", { queueItemId: "q" });
    else if (outcome === "rejected" || isConfirmedDefiniteRejection(result, pending.commandId))
      rows = settleDraft(rows, "2", "failed");
    else rows = settleDraft(rows, "2", "unknown", { requestId: pending.commandId });
  };
  settle(response);
  check(rows[0]?.status === expected, name + " must be " + expected);
  for (const id of ["3", "4", "5"]) {
    check(canCapture({ ...input, dispatchReady: canDispatch(rows) }), name + " capture blocked");
    rows = submitDraft(rows, draft(id), true);
    check(rows.at(-1)?.id === id && rows.at(-1)?.status === "waiting", name + " capture " + id);
  }
  if (expected === "unknown") {
    const clock = new Clock(), reads: string[] = [];
    let flashes = 0;
    new ReceiptReconciler(clock).watch("scope", rows[0].requestId!, {
      read: async id => {
        reads.push(id);
        settle(reads.length === 1 ? missing : accepted);
        return rows[0].status === "queued";
      },
      onSlow: () => flashes++,
    });
    await clock.advance(49);
    check(!nextDraft(rows) && reads.join() === "original", name + " overtook unknown");
    check(nextDraft([draft("other")])?.id === "other", name + " blocked another thread");
    await clock.advance(1);
    check(reads.join() === "original,original" && rows[0].status === "queued", name + " auto-reconcile");
    await clock.advance(2000);
    check(!flashes && !clock.timers.size, name + " transient alert or leaked timer");
  }
  const sent: string[] = [];
  for (let row = nextDraft(rows); row; row = nextDraft(rows)) {
    sent.push(row.id);
    rows = settleDraft(rows, row.id, "active");
    rows = settleDraft(rows, row.id, "queued", { queueItemId: "q-" + row.id });
  }
  check(sent.join() === "3,4,5", name + " FIFO " + sent.join());
}

{
  const clock = new Clock(), loop = new ReceiptReconciler(clock);
  const times: number[] = [], slow: number[] = [];
  let done = false;
  const watch = loop.watch("scope", "cmd", {
    read: async () => {
      times.push(clock.now());
      if (times.length === 2) throw Error("offline");
      return done;
    },
    onSlow: () => slow.push(clock.now()),
  });
  await clock.advance(1000);
  check(!slow.length && times.join() === "0,50,200,550", "fast poll or early warning");
  await clock.advance(7850);
  check(slow.join() === "1001" && times.join() === "0,50,200,550,1300,2850,5850,8850", "warning or cap");
  done = true;
  watch.wake();
  await clock.advance(5000);
  check(times.length === 9 && times.at(-1) === 8850 && !clock.timers.size, "manual wake");
}

{
  const clock = new Clock(), loop = new ReceiptReconciler(clock);
  const calls: string[] = [];
  let release!: () => void;
  const first = loop.watch("scope", "same", {
    read: async (_, current) => {
      calls.push("start");
      await new Promise<void>(resolve => { release = resolve; });
      if (current()) calls.push("stale");
      return false;
    },
    onSlow: () => calls.push("unmounted"),
  });
  first.wake();
  first.stop();
  const second = loop.watch("scope", "same", {
    read: async () => { calls.push("remount"); return false; },
    onSlow: () => calls.push("slow"),
  });
  loop.watch("other", "same", {
    read: async () => { calls.push("other"); return true; },
    onSlow: () => calls.push("other slow"),
  });
  second.wake();
  second.wake();
  check(calls.join() === "start,other", "duplicate in-flight read or scope collision");
  release();
  await clock.advance(0);
  second.stop();
  await clock.advance(5000);
  check(calls.join() === "start,other,remount" && !clock.timers.size, "late read or timer leak");
}
