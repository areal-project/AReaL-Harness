import type { PluginSession } from "./usePluginSession.js";
import { UiMessageError } from "../../i18n/IntlProvider.js";
import { currentErrorText } from "../../errors/currentErrorText.js";
import { useEffect, useRef, useState } from "react";
import type { CenterSkill } from "../PluginSkillsPage.js";
import { supportBlocked } from "../PluginComponentSupport.js";
import type { Data } from "../../services.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import { reviewDigest, officialMarket } from "./pluginMetadata.js";

const defaultMarketSyncs = new Map<string | undefined, Promise<void>>();
export function usePluginCatalog({
  session,
  operations,
  panelActive,
}: {
  session: Pick<PluginSession, "navigation" | "host" | "reads">;
  operations: PluginOperations;
  panelActive: boolean;
}) {
  const { navigation, host, reads } = session;
  const { listRoute, setSelected, query } = navigation;
  const { projectId, api } = host;
  const { catalog, allConnections } = reads;
  const { mutate } = operations;

  const catalogRevision = () => {
    if (!catalog) throw new UiMessageError({ id: "settings.pluginCenter.pluginOperationFailed" });
    return catalog.revision;
  };
  const installed = (catalog?.data ?? []).filter((item) => item.installed);
  const packageSkills: CenterSkill[] = installed.flatMap((item) =>
    (item.installedSkills ?? []).map((skill) => ({
      ...skill,
      key: `${item.id}:${item.installedDigest}:${skill.id}`,
      enabled:
        item.enabled &&
        !item.componentChoices?.disabledSkills?.includes(skill.id) &&
        !supportBlocked(item.installedComponentSupport, item.installedDigest),
      sourceLabel: {
        id: "settings.pluginCenter.pluginsValue",
        values: {
          value0: item.installedMetadata?.displayName || item.installedMetadata?.name || item.id,
        },
      },
      pluginId: item.id,
      projectId,
      scope: "plugin",
    })),
  );
  const pluginServers = allConnections.flatMap((row) => {
    const owner = installed.find(
      (item) => item.id === row.pluginId && item.installedDigest === row.installedDigest,
    );
    return owner
      ? (row.servers ?? []).map((server: Data) => ({
          key: `${row.pluginId}:${row.installedDigest}:${server.serverId}`,
          serverId: server.serverId,
          state: server.state ?? row.state,
          owner: {
            pluginId: owner.id,
            pluginName: owner.displayName || owner.name,
            installedDigest: owner.installedDigest!,
            enabled: owner.enabled,
            compatibilityBlocked: supportBlocked(
              owner.installedComponentSupport,
              owner.installedDigest,
            ),
          },
        }))
      : [];
  });
  const audience = listRoute.kind === "market" ? listRoute.audience : "personal";
  const markets = catalog?.marketplaces ?? [];
  const marketFor = (item: PluginDetail) =>
    markets.find((market) => item.id.endsWith(`@${market.name}`));
  const items = (catalog?.data ?? []).filter(
    (item) =>
      (listRoute.kind !== "installed" || item.installed) &&
      (listRoute.kind !== "market" ||
        (audience === "public"
          ? officialMarket(marketFor(item)?.sourceUrl)
          : !officialMarket(marketFor(item)?.sourceUrl))) &&
      `${item.displayName} ${item.name} ${item.id} ${item.description}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const [syncError, setSyncError] = useState("");
  const defaultMarketAttempted = useRef(false);
  const syncGeneration = useRef(0);
  const syncOwner = useRef(projectId);
  useEffect(() => {
    if (
      panelActive &&
      listRoute.kind === "market" &&
      audience === "public" &&
      syncOwner.current === projectId
    )
      return;
    syncOwner.current = projectId;
    defaultMarketAttempted.current = false;
    syncGeneration.current++;
    setSyncError("");
  }, [panelActive, listRoute.kind, audience, projectId]);
  // 打开官方市场时让 Host 登记或按每小时节流拉新内置默认市场；仅对在途与当次打开去重，失败后下次进入可自动重试。
  useEffect(() => {
    if (
      !panelActive ||
      !catalog ||
      listRoute.kind !== "market" ||
      audience !== "public" ||
      defaultMarketAttempted.current
    )
      return;
    defaultMarketAttempted.current = true;
    const ticket = ++syncGeneration.current;
    setSyncError("");
    // 重新打开同一项目时订阅在途请求，避免重复写入或丢失失败结果。
    let pending = defaultMarketSyncs.get(projectId);
    if (!pending) {
      const expectedRevision = catalog.revision;
      pending = api({ operation: "marketplaceSyncDefault", expectedRevision })
        .then((updated) => {
          if (updated?.revision !== expectedRevision) {
            window.dispatchEvent(new Event("areal-plugins-changed"));
          }
        })
        .finally(() => {
          defaultMarketSyncs.delete(projectId);
        });
      defaultMarketSyncs.set(projectId, pending);
    }
    void pending.catch((cause) => {
      if (ticket === syncGeneration.current) setSyncError(currentErrorText(cause));
    });
  }, [panelActive, catalog, listRoute.kind, audience, api, projectId]);
  // 卡片“添加”：后端判定可直接安装的一键装好；还要配置、核对或登录的进详情页。
  const quickAdd = async (item: PluginDetail) => {
    if (item.status?.nextAction !== "install") return setSelected(item.id);
    const result = await mutate({
      operation: "pluginInstall",
      id: item.id,
      source: item.source,
      expectedDigest: reviewDigest(item),
      expectedRevision: item.revision,
    });
    const installed = result as PluginDetail | undefined;
    if (installed?.status?.nextAction !== "none") setSelected(item.id);
  };

  return {
    syncError,
    catalogRevision,
    installed,
    packageSkills,
    pluginServers,
    audience,
    markets,
    marketFor,
    items,
    quickAdd,
  };
}

export type PluginCatalogView = ReturnType<typeof usePluginCatalog>;
