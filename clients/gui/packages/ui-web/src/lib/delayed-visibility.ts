import { useEffect, useRef, useState } from "react";
import { hiddenVisibility, stepDelayedVisibility, pendingDeadline } from "@areal/ui-contracts";
export function useCountdown(active: boolean, duration: number, callback: () => void) {
  const remaining = useRef(duration);
  const latest = useRef(callback);
  latest.current = callback;
  useEffect(() => {
    if (!active) return;
    const start = performance.now();
    const timer = setTimeout(() => latest.current(), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [active]);
}
export function useDelayedVisible(active: boolean): boolean {
  const [state, setState] = useState(hiddenVisibility);
  const next = stepDelayedVisibility(state, active, Date.now());
  if (next !== state) setState(next);
  const wakeAt = pendingDeadline(next, active);
  useEffect(() => {
    if (wakeAt === null) return;
    const timer = setTimeout(
      () => setState((current) => ({ ...current })),
      Math.max(0, wakeAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [wakeAt]);
  return next.shown;
}

export function useTransientFeedback<T>(duration: number) {
  const [feedback, setFeedback] = useState<{ value: T } | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), duration);
    return () => clearTimeout(timer);
  }, [feedback, duration]);
  return [feedback?.value, (value: T) => setFeedback({ value })] as const;
}
