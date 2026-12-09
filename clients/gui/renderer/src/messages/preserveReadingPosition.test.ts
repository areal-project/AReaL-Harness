import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  WIDTH_REFLOW_SETTLE_MS,
  captureReflowReadingAnchor,
  createWidthReflowController,
  resolveReflowAnchorDelta,
  type BlockFallbackReadingAnchor,
  type TextRangeReadingAnchor,
} from "./preserveReadingPosition.js";

function makeRect(top: number, height: number, left = 0, width = 600): DOMRect {
  return {
    top,
    bottom: top + height,
    left,
    right: left + width,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function makeFakeElement(opts: {
  tagName?: string;
  dataset?: Record<string, string>;
  rect: () => DOMRect;
  children?: HTMLElement[];
  parentElement?: HTMLElement | null;
  shadowRoot?: ShadowRoot | null;
  closestMap?: Record<string, HTMLElement | null>;
  matchesSet?: Set<string>;
  rootNode?: object;
}) {
  const root = opts.rootNode ?? {};
  const el = {
    nodeType: 1,
    tagName: opts.tagName ?? "DIV",
    isConnected: true,
    dataset: opts.dataset ?? {},
    children: opts.children ?? [],
    parentElement: opts.parentElement ?? null,
    shadowRoot: opts.shadowRoot ?? null,
    scrollTop: 0,
    clientWidth: opts.rect().width,
    clientHeight: opts.rect().height,
    getBoundingClientRect: opts.rect,
    getRootNode: () => root,
    contains: (node: unknown) => {
      let cur = node as { parentElement?: unknown } | null;
      while (cur) {
        if (cur === el) return true;
        cur = (cur.parentElement as { parentElement?: unknown } | null) ?? null;
      }
      return false;
    },
    matches: (sel: string) => opts.matchesSet?.has(sel) ?? false,
    closest: (sel: string) => {
      if (opts.closestMap && sel in opts.closestMap) return opts.closestMap[sel];
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  return el;
}

describe("preserveReadingPosition width-reflow anchor", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the original word pinned across a continuous pixel-width drag burst without cumulative drift, then settles after 200ms", () => {
    const rootNode = {};
    let currentWidth = 720;
    let charTop = 120;
    const containerRect = () => makeRect(0, 500, 0, currentWidth);

    const section = makeFakeElement({
      tagName: "SECTION",
      dataset: { turnId: "turn-5" },
      rect: () => makeRect(80, 400, 0, currentWidth),
      matchesSet: new Set(["section[data-turn-id]"]),
      rootNode,
    });
    const item = makeFakeElement({
      dataset: { sideItemId: "item-5" },
      rect: () => makeRect(100, 300, 0, currentWidth),
      parentElement: section,
      matchesSet: new Set(["[data-side-item-id]"]),
      closestMap: { "section[data-turn-id]": section, "[data-side-item-id]": null },
      rootNode,
    });
    const paragraph = makeFakeElement({
      tagName: "P",
      rect: () => makeRect(110, 80, 0, currentWidth),
      parentElement: item,
      closestMap: {
        "section[data-turn-id]": section,
        "[data-side-item-id]": item,
      },
      rootNode,
    });
    const textNode = {
      nodeType: 3,
      isConnected: true,
      data: "Alpha beta gamma delta epsilon word anchor",
      textContent: "Alpha beta gamma delta epsilon word anchor",
      parentElement: paragraph,
      getRootNode: () => rootNode,
    } as unknown as Text;

    const column = makeFakeElement({
      rect: () => makeRect(0, 1200, 0, currentWidth),
      children: [section],
      rootNode,
    });
    const container = makeFakeElement({
      rect: containerRect,
      children: [column],
      rootNode,
    });
    Object.assign(column, { parentElement: container });
    Object.assign(section, { parentElement: column, children: [item] });
    Object.assign(container, {
      scrollTop: 500,
      querySelector: (sel: string) => (sel === ":scope > .message-column" ? column : null),
      querySelectorAll: (sel: string) =>
        sel === ":scope > .message-column > section[data-turn-id]" ? [section] : [],
    });

    vi.stubGlobal("Node", { TEXT_NODE: 3, ELEMENT_NODE: 1 });
    vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingRight: "0" }));
    vi.stubGlobal("document", {
      caretPositionFromPoint: () => ({ offsetNode: textNode, offset: 11 }),
      createRange: () => ({
        setStart: () => {},
        setEnd: () => {},
        getBoundingClientRect: () => makeRect(charTop, 20, 40, 10),
      }),
    });

    let fakeNow = 1000;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const controller = createWidthReflowController({
      settleMs: WIDTH_REFLOW_SETTLE_MS,
      now: () => fakeNow,
      requestFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        rafQueue.delete(id);
      },
    });
    const flushNextFrame = () => {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(fakeNow);
    };

    // Proactive capture at 720px: pins word at viewportTop=120
    const initial = controller.captureProactive(container);
    expect(initial?.kind).toBe("text-range");
    expect((initial as TextRangeReadingAnchor).viewportTop).toBe(120);

    // 1st sub-bucket pixel width change: 720 -> 718 (within a 4px bucket! must NOT be bucket-gated)
    currentWidth = 718;
    charTop = 145; // word wrapped down +25px
    expect(controller.observeWidth(container, 718)).toBe(true);
    expect(controller.isActive()).toBe(true);

    const writes: number[] = [];
    const writeScrollTop = (nextTop: number) => {
      writes.push(nextTop);
      const delta = nextTop - container.scrollTop;
      container.scrollTop = nextTop;
      charTop -= delta;
    };

    expect(controller.reconcile(container, writeScrollTop)).toBe(true);
    expect(writes).toEqual([525]);
    expect(charTop).toBe(120);

    // Mid-drag step 2: 718 -> 520, word moves +60px; original anchor MUST remain pinned!
    fakeNow += 60;
    currentWidth = 520;
    charTop = 180;
    expect(controller.observeWidth(container, 520)).toBe(true);
    expect(controller.getAnchor()).toBe(initial);
    expect(controller.reconcile(container, writeScrollTop)).toBe(true);
    expect(writes).toEqual([525, 585]);
    expect(charTop).toBe(120);

    // Next-rAF fine-align cancels immediately if user intent intervenes.
    charTop = 135;
    let userCancelled = true;
    controller.reconcile(container, writeScrollTop, { isCancelled: () => userCancelled });
    flushNextFrame();
    expect(writes).toEqual([525, 585]); // no write when cancelled!

    // After 200ms idle settle, burst deactivates cleanly.
    userCancelled = false;
    fakeNow += WIDTH_REFLOW_SETTLE_MS + 10;
    flushNextFrame();
    expect(controller.isActive()).toBe(false);
    controller.dispose();
  });

  it("rejects Shadow DOM / control caret hits and falls back to block-relative anchor for standalone media without data-side-item-id", () => {
    const rootNode = {};
    const shadowHost = makeFakeElement({
      rect: () => makeRect(100, 120, 0, 500),
      shadowRoot: {} as ShadowRoot,
      rootNode,
    });
    const textInsideShadowHost = {
      nodeType: 3,
      isConnected: true,
      data: "const x = 1;",
      textContent: "const x = 1;",
      parentElement: shadowHost,
      getRootNode: () => rootNode,
    } as unknown as Text;

    let mediaTop = 90;
    const standaloneMedia = makeFakeElement({
      dataset: {}, // standalone agent media lacks data-side-item-id
      rect: () => makeRect(mediaTop, 220, 0, 400),
      rootNode,
    });
    const section = makeFakeElement({
      tagName: "SECTION",
      dataset: { turnId: "turn-media" },
      rect: () => makeRect(80, 260, 0, 500),
      children: [standaloneMedia],
      matchesSet: new Set(["section[data-turn-id]"]),
      rootNode,
    });
    Object.assign(standaloneMedia, {
      parentElement: section,
      closestMap: { "section[data-turn-id]": section },
    });
    const column = makeFakeElement({
      rect: () => makeRect(0, 600, 0, 500),
      children: [section],
      rootNode,
    });
    Object.assign(section, { parentElement: column });
    const container = makeFakeElement({
      rect: () => makeRect(0, 400, 0, 500),
      children: [column],
      rootNode,
    });
    Object.assign(column, { parentElement: container });
    Object.assign(shadowHost, { parentElement: section });
    Object.assign(container, {
      querySelector: (sel: string) => (sel === ":scope > .message-column" ? column : null),
      querySelectorAll: (sel: string) =>
        sel === ":scope > .message-column > section[data-turn-id]" ? [section] : [],
    });

    vi.stubGlobal("Node", { TEXT_NODE: 3, ELEMENT_NODE: 1 });
    vi.stubGlobal("document", {
      caretPositionFromPoint: () => ({ offsetNode: textInsideShadowHost, offset: 2 }),
      createRange: () => ({
        setStart: () => {},
        setEnd: () => {},
        getBoundingClientRect: () => makeRect(105, 16, 10, 10),
      }),
    });

    const anchor = captureReflowReadingAnchor(container);
    expect(anchor?.kind).toBe("block-fallback");
    const blockAnchor = anchor as BlockFallbackReadingAnchor;
    expect(blockAnchor.turnId).toBe("turn-media");
    expect(blockAnchor.itemId).toBeUndefined();
    expect(blockAnchor.childElementIndex).toBe(0);
    expect(blockAnchor.viewportTop).toBe(90);

    // Simulate layout shift after width change (+40px)
    mediaTop = 130;
    const delta = resolveReflowAnchorDelta(container, blockAnchor);
    expect(delta).toEqual({ resolved: true, deltaPx: 40, currentTop: 130 });
  });
});
