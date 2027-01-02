/** Framework-free provider selection and setup helpers shared by clients. */
export type ProviderModel = { id: string; enabled?: boolean; displayName?: string };
const excluded = /(?:embed|embedding|tts|whisper|image|audio|moderation|realtime|rerank|transcrib|dall-e|sora)/i;
export function pickSmartDefaultModels(models: readonly ProviderModel[], _providerId: string, maxCount = 6): string[] {
  if (!Number.isInteger(maxCount) || maxCount <= 0) return [];
  const ids = new Set<string>();
  return models.filter((model) => model.enabled !== false && typeof model.id === "string" && model.id.trim() && !excluded.test(model.id) && !ids.has(model.id) && ids.add(model.id)).slice(0, maxCount).map((model) => model.id);
}
export function guessProviderFromApiKeyPrefix(key: string): string | undefined {
  const value = key.trim();
  if (value.startsWith("sk-or-")) return "openrouter";
  if (value.startsWith("AIza")) return "gemini-openai";
  if (value.startsWith("sk-proj-") || value.startsWith("sk-svcacct-")) return "openai-api";
  if (/^sk-[0-9a-f]{32}$/i.test(value)) return "openai-api";
  return undefined;
}
export function needsBaseUrlVersionHint(input: string): boolean {
  try {
    const url = new URL(input);
    return (url.protocol === "http:" || url.protocol === "https:") && !/(?:^|\/)v\d+(?:beta|preview)?(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}
export function computeFrozenModelOrder(models: readonly ProviderModel[], snapshotIds: readonly string[]): string[] {
  const position = new Map(snapshotIds.map((id, index) => [id, index]));
  return [...models].map((model, index) => ({ model, index })).sort((a, b) => {
    const ap = position.get(a.model.id), bp = position.get(b.model.id);
    if (ap !== undefined || bp !== undefined) return (ap ?? Number.MAX_SAFE_INTEGER) - (bp ?? Number.MAX_SAFE_INTEGER) || a.index - b.index;
    return a.index - b.index;
  }).map(({ model }) => model.id);
}
export function applyScopedBulkToggle(models: readonly ProviderModel[], visibleIds: readonly string[], mode: "selectAll" | "invert", maxEnabled = 64): ProviderModel[] {
  const visible = new Set(visibleIds), selected = new Set(models.filter((model) => model.enabled !== false).map((model) => model.id));
  if (mode === "selectAll") for (const id of visible) selected.add(id);
  else for (const id of visible) selected.has(id) ? selected.delete(id) : selected.add(id);
  let count = 0;
  return models.map((model) => ({ ...model, enabled: selected.has(model.id) && ++count <= maxEnabled }));
}
