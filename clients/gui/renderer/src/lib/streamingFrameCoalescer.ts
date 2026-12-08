import { isTextAppendContinuation, type SessionRead } from "@areal/client";
import type { Observation } from "../host-services.js";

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
    return next.length > previous.length && next.startsWith(previous);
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
  push(value: T): void;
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
  } = {},
): StreamingFrameCoalescer<T> {
  let scheduledHandle: number | null = null;
  let hasValue = false;
  let latestValue: T | undefined;
  let lastCommitAt = -Infinity;

  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const runCommit = () => {
    if (!hasValue) return;
    const next = latestValue as T;
    hasValue = false;
    latestValue = undefined;
    lastCommitAt = now();
    commit(next);
  };

  const scheduleTick = () => {
    scheduledHandle = scheduler.schedule(() => {
      scheduledHandle = null;
      if (!hasValue) return;
      if (minIntervalMs > 0 && now() - lastCommitAt < minIntervalMs) {
        // 高刷屏（60–120Hz）下将流式合批收敛到 ~30fps，避免连续多帧重绘；终态仍经 flush() 立即送达。
        scheduleTick();
        return;
      }
      runCommit();
    });
  };

  const flush = () => {
    if (scheduledHandle !== null) {
      scheduler.cancel(scheduledHandle);
      scheduledHandle = null;
    }
    runCommit();
  };

  return {
    push(value: T) {
      latestValue = value;
      hasValue = true;
      if (scheduledHandle !== null) return;
      scheduleTick();
    },
    flush,
    cancel() {
      if (scheduledHandle !== null) {
        scheduler.cancel(scheduledHandle);
        scheduledHandle = null;
      }
      hasValue = false;
      latestValue = undefined;
    },
    hasPending() {
      return hasValue;
    },
  };
}
