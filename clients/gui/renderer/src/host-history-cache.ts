import type { SessionRead } from "@areal/client";
import type {
  Observation,
  ReadingWindow,
  HistoryPage,
  HistoryEntry,
  PageRecord,
  ReadingTarget,
} from "./host-services.js";
import { pageTopology } from "@areal/workbench/history-projection";
import { windowIdentity } from "./host-snapshot.js";

const historyPageLimit = 16,
  historyTopologyBytes = 64 * 1024;
export const encodedBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
function sameSubscription(previous: SessionRead, next: SessionRead) {
  return (
    previous.connectionId === next.connectionId &&
    previous.gatewayGeneration === next.gatewayGeneration &&
    previous.subscriptionId === next.subscriptionId &&
    previous.serviceGeneration === next.serviceGeneration &&
    previous.projectId === next.projectId &&
    previous.threadId === next.threadId
  );
}

function liveEntries({ thread }: Observation): HistoryEntry[] {
  return thread.turns.flatMap(({ items, ...turn }) =>
    items.map((item) => ({
      sourceThreadId: thread.id,
      sourceTurnId: turn.id,
      sourceTurnStatus: turn.status ?? "",
      sourceItemId: item.id,
      turn,
      item,
    })),
  );
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  if (leftKeys.length !== Object.keys(rightObj).length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(rightObj, key) && deepEqual(leftObj[key], rightObj[key]),
  );
}

function liveAdvance(owner: ReadingWindow, observation: Observation) {
  const previous = liveEntries(owner.observation);
  const next = liveEntries(observation);
  const first = next[0];
  const tail = previous.at(-1);
  if (!first || !tail) return;
  const matches = (a: HistoryEntry, b: HistoryEntry | undefined) =>
    a.sourceTurnId === b?.sourceTurnId && a.sourceItemId === b.sourceItemId;
  const active = owner.observation.thread.turns.some((turn) => turn.status === "inProgress");
  const start = previous.findIndex((entry) => matches(entry, first));
  if (
    start >= 0 &&
    (start > 0 ||
      next.length > previous.length ||
      (active &&
        // 仅当实时回合内容实际更新（例如进行中的工具就地完成）时视为连续推进；
        // 若仅 snapshotId 变化而回合内容未变，则属于真正的重新观察，应轮换 viewGeneration。
        !deepEqual(owner.observation.thread.turns, observation.thread.turns))) &&
    previous.slice(start).every((entry, index) => matches(entry, next[index]))
  )
    return { kind: "forward" as const, slid: previous.slice(0, start), first };
  const expanded = next.findIndex((entry) => matches(entry, previous[0]));
  const resident = (entry: HistoryEntry) =>
    owner.pages.some((page) => page.data.some((value) => matches(entry, value)));
  if (
    expanded > 0 &&
    previous.every((entry, index) => matches(entry, next[expanded + index])) &&
    (active || next.slice(0, expanded).every(resident))
  )
    return { kind: "backward" as const, slid: [], first };
  if (
    tail.sourceTurnId === first.sourceTurnId &&
    tail.sourceTurnStatus === "inProgress" &&
    first.sourceTurnStatus === "inProgress" &&
    observation.history?.nextCursor &&
    !previous.some((entry) => entry.sourceItemId === first.sourceItemId) &&
    !owner.pages.some((page) =>
      page.data.some((entry) => entry.sourceItemId === first.sourceItemId),
    )
  )
    return { kind: "disjoint" as const, slid: previous, first };
}

