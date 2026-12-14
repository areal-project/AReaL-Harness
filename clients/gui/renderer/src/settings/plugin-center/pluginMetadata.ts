import type { PluginDetail, PluginPreview } from "../pluginTypes.js";

export function pluginInterface(value: unknown) {
  const fields = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  const text = (key: string) => {
    const entry: unknown = Reflect.get(fields, key);
    return typeof entry === "string" ? entry : undefined;
  };
  const strings = (key: string) => {
    const entry: unknown = Reflect.get(fields, key);
    return Array.isArray(entry)
      ? entry.filter((item): item is string => typeof item === "string")
      : [];
  };
  const brandColor = text("brandColor");
  return {
    category: text("category"),
    shortDescription: text("shortDescription"),
    brandColor: brandColor && /^#[0-9a-f]{6}$/i.test(brandColor) ? brandColor : undefined,
    developerName: text("developerName"),
    longDescription: text("longDescription"),
    websiteUrl: text("websiteUrl"),
    privacyPolicyUrl: text("privacyPolicyUrl"),
    termsOfServiceUrl: text("termsOfServiceUrl"),
    defaultPrompt: strings("defaultPrompt"),
    capabilities: strings("capabilities"),
    url: text("url"),
  };
}
export function reviewDigest(plugin: Pick<PluginDetail, "sourceDigest" | "admissionDigest">) {
  return plugin.admissionDigest ?? plugin.sourceDigest;
}
export function previewFromResult(result: Partial<PluginDetail> | undefined): PluginPreview | null {
  if (
    !result ||
    typeof result.id !== "string" ||
    !result.id.trim() ||
    typeof result.source !== "string" ||
    !result.source.trim() ||
    typeof result.sourceDigest !== "string" ||
    !result.sourceDigest.trim() ||
    (result.admissionDigest != null &&
      (typeof result.admissionDigest !== "string" || !result.admissionDigest.trim())) ||
    typeof result.revision !== "number" ||
    !Number.isSafeInteger(result.revision) ||
    result.revision < 0
  )
    return null;
  return {
    id: result.id,
    revision: result.revision,
    source: result.source,
    sourceDigest: result.sourceDigest,
    admissionDigest: result.admissionDigest,
    resolvedCommit: typeof result.resolvedCommit === "string" ? result.resolvedCommit : undefined,
    packageVersion: typeof result.packageVersion === "string" ? result.packageVersion : undefined,
    version: typeof result.version === "string" ? result.version : null,
    integrity: typeof result.integrity === "string" ? result.integrity : undefined,
  };
}
// 官方市场：内置默认市场与 OpenAI 示例市场。
export const officialMarket = (url?: string | null) =>
  !!url &&
  /^https:\/\/github\.com\/(?:openai\/plugins|sailfishc\/areal-plugin)(?:\.git)?\/?$/i.test(url);
