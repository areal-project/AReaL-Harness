// 共享 4,000ms 退出协调器：暂停并落盘草稿、900ms 有界排空 window_terminals、100% 保留独立 areal-host，并协商 stopDiagnosticsV1。
import { restartDiagnostic, type StopDiagnostic } from "./hostRestart";

export const QUIT_TOTAL_BUDGET_MS = 4000;
export const TERMINAL_DRAIN_BUDGET_MS = 900;
export const STOP_DIAGNOSTICS_CAPABILITIES = ["stopBlockersV1", "stopDiagnosticsV1"] as const;

export type QuitCoordinationOutcome = {
  completed: boolean;
  timedOutTotal: boolean;
  draftsFlushed: number;
  draftFlushErrors: number;
  terminalsDrained: number;
  terminalsTimedOut: boolean;
  /** 普通退出绝不停止独立运行的 areal-host 后台服务。 */
  hostPreserved: true;
  destructiveHostStopSent: false;
  desktopUnbound: boolean;
  elapsedMs: number;
};

export type StopDiagnosticNegotiation = {
  negotiated: boolean;
  structured: boolean;
  unstructuredFallback: boolean;
  detail: StopDiagnostic;
};

export type QuitCoordinatorDeps = {
  totalBudgetMs?: number;
  terminalDrainBudgetMs?: number;
  unbindDesktopSession?: () => Promise<boolean> | boolean;
  completeQuit?: () => void;
  now?: () => number;
};

function withTimeout<T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, Math.max(0, budgetMs));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value: undefined as T });
      },
    );
  });
}

export function hasStopDiagnosticsV1(capabilities: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(capabilities)) return false;
  return (
    capabilities.includes("stopBlockersV1") && capabilities.includes("stopDiagnosticsV1")
  );
}

/**
 * 结合 Host `hello` 协商结果解析停机诊断：
 * 当 Host 已协商 `stopDiagnosticsV1` 时返回结构化阻塞诊断，避免降级为非结构化回退。
 */
export function negotiateStopDiagnostics(
  capabilities: readonly string[] | null | undefined,
  rawResult: string,
): StopDiagnosticNegotiation {
  const negotiated = hasStopDiagnosticsV1(capabilities);
  const detail = restartDiagnostic(rawResult);
  // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
  const structured = detail.category !== "legacyUnknown";
  return {
    negotiated,
    structured,
    unstructuredFallback: !structured,
    detail,
  };
}

export function createQuitCoordinator(deps: QuitCoordinatorDeps = {}) {
  const totalBudgetMs = deps.totalBudgetMs ?? QUIT_TOTAL_BUDGET_MS;
  const terminalDrainBudgetMs = deps.terminalDrainBudgetMs ?? TERMINAL_DRAIN_BUDGET_MS;
  const now = deps.now ?? (() => Date.now());
  const draftFlushers = new Set<() => Promise<void> | void>();
  const terminalDrainers = new Set<() => Promise<void> | void>();
  let inFlight: Promise<QuitCoordinationOutcome> | null = null;

  function registerDraftFlusher(fn: () => Promise<void> | void): () => void {
    draftFlushers.add(fn);
    return () => {
      draftFlushers.delete(fn);
    };
  }

  function registerTerminalDrain(fn: () => Promise<void> | void): () => void {
    terminalDrainers.add(fn);
    return () => {
      terminalDrainers.delete(fn);
    };
  }

  async function runQuit(): Promise<QuitCoordinationOutcome> {
    if (inFlight) return inFlight;
    const startedAt = now();
    const state: QuitCoordinationOutcome = {
      completed: false,
      timedOutTotal: false,
      draftsFlushed: 0,
      draftFlushErrors: 0,
      terminalsDrained: 0,
      terminalsTimedOut: false,
      hostPreserved: true,
      destructiveHostStopSent: false,
      desktopUnbound: false,
      elapsedMs: 0,
    };

    const work = (async () => {
      // 1. 暂停并落盘挂起的草稿。
      for (const flush of [...draftFlushers]) {
        try {
          await Promise.resolve(flush());
          state.draftsFlushed += 1;
        } catch {
          state.draftFlushErrors += 1;
        }
      }

      // 2. 在 900ms 有界预算内排空活跃的 window_terminals。
      if (terminalDrainers.size > 0) {
        const drainPromises = [...terminalDrainers].map((drain) =>
          Promise.resolve()
            .then(() => drain())
            .then(() => {
              state.terminalsDrained += 1;
            })
            .catch(() => {}),
        );
        const drainResult = await withTimeout(
          Promise.all(drainPromises),
          Math.min(terminalDrainBudgetMs, totalBudgetMs),
        );
        if (drainResult.timedOut) {
          state.terminalsTimedOut = true;
        }
      }

      // 3. 仅解绑当前桌面父连接，绝不向独立运行的 areal-host 发出停机指令。
      if (deps.unbindDesktopSession) {
        try {
          state.desktopUnbound = Boolean(await Promise.resolve(deps.unbindDesktopSession()));
        } catch {
          state.desktopUnbound = false;
        }
      }
    })();

    inFlight = (async () => {
      try {
        const capped = await withTimeout(work, totalBudgetMs);
        state.timedOutTotal = capped.timedOut;
        state.completed = true;
        state.elapsedMs = Math.max(0, now() - startedAt);
        return state;
      } finally {
        deps.completeQuit?.();
      }
    })();

    return inFlight;
  }

  return {
    registerDraftFlusher,
    registerTerminalDrain,
    runQuit,
    counts: () => ({
      draftFlushers: draftFlushers.size,
      terminalDrainers: terminalDrainers.size,
    }),
  };
}

// 进程级共享注册表，供 App.tsx 退出协调器与 AppShell/TerminalPane/Composer 协作。
const globalDraftFlushers = new Set<() => Promise<void> | void>();
const globalTerminalDrainers = new Set<() => Promise<void> | void>();

export function registerAppDraftFlusher(fn: () => Promise<void> | void): () => void {
  globalDraftFlushers.add(fn);
  return () => {
    globalDraftFlushers.delete(fn);
  };
}

export function registerAppTerminalDrain(fn: () => Promise<void> | void): () => void {
  globalTerminalDrainers.add(fn);
  return () => {
    globalTerminalDrainers.delete(fn);
  };
}

export function createAppQuitCoordinator(deps: QuitCoordinatorDeps = {}) {
  const coordinator = createQuitCoordinator(deps);
  coordinator.registerDraftFlusher(async () => {
    for (const flush of [...globalDraftFlushers]) {
      await Promise.resolve(flush());
    }
  });
  coordinator.registerTerminalDrain(async () => {
    await Promise.all([...globalTerminalDrainers].map((drain) => Promise.resolve(drain())));
  });
  return coordinator;
}
