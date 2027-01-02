export type ProviderModel = { id: string; enabled?: boolean; displayName?: string };
const excluded = /embed|tts|whisper|image|audio|moderation|realtime|rerank|transcrib|dall-e|sora/i;
const preferred: Record<string, RegExp> = {
  "openai-api": /^gpt-/i,
  "gemini-openai": /^gemini-/i,
  deepseek: /^deepseek-/i,
  moonshot: /^kimi-/i,
  "alibaba-intl": /^qwen/i,
  "zai-coding-plan": /^glm-/i,
  "xai-api": /^grok-/i,
  minimax: /^minimax-/i,
  "volcengine-ark": /^doubao-/i,
};

/** Accept both discovery IDs and editor rows. An unselected row is still a candidate. */
export function pickSmartDefaultModels(
  models: readonly (ProviderModel | string)[],
  providerId: string,
  maxCount = 6,
): string[] {
  if (!Number.isInteger(maxCount) || maxCount <= 0) return [];
  const ids = new Set<string>();
  for (const model of models) {
    const id = (typeof model === "string" ? model : model.id).trim();
    if (id && !excluded.test(id)) ids.add(id);
  }
  const family = Object.hasOwn(preferred, providerId) ? preferred[providerId] : undefined;
  const ranked = [...ids];
  if (family) ranked.sort((a, b) => Number(family.test(b)) - Number(family.test(a)));
  return ranked.slice(0, maxCount);
}

export function guessProviderFromApiKeyPrefix(key: string): string | undefined {
  const value = key.trim();
  if (value.startsWith("sk-or-")) return "openrouter";
  if (value.startsWith("AIza")) return "gemini-openai";
  if (value.startsWith("sk-proj-") || value.startsWith("sk-svcacct-")) return "openai-api";
  if (/^sk-[0-9a-f]{32}$/i.test(value)) return "deepseek";
  return undefined;
}

/** Only suggest /v1 for bare origins. Preserve custom paths and versionless DeepSeek. */
export function needsBaseUrlVersionHint(input: string): boolean {
  const match = /^https?:\/\/([^/?#@\s]+)\/*$/i.exec(input.trim());
  return !!match && !/^api\.deepseek\.com(?::443)?$/i.test(match[1]);
}

/** Keep the order captured on entry even when selection changes. Append new arrivals stably. */
export function computeFrozenModelOrder(
  models: readonly ProviderModel[],
  snapshotIds: readonly string[],
): string[] {
  const position = new Map(snapshotIds.map((id, index) => [id, index]));
  return models
    .map(({ id }) => id)
    .sort(
      (a, b) => (position.get(a) ?? snapshotIds.length) - (position.get(b) ?? snapshotIds.length),
    );
}

export function applyScopedBulkToggle<T extends ProviderModel>(
  models: readonly T[],
  visibleIds: readonly string[] | ReadonlySet<string>,
  mode: "selectAll" | "invert",
  maxEnabled = 64,
): T[] {
  const visible = new Set(visibleIds);
  // Reserve hidden selections and existing checks before allocating newly freed slots.
  const keep = (model: T) =>
    model.enabled !== false && (!visible.has(model.id) || mode === "selectAll");
  let slots = Math.max(0, Math.floor(maxEnabled) - models.filter(keep).length);
  return models.map((model) => {
    if (!visible.has(model.id)) return model;
    const add = model.enabled === false && slots > 0;
    if (add) slots--;
    return { ...model, enabled: keep(model) || add };
  });
}
