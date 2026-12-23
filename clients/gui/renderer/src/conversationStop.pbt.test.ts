import * as fc from "fast-check";
import { expect, it, vi } from "vite-plus/test";
import {
  stopConversationTurn,
  releaseSettledStops,
  turnStoppingSnapshot,
} from "./conversationStop.js";
import type { Action, Data } from "./services.js";

const env = (
  globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }
).process.env;
const threadId = "shared";
type Owner = {
  turn: number;
  phase: "running" | "hidden" | "ended";
  token?: number;
  pending?: number;
};
type Model = { owners: Owner[]; inFlight: { owner: number; token: number }[]; count: number };
type View = { project: Data; thread: Data };
const turnId = (n: number) => `turn-${n}`;
function view(id: string): View {
  return {
    project: { id, pending: [], state: { queues: {} } },
    thread: { id: threadId, turns: [{ id: turnId(0), status: "inProgress" }] },
  };
}
function fixture() {
  const requests: { promise: Promise<void>; reply: (reason?: object) => void }[] = [];
  const action = vi.fn<() => Promise<void>>();
  return { views: [view("P"), view("Q")], requests, action };
}

type Command = fc.AsyncCommand<Model, ReturnType<typeof fixture>>;
type Step =
  | "stop"
  | "drop"
  | "restore"
  | "next"
  | "interrupted"
  | "completed"
  | "failed"
  | "stopped"
  | "resume"
  | "pending"
  | "otherThread"
  | "otherMethod"
  | "clear";
type Reply = "accepted" | "unconfirmed" | "rejected" | "noMutation" | "codeOnly";
function checkViews(m: Model, r: ReturnType<typeof fixture>) {
  for (const [i, { project, thread }] of r.views.entries()) {
    const owner = m.owners[i];
    const busy =
      owner.phase === "running" && (owner.token !== undefined || owner.pending === owner.turn);
    expect(turnStoppingSnapshot(project, threadId, thread.turns.at(-1))).toBe(busy);
  }
  expect(r.action).toHaveBeenCalledTimes(m.count);
}

function step(i: number, op: Step): Command {
  return {
    toString: () => `${op}(${i})`,
    check(m) {
      const { phase } = m.owners[i];
      if (op === "restore") return phase === "hidden";
      if (op === "next") return phase === "ended";
      if (["drop", "interrupted", "completed", "failed"].includes(op)) return phase === "running";
      return true;
    },
    async run(m, r) {
      const owner = m.owners[i];
      const { project, thread } = r.views[i];
      if (op === "stop") {
        let reply!: (reason?: object) => void;
        const response = new Promise<void>((resolve, reject) => {
          reply = (reason) => (reason ? reject(reason) : resolve());
        });
        r.action.mockReturnValue(response);
        const promise = stopConversationTurn(r.action as unknown as Action, project, thread);
        if (owner.token !== undefined) expect(promise).toBe(r.requests[owner.token].promise);
        else if (owner.phase === "running" && owner.pending !== owner.turn) {
          owner.token = m.count++;
          m.inFlight.push({ owner: i, token: owner.token });
          r.requests.push({ promise, reply });
          expect(r.action).toHaveBeenLastCalledWith("stop", {
            projectId: project.id,
            threadId,
            turnId: turnId(owner.turn),
            requestId: expect.any(String),
          });
        }
      } else if (op === "stopped" || op === "resume") {
        project.state.queues[threadId] =
          op === "stopped" ? { paused: true, pauseReason: "stopped" } : { paused: false };
      } else if (
        op === "pending" ||
        op === "otherThread" ||
        op === "otherMethod" ||
        op === "clear"
      ) {
        owner.pending = op === "pending" ? owner.turn : undefined;
        project.pending =
          op === "clear"
            ? []
            : [
                {
                  method: op === "otherMethod" ? "turn/start" : "turn/interrupt",
                  params: {
                    threadId: op === "otherThread" ? "another" : threadId,
                    turnId: turnId(owner.turn),
                  },
                },
              ];
      } else {
        if (op === "next") owner.turn++;
        owner.phase =
          op === "drop" ? "hidden" : op === "restore" || op === "next" ? "running" : "ended";
        owner.token = undefined;
        thread.turns =
          op === "drop"
            ? []
            : [{ id: turnId(owner.turn), status: owner.phase === "running" ? "inProgress" : op }];
        releaseSettledStops(project.id, thread);
      }
      checkViews(m, r);
    },
  };
}

function reply(last: boolean, kind: Reply): Command {
  return {
    check: (m) => m.inFlight.length > 0,
    toString: () => `reply(${last ? "last" : "first"},${kind})`,
    async run(m, r) {
      const [{ owner, token }] = m.inFlight.splice(last ? -1 : 0, 1);
      const request = r.requests[token];
      if (kind === "accepted") {
        request.reply();
        await request.promise;
      } else {
        const failure = kind === "codeOnly" ? { code: "TARGET_CHANGED" } : { outcome: { kind } };
        request.reply(failure);
        await expect(request.promise).rejects.toBe(failure);
      }
      if ((kind === "rejected" || kind === "noMutation") && m.owners[owner].token === token)
        m.owners[owner].token = undefined;
      checkViews(m, r);
    },
  };
}

