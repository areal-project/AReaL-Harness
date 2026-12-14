import * as fc from "fast-check";
import { expect, it, vi } from "vite-plus/test";
import type { HostClient, JsonObject } from "@areal/client";
import { createHostCommandLifecycle } from "./host-command-lifecycle.js";

const env = (
  globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }
).process.env;
const send = "11111111-1111-4111-8111-111111111111";
const native = "22222222-2222-4222-8222-222222222222";
const coreId = "33333333-3333-4333-8333-333333333333";
const operation = {
  requestId: send,
  method: "turn/start",
  target: { kind: "thread", threadId: "T" },
} as const;
const project = { id: "view", configurations: {} };
type Read = { host: string; owner: string; epoch: number; id: string };
type Model = {
  host: string;
  epoch: number;
  slots: Read[];
  records: Map<string, Record<string, JsonObject>>;
  decision: "accepted" | "rejected";
};

function fixture() {
  let connection = { connection: "ready", identity: { hostId: "H" } };
  const publish = vi.fn();
  const commandStatus = vi.fn<() => Promise<JsonObject>>();
  const workbench = vi.fn<() => Promise<unknown>>();
  const lifecycle = createHostCommandLifecycle(
    {
      snapshot: () => connection,
      commandStatus,
      writable: () => true,
      workbench,
    } as unknown as HostClient,
    () => undefined,
    publish,
  );
  function start(id: string, fallback: string) {
    let resolve!: (value: JsonObject) => void;
    const reply = new Promise<JsonObject>((done) => {
      resolve = done;
    });
    commandStatus.mockReturnValueOnce(reply);
    const result = lifecycle.reconcile(project, id, fallback);
    return { resolve, result };
  }
  return {
    lifecycle,
    commandStatus,
    workbench,
    publish,
    start,
    reads: [] as ReturnType<typeof start>[],
    reconnect(hostId: string) {
      connection = { connection: "ready", identity: { hostId } };
    },
  };
}
type Command = fc.AsyncCommand<Model, ReturnType<typeof fixture>>;

function begin(id: string, fallback: string): Command {
  return {
    check: (m) => m.slots.length < 2,
    toString: () => `begin(${id === send ? "send" : "native"},${fallback})`,
    async run(m, r) {
      const owner = m.host === "H" && id === send ? "E" : fallback;
      m.slots.push({ id, host: m.host, epoch: m.epoch, owner });
      r.reads.push(r.start(id, fallback));
      expect(r.commandStatus.mock.calls).toEqual([[owner, id]]);
      r.commandStatus.mockClear();
    },
  };
}

function reconnect(host: string): Command {
  return {
    check: () => true,
    toString: () => `reconnect(${host})`,
    async run(m, r) {
      m.epoch++;
      m.host = host;
      r.reconnect(host);
    },
  };
}

type Reply =
  | "pending"
  | "unknown"
  | "notFound"
  | "decided"
  | "wrongId"
  | "wrongNative"
  | "expiredNative";
