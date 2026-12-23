import { useRef, type CompositionEvent, type KeyboardEvent } from "react";
import { isImeEvent } from "../shortcuts/bindings.js";

// 部分输入法先发 compositionend，再派发不带组合标记的确认 Enter。
// 只认同一次按键，抬键、焦点转移或另一键立即撤销；鼠标选词没有 keyup，需限制事件间隔。
export function useImeEnterGuard() {
  const ended = useRef<number | undefined>(undefined);
  const reset = () => {
    ended.current = undefined;
  };
  return {
    onCompositionEndCapture(event: CompositionEvent) {
      ended.current = event.timeStamp;
    },
    onKeyUpCapture: reset,
    onBlurCapture: reset,
    onKeyDownCapture(event: KeyboardEvent) {
      const last = ended.current;
      reset();
      if (last === undefined || event.key !== "Enter" || isImeEvent(event.nativeEvent)) return;
      const elapsed = event.timeStamp - last;
      if (elapsed >= 0 && elapsed <= 30) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}