function rollLivePage(
  owner: ReadingWindow,
  data: HistoryEntry[],
  cursor: string,
  snapshotId: string,
  contiguous: boolean,
) {
  const newest = owner.pages.find((page) => page.pageId === owner.pageRecords[0]?.id);
  const pack =
    contiguous && newest?.rolled && encodedBytes(newest.data) + encodedBytes(data) <= 96 * 1024;
  const page: HistoryPage = {
    pageId: pack ? newest.pageId : crypto.randomUUID(),
    rolled: true,
    cursor,
    snapshotId,
    nextCursor: owner.nextCursor ?? null,
    complete: owner.complete,
    data: pack ? [...newest.data, ...data] : data,
  };
  const record = { id: page.pageId, cursor, snapshotId, items: pageTopology(page.data) };
  if (pack) owner.pageRecords[0] = record;
  else owner.pageRecords.unshift(record);
  const pages = [...owner.pages.filter((old) => old.pageId !== page.pageId), page];
  if (
    fitPages(owner, pages, owner.stalePages.length, owner.pageRecords, page.pageId, {
      preferPinned: true,
    })
  )
    owner.pages = pages;
  owner.pageRecords = trimTopology(owner, owner.pageRecords, owner.pages, page.pageId);
}

export function refreshReadingWindow(
  cached: ReadingWindow | undefined,
  session: SessionRead,
  observation: Observation,
  { forceReset = false } = {},
): ReadingWindow {
  const identity = windowIdentity(observation);
  if (!forceReset && cached?.identity === identity) {
    if (cached.session.subscriptionId !== session.subscriptionId)
      cached.viewGeneration = crypto.randomUUID();
    cached.session = session;
    cached.observation = observation;
    cached.expires = undefined;
    return cached;
  }
  const sameOwner = cached && sameSubscription(cached.session, session);
  const advance = sameOwner && !forceReset && liveAdvance(cached, observation);
  if (advance) {
    const history = observation.history;
    if (advance.kind === "backward" && history?.complete) {
      cached.pages = [];
      cached.stalePages = [];
      cached.pageRecords = [];
      cached.nextCursor = undefined;
      cached.nextCursorSnapshotId = undefined;
      cached.complete = true;
    } else if (advance.slid.length && history?.nextCursor) {
      const disjoint = advance.kind === "disjoint";
      rollLivePage(cached, advance.slid, history.nextCursor, history.snapshotId, !disjoint);
      if (disjoint)
        cached.pageRecords.unshift({
          id: crypto.randomUUID(),
          cursor: history.nextCursor,
          snapshotId: history.snapshotId,
          afterItemId: advance.slid.at(-1)?.sourceItemId,
          disjoint: true,
          items: [],
        });
    } else if (!cached.pages.length && !cached.pageRecords.length && !cached.stalePages.length) {
      cached.nextCursor = history?.nextCursor ?? undefined;
      cached.nextCursorSnapshotId = history?.snapshotId;
      cached.complete = history?.complete ?? true;
    }
    cached.session = session;
    cached.observation = observation;
    cached.identity = identity;
    cached.expires = undefined;
    cached.baselineFirstItemId = advance.first.sourceItemId;
    pruneItems(cached);
    return cached;
  }
  const older = cached
    ? trimStalePages(cached, [
        ...cached.stalePages,
        ...[...cached.pages].sort(
          (a, b) =>
            cached.pageRecords.findIndex((record) => record.id === b.pageId) -
            cached.pageRecords.findIndex((record) => record.id === a.pageId),
        ),
      ])
    : [];
  const items: ReadingWindow["items"] = new Map();
  if (sameOwner && cached.items.size) {
    // 新轮次会更换分页游标；同一订阅中仍由新快照确认的完整正文不必再次读取。
    for (const turn of observation.thread.turns) {
      for (const item of turn.items) {
        const saved = cached.items.get(item.id);
        if (
          item.type === "historyDeferred" &&
          saved &&
          saved.version === item.version &&
          saved.bytes === item.totalBytes &&
          saved.entry.sourceThreadId === observation.thread.id &&
          saved.entry.sourceTurnId === turn.id &&
          saved.entry.sourceItemId === item.id
        )
          items.set(item.id, saved);
      }
    }
  }
  return {
    session,
    observation,
    identity,
    viewGeneration: crypto.randomUUID(),
    pages: [],
    stalePages: older,
    pageRecords: [],
    targets: new Map(cached?.targets),
    items,
    loading: new Map(),
    nextCursor: observation.history?.nextCursor ?? undefined,
    nextCursorSnapshotId: observation.history?.snapshotId,
    complete: observation.history?.complete ?? true,
    baselineFirstItemId: observation.thread.turns.flatMap((turn) => turn.items)[0]?.id,
  };
}
export function pinnedPage(readingWindow: ReadingWindow, page: HistoryPage) {
  return [...readingWindow.targets.values()].some(
    ({ anchor }) =>
      anchor &&
      page.data.some(
        (entry) => entry.sourceTurnId === anchor.turnId && entry.sourceItemId === anchor.itemId,
      ),
  );
}
export function trimStalePages(owner: ReadingWindow, pages: HistoryPage[]) {
  const oldest = pages.findIndex((page) => pinnedPage(owner, page));
  return oldest < 0 ? [] : pages.slice(oldest, oldest + historyPageLimit);
}
export function retainTarget(
  owner: ReadingWindow,
  viewId: string,
  revision: number,
  anchor: ReadingTarget["anchor"],
) {
  const previous = owner.targets.get(viewId);
  if (
    previous &&
    (revision < previous.revision ||
      (revision === previous.revision &&
        JSON.stringify(anchor) !== JSON.stringify(previous.anchor)))
  )
    return undefined;
  if (previous?.revision === revision) return previous;
  const intent = { revision, anchor };
  owner.targets.set(viewId, intent);
  return intent;
}
export function cacheHistoryPages(
  owner: ReadingWindow,
  input: HistoryPage[],
  startCursor?: string,
  scanned = input,
) {
  const records = [...owner.pageRecords];
  const loaded = new Map<string, HistoryPage>();
  for (const page of scanned) {
    let index = records.findIndex((record) => record.id === page.pageId);
    if (index < 0)
      index = records.findIndex(
        (record) =>
          record.cursor === page.cursor &&
          record.snapshotId === page.snapshotId &&
          !owner.pages.some((resident) => resident.pageId === record.id && resident.rolled),
      );
    const previous = records[index];
    const afterItemId = previous?.afterItemId;
    const boundary = afterItemId
      ? page.data.findIndex((entry) => entry.sourceItemId === afterItemId)
      : -1;
    const data = boundary >= 0 ? page.data.slice(boundary + 1) : page.data;
    const record = {
      id: previous?.id ?? page.pageId,
      cursor: page.cursor,
      snapshotId: page.snapshotId,
      items: pageTopology(data),
      afterItemId,
    };
    loaded.set(page.pageId, { ...page, pageId: record.id, data });
    if (index < 0) records.push(record);
    else records[index] = record;
    // 跳过的实时增量可能跨越多页；直到重新接上旧尾项前，保留中间的下一段缺口。
    if (
      afterItemId &&
      boundary < 0 &&
      !page.complete &&
      page.nextCursor &&
      records[index + 1]?.cursor !== page.nextCursor
    ) {
      records.splice(index + 1, 0, {
        id: crypto.randomUUID(),
        cursor: page.nextCursor,
        snapshotId: page.snapshotId,
        afterItemId,
        ...(previous?.disjoint ? { disjoint: true } : {}),
        items: [],
      });
    }
  }
  const incoming = input.map((page) => loaded.get(page.pageId) ?? page);
  const replaced = new Set(
    incoming.flatMap((page) => page.data.map((entry) => entry.sourceItemId)),
  );
  const stale = trimStalePages(
    owner,
    owner.stalePages
      .map((page) => ({
        ...page,
        data: page.data.filter((entry) => !replaced.has(entry.sourceItemId)),
      }))
      .filter((page) => page.data.length),
  );
  const pages = [
    ...owner.pages.filter((page) => !incoming.some((next) => next.pageId === page.pageId)),
    ...incoming,
  ];
  const target = incoming.at(-1)?.pageId;
  if (!fitPages(owner, pages, stale.length, records, target)) return false;
  owner.pageRecords = trimTopology(owner, records, pages, target);
  owner.pages = pages;
  owner.stalePages = stale;
  pruneItems(owner);
  if (
    owner.nextCursor !== undefined &&
    (owner.nextCursor === startCursor ||
      scanned.some((page) => page.cursor === owner.nextCursor)) &&
    (owner.nextCursorSnapshotId === undefined ||
      owner.nextCursorSnapshotId === scanned[0]?.snapshotId)
  ) {
    const last = scanned.at(-1);
    if (last) {
      owner.nextCursor = last.nextCursor ?? undefined;
      owner.nextCursorSnapshotId = last.nextCursor ? last.snapshotId : undefined;
      owner.complete = last.complete;
    }
  }
  return true;
}

