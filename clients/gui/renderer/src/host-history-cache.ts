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

function sameSemanticValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameSemanticValue(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!sameSemanticValue(left[key], right[key])) return false;
  }
  return true;
}

function sameSemanticItem(
  a: Observation["thread"]["turns"][number]["items"][number],
  b: Observation["thread"]["turns"][number]["items"][number],
): boolean {
  if (a === b) return true;
  if (a.type === "historyDeferred" && b.type === "historyDeferred") {
    // 快照轮换时 Core 会为延迟项现签新的 ephemeral cursor；比较内容进展时排除 cursor，但保留 version/totalBytes/preview 等实质字段。
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const leftKeys = Object.keys(left).filter((key) => key !== "cursor" && left[key] !== undefined);
    const rightKeys = Object.keys(right).filter(
      (key) => key !== "cursor" && right[key] !== undefined,
    );
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      if (!sameSemanticValue(left[key], right[key])) return false;
    }
    return true;
  }
  return sameSemanticValue(a, b);
}

function sameSemanticTurns(
  previous: Observation["thread"]["turns"],
  next: Observation["thread"]["turns"],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    const prevTurn = previous[i];
    const nextTurn = next[i];
    if (prevTurn === nextTurn) continue;
    const prevRecord = prevTurn as Record<string, unknown>;
    const nextRecord = nextTurn as Record<string, unknown>;
    const prevKeys = Object.keys(prevRecord).filter(
      (key) => key !== "items" && prevRecord[key] !== undefined,
    );
    const nextKeys = Object.keys(nextRecord).filter(
      (key) => key !== "items" && nextRecord[key] !== undefined,
    );
    if (prevKeys.length !== nextKeys.length) return false;
    for (const key of prevKeys) {
      if (!Object.prototype.hasOwnProperty.call(nextRecord, key)) return false;
      if (!sameSemanticValue(prevRecord[key], nextRecord[key])) return false;
    }
    if (prevTurn.items.length !== nextTurn.items.length) return false;
    for (let j = 0; j < prevTurn.items.length; j += 1) {
      if (!sameSemanticItem(prevTurn.items[j], nextTurn.items[j])) return false;
    }
  }
  return true;
}

