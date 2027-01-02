import { test, expect } from "nsh/test";
import { createThreadPersistenceStore } from "../app-shell/AppShell";
import type { DeferredCommands } from "../features/chat/types";
import { deferredDraft } from "../features/chat/composer/deferredDraft";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";
import { trackDeferred, type Preparation } from "../features/chat/composer/deferredSubmission";
import type {
  RemoteCommandReadResult,
  RemoteDeferredReceipt,
} from "../../client-ts/generated/host-protocol";

const commandId = "11111111-1111-4111-8111-111111111111";
const target = { threadId: "A", executionProjectId: "checkout" };
const original = { ...target, projectId: "parent", commandId, connectionId: "c" };
const stored = {
  ...target,
  commandId,
  storedAtMs: 2,
  receiptSequence: 4,
  preparationPhase: "stored" as const,
};
const accepted = {
  ...stored,
  receiptSequence: 6,
  preparationPhase: "accepted" as const,
  queueItemId: "queue",
};
function setup() {
  let push!: (r: RemoteDeferredReceipt) => void, resolve!: (r: RemoteCommandReadResult) => void;
  let reads = 0,
    sends = 0,
    stopped = 0;
  let status!: Preparation;
  const outcomes: string[] = [];
  const commands: DeferredCommands = {
    connectionId: "c",
    watch(id, t, fn) {
      expect(id).toBe(commandId);
      expect(t).toEqual(target);
      push = fn;
      return () => {
        stopped++;
      };
    },
    async send() {
      sends++;
      throw Object.assign(Error("lost"), { submissionUnknown: true });
    },
    async read(project, id) {
      expect(project).toBe("parent");
      expect(id).toBe(commandId);
      reads++;
      return new Promise((r) => {
        resolve = r;
      });
    },
    async cancel(project, id) {
      expect(project).toBe("parent");
      expect(id).toBe(commandId);
      return { commandId, outcome: "cancelRequested", receiptSequence: 5 };
    },
  };
  const monitor = trackDeferred(
    commands,
    original,
    (s) => {
      status = s;
    },
    (outcome) => outcomes.push(outcome.kind),
    { ...target, text: "once", draftRevision: 1, expectedConfigRevision: 0 },
  );
  return {
    monitor,
    push,
    answer: (value: RemoteCommandReadResult) => resolve(value),
    status: () => status,
    outcomes,
    counts: () => [sends, reads, stopped],
  };
}
test("lost send stays unknown on notFound, stale sequence cannot hide mismatched storage, acceptance wins", async () => {
  const s = setup();
  await Promise.resolve();
  expect(s.status().unknown).toBe(true);
  const read = s.monitor.read();
  s.answer({ commandId, admissionState: "notFound", submissionUnknown: false });
  await read;
  expect(s.status().unknown).toBe(true);
  s.push(stored);
  expect(s.status().unknown).toBe(false);
  s.push({ ...accepted, storedAtMs: 3 });
  expect(s.status().unknown).toBe(true);
  s.push({ ...stored, receiptSequence: 2 });
  expect(s.status().unknown).toBe(true);
  const cancel = s.monitor.cancel();
  s.push(accepted);
  await cancel;
  expect(s.outcomes).toEqual(["accepted"]);
  expect(s.counts()).toEqual([1, 1, 1]);
});
test("cancel while read is outstanding queues one follow-up after stale receipt", async () => {
  const s = setup();
  s.push(stored);
  const read = s.monitor.read();
  await s.monitor.cancel();
  expect(s.counts()).toEqual([1, 1, 0]);
  s.answer(stored);
  await read;
  expect(s.counts()).toEqual([1, 2, 0]);
  s.answer(accepted);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.outcomes).toEqual(["accepted"]);
  expect(s.counts()).toEqual([1, 2, 1]);
});

