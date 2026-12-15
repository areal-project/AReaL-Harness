import { isTextAppendContinuation, type SessionRead } from "@areal/client";
import type { Observation } from "../host-services.js";
import { scheduleDelayedTask } from "./scheduleIdle.js";

function samePrefixEntries(
  previous: ReadonlyArray<{ id?: unknown; status?: unknown; error?: unknown }>,
  next: ReadonlyArray<{ id?: unknown; status?: unknown; error?: unknown }>,
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length - 1; i += 1) {
    const a = previous[i];
    const b = next[i];
    if (a === b) continue;
    if (!a || !b || a.id !== b.id || a.status !== b.status || a.error !== b.error) return false;
  }
  return true;
}

function isStrictTextExtension(previous: unknown, next: unknown): boolean {
  if (typeof previous === "string" && typeof next === "string") {
    // 无增量来源标记时仍须逐字核对前缀。长串直接比较切片，避免 startsWith 逐字符扫描。
    return next.length > previous.length && next.slice(0, previous.length) === previous;
  }
  if (Array.isArray(previous) && Array.isArray(next)) {
    if (next.length < previous.length || next.length === 0) return false;
    for (let i = 0; i < previous.length - 1; i += 1) {
      if (previous[i] !== next[i]) return false;
    }
    if (previous.length === 0) return next.length > 0;
    const prevTail = previous[previous.length - 1];
    const nextAtPrevTail = next[previous.length - 1];
    if (next.length > previous.length) return prevTail === nextAtPrevTail;
    return (
      typeof prevTail === "string" &&
      typeof nextAtPrevTail === "string" &&
      nextAtPrevTail.length > prevTail.length &&
      nextAtPrevTail.startsWith(prevTail)
    );
  }
  return false;
}

// 只延后同一订阅中尾部纯增量流式输出；同批内任一前置 Turn/Item 变更、整段替换、错误或终态均立即送达。
export function isStreamingContinuation(
  previous: SessionRead | undefined,
  next: SessionRead,
  before: Observation | undefined,
  after: Observation,
) {
  const oldTurns = before?.thread.turns;
  const nextTurns = after.thread.turns;
  if (!oldTurns || !samePrefixEntries(oldTurns, nextTurns)) return false;
  const oldTurn = oldTurns.at(-1);
  const turn = nextTurns.at(-1);
  if (!oldTurn || !turn || !samePrefixEntries(oldTurn.items, turn.items)) return false;
  const oldItem = oldTurn.items.at(-1);
  const item = turn.items.at(-1);
  const isStrictAgentAppend =
    item?.type === "agentMessage" &&
    (isTextAppendContinuation(oldItem, item) || isStrictTextExtension(oldItem?.text, item.text));
  const isStrictReasoningAppend =
    item?.type === "reasoning" &&
    (isStrictTextExtension(oldItem?.content, item.content) ||
      isStrictTextExtension(oldItem?.summary, item.summary));
  return (
    previous?.subscriptionId === next.subscriptionId &&
    previous.connectionId === next.connectionId &&
    previous.gatewayGeneration === next.gatewayGeneration &&
    previous.serviceGeneration === next.serviceGeneration &&
    previous.projectId === next.projectId &&
    previous.threadId === next.threadId &&
    next.sequence === previous.sequence + 1 &&
    turn.id === oldTurn.id &&
    turn.status === "inProgress" &&
    oldTurn.status === turn.status &&
    !turn.error &&
    !after.error &&
    !after.thread.error &&
    after.thread.activity !== "failed" &&
    before?.thread.desktop?.queue?.revision === after.thread.desktop?.queue?.revision &&
    before?.thread.desktop?.interactionRevision === after.thread.desktop?.interactionRevision &&
    before?.thread.desktop?.configuration?.revision ===
      after.thread.desktop?.configuration?.revision &&
    !!item &&
    !!oldItem &&
    item.id === oldItem.id &&
    item.type === oldItem.type &&
    item.phase === oldItem.phase &&
    !item.error &&
    (isStrictAgentAppend || isStrictReasoningAppend)
  );
}

const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";

/** 不可见思考增量（未闭合 `<think>` 或无摘要变化的 `reasoning.content`）的慢节流窗口（ms）。 */
export const HIDDEN_THINKING_COALESCE_MS = 1000;

