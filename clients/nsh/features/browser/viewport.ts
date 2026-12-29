import { downloadAttachment } from "../../shared/attachmentDownloads";
import { SessionBridge } from "areal-nsh-native";
import type {
  BrowserAck,
  BrowserDesktopInput,
  BrowserFrameHeader,
  BrowserInvalidated,
  BrowserNavigation,
  BrowserPage,
  BrowserRect,
  BrowserRuntimeStatus,
  BrowserSessionSubscribeResult as Subscription,
  BrowserState,
  BrowserTarget,
  BrowserUpdated,
  BrowserViewport,
  RemoteAttachmentReadResult,
} from "../../../gui/packages/client/generated/host-protocol";

const pagePrefix = "areal:nsh:browser:page:";
type PageStorage = Pick<typeof import("nsh").Storage, "getItem" | "setItem" | "removeItem" | "keys">;
type Fields = Record<string, unknown>;
export type Request = <T>(method: string, params: Fields, commandId?: string) => Promise<T>;
type Ack = BrowserAck & {
  method?: string;
  op?: string;
  pages?: BrowserPage[];
  captureId?: string;
  selectionId?: string;
  mediaRef?: string;
  mime?: string;
  width?: number;
  height?: number;
  viewport?: BrowserViewport;
  rect?: BrowserRect;
};
export type Size = { width: number; height: number };

export const JPEG_MAX_FPS = 10;
export const JPEG_DEFAULT_FPS = 5;
export const JPEG_MAX_PAYLOAD_BYTES = 524288;
export const JPEG_MAX_PACKET_BYTES = 526340;
export const JPEG_MAX_WIDTH = 1920;
export const JPEG_MAX_HEIGHT = 1080;

export const HYBRID_MAX_FPS = 60;
export const HYBRID_MAX_PAYLOAD_BYTES = 8388608;
export const HYBRID_MAX_PACKET_BYTES = 8390660;
export const HYBRID_MAX_WIDTH = 3840;
export const HYBRID_MAX_HEIGHT = 2160;
export const HYBRID_CSS_MAX_WIDTH = 1920;
export const HYBRID_CSS_MAX_HEIGHT = 1080;

export const viewport = { width: 800, height: 600, scale: 1 };

export function fit(box: Size, frame: Size) {
  if (
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    box.width <= 0 ||
    box.height <= 0 ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

/**
 * 将容器内点击坐标扣除 letterbox 留白后换算为帧头声明的 CSS viewport 坐标。
 * 严禁直接把原始屏幕像素或 2x Retina 像素发给 Host。
 */
export function point(box: Size, frame: Size, x: number, y: number, cssViewport?: Size) {
  const targetViewport = cssViewport ?? viewport;
  if (
    ![
      box.width,
      box.height,
      frame.width,
      frame.height,
      targetViewport.width,
      targetViewport.height,
      x,
      y,
    ].every((n) => Number.isFinite(n)) ||
    box.width <= 0 ||
    box.height <= 0 ||
    frame.width <= 0 ||
    frame.height <= 0 ||
    targetViewport.width <= 0 ||
    targetViewport.height <= 0
  ) {
    return undefined;
  }
  const b = fit(box, frame);
  if (b.width <= 0 || b.height <= 0) return undefined;
  const u = (x - b.left) / b.width;
  const v = (y - b.top) / b.height;
  if (u >= 0 && v >= 0 && u < 1 && v < 1) {
    return {
      x: Math.floor(u * targetViewport.width),
      y: Math.floor(v * targetViewport.height),
    };
  }
  return undefined;
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && equal(v, (b as Fields)[k]))
  );
}

function sameSession(a: BrowserPage | undefined, b: BrowserPage | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.sessionId === b.sessionId &&
    a.providerGeneration === b.providerGeneration &&
    equal(a.target, b.target)
  );
}

function validCssViewport(value: unknown): value is BrowserViewport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<BrowserViewport>;
  return (
    Number.isInteger(v.width) &&
    Number(v.width) >= 1 &&
    Number(v.width) <= HYBRID_CSS_MAX_WIDTH &&
    Number.isInteger(v.height) &&
    Number(v.height) >= 1 &&
    Number(v.height) <= HYBRID_CSS_MAX_HEIGHT &&
    (v.scale === 1 || v.scale === 2)
  );
}

function isReleaseInput(event: BrowserDesktopInput): boolean {
  return (
    (event.kind === "mouse" && event.action === "mouseReleased") ||
    (event.kind === "key" && event.action === "keyUp")
  );
}

function releaseInputKey(event: BrowserDesktopInput): string | undefined {
  if (event.kind === "mouse" && event.action === "mouseReleased") {
    return `mouse:${event.button}`;
  }
  if (event.kind === "key" && event.action === "keyUp") {
    return `key:${event.code || event.key}`;
  }
  return undefined;
}

function isDefinitePreDispatchOrRejectedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    const msg = String(error);
    return (
      msg.includes("Permission required") ||
      msg.includes("Interactive browser input unavailable") ||
      msg.includes("Previous browser command outcome unknown")
    );
  }
  const rec = error as Record<string, unknown>;
  if (rec.submissionUnknown === false) return true;
  if (rec.rpcError === true && rec.submissionUnknown !== true) {
    const code = typeof rec.code === "string" ? rec.code : "";
    if (
      code &&
      code !== "SUBMISSION_UNKNOWN" &&
      code !== "CORE_UNAVAILABLE" &&
      code !== "HOST_TIMEOUT"
    ) {
      return true;
    }
  }
  return false;
}

function pageCode(error: unknown) {
  return (error as { code?: string } | null)?.code ?? (error instanceof Error ? error.message : error);
}

export function deadPage(error: unknown) {
  const code = pageCode(error);
  return code === "FORBIDDEN" || code === "PROVIDER_LOST" || code === "SESSION_NOT_FOUND" || code === "STALE_GENERATION" ||
    code === "BROWSER_UNAVAILABLE" || code === "Browser unavailable" || code === "NOT_FOUND";
}

function isRuntimeLossError(error: unknown): boolean {
  const msg = String(error);
  return (
    msg.includes("PROVIDER_LOST") ||
    msg.includes("BROWSER_DEPENDENCY_MISSING") ||
    msg.includes("STALE_GENERATION")
  );
}

/** 明确区分 Native 工具结构化 outcome_unknown 与 Host Chromium 未知提交（均严禁自动重放）。 */
export type BrowserUnknownClassification =
  | { kind: "nativeStructuredOutcomeUnknown"; replayAllowed: false }
  | { kind: "chromiumSubmissionUnknown"; commandId?: string; replayAllowed: false }
  | { kind: "definite"; replayAllowed: false };

export function classifyBrowserUnknown(payload: unknown): BrowserUnknownClassification {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    const sc =
      rec.structuredContent &&
      typeof rec.structuredContent === "object" &&
      !Array.isArray(rec.structuredContent)
        ? (rec.structuredContent as Record<string, unknown>)
        : undefined;
    if (sc?.code === "outcome_unknown") {
      return { kind: "nativeStructuredOutcomeUnknown", replayAllowed: false };
    }
    if (
      rec.submissionUnknown === true ||
      rec.admissionState === "unknown" ||
      rec.admissionState === "pending"
    ) {
      return {
        kind: "chromiumSubmissionUnknown",
        commandId: typeof rec.commandId === "string" ? rec.commandId : undefined,
        replayAllowed: false,
      };
    }
  }
  return { kind: "definite", replayAllowed: false };
}

