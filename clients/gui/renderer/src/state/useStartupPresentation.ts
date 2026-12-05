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

export function useStartupPresentation(
  services: PlatformServices,
  gate: PresentationGate,
  restoration: (RecoveryOwner & { pending: boolean; error: string }) | undefined,
  restorationOwner: RecoveryOwner,
) {
  const { themeReady, startupReady, restorationFailed, projectFailureReady } = gate;
  const [shellReady, setShellReady] = useState(false);
  const [initialPresentation, setInitialPresentation] = useState<"pending" | "failed" | "ready">(
    "pending",
  );
  const initialReleased = initialPresentation === "ready";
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
      frame = 0;
    // 避免系统字体加载异常拖慢首帧展示，最多等待 150ms。
    void Promise.race([
      document.fonts.ready,
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, 150);
      }),
    ]).then(() => {
      if (!active) return;
      markRendererStartup("fonts_ready");
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (!active) return;
          presented.current = true;
          markRendererStartup("present_ready");
          setShellReady(true);
          void services.presentReady?.().catch(() => {});
        });
      });
    });
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [themeReady, services]);
  return { shellReady, initialReleased, startupDelayed };
}
