import { useRef, type MouseEventHandler } from "react";

type Click = Pick<MouseEvent, "clientX" | "clientY" | "timeStamp" | "detail">;

export function isRepeatedSendClick(send: Click, stop: Click) {
  const elapsed = stop.timeStamp - send.timeStamp;
  return (
    send.detail > 0 &&
    stop.detail > 0 &&
    elapsed >= 0 &&
    elapsed <= (stop.detail > 1 ? 500 : 250) &&
    Math.hypot(stop.clientX - send.clientX, stop.clientY - send.clientY) <= 4
  );
}

export function useSendClickGuard(): MouseEventHandler<HTMLDivElement> {
  const last = useRef<(Click & { mode: string }) | null>(null);
  return (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    const previous = last.current;
    last.current = null;
    if (!button || !event.currentTarget.contains(button)) return;
    // 动作切换会原地换节点，浏览器可能重新计数。键盘和移开的指针立即生效。
    const mode = button.dataset.actionMode;
    if (
      previous &&
      (((previous.mode === "send" || previous.mode === "continue") && mode === "stop") ||
        (previous.mode === "stop" && mode === "continue")) &&
      isRepeatedSendClick(previous, event)
    ) {
      event.stopPropagation();
      last.current = previous;
      return;
    }
    if (mode === "send" || mode === "continue" || mode === "stop") {
      const { clientX, clientY, timeStamp, detail } = event;
      last.current = { mode, clientX, clientY, timeStamp, detail };
    }
  };
}
