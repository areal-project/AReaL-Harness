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
  const sent = useRef<Click | null>(null);
  return (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    const previous = sent.current;
    sent.current = null;
    if (!button || !event.currentTarget.contains(button)) return;
    // 发送和停止会原地换节点，浏览器可能重新计数。只拦截同位置的第二击，键盘和移开的指针立即生效。
    if (button.dataset.actionMode === "send") {
      const { clientX, clientY, timeStamp, detail } = event;
      sent.current = { clientX, clientY, timeStamp, detail };
    } else if (
      button.dataset.actionMode === "stop" &&
      previous &&
      isRepeatedSendClick(previous, event)
    ) {
      event.stopPropagation();
    }
  };
}
