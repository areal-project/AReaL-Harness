import { describe, expect, it } from "vite-plus/test";
import { withHistoryTopology } from "./conversationTurns.js";
import { cacheHistoryPages, refreshReadingWindow } from "./host-history-cache.js";
import { projectReadingWindow } from "./host-snapshot.js";
import type { HistoryEntry, HistoryPage, Observation, ReadingWindow } from "./host-services.js";

const baseSession = {
  connectionId: "conn-1",
  gatewayGeneration: "gw-1",
  subscriptionId: "sub-1",
  serviceGeneration: "svc-1",
  projectId: "proj-1",
  threadId: "thread-1",
};

function makeItem(index: number) {
  if (index === 0) {
    return {
      id: "user-0",
      type: "userMessage",
      createdAt: 1796797685,
      content: [{ type: "text", text: `build everything ${"x".repeat(4000)}` }],
    };
  }
  return {
    id: `tool-${index}`,
    type: "dynamicToolCall",
    tool: index % 2 === 0 ? "read_file" : "run_command",
    status: "completed",
    success: true,
    // 单条约 15 KiB，4 条一组约 60 KiB，连续滚出超过 16 页时会稳定触发 fitPages 驱逐最旧页。
    contentItems: [{ type: "text", text: "y".repeat(15000) }],
  };
}

function makeTurn(items: ReturnType<typeof makeItem>[]) {
  return {
    id: "turn-1",
    status: "inProgress",
    startedAt: 1796797685,
    items,
  };
}

function makeEntry(item: ReturnType<typeof makeItem>): HistoryEntry {
  return {
    sourceThreadId: "thread-1",
    sourceTurnId: "turn-1",
    sourceTurnStatus: "inProgress",
    sourceItemId: item.id,
    turn: { id: "turn-1", status: "inProgress", startedAt: 1796797685 },
    item,
  } as unknown as HistoryEntry;
}

function assertNoDuplicateCacheItems(win: ReadingWindow) {
  const pageItemIds = win.pages.flatMap((page) => page.data.map((entry) => entry.sourceItemId));
  expect(new Set(pageItemIds).size).toBe(pageItemIds.length);
  const recordItemIds = win.pageRecords.flatMap((record) =>
    record.items.map((item) => item.itemId),
  );
  expect(new Set(recordItemIds).size).toBe(recordItemIds.length);
}

