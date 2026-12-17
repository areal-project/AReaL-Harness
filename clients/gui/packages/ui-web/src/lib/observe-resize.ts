import { flushSync } from "react-dom";

export type ObserveResizeOptions = ResizeObserverOptions & {
  /**
   * 尺寸回调提交模式：
   * - `"sync"`（默认）：通过 `flushSync` 在绘制前同步提交 React 状态，保持既有前绘契约。
   * - `"none"`：直接调用回调，仅适用于不依赖同步 React 提交的调用方（如仅更新 ref 或已通过 rAF 调度）。
   */
  flush?: "sync" | "none";
};

/** 在尺寸通知阶段提交布局状态，避免下一帧才更新依赖尺寸的 DOM。 */
export function observeResize(
  targets: Element | readonly Element[],
  callback: ResizeObserverCallback,
  options?: ObserveResizeOptions,
): () => void {
  const { flush = "sync", ...observerOptions } = options ?? {};
  const observer = new ResizeObserver((entries, source) => {
    if (flush === "none") {
      callback(entries, source);
      return;
    }
    flushSync(() => callback(entries, source));
  });
  const elements = Array.isArray(targets) ? targets : [targets];
  const hasObserverOptions = Object.keys(observerOptions).length > 0;
  for (const target of elements) {
    if (hasObserverOptions) observer.observe(target, observerOptions);
    else observer.observe(target);
  }
  return () => observer.disconnect();
}
