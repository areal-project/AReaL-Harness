import { buttonOrder } from "./modeBAx.js";
import { randomUUID } from "node:crypto";
import { guardedCapture } from "./modeBCapture.js";
import type { Browser, BrowserContext, Page, CDPSession } from "playwright-core";
import { logger } from "./logger.js";
import {
  ModeBBrowserControlPlane,
  type ModeBDecision,
  type Invalidation,
  type ModeBDragGesture,
} from "./modeBControl.js";
import { isAllowedBrowserUrl } from "./upstream/browser/browserCommandState.js";

type ViewportPoint = { x: number; y: number };

export type ModeBSidecarAction =
  | ({ kind: "click" } & ViewportPoint)
  | { kind: "readText"; selector: string; grantId: string };

type Rejection = Extract<ModeBDecision, { ok: false }>;
type Receipt = Extract<ModeBDecision, { ok: true }>;

// macOS 最小化时不为前台标签合成新页面。让空白页占前台，受控标签保持原有 target 和视口。
const covers = new WeakMap<BrowserContext, Page>();

export class ModeBSidecar {
  private readonly control = new ModeBBrowserControlPlane(randomUUID());
  private readonly actions = new Map<
    string,
    { action: ModeBSidecarAction; controlPlanId: string }
  >();
  private closing?: Promise<{ revokedGrants: string[] }>;
  private readonly pending = new Set<Promise<void>>();
  private transfer?: {
    target: "human" | "agent";
    promise: Promise<ReturnType<ModeBBrowserControlPlane["identity"]>>;
  };
  private releasing?: Promise<void>;
  private dragToken?: symbol;
  private dragGesture?: ModeBDragGesture;
  private mouseDown = false;
  private inspector?: { session: CDPSession; targetId: string; pageId: string };
  private openingInspector = false;

  private constructor(
    private readonly browser: Browser,
    readonly page: Page,
    readonly browserPid: number,
    readonly input: CDPSession,
    private readonly headed: boolean,
    private readonly shared = false,
  ) {
    page.on("framenavigated", (frame) =>
      this.invalidate(frame === page.mainFrame() ? "navigation" : "subframe"),
    );
    page.on("framedetached", () => this.invalidate("subframe"));
    page.once("close", () => this.invalidate("close"));
    page.once("crash", () => this.invalidate("crash"));
    if (!shared) browser.once("disconnected", () => this.invalidate("disconnect"));
  }

  private invalidate(reason: Invalidation) {
    if (this.closing) return;
    this.actions.clear();
    this.dragToken = undefined;
    this.dragGesture = undefined;
    if (reason === "navigation" || reason === "subframe") {
      this.control.invalidate(reason);
      if (this.transfer) this.invalidate("timeout");
      else if (this.mouseDown) void this.releaseMouse().catch(() => this.invalidate("close"));
      return;
    }
    const receipt = this.control.invalidate(reason);
    this.closing = Promise.resolve().then(async () => {
      if (this.shared) await this.page.close();
      else await this.browser.close();
      return receipt;
    });
    void this.closing.catch((error: unknown) => logger.debug("Sidecar close failed", error));
  }

  private track<T>(dispatch: () => Promise<T>) {
    let settle!: () => void;
    const barrier = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.pending.add(barrier);
    return dispatch().finally(() => {
      this.pending.delete(barrier);
      settle();
    });
  }

  static async launch(options: { url?: string; executablePath?: string; headless?: boolean } = {}) {
    if (options.url && !isAllowedBrowserUrl(options.url))
      throw new Error("Unsupported browser URL");
    const { chromium } = await import("playwright-core");
    const headless = options.headless ?? false;
    if (
      !headless &&
      process.platform === "linux" &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY
    )
      throw new Error("headedUnavailable");
    const env: Record<string, string> = {};
    if (!headless) {
      for (const key of [
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XDG_RUNTIME_DIR",
        "XAUTHORITY",
        "__CF_USER_TEXT_ENCODING",
      ]) {
        const value = process.env[key];
        if (value) env[key] = value;
      }
    }
    const browser = await chromium.launch({
      env,
      chromiumSandbox: true,
      headless,
      executablePath: options.executablePath,
      channel: "chromium",
    });
    return this.attach(browser, headless, options.url);
  }

