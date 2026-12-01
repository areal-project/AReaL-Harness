import { useCallback, useEffect, useRef, useState } from "react";
import { currentErrorText } from "../errors/currentErrorText.js";
import type { ManagementResponseMap } from "../services.js";
import { UiMessageError, type UiMessage } from "../i18n/IntlProvider.js";
import type { PluginCommand, PluginDetail, PluginList, PluginReadiness } from "./pluginTypes.js";
import type { Data } from "../services.js";

type OptionalReadErrors = Partial<Record<"connections" | "hooks", UiMessage | string>>;
type HookSource = { id: string; digest: string; origin: string; enabled: boolean };
type PluginCenterCacheEntry = {
  catalog: PluginList;
  snapshot: ManagementResponseMap["pluginStoreSnapshot"];
  supported: boolean | null;
  allConnections: Data[];
  hookSources: HookSource[];
};
const pluginCenterCache = new Map<string, PluginCenterCacheEntry>();

/** 测试辅助：清理跨挂载保留的插件目录快照缓存。 */
export function clearPluginCenterCache() {
  pluginCenterCache.clear();
}

const readFailure = (cause: unknown): UiMessage | string =>
  cause instanceof UiMessageError
    ? cause.descriptor
    : cause instanceof Error
      ? currentErrorText(cause)
      : { id: "settings.pluginCenter.pluginOperationFailed" };

export type PluginCenterSnapshotState = {
  catalog: PluginList | null;
  snapshot: ManagementResponseMap["pluginStoreSnapshot"] | null;
  supported: boolean | null;
  loading: boolean;
  readError: UiMessage | string;
  optionalReadErrors: OptionalReadErrors;
  allConnections: Data[];
  hookSources: HookSource[];
};

export function createPluginCenterSnapshot(projectId?: string): PluginCenterSnapshotState {
  const cached = pluginCenterCache.get(projectId ?? "");
  return {
    catalog: cached?.catalog ?? null,
    snapshot: cached?.snapshot ?? null,
    supported: cached?.supported ?? null,
    loading: false,
    readError: "",
    optionalReadErrors: {},
    allConnections: cached?.allConnections ?? [],
    hookSources: cached?.hookSources ?? [],
  };
}

/**
 * 独立于 React 挂载环境的目录读取协调器，既供 usePluginCenter 使用，也便于在单测中验证并发代际与缓存隔离。
 */
