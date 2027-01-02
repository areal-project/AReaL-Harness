import { mergeScheduleTimeline, type ScheduleFinding } from "../../../client-ts/src/schedules/index.ts";
import { parseSavedScheduleToolItem } from "./ScheduledTriggerNotice";
import {
  groupTurnExecutionItems,
  projectItem,
  turnActivity,
  turnFailure,
  type ExecutionGroup,
  type RowView,
} from "./projection";
import { MarkdownDocument } from "../../shared/markdownRuntime";
import { signal, type ReadonlyListSource, type Signal } from "nsh";
import { createStreamSmoother } from "./streamSmoother";
import { TextView, type TextViewDocument } from "nsh/base";
import {
  executionGroupSearchText,
  formatDurationMs,
  hasTurnActivityData,
} from "./chatFormat";
import { plainTextOfDocument, type Anchor } from "./readingAnchor";
import type { ReadingSnapshot, TimelineItem, TimelineTurn } from "./types";

export type Hit = { rowKey: string; revision: number; startUtf16: number; endUtf16: number };
export type { Anchor };

export type ExecutionGroupRowView = {
  kind: "executionGroup";
  group: ExecutionGroup;
  text: string;
};

export type TurnFileSummaryRowView = {
  kind: "turnFileSummary";
  turnId: string;
  filesEdited: number;
  text: string;
};

export type TurnActivityRowView = {
  kind: "turnActivity";
  activity: ReturnType<typeof turnActivity>;
  hasAssistantText: boolean;
  text: string;
};

export type TranscriptRowView =
  | { kind: "scheduleFinding"; finding: ScheduleFinding; text: string }
  | RowView
  | ExecutionGroupRowView
  | TurnFileSummaryRowView
  | TurnActivityRowView;

export function extractItemText(item: TimelineItem): string {
  return projectItem(item, "").text;
}

function encodeItemSegment(type: string, itemId: string): string {
  if (type === "turnFailure") return "failure";
  if (type === "turnFileSummary") return "files";
  if (type === "turnActivity") return "activity";
  if (type === "executionGroup") return "group:" + encodeURIComponent(itemId);
  if (itemId === "failure") return "%66ailure";
  if (itemId === "files") return "%66iles";
  if (itemId === "activity") return "%61ctivity";
  if (itemId.startsWith("group:")) return "%67roup:" + encodeURIComponent(itemId.slice(6));
  return encodeURIComponent(itemId);
}

function turnActivitySearchText(activity: ReturnType<typeof turnActivity>): string {
  const parts: string[] = [];
  if (activity.liveCompaction) parts.push("Compacting");
  if (activity.retry) parts.push(`Retry ${activity.retry.attempt}`);
  if (activity.compactions.length) parts.push(`Compactions ${activity.compactions.length}`);
  if (activity.usage) {
    parts.push(`${activity.usage.inputTokens + activity.usage.outputTokens} tokens`);
  }
  const dur = formatDurationMs(activity.durationMs);
  if (dur) parts.push(dur);
  return parts.join(" · ");
}