  static async tab(
    context: import("playwright-core").BrowserContext,
    policy: import("./modeBPolicy.js").NetworkPolicy,
  ) {
    const page = await context.newPage();
    policy.manage(page);
    const input = await context.newCDPSession(page);
    const side = new ModeBSidecar(
      context.browser()!,
      page,
      0,
      input,
      process.argv[3] === "--headed",
      true,
    );
    await side.blockHuman();
    return side;
  }

  static async attach(
    browser: Browser,
    headless: boolean,
    url?: string,
    viewport?: { width: number; height: number },
    origin?: string,
  ) {
    let ready = false;
    try {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      await session.detach();
      const pid = processInfo.find((entry) => entry.type === "browser")?.id;
      if (!pid) throw new Error("Chromium did not report its browser PID");
      const context = await browser.newContext({
        acceptDownloads: false,
        viewport,
        serviceWorkers: "block",
      });
      if (origin) {
        await context.routeWebSocket("**/*", (socket) => socket.close());
        await context.route("**/*", async (route) => {
          const request = route.request();
          const u = new URL(request.url());
          if (u.origin !== origin || u.username || u.password || request.method() !== "GET")
            return route.abort();
          // 候选仅允许部署方固定的站点。禁止自动跟随重定向到控制端口。
          try {
            const response = await route.fetch({ maxRedirects: 0, timeout: 4000 });
            if (response.status() >= 300 && response.status() < 400) return route.abort();
            await route.fulfill({ response });
          } catch {
            await route.abort().catch(() => {});
          }
        });
      }
      const page = await context.newPage();
      const input = await context.newCDPSession(page);
      const sidecar = new ModeBSidecar(browser, page, pid, input, !headless);
      await sidecar.blockHuman();
      if (url) await page.goto(url, { waitUntil: "load", timeout: 15_000 });
      ready = true;
      return sidecar;
    } finally {
      if (!ready) await browser.close();
    }
  }

