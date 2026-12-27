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
import type { BrowserAction, WaitParameters } from "./host-tool-types.js";
import {
  PageCommands,
  actionCommand,
  methods,
  parseCommand,
  type WorkspaceCommand,
} from "./modeBCommands.js";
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
  readonly commands: PageCommands;
  private echo?: Approval;
  private plan?: { summary: unknown; fence: Fence; args: unknown; expires: number };
  private snapshot?: { id: string; refs: Map<string, number>; fence: Fence };
  private readonly events: { kind: string; sequence: number; type: string; status?: number }[] = [];
  private sequence = 0;
  constructor(private readonly side: ModeBSidecar) {
    this.commands = new PageCommands(side);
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
    workspace: WorkspaceCommand = async () => failure("unavailable", "Session unavailable"),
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
    const command = parseCommand(args, pageId);
    if (command) {
      const bound = await this.commands.bind(
        command,
        {
          side,
          check,
          pageId,
          resolve: (ref) => {
            const current = this.snapshot;
            requireCurrent(current && isDeepStrictEqual(current.fence, fence));
            const node = current.refs.get(ref);
            requireCurrent(node);
            return node;
          },
        },
        () =>
          this.observe(
            fence,
            check,
            command.method === "snapshot" ? { nodes: command.maxElements } : undefined,
          ),
        async (c) => {
          if (c.method === "capabilities") return success({ pageId, methods });
          if (c.method === "getState") return success(state());
          if (c.method === "navigate") {
            await navigate(c.url);
            return {
              ...success({ ...state(), documentGeneration: fence.documentGeneration + 1 }),
              documentChanged: true,
            };
          }
          return workspace(c);
        },
      );
      return this.approved(
        method,
        call,
        fence,
        { ...state(), ...(bound.signature ? { targetDigest: bound.signature } : {}) },
        bound.execute,
        check,
      );
    }
    if (
      args &&
      typeof args === "object" &&
      "operation" in args &&
      args.operation === "describe" &&
      "parameters" in args &&
      Object.keys(args).length === 2
    ) {
      const topic = (args.parameters as { topic?: string })?.topic;
      if (
        typeof topic === "string" &&
        Object.keys(args.parameters as object).length === 1 &&
        (methods.some((name) => topic === "command." + name) ||
          topic === "command.playwright.locator")
      ) {
        const describe = () =>
          success({ ...state(), topic, methods, operations, pages: [{ pageId }] });
        if (method === "item/tool/call" && !call.browserApproval) return describe();
        return this.approved(method, call, fence, state(), async () => describe(), check);
      }
    }
    requireCurrent(
      validToolInput(args) && args.operation !== "command" && operations.includes(args.operation),
    );
    requireCurrent(args.operation === "describe" || args.parameters.pageId === pageId);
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
    const resolve = (ref: string) => {
      const current = this.snapshot;
      requireCurrent(current && isDeepStrictEqual(current.fence, fence));
      const node = current.refs.get(ref);
      requireCurrent(node);
      return node;
    };
    const bindAction = async (action: BrowserAction) => {
      requireCurrent(
        action.kind !== "pressAt" && !(action.kind === "press" && action.key === "Enter"),
      );
      return this.commands.bind(
        actionCommand(action),
        { side, check, pageId, resolve },
        () => this.observe(fence, check),
        workspace,
      );
    };
    const secondary =
      args.operation === "act" && !form && args.parameters.action.kind !== "click"
        ? await bindAction(args.parameters.action)
        : undefined;
    const wait = async ({ timeoutMs, condition }: WaitParameters) => {
      if (!condition) await delay(timeoutMs);
      else if (condition.kind === "documentReady")
        await side.page.waitForLoadState(
          condition.state === "complete" ? "load" : "domcontentloaded",
          { timeout: timeoutMs },
        );
      else {
        const id = resolve(condition.ref),
          deadline = performance.now() + timeoutMs;
        while (true) {
          check();
          const { nodes } = await side.input.send("Accessibility.getFullAXTree");
          const node = nodes.find((n) => n.backendDOMNodeId === id && !n.ignored);
          check();
          requireCurrent(node);
          if (condition.kind === "accessibleName") {
            const { result, refs } = await observeAx(
              side.input,
              { pageId, pageGeneration: fence.pageGeneration, controlEpoch: fence.controlEpoch },
              check,
            );
            if (
              result.nodes.some((n) => n.ref && refs.get(n.ref) === id && n.name === condition.name)
            )
              break;
          } else {
            const prop = node.properties?.find(
              (p) => p.name === (condition.kind === "enabled" ? "disabled" : "checked"),
            );
            if (
              condition.kind === "enabled"
                ? !prop?.value.value === condition.value
                : prop && String(prop.value.value) === String(condition.value)
            )
              break;
          }
          requireCurrent(performance.now() < deadline);
          await delay(50);
        }
      }
      check();
    };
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
      ...(secondary ? { targetDigest: secondary.signature } : {}),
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
            await wait(args.parameters);
            return success({ ...summary, matched: true });
          }
          case "runBatch": {
            const { steps, snapshotId } = args.parameters;
            requireCurrent(
              this.snapshot?.id === snapshotId && isDeepStrictEqual(fence, this.snapshot.fence),
            );
            const receipts = [];
            for (const step of steps) {
              if (step.operation === "wait") await wait(step);
              else {
                this.echo = undefined;
                const action = await bindAction(step.action);
                const receipt = await action.execute();
                requireCurrent(
                  receipt &&
                    typeof receipt === "object" &&
                    "success" in receipt &&
                    receipt.success === true,
                );
              }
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
            if (secondary) return secondary.execute();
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
        // 审批只展示脱敏副本。执行仍按原参数和目标摘要逐项校验。
        ...JSON.parse(
          JSON.stringify(args, function (key, value) {
            if (
              (key === "text" && this.method === "type") ||
              (key === "value" && [this.operation, this.kind, this.method].includes("fill"))
            )
              return "[redacted]";
            return value;
          }),
        ),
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
