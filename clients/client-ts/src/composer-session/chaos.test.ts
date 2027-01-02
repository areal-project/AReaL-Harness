import {
  SubmissionLocks, canCapture, canDispatch, ownsDraftRevision, composerActions, configurationRevision, isConfirmedDefiniteRejection,
  hasTurnActivityData, modelChange, nextDraft, outboxFrame, pendingMessage, projectUnifiedQueue, reconcilePendingQueueMutation,
  settleDraft, showsWorking, submissionScope, submitDraft, type OutgoingDraft,
} from "./index.ts";

// Keep the shared package independent of Node and the NSH renderer.
let seed = 403;
function random(n: number) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor(seed / 2 ** 32 * n);
}
let step = 0;
function check(value: unknown, invariant: string): asserts value {
  if (!value) throw Error("seed 403, step " + step + ": " + invariant);
}

type Item = { id: string; status: string };
type Pending = { method: string; operation?: string; sending: boolean; targetQueueItemId?: string; revision: number };
const key = "thread";
const locks = new SubmissionLocks<Pending>();
let local: readonly OutgoingDraft[] = [];
let server: Item[] = [];
let revision = 0, configured = 0, serial = 0;
const delayed: { revision: number; items: Item[] }[] = [];
let snapshot = { revision: 0, items: [] as Item[] };
const operations = ["queueRemove", "queueUpdate", "queueSteer", "queueReorder", "queuePause", "queueResume"];
const exercised = new Set<string>();
let starting = false;
let unconfirmedSteer: Pending | undefined;
for (; step < 500; step++) {
  const action = step === 0 ? 0 : random(10);
  // A delayed steer receipt may arrive after unrelated queue edits or snapshots.
  if (unconfirmedSteer && (action === 7 || action <= 3)) {
    locks.release(key, unconfirmedSteer);
    unconfirmedSteer = undefined;
  }
  if (action === 0) {
    for (let i = 0; i < 10; i++) {
      const id = String(++serial);
      local = submitDraft(local, { id, text: id, files: [], status: "waiting", steer: false, context: {} }, !starting && !!server.length);
    }
    starting = Boolean(outboxFrame(local).optimistic);
  } else if (action <= 3) {
    const row = nextDraft(local);
    if (row) {
      const send = { method: "session.send", sending: true, revision: configured };
      locks.acquire(key, send);
      if (locks.queue(key).length) exercised.add("concurrent-send");
      local = settleDraft(local, row.id, "active");
      check(locks.send(key) === send, "send did not own its own lock");
      locks.release(key, send);
      if (row.optimistic) {
        local = local.filter(r => r.id !== row.id);
        starting = false;
      } else {
        const id = "item" + row.id;
        local = settleDraft(local, row.id, "queued", { queueItemId: id });
        server = [...server, { id, status: "pending" }];
        delayed.push({ revision: ++revision, items: server });
      }
    }
  } else if (action <= 6 && server.length) {
    const operation = operations[random(operations.length)];
    const target = server[random(server.length)].id;
    const p: Pending = {
      method: "session.control", operation, sending: true, revision,
      targetQueueItemId: ["queueRemove", "queueUpdate", "queueSteer"].includes(operation) ? target : undefined,
    };
    const scope = submissionScope(p);
    if (operation !== "queueSteer") check(!scope.sendLocked, "queue management blocked sending");
    const occupied = locks.queue(key).some(q =>
      submissionScope(q).key === scope.key || (p.targetQueueItemId && q.targetQueueItemId === target));
    if (!occupied && !(unconfirmedSteer && operation === "queueSteer")) {
      locks.acquire(key, p);
      check(locks.send(key) === (operation === "queueSteer" ? p : unconfirmedSteer), "wrong lock owner");
      if (unconfirmedSteer) exercised.add("concurrent-steer");
      const conflict = random(2) === 0;
      const error = { rpcError: true, commandId: "cmd", code: conflict ? "Conflict" : "UNKNOWN", submissionUnknown: !conflict };
      exercised.add(operation + error.code);
      p.sending = false;
      if (isConfirmedDefiniteRejection(error, "cmd")) locks.release(key, p);
      else if (operation === "queueSteer") {
        check(locks.send(key) === p, "steer must await original receipt");
        unconfirmedSteer = p;
      }
      if (!conflict && (operation === "queueRemove" || operation === "queueSteer")) {
        server = server.filter(item => item.id !== target);
        delayed.push({ revision: ++revision, items: server });
      }
    }
  } else if (action === 7) {
    for (let i = 0; i < 3; i++) {
      const p = { method: "session.control", operation: "configure", sending: true, revision: configured };
      locks.acquire(key, p);
      const modelId = "model-" + random(3);
      const effort = ["default", "high", "ultra"][random(3)];
      const serviceTier = random(2) ? "fast" : "default";
      const change = modelChange({ providerId: "provider", modelId }, effort, serviceTier);
      check(change.model.modelId === modelId && change.parameters?.reasoningEffort === effort &&
        change.parameters.serviceTier === serviceTier, "model selection or reset lost");
      const next = configured + 1;
      const receipt = random(2) ? { configRevision: next } : { receipt: { revision: next } };
      const acknowledged = configurationRevision(receipt);
      check(acknowledged === next, "model revision must advance before next effort change");
      configured = acknowledged;
      locks.release(key, p);
    }
  } else if (delayed.length) {
    const [incoming] = delayed.splice(random(delayed.length), 1);
    if (incoming.revision > snapshot.revision) snapshot = incoming;
    else exercised.add("out-of-order");
  }

  const before = locks.queue(key);
  locks.reconcile(key, snapshot);
  const frame = outboxFrame(local);
  const rows = projectUnifiedQueue(snapshot.items, frame.queuedMessages);
  const ids = new Set(snapshot.items.map(item => item.id));
  const tail = frame.queuedMessages.filter(row => !row.queueItemId || !ids.has(row.queueItemId));
  const expected = [...snapshot.items, ...tail];
  check(rows.length === expected.length && rows.every((row, i) => row.item === expected[i]), "FIFO order");
  const queueIds = rows.flatMap(row => row.source === "server" ? [row.item.id] : row.item.queueItemId ? [row.item.queueItemId] : []);
  check(new Set(queueIds).size === queueIds.length, "duplicate queue ID");
  check(hasTurnActivityData({ status: "starting" }) && showsWorking("starting") && (!starting || frame.optimistic), "optimistic working indicator");
  const buttons = composerActions(true, false, false);
  check(!buttons.showSend && buttons.showStop && composerActions(true, true, false).showSend, "busy controls");
  check(locks.send(key) === unconfirmedSteer && locks.queue(key).every(p => !submissionScope(p).sendLocked), "queue lock leaked");
  for (const p of before) {
    if (snapshot.revision <= p.revision || (p.targetQueueItemId && ids.has(p.targetQueueItemId)))
      check(locks.current(key, p), "stale or still-pending snapshot unlocked a row");
    if (p.operation === "queueRemove" && snapshot.revision > p.revision && !ids.has(p.targetQueueItemId!)) {
      check(!locks.current(key, p), "missing row remained locked");
      exercised.add("auto-settled");
    }
  }
  const removed = { method: "session.control", operation: "queueRemove", targetQueueItemId: "gone" };
  check(reconcilePendingQueueMutation(removed, [{ id: "gone", status: "done" }]) &&
    reconcilePendingQueueMutation(removed, []), "nonpending target must unlock");
  for (const submission of [
    ...[...operations, "configure", "goalCreate", "steer"].map(operation => ({ method: "session.control", operation })),
    ...["session.send", "session.create", "desktop.command"].map(method => ({ method })),
  ]) {
    check(!/session\.control|methodNotFound|desktop\.command|TARGET_CHANGED|CAPABILITY_UNAVAILABLE|queueRemove/.test(
      pendingMessage(submission)), "wire jargon");
  }
}
for (const name of [
  "out-of-order", "auto-settled", "concurrent-send", "concurrent-steer",
  ...["queueRemove", "queueUpdate", "queueSteer"].flatMap(op => [op + "Conflict", op + "UNKNOWN"]),
]) {
  check(exercised.has(name), "seed missed " + name);
}