  private async windowState(windowState: "normal" | "minimized") {
    const { windowId } = await this.input.send("Browser.getWindowForTarget");
    await this.input.send("Browser.setWindowBounds", { windowId, bounds: { windowState } });
    for (let attempt = 0; attempt < 50; attempt++) {
      const current = await this.input.send("Browser.getWindowForTarget");
      if (current.windowId === windowId && current.bounds.windowState === windowState) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("headedUnavailable");
  }

  async confirmHidden() {
    if (this.headed) await this.windowState("minimized");
  }

  private async blockHuman() {
    if (!this.headed) return;
    await this.input.send("Input.setIgnoreInputEvents", { ignore: true });
    await this.closeDevTools();
    if (process.platform === "darwin") {
      const context = this.page.context();
      let cover = covers.get(context);
      if (!cover || cover.isClosed()) {
        cover = await context.newPage();
        covers.set(context, cover);
      }
      await cover.bringToFront();
    }
    await this.windowState("minimized");
  }

  private async dispatchInput<T>(send: () => Promise<T>) {
    if (!this.headed) return send();
    // Chromium 的忽略输入开关也阻挡 CDP。仅在确认窗口已最小化时允许派发。
    const fence = this.control.identity();
    const { bounds } = await this.input.send("Browser.getWindowForTarget");
    if (bounds.windowState !== "minimized") throw new Error("Window exposed");
    await this.input.send("Input.setIgnoreInputEvents", { ignore: false });
    try {
      if (this.closing || fence.controlEpoch !== this.control.identity().controlEpoch)
        throw new Error("Stale input");
      return await send();
    } finally {
      await this.input.send("Input.setIgnoreInputEvents", { ignore: true });
    }
  }

  snapshot() {
    return this.control.snapshot();
  }

  isPageClosed() {
    return this.page.isClosed();
  }

  grantDocument(grantId: string) {
    return grantId.length > 0 && this.control.grantDocument(grantId);
  }

  prepareAction(action: ModeBSidecarAction): { ok: true; planId: string } | Rejection {
    const grant = action.kind === "click" ? undefined : { requiresGrantId: action.grantId ?? "" };
    const result = this.control.prepareAction(action.kind, grant);
    if (!result.ok) return result;
    const planId = `${result.plan.identity.pageId}/${result.plan.planId}`;
    this.actions.set(planId, { action: { ...action }, controlPlanId: result.plan.planId });
    return { ok: true, planId };
  }

  async executePreparedAction(
    planId: string,
  ): Promise<(Receipt & { text?: string | null }) | Rejection> {
    const entry = this.actions.get(planId);
    if (!entry) {
      const check = this.control.validateCallback(this.control.identity());
      return check.ok
        ? { ok: false, code: "plan_not_found", reason: "Unknown or consumed plan" }
        : check;
    }
    this.actions.delete(planId);
    const { action, controlPlanId } = entry;
    const check = this.control.executePreparedPlan(controlPlanId);
    if (!check.ok) return check;
    return this.track(async () => {
      if (action.kind === "click") {
        if (this.mouseDown || this.dragToken || this.releasing)
          throw new Error("Finish the active drag before clicking");
        this.mouseDown = true;
        try {
          await this.dispatchInput(() => this.page.mouse.click(action.x, action.y));
          this.mouseDown = false;
          return this.control.validateCallback(check.identity);
        } catch (error) {
          this.invalidate("close");
          throw error;
        }
      }
      // 读取返回前再检查归属，避免导航或抢占期间把旧结果交给调用方。
      const validate = () => this.control.validateCallback(check.identity, action.grantId);
      try {
        const text = await this.page.evaluate(
          (selector) => document.querySelector(selector)?.textContent ?? null,
          action.selector,
        );
        const afterRead = validate();
        return afterRead.ok ? { ...afterRead, text } : afterRead;
      } catch (error) {
        const afterRead = validate();
        if (!afterRead.ok) return afterRead;
        throw error;
      }
    });
  }

  async agentInput<T>(send: () => Promise<T>) {
    const identity = this.control.identity();
    if (
      this.snapshot().owner !== "agent" ||
      (await this.devtoolsActive()) ||
      !this.control.validateCallback(identity).ok
    )
      throw Error("FORBIDDEN");
    return this.track(() => this.dispatchInput(send));
  }
  async captureFrame(
    type: "jpeg" | "png" = "jpeg",
    clip?: ViewportPoint & { width: number; height: number },
    fullPage = false,
  ): Promise<(Receipt & { buffer: Buffer }) | Rejection> {
    const check = this.control.validateCallback(this.control.identity());
    if (!check.ok) return check;
    return this.track(async () => {
      const grants = this.snapshot().activeGrantIds;
      const validate = (): ModeBDecision => {
        const checkAfter = this.control.validateCallback(check.identity);
        if (!checkAfter.ok) return checkAfter;
        if (this.snapshot().activeGrantIds.length !== grants.length)
          return { ok: false, code: "capture_blocked", reason: "Capture authorization changed" };
        return checkAfter;
      };
      const buffer = await guardedCapture(
        this.page,
        type,
        () => validate().ok,
        clip,
        fullPage,
      ).catch(() => undefined);
      const after = validate();
      if (!after.ok || !buffer) {
        buffer?.fill(0);
        return after.ok
          ? ({ ok: false, code: "capture_blocked", reason: "Unsafe or changing page" } as const)
          : after;
      }
      return { ...after, buffer };
    });
  }

  async devtoolsActive(): Promise<boolean> {
    if (this.openingInspector) return true;
    const inspector = this.inspector;
    if (!this.headed) return false;
    const { targetInfos } = await (inspector?.session ?? this.input).send("Target.getTargets", {
      filter: [{ type: "other" }, { type: "page" }],
    });
    // 原生快捷键也可能打开检查器。遇到未授权的前端立即冻结，不能把它交回 Agent。
    if (
      targetInfos.some((t) => t.url.startsWith("devtools://") && t.targetId !== inspector?.targetId)
    ) {
      this.invalidate("timeout");
      throw Error("Unapproved inspector");
    }
    if (!inspector) return false;
    const { session, targetId, pageId } = inspector;
    const frontend = targetInfos.find((t) => t.targetId === targetId);
    if (frontend) {
      if (!frontend.url.startsWith("devtools://devtools/bundled/"))
        throw Error("Invalid inspector frontend");
      return true;
    }
    const { targetInfo } = await this.input.send("Target.getTargetInfo");
    if (targetInfo.targetId !== pageId || this.page.isClosed() || this.inspector !== inspector)
      throw Error("Stale inspector target");
    await session.detach();
    this.inspector = undefined;
    return false;
  }

  async openDevTools() {
    if (
      !this.headed ||
      this.openingInspector ||
      this.inspector ||
      this.transfer ||
      this.snapshot().owner !== "human"
    )
      throw Error("FORBIDDEN");
    this.openingInspector = true;
    const epoch = this.snapshot().identity.controlEpoch;
    try {
      await Promise.all(this.pending);
      const { targetInfo } = await this.input.send("Target.getTargetInfo");
      const session = await this.browser.newBrowserCDPSession();
      const { targetId } = await session.send("Target.openDevTools", {
        targetId: targetInfo.targetId,
      });
      this.inspector = { session, targetId, pageId: targetInfo.targetId };
      const frontend = await session.send("Target.getTargetInfo", { targetId });
      if (
        !frontend.targetInfo.url.startsWith("devtools://devtools/bundled/") ||
        this.snapshot().identity.controlEpoch !== epoch ||
        this.snapshot().owner !== "human"
      )
        throw Error("Stale inspector");
    } catch (error) {
      this.invalidate("timeout");
      throw error;
    } finally {
      this.openingInspector = false;
    }
  }

  private async closeDevTools() {
    if (this.openingInspector) throw Error("Inspector opening");
    if (!(await this.devtoolsActive())) return;
    const { session, targetId } = this.inspector!;
    await session.send("Target.closeTarget", { targetId });
    while (await this.devtoolsActive()) {
      if (this.closing) throw Error("Inspector close unconfirmed");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private async metrics() {
    const { frameTree } = await this.input.send("Page.getFrameTree");
    const { executionContextId } = await this.input.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "areal-window-metrics",
    });
    const { result } = await this.input.send("Runtime.evaluate", {
      expression: "[innerWidth,innerHeight,devicePixelRatio]",
      contextId: executionContextId,
      returnByValue: true,
    });
    const [width, height, deviceScaleFactor] = result.value as number[];
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 1920 ||
      height > 1080 ||
      !(deviceScaleFactor >= 0.5 && deviceScaleFactor <= 4)
    )
      throw Error("Invalid viewport");
    return { width, height, deviceScaleFactor, mobile: false };
  }