test("a definitive miss after reconnection can release an unacknowledged command but never a stored one", async () => {
  for (const ack of [false, true]) {
    const outcomes: string[] = [];
    let unknown = false;
    const monitor = trackDeferred(
      {
        connectionId: "next",
        watch: () => () => {},
        async send() {
          throw Error("unexpected send");
        },
        async cancel() {
          throw Error("unexpected cancel");
        },
        async read() {
          return { commandId, admissionState: "notFound", submissionUnknown: false };
        },
      },
      { ...original, ...(ack ? { storedAtMs: 2, receiptSequence: 4 } : {}) },
      (s) => {
        unknown = s.unknown;
      },
      (r) => outcomes.push(r.kind),
    );
    await Promise.resolve();
    expect(outcomes).toEqual(ack ? [] : ["rejected"]);
    if (ack) expect(unknown).toBe(true);
    monitor.stop();
  }
});

test("partial or foreign outbox records never lock a valid local draft or recall another thread", async () => {
  const message = { text: "original" };
  const valid = { ...original, message, draftRevision: 1 };
  const load = async (deferred: unknown, recalled: unknown) => {
    const store = createThreadPersistenceStore("recovery", {
      async getItem() {
        return JSON.stringify({ text: "next", revision: 3, deferred, recalled });
      },
      async setItem() {
        throw Error("unexpected write");
      },
    });
    return store.loadDraft(target.executionProjectId, target.threadId);
  };
  for (const invalid of [
    null,
    {},
    { ...valid, commandId: "bad" },
    { ...valid, projectId: "" },
    { ...valid, executionProjectId: "other" },
    { ...valid, threadId: "B" },
    { ...valid, connectionId: 0 },
    { ...valid, message: { text: 12 } },
    { ...valid, receiptSequence: -1 },
    { ...valid, storedAtMs: "later" },
  ]) {
    expect(await load(invalid, { text: "bad", attachments: [null] })).toEqual({
      text: "next",
      revision: 3,
    });
  }
  const recorded = {
    text: "recording",
    attachments: [{ type: "audio", name: "sample.wav", mimeType: "audio/wav", url: "areal://blob/" + "a".repeat(64) }],
  };
  const pendingAudio = { ...valid, message: recorded };
  expect(await load(pendingAudio, recorded)).toEqual({
    text: "next", revision: 3, deferred: pendingAudio, recalled: recorded,
  });
  expect(await load(valid, message)).toEqual({
    text: "next",
    revision: 3,
    deferred: valid,
    recalled: message,
  });
});

test("repeated preparation receipts keep the Cancel control mounted until the state changes", async () => {
  const saved = {
    text: "",
    revision: 2,
    deferred: {
      ...original,
      draftRevision: 1,
      message: { text: "first" },
      storedAtMs: 2,
      receiptSequence: 4,
    },
  };
  const store = createThreadPersistenceStore("stable", {
    async getItem() {
      return JSON.stringify(saved);
    },
    async setItem() {},
  });
  const host = createDeterministicTestAdapter();
  let push!: (r: RemoteDeferredReceipt) => void;
  host.deferred = () => ({
    connectionId: "current",
    watch(_id, _target, listener) {
      push = listener;
      return () => {};
    },
    async read() {
      return stored;
    },
    async send() {
      throw Error("unexpected send");
    },
    async cancel() {
      throw Error("unexpected cancel");
    },
  });
  const outbox = deferredDraft(store, target.executionProjectId, target.threadId);
  let updates = 0;
  const off = outbox.subscribe(() => {
    updates++;
  });
  outbox.restore(host, saved);
  await Promise.resolve();
  expect(outbox.canCancel).toBe(true);
  const before = updates;
  push({ ...stored, preparationPhase: "preparing" });
  const after = updates;
  push(accepted);
  await store.flush();
  expect(after).toBe(before);
  expect(updates > after).toBe(true);
  expect(outbox.canCancel).toBe(false);
  off();
});

