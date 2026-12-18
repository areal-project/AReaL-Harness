import { annotation } from "./host-browser/annotation.js";
import { transfer } from "./host-browser/transfer.js";
import { profile } from "./host-browser/profile.js";
export const browserFeatures = [annotation, transfer, profile];
import type { HostBrowser } from "@areal/client";
import type { BrowserState, BrowserNavigation } from "@areal/client/protocol";
import type { Data, PlatformServices, PreviewRequest } from "./services.js";

// 每个浏览器会话只绑定一个执行目标，不接受跨工作区请求。
export function candidatePreview(
  browser: HostBrowser,
): Pick<PlatformServices, "preview" | "onPreviewEvent" | "browserFrames"> {
  const { projectId, threadId } = browser.config.target;
  let current: BrowserState | undefined,
    focusIntent: { pageId?: string } | undefined,
    pendingOpenUrl: { url: string; blank: boolean } | undefined,
    opening = false;
  const listeners = new Set<(event: Data) => void>();
  browser.onState = (state, navigation) => {
    const prevPageId = current?.fence.page.pageId;
    if (!state || state.cleanupConfirmed) {
      addresses.clear();
      pendingOpenUrl = undefined;
    }
    current = state?.cleanupConfirmed ? undefined : state;
    if (current && pendingOpenUrl && (!prevPageId || !addresses.has(current.fence.page.pageId))) {
      // 迟到采纳的原页面必须保留原始打开 URL 与空页标记，避免被后续独立请求覆盖。
      const tab = history(current.fence.page.pageId);
      tab.items = [pendingOpenUrl.url];
      if (pendingOpenUrl.blank) tab.blankDocument = current.fence.documentGeneration;
      pendingOpenUrl = undefined;
    }
    if (focusIntent?.pageId && current?.fence.page.pageId !== focusIntent.pageId)
      focusIntent = undefined;
    if (current && navigation) {
      const entry = history(current.fence.page.pageId);
      entry.navigation = navigation;
      entry.document = current.fence.documentGeneration;
    }
    for (const listener of listeners) listener({ projectId, threadId });
  };
  const addresses = new Map<
    string,
    {
      items: string[];
      index: number;
      blankDocument?: number;
      navigation?: BrowserNavigation;
      document?: number;
    }
  >();
  function history(id: string) {
    let entry = addresses.get(id);
    if (!entry) {
      entry = { items: ["about:blank"], index: 0 };
      addresses.set(id, entry);
    }
    return entry;
  }
  function snapshot(): Data {
    if (!current) return { browser: null };
    const { pageId, sessionId } = current.fence.page;
    const pages = browser.pages.map(({ pageId: id }) => {
      const { items, index, blankDocument, navigation, document } = history(id);
      // 新标签的空态只覆盖已确认的空文档，不能挡住其他入口打开的页面。
      const selected = id === pageId;
      const pending = selected && document !== current?.fence.documentGeneration && !!navigation;
      const projected = pending ? undefined : navigation;
      const url =
        pending ||
        (items[index] === "about:blank" &&
          id === pageId &&
          blankDocument !== current?.fence.documentGeneration)
          ? ""
          : items[index];
      return {
        pageId: id,
        url,
        title: url,
        resource: "page",
        control: id === pageId ? current?.owner : "agent",
        // 元数据可能被拒绝。允许向 Chromium 请求历史操作，但不显示上一文档的地址。
        canGoBack: pending || index > 0,
        canGoForward: pending || index < items.length - 1,
        ...projected,
        canReload: pending || (projected?.url ?? url) !== "about:blank",
        inspecting: selected && current?.phase === "ready" && projected?.inspecting === true,
      };
    });
    const page = pages.find((p) => p.pageId === pageId);
    return {
      interactive: browser.interactive,
      url: page?.url,
      browser: page,
      phase: current.phase,
      documentGeneration: current.fence.documentGeneration,
      controlEpoch: current.fence.controlEpoch,
      pageGeneration: current.fence.pageGeneration,
      workspace: {
        workspaceId: sessionId,
        sequence: current.revision,
        selectedPageId: pageId,
        pages,
      },
    };
  }
  let taking: ReturnType<typeof browser.takeover> | undefined;
  async function humanFence() {
    if (!current) throw Error("Browser page unavailable");
    if (current.owner === "human") return current.fence;
    if (!browser.interactive || (!taking && current.owner !== "agent"))
      throw Error("Browser takeover required");
    const previous = current.fence;
    const pending = (taking ??= browser.takeover(previous));
    const ack = await pending.finally(() => {
      if (taking === pending) taking = undefined;
    });
    if (
      !ack.state ||
      current.fence.controlEpoch !== ack.state.fence.controlEpoch ||
      current.fence.page.sessionId !== previous.page.sessionId ||
      current.fence.page.pageId !== previous.page.pageId ||
      current.fence.pageGeneration !== previous.pageGeneration ||
      current.fence.documentGeneration !== previous.documentGeneration
    )
      throw Error("Stale browser page");
    return ack.state.fence;
  }
  const dispatch = async (request: PreviewRequest): Promise<Data> => {
    if (request.projectId !== projectId || request.threadId !== threadId)
      throw Error("Wrong browser owner");
    const { operation } = request;
    if (operation === "openLink" || operation === "newPage") {
      if (opening) throw Error("Page already opening");
      opening = true;
      const intent: { pageId?: string } | undefined =
        operation === "newPage" && request.userIntent === true ? {} : undefined;
      focusIntent = intent;
      try {
        const url = operation === "openLink" ? request.url : "about:blank";
        // 若此前存在未决打开 A，先显式核对 A；若 A 采纳就绪，本次独立创建请求必须走 current 分支建新标签，绝不能顶替 A。
        if (!current && browser.hasPendingOpen) {
          await browser.reconcileOpen({ automatic: false });
        }
        if (request.operation === "newPage" && request.signal?.aborted)
          throw Error("Stale browser page");
        let created: BrowserState | undefined;
        if (current) {
          const fence = await humanFence();
          if (request.operation === "newPage" && request.signal?.aborted)
            throw Error("Stale browser page");
          const result = await browser.command("browser.page.command", {
            op: "createTab",
            fence,
          });
          if (!("state" in result)) throw Error("Missing tab");
          if (operation === "openLink")
            await browser.command("browser.page.command", {
              op: "navigate",
              url,
              fence: result.state.fence,
            });
          created = result.state;
        } else {
          pendingOpenUrl = { url, blank: operation === "newPage" };
          try {
            created = (await browser.open(url)).state;
          } catch (error) {
            if (!browser.hasPendingOpen) pendingOpenUrl = undefined;
            throw error;
          }
          pendingOpenUrl = undefined;
        }
        if (created) {
          if (
            (operation === "newPage" &&
              (current?.fence.documentGeneration !== created.fence.documentGeneration ||
                current.fence.pageGeneration !== created.fence.pageGeneration)) ||
            current?.fence.page.pageId !== created.fence.page.pageId ||
            current.fence.page.sessionId !== created.fence.page.sessionId
          )
            throw Error("Stale browser page");
          const tab = history(created.fence.page.pageId);
          tab.items = [url];
          if (operation === "newPage") tab.blankDocument = created.fence.documentGeneration;
          if (intent) intent.pageId = created.fence.page.pageId;
        }
        for (const listener of listeners) listener({ projectId, threadId });
        return { ...snapshot(), destination: "internal" };
      } finally {
        opening = false;
      }
    }
    let fence = current?.fence;
    if (
      operation !== "selectPage" &&
      operation !== "release" &&
      operation !== "state" &&
      operation !== "hide" &&
      request.pageId &&
      request.pageId !== fence?.page.pageId
    )
      throw Error("Stale browser page");
    if (operation === "state") {
      if (!current && browser.hasPendingOpen) {
        if (request.reconcile === "explicit") {
          await browser.reconcileOpen({ automatic: false });
        } else {
          await browser.reconcileOpen({ automatic: true }).catch(() => {});
        }
      }
      return snapshot();
    }
    if (operation === "subscribe" && fence) {
      await browser.show(fence, false);
      return snapshot();
    }
    if (operation === "unsubscribe" || operation === "hide") {
      if (operation === "unsubscribe" || (request.pageId && request.pageId === focusIntent?.pageId))
        focusIntent = undefined;
      if (operation === "unsubscribe") await browser.hide();
      else await browser.suspendFrames();
      return {};
    }
    if (!fence || !current) throw Error("Browser page unavailable");
    if (operation === "input") {
      if (
        !browser.interactive ||
        request.pageId !== fence.page.pageId ||
        request.documentGeneration !== fence.documentGeneration ||
        request.pageGeneration !== fence.pageGeneration
      )
        throw Error("Stale browser page");
      const event = request.event;
      if (event.kind !== "resize") fence = await humanFence();
      await browser.command("browser.page.command", { op: "input", fence, event });
      return snapshot();
    }
    if (
      browser.interactive &&
      (operation === "external" ||
        operation === "devtools" ||
        operation === "standalone" ||
        operation === "release") &&
      request.userIntent
    )
      fence = await humanFence();
    const feature = browserFeatures.find((f) => f.handles(request));
    if (feature) return feature.run(browser, fence, request);
    switch (request.operation) {
      case "show": {
        // 只在创建后的第一次显示时消费焦点请求，不把它写入可重放的工作区快照。
        const focusAddress = !!request.pageId && focusIntent?.pageId === request.pageId;
        focusIntent = undefined;
        await browser.show(fence);
        const view = snapshot();
        return {
          ...view,
          focusAddress:
            focusAddress && view.browser?.pageId === request.pageId && view.url === "about:blank",
        };
      }
      case "selectPage":
      case "navigate":
      case "reload":
      case "back":
      case "forward":
      case "stop":
      case "setViewport": {
        if (request.operation === "navigate" && request.signal) {
          if (
            request.signal.aborted ||
            request.sessionId !== fence.page.sessionId ||
            request.pageId !== fence.page.pageId ||
            request.pageGeneration !== fence.pageGeneration ||
            request.documentGeneration !== fence.documentGeneration
          )
            throw Error("Stale browser page");
        }
        fence = await humanFence();
        if (request.operation === "navigate" && request.signal?.aborted)
          throw Error("Stale browser page");
        const op = request.operation;
        const h = history(fence.page.pageId);
        const result = await browser.command(
          "browser.page.command",
          op === "selectPage"
            ? { op, fence, pageId: request.pageId }
            : op === "navigate"
              ? { op, fence, url: request.url }
              : op === "setViewport"
                ? {
                    op,
                    fence,
                    width:
                      request.viewport.mode === "device"
                        ? request.viewport.width
                        : (request.bounds?.width ?? innerWidth),
                    height:
                      request.viewport.mode === "device"
                        ? request.viewport.height
                        : (request.bounds?.height ?? innerHeight),
                    scale: Number(request.scale ?? (browser.interactive ? 2 : 1)),
                  }
                : { op, fence },
        );
        if (!h.navigation && op === "navigate") {
          h.items.splice(++h.index, Infinity, request.url);
        }
        if (!h.navigation && op === "back") h.index = Math.max(0, h.index - 1);
        if (!h.navigation && op === "forward") h.index = Math.min(h.items.length - 1, h.index + 1);
        if (
          !h.navigation &&
          op === "back" &&
          h.items[h.index] === "about:blank" &&
          "state" in result
        )
          h.blankDocument = result.state.fence.documentGeneration;
        for (const listener of listeners) listener({ projectId, threadId });
        return { ...snapshot(), ...("viewport" in result ? { viewport: result.viewport } : {}) };
      }
      case "takeover":
      case "claim":
      case "release":
        if (!request.userIntent) throw Error("Missing user intent");
        if (
          request.operation === "release" &&
          browser.supports("browser.page.command") &&
          current.owner === "human"
        ) {
          const pageId = request.pageId ?? fence.page.pageId;
          await browser.command("browser.page.command", { op: "closeTab", pageId, fence });
          addresses.delete(pageId);
        } else {
          if (request.pageId && request.pageId !== fence.page.pageId)
            throw Error("Stale browser page");
          await browser[request.operation](fence);
        }
        break;
      case "captureRegion":
      case "captureElement": {
        const intent =
          browser.interactive && request.userIntent === true ? { userIntent: true as const } : {};
        if (request.operation === "captureRegion")
          return browser.capture({ fence, mode: "viewport", ...intent });
        if (typeof request.elementId !== "string") throw Error("Missing selection");
        return browser.capture({
          fence,
          mode: "element",
          selectionId: request.elementId,
          ...intent,
        });
      }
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
  // 同一页的接管、导航与布局共用写入顺序。读取状态和订阅不等待命令回执。
  const writes = new Map<string, Promise<Data>>();
  const pageKey = ({ page, pageGeneration }: BrowserState["fence"]) =>
    JSON.stringify([page.providerGeneration, page.sessionId, page.pageId, pageGeneration]);
  async function preview(request: PreviewRequest): Promise<Data> {
    const before = current?.fence;
    if (
      !browser.interactive ||
      !before ||
      ![
        "input",
        "navigate",
        "back",
        "forward",
        "reload",
        "stop",
        "setViewport",
        "takeover",
        "claim",
      ].includes(request.operation)
    )
      return dispatch(request);
    const key = pageKey(before);
    const prior = writes.get(key);
    const pending = prior
      ? prior.then(() => {
          const next = current?.fence;
          if (!next || pageKey(next) !== key) throw Error("Stale browser page");
          // 仅未派发的布局可跟随同一标签的新文档。按键和坐标仍须匹配原文档。
          if (
            request.operation === "input" &&
            request.event.kind === "resize" &&
            request.documentGeneration === before.documentGeneration
          )
            return dispatch({ ...request, documentGeneration: next.documentGeneration });
          return dispatch(request);
        })
      : dispatch(request);
    writes.set(key, pending);
    try {
      return await pending;
    } finally {
      if (writes.get(key) === pending) writes.delete(key);
    }
  }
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
