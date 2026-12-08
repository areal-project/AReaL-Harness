/**
 * 流式渲染帧合批器：在同一帧内到达的多条高频 `session.updated` 快照合并为单次刷新，
 * 终态（完成/中断/切会话）可调用 `flush()` 立即落盘，避免 120Hz 高频流式推送造成多余 React 提交。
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
