import {
  FeedbackNotice,
  TitleTooltip,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Button,
  SegmentedControl,
} from "@areal/ui-web";
import { WorkspaceHeader } from "../app-shell/WorkbenchShell.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { lazy, Suspense, type ReactNode } from "react";
import { ErrorBoundary } from "../resilience/ErrorBoundary.js";
import {
  ArrowLeft,
  ArrowUpRight,
  ListFilter,
  ChevronDown,
  ChevronRight,
  Package,
  Plug,
  RefreshCw,
  Store,
  Upload,
} from "lucide-react";
import type { CenterSkill, ResourceDraftSeed } from "./PluginSkillsPage.js";
import { SettingsSearchInput } from "./SettingsSearchInput.js";
import type { ScopedProps } from "./ScopedSkillsSettings.js";
import type { Data } from "../services.js";
import { failure, usePluginSubmission } from "./usePluginSubmission.js";
import "./PluginCenter.layout.css";
import "@areal/harness-ui/plugins.css";
import { usePluginSession } from "./plugin-center/usePluginSession.js";
import { usePluginOperations } from "./plugin-center/usePluginOperations.js";
import { usePluginCatalog } from "./plugin-center/usePluginCatalog.js";
import { usePluginDrafts } from "./plugin-center/usePluginDrafts.js";
import { pluginDetailPresentation } from "./plugin-center/pluginDetailPresentation.js";
import { PluginCatalogFeedback } from "./plugin-center/PluginCatalogFeedback.js";
import { PluginCatalogList } from "./plugin-center/PluginCatalogList.js";
import { PluginResourceLists } from "./plugin-center/PluginResourceLists.js";
import { PluginSourceDialogs } from "./plugin-center/PluginSourceDialogs.js";

const PluginDetailPage = lazy(() =>
  import("./plugin-center/PluginDetailPage.js").then((module) => ({
    default: module.PluginDetailPage,
  })),
);

