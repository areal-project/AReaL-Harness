import { useEffect, type RefObject } from "react";
import type { ScopedRoute } from "./browser-host-bootstrap.js";

type ScopedAppearancePayload = {
  theme: "light" | "dark" | "system";
  uiFontSize: number;
  resolvedScheme?: "light" | "dark";
};

type ScopedSurfaceWindow = Window & {
  arealApplyScopedRouteEpoch?: (epoch: number) => boolean;
  __arealPendingScopedRouteEpoch?: number;
  arealApplyScopedAppearance?: (payload: ScopedAppearancePayload) => boolean;
  __arealPendingScopedAppearance?: ScopedAppearancePayload;
};

function isValidRouteEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export default function ScopedSurfaceBridge({
  kind,
  routeEpochRef,
}: {
  kind: Exclude<ScopedRoute["kind"], "settings">;
  routeEpochRef: RefObject<number | null>;
}) {
  useEffect(() => {
    const bridgeWindow = window as ScopedSurfaceWindow;
    const applySurfaceAppearance = (payload: ScopedAppearancePayload) => {
      if (!payload || typeof payload !== "object") return false;
      if (payload.theme !== "light" && payload.theme !== "dark" && payload.theme !== "system") {
        return false;
      }
      if (
        typeof payload.uiFontSize !== "number" ||
        !Number.isInteger(payload.uiFontSize) ||
        payload.uiFontSize < 12 ||
        payload.uiFontSize > 18
      ) {
        return false;
      }
      const prefersDark =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches;
      const dark =
        payload.theme === "dark" ||
        (payload.theme === "system" &&
          (payload.resolvedScheme === "dark" ||
            (payload.resolvedScheme !== "light" && prefersDark)));
      const root = document.documentElement;
      root.classList.toggle("dark", dark);
      root.classList.toggle("theme-areal-light", !dark);
      root.classList.toggle("theme-areal-dark", dark);
      root.style.colorScheme = dark ? "dark" : "light";
      root.style.setProperty("--ui-font-size", `${payload.uiFontSize}px`);
      return true;
    };
    bridgeWindow.arealApplyScopedAppearance = applySurfaceAppearance;
    if (bridgeWindow.__arealPendingScopedAppearance) {
      const queued = bridgeWindow.__arealPendingScopedAppearance;
      delete bridgeWindow.__arealPendingScopedAppearance;
      applySurfaceAppearance(queued);
    }
    return () => {
      if (bridgeWindow.arealApplyScopedAppearance === applySurfaceAppearance) {
        delete bridgeWindow.arealApplyScopedAppearance;
      }
    };
  }, [kind]);

  useEffect(() => {
    if (kind !== "tasks" && kind !== "bots") return;
    const bridgeWindow = window as ScopedSurfaceWindow;
    const applyRouteEpoch = (epoch: number) => {
      if (!isValidRouteEpoch(epoch)) return false;
      routeEpochRef.current = epoch;
      return true;
    };
    bridgeWindow.arealApplyScopedRouteEpoch = applyRouteEpoch;
    if (isValidRouteEpoch(bridgeWindow.__arealPendingScopedRouteEpoch)) {
      const queued = bridgeWindow.__arealPendingScopedRouteEpoch;
      delete bridgeWindow.__arealPendingScopedRouteEpoch;
      applyRouteEpoch(queued);
    }
    return () => {
      routeEpochRef.current = null;
      if (bridgeWindow.arealApplyScopedRouteEpoch === applyRouteEpoch) {
        delete bridgeWindow.arealApplyScopedRouteEpoch;
      }
    };
  }, [kind, routeEpochRef]);
  return null;
}
