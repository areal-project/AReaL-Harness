import type { SettingsLocale } from "../components/settings-kit/types";
import { uiLocale } from "./i18n";

export interface FeatureLocaleCatalog {
  readonly en?: Readonly<Record<string, string>>;
  readonly "zh-CN": Readonly<Record<string, string>>;
}

const featureCatalogs = new Map<string, FeatureLocaleCatalog>();

function interpolate(template: string, args: readonly unknown[]): string {
  return args.length
    ? template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]))
    : template;
}

export function registerFeatureI18n(
  featureId: string,
  catalog: FeatureLocaleCatalog,
): () => void {
  featureCatalogs.set(featureId, catalog);
  return () => {
    if (featureCatalogs.get(featureId) === catalog) {
      featureCatalogs.delete(featureId);
    }
  };
}

export function translateWithCatalog(
  catalog: FeatureLocaleCatalog | undefined,
  key: string,
  locale: SettingsLocale = uiLocale(),
  ...args: unknown[]
): string {
  const table =
    locale === "zh-CN"
      ? catalog?.["zh-CN"]
      : catalog?.en;
  const template =
    (table && Object.hasOwn(table, key) ? table[key] : undefined) ??
    (catalog?.en && Object.hasOwn(catalog.en, key) ? catalog.en[key] : undefined) ??
    key;
  return interpolate(template, args);
}

export function translateFeatureKey(
  featureId: string,
  key: string,
  ...args: unknown[]
): string {
  return translateWithCatalog(featureCatalogs.get(featureId), key, uiLocale(), ...args);
}

/**
 * Co-located per-feature i18n helper (`clients/nsh/features/<feat>/i18n.ts`):
 * reactive to `uiLocale()` without requiring edits to central `clients/nsh/shared/i18n.ts`.
 */
export function createFeatureI18n<const TZh extends Readonly<Record<string, string>>>(
  featureId: string,
  catalog: {
    readonly en?: Readonly<Partial<Record<keyof TZh & string, string>>>;
    readonly "zh-CN": TZh;
  },
) {
  registerFeatureI18n(featureId, catalog as FeatureLocaleCatalog);
  return {
    featureId,
    catalog: catalog as FeatureLocaleCatalog,
    t(key: keyof TZh & string, ...args: unknown[]): string {
      return translateWithCatalog(catalog as FeatureLocaleCatalog, key, uiLocale(), ...args);
    },
  };
}