export type BrowserViewportIdentity = {
  connectionId?: string;
  principal?: string;
  gatewayGeneration?: string;
};

export type PendingBrowserCommand = {
  commandId: string;
  method: string;
  op?: string;
  kind: "chromiumSubmissionUnknown";
  /** `inFlight` 表示已持久化身份且正在途；断连/超时/pending/核对失败即晋升为未决 `unknown`。 */
  state?: "inFlight" | "unknown";
  principal?: string;
  gatewayGeneration?: string;
  target: BrowserTarget;
  expectedFence?: BrowserState["fence"];
  wasTabChange?: boolean;
  wasControlChange?: boolean;
  expectedOwner?: BrowserState["owner"];
  expectedPageIdArg?: string;
};

function isUnsettledUnknown(cmd: PendingBrowserCommand | undefined): cmd is PendingBrowserCommand {
  return Boolean(cmd && cmd.state !== "inFlight");
}

export type Picture = Size & {
  src: string;
  captureId?: string;
  selectionId?: string;
  rect?: BrowserRect;
  viewport?: BrowserViewport;
  codec?: "jpeg" | "png";
  seq?: number;
  ptsMs?: number;
};

export type Preview = {
  state?: BrowserState;
  pages: BrowserPage[];
  picture?: Picture;
  navigation?: BrowserNavigation;
  pendingCommand?: PendingBrowserCommand;
  error?: string;
};

type QueuedInput = {
  generation: number;
  fence: BrowserState["fence"];
  event: BrowserDesktopInput;
  onSettled?: (acked: boolean) => void;
};

type FailedPage = { page: BrowserPage; fence?: BrowserState["fence"] };

type WriteExpectation = {
  expectedFence?: BrowserState["fence"];
  wasTabChange?: boolean;
  wasControlChange?: boolean;
  expectedOwner?: BrowserState["owner"];
  expectedPageIdArg?: string;
};

export class Viewport {
  private resume?: { page: BrowserPage; fromStorage: boolean };
  private failedPage?: FailedPage;
  private pageStorage?: PageStorage;
  private readonly pageKeys?: { owner: string; generation: string; target: string };
  private sub?: Subscription;
  private revision = 0;
  private seq = 0;
  private decoding = false;
  private queued?: Uint8Array;
  private changing = false;
  private flushingControl = false;
  private switchingTab = false;
  private visible = false;
  private snapshot: Preview;
  private lastCssViewport?: BrowserViewport;
  private inputGeneration = 0;
  private readonly inputQueue: QueuedInput[] = [];
  private drainingInput = false;
  private uncertainRelease?: { commandId: string; input: QueuedInput };
  private inputFailures = 0;
  private inFlightInputPromise?: Promise<void>;
  private lastDroppedInputs = 0;
  onChange?: (view: Preview) => void;
  onRuntimeRefreshNeeded?: () => void;

  constructor(
    readonly target: BrowserTarget,
    private request: Request,
    private decode = SessionBridge.browserFrame,
    resume?: Pick<Preview, "state" | "pages"> & { pendingCommand?: PendingBrowserCommand },
    readonly runtimeAvailable = false,
    readonly interactive = false,
    readonly identity?: BrowserViewportIdentity,
    readonly supportsRecoveryAction = false,
    resumePage?: BrowserPage,
  ) {
    if (resumePage) this.resume = { page: resumePage, fromStorage: false };
    if (interactive && identity?.principal && identity.gatewayGeneration) {
      const owner = pagePrefix + JSON.stringify(identity.principal) + ":";
      const generation = owner + JSON.stringify(identity.gatewayGeneration) + ":";
      this.pageKeys = { owner, generation, target: generation + JSON.stringify([target.projectId, target.threadId]) };
    }
    this.snapshot = {
      ...(resume ?? { pages: [] }),
      pages: resume?.pages ? [...resume.pages] : [],
      ...(resume?.pendingCommand
        ? { pendingCommand: { ...resume.pendingCommand, state: "unknown" } }
        : {}),
    };
  }

  get hasSubscriptionTarget(): boolean {
    return Boolean(this.view.state || (this.resume && !isUnsettledUnknown(this.view.pendingCommand)));
  }

  get hasActiveSubscription(): boolean {
    return Boolean(this.sub);
  }

  get queuedInputCount(): number {
    return this.inputQueue.length;
  }

  get droppedInputCount(): number {
    return this.lastDroppedInputs;
  }

  async runtime(action: "status" | "install" | "import" | "cancel" | "prune", params: Fields = {}) {
    if (!this.runtimeAvailable) throw Error("Runtime management unavailable");
    const status = await this.request<BrowserRuntimeStatus>(
      "browser.runtime." + action,
      action === "status" ? {} : { ...params, userIntent: true },
      action === "status" ? undefined : crypto.randomUUID(),
    );
    if (
      !["missing", "installing", "verified", "starting", "ready", "draining"].includes(
        status.phase,
      ) ||
      typeof status.canManage !== "boolean" ||
      !Array.isArray(status.installedVersions)
    )
      throw Error("Invalid runtime status");
    return status;
  }

  get view() {
    return this.snapshot;
  }

  private set(patch: Partial<Preview>) {
    const old = this.view.picture;
    this.snapshot = { ...this.view, ...patch };
    if (old && old.src !== this.view.picture?.src) URL.revokeObjectURL(old.src);
    this.onChange?.(this.snapshot);
  }

  private clear() {
    this.queued = undefined;
    this.set({ picture: undefined });
  }

  /** 硬清队列并递增代际：仅用于 fence 变更、控制权变更、切页、关闭或断连，绝不跨页释放。 */
  clearInputQueue(): number {
    const dropped = this.inputQueue.length;
    this.inputGeneration++;
    this.uncertainRelease = undefined;
    const removed = this.inputQueue.splice(0, this.inputQueue.length);
    for (const item of removed) item.onSettled?.(false);
    this.lastDroppedInputs += dropped;
    return dropped;
  }

  /**
   * 失焦软清队列：丢弃尚未派发的普通移动/按下/滚轮/文本输入，
   * 但完整保留同控制代际下已排队的 `mouseReleased` / `keyUp` 释放事件，确保重复失焦幂等且 Chromium 不卡键。
   */
  clearNonReleaseInputs(): number {
    let dropped = 0;
    const kept: QueuedInput[] = [];
    for (const item of this.inputQueue) {
      if (isReleaseInput(item.event)) {
        kept.push(item);
      } else {
        dropped += 1;
        item.onSettled?.(false);
      }
    }
    this.inputQueue.length = 0;
    this.inputQueue.push(...kept);
    this.lastDroppedInputs += dropped;
    return dropped;
  }

