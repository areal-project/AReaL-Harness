import { HostBrowser, type BrowserCandidate } from "@areal/client";
import { candidatePreview } from "../host-browser-preview.js";
import type { Data, PlatformServices, PreviewRequest } from "../services.js";
import { profile } from "./profile.js";

type Target = BrowserCandidate["target"];
type Channel = Pick<HostBrowser, "connect" | "event" | "frame">;
type Binding = { browser: HostBrowser; view: ReturnType<typeof candidatePreview> };

// 连接共享，页面按项目、原服务代际和 Thread 隔离。换代时立即清空位图，不能重放命令。
export function desktopBrowser(
  resolve: (projectId?: string, threadId?: string) => Target | undefined,
) {
  const sessions = new Map<string, Binding>();
  const listeners = new Set<(event: Data) => void>();
  let connection: Parameters<HostBrowser["connect"]> = [];
  let visible: Binding | undefined;
  let display: HostBrowser["onFrame"];
  const channel: Channel = {
    connect(...args) {
      connection = args;
      visible = undefined;
      display?.();
      const previous = [...sessions.values()];
      sessions.clear();
      for (const binding of previous) binding.browser.connect();
    },
    event(event) {
      for (const binding of sessions.values()) binding.browser.event(event);
    },
    async frame(bytes) {
      await visible?.browser.frame(bytes);
    },
  };
  function bind(target: Target, projectId: string) {
    const key = JSON.stringify([target.projectId, target.serviceGeneration, target.threadId]);
    const existing = sessions.get(key);
    if (existing) return existing;
    if (!connection[0]) throw Error("Browser unavailable");
    const browser = new HostBrowser({ target });
    browser.connect(...connection);
    const view = candidatePreview(browser);
    const binding = { browser, view };
    sessions.set(key, binding);
    view.onPreviewEvent?.((value) => {
      if (sessions.get(key) !== binding) return;
      for (const listener of listeners) listener({ ...value, projectId });
    });
    view.browserFrames?.((image, viewport) => {
      if (visible === binding) display?.(image, viewport);
    });
    return binding;
  }
  async function preview(request: PreviewRequest): Promise<Data> {
    if (typeof request.projectId !== "string" || typeof request.threadId !== "string")
      throw Error("Browser owner unavailable");
    const target = resolve(request.projectId, request.threadId);
    if (!target) {
      if (
        request.operation === "state" ||
        request.operation === "hide" ||
        request.operation === "unsubscribe"
      )
        return { browser: null };
      throw Error("Browser owner unavailable");
    }
    const binding = bind(target, request.projectId);
    if (request.operation === "show") {
      if (visible && visible !== binding) await visible.browser.suspendFrames();
      display?.();
      visible = binding;
    } else if (request.operation === "hide" && visible === binding) {
      display?.();
      visible = undefined;
    }
    return (await binding.view.preview({ ...request, projectId: target.projectId })) ?? {};
  }
  const services: Pick<
    PlatformServices,
    "preview" | "onPreviewEvent" | "browserFrames" | "browserProfile"
  > = {
    preview,
    onPreviewEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    browserFrames(listener) {
      display = listener;
      return () => {
        if (display === listener) display = undefined;
      };
    },
    async browserProfile(params) {
      const target = resolve(params.projectId, params.threadId);
      if (!target) throw Error("Browser owner unavailable");
      return profile.data(bind(target, params.projectId ?? target.projectId).browser, {
        ...params,
        projectId: target.projectId,
      });
    },
  };
  async function openHtml(projectId: string, threadId: string, relativePath: string) {
    if (
      !/\.html?$/i.test(relativePath) ||
      relativePath.split(/[\\/]/).some((part) => !part || part === "." || part === "..") ||
      relativePath.includes(":")
    )
      throw Error("FORBIDDEN");
    const owner = { projectId, threadId, userIntent: true } as const;
    async function take(page: Data) {
      if (page.browser?.control === "agent")
        await preview({ ...owner, operation: "takeover", pageId: page.browser.pageId });
    }
    await take(await preview({ ...owner, operation: "state" }));
    const page = await preview({ ...owner, operation: "newPage" });
    const pageId = page.browser?.pageId;
    if (typeof pageId !== "string") throw Error("Browser page unavailable");
    await take(page);
    const request = { ...owner, pageId, scope: "exactHtml" } as const;
    const { documentRef } = await preview({
      ...request,
      operation: "registerDocument",
      relativePath,
    });
    await preview({ ...request, operation: "openDocument", documentRef });
    for (const listener of listeners) listener({ kind: "reveal", projectId, threadId, pageId });
  }
  return { channel, services, openHtml };
}
