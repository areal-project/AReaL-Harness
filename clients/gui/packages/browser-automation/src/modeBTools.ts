import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { failure, success, validToolInput } from "./host-tool.js";
import { classifySearch, observeAx, type Approval } from "./modeBAx.js";
import type { ModeBSidecar } from "./modeBSidecar.js";

type Fence = {
  page: { pageId: string; target: { threadId: string } };
  controlEpoch: number;
  documentGeneration: number;
  pageGeneration: number;
};
type ToolCall = {
  arguments: unknown;
  approvedDocument?: { scope: { canonicalFile: string; kind: string }; entryDigest: string };
  browserApproval?: { plan: unknown };
};
function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw Error("plan_stale");
}
const methods = ["getState", "capabilities", "snapshot"];
const operations = [
  "describe",
  "observe",
  "capture",
  "diagnostics",
  "wait",
  "runBatch",
  "command",
  "act",
  "navigate",
  "openDocument",
  "newPage",
];

export class BrowserTools {
  private echo?: Approval;
  private plan?: { summary: unknown; fence: Fence; args: unknown; expires: number };
  private snapshot?: { id: string; refs: Map<string, number>; fence: Fence };
  private readonly events: { kind: string; sequence: number; type: string; status?: number }[] = [];
  private sequence = 0;
  constructor(private readonly side: ModeBSidecar) {
    const record = (kind: string, type: string, status?: number) => {
      if (side.snapshot().owner !== "agent") return;
      this.events.push({ kind, type, sequence: ++this.sequence, status });
      if (this.events.length > 200) this.events.shift();
    };
    side.page.on("console", (event) => record("console", event.type()));
    side.page.on("response", (response) =>
      record("network", response.request().resourceType(), response.status()),
    );
    side.page.on("close", () => this.clear());
    side.page.on("framenavigated", () => this.clear());
  }
  clear() {
    this.echo = undefined;
    this.snapshot = this.plan = undefined;
    this.events.length = 0;
  }
  async dispatch(
    method: string,
    call: ToolCall,
    fence: Fence,
    valid: () => boolean,
    navigate: (
      url?: string,
      create?: boolean,
      submitted?: boolean,
    ) => Promise<{ pageId: string; tabs: unknown } | undefined>,
  ) {
    const { side } = this;
    const { pageId, target } = fence.page;
    const check = () => requireCurrent(valid() && side.snapshot().owner === "agent");
    check();
    requireCurrent(!(await side.devtoolsActive()));
    const args = call.arguments;
    const state = () => ({
      threadId: target.threadId,
      pageId,
      origin: new URL(side.page.url()).origin,
      controlEpoch: fence.controlEpoch,
      pageGeneration: fence.pageGeneration,
      documentGeneration: fence.documentGeneration,
    });
    const getState = isDeepStrictEqual(args, {
      operation: "command",
      parameters: { pageId, command: { method: "getState" } },
    });
    const capabilities = isDeepStrictEqual(args, {
      operation: "command",
      parameters: { pageId, command: { method: "capabilities" } },
    });
    const snapshot = isDeepStrictEqual(args, {
      operation: "command",
      parameters: { pageId, command: { method: "snapshot" } },
    });
    if (getState || capabilities || snapshot) {
      return this.approved(
        method,
        call,
        fence,
        state(),
        async () => {
          if (snapshot) return this.observe(fence, check);
          return success(getState ? state() : { methods });
        },
        check,
      );
    }
    requireCurrent(
      validToolInput(args) && args.operation !== "command" && operations.includes(args.operation),
    );
    requireCurrent(
      args.operation === "describe"
        ? Object.keys(args.parameters).length === 0
        : args.parameters.pageId === pageId,
    );
    const search = async () => {
      if (
        args.operation !== "act" ||
        args.parameters.action.kind !== "press" ||
        args.parameters.action.key !== "Enter"
      )
        return;
      const observed = this.snapshot;
      requireCurrent(
        observed &&
          observed.id === args.parameters.snapshotId &&
          isDeepStrictEqual(observed.fence, fence),
      );
      const backendNodeId = observed.refs.get(args.parameters.action.ref);
      requireCurrent(backendNodeId);
      const {
        frameTree: { frame },
      } = await side.input.send("Page.getFrameTree");
      const facts = await classifySearch(side.input, frame.id, backendNodeId);
      check();
      requireCurrent(
        facts &&
          facts.kind === "public_search" &&
          facts.method === "GET" &&
          facts.targetOrigin === new URL(frame.url).origin,
      );
      return { facts, backendNodeId, frameId: frame.id, loader: frame.loaderId };
    };
    const form = await search();
    const click = async () => {
      if (args.operation !== "act" || args.parameters.action.kind !== "click") return;
      const observed = this.snapshot;
      requireCurrent(
        observed &&
          args.parameters.snapshotId === observed.id &&
          isDeepStrictEqual(observed.fence, fence),
      );
      const node = observed.refs.get(args.parameters.action.ref);
      requireCurrent(node);
      const point = await side.refPoint(node);
      check();
      return point;
    };
    const targetPoint = await click();
    const summary = {
      ...state(),
      ...(targetPoint
        ? { targetDigest: createHash("sha256").update(JSON.stringify(targetPoint)).digest("hex") }
        : {}),
      ...(form
        ? {
            form: {
              method: "GET",
              origin: form.facts.targetOrigin,
              path: form.facts.targetPath,
              digest: createHash("sha256").update(JSON.stringify(form)).digest("hex"),
            },
          }
        : {}),
      ...(args.operation === "openDocument" ? { document: call.approvedDocument } : {}),
    };
    if (args.operation === "describe" && method === "item/tool/call" && !call.browserApproval) {
      // 未选择权限预设的 Core 只发送发现请求，不能借此分配或接管页面。
      check();
      return success({ ...summary, pages: [{ pageId }], operations, methods });
    }
    return this.approved(
      method,
      call,
      fence,
      summary,
      async () => {
        switch (args.operation) {
          case "describe":
            return success({ ...summary, pages: [{ pageId }], operations, methods });
          case "observe": {
            requireCurrent(!args.parameters.rootRef);
            return this.observe(fence, check, args.parameters.budget);
          }
          case "diagnostics": {
            const { kind, cursor = 0, limit = 50 } = args.parameters;
            const events = this.events
              .filter((e) => e.kind === kind && e.sequence > cursor)
              .slice(0, limit);
            return success({
              ...summary,
              kind,
              events,
              nextCursor: events.at(-1)?.sequence ?? cursor,
            });
          }
          case "capture": {
            const result = await side.captureFrame("png");
            if (!result.ok) return failure("capture_blocked", "Capture blocked");
            try {
              check();
              requireCurrent(result.buffer.length <= 1400000 && !(await side.devtoolsActive()));
              return { captureId: randomUUID(), bytes: result.buffer.toString("base64") };
            } finally {
              result.buffer.fill(0);
            }
          }
          case "newPage": {
            const opened = await navigate(args.parameters.url, true);
            requireCurrent(opened);
            return {
              ...success({ pageId: opened.pageId, dispatch: "confirmed" }),
              tabs: opened.tabs,
            };
          }
          case "openDocument":
          case "navigate": {
            await navigate(args.operation === "navigate" ? args.parameters.url : undefined);
            return {
              ...success({ ...state(), documentGeneration: fence.documentGeneration + 1 }),
              documentChanged: true,
            };
          }
          case "wait": {
            const { timeoutMs, condition } = args.parameters;
            if (condition?.kind === "documentReady")
              await side.page.waitForLoadState(
                condition.state === "complete" ? "load" : "domcontentloaded",
                { timeout: timeoutMs },
              );
            else if (!condition) await delay(timeoutMs);
            else return failure("unsupported_condition", "Unsupported condition");
            check();
            return success({ ...summary, matched: true });
          }
          case "runBatch": {
            const { steps, snapshotId } = args.parameters;
            requireCurrent(
              this.snapshot?.id === snapshotId && isDeepStrictEqual(fence, this.snapshot.fence),
            );
            const receipts = [];
            for (const step of steps) {
              requireCurrent(step.operation === "wait" && !step.condition);
              await delay(step.timeoutMs);
              check();
              receipts.push({ operation: step.operation, dispatch: "confirmed" });
            }
            return success({ ...summary, receipts });
          }
          case "act": {
            const { snapshotId, action } = args.parameters;
            const observed = this.snapshot;
            this.snapshot = undefined;
            requireCurrent(
              observed && observed.id === snapshotId && isDeepStrictEqual(fence, observed.fence),
            );
            this.echo = undefined;
            if (form) {
              const expiresAt = Date.now() + 30000;
              const { facts, frameId, backendNodeId } = form;
              const response = await side.submitSearch(frameId, backendNodeId, check);
              const url = new URL(response.url());
              requireCurrent(
                Date.now() < expiresAt &&
                  url.origin === facts.targetOrigin &&
                  url.pathname === facts.targetPath &&
                  isDeepStrictEqual([...url.searchParams], facts.submittedFields),
              );
              await navigate(undefined, false, true);
              this.echo = {
                ...facts,
                expiresAt,
                pageId,
                pageGeneration: fence.pageGeneration,
                controlEpoch: fence.controlEpoch,
              };
              return { ...success({ ...summary, dispatch: "confirmed" }), documentChanged: true };
            }
            requireCurrent(
              action.kind === "click" &&
                ["http:", "https:"].includes(new URL(side.page.url()).protocol),
            );
            requireCurrent(targetPoint);
            const { x, y } = targetPoint;
            check();
            const plan = side.prepareAction({ kind: "click", x, y });
            if (!plan.ok) return failure(plan.code, "Click preparation failed");
            const result = await side.executePreparedAction(plan.planId);
            if (!result.ok) return failure(result.code, "Click failed");
            check();
            return success({ ...summary, dispatch: "confirmed" });
          }
          default:
            return failure("unsupported", "Unsupported browser operation");
        }
      },
      check,
    );
  }

