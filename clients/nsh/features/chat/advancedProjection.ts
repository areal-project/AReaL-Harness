import { swarmBrief } from "./composer/catalog";
import type { GenerationStats, SessionUsage } from "../../../client-ts/src/usage";
import type { HistoryEntry, TimelineItem, TimelineTurn, TraceActivity } from "./types";

export type ChatTurn = TimelineTurn & {
  generation?: GenerationStats | null;
  inheritedFrom?: string;
  instructionSnapshot?: string;
  scheduled?: boolean;
};

export function inheritedTurns(entries: readonly HistoryEntry[]) {
  const turns = new Map<string, ChatTurn>();
  for (const {
    sourceThreadId,
    sourceTurnId,
    sourceTurnStatus,
    sourceItemId,
    turn,
    item,
  } of entries) {
    const key = JSON.stringify([sourceThreadId, sourceTurnId]);
    const group = turns.get(key) ?? {
      ...turn,
      id: sourceTurnId,
      status: sourceTurnStatus,
      inheritedFrom: sourceThreadId,
      items: [] as TimelineItem[],
    };
    group.items.push({
      ...item,
      historySource: { threadId: sourceThreadId, turnId: sourceTurnId, itemId: sourceItemId },
    } as TimelineItem);
    turns.set(key, group);
  }
  return [...turns.values()];
}

export function promptText(item?: TimelineItem) {
  return (
    item?.content
      ?.filter(
        (part) =>
          typeof part !== "string" &&
          part.type === "text" &&
          !("mcpContent" in part && part.mcpContent),
      )
      .map((part) => (typeof part === "string" ? "" : part.text))
      .join("\n") ??
    item?.text ??
    ""
  );
}

export type TranscriptAnchor = { turnId: string; key: string };
type Continuation = { kind: "turn"; number?: number } | { kind: "goal" };
export function turnIndex(turns: readonly ChatTurn[], rows: readonly TranscriptAnchor[]) {
  const positions = new Map<string, number>();
  rows.forEach(({ turnId }, i) => {
    if (!positions.has(turnId)) positions.set(turnId, i);
  });
  const history = new Map<string, { number: number; question: string }>();
  return turns.map((turn, i) => {
    const from = turn.continuedFromTurnId;
    const source = from ? history.get(from) : undefined;
    const continuation: Continuation | undefined = from
      ? { kind: "turn", number: source?.number }
      : turn.goal?.origin === "continuation" ? { kind: "goal" } : undefined;
    const question = from
      ? (source?.question ?? "")
      : continuation
        ? ""
        : promptText(turn.items.find((item) => item.type === "userMessage"))
            .replace(/\s+/g, " ")
            .trim();
    const summary = Array.from(swarmBrief(question) || question).slice(0, 80).join("");
    const row = positions.get(turn.id);
    history.set(turn.id, { number: i + 1, question });
    return {
      turnId: turn.id,
      number: i + 1,
      status: turn.status,
      continuation,
      summary,
      row,
      anchor: row === undefined ? undefined : rows[row].key,
      inherited: !!turn.inheritedFrom,
    };
  });
}
export type Rail = ReturnType<typeof turnIndex>;
export function visibleTurn(index: Rail, firstVisibleRow: number, atEnd = false) {
  if (!Number.isInteger(firstVisibleRow) || firstVisibleRow < 0) return;
  return index.findLast(
    (entry) => entry.row !== undefined && (atEnd || entry.row <= firstVisibleRow),
  )?.turnId;
}
export function jumpToTurn(index: Rail, id: string) {
  const entry = index.find((e) => e.turnId === id);
  if (entry?.anchor)
    return { turnId: id, row: entry.row, firstVisibleKey: entry.anchor, offsetPt: 0, atEnd: false };
}

export type Selection = {
  turnId?: string;
  itemId?: string;
  contentType?: "user" | "assistant" | "reasoning" | "tool";
  sourceSessionId: string;
  sourceRowId: string;
  text: string;
  startUtf16: number;
  endUtf16: number;
};
export function selectionQuote(selection: Selection, destination: "composer" | "side") {
  const { sourceSessionId, sourceRowId, text, startUtf16, endUtf16 } = selection;
  const start = Math.min(startUtf16, endUtf16),
    end = Math.max(startUtf16, endUtf16);
  const splits = (i: number) =>
    /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
  if (
    !sourceSessionId ||
    !sourceRowId ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end > text.length ||
    splits(start) ||
    splits(end)
  )
    return;
  const value = text.slice(start, end).replace(/\r\n?/g, "\n").trim();
  if (!value) return;
  const block =
    value
      .split("\n")
      .map((line) => "> " + line)
      .join("\n") + "\n\n";
  const part = {
    kind: "conversationQuote" as const,
    text: value,
    sourceSessionId,
    sourceRowId,
    contentType: selection.contentType,
  };
  const quote = {
    kind: "userQuote" as const,
    text: value,
    claimedTurnId: selection.turnId,
    claimedItemId: selection.itemId,
  };
  return destination === "composer"
    ? { destination, threadId: sourceSessionId, part, block }
    : {
        destination,
        sourceThreadId: sourceSessionId,
        part,
        selection: quote,
        firstInput: { text: block },
      };
}