function isMetadataOnlyReplacement(previous: Observation, next: Observation): boolean {
  return (
    previous.history?.snapshotId !== next.history?.snapshotId &&
    sameSemanticTurns(previous.thread.turns, next.thread.turns)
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
  if (start >= 0 && previous.slice(start).every((entry, index) => matches(entry, next[index]))) {
    const sameOrderedLiveIds = start === 0 && next.length === previous.length;
    if (sameOrderedLiveIds) {
      // 仅在“同订阅、相同有序实时条目 ID”的歧义分支上区分纯元数据替换与实时进展：
      // 快照 ID 变化且轮次/条目语义内容与状态未变时，不视为进展（返回 undefined 以轮换 viewGeneration 并重绑游标），
      // 且不依赖 wire nextCursor 相等性作为进展或非进展依据。
      if (active && !isMetadataOnlyReplacement(owner.observation, observation)) {
        return { kind: "forward" as const, slid: [], first };
      }
      return;
    }
    return { kind: "forward" as const, slid: previous.slice(0, start), first };
  }
  const expanded = next.findIndex((entry) => matches(entry, previous[0]));
  const resident = (entry: HistoryEntry) =>
    owner.pages.some((page) => page.data.some((value) => matches(entry, value)));
  if (
    expanded > 0 &&
    previous.every((entry, index) => matches(entry, next[expanded + index])) &&
    (active || next.slice(0, expanded).every(resident))
  )
    return { kind: "backward" as const, slid: [], reentered: next.slice(0, expanded), first };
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

function trimRolledOverlap(owner: ReadingWindow, reentered: HistoryEntry[]) {
  if (!reentered.length || (!owner.pages.length && !owner.pageRecords.length)) return;
  const reenteredIds = new Set(reentered.map((entry) => entry.sourceItemId));
  const pagesById = new Map(owner.pages.map((page) => [page.pageId, page]));
  const droppedIds = new Set<string>();
  let pagesChanged = false;
  const nextPages: HistoryPage[] = [];
  for (const page of owner.pages) {
    if (!page.rolled) {
      nextPages.push(page);
      continue;
    }
    const nextData = page.data.filter((entry) => !reenteredIds.has(entry.sourceItemId));
    if (page.data.length > 0 && nextData.length === 0) {
      droppedIds.add(page.pageId);
      pagesChanged = true;
      continue;
    }
    if (nextData.length !== page.data.length) {
      pagesChanged = true;
      nextPages.push({ ...page, data: nextData });
    } else {
      nextPages.push(page);
    }
  }
  let recordsChanged = false;
  const nextRecords: PageRecord[] = [];
  for (const record of owner.pageRecords) {
    if (droppedIds.has(record.id)) {
      recordsChanged = true;
      continue;
    }
    const page = pagesById.get(record.id);
    // 已从 Core 回读的非滚出驻留页保持完整，避免破坏其页边界与锚点。
    if (page && !page.rolled) {
      nextRecords.push(record);
      continue;
    }
    if (record.items.length > 0) {
      const nextItems = record.items.filter((item) => !reenteredIds.has(item.itemId));
      if (nextItems.length === 0) {
        recordsChanged = true;
        continue;
      }
      if (nextItems.length !== record.items.length) {
        recordsChanged = true;
        nextRecords.push({ ...record, items: nextItems });
      } else {
        nextRecords.push(record);
      }
      continue;
    }
    nextRecords.push(record);
  }
  if (pagesChanged) owner.pages = nextPages;
  if (recordsChanged) owner.pageRecords = nextRecords;
}

function rollLivePage(
  owner: ReadingWindow,
  data: HistoryEntry[],
  cursor: string,
  snapshotId: string,
  contiguous: boolean,
) {
  // 防止实时窗口先回扩再前滑时，把已在驻留页或页记录里的条目再次压入新滚出页。
  const existingIds = new Set<string>();
  for (const page of owner.pages) {
    for (const entry of page.data) existingIds.add(entry.sourceItemId);
  }
  for (const record of owner.pageRecords) {
    for (const item of record.items) existingIds.add(item.itemId);
  }
  const fresh: HistoryEntry[] = [];
  for (const entry of data) {
    if (existingIds.has(entry.sourceItemId)) continue;
    existingIds.add(entry.sourceItemId);
    fresh.push(entry);
  }
  if (!fresh.length) return;
  const newest = owner.pages.find((page) => page.pageId === owner.pageRecords[0]?.id);
  const pack =
    contiguous && newest?.rolled && encodedBytes(newest.data) + encodedBytes(fresh) <= 96 * 1024;
  const page: HistoryPage = {
    pageId: pack ? newest.pageId : crypto.randomUUID(),
    rolled: true,
    cursor,
    snapshotId,
    nextCursor: owner.nextCursor ?? null,
    complete: owner.complete,
    data: pack ? [...newest.data, ...fresh] : fresh,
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
    } else if (advance.kind === "backward") {
      trimRolledOverlap(cached, advance.reentered);
      if (!cached.pages.length && !cached.pageRecords.length && !cached.stalePages.length) {
        cached.nextCursor = history?.nextCursor ?? undefined;
        cached.nextCursorSnapshotId = history?.snapshotId;
        cached.complete = history?.complete ?? true;
      }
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
  let completeRecordId: string | undefined;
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
    // 仅在未被 afterItemId 截断且 page.complete=true 时，该页才代表已经覆盖至会话历史起点。
    if (boundary < 0 && page.complete) completeRecordId = record.id;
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
  const loadedPages = [...loaded.values()];
  const incomingIds = new Set(incoming.map((page) => page.pageId));
  const updatedRecordIds = new Set([...loadedPages.map((page) => page.pageId), ...incomingIds]);
  const replaced = new Set(
    [...loadedPages, ...incoming].flatMap((page) => page.data.map((entry) => entry.sourceItemId)),
  );
  const prunedRecordIds = new Set<string>();
  const completeIndex = completeRecordId
    ? records.findIndex((record) => record.id === completeRecordId)
    : -1;
  if (completeIndex >= 0) {
    for (let j = completeIndex + 1; j < records.length; j += 1) {
      if (!updatedRecordIds.has(records[j].id)) prunedRecordIds.add(records[j].id);
    }
  }
  const existingPagesById = new Map(owner.pages.map((page) => [page.pageId, page]));
  const nextRecords: PageRecord[] = [];
  const reconciledPagesById = new Map<string, HistoryPage>();
  const droppedRecordIds = new Set<string>(prunedRecordIds);
  for (const record of records) {
    if (prunedRecordIds.has(record.id)) continue;
    if (updatedRecordIds.has(record.id)) {
      nextRecords.push(record);
      continue;
    }
    const existingPage = existingPagesById.get(record.id);
    if (existingPage) {
      const nextData =
        replaced.size > 0
          ? existingPage.data.filter((entry) => !replaced.has(entry.sourceItemId))
          : existingPage.data;
      if (existingPage.data.length > 0 && nextData.length === 0) {
        droppedRecordIds.add(record.id);
        continue;
      }
      const nextItems =
        replaced.size > 0 && record.items.length > 0
          ? record.items.filter((item) => !replaced.has(item.itemId))
          : record.items;
      reconciledPagesById.set(
        record.id,
        nextData.length === existingPage.data.length
          ? existingPage
          : { ...existingPage, data: nextData },
      );
      nextRecords.push(
        nextItems.length === record.items.length ? record : { ...record, items: nextItems },
      );
      continue;
    }
    if (replaced.size > 0 && record.items.length > 0) {
      const nextItems = record.items.filter((item) => !replaced.has(item.itemId));
      if (nextItems.length === 0) {
        droppedRecordIds.add(record.id);
        continue;
      }
      nextRecords.push(
        nextItems.length === record.items.length ? record : { ...record, items: nextItems },
      );
      continue;
    }
    nextRecords.push(record);
  }
  const stale = trimStalePages(
    owner,
    owner.stalePages
      .map((page) => ({
        ...page,
        data: page.data.filter((entry) => !replaced.has(entry.sourceItemId)),
      }))
      .filter((page) => page.data.length),
  );
  const pages: HistoryPage[] = [];
  for (const page of owner.pages) {
    if (incomingIds.has(page.pageId) || droppedRecordIds.has(page.pageId)) continue;
    const reconciled = reconciledPagesById.get(page.pageId);
    if (reconciled) {
      pages.push(reconciled);
      continue;
    }
    const nextData =
      replaced.size > 0
        ? page.data.filter((entry) => !replaced.has(entry.sourceItemId))
        : page.data;
    if (page.data.length === 0 || nextData.length > 0) {
      pages.push(nextData.length === page.data.length ? page : { ...page, data: nextData });
    }
  }
  pages.push(...incoming);
  const target = incoming.at(-1)?.pageId;
  if (!fitPages(owner, pages, stale.length, nextRecords, target)) return false;
  owner.pageRecords = trimTopology(owner, nextRecords, pages, target);
  owner.pages = pages;
  owner.stalePages = stale;
  pruneItems(owner);
  if (completeIndex >= 0) {
    owner.nextCursor = undefined;
    owner.nextCursorSnapshotId = undefined;
    owner.complete = true;
  } else if (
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
