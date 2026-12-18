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
  const hybrid = subscription.stream?.codec === "hybrid";
  const limit = hybrid ? 8388608 : 524288;
  if (bytes.byteLength < 5 || bytes.byteLength > 4 + 2048 + limit || !subscription.stream) return;
  const n = new DataView(bytes).getUint32(0, false);
  if (!n || n > 2048 || 4 + n >= bytes.byteLength) return;
  try {
    const h: BrowserFrameHeader = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes, 4, n)),
    );
    const data = new Uint8Array(bytes, 4 + n);
    if (
      h.v !== 1 ||
      (h.codec !== "jpeg" && !(hybrid && h.codec === "png")) ||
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
      h.width > (hybrid ? 3840 : 1920) ||
      h.height < 1 ||
      h.height > (hybrid ? 2160 : 1080) ||
      h.payloadBytes !== data.length ||
      data.length > limit ||
      data.length > subscription.stream.maxBytes
    )
      return;
    if (
      hybrid &&
      (!h.viewport ||
        !Number.isInteger(h.viewport.width) ||
        h.viewport.width < 1 ||
        h.viewport.width > 1920 ||
        !Number.isInteger(h.viewport.height) ||
        h.viewport.height < 1 ||
        h.viewport.height > 1080)
    )
      return;
    if (h.codec === "png") {
      const view = new DataView(bytes, 4 + n);
      if (
        data.length < 33 ||
        view.getUint32(0) !== 0x89504e47 ||
        view.getUint32(4) !== 0x0d0a1a0a ||
        view.getUint32(8) !== 13 ||
        view.getUint32(12) !== 0x49484452 ||
        view.getUint32(16) !== h.width ||
        view.getUint32(20) !== h.height ||
        view.getUint32(data.length - 8) !== 0x49454e44 ||
        view.getUint32(data.length - 4) !== 0xae426082
      )
        return;
      const image = new Blob([data], { type: "image/png" });
      return { header: h, image, jpeg: image };
    }
    if (data[0] !== 255 || data[1] !== 216 || data.at(-2) !== 255 || data.at(-1) !== 217) return;
    // 解码前先核 JPEG SOF，避免由伪造的小尺寸头触发过大分配。
    const view = new DataView(bytes, 4 + n);
    for (let i = 2; i + 4 < data.length;) {
      if (data[i] !== 255 || data[i + 1] === 218) return;
      const length = view.getUint16(i + 2);
      if (length < 2 || i + 2 + length > data.length) return;
      if ([192, 193, 194].includes(data[i + 1])) {
        if (length < 7 || view.getUint16(i + 5) !== h.height || view.getUint16(i + 7) !== h.width)
          return;
        const image = new Blob([data], { type: "image/jpeg" });
        return { header: h, image, jpeg: image };
      }
      i += 2 + length;
    }
  } catch {
    return;
  }
}

type PendingOpen = {
  commandId: string;
  connection: ReadTransport;
  context: { projectId: string; serviceGeneration: string };
  settledUnknown: boolean;
  autoReads: number;
  lateReadPending: boolean;
  inFlight?: Promise<BrowserAck | undefined>;
  adopted?: BrowserAck;
};

type SubscriptionSlot = {
  current?: BrowserSessionSubscribeResult;
  pending?: Promise<void>;
  revision: number;
};