test("a fresh store reads every unfinished command and merges earlier queue snapshots without replay", async () => {
  const ids = ["a", "b", "c"].map(c => commandId.replace("1111", c.repeat(4)));
  let disk = JSON.stringify({
    text: "edited after send", revision: 8,
    deferredSends: ids.map((id, i) => ({
      ...original, commandId: id, draftRevision: 2 + i * 2, presentation: "queue",
      message: { text: "duplicate" }, storedAtMs: 10 + i, receiptSequence: 1,
    })).reverse(),
  });
  const store = createThreadPersistenceStore("fresh-fifo", {
    async getItem() { return disk; },
    async setItem(_key, value) { disk = value; },
  });
  const host = createDeterministicTestAdapter();
  const reads: string[] = [];
  const pushes = new Map<string, (r: RemoteDeferredReceipt) => void>();
  let disconnect!: () => void, ready!: () => void;
  let sends = 0;
  host.onDisconnect = listener => { disconnect = listener; return () => {}; };
  host.onDeferredReady = listener => { ready = listener; return () => {}; };
  host.deferred = () => ({
    connectionId: "fresh",
    watch(id, _target, listener) {
      pushes.set(id, listener);
      return () => pushes.delete(id);
    },
    async send() { sends++; throw Error("unexpected replay"); },
    async read(project, id) {
      expect(project).toBe("parent");
      reads.push(id);
      const index = ids.indexOf(id);
      const phases = ["unknown", "dispatching", "stored"] as const;
      return { ...stored, commandId: id, storedAtMs: 10 + index, preparationPhase: phases[index] };
    },
    async cancel() { throw Error("unexpected cancel"); },
  });
  const outbox = deferredDraft(store, target.executionProjectId, target.threadId);
  const off = outbox.subscribe(() => {});
  outbox.restore(host, await store.loadDraft(target.executionProjectId, target.threadId));
  await Promise.resolve();
  expect(outbox.frame().queuedMessages.map(row => row.id)).toEqual(ids);
  disconnect();
  expect(pushes.size).toBe(0);
  ready();
  await Promise.resolve();
  expect(reads).toEqual([...ids, ...ids]);
  expect(sends).toBe(0);
  outbox.reconcile({ turns: new Set(), queue: new Set(["q0"]) });
  outbox.reconcile({ turns: new Set(), queue: new Set() });
  ids.forEach((id, i) => pushes.get(id)!({
    ...accepted, commandId: id, storedAtMs: 10 + i, queueItemId: "q" + i,
  }));
  expect(outbox.frame().queuedMessages.map(row => row.id)).toEqual(ids.slice(1));
  outbox.reconcile({ turns: new Set(), queue: new Set(["q1", "q2"]) });
  await store.flush();
  expect(outbox.frame().queuedMessages).toEqual([]);
  expect(JSON.parse(disk)).toEqual({ text: "edited after send", revision: 8 });
  expect(pushes.size).toBe(0);
  off();
});

test("failed draft storage preserves the text and never sends an unrecorded command", async () => {
  const store = createThreadPersistenceStore("failed-fifo", {
    async getItem() { return JSON.stringify({ text: "first", revision: 2 }); },
    async setItem() { throw Error("storage unavailable"); },
  });
  const host = createDeterministicTestAdapter();
  let sends = 0;
  const commands: DeferredCommands = {
    connectionId: "same",
    watch() { throw Error("unexpected watch"); },
    async send() { sends++; throw Error("unexpected send"); },
    async read() { throw Error("unexpected read"); },
    async cancel() { throw Error("unexpected cancel"); },
  };
  const outbox = deferredDraft(store, target.executionProjectId, target.threadId);
  const drafts: string[] = [];
  const off = outbox.subscribe(draft => { if (draft) drafts.push(draft.text); });
  await outbox.submit(host, commands, "parent", { ...target, text: "first", draftRevision: 2 }, [], "inline");
  expect(sends).toBe(0);
  expect(drafts).toEqual(["", "first"]);
  expect(outbox.rejection).toBe("STORAGE");
  expect(outbox.busy).toBe(false);
  off();
});

