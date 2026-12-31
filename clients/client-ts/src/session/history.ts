import {
  check,
  nodes,
  sameStream,
  type Snapshot,
  type Identity,
  type Turn,
} from "./conversation.ts";

type Entry = {
  sourceThreadId: string;
  sourceTurnId: string;
  sourceItemId: string;
  turn: Omit<Turn, "items"> & { id: string };
  item: Turn["items"][number];
};
type Page = {
  subscriptionId: string;
  threadId: string;
  snapshotId?: string;
  viewGeneration?: number;
  requestCursor?: string;
  nextCursor?: string;
  complete: boolean;
  turns?: Turn[];
  data?: Entry[];
};
type Fragment = {
  text: string;
  version: string;
  totalBytes: number;
  offsetUtf8: number;
  nextOffsetUtf8: number;
};
type Progress = { next: string; seen: Set<string>; text: string; bytes: number };
const key = (e: Entry) => JSON.stringify([e.sourceTurnId, e.sourceItemId]);
function valid(e: Entry, thread: string) {
  return (
    e.sourceThreadId === thread &&
    typeof e.sourceTurnId === "string" &&
    !!e.sourceTurnId &&
    typeof e.sourceItemId === "string" &&
    !!e.sourceItemId &&
    e.turn.id === e.sourceTurnId &&
    e.item.id === e.sourceItemId &&
    !("fragment" in e)
  );
}
function flatten(sourceThreadId: string, turns: Turn[]) {
  const entries: Entry[] = [];
  for (const { items = [], ...turn } of nodes(turns).values()) {
    for (const item of items.length ? nodes(items).values() : [{ id: "" }])
      entries.push({ sourceThreadId, sourceTurnId: turn.id, sourceItemId: item.id, turn, item });
  }
  return entries;
}
const live = (s: Snapshot) => flatten(s.thread.id, s.thread.turns);
const semantics = (s: Snapshot) =>
  JSON.stringify(s.thread.turns, function (k, v) {
    return k === "cursor" && this.type === "historyDeferred" ? undefined : v;
  });
