import { SessionBridge } from "areal-nsh-native";
import type {
  BrowserAck,
  BrowserRuntimeStatus,
  BrowserState,
  BrowserTarget,
  BrowserFrameHeader,
  BrowserPage,
  BrowserRect,
  BrowserSessionSubscribeResult as Subscription,
  BrowserUpdated,
  BrowserInvalidated,
  RemoteAttachmentReadResult,
} from "../../../gui/packages/remote-client/generated/host-protocol";

type Fields = Record<string, unknown>;
export type Request = <T>(method: string, params: Fields, commandId?: string) => Promise<T>;
type Ack = BrowserAck & {
  method?: string;
  op?: string;
  pages?: BrowserPage[];
  captureId?: string;
  mediaRef?: string;
  mime?: string;
  width?: number;
  height?: number;
  rect?: BrowserRect;
};
type Size = { width: number; height: number };
export const viewport = { width: 800, height: 600, scale: 1 };
export function fit(box: Size, frame: Size) {
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale,
    height = frame.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}
export function point(box: Size, frame: Size, x: number, y: number) {
  const b = fit(box, frame);
  const u = (x - b.left) / b.width,
    v = (y - b.top) / b.height;
  if (u >= 0 && v >= 0 && u < 1 && v < 1)
    return { x: Math.floor(u * viewport.width), y: Math.floor(v * viewport.height) };
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && equal(v, (b as Fields)[k]))
  );
}
export type Picture = Size & { src: string; captureId?: string; rect?: BrowserRect };
export type Preview = {
  state?: BrowserState;
  pages: BrowserPage[];
  picture?: Picture;
  error?: string;
};
export class Viewport {
  private sub?: Subscription;
  private revision = 0;
  private seq = 0;
  private decoding = false;
  private queued?: Uint8Array;
  private changing = false;
  private switchingTab = false;
  private visible = false;
  private snapshot: Preview;
  onChange?: (view: Preview) => void;
  constructor(
    readonly target: BrowserTarget,
    private request: Request,
    private decode = SessionBridge.browserFrame,
    resume?: Pick<Preview, "state" | "pages">,
    readonly runtimeAvailable = false,
  ) {
    this.snapshot = resume ?? { pages: [] };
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
  disconnect() {
    this.visible = false;
    this.revision++;
    this.sub = undefined;
    this.clear();
    this.set({ state: undefined, pages: [], error: "Browser disconnected" });
  }
  private publish(state: BrowserState) {
    const prev = this.view.state;
    if (prev && state.revision < prev.revision) return;
    const frozen = this.view.picture?.captureId && state.phase === "draining";
    if ((!frozen && state.phase !== "ready") || !equal(prev?.fence, state.fence)) this.clear();
    if (this.sub) this.sub.state = state;
    if (state.cleanupConfirmed) {
      this.sub = undefined;
      this.set({ state: undefined, pages: [] });
    } else this.set({ state });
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
      this.clear();
      return;
    }
    if (
      e.event === "browser.invalidated" ||
      e.sequence !== s.sequence + 1 ||
      !equal(e.state.fence.page, s.state.fence.page)
    ) {
      this.restart();
      return;
    }
    s.sequence = e.sequence;
    this.publish(e.state);
  }
  private restart() {
    void this.show().catch(() => this.set({ error: "Preview unavailable" }));
  }
  private unsubscribe(id: string) {
    return this.request("subscription.close", { subscriptionId: id });
  }
  async hide() {
    this.visible = false;
    this.revision++;
    const old = this.sub;
    this.sub = undefined;
    this.clear();
    if (old) await this.unsubscribe(old.subscriptionId);
  }
  async show(maxFps = 5) {
    if (!Number.isInteger(maxFps) || maxFps < 1 || maxFps > 10) throw Error("Invalid frame rate");
    const rev = this.revision + 1;
    await this.hide();
    if (rev !== this.revision) return;
    this.visible = true;
    const page = this.view.state?.fence.page;
    if (!page) return;
    const s = await this.request<Subscription>("browser.session.subscribe", {
      page,
      frames: true,
      maxFps,
      codec: "jpeg",
    });
    if (
      rev !== this.revision ||
      !s.stream?.streamId ||
      s.stream.codec !== "jpeg" ||
      s.stream.maxBytes !== 524288 ||
      s.stream.maxFps !== maxFps ||
      !s.subscriptionId ||
      !Number.isSafeInteger(s.sequence) ||
      !equal(s.state?.fence.page, page) ||
      s.state.revision < (this.view.state?.revision ?? 0)
    ) {
      await this.unsubscribe(s.subscriptionId);
      if (rev === this.revision) throw Error("Invalid browser subscription");
      return;
    }
    this.sub = s;
    this.seq = 0;
    this.set({ error: undefined });
    this.publish(s.state);
  }
  // 读循环只替换最后一帧。解码完成后重验当前订阅，禁止旧结果覆盖冻结画面。
  frame(bytes: Uint8Array) {
    if (!this.sub || this.changing || this.view.picture?.captureId || bytes.length > 526340) return;
    if (this.decoding) {
      this.queued = bytes;
      return;
    }
    const sub = this.sub;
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
        if (
          h.streamId !== sub.stream?.streamId ||
          h.subscriptionId !== sub.subscriptionId ||
          !equal(h.fence, sub.state.fence) ||
          h.seq <= this.seq ||
          h.width < 1 ||
          h.width > 1920 ||
          h.height < 1 ||
          h.height > 1080
        )
          return;
        this.seq = h.seq;
        const src = URL.createObjectURL(
          new Blob([bytes.slice(-h.payloadBytes)], { type: "image/jpeg" }),
        );
        this.set({ picture: { src, width: h.width, height: h.height } });
      })
      .catch(() => this.clear())
      .finally(() => {
        this.decoding = false;
        const next = this.queued;
        this.queued = undefined;
        if (next) this.frame(next);
      });
  }
  private async write(method: string, params: Fields) {
    const commandId = crypto.randomUUID();
    let ack: Ack;
    try {
      ack = await this.request<Ack>(method, params, commandId);
    } catch (e) {
      if (!String(e).includes("Host timeout")) throw e;
      ack = { commandId, admissionState: "pending", submissionUnknown: true };
    }
    for (let i = 0; i < 50 && ack.admissionState === "pending"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const r = await this.request<{ commandId: string; method: string; browserResult?: Ack }>(
        "command.read",
        { commandId },
      );
      if (r.commandId !== commandId || r.method !== method) throw Error("Browser outcome unknown");
      if (r.browserResult) ack = r.browserResult;
    }
    if (
      ack.commandId !== commandId ||
      ack.admissionState !== "accepted" ||
      ack.submissionUnknown !== false ||
      !ack.state ||
      !equal(ack.state.fence.page.target, this.target) ||
      (method.endsWith(".command") && (ack.method !== method || ack.op !== params.op))
    )
      throw Error(ack.error?.code ?? "Browser outcome unknown");
    return { ...ack, state: ack.state };
  }
  async open(url: string) {
    if (this.view.state || this.changing) throw Error("Browser already open");
    this.changing = true;
    const rev = this.revision;
    try {
      const { state } = await this.write("browser.session.open", {
        target: this.target,
        viewport,
        ...(url ? { initialUrl: url } : {}),
      });
      if (rev !== this.revision || state.phase !== "ready") throw Error("Browser changed");
      this.set({ pages: [state.fence.page], state, error: undefined });
      await this.show();
    } finally {
      this.changing = false;
    }
  }
  async command(method: string, params: Fields = {}) {
    const fence = this.view.state?.fence;
    if (!this.visible || !fence || this.changing) throw Error("Browser unavailable");
    const rev = this.revision;
    const frozen = this.view.picture;
    const end = params.op === "endRegion";
    const control = method === "browser.control.take" || method === "browser.control.release";
    this.changing = true;
    const tab =
      method === "browser.page.command" &&
      ["createTab", "closeTab", "selectPage"].includes(String(params.op));
    this.switchingTab = tab;
    if (control || end || tab || method === "browser.close") this.clear();
    try {
      const ack = await this.write(method, { ...params, fence });
      const state = ack.state,
        page = state.fence.page;
      const same = (p: BrowserPage) =>
        p.sessionId === fence.page.sessionId &&
        p.providerGeneration === fence.page.providerGeneration &&
        equal(p.target, this.target);
      if (
        rev !== this.revision ||
        !same(page) ||
        (!tab && !equal(page, fence.page)) ||
        (tab &&
          (!ack.pages?.every(same) ||
            (!state.cleanupConfirmed && !ack.pages.some((p) => equal(p, page))) ||
            (params.op === "selectPage" && page.pageId !== params.pageId))) ||
        (control &&
          (state.fence.controlEpoch <= fence.controlEpoch ||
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
      if (method === "browser.capture") await this.freeze(ack, rev);
      if (method === "browser.select" && frozen?.captureId && frozen === this.view.picture)
        this.set({ picture: { ...frozen, rect: ack.rect } });
      return ack;
    } catch (error) {
      if (rev === this.revision && (control || tab)) await this.hide().catch(() => {});
      throw error;
    } finally {
      this.switchingTab = false;
      this.changing = false;
    }
  }
  private async freeze(ack: Ack, rev: number) {
    const { captureId, mediaRef: uri, width, height } = ack;
    if (
      !captureId ||
      !uri ||
      !/^areal:\/\/blob\/[a-f0-9]{64}$/.test(uri) ||
      ack.mime !== "image/png" ||
      !width ||
      !height ||
      width > 1920 ||
      height > 1080
    )
      throw Error("Capture blocked");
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
        r.totalBytes > 8388608 ||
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
    this.set({ picture: { captureId, width, height, src } });
  }
}
