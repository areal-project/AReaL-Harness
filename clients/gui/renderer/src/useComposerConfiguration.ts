import { useEffect, useSyncExternalStore } from "react";
import type { Data } from "./services.js";

type ConfigurationFlight = { id: string; revision?: number; unknown?: boolean };

// 按项目与会话跨组件重挂载保留配置请求与未确认状态，避免切走再切回后提前解锁。
const configurationFlights = new Map<string, ConfigurationFlight>();
const configurationListeners = new Set<() => void>();

function emitConfigurationFlights() {
  for (const listener of configurationListeners) listener();
}

function subscribeConfigurationFlights(listener: () => void) {
  configurationListeners.add(listener);
  return () => {
    configurationListeners.delete(listener);
  };
}

/** Keep our configure request distinct until its confirmed projection arrives. */
export function useComposerConfiguration(project: Data, threadId: string, busy: boolean) {
  const key = project.id && threadId ? `${project.id}:${threadId}` : "";
  const request = useSyncExternalStore(subscribeConfigurationFlights, () =>
    key ? (configurationFlights.get(key) ?? null) : null,
  );
  const revision = project.configurations?.[threadId]?.revision;
  useEffect(() => {
    // The RPC reply can precede the projection that removes its pending entry.
    const pendingEntries = Array.isArray(project.pending) ? project.pending : [];
    if (
      key &&
      request &&
      !request.unknown &&
      !busy &&
      (request.revision === undefined || revision > request.revision) &&
      !pendingEntries.some((entry: Data) => entry.params?.requestId === request.id)
    ) {
      if (configurationFlights.get(key)?.id === request.id) {
        configurationFlights.delete(key);
        emitConfigurationFlights();
      }
    }
  }, [key, busy, revision, request, project.pending]);
  return {
    requestId: request && !request.unknown ? request.id : undefined,
    unknownId: request?.unknown ? request.id : undefined,
    begin(revision?: number) {
      const id = crypto.randomUUID();
      if (key) {
        configurationFlights.set(key, { id, revision });
        emitConfigurationFlights();
      }
      return id;
    },
    markUnknown(id: string) {
      if (key) {
        configurationFlights.set(key, { id, unknown: true });
        emitConfigurationFlights();
      }
    },
    clear(id?: string) {
      if (!key) return;
      if (id && configurationFlights.get(key)?.id !== id) return;
      if (configurationFlights.delete(key)) emitConfigurationFlights();
    },
  };
}
