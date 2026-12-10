import { useSyncExternalStore } from "react";
import { startVisibleInterval } from "../lib/usePolling.js";

const MINUTE_MS = 60_000;

const listeners = new Set<() => void>();
let currentNowMs = Date.now();
let stopSharedInterval: (() => void) | null = null;

function notifyIfChanged() {
  const next = Date.now();
  if (
    Math.floor(next / MINUTE_MS) !== Math.floor(currentNowMs / MINUTE_MS) ||
    next !== currentNowMs
  ) {
    currentNowMs = next;
    for (const listener of listeners) listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    currentNowMs = Date.now();
    stopSharedInterval = startVisibleInterval(MINUTE_MS, notifyIfChanged);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopSharedInterval?.();
      stopSharedInterval = null;
    }
  };
}

function getSnapshot(): number {
  return currentNowMs;
}

/**
 * 统一归一化 Unix 秒（Core `updated_at`）与 JS 毫秒时间戳。
 */
export function normalizeTimestampMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw < 1e12 ? raw * 1000 : raw;
}

/**
 * 紧凑分钟桶相对时间：`<1m` 显示“刚刚”/`now`，其后为 `{n}m` / `{n}h` / `{n}d` 与短日期。
 */
export function formatRelativeTimestamp(
  raw: number | undefined,
  nowMs: number,
  locale: string,
): string {
  const ms = normalizeTimestampMs(raw);
  if (!ms) return "";
  const diffMs = Math.max(0, nowMs - ms);
  const minutes = Math.floor(diffMs / MINUTE_MS);
  if (minutes < 1) return locale.startsWith("zh") ? "刚刚" : "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const date = new Date(ms);
  const nowDate = new Date(nowMs);
  const sameYear = date.getFullYear() === nowDate.getFullYear();
  try {
    return new Intl.DateTimeFormat(
      locale,
      locale.startsWith("zh")
        ? sameYear
          ? { month: "numeric", day: "numeric" }
          : { year: "2-digit", month: "numeric", day: "numeric" }
        : sameYear
          ? { month: "short", day: "numeric" }
          : { month: "short", day: "numeric", year: "2-digit" },
    ).format(date);
  } catch {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
}

/**
 * 单一模块级 60 秒共享时钟；页面切后台自动暂停，回到前台立即同步，避免按行创建定时器。
 */
export function useMinuteTick(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