  async pixels(
    type: "jpeg" | "png",
    clip?: { x: number; y: number; width: number; height: number },
  ) {
    const { identity, owner } = this.snapshot();
    if (owner !== "human" && !(owner === "agent" && type === "jpeg")) return;
    if (await this.devtoolsActive()) return;
    const valid = () =>
      !this.openingInspector &&
      !this.inspector &&
      this.snapshot().owner === owner &&
      this.snapshot().identity.controlEpoch === identity.controlEpoch;
    return this.track(async () => {
      if (!valid()) return;
      const metrics = await this.metrics();
      // Playwright 的 CSS 像素路径会重写整个设备模拟参数。非默认 DPR 只调整本次截图的缩放。
      const screenshot = async () => {
        const { cssVisualViewport: v } = await this.input.send("Page.getLayoutMetrics");
        const rect = clip ?? { x: 0, y: 0, width: metrics.width, height: metrics.height };
        if (!valid()) throw Error("Stale screenshot");
        const result = await this.input.send("Page.captureScreenshot", {
          format: type,
          ...(type === "jpeg" ? { quality: 70 } : {}),
          clip: {
            ...rect,
            x: rect.x + v.pageX,
            y: rect.y + v.pageY,
            scale: 1 / metrics.deviceScaleFactor,
          },
          captureBeyondViewport: false,
        });
        return Buffer.from(result.data, "base64");
      };
      const page =
        metrics.deviceScaleFactor !== 1
          ? new Proxy(this.page, {
              get: (target, key) => (key === "screenshot" ? screenshot : Reflect.get(target, key)),
            })
          : this.page;
      return guardedCapture(page, type, valid, clip);
    });
  }