export class Row {
  readonly key: string;
  readonly renderKey: string;
  readonly streaming?: ReturnType<typeof createStreamSmoother>;
  private display?: Signal<TextViewDocument>;
  private parsed?: TextViewDocument;
  private parser?: MarkdownDocument;
  private cachedSearchable?: string;
  constructor(
    readonly turnId: string,
    readonly itemId: string,
    readonly type: string,
    readonly text: string,
    readonly rowKey: string,
    readonly revision: number,
    readonly view: TranscriptRowView,
    previous?: Row,
    readonly source?: TimelineItem,
    readonly turn?: TimelineTurn,
    smooth = false,
    renderKey?: string,
    onStreamFrame?: () => void,
    readonly live = false,
    readonly isFinalAssistantInTurn = false,
  ) {
    this.key = "chat.turn/" + encodeURIComponent(turnId) + "/" + encodeItemSegment(type, itemId);
    this.renderKey = previous?.renderKey ?? renderKey ?? this.key;
    if (live && previous?.parser && text.startsWith(previous.text)) {
      this.parser = previous.parser;
      const suffix = text.slice(previous.text.length);
      if (smooth) {
        const parser = this.parser;
        const display = previous.display ?? signal(previous.document());
        this.display = display;
        this.streaming = previous.streaming ?? createStreamSmoother(
          (part) => display.set(parser.append(part)), undefined, onStreamFrame,
        );
        this.streaming.push(suffix);
      } else {
        previous.streaming?.flush();
        this.parsed = this.parser.append(suffix);
      }
    }
  }
  get isTurnSettled() {
    return Boolean(this.turn?.status) && this.turn?.status !== "inProgress";
  }
  get isTurnCompleted() {
    return this.turn?.status === "completed";
  }
  document() {
    if (this.display) return this.display();
    if (!this.parsed) {
      this.parser = new MarkdownDocument();
      this.parsed = this.live ? this.parser.append(this.text) : this.parser.update(this.text);
    }
    return this.parsed;
  }
  /** 返回与 `<TextView searchMatches>` UTF-16 偏移完全对齐的可搜索纯文本。 */
  searchableText(): string {
    if (this.cachedSearchable !== undefined) return this.cachedSearchable;
    if (this.view.kind === "userMessage" && this.view.attachments.length) {
      // 正文从零开始与 TextView 对齐，附件名仍可独立命中。
      const { copyText, attachments } = this.view;
      this.cachedSearchable = [copyText, ...attachments.map(item => item.name ?? item.type)].filter(Boolean).join("\n");
      return this.cachedSearchable;
    }
    if (this.type !== "agentMessage") {
      this.cachedSearchable = this.text;
      return this.cachedSearchable;
    }
    this.streaming?.flush();
    const doc = this.document();
    try {
      const nativePlain = TextView.plainText(doc);
      if (typeof nativePlain === "string" && (nativePlain.length > 0 || this.text.trim() === "")) {
        this.cachedSearchable = nativePlain;
        return this.cachedSearchable;
      }
    } catch {
      // 无头或降级环境使用纯 TS 文档纯文本提取器。
    }
    this.cachedSearchable = plainTextOfDocument(doc);
    return this.cachedSearchable;
  }
}

