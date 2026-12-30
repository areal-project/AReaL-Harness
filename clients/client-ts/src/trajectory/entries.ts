// History entries and legacy activities are open JSON objects in the Host protocol.
export type TraceData = Record<string, any>;
type Data = TraceData;
export type TrajectoryVisualRole =
  "system" | "user" | "assistant" | "reasoning" | "tool-call" | "tool-result";

import { formatTraceIsoTimestamp } from "./helpers.ts";
export type TrajectoryEntry = {
  id: string;
  role: TrajectoryVisualRole;
  label: string;
  text: string;
  status?: string;
  durationMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
  firstContentMs?: number;
  firstContentAtMs?: number;
  timestamp?: string;
  firstContentAt?: string;
  completedAt?: string;
  callId?: string;
  rawResult?: string;
  activity?: Data;
};
const json = (value: unknown) => JSON.stringify(value, null, 2) ?? "";
const finiteMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function attachIsoFields(entry: TrajectoryEntry): TrajectoryEntry {
  const startedIso = formatTraceIsoTimestamp(entry.startedAtMs);
  if (startedIso) entry.timestamp = startedIso;
  const firstContentIso = formatTraceIsoTimestamp(entry.firstContentAtMs);
  if (firstContentIso) entry.firstContentAt = firstContentIso;
  const completedIso = formatTraceIsoTimestamp(entry.completedAtMs);
  if (completedIso) entry.completedAt = completedIso;
  return entry;
}