  private async observe(
    fence: Fence,
    check: () => void,
    budget?: { textBytes?: number; nodes?: number },
  ) {
    const { result, refs } = await observeAx(
      this.side.input,
      {
        pageId: fence.page.pageId,
        pageGeneration: fence.pageGeneration,
        controlEpoch: fence.controlEpoch,
      },
      check,
      budget,
      this.echo,
    );
    const observationId = randomUUID();
    this.snapshot = { id: observationId, refs, fence };
    return success({ ...result, pageId: fence.page.pageId, observationId });
  }

  private async approved(
    method: string,
    call: ToolCall,
    fence: Fence,
    state: object,
    execute: () => Promise<unknown>,
    check: () => void,
  ) {
    const { arguments: args, browserApproval } = call;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([fence, args, state]))
      .digest("hex");
    check();
    if (method === "areal/browser/prepare") {
      const summary = {
        ...state,
        ...(args as object),
        preparedActionId: randomUUID(),
        fingerprint,
      };
      this.plan = { summary, fence, args, expires: performance.now() + 30000 };
      return summary;
    }
    const plan = this.plan;
    this.plan = undefined;
    requireCurrent(
      method === "item/tool/call" &&
        plan &&
        performance.now() < plan.expires &&
        isDeepStrictEqual(plan.fence, fence) &&
        isDeepStrictEqual(plan.args, args) &&
        isDeepStrictEqual(plan.summary, browserApproval?.plan) &&
        (plan.summary as { fingerprint: string }).fingerprint === fingerprint,
    );
    return execute();
  }
}