function finish(index: number, reply: Reply): Command {
  return {
    check: (m) => m.slots.length > index,
    toString: () => `finish(${index},${reply})`,
    async run(m, r) {
      const [{ id, host, owner, epoch }] = m.slots.splice(index, 1);
      const [{ resolve, result }] = r.reads.splice(index, 1);
      const key = JSON.stringify([host, owner]);
      const gateway = host === "H" && id === send;
      const stale = m.epoch !== epoch;
      const decided = gateway && reply === "decided";
      const state = decided
        ? m.decision
        : gateway && (reply === "pending" || reply === "unknown")
          ? reply
          : "notFound";
      const shouldRead = !gateway && !stale && reply !== "wrongId";
      const match = host === "H" && id === native && reply === "decided";
      const receipt = {
        operation: {
          requestId: reply === "wrongNative" ? coreId : id,
          method: "areal/thread/configure",
          target: { kind: "thread", threadId: "T" },
        },
        status: "completed",
        accepted: true,
      };
      if (shouldRead) {
        r.workbench.mockImplementationOnce(async () => {
          if (reply === "expiredNative") r.reconnect(host);
          return { outcomes: match || reply === "wrongNative" ? { [id]: receipt } : {} };
        });
      }
      resolve({
        commandId: reply === "wrongId" ? coreId : id,
        admissionState: state,
        ...(decided
          ? {
              method: "session.send",
              threadId: "T",
              operationId: coreId,
              nativeRequestId: coreId,
              ...(state === "accepted" ? { receipt: { queueItemId: "Q" } } : {}),
            }
          : {}),
      });
      const cancelled = stale || (shouldRead && reply === "expiredNative");
      if (shouldRead && reply === "expiredNative") m.epoch++;
      if (cancelled || reply === "wrongId") {
        await expect(result).rejects.toThrow(cancelled ? "read cancelled" : "identity changed");
        expect(r.publish).not.toHaveBeenCalled();
      } else {
        const records = m.records.get(key) ?? {};
        // 已确认的受理或拒绝与读取发起顺序无关。排队受理没有 turnId。
        const previous = records[id];
        const retained = previous?.status !== undefined && !decided && !match;
        const expected = retained
          ? previous
          : decided
            ? {
                admissionState: state,
                accepted: state === "accepted",
                status: state === "accepted" ? "completed" : "failed",
                threadId: "T",
                operation,
              }
            : match
              ? receipt
              : { admissionState: state };
        await expect(result).resolves.toEqual({ outcomes: { [id]: expected } });
        m.records.set(key, { ...records, [id]: expected });
        expect(r.publish).toHaveBeenCalledTimes(retained ? 0 : 1);
      }
      expect(r.workbench.mock.calls).toEqual(
        shouldRead
          ? [
              [
                "desktop.command",
                { command: "reconcile", request: { projectId: "view", requestId: id } },
              ],
            ]
          : [],
      );
      expect(r.lifecycle.outcomes).toEqual(m.records);
      r.workbench.mockClear();
      r.publish.mockClear();
    },
  };
}

async function exercise(initial: string, decision: Model["decision"], commands: Iterable<Command>) {
  const real = fixture();
  const model: Model = { host: "H", epoch: 0, slots: [], records: new Map(), decision };
  expect(() =>
    real.lifecycle.admitTracked("H", "E", { admissionState: initial, commandId: send }, operation),
  ).toThrow(expect.objectContaining({ submissionUnknown: true, requestId: send }));
  try {
    await fc.asyncModelRun(() => ({ model, real }), commands);
  } finally {
    real.reconnect("H");
    for (const read of real.reads) read.resolve({});
    await Promise.allSettled(real.reads.map((read) => read.result));
  }
}

it("isolates concurrent reconciles by original owner, connection and strength of evidence", async () => {
  const start = fc
    .tuple(fc.constantFrom(send, send, native), fc.constantFrom("F0", "F1"))
    .map(([id, fallback]) => begin(id, fallback));
  const end = fc
    .tuple(
      fc.integer({ min: 0, max: 1 }),
      fc.constantFrom<Reply>(
        "pending",
        "decided",
        "unknown",
        "notFound",
        "decided",
        "wrongId",
        "wrongNative",
        "expiredNative",
      ),
    )
    .map(([index, reply]) => finish(index, reply));
  const commands = fc.commands(
    [start, start, end, end, end, fc.constantFrom("H", "J").map(reconnect)],
    { size: "max", maxCommands: 24, replayPath: env.FC_REPLAY },
  );
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("pending", "unknown"),
      fc.constantFrom("accepted", "rejected"),
      commands,
      exercise,
    ),
    {
      seed: Number(env.FC_SEED ?? 28201),
      path: env.FC_PATH,
      numRuns: 80,
      endOnFailure: !!env.FC_PATH,
    },
  );
});

it.each(["pending", "unknown", "notFound"] as const)(
  "keeps queued admission after late %s on the same connection",
  async (weak) => {
    await exercise("pending", "accepted", [
      begin(send, "F0"),
      begin(send, "F1"),
      finish(1, "decided"),
      finish(0, weak),
    ]);
  },
);

it("accepts stronger evidence even from an earlier read and never loses a rejection", async () => {
  await exercise("unknown", "rejected", [
    begin(send, "F0"),
    begin(send, "F1"),
    finish(1, "pending"),
    finish(0, "decided"),
    begin(send, "F1"),
    finish(0, "unknown"),
  ]);
});

it("cancels obsolete reads, then matches native receipts by the original request", async () => {
  await exercise("unknown", "accepted", [
    begin(send, "F0"),
    reconnect("H"),
    begin(send, "F1"),
    finish(1, "decided"),
    finish(0, "pending"),
    begin(native, "F1"),
    finish(0, "wrongNative"),
    begin(native, "F1"),
    finish(0, "decided"),
    begin(native, "F1"),
    finish(0, "notFound"),
  ]);
});
