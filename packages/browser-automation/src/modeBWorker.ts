import { DesktopCast, sendInput } from "./modeBDesktop.js";
import type { BrowserDesktopInput, BrowserNavigation } from "@areal/client-ts/host-protocol";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { transferState } from "./modeBTransferState.js";
import type { Browser, Page } from "playwright-core";
import { success, failure } from "./host-tool.js";
import { BrowserTools } from "./modeBTools.js";
import { ModeBSidecar } from "./modeBSidecar.js";

// 固定 Playwright 的进程内管道接口。这里不建立 TCP 监听，也不向上游转发调试消息。
async function attach(policy: NetworkPolicy) {
  const { chromium } = require(process.argv[2]) as {
    chromium: { _connectOverCDPTransport(transport: unknown): Promise<Browser> };
  };
  const pipe = connect("pipe");
  let rest = "";
  const transport = {
    onmessage: undefined as undefined | ((value: unknown) => void),
    onclose: undefined as undefined | (() => void),
    send(value: unknown) {
      void policy
        .send(value as Parameters<NetworkPolicy["send"]>[0])
        .then((v) => pipe.write(JSON.stringify(v) + "\0"))
        .catch(() => pipe.destroy());
    },
    close() {
      pipe.destroy();
    },
  };
  pipe
    .setEncoding("utf8")
    .on("data", (chunk) => {
      rest += chunk;
      if (rest.length > 16777216) return pipe.destroy();
      const messages = rest.split("\0");
      rest = messages.pop()!;
      for (const message of messages) {
        const data = JSON.parse(message);
        policy.observe(data);
        transport.onmessage?.(data);
      }
    })
    .on("close", () => transport.onclose?.());
  return chromium._connectOverCDPTransport(transport);
}

type Point = { x: number; y: number };
type Input = {
  id: string;
  method: string;

  fence: {
    page: {
      pageId: string;
      target: { projectId: string; threadId: string; serviceGeneration: string };
    };
    pageGeneration: number;
    documentGeneration: number;
    controlEpoch: number;
  };
  params: PageInput & {
    inspect?: boolean;
    codec?: string;
    streamId?: string;
    approvedDocument?: { scope: { canonicalFile: string; kind: string }; entryDigest: string };
    captureGranted?: boolean;
    interactiveCapture?: boolean;
    trustedDocument?: TrustedDocument;
    initialUrl?: string;
    viewport: { width: number; height: number; scale: number };
    mode?: string;
    op?: string;
    rect?: Point & { width: number; height: number };
    point: Point;
    selectionId?: string;
    captureId?: string;
    arguments: unknown;
    browserApproval: { plan: { preparedActionId: string } };
  };
};
import { Pages, type PageInput, type Viewport } from "./modeBPages.js";
import { NetworkPolicy, permits } from "./modeBPolicy.js";
import { annotation } from "./features/annotation.js";
import { transfer, openDocument, revokeDocument } from "./features/transfer.js";
import { profile } from "./features/profile.js";
type Bounds = Point & { width: number; height: number };
type Hit = Awaited<ReturnType<ModeBSidecar["hit"]>>;
type TrustedDocument = {
  documentRef: string;
  path: string;
  workspacePath: string;
  projectId: string;
  threadId: string;
};

// 在截图前冻结各文档的身份和布局。只保留节点摘要，绝不把 DOM 内容传给调用方。
async function geometry(side: ModeBSidecar) {
  const { documents, strings } = await side.input.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [],
  });
  const textDigest = createHash("sha256").update(JSON.stringify(strings)).digest("hex");
  return documents.map(({ frameId, scrollOffsetX, scrollOffsetY, nodes, layout }) => ({
    frameId: strings[frameId],
    scrollX: scrollOffsetX,
    scrollY: scrollOffsetY,
    digest: createHash("sha256")
      .update(JSON.stringify([nodes, layout.bounds, textDigest]))
      .digest("hex"),
  }));
}

async function freeze(side: ModeBSidecar, viewport: Viewport) {
  const frames = await geometry(side);
  return {
    id: randomUUID(),
    viewport: { ...viewport },
    dpr: viewport.scale,
    frames,
    valid: async () => same(frames, await geometry(side)),
  };
}
type Capture = Awaited<ReturnType<typeof freeze>>;
type Selection = { id: string; point: Point; hit: Hit; frameId: string; captureId: string };

