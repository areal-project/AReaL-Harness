/**
 * 浏览器形态 B（独立受控 Chromium + 右栏轻量实时预览 + 一键接管真 Chrome 窗口）控制面契约：
 * 将「工具控制权（租约、prepare/execute/cancel、代际围栏、文档授权）」与「呈现/人工接管层」严格解耦，
 * 覆盖四条硬验收场景：
 * 1. 批准后用户抢占（post-approval user preemption）
 * 2. 拖动中失焦自动收敛释放（focus loss during drag）
 * 3. 页面换代后旧回调拒绝写状态（stale callback after page generation change）
 * 4. 关闭后文档授权立即撤销（document grant revocation on close）
 */

export type BrowserPresentationMode = "preview_stream" | "human_takeover" | "closed";

export type BrowserControlOwner = "agent" | "transferring" | "human" | "closed";

export type ModeBPageIdentity = {
  pageId: string;
  pageGeneration: number;
  documentGeneration: number;
  controlEpoch: number;
};

export type ModeBPreparedPlan = {
  planId: string;
  operation: string;
  identity: ModeBPageIdentity;
  requiresGrantId?: string;
};

export type ModeBRejectionCode =
  | "user_preempted"
  | "page_generation_stale"
  | "control_epoch_stale"
  | "page_closed"
  | "plan_not_found"
  | "capture_blocked"
  | "grant_revoked";

export type ModeBDecision =
  | { ok: true; identity: ModeBPageIdentity }
  | { ok: false; code: ModeBRejectionCode; reason: string };

export type ModeBDragState = {
  active: boolean;
  pointerId?: string;
  origin?: { x: number; y: number };
  identity?: ModeBPageIdentity;
  lastReleaseReason?: "completed" | "focus_lost" | "user_preempted" | "page_closed";
};

export type ModeBDragGesture = {
  pointerId: string;
  identity: ModeBPageIdentity;
};

export type ModeBSnapshot = {
  identity: ModeBPageIdentity;
  owner: BrowserControlOwner;
  presentation: BrowserPresentationMode;
  drag: ModeBDragState;
  activeGrantIds: string[];
  pendingPlanIds: string[];
};

export type Invalidation =
  | "navigation"
  | "subframe"
  | "recreate"
  | "take"
  | "release"
  | "close"
  | "revoke"
  | "crash"
  | "disconnect"
  | "host_change"
  | "timeout";
type Transfer = Readonly<{ target: "human" | "agent"; fence: ModeBPageIdentity }>;

export class ModeBBrowserControlPlane {
  private readonly pageId: string;
  private documentGeneration = 1;
  private transfer?: Transfer;
  private pageGeneration = 1;
  private controlEpoch = 1;
  private owner: BrowserControlOwner = "agent";
  private presentation: BrowserPresentationMode = "preview_stream";
  private drag: ModeBDragState = { active: false };
  private readonly grants = new Set<string>();
  private readonly plans = new Map<string, ModeBPreparedPlan>();
  private planSeq = 0;

  constructor(pageId: string) {
    this.pageId = pageId;
  }

  identity(): ModeBPageIdentity {
    return {
      pageId: this.pageId,
      pageGeneration: this.pageGeneration,
      documentGeneration: this.documentGeneration,
      controlEpoch: this.controlEpoch,
    };
  }

  snapshot(): ModeBSnapshot {
    return {
      identity: this.identity(),
      owner: this.owner,
      presentation: this.presentation,
      drag: { ...this.drag },
      activeGrantIds: [...this.grants],
      pendingPlanIds: [...this.plans.keys()],
    };
  }

  /** 授予与当前页面生命周期绑定的文档/文件读取授权；关闭页面时强制全部撤销。 */
  grantDocument(grantId: string): boolean {
    if (this.owner !== "agent") return false;
    this.grants.add(grantId);
    return true;
  }

  hasActiveGrant(grantId: string): boolean {
    return this.owner !== "closed" && this.grants.has(grantId);
  }

  /** 准备一个受批准围栏保护的工具执行计划，绑定当前 pageGeneration 与 controlEpoch。 */
  prepareAction(
    operation: string,
    options?: { requiresGrantId?: string },
  ):
    | { ok: true; plan: ModeBPreparedPlan }
    | { ok: false; code: ModeBRejectionCode; reason: string } {
    if (this.owner === "closed") {
      return { ok: false, code: "page_closed", reason: "Browser page is closed" };
    }
    if (this.owner !== "agent") {
      return {
        ok: false,
        code: "user_preempted",
        reason: "Human takeover currently owns browser control",
      };
    }
    if (options?.requiresGrantId !== undefined && !this.grants.has(options.requiresGrantId)) {
      return {
        ok: false,
        code: "grant_revoked",
        reason: `Document grant ${options.requiresGrantId} is not active`,
      };
    }
    const plan: ModeBPreparedPlan = {
      planId: `modeb-plan-${++this.planSeq}`,
      operation,
      identity: this.identity(),
      ...(options?.requiresGrantId !== undefined
        ? { requiresGrantId: options.requiresGrantId }
        : {}),
    };
    this.plans.set(plan.planId, plan);
    return { ok: true, plan };
  }

  /** 按原计划执行前校验：必须同时满足页面未关闭、用户未抢占、代际/纪元一致、所需文档授权仍有效。 */
  executePreparedPlan(planId: string): ModeBDecision {
    const plan = this.plans.get(planId);
    if (!plan) {
      return {
        ok: false,
        code: "plan_not_found",
        reason: "Prepared plan not found or already consumed",
      };
    }
    this.plans.delete(planId);
    const check = this.validateCallback(plan.identity, plan.requiresGrantId);
    if (!check.ok) return check;
    return { ok: true, identity: this.identity() };
  }

