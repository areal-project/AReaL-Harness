import { useEffect, useRef } from "react";

export type PollingOptions = {
  /** 两次轮询完成后的等待间隔（毫秒）。 */
  intervalMs: number;
  /** 是否启用轮询，默认 true；变为 false 时中止当前 signal 并取消待执行定时器。 */
  enabled?: boolean;
  /** 启用时是否立即执行首轮，默认 true；设为 false 则等待一个 intervalMs 后开始。 */
  immediate?: boolean;
  /** 变更时中止旧轮询并立即开启新一轮（如切换 projectId / threadId 或重新绑定读取函数）。 */
  restartKey?: unknown;
  /** 单次轮询抛错时的回调；异常不会终止后续轮询。 */
  onError?: (error: unknown) => void;
  /** 轮询停止或卸载时调用，便于调用方同步递增代际或清理关联状态。 */
  onStop?: () => void;
};

/** 串行轮询原语：等待单次异步任务完成后再调度下一轮，并在停止/卸载时中止 signal 并清理定时器。 */
export function usePolling(
  task: (signal: AbortSignal) => void | Promise<void>,
  options: PollingOptions,
): void {
  const { intervalMs, enabled = true, immediate = true, restartKey, onError, onStop } = options;
  const taskRef = useRef(task);
  const onErrorRef = useRef(onError);
  const onStopRef = useRef(onStop);

  // 先于轮询 effect 同步最新回调，避免渲染期写 ref，也避免内联函数反复重启轮询。
  useEffect(() => {
    taskRef.current = task;
    onErrorRef.current = onError;
    onStopRef.current = onStop;
  });

  useEffect(() => {
    if (!enabled) return;
    const delayMs = Number.isFinite(intervalMs) ? Math.max(0, intervalMs) : 0;
    const controller = new AbortController();
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (!active) return;
      timer = setTimeout(() => {
        timer = undefined;
        void run();
      }, delayMs);
    };

    const run = async () => {
      if (!active) return;
      try {
        await taskRef.current(controller.signal);
      } catch (error) {
        if (active) onErrorRef.current?.(error);
      } finally {
        scheduleNext();
      }
    };

    if (immediate) {
      void run();
    } else {
      scheduleNext();
    }

    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      onStopRef.current?.();
    };
  }, [enabled, intervalMs, immediate, restartKey]);
}

/**
 * 可见态受控节拍器：仅在文档可见时按固定间隔触发回调，切后台自动暂停，回到前台立即同步并恢复。
 * 返回清理函数，供模块级共享时钟等非组件生命周期复用。
 */
export function startVisibleInterval(intervalMs: number, onTick: () => void): () => void {
  const delayMs = Number.isFinite(intervalMs) ? Math.max(0, intervalMs) : 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

  const stop = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const start = () => {
    if (timer !== null || isHidden()) return;
    timer = setInterval(() => {
      if (isHidden()) {
        stop();
        return;
      }
      onTick();
    }, delayMs);
  };

  const handleVisibility = () => {
    if (isHidden()) {
      stop();
      return;
    }
    onTick();
    start();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibility);
  }
  start();

  return () => {
    stop();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibility);
    }
  };
}
