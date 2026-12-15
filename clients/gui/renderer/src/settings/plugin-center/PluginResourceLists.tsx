import type { ReactNode } from "react";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { Store } from "lucide-react";
import { McpSettings } from "../ResourceSettings.js";
import { PluginSkillsPage, type CenterSkill } from "../PluginSkillsPage.js";
import { Button } from "../../components/ui/button.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function PluginResourceLists({
  workspaceNav,
  session,
  operations,
  catalogView,
  drafts,
  options,
  openSkill,
  isDetail,
}: {
  workspaceNav: ReactNode;
  session: Pick<PluginSession, "navigation" | "host" | "reads" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  drafts: PluginDrafts;
  options: Pick<PluginCenterProps, "projects" | "thread" | "action" | "active" | "onStartDraft">;
  openSkill: (skill: CenterSkill) => void;
  isDetail: boolean;
}) {
  const { navigation, host, reads, operationState } = session;
  const { route, listRoute, setSelected, query, mcpAddRequest } = navigation;
  const { project } = host;
  const { refresh } = reads;
  const { disabled } = operationState;
  const { mutate } = operations;
  const { catalogRevision, packageSkills, pluginServers, markets } = catalogView;
  const { draftBusy, createSkill } = drafts;
  const { projects, thread, action, active: panelActive, onStartDraft } = options;
  const { t } = useI18n();
  return (
    <>
      {(route.kind === "skills" ||
        (route.kind === "installed" && route.tab === "skills") ||
        route.kind === "skill") && (
        <PluginSkillsPage
          workspaceNav={workspaceNav}
          active={panelActive}
          action={action}
          projects={projects}
          project={project}
          packageSkills={packageSkills}
          selected={route.kind === "skill" ? route.skill : null}
          onOpen={openSkill}
          onManagePlugin={setSelected}
          onStartDraft={onStartDraft}
          compact={listRoute.kind === "installed"}
          onCreate={() => void createSkill()}
          onBrowseMarket={() => navigation.navigateRoute({ kind: "market", audience: "public" })}
          createBusy={draftBusy}
        />
      )}
      {!isDetail && listRoute.kind === "installed" && listRoute.tab === "mcp" && (
        <McpSettings
          project={project}
          thread={thread}
          action={action}
          pluginServers={pluginServers}
          onManagePlugin={setSelected}
          onRefreshPlugins={refresh}
          addRequest={mcpAddRequest}
        />
      )}
      {!isDetail && listRoute.kind === "installed" && listRoute.tab === "markets" && (
        <div className="plugin-compact-list">
          {markets
            .filter((item) =>
              `${item.name} ${item.sourceUrl || item.root}`
                .toLowerCase()
                .includes(query.toLowerCase()),
            )
            .map((item) => (
              <article className="plugin-catalog-row" key={item.root}>
                <span className="plugin-resource-icon">
                  <Store size={19} />
                </span>
                <div className="plugin-market-info">
                  <strong>{item.name}</strong>
                  <small>{item.sourceUrl || item.root}</small>
                  {item.resolvedCommit && <small>{item.resolvedCommit}</small>}
                </div>
                <Button
                  variant="ghost"
                  disabled={disabled}
                  onClick={() =>
                    void mutate({
                      operation: "marketplaceRemove",
                      root: item.root,
                      expectedRevision: catalogRevision(),
                    })
                  }
                >
                  {t("settings.pluginCenter.removeSource")}
                </Button>
              </article>
            ))}
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() =>
              void mutate({
                operation: "marketplaceUpdate",
                expectedRevision: catalogRevision(),
              })
            }
          >
            {t("settings.pluginCenter.refreshGitSourceSnapshot")}
          </Button>
        </div>
      )}
    </>
  );
}
