import { useEffect, useRef } from "react";

export type IdleTaskOptions = {
  /**
   * requestIdleCallback 等待空闲的超时上限（毫秒）。
   * 未提供时默认 1000ms；显式传 0 表示不设强制超时，仅在主线程真正空闲时执行（遵循 W3C 规范）。
   */
  timeoutMs?: number;
  /** 不支持 requestIdleCallback 时（如 Safari / 部分测试环境）的延迟毫秒数，默认 150ms。 */
  fallbackDelayMs?: number;
};

export type UseIdleTaskOptions = IdleTaskOptions & {
  /** 是否允许调度该空闲任务，默认 true；从 false 变为 true 时调度一次，变为 false 或卸载时取消。 */
  enabled?: boolean;
};

const DEFAULT_IDLE_TIMEOUT_MS = 1000;
const DEFAULT_FALLBACK_DELAY_MS = 150;

/** 在浏览器主线程空闲期调度一次性低优先级任务；返回幂等取消函数。 */
export function scheduleIdleTask(task: () => void, options?: IdleTaskOptions): () => void {
  const rawTimeout = options?.timeoutMs;
  const timeoutMs =
    rawTimeout === undefined
      ? DEFAULT_IDLE_TIMEOUT_MS
      : Number.isFinite(rawTimeout)
        ? Math.max(0, rawTimeout)
        : DEFAULT_IDLE_TIMEOUT_MS;
  const rawFallback = options?.fallbackDelayMs;
  const fallbackDelayMs =
    rawFallback === undefined
      ? DEFAULT_FALLBACK_DELAY_MS
      : Number.isFinite(rawFallback)
        ? Math.max(0, rawFallback)
        : DEFAULT_FALLBACK_DELAY_MS;
  let settled = false;

  const run = () => {
    if (settled) return;
    settled = true;
    task();
  };

  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    const id =
      timeoutMs > 0
        ? window.requestIdleCallback(run, { timeout: timeoutMs })
        : window.requestIdleCallback(run);
    return () => {
      if (settled) return;
      settled = true;
      window.cancelIdleCallback?.(id);
    };
  }

  const timer = setTimeout(run, fallbackDelayMs);
  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
  };
}

/** 调度一次性延迟任务并返回幂等取消函数，集中封装浏览器/Node 定时器生命周期（R-CHECK-023）。 */
export function scheduleDelayedTask(task: () => void, delayMs: number): () => void {
  const ms = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    task();
  }, ms);
  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
  };
}

/** 声明式空闲任务原语：当 enabled 为 true 时调度一次空闲任务，卸载或禁用时自动取消；内联回调变更不会重置调度。 */
export function useIdleTask(task: () => void, options?: UseIdleTaskOptions): void {
  const enabled = options?.enabled ?? true;
  const timeoutMs = options?.timeoutMs;
  const fallbackDelayMs = options?.fallbackDelayMs;
  const taskRef = useRef(task);

  useEffect(() => {
    taskRef.current = task;
  });

  useEffect(() => {
    if (!enabled) return;
    return scheduleIdleTask(() => taskRef.current(), { timeoutMs, fallbackDelayMs });
  }, [enabled, timeoutMs, fallbackDelayMs]);
}