export class HostBrowser {
  private connection?: ReadTransport;
  private negotiated?: ReadonlySet<string>;
  // 工作区独立持有状态订阅。切换画面只推进帧订阅的代际，不留下丢失标签变更的间隙。
  private readonly observation: SubscriptionSlot = { revision: 0 };
  private readonly frames: SubscriptionSlot = { revision: 0 };
  private seq = 0;
  private decoding = false;
  private queued?: ArrayBuffer;
  private pendingOpen?: PendingOpen;
  interactive = false;
  private state?: BrowserState;
  pages: BrowserFence["page"][] = [];
  get hasPendingOpen() {
    return !!this.pendingOpen && this.pendingOpen.connection === this.connection;
  }
  supports(method: Method) {
    return this.negotiated?.has(method) ?? false;
  }
  onState?: (state?: BrowserState, navigation?: BrowserUpdated["navigation"]) => void;
  onFrame?: (image?: ImageBitmap, viewport?: Size) => void;
  constructor(readonly config: BrowserCandidate) {}
  get ready() {
    return !!this.connection;
  }
  connect(transport?: ReadTransport, methods?: ReadonlySet<string>, interactive = false) {
    this.interactive = interactive;
    this.negotiated = methods;
    this.connection = transport;
    this.invalidate();
  }
  private invalidate() {
    this.detach(this.frames);
    this.detach(this.observation);
    this.pendingOpen = undefined;
    this.queued = undefined;
    this.pages = [];
    this.state = undefined;
    this.onFrame?.();
    this.onState?.();
  }
  private isCleanedOpenResult(commandId: string, raw: unknown): boolean {
    if (!record(raw)) return false;
    const candidate = record(raw.browserResult) ? raw.browserResult : raw;
    if (!record(candidate) || candidate.commandId !== commandId) return false;
    if (candidate.admissionState === "rejected" || candidate.admissionState === "notFound") {
      return true;
    }
    const state = candidate.state;
    return (
      record(state) &&
      state.cleanupConfirmed === true &&
      (state.phase === "failed" || state.phase === "closed") &&
      record(state.fence) &&
      record(state.fence.page) &&
      equal(state.fence.page.target, this.config.target)
    );
  }
  private adoptOpenResult(tracked: PendingOpen, raw: unknown): BrowserAck | undefined {
    if (this.pendingOpen !== tracked || this.connection !== tracked.connection || !record(raw)) {
      return undefined;
    }
    const candidate = record(raw.browserResult) ? raw.browserResult : raw;
    if (commandDecision(candidate, "admit").kind !== "continue") return undefined;
    const ack = candidate as BrowserAck;
    if (
      ack.commandId !== tracked.commandId ||
      !ack.state ||
      !equal(ack.state.fence.page.target, this.config.target) ||
      ack.state.phase !== "ready"
    )
      return undefined;
    if (
      this.state &&
      sameSession(this.state.fence.page, ack.state.fence.page) &&
      ack.state.revision < this.state.revision
    )
      return undefined;
    this.pendingOpen = undefined;
    tracked.adopted = ack;
    this.pages = [ack.state.fence.page];
    this.publish(ack.state);
    return ack;
  }
  private attachLateRead(tracked: PendingOpen, lateRead: Promise<unknown>) {
    tracked.lateReadPending = true;
    void lateRead.then(
      (lateReceipt) => {
        tracked.lateReadPending = false;
        if (this.pendingOpen !== tracked || this.connection !== tracked.connection) return;
        if (this.adoptOpenResult(tracked, lateReceipt)) return;
        if (this.isCleanedOpenResult(tracked.commandId, lateReceipt)) {
          this.pendingOpen = undefined;
          return;
        }
        if (record(lateReceipt)) {
          const state = record(lateReceipt.browserResult)
            ? lateReceipt.browserResult.admissionState
            : lateReceipt.admissionState;
          if (state === "unknown") tracked.settledUnknown = true;
        }
      },
      () => {
        tracked.lateReadPending = false;
      },
    );
  }
  private trackUnresolvedOpen(
    commandId: string,
    connection: ReadTransport,
    context: { projectId: string; serviceGeneration: string },
    settledUnknown: boolean,
    lateRead?: Promise<unknown>,
  ) {
    if (this.connection !== connection) return;
    const tracked: PendingOpen =
      this.pendingOpen &&
      this.pendingOpen.commandId === commandId &&
      this.pendingOpen.connection === connection
        ? this.pendingOpen
        : {
            commandId,
            connection,
            context,
            settledUnknown,
            autoReads: 0,
            lateReadPending: false,
          };
    if (settledUnknown) tracked.settledUnknown = true;
    this.pendingOpen = tracked;
    if (lateRead) this.attachLateRead(tracked, lateRead);
  }
  async reconcileOpen(options?: { automatic?: boolean }): Promise<BrowserAck | undefined> {
    const tracked = this.pendingOpen;
    const connection = this.connection;
    if (!tracked || tracked.connection !== connection || !connection?.write) {
      if (tracked && tracked.connection !== connection) this.pendingOpen = undefined;
      return undefined;
    }
    const automatic = options?.automatic === true;
    if (tracked.inFlight) return tracked.inFlight;
    if (automatic) {
      // 已结算的 UNKNOWN 不再由 500ms 轮询反复刷 command.read；原读仍在途时也直接等待其回调，不发竞争读。
      if (tracked.settledUnknown || tracked.lateReadPending || tracked.autoReads >= 3) {
        return undefined;
      }
      tracked.autoReads += 1;
    }
    const write = connection.write;
    const deadlineMs = 10_000;
    const run = (async (): Promise<BrowserAck | undefined> => {
      const readPromise = write("command.read", { commandId: tracked.commandId }, tracked.context);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let receipt: unknown;
      try {
        receipt = await Promise.race([
          readPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                Object.assign(Error("Browser command recovery timed out"), {
                  clientCode: "TIMEOUT",
                }),
              );
            }, deadlineMs);
          }),
        ]);
      } catch (error) {
        // 完成路径必须先核对 tracked 仍是当前未决打开；若原读已采纳或已切换会话，绝不重新置回 pendingOpen。
        if (this.pendingOpen !== tracked || this.connection !== connection) {
          if (
            tracked.adopted &&
            this.connection === connection &&
            this.pages.some((p) => equal(p, tracked.adopted!.state!.fence.page))
          ) {
            return tracked.adopted;
          }
          return undefined;
        }
        if (record(error) && error.clientCode === "TIMEOUT") {
          this.attachLateRead(tracked, readPromise);
          throw Object.assign(Error("Browser command failed"), {
            kind: "unknown",
            requestId: tracked.commandId,
          });
        }
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (this.connection !== connection) throw Error("Browser disconnected");
      if (this.pendingOpen !== tracked) {
        // 原打开已被原读或更新会话消费，绝不能用迟到的旧回执覆盖当前页面。
        if (
          tracked.adopted &&
          this.pages.some((p) => equal(p, tracked.adopted!.state!.fence.page))
        ) {
          return tracked.adopted;
        }
        return undefined;
      }
      const adopted = this.adoptOpenResult(tracked, receipt);
      if (adopted) return adopted;
      if (this.isCleanedOpenResult(tracked.commandId, receipt)) {
        this.pendingOpen = undefined;
        return undefined;
      }
      if (record(receipt)) {
        const state = record(receipt.browserResult)
          ? receipt.browserResult.admissionState
          : receipt.admissionState;
        if (state === "unknown") tracked.settledUnknown = true;
      }
      throw Object.assign(Error("Browser command failed"), {
        kind: "unknown",
        requestId: tracked.commandId,
      });
    })();
    tracked.inFlight = run;
    return run.finally(() => {
      if (tracked.inFlight === run) tracked.inFlight = undefined;
    });
  }
  private publish(
    state: BrowserState,
    navigation?: BrowserUpdated["navigation"],
    pages?: BrowserUpdated["pages"],
  ) {
    if (
      this.state &&
      sameSession(state.fence.page, this.state.fence.page) &&
      state.revision < this.state.revision
    )
      return;
    if (state.cleanupConfirmed) {
      this.detach(this.frames);
      this.detach(this.observation);
      this.pages = [];
    } else if (
      pages &&
      pages.every((p) => sameSession(state.fence.page, p)) &&
      pages.some((p) => equal(p, state.fence.page))
    ) {
      this.pages = pages;
    }
    // 同代排空可能直接被拒绝，静止画面不会重发。换代、失效和断连仍立即清空。
    if (
      !equal(this.state?.fence, state.fence) ||
      (state.phase !== "ready" && !(this.interactive && state.phase === "draining"))
    )
      this.onFrame?.();
    this.state = state;
    if (this.frames.current) this.frames.current.state = state;
    if (this.observation.current) this.observation.current.state = state;
    this.onState?.(state, navigation);
  }
  event(event: BrowserUpdated | BrowserInvalidated) {
    const slot =
      this.frames.current?.subscriptionId === event.subscriptionId ? this.frames : this.observation;
    const sub = slot.current;
    if (!sub || sub.subscriptionId !== event.subscriptionId) return;
    if (
      event.event === "browser.invalidated" ||
      !sameSession(event.state.fence.page, sub.state.fence.page)
    ) {
      void this.hide().catch(() => {});
      this.invalidate();
      return;
    }
    if (event.sequence !== sub.sequence + 1) {
      const revision = slot.revision + 1;
      void this.show(event.state.fence, slot === this.frames, true).catch(() => {
        if (slot.revision === revision) {
          void this.hide().catch(() => {});
          this.invalidate();
        }
      });
      return;
    }
    sub.sequence = event.sequence;
    // 两个订阅都能收到同一状态；帧流独有的导航元数据仍需投递。
    if (
      !event.navigation &&
      this.state &&
      (event.state.revision < this.state.revision ||
        (event.state.revision === this.state.revision &&
          (!event.pages ||
            (event.pages.length === this.pages.length &&
              event.pages.every((page, i) => equal(page, this.pages[i]))))))
    )
      return;
    for (const f of features) if (this.supports((f.prefix + "command") as Method)) f.event(event);
    this.publish(
      event.state,
      sub.stream?.codec === "hybrid" ? event.navigation : undefined,
      event.pages,
    );
  }
  async frame(bytes: ArrayBuffer) {
    const sub = this.frames.current;
    if (!sub) return;
    if (this.decoding) {
      this.queued = bytes;
      return;
    }
    const result = decodeBrowserFrame(bytes, sub, this.seq);
    if (!result) return;
    this.seq = result.header.seq;
    this.decoding = true;
    try {
      const image = await createImageBitmap(result.image);
      try {
        if (
          sub === this.frames.current &&
          sub.state.phase === "ready" &&
          equal(result.header.fence, sub.state.fence) &&
          image.width === result.header.width &&
          image.height === result.header.height
        )
          this.onFrame?.(image, result.header.viewport);
      } finally {
        image.close();
      }
    } catch {
      /* 丢弃损坏的图像。 */
    } finally {
      this.decoding = false;
      const next = this.queued;
      this.queued = undefined;
      if (next) void this.frame(next);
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
    // 恢复轮询受总墙钟上限约束（<= 10s），避免单次 command.read 超时叠加成几十秒到数十分钟的假死。
    const RECOVERY_POLL_DEADLINE_MS = 10_000;
    const RECOVERY_POLL_INTERVAL_MS = 100;
    const deadline = Date.now() + RECOVERY_POLL_DEADLINE_MS;
    const raceDeadline = <T>(promise: Promise<T>, remainingMs: number): Promise<T> => {
      if (remainingMs <= 0) {
        return Promise.reject(
          Object.assign(Error("Browser command recovery timed out"), { clientCode: "TIMEOUT" }),
        );
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(Error("Browser command recovery timed out"), { clientCode: "TIMEOUT" }),
            );
          }, remainingMs);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    };
    let lastTimedOutRead: Promise<unknown> | undefined;
    let timedOutLocally = false;
    while (
      record(result) &&
      result.admissionState === "pending" &&
      this.connection === connection
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOutLocally = true;
        result = { admissionState: "unknown", commandId };
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(RECOVERY_POLL_INTERVAL_MS, remaining)),
      );
      if (this.connection !== connection) throw Error("Browser disconnected");
      const pollRemaining = deadline - Date.now();
      if (pollRemaining <= 0) {
        timedOutLocally = true;
        result = { admissionState: "unknown", commandId };
        break;
      }
      let receipt: unknown;
      const readPromise = connection.write("command.read", { commandId }, context);
      try {
        receipt = await raceDeadline(readPromise, pollRemaining);
      } catch (pollError) {
        if ((record(pollError) && pollError.clientCode === "TIMEOUT") || Date.now() >= deadline) {
          timedOutLocally = true;
          lastTimedOutRead = readPromise;
          result = { admissionState: "unknown", commandId };
          break;
        }
        throw pollError;
      }
      if (!record(receipt)) throw Error("Invalid browser receipt");
      if (receipt.admissionState === "notFound" || receipt.admissionState === "unknown") {
        result = record(receipt.browserResult) ? receipt.browserResult : receipt;
        break;
      }
      if (
        method.endsWith(".command") &&
        (receipt.commandId !== commandId ||
          receipt.method !== method ||
          !record(receipt.browserResult))
      )
        throw Error("Invalid browser receipt");
      result = receipt.browserResult ?? receipt;
    }
    if (record(result) && result.admissionState === "pending") {
      timedOutLocally = true;
      result = { admissionState: "unknown", commandId };
    }
    if (!record(result)) throw Error("Invalid browser receipt");
    const ack = result as BrowserAck;
    const decision = commandDecision(result, "admit");
    if (decision.kind !== "continue") {
      if (method === "browser.session.open" && commandId) {
        if (this.isCleanedOpenResult(commandId, result)) {
          if (this.pendingOpen?.commandId === commandId) this.pendingOpen = undefined;
        } else {
          // 仅在未拿到清理证明时保留原 commandId；Host 已结算的 UNKNOWN 标为 settledUnknown 停止后台刷读。
          this.trackUnresolvedOpen(
            commandId,
            connection,
            context,
            !timedOutLocally && result.admissionState === "unknown",
            lastTimedOutRead,
          );
        }
      }
      // 拒绝回执可能先于 ready 事件到达。只结算原连接、原页面和原控制代际。
      if (
        result.admissionState === "rejected" &&
        ack.commandId === commandId &&
        connection === this.connection &&
        "fence" in params &&
        this.state &&
        equal(this.state.fence, params.fence) &&
        equal(params.fence.page.target, this.config.target)
      ) {
        const state = ack.state;
        if (
          state?.phase === "ready" &&
          state.owner === "human" &&
          state.cleanupConfirmed === false &&
          equal(state.fence, params.fence) &&
          Number.isSafeInteger(state.revision) &&
          state.revision > this.state.revision
        )
          this.publish(state);
        else if (
          state === undefined &&
          method.endsWith(".command") &&
          (this.frames.current || this.observation.current)
        )
          await this.show(params.fence, !!this.frames.current, true);
      }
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
    if (method === "browser.session.open") {
      if (this.pendingOpen?.commandId === commandId) this.pendingOpen = undefined;
      this.pages = [ack.state.fence.page];
    }
    if (tabChange) this.pages = result.pages as BrowserFence["page"][];
    if (ack.state.cleanupConfirmed) this.pages = [];
    if (!("op" in params && params.op === "input" && equal(ack.state, this.state)))
      this.publish(ack.state);
    if (this.connection !== connection) throw Error("Browser disconnected");
    return result as Result<M>;
  }
  async open(initialUrl?: string) {
    if (this.pendingOpen) {
      const adopted = await this.reconcileOpen();
      if (adopted) return adopted;
    }
    return this.call(
      "browser.session.open",
      {
        target: this.config.target,
        viewport: { width: 800, height: 600, scale: this.interactive ? 2 : 1 },
        ...(initialUrl ? { initialUrl } : {}),
      },
      crypto.randomUUID(),
    );
  }
  async show(fence: BrowserFence, frames = true, refresh = false) {
    const slot = frames ? this.frames : this.observation;
    if (!refresh && slot.pending) return slot.pending;
    if (!refresh && slot.current) return;
    const pending = this.subscribe(fence, slot);
    slot.pending = pending;
    try {
      await pending;
    } finally {
      if (slot.pending === pending) slot.pending = undefined;
    }
  }
  private async subscribe(fence: BrowserFence, slot: SubscriptionSlot) {
    const frames = slot === this.frames;
    const revision = ++slot.revision;
    const connection = this.connection;
    const sub = await this.call("browser.session.subscribe", {
      page: fence.page,
      frames,
      ...(frames && this.interactive ? { codec: "hybrid" as const, maxFps: 60 } : {}),
    });
    if (
      frames !== !!sub.stream ||
      revision !== slot.revision ||
      !equal(sub.state.fence.page, fence.page)
    ) {
      await this.closeSubscription(sub, connection);
      if (revision === slot.revision) throw Error("Browser subscription mismatch");
      return;
    }
    const previous = slot.current;
    if (frames) this.seq = 0;
    slot.current = sub;
    const snapshot = sub.state;
    if (
      this.state &&
      sameSession(this.state.fence.page, snapshot.fence.page) &&
      this.state.revision > snapshot.revision
    ) {
      sub.state = this.state;
    } else this.publish(snapshot, undefined, sub.pages);
    if (previous) await this.closeSubscription(previous, connection);
  }
  private detach(slot: SubscriptionSlot) {
    slot.pending = undefined;
    slot.revision++;
    const sub = slot.current;
    slot.current = undefined;
    return sub;
  }
  private async closeSubscription(
    sub?: BrowserSessionSubscribeResult,
    connection = this.connection,
  ) {
    if (sub)
      await connection?.request(
        "subscription.close",
        { subscriptionId: sub.subscriptionId },
        this.config.target,
      );
  }
  async suspendFrames() {
    const sub = this.detach(this.frames);
    this.queued = undefined;
    this.onFrame?.();
    await this.closeSubscription(sub);
  }
  async hide() {
    const observer = this.detach(this.observation);
    await Promise.all([this.suspendFrames(), this.closeSubscription(observer)]);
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
