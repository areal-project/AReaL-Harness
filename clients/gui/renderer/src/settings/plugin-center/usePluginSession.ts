import { projectUserState } from "../../state/userStates.js";
import type { UiMessage } from "../../i18n/IntlProvider.js";
import { useGuardedNavigation } from "../UnsavedChanges.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Data, ManagementRequest } from "../../services.js";
import { type PluginFailure, type usePluginSubmission, failure } from "../usePluginSubmission.js";
import { usePluginCenter } from "../usePluginCenter.js";
import { pluginMethods } from "./pluginPendingOperations.js";
import type { CenterSkill } from "../PluginSkillsPage.js";
import { usePluginDetailControls } from "./usePluginDetailControls.js";
import type { PluginCenterProps } from "../PluginCenter.js";

type ListRoute =
  | { kind: "market"; audience: "public" | "personal" }
  | { kind: "skills" }
  | { kind: "installed"; tab: "plugins" | "mcp" | "skills" | "markets" };
type CenterRoute =
  | ListRoute
  | { kind: "plugin"; id: string; returnTo: ListRoute }
  | { kind: "skill"; skill: CenterSkill; returnTo: ListRoute };
type PluginListReturn = {
  projectId: string;
  route: ListRoute;
  pluginId: string;
  scrollTop: number;
};

function usePluginSourceForm() {
  const [adding, setAdding] = useState(false);
  const [root, setRoot] = useState("");
  const [addKind, setAddKind] = useState("local");
  const [gitRef, setGitRef] = useState("");
  const [sparsePaths, setSparsePaths] = useState("");
  const [archive, setArchive] = useState<{ selectionToken: string; fileName: string } | null>(null);
  return {
    adding,
    setAdding,
    root,
    setRoot,
    addKind,
    setAddKind,
    gitRef,
    setGitRef,
    sparsePaths,
    setSparsePaths,
    archive,
    setArchive,
  };
}

