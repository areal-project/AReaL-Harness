import type { CSSProperties } from "react";
import type { PluginSession } from "./usePluginSession.js";
import { EmptyState } from "@areal/ui";
import { useI18n } from "../../i18n/IntlProvider.js";
import { MoreHorizontal, Package, Plus } from "lucide-react";
import { Switch } from "../../components/ui/switch.js";
import { Button } from "../../components/ui/button.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import { pluginInterface } from "./pluginMetadata.js";

const FEATURED = "\u0000featured";
const featured = (item: PluginDetail) =>
  (item.interface as { featured?: unknown } | null | undefined)?.featured === true;
function PluginRowInfo({ item, market }: { item: PluginDetail; market: boolean }) {
  const name = item.displayName || item.name || item.id;
  const metadata = market ? pluginInterface(item.interface) : null;
  return (
    <span className="plugin-row-info">
      <span
        className="plugin-resource-icon"
        aria-hidden="true"
        style={{ "--plugin-color": metadata?.brandColor } as CSSProperties}
      >
        {market ? Array.from(name)[0]?.toUpperCase() : <Package size={20} />}
      </span>
      <span>
        <strong>{name}</strong>
        <small>{metadata?.shortDescription || item.description || item.id}</small>
      </span>
    </span>
  );
}

export function PluginCatalogList({
  session,
  operations,
  catalogView,
  showPlugins,
  isDetail,
}: {
  session: Pick<PluginSession, "navigation" | "reads" | "form" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  showPlugins: boolean;
  isDetail: boolean;
}) {
  const { navigation, reads, form, operationState } = session;
  const { listRoute, setSelected, navigateRoute, searchInput, pluginRows, query, setQuery } =
    navigation;
  const { catalog, loading } = reads;
  const { setAdding, setRoot, setAddKind } = form;
  const { busy, disabled } = operationState;
  const { mutate } = operations;
  const { catalogRevision, audience, marketFor, items, quickAdd } = catalogView;
  const { t } = useI18n();
  if (isDetail || !showPlugins) return null;
  return (
    <div
      className={listRoute.kind === "installed" ? "plugin-compact-list" : "plugin-market-groups"}
    >
      {(listRoute.kind === "installed"
        ? [{ key: "installed", value: null, label: t("settings.pluginCenter.installed") }]
        : [
            ...(audience === "public" && items.some(featured) ? [FEATURED] : []),
            ...new Set(
              items.map((item) =>
                audience === "personal"
                  ? marketFor(item)?.name || null
                  : pluginInterface(item.interface).category || null,
              ),
            ),
          ].map((value) => ({
            key: JSON.stringify([audience, value]),
            value,
            label:
              value === FEATURED
                ? t("settings.pluginCenter.featured")
                : value ||
                  t(
                    audience === "personal"
                      ? "settings.pluginCenter.importedPluginPackage"
                      : "settings.pluginCenter.plugins",
                  ),
          }))
      ).map((group) => {
        const rows =
          listRoute.kind === "installed"
            ? items
            : group.value === FEATURED
              ? items.filter(featured)
              : items.filter(
                  (item) =>
                    (audience === "personal"
                      ? marketFor(item)?.name || null
                      : pluginInterface(item.interface).category || null) === group.value,
                );
        return (
          <section className="plugin-market-group" key={group.key}>
            <h2>{group.label}</h2>
            <div
              className={listRoute.kind === "installed" ? "plugin-row-list" : "plugin-catalog-grid"}
            >
              {rows.map((item) => (
                <article
                  className="plugin-catalog-row"
                  key={item.id}
                  aria-label={t("settings.pluginCenter.valuePluginValue", {
                    value0: item.displayName || item.name,
                    value1: item.id,
                  })}
                >
                  <Button
                    type="button"
                    variant="row"
                    size="none"
                    className="min-w-0 flex-1 shrink"
                    ref={(element) => {
                      if (element) pluginRows.current.set(item.id, element);
                      else pluginRows.current.delete(item.id);
                    }}
                    aria-label={t("settings.pluginCenter.viewPluginValue", {
                      value0: item.id,
                    })}
                    onClick={() => setSelected(item.id)}
                  >
                    <PluginRowInfo item={item} market={listRoute.kind === "market"} />
                  </Button>
                  {listRoute.kind === "installed" ? (
                    <Switch
                      aria-label={t("settings.pluginCenter.valuePluginValueInTheCurrentProject", {
                        value0: item.enabled
                          ? t("settings.pluginCenter.disable")
                          : t("settings.pluginCenter.enable"),
                        value1: item.id,
                      })}
                      checked={item.enabled}
                      disabled={disabled}
                      onCheckedChange={(enabled) =>
                        void mutate({
                          operation: "pluginConfigure",
                          id: item.id,
                          scope: "project",
                          enabled,
                          expectedRevision: catalogRevision(),
                        })
                      }
                    />
                  ) : (
                    <Button
                      type="button"
                      variant="ghost-subtle"
                      size="icon-lg"
                      aria-label={t("settings.pluginCenter.valuePluginValue2", {
                        value0: item.installed
                          ? t("settings.pluginCenter.manage")
                          : t("settings.pluginCenter.add"),
                        value1: item.id,
                      })}
                      disabled={busy || (!item.installed && disabled)}
                      onClick={() => (item.installed ? setSelected(item.id) : void quickAdd(item))}
                    >
                      {item.installed ? <MoreHorizontal size={18} /> : <Plus size={18} />}
                    </Button>
                  )}
                </article>
              ))}
            </div>
          </section>
        );
      })}
      {!loading && catalog && !items.length && (
        <EmptyState
          icon={<Package size={28} />}
          title={
            query
              ? t("settings.pluginCenter.noMatchingPlugins")
              : listRoute.kind === "installed"
                ? t("settings.pluginCenter.noPluginsInstalled")
                : audience === "public"
                  ? t("settings.pluginCenter.noOfficialPluginMarketplaceAdded")
                  : t("settings.pluginCenter.noPersonalPluginMarketplaceAdded")
          }
          description={
            query
              ? t("settings.pluginCenter.tryAnotherNameOrKeyword")
              : listRoute.kind === "installed"
                ? t("settings.pluginCenter.noPluginsInstalledHint")
                : t("settings.pluginCenter.addAMarketplaceToViewPluginContents")
          }
          action={
            query ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setQuery("");
                  searchInput.current?.focus();
                }}
              >
                {t("settings.pluginCenter.clearSearch")}
              </Button>
            ) : listRoute.kind === "installed" ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => navigateRoute({ kind: "market", audience: "public" })}
              >
                {t("settings.pluginCenter.browseMarketplace")}
              </Button>
            ) : listRoute.kind === "market" ? (
              <Button
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  setAddKind(audience === "public" ? "git" : "local");
                  setRoot(
                    audience === "public" ? "https://github.com/Sailfishc/areal-plugin.git" : "",
                  );
                  setAdding(true);
                }}
              >
                {t("settings.pluginCenter.addPluginMarketplace")}
              </Button>
            ) : undefined
          }
        />
      )}
    </div>
  );
}
