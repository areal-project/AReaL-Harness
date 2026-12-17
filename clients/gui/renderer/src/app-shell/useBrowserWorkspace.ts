import { useCallback, useEffect, useRef, useState } from "react";
import type { Data, PlatformServices } from "../services.js";
import type { OwnedPreviewRequest } from "../services.js";

type WithoutOwner<Request> = Request extends unknown
  ? {
      [
        Key in keyof Request as string extends Key
          ? never
          : Key extends "projectId" | "threadId"
            ? never
            : Key
      ]: Request[Key];
    }
  : never;
export type BrowserWorkspaceRequest = WithoutOwner<OwnedPreviewRequest>;

export const browserTabId = (pageId: string) => `browser:${pageId}`;
export const isBrowserTab = (id: string) => id.startsWith("browser:");
export const browserPageId = (id: string) => (isBrowserTab(id) ? id.slice(8) : undefined);
type SelectionIntent = { pageId: string | null };
export interface BrowserPage {
  pageId: string;
  title: string;
  url: string;
  resource: string;
}

// 视图仅投影 Host 的当前工作区。换代后不能沿用此前订阅。
export function useBrowserWorkspace(
  services: PlatformServices,
  projectId: string,
  threadId: string,
  activePageId?: string,
) {
  const owner = `${projectId}:${threadId}`;
  const current = useRef({ owner, activePageId });
  current.current = { owner, activePageId };
  const [projection, setProjection] = useState<{ owner: string; value: Data }>({
    owner,
    value: {},
  });
  const publish = useCallback(
    (value: Data) => {
      if (current.current.owner !== owner) return;
      setProjection((previous) =>
        previous.owner === owner &&
        previous.value.workspace?.workspaceId === value.workspace?.workspaceId &&
        previous.value.workspace?.sequence > value.workspace?.sequence
          ? previous
          : { owner, value },
      );
    },
    [owner],
  );
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!projectId || !threadId) return;
    let alive = true,
      reading = false,
      again = false,
      subscribedWorkspace = "",
      lastValue = "";
    const refresh = async () => {
      if (!alive) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      const target = current.current.activePageId;
      try {
        const value = await services.preview({
          operation: "state",
          projectId,
          threadId,
          ...(target ? { pageId: target } : {}),
        });
        if (!alive || current.current.owner !== owner) return;
        if (target !== current.current.activePageId) {
          again = true;
          return;
        }
        const serialized = JSON.stringify(value);
        if (serialized !== lastValue) {
          lastValue = serialized;
          publish(value);
        }
        if (value.workspace?.workspaceId && value.workspace.workspaceId !== subscribedWorkspace) {
          const snapshot = await services.preview({ operation: "subscribe", projectId, threadId });
          if (
            alive &&
            current.current.owner === owner &&
            snapshot.workspace?.workspaceId === value.workspace.workspaceId
          ) {
            subscribedWorkspace = value.workspace.workspaceId;
            again = true;
          }
        }
      } catch {
        /* Connection/ownership failures remain on the existing desktop surface. */
      } finally {
        reading = false;
        if (alive && again) {
          again = false;
          void refresh();
        }
      }
    };
    refreshRef.current = refresh;
    const off = services.onPreviewEvent?.((event) => {
      if (
        event.workspaceId === subscribedWorkspace ||
        (event.projectId === projectId && event.threadId === threadId)
      )
        void refresh();
    });
    void refresh();
    const timer = setInterval(() => void refresh(), 500);
    return () => {
      alive = false;
      clearInterval(timer);
      off?.();
      void services.preview({ operation: "unsubscribe", projectId, threadId }).catch(() => {});
    };
  }, [services, projectId, threadId, owner, publish]);
  useEffect(() => {
    void refreshRef.current();
  }, [activePageId]);
  const request = useCallback(
    async (request: BrowserWorkspaceRequest) => {
      if (current.current.owner !== owner) throw new Error("页面归属已变化");
      const result = await services.preview({ ...request, projectId, threadId });
      if (current.current.owner === owner) {
        const published =
          !!result.workspace?.workspaceId &&
          (request.operation === "newPage" ||
            request.operation === "openLink" ||
            result.browser === null ||
            result.browser?.pageId === current.current.activePageId);
        if (published) publish(result);
        // 新建/打开链接已同步拿到权威工作区投影，后台刷新不阻塞切换到浏览器面板。
        if (published && (request.operation === "newPage" || request.operation === "openLink")) {
          void refreshRef.current();
        } else {
          await refreshRef.current();
        }
      }
      return result;
    },
    [services, projectId, threadId, owner, publish],
  );
  const value = projection.owner === owner ? projection.value : {};
  const resolved =
    projection.owner === owner && (value.workspace !== undefined || value.browser === null);
  const state =
    !activePageId || value.browser?.pageId === activePageId
      ? value
      : { workspace: value.workspace };
  const workspaceId = value.workspace?.workspaceId;
  const selection = useRef<SelectionIntent | null>(null);
  const [selecting, setSelecting] = useState(false);
  useEffect(() => {
    setSelecting(false);
    return () => {
      selection.current = null;
    };
  }, [services, owner, workspaceId]);
  useEffect(() => {
    if (!activePageId && selection.current) {
      // 离开浏览器只取消目标，已发出的选页仍占用当前代际，直到回执返回。
      selection.current.pageId = null;
      setSelecting(false);
    }
  }, [activePageId]);

  // 选择命令使用当前页的代际。等前一次落定后，只派发最后一次点击，避免并发使用旧代际。
  async function selectPage(pageId: string) {
    if (selection.current) {
      selection.current.pageId = pageId;
      setSelecting(true);
      return;
    }
    if (workspaceId && value.workspace.selectedPageId === pageId) return;
    const intent: SelectionIntent = { pageId };
    selection.current = intent;
    setSelecting(true);
    try {
      while (selection.current === intent && intent.pageId !== null) {
        const target = intent.pageId;
        try {
          const result = await services.preview({
            projectId,
            threadId,
            operation: "selectPage",
            pageId: target,
          });
          if (selection.current !== intent || result.workspace?.workspaceId !== workspaceId) return;
          if (result.workspace?.selectedPageId !== target || result.browser?.pageId !== target)
            throw Error("Stale browser page");
          if (intent.pageId === target) {
            publish(result);
            return;
          }
        } catch (cause) {
          if (selection.current === intent && intent.pageId === target) throw cause;
        }
      }
    } finally {
      if (selection.current === intent) {
        selection.current = null;
        setSelecting(false);
        void refreshRef.current();
      }
    }
  }
  return {
    selecting,
    selectPage,
    state,
    pages: (value.workspace?.pages ?? []) as BrowserPage[],
    workspace: value.workspace,
    resolved,
    request,
  };
}
