import type { Configuration } from "@areal/workbench/desktop-contract/shared";
import type {
  CoreInteraction,
  CoreInteractions,
  CoreItem,
  CoreQueue,
  CoreTask,
  CoreThread,
  CoreTurn,
} from "@areal/workbench/core-model-contract";
import { isConfiguration } from "@areal/workbench/desktop-contract/shared";
import {
  isCoreThread,
  isCoreTurn,
  isCoreItem,
  isCoreQueue,
  isCoreInteractions,
  isCoreInteraction,
  isCoreTask,
  modelRecord,
} from "@areal/workbench/core-model-contract";

export type HistoryItem = CoreItem;
export type DeferredItem = HistoryItem & {
  type: "historyDeferred";
  cursor: string;
  version: string;
  totalBytes: number;
};
export type { Configuration };
export type HistoryDesktop = Record<string, unknown> & {
  configuration?: Configuration;
  queue?: CoreQueue;
  interactions?: CoreInteraction[];
  interactionRevision?: number;
  archived?: boolean;
};
export type HistorySummary = CoreThread & {
  desktop?: HistoryDesktop | null;
  conversation?: { kind?: string; policy?: { kind?: string }; [key: string]: unknown } | null;
};
export type HistoryTurn = CoreTurn & { items: HistoryItem[] };
export type HistoryThread = {
  id: string;
  turns: HistoryTurn[];
  desktop?: HistoryDesktop | null;
  conversation?: HistorySummary["conversation"];
  [key: string]: unknown;
};
export type HistoryCursor = {
  snapshotId: string;
  nextCursor: string | null;
  complete: boolean;
  [key: string]: unknown;
};
export type ObservationResult = {
  thread: HistoryThread;
  history?: HistoryCursor;
  [key: string]: unknown;
};
export type HistoryEntry = {
  sourceThreadId: string;
  sourceTurnId: string;
  sourceItemId: string;
  sourceTurnStatus: string;
  turn: CoreTurn;
  item: HistoryItem;
  fragment?: never;
  [key: string]: unknown;
};
export type HistoryPage = HistoryCursor & { data: HistoryEntry[] };
export type HistoryFragment = {
  text: string;
  offsetUtf8: number;
  nextOffsetUtf8: number;
  totalBytes: number;
  version: string;
};
export type HistoryFragmentEntry = {
  sourceThreadId: string;
  sourceTurnId: string;
  sourceItemId: string;
  sourceTurnStatus: string;
  fragment: HistoryFragment;
  [key: string]: unknown;
};
export type HistoryFragmentPage = HistoryCursor & { data: HistoryFragmentEntry[] };

