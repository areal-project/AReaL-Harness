// 遮挡或冻结页面可能同时暂停 rAF 和页面定时器。由 Node 限时，超时不能冒充真实绘制帧。
export async function evaluateFrames(target, ...args) {
  const timeoutMs = 10_000;
  let timer;
  try {
    return await Promise.race([
      target.evaluate(...args),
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

export function waitForPaint(target) {
  return evaluateFrames(
    target,
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}