export class History {
  snapshotId: string | null;
  viewGeneration: number;
  nextCursor: string | null;
  complete: boolean;
  gap = false;
  entries: Entry[] = [];
  private seen = new Set<string | null>();
  private fragments = new Map<string, Progress>();
  constructor(
    snapshot: Snapshot,
    access: { kind: string; snapshotId: string },
    generation: number,
  ) {
    this.snapshotId =
      (access.kind === "persisted" ? access.snapshotId : snapshot.history?.snapshotId) ?? null;
    this.viewGeneration = generation;
    this.nextCursor = snapshot.history?.nextCursor ?? null;
    this.complete = snapshot.history?.complete === true;
  }
  private rebind(s: Snapshot, gap = false) {
    if (gap) {
      this.fragments.clear();
      this.gap = true;
      this.complete = false;
    }
    this.viewGeneration++;
    this.seen.clear();
    this.snapshotId = s.history?.snapshotId ?? null;
    if (!this.complete || this.gap) this.nextCursor = s.history?.nextCursor ?? null;
  }
  advance(old: Snapshot, next: Snapshot) {
    const h = next.history,
      rotated = typeof h?.snapshotId === "string" && h.snapshotId !== old.history?.snapshotId;
    if (rotated && semantics(old) === semantics(next)) return this.rebind(next);
    const previous = live(old),
      a = previous.map(key),
      b = live(next).map(key);
    if (this.gap) {
      if (
        rotated ||
        h?.nextCursor !== old.history?.nextCursor ||
        a.length !== b.length ||
        a.some((k, i) => k !== b[i])
      )
        this.rebind(next, true);
      return;
    }
    const resident = new Set(this.entries.map(key)),
      current = new Set(b);
    const start = a.indexOf(b[0]),
      back = b.indexOf(a[0]);
    const forward = start >= 0 && a.slice(start).every((k, i) => k === b[i]);
    const backward =
      back > 0 &&
      a.every((k, i) => k === b[back + i]) &&
      (b.slice(0, back).every((k) => resident.has(k)) ||
        previous.some((e) => e.turn.status === "inProgress"));
    const completeEdit =
      start === 0 && !resident.size && this.complete && h?.complete && !h.nextCursor;
    if ((a.length || resident.size) && !forward && !backward && !completeEdit)
      return this.rebind(next, true);
    if (backward && h?.complete) {
      this.entries = [];
      this.fragments.clear();
      this.complete = true;
      this.nextCursor = null;
    } else {
      for (const k of current) this.fragments.delete(k);
      const slid = forward && start > 0 && h?.nextCursor ? previous.slice(0, start) : [];
      for (const e of slid) current.add(key(e));
      this.entries = this.entries.filter((e) => !current.has(key(e))).concat(slid);
    }
    if (rotated) this.rebind(next);
    else if (!this.entries.length && !this.seen.size && h) {
      this.nextCursor = h.nextCursor ?? null;
      this.complete = h.complete === true;
    }
  }
  project(s: Snapshot): Snapshot {
    if (this.gap || !this.entries.length) return s;
    const older = new Map<string, Turn>();
    for (const e of this.entries) {
      const t: Turn = older.get(e.sourceTurnId) ?? { ...e.turn, items: [] };
      if (e.sourceItemId) t.items.push(e.item);
      older.set(t.id, t);
    }
    const current = s.thread.turns.map((t) => {
      const prior = older.get(t.id);
      if (!prior) return t;
      older.delete(t.id);
      const ids = nodes(t.items);
      return { ...t, items: [...prior.items.filter((i) => !ids.has(i.id)), ...t.items] };
    });
    return { ...s, thread: { ...s.thread, turns: [...older.values(), ...current] } };
  }
  prepend(id: Identity, s: Snapshot, page: Page) {
    const { threadId, complete } = page,
      request = page.requestCursor ?? null,
      next = page.nextCursor ?? null;
    check(
      id.threadId === threadId && page.subscriptionId === id.subscriptionId,
      "stale_subscription_or_thread",
    );
    check(this.snapshotId === null || page.snapshotId === this.snapshotId, "snapshot_id_mismatch");
    check((page.viewGeneration ?? 0) === this.viewGeneration, "stale_view_generation");
    check(!this.seen.has(request), "cursor_already_consumed");
    check(!next || !this.seen.has(next), "cursor_cycle_detected");
    check(
      request === this.nextCursor && (!this.gap || request !== null),
      "unexpected_request_cursor",
    );
    check(!this.complete, "history_complete");
    check(
      typeof complete === "boolean" &&
        (complete || next !== null) &&
        (request === null || next !== request),
      "cursor_did_not_advance",
    );
    let rows: Entry[];
    if (page.turns) rows = flatten(threadId, page.turns);
    else {
      check(Array.isArray(page.data), "invalid_history_entry");
      rows = page.data;
      const seen = new Set<string>(),
        turns = new Set<string>();
      let last;
      for (const e of rows) {
        check(
          valid(e, threadId) &&
            !seen.has(key(e)) &&
            (last === e.sourceTurnId || !turns.has(e.sourceTurnId)),
          "invalid_history_entry",
        );
        seen.add(key(e));
        turns.add((last = e.sourceTurnId));
      }
    }
    const previous = this.gap ? [] : this.entries,
      tail = live(s),
      existing = [...previous, ...tail];
    const ids = new Set(existing.map(key)),
      turns = new Set(existing.map((e) => e.sourceTurnId));
    const added = new Set<string>(),
      merged: Entry[] = [],
      overlap = new Map<string, Entry[]>();
    for (const e of rows) {
      if (ids.has(key(e))) continue;
      const t = e.sourceTurnId;
      if (!turns.has(t)) added.add(t);
      if (this.gap || !turns.has(t)) merged.push(e);
      else {
        const group = overlap.get(t) ?? [];
        group.push(e);
        overlap.set(t, group);
      }
    }
    // Insert older items immediately before the corresponding resident or live turn.
    for (const [i, e] of existing.entries()) {
      const group = overlap.get(e.sourceTurnId);
      if (group) {
        merged.push(...group);
        overlap.delete(e.sourceTurnId);
      }
      if (i < previous.length) merged.push(e);
    }
    this.entries = merged;
    this.snapshotId ??= page.snapshotId ?? null;
    this.gap = false;
    this.seen.add(request);
    this.nextCursor = next;
    this.complete = complete;
    return [
      {
        kind: "historyPrepended",
        threadId,
        prependedTurns: added.size,
        nextCursor: next,
        complete,
      },
    ];
  }
  fragment(
    id: Identity,
    p: { identity: Identity; viewGeneration: number; snapshotId: string; requestCursor: string },
    page: {
      snapshotId: string;
      complete: boolean;
      nextCursor?: string;
      data: (Entry & { fragment: Fragment })[];
    },
  ) {
    check(
      !this.gap &&
        sameStream(id, p.identity) &&
        p.viewGeneration === this.viewGeneration &&
        p.snapshotId === this.snapshotId &&
        p.snapshotId === page.snapshotId,
      "stale_fragment",
    );
    check(page.data.length, "empty_fragment");
    const k = key(page.data[0]),
      entry = this.entries.find((e) => key(e) === k && e.item.type === "historyDeferred");
    check(entry, "missing_deferred_item");
    const item = entry.item,
      prior = this.fragments.get(k);
    check(
      typeof item.version === "string" &&
        typeof item.cursor === "string" &&
        p.requestCursor === (prior?.next ?? item.cursor) &&
        !prior?.seen.has(p.requestCursor),
      "unexpected_fragment_cursor",
    );
    const seen = new Set(prior?.seen);
    seen.add(p.requestCursor);
    let text = prior?.text ?? "",
      bytes = prior?.bytes ?? 0;
    for (const row of page.data) {
      const f = row.fragment;
      check(
        row.sourceThreadId === id.threadId &&
          key(row) === k &&
          f.version === item.version &&
          f.totalBytes === item.totalBytes &&
          f.offsetUtf8 === bytes &&
          typeof f.text === "string" &&
          f.text,
        "invalid_fragment",
      );
      bytes += new TextEncoder().encode(f.text).length;
      check(bytes === f.nextOffsetUtf8 && bytes <= f.totalBytes, "invalid_fragment");
      text += f.text;
    }
    if (page.complete) {
      check(bytes === item.totalBytes && page.nextCursor == null, "invalid_fragment_length");
      const body: Entry = JSON.parse(text);
      check(
        valid(body, id.threadId) && key(body) === k && body.item.type !== "historyDeferred",
        "invalid_fragment_identity",
      );
      entry.item = body.item;
      this.fragments.delete(k);
    } else {
      check(page.nextCursor && !seen.has(page.nextCursor), "fragment_cursor_cycle");
      this.fragments.set(k, { text, bytes, seen, next: page.nextCursor });
    }
  }
}
