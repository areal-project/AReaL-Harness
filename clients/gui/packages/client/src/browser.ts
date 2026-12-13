import { annotation } from "./browser/annotation.js";
import { transfer } from "./browser/transfer.js";
import { profile } from "./browser/profile.js";
const features = [annotation, transfer, profile];
export const browserOffers = [
  "browserServiceV1",
  "browserPageV1",
  ...features.map((f) => f.capability),
];
import { commandDecision } from "./command.js";
import type {
  BrowserAck,
  BrowserMethod as Method,
  BrowserQuery,
  BrowserCommand,
  BrowserProfileTarget,
  BrowserFence,
  BrowserFrameHeader,
  BrowserInvalidated,
  BrowserUpdated,
  BrowserSessionSubscribeResult,
  BrowserState,
  BrowserTarget,
  LoopbackMethodMap,
} from "./protocol.js";
import { hasDefiniteSubmission, type ReadTransport } from "./index.js";
import { record } from "./bootstrap.js";

type Params<M extends Method> = LoopbackMethodMap[M]["request"]["params"];
type Result<M extends Method> = LoopbackMethodMap[M]["result"];
type Write = Exclude<Method, BrowserQuery | "browser.check" | "browser.session.subscribe">;
export type BrowserCandidate = {
  target: BrowserTarget;
  // 验证部署在独立授权端绑定精确请求。Host 仍须逐次检查主体、授权和代际。
  intent?(method: Write, params: Params<Write>, commandId: string): Promise<void>;
};
function profileTarget(value: unknown): value is BrowserProfileTarget {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  return (
    record(value) &&
    Object.keys(value).length === 5 &&
    [value.projectId, value.serviceGeneration, value.workspaceId].every(
      (id) => typeof id === "string" && id.length > 0 && id.length <= 128,
    ) &&
    typeof value.providerGeneration === "string" &&
    uuid.test(value.providerGeneration) &&
    typeof value.profileId === "string" &&
    uuid.test(value.profileId)
  );
}
type Size = { width: number; height: number };
export function viewportPoint(
  box: Size & { left: number; top: number },
  frame: Size,
  viewport: Size,
  x: number,
  y: number,
) {
  if (
    ![box.width, box.height, frame.width, frame.height, viewport.width, viewport.height].every(
      (n) => Number.isFinite(n) && n > 0,
    )
  )
    return;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale,
    height = frame.height * scale;
  const u = (x - box.left - (box.width - width) / 2) / width,
    v = (y - box.top - (box.height - height) / 2) / height;
  if (u >= 0 && v >= 0 && u < 1 && v < 1)
    return { x: Math.floor(u * viewport.width), y: Math.floor(v * viewport.height) };
}
function sameSession(a: BrowserFence["page"], b: BrowserFence["page"]) {
  return (
    a.sessionId === b.sessionId &&
    a.providerGeneration === b.providerGeneration &&
    equal(a.target, b.target)
  );
}
function equal(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (record(a) &&
      record(b) &&
      Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k])))
  );
}

export function decodeBrowserFrame(
  bytes: ArrayBuffer,
  subscription: BrowserSessionSubscribeResult,
  last: number,
) {
  if (bytes.byteLength < 5 || bytes.byteLength > 4 + 2048 + 524288 || !subscription.stream) return;
  const n = new DataView(bytes).getUint32(0, false);
  if (!n || n > 2048 || 4 + n >= bytes.byteLength) return;
  try {
    const h: BrowserFrameHeader = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes, 4, n)),
    );
    const data = new Uint8Array(bytes, 4 + n);
    if (
      h.v !== 1 ||
      h.codec !== "jpeg" ||
      h.streamId !== subscription.stream.streamId ||
      h.subscriptionId !== subscription.subscriptionId ||
      subscription.state.phase !== "ready" ||
      !equal(h.fence, subscription.state.fence) ||
      !Number.isSafeInteger(h.seq) ||
      h.seq <= last ||
      !Number.isSafeInteger(h.ptsMs) ||
      h.ptsMs < 0 ||
      !Number.isInteger(h.width) ||
      !Number.isInteger(h.height) ||
      h.width < 1 ||
      h.width > 1920 ||
      h.height < 1 ||
      h.height > 1080 ||
      h.payloadBytes !== data.length ||
      data.length > 524288 ||
      data[0] !== 255 ||
      data[1] !== 216 ||
      data.at(-2) !== 255 ||
      data.at(-1) !== 217
    )
      return;
    // 解码前先核 JPEG SOF，避免由伪造的小尺寸头触发过大分配。
    const view = new DataView(bytes, 4 + n);
    for (let i = 2; i + 4 < data.length;) {
      if (data[i] !== 255 || data[i + 1] === 218) return;
      const length = view.getUint16(i + 2);
      if (length < 2 || i + 2 + length > data.length) return;
      if ([192, 193, 194].includes(data[i + 1])) {
        if (length < 7 || view.getUint16(i + 5) !== h.height || view.getUint16(i + 7) !== h.width)
          return;
        return { header: h, jpeg: new Blob([data], { type: "image/jpeg" }) };
      }
      i += 2 + length;
    }
  } catch {
    return;
  }
}

