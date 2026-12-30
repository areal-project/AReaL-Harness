import type { SwarmMember, SwarmMessage, SwarmSnapshot } from "../../generated/host-protocol.ts";
import { buildSwarmGraph, type GraphOptions } from "./graph.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}
function member(memberId: string): SwarmMember {
  return {
    memberId, role: memberId, state: "working", runtimeKind: "areal-native",
    target: {
      bound: true, logicalProjectId: "project", writable: true, readOnly: false, retiredReadable: false,
      capabilities: {
        supportsLoadSession: true, supportsResume: true, supportsFork: true, supportsConfigOptions: true,
        supportsMcpHttp: false, telemetryNullable: false,
      },
    },
  };
}
const snapshot: SwarmSnapshot = {
  swarmId: "one", swarmGeneration: 1, logicalProjectId: "project", parentThreadId: "t",
  title: "Test", status: "open", eventSeq: 9, boardSeq: 5, metaRevision: 1, truncated: false,
  members: [member("coordinator"), member("reader"), member("tester"), { ...member("old"), state: "retired" }],
  openAsks: [],
};
const ask = { kind: "clarification", askId: "a", targetMemberId: "tester", summary: "Ship?" } as const;
const open: SwarmSnapshot = { ...snapshot, openAsks: [{ ...ask, source: "board_ask" }] };
function message(boardSeq: number, senderId: string, ...mentions: string[]): SwarmMessage {
  return { boardSeq, senderId, mentions, senderKind: senderId === "user" ? "user" : "member",
    topic: "main", text: "ping", createdAtMs: boardSeq };
}
const messages: SwarmMessage[] = [
  message(1, "user", "reader"),
  message(2, "reader", "tester", "tester", "missing", "reader"),
  { ...message(3, "reader", "tester"), ask: { ...ask, status: "open" } },
  message(4, "tester", "reader"),
  message(5, "tester", "user", "old"),
];
const options: GraphOptions = { layout: "layered", width: 360, height: 400 };
const zero = buildSwarmGraph(snapshot, messages, { ...options, replayStep: -1 });
check(zero.step === 0 && zero.nodes.length === 3 && zero.edges.length === 2, "zero replay");
check(zero.edges.every(e => e.kind === "spawn" && e.from === "coordinator"), "spawn hierarchy");
const partial = buildSwarmGraph(snapshot, messages, { ...options, replayStep: 2.9 });
check(partial.step === 2 && partial.edges.length === 4, "partial replay");
check(partial.nodes.find(n => n.id === "you")!.y < partial.nodes[0].y, "human above coordinator");
const all = buildSwarmGraph(open, messages, { ...options, replayStep: 80 });
check(all.step === 5 && all.edges.length === 6, "bounded replay and active edges only");
const forward = all.edges.find(e => e.from === "reader" && e.to === "tester")!;
const reverse = all.edges.find(e => e.from === "tester" && e.to === "reader")!;
check(forward.weight === 2 && forward.boardSeq === 3 && forward.hasOpenAsk, "aggregate per message and direction");
check(forward.control.y < reverse.control.y && !reverse.hasOpenAsk, "reciprocal curves");
check(all.nodes.find(n => n.id === "tester")?.asks[0] === "Ship?", "open ask summary");
check(!buildSwarmGraph(snapshot, messages, options).edges.some(e => e.hasOpenAsk), "resolved via snapshot");
check(buildSwarmGraph(open, [], options).nodes.some(n => n.role === "you"), "ask alone involves the user");
const askOnly = buildSwarmGraph(open, [{ ...messages[2], mentions: [] }], options);
check(askOnly.edges.some(e => e.hasOpenAsk && e.to === "tester"), "ask alone creates a link");
const history = buildSwarmGraph(snapshot, messages, { ...options, showRetired: true });
check(history.nodes.some(n => n.id === "old") && history.edges.some(e => e.to === "old" && e.weight), "retired history");
const named = buildSwarmGraph({ ...snapshot, members: [...snapshot.members, member("you")] }, messages, options);
check(new Set(named.nodes.map(n => n.id)).size === named.nodes.length, "member named you");

for (const layout of ["layered", "radial"] as const) {
  for (const width of [314, 360, 496, 720]) {
    for (const size of [1, 2, 5, 8, 15, 31]) {
      const members = Array.from({ length: size }, (_, i) => member("worker-" + i));
      const data = { ...open, members: [member("coordinator"), ...members] };
      const input = members.map((m, i) => message(i + 1, m.memberId, "coordinator", members[(i + 1) % size].memberId));
      const opts = { ...options, width, layout };
      const g = buildSwarmGraph(data, input, opts);
      check(JSON.stringify(g) === JSON.stringify(buildSwarmGraph(data, input, opts)), "deterministic layout");
      if (layout === "radial") {
        check(g.nodes[0].x === g.width / 2 && g.nodes[0].y === g.height / 2 && g.nodes[1].y < g.nodes[0].y, "ring");
      } else check(g.width === width, "DAG fits sidecar");
      for (const [i, a] of g.nodes.entries()) {
        check(a.x >= a.width / 2 && a.x + a.width / 2 <= g.width &&
          a.y >= a.height / 2 && a.y + a.height / 2 <= g.height, "card fits");
        for (const b of g.nodes.slice(i + 1)) {
          check(Math.abs(a.x - b.x) >= (a.width + b.width) / 2 ||
            Math.abs(a.y - b.y) >= (a.height + b.height) / 2, "no node overlap");
        }
      }
      for (const e of g.edges) {
        for (const point of [e.start, e.control, e.end, ...e.arrow])
          check(point.x >= 0 && point.x <= g.width && point.y >= 0 && point.y <= g.height, "geometry inside canvas");
        for (const [id, point] of [[e.from, e.start], [e.to, e.end]] as const) {
          const n = g.nodes.find(n => n.id === id)!;
          check(Math.abs(n.x - point.x) > n.width / 2 || Math.abs(n.y - point.y) > n.height / 2, "trimmed endpoint");
        }
      }
    }
  }
}
