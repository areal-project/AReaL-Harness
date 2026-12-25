// 遮挡或冻结页面可能同时暂停 rAF 和页面定时器。由 Node 限时，超时不能冒充真实绘制帧。
/**
 * @template T
 * @param {Promise<T>} sampling
 * @returns {Promise<T>}
 */
export async function withFrameTimeout(sampling) {
  const timeoutMs = 10_000;
  let timer;
  try {
    return await Promise.race([
      sampling,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Animation frame wait timed out after " + timeoutMs + "ms")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function evaluateFrames(target, ...args) {
  return withFrameTimeout(target.evaluate(...args));
}

export function waitForPaint(target) {
  return evaluateFrames(
    target,
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}