function fitPages(
  owner: ReadingWindow,
  pages: HistoryPage[],
  staleCount: number,
  records: PageRecord[],
  target?: string,
  { preferPinned = false } = {},
) {
  const position = (id: string) => records.findIndex((record) => record.id === id);
  const targetIndex = target ? position(target) : -1;
  const pinnedPositions = preferPinned
    ? pages.filter((page) => pinnedPage(owner, page)).map((page) => position(page.pageId))
    : [];
  const distanceFromFocus = (id: string) => {
    const pos = position(id);
    if (pinnedPositions.length) {
      return Math.min(...pinnedPositions.map((anchorPos) => Math.abs(pos - anchorPos)));
    }
    return Math.abs(pos - targetIndex);
  };
  const protectedTurns = new Set<string>();
  for (const page of pages) {
    if (page.pageId === target || pinnedPage(owner, page)) {
      for (const entry of page.data) {
        if (typeof entry.sourceTurnId === "string" && entry.sourceTurnId)
          protectedTurns.add(entry.sourceTurnId);
      }
    }
  }
  const sharesProtectedTurn = (page: HistoryPage) =>
    page.data.some((entry) => protectedTurns.has(entry.sourceTurnId));
  while (pages.length + staleCount > historyPageLimit) {
    // 优先驱逐不涉及当前加载/锚定轮次的远端页；后台滚动落页且读者锚定在旧页时，优先远离读者锚点驱逐，避免在视口正下方掏洞。
    const victim = pages
      .filter((page) => page.pageId !== target && !pinnedPage(owner, page))
      .sort(
        (a, b) =>
          Number(sharesProtectedTurn(a)) - Number(sharesProtectedTurn(b)) ||
          distanceFromFocus(b.pageId) - distanceFromFocus(a.pageId),
      )[0];
    if (!victim) return false;
    pages.splice(pages.indexOf(victim), 1);
  }
  return true;
}