const headed = process.argv.slice(3).includes("--headed");
const persistent = process.argv.slice(3).includes("--persistent");
type WindowSide = ModeBSidecar & {
  devtoolsActive?(): Promise<boolean>;
  openDevTools?(): Promise<void>;
};
function windowHooks(side: WindowSide) {
  const human = () => {
    if (!headed || side.snapshot().owner !== "human") throw Error("FORBIDDEN");
  };
  async function bounds(windowState: "normal" | "minimized") {
    const { windowId } = await side.input.send("Browser.getWindowForTarget");
    await side.input.send("Browser.setWindowBounds", { windowId, bounds: { windowState } });
  }
  return {
    headed,
    persistent,
    async activate() {
      human();
      await side.page.bringToFront();
    },
    async show() {
      human();
      await bounds("normal");
      await this.activate();
    },
    async hide() {
      if (headed) await bounds("minimized");
    },
    async devtoolsActive() {
      return (await side.devtoolsActive?.()) ?? false;
    },
    async openDevTools() {
      human();
      if (!side.openDevTools) throw Error("CAPABILITY_UNAVAILABLE");
      await side.openDevTools();
    },
  };
}

type Transfers = Awaited<ReturnType<typeof transferState>>;
export type FeatureHooks = {
  captureGranted: boolean;
  capture(id: string): Promise<Capture | undefined>;
  selection(id: string): Promise<Selection | undefined>;
  resetCapture(id?: string): boolean;
  png(clip?: Bounds): Promise<Buffer | undefined>;
  side: ReturnType<typeof windowHooks>;
  transferHooks?: Transfers & {
    resolveDocument(
      ref: string,
      origin?: string,
    ): (TrustedDocument & { valid(): boolean }) | undefined;
  };
};