type OpenThinkState = { bodyStart: number; hasContent: boolean } | null;
const openThinkStates = new WeakMap<object, OpenThinkState>();

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 11;
}

function hasNonWhitespaceSlice(text: string, from: number): boolean {
  for (let i = from; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isAsciiWhitespace(code)) continue;
    if (code > 127) return text.slice(i).trim().length > 0;
    return true;
  }
  return false;
}

function sameStringArray(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function computeOpenThinkState(text: string): OpenThinkState {
  let cursor = 0;
  while (cursor < text.length && isAsciiWhitespace(text.charCodeAt(cursor))) cursor += 1;
  if (cursor < text.length && text.charCodeAt(cursor) > 127) {
    const trimmed = text.trimStart();
    cursor = text.length - trimmed.length;
  }
  if (!text.startsWith(OPEN_THINK_TAG, cursor)) return null;
  const bodyStart = cursor + OPEN_THINK_TAG.length;
  if (text.indexOf(CLOSE_THINK_TAG, bodyStart) >= 0) return null;
  return { bodyStart, hasContent: hasNonWhitespaceSlice(text, bodyStart) };
}

/**
 * O(delta) 判断单条尾项增量是否完全处于不可见的思考态延续中：
 * - `agentMessage`：前驱已处于含非空内容的未闭合开头 `<think>` 块，且新追加后缀未出现 `</think>`；
 * - `reasoning`：前驱已有思考内容、`summary` 未变化且仅 `content` 追加。
 * 首次进入思考态或 `</think>` 闭合时一律返回 `false`，确保“正在思考…”与可见回复零延迟呈现。
 */
export function isHiddenThinkingAppendContinuation(
  previousItem:
    | {
        id?: unknown;
        type?: unknown;
        phase?: unknown;
        text?: unknown;
        summary?: unknown;
        content?: unknown;
        error?: unknown;
      }
    | null
    | undefined,
  nextItem:
    | {
        id?: unknown;
        type?: unknown;
        phase?: unknown;
        text?: unknown;
        summary?: unknown;
        content?: unknown;
        error?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!previousItem || !nextItem || previousItem.id !== nextItem.id || nextItem.error) return false;
  if (previousItem.type === "agentMessage" && nextItem.type === "agentMessage") {
    if (previousItem.phase !== nextItem.phase) return false;
    const prevText = previousItem.text;
    const nextText = nextItem.text;
    if (typeof prevText !== "string" || typeof nextText !== "string") return false;
    if (
      !isTextAppendContinuation(previousItem, nextItem) &&
      !isStrictTextExtension(prevText, nextText)
    ) {
      return false;
    }
    let prevState = openThinkStates.get(previousItem);
    if (prevState === undefined) {
      prevState = computeOpenThinkState(prevText);
      openThinkStates.set(previousItem, prevState);
    }
    if (!prevState) {
      // 前驱尚未进入 <think> 时，nextItem 可能正好开启 <think>，不提前写入 null，留待下一次延续再判定。
      return false;
    }
    // 仅扫描新追加后缀及其跨边界前 7 字节，避免对 50KB–500KB 思考文本执行 O(N) 全串重扫。
    const scanFrom = Math.max(prevState.bodyStart, prevText.length - (CLOSE_THINK_TAG.length - 1));
    if (nextText.indexOf(CLOSE_THINK_TAG, scanFrom) >= 0) {
      openThinkStates.set(nextItem, null);
      return false;
    }
    const nextHasContent = prevState.hasContent || hasNonWhitespaceSlice(nextText, prevText.length);
    openThinkStates.set(nextItem, { bodyStart: prevState.bodyStart, hasContent: nextHasContent });
    return prevState.hasContent && nextHasContent;
  }
  if (previousItem.type === "reasoning" && nextItem.type === "reasoning") {
    if (!sameStringArray(previousItem.summary, nextItem.summary)) return false;
    if (!isStrictTextExtension(previousItem.content, nextItem.content)) return false;
    const prevContent = Array.isArray(previousItem.content) ? previousItem.content : [];
    const prevSummary = Array.isArray(previousItem.summary) ? previousItem.summary : [];
    const prevVisible =
      prevSummary.some((part) => typeof part === "string" && part.trim().length > 0) ||
      prevContent.some((part) => typeof part === "string" && part.trim().length > 0);
    return prevVisible;
  }
  return false;
}

/**
 * 流式渲染帧合批器：在同一帧内到达的多条高频 `session.updated` 快照合并为单次刷新，
 * 终态（完成/中断/切会话）可调用 `flush()` 立即通知订阅者，避免 120Hz 高频流式推送造成多余 React 提交。
 */
export type FrameScheduler = {
  schedule(callback: () => void): number;
  cancel(handle: number): void;
};

let microtaskSeq = 0;
const cancelledMicrotasks = new Set<number>();

const defaultScheduler: FrameScheduler = {
  schedule(callback) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      return globalThis.requestAnimationFrame(() => callback());
    }
    const handle = ++microtaskSeq;
    queueMicrotask(() => {
      if (cancelledMicrotasks.delete(handle)) return;
      callback();
    });
    return handle;
  },
  cancel(handle) {
    if (typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(handle);
      return;
    }
    cancelledMicrotasks.add(handle);
  },
};

