import type { RemoteSessionSendDeferredParams } from "@areal/client/protocol";
import { useSyncExternalStore } from "react";
import type { Data } from "../services.js";
import type { ComposerProps } from "./types.js";

type Delta = Pick<
  RemoteSessionSendDeferredParams,
  "model" | "parameters" | "options" | "expectedConfigRevision"
>;
const edits = new Map<string, Delta>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish() {
  for (const listener of listeners) listener();
}

// 只叠加用户明确选择的字段。首次编辑时的版本不跟随迟到的 inspect 前移。
export function useColdConfiguration(
  owner: ComposerProps["deferred"],
  threadId: string,
  base: Data | undefined,
  cold: boolean,
) {
  const key = JSON.stringify([
    owner?.commands.hostId,
    owner?.projectId,
    owner?.executionProjectId,
    threadId,
  ]);
  const delta = useSyncExternalStore(
    subscribe,
    () => edits.get(key),
    () => undefined,
  );
  const local = owner && (cold || delta) ? owner : undefined;
  const config: Data | undefined = local
    ? {
        ...base,
        model: delta?.model ?? base?.model ?? null,
        parameters: { ...base?.parameters, ...delta?.parameters },
        resolvedParameters: { ...base?.resolvedParameters, ...delta?.parameters },
        options: { ...base?.options, ...delta?.options },
      }
    : base;
  function edit(values: Data) {
    const current = edits.get(key);
    const dirtyModel = values.model;
    const dirtyParameters = values.parameters?.reasoningEffort;
    const dirtyOptions = values.options?.permissionPreset;
    edits.set(key, {
      ...(current ??
        (Number.isSafeInteger(base?.revision) ? { expectedConfigRevision: base?.revision } : {})),
      ...(dirtyModel
        ? { model: { providerId: dirtyModel.providerId, modelId: dirtyModel.modelId } }
        : {}),
      ...(dirtyParameters !== undefined
        ? { parameters: { reasoningEffort: dirtyParameters ?? "default" } }
        : {}),
      ...(dirtyOptions ? { options: { permissionPreset: dirtyOptions } } : {}),
    });
    publish();
  }
  function accepted() {
    if (delta && edits.get(key) === delta) {
      edits.delete(key);
      publish();
    }
  }
  return {
    local,
    config,
    edit,
    accepted,
    delta:
      delta ??
      (Number.isSafeInteger(base?.revision) ? { expectedConfigRevision: base?.revision } : {}),
    preset: delta?.options?.permissionPreset,
  };
}
