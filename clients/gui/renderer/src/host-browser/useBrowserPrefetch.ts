import { useEffect, useRef, useSyncExternalStore } from "react";
import type { RuntimeRequest } from "@areal/client";
import { scheduleIdleTask } from "../lib/scheduleIdle.js";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
import type { PlatformServices } from "../services.js";

// 面板可能在空闲任务之前读到 missing。只通知它重读，不向后台任务提供打开页面或聚焦窗口的入口。
const listeners = new Set<() => void>();
let revision = 0;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const snapshot = () => revision;
export function usePrefetchRevision() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function scheduleBrowserPrefetch(
  request: RuntimeRequest,
  projectId: string,
  threadId: string,
  attempted: { current: boolean },
) {
  let active = true;
  const stop = scheduleIdleTask(() => {
    if (!active || attempted.current) return;
    void (async () => {
      const status = await request(projectId, threadId, { action: "status" });
      if (
        !active ||
        attempted.current ||
        status.phase !== "missing" ||
        !status.canManage ||
        !status.canPrefetch ||
        status.reason ||
        status.operationId ||
        !status.digest
      )
        return;
      // 下载重试与退避由原安装器负责。响应丢失后只刷新状态，不重发写请求。
      attempted.current = true;
      try {
        await request(projectId, threadId, { action: "prefetch" });
      } finally {
        revision++;
        listeners.forEach((listener) => listener());
      }
    })().catch(() => {});
  });
  return () => {
    active = false;
    stop();
  };
}

export function useBrowserPrefetch(
  services: PlatformServices,
  ready: boolean,
  projectId: string | undefined,
  threadId: string,
) {
  const { browserPrefetch } = useApplicationPreferences();
  const attempted = useRef(false);
  const request = services.browserRuntime;
  const enabled = ready && services.browserPrefetchAllowed && browserPrefetch;
  useEffect(() => {
    if (!enabled || !projectId || !request || attempted.current) return;
    return scheduleBrowserPrefetch(request, projectId, threadId, attempted);
  }, [enabled, projectId, threadId, request]);
}
