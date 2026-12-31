type Subscription = {
  connectionId: string;
  gatewayGeneration: string;
  subscriptionId: string;
  sequence: number;
};
type Row = Record<string, unknown>;
type View = { projects: Row[]; navigation: Row[] };
type Delta = { upsert: Row[]; remove: string[] };
function keyed(rows: Row[], key: string) {
  const byId = new Map<string, Row>();
  for (const row of rows) {
    const id = row[key];
    if (typeof id !== "string" || !id || byId.has(id)) throw Error("Invalid shell " + key);
    byId.set(id, row);
  }
  return byId;
}
function merge(rows: Row[], delta: Delta, key: string) {
  const next = keyed(rows, key);
  for (const id of delta.remove) next.delete(id);
  for (const [id, row] of keyed(delta.upsert, key)) next.set(id, row);
  return [...next.values()];
}
export class ShellProjection {
  private identity?: Subscription;
  private stale = false;
  view?: View;
  installShellSnapshot(raw: string, snapshot: string) {
    const { projects, navigation } = JSON.parse(snapshot);
    keyed(projects, "projectId");
    keyed(navigation, "sourceId");
    this.identity = JSON.parse(raw);
    this.view = { projects, navigation };
    this.stale = false;
  }
  applyShellDelta(raw: string, delta: string) {
    const id: Subscription = JSON.parse(raw),
      old = this.identity;
    if (
      !old ||
      !this.view ||
      id.connectionId !== old.connectionId ||
      id.gatewayGeneration !== old.gatewayGeneration ||
      id.subscriptionId !== old.subscriptionId
    )
      throw Error("stale or foreign shell stream identity");
    if (this.stale || id.sequence <= old.sequence) return false;
    this.stale = true;
    if (id.sequence !== old.sequence + 1) throw Error("Shell sequence gap");
    const { projects, navigation } = JSON.parse(delta);
    this.view = {
      projects: merge(this.view.projects, projects, "projectId"),
      navigation: merge(this.view.navigation, navigation, "sourceId"),
    };
    this.identity = id;
    this.stale = false;
    return true;
  }
  get shellProjectsJson() {
    return JSON.stringify(this.view?.projects ?? []);
  }
}

type SidebarRow = {
  owner: { id: string };
  summary: { id: string };
  attention?: boolean;
  running?: boolean;
  failed?: boolean;
};
export function sidebarPage(rows: SidebarRow[], limit = Infinity) {
  const indices = rows.flatMap((r, i) =>
    i < limit || r.attention || r.running || r.failed ? [i] : [],
  );
  return { indices, hiddenCount: rows.length - indices.length };
}
export function sidebarMove(rows: SidebarRow[], index: number, limit = Infinity) {
  const key = (r?: SidebarRow) => (r ? r.owner.id + ":" + r.summary.id : null);
  if (!rows[index]) return { errorCode: "invalidIndex" };
  return {
    moveUpBefore: key(rows[index - 1]),
    moveDownBefore: key(rows[index + 2]),
    ...(index > 0 && index >= limit ? { moveUpExpandTo: index + 1 } : {}),
    ...(index + 1 < rows.length && index + 1 >= limit ? { moveDownExpandTo: index + 2 } : {}),
  };
}
type SearchRow = {
  archived: boolean;
  normalizedSearch: string;
  updatedAt: number;
  activityRank: number;
  createdAt: number;
  idTieRank: number;
};
export function sidebarSearch(rows: SearchRow[], archived: boolean, needle: string) {
  return rows
    .flatMap((r, i) => (r.archived === archived && r.normalizedSearch.includes(needle) ? [i] : []))
    .sort((i, j) => {
      const a = rows[i],
        b = rows[j];
      return (
        b.updatedAt - a.updatedAt ||
        a.activityRank - b.activityRank ||
        b.createdAt - a.createdAt ||
        a.idTieRank - b.idTieRank
      );
    });
}

type FindRow = { turnId: string; itemId: string; text: string; revision: number };
export class ThreadIndex {
  private rows: { rowKey: string; text: string; revision: number }[] = [];
  private complete = false;
  replaceFindRows(thread: string, raw: string, complete: boolean) {
    this.rows = (JSON.parse(raw) as FindRow[]).map(({ turnId, itemId, text, revision }) => ({
      rowKey: JSON.stringify([thread, turnId, itemId]),
      text,
      revision,
    }));
    this.complete = complete;
  }
  isCurrentHit(key: string, revision: number) {
    return (
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      this.rows.some((r) => r.rowKey === key && r.revision === revision)
    );
  }
  findInThread(needle: string) {
    const hits = [];
    if (needle)
      for (const { text, revision, rowKey } of this.rows) {
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length))
          hits.push({ rowKey, revision, startUtf16: i, endUtf16: i + needle.length });
      }
    return JSON.stringify({ hits, unloadedHistory: !this.complete });
  }
}
