import { useCallback, useEffect, useRef, type MouseEventHandler, type RefObject } from "react";

/** 停止按钮点击落地后的防误点保护窗（ms），避免连点 Stop 误触刚切出的 Send/Continue/Resume。 */
export const STOP_LANDED_CLICK_GUARD_MS = 500;

type Click = Pick<MouseEvent, "clientX" | "clientY" | "timeStamp" | "detail">;
type StopClick = Click & { landedAt?: number };

export function isRepeatedSendClick(send: Click, stop: Click) {
  const elapsed = stop.timeStamp - send.timeStamp;
  return (
    send.detail > 0 &&
    stop.detail > 0 &&
    elapsed >= 0 &&
    elapsed <= (stop.detail > 1 ? STOP_LANDED_CLICK_GUARD_MS : 250) &&
    Math.hypot(stop.clientX - send.clientX, stop.clientY - send.clientY) <= 4
  );
}

export function isPostStopGuardedClick(stop: StopClick, next: Click) {
  const fromClick = next.timeStamp - stop.timeStamp;
  const fromLanded =
    stop.landedAt !== undefined ? next.timeStamp - stop.landedAt : Number.POSITIVE_INFINITY;
  const withinWindow =
    (fromClick >= 0 && fromClick <= STOP_LANDED_CLICK_GUARD_MS) ||
    (stop.landedAt !== undefined &&
      next.timeStamp >= stop.timeStamp &&
      fromLanded <= STOP_LANDED_CLICK_GUARD_MS);
  return (
    stop.detail > 0 &&
    next.detail > 0 &&
    withinWindow &&
    Math.hypot(next.clientX - stop.clientX, next.clientY - stop.clientY) <= 12
  );
}

export function useSendClickGuard(
  toolbarRef?: RefObject<HTMLDivElement | null>,
  watch?: unknown,
): {
  onClickCapture: MouseEventHandler<HTMLDivElement>;
  reset: () => void;
} {
  const last = useRef<(StopClick & { mode: string }) | null>(null);
  const wasStopRef = useRef(false);
  useEffect(() => {
    const root = toolbarRef?.current;
    if (!root) {
      wasStopRef.current = false;
      return;
    }
    const hasStop = Boolean(root.querySelector('button[data-action-mode="stop"]'));
    // Stop 点击后若经历异步停机（如 Core cancel grace）才落地切出 Continue/Send，
    // 500ms 防误点保护窗从 Stop 真正落地切换起算，避免滞后切换时漏防。
    if (wasStopRef.current && !hasStop && last.current?.mode === "stop") {
      last.current = { ...last.current, landedAt: performance.now() };
    }
    wasStopRef.current = hasStop;
  }, [toolbarRef, watch]);
  const reset = useCallback(() => {
    last.current = null;
  }, []);
  const onClickCapture: MouseEventHandler<HTMLDivElement> = (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    const previous = last.current;
    last.current = null;
    if (!button || !event.currentTarget.contains(button)) return;
    // 动作切换会原地换节点，浏览器可能重新计数。键盘和移开的指针立即生效。
    const mode = button.dataset.actionMode;
    if (
      previous &&
      previous.mode === "stop" &&
      (mode === "send" || mode === "continue" || mode === "resume") &&
      isPostStopGuardedClick(previous, event)
    ) {
      event.stopPropagation();
      event.preventDefault();
      last.current = previous;
      return;
    }
    if (
      previous &&
      (previous.mode === "send" || previous.mode === "continue") &&
      mode === "stop" &&
      isRepeatedSendClick(previous, event)
    ) {
      event.stopPropagation();
      last.current = previous;
      return;
    }
    if (mode === "send" || mode === "continue" || mode === "stop" || mode === "resume") {
      const { clientX, clientY, timeStamp, detail } = event;
      last.current = { mode, clientX, clientY, timeStamp, detail };
    }
  };
  return { onClickCapture, reset };
}
