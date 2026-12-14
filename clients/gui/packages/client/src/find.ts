export type FindRow = { turnId: string; itemId: string; revision: number; text: string };
type Hit = { rowKey: string; revision: number; startUtf16: number; endUtf16: number };
export class ThreadIndex {
  #rows = new Map<string, FindRow>();
  #complete = false;
  replace(threadId: string, rows: readonly FindRow[], historyComplete: boolean) {
    this.#complete = historyComplete;
    this.#rows = new Map(
      rows.map((row) => [JSON.stringify([threadId, row.turnId, row.itemId]), { ...row }]),
    );
  }
  isCurrent(hit: Hit) {
    return this.#rows.get(hit.rowKey)?.revision === hit.revision;
  }
  search(needle: string) {
    const hits: Hit[] = [];
    if (needle)
      for (const [rowKey, { revision, text }] of this.#rows) {
        for (
          let start = text.indexOf(needle);
          start >= 0;
          start = text.indexOf(needle, start + needle.length)
        ) {
          hits.push({ rowKey, revision, startUtf16: start, endUtf16: start + needle.length });
        }
      }
    return { unloadedHistory: !this.#complete, hits };
  }
}
