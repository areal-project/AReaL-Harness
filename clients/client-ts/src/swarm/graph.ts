import type { SwarmMember, SwarmMessage, SwarmSnapshot } from "../../generated/host-protocol.ts";

export type GraphOptions = {
  layout: "layered" | "radial";
  width: number;
  height: number;
  replayStep?: number;
  showRetired?: boolean;
};
type Point = { x: number; y: number };
export type GraphNode = Point & {
  id: string;
  role: "coordinator" | "worker" | "you";
  member?: SwarmMember;
  width: number;
  height: number;
  asks: string[];
};
type Link = {
  from: string;
  to: string;
  kind: "spawn" | "communication";
  weight: number;
  boardSeq: number;
  hasOpenAsk: boolean;
};

const padding = 14;
const nodeHeight = 48;
const gap = 22;

// Positions are centers. Grow the scrollable extent instead of overlapping cards.
function position(nodes: GraphNode[], options: GraphOptions) {
  const [hub, ...ring] = nodes;
  let width = Math.max(140, options.width);
  let height = Math.max(100, options.height);
  const available = width - padding * 2;
  if (options.layout === "radial") {
    const w = Math.min(122, Math.max(88, (available - gap * 2) / 3));
    const directions = [{ x: 0, y: 0 }, ...ring.map((_, i) => {
      const angle = 2 * Math.PI * i / ring.length;
      return { x: Math.sin(angle), y: -Math.cos(angle) };
    })];
    let radius = Math.min(260, (available - w) / 2);
    // Each pair must be separated on at least one axis, including the center.
    for (const [i, a] of directions.entries()) {
      for (const b of directions.slice(i + 1)) {
        radius = Math.max(radius, Math.min(
          (w + gap) / Math.abs(a.x - b.x),
          (nodeHeight + gap) / Math.abs(a.y - b.y),
        ));
      }
    }
    width = Math.max(width, Math.ceil(radius * 2 + w + padding * 2));
    height = Math.max(height, Math.ceil(radius * 2 + nodeHeight + padding * 2));
    const ry = Math.max(radius, Math.min(200, (height - nodeHeight) / 2 - padding));
    nodes.forEach((node, i) => {
      node.width = w;
      node.x = width / 2 + directions[i].x * radius;
      node.y = height / 2 + directions[i].y * ry;
    });
  } else {
    const you = ring.find(n => n.role === "you");
    const workers = ring.filter(n => n.role === "worker");
    const columns = Math.max(1, Math.floor((available + gap) / (94 + gap)));
    const rows = Math.ceil(workers.length / columns);
    const tiers = [...(you ? [[you]] : []), [hub]];
    for (let i = rows; i > 0; i--) tiers.push(workers.splice(0, Math.ceil(workers.length / i)));
    const stride = Math.max(100, Math.min(132, (height - 2 * padding - nodeHeight) / Math.max(1, tiers.length - 1)));
    height = Math.max(height, 2 * padding + nodeHeight + stride * (tiers.length - 1));
    tiers.forEach((row, i) => {
      const cell = Math.min(180, (available + gap) / row.length);
      row.forEach((node, j) => {
        node.width = Math.min(132, cell - gap);
        node.x = width / 2 + (j - (row.length - 1) / 2) * cell;
        node.y = padding + nodeHeight / 2 + stride * i;
      });
    });
  }
  return { width, height };
}

function geometry(a: GraphNode, b: GraphNode, link: Link, bounds: Point) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const distance = Math.hypot(dx, dy);
  const bend = link.kind === "spawn" ? 0 : Math.min(65, distance * 0.23);
  const control = {
    x: Math.min(bounds.x - 5, Math.max(5, (a.x + b.x) / 2 + dy * bend / distance)),
    y: Math.min(bounds.y - 5, Math.max(5, (a.y + b.y) / 2 - dx * bend / distance)),
  };
  function trim(n: GraphNode) {
    const x = control.x - n.x, y = control.y - n.y;
    const scale = Math.min((n.width / 2 + 4) / Math.abs(x), (n.height / 2 + 4) / Math.abs(y));
    return { x: n.x + x * scale, y: n.y + y * scale };
  }
  const start = trim(a), end = trim(b);
  const angle = Math.atan2(end.y - control.y, end.x - control.x);
  const arrow = [end, ...[-0.5, 0.5].map(offset => ({
    x: end.x - 7 * Math.cos(angle + offset),
    y: end.y - 7 * Math.sin(angle + offset),
  }))];
  return { ...link, start, end, control, arrow };
}

export function buildSwarmGraph(snapshot: SwarmSnapshot, boardMessages: readonly SwarmMessage[], options: GraphOptions) {
  const step = Math.max(0, Math.min(boardMessages.length, Math.floor(options.replayStep ?? boardMessages.length)));
  const messages = boardMessages.slice(0, step);
  const members = snapshot.members;
  const hub = members.find(m => m.memberId === "coordinator");
  const open = snapshot.openAsks;
  const node = (id: string, role: GraphNode["role"], member?: SwarmMember): GraphNode => ({
    id, role, member, x: 0, y: 0, width: 0, height: nodeHeight,
    asks: open.filter(a => (a.source === "board_ask" ? a.targetMemberId : a.memberId) === id).map(a => a.summary),
  });
  const nodes = [node("coordinator", "coordinator", hub)];
  // The Host reserves "user" but permits a worker named "you".
  const human = members.some(m => m.memberId === "you") ? "user" : "you";
  const userTarget = (id: string) => (id === "user" || id === "you") && !members.some(m => m.memberId === id);
  if (open.length || messages.some(m => m.senderKind === "user" || m.mentions?.some(userTarget) ||
    (m.ask && userTarget(m.ask.targetMemberId)))) nodes.push(node(human, "you"));
  const links: Link[] = [];
  for (const m of members) {
    if (m === hub || (m.state === "retired" && !options.showRetired)) continue;
    nodes.push(node(m.memberId, "worker", m));
    links.push({ from: "coordinator", to: m.memberId, kind: "spawn", weight: 0, boardSeq: 0, hasOpenAsk: false });
  }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const pairs = new Map<string, Link>();
  for (const m of messages) {
    if (m.senderKind === "system") continue;
    const from = m.senderKind === "user" ? human : m.senderId;
    const target = (id: string) => userTarget(id) ? human : id;
    const targets = new Set(m.mentions?.map(target));
    const ask = m.ask;
    if (ask) targets.add(target(ask.targetMemberId));
    for (const to of targets) {
      if (to === from || !byId.has(from) || !byId.has(to)) continue;
      const key = JSON.stringify([from, to]);
      const link: Link = pairs.get(key) ?? { from, to, kind: "communication", weight: 0, boardSeq: 0, hasOpenAsk: false };
      link.weight++;
      link.boardSeq = Math.max(link.boardSeq, m.boardSeq);
      // A resolution push updates the snapshot without rewriting older board pages.
      if (ask && target(ask.targetMemberId) === to && open.some(a => a.source === "board_ask" && a.askId === ask.askId))
        link.hasOpenAsk = true;
      pairs.set(key, link);
    }
  }
  const { width, height } = position(nodes, options);
  const edges = [...links, ...pairs.values()].map(link =>
    geometry(byId.get(link.from)!, byId.get(link.to)!, link, { x: width, y: height }));
  return { nodes, edges, width, height, step };
}
