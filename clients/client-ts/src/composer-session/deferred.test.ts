import type { RemoteDeferredReceipt } from "../../generated/host-protocol.ts";
import {
  canCapture, canDispatch, deferredCapture, deferredFrame, deferredPublished,
  deferredRow, reduceDeferred, updateDeferred, type DeferredRow,
} from "./index.ts";

let step = 0;
function check(value: unknown, message: string): asserts value {
  if (!value) throw Error("seed 94817, step " + step + ": " + message);
}
const target = { threadId: "t", executionProjectId: "worktree" };
const identity = (id: number) => ({
  ...target, commandId: String(id), projectId: "parent", connectionId: "initial",
  message: { text: "same text" }, presentation: id === 1 ? "inline" as const : "queue" as const,
});
type Row = DeferredRow<ReturnType<typeof identity>>;
const key = (row: Row) => row.original.commandId;
function receipt(row: Row, phase: RemoteDeferredReceipt["preparationPhase"], sequence: number, turn = false) {
  const commandId = key(row);
  const base = { ...target, commandId, storedAtMs: 1000 + Number(commandId), receiptSequence: sequence };
  const receipt: RemoteDeferredReceipt = phase === "accepted"
    ? { ...base, preparationPhase: phase, ...(turn ? { turnId: "t" + commandId } : { queueItemId: "q" + commandId }) }
    : phase === "rejected"
      ? { ...base, preparationPhase: phase, error: { code: "TARGET_CHANGED", message: "changed" } }
      : { ...base, preparationPhase: phase };
  return reduceDeferred(row, { kind: "receipt", receipt });
}

const capture = (live: boolean, configureLocked = false) => deferredCapture({
  live, local: !live, configureLocked, blocked: false, steer: false, delta: false, hasQuotes: false, hasFiles: false,
});
const editor = { hasContent: true, composing: false, invalidAttachment: false,
  writable: true, permitted: true, dispatchReady: false };
for (const live of [false, true]) {
  check(!capture(live, true), "configure lock must block cold and live capture");
  let rows: readonly Row[] = [];
  for (let i = 1; i <= 10; i++) {
    check(canCapture({ ...editor, localOutbox: capture(live) }), "busy capture depended on dispatch");
    rows = updateDeferred(rows, reduceDeferred(deferredRow(identity(i), i), { kind: "send" }));
  }
  check(rows.map(key).join() === "1,2,3,4,5,6,7,8,9,10", "local ordinal");
  // Read replies arrive in reverse order. Their sequence is mutable and unrelated to storage order.
  for (const row of [...rows].reverse()) rows = updateDeferred(rows, receipt(row, "stored", 50 - row.ordinal));
  const stored = rows.map(row => row.original);
  check(stored.every((r, i) => r.storedAtMs === 1001 + i), "immutable storage order");
  for (const row of rows) {
    const running = receipt(row, "dispatching", 70);
    check(running.phase === "dispatching" && receipt(running, "stored", 60) === running, "stale read");
    const accepted = receipt(running, "accepted", 71, !live && row.ordinal === 1);
    check(receipt(accepted, "unknown", 72) === accepted, "late push changed terminal outcome");
    rows = updateDeferred(rows, accepted);
  }
  const frame = deferredFrame(rows);
  check(frame.queuedMessages.length === (live ? 10 : 9), "same text lost an admission");
  check(rows.every(row => row.phase === "accepted"), "waited for turn completion");
  check(!rows.some(row => deferredPublished(row, { turns: new Set(["other"]), queue: new Set(["other"]) })),
    "foreign snapshot removed a local message");
  check(rows.every(row => deferredPublished(row, { turns: new Set(["t1"]), queue: new Set(rows.map(r => "q" + key(r))) })),
    "exact queue/history evidence did not release echoes");

  // Recreate entirely from serialized draft references and authoritative command.read results.
  rows = [];
  const saved: Row["original"][] = JSON.parse(JSON.stringify(stored));
  for (const original of saved.reverse()) {
    const restored = deferredRow(original, ++step, true);
    const phase = original.commandId === "1" ? "unknown" : original.commandId === "2" ? "dispatching" : "stored";
    rows = updateDeferred(rows, receipt(restored, phase, 82));
  }
  check(rows.map(key).join() === "1,2,3,4,5,6,7,8,9,10", "hydration sorted by arrival");
  check(rows[0].uncertain === "dispatching" && rows[1].phase === "dispatching" &&
    rows.slice(2).every(row => row.phase === "stored"), "lost restored stages");
}

const cancelledQueue = receipt(deferredRow(identity(2), 2), "accepted", 2);
const lateCancel = { ...cancelledQueue, original: { ...cancelledQueue.original, cancelRequested: true } };
check(deferredFrame([lateCancel]).queuedMessages.length === 0, "late cancel left an accepted queue echo");

let rows: readonly Row[] = [receipt(deferredRow(identity(1), 1), "unknown", 1)];
const unconfirmed = { ...deferredFrame(rows).optimistic!, status: "unknown" as const };
check(!canDispatch([unconfirmed]), "legacy send overtook unknown");
for (let id = 2; id <= 5; id++) {
  check(canCapture({ ...editor, localOutbox: capture(true) }), "unknown head blocked input");
  rows = updateDeferred(rows, receipt(deferredRow(identity(id), id), "stored", 1));
}
check(rows.length === 5 && rows.slice(1).every(row => row.phase === "stored"), "successors overtook unknown");
check(!reduceDeferred(rows[1], { kind: "slow" }).slow && reduceDeferred(rows[0], { kind: "slow" }).slow,
  "warning must be limited to unconfirmed commands");

let seed = 94817;
function random(n: number) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed / 2 ** 32 * n);
}
let count = rows.length;
const terminal = new Map<string, Row>();
const removed = new Set<string>();
const events = new Set<string>();
for (step = 0; step < 1000; step++) {
  const action = random(10);
  const locked = action === 0;
  check(capture(Boolean(step % 2), locked) === !locked, "editor lockout or stale configuration");
  if (action === 1) {
    const id = ++count;
    rows = updateDeferred(rows, receipt(deferredRow(identity(id), id), "stored", 1));
  } else if (action === 2) {
    const queue = new Set(rows.filter(row => row.phase === "accepted" && random(2)).map(row => "q" + key(row)));
    rows = rows.filter(row => {
      if (!deferredPublished(row, { turns: new Set(), queue })) return true;
      removed.add(key(row));
      events.add("queue-remove");
      return false;
    });
  } else if (action === 3) {
    events.add("reconnect");
    rows = rows.map(row => reduceDeferred(row, { kind: "uncertain" }));
  } else {
    const row = rows[random(rows.length)];
    const phase = (["stored", "unknown", "dispatching", "accepted", "rejected"] as const)[random(5)];
    const next = receipt(row, phase, random(4) ? step + 2 : 0);
    events.add(next.phase);
    rows = updateDeferred(rows, next);
    if (next.outcome && !terminal.has(key(next))) terminal.set(key(next), next);
  }
  check(new Set(rows.map(key)).size === rows.length && rows.length + removed.size === count, "drop or duplicate");
  for (const row of rows) {
    check(!removed.has(key(row)) && (!terminal.has(key(row)) || terminal.get(key(row)) === row), "terminal regression");
    check(row.original.storedAtMs === 1000 + Number(key(row)), "changed storage time");
  }
}
for (const event of ["stored", "dispatching", "unknown", "rejected", "accepted", "queue-remove", "reconnect"])
  check(events.has(event), "missing chaos coverage for " + event);
