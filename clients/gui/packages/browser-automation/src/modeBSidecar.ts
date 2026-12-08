import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Browser, Page } from "playwright-core";
import { logger } from "./logger.js";
import {
  ModeBBrowserControlPlane,
  type ModeBDecision,
  type ModeBDragGesture,
} from "./modeBControl.js";
import { isAllowedBrowserUrl } from "./upstream/browser/browserCommandState.js";

type ViewportPoint = { x: number; y: number };

export type ModeBSidecarAction =
  | ({ kind: "click" } & ViewportPoint)
  | { kind: "readText"; selector: string; grantId: string };

type Rejection = Extract<ModeBDecision, { ok: false }>;
type Receipt = Extract<ModeBDecision, { ok: true }>;

export class ModeBSidecar {
  private readonly control = new ModeBBrowserControlPlane(randomUUID());
  private readonly actions = new Map<
    string,
    { action: ModeBSidecarAction; controlPlanId: string }
  >();
  private closing?: Promise<{ revokedGrants: string[] }>;
  private dragToken?: symbol;
  private dragGesture?: ModeBDragGesture;
  private mouseDown = false;

  private constructor(
    private readonly browser: Browser,
    private readonly page: Page,
    readonly browserPid: number,
  ) {
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      this.control.advancePageGeneration();
      void this.releaseMouse().catch(() => this.onBrowserLost());
    });
    page.once("close", () => this.onBrowserLost());
    page.once("crash", () => this.onBrowserLost());
    browser.once("disconnected", () => this.onBrowserLost());
  }

  static async launch(options: { url?: string; executablePath?: string; headless?: boolean } = {}) {
    if (options.url && !isAllowedBrowserUrl(options.url))
      throw new Error("Unsupported browser URL");
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      chromiumSandbox: true,
      headless: options.headless ?? false,
      executablePath: options.executablePath,
      channel:
        options.executablePath || existsSync(chromium.executablePath()) ? "chromium" : "chrome",
    });
    let ready = false;
    try {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      await session.detach();
      const pid = processInfo.find((entry) => entry.type === "browser")?.id;
      if (!pid) throw new Error("Chromium did not report its browser PID");
      const context = await browser.newContext({ acceptDownloads: false });
      const page = await context.newPage();
      const sidecar = new ModeBSidecar(browser, page, pid);
      if (options.url) await page.goto(options.url, { waitUntil: "load", timeout: 15_000 });
      ready = true;
      return sidecar;
    } finally {
      if (!ready) await browser.close();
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
    if (action.kind === "click") {
      if (this.dragToken) throw new Error("Finish the active drag before clicking");
      await this.page.mouse.click(action.x, action.y);
      return check;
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
  }

  async captureFrame(
    type: "jpeg" | "png" = "jpeg",
  ): Promise<(Receipt & { buffer: Buffer }) | Rejection> {
    const check = this.control.validateCallback(this.control.identity());
    if (!check.ok) return check;
    const buffer = await this.page.screenshot({
      type,
      ...(type === "jpeg" ? { quality: 70 } : {}),
    });
    const afterCapture = this.control.validateCallback(check.identity);
    return afterCapture.ok ? { ...afterCapture, buffer } : afterCapture;
  }

  async userTakeover() {
    const identity = this.control.userTakeover();
    await this.releaseMouse();
    if (this.control.snapshot().owner === "human") await this.page.bringToFront();
    return identity;
  }

  returnControlToAgent() {
    return this.control.snapshot().owner === "human"
      ? this.control.returnControlToAgent()
      : this.control.identity();
  }

  async beginDrag(pointerId: string, origin: ViewportPoint) {
    if (this.dragToken) throw new Error("A drag is already active");
    const check = this.control.beginDrag(pointerId, { ...origin });
    if (!check.ok) return check;
    const token = Symbol();
    const gesture: ModeBDragGesture = { pointerId, identity: check.identity };
    this.dragToken = token;
    this.dragGesture = gesture;
    try {
      await this.page.mouse.move(origin.x, origin.y);
      const current = this.control.validateDrag(gesture);
      if (!current.ok) return current;
      if (this.dragToken !== token) throw new Error("Drag was released before pointer down");
      this.mouseDown = true;
      await this.page.mouse.down();
      return { ...check, gesture };
    } catch (error) {
      if (this.dragToken === token) await this.endDrag(gesture);
      throw error;
    }
  }

  async moveDrag(point: ViewportPoint, gesture?: ModeBDragGesture) {
    const active = gesture ?? this.dragGesture;
    if (!active) {
      return { ok: false, code: "control_epoch_stale", reason: "No active drag gesture" } as const;
    }
    const check = this.control.validateDrag(active);
    if (!check.ok) return check;
    if (!this.mouseDown) throw new Error("No active pointer down");
    await this.page.mouse.move(point.x, point.y);
    return check;
  }

  async endDrag(gesture?: ModeBDragGesture): Promise<ModeBDecision> {
    if (gesture) {
      const check = this.control.endDrag(gesture);
      if (!check.ok) return check;
      await this.releaseMouse();
      return check;
    }
    const result = this.control.endDrag();
    await this.releaseMouse();
    return result;
  }

  async onWindowFocusLost() {
    if (!this.control.onWindowFocusLost()) return false;
    await this.releaseMouse();
    return true;
  }

  private async releaseMouse() {
    this.dragToken = undefined;
    this.dragGesture = undefined;
    if (!this.mouseDown) return;
    this.mouseDown = false;
    try {
      await this.page.mouse.up();
    } catch (error) {
      // 无法确认按键已释放时关闭本实例，避免带着未知指针状态交还控制权。
      await this.closePage();
      throw error;
    }
  }

  closePage() {
    if (!this.closing) {
      const receipt = this.control.closePage();
      this.actions.clear();
      this.dragToken = undefined;
      this.dragGesture = undefined;
      this.mouseDown = false;
      this.closing = this.browser.close().then(() => receipt);
    }
    return this.closing;
  }

  private onBrowserLost() {
    void this.closePage().catch((error: unknown) => logger.debug("Sidecar close failed", error));
  }
}
