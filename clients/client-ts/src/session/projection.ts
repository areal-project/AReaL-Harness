import {
  applyPatch,
  check,
  sameStream,
  sanitize,
  type Identity,
  type Patch,
  type Snapshot,
} from "./conversation.ts";
import { History } from "./history.ts";
import { Submissions } from "./receipts.ts";

type Event = {
  event: string;
  identity: Identity;
  view: string;
  patch: Patch;
  error?: { code?: string };
};
type Delta = {
  subscriptionGeneration: number;
  sequence: number;
  structuralChange: boolean;
  rowOrder: string[];
  deletedRowKeys: string[];
  replacedRows: { rowKey: string; value: unknown }[];
  textSuffixes: { rowKey: string; suffix: string }[];
  approvals?: unknown[];
};

export class SessionProjection extends Submissions {
  freshness: "idle" | "fresh" | "stale" = "idle";
  private identity!: Identity;
  private snapshot!: Snapshot;
  private history!: History;
  private generation = 0;
  private committed = 0;
  private keys?: Set<string>;
  private pending: Delta[] = [];
  installSession(identity: string, access: string, snapshot: string) {
    const id: Identity = JSON.parse(identity),
      s: Snapshot = JSON.parse(snapshot);
    check(
      Number.isSafeInteger(id.sequence) &&
        id.sequence >= 0 &&
        [
          "threadId",
          "projectId",
          "connectionId",
          "subscriptionId",
          "gatewayGeneration",
          "serviceGeneration",
        ].every((k) => typeof id[k as keyof Identity] === "string"),
      "Invalid session identity",
    );
    this.history = new History(
      s,
      JSON.parse(access),
      this.history ? this.history.viewGeneration + 1 : 0,
    );
    this.identity = id;
    this.snapshot = s;
    this.freshness = "fresh";
    this.generation++;
    this.committed = id.sequence;
    this.keys = undefined;
    this.pending = [];
  }
  get snapshotJson() {
    return JSON.stringify(this.snapshot ? this.history.project(this.snapshot) : null);
  }
  sanitizedDisplay() {
    return JSON.stringify(this.snapshot ? sanitize(this.history.project(this.snapshot)) : null);
  }
  get historyStateJson() {
    if (!this.history) return "null";
    const { viewGeneration, snapshotId, nextCursor, complete, gap } = this.history;
    return JSON.stringify({
      viewGeneration,
      snapshotId,
      nextCursor,
      complete,
      gap,
      subscriptionGeneration: this.generation,
      sequence: this.identity.sequence,
    });
  }
  applyHistoryPage(page: string) {
    check(this.freshness === "fresh", "session_not_fresh");
    return JSON.stringify(this.history.prepend(this.identity, this.snapshot, JSON.parse(page)));
  }
  applyHistoryFragment(request: string, page: string) {
    check(this.freshness === "fresh", "stale_fragment");
    this.history.fragment(this.identity, JSON.parse(request), JSON.parse(page));
  }
  onTransportLost(reason: string) {
    this.markLost(reason);
    if (this.identity) this.freshness = "stale";
    return "[]";
  }
  private apply(e: Event) {
    const old = this.identity,
      id = e.identity;
    if (this.freshness !== "fresh" || !sameStream(old, id) || id.sequence <= old.sequence)
      return [];
    const { projectId, threadId } = old;
    const stale = (reason: string) => {
      this.freshness = "stale";
      this.pending = [];
      this.keys = undefined;
      this.generation++;
      return [{ kind: "resubscribeSession", projectId, threadId, reason }];
    };
    if (e.event === "session.invalidated") {
      const effects = stale("session_invalidated");
      return ["HISTORY_BUDGET_TOO_SMALL", "RESPONSE_TOO_LARGE"].includes(e.error?.code ?? "")
        ? []
        : effects;
    }
    if (
      e.event !== "session.updated" ||
      e.view !== "conversation" ||
      id.sequence !== old.sequence + 1
    )
      return stale("sequence_gap:" + old.sequence + "_to_" + id.sequence);
    try {
      const { patch } = e;
      const { snapshot, changed } = applyPatch(this.snapshot, patch);
      if (patch.order || patch.head || patch.turns.some((t) => t.order))
        this.history.advance(this.snapshot, snapshot);
      this.snapshot = snapshot;
      this.identity = id;
      return [{ kind: "itemsChanged", threadId, sequence: id.sequence, items: changed }];
    } catch {
      return stale("patch_apply_failed");
    }
  }
  applyEvent(raw: string) {
    return JSON.stringify(this.apply(JSON.parse(raw)));
  }
  private checkGeneration(generation: number) {
    check(this.freshness === "fresh" && generation === this.generation, "stale_commit_generation");
  }
  private baseline(generation: number, raw: string) {
    this.checkGeneration(generation);
    const rows: string[] = JSON.parse(raw),
      keys = new Set(rows);
    check(
      rows.length === keys.size && rows.every((k) => typeof k === "string" && k),
      "invalid_commit_baseline",
    );
    this.keys = keys;
  }
  installCommitRows(generation: number, raw: string) {
    check(!this.keys, "invalid_commit_baseline");
    this.baseline(generation, raw);
  }
  reconcileCommitRows(generation: number, raw: string) {
    check(
      this.keys && !this.pending.length && this.identity.sequence === this.committed,
      "unflushed_commits",
    );
    this.baseline(generation, raw);
  }
  private enqueue(d: Delta) {
    this.checkGeneration(d.subscriptionGeneration);
    check(
      d.sequence === this.committed + 1 && d.sequence <= this.identity.sequence,
      "unexpected_commit_sequence",
    );
    const keys = this.keys;
    check(keys, "missing_commit_baseline");
    const replaced = new Set(d.replacedRows.map((r) => r.rowKey));
    check(
      replaced.size === d.replacedRows.length &&
        !replaced.has("") &&
        d.textSuffixes.every((r) => keys.has(r.rowKey) && !replaced.has(r.rowKey)),
      "invalid_row_change",
    );
    if (d.structuralChange) {
      const order = new Set(d.rowOrder),
        deleted = new Set(d.deletedRowKeys);
      check(
        order.size === d.rowOrder.length &&
          deleted.size === d.deletedRowKeys.length &&
          d.deletedRowKeys.every((k) => keys.has(k) && !order.has(k)) &&
          [...keys].every((k) => order.has(k) || deleted.has(k)) &&
          [...replaced].every((k) => order.has(k)) &&
          d.rowOrder.every((k) => keys.has(k) || replaced.has(k)) &&
          d.textSuffixes.every((r) => !deleted.has(r.rowKey)),
        "invalid_row_order",
      );
      this.keys = order;
    } else
      check(
        !d.rowOrder.length && !d.deletedRowKeys.length && [...replaced].every((k) => keys.has(k)),
        "missing_structural_change",
      );
    this.pending.push(d);
    this.committed = d.sequence;
    return d.structuralChange || d.approvals || replaced.size ? this.pending.splice(0) : [];
  }
  enqueueCommit(raw: string) {
    return JSON.stringify(this.enqueue(JSON.parse(raw)));
  }
  flushCommits(generation: number) {
    this.checkGeneration(generation);
    return JSON.stringify(this.pending.splice(0));
  }
  private delta(old: Snapshot, patch: Patch, gap: boolean) {
    const changed = new Set(patch.turns.map((t) => t.id));
    const prior = new Map(old.thread.turns.map((t) => [t.id, t]));
    const structuralChange = gap || !!patch.order || [...changed].some((id) => !prior.has(id));
    const d: Delta = {
      subscriptionGeneration: this.generation,
      sequence: this.identity.sequence,
      structuralChange,
      rowOrder: [],
      deletedRowKeys: [],
      replacedRows: [],
      textSuffixes: [],
    };
    const { desktop } = this.snapshot.thread;
    if (patch.head && JSON.stringify(old.thread.desktop) !== JSON.stringify(desktop)) {
      d.approvals = desktop?.interactions ?? [];
      d.replacedRows.push({ rowKey: "desktop", value: desktop ?? null });
    }
    const append =
      !structuralChange &&
      patch.turns.every(
        (t) =>
          !t.order &&
          !t.head &&
          t.items.every(
            (e) => typeof e.textAppend === "string" && prior.get(t.id)?.items.at(-1)?.id === e.id,
          ),
      );
    if (append) {
      for (const t of patch.turns)
        for (const edit of t.items)
          d.textSuffixes.push({ rowKey: "t:" + t.id, suffix: edit.textAppend! });
    } else {
      const s =
        structuralChange || this.history.entries.some((e) => changed.has(e.sourceTurnId))
          ? this.history.project(this.snapshot)
          : this.snapshot;
      if (structuralChange) d.rowOrder.push("desktop");
      for (const value of s.thread.turns) {
        const rowKey = "t:" + value.id;
        if (structuralChange) d.rowOrder.push(rowKey);
        if (gap || changed.has(value.id) || (structuralChange && !this.keys?.has(rowKey)))
          d.replacedRows.push({ rowKey, value });
      }
      if (structuralChange) {
        const order = new Set(d.rowOrder);
        d.deletedRowKeys = [...(this.keys ?? [])].filter((k) => !order.has(k)).sort();
      }
    }
    return d;
  }
  applyStreamEvent(raw: string) {
    const e: Event = JSON.parse(raw),
      old = this.snapshot,
      previous = this.history.viewGeneration;
    const effects: unknown[] = this.apply(e);
    const accepted = effects.length > 0 && this.freshness === "fresh";
    const { gap, viewGeneration, snapshotId, nextCursor } = this.history;
    const refetch = gap && previous !== viewGeneration;
    const batch = accepted ? this.enqueue(this.delta(old, e.patch, refetch)) : [];
    if (refetch)
      effects.push({
        kind: "historyRefetchRequired",
        threadId: this.identity.threadId,
        viewGeneration,
        snapshotId,
        nextCursor,
      });
    return JSON.stringify({ effects, batch, accepted, history: JSON.parse(this.historyStateJson) });
  }
}
