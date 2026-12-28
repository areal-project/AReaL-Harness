import { resolveNewConversationModel } from "@areal/workbench/model-selection";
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
  project: Data,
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
  // 未取得线程配置时只借用同项目目录作展示，不将展示默认值塞进提交差量。
  const fallback =
    local && !base && !delta?.model
      ? resolveNewConversationModel(project.models, project.lastAcceptedModel)
      : undefined;
  const config: Data | undefined = local
    ? {
        ...base,
        model:
          delta?.model ??
          base?.model ??
          (fallback?.candidate?.providerId ? fallback.candidate : null),
        modelName: base?.modelName ?? fallback?.candidate?.modelId,
        parameters: { ...base?.parameters, ...delta?.parameters },
        resolvedParameters: {
          reasoningEffort: fallback?.rememberedEffort,
          ...base?.resolvedParameters,
          ...delta?.parameters,
        },
        options: { ...base?.options, ...delta?.options },
      }
    : base;
  const revision =
    base && Number.isSafeInteger(base.revision) && base.revision >= 0 ? base.revision : undefined;
  function edit(values: Data) {
    const current = edits.get(key);
    const dirtyModel = values.model;
    const dirtyParameters = values.parameters?.reasoningEffort;
    const dirtyOptions = values.options?.permissionPreset;
    const next: Delta = {
      ...current,
      // 仅显式重新编辑才采用已上线的新版本，迟到的快照不能改变原选择。
      expectedConfigRevision: cold ? (current?.expectedConfigRevision ?? revision) : revision,
      ...(dirtyModel
        ? { model: { providerId: dirtyModel.providerId, modelId: dirtyModel.modelId } }
        : {}),
      ...(dirtyParameters !== undefined
        ? { parameters: { reasoningEffort: dirtyParameters ?? "default" } }
        : {}),
      ...(dirtyOptions ? { options: { permissionPreset: dirtyOptions } } : {}),
    };
    if (dirtyModel === null) {
      delete next.model;
      delete next.parameters;
    }
    if (next.model || next.parameters || next.options) edits.set(key, next);
    else edits.delete(key);
    publish();
  }
  function reset() {
    if (delta && edits.get(key) === delta) {
      edits.delete(key);
      publish();
    }
  }
  return {
    local,
    config,
    edit,
    reset,
    dirty: !!delta,
    implicit: !!local && base?.model === null,
    delta: { ...delta, expectedConfigRevision: delta?.expectedConfigRevision ?? revision },
    preset: delta?.options?.permissionPreset,
  };
}