export class HostBrowser {
  private connection?: ReadTransport;
  private negotiated?: ReadonlySet<string>;
  private subscription?: BrowserSessionSubscribeResult;
  private seq = 0;
  private revision = 0;
  private decoding = false;
  private state?: BrowserState;
  pages: BrowserFence["page"][] = [];
  supports(method: Method) {
    return this.negotiated?.has(method) ?? false;
  }
  onState?: (state?: BrowserState) => void;
  onFrame?: (image?: ImageBitmap) => void;
  constructor(readonly config: BrowserCandidate) {}
  get ready() {
    return !!this.connection;
  }
  connect(transport?: ReadTransport, methods?: ReadonlySet<string>) {
    this.negotiated = methods;
    this.connection = transport;
    this.invalidate();
  }
  private invalidate() {
    this.revision++;
    this.subscription = undefined;
    this.pages = [];
    this.state = undefined;
    this.onFrame?.();
    this.onState?.();
  }
  private publish(state: BrowserState) {
    if (
      this.state &&
      sameSession(state.fence.page, this.state.fence.page) &&
      state.revision < this.state.revision
    )
      return;
    if (state.cleanupConfirmed) {
      this.subscription = undefined;
      this.revision++;
    }
    if (!equal(this.state?.fence, state.fence) || state.phase !== "ready") this.onFrame?.();
    this.state = state;
    if (this.subscription) this.subscription.state = state;
    this.onState?.(state);
  }
  event(event: BrowserUpdated | BrowserInvalidated) {
    const sub = this.subscription;
    if (!sub || sub.subscriptionId !== event.subscriptionId) return;
    if (
      event.event === "browser.invalidated" ||
      event.sequence !== sub.sequence + 1 ||
      !sameSession(event.state.fence.page, sub.state.fence.page)
    ) {
      const fence = sub.state.fence;
      if (
        event.event === "browser.invalidated" ||
        !sameSession(event.state.fence.page, fence.page)
      ) {
        this.invalidate();
        return;
      }
      const expected = this.revision + 1;
      void this.hide()
        .then(() => {
          if (this.revision === expected) return this.show(fence, Boolean(sub.stream));
        })
        .catch(() => {
          if (this.revision === expected) this.invalidate();
        });
      return;
    }
    for (const f of features) if (this.supports((f.prefix + "command") as Method)) f.event(event);
    sub.sequence = event.sequence;
    this.publish(event.state);
  }
  async frame(bytes: ArrayBuffer) {
    const sub = this.subscription;
    if (!sub || this.decoding) return;
    const result = decodeBrowserFrame(bytes, sub, this.seq);
    if (!result) return;
    this.seq = result.header.seq;
    this.decoding = true;
    try {
      const image = await createImageBitmap(result.jpeg);
      try {
        if (
          sub === this.subscription &&
          sub.state.phase === "ready" &&
          equal(result.header.fence, sub.state.fence) &&
          image.width === result.header.width &&
          image.height === result.header.height
        )
          this.onFrame?.(image);
      } finally {
        image.close();
      }
    } catch {
      /* 丢弃损坏的图像。 */
    } finally {
      this.decoding = false;
    }
  }
  query<M extends BrowserQuery>(method: M, params: Params<M>) {
    return this.call(method, params);
  }
  command<M extends Exclude<BrowserCommand, "browser.profile.command">>(
    method: M,
    params: Params<M>,
  ) {
    return this.call(method, params, crypto.randomUUID());
  }
  profileCommand(params: Params<"browser.profile.command">, target?: BrowserProfileTarget) {
    return this.call("browser.profile.command", params, crypto.randomUUID(), target);
  }
  private async call<M extends Method>(
    method: M,
    params: Params<M>,
    commandId?: string,
    expectedTarget?: BrowserProfileTarget,
  ): Promise<Result<M>> {
    const connection = this.connection;
    if (this.negotiated && !this.negotiated.has(method)) {
      const feature = features.find((f) => method.startsWith(f.prefix));
      if (feature) throw Error("CAPABILITY_UNAVAILABLE");
    }
    if (!connection || (this.negotiated && !this.negotiated.has(method)))
      throw Error("Browser unavailable");
    const { projectId, serviceGeneration } = this.config.target;
    const context = { projectId, serviceGeneration };
    if (!commandId) {
      if (
        method !== "browser.session.subscribe" &&
        method !== "browser.check" &&
        !method.endsWith(".query")
      )
        throw Error("Browser command ID required");
      const result = await connection.request(method, params, context);
      if (this.connection !== connection) throw Error("Browser disconnected");
      if (
        "op" in params &&
        (!record(result) ||
          result.op !== params.op ||
          ("fence" in params &&
            (!equal(result.fence, params.fence) ||
              !("trialId" in params) ||
              result.trialId !== params.trialId)) ||
          (params.op === "status" &&
            (!profileTarget(result.target) ||
              result.target.projectId !== projectId ||
              result.target.serviceGeneration !== serviceGeneration ||
              !Number.isSafeInteger(result.profileGeneration) ||
              typeof result.busy !== "boolean")))
      )
        throw Error("Invalid browser query result");
      return result as Result<M>;
    }
    if (!connection.write || method.endsWith(".query")) throw Error("Browser unavailable");
    if (
      "expectedProfileGeneration" in params &&
      (!profileTarget(expectedTarget) ||
        expectedTarget.projectId !== projectId ||
        expectedTarget.serviceGeneration !== serviceGeneration ||
        expectedTarget.profileId !== params.profileId ||
        params.projectId !== projectId ||
        params.serviceGeneration !== serviceGeneration ||
        !Number.isSafeInteger(params.expectedProfileGeneration) ||
        params.expectedProfileGeneration < 0)
    )
      throw Error("Invalid profile target");
    if (
      "userIntent" in params ||
      method === "browser.session.open" ||
      method.endsWith(".command")
    ) {
      await this.config.intent?.(method as Write, params as Params<Write>, commandId);
      if (connection !== this.connection) throw Error("Browser disconnected");
    }
    let result: unknown;
    try {
      result = await connection.write(method, params, context, commandId);
    } catch (error) {
      if (!record(error) || error.clientCode !== "TIMEOUT") throw error;
      result = { admissionState: "pending" };
    }
    for (
      let i = 0;
      i < 100 &&
      record(result) &&
      result.admissionState === "pending" &&
      this.connection === connection;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (this.connection !== connection) throw Error("Browser disconnected");
      const receipt = await connection.write("command.read", { commandId }, context);
      if (
        !record(receipt) ||
        (method.endsWith(".command") &&
          (receipt.commandId !== commandId ||
            receipt.method !== method ||
            !record(receipt.browserResult)))
      )
        throw Error("Invalid browser receipt");
      result = receipt.browserResult ?? receipt;
    }
    if (!record(result)) throw Error("Invalid browser receipt");
    const decision = commandDecision(result, "admit");
    if (decision.kind !== "continue") {
      // 拒绝回执没有 state，重新订阅读取已结算的状态，避免下一条操作读到 draining。
      if (
        method === "browser.page.command" &&
        "fence" in params &&
        result.admissionState === "rejected" &&
        this.subscription &&
        connection === this.connection
      )
        await this.show(params.fence, Boolean(this.subscription.stream), true);
      throw Object.assign(Error("Browser command failed"), decision, { error: result.error });
    }
    if (
      method.endsWith(".command") &&
      "op" in params &&
      (result.method !== method || result.op !== params.op || !hasDefiniteSubmission(result))
    )
      throw Error("Browser command unconfirmed");
    if ("expectedProfileGeneration" in params) {
      if (
        this.connection !== connection ||
        result.commandId !== commandId ||
        result.completed !== true ||
        !equal(result.target, expectedTarget) ||
        result.previousProfileGeneration !== params.expectedProfileGeneration ||
        !Number.isSafeInteger(result.profileGeneration) ||
        result.profileGeneration !== params.expectedProfileGeneration + 1 ||
        Object.keys(result).length !== 9
      )
        throw Error("Browser profile command unconfirmed");
      return result as Result<M>;
    }
    const ack = result as BrowserAck;
    const tabChange =
      method === "browser.page.command" &&
      "op" in params &&
      ["createTab", "closeTab", "selectPage"].includes(params.op);
    if (tabChange && "fence" in params) {
      const selected = ack.state?.fence.page;
      if (
        !selected ||
        !sameSession(params.fence.page, selected) ||
        !Array.isArray(result.pages) ||
        result.pages.some((p) => !sameSession(params.fence.page, p)) ||
        (result.pages.length
          ? !result.pages.some((p) => equal(p, selected))
          : params.op !== "closeTab" || !ack.state?.cleanupConfirmed) ||
        (params.op === "selectPage" && selected.pageId !== params.pageId)
      )
        throw Error("Invalid tab receipt");
    }
    if (
      this.connection !== connection ||
      ack.commandId !== commandId ||
      !ack.state ||
      !equal(ack.state.fence.page.target, this.config.target) ||
      ("fence" in params && !tabChange && !equal(params.fence.page, ack.state.fence.page)) ||
      (method === "browser.control.take" && ack.state.owner !== "human") ||
      (method === "browser.control.release" && ack.state.owner !== "agent") ||
      (method === "browser.close" || (tabChange && ack.state.cleanupConfirmed)
        ? !ack.state.cleanupConfirmed
        : ack.state.phase !== "ready")
    )
      throw Error("Browser command unconfirmed");
    if (
      this.state &&
      sameSession(this.state.fence.page, ack.state.fence.page) &&
      ack.state.revision < this.state.revision
    )
      throw Error("Stale browser receipt");
    if (method === "browser.session.open") this.pages = [ack.state.fence.page];
    if (tabChange) this.pages = result.pages as BrowserFence["page"][];
    if (ack.state.cleanupConfirmed) this.pages = [];
    this.publish(ack.state);
    if (this.connection !== connection) throw Error("Browser disconnected");
    return result as Result<M>;
  }
  open(initialUrl?: string) {
    return this.call(
      "browser.session.open",
      {
        target: this.config.target,
        viewport: { width: 800, height: 600, scale: 1 },
        ...(initialUrl ? { initialUrl } : {}),
      },
      crypto.randomUUID(),
    );
  }
  async show(fence: BrowserFence, frames = true, refresh = false) {
    if (!refresh && this.subscription && (!frames || this.subscription.stream)) return;
    const previous = this.subscription;
    const revision = ++this.revision;
    const connection = this.connection;
    const sub = await this.call("browser.session.subscribe", { page: fence.page, frames });
    if (
      (frames && !sub.stream) ||
      revision !== this.revision ||
      !equal(sub.state.fence.page, fence.page)
    ) {
      await connection?.request(
        "subscription.close",
        { subscriptionId: sub.subscriptionId },
        this.config.target,
      );
      return;
    }
    this.seq = 0;
    this.subscription = sub;
    this.publish(sub.state);
    if (previous)
      await connection?.request(
        "subscription.close",
        { subscriptionId: previous.subscriptionId },
        this.config.target,
      );
  }
  async hide() {
    this.revision++;
    const sub = this.subscription;
    this.subscription = undefined;
    this.onFrame?.();
    if (sub)
      await this.connection?.request(
        "subscription.close",
        { subscriptionId: sub.subscriptionId },
        this.config.target,
      );
  }
  takeover(fence: BrowserFence) {
    return this.call("browser.control.take", { fence, userIntent: true }, crypto.randomUUID());
  }
  claim(fence: BrowserFence) {
    return this.call("browser.control.release", { fence, userIntent: true }, crypto.randomUUID());
  }
  release(fence: BrowserFence) {
    return this.call(
      "browser.close",
      { fence, userIntent: true, scope: "page" },
      crypto.randomUUID(),
    );
  }
  capture(params: Params<"browser.capture">) {
    return this.call("browser.capture", params, crypto.randomUUID());
  }
  select(params: Params<"browser.select">) {
    return this.call("browser.select", params, crypto.randomUUID());
  }
  async check(params: Params<"browser.check">) {
    const result = await this.call("browser.check", params);
    if (!equal(result.fence, params.fence) || !equal(result.fence, this.state?.fence))
      throw Error("Stale selection");
    return result;
  }
}