// Independent reference FIFO. Messages can have identical text but never share an editor revision.
seed = 403;
const model: string[] = [];
const dispatched = new Set<string>();
const terminal = new Map<string, "queued" | "failed">();
let rows: readonly OutgoingDraft[] = [];
let active: string | undefined;
let uncertain = false, behindUnknown = 0, editorRevision = 0;
function capture() {
  const id = String(++editorRevision);
  check(canCapture({ hasContent: true, composing: false, invalidAttachment: false, permitted: true,
    writable: true, localOutbox: true, dispatchReady: canDispatch(rows, !!active, Number(uncertain)) }),
    "input blocked behind " + active);
  if (uncertain) behindUnknown++;
  model.push(id);
  rows = submitDraft(rows, { id, text: "same", files: [], status: "waiting", steer: false,
    context: { draftRevision: editorRevision } }, false);
  check(rows.at(-1)?.id === id && rows.at(-1)?.status === "waiting", "lost capture " + id);
  check(ownsDraftRevision(editorRevision, Number(id)), "wrong draft at capture");
  editorRevision++;
}
function dispatch() {
  const next = nextDraft(rows);
  check(next?.id === (active ? undefined : model[0]), "wrong FIFO head");
  if (!next) return;
  active = next.id;
  check(!dispatched.has(active), "duplicate dispatch " + active);
  dispatched.add(active);
  rows = settleDraft(rows, active, "active", { requestId: "command-" + active });
}
function finish(status: "queued" | "failed") {
  if (!active) return;
  check(!ownsDraftRevision(editorRevision, Number(active)), "late receipt cleared new revision");
  check(model.shift() === active && !terminal.has(active), "duplicate or out-of-order terminal " + active);
  terminal.set(active, status);
  rows = settleDraft(rows, active, status, { queueItemId: status === "queued" ? "q-" + active : undefined });
  rows = settleDraft(rows, active, "unknown");
  rows = settleDraft(rows, active, status === "queued" ? "failed" : "queued");
  active = undefined;
  uncertain = false;
}
for (step = 0; step < 800; step++) {
  const action = random(8);
  if (action < 3) capture();
  else if (action < 5) dispatch();
  else if (action === 5 && active) {
    rows = settleDraft(rows, active, "unknown", { requestId: "command-" + active });
    uncertain = true;
  } else if (active) finish(action === 6 ? "failed" : "queued");
  check(rows.every(row => !terminal.has(row.id) || terminal.get(row.id) === row.status), "terminal regression");
  check(rows.filter(row => !terminal.has(row.id)).map(row => row.id).join() === model.join(), "FIFO mismatch");
  if (uncertain) check(!nextDraft(rows), "dispatch passed an unknown");
}
while (model.length) {
  dispatch();
  finish("queued");
}
check(behindUnknown > 0 && dispatched.size === rows.length && terminal.size === rows.length, "incomplete admissions");
