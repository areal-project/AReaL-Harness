import type { SessionRead } from "@areal/client";
import type { Observation } from "../host-services.js";

// 只延后同一订阅中正在输出的正文；新轮次、错误和状态更新都立即送达。
export function isStreamingContinuation(
  previous: SessionRead | undefined,
  next: SessionRead,
  before: Observation | undefined,
  after: Observation,
) {
  const oldTurn = before?.thread.turns.at(-1);
  const turn = after.thread.turns.at(-1);
  const oldItem = oldTurn?.items.at(-1);
  const item = turn?.items.at(-1);
  return (
    previous?.subscriptionId === next.subscriptionId &&
    previous.connectionId === next.connectionId &&
    previous.gatewayGeneration === next.gatewayGeneration &&
    previous.serviceGeneration === next.serviceGeneration &&
    previous.projectId === next.projectId &&
    previous.threadId === next.threadId &&
    next.sequence === previous.sequence + 1 &&
    !!turn &&
    !!oldTurn &&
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
    ((item.type === "agentMessage" &&
      typeof item.text === "string" &&
      item.text !== oldItem.text) ||
      (item.type === "reasoning" &&
        (item.content !== oldItem.content || item.summary !== oldItem.summary)))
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
): StreamingFrameCoalescer<T> {
  let scheduledHandle: number | null = null;
  let hasValue = false;
  let latestValue: T | undefined;

  const flush = () => {
    if (scheduledHandle !== null) {
      scheduler.cancel(scheduledHandle);
      scheduledHandle = null;
    }
    if (!hasValue) return;
    const next = latestValue as T;
    hasValue = false;
    latestValue = undefined;
    commit(next);
  };

  return {
    push(value: T) {
      latestValue = value;
      hasValue = true;
      if (scheduledHandle !== null) return;
      scheduledHandle = scheduler.schedule(() => {
        scheduledHandle = null;
        if (!hasValue) return;
        const next = latestValue as T;
        hasValue = false;
        latestValue = undefined;
        commit(next);
      });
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