export type Reference = NonNullable<ReturnType<typeof selectionQuote>>["part"] & { id: string };
export function appendReference(current: readonly Reference[], part: Reference) {
  if (part.text.length > 8000) return "single";
  if (
    current.some(
      (r) =>
        r.sourceSessionId === part.sourceSessionId &&
        r.sourceRowId === part.sourceRowId &&
        r.contentType === part.contentType &&
        r.text === part.text,
    )
  )
    return "duplicate";
  if (current.length >= 8) return "count";
  if (current.reduce((n, r) => n + r.text.length, 0) + part.text.length > 16000) return "total";
  return [...current, part];
}
export function composerQuotes(references: readonly Reference[]) {
  return {
    conversationQuotes: references.map(({ text }) => ({ text })),
    ids: references.map(({ id }) => id),
  };
}

function totals(usage: ChatTurn["usage"], generation?: GenerationStats | null) {
  if (
    !usage ||
    ![usage.inputTokens, usage.outputTokens, usage.cachedInputTokens ?? 0].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    return;
  return {
    ...usage,
    totalTokens: usage.inputTokens + usage.outputTokens,
    generationMs: generation?.durationMs,
    tokensPerSecond:
      generation && generation.measuredRequests > 0 && generation.durationMs > 0
        ? (generation.outputTokens * 1000) / generation.durationMs
        : null,
  };
}
export function turnUsage(turn: ChatTurn) {
  const counts = totals(turn.usage, turn.generation);
  if (turn.status === "inProgress" || !counts) return;
  return {
    ...counts,
    model: turn.configuration?.model,
    durationMs: turn.durationMs,
    partial: !turn.generation || turn.generation.missingUsageRequests > 0,
    inherited: !!turn.inheritedFrom,
  };
}
export function sessionUsage(session: SessionUsage) {
  return {
    ...totals(session.usage, session.generation),
    knownTurns: session.knownTurns,
    unknownTurns: session.unknownTurns,
    partialTurns: session.partialTurns,
    partial: session.unknownTurns > 0 || session.partialTurns > 0,
  };
}

type Step = {
  id: string;
  role: "system" | "user" | "assistant" | "reasoning" | "tool-call" | "tool-result" | "activity";
  text: string;
  tool?: string;
  callId?: string;
  status?: string;
  durationMs?: number | null;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  activity?: TraceActivity;
};
export function modelTrajectory(turn: ChatTurn) {
  const steps: Step[] = [];
  if (turn.instructionSnapshot)
    steps.push({ id: turn.id + ":system", role: "system", text: turn.instructionSnapshot });
  const after = new Map<string, Step[]>();
  for (const a of turn.trace?.activities ?? []) {
    const key = a.afterItemId ?? "";
    const list = after.get(key) ?? [];
    list.push({
      id: a.id,
      role: "activity",
      text: a.label ?? a.kind,
      status: a.status,
      durationMs: a.durationMs,
      startedAtMs: a.startedAtMs,
      completedAtMs: a.completedAtMs,
      activity: a,
    });
    after.set(key, list);
  }
  function flush(key: string) {
    steps.push(...(after.get(key) ?? []));
    after.delete(key);
  }
  flush("");
  for (const item of turn.items) {
    const { id, type } = item;
    const time = { startedAtMs: item.createdAtMs, completedAtMs: item.completedAtMs };
    if (type === "userMessage") steps.push({ id, role: "user", text: promptText(item), ...time });
    if (type === "agentMessage" || type === "agentMedia")
      steps.push({
        id,
        role: "assistant",
        text: item.text ?? JSON.stringify(item.media ?? {}),
        ...time,
      });
    if (type === "reasoning") {
      for (const field of ["summary", "content"] as const) {
        const parts = item[field];
        (typeof parts === "string" ? [parts] : (parts ?? [])).forEach((text, i) => {
          if (typeof text === "string" && text.trim())
            steps.push({ id: id + ":" + field + ":" + i, role: "reasoning", text, ...time });
        });
      }
    }
    if (type === "modelContext") {
      // 不投影不透明模型上下文，只展示供应商明确返回的文本。
      const v = (item as TimelineItem & { value?: { type?: string; reasoning_content?: string } })
        .value;
      if (v?.type === "chat_reasoning" && typeof v.reasoning_content === "string")
        steps.push({ id, role: "reasoning", text: v.reasoning_content, ...time });
    }
    if (type === "dynamicToolCall") {
      const { execution, tool, callId } = item;
      const meta = {
        tool,
        callId,
        status: execution?.outcome ?? item.status,
        durationMs: execution?.durationMs ?? item.durationMs,
        startedAtMs: execution?.startedAtMs ?? item.createdAtMs,
        completedAtMs: execution?.completedAtMs ?? item.completedAtMs,
      };
      steps.push(
        {
          id: id + ":call",
          role: "tool-call",
          text: JSON.stringify(item.arguments ?? {}),
          ...meta,
        },
        {
          id: id + ":result",
          role: "tool-result",
          text: JSON.stringify({
            success: item.success,
            execution,
            contentItems: item.contentItems,
          }),
          ...meta,
        },
      );
    }
    flush(id);
  }
  for (const list of after.values()) steps.push(...list);
  return {
    turnId: turn.id,
    model: turn.configuration?.model,
    durationMs: turn.durationMs,
    usage: turnUsage(turn),
    steps,
  };
}
