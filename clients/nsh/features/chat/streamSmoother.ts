function scheduleFrame(run: () => void) {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(run);
    return () => cancelAnimationFrame(id);
  }
  const timer = setTimeout(run, 16);
  return () => clearTimeout(timer);
}

// 只缓存展示层后缀。回执、复制和持久化始终使用完整的 Host 文本。
export function createStreamSmoother(append: (text: string) => void, schedule = scheduleFrame, onStreamFrame?: () => void) {
  let buffer = "";
  let cancel: (() => void) | undefined;
  let disposed = false;
  function frame() {
    cancel = undefined;
    if (!buffer) return;
    let n = Math.max(8, Math.ceil(buffer.length / 3));
    // 不能把代理对拆给两次原生 append。
    if (n < buffer.length && /[\uDC00-\uDFFF]/.test(buffer[n])) n++;
    const part = buffer.slice(0, n);
    buffer = buffer.slice(n);
    append(part);
    onStreamFrame?.();
    if (buffer && !cancel) cancel = schedule(frame);
  }
  function flush() {
    cancel?.();
    cancel = undefined;
    const rest = buffer;
    buffer = "";
    if (rest) append(rest);
  }
  return {
    push(text: string) {
      if (disposed || !text) return;
      buffer += text;
      cancel ??= schedule(frame);
    },
    pending: () => !!buffer,
    flush,
    dispose() {
      disposed = true;
      flush();
    },
  };
}