describe("host-history-cache overlap reconciliation", () => {
  it("strips overlapping items and prunes strictly older records when reloading an evicted rolled page spanning back to userMessage", () => {
    const allItems = Array.from({ length: 80 }, (_, i) => makeItem(i));
    let win: ReadingWindow | undefined;
    const windowSize = 8;
    for (let start = 0; start <= 72; start += 4) {
      const obs = {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(start, start + windowSize))] },
        history: {
          snapshotId: `snap-${start}`,
          nextCursor: start > 0 ? `cur-before-${start}` : null,
          complete: start === 0,
        },
      } as unknown as Observation;
      win = refreshReadingWindow(win, { ...baseSession, sequence: start + 1 } as never, obs);
    }
    expect(win).toBeDefined();
    const readingWindow = win!;
    const evicted = readingWindow.pageRecords.filter(
      (record) => !readingWindow.pages.some((page) => page.pageId === record.id),
    );
    expect(evicted.length).toBeGreaterThanOrEqual(2);

    // 回读最新一条被驱逐的滚出记录，但 Core 返回完整 128 KiB 历史页（跨越更早的滚出记录直达 user-0，complete=true）。
    const targetRecord = evicted[0];
    const beforeIndex = Number(targetRecord.cursor.replace("cur-before-", ""));
    const page: HistoryPage = {
      pageId: targetRecord.id,
      cursor: targetRecord.cursor,
      snapshotId: targetRecord.snapshotId ?? "snap-reload",
      nextCursor: null,
      complete: true,
      data: allItems.slice(0, beforeIndex).map(makeEntry),
    };
    expect(cacheHistoryPages(readingWindow, [page], targetRecord.cursor)).toBe(true);

    assertNoDuplicateCacheItems(readingWindow);
    // complete=true 已覆盖到历史起点，严格更旧的被驱逐记录应全部裁剪。
    const reloadedIndex = readingWindow.pageRecords.findIndex(
      (record) => record.id === targetRecord.id,
    );
    expect(reloadedIndex).toBe(readingWindow.pageRecords.length - 1);
    expect(readingWindow.complete).toBe(true);
    expect(readingWindow.nextCursor).toBeUndefined();

    const projected = projectReadingWindow(
      readingWindow.observation.thread,
      readingWindow,
      "fresh",
    );
    const [mergedTurn] = withHistoryTopology(projected);
    const nonOmitted = mergedTurn.items.filter(
      (item: { historyOmitted?: boolean }) => !item.historyOmitted,
    );
    const allRenderedIds = mergedTurn.items.map((item: { id: string }) => item.id);
    expect(new Set(allRenderedIds).size).toBe(allRenderedIds.length);
    expect(nonOmitted.filter((item: { type: string }) => item.type === "userMessage")).toHaveLength(
      1,
    );
    expect(nonOmitted[0].id).toBe("user-0");
  });

  it("strips partially superseded older records while preserving uncovered older items when complete is false", () => {
    const allItems = Array.from({ length: 84 }, (_, i) => makeItem(i));
    let win: ReadingWindow | undefined;
    for (let start = 0; start <= 76; start += 4) {
      const obs = {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(start, start + 8))] },
        history: {
          snapshotId: `snap-${start}`,
          nextCursor: start > 0 ? `cur-before-${start}` : null,
          complete: start === 0,
        },
      } as unknown as Observation;
      win = refreshReadingWindow(win, { ...baseSession, sequence: start + 1 } as never, obs);
    }
    const readingWindow = win!;
    const evicted = readingWindow.pageRecords.filter(
      (record) => !readingWindow.pages.some((page) => page.pageId === record.id),
    );
    expect(evicted.length).toBeGreaterThanOrEqual(3);

    // 回读最新一条被驱逐记录，但 Core 仅覆盖到索引 2（complete=false），部分重叠最旧记录（0..3）。
    const targetRecord = evicted[0];
    const beforeIndex = Number(targetRecord.cursor.replace("cur-before-", ""));
    const partialPage: HistoryPage = {
      pageId: targetRecord.id,
      cursor: targetRecord.cursor,
      snapshotId: targetRecord.snapshotId ?? "snap-reload",
      nextCursor: "cur-before-2",
      complete: false,
      data: allItems.slice(2, beforeIndex).map(makeEntry),
    };
    expect(cacheHistoryPages(readingWindow, [partialPage], targetRecord.cursor)).toBe(true);

    assertNoDuplicateCacheItems(readingWindow);
    // 最旧的 0..1 仍保留在最旧记录中等待继续向上回读，完全被覆盖的中间记录已清除。
    const oldestRecord = readingWindow.pageRecords.at(-1)!;
    expect(oldestRecord.items.map((item) => item.itemId)).toEqual(["user-0", "tool-1"]);

    // 继续回读最旧记录（返回 0..3，complete=true）：应从相邻页剥离 2..3，确保全窗口无重复且完整。
    const oldestPage: HistoryPage = {
      pageId: oldestRecord.id,
      cursor: oldestRecord.cursor,
      snapshotId: oldestRecord.snapshotId ?? "snap-oldest",
      nextCursor: null,
      complete: true,
      data: allItems.slice(0, 4).map(makeEntry),
    };
    expect(cacheHistoryPages(readingWindow, [oldestPage], oldestRecord.cursor)).toBe(true);
    assertNoDuplicateCacheItems(readingWindow);
    const projected = projectReadingWindow(
      readingWindow.observation.thread,
      readingWindow,
      "fresh",
    );
    const [mergedTurn] = withHistoryTopology(projected);
    const ids = mergedTurn.items.map((item: { id: string }) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id: string) => id === "user-0")).toHaveLength(1);
  });

  it("does not duplicate rolled items across live forward -> backward (complete=false) -> forward slides", () => {
    const allItems = Array.from({ length: 30 }, (_, i) => makeItem(i));
    let win: ReadingWindow | undefined;
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 1 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(0, 10))] },
        history: { snapshotId: "s0", nextCursor: null, complete: true },
      } as unknown as Observation,
    );
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 2 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(6, 16))] },
        history: { snapshotId: "s1", nextCursor: "cur-6", complete: false },
      } as unknown as Observation,
    );
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 3 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(12, 22))] },
        history: { snapshotId: "s2", nextCursor: "cur-12", complete: false },
      } as unknown as Observation,
    );
    // 实时窗口向后扩展到 4..22，但 complete 仍为 false（0..3 仍在更早历史里）。
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 4 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(4, 22))] },
        history: { snapshotId: "s3", nextCursor: "cur-4", complete: false },
      } as unknown as Observation,
    );
    assertNoDuplicateCacheItems(win);

    // 紧接着实时窗口向前滑动到 16..26，slid 为 4..15，与此前滚出页存在大段交集。
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 5 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(16, 26))] },
        history: { snapshotId: "s4", nextCursor: "cur-16", complete: false },
      } as unknown as Observation,
    );

    assertNoDuplicateCacheItems(win);
    const projected = projectReadingWindow(win.observation.thread, win, "fresh");
    const [mergedTurn] = withHistoryTopology(projected);
    const ids = mergedTurn.items.map((item: { id: string }) => item.id);
    expect(ids).toEqual(allItems.slice(0, 26).map((item) => item.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps strictly older records when an afterItemId disjoint gap fills with complete=true", () => {
    const allItems = Array.from({ length: 12 }, (_, i) => makeItem(i));
    let win = refreshReadingWindow(
      undefined,
      { ...baseSession, sequence: 1 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(2, 5))] },
        history: { snapshotId: "s0", nextCursor: "cur-2", complete: false },
      } as unknown as Observation,
    );
    // 先加载最旧页（0..1）
    expect(
      cacheHistoryPages(
        win,
        [
          {
            pageId: "older-0",
            cursor: "cur-2",
            snapshotId: "s0",
            nextCursor: null,
            complete: true,
            data: allItems.slice(0, 2).map(makeEntry),
          },
        ],
        "cur-2",
      ),
    ).toBe(true);
    // 发生不连续跳跃：实时窗口跳到 8..11，插入带 afterItemId="tool-4" 的 disjoint 缺口。
    win = refreshReadingWindow(
      win,
      { ...baseSession, sequence: 2 } as never,
      {
        thread: { id: "thread-1", turns: [makeTurn(allItems.slice(8, 12))] },
        history: { snapshotId: "s1", nextCursor: "cur-8", complete: false },
      } as unknown as Observation,
    );
    const disjointGap = win.pageRecords.find((record) => record.disjoint);
    expect(disjointGap?.afterItemId).toBe("tool-4");

    // 补齐 disjoint 缺口时 Core 从 cur-8 一次回读到起点（complete=true），经 afterItemId 截断后仅保留 5..7；
    // 旧页（0..1 与 2..4）必须保留，不可被 complete=true 误删。
    expect(
      cacheHistoryPages(
        win,
        [
          {
            pageId: disjointGap!.id,
            cursor: disjointGap!.cursor,
            snapshotId: disjointGap!.snapshotId ?? "s1",
            nextCursor: null,
            complete: true,
            data: allItems.slice(0, 8).map(makeEntry),
          },
        ],
        disjointGap!.cursor,
      ),
    ).toBe(true);

    assertNoDuplicateCacheItems(win);
    const projected = projectReadingWindow(win.observation.thread, win, "fresh");
    const [mergedTurn] = withHistoryTopology(projected);
    expect(mergedTurn.items.map((item: { id: string }) => item.id)).toEqual(
      allItems.map((item) => item.id),
    );
  });
});