export async function runPluginCatalogRefresh({
  api,
  projectId,
  connected,
  background,
  generation,
  isCurrent,
  getCurrentState,
  applyState,
}: {
  api: PluginCommand;
  projectId?: string;
  connected: boolean;
  background: boolean;
  generation: number;
  isCurrent: (generation: number) => boolean;
  getCurrentState: () => PluginCenterSnapshotState;
  applyState: (patch: Partial<PluginCenterSnapshotState>) => void;
}) {
  const cacheKey = projectId ?? "";
  const effectiveBackground = background && Boolean(getCurrentState().catalog);
  if (effectiveBackground) {
    // 后台刷新接管更高代际时主动清除旧前台刷新的 loading，避免按钮长期停在禁用态。
    applyState({ loading: false });
  } else {
    applyState({
      loading: true,
      readError: "",
      optionalReadErrors: {},
      ...(!getCurrentState().catalog
        ? { supported: null, allConnections: [], hookSources: [] }
        : {}),
    });
  }
  try {
    const snapshotPromise = api({
      operation: "pluginStoreSnapshot",
      ...(projectId ? { projectId } : {}),
    });
    const extrasPromise =
      connected && projectId
        ? Promise.allSettled([
            api({ projectId, operation: "pluginCapabilities" }),
            api({ projectId, operation: "pluginMcp" }),
            api({ projectId, operation: "pluginHooks" }),
          ])
        : null;
    const value = await snapshotPromise;
    if (!isCurrent(generation)) return;
    // 快照返回后立即发布目录，不被缓慢或超时的 MCP/Hooks 可选读取阻塞首屏。
    const current = getCurrentState();
    const preservedSupported = extrasPromise ? current.supported : null;
    const preservedConnections = extrasPromise ? current.allConnections : [];
    const preservedHooks = extrasPromise ? current.hookSources : [];
    pluginCenterCache.set(cacheKey, {
      catalog: value.list,
      snapshot: value,
      supported: preservedSupported,
      allConnections: preservedConnections,
      hookSources: preservedHooks,
    });
    applyState({
      snapshot: value,
      catalog: value.list,
      readError: "",
      ...(!extrasPromise
        ? {
            supported: null,
            allConnections: [],
            hookSources: [],
            optionalReadErrors: {},
          }
        : {}),
    });
    if (!extrasPromise) return;
    const [capability, connections, hooks] = await extrasPromise;
    if (!isCurrent(generation)) return;
    const nextSupported =
      capability.status === "fulfilled" ? capability.value.enabled : preservedSupported;
    const nextConnections =
      connections.status === "fulfilled" ? connections.value.data : preservedConnections;
    const nextHookSources =
      hooks.status === "fulfilled"
        ? hooks.value.data
            .filter(
              (row) => row.pluginId === "__hooks_user__" || row.pluginId === "__hooks_project__",
            )
            .map((row) => ({
              id: row.pluginId,
              digest: row.installedDigest,
              origin: row.pluginId,
              enabled: row.definitions.some((definition) => definition.trusted),
            }))
        : preservedHooks;
    const nextOptionalErrors: OptionalReadErrors = {
      ...(connections.status === "rejected"
        ? { connections: readFailure(connections.reason) }
        : {}),
      ...(hooks.status === "rejected" ? { hooks: readFailure(hooks.reason) } : {}),
    };
    pluginCenterCache.set(cacheKey, {
      catalog: value.list,
      snapshot: value,
      supported: nextSupported,
      allConnections: nextConnections,
      hookSources: nextHookSources,
    });
    applyState({
      supported: nextSupported,
      allConnections: nextConnections,
      hookSources: nextHookSources,
      optionalReadErrors: nextOptionalErrors,
    });
  } catch (cause) {
    if (isCurrent(generation)) {
      if (!effectiveBackground) {
        pluginCenterCache.delete(cacheKey);
        applyState({
          readError: readFailure(cause),
          catalog: null,
          snapshot: null,
        });
      } else {
        applyState({ readError: readFailure(cause) });
      }
    }
  } finally {
    if (isCurrent(generation)) applyState({ loading: false });
  }
}

