export type Identity = {
  connectionId: string;
  gatewayGeneration: string;
  subscriptionId: string;
  projectId: string;
  serviceGeneration: string;
  threadId: string;
  sequence: number;
};
export function sameStream(a: Identity, b: Identity) {
  return (
    a.connectionId === b.connectionId &&
    a.gatewayGeneration === b.gatewayGeneration &&
    a.subscriptionId === b.subscriptionId &&
    a.projectId === b.projectId &&
    a.serviceGeneration === b.serviceGeneration &&
    a.threadId === b.threadId
  );
}
type Node = { id: string; [field: string]: unknown };
export type Turn = Node & { items: Node[] };
export type Snapshot = {
  thread: Node & { turns: Turn[]; desktop?: { interactions?: unknown[]; [key: string]: unknown } };
  history?: { snapshotId?: string; complete?: boolean; nextCursor?: string };
};
export type Patch = {
  head?: Snapshot;
  order?: string[];
  turns: {
    id: string;
    head?: Turn;
    order?: string[];
    items: { id: string; value?: Node; textAppend?: string }[];
  }[];
};
export function check(ok: unknown, reason = "Invalid conversation patch"): asserts ok {
  if (!ok) throw Error(reason);
}
export function nodes<T extends { id: string }>(rows: T[]) {
  check(Array.isArray(rows));
  const map = new Map<string, T>();
  for (const row of rows) {
    check(typeof row.id === "string" && row.id && !map.has(row.id));
    map.set(row.id, row);
  }
  return map;
}
function ordered<T>(items: Map<string, T>, order?: string[]) {
  if (order === undefined) return [...items.values()];
  check(Array.isArray(order));
  return order.map((id) => {
    const value = items.get(id);
    check(value && items.delete(id));
    return value;
  });
}
// Build the new view before publishing. A malformed second edit must not expose the first.
export function applyPatch(snapshot: Snapshot, patch: Patch) {
  const turns = nodes(snapshot.thread.turns),
    changed = [];
  const root = patch.head === undefined ? snapshot : patch.head;
  check(
    typeof snapshot.thread.id === "string" &&
      root.thread.id === snapshot.thread.id &&
      Array.isArray(patch.turns),
  );
  for (const t of patch.turns) {
    const old = turns.get(t.id);
    check(
      typeof t.id === "string" &&
        t.id &&
        Array.isArray(t.items) &&
        (old || (t.head && t.order)) &&
        (t.head === undefined || t.head.id === t.id),
    );
    const items = nodes(old?.items ?? []);
    for (const edit of t.items) {
      const { id, value, textAppend } = edit;
      check(typeof id === "string" && id && "value" in edit !== "textAppend" in edit);
      if (value !== undefined) {
        check(value.id === id);
        items.set(id, value);
      } else {
        const prior = items.get(id);
        check(typeof prior?.text === "string" && typeof textAppend === "string");
        items.set(id, { ...prior, text: prior.text + textAppend });
      }
      changed.push({ turnId: t.id, itemId: id });
    }
    turns.set(t.id, { ...(t.head ?? old), id: t.id, items: ordered(items, t.order) });
  }
  return {
    snapshot: { ...root, thread: { ...root.thread, turns: ordered(turns, patch.order) } },
    changed,
  };
}
export function sanitize(snapshot: Snapshot) {
  const desktop = { ...snapshot.thread.desktop };
  if (!snapshot.thread.desktop) return snapshot;
  for (const k of ["queue", "interactions", "interactionRevision", "promptPrediction", "receipts"])
    delete desktop[k];
  return { ...snapshot, thread: { ...snapshot.thread, desktop } };
}