function trimTopology(
  owner: ReadingWindow,
  records: PageRecord[],
  pages: HistoryPage[],
  target?: string,
) {
  const positions = new Map(records.map((record, index) => [record.id, index]));
  const position = (id: string) => positions.get(id) ?? -1;
  const targetIndex = target ? position(target) : -1;
  const resident = new Set(pages.map((page) => page.pageId));
  const pinned = new Set(
    pages.filter((page) => pinnedPage(owner, page)).map((page) => page.pageId),
  );
  let bytes = 2;
  const topology = new Set<string>();
  for (const record of [...records].sort(
    (a, b) =>
      Number(pinned.has(b.id)) - Number(pinned.has(a.id)) ||
      Number(resident.has(b.id)) - Number(resident.has(a.id)) ||
      Math.abs(position(a.id) - targetIndex) - Math.abs(position(b.id) - targetIndex),
  )) {
    const size = encodedBytes({ id: record.id, items: record.items }) + 1;
    if (record.items.length && bytes + size <= historyTopologyBytes) {
      bytes += size;
      topology.add(record.id);
    }
  }
  return records.map((record) => (topology.has(record.id) ? record : { ...record, items: [] }));
}

function pruneItems(owner: ReadingWindow) {
  if (!owner.items.size) return;
  const shown = new Set([
    ...owner.observation.thread.turns.flatMap((turn) => turn.items).map((item) => item.id),
    ...[...owner.pages, ...owner.stalePages].flatMap((page) =>
      page.data.map((entry) => entry.sourceItemId),
    ),
  ]);
  for (const id of owner.items.keys()) if (!shown.has(id)) owner.items.delete(id);
}
