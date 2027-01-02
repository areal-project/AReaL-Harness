const MIN_CHARS_PER_SEC = 26;
const MAX_CHARS_PER_SEC = 2400;
const DEFAULT_FRAME_MS = 16;
const MAX_FRAME_MS = 100;

function scheduleFrame(run: () => void) {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(run);
    return () => cancelAnimationFrame(id);
  }
  const timer = setTimeout(run, DEFAULT_FRAME_MS);
  return () => clearTimeout(timer);
}

function defaultNow(): number {
  return typeof performance === "object" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** 按当前积压字符数计算自适应排水速率（chars/sec），兼顾低速平滑与突发高吞吐。 */
export function streamVelocityCharsPerSec(backlog: number): number {
  return Math.min(MAX_CHARS_PER_SEC, Math.max(MIN_CHARS_PER_SEC, backlog * 5 + 18));
}

export type StreamSmootherOptions = {
  now?: () => number;
  reduceMotion?: () => boolean;
};

// 只缓存展示层后缀。回执、复制和持久化始终使用完整的 Host 文本。
export function createStreamSmoother(
  append: (text: string) => void,
  schedule = scheduleFrame,
  onStreamFrame?: () => void,
  options?: StreamSmootherOptions,
) {
  const now = options?.now ?? defaultNow;
  const isReducedMotion = options?.reduceMotion ?? (() => false);
  let buffer = "";
  let carry = 0;
  let scheduledAt: number | undefined;
  let lastFrameAt: number | undefined;
  let cancel: (() => void) | undefined;
  let disposed = false;

  function drainAll(notifyFrame = false) {
    cancel?.();
    cancel = undefined;
    const rest = buffer;
    buffer = "";
    carry = 0;
    scheduledAt = undefined;
    lastFrameAt = undefined;
    if (rest) {
      append(rest);
      if (notifyFrame) onStreamFrame?.();
    }
  }

  function frame() {
    cancel = undefined;
    if (!buffer) {
      carry = 0;
      scheduledAt = undefined;
      lastFrameAt = undefined;
      return;
    }
    if (isReducedMotion()) {
      drainAll(true);
      return;
    }
    const currentNow = now();
    const refTime = lastFrameAt ?? scheduledAt;
    const rawDt = refTime === undefined ? DEFAULT_FRAME_MS : currentNow - refTime;
    lastFrameAt = currentNow;
    const dtMs = rawDt >= 1 ? Math.min(MAX_FRAME_MS, rawDt) : DEFAULT_FRAME_MS;
    const budget = carry + (streamVelocityCharsPerSec(buffer.length) * dtMs) / 1000;
    let n = Math.floor(budget);
    carry = budget - n;

    if (n > 0) {
      if (n >= buffer.length) {
        n = buffer.length;
        carry = 0;
        scheduledAt = undefined;
        lastFrameAt = undefined;
      } else if (/[\uDC00-\uDFFF]/.test(buffer[n])) {
        // 不能把代理对拆给两次原生 append。
        n++;
      }
      const part = buffer.slice(0, n);
      buffer = buffer.slice(n);
      append(part);
      onStreamFrame?.();
    }
    if (buffer && !cancel) {
      cancel = schedule(frame);
    } else if (!buffer) {
      carry = 0;
      scheduledAt = undefined;
      lastFrameAt = undefined;
    }
  }

  function flush() {
    drainAll(false);
  }

  return {
    push(text: string) {
      if (disposed || !text) return;
      buffer += text;
      if (isReducedMotion()) {
        drainAll(true);
        return;
      }
      if (!cancel) {
        scheduledAt = now();
        cancel = schedule(frame);
      }
    },
    pending: () => !!buffer,
    flush,
    dispose() {
      disposed = true;
      flush();
    },
  };
}