for (const kind of ["cancel", "queue", "turn"]) {
  test("accepted " + kind + " settles disk without waiting for snapshot publication", async () => {
    let disk = JSON.stringify({
      text: "next", revision: 5,
      deferredSends: [{ ...original, draftRevision: 2, presentation: "queue", message: { text: "first" } }],
    });
    const store = createThreadPersistenceStore("echo-" + kind, {
      async getItem() { return disk; },
      async setItem(_key, value) { disk = value; },
    });
    const host = createDeterministicTestAdapter();
    host.deferred = () => ({
      connectionId: "current",
      watch: () => () => {},
      async read() {
        return kind === "turn" ? { ...stored, preparationPhase: "accepted", turnId: "t1" }
          : { ...accepted, cancelRequested: kind === "cancel" };
      },
      async send() { throw Error("unexpected replay"); },
      async cancel() { throw Error("unexpected cancel"); },
    });
    const owner = deferredDraft(store, target.executionProjectId, target.threadId);
    const off = owner.subscribe(() => {});
    owner.restore(host, await store.loadDraft(target.executionProjectId, target.threadId));
    await Promise.resolve();
    await store.flush();
    expect(JSON.parse(disk)).toEqual({ text: "next", revision: 5 });
    expect(owner.frame().queuedMessages.length).toBe(kind === "cancel" ? 0 : 1);
    const partial = { turns: new Set<string>(), queue: new Set<string>(), queueComplete: false };
    owner.reconcile(partial);
    expect(owner.frame().queuedMessages.length).toBe(kind === "queue" ? 1 : 0);
    owner.reconcile({ turns: new Set(), queue: new Set() });
    expect(owner.frame().queuedMessages).toEqual([]);
    expect(owner.frame().optimistic).toBe(undefined);
    off();
  });
}

test("a lost creation follow-up acknowledgement blocks later writes until the original is stored", async () => {
  let disk = JSON.stringify({ text: "still editing", revision: 7 });
  const store = createThreadPersistenceStore("handoff", {
    async getItem() { return disk; },
    async setItem(_key, value) { disk = value; },
  });
  const host = createDeterministicTestAdapter();
  const sent: string[] = [], reads: string[] = [];
  let originalId = "";
  let found = false;
  const commands: DeferredCommands = {
    connectionId: "same",
    watch: () => () => {},
    async send(_project, id, params) {
      sent.push(params.text);
      if (!originalId) {
        originalId = id;
        throw Error("Lost acknowledgement");
      }
      return { ...accepted, commandId: id, storedAtMs: 3 };
    },
    async read(_project, id) {
      reads.push(id);
      return found ? { ...accepted, commandId: id } :
        { commandId: id, admissionState: "notFound", submissionUnknown: true };
    },
    async cancel() { throw Error("Unexpected cancel"); },
  };
  host.deferred = () => commands;
  const owner = deferredDraft(store, target.executionProjectId, target.threadId);
  const off = owner.subscribe(() => {});
  const submit = (text: string) => owner.submit(host, commands, "parent",
    { ...target, text, draftRevision: 0, expectedConfigRevision: 1 }, [], "queue");
  await Promise.all([submit("2"), submit("3")]);
  owner.check();
  await Promise.resolve();
  expect(JSON.parse(disk).deferredSends.length).toBe(2);
  expect(sent).toEqual(["2"]);
  expect(reads).toEqual([originalId]);
  found = true;
  owner.check();
  await Promise.resolve();
  await Promise.resolve();
  await store.flush();
  expect(reads).toEqual([originalId, originalId]);
  expect(sent).toEqual(["2", "3"]);
  expect(JSON.parse(disk)).toEqual({ text: "still editing", revision: 7 });
  off();
});
