import type { Desktop, TimelineTurn } from "./types";

export type CommitDelta<T> = {
  subscriptionGeneration: number;
  sequence: number;
  structuralChange: boolean;
  rowOrder: string[];
  deletedRowKeys: string[];
  replacedRows: { rowKey: string; value: T }[];
  textSuffixes: { rowKey: string; suffix: string }[];
  approvals?: NonNullable<Desktop["interactions"]>;
};

export type Projection<T> = { generation: number; sequence: number; rows: Map<string, T> };

// 批内先验证序号，再提交整个新投影。定时器不保存帧，旧代次不能写入新会话。
export function commitBatch<T>(
  state: Projection<T>,
  batch: CommitDelta<T>[],
  append: (row: T, suffix: string) => T,
): Projection<T> {
  let sequence = state.sequence;
  let rows = new Map(state.rows);
  for (const frame of batch) {
    if (frame.subscriptionGeneration !== state.generation || frame.sequence !== ++sequence)
      throw Error("Stale commit");
    for (const key of frame.deletedRowKeys)
      if (!rows.delete(key)) throw Error("Missing deleted row");
    for (const { rowKey, value } of frame.replacedRows) rows.set(rowKey, value);
    for (const { rowKey, suffix } of frame.textSuffixes) {
      if (!rows.has(rowKey)) throw Error("Missing suffix row");
      rows.set(rowKey, append(rows.get(rowKey)!, suffix));
    }
    if (frame.structuralChange) {
      const ordered = new Map<string, T>();
      for (const key of frame.rowOrder) {
        if (ordered.has(key) || !rows.has(key)) throw Error("Invalid row order");
        ordered.set(key, rows.get(key)!);
      }
      if (ordered.size !== rows.size) throw Error("Incomplete row order");
      rows = ordered;
    }
  }
  return { generation: state.generation, sequence, rows };
}

export type ChatRow = TimelineTurn | Desktop | null;
export function appendText(value: ChatRow, suffix: string): TimelineTurn {
  const turn = value as TimelineTurn;
  const items = turn.items.slice();
  const last = items[items.length - 1];
  items[items.length - 1] = { ...last, text: last.text + suffix };
  return { ...turn, items };
}