export function readObservationResult(value: unknown): ObservationResult {
  if (!observationResult(value)) throw historyFailure("历史响应结构无效，请重新打开聊天。");
  return value;
}
export function readThreadMetadata(value: unknown): { thread: HistorySummary } {
  if (!modelRecord(value) || !historySummary(value.thread))
    throw historyFailure("会话元数据结构无效。");
  return { thread: value.thread };
}
export function readHistoryPage(value: unknown): HistoryPage {
  if (!historyPage(value)) throw historyFailure("历史页结构无效，请重新打开聊天。");
  return value;
}
export function readHistoryFragmentPage(value: unknown): HistoryFragmentPage {
  if (!historyFragmentPage(value)) throw historyFailure("历史内容分片结构无效，请重新打开聊天。");
  return value;
}
export function readHistoryEntry(value: unknown): HistoryEntry {
  if (!historyEntry(value)) throw historyFailure("完整历史内容结构无效，请重新打开聊天。");
  return value;
}
export function historyFailure(message: string) {
  return Object.assign(new Error(message), {
    code: "HISTORY_VIEW_UNAVAILABLE",
    outcome: { kind: "noMutation" },
    recovery: { kind: "none" },
  });
}
function observationResult(value: unknown): value is ObservationResult {
  return (
    modelRecord(value) &&
    historyThread(value.thread) &&
    (value.history === undefined || historyCursor(value.history))
  );
}
function historyThread(value: unknown): value is HistoryThread {
  return (
    historySummary(value) &&
    Array.isArray(value.turns) &&
    value.turns.every((turn) => Array.isArray(turn.items) && turn.items.every(historyItem))
  );
}
function historyCursor(value: unknown): value is HistoryCursor {
  return (
    modelRecord(value) &&
    typeof value.snapshotId === "string" &&
    typeof value.complete === "boolean" &&
    (value.nextCursor === null || typeof value.nextCursor === "string")
  );
}
function historyEntry(value: unknown): value is HistoryEntry {
  return (
    modelRecord(value) &&
    typeof value.sourceThreadId === "string" &&
    typeof value.sourceTurnId === "string" &&
    typeof value.sourceItemId === "string" &&
    typeof value.sourceTurnStatus === "string" &&
    isCoreTurn(value.turn) &&
    historyItem(value.item) &&
    value.fragment === undefined
  );
}
export function historyPage(value: unknown): value is HistoryPage {
  return (
    modelRecord(value) &&
    historyCursor(value) &&
    Array.isArray(value.data) &&
    value.data.every(historyEntry)
  );
}
function historyFragmentEntry(value: unknown): value is HistoryFragmentEntry {
  if (
    !modelRecord(value) ||
    typeof value.sourceThreadId !== "string" ||
    typeof value.sourceTurnId !== "string" ||
    typeof value.sourceItemId !== "string" ||
    typeof value.sourceTurnStatus !== "string" ||
    !modelRecord(value.fragment)
  )
    return false;
  const fragment = value.fragment;
  return (
    typeof fragment.text === "string" &&
    typeof fragment.version === "string" &&
    integer(fragment.offsetUtf8) &&
    integer(fragment.nextOffsetUtf8) &&
    integer(fragment.totalBytes)
  );
}
function historyFragmentPage(value: unknown): value is HistoryFragmentPage {
  return (
    modelRecord(value) &&
    historyCursor(value) &&
    Array.isArray(value.data) &&
    value.data.every(historyFragmentEntry)
  );
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function historySummary(value: unknown): value is HistorySummary {
  return (
    isCoreThread(value) &&
    (value.desktop == null ||
      ((value.desktop.configuration === undefined ||
        isConfiguration(value.desktop.configuration)) &&
        (value.desktop.queue === undefined || isCoreQueue(value.desktop.queue)) &&
        (value.desktop.interactions === undefined ||
          (Array.isArray(value.desktop.interactions) &&
            value.desktop.interactions.every(isCoreInteraction))) &&
        (value.desktop.interactionRevision === undefined ||
          integer(value.desktop.interactionRevision)) &&
        (value.desktop.archived === undefined || typeof value.desktop.archived === "boolean"))) &&
    (value.conversation == null ||
      value.conversation.policy === undefined ||
      (modelRecord(value.conversation.policy) &&
        (value.conversation.policy.kind === undefined ||
          typeof value.conversation.policy.kind === "string")))
  );
}
function historyItem(value: unknown): value is HistoryItem {
  return isCoreItem(value) && (value.type !== "historyDeferred" || isDeferredItem(value));
}
export function isDeferredItem(value: unknown): value is DeferredItem {
  return (
    isCoreItem(value) &&
    value.type === "historyDeferred" &&
    typeof value.cursor === "string" &&
    typeof value.version === "string" &&
    integer(value.totalBytes) &&
    (value.preview === undefined ||
      (isCoreItem(value.preview) &&
        value.preview.id === value.id &&
        value.preview.type === value.originalType))
  );
}
export function readThreadList(value: unknown): {
  data: HistorySummary[];
  nextCursor?: string | null;
} {
  if (
    !modelRecord(value) ||
    !Array.isArray(value.data) ||
    !value.data.every(historySummary) ||
    (value.nextCursor != null && typeof value.nextCursor !== "string")
  )
    throw historyFailure("会话列表结构无效。");
  return { ...value, data: value.data, nextCursor: value.nextCursor };
}
export type HistoryNotification = Record<string, unknown> & {
  threadId?: string;
  thread?: HistorySummary;
  turn?: CoreTurn;
  turnId?: string;
  interaction?: CoreInteraction;
  configuration?: Configuration;
  task?: CoreTask;
};
export function isHistoryNotification(value: unknown): value is HistoryNotification {
  return (
    modelRecord(value) &&
    (value.threadId === undefined || typeof value.threadId === "string") &&
    (value.turnId === undefined || typeof value.turnId === "string") &&
    (value.thread === undefined || historySummary(value.thread)) &&
    (value.turn === undefined || isCoreTurn(value.turn)) &&
    (value.interaction === undefined || isCoreInteraction(value.interaction)) &&
    (value.configuration === undefined || isConfiguration(value.configuration)) &&
    (value.task === undefined || isCoreTask(value.task))
  );
}

export type ObservedTask = CoreTask & {
  mode?: string;
  runs: Array<{ id: string; status: string; threadId?: string | null; [key: string]: unknown }>;
};
export function readObservedTasks(value: unknown): ObservedTask[] {
  if (!Array.isArray(value) || !value.every(isObservedTask))
    throw historyFailure("任务通知列表结构无效。");
  return value;
}
function isObservedTask(value: unknown): value is ObservedTask {
  return (
    isCoreTask(value) &&
    (value.mode === undefined || typeof value.mode === "string") &&
    Array.isArray(value.runs) &&
    value.runs.every(
      (run) =>
        modelRecord(run) &&
        typeof run.id === "string" &&
        typeof run.status === "string" &&
        (run.threadId == null || typeof run.threadId === "string"),
    )
  );
}
export function readHistoryInteractions(value: unknown): CoreInteractions {
  if (!isCoreInteractions(value)) throw historyFailure("会话交互结构无效。");
  return value;
}

export function readInheritedHistoryPage(
  value: unknown,
): HistoryCursor & { data: (HistoryEntry | HistoryFragmentEntry)[] } {
  if (
    !modelRecord(value) ||
    !historyCursor(value) ||
    !Array.isArray(value.data) ||
    !value.data.every((entry) => historyEntry(entry) || historyFragmentEntry(entry))
  )
    throw historyFailure("继承历史页结构无效。");
  return { ...value, data: value.data };
}
