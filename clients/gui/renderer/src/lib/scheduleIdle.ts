export type IdleTaskOptions = {
  /** requestIdleCallback 等待空闲的上限（毫秒），超时后允许浏览器尽快执行。 */
  timeoutMs?: number;
  /** 不支持 requestIdleCallback 时（如 Safari / 部分测试环境）的延迟毫秒数。 */
  fallbackDelayMs?: number;
};

const DEFAULT_IDLE_TIMEOUT_MS = 1000;
const DEFAULT_FALLBACK_DELAY_MS = 150;

/** 在浏览器主线程空闲期调度一次性低优先级任务；返回幂等取消函数。 */
export function scheduleIdleTask(task: () => void, options?: IdleTaskOptions): () => void {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const fallbackDelayMs = options?.fallbackDelayMs ?? DEFAULT_FALLBACK_DELAY_MS;
  let settled = false;

  const run = () => {
    if (settled) return;
    settled = true;
    task();
  };

  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout: timeoutMs });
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
