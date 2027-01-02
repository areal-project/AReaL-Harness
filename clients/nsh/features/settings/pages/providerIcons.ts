import type { WorkbenchProviderConfig, WorkbenchProviderDefinition } from "../../../../client-ts/generated/host-protocol";

function strokeSvg(body: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function fillSvg(body: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">${body}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * Monochrome currentColor brand SVG icons for all 17 built-in provider presets
 * in schemas/provider-config/definitions.json (zero PNGs, dark/light native).
 */
export const PROVIDER_BRAND_SVGS: Readonly<Record<string, string>> = {
  // OpenAI & ChatGPT (6-petal hexagonal knot)
  "openai-api": strokeSvg(
    `<path d="M12 3.2a4.3 4.3 0 0 1 3.7 2.1l2.8 4.8a4.3 4.3 0 0 1-1.6 5.9l-2.6 1.5"/><path d="M19.5 7.6a4.3 4.3 0 0 1 0 4.3l-2.8 4.8a4.3 4.3 0 0 1-5.9 1.6L8.2 16.8"/><path d="M19.5 16.4a4.3 4.3 0 0 1-3.7 2.1h-5.6a4.3 4.3 0 0 1-4.3-4.3v-3"/><path d="M12 20.8a4.3 4.3 0 0 1-3.7-2.1l-2.8-4.8a4.3 4.3 0 0 1 1.6-5.9l2.6-1.5"/><path d="M4.5 16.4a4.3 4.3 0 0 1 0-4.3l2.8-4.8a4.3 4.3 0 0 1 5.9-1.6l2.6 1.5"/><path d="M4.5 7.6a4.3 4.3 0 0 1 3.7-2.1h5.6a4.3 4.3 0 0 1 4.3 4.3v3"/>`,
  ),
  "chatgpt-siwc": strokeSvg(
    `<path d="M12 3.2a4.3 4.3 0 0 1 3.7 2.1l2.8 4.8a4.3 4.3 0 0 1-1.6 5.9l-2.6 1.5"/><path d="M19.5 7.6a4.3 4.3 0 0 1 0 4.3l-2.8 4.8a4.3 4.3 0 0 1-5.9 1.6L8.2 16.8"/><path d="M19.5 16.4a4.3 4.3 0 0 1-3.7 2.1h-5.6a4.3 4.3 0 0 1-4.3-4.3v-3"/><path d="M12 20.8a4.3 4.3 0 0 1-3.7-2.1l-2.8-4.8a4.3 4.3 0 0 1 1.6-5.9l2.6-1.5"/><path d="M4.5 16.4a4.3 4.3 0 0 1 0-4.3l2.8-4.8a4.3 4.3 0 0 1 5.9-1.6l2.6 1.5"/><path d="M4.5 7.6a4.3 4.3 0 0 1 3.7-2.1h5.6a4.3 4.3 0 0 1 4.3 4.3v3"/>`,
  ),
  // Qwen / Alibaba Cloud DashScope (geometric cloud-Q ring)
  "alibaba-intl": strokeSvg(
    `<circle cx="11.5" cy="11.5" r="6.8"/><path d="M15.8 15.8L20 20"/><path d="M8.5 11.5a3 3 0 0 1 6 0"/>`,
  ),
  // xAI (bold diagonal X slash)
  "xai-api": strokeSvg(
    `<path d="M5 19L19 5"/><path d="M5 5l5.5 5.5"/><path d="M13.5 13.5L19 19"/>`,
  ),
  // Google Gemini (4-point sparkle)
  "gemini-openai": fillSvg(
    `<path d="M12 2.5C12.8 7.8 16.2 11.2 21.5 12C16.2 12.8 12.8 16.2 12 21.5C11.2 16.2 7.8 12.8 2.5 12C7.8 11.2 11.2 7.8 12 2.5Z"/>`,
  ),
  // DeepSeek (stylized whale tail & wave)
  deepseek: strokeSvg(
    `<path d="M4 15.5c2.2 2.8 6.4 3.5 10.5 2 3.2-1.2 5.5-4.3 5.5-7.5 0-2.8-2.2-5-5-5-2.6 0-4.8 1.9-5.3 4.4-.5 2.4-2.3 4.1-4.7 4.1H4z"/><circle cx="15" cy="9.5" r="1" fill="currentColor"/>`,
  ),
  // Moonshot / Kimi (crescent moon + sparkle)
  moonshot: strokeSvg(
    `<path d="M18.5 14.5A7.5 7.5 0 1 1 9.5 5.5a6 6 0 0 0 9 9Z"/><path d="M17.5 5.5v3M16 7h3"/>`,
  ),
  // Z.AI Coding Plan (geometric Z glyph)
  "zai-coding-plan": strokeSvg(
    `<path d="M5.5 6h13L5.5 18h13"/><path d="M14.5 12h4"/>`,
  ),
  // MiniMax (triple wave / M bars)
  minimax: strokeSvg(
    `<path d="M4.5 17V7l4.2 6.5L12 8.5l3.3 5L19.5 7v10"/>`,
  ),
  // Doubao / Volcengine Ark (volcanic prism peak)
  "volcengine-ark": strokeSvg(
    `<path d="M3.5 18.5L10.5 6h3l7 12.5H3.5Z"/><path d="M9.5 18.5L12 13l2.5 5.5"/>`,
  ),
  // OpenRouter (branching routing nodes)
  openrouter: strokeSvg(
    `<circle cx="5.5" cy="12" r="2.2"/><circle cx="18.5" cy="6.5" r="2.2"/><circle cx="18.5" cy="17.5" r="2.2"/><path d="M7.7 11.2L16.3 7.3"/><path d="M7.7 12.8l8.6 3.9"/>`,
  ),
  // AiHubMix (hexagonal hub with center node)
  aihubmix: strokeSvg(
    `<polygon points="12 3 19.5 7.3 19.5 16.7 12 21 4.5 16.7 4.5 7.3"/><circle cx="12" cy="12" r="2.4"/><path d="M12 3v6.6M19.5 16.7l-5.4-3.4M4.5 16.7l5.4-3.4"/>`,
  ),
  // Azure OpenAI (angled A ribbon)
  "azure-openai": strokeSvg(
    `<path d="M13 4L5 19h4.5l2-4h5l1.5 4h2.5L13 4Z"/><path d="M10.8 12.5h4.4"/>`,
  ),
  // Magpie (stylized magpie wing silhouette)
  "magpie-local": strokeSvg(
    `<path d="M4 16.5c3-5.5 7.2-9 13.5-10.5-1.2 4-3.4 7.3-6.5 9.6l4 2.4H8.5l-4.5-1.5Z"/><circle cx="14.5" cy="9.2" r="0.9" fill="currentColor"/>`,
  ),
  // Ollama (minimalist llama head silhouette)
  ollama: strokeSvg(
    `<path d="M8.5 19.5v-5.2a4.5 4.5 0 0 1 1.5-3.4V5.5a1.5 1.5 0 0 1 3 0v3h1v-3a1.5 1.5 0 0 1 3 0v5.8a5 5 0 0 1-1.5 3.6v4.6"/><circle cx="12" cy="12.5" r="0.9" fill="currentColor"/><circle cx="15" cy="12.5" r="0.9" fill="currentColor"/>`,
  ),
  // LM Studio (terminal prompt frame)
  lmstudio: strokeSvg(
    `<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M7.5 9.5v5h3"/><path d="M13 14.5v-5l2 2.5 2-2.5v5"/>`,
  ),
  // Custom OpenAI-Compatible (clean endpoint/server nodes — never Plus)
  "custom-compatible": strokeSvg(
    `<rect x="4" y="4.5" width="16" height="6" rx="1.8"/><rect x="4" y="13.5" width="16" height="6" rx="1.8"/><circle cx="7.5" cy="7.5" r="0.9" fill="currentColor"/><circle cx="7.5" cy="16.5" r="0.9" fill="currentColor"/>`,
  ),
  // Fallback for legacy Anthropic fixture rows
  anthropic: strokeSvg(
    `<path d="M14.8 5.5L20 18.5h-2.8l-5.2-13h2.8Z"/><path d="M9.2 5.5L4 18.5h2.8l1.2-3.2h4.2l1.2 3.2h2.8L11 5.5H9.2Z"/>`,
  ),
};

export const PRESET_ICON_IDS = [
  "alibaba-intl",
  "openai-api",
  "xai-api",
  "custom-compatible",
  "chatgpt-siwc",
  "gemini-openai",
  "deepseek",
  "moonshot",
  "zai-coding-plan",
  "minimax",
  "volcengine-ark",
  "openrouter",
  "aihubmix",
  "azure-openai",
  "magpie-local",
  "ollama",
  "lmstudio",
] as const;

const LEGACY_ID_ALIASES: Readonly<Record<string, string>> = {
  openai: "openai-api",
  xai: "xai-api",
  alibaba: "alibaba-intl",
  "local-ollama": "ollama",
};

export function canonicalPresetId(id?: string | null): string {
  if (!id) return "custom-compatible";
  return LEGACY_ID_ALIASES[id] ?? id;
}

export function providerBrandIcon(providerOrId:
  | string
  | null
  | undefined
  | {
      id?: string;
      iconId?: string | null;
      icon?: string | null;
      connection?: { definitionId?: string | null } | null;
    }): string {
  if (!providerOrId) return PROVIDER_BRAND_SVGS["custom-compatible"];
  if (typeof providerOrId === "string") {
    const key = canonicalPresetId(providerOrId);
    return PROVIDER_BRAND_SVGS[key] ?? PROVIDER_BRAND_SVGS["custom-compatible"];
  }
  const candidates = [
    providerOrId.iconId,
    providerOrId.connection?.definitionId,
    providerOrId.id,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = canonicalPresetId(candidate);
    if (PROVIDER_BRAND_SVGS[key]) return PROVIDER_BRAND_SVGS[key];
  }
  if (providerOrId.icon === "model-provider-openai.png") return PROVIDER_BRAND_SVGS["openai-api"];
  if (providerOrId.icon === "model-provider-alibaba-cloud.png") return PROVIDER_BRAND_SVGS["alibaba-intl"];
  if (providerOrId.icon === "model-provider-xai.png") return PROVIDER_BRAND_SVGS["xai-api"];
  return PROVIDER_BRAND_SVGS["custom-compatible"];
}

/**
 * Determine whether a configured provider is a custom endpoint or a multi-instance clone
 * so the left list and header can display the subtle `*` badge.
 */
export function isCustomOrClonedProvider(
  provider: WorkbenchProviderConfig,
  allProviders: readonly WorkbenchProviderConfig[],
  definitions: readonly WorkbenchProviderDefinition[],
): boolean {
  const defId = provider.connection?.definitionId ?? "";
  if (!defId || defId === "custom-compatible") return true;
  const canonicalDef = canonicalPresetId(defId);
  const matchingDef = definitions.find(
    (d) => canonicalPresetId(d.id) === canonicalDef,
  );
  if (!matchingDef) {
    // Unknown definition (not a built-in preset, e.g. legacy fixture custom provider)
    return !PROVIDER_BRAND_SVGS[canonicalPresetId(provider.id)];
  }
  // Multi-instance clone: either multiple configured rows share this preset, or
  // this provider's ID is a Host-generated instance ID (`app_...`) differing from the preset ID.
  const siblings = allProviders.filter(
    (p) => canonicalPresetId(p.connection?.definitionId ?? p.id) === canonicalDef,
  );
  if (siblings.length > 1) return true;
  if (provider.id.startsWith("app_") && canonicalPresetId(provider.id) !== canonicalDef) {
    return true;
  }
  return false;
}
