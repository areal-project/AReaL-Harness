import { useEffect, useRef, useState, createContext, useContext } from "react";
import type { PlatformServices } from "../services.js";
import type { RecoveryOwner } from "../recoveryPresentation.js";
import { markRendererStartup } from "./startupTiming.js";

export const BrowserApprovalPending = createContext(false);

type PresentationGate = {
  themeReady: boolean;
  startupReady: boolean | undefined;
  restorationFailed: boolean;
  projectFailureReady: boolean;
};

type StartupPresentationOptions = {
  /** 首屏释放后执行的一次性后置任务（如空闲期预热），可返回清理函数。 */
  onInitialReleased?: () => (() => void) | void;
};

export function useStartupPresentation(
  services: PlatformServices,
  gate: PresentationGate,
  restoration: (RecoveryOwner & { pending: boolean; error: string }) | undefined,
  restorationOwner: RecoveryOwner,
  options?: StartupPresentationOptions,
) {
  const { themeReady, startupReady, restorationFailed, projectFailureReady } = gate;
  const [shellReady, setShellReady] = useState(false);
  const [initialPresentation, setInitialPresentation] = useState<"pending" | "failed" | "ready">(
    "pending",
  );
  const initialReleased = initialPresentation === "ready";
  const onInitialReleasedRef = useRef(options?.onInitialReleased);
  onInitialReleasedRef.current = options?.onInitialReleased;
  const authBlocked = useContext(BrowserApprovalPending);
  const [startupDelayed, setStartupDelayed] = useState(false);
  useEffect(() => {
    if (restorationFailed || startupReady || projectFailureReady)
      setInitialPresentation((previous) => {
        if (previous === "ready") return previous;
        const next = startupReady || projectFailureReady ? "ready" : "failed";
        if (next === "ready") markRendererStartup("initial_released");
        return next;
      });
  }, [startupReady, restorationFailed, projectFailureReady]);
  useEffect(() => {
    if (!initialReleased) return;
    return onInitialReleasedRef.current?.() ?? undefined;
  }, [initialReleased]);
  useEffect(() => {
    setStartupDelayed(false);
    if (initialReleased || authBlocked) return;
    // 收紧至 8s（守住 Nielsen 10s 注意力上限），超时后升级展示重试与折叠诊断。
    const timer = window.setTimeout(() => {
      markRendererStartup("startup_delayed");
      setStartupDelayed(true);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [
    initialReleased,
    authBlocked,
    restoration,
    restorationOwner.projectId,
    restorationOwner.threadId,
    restorationOwner.connectionGeneration,
  ]);
  const presented = useRef(false);
  useEffect(() => {
    if (!themeReady || presented.current) return;
    let active = true,
      frame = 0,
      fallback = 0;
    const finish = () => {
      if (!active || presented.current) return;
      presented.current = true;
      window.clearTimeout(fallback);
      cancelAnimationFrame(frame);
      markRendererStartup("present_ready");
      setShellReady(true);
      void services.presentReady?.().catch(() => {});
    };
    // 隐藏桌面窗口（show: false）在首轮绘制后可能暂停 rAF，用 50ms 兜底防死锁。
    void Promise.race([
      document.fonts.ready,
      new Promise<void>((r) => window.setTimeout(r, 150)),
    ]).then(() => {
      if (!active) return;
      markRendererStartup("fonts_ready");
      fallback = window.setTimeout(finish, 50);
      frame = requestAnimationFrame(() => (frame = requestAnimationFrame(finish)));
    });
    return () => {
      active = false;
      window.clearTimeout(fallback);
      cancelAnimationFrame(frame);
    };
  }, [themeReady, services]);
  return { shellReady, initialReleased, startupDelayed };
}
