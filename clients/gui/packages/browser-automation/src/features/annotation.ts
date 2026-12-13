import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ModeBSidecar } from "../modeBSidecar.js";
import type { FeatureContext } from "./context.js";

const { validateEdit } = require("../../../../app/src/core/browser-style-trial.cjs") as {
  validateEdit(property: string, value: unknown): void;
};

type Input = {
  op: string;
  trialId?: string;
  revision?: number;
  captureId?: string;
  selectionId?: string;
  property?: string;
  value?: string;
};
type State = {
  steps: number;
  cursor: number;
  revision: number;
  stale: boolean;
  canUndo: boolean;
  canRedo: boolean;
  rejected?: boolean;
};

// 只在隔离世界保留原值。检查、写入和记录实际 CSSOM 值必须在同一次调用内完成。
function startTrial(node: HTMLElement) {
  if (
    !(node instanceof HTMLElement) ||
    !node.isConnected ||
    node.ownerDocument !== document ||
    node.matches("script,style,noscript,template,iframe,object,embed,input,textarea,select") ||
    node.isContentEditable
  )
    return null;
  const text =
    node.childNodes.length === 1 && node.firstChild instanceof Text ? node.firstChild : null;
  const view = () => {
    const chain = [];
    for (let frame: Window = window; ; frame = frame.parent) {
      const viewport = frame.visualViewport;
      const rect = frame.frameElement?.getBoundingClientRect();
      chain.push([
        frame.innerWidth,
        frame.innerHeight,
        frame.scrollX,
        frame.scrollY,
        frame.devicePixelRatio,
        viewport?.scale,
        viewport?.offsetLeft,
        viewport?.offsetTop,
        rect?.x,
        rect?.y,
        rect?.width,
        rect?.height,
      ]);
      if (frame === frame.parent) return chain;
    }
  };
  const geometry = JSON.stringify(view());
  const connected = () =>
    node.isConnected &&
    node.ownerDocument === document &&
    !node.isContentEditable &&
    JSON.stringify(view()) === geometry;
  type Value = { value: string; priority: string };
  type Change = { key: string; before: Value; after: Value };
  const read = (key: string): Value =>
    key === "text"
      ? { value: text?.data ?? "", priority: "" }
      : { value: node.style.getPropertyValue(key), priority: node.style.getPropertyPriority(key) };
  const write = (key: string, next: Value) => {
    if (key === "text") text!.data = next.value;
    else if (next.value) node.style.setProperty(key, next.value, next.priority);
    else node.style.removeProperty(key);
  };
  const original = new Map<string, Value>();
  for (const key of [
    "color",
    "background-color",
    "font-size",
    "font-weight",
    "font-family",
    "letter-spacing",
    "line-height",
    "width",
    "height",
    "text",
    ...["margin", "padding"].flatMap((p) =>
      ["top", "right", "bottom", "left"].map((s) => p + "-" + s),
    ),
  ]) {
    const value = read(key);
    if (value.value.length <= 500) original.set(key, value);
  }
  const same = (a: Value, b: Value) => a.value === b.value && a.priority === b.priority;
  const owns = (key: string, value: Value) =>
    (key !== "text" || (text && node.childNodes.length === 1 && node.firstChild === text)) &&
    same(read(key), value);
  const expected = new Map<string, Value>();
  const history: Change[][] = [];
  let cursor = 0,
    revision = 1,
    stale = false;
  const state = (rejected = false): State => ({
    revision,
    steps: history.length,
    cursor,
    stale,
    canUndo: !stale && cursor > 0,
    canRedo: !stale && cursor < history.length,
    rejected,
  });
  return ({ op, property, value }: Input) => {
    if (!connected() || [...expected].some(([key, val]) => !owns(key, val))) stale = true;
    if (op === "styleTrialState") return state();
    if (op === "clearStyleTrial") {
      if (connected())
        for (const [key, val] of expected) if (owns(key, val)) write(key, original.get(key)!);
      return state();
    }
    if (stale || revision >= 61) return state(true);
    if (op === "applyStyleTrial" && property && value) {
      if (cursor >= 20 || (property !== "text" && !CSS.supports(property, value)))
        return state(true);
      // 简写展开为长属性，才能逐项恢复原 priority 并保留外部改动。
      const keys =
        property === "margin" || property === "padding"
          ? ["top", "right", "bottom", "left"].map((side) => property + "-" + side)
          : [property];
      if (
        keys.some(
          (key) => !original.has(key) || !owns(key, expected.get(key) ?? original.get(key)!),
        )
      ) {
        stale = true;
        return state(true);
      }
      const before = keys.map(read);
      write(property, { value, priority: "" });
      const changes = keys
        .map((key, i) => ({ key, before: before[i], after: read(key) }))
        .filter((c) => !same(c.before, c.after));
      if (!changes.length) return state(true);
      history.splice(cursor++, history.length, changes);
      for (const change of changes) expected.set(change.key, change.after);
    } else {
      const undo = op === "undoStyleTrial";
      const step = history[undo ? cursor - 1 : cursor];
      if (!step || (!undo && op !== "redoStyleTrial")) return state(true);
      for (const change of step) {
        const next = undo ? change.before : change.after;
        write(change.key, next);
        expected.set(change.key, next);
      }
      cursor += undo ? -1 : 1;
    }
    revision++;
    return state();
  };
}