export function usePluginCenter({
  api,
  projectId,
  connected,
  active,
  selected,
}: {
  api: PluginCommand;
  projectId?: string;
  connected: boolean;
  active: boolean;
  selected: string | null;
}) {
  const cacheKey = projectId ?? "";
  const [state, setState] = useState<PluginCenterSnapshotState>(() =>
    createPluginCenterSnapshot(projectId),
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const applyState = useCallback((patch: Partial<PluginCenterSnapshotState>) => {
    setState((previous) => {
      const next = { ...previous, ...patch };
      stateRef.current = next;
      return next;
    });
  }, []);
  const [detail, setDetail] = useState<PluginDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<UiMessage | string>("");
  const [components, setComponents] = useState<ManagementResponseMap["pluginComponents"] | null>(
    null,
  );
  const [componentError, setComponentError] = useState<UiMessage | string>("");
  const [readiness, setReadiness] = useState<PluginReadiness | null>(null);
  const [readinessError, setReadinessError] = useState<UiMessage | string>("");
  const mounted = useRef(true);
  const scope = useRef({ projectId, active });
  scope.current = { projectId, active };
  const previousProject = useRef(cacheKey);
  const readGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // 切换项目时同步切换到目标项目缓存，避免先渲染上一项目的目录再跳变。
  if (previousProject.current !== cacheKey) {
    previousProject.current = cacheKey;
    const next = createPluginCenterSnapshot(projectId);
    stateRef.current = next;
    setState(next);
    setDetail(null);
  }
  const {
    catalog,
    snapshot,
    supported,
    loading,
    readError,
    optionalReadErrors,
    allConnections,
    hookSources,
  } = state;
  const refresh = useCallback(
    async (options?: { background?: boolean }) => {
      if (!active || !scope.current.active || scope.current.projectId !== projectId) return;
      const generation = ++readGeneration.current;
      await runPluginCatalogRefresh({
        api,
        projectId,
        connected,
        background: options?.background === true,
        generation,
        isCurrent: (value) =>
          mounted.current &&
          value === readGeneration.current &&
          scope.current.projectId === projectId,
        getCurrentState: () => stateRef.current,
        applyState,
      });
    },
    [api, applyState, projectId, connected, active],
  );
  const readDetail = useCallback(
    async (id: string) => {
      if (
        !active ||
        !scope.current.active ||
        scope.current.projectId !== projectId ||
        selectedRef.current !== id
      )
        return;
      const generation = ++detailGeneration.current;
      setDetailLoading(true);
      setDetail((current) => (current?.id === id ? current : null));
      setDetailError("");
      try {
        const value = await api({
          operation: "pluginStoreSnapshot",
          id,
          ...(projectId ? { projectId } : {}),
        });
        if (
          mounted.current &&
          generation === detailGeneration.current &&
          selectedRef.current === id
        ) {
          setDetail(value.detail);
          if (!value.detail) setDetailError({ id: "settings.pluginCenter.pluginNotInSnapshot" });
        }
      } catch (cause) {
        if (mounted.current && generation === detailGeneration.current)
          setDetailError(readFailure(cause));
      } finally {
        if (mounted.current && generation === detailGeneration.current) setDetailLoading(false);
      }
    },
    [api, projectId, active],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      readGeneration.current++;
      detailGeneration.current++;
    };
  }, []);
  useEffect(() => {
    if (!active) {
      readGeneration.current++;
      detailGeneration.current++;
      applyState({ loading: false });
      return;
    }
    const changed = () => void refresh({ background: Boolean(stateRef.current.catalog) });
    window.addEventListener("areal-plugins-changed", changed);
    void refresh({ background: Boolean(stateRef.current.catalog) });
    return () => {
      readGeneration.current++;
      detailGeneration.current++;
      window.removeEventListener("areal-plugins-changed", changed);
    };
  }, [active, applyState, refresh]);
  useEffect(() => {
    if (selected) void readDetail(selected);
  }, [selected, readDetail, catalog?.revision]);
  useEffect(() => {
    let current = true;
    const refreshReadiness = async () => {
      setReadiness(null);
      setReadinessError("");
      if (
        !active ||
        !connected ||
        !projectId ||
        !detail?.installed ||
        !detail.installedDigest ||
        !detail.enabled
      )
        return;
      try {
        const value = await api({
          projectId,
          operation: "pluginReadiness",
          id: detail.id,
          expectedDigest: detail.installedDigest,
        });
        if (current) setReadiness(value);
      } catch (cause) {
        if (current) setReadinessError(readFailure(cause));
      }
    };
    void refreshReadiness();
    window.addEventListener("focus", refreshReadiness);
    window.addEventListener("areal-plugins-changed", refreshReadiness);
    return () => {
      current = false;
      window.removeEventListener("focus", refreshReadiness);
      window.removeEventListener("areal-plugins-changed", refreshReadiness);
    };
  }, [
    api,
    active,
    connected,
    projectId,
    detail?.id,
    detail?.installedDigest,
    detail?.enabled,
    catalog?.revision,
  ]);
  useEffect(() => {
    let current = true;
    setComponents(null);
    setComponentError("");
    if (!active || !connected || !projectId || !detail?.installedDigest) return;
    void api({ projectId, operation: "pluginComponents", id: detail.id })
      .then((value) => {
        if (!current) return;
        if (value.pluginId !== detail.id || value.installedDigest !== detail.installedDigest) {
          setComponentError({ id: "settings.pluginCenter.componentSnapshotChanged" });
          return;
        }
        setComponents(value);
      })
      .catch((cause) => {
        if (current) setComponentError(readFailure(cause));
      });
    return () => {
      current = false;
    };
  }, [api, active, connected, projectId, detail?.id, detail?.installedDigest, catalog?.revision]);
  return {
    catalog,
    components,
    componentError,
    snapshot,
    supported,
    loading,
    readError,
    optionalReadErrors,
    allConnections,
    hookSources,
    detail,
    detailLoading,
    detailError,
    readiness,
    readinessError,
    refresh,
    readDetail,
    mounted,
    detailGeneration,
    setReadiness,
  };
}
