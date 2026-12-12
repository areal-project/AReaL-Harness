import type { HostBrowser } from "@areal/client";
import type { BrowserState } from "@areal/client/protocol";
import type { Data, PlatformServices, PreviewRequest } from "./services.js";

// 仅用于独立候选入口。每个连接只绑定部署指定的一个执行目标，不接受跨工作区请求。
export function candidatePreview(
  browser: HostBrowser,
): Pick<PlatformServices, "preview" | "onPreviewEvent" | "browserFrames"> {
  const { projectId, threadId } = browser.config.target;
  let current: BrowserState | undefined,
    url = "",
    opening = false;
  const listeners = new Set<(event: Data) => void>();
  browser.onState = (state) => {
    current = state?.cleanupConfirmed ? undefined : state;
    for (const listener of listeners) listener({ projectId, threadId });
  };
  function snapshot() {
    if (!current) return { browser: null };
    const { pageId, sessionId } = current.fence.page;
    const page = { pageId, url, title: url, resource: "page", control: current.owner };
    return {
      url,
      browser: page,
      workspace: {
        workspaceId: sessionId,
        sequence: current.revision,
        selectedPageId: pageId,
        pages: [page],
      },
    };
  }
  const preview = async (request: PreviewRequest): Promise<Data> => {
    if (request.projectId !== projectId || request.threadId !== threadId)
      throw Error("Wrong browser owner");
    const { operation } = request;
    if (operation === "openLink" || operation === "newPage") {
      if (current || opening) throw Error("Page already open");
      opening = true;
      try {
        url = operation === "openLink" ? request.url : "about:blank";
        await browser.open(url);
        return { ...snapshot(), destination: "internal" };
      } finally {
        opening = false;
      }
    }
    const fence = current?.fence;
    if (request.pageId && request.pageId !== fence?.page.pageId) throw Error("Stale browser page");
    if (operation === "state") return snapshot();
    if (operation === "subscribe" && fence) {
      await browser.show(fence, false);
      return snapshot();
    }
    if (operation === "unsubscribe" || operation === "hide") {
      await browser.hide();
      return {};
    }
    if (!fence || !current) throw Error("Browser page unavailable");
    switch (request.operation) {
      case "show":
        await browser.show(fence);
        break;
      case "selectPage":
        break;
      case "takeover":
      case "claim":
      case "release":
        if (!request.userIntent) throw Error("Missing user intent");
        await browser[request.operation](fence);
        break;
      case "captureRegion":
        return browser.capture({ fence, mode: "viewport" });
      case "captureElement":
        if (typeof request.elementId !== "string") throw Error("Missing selection");
        return browser.capture({ fence, mode: "element", selectionId: request.elementId });
      case "selectElement": {
        const result = await browser.select({
          fence,
          op: "pick",
          captureId: request.captureId,
          point: { x: request.x, y: request.y },
        });
        return { ...result, elementId: result.selectionId };
      }
      case "checkElement":
        return browser.check({ fence, selectionId: request.elementId });
      case "cancelElementSelection":
        if (typeof request.elementId !== "string") throw Error("Missing selection");
        return browser.select({ fence, op: "cancel", selectionId: request.elementId });
      default:
        throw Error("Unsupported browser operation");
    }
    return snapshot();
  };
  return {
    preview,
    onPreviewEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    browserFrames(listener) {
      browser.onFrame = listener;
      return () => {
        if (browser.onFrame === listener) browser.onFrame = undefined;
      };
    },
  };
}
