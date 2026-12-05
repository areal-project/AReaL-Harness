import { useEffect, useRef, useState } from "react";
import type { Action, Snapshot } from "../services.js";
import type { BackendStatusAction } from "../BackendStatusNotice.js";

export function useBackendRecovery(
  snapshot: Snapshot,
  resourceAction: Action,
  reconnectService: () => Promise<void>,
  onStatus: () => void,
) {
  const backendActionInFlight = useRef(false);
  const [backendActionPending, setBackendActionPending] = useState(false);
  const [backendActionError, setBackendActionError] = useState("");
  useEffect(() => {
    if (snapshot.connection?.state === "ready") {
      setBackendActionError("");
    }
  }, [snapshot.connection?.state]);
  useEffect(() => {
    setBackendActionError("");
  }, [
    snapshot.connection?.recovery,
    snapshot.backendUpdate?.state,
    snapshot.backendUpdate?.kind,
    snapshot.backendUpdate?.targetDigest,
    snapshot.backendUpdate?.hostManaged,
    snapshot.backendUpdate?.message,
    snapshot.desktopCapabilities?.currentCommands,
    snapshot.lifecycle?.phase,
    snapshot.lifecycle?.requestId,
    snapshot.lifecycle?.recovery?.requestId,
  ]);
  const runBackendAction = async (kind: BackendStatusAction, requestId?: string) => {
    if (backendActionInFlight.current) return;
    backendActionInFlight.current = true;
    setBackendActionPending(true);
    setBackendActionError("");
    try {
      if (kind === "status") {
        onStatus();
      } else if (kind === "update") {
        await resourceAction("serviceLifecycle", { operation: "update" });
      } else if (kind === "recover") {
        const result = await resourceAction(
          "serviceLifecycle",
          requestId ? { operation: "recover", requestId } : { operation: "recover" },
        );
        if ("recovered" in result && result.recovered) await reconnectService();
      } else if (kind === "check") {
        await resourceAction("serviceLifecycle", { operation: "check" });
      } else {
        await reconnectService();
      }
    } catch (cause) {
      setBackendActionError((cause as Error).message);
    } finally {
      backendActionInFlight.current = false;
      setBackendActionPending(false);
    }
  };
  const quitStartup = async () => {
    if (backendActionInFlight.current) return;
    backendActionInFlight.current = true;
    setBackendActionPending(true);
    try {
      await resourceAction("serviceLifecycle", { operation: "quitInterface" });
    } catch (cause) {
      setBackendActionError((cause as Error).message);
    } finally {
      backendActionInFlight.current = false;
      setBackendActionPending(false);
    }
  };
  return { backendActionPending, backendActionError, runBackendAction, quitStartup };
}
