import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { Browser, Frame, Download, Dialog } from "playwright-core";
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
    page: { pageId: string; target: { projectId: string; threadId: string } };
    pageGeneration: number;
    documentGeneration: number;
    controlEpoch: number;
  };
  params: PageInput & {
    captureGranted?: boolean;
    trustedDocument?: TrustedDocument;
    initialUrl?: string;
    viewport: { width: number; height: number; scale: number };
    mode?: string;
    op?: string;
    rect?: Point & { width: number; height: number };
    point: Point;
    selectionId?: string;
    captureId?: string;
    arguments: { operation: string; parameters: Point & { action: string; pageId: string } };
    browserApproval: { plan: { preparedActionId: string } };
  };
};
import { Pages, type PageInput, type Viewport } from "./modeBPages.js";
import { NetworkPolicy } from "./modeBPolicy.js";
import { annotation } from "./features/annotation.js";
import { transfer } from "./features/transfer.js";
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

type Activity = { visible: boolean; focused: boolean };
async function transferState(side: ModeBSidecar, selected: () => boolean) {
  const { page, input } = side;
  const listeners = new Set<() => void>();
  const frames = new Map<string, { frame: Frame; revision: number }>();
  const origins = new Map<Frame, string>();
  let documentGrant: { origin: string; committed: boolean } | undefined;
  const downloads = new Map<string, Download>();
  let activity: Activity = { visible: false, focused: false };
  const invalidate = () => {
    for (const listener of listeners) listener();
  };
  const reset = (keepDocument = false) => {
    origins.clear();
    if (!keepDocument) documentGrant = undefined;
    invalidate();
  };
  const register = (frame: Frame) => frames.set(randomUUID(), { frame, revision: 1 });
  page.frames().forEach(register);
  page.on("frameattached", register);
  page.on("framedetached", (frame) => {
    for (const [key, entry] of frames) if (entry.frame === frame) frames.delete(key);
    origins.delete(frame);
    invalidate();
  });
  // 下载触发的请求可能永不提交，不在 request 事件上撤销原文档。
  page.on("framenavigated", (frame) => {
    for (const entry of frames.values()) if (entry.frame === frame) entry.revision++;
    if (frame === page.mainFrame()) {
      activity = { visible: false, focused: false };
      // 只允许预先绑定的临时来源提交一次。后续重载、同页跳转和换主均撤销。
      if (
        documentGrant &&
        !documentGrant.committed &&
        new URL(frame.url()).origin === documentGrant.origin
      ) {
        documentGrant.committed = true;
        reset(true);
      } else reset();
    } else invalidate();
  });
  page.once("close", () => reset());

  // 只接收隔离世界产生的焦点事件。关闭 Playwright 的焦点模拟。
  const worldName = "areal-activity";
  const binding = "activity_" + randomUUID().replaceAll("-", "");
  await input.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await input.send("Runtime.addBinding", { name: binding, executionContextName: worldName });
  let contextId: number | undefined;
  input.on("Runtime.bindingCalled", (event) => {
    if (event.name !== binding || contextId !== event.executionContextId) return;
    activity = { visible: event.payload !== "hidden", focused: event.payload === "focused" };
    if (!activity.focused) invalidate();
  });
  const refresh = async () => {
    const { frameTree } = await input.send("Page.getFrameTree");
    const world = await input.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName,
    });
    contextId = world.executionContextId;
    await input.send("Runtime.evaluate", {
      contextId,
      expression: `(() => {
        const update = () => ${binding}(document.hidden ? "hidden" : document.hasFocus() ? "focused" : "visible");
        for (const event of ["focus","blur","visibilitychange"]) addEventListener(event, update, true);
        update();
      })()`,
    });
  };
  await input.send("Runtime.enable");
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      contextId = undefined;
      void refresh().catch(() => {});
    }
  });
  await refresh();
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const frame = req.frame();
    // 后注册的页面路由负责核验并响应。未命中的本地文档不得回落到网络。
    if (url.hostname.endsWith(".invalid")) return route.abort("blockedbyclient");
    const origin = origins.get(frame);
    if (origin && origin !== url.origin) return route.abort("blockedbyclient");
    return route.fallback();
  });
  return {
    reset,
    state: () => ({ selected: selected(), ...activity }),
    onInvalidate(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    frames: () => Array.from(frames, ([frameId, entry]) => ({ frameId, ...entry })),
    frame(frameId: string, revision: number) {
      const entry = frames.get(frameId);
      if (!entry || entry.revision !== revision || entry.frame.isDetached())
        throw Error("STALE_GENERATION");
      return entry.frame;
    },
    setOrigin(frameId: string, revision: number, origin?: string) {
      const frame = this.frame(frameId, revision);
      if (origin) origins.set(frame, origin);
      else origins.delete(frame);
    },
    bindDocument(origin: string) {
      const url = new URL(origin);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".invalid") || url.origin !== origin)
        throw Error("FORBIDDEN");
      const grant = { origin, committed: false };
      documentGrant = grant;
      return () => selected() && documentGrant === grant && !page.isClosed();
    },
    downloads,
    onDownload(listener: (id: string, download: Download) => void) {
      const start = (download: Download) => {
        const id = randomUUID();
        downloads.set(id, download);
        listener(id, download);
        void download
          .failure()
          .finally(() => downloads.delete(id))
          .catch(() => {});
      };
      page.on("download", start);
      return () => page.off("download", start);
    },
    onDialog(listener: (dialog: Dialog) => void) {
      page.on("dialog", listener);
      return () => page.off("dialog", listener);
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
  const grants = new Map<string, unknown>();
  browser.once("disconnected", () => process.exit(1));
  let side: ModeBSidecar | undefined,
    current: Input["fence"] | undefined,
    epoch = 0;
  let capture: Capture | undefined,
    origin = "";
  let approvedHit: Awaited<ReturnType<ModeBSidecar["buttonAt"]>> | undefined;
  let selection: Selection | undefined;
  function invalidate(page: ModeBSidecar, keepDocument = false) {
    capture = selection = approvedHit = undefined;
    grants.clear();
    transfers.get(page)?.reset(keepDocument);
  }
  async function dispatch({ method, params: p, fence }: Input) {
    const id = fence.page.pageId;
    if (method === "browser.session.open" && !current) {
      const tab = await pages.add(id, p.viewport);
      side = tab.side;
      if (headed) await windowHooks(side).hide();
      if (p.initialUrl && p.initialUrl !== "about:blank")
        await pages.command(id, { op: "navigate", url: p.initialUrl });
      await side.input.send("Page.resetNavigationHistory");
      tab.generation = 1;
      epoch = side.snapshot().identity.controlEpoch;
      current = fence;
      return { confirmed: true };
    }
    if (!side || !current) throw Error();
    const page = side;
    if (method === "browser.page.command" && same(current, fence)) {
      let next: string | undefined;
      try {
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
    if (pages.tabs.get(id)?.generation !== current.documentGeneration) {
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
    origin = new URL(page.page.url()).origin;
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
      try {
        return await page.pixels(type, clip);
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
        transfers.set(
          page,
          await transferState(page, () => side === page && page.snapshot().owner === "human"),
        );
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
      if (await controls.devtoolsActive()) return { blocked: true };
      const frame = method === "frame";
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
      const { cssLayoutViewport: viewport } = await page.input.send("Page.getLayoutMetrics");
      const point = { x: p.point.x + viewport.pageX, y: p.point.y + viewport.pageY };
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
    const { operation, parameters } = p.arguments;
    const { x, y, pageId, action } = parameters;
    if (
      operation !== "act" ||
      action !== "click" ||
      pageId !== fence.page.pageId ||
      !same(parameters, { x, y, pageId, action }) ||
      !Number.isSafeInteger(x) ||
      !Number.isSafeInteger(y)
    )
      throw Error();
    if (method === "areal/browser/prepare") {
      approvedHit = await page.buttonAt(x, y);
      if (!valid()) throw Error();
      const plan = page.prepareAction({ kind: "click", x, y });
      if (!plan.ok) throw Error();
      return {
        preparedActionId: plan.planId,
        pageId,
        operation,
        origin,
        parameters,
        fingerprint: createHash("sha256")
          .update(JSON.stringify([parameters, fence, approvedHit]))
          .digest("hex"),
      };
    }
    if (method === "item/tool/call") {
      const hit = approvedHit;
      approvedHit = undefined;
      if (!hit || !same(hit, await page.buttonAt(x, y)) || !valid()) throw Error();
      const result = await page.executePreparedAction(p.browserApproval.plan.preparedActionId);
      if (result.ok && valid())
        return { success: true, contentItems: [{ type: "inputText", text: "clicked" }] };
    }
    throw Error();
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
