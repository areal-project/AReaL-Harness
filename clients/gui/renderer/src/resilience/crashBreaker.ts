/**
 * 连续渲染崩溃熔断器：
 * 10 秒内连续发生 2 次根级渲染崩溃（或显式启用安全模式）时，下次加载自动跳过上次记住的活跃会话定位，
 * 保留全部草稿与项目历史，防止“记住坏会话导致重启继续白屏”的死循环。
 */

import { isDesktopEnvironment } from "../desktop-services.js";
import { safeReadPreferenceJson, safeRemoveItem, safeWritePreference } from "./safeStorage.js";

const CRASH_BREAKER_KEY = "areal-gui:crash-breaker";
const CRASH_WINDOW_MS = 10_000;
const CRASH_THRESHOLD = 2;

interface CrashBreakerState {
  timestamps: number[];
  safeMode: boolean;
}

function isCrashBreakerState(value: unknown): value is CrashBreakerState {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    Array.isArray(record.timestamps) &&
    record.timestamps.every((item) => typeof item === "number" && Number.isFinite(item)) &&
    typeof record.safeMode === "boolean"
  );
}

function readState(): CrashBreakerState {
  return safeReadPreferenceJson<CrashBreakerState>(
    CRASH_BREAKER_KEY,
    { timestamps: [], safeMode: false },
    isCrashBreakerState,
  );
}

export function recordRootRenderCrash(now = Date.now()): { tripped: boolean; count: number } {
  const current = readState();
  const recent = [...current.timestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS), now].slice(-5);
  const tripped = current.safeMode || recent.length >= CRASH_THRESHOLD;
  safeWritePreference(CRASH_BREAKER_KEY, JSON.stringify({ timestamps: recent, safeMode: tripped }));
  return { tripped, count: recent.length };
}

export function armSafeModeRecovery(): void {
  const current = readState();
  safeWritePreference(
    CRASH_BREAKER_KEY,
    JSON.stringify({ timestamps: current.timestamps, safeMode: true }),
  );
}

/**
 * 触发安全模式重载：先尽力持久化本地标志，并始终通过不依赖 localStorage 的导航信号携带 safeMode=1，
 * 保证存储配额已满或不可用时“安全模式打开”依然跳过坏会话而非退化成普通重载。
 */
export function navigateToSafeMode(): void {
  if (
    typeof window !== "undefined" &&
    /^\/(settings|tasks|bots|trajectory)(?:\/|$)/.test(window.location.pathname)
  )
    return;
  armSafeModeRecovery();
  if (typeof window === "undefined") return;
  if (window.location.protocol === "areal-ui:" || isDesktopEnvironment()) {
    window.location.href = "areal-recovery://safe-mode";
    return;
  }
  const next = new URL(window.location.href);
  next.searchParams.set("safeMode", "1");
  window.location.replace(next.toString());
}

export function isSafeModeRequested(
  search = typeof window !== "undefined" ? window.location.search : "",
): boolean {
  if (search) {
    try {
      const params = new URLSearchParams(search);
      if (params.get("safeMode") === "1") return true;
    } catch {
      // 忽略无效 query
    }
  }
  return readState().safeMode;
}

/**
 * 在首次会话恢复时读取并消费安全模式标记；跳过记住的坏会话但不删除任何草稿。
 */
export function consumeSkipRestoredSession(
  search = typeof window !== "undefined" ? window.location.search : "",
): boolean {
  const requested = isSafeModeRequested(search);
  if (requested) {
    safeWritePreference(CRASH_BREAKER_KEY, JSON.stringify({ timestamps: [], safeMode: false }));
  }
  return requested;
}

export function clearCrashBreaker(): void {
  safeRemoveItem(CRASH_BREAKER_KEY);
}