async function run() {
  const pending = new Map<string, (ports: number[]) => void>();
  const network = new NetworkPolicy(
    () =>
      new Promise((resolve) => {
        const policy = randomUUID();
        const timer = setTimeout(() => process.exit(1), 3000);
        pending.set(policy, (ports) => {
          clearTimeout(timer);
          resolve(ports);
        });
        console.log(JSON.stringify({ policy }));
      }),
  );
  const browser = await attach(network);
  const context = persistent
    ? browser.contexts()[0]
    : await browser.newContext({ acceptDownloads: transfer.enabled, serviceWorkers: "block" });
  if (!context) throw Error("CAPABILITY_UNAVAILABLE");
  const transfers = new WeakMap<ModeBSidecar, Transfers>();
  await network.install(context);
  const pages = new Pages(context, network);
  const cast = new DesktopCast();
  const historySamples = new Map<string, { key: string; next: number; value: BrowserNavigation }>();
  const tools = new WeakMap<ModeBSidecar, BrowserTools>();
  const lifecycle = new Map<string, string>();
  const created = new Set<string>();
  const defaults = new Map<string, Viewport>();
  let visible = true,
    sessionName = "";
  const grants = new Map<string, unknown>();
  browser.once("disconnected", () => process.exit(1));
  let side: ModeBSidecar | undefined,
    current: Input["fence"] | undefined,
    epoch = 0;
  let capture: Capture | undefined;
  let selection: Selection | undefined;
  let blank: Page | undefined;
  function invalidate(page: ModeBSidecar, keepDocument = false) {
    capture = selection = undefined;
    grants.clear();
    tools.get(page)?.clear();
    transfers.get(page)?.reset(keepDocument);
  }
  async function dispatch({ method, params: p, fence }: Input) {
    // 待机时只创建未登记的空白页。控制器、网络放行和页面身份都在真实打开时创建。
    if (method === "prepareBlank" && !headed && !current && !blank) {
      blank = await context.newPage();
      return { confirmed: blank.url() === "about:blank" };
    }
    if (method === "checkBlank" && !current && blank) {
      await blank.title();
      return { confirmed: !blank.isClosed() && blank.url() === "about:blank" };
    }
    const id = fence.page.pageId;
    if (method === "browser.session.open" && !current) {
      const tab = await pages.add(id, p.viewport, blank);
      blank = undefined;
      side = tab.side;
      defaults.set(id, tab.viewport);
      if (p.initialUrl && p.initialUrl !== "about:blank")
        await pages.command(id, { op: "navigate", url: p.initialUrl });
      // 调整视口和首次导航都可能激活窗口。仅在确认隐藏后发布可执行的会话。
      await side.confirmHidden();
      await side.input.send("Page.resetNavigationHistory");
      tab.generation = fence.documentGeneration;
      if (p.inspect !== undefined && headed) {
        await side.userTakeover();
        if (p.inspect) await side.openDevTools();
        else await windowHooks(side).show();
      }
      epoch = side.snapshot().identity.controlEpoch;
      current = fence;
      return {
        confirmed: true,
        ...(p.inspect !== undefined && headed
          ? { [p.inspect ? "devtools" : "standalone"]: true }
          : {}),
      };
    }
    if (!side || !current) throw Error();
    const page = side;
    if (method !== "frame" && method !== "desktopInput") await cast.stop();
    if (method === "prepareInspector") {
      const tab = pages.tabs.get(id);
      const initialUrl = page.page.url();
      if (
        !tab ||
        pages.tabs.size !== 1 ||
        page.snapshot().owner !== "human" ||
        tools.get(page)?.commands.pending ||
        (initialUrl !== "about:blank" && !permits(initialUrl, await network.ports())) ||
        !same(current, fence) ||
        tab.generation !== fence.documentGeneration ||
        page.page.url() !== initialUrl
      )
        return { rejected: true };
      return { confirmed: true, initialUrl, viewport: tab.viewport };
    }
    if (method === "desktopInput") {
      const event = p as unknown as BrowserDesktopInput;
      if (event.kind === "resize") await cast.stop();
      const tab = pages.tabs.get(id);
      if (
        !same(current, fence) ||
        !tab ||
        tab.generation !== fence.documentGeneration ||
        page.page.isClosed() ||
        (event.kind !== "resize" && page.snapshot().owner !== "human") ||
        tools.get(page)?.commands.pending ||
        (await page.devtoolsActive())
      )
        return { rejected: true };
      capture = selection = undefined;
      tools.get(page)?.clear();
      if (event.kind === "resize") {
        await pages.resize(tab, { width: event.width, height: event.height, scale: 2 });
        return { confirmed: true, viewport: tab.viewport };
      }
      await sendInput(page.input, event);
      return { confirmed: true };
    }
    if (method === "browser.page.command" && same(current, fence)) {
      let next: string | undefined;
      try {
        if (p.op === "navigate") revokeDocument(page.page);
        next = await pages.command(id, p);
      } catch (e) {
        return {
          rejected: true,
          reason:
            (e as Error).message.match(
              /^(net::ERR_[A-Z_]+|NAVIGATION_FAILED|FORBIDDEN|INVALID_PARAMS|LIMIT_EXCEEDED|STALE_GENERATION)$/,
            )?.[0] ?? "PROVIDER_LOST",
        };
      }
      invalidate(page);
      const ids = [...pages.tabs.keys()];
      if (!next) return { confirmed: true, closed: true, ids };
      const tab = pages.tabs.get(next)!;
      if (id !== next) await page.returnControlToAgent().catch(() => {});
      side = tab.side;
      await side.userTakeover();
      epoch = side.snapshot().identity.controlEpoch;
      current = {
        ...fence,
        page: { ...fence.page, pageId: next },
        documentGeneration: tab.generation,
        pageGeneration: fence.pageGeneration + Number(next !== id),
        controlEpoch: fence.controlEpoch + 1,
      };
      return { confirmed: true, next: current, ids, viewport: tab.viewport };
    }
    if (
      method === "sync" &&
      same(
        {
          ...current,
          documentGeneration: pages.tabs.get(id)?.generation,
          controlEpoch: current.controlEpoch + 1,
        },
        fence,
      )
    ) {
      current = fence;
      epoch = page.snapshot().identity.controlEpoch;
      return { confirmed: true };
    }
    if (page.page.isClosed() || page.snapshot().owner === "closed") return { crashed: true };
    // 已派发的点击可能在排空期间提交新文档。只允许原页面下一纪元完成接管，
    // 后续帧仍须走 sync 才能使用新文档，旧坐标和文本不能投递到新页面。
    if (
      method !== "browser.control.take" &&
      pages.tabs.get(id)?.generation !== current.documentGeneration
    ) {
      if (method === "frame" && same(current, fence)) {
        invalidate(page, true);
        return { changed: true, documentGeneration: pages.tabs.get(id)?.generation };
      }
      throw Error();
    }
    if (page.snapshot().identity.controlEpoch !== epoch) {
      epoch = page.snapshot().identity.controlEpoch;
      invalidate(page);
    }
    const feature = [annotation, transfer, profile].find((x) => method.startsWith(x.prefix));
    const dispatchEpoch = epoch;
    const valid = () =>
      side === page &&
      page.snapshot().identity.controlEpoch === dispatchEpoch &&
      same(current, fence) &&
      pages.tabs.get(id)?.generation === fence.documentGeneration;
    const controls = windowHooks(page);
    async function pixels(type: "png" | "jpeg", clip?: Bounds) {
      const { width, height, scale } = pages.tabs.get(id)!.viewport;
      // 此授权仅由 Host 对本次桌面命令签发，不能从页面所有者或工具参数推断。
      const localPick =
        p.interactiveCapture === true &&
        ((method === "browser.capture" && (p.mode === "viewport" || p.mode === "element")) ||
          (method === "browser.annotation.command" && p.op === "captureStyleTrialAfter"));
      try {
        return await page.pixels(type, clip, localPick ? "localPick" : "strict");
      } finally {
        // CSS 像素截图可能重置 DPR。Chromium 会合并同会话的重复覆盖，需先清除再恢复。
        if (scale !== 1 && !page.page.isClosed()) {
          await page.input.send("Emulation.clearDeviceMetricsOverride");
          await page.input.send("Emulation.setDeviceMetricsOverride", {
            width,
            height,
            deviceScaleFactor: scale,
            mobile: false,
          });
        }
      }
    }
    if (feature && same(current, fence)) {
      if (!feature.enabled)
        return { confirmed: true, rejected: true, reason: "CAPABILITY_UNAVAILABLE" };
      if (feature === transfer && !transfers.has(page))
        transfers.set(page, await transferState(page, () => side === page));
      const hooks = transfers.get(page);
      const { trustedDocument, captureGranted, ...params } = p;
      return feature.handle({
        method,
        params,
        pages,
        network,
        grants,
        window: page.input,
        pageId: id,
        side: controls,
        captureGranted: captureGranted === true,
        async capture(key) {
          if (capture?.id === key && (await capture.valid()) && valid()) return capture;
        },
        async selection(key) {
          if (
            selection?.id === key &&
            selection.captureId === capture?.id &&
            same(selection.hit, await page.hit(selection.point.x, selection.point.y)) &&
            valid()
          )
            return selection;
        },
        resetCapture(key) {
          if (!capture || (key !== undefined && key !== capture.id)) return false;
          capture = selection = undefined;
          return true;
        },
        async png(clip) {
          if (!captureGranted || !valid() || (await controls.devtoolsActive())) return;
          const bytes = await pixels("png", clip);
          if (bytes && valid() && bytes.length <= 1400000 && !(await controls.devtoolsActive()))
            return bytes;
          bytes?.fill(0);
        },
        transferHooks: hooks && {
          ...hooks,
          resolveDocument(ref, origin) {
            const target = fence.page.target;
            if (
              trustedDocument?.documentRef === ref &&
              trustedDocument.projectId === target.projectId &&
              trustedDocument.threadId === target.threadId &&
              valid()
            )
              return { ...trustedDocument, valid: origin ? hooks.bindDocument(origin) : valid };
          },
        },
      });
    }
    if (method === "browser.control.take" || method === "browser.control.release") {
      if (!same({ ...current, controlEpoch: current.controlEpoch + 1 }, fence)) throw Error();
      await tools.get(page)?.commands.dismiss();
      visible = true;
      const result = await (method === "browser.control.take"
        ? page.userTakeover()
        : page.returnControlToAgent());
      current = fence;
      epoch = result.controlEpoch;
      invalidate(page);
      if (headed && method === "browser.control.take") await controls.show();
      if (method === "browser.control.release") await controls.hide();
      return { confirmed: true, drained: true };
    }
    if (!same(current, fence)) throw Error();
    if (method === "frame" || method === "browser.capture") {
      const frame = method === "frame";
      if (tools.get(page)?.commands.pending || (!visible && frame)) return { blocked: true };
      const inspecting = await controls.devtoolsActive();
      if (frame && p.codec === "hybrid" && p.streamId) {
        // 静止帧也要同步标题。新文档、切页和检查器切换立即采样，其他时刻限制 CDP 调用。
        const stream = p.streamId;
        const key = JSON.stringify([fence, inspecting]);
        const previous = historySamples.get(stream);
        let navigation: BrowserNavigation | undefined;
        if (previous?.key !== key || Date.now() >= previous.next) {
          const { entries, currentIndex } = await page.input.send("Page.getNavigationHistory");
          const entry = entries[currentIndex];
          if (entry && entry.url === page.page.url() && valid()) {
            // 按 Unicode 码点截断，替换孤立代理项，避免整个帧无法由 Host 解码。
            const title = Array.from(entry.title.slice(0, 1024))
              .slice(0, 512)
              .join("")
              .replace(/[\uD800-\uDFFF]/gu, "�");
            const value = {
              url: entry.url,
              title,
              canGoBack: currentIndex > 0,
              canGoForward: currentIndex + 1 < entries.length,
              inspecting,
            };
            if (previous?.key !== key || !same(previous.value, value)) navigation = value;
            else previous.next = Date.now() + 300;
          }
        }
        const result = inspecting
          ? { blocked: true }
          : await cast.pull(page.input, pages.tabs.get(id)!.viewport, fence.controlEpoch, stream);
        if (!valid() || (!inspecting && (await controls.devtoolsActive())))
          return { blocked: true };
        if (navigation) {
          // 切换订阅时淘汰已关闭的流，避免保留历史网址。
          if (!previous && historySamples.size >= 2)
            historySamples.delete(historySamples.keys().next().value!);
          historySamples.set(stream, { key, next: Date.now() + 300, value: navigation });
        }
        return { ...result, navigation };
      }
      if (inspecting) return { blocked: true };
      const snapshot =
        !frame && p.mode === "viewport"
          ? await freeze(page, pages.tabs.get(id)!.viewport)
          : undefined;
      let clip = p.mode === "region" ? p.rect : undefined;
      if (p.mode === "element") {
        if (
          !selection ||
          selection.id !== p.selectionId ||
          !same(selection.hit, await page.hit(selection.point.x, selection.point.y))
        )
          throw Error();
        clip = selection.hit.rect;
      }
      const buffer = valid() && (await pixels(frame ? "jpeg" : "png", clip));
      if (!buffer) return { blocked: true };
      if (
        !valid() ||
        (await controls.devtoolsActive()) ||
        buffer.length > (frame ? 524288 : 1400000)
      ) {
        buffer.fill(0);
        return { blocked: true };
      }
      const bytes = buffer.toString("base64");
      buffer.fill(0);
      if (frame)
        return {
          bytes,
          width: pages.tabs.get(id)!.viewport.width,
          height: pages.tabs.get(id)!.viewport.height,
        };
      selection = undefined;
      capture = snapshot;
      return { confirmed: true, bytes, captureId: capture?.id ?? randomUUID() };
    }
    if (method === "browser.select" && p.op === "cancel" && selection?.id === p.selectionId) {
      selection = undefined;
      return { confirmed: true };
    }
    if (method === "browser.select" && p.op === "pick" && capture && capture.id === p.captureId) {
      const point = await page.documentPoint(p.point.x, p.point.y);
      const hit = await page.hit(point.x, point.y);
      const node = await page.input.send("DOM.getNodeForLocation", point);
      if (!valid() || node.backendNodeId !== hit.backendNodeId || !(await capture.valid()))
        return { blocked: true };
      selection = {
        id: randomUUID(),
        hit,
        point,
        frameId: node.frameId,
        captureId: capture.id,
      };
      return { confirmed: true, selectionId: selection.id, rect: hit.rect };
    }
    if (method === "browser.check" && selection && selection.id === p.selectionId) {
      const hit = await page.hit(selection.point.x, selection.point.y);
      return valid() && same(hit, selection.hit) ? { rect: hit.rect } : {};
    }
    if (!tools.has(page)) tools.set(page, new BrowserTools(page));
    return tools.get(page)!.dispatch(
      method,
      p,
      fence,
      valid,
      async (url, create, submitted) => {
        if (create) {
          const next = randomUUID();
          const tab = await pages.add(next, pages.tabs.get(id)!.viewport);
          try {
            await pages.command(next, { op: "navigate", url });
            if (!valid()) throw Error("STALE_GENERATION");
          } catch (error) {
            pages.tabs.delete(next);
            await tab.side.page.close();
            throw error;
          }
          invalidate(page);
          created.add(next);
          defaults.set(next, tab.viewport);
          side = tab.side;
          epoch = side.snapshot().identity.controlEpoch;
          current = {
            ...fence,
            page: { ...fence.page, pageId: next },
            documentGeneration: tab.generation,
            pageGeneration: fence.pageGeneration + 1,
            controlEpoch: fence.controlEpoch + 1,
          };
          return {
            pageId: next,
            tabs: { ids: [...pages.tabs.keys()], next: current, viewport: tab.viewport },
          };
        }
        if (submitted) {
          if (!same(current, fence) || side !== page || page.snapshot().owner !== "agent")
            throw Error("STALE_GENERATION");
        } else if (url) {
          revokeDocument(page.page);
          await pages.command(id, { op: "navigate", url });
        } else {
          const documentRef = p.browserApproval.plan.preparedActionId;
          const hooks = transfers.get(page);
          const path = p.approvedDocument?.scope.canonicalFile;
          if (!hooks || !path || p.approvedDocument?.scope.kind !== "exactHtml")
            throw Error("FORBIDDEN");
          await openDocument(
            {
              method,
              params: p,
              pages,
              network,
              grants,
              window: page.input,
              pageId: id,
              side: controls,
              captureGranted: false,
              capture: async () => undefined,
              selection: async () => undefined,
              resetCapture: () => false,
              png: async () => undefined,
              transferHooks: {
                ...hooks,
                resolveDocument: (ref, origin) =>
                  ref === documentRef && origin && valid()
                    ? {
                        ...fence.page.target,
                        documentRef,
                        path,
                        workspacePath: "/",
                        valid: hooks.bindDocument(origin),
                      }
                    : undefined,
              },
            },
            { fence, documentRef, scope: "exactHtml" },
            "agent",
          );
        }
        if (pages.tabs.get(id)?.generation !== fence.documentGeneration + 1)
          throw Error("STALE_GENERATION");
        invalidate(page, !url);
        epoch = page.snapshot().identity.controlEpoch;
        current = { ...fence, documentGeneration: fence.documentGeneration + 1 };
        return undefined;
      },
      async (command) => {
        const target = ("tabId" in command && command.tabId) || id;
        if (!pages.tabs.has(target)) throw Error("STALE_GENERATION");
        const summary = (pageId: string) => ({
          pageId,
          status: lifecycle.get(pageId) ?? "active",
          selected: pageId === id,
        });
        const done = (value: unknown = {}) => success({ pageId: id, value });
        const op = command.method;
        let next: string | undefined = id;
        switch (command.method) {
          case "list":
            return done({ tabs: [...pages.tabs.keys()].map(summary), sessionName });
          case "listUserTabs":
            return done(
              [...pages.tabs]
                .filter(([, t]) => t.side.snapshot().owner === "human")
                .map(([key]) => summary(key)),
            );
          case "nameSession":
            if (command.name.length > 128) throw Error();
            sessionName = command.name;
            return done();
          case "browserVisibilityGet":
            return done({ visible });
          case "browserVisibilitySet":
            visible = command.visible;
            return done({ visible });
          case "markDeliverable":
          case "markHandoff":
          case "finalize": {
            lifecycle.set(
              target,
              command.method === "markHandoff"
                ? "handoff"
                : command.method === "finalize" && command.deliverable === false
                  ? "active"
                  : "deliverable",
            );
            return done(summary(target));
          }
          case "turnEnded":
          case "cancelRequest":
            return done({ pending: false });
          case "back":
          case "forward":
          case "reload": {
            revokeDocument(page.page);
            await pages.command(id, { op });
            if (pages.tabs.get(id)?.generation !== fence.documentGeneration + 1)
              throw Error("STALE_GENERATION");
            invalidate(page);
            epoch = page.snapshot().identity.controlEpoch;
            current = { ...fence, documentGeneration: fence.documentGeneration + 1 };
            return {
              ...done({ documentGeneration: current.documentGeneration }),
              documentChanged: true,
            };
          }
          case "browserViewportSet":
          case "browserViewportReset": {
            const tab = pages.tabs.get(id)!;
            if (!defaults.has(id)) defaults.set(id, tab.viewport);
            const viewport =
              command.method === "browserViewportSet"
                ? { width: command.width, height: command.height, scale: 1 }
                : defaults.get(id)!;
            await pages.command(id, { op: "setViewport", ...viewport });
            break;
          }
          case "newTab":
            next = await pages.command(id, { op: "createTab" });
            if (!next) throw Error();
            created.add(next);
            defaults.set(next, pages.tabs.get(next)!.viewport);
            break;
          case "claimTab":
          case "activateTab":
            if (pages.tabs.get(target)?.side.snapshot().owner !== "agent") throw Error("FORBIDDEN");
            next = await pages.command(id, { op: "selectPage", pageId: target });
            break;
          case "close":
            next = await pages.command(id, { op: "closeTab", pageId: target });
            lifecycle.delete(target);
            created.delete(target);
            defaults.delete(target);
            break;
          case "finalizeTabs": {
            const keep = new Map(command.keep.map((k) => [k.tabId, k.status]));
            if (
              keep.size !== command.keep.length ||
              [...keep.keys()].some((key) => !pages.tabs.has(key))
            )
              throw Error("STALE_GENERATION");
            for (const [key, status] of keep) lifecycle.set(key, status);
            for (const key of created) {
              if (keep.has(key) || !pages.tabs.has(key) || !next) continue;
              next = await pages.command(next, { op: "closeTab", pageId: key });
              lifecycle.delete(key);
              created.delete(key);
              defaults.delete(key);
            }
            break;
          }
          case "closeSession":
            await network.closePopups();
            if (command.closeTabs) {
              next = undefined;
              break;
            }
            await page.userTakeover();
            visible = true;
            break;
          default:
            return failure("unsupported", "Unsupported command");
        }
        invalidate(page);
        const ids = next ? [...pages.tabs.keys()] : [];
        if (!next) return { ...done({ closed: true }), closed: true, tabs: { ids } };
        const tab = pages.tabs.get(next)!;
        side = tab.side;
        if (command.method !== "closeSession") {
          if (side.snapshot().owner !== "agent") throw Error("FORBIDDEN");
          await side.confirmHidden();
        }
        epoch = side.snapshot().identity.controlEpoch;
        current = {
          ...fence,
          page: { ...fence.page, pageId: next },
          documentGeneration: tab.generation,
          pageGeneration: fence.pageGeneration + Number(next !== id),
          controlEpoch: fence.controlEpoch + 1,
        };
        return {
          ...success({ pageId: next, tabs: ids, viewport: tab.viewport }),
          tabs: { ids, next: current, viewport: tab.viewport },
        };
      },
    );
  }
  console.log(headed ? "READY WINDOW" : "READY");
  let queue = Promise.resolve();
  for await (const line of createInterface({ input: process.stdin })) {
    const input: Input & { policy?: string; ports: number[] } = JSON.parse(line);
    if (input.policy) {
      pending.get(input.policy)?.(input.ports);
      pending.delete(input.policy);
      continue;
    }
    queue = queue.then(async () => {
      const result = await dispatch(input).catch(() => ({ error: "blocked" }));
      console.log(JSON.stringify({ id: input.id, result }));
    });
  }
  await browser.close();
}
void run().catch(() => process.exit(1));