  async submitSearch(frameId: string, backendNodeId: number, valid: () => void) {
    const { input, page } = this;
    let nativeGet = false;
    const requested = (event: { frameId: string; reason: string }) => {
      if (event.frameId === frameId) nativeGet = event.reason === "formSubmissionGet";
    };
    await input.send("Page.enable");
    input.on("Page.frameRequestedNavigation", requested);
    try {
      await input.send("DOM.focus", { backendNodeId });
      valid();
      if (this.snapshot().owner !== "agent") throw Error("FORBIDDEN");
      const [response] = await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 6000 }),
        this.dispatchInput(async () => {
          valid();
          await page.keyboard.press("Enter");
        }),
      ]);
      if (
        !nativeGet ||
        !response ||
        response.request().method() !== "GET" ||
        response.request().redirectedFrom() ||
        this.snapshot().owner !== "agent"
      )
        throw Error("FORBIDDEN");
      return response;
    } finally {
      input.off("Page.frameRequestedNavigation", requested);
    }
  }

  async refPoint(backendNodeId: number) {
    const { quads } = await this.input.send("DOM.getContentQuads", { backendNodeId });
    const { node } = await this.input.send("DOM.describeNode", { backendNodeId });
    const attrs = node.attributes ?? [];
    const href = attrs.findIndex((key, i) => i % 2 === 0 && key === "href");
    let destination: string | undefined;
    if (node.nodeName === "A") {
      if (href < 0) throw Error("target_unavailable");
      const url = new URL(attrs[href + 1], this.page.url());
      if (
        !isAllowedBrowserUrl(url.href) ||
        url.username ||
        url.password ||
        !["http:", "https:"].includes(url.protocol)
      )
        throw Error("target_unavailable");
      destination = url.href;
    }
    for (const quad of quads.slice(0, 64)) {
      // 换行链接的包围盒中心可能落在行间。只使用实际可见且仍命中原节点的片段。
      const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
      const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
      const hit = await this.buttonAt(x, y, true).catch(() => undefined);
      if (hit?.backendNodeId === backendNodeId) return { x, y, hit, destination };
    }
    throw Error("target_unavailable");
  }

  async buttonAt(x: number, y: number, links = false) {
    const before = this.snapshot();
    const { frameTree } = await this.input.send("Page.getFrameTree");
    const { nodes } = await this.input.send("Accessibility.getFullAXTree");
    const point = await this.documentPoint(x, y);
    const hit = await this.hit(point.x, point.y);
    const buttons = buttonOrder(nodes, frameTree.frame.id, links);
    if (
      before.owner !== "agent" ||
      !buttons.includes(hit.backendNodeId) ||
      !this.control.validateCallback(before.identity).ok
    )
      throw Error("Unavailable button");
    return hit;
  }

  async documentPoint(x: number, y: number) {
    // Chromium 命中测试使用文档坐标，输入和 BoxModel 使用视口 CSS 坐标。
    const { cssVisualViewport: viewport } = await this.input.send("Page.getLayoutMetrics");
    return { x: Math.round(x + viewport.pageX), y: Math.round(y + viewport.pageY) };
  }

  async hit(x: number, y: number) {
    const { backendNodeId } = await this.input.send("DOM.getNodeForLocation", { x, y });
    const { model } = await this.input.send("DOM.getBoxModel", { backendNodeId });
    const xs = model.border.filter((_, i) => i % 2 === 0),
      ys = model.border.filter((_, i) => i % 2);
    const left = Math.floor(Math.min(...xs)),
      top = Math.floor(Math.min(...ys));
    return {
      backendNodeId,
      rect: {
        x: left,
        y: top,
        width: Math.ceil(Math.max(...xs)) - left,
        height: Math.ceil(Math.max(...ys)) - top,
      },
    };
  }

  userTakeover() {
    return this.handover("human");
  }
  returnControlToAgent() {
    return this.handover("agent");
  }

  private handover(target: "agent" | "human") {
    if (this.transfer?.target === target) return this.transfer.promise;
    if (this.closing || this.transfer) return Promise.reject(new Error("Control unavailable"));
    if (this.snapshot().owner === target) return Promise.resolve(this.control.identity());
    const token = this.control.beginTransfer(target);
    this.actions.clear();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Control drain timed out")), 2000);
    });
    const drain = async () => {
      if (target === "agent") {
        await this.blockHuman();
      }
      await this.releaseMouse();
      if (this.closing || this.pending.size || this.mouseDown)
        throw new Error("Incomplete input drain");
      this.control.verifyTransfer(token);
      if (target === "human") {
        const context = this.page.context();
        const cover = covers.get(context);
        if (cover) {
          await cover.close();
          covers.delete(context);
          this.control.verifyTransfer(token);
        }
        if (this.headed) await this.windowState("normal");
        this.control.verifyTransfer(token);
        await this.page.bringToFront();
        this.control.verifyTransfer(token);
        if (this.headed) {
          if (await this.devtoolsActive()) throw Error("Inspector active");
          this.control.verifyTransfer(token);
          await this.input.send("Input.setIgnoreInputEvents", { ignore: false });
        }
      }
      return this.control.commitTransfer(token);
    };
    const promise = Promise.race([drain(), timeout])
      .catch((error) => {
        this.invalidate("timeout");
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        this.transfer = undefined;
      });
    this.transfer = { target, promise };
    return promise;
  }

  async beginDrag(pointerId: string, origin: ViewportPoint) {
    if (this.mouseDown || this.releasing || this.dragToken)
      throw new Error("A drag is already active");
    const check = this.control.beginDrag(pointerId, { ...origin });
    if (!check.ok) return check;
    const token = Symbol();
    const gesture: ModeBDragGesture = { pointerId, identity: check.identity };
    this.dragToken = token;
    this.dragGesture = gesture;
    return this.track(async () => {
      try {
        await this.dispatchInput(() => this.page.mouse.move(origin.x, origin.y));
        const current = this.control.validateDrag(gesture);
        if (!current.ok) return current;
        if (this.dragToken !== token) throw new Error("Drag was released before pointer down");
        this.mouseDown = true;
        await this.dispatchInput(() => this.page.mouse.down());
        const after = this.control.validateDrag(gesture);
        return after.ok ? { ...after, gesture } : after;
      } catch (error) {
        this.invalidate("close");
        throw error;
      }
    });
  }

  async moveDrag(point: ViewportPoint, gesture?: ModeBDragGesture) {
    const active = gesture ?? this.dragGesture;
    if (!active) {
      return { ok: false, code: "control_epoch_stale", reason: "No active drag gesture" } as const;
    }
    const check = this.control.validateDrag(active);
    if (!check.ok) return check;
    if (!this.mouseDown) throw new Error("No active pointer down");
    return this.track(async () => {
      await this.dispatchInput(() => this.page.mouse.move(point.x, point.y));
      return this.control.validateDrag(active);
    });
  }

  async endDrag(gesture?: ModeBDragGesture): Promise<ModeBDecision> {
    const check = this.control.validateDrag(gesture);
    if (!check.ok) return check;
    this.control.endDrag(gesture);
    await this.releaseMouse();
    return this.control.validateCallback(check.identity);
  }

  async onWindowFocusLost() {
    if (!this.control.onWindowFocusLost()) return false;
    await this.releaseMouse();
    return true;
  }

  private releaseMouse() {
    this.dragToken = undefined;
    this.dragGesture = undefined;
    if (!this.releasing) {
      this.releasing = Promise.all(this.pending)
        .then(async () => {
          if (!this.mouseDown) return;
          await this.dispatchInput(() => this.page.mouse.up());
          this.mouseDown = false;
        })
        .catch((error) => {
          this.invalidate(this.transfer ? "timeout" : "close");
          throw error;
        })
        .finally(() => {
          this.releasing = undefined;
        });
    }
    return this.releasing;
  }

  closePage(reason: "close" | "host_change" | "revoke" = "close") {
    this.invalidate(reason);
    return this.closing!;
  }
}
