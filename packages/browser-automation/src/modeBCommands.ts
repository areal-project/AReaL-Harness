import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserAction } from "./host-tool-types.js";
import type { Dialog } from "playwright-core";
import { browserCommandSchema, type BrowserCommand } from "./upstream/schema/commands.js";
import { classifyTypeOutcome, edit } from "./modeBType.js";
import { failure, success, unconfirmed } from "./host-tool.js";
import { interruptCapture } from "./modeBCapture.js";
import type { ModeBSidecar } from "./modeBSidecar.js";

export { classifyTypeOutcome };
const refused = new Set(["evaluate", "recordingStart", "recordingStatus", "recordingCancel"]);
export const methods = browserCommandSchema.options
  .map((option) => option.shape.method.value)
  .filter((name) => !refused.has(name) && name !== "fill" && name !== "waitFor");
export function parseCommand(args: unknown, pageId: string) {
  if (!args || typeof args !== "object" || !("operation" in args) || args.operation !== "command")
    return;
  if (Object.keys(args).length !== 2 || !("parameters" in args)) throw Error("INVALID_PARAMS");
  const params = args.parameters;
  if (
    !params ||
    typeof params !== "object" ||
    Object.keys(params).length !== 2 ||
    !("pageId" in params) ||
    params.pageId !== pageId ||
    !("command" in params)
  )
    throw Error("INVALID_PARAMS");
  const command = browserCommandSchema.parse(params.command);
  if (command.method === "fill" || command.method === "waitFor") throw Error("INVALID_PARAMS");
  return command;
}
export function actionCommand(a: BrowserAction): BrowserCommand {
  switch (a.kind) {
    case "click":
    case "hover":
      return { method: a.kind, ref: a.ref };
    case "fill":
      return { method: "fill", ref: a.ref, value: a.value };
    case "selectOption":
      return { method: "select", ref: a.ref, values: [a.value] };
    case "setChecked":
      return { method: "check", ref: a.ref, checked: a.checked };
    case "press":
      return { method: "press", ref: a.ref, key: a.key };
    case "scroll":
      return { method: "scroll", x: a.deltaX, y: a.deltaY };
    case "drag":
      return { method: "drag", from: { x: a.fromX, y: a.fromY }, to: { x: a.toX, y: a.toY } };
    case "clickAt":
      return { method: "click", x: a.x, y: a.y };
    case "pressAt":
      return { method: "press", key: a.key };
  }
}
type Point = { x: number; y: number };
type Bound = { backendNodeId: number; rect: Point & { width: number; height: number } };
type Inputs = {
  side: ModeBSidecar;
  check: () => void;
  resolve: (ref: string) => number;
  pageId: string;
};
export type WorkspaceCommand = (command: BrowserCommand) => Promise<unknown>;
const allowedKey =
  /^(Enter|Tab|Escape|Backspace|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|Delete|[a-zA-Z0-9])$/;
const denied = () =>
  failure("privacy_blocked", "Operation unavailable under browser privacy policy");