export class Rows implements ReadonlyListSource<Row> {
  static renderKey(row: Row) { return row.renderKey; }
  readonly rows: Row[] = [];
  readonly scheduleAnchors = new Set<string>();
  readonly index = new Map<string, number>();
  readonly generation: number;
  readonly threadId: string;
  private readonly tail?: TimelineTurn;
  streaming?: Row["streaming"];
  newReply = false;
  private serial = 0;
  constructor(snapshot: ReadingSnapshot, previous?: Rows, smooth = false, onStreamFrame?: () => void, findings: readonly ScheduleFinding[] = []) {
    this.threadId = snapshot.threadId;
    this.tail = snapshot.turns.at(-1);
    this.serial = previous?.serial ?? 0;
    this.generation = snapshot.generation ?? 0;
    const prior = previous?.generation === this.generation && previous.threadId === this.threadId
      ? previous : undefined;
    const live = prior?.tail;
    let items: TimelineItem[];
    let finalAssistant: TimelineItem | undefined;
    let hasAssistantText = false;
    const schedules = new Map<string, string>();
    const append = (
      turn: TimelineTurn,
      itemId: string,
      type: string,
      view: TranscriptRowView,
      key: string,
      source?: TimelineItem,
      attachTurn?: TimelineTurn,
    ) => {
      const text = view.text;
      if (view.kind === "dynamicToolCall") {
        const saved = parseSavedScheduleToolItem(source);
        if (saved) schedules.set(key, saved.task.id);
      }
      if (view.kind === "agentMessage") {
        if (!text.trim()) return;
        hasAssistantText = true;
      }
      const assistant = type === "agentMessage";
      if (assistant) attachTurn = turn;
      const final = assistant && source === finalAssistant;
      const message = assistant || type === "userMessage";
      if (type === "userMessage" && turn.goal?.origin === "initial") attachTurn = turn;
      const old = prior?.at(prior.index.get(key) ?? -1) ??
        (message && source && turn === this.tail ? prior?.promoted(snapshot, turn, source, text) : undefined);
      const reply = turn === this.tail && type === "agentMessage" && snapshot.freshness === "fresh";
      if (reply && live && text && old?.text !== text) this.newReply = true;
      const liveTail = reply && turn.status === "inProgress" && items.at(-1) === source;
      const pace = smooth && liveTail;
      this.index.set(key, this.rows.length);
      const reusable =
        old &&
        old.rowKey === key &&
        old.text === text &&
        old.type === type &&
        old.live === liveTail &&
        (type !== "userMessage" || (old.turn?.goal === attachTurn?.goal &&
          (view.kind !== "userMessage" || (old.view.kind === "userMessage" && old.view.swarm === view.swarm)))) &&
        (assistant
          ? old.isFinalAssistantInTurn === final && old.turn?.status === turn.status &&
            old.turn?.durationMs === turn.durationMs && old.turn?.startedAt === turn.startedAt &&
            old.turn?.completedAt === turn.completedAt
          : (source && old.source === source) ||
          (type === "userMessage" && !source?.content && !old.source?.content) ||
          (attachTurn && old.turn === attachTurn) ||
          JSON.stringify(old.view) === JSON.stringify(view));
      this.rows.push(
        reusable
          ? old
          : new Row(
              turn.id,
              itemId,
              type,
              text,
              key,
              (old?.revision ?? 0) + 1,
              view,
              old,
              source,
              attachTurn,
              pace,
              message && !old ? "message:" + this.serial++ : undefined,
              onStreamFrame,
              liveTail,
              final,
            ),
      );
      if (pace) this.streaming = this.rows.at(-1)?.streaming;
    };

    for (const turn of snapshot.turns) {
      let hasToolCalls = false;
      hasAssistantText = false;
      finalAssistant = undefined;
      items = turn.items;
      let lastReasoning = -1;
      // Only an answer after the last tool group can close the turn.
      for (let i = turn.items.length - 1; i >= 0; i--) {
        const item = turn.items[i];
        const kind = item.originalType ?? item.type;
        if (kind === "dynamicToolCall") {
          hasToolCalls = true;
          break;
        }
        if (kind === "reasoning" && lastReasoning < 0) lastReasoning = i;
        if (!finalAssistant && kind === "agentMessage" && (item.type === "historyDeferred" || item.text?.trim())) {
          finalAssistant = item;
          // A streamed answer can reserve its slot before the reasoning summary arrives.
          // Use the same projected tail for live Markdown and the completed receipt.
          if (lastReasoning > i && (turn.status === "inProgress" || turn.status === "completed")) {
            items = turn.items.slice();
            items.splice(i, 1);
            items.splice(lastReasoning, 0, item);
          }
        }
      }

      let hasEditedFiles = false;
      let filesEditedCount = 0;

      if (!hasToolCalls) {
        // 纯文本轮次零额外分配快路径，保障 1,500 轮 / 64 KiB 追加性能不退化。
        for (const item of items) {
          if (item.type === "modelContext") continue;
          const key = JSON.stringify([snapshot.threadId, turn.id, item.id]);
          append(
            turn,
            item.id,
            item.originalType ?? item.type,
            projectItem(item, turn.id),
            key,
            item,
          );
        }
      } else {
        const groups = groupTurnExecutionItems(items);
        const groupByFirstId = new Map<string, ExecutionGroup>();
        const consumedIds = new Set<string>();
        for (const group of groups) {
          if (group.filesEdited > 0) {
            hasEditedFiles = true;
            filesEditedCount += group.filesEdited;
          }
          for (const t of group.tools) {
            if (
              t.category === "fileEdit" &&
              t.status === "completed" &&
              t.success !== false &&
              !["denied", "failed", "unknown", "rejected"].includes(t.execution?.outcome ?? "")
            ) {
              hasEditedFiles = true;
            }
          }
          const first = group.items[0];
          if (first) groupByFirstId.set(first.id, group);
          for (const member of group.items) {
            consumedIds.add(member.id);
            const memberRecords =
              member.processRecords ??
              (typeof member.preview === "object" ? member.preview?.processRecords : undefined);
            for (const rec of memberRecords ?? []) {
              consumedIds.add(rec.id);
            }
          }
        }

        for (const item of items) {
          const itemKind = item.originalType ?? item.type;
          if (itemKind === "reasoning") {
            const key = JSON.stringify([snapshot.threadId, turn.id, item.id]);
            append(turn, item.id, "reasoning", projectItem(item, turn.id), key, item);
            continue;
          }
          const group = groupByFirstId.get(item.id);
          if (group) {
            if (group.collapsible) {
              // 使用与 Rust find.rs 严格对齐的 3 段索引键 [threadId, turnId, itemId]，确保折叠组内命中可直接定位。
              const syntheticItemId = "__group:" + group.id;
              const key = JSON.stringify([snapshot.threadId, turn.id, syntheticItemId]);
              append(
                turn,
                syntheticItemId,
                "executionGroup",
                {
                  kind: "executionGroup",
                  group,
                  text: executionGroupSearchText(group),
                },
                key,
              );
            } else {
              for (const member of group.items) {
                const key = JSON.stringify([snapshot.threadId, turn.id, member.id]);
                append(
                  turn,
                  member.id,
                  member.originalType ?? member.type,
                  projectItem(member, turn.id),
                  key,
                  member,
                );
              }
            }
            continue;
          }
          if (consumedIds.has(item.id) || item.type === "modelContext") {
            continue;
          }
          const key = JSON.stringify([snapshot.threadId, turn.id, item.id]);
          append(turn, item.id, itemKind, projectItem(item, turn.id), key, item);
        }
      }

      if (turn.status === "completed" && hasEditedFiles) {
        const key = JSON.stringify([snapshot.threadId, turn.id, "__files"]);
        append(
          turn,
          "__files",
          "turnFileSummary",
          {
            kind: "turnFileSummary",
            turnId: turn.id,
            filesEdited: filesEditedCount,
            text:
              filesEditedCount === 1
                ? "1 file changed"
                : filesEditedCount > 1
                  ? `${filesEditedCount} files changed`
                  : "Changed files",
          },
          key,
        );
      }

      if (turn.status === "failed") {
        // 空 item ID 不属于合法历史条目，用它保留独立的终态行身份。
        const key = JSON.stringify([snapshot.threadId, turn.id, ""]);
        if (!this.index.has(key)) {
          append(turn, "", "turnFailure", turnFailure(turn), key, undefined, turn);
        }
      } else if (hasTurnActivityData(turn)) {
        const activity = turnActivity(turn);
        const key = JSON.stringify([snapshot.threadId, turn.id, "__activity"]);
        append(
          turn,
          "__activity",
          "turnActivity",
          {
            kind: "turnActivity",
            activity,
            hasAssistantText,
            text: turnActivitySearchText(activity),
          },
          key,
          undefined,
          turn,
        );
      }
    }
    if (schedules.size || findings.length) {
      const started = new Map(snapshot.turns.map(turn => [turn.id, turn.startedAt]));
      const entries = mergeScheduleTimeline(this.rows.map(item => {
        const start = started.get(item.turnId);
        return { item, taskId: schedules.get(item.rowKey),
          atMs: item.source?.createdAtMs ?? (start === undefined ? undefined : start * 1000) };
      }), findings);
      this.rows.length = 0;
      this.index.clear();
      for (const entry of entries) {
        const finding = entry.finding;
        const row = finding ? new Row("schedule:" + finding.postbackId, finding.postbackId,
          "scheduleFinding", finding.summaryText, JSON.stringify([snapshot.threadId, "postback", finding.postbackId]),
          1, { kind: "scheduleFinding", text: finding.summaryText, finding }) : entry.item!;
        if (entry.anchor) this.scheduleAnchors.add(row.rowKey);
        this.index.set(row.rowKey, this.rows.length);
        this.rows.push(row);
      }
    }
    if (previous?.streaming !== this.streaming) previous?.streaming?.flush();
  }

  // 临时 ID 必须已离开原槽位。跨轮 ID 还须有受理回执，不能凭相同文案合并重复发送。
  private promoted(next: ReadingSnapshot, turn: TimelineTurn, source: TimelineItem, text: string) {
    const live = this.tail;
    if (live?.status !== "inProgress") return;
    if (turn.id !== live.id && (next.receipt?.outcome !== "accepted" ||
        next.receipt.turnId !== turn.id || next.turns.some(t => t.id === live.id))) return;
    const item = live.items[turn.items.indexOf(source)];
    if (item?.type !== source.type || turn.items.some(i => i.id === item.id && i !== source)) return;
    const key = JSON.stringify([this.threadId, live.id, item.id]);
    const old = this.at(this.index.get(key) ?? -1);
    if (old && (source.type === "userMessage" ? text === old.text : text.startsWith(old.text))) return old;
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
