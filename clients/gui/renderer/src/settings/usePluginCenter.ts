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
  const initial = pluginCenterCache.get(cacheKey);
  const [catalog, setCatalog] = useState<PluginList | null>(() => initial?.catalog ?? null);
  const [snapshot, setSnapshot] = useState<ManagementResponseMap["pluginStoreSnapshot"] | null>(
    () => initial?.snapshot ?? null,
  );
  const [supported, setSupported] = useState<boolean | null>(() => initial?.supported ?? null);
  const [loading, setLoading] = useState(false);
  const [readError, setReadError] = useState<UiMessage | string>("");
  const [optionalReadErrors, setOptionalReadErrors] = useState<OptionalReadErrors>({});
  const [allConnections, setAllConnections] = useState<Data[]>(() => initial?.allConnections ?? []);
  const [hookSources, setHookSources] = useState<HookSource[]>(() => initial?.hookSources ?? []);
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
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const previousProject = useRef(cacheKey);
  const readGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // 切换项目时同步切换到目标项目缓存，避免先渲染上一项目的目录再跳变。
  if (previousProject.current !== cacheKey) {
    previousProject.current = cacheKey;
    const cached = pluginCenterCache.get(cacheKey);
    catalogRef.current = cached?.catalog ?? null;
    setCatalog(cached?.catalog ?? null);
    setSnapshot(cached?.snapshot ?? null);
    setSupported(cached?.supported ?? null);
    setAllConnections(cached?.allConnections ?? []);
    setHookSources(cached?.hookSources ?? []);
    setDetail(null);
    setReadError("");
    setOptionalReadErrors({});
  }
  const refresh = useCallback(
    async (options?: { background?: boolean }) => {
      if (!active || !scope.current.active || scope.current.projectId !== projectId) return;
      const generation = ++readGeneration.current;
      const background = options?.background === true && Boolean(catalogRef.current);
      if (!background) {
        setLoading(true);
        setReadError("");
        setOptionalReadErrors({});
        if (!catalogRef.current) {
          setSupported(null);
          setAllConnections([]);
          setHookSources([]);
        }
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
        if (!mounted.current || generation !== readGeneration.current) return;
        let nextSupported: boolean | null = null;
        let nextConnections: Data[] = [];
        let nextHookSources: HookSource[] = [];
        let nextOptionalErrors: OptionalReadErrors = {};
        if (extrasPromise) {
          const [capability, connections, hooks] = await extrasPromise;
          if (!mounted.current || generation !== readGeneration.current) return;
          if (capability.status === "fulfilled") nextSupported = capability.value.enabled;
          if (connections.status === "fulfilled") nextConnections = connections.value.data;
          if (hooks.status === "fulfilled")
            nextHookSources = hooks.value.data
              .filter(
                (row) => row.pluginId === "__hooks_user__" || row.pluginId === "__hooks_project__",
              )
              .map((row) => ({
                id: row.pluginId,
                digest: row.installedDigest,
                origin: row.pluginId,
                enabled: row.definitions.some((definition) => definition.trusted),
              }));
          nextOptionalErrors = {
            ...(connections.status === "rejected"
              ? { connections: readFailure(connections.reason) }
              : {}),
            ...(hooks.status === "rejected" ? { hooks: readFailure(hooks.reason) } : {}),
          };
        }
        pluginCenterCache.set(cacheKey, {
          catalog: value.list,
          snapshot: value,
          supported: nextSupported,
          allConnections: nextConnections,
          hookSources: nextHookSources,
        });
        catalogRef.current = value.list;
        setSnapshot(value);
        setCatalog(value.list);
        setSupported(nextSupported);
        setAllConnections(nextConnections);
        setHookSources(nextHookSources);
        setReadError("");
        setOptionalReadErrors(nextOptionalErrors);
      } catch (cause) {
        if (mounted.current && generation === readGeneration.current) {
          setReadError(readFailure(cause));
          if (!background) {
            pluginCenterCache.delete(cacheKey);
            catalogRef.current = null;
            setCatalog(null);
            setSnapshot(null);
          }
        }
      } finally {
        if (!background && mounted.current && generation === readGeneration.current)
          setLoading(false);
      }
    },
    [api, cacheKey, projectId, connected, active],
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
      setLoading(false);
      return;
    }
    const changed = () => void refresh({ background: Boolean(catalogRef.current) });
    window.addEventListener("areal-plugins-changed", changed);
    void refresh({ background: Boolean(catalogRef.current) });
    return () => {
      readGeneration.current++;
      detailGeneration.current++;
      window.removeEventListener("areal-plugins-changed", changed);
    };
  }, [active, refresh]);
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
