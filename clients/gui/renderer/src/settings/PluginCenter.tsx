import { TitleTooltip } from "@areal/ui";
import { useI18n } from "../i18n/IntlProvider.js";
import type { ReactNode } from "react";
import {
  ArrowLeft,
  Box,
  ChevronRight,
  Package,
  Plug,
  RefreshCw,
  Store,
  Upload,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { SettingsPluginIcon } from "./settingsNavIcons.js";
import type { CenterSkill, ResourceDraftSeed } from "./PluginSkillsPage.js";
import { Button } from "../components/ui/button.js";
import { SettingsSearchInput } from "./SettingsSearchInput.js";
import { SettingsSegmentedTabs } from "./SettingsSegmentedTabs.js";
import type { ScopedProps } from "./ScopedSkillsSettings.js";
import type { Data } from "../services.js";
import { failure, usePluginSubmission } from "./usePluginSubmission.js";
import "./PluginCenter.css";
import { usePluginSession } from "./plugin-center/usePluginSession.js";
import { usePluginOperations } from "./plugin-center/usePluginOperations.js";
import { usePluginCatalog } from "./plugin-center/usePluginCatalog.js";
import { usePluginDrafts } from "./plugin-center/usePluginDrafts.js";
import { pluginDetailPresentation } from "./plugin-center/pluginDetailPresentation.js";
import { PluginCatalogFeedback } from "./plugin-center/PluginCatalogFeedback.js";
import { PluginCatalogList } from "./plugin-center/PluginCatalogList.js";
import { PluginResourceLists } from "./plugin-center/PluginResourceLists.js";
import { PluginSourceDialogs } from "./plugin-center/PluginSourceDialogs.js";
import { PluginDetailPage } from "./plugin-center/PluginDetailPage.js";

export type { PluginDetail, PluginCommand, PluginMutate } from "./pluginTypes.js";
export type PluginCenterProps = ScopedProps & {
  active: boolean;
  marketRequest: number;
  surface: "workspace" | "settings";
  projects: Data[];
  initialTab?: "plugins" | "mcp" | "skills" | "markets";
  onOpenThread?: (projectId: string, threadId: string) => void;
  apps?: (pluginId: string) => ReactNode;
  onSettings: () => void;
  onMarket: (preserveDetail?: boolean) => void;
  onChooseProject: () => void;
  onSelectProject: (id: string) => void;
  onStartDraft: (seed: ResourceDraftSeed) => Promise<void>;
  onRunCommand?: (command: import("../services.js").PluginCommandRef) => Promise<void>;
  onReturnToTask?: () => void;
};

export function PluginCenter(options: PluginCenterProps) {
  const { active: panelActive, surface, onSettings, onReturnToTask, onMarket } = options;
  const submission = usePluginSubmission();
  const writes = {
    ...submission,
    unconfirmedFailure: submission.error?.submissionUnknown ? submission.error : null,
  };
  const session = usePluginSession(options, writes);
  const { navigation, host, operationState, reads, form } = session;
  const operations = usePluginOperations({ session, options });
  const catalogView = usePluginCatalog({ session, operations, panelActive });
  const drafts = usePluginDrafts({ session, onStartDraft: options.onStartDraft });
  const presentation = pluginDetailPresentation({ session, operations, surface });
  const {
    navigate,
    route,
    setRoute,
    listRoute,
    selected,
    setSelected,
    navigateRoute,
    scrollRegion,
    searchInput,
    closeDetail,
    query,
    setQuery,
    setMcpAddRequest,
  } = navigation;
  const { installed, audience } = catalogView;
  const { loading, refresh } = reads;
  const { detailContent } = presentation;
  const { project, projectId, connected, api } = host;
  const { setError } = writes;
  const { setAdding, setArchive } = form;
  const { busy, disabled } = operationState;
  const { draftBusy, createSkill } = drafts;
  const { t } = useI18n();
  const openSkill = (skill: CenterSkill) =>
    navigateRoute({ kind: "skill", skill, returnTo: listRoute });
  const showPlugins =
    listRoute.kind === "market" || (listRoute.kind === "installed" && listRoute.tab === "plugins");
  const isDetail = route.kind === "plugin" || route.kind === "skill";
  const pickArchive = async () => {
    setError(null);
    try {
      const selection = await api({ projectId, operation: "pluginArchivePick" });
      if (!("canceled" in selection)) setArchive(selection);
    } catch (cause) {
      setError(failure(cause));
    }
  };
  const addMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            disabled={disabled}
            aria-label={t("settings.pluginCenter.addResource")}
          >
            {t("settings.pluginCenter.add")}
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => setAdding(true)}>
          <Store size={16} />
          {t("settings.pluginCenter.addMarketplace")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() =>
            navigate(() => {
              setRoute({ kind: "installed", tab: "mcp" });
              setMcpAddRequest((value) => value + 1);
            })
          }
        >
          <Plug size={16} />
          {t("settings.pluginCenter.addMCP")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void pickArchive()}>
          <Upload size={16} />
          {t("settings.pluginCenter.uploadPluginPackage")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const title =
    route.kind === "plugin"
      ? detailContent?.displayName || detailContent?.name || selected
      : route.kind === "skill"
        ? route.skill.name
        : listRoute.kind === "market"
          ? t("settings.pluginCenter.pluginMarketplace")
          : listRoute.kind === "skills"
            ? "Skills"
            : t("settings.pluginCenter.plugins");
  return (
    <div
      className={`plugin-center ${surface === "settings" ? "plugin-center-settings" : "plugin-center-workspace"}`}
      hidden={!panelActive}
    >
      {surface === "workspace" && (
        <aside
          className="plugin-center-sidebar"
          aria-label={t("settings.pluginCenter.pluginNavigation")}
        >
          <div className="plugin-center-sidebar-title">AReaL Harness</div>
          <small className="plugin-nav-label">{t("settings.pluginCenter.extensions")}</small>
          <Button
            unstyled
            data-slot={undefined}
            type="submit"
            aria-current={listRoute.kind === "market" && !isDetail ? "page" : undefined}
            onClick={() => navigateRoute({ kind: "market", audience: "public" })}
          >
            <SettingsPluginIcon width={15} height={15} />
            {t("settings.pluginCenter.pluginMarketplace")}
          </Button>
          <Button
            unstyled
            data-slot={undefined}
            type="submit"
            aria-current={listRoute.kind === "skills" && !isDetail ? "page" : undefined}
            onClick={() => navigateRoute({ kind: "skills" })}
          >
            <Box size={15} strokeWidth={1.5} />
            Skills
          </Button>
          <small className="plugin-nav-label plugin-installed-label">
            {t("settings.pluginCenter.installed")}
          </small>
          <div className="plugin-installed-shortcuts">
            {installed.map((item) => (
              <Button
                unstyled
                data-slot={undefined}
                type="submit"
                key={item.id}
                aria-current={route.kind === "plugin" && selected === item.id ? "page" : undefined}
                onClick={() => setSelected(item.id)}
              >
                <Package size={16} />
                <span>
                  {item.installedMetadata?.displayName || item.installedMetadata?.name || item.id}
                </span>
              </Button>
            ))}
          </div>
          <Button
            unstyled
            data-slot={undefined}
            type="submit"
            className="mt-4"
            onClick={() => navigate(onSettings)}
          >
            {t("settings.pluginCenter.manageInstalled")}
          </Button>
        </aside>
      )}
      <div className="plugin-center-scroll" ref={scrollRegion} aria-busy={loading}>
        <div className={`plugin-center-content ${isDetail ? "plugin-center-detail" : ""}`}>
          {onReturnToTask && (
            <Button variant="ghost" size="sm" className="mb-4" onClick={onReturnToTask}>
              <ArrowLeft size={15} />
              {t("settings.pluginCenter.returnToTask")}
            </Button>
          )}
          {isDetail ? (
            <nav className="plugin-breadcrumb" aria-label={t("settings.pluginCenter.breadcrumb")}>
              <Button
                unstyled
                data-slot={undefined}
                type="submit"
                aria-label={t("settings.pluginCenter.backToPluginList")}
                onClick={closeDetail}
              >
                <ArrowLeft size={15} />
                {listRoute.kind === "installed"
                  ? t("settings.pluginCenter.pluginSettings")
                  : listRoute.kind === "skills"
                    ? "Skills"
                    : t("settings.pluginCenter.pluginMarketplace")}
              </Button>
              <ChevronRight size={13} />
              <span>{title}</span>
            </nav>
          ) : (
            <>
              {!(surface === "workspace" && listRoute.kind === "skills") && (
                <header className="plugin-center-header">
                  <div>
                    {project && (
                      <TitleTooltip title={project.root}>
                        <p className="plugin-management-context">
                          {t("settings.pluginCenter.managedProjectName", {
                            name: project.name || project.root?.split(/[\\/]/).pop(),
                          })}
                        </p>
                      </TitleTooltip>
                    )}
                    <h1>{title}</h1>
                    <p>
                      {listRoute.kind === "market"
                        ? t("settings.pluginCenter.discoverAndInstallPluginsToExtendAReaL")
                        : listRoute.kind === "skills"
                          ? t("settings.pluginCenter.addReusableExpertiseForDifferentTasks")
                          : t("settings.pluginCenter.manageInstalledPluginsMCPServersAndSkills")}
                    </p>
                  </div>
                  <div className="plugin-center-toolbar">
                    {(showPlugins ||
                      (listRoute.kind === "installed" && listRoute.tab === "markets")) && (
                      <SettingsSearchInput
                        ref={searchInput}
                        containerClassName="plugin-center-search"
                        aria-label={t("settings.pluginCenter.searchPluginPackages")}
                        placeholder={t("settings.pluginCenter.searchPlugins")}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onClear={() => setQuery("")}
                        clearLabel={t("settings.pluginCenter.clearPluginSearch")}
                      />
                    )}
                    {listRoute.kind === "skills" ? (
                      <Button disabled={draftBusy} onClick={() => void createSkill()}>
                        {t("settings.pluginCenter.createSkill")}
                      </Button>
                    ) : (
                      <>
                        {surface === "settings" && (
                          <Button variant="outline" onClick={() => navigate(onMarket)}>
                            {t("settings.pluginCenter.browseMarketplace")}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t("settings.pluginCenter.refreshMarketplace")}
                          disabled={!connected || busy || loading}
                          onClick={() => void refresh()}
                        >
                          <RefreshCw size={16} />
                        </Button>
                        {addMenu}
                      </>
                    )}
                  </div>
                </header>
              )}
              {listRoute.kind === "market" && (
                <SettingsSegmentedTabs
                  ariaLabel={t("settings.pluginCenter.marketplaceScope")}
                  items={[
                    { label: t("settings.pluginCenter.public"), value: "public" },
                    { label: t("settings.pluginCenter.personal"), value: "personal" },
                  ]}
                  value={audience}
                  onValueChange={(value) => {
                    setQuery("");
                    navigateRoute({ kind: "market", audience: value as "public" | "personal" });
                  }}
                />
              )}
              {listRoute.kind === "installed" && (
                <SettingsSegmentedTabs
                  ariaLabel={t("settings.pluginCenter.installedResourceType")}
                  activateOnFocus={false}
                  items={[
                    { label: t("settings.pluginCenter.plugins"), value: "plugins" },
                    { label: "MCP", value: "mcp" },
                    { label: "Skills", value: "skills" },
                    { label: t("settings.pluginCenter.marketplace"), value: "markets" },
                  ]}
                  value={listRoute.tab}
                  onValueChange={(value) => {
                    setQuery("");
                    navigateRoute({
                      kind: "installed",
                      tab: value as "plugins" | "mcp" | "skills" | "markets",
                    });
                  }}
                />
              )}
            </>
          )}

          <PluginCatalogFeedback
            session={session}
            operations={operations}
            options={options}
            isDetail={isDetail}
          />
          <PluginCatalogList
            session={session}
            operations={operations}
            catalogView={catalogView}
            showPlugins={showPlugins}
            isDetail={isDetail}
          />
          <PluginResourceLists
            session={session}
            operations={operations}
            catalogView={catalogView}
            drafts={drafts}
            options={options}
            openSkill={openSkill}
            isDetail={isDetail}
          />
          <PluginSourceDialogs
            session={session}
            operations={operations}
            catalogView={catalogView}
            options={options}
          />
          <PluginDetailPage
            session={session}
            operations={operations}
            catalogView={catalogView}
            drafts={drafts}
            presentation={presentation}
            options={options}
            openSkill={openSkill}
            isDetail={isDetail}
          />
        </div>
      </div>
    </div>
  );
}