export type StreamingFrameCoalescer<T> = {
  push(value: T, options?: { minIntervalMs?: number }): void;
  flush(): void;
  cancel(): void;
  hasPending(): boolean;
};

export function createStreamingFrameCoalescer<T>(
  commit: (latest: T) => void,
  scheduler: FrameScheduler = defaultScheduler,
  {
    minIntervalMs = scheduler === defaultScheduler &&
    typeof globalThis.requestAnimationFrame === "function"
      ? 32
      : 0,
    now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
    scheduleDelay,
    cancelDelay,
  }: {
    minIntervalMs?: number;
    now?: () => number;
    scheduleDelay?: (callback: () => void, ms: number) => number;
    cancelDelay?: (handle: number) => void;
  } = {},
): StreamingFrameCoalescer<T> {
  let scheduledHandle: number | null = null;
  let cancelPendingDelay: (() => void) | null = null;
  let activeIntervalMs = minIntervalMs;
  let hasValue = false;
  let latestValue: T | undefined;
  let lastCommitAt = -Infinity;

  const clearScheduled = () => {
    if (scheduledHandle !== null) {
      scheduler.cancel(scheduledHandle);
      scheduledHandle = null;
    }
    if (cancelPendingDelay !== null) {
      cancelPendingDelay();
      cancelPendingDelay = null;
    }
  };

  const runCommit = () => {
    if (!hasValue) return;
    const next = latestValue as T;
    hasValue = false;
    latestValue = undefined;
    lastCommitAt = now();
    commit(next);
  };

  const scheduleFrame = () => {
    if (scheduledHandle !== null) return;
    scheduledHandle = scheduler.schedule(() => {
      scheduledHandle = null;
      if (!hasValue) return;
      runCommit();
    });
  };

  const scheduleWithInterval = (targetIntervalMs: number) => {
    activeIntervalMs = targetIntervalMs;
    const remaining = targetIntervalMs > 0 ? targetIntervalMs - (now() - lastCommitAt) : 0;
    if (remaining > 0) {
      // 使用单次定时器等待节流窗口，避免在 60–120Hz 刷新率下通过 rAF 空转唤醒主线程与合成器。
      if (cancelPendingDelay !== null) return;
      const fire = () => {
        cancelPendingDelay = null;
        if (!hasValue) return;
        scheduleFrame();
      };
      if (scheduleDelay) {
        const handle = scheduleDelay(fire, remaining);
        cancelPendingDelay = () => cancelDelay?.(handle);
      } else {
        cancelPendingDelay = scheduleDelayedTask(fire, remaining);
      }
      return;
    }
    scheduleFrame();
  };

  const flush = () => {
    clearScheduled();
    runCommit();
  };

  return {
    push(value: T, options?: { minIntervalMs?: number }) {
      latestValue = value;
      hasValue = true;
      const targetIntervalMs = options?.minIntervalMs ?? minIntervalMs;
      if (scheduledHandle !== null) return;
      if (cancelPendingDelay !== null) {
        if (targetIntervalMs >= activeIntervalMs) return;
        // 可见文本到达时立即抢占更慢的思考节流定时器，保证正常流式正文零感知延迟。
        cancelPendingDelay();
        cancelPendingDelay = null;
      }
      scheduleWithInterval(targetIntervalMs);
    },
    flush,
    cancel() {
      clearScheduled();
      hasValue = false;
      latestValue = undefined;
      lastCommitAt = -Infinity;
    },
    hasPending() {
      return hasValue;
    },
  };
}