type Hit = Awaited<ReturnType<ModeBSidecar["hit"]>>;
type Trial = {
  id: string;
  objectId: string;
  epoch: number;
  revoked?: boolean;
  backendNodeId: number;
  state: State;
};
const trials = new WeakMap<ModeBSidecar, Trial>();
const reject = () => ({ confirmed: true, rejected: true, reason: "STALE_GENERATION" });
async function release(side: ModeBSidecar, trial: Trial) {
  trials.delete(side);
  await side.input.send("Runtime.releaseObject", { objectId: trial.objectId }).catch(() => {});
}

async function begin(
  side: ModeBSidecar,
  hit: Hit,
  point: { x: number; y: number },
  epoch: number,
  expectedFrame: string,
) {
  const cdp = side.input;
  const { frameId, backendNodeId } = await cdp.send("DOM.getNodeForLocation", point);
  if (
    frameId !== expectedFrame ||
    backendNodeId !== hit.backendNodeId ||
    !isDeepStrictEqual(await side.hit(point.x, point.y), hit)
  )
    return reject();
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "areal-human-style-trial",
  });
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId, executionContextId });
  if (!object.objectId) return reject();
  try {
    const { result } = await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function(){return (${startTrial.toString()})(this)}`,
      silent: true,
    });
    if (result.type !== "function" || !result.objectId) return reject();
    const trial: Trial = {
      id: randomUUID(),
      backendNodeId,
      objectId: result.objectId,
      epoch,
      state: { steps: 0, cursor: 0, revision: 1, stale: false, canUndo: false, canRedo: false },
    };
    trials.set(side, trial);
    return { confirmed: true, trialId: trial.id, revision: 1 };
  } finally {
    await cdp.send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
  }
}

async function invoke(side: ModeBSidecar, trial: Trial, input: Input) {
  const { result, exceptionDetails } = await side.input.send("Runtime.callFunctionOn", {
    objectId: trial.objectId,
    functionDeclaration: "function(input){return this(input)}",
    arguments: [{ value: input }],
    returnByValue: true,
    silent: true,
  });
  if (exceptionDetails || !result.value) throw Error("STALE_GENERATION");
  trial.state = result.value as State;
  return trial.state;
}

async function box(side: ModeBSidecar, trial: Trial) {
  const { model } = await side.input.send("DOM.getBoxModel", {
    backendNodeId: trial.backendNodeId,
  });
  const xs = model.border.filter((_, i) => !(i % 2)),
    ys = model.border.filter((_, i) => i % 2);
  const x = Math.floor((Math.max(...xs) + Math.min(...xs)) / 2),
    y = Math.floor((Math.max(...ys) + Math.min(...ys)) / 2);
  const { cssLayoutViewport: view } = await side.input.send("Page.getLayoutMetrics");
  if (
    x < 0 ||
    y < 0 ||
    x >= view.clientWidth ||
    y >= view.clientHeight ||
    (await side.hit(x + view.pageX, y + view.pageY)).backendNodeId !== trial.backendNodeId
  )
    throw Error("STALE_GENERATION");
  return model.border;
}

async function after(side: ModeBSidecar, trial: Trial, context: FeatureContext) {
  const check = async () =>
    !(await invoke(side, trial, { op: "styleTrialState" })).stale &&
    trial.state.cursor > 0 &&
    side.snapshot().owner === "human" &&
    side.snapshot().identity.controlEpoch === trial.epoch;
  if (!(await check())) return reject();
  const before = await box(side, trial);
  const png = await context.png();
  if (!png) return { blocked: true };
  try {
    if (
      png.length > 1400000 ||
      !(await check()) ||
      !isDeepStrictEqual(before, await box(side, trial))
    )
      return { blocked: true };
    return { confirmed: true, captureId: randomUUID(), bytes: png.toString("base64") };
  } finally {
    png.fill(0);
  }
}

export const annotation = {
  prefix: "browser.annotation.",
  enabled: true,
  async handle(context: FeatureContext): Promise<Record<string, unknown>> {
    const { method, params, pages, pageId } = context;

    const side = pages.tabs.get(pageId)?.side;
    if (!side || side.snapshot().owner !== "human") return reject();
    const epoch = side.snapshot().identity.controlEpoch;
    const p = params as Input;
    const query = p.op === "styleTrialState";
    if (method !== (query ? "browser.annotation.query" : "browser.annotation.command"))
      return reject();
    let trial = trials.get(side);
    if (trial && (trial.epoch !== epoch || context.grants.get("annotation") !== trial)) {
      await release(side, trial);
      trial = undefined;
    }
    if (p.op === "endRegion") {
      return p.captureId && context.resetCapture(p.captureId) ? { confirmed: true } : reject();
    }
    if (p.op === "beginStyleTrial") {
      const { captureId, selectionId } = p;
      if (!captureId || !selectionId || trial) return reject();
      if (!context.captureGranted || (await context.side.devtoolsActive())) {
        context.resetCapture(captureId);
        return reject();
      }
      // 页面可能在两次 CDP 读取之间导航。旧快照失效不能影响后来的捕获。
      const frozen = () => context.capture(captureId).catch(() => undefined);
      if (!(await frozen())) return reject();
      const selection = await context.selection(selectionId).catch(() => undefined);
      if (!selection || selection.id !== selectionId || selection.captureId !== captureId)
        return reject();
      const result = await begin(
        side,
        selection.hit,
        selection.point,
        epoch,
        selection.frameId,
      ).catch(reject);
      if ("trialId" in result) {
        const created = trials.get(side)!;
        if (
          side.snapshot().owner !== "human" ||
          side.snapshot().identity.controlEpoch !== epoch ||
          !(await frozen()) ||
          !context.resetCapture(captureId)
        ) {
          await release(side, created);
          return reject();
        }
        context.grants.set("annotation", created);
      }
      return result;
    }
    if (!trial || p.trialId !== trial.id || (!query && p.revision !== trial.state.revision))
      return reject();
    if (!context.captureGranted || (await context.side.devtoolsActive())) {
      trial.state.stale = true;
      trial.revoked = true;
    }
    if (p.op === "applyStyleTrial") {
      if (
        typeof p.property !== "string" ||
        typeof p.value !== "string" ||
        !p.value ||
        Buffer.byteLength(p.value) > 500
      )
        return reject();
      try {
        validateEdit(p.property, p.value);
      } catch {
        return { confirmed: true, rejected: true, reason: "INVALID_PARAMS" };
      }
    }
    if (p.op === "clearStyleTrial") {
      if (!trial.revoked) await invoke(side, trial, { op: p.op }).catch(() => {});
      context.grants.delete("annotation");
      await release(side, trial);
      return { confirmed: true };
    }
    if (!trial.state.stale) {
      try {
        if (p.op === "captureStyleTrialAfter") return await after(side, trial, context);
        const state = await invoke(side, trial, { op: p.op, property: p.property, value: p.value });
        if (state.rejected) return reject();
      } catch {
        trial.state.stale = true;
      }
    }
    if (query)
      return {
        confirmed: true,
        trialId: trial.id,
        ...trial.state,
        canUndo: !trial.state.stale && trial.state.canUndo,
        canRedo: !trial.state.stale && trial.state.canRedo,
      };
    if (trial.state.stale) return reject();
    return { confirmed: true, trialId: trial.id, revision: trial.state.revision };
  },
};