  /**
   * 控制权交接或关闭前：同步丢弃非释放输入，保留并排空旧 fence 上已排队的 `mouseReleased`/`keyUp` 直到 Host ACK（有界超时），
   * 防止控制权切换前误清释放事件导致远端 Chromium 长期卡键。
   */
  async flushReleasesBeforeControlChange(timeoutMs = 300): Promise<{ drained: boolean }> {
    const gen = this.inputGeneration;
    const rev = this.revision;
    const failures = this.inputFailures;
    this.clearNonReleaseInputs();
    if (!this.visible || isUnsettledUnknown(this.view.pendingCommand)) return { drained: false };
    if (this.inputQueue.length) void this.drainInput();
    const pending = this.inFlightInputPromise;
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const finished = await Promise.race([
          pending.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          }),
        ]);
        if (!finished) return { drained: false };
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      drained: this.visible && gen === this.inputGeneration && rev === this.revision &&
        failures === this.inputFailures && !this.drainingInput && !this.inputQueue.length &&
        !this.view.pendingCommand,
    };
  }

  /** 断连时仅清运行时订阅与画布，绝不丢弃未决 UNKNOWN 原 commandId 以便重连后核对。 */
  disconnect() {
    this.resume = undefined;
    this.visible = false;
    this.revision++;
    // 断连时保留释放事件和它们的回调，供恢复后的旧 fence 对账，避免控制权切换前丢失 keyUp/mouseReleased。
    this.clearNonReleaseInputs();
    this.sub = undefined;
    this.lastCssViewport = undefined;
    this.clear();
    const pending = this.snapshot.pendingCommand
      ? { ...this.snapshot.pendingCommand, state: "unknown" as const }
      : undefined;
    this.set({
      state: undefined,
      pages: [],
      navigation: undefined,
      ...(pending ? { pendingCommand: pending } : {}),
      error: "Browser disconnected",
    });
  }

  /** Host 要求重启（recoveryAction=restartHost）时同时清画面、订阅与陈旧页面态，保留未决 UNKNOWN。 */
  async clearForHostRestart() {
    this.resume = undefined;
    this.visible = false;
    this.revision++;
    this.clearInputQueue();
    const old = this.sub;
    this.sub = undefined;
    this.lastCssViewport = undefined;
    this.clear();
    this.set({
      state: undefined,
      pages: [],
      navigation: undefined,
    });
    if (!this.failedPage) await this.forgetPage();
    if (old) await this.unsubscribe(old.subscriptionId);
  }

  private publish(state: BrowserState, navigation?: BrowserNavigation, pages?: BrowserPage[]) {
    const prev = this.view.state;
    if (prev && sameSession(prev.fence.page, state.fence.page) && state.revision < prev.revision) {
      return;
    }
    const fenceChanged = !equal(prev?.fence, state.fence);
    const ownerChanged = prev?.owner !== state.owner;
    if (fenceChanged || ownerChanged || state.phase !== "ready") {
      this.clearInputQueue();
    }
    const frozen = this.view.picture?.captureId && state.phase === "draining";
    if ((!frozen && state.phase !== "ready") || fenceChanged) this.clear();
    if (this.sub) this.sub.state = state;
    if (state.cleanupConfirmed || state.phase === "failed" || state.phase === "closed") {
      const failed = !state.cleanupConfirmed && state.phase === "failed";
      void this.discardPage(state.fence.page, failed, failed ? state.fence : undefined)
        .catch(() => this.set({ error: "Could not clear browser page" }));
    } else {
      this.set({
        state,
        ...(pages ? { pages } : {}),
        ...(navigation
          ? { navigation }
          : fenceChanged
            ? { navigation: undefined }
            : {}),
      });
    }
    if (state.phase === "failed" || (!frozen && state.phase === "draining")) {
      this.onRuntimeRefreshNeeded?.();
    }
  }

  event(e: BrowserUpdated | BrowserInvalidated) {
    const s = this.sub;
    if (!s || e.subscriptionId !== s.subscriptionId) return;
    // 切换标签的通知可能先于回执。清屏后由带完整标签表的回执建立新订阅。
    if (
      this.switchingTab &&
      e.event === "browser.updated" &&
      !equal(e.state.fence.page, s.state.fence.page)
    ) {
      this.clearInputQueue();
      this.clear();
      return;
    }
    if (e.event === "browser.invalidated") {
      if (e.reason === "crash" || e.reason === "closed") {
        void this.discardPage(s.state.fence.page, e.reason === "crash").catch(() => this.set({ error: "Could not clear browser page" }));
        this.onRuntimeRefreshNeeded?.();
        return;
      }
      this.clearInputQueue();
      this.onRuntimeRefreshNeeded?.();
      this.restart();
      return;
    }
    if (
      e.sequence !== s.sequence + 1 ||
      !equal(e.state.fence.page, s.state.fence.page)
    ) {
      this.clearInputQueue();
      this.restart();
      return;
    }
    s.sequence = e.sequence;
    this.publish(e.state, e.navigation, e.pages);
  }

  private restart() {
    void this.show().catch((err) => {
      if (!deadPage(err)) this.set({ error: "Preview unavailable" });
      if (isRuntimeLossError(err) || this.runtimeAvailable) {
        this.onRuntimeRefreshNeeded?.();
      }
    });
  }

  private unsubscribe(id: string) {
    return this.request("subscription.close", { subscriptionId: id });
  }

  async hide() {
    this.visible = false;
    this.revision++;
    this.clearInputQueue();
    const old = this.sub;
    this.sub = undefined;
    this.clear();
    if (old) await this.unsubscribe(old.subscriptionId);
  }

  private async forgetPage() {
    if (this.pageKeys) await this.pageStorage?.removeItem(this.pageKeys.target);
  }

  private async rememberPage(page: BrowserPage, failed = false) {
    if (!this.pageKeys) return;
    const { target, sessionId, pageId, providerGeneration } = page;
    await this.pageStorage?.setItem(this.pageKeys.target, JSON.stringify({
      identity: this.identity, page: { target, sessionId, pageId, providerGeneration }, ...(failed && { failed }),
    }));
  }

  private async discardPage(page: BrowserPage, failed = false, fence?: BrowserState["fence"]) {
    this.failedPage = failed ? { page, fence } : undefined;
    this.resume = undefined;
    this.revision++;
    this.clearInputQueue();
    const old = this.sub;
    this.sub = undefined;
    this.lastCssViewport = undefined;
    this.queued = undefined;
    const pending = this.view.pendingCommand;
    this.set({
      state: undefined, pages: [], picture: undefined, navigation: undefined, error: undefined,
      ...(pending && this.ownsPending(pending) && pending.method !== "browser.session.open" && equal(pending.expectedFence?.page, page)
        ? { pendingCommand: undefined } : {}),
    });
    if (old) void this.unsubscribe(old.subscriptionId).catch(() => console.warn("Expired browser subscription"));
    if (failed) await this.rememberPage(page, true);
    else await this.forgetPage();
  }

  // 同一身份只保留当前 Host 代际的页面标识，不存 URL、帧或控制权。
  async showExisting(storage: PageStorage) {
    this.pageStorage = storage;
    if (this.hasActiveSubscription || this.view.pendingCommand || this.changing) return;
    if (this.hasSubscriptionTarget) return this.show();
    if (!this.pageKeys || this.failedPage) return;
    const rev = this.revision;
    const { owner, generation, target } = this.pageKeys;
    const keys = await storage.keys();
    if (rev !== this.revision) return;
    for (const key of keys) {
      if (key.startsWith(owner) && !key.startsWith(generation)) await storage.removeItem(key);
    }
    let hint: { identity: BrowserViewportIdentity; page: BrowserPage; failed?: boolean };
    const saved = await storage.getItem(target);
    if (this.revision !== rev) return;
    try {
      hint = JSON.parse(saved ?? "null");
    } catch {
      await this.forgetPage();
      return;
    }
    if (!hint?.page || !equal(hint.identity, this.identity) || !equal(hint.page.target, this.target) ||
        this.revision !== rev || this.view.pendingCommand || this.view.state || this.changing) return;
    if (hint.failed === true) {
      this.failedPage = { page: hint.page };
      return;
    }
    this.resume = { page: hint.page, fromStorage: true };
    await this.show();
  }

  async show(maxFps?: number) {
    const hybrid = this.interactive;
    const requestedFps = maxFps ?? (hybrid ? HYBRID_MAX_FPS : JPEG_DEFAULT_FPS);
    const maxAllowedFps = hybrid ? HYBRID_MAX_FPS : JPEG_MAX_FPS;
    if (!Number.isInteger(requestedFps) || requestedFps < 1 || requestedFps > maxAllowedFps) {
      throw Error("Invalid frame rate");
    }
    const rev = this.revision + 1;
    await this.hide();
    if (rev !== this.revision) return;
    this.visible = true;
    // 页面标识只用于重新申请订阅，核权通过且回执匹配前不向视图发布任何旧状态。
    // 先按原命令核对回执，避免新订阅的 revision 使旧回执失效。
    const resuming = !this.view.state;
    const page = this.view.state?.fence.page ??
      (isUnsettledUnknown(this.view.pendingCommand) ? undefined : this.resume?.page);
    if (!page || !equal(page.target, this.target)) return;
    const expectedCodec = hybrid ? "hybrid" : "jpeg";
    const expectedMaxBytes = hybrid ? HYBRID_MAX_PAYLOAD_BYTES : JPEG_MAX_PAYLOAD_BYTES;
    let s: Subscription;
    try {
      s = await this.request<Subscription>("browser.session.subscribe", {
        page,
        frames: true,
        maxFps: requestedFps,
        codec: expectedCodec,
      });
    } catch (error) {
      const code = pageCode(error);
      if (rev === this.revision && (code === "PROVIDER_LOST" || (!resuming && deadPage(error))))
        await this.discardPage(page, code === "PROVIDER_LOST");
      if (resuming && rev === this.revision &&
          (deadPage(error) || (code !== "CONTROL_BUSY" && isDefinitePreDispatchOrRejectedError(error)))) {
        const fromStorage = this.resume?.fromStorage;
        this.resume = undefined;
        if (fromStorage) {
          await this.forgetPage();
          return;
        }
      }
      throw error;
    }
    if (
      rev !== this.revision ||
      !s?.stream?.streamId ||
      s.stream.codec !== expectedCodec ||
      s.stream.maxBytes !== expectedMaxBytes ||
      s.stream.maxFps !== requestedFps ||
      !s.subscriptionId ||
      !Number.isSafeInteger(s.sequence) ||
      !equal(s.state?.fence?.page, page) ||
      !Number.isSafeInteger(s.state.revision) ||
      s.state.revision < (this.view.state?.revision ?? 0)
    ) {
      if (resuming && rev === this.revision) this.resume = undefined;
      if (s?.subscriptionId) await this.unsubscribe(s.subscriptionId);
      if (rev === this.revision) throw Error("Invalid browser subscription");
      return;
    }
    this.resume = undefined;
    this.sub = s;
    this.seq = 0;
    if (!resuming) this.set({ error: undefined });
    this.publish(s.state, undefined, s.pages);
    if (s.state.phase === "ready" && !s.state.cleanupConfirmed) await this.rememberPage(page);
  }

  // 读循环只替换最后一帧。解码完成后重验当前订阅，禁止旧结果覆盖冻结画面。
  frame(bytes: Uint8Array) {
    const sub = this.sub;
    if (!sub || this.changing || this.view.picture?.captureId) return;
    const hybrid = sub.stream?.codec === "hybrid";
    const maxPacketBytes = hybrid ? HYBRID_MAX_PACKET_BYTES : JPEG_MAX_PACKET_BYTES;
    if (bytes.length > maxPacketBytes) return;
    if (this.decoding) {
      this.queued = bytes;
      return;
    }
    this.decoding = true;
    void this.decode(bytes, JSON.stringify(sub), this.seq)
      .then((raw) => {
        if (
          !raw ||
          this.sub !== sub ||
          this.changing ||
          this.view.picture?.captureId ||
          sub.state.phase !== "ready"
        )
          return;
        if (raw === "stale") {
          this.restart();
          return;
        }
        const h: BrowserFrameHeader = JSON.parse(raw);
        const maxWidth = hybrid ? HYBRID_MAX_WIDTH : JPEG_MAX_WIDTH;
        const maxHeight = hybrid ? HYBRID_MAX_HEIGHT : JPEG_MAX_HEIGHT;
        const maxPayload = hybrid ? HYBRID_MAX_PAYLOAD_BYTES : JPEG_MAX_PAYLOAD_BYTES;
        const validCodec = hybrid ? h.codec === "jpeg" || h.codec === "png" : h.codec === "jpeg";
        const validViewport = hybrid ? validCssViewport(h.viewport) : h.viewport === undefined;
        if (
          (h.v !== undefined && h.v !== 1) ||
          !validCodec ||
          !validViewport ||
          h.streamId !== sub.stream?.streamId ||
          h.subscriptionId !== sub.subscriptionId ||
          !equal(h.fence, sub.state.fence) ||
          !Number.isSafeInteger(h.seq) ||
          h.seq <= this.seq ||
          !Number.isInteger(h.width) ||
          h.width < 1 ||
          h.width > maxWidth ||
          !Number.isInteger(h.height) ||
          h.height < 1 ||
          h.height > maxHeight ||
          !Number.isInteger(h.payloadBytes) ||
          h.payloadBytes < 1 ||
          h.payloadBytes > maxPayload ||
          h.payloadBytes > bytes.length
        )
          return;
        this.seq = h.seq;
        if (h.viewport) {
          this.lastCssViewport = h.viewport;
        }
        const mime = h.codec === "png" ? "image/png" : "image/jpeg";
        const src = URL.createObjectURL(
          new Blob([bytes.slice(-h.payloadBytes)], { type: mime }),
        );
        this.set({
          ...(this.view.error === "Preview unavailable" ? { error: undefined } : {}),
          picture: {
            src,
            width: h.width,
            height: h.height,
            viewport: h.viewport,
            codec: h.codec,
            seq: h.seq,
            ptsMs: h.ptsMs,
          },
        });
      })
      .catch((error) => {
        if (this.sub !== sub || this.changing || this.view.picture?.captureId) return;
        if (deadPage(error)) {
          void this.discardPage(sub.state.fence.page, pageCode(error) === "PROVIDER_LOST").catch(() => this.set({ error: "Could not clear browser page" }));
          return;
        }
        this.clear();
        this.set({ error: "Preview unavailable" });
        this.onRuntimeRefreshNeeded?.();
      })
      .finally(() => {
        this.decoding = false;
        const next = this.queued;
        this.queued = undefined;
        if (next) this.frame(next);
      });
  }

  private ownsPending(pending: PendingBrowserCommand) {
    return equal(pending.target, this.target) &&
      (!pending.principal || pending.principal === this.identity?.principal) &&
      (!pending.gatewayGeneration || pending.gatewayGeneration === this.identity?.gatewayGeneration);
  }

  private async settleDeadPage(pending: PendingBrowserCommand, ack: Ack) {
    const page = pending.expectedFence?.page;
    if (!page || pending.method === "browser.session.open" || !this.ownsPending(pending) ||
        !equal(page.target, this.target) || ack.commandId !== pending.commandId ||
        this.view.pendingCommand?.commandId !== pending.commandId ||
        (this.view.state && !equal(this.view.state.fence.page, page)) ||
        (ack.state && !equal(ack.state.fence.page, page))) return false;
    if (ack.admissionState === "pending" || ack.error?.code === "CONTROL_BUSY" ||
        (ack.method && ack.method !== pending.method) || (ack.op && ack.op !== pending.op)) return false;
    const failed = ack.error?.code === "PROVIDER_LOST" || ack.state?.phase === "failed";
    // 准入后的拒绝可能只针对导航策略或目标标签，不能据此丢掉仍存活的页面。
    if (!failed && !ack.state?.cleanupConfirmed) return false;
    await this.discardPage(page, failed && !ack.state?.cleanupConfirmed);
    return true;
  }

  private matchesPendingIdentity(pending: PendingBrowserCommand, ack: Ack): boolean {
    if (!ack.state?.fence?.page || !this.ownsPending(pending)) return false;
    const state = ack.state;
    const page = state.fence.page;
    if (!equal(page.target, pending.target)) return false;
    if (pending.method.endsWith(".command")) {
      if (ack.method && ack.method !== pending.method) return false;
      if (pending.op && ack.op && ack.op !== pending.op) return false;
    }
    if (pending.method === "browser.session.open") {
      if (
        this.view.state &&
        (!sameSession(this.view.state.fence.page, page) ||
          state.revision < this.view.state.revision)
      ) {
        return false;
      }
      return true;
    }
    const expectedFence = pending.expectedFence;
    if (expectedFence) {
      if (!sameSession(expectedFence.page, page)) return false;
      if (!pending.wasTabChange && !equal(page, expectedFence.page)) return false;
      if (pending.wasTabChange) {
        if (!ack.pages?.every((p) => sameSession(expectedFence.page, p))) return false;
        if (!state.cleanupConfirmed && !ack.pages.some((p) => equal(p, page))) return false;
        if (pending.op === "selectPage" && pending.expectedPageIdArg && page.pageId !== pending.expectedPageIdArg) {
          return false;
        }
      }
      if (pending.wasControlChange) {
        if (state.fence.controlEpoch <= expectedFence.controlEpoch) return false;
        if (pending.expectedOwner && state.owner !== pending.expectedOwner) return false;
      }
    }
    if (this.view.state) {
      if (!sameSession(this.view.state.fence.page, page)) return false;
      if (state.revision < this.view.state.revision) return false;
    }
    return true;
  }

  /**
   * 仅按原 `commandId` 经 `command.read` 核对未决 UNKNOWN 回执，绝不重放原写请求。
   * 核对前校验仍是同一 pending/session/page/control 代际；任何迟到或跨会话结果绝不覆盖当前页面。
   */
  async checkPendingCommand(): Promise<Ack | null> {
    const pending = this.view.pendingCommand;
    if (!isUnsettledUnknown(pending)) return null;
    const checkRev = this.revision;
    let r: { commandId: string; method: string; browserResult?: Ack };
    try {
      r = await this.request<{ commandId: string; method: string; browserResult?: Ack }>(
        "command.read",
        { commandId: pending.commandId },
      );
    } catch (error) {
      // 查询失败（断连/超时）必须保留原 pendingCommand 与原 commandId，供下次核对。
      throw error;
    }
    if (this.view.pendingCommand?.commandId !== pending.commandId || this.revision !== checkRev) {
      return null;
    }
    if (r.commandId !== pending.commandId || r.method !== pending.method) {
      throw Error("Browser outcome unknown");
    }
    const ack = r.browserResult;
    if (!ack) return null;
    if (ack.commandId && ack.commandId !== pending.commandId) {
      throw Error("Browser outcome unknown");
    }
    if (!this.ownsPending(pending)) throw Error("Browser outcome unknown");
    if (ack.admissionState !== "accepted" && await this.settleDeadPage(pending, ack)) return ack;
    if (this.view.pendingCommand?.commandId !== pending.commandId || this.revision !== checkRev) return null;
    if (ack.admissionState === "accepted" && ack.submissionUnknown === false && ack.state) {
      if (!this.matchesPendingIdentity(pending, ack)) {
        throw Error("Browser outcome unknown");
      }
      // 已受理的释放只能按原 ID 结算，不能在恢复时再次派发。
      const release = this.uncertainRelease;
      if (release?.commandId === pending.commandId && this.inputQueue[0] === release.input) {
        this.uncertainRelease = undefined;
        this.inputQueue.shift();
        release.input.onSettled?.(true);
      }
      const nextPages =
        ack.pages && ack.pages.every((p) => sameSession(ack.state!.fence.page, p))
          ? ack.pages
          : pending.method === "browser.session.open"
            ? [ack.state.fence.page]
            : undefined;
      this.set({
        pendingCommand: undefined,
        error: undefined,
        ...(nextPages ? { pages: nextPages } : {}),
      });
      // 受理回执已给出权威页面或确认清理，不能再退回断连前的页面。
      this.resume = undefined;
      this.publish(ack.state, undefined, nextPages);
      const shouldSubscribe =
        !ack.state.cleanupConfirmed &&
        (pending.method === "browser.session.open" ||
          (this.visible && (pending.wasTabChange || !this.sub)));
      if (shouldSubscribe) {
        await this.show();
      }
      return ack;
    }
    if (
      (ack.admissionState === "rejected" ||
        ack.admissionState === "notFound" ||
        (ack.admissionState as string) === "failed") &&
      ack.submissionUnknown !== true
    ) {
      this.uncertainRelease = undefined;
      this.set({
        pendingCommand: undefined,
        error: ack.error?.code ?? "Browser command rejected",
      });
      // 面板首次绑定时若有未决命令，会跳过 show，此时 visible 仍为 false。
      if (this.resume && (this.visible || (this.revision === 0 && this.onChange))) {
        await this.show();
      }
      return ack;
    }
    return ack;
  }

  private async write(method: string, params: Fields, expectation?: WriteExpectation) {
    if (this.view.pendingCommand) {
      throw Error("Previous browser command outcome unknown; check receipt first");
    }
    const commandId = crypto.randomUUID();
    const op = typeof params.op === "string" ? params.op : undefined;
    const pendingRecord: PendingBrowserCommand = {
      commandId,
      method,
      op,
      kind: "chromiumSubmissionUnknown",
      state: "inFlight",
      principal: this.identity?.principal,
      gatewayGeneration: this.identity?.gatewayGeneration,
      target: this.target,
      ...(expectation ?? {}),
    };
    const unknownRecord: PendingBrowserCommand = { ...pendingRecord, state: "unknown" };
    // 派发前原子持久化原 commandId 身份：此后任意时刻断连、detach 或 admissionState:"pending" 轮询中断都绝不丢失。
    this.set({ pendingCommand: pendingRecord });
    let ack: Ack;
    try {
      ack = await this.request<Ack>(method, params, commandId);
    } catch (e) {
      if (isDefinitePreDispatchOrRejectedError(e) ||
          (deadPage(e) && (e as { submissionUnknown?: boolean }).submissionUnknown !== true)) {
        const page = expectation?.expectedFence?.page;
        if (page && this.snapshot.pendingCommand?.commandId === commandId && equal(this.view.state?.fence.page, page) &&
            deadPage(e)) await this.discardPage(page, pageCode(e) === "PROVIDER_LOST");
        if (this.snapshot.pendingCommand?.commandId === commandId) {
          this.set({ pendingCommand: undefined });
        }
        if (isRuntimeLossError(e)) this.onRuntimeRefreshNeeded?.();
        throw e;
      }
      // 派发后发生断连、超时或未知传输错误：保留原 commandId 并晋升为未决 UNKNOWN，绝不丢失。
      if (this.snapshot.pendingCommand?.commandId === commandId) {
        this.set({ pendingCommand: unknownRecord });
      }
      if (!String(e).includes("Host timeout")) {
        throw e;
      }
      ack = { commandId, admissionState: "pending", submissionUnknown: true };
    }
    if (ack.admissionState === "pending" || ack.submissionUnknown === true) {
      if (this.snapshot.pendingCommand?.commandId === commandId) {
        this.set({ pendingCommand: unknownRecord });
      }
    }
    for (let i = 0; i < 50 && ack.admissionState === "pending"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let r: { commandId: string; method: string; browserResult?: Ack };
      try {
        r = await this.request<{ commandId: string; method: string; browserResult?: Ack }>(
          "command.read",
          { commandId },
        );
      } catch {
        // 首次或中途 command.read 失败时保留原 unknownRecord，绝不丢失原 commandId。
        if (this.snapshot.pendingCommand?.commandId === commandId) {
          this.set({ pendingCommand: unknownRecord });
        }
        throw Error("Browser outcome unknown");
      }
      if (r.commandId !== commandId || r.method !== method) {
        if (this.snapshot.pendingCommand?.commandId === commandId) {
          this.set({ pendingCommand: unknownRecord });
        }
        throw Error("Browser outcome unknown");
      }
      if (r.browserResult) ack = r.browserResult;
    }
    if (
      ack.commandId !== commandId ||
      ack.admissionState !== "accepted" ||
      ack.submissionUnknown !== false ||
      !ack.state ||
      !equal(ack.state.fence.page.target, this.target) ||
      (method.endsWith(".command") && (ack.method !== method || ack.op !== params.op))
    ) {
      const definiteTerminalFailure = await this.settleDeadPage(pendingRecord, ack) || (
        ack.commandId === commandId && ack.submissionUnknown === false &&
        (ack.admissionState === "rejected" || ack.admissionState === "notFound" ||
          (ack.admissionState as string) === "failed")
      );
      // 拒绝回执可能早于 ready 通知到达，先按原控制代际恢复人工选区。
      const blockedPick = method === "browser.select" && params.op === "pick" &&
        ack.commandId === commandId && ack.admissionState === "rejected" && !ack.submissionUnknown &&
        ack.error?.code === "CAPTURE_BLOCKED" && this.snapshot.pendingCommand?.commandId === commandId &&
        ack.state?.phase === "ready" && ack.state.owner === "human" &&
        equal(ack.state.fence, expectation?.expectedFence) && equal(ack.state.fence, this.view.state?.fence);
      if (blockedPick && ack.state) this.publish(ack.state);
      if (definiteTerminalFailure) {
        if (this.snapshot.pendingCommand?.commandId === commandId) {
          this.set({ pendingCommand: undefined });
        }
      } else if (this.snapshot.pendingCommand?.commandId === commandId) {
        this.set({ pendingCommand: unknownRecord });
      }
      if (isRuntimeLossError(ack.error?.code)) {
        this.onRuntimeRefreshNeeded?.();
      }
      throw Object.assign(Error(ack.error?.code ?? "Browser outcome unknown"), {
        code: ack.error?.code, blockedPick,
      });
    }
    if (this.snapshot.pendingCommand?.commandId === commandId) {
      this.set({ pendingCommand: undefined });
    }
    return { ...ack, state: ack.state };
  }

  /**
   * R6b 交互输入队列：仅在协商 `browserInteractiveV1` 后开放；
   * 合并连续 `mouseMoved` 与同修饰键 `wheel`，释放事件对同键/按键去重，任何 fence 变化立即丢弃陈旧事件。
   */
  sendInput(event: BrowserDesktopInput, onSettled?: (acked: boolean) => void): boolean {
    if (!this.interactive || isUnsettledUnknown(this.view.pendingCommand)) {
      onSettled?.(false);
      return false;
    }
    if (this.flushingControl && !isReleaseInput(event)) {
      onSettled?.(false);
      return false;
    }
    const state = this.view.state;
    if (!this.visible || !state || state.phase !== "ready" || this.changing) {
      onSettled?.(false);
      return false;
    }
    if (event.kind !== "resize" && state.owner !== "human") {
      onSettled?.(false);
      return false;
    }
    if (this.view.picture?.captureId) {
      onSettled?.(false);
      return false;
    }

    // 无首帧时布局回调仍会因 pending 状态刷新，避免重复发送已经确认的尺寸。
    if (event.kind === "resize" && this.lastCssViewport?.width === event.width &&
        this.lastCssViewport.height === event.height && !this.drainingInput) {
      onSettled?.(true);
      return true;
    }
    const generation = this.inputGeneration;
    const fence = state.fence;
    const relKey = releaseInputKey(event);
    if (relKey) {
      const existing = this.inputQueue.find(
        (item) =>
          item.generation === generation &&
          equal(item.fence, fence) &&
          releaseInputKey(item.event) === relKey,
      );
      if (existing) {
        const prevCb = existing.onSettled;
        existing.onSettled = (acked) => {
          prevCb?.(acked);
          onSettled?.(acked);
        };
        void this.drainInput();
        return true;
      }
    }

    const last = this.inputQueue.at(-1);
    if (
      last &&
      last.generation === generation &&
      equal(last.fence, fence) &&
      last.event.kind === "mouse" &&
      event.kind === "mouse" &&
      last.event.action === "mouseMoved" &&
      event.action === "mouseMoved"
    ) {
      const replaced = this.inputQueue.pop();
      replaced?.onSettled?.(false);
    } else if (
      last &&
      last.generation === generation &&
      equal(last.fence, fence) &&
      last.event.kind === "wheel" &&
      event.kind === "wheel" &&
      last.event.modifiers === event.modifiers &&
      Math.abs(last.event.deltaX + event.deltaX) <= 10000 &&
      Math.abs(last.event.deltaY + event.deltaY) <= 10000
    ) {
      const prevCb = last.onSettled;
      last.event = {
        ...last.event,
        x: event.x,
        y: event.y,
        deltaX: last.event.deltaX + event.deltaX,
        deltaY: last.event.deltaY + event.deltaY,
      };
      last.onSettled = (acked) => {
        prevCb?.(acked);
        onSettled?.(acked);
      };
      void this.drainInput();
      return true;
    }

    this.inputQueue.push({ generation, fence, event, onSettled });
    void this.drainInput();
    return true;
  }

  private async drainInput() {
    if (this.drainingInput || this.uncertainRelease) return;
    this.drainingInput = true;
    let resolveInFlight: (() => void) | undefined;
    this.inFlightInputPromise = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    try {
      while (this.inputQueue.length > 0) {
        const next = this.inputQueue.shift()!;
        const current = this.view.state;
        if (
          !this.interactive ||
          !this.visible ||
          this.changing ||
          isUnsettledUnknown(this.view.pendingCommand) ||
          next.generation !== this.inputGeneration ||
          !current ||
          current.phase !== "ready" ||
          (next.event.kind !== "resize" && current.owner !== "human") ||
          !equal(current.fence, next.fence)
        ) {
          if (isReleaseInput(next.event) && (!this.visible || isUnsettledUnknown(this.view.pendingCommand))) {
            // 断连或 submissionUnknown 时释放仍属于旧 fence，保留待恢复/对账，禁止静默丢弃。
            this.inputQueue.unshift(next);
            break;
          }
          this.lastDroppedInputs += 1;
          next.onSettled?.(false);
          continue;
        }
        try {
          const ack = await this.write(
            "browser.page.command",
            {
              op: "input",
              fence: next.fence,
              event: next.event,
            },
            { expectedFence: next.fence },
          );
          next.onSettled?.(true);
          if (next.event.kind === "resize") {
            this.lastCssViewport = {
              width: next.event.width,
              height: next.event.height,
              scale: 2,
            };
          }
          if (next.generation !== this.inputGeneration) continue;
          if (!equal(ack.state, this.view.state)) {
            this.publish(ack.state);
          }
        } catch (error) {
          if (isReleaseInput(next.event) && next.generation === this.inputGeneration) {
            this.inputQueue.unshift(next);
            const pending = this.snapshot.pendingCommand;
            if (pending) this.uncertainRelease = { commandId: pending.commandId, input: next };
          } else {
            next.onSettled?.(false);
          }
          throw error;
        }
      }
    } catch (error) {
      this.inputFailures++;
      this.clearNonReleaseInputs();
      if (this.view.state || this.view.pendingCommand || !deadPage(error))
        this.set({ error: String(error) });
    } finally {
      this.drainingInput = false;
      this.inFlightInputPromise = undefined;
      resolveInFlight?.();
    }
  }

  private async closeFailedPage(failed: FailedPage, rev: number) {
    const { page } = failed;
    // 接管和关闭在执行前已递增 controlEpoch。不可用派发前的旧 fence 猜测当前租约。
    let fence = failed.fence;
    if (!fence) {
      const sub = await this.request<Subscription>("browser.session.subscribe", { page, frames: false })
        .catch(error => {
          // Host 在下一次打开时才移除已关闭页面，此前订阅会返回 STALE_GENERATION。
          const code = pageCode(error);
          if (code !== "FORBIDDEN" && code !== "STALE_GENERATION") throw error;
          return undefined;
        });
      if (sub) {
        if (!sub.subscriptionId) throw Error("Invalid browser subscription");
        await this.unsubscribe(sub.subscriptionId);
        if (rev !== this.revision || !equal(sub.state?.fence.page, page)) throw Error("Browser changed");
        if (!sub.state.cleanupConfirmed) {
          if (sub.state.phase !== "failed") throw Error("Browser cleanup unconfirmed");
          fence = sub.state.fence;
        }
      }
    }
    if (fence) {
      failed.fence = undefined;
      try {
        const closed = await this.write("browser.close", {
          fence, scope: "page", userIntent: true,
        }, { expectedFence: fence });
        if (!equal(closed.state.fence.page, page) || !closed.state.cleanupConfirmed)
          throw Error("Browser cleanup unconfirmed");
      } catch (error) {
        if (this.view.pendingCommand || pageCode(error) !== "FORBIDDEN" ||
            (error as { rpcError?: boolean }).rpcError !== true) throw error;
      }
    }
    if (rev !== this.revision || this.failedPage !== failed) throw Error("Browser changed");
    await this.forgetPage();
    this.failedPage = undefined;
  }

  async open(url: string) {
    if (this.view.pendingCommand) {
      throw Error("Previous browser command outcome unknown; check receipt first");
    }
    if (this.view.state || this.changing) throw Error("Browser already open");
    if (this.resume) {
      this.revision++;
      this.resume = undefined;
    }
    this.changing = true;
    this.clearInputQueue();
    const rev = this.revision;
    try {
      if (this.failedPage) {
        await this.closeFailedPage(this.failedPage, rev);
        if (rev !== this.revision) throw Error("Browser changed");
      }
      const initialViewport: BrowserViewport = {
        width: viewport.width,
        height: viewport.height,
        scale: this.interactive ? 2 : 1,
      };
      const { state } = await this.write("browser.session.open", {
        target: this.target,
        viewport: initialViewport,
        ...(url ? { initialUrl: url } : {}),
      });
      if (rev !== this.revision || state.phase !== "ready") throw Error("Browser changed");
      this.lastCssViewport = initialViewport;
      this.set({ pages: [state.fence.page], state, error: undefined });
      await this.show();
    } finally {
      this.changing = false;
    }
  }

  async command(method: string, params: Fields = {}, pickAt?: { x: number; y: number }) {
    const rev = this.revision;
    const fence = this.view.state?.fence;
    // 仅对用户本次点击中明确拒绝的采样重取快照。换页、失权和未知回执都不能重试。
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.commandOnce(method, params, pickAt);
      } catch (error) {
        const failure = error as { blockedPick?: boolean };
        if (attempt >= 3 || !pickAt || method !== "browser.capture" || params.mode !== "viewport" ||
            !failure?.blockedPick || this.view.pendingCommand ||
            rev !== this.revision || !equal(fence, this.view.state?.fence) || this.view.state?.owner !== "human" ||
            !this.view.picture?.captureId) throw error;
      }
    }
  }

  private async commandOnce(method: string, params: Fields, pickAt?: { x: number; y: number }) {
    if (isUnsettledUnknown(this.view.pendingCommand)) {
      throw Error("Previous browser command outcome unknown; check receipt first");
    }
    if (method === "browser.page.command" && params.op === "input" && !this.interactive) {
      throw Error("Interactive browser input unavailable");
    }
    const fence = this.view.state?.fence;
    if (!this.visible || !fence || this.changing || this.flushingControl) {
      throw Error("Browser unavailable");
    }
    const rev = this.revision;
    let frozen = this.view.picture;
    if ((pickAt || (method === "browser.select" && params.op === "pick")) && frozen?.selectionId) {
      // 重新点选后，旧选区即使仍在同一底图上也不能再加入草稿。
      frozen = { ...frozen, selectionId: undefined, rect: undefined };
      this.set({ picture: frozen });
    }
    const end = params.op === "endRegion";
    const control = method === "browser.control.take" || method === "browser.control.release";
    const tab =
      method === "browser.page.command" &&
      ["createTab", "closeTab", "selectPage"].includes(String(params.op));
    if (control || method === "browser.close") {
      // 控制权变更/关闭前先保留并排空旧 fence 上所有已排队的 keyUp/mouseReleased 至 Host ACK，避免卡键与 CONTROL_BUSY。
      this.flushingControl = true;
      try {
        const { drained } = await this.flushReleasesBeforeControlChange(300);
        if (!drained) throw Error("Browser input release not confirmed");
      } finally {
        this.flushingControl = false;
      }
      if (rev !== this.revision || this.view.pendingCommand || this.drainingInput || this.inputQueue.length) {
        throw Error(
          isUnsettledUnknown(this.view.pendingCommand)
            ? "Previous browser command outcome unknown; check receipt first"
            : "Browser changed",
        );
      }
    }
    this.changing = true;
    this.switchingTab = tab;
    this.clearInputQueue();
    if (!control && method !== "browser.close" && this.inFlightInputPromise) {
      await Promise.race([
        this.inFlightInputPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
      if (rev !== this.revision || this.view.pendingCommand) {
        this.switchingTab = false;
        this.changing = false;
        throw Error(
          isUnsettledUnknown(this.view.pendingCommand)
            ? "Previous browser command outcome unknown; check receipt first"
            : "Browser changed",
        );
      }
    }
    const effectiveFence = this.view.state?.fence ?? fence;
    if (control || end || tab || method === "browser.close") this.clear();
    try {
      const ack = await this.write(
        method,
        { ...params, fence: effectiveFence },
        {
          expectedFence: effectiveFence,
          wasTabChange: tab,
          wasControlChange: control,
          expectedOwner: control
            ? method === "browser.control.take"
              ? "human"
              : "agent"
            : undefined,
          expectedPageIdArg: typeof params.pageId === "string" ? params.pageId : undefined,
        },
      );
      const state = ack.state,
        page = state.fence.page;
      const same = (p: BrowserPage) => sameSession(effectiveFence.page, p);
      if (
        rev !== this.revision ||
        !same(page) ||
        (!tab && !equal(page, effectiveFence.page)) ||
        (tab &&
          (!ack.pages?.every(same) ||
            (!state.cleanupConfirmed && !ack.pages.some((p) => equal(p, page))) ||
            (params.op === "selectPage" && page.pageId !== params.pageId))) ||
        (control &&
          (state.fence.controlEpoch <= effectiveFence.controlEpoch ||
            state.owner !== (method === "browser.control.take" ? "human" : "agent"))) ||
        (method === "browser.close"
          ? !state.cleanupConfirmed
          : state.phase !== "ready" && !state.cleanupConfirmed) ||
        state.revision < (this.view.state?.revision ?? 0)
      )
        throw Error("Browser changed");
      if (tab) this.set({ pages: ack.pages! });
      this.publish(state);
      if (tab && !state.cleanupConfirmed) await this.show();
      if (method === "browser.capture" && params.mode === "element") {
        if (!frozen?.selectionId || frozen !== this.view.picture || frozen.selectionId !== params.selectionId ||
            !equal(state.fence, effectiveFence) || state.owner !== "human" ||
            !ack.captureId || ack.mime !== "image/png" || !ack.mediaRef ||
            !/^areal:\/\/blob\/[0-9a-f]{64}$/.test(ack.mediaRef)) throw Error("Capture changed");
        this.clear();
      } else if (method === "browser.capture") {
        if (pickAt) {
          // Host 已替换截图。先同步选区身份，等命中判定结束再下载分块 PNG，避免跨过 DOM 更新。
          if (!ack.captureId || state.owner !== "human" || !equal(state.fence, effectiveFence) ||
              !frozen?.captureId || frozen !== this.view.picture ||
              !ack.width || !ack.height || !equal(frozen.viewport, this.resolveFreezeViewport(ack, ack.width, ack.height)))
            throw Error("Capture changed");
          const current = { ...frozen, captureId: ack.captureId };
          this.set({ picture: current });
          let pick;
          try {
            pick = await this.write("browser.select", {
              fence: effectiveFence, op: "pick", captureId: ack.captureId, point: pickAt,
            }, { expectedFence: effectiveFence });
            if (rev !== this.revision || !equal(pick.state.fence, effectiveFence) ||
                pick.state.owner !== "human" || pick.state.phase !== "ready" ||
                pick.state.revision < (this.view.state?.revision ?? 0)) throw Error("Capture changed");
            this.publish(pick.state);
          } finally {
            // 即使命中被拒，退出选区也必须对应新截图。换页或断连后不再下载。
            if (rev === this.revision && this.view.picture === current) {
              await this.freeze(ack, rev).catch(error => {
                if (this.view.picture === current) this.clear();
                throw error;
              });
            }
          }
          this.selectElement(pick, this.view.picture, ack.captureId, effectiveFence);
        } else await this.freeze(ack, rev);
      }
      if (method === "browser.select" && params.op === "pick") {
        this.selectElement(ack, frozen, params.captureId, effectiveFence);
      }
      return ack;
    } finally {
      this.switchingTab = false;
      this.changing = false;
    }
  }

  private selectElement(ack: Ack & { state: BrowserState }, frozen: Picture | undefined, captureId: unknown,
    effectiveFence: BrowserState["fence"]) {
    const { rect, selectionId } = ack;
    if (!frozen?.captureId || frozen !== this.view.picture || frozen.captureId !== captureId ||
        !equal(ack.state.fence, effectiveFence) || ack.state.owner !== "human" ||
        !selectionId || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(selectionId) ||
        !rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
        rect.x < 0 || rect.y < 0 || rect.width < 1 || rect.height < 1 ||
        rect.x + rect.width > (frozen.viewport ?? viewport).width ||
        rect.y + rect.height > (frozen.viewport ?? viewport).height)
      throw Error("Capture changed");
    this.set({ picture: { ...frozen, rect, selectionId } });
  }

  private resolveFreezeViewport(ack: Ack, width: number, height: number): BrowserViewport {
    if (validCssViewport(ack.viewport)) return ack.viewport;
    if (this.lastCssViewport) return { ...this.lastCssViewport };
    const currentPicVp = this.view.picture?.viewport;
    if (currentPicVp && validCssViewport(currentPicVp)) return { ...currentPicVp };
    const scale: 1 | 2 =
      this.interactive && (width > HYBRID_CSS_MAX_WIDTH || height > HYBRID_CSS_MAX_HEIGHT) ? 2 : 1;
    return {
      width: Math.min(HYBRID_CSS_MAX_WIDTH, Math.max(1, Math.round(width / scale))),
      height: Math.min(HYBRID_CSS_MAX_HEIGHT, Math.max(1, Math.round(height / scale))),
      scale,
    };
  }

  private freeze(ack: Ack, rev: number) {
    const id = this.identity?.connectionId;
    return id ? downloadAttachment(id, () => this.readCapture(ack, rev)) : this.readCapture(ack, rev);
  }

  private async readCapture(ack: Ack, rev: number) {
    if (rev !== this.revision) throw Error("Capture changed");
    const { captureId, mediaRef: uri, width, height } = ack;
    if (
      !captureId ||
      !uri ||
      !/^areal:\/\/blob\/[a-f0-9]{64}$/.test(uri) ||
      ack.mime !== "image/png" ||
      !width ||
      !height ||
      width > HYBRID_MAX_WIDTH ||
      height > HYBRID_MAX_HEIGHT
    )
      throw Error("Capture blocked");
    const frozenViewport = this.resolveFreezeViewport(ack, width, height);
    // 下载失败也不能让用户用旧截图结束已被 Host 替换的选区。
    if (this.view.picture?.captureId && this.view.picture.captureId !== captureId) this.clear();
    const chunks: Uint8Array[] = [];
    let offset = 0,
      total = 0;
    do {
      const r: RemoteAttachmentReadResult = await this.request<RemoteAttachmentReadResult>(
        "attachment.read",
        { uri, threadId: this.target.threadId, offset },
      );
      if (
        rev !== this.revision ||
        !equal(this.view.state?.fence, ack.state?.fence) ||
        this.view.state?.phase !== "ready" ||
        r.uri !== uri ||
        r.projectId !== this.target.projectId ||
        r.threadId !== this.target.threadId ||
        r.serviceGeneration !== this.target.serviceGeneration ||
        // Core 的二进制下载固定返回 octet-stream。类型以捕获回执和 PNG 文件头为准。
        !["image/png", "application/octet-stream"].includes(r.mimeType) ||
        r.offset !== offset ||
        r.totalBytes > HYBRID_MAX_PAYLOAD_BYTES ||
        (offset && r.totalBytes !== total)
      )
        throw Error("Capture changed");
      total = r.totalBytes;
      const chunk = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
      offset += chunk.length;
      if (!chunk.length || offset > total || r.nextOffset !== (offset === total ? null : offset))
        throw Error("Invalid capture chunk");
      chunks.push(chunk);
    } while (offset < total);
    const png = new DataView(chunks[0].buffer);
    if (
      png.getUint32(0) !== 0x89504e47 ||
      png.getUint32(4) !== 0x0d0a1a0a ||
      png.getUint32(16) !== width ||
      png.getUint32(20) !== height
    )
      throw Error("Invalid PNG");
    const src = URL.createObjectURL(new Blob(chunks, { type: "image/png" }));
    this.set({ picture: { captureId, width, height, viewport: frozenViewport, src } });
  }
}
