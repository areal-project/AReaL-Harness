import { useEffect, useRef, useState } from "react";
import { currentPresentedError } from "../errors/currentErrorText.js";
import type { Action } from "../services.js";

export type { DiscoveryConnection } from "../services.js";
import type { DiscoveryConnection, ModelParameters } from "../services.js";
type DiscoveryState =
  | { kind: "idle" | "loading" }
  | { kind: "failed"; message: string; detail?: string }
  | { kind: "ready"; models: string[]; modelParameters?: Record<string, ModelParameters> };

export function presentDiscoveryFailure(error: unknown): {
  kind: "failed";
  message: string;
  detail?: string;
} {
  const presented = currentPresentedError(error);
  return { kind: "failed", message: presented.message, detail: presented.detail };
}

export function useProviderDiscovery(action: Action, connection: DiscoveryConnection | null) {
  const current = useRef({ action, connection });
  current.current = { action, connection };
  const epoch = useRef(0);
  const [state, setState] = useState<DiscoveryState>({ kind: "idle" });
  const invalidate = () => {
    epoch.current++;
    setState({ kind: "idle" });
  };
  const fetch = async (request: number) => {
    const input = current.current.connection;
    if (!input || request !== epoch.current) return;
    setState({ kind: "loading" });
    try {
      const result = await current.current.action("providers", {
        operation: "discover",
        connection: input,
      });
      if (request === epoch.current)
        setState({
          kind: "ready",
          models: [...new Set<string>(result.models)],
          modelParameters: result.modelParameters,
        });
    } catch (error) {
      if (request === epoch.current) setState(presentDiscoveryFailure(error));
    }
  };
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  return {
    state,
    invalidate,
    refresh: () => {
      invalidate();
      void fetch(epoch.current);
    },
  };
}