export type { PluginDetail, PluginCommand, PluginMutate } from "./pluginTypes.js";
export type PluginCenterProps = ScopedProps & {
  active: boolean;
  chrome?: ReactNode;
  marketRequest: number;
  surface: "workspace" | "settings";
  projects: Data[];
  projectTitles?: NonNullable<import("../services.js").Snapshot["library"]>["projects"];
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
  const { project, projectId, api } = host;
  const { setError } = writes;
  const { setAdding, setArchive } = form;
  const { busy, disabled, marketplaceDisabled } = operationState;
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
  const workspace = surface === "workspace";
  const addMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant={workspace ? "default" : "outline"}
            shape={workspace ? "pill" : "default"}
            disabled={marketplaceDisabled}
            aria-label={t("settings.pluginCenter.addResource")}
          >
            {t("settings.pluginCenter.add")}
            {workspace && <ChevronDown size={14} />}
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => setAdding(true)}>
          <Store size={16} />
          {t("settings.pluginCenter.addMarketplace")}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={disabled}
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
        <DropdownMenuItem disabled={disabled} onClick={() => void pickArchive()}>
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
        : t("settings.pluginCenter.plugins");
  const projectName = project?.projectless
    ? t("common.conversation.projectless")
    : project?.name || project?.root?.split(/[\\/]/).pop();
  const projectContext = project && (
    <TitleTooltip title={project.projectless ? projectName : project.root}>
      <span className="plugin-management-context">
        {workspace || project.projectless
          ? projectName
          : t("settings.pluginCenter.managedProjectName", { name: projectName })}
      </span>
    </TitleTooltip>
  );
  const returnToTask = onReturnToTask && (
    <Button variant="ghost" size="sm" onClick={onReturnToTask}>
      <ArrowLeft size={15} />
      {t("settings.pluginCenter.returnToTask")}
    </Button>
  );
  const workspaceNav = workspace && (
    <nav className="plugin-center-nav" aria-label={t("settings.pluginCenter.pluginNavigation")}>
      <Button
        variant="ghost-subtle"
        shape="pill"
        size="lg"
        active={listRoute.kind === "market"}
        aria-label={t("settings.pluginCenter.pluginMarketplace")}
        aria-current={listRoute.kind === "market" ? "page" : undefined}
        onClick={() => navigateRoute({ kind: "market", audience: "public" })}
      >
        {t("settings.pluginCenter.plugins")}
      </Button>
      <Button
        variant="ghost-subtle"
        shape="pill"
        size="lg"
        active={listRoute.kind === "skills"}
        aria-current={listRoute.kind === "skills" ? "page" : undefined}
        onClick={() => navigateRoute({ kind: "skills" })}
      >
        Skills
      </Button>
      <div className="plugin-center-management">
        {projectContext}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost-subtle" active={listRoute.kind === "installed"}>
                {t("settings.pluginCenter.manage")}
                <ChevronDown size={14} />
              </Button>
            }
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => navigate(onSettings)}>
              <ArrowUpRight size={16} />
              {t("settings.pluginCenter.manageInstalled")}
            </DropdownMenuItem>
            {installed.length > 0 && <DropdownMenuSeparator />}
            {installed.map((item) => (
              <DropdownMenuItem
                key={item.id}
                aria-current={route.kind === "plugin" && selected === item.id ? "page" : undefined}
                onClick={() => setSelected(item.id)}
              >
                <Package size={16} />
                <span className="truncate">
                  {item.installedMetadata?.displayName || item.installedMetadata?.name || item.id}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {route.kind === "market" && (
          <>
            <span className="plugin-filter-divider" aria-hidden="true" />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost-subtle"
                    size="icon"
                    active={audience === "personal"}
                    aria-label={t("settings.pluginCenter.marketplaceScope")}
                    title={t("settings.pluginCenter.marketplaceScope")}
                  >
                    <ListFilter size={16} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuRadioGroup
                  value={audience}
                  onValueChange={(value) => {
                    if (value !== "public" && value !== "personal") return;
                    setQuery("");
                    navigateRoute({ kind: "market", audience: value });
                  }}
                >
                  <DropdownMenuRadioItem value="public">
                    {t("settings.pluginCenter.public")}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="personal">
                    {t("settings.pluginCenter.personal")}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
    </nav>
  );
  return (
    <div
      className={`plugin-center ${surface === "settings" ? "plugin-center-settings" : "plugin-center-workspace"}`}
      hidden={!panelActive}
    >
      {workspace && (
        <WorkspaceHeader>
          {options.chrome}
          {returnToTask}
        </WorkspaceHeader>
      )}
      <div className="plugin-center-scroll" ref={scrollRegion} aria-busy={loading}>
        <div className={`plugin-center-content ${isDetail ? "plugin-center-detail" : ""}`}>
          {!workspace && returnToTask && <div className="mb-4">{returnToTask}</div>}
          {isDetail && workspaceNav}
          {isDetail ? (
            <nav className="plugin-breadcrumb" aria-label={t("settings.pluginCenter.breadcrumb")}>
              <Button
                variant="ghost"
                size="none"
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
                    {!workspace && projectContext}
                    <h1>{title}</h1>
                    {!workspace && (
                      <p>{t("settings.pluginCenter.manageInstalledPluginsMCPServersAndSkills")}</p>
                    )}
                  </div>
                  <div className="plugin-center-toolbar">
                    {(showPlugins ||
                      (listRoute.kind === "installed" && listRoute.tab === "markets")) && (
                      <SettingsSearchInput
                        ref={searchInput}
                        containerClassName="plugin-center-search"
                        className={workspace ? "rounded-full" : undefined}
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
                          disabled={busy || loading}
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
              {listRoute.kind !== "skills" && workspaceNav}
              {listRoute.kind === "installed" && (
                <SegmentedControl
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

          {!isDetail && catalogView.syncError && (
            <FeedbackNotice layout="stacked" tone="error" message={catalogView.syncError} />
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
            workspaceNav={workspaceNav}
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
          {selected && (
            <ErrorBoundary level="panel" scope="plugins.detail" resetKey={selected}>
              <Suspense
                fallback={route.kind === "plugin" && <div role="status">{t("common.loading")}</div>}
              >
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
              </Suspense>
            </ErrorBoundary>
          )}
        </div>
      </div>
    </div>
  );
}