  /** 校验任意异步回调（如导航/点击/截图回调）是否仍属于当前页面代际与控制纪元。 */
  validateCallback(callbackIdentity: ModeBPageIdentity, requiresGrantId?: string): ModeBDecision {
    if (this.owner === "closed") {
      return { ok: false, code: "page_closed", reason: "Browser page has been closed" };
    }
    if (
      callbackIdentity.pageId !== this.pageId ||
      callbackIdentity.pageGeneration !== this.pageGeneration ||
      callbackIdentity.documentGeneration !== this.documentGeneration
    ) {
      return {
        ok: false,
        code: "page_generation_stale",
        reason: `Callback pageGeneration ${callbackIdentity.pageGeneration} does not match current ${this.pageGeneration}`,
      };
    }
    if (this.owner !== "agent") {
      return {
        ok: false,
        code: "user_preempted",
        reason: "User preempted agent control after approval",
      };
    }
    if (callbackIdentity.controlEpoch !== this.controlEpoch) {
      return {
        ok: false,
        code: "control_epoch_stale",
        reason: `Callback controlEpoch ${callbackIdentity.controlEpoch} does not match current ${this.controlEpoch}`,
      };
    }
    if (requiresGrantId !== undefined && !this.grants.has(requiresGrantId)) {
      return {
        ok: false,
        code: "grant_revoked",
        reason: `Document grant ${requiresGrantId} has been revoked`,
      };
    }
    return { ok: true, identity: this.identity() };
  }

  beginTransfer(target: "human" | "agent"): Transfer {
    if (this.owner !== (target === "human" ? "agent" : "human"))
      throw new Error("Control transfer unavailable");
    this.invalidate(target === "human" ? "take" : "release");
    this.owner = "transferring";
    this.presentation = "preview_stream";
    this.transfer = { target, fence: this.identity() };
    return this.transfer;
  }

  verifyTransfer(token: Transfer) {
    const { controlEpoch, pageGeneration, documentGeneration } = token.fence;
    if (
      this.owner !== "transferring" ||
      this.transfer !== token ||
      controlEpoch !== this.controlEpoch ||
      pageGeneration !== this.pageGeneration ||
      documentGeneration !== this.documentGeneration
    )
      throw new Error("Stale transfer");
  }

  commitTransfer(token: Transfer) {
    this.verifyTransfer(token);
    this.transfer = undefined;
    this.owner = token.target;
    this.presentation = token.target === "human" ? "human_takeover" : "preview_stream";
    return this.identity();
  }

  /** 场景 2：开始拖拽与窗口失焦保护（绑定起手时的 pageGeneration + controlEpoch，防旧拖拽迟到回调释放新手势）。 */
  beginDrag(pointerId: string, origin: { x: number; y: number }): ModeBDecision {
    const check = this.validateCallback(this.identity());
    if (!check.ok) return check;
    this.drag = { active: true, pointerId, origin, identity: check.identity };
    return check;
  }

  /** 校验迟到的移动/结束拖拽回调是否仍属于当前活动手势，防止旧 epoch 的结束回调释放新拖拽。 */
  validateDrag(gesture?: ModeBDragGesture): ModeBDecision {
    if (!this.drag.active) {
      return { ok: false, code: "control_epoch_stale", reason: "No active drag gesture" };
    }
    const targetIdentity = gesture?.identity ?? this.drag.identity ?? this.identity();
    const check = this.validateCallback(targetIdentity);
    if (!check.ok) return check;
    if (
      gesture &&
      (this.drag.pointerId !== gesture.pointerId ||
        this.drag.identity?.controlEpoch !== gesture.identity.controlEpoch ||
        this.drag.identity?.pageGeneration !== gesture.identity.pageGeneration)
    ) {
      return {
        ok: false,
        code: "control_epoch_stale",
        reason: "Stale drag gesture cannot act on a newer drag",
      };
    }
    return check;
  }

  endDrag(gesture?: ModeBDragGesture): ModeBDecision {
    if (gesture) {
      const check = this.validateDrag(gesture);
      if (!check.ok) return check;
    }
    if (this.drag.active) {
      this.drag = { active: false, lastReleaseReason: "completed" };
    }
    return { ok: true, identity: this.identity() };
  }

  onWindowFocusLost(): boolean {
    if (!this.drag.active) return false;
    this.drag = { active: false, lastReleaseReason: "focus_lost" };
    return true;
  }

  invalidate(reason: Invalidation) {
    const revokedGrants = [...this.grants];
    if (this.owner === "closed") return { revokedGrants };
    this.transfer = undefined;
    this.grants.clear();
    this.plans.clear();
    this.controlEpoch++;
    if (this.drag.active)
      this.drag = {
        active: false,
        lastReleaseReason: reason === "take" ? "user_preempted" : "page_closed",
      };
    if (reason === "navigation" || reason === "recreate") this.documentGeneration++;
    if (reason === "recreate") this.pageGeneration++;
    if (reason === "timeout") {
      this.owner = "transferring";
      this.presentation = "closed";
    } else if (!["navigation", "subframe", "recreate", "take", "release"].includes(reason)) {
      this.owner = "closed";
      this.presentation = "closed";
    }
    return { revokedGrants };
  }

  advancePageGeneration() {
    this.invalidate("recreate");
    return this.identity();
  }

  closePage() {
    return this.invalidate("close");
  }
}
