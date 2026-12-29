import type {
  BrowserCaptureResult, BrowserFence, BrowserPage, BrowserSelectResult,
  BrowserState, BrowserTarget,
} from "../../generated/host-protocol.ts";

export type BrowserCommandExpectation = {
  commandId: string;
  method: string;
  op?: string;
  target: BrowserTarget;
  expectedFence?: BrowserFence;
  expectedRevision?: number;
  expectedOwner?: BrowserState["owner"];
  expectedPageIdArg?: string;
  wasTabChange?: boolean;
  wasControlChange?: boolean;
};

export type BrowserCommandAck = BrowserCaptureResult & BrowserSelectResult & {
  method?: string;
  op?: string;
  pages?: BrowserPage[];
};

function sameTarget(a: BrowserTarget, b: BrowserTarget): boolean {
  return !!a && !!b && a.projectId === b.projectId &&
    a.serviceGeneration === b.serviceGeneration && a.threadId === b.threadId;
}

export function sameBrowserSession(a?: BrowserPage, b?: BrowserPage): boolean {
  return !!a && !!b && a.sessionId === b.sessionId && a.providerGeneration === b.providerGeneration &&
    sameTarget(a.target, b.target);
}

function samePage(a: BrowserPage, b: BrowserPage) {
  return sameBrowserSession(a, b) && a.pageId === b.pageId;
}

function counter(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function matchesState(pending: BrowserCommandExpectation, state: BrowserState, current?: BrowserState) {
  const { fence, revision } = state;
  const expected = pending.expectedFence;
  if (!fence?.page?.pageId || !fence.page.sessionId || !fence.page.providerGeneration ||
      !sameTarget(fence.page.target, pending.target) ||
      ![revision, fence.controlEpoch, fence.pageGeneration, fence.documentGeneration].every(counter) ||
      revision < Math.max(pending.expectedRevision ?? 0, current?.revision ?? 0)) return false;
  if (current && (!sameBrowserSession(fence.page, current.fence.page) ||
      fence.controlEpoch < current.fence.controlEpoch)) return false;
  if (!expected) return pending.method === "browser.session.open";
  if (fence.controlEpoch < expected.controlEpoch || !sameBrowserSession(fence.page, expected.page)) return false;
  if (!pending.wasTabChange && (!samePage(fence.page, expected.page) ||
      (current && !samePage(fence.page, current.fence.page)))) return false;
  // 切换标签可以换页，导航可以推进文档代次，但同页不能退回更早的代次。
  return [expected, current?.fence].every(base => !base || !samePage(base.page, fence.page) ||
    fence.pageGeneration > base.pageGeneration ||
    (fence.pageGeneration === base.pageGeneration && fence.documentGeneration >= base.documentGeneration));
}

function matchesSuccess(pending: BrowserCommandExpectation, ack: BrowserCommandAck, state: BrowserState) {
  const { method, op, expectedFence: expected } = pending;
  const { fence, owner, phase, cleanupConfirmed } = state;
  if (method === "browser.close") return cleanupConfirmed === true && phase === "closed" &&
    (!pending.expectedOwner || owner === pending.expectedOwner);
  if (pending.wasTabChange) {
    if (!Array.isArray(ack.pages) || !ack.pages.every(p => sameBrowserSession(fence.page, p)) ||
        (!cleanupConfirmed && !ack.pages.some(p => samePage(fence.page, p))) ||
        (op === "selectPage" && fence.page.pageId !== pending.expectedPageIdArg)) return false;
    if (cleanupConfirmed) return op === "closeTab" && phase === "closed" && ack.pages.length === 0;
  }
  if (phase !== "ready" || cleanupConfirmed !== false || (owner !== "agent" && owner !== "human")) return false;
  if (pending.expectedOwner && owner !== pending.expectedOwner) return false;
  if (pending.wasControlChange && (!expected || fence.controlEpoch <= expected.controlEpoch)) return false;
  if (method === "browser.capture" || method === "browser.select") {
    if (owner !== "human" || !expected || fence.controlEpoch !== expected.controlEpoch ||
        fence.pageGeneration !== expected.pageGeneration || fence.documentGeneration !== expected.documentGeneration) return false;
    if (method === "browser.capture") return !!ack.captureId && ack.mime === "image/png" &&
      /^areal:\/\/blob\/[a-f0-9]{64}$/.test(ack.mediaRef ?? "") && !!ack.width && !!ack.height;
    if (op === "pick") return !!ack.selectionId && !!ack.rect;
  }
  return true;
}

// command.read 外层已验证原 ID 和方法，内层可省略这些字段，但不能与原操作冲突。
export function browserCommandOutcome(
  pending: BrowserCommandExpectation, ack: BrowserCommandAck, current: BrowserState | undefined,
  path: "direct" | "recovery",
): "accepted" | "rejected" | "dead" | "unknown" | "invalid" {
  const { commandId, method, op } = pending;
  const { state, admissionState, submissionUnknown } = ack;
  if ((path === "direct" || ack.commandId !== undefined) && ack.commandId !== commandId) return "invalid";
  if ((ack.method !== undefined && ack.method !== method) || (ack.op !== undefined && ack.op !== op)) return "invalid";
  if (admissionState === "accepted") {
    if (state && !matchesState(pending, state, current)) return "invalid";
    if (submissionUnknown !== false) return "unknown";
    if (path === "direct" && method.endsWith(".command") && (!op || ack.method !== method || ack.op !== op)) return "invalid";
    return state && matchesSuccess(pending, ack, state) ? "accepted" : "invalid";
  }
  if (admissionState === "pending") return "unknown";
  // 准入后拒绝导航或标签操作不能证明页面已失效。关闭也必须先确认清理。
  const page = pending.expectedFence?.page;
  if (method !== "browser.close" && page && sameTarget(page.target, pending.target) &&
      ack.commandId === commandId && ack.error?.code !== "CONTROL_BUSY" &&
      (!current || samePage(page, current.fence.page)) && (!state || samePage(page, state.fence?.page)) &&
      (state?.cleanupConfirmed === true || ack.error?.code === "PROVIDER_LOST" || state?.phase === "failed")) return "dead";
  return submissionUnknown === false && ["rejected", "notFound", "failed"].includes(admissionState)
    ? "rejected" : "unknown";
}