const safe = (condition: unknown) => {
  if (!condition) throw Error("target_unavailable");
};
function bounded(point: Point, width: number, height: number) {
  safe(
    Number.isFinite(point.x) &&
      Number.isFinite(point.y) &&
      point.x >= 0 &&
      point.y >= 0 &&
      point.x < width &&
      point.y < height,
  );
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

export class PageCommands {
  private dialog?: { id: string; handle: Dialog };
  constructor(readonly side: ModeBSidecar) {
    side.page.on("dialog", (handle) => {
      interruptCapture(side.page);
      if (
        side.snapshot().owner !== "agent" ||
        this.dialog ||
        !["alert", "confirm"].includes(handle.type())
      ) {
        void handle.dismiss().catch(() => {});
        return;
      }
      this.dialog = { id: randomUUID(), handle };
    });
  }
  get pending() {
    return !!this.dialog;
  }
  async dismiss() {
    const pending = this.dialog;
    this.dialog = undefined;
    if (pending) await pending.handle.dismiss();
  }
  async bind(
    command: BrowserCommand,
    { side, check, resolve, pageId }: Inputs,
    observe: () => Promise<unknown>,
    workspace: WorkspaceCommand,
  ) {
    const { page, input } = side;
    const method = command.method;
    if ("modifiers" in command && command.modifiers?.length) throw Error("unsupported_modifier");
    const action = command.method === "playwright" ? command.action : undefined;
    const locator = action?.name === "locator" ? action : undefined;
    const block =
      refused.has(method) ||
      action?.name === "evaluate" ||
      locator?.operation === "evaluate" ||
      locator?.expression !== undefined ||
      action?.name === "downloadPath" ||
      action?.name === "fileChooserSetFiles" ||
      locator?.operation === "downloadMedia";
    const dialog = this.dialog;
    if (block) return { execute: async () => denied() };
    if (
      dialog &&
      ![
        "getDialog",
        "handleDialog",
        "playwrightWaitForTimeout",
        "turnEnded",
        "cancelRequest",
        "close",
        "closeSession",
      ].includes(method)
    )
      throw Error("dialog_pending");
    if (
      "tabId" in command &&
      command.tabId !== undefined &&
      !["activateTab", "claimTab", "markHandoff", "markDeliverable", "close", "finalize"].includes(
        method,
      )
    )
      safe(command.tabId === pageId);
    const refs = new Map<string, Bound>();
    const at = async (point: Point) => {
      const { cssVisualViewport: v } = await input.send("Page.getLayoutMetrics");
      const p = bounded(point, v.clientWidth, v.clientHeight);
      const doc = await side.documentPoint(p.x, p.y);
      const hit = await side.hit(doc.x, doc.y);
      check();
      return { ...hit, ...p };
    };
    const bind = async (key: string, id?: number, nodeId?: number) => {
      const { quads } = await input.send("DOM.getContentQuads", { backendNodeId: id, nodeId });
      for (const q of quads.slice(0, 64)) {
        const point = { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
        const hit = await at(point).catch(() => undefined);
        if (!hit || (id !== undefined && hit.backendNodeId !== id)) continue;
        if (nodeId !== undefined) {
          // 用节点身份核对命中目标，避免 describeNode 取回表单的 value 属性。
          const { nodeIds } = await input.send("DOM.pushNodesByBackendIdsToFrontend", {
            backendNodeIds: [hit.backendNodeId],
          });
          if (nodeIds[0] !== nodeId) continue;
        }
        refs.set(key, hit);
        return hit;
      }
      throw Error("target_unavailable");
    };
    const target = async (key: string, ref?: string, p?: Point) => {
      if (ref) return bind(key, resolve(ref));
      if (p) {
        const hit = await at(p);
        refs.set(key, hit);
        return hit;
      }
    };
    let point;
    if ("ref" in command || ["click", "hover", "elementInfo"].includes(method)) {
      point = await target(
        "main",
        "ref" in command ? command.ref : undefined,
        "x" in command && typeof command.x === "number" && typeof command.y === "number"
          ? { x: command.x, y: command.y }
          : undefined,
      );
    }
    if (action?.name === "elementInfo" || action?.name === "elementScreenshot")
      point = await target("main", undefined, action);
    if (command.method === "cuaScroll") point = await target("main", undefined, command);
    if (command.method === "domCuaScroll" && command.nodeId)
      point = await target("main", command.nodeId);
    const path: (Point | undefined)[] = [];
    if (command.method === "drag")
      path.push(
        await target("from", command.fromRef, command.from),
        await target("to", command.toRef, command.to),
      );
    if (command.method === "cuaDrag") {
      safe(command.path.length >= 2 && command.path.length <= 64);
      for (const [i, p] of command.path.entries()) path.push(await target(String(i), undefined, p));
    }
    // 选择器仅用于匹配当前主文档，读取内容始终经由过滤后的 AX 投影。
    let count = 0;
    if (locator) {
      safe(
        locator.selector.length <= 2000 &&
          !locator.force &&
          /^[a-zA-Z0-9_.# >-]+$/.test(locator.selector),
      );
      const { root } = await input.send("DOM.getDocument", { depth: 0 });
      const { nodeIds } = await input.send("DOM.querySelectorAll", {
        nodeId: root.nodeId,
        selector: locator.selector,
      });
      count = nodeIds.length;
      if (!["count", "waitFor", "isVisible"].includes(locator.operation)) {
        safe(count === 1);
        point = await bind("main", undefined, nodeIds[0]);
      }
    }
    const focused = command.method === "type" && !command.ref;
    if (focused) {
      const { root } = await input.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await input.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: ":focus",
      });
      if (nodeId) point = await bind("main", undefined, nodeId);
    }
    const selected = point;
    const signature = createHash("sha256")
      .update(JSON.stringify([dialog?.id, [...refs], count]))
      .digest("hex");
    const execute = async () => {
      check();
      const done = (value: unknown = {}) => success({ pageId, ok: true, value });
      const operate = async (run: () => Promise<void | ReturnType<typeof classifyTypeOutcome>>) => {
        const outcome = await side.agentInput(async () => {
          check();
          return run();
        });
        check();
        if (typeof outcome !== "string") return done({ dispatch: "confirmed" });
        if (outcome === "matched" || outcome === "length_verified")
          return done({ dispatch: "confirmed", outcome });
        const result = unconfirmed(method, "type_" + outcome);
        result.contentItems[0].text = "Text entry: " + outcome + ". " + result.contentItems[0].text;
        return result;
      };
      const key = (value: string) => {
        safe(allowedKey.test(value));
        return page.keyboard.press(value);
      };
      const click = async (double = false, button: "left" | "right" | "middle" = "left") => {
        if (!selected) throw Error("target_unavailable");
        await page.mouse.click(selected.x, selected.y, { button, clickCount: double ? 2 : 1 });
      };
      const scroll = async (dx: number, dy: number) => {
        safe(Math.abs(dx) <= 4096 && Math.abs(dy) <= 4096);
        if (selected) await page.mouse.move(selected.x, selected.y);
        await page.mouse.wheel(dx, dy);
      };
      const field = async (operation: string, value: unknown) => {
        const typing = operation === "fill" || operation === "type";
        if (typing && !selected) return classifyTypeOutcome();
        if (!selected) throw Error("target_unavailable");
        const { frameTree } = await input.send("Page.getFrameTree");
        const { executionContextId } = await input.send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: "areal-form-input",
        });
        const { object } = await input.send("DOM.resolveNode", {
          backendNodeId: selected.backendNodeId,
          executionContextId,
        });
        if (!object.objectId) throw Error("target_unavailable");
        try {
          check();
          if (typing) {
            safe(typeof value === "string" && value.length <= 4096);
            const { result, exceptionDetails } = await input.send("Runtime.callFunctionOn", {
              objectId: object.objectId,
              silent: true,
              functionDeclaration: edit.toString(),
              arguments: [{ value: operation }, { value }, { value: focused }],
              awaitPromise: true,
              returnByValue: true,
            });
            return classifyTypeOutcome(exceptionDetails ? undefined : result.value);
          }
          const { result, exceptionDetails } = await input.send("Runtime.callFunctionOn", {
            objectId: object.objectId,
            silent: true,
            functionDeclaration: `function(op,value){
             if(!this.isConnected||this.matches(":disabled,[readonly]")||/password|secret|token|otp|one.time|credit.card|cc-|cvv/i.test([this.name,this.id,this.autocomplete,this.getAttribute("aria-label")].join(" ")))return false;
             if(op==="select"&&this instanceof HTMLSelectElement&&Array.isArray(value)){
               if(!this.multiple&&value.length!==1||value.some(v=>![...this.options].some(o=>o.value===v&&!o.disabled)))return false;
               for(const o of this.options)o.selected=value.includes(o.value);
             }else if(op==="check"&&this instanceof HTMLInputElement&&this.type==="checkbox"&&typeof value==="boolean"){
               if(this.checked!==value)this.click();return this.checked===value;
             }else return false;
             this.dispatchEvent(new Event("input",{bubbles:true}));this.dispatchEvent(new Event("change",{bubbles:true}));return true;
           }`,
            arguments: [{ value: operation }, { value }],
            returnByValue: true,
          });
          safe(!exceptionDetails && result.value === true);
        } finally {
          await input.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
        }
      };
      const focus = async () => {
        if (selected) await input.send("DOM.focus", { backendNodeId: selected.backendNodeId });
        check();
      };
      const timeout = Math.min(
        5000,
        action && "timeoutMs" in action ? (action.timeoutMs ?? 3000) : 3000,
      );
      switch (command.method) {
        case "getDialog":
          return done(dialog ? { type: dialog.handle.type(), id: dialog.id } : null);
        case "handleDialog": {
          if (!dialog || dialog !== this.dialog || command.promptText !== undefined)
            return failure("dialog_unavailable", "No matching dialog");
          if (command.accept) await dialog.handle.accept();
          else await dialog.handle.dismiss();
          this.dialog = undefined;
          check();
          return done({ accepted: command.accept });
        }
        case "turnEnded":
        case "cancelRequest":
          await this.dismiss();
          return workspace(command);
        case "snapshot":
          return observe();
        case "playwrightWaitForTimeout":
          safe(command.timeoutMs <= 8000);
          await delay(command.timeoutMs);
          check();
          return done();
        case "click":
          return operate(() => click(command.doubleClick, command.button));
        case "hover":
          return operate(async () => {
            if (!selected) throw Error();
            await page.mouse.move(selected.x, selected.y);
          });
        case "elementInfo":
          return done({ rect: selected?.rect });
        case "check":
          return operate(() => field("check", command.checked ?? true));
        case "select":
          return operate(() => field("select", command.values));
        case "fill":
          return operate(() => field("fill", command.value));
        case "type":
          return operate(() => field("type", command.text));
        case "press":
          return operate(async () => {
            await focus();
            await key(command.key);
          });
        case "cuaKeypress":
          return operate(async () => {
            safe(command.keys.length === 1);
            await key(command.keys[0]);
          });
        case "scroll":
          return operate(() => scroll(command.x ?? 0, command.y ?? 0));
        case "domCuaScroll":
        case "cuaScroll":
          return operate(() => scroll(command.scrollX, command.scrollY));
        case "drag":
        case "cuaDrag":
          return operate(async () => {
            if (!path[0]) throw Error();
            await page.mouse.move(path[0].x, path[0].y);
            await page.mouse.down();
            try {
              for (const point of path.slice(1)) {
                if (!point) throw Error();
                check();
                await page.mouse.move(point.x, point.y, { steps: 4 });
              }
            } finally {
              await page.mouse.up();
            }
          });
        case "screenshot":
          return this.image(check, command.clip ?? selected?.rect, command.fullPage);
        case "playwright": {
          const a = command.action;
          switch (a.name) {
            case "domSnapshot":
              return observe();
            case "elementInfo":
              return done({ rect: selected?.rect });
            case "elementScreenshot":
              return this.image(check, selected?.rect);
            case "waitForLoadState":
              if (a.state === "networkidle") return denied();
              await page.waitForLoadState(a.state, { timeout });
              break;
            case "waitForURL":
              if (a.waitUntil === "networkidle") return denied();
              await page.waitForURL(a.url, { timeout, waitUntil: a.waitUntil });
              break;
            case "locator": {
              const l = page.locator("css=" + a.selector);
              switch (a.operation) {
                case "count":
                  return done(count);
                case "isVisible":
                  return done(await l.isVisible());
                case "isEnabled":
                  return done(await l.isEnabled({ timeout }));
                case "waitFor":
                  await l.waitFor({ state: a.state, timeout });
                  break;
                case "click":
                case "dblclick":
                  return operate(() => click(a.operation === "dblclick", a.button));
                case "press":
                  return operate(async () => {
                    await focus();
                    await key(String(a.value));
                  });
                case "fill":
                  return operate(() => field("fill", a.value));
                case "setChecked":
                  return operate(() => field("check", a.checked));
                case "selectOption":
                  return operate(() =>
                    field(
                      "select",
                      a.selections?.map((s) => s.value),
                    ),
                  );
                case "innerText":
                case "textContent":
                case "allTextContents":
                  return observe();
                default:
                  return denied();
              }
              break;
            }
            default:
              return denied();
          }
          check();
          return done();
        }
        default:
          return workspace(command);
      }
    };
    return { signature, execute };
  }
  private async image(check: () => void, clip?: Bound["rect"], fullPage = false) {
    if (fullPage && clip) return denied();
    const result = await this.side.captureFrame("png", clip, fullPage);
    if (!result.ok) return failure("capture_blocked", "Capture blocked");
    try {
      check();
      if (result.buffer.length > 1400000 || (await this.side.devtoolsActive())) return denied();
      check();
      return { captureId: randomUUID(), bytes: result.buffer.toString("base64") };
    } finally {
      result.buffer.fill(0);
    }
  }
}
