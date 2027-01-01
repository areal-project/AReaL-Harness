import {
  destination,
  matchMemberWorktree,
  memberAt,
  swarmSession,
  swarmWorktreeBadge,
  type Method,
  type Push,
  type Result,
  type SwarmTransport,
} from "./index.ts";
import type { SwarmMember, SwarmSnapshot } from "../../generated/host-protocol.ts";
import { SeededRandom } from "../testing/deterministicSim.ts";

const random = new SeededRandom(406);
let step = 0;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(`seed ${random.seed}, step ${step}: ${message}`);
}

const member: SwarmMember = {
  memberId: "worker",
  role: "review",
  runtimeKind: "areal-native",
  state: "waiting",
  target: {
    logicalProjectId: "parent",
    executionProjectId: "project",
    threadId: "thread",
    bound: true,
    writable: false,
    readOnly: true,
    retiredReadable: true,
    capabilities: {
      supportsResume: true,
      supportsConfigOptions: true,
      supportsMcpHttp: false,
      supportsFork: true,
      supportsLoadSession: false,
      telemetryNullable: true,
    },
  },
};
const envelope = { swarmId: "swarm", subscriptionId: "sub", hostGeneration: "host" };
let server: SwarmSnapshot = {
  swarmId: envelope.swarmId,
  swarmGeneration: 1,
  parentThreadId: "parent",
  logicalProjectId: "parent",
  title: "Swarm",
  metaRevision: 1,
  status: "open",
  boardSeq: 0,
  eventSeq: 1,
  truncated: false,
  openAsks: [],
  members: [member],
};
let push: (event: Push) => void;
let reads = 0;
const transport: SwarmTransport = {
  generation: envelope.hostGeneration,
  allows: () => true,
  listen(listener) {
    push = listener;
    return () => {
      push = () => {
        throw Error("detached");
      };
    };
  },
  async call<M extends Method>(method: M): Promise<Result<M>> {
    if (method === "swarm.subscribe")
      return { ...envelope, baselineEventSeq: server.eventSeq, snapshot: server } as Result<M>;
    if (method === "swarm.read") {
      reads++;
      return server as Result<M>;
    }
    if (method === "swarm.unsubscribe") return { closed: true } as Result<M>;
    throw Error(method);
  },
};
let last = 0;
const session = swarmSession(transport, envelope.swarmId, ({ snapshot }) => {
  check(snapshot && snapshot.eventSeq >= last && snapshot.eventSeq <= server.eventSeq, "sequence");
  last = snapshot.eventSeq;
});
await session.start();
const actions = ["delta", "gap", "duplicate", "old-host", "old-sub", "resync"];
const covered = new Set<string>();
for (; step < 500; step++) {
  const previous = session.read();
  const before = reads;
  const action = random.pick(actions);
  covered.add(action);
  const state = random.pick(["waiting", "working", "retired"] as const);
  const target = {
    ...member.target,
    executionProjectId: "project-" + random.integer(4),
    bound: state !== "retired",
    retiredReadable: !!random.integer(2),
  };
  const eventSeq = server.eventSeq + (action === "gap" ? 2 : 1);
  const event: Push = {
    ...envelope,
    eventSeq,
    event: "swarm.member.stateChanged",
    memberId: member.memberId,
    state,
    target,
  };
  if (action === "duplicate" || action === "old-host" || action === "old-sub") {
    if (action === "duplicate") event.eventSeq--;
    if (action === "old-host") event.hostGeneration = "stale";
    if (action === "old-sub") event.subscriptionId = "stale";
    push!(event);
    check(session.read() === previous, "stale notification changed state");
  } else {
    server = { ...server, eventSeq, members: [{ ...member, state, target }] };
    if (action === "resync") {
      push!({
        ...envelope,
        event: "swarm.board.posted",
        eventSeq: eventSeq - 1,
        resyncRequired: true,
        latestEventSeq: eventSeq,
      });
    } else push!(event);
    if (action !== "delta") {
      check(session.read().syncing, "gap did not trigger refresh");
      await session.refresh(); // Join the in-flight read.
    }
    const settled = session.read();
    push!(event);
    check(session.read() === settled, "replay changed state");
  }
  check(reads - before === Number(action === "gap" || action === "resync"), "redundant reads");
  const { snapshot, syncing, error } = session.read();
  check(snapshot && snapshot.eventSeq === server.eventSeq && !syncing && !error, "stuck sync");
  const [expected] = server.members;
  const [actual] = snapshot.members;
  check(snapshot.members.length === 1 && actual.state === expected.state, "member drift");
  const { executionProjectId, threadId, retiredReadable } = expected.target;
  const row = {
    executionProjectId,
    threadId,
    branchName: "work",
    landedState: "merged_local",
    lifecycleState: expected.state === "retired" ? "removed" : "active",
  };
  const tree = matchMemberWorktree(
    [{ ...row, threadId: "other" }, { ...row, executionProjectId: "other" }, row],
    actual,
  );
  check(tree === row, "member matched another worktree");
  const badge = swarmWorktreeBadge(tree);
  check(
    badge?.suffix === (expected.state === "retired" ? "Archived" : "Merged"),
    "badge precedence",
  );
  const route = destination(actual);
  if (expected.state === "retired" && !retiredReadable) check(!route, "unreadable destination");
  else check(route && memberAt(snapshot, route) === actual, "destination lost");
}
await session.stop();
for (const action of actions) check(covered.has(action), "missed " + action);