export function usePluginSession(
  {
    project: selectedProject,
    projects,
    action,
    active: panelActive,
    surface,
    marketRequest,
    initialTab = "plugins",
  }: PluginCenterProps,
  writes: ReturnType<typeof usePluginSubmission> & { unconfirmedFailure: PluginFailure | null },
) {
  const navigate = useGuardedNavigation();
  const [ownerId, setOwnerId] = useState<string | undefined>(selectedProject?.id);
  const project = projects.find((item) => item.id === ownerId);
  const projectId = project?.id;
  const currentProject = useRef(projectId);
  currentProject.current = projectId;
  const connected = projectUserState(project).canAct;
  const [route, setRoute] = useState<CenterRoute>({ kind: "market", audience: "public" });
  const listReturn = useRef<PluginListReturn | null>(null);
  const restoringList = useRef(false);
  const scrollRegion = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const pluginRows = useRef(new Map<string, HTMLElement>());
  const navigateRoute = (next: CenterRoute) =>
    navigate(() => {
      listReturn.current = null;
      restoringList.current = false;
      setMessage("");
      setRoute(next);
    });
  const listRoute = route.kind === "plugin" || route.kind === "skill" ? route.returnTo : route;
  const [selected, updateSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const setSelected = (id: string | null) => {
    navigate(() => {
      if (id && route.kind !== "plugin" && route.kind !== "skill" && projectId) {
        listReturn.current = {
          projectId,
          route: listRoute,
          pluginId: id,
          scrollTop: scrollRegion.current?.scrollTop ?? 0,
        };
      }
      if (id) updateSelected(id);
      setRoute(id ? { kind: "plugin", id, returnTo: listRoute } : listRoute);
    });
  };
  const { unconfirmedFailure, setError, setMessage, activity } = writes;
  const [setup, setSetup] = useState<{ projectId: string; pluginId: string; threadId: string }>();
  const setupThreadId =
    setup &&
    setup.projectId === projectId &&
    (route.kind !== "plugin" || setup.pluginId === route.id)
      ? setup.threadId
      : undefined;
  const [checkingProjectOperation, setCheckingProjectOperation] = useState(false);
  const [projectCheckMessages, setProjectCheckMessages] = useState<
    Record<string, UiMessage | string>
  >({});
  const pendingEntries: Data[] = project?.pending ?? [];
  const blockingPending = pendingEntries.filter(
    (entry) => pluginMethods[entry.method] || entry.method === "areal/mcp/configure",
  );
  const [connectingProject, setConnectingProject] = useState(false);
  const pending = !!blockingPending.length;
  const busy = activity !== null || checkingProjectOperation || connectingProject;
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"user" | "project">("user");
  const form = usePluginSourceForm();
  const [mcpAddRequest, setMcpAddRequest] = useState(0);
  useEffect(() => {
    if (route.kind !== "installed" || route.tab !== "mcp") setMcpAddRequest(0);
  }, [route]);
  const panelActiveRef = useRef(panelActive);
  panelActiveRef.current = panelActive;
  const panelGeneration = useRef(0);
  useEffect(() => {
    panelGeneration.current++;
  }, [panelActive]);
  const actionRef = useRef(action);
  actionRef.current = action;
  useEffect(() => {
    if (selectedProject?.id === ownerId) return;
    listReturn.current = null;
    restoringList.current = false;
    setOwnerId(selectedProject?.id);
    setPreview(null);
    setProjectCheckMessages({});
  }, [selectedProject?.id, ownerId]);
  const lastMarketRequest = useRef(marketRequest);
  // 切换进市场时在渲染期同步归位路由，避免先闪 1 帧上次停留的 Skills/详情页。
  if (marketRequest !== lastMarketRequest.current) {
    lastMarketRequest.current = marketRequest;
    if (marketRequest && (route.kind !== "market" || route.audience !== "public")) {
      setRoute({ kind: "market", audience: "public" });
    }
  }
  useEffect(() => {
    if (surface === "settings") setRoute({ kind: "installed", tab: initialTab });
  }, [surface, initialTab]);
  const api = useCallback(
    async <P extends ManagementRequest>(request: P) => {
      try {
        return await actionRef.current("manage", request);
      } finally {
        // 凭据提交结束后刷新目录，同时保留表单原有的提交回执。
        if (request.operation === "pluginAuthCredential")
          window.dispatchEvent(new Event("areal-plugins-changed"));
      }
    },
    [projectId],
  );
  const reads = usePluginCenter({ api, projectId, connected, active: panelActive, selected });
  const { catalog, detail, loading, supported } = reads;
  const controls = usePluginDetailControls({
    busy,
    selected,
    detail,
    panelActive,
    connected,
    projectId,
    api,
    revision: catalog?.revision,
  });
  const { setPreview, authPending } = controls;
  // 市场登记只需要用户插件库的版本，项目能力仅约束项目操作。
  const marketplaceDisabled =
    busy || loading || !catalog || pending || authPending || !!unconfirmedFailure;
  const disabled = marketplaceDisabled || !connected || !supported;
  const closeDetail = () =>
    navigate(() => {
      restoringList.current = true;
      setMessage("");
      setRoute(listRoute);
    });
  useEffect(() => {
    const target = listReturn.current;
    if (
      !restoringList.current ||
      !panelActive ||
      !target ||
      target.projectId !== projectId ||
      projectId !== selectedProject?.id ||
      target.route !== route ||
      loading
    )
      return;
    const frame = requestAnimationFrame(() => {
      if (scrollRegion.current) scrollRegion.current.scrollTop = target.scrollTop;
      (pluginRows.current.get(target.pluginId) ?? searchInput.current)?.focus({
        preventScroll: true,
      });
      restoringList.current = false;
      listReturn.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [panelActive, projectId, selectedProject?.id, route, loading]);
  const connectProject = async () => {
    if (!projectId || connectingProject) return;
    const owner = projectId;
    setConnectingProject(true);
    setError(null);
    try {
      await actionRef.current("connect", { projectId: owner });
    } catch (cause) {
      if (currentProject.current === owner) setError(failure(cause));
    } finally {
      setConnectingProject(false);
    }
  };
  return {
    navigation: {
      navigate,
      route,
      setRoute,
      listRoute,
      selected,
      selectedRef,
      updateSelected,
      setSelected,
      navigateRoute,
      scrollRegion,
      searchInput,
      pluginRows,
      closeDetail,
      query,
      setQuery,
      mcpAddRequest,
      setMcpAddRequest,
    },
    host: {
      ownerId,
      project,
      projectId,
      connected,
      currentProject,
      actionRef,
      panelGeneration,
      panelActiveRef,
      api,
      connectProject,
      connectingProject,
    },
    operationState: {
      busy,
      disabled,
      marketplaceDisabled,
      scope,
      setScope,
      blockingPending,
      checkingProjectOperation,
      setCheckingProjectOperation,
      projectCheckMessages,
      setProjectCheckMessages,
      setupThreadId,
      setSetup,
    },
    reads,
    writes,
    form,
    controls,
  };
}
export type PluginSession = ReturnType<typeof usePluginSession>;