async function exercise(commands: Iterable<Command>) {
  const real = fixture();
  const model: Model = {
    owners: real.views.map(() => ({ turn: 0, phase: "running" })),
    count: 0,
    inFlight: [],
  };
  try {
    await fc.asyncModelRun(() => ({ model, real }), commands);
  } finally {
    for (const request of real.requests) request.reply();
    await Promise.allSettled(real.requests.map((request) => request.promise));
    for (const { project } of real.views)
      releaseSettledStops(project.id, { id: threadId, turns: [] });
  }
}

it("isolates stop tokens across turns, projections and projects with identical thread IDs", async () => {
  const choose = (...steps: Step[]) =>
    fc
      .tuple(fc.integer({ min: 0, max: 1 }), fc.constantFrom(...steps))
      .map(([i, op]) => step(i, op));
  const stop = choose("stop");
  const respond = fc
    .tuple(
      fc.boolean(),
      fc.constantFrom<Reply>("accepted", "rejected", "noMutation", "unconfirmed", "codeOnly"),
    )
    .map(([last, kind]) => reply(last, kind));
  const commands = fc.commands(
    [
      stop,
      stop,
      respond,
      respond,
      choose("drop", "restore"),
      choose("next"),
      choose("interrupted", "completed", "failed"),
      choose("stopped", "resume"),
      choose("pending", "otherThread", "otherMethod", "clear"),
    ],
    { size: "max", maxCommands: 20, replayPath: env.FC_REPLAY },
  );
  await fc.assert(fc.asyncProperty(commands, exercise), {
    seed: Number(env.FC_SEED ?? 28202),
    path: env.FC_PATH,
    numRuns: 64,
    endOnFailure: !!env.FC_PATH,
  });
});

it.each(["rejected", "noMutation"] as const)(
  "ignores a stale %s after the same turn reappears",
  async (kind) => {
    await exercise([
      step(0, "stop"),
      step(1, "stop"),
      step(0, "drop"),
      step(0, "restore"),
      step(0, "stop"),
      reply(false, kind),
      step(0, "stop"),
      reply(true, "unconfirmed"),
      step(0, "stop"),
      step(1, "stop"),
    ]);
  },
);

it("lets B stop even with A's paused queue, pending interrupt and late reply", async () => {
  await exercise([
    step(0, "stop"),
    step(0, "pending"),
    step(0, "stopped"),
    step(0, "interrupted"),
    step(0, "next"),
    step(0, "stop"),
    reply(false, "rejected"),
    step(0, "stop"),
    reply(false, "accepted"),
    step(0, "stop"),
  ]);
});

it.each([null, undefined])(
  "preserves a nullish stop rejection (%s) without replay",
  async (reason) => {
    const { project, thread } = view("nullish");
    const action = vi.fn().mockRejectedValue(reason);
    try {
      const first = stopConversationTurn(action, project, thread);
      await expect(first).rejects.toBe(reason);
      expect(stopConversationTurn(action, project, thread)).toBe(first);
      expect(action).toHaveBeenCalledOnce();
    } finally {
      releaseSettledStops(project.id, { id: threadId, turns: [] });
    }
  },
);

it("only releases the current request after confirmed noMutation, not an unrelated or unknown result", async () => {
  const { project, thread } = view("lookup");
  const failure = { submissionUnknown: true, outcome: { kind: "unconfirmed" } };
  const action = vi
    .fn<(_name: string, params: Data) => Promise<void>>()
    .mockRejectedValueOnce(failure)
    .mockResolvedValue(undefined);
  const stop = () => stopConversationTurn(action as unknown as Action, project, thread);
  try {
    const first = stop();
    await expect(first).rejects.toBe(failure);
    const { requestId } = action.mock.calls[0][1];
    for (const flags of [{ persistedHistory: true }, { staleHistory: true }]) {
      releaseSettledStops(project.id, { ...flags, id: threadId, turns: [] });
      expect.soft(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(true);
    }
    for (const result of [
      { admissionState: "notFound" },
      { accepted: true, status: "failed" },
      { accepted: false, threadId: "other" },
      { accepted: false, turnId: "other" },
    ]) {
      project.outcomes = { stale: { accepted: false }, [requestId]: result };
      expect(stop()).toBe(first);
      expect(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(true);
    }
    project.outcomes = { [requestId]: { kind: "noMutation" } };
    expect(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(false);
    await stop();
    expect(action).toHaveBeenCalledTimes(2);
    expect(action.mock.calls[1][1].requestId).not.toBe(requestId);
    expect(turnStoppingSnapshot(project, threadId, thread.turns[0])).toBe(true);
  } finally {
    releaseSettledStops(project.id, { id: threadId, turns: [] });
  }
});
