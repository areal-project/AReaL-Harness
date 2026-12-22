import { currentErrorText } from "../errors/currentErrorText.js";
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
  const quitInFlight = useRef(false);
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
    snapshot.desktopCapabilities?.currentCommands,
    snapshot.lifecycle?.phase,
    snapshot.lifecycle?.requestId,
  ]);
  const runBackendAction = async (kind: BackendStatusAction) => {
    if (backendActionInFlight.current) return;
    backendActionInFlight.current = true;
    setBackendActionPending(true);
    setBackendActionError("");
    try {
      if (kind === "status") {
        onStatus();
      } else if (kind === "check") {
        await resourceAction("serviceLifecycle", { operation: "check" });
      } else {
        await reconnectService();
      }
    } catch (cause) {
      setBackendActionError(currentErrorText(cause));
    } finally {
      backendActionInFlight.current = false;
      setBackendActionPending(false);
    }
  };
  const quitStartup = async () => {
    if (quitInFlight.current) return;
    quitInFlight.current = true;
    try {
      await resourceAction("serviceLifecycle", { operation: "quitInterface" });
    } catch (cause) {
      setBackendActionError(currentErrorText(cause));
    } finally {
      quitInFlight.current = false;
    }
  };
  return { backendActionPending, backendActionError, runBackendAction, quitStartup };
}
