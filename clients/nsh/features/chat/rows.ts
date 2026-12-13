import { MarkdownDocument } from "areal-nsh-native";
import type { ReadonlyListSource } from "nsh";
import type { TextViewDocument } from "nsh/base";
import type { ReadingSnapshot, TimelineItem } from "./types";

export type Hit = { rowKey: string; revision: number; startUtf16: number; endUtf16: number };
export type Anchor = { firstVisibleKey: string | null; offsetPt: number; atEnd: boolean };

function content(item: TimelineItem) {
  if (item.type === "userMessage" && Array.isArray(item.content)) {
    return item.content.map((part) => part.text ?? part.name ?? part.type).join("\n");
  }
  if (item.type === "agentMessage" || item.type === "userMessage")
    return item.text ?? item.preview ?? "";
  const fields = item as TimelineItem & Record<string, unknown>;
  return (
    [
      "tool",
      "name",
      "status",
      "progress",
      "summary",
      "question",
      "questions",
      "text",
      "output",
      "execution",
      "contentItems",
      "error",
    ]
      .map((k) => fields[k])
      .filter((v) => v != null)
      .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
      .join(" · ") || item.type
  );
}

export class Row {
  readonly key: string;
  private parsed?: TextViewDocument;
  private parser?: MarkdownDocument;
  constructor(
    readonly turnId: string,
    readonly itemId: string,
    readonly type: string,
    readonly text: string,
    readonly rowKey: string,
    readonly revision: number,
    previous?: Row,
  ) {
    this.key = "chat.turn/" + encodeURIComponent(turnId) + "/" + encodeURIComponent(itemId);
    if (previous?.parser && text.startsWith(previous.text)) {
      this.parser = previous.parser;
      this.parsed = this.parser.append(text.slice(previous.text.length));
    }
  }
  document() {
    if (!this.parsed) {
      this.parser = new MarkdownDocument();
      this.parsed = this.parser.update(this.text);
    }
    return this.parsed;
  }
}

export class Rows implements ReadonlyListSource<Row> {
  readonly rows: Row[] = [];
  readonly index = new Map<string, number>();
  readonly generation: number;
  constructor(snapshot: ReadingSnapshot, previous?: Rows) {
    this.generation = snapshot.generation ?? 0;
    for (const turn of snapshot.turns)
      for (const item of turn.items) {
        const key = JSON.stringify([snapshot.threadId, turn.id, item.id]);
        const old =
          previous?.generation === this.generation
            ? previous.rows[previous.index.get(key) ?? -1]
            : undefined;
        const text = content(item);
        this.index.set(key, this.rows.length);
        this.rows.push(
          old && old.text === text && old.type === item.type
            ? old
            : new Row(turn.id, item.id, item.type, text, key, (old?.revision ?? 0) + 1, old),
        );
      }
  }
  get length() {
    return this.rows.length;
  }
  at(i: number) {
    return this.rows[i];
  }
  spliceFrom(
    previous: ReadonlyListSource<Row> | readonly Row[],
  ): [number, number, number] | undefined {
    if (!(previous instanceof Rows) || previous.generation !== this.generation) return;
    let start = 0,
      end = 0;
    const limit = Math.min(previous.length, this.length);
    while (start < limit && previous.at(start) === this.at(start)) start++;
    while (
      end < limit - start &&
      previous.at(previous.length - 1 - end) === this.at(this.length - 1 - end)
    )
      end++;
    return [start, previous.length - start - end, this.length - start - end];
  }
}
