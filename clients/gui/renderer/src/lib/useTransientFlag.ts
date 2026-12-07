import { useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_TRANSIENT_DURATION_MS = 1500;

export type TransientValueHandle<T> = {
  value: T | null;
  trigger: (next: T, durationMs?: number) => void;
  clear: () => void;
};

export type TransientFlagHandle = {
  active: boolean;
  trigger: (durationMs?: number) => void;
  clear: () => void;
};

/** 维护一段在指定时长后自动复位的短暂 UI 状态（如“已复制”目标键），重复触发会顺延且卸载时自动清理。 */
export function useTransientValue<T>(
  defaultDurationMs = DEFAULT_TRANSIENT_DURATION_MS,
): TransientValueHandle<T> {
  const [value, setValue] = useState<T | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);
  const defaultDurationRef = useRef(defaultDurationMs);

  useEffect(() => {
    defaultDurationRef.current = defaultDurationMs;
  }, [defaultDurationMs]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, []);

  const clear = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (mountedRef.current) setValue(null);
  }, []);

  const trigger = useCallback((next: T, durationMs?: number) => {
    if (!mountedRef.current) return;
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setValue(next);
    const rawDelay = durationMs ?? defaultDurationRef.current;
    const delayMs = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : 0;
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      if (mountedRef.current) setValue(null);
    }, delayMs);
  }, []);

  return { value, trigger, clear };
}

/** 布尔版短暂提示状态原语（如“已复制”/“已保存”）。 */
export function useTransientFlag(
  defaultDurationMs = DEFAULT_TRANSIENT_DURATION_MS,
): TransientFlagHandle {
  const { value, trigger: triggerValue, clear } = useTransientValue<true>(defaultDurationMs);
  const trigger = useCallback(
    (durationMs?: number) => {
      triggerValue(true, durationMs);
    },
    [triggerValue],
  );
  return { active: value === true, trigger, clear };
}