/** Canonical turn projection, deliberately not reconstructed HTTP requests. */
export function trajectoryEntries(turn: Data): TrajectoryEntry[] {
  const rows: TrajectoryEntry[] = [];
  const add = (
    id: string,
    role: TrajectoryVisualRole,
    label: string,
    text: string,
    extra: Partial<TrajectoryEntry> = {},
  ) => rows.push(attachIsoFields({ id, role, label, text, ...extra }));
  const turnStartedAtMs = finiteMs(turn.trace?.startedAtMs);
  if (turn.instructionSnapshot)
    add(
      `${turn.id}:system`,
      "system",
      "系统指令快照",
      turn.instructionSnapshot,
      turnStartedAtMs != null ? { startedAtMs: turnStartedAtMs } : {},
    );
  const activities: TrajectoryEntry[] = [];
  for (const activity of turn.trace?.activities ?? []) {
    const startedAtMs = finiteMs(activity.startedAtMs);
    const completedAtMs = finiteMs(activity.completedAtMs);
    const firstContentMs = finiteMs(activity.firstContentMs);
    const firstContentAtMs =
      finiteMs(activity.firstContentAtMs) ??
      (startedAtMs != null && firstContentMs != null ? startedAtMs + firstContentMs : undefined);
    activities.push(
      attachIsoFields({
        id: activity.id,
        role: "reasoning",
        label: activity.label,
        text: json(activity),
        status: activity.status,
        durationMs: finiteMs(activity.durationMs),
        startedAtMs,
        ...(completedAtMs != null ? { completedAtMs } : {}),
        ...(firstContentMs != null ? { firstContentMs } : {}),
        ...(firstContentAtMs != null ? { firstContentAtMs } : {}),
        callId: activity.callId,
        activity,
      }),
    );
  }
  const turnItems: Data[] = Array.isArray(turn.items) ? turn.items : [];
  const itemIds = new Set(turnItems.map((item: Data) => item.id));
  rows.push(...activities.filter((entry) => !entry.activity?.afterItemId));
  for (const item of turnItems) {
    const itemCreatedAtMs = finiteMs(item.createdAtMs);
    const itemCompletedAtMs = finiteMs(item.completedAtMs);
    if (item.type === "userMessage") {
      const parts: Data[] = Array.isArray(item.content) ? item.content : [];
      add(
        item.id,
        "user",
        "用户消息",
        parts.map((p: Data) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n"),
        itemCreatedAtMs != null ? { startedAtMs: itemCreatedAtMs } : {},
      );
    }
    if (item.type === "agentMessage")
      add(item.id, "assistant", "助手消息", item.text ?? "", {
        ...(itemCreatedAtMs != null ? { startedAtMs: itemCreatedAtMs } : {}),
        ...(itemCompletedAtMs != null ? { completedAtMs: itemCompletedAtMs } : {}),
      });
    if (item.type === "agentMedia")
      add(
        item.id,
        "assistant",
        "助手附件",
        json({ modality: item.modality, media: item.media }),
        itemCreatedAtMs != null ? { startedAtMs: itemCreatedAtMs } : {},
      );
    if (item.type === "reasoning") {
      for (const [field, label] of [
        ["summary", "思考摘要"],
        ["content", "模型返回的思考"],
      ]) {
        const list: unknown[] = Array.isArray(item[field]) ? item[field] : [];
        list.forEach((text: unknown, index: number) => {
          if (typeof text === "string" && text.trim())
            add(`${item.id}:${field}:${index}`, "reasoning", label, text, {
              ...(itemCreatedAtMs != null ? { startedAtMs: itemCreatedAtMs } : {}),
              ...(itemCompletedAtMs != null ? { completedAtMs: itemCompletedAtMs } : {}),
            });
        });
      }
    }
    if (item.type === "modelContext") {
      const v = item.value;
      // Only display explicit, provider-emitted reasoning. Never dump opaque/encrypted context.
      const text = v?.type === "chat_reasoning" ? v.reasoning_content : undefined;
      if (typeof text === "string") add(item.id, "reasoning", "模型返回的思考", text);
    }
    if (item.type === "dynamicToolCall") {
      const toolStartedAtMs = finiteMs(item.execution?.startedAtMs);
      const toolDurationMs = finiteMs(item.execution?.durationMs);
      const toolOutcome = item.execution?.outcome;
      const toolCompletedAtMs =
        finiteMs(item.execution?.completedAtMs) ??
        (toolStartedAtMs != null &&
        toolDurationMs != null &&
        item.status !== "inProgress" &&
        toolOutcome !== "running" &&
        toolOutcome !== "unknown"
          ? toolStartedAtMs + toolDurationMs
          : undefined);
      add(
        `${item.id}:call`,
        "tool-call",
        `工具调用 · ${item.tool}`,
        json({ callId: item.callId, arguments: item.arguments }),
        {
          status:
            item.execution?.outcome ?? (item.status === "inProgress" ? "running" : item.status),
          durationMs: toolDurationMs,
          startedAtMs: toolStartedAtMs,
          ...(toolCompletedAtMs != null ? { completedAtMs: toolCompletedAtMs } : {}),
          callId: item.callId,
        },
      );
      add(
        `${item.id}:result`,
        "tool-result",
        `工具结果 · ${item.tool}`,
        json({
          status: item.status,
          success: item.success,
          execution: item.execution,
          contentItems: item.contentItems,
        }),
        {
          rawResult: item.execution?.resultSnapshot?.uri,
          durationMs: toolDurationMs,
          ...(toolStartedAtMs != null ? { startedAtMs: toolStartedAtMs } : {}),
          ...(toolCompletedAtMs != null ? { completedAtMs: toolCompletedAtMs } : {}),
        },
      );
    }
    rows.push(...activities.filter((entry) => entry.activity?.afterItemId === item.id));
  }
  rows.push(
    ...activities.filter(
      (entry) => entry.activity?.afterItemId && !itemIds.has(entry.activity.afterItemId),
    ),
  );
  return rows;
}
export const turnStatus = (status: string) =>
  ({
    inProgress: "执行中",
    completed: "已完成",
    failed: "失败",
    interrupted: "已停止",
  })[status] ?? status;

/** Share the same saved execution projection as the pane, independent of its UI state. */
export function trajectoryText(thread: Data, title: string): string {
  const turns: Data[] = Array.isArray(thread.turns) ? thread.turns : [];
  return json({
    format: "areal-harness-trajectory-v1",
    title,
    notice: "已保存的执行记录；不包含逐次模型请求的完整 I/O。",
    threadId: thread.id,
    parentThreadId: thread.parentThreadId ?? null,
    turns: turns.map((turn: Data) => {
      const queuedAtMs = finiteMs(turn.trace?.queuedAtMs) ?? null;
      const startedAtMs = finiteMs(turn.trace?.startedAtMs) ?? null;
      const completedAtMs = finiteMs(turn.trace?.completedAtMs) ?? null;
      return {
        id: turn.id,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        queuedAtMs,
        startedAtMs,
        completedAtMs,
        queuedAtIso: formatTraceIsoTimestamp(queuedAtMs) ?? null,
        startedAtIso: formatTraceIsoTimestamp(startedAtMs) ?? null,
        completedAtIso: formatTraceIsoTimestamp(completedAtMs) ?? null,
        durationMs: turn.durationMs,
        trace: turn.trace,
        interruption: turn.interruption,
        continuedFromTurnId: turn.continuedFromTurnId,
        status: turn.status,
        model: turn.configuration?.model ?? null,
        usage: turn.usage ?? null,
        entries: trajectoryEntries(turn),
        error: turn.error ?? null,
      };
    }),
  });
}
