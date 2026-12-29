import { test, expect } from "nsh/test";
import { createThreadPersistenceStore } from "../app-shell/AppShell";
import type { DeferredCommands } from "../features/chat/types";
import { deferredDraft } from "../features/chat/composer/deferredDraft";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";
import { trackDeferred, type Preparation } from "../features/chat/composer/deferredSubmission";
import type {
  RemoteCommandReadResult,
  RemoteDeferredReceipt,
} from "../../gui/packages/client/generated/host-protocol";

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
