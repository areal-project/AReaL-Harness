import type { ReadingSnapshot } from "../types";
import type { Config } from "./controller";
import type { Selection } from "./deferredDraft";
import { type Catalog, modelAvailable, permissionMenu, isPlan } from "./catalog";

export type ColdProject = {
  logicalProjectId?: string;
  kind?: string;
  executionReady?: boolean;
  summary?: {
    id: string;
    desktop?: { archived?: boolean; configuration?: Config };
    conversation?: { kind: string };
    parentThreadId?: string;
    cloud?: unknown;
  };
};
export function coldConfiguration(
  project: ColdProject | undefined,
  snapshot: ReadingSnapshot,
  live: Config | undefined,
  persisted: boolean,
  delta: Selection | undefined,
  catalog: Catalog | null,
) {
  const summary = project?.summary?.id === snapshot.threadId ? project?.summary : undefined;
  const base = live ?? summary?.desktop?.configuration;
  const kind = snapshot.conversation?.kind ?? summary?.conversation?.kind;
  const locked = !!(base?.readOnly || base?.profile?.readOnly || base?.options?.readOnly);
  const readOnly =
    snapshot.writable === false ||
    snapshot.freshness === "stale" ||
    snapshot.desktop?.archived ||
    summary?.desktop?.archived ||
    (locked && !isPlan(base!));
  const blocked =
    readOnly ||
    project?.kind === "cloud" ||
    summary?.cloud ||
    snapshot.parentThreadId ||
    summary?.parentThreadId ||
    snapshot.source === "nativeTaskAgent" ||
    (kind && !["ordinary", "main", "fork"].includes(kind)) ||
    snapshot.goals?.goal ||
    snapshot.desktop?.task ||
    snapshot.desktop?.taskRun ||
    base?.options?.appendInstructions?.startsWith("AREAL_TASK_DRAFT_V1");
  const cold = !!(
    !live ||
    persisted ||
    project?.executionReady === false ||
    snapshot.freshness === "idle"
  );
  const local =
    !blocked &&
    !locked &&
    (cold || !!delta) &&
    !snapshot.turns.some((t) => t.status === "inProgress");
  const revision = base?.revision;
  const expectedConfigRevision =
    delta?.expectedConfigRevision ??
    (Number.isSafeInteger(revision) && revision! >= 0 ? revision : undefined);
  // 目录只给选择器提供显示值，默认模型与默认强度不进入差量。
  const remembered = catalog?.lastAcceptedModel;
  const fallback =
    catalog?.models.find((m) => m.isDefault && modelAvailable(m)) ??
    catalog?.models.find(modelAvailable);
  const model =
    delta?.model ??
    base?.model ??
    remembered?.model ??
    (fallback?.providerId
      ? { providerId: fallback.providerId, modelId: fallback.modelId }
      : undefined);
  const effort =
    delta?.parameters?.reasoningEffort ??
    base?.parameters?.reasoningEffort ??
    (!base && !delta?.model ? remembered?.reasoningEffort : undefined);
  const capabilitiesPending = !base?.permissions && !catalog?.features;
  const menu = permissionMenu(catalog?.features, base, locked);
  if (capabilitiesPending && !locked) {
    for (const choice of menu.choices) choice.disabled = choice.id === "fullAccess";
  }
  return {
    local,
    cold,
    readOnly,
    blocked,
    model,
    effort,
    base,
    expectedConfigRevision,
    capabilitiesPending,
    menu,
  };
}
