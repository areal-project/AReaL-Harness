import { expect, test } from "nsh/test";
import { createHostSerializedWatchQueue, createScopedReadGuard } from "../shared/scopedAsync";
import {
  createScopedOperationLedger,
  scopedOperationLedger,
} from "../shared/scopedOperationLedger";

function gate() {
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { wait, resume };
}

const scope = { hostId: "host", generation: "g1", scopeKey: "p/t/page", scopeEpoch: 1 };
const attempt = {
  operationId: "op",
  requestId: "original",
  kind: "edit",
  expectedRevision: 7,
  meta: { draft: "draft-1" },
};

test("UNKNOWN survives remount and only checks the original request", async () => {
  const ledger = scopedOperationLedger;
  const seen: string[] = [];
  const mount = () => ledger.subscribe(() => seen.push(ledger.get(scope)?.state ?? "clear"));
  const unmount = mount();
  const first = ledger.begin(scope, attempt)!;
  expect(ledger.begin(scope, attempt)).toBe(undefined);
  unmount();
  ledger.markUnknown(first);
  const leave = mount();
  const recovered = ledger.get({ ...scope })!;
  expect(recovered.state).toBe("unknown");
  expect(recovered.expectedRevision).toBe(7);
  expect(ledger.begin(scope, { ...attempt, requestId: "second" })).toBe(undefined);
  const reads: string[] = [];
  await ledger.checkReceipt(scope, async (id) => {
    reads.push(id);
    return "unknown";
  });
  expect(ledger.get(scope)).toBe(recovered);
  await ledger.checkReceipt(scope, async (id) => {
    reads.push(id);
    return "confirmed";
  });
  expect(ledger.get(scope)).toBe(undefined);
  expect(reads).toEqual(["original", "original"]);
  expect(seen).toEqual(["pending", "clear"]);
  leave();
});

test("definite rejection retains context while allowing an explicit new attempt", async () => {
  const ledger = createScopedOperationLedger<typeof attempt.meta>();
  const first = ledger.begin(scope, attempt)!;
  expect(ledger.reject(first)).toBe(true);
  const context = ledger.get(scope)!;
  expect(context.state).toBe("settled");
  expect(context.meta.draft).toBe("draft-1");
  const retry = ledger.begin(scope, { ...context, requestId: "retry" })!;
  expect(retry.state).toBe("pending");
  expect(ledger.release(first)).toBe(false);
  ledger.markUnknown(retry);
  await ledger.checkReceipt(scope, async () => "rejected");
  expect(ledger.get(scope)?.state).toBe("settled");
  expect(ledger.get(scope)?.meta).toEqual(attempt.meta);
  expect(ledger.release(ledger.get(scope)!)).toBe(true);
  expect(ledger.get(scope)).toBe(undefined);
});

test("old receipts cannot unlock a different scope, generation or replacement attempt", async () => {
  const ledger = createScopedOperationLedger();
  const old = ledger.markUnknown(ledger.begin(scope, attempt)!)!;
  const reply = gate();
  const reading = ledger.checkReceipt(scope, async () => {
    await reply.wait;
    return "confirmed";
  });
  const others = [
    { hostId: "other" },
    { generation: "g2" },
    { scopeEpoch: 2 },
    { scopeKey: "other" },
  ].map((change) => ledger.begin({ ...scope, ...change }, attempt)!);
  expect(ledger.get(scope)).toBe(old);
  expect(ledger.release(old)).toBe(true);
  const replacement = ledger.markUnknown(ledger.begin(scope, attempt)!)!;
  reply.resume();
  expect(await reading).toBe(false);
  expect(ledger.get(scope)).toBe(replacement);
  for (const record of others) {
    expect(record.state).toBe("pending");
    expect(ledger.get(record)).toBe(record);
  }
});

test("stale reads cannot publish after a newer read or scope change", async () => {
  const guard = createScopedReadGuard();
  const slow = gate();
  const published: string[] = [];
  async function read(value: string, wait: Promise<void>) {
    const token = guard.begin();
    await wait;
    if (guard.isCurrent(token)) published.push(value);
  }
  const first = read("old", slow.wait);
  await read("new", Promise.resolve());
  const last = read("disposed", slow.wait);
  guard.invalidate();
  slow.resume();
  await Promise.all([first, last]);
  expect(published).toEqual(["new"]);
});

for (const order of ["dispose-first", "open-first", "reopen-watch", "reopen-unwatch"]) {
  test(`host watch handoff serializes ${order}`, async () => {
    const queue = createHostSerializedWatchQueue<object>();
    const host = {};
    const entered = gate();
    const resume = gate();
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const open = (name: string) =>
      queue.open(
        host,
        async () => {
          calls.push(name);
          peak = Math.max(peak, ++active);
          if (order === "reopen-watch" && calls.length === 2) {
            entered.resume();
            await resume.wait;
          }
          return name;
        },
        async (value) => {
          expect(value).toBe(name);
          if (order !== "reopen-watch" && calls.length === 1) {
            entered.resume();
            await resume.wait;
          }
          active--;
        },
      );
    const a = open("A");
    expect(await a.ready).toBe("A");
    const reopening = order.startsWith("reopen") ? a.reopen() : undefined;
    if (reopening) await entered.wait;
    const before = order === "open-first" ? undefined : a.dispose();
    const b = open("B");
    const disposed = before ?? a.dispose();
    await entered.wait;
    expect(a.isCurrent()).toBe(false);
    expect(active).toBe(1);
    resume.resume();
    await Promise.all([disposed, reopening]);
    expect(await b.ready).toBe("B");
    expect(await a.reopen()).toBe(undefined);
    expect(active).toBe(1);
    await b.dispose();
    expect(active).toBe(0);
    expect(peak).toBe(1);
    expect(calls).toEqual(order === "reopen-watch" ? ["A", "A", "B"] : ["A", "B"]);
  });
}

test("cancelled successor still releases the prior watch and does not block other hosts", async () => {
  const queue = createHostSerializedWatchQueue<object>();
  const host = {};
  const released: string[] = [];
  const open = (target: object, id: string) =>
    queue.open(
      target,
      async () => id,
      async (value) => {
        released.push(value);
      },
    );
  const a = open(host, "A");
  await a.ready;
  const other = open({}, "other");
  const b = open(host, "B");
  await b.dispose();
  expect(await b.ready).toBe(undefined);
  expect(released).toEqual(["A"]);
  expect(other.isCurrent()).toBe(true);
  await other.dispose();
  expect(released).toEqual(["A", "other"]);
});

for (const next of ["dispose", "reopen"]) {
  test(`failed unwatch retains the handle for the successor to ${next}`, async () => {
    const queue = createHostSerializedWatchQueue<object>();
    const host = {};
    let releases = 0;
    let active = 0;
    const a = queue.open(
      host,
      async () => ++active,
      async () => {
        if (++releases === 1) throw Error("unwatch failed");
        active--;
      },
    );
    await a.ready;
    const b = queue.open(
      host,
      async () => ++active,
      async () => {
        active--;
      },
    );
    expect(await b.ready.catch((error: Error) => error.message)).toBe("unwatch failed");
    expect(active).toBe(1);
    if (next === "reopen") expect(await b.reopen()).toBe(1);
    await b.dispose();
    expect(releases).toBe(2);
    expect(active).toBe(0);
  });
}
