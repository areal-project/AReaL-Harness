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

  it("does not substitute the enclosing message for a detached paragraph", () => {
    const container = makeFakeElement({ rect: () => makeRect(0, 500) });
    const item = makeFakeElement({
      rect: () => makeRect(-300, 900),
      dataset: { sideItemId: "answer" },
    });
    const section = makeFakeElement({
      rect: () => makeRect(-400, 1200),
      dataset: { turnId: "turn" },
    });
    Object.assign(container, { querySelectorAll: () => [section] });
    Object.assign(section, { querySelectorAll: () => [item] });
    const element = makeFakeElement({ rect: () => makeRect(0, 0) });
    Object.assign(element, { isConnected: false });
    expect(
      resolveReflowAnchorDelta(container, {
        kind: "block-fallback",
        turnId: "turn",
        itemId: "answer",
        childElementIndex: -1,
        element,
        paragraph: true,
        viewportTop: 120,
      }),
    ).toEqual({ resolved: false, deltaPx: 0 });
  });

  it.each(["previous line", "next paragraph start"])(
    "anchors the next full line when a paragraph gap snaps to the %s",
    (hit) => {
      const rootNode = {};
      const container = makeFakeElement({ rect: () => makeRect(0, 800), rootNode });
      const section = makeFakeElement({
        parentElement: container,
        dataset: { turnId: "turn" },
        rect: () => makeRect(0, 500),
        rootNode,
      });
      const makeParagraph = (top: number) => {
        const closestMap: Record<string, HTMLElement> = { "section[data-turn-id]": section };
        const paragraph = makeFakeElement({
          parentElement: section,
          closestMap,
          matchesSet: new Set(["p"]),
          rect: () => makeRect(top, 40),
          rootNode,
        });
        closestMap.p = paragraph;
        return paragraph;
      };
      const previous = makeParagraph(63.67);
      const next = makeParagraph(115.67);
      Object.assign(previous, { nextElementSibling: next });
      const text = (parentElement: HTMLElement) => ({
        nodeType: 3,
        isConnected: true,
        parentElement,
        data: "A visible word and a line end.",
        textContent: "A visible word and a line end.",
        getRootNode: () => rootNode,
      });
      const before = text(previous);
      const after = text(next);
      const snapped = hit === "previous line" ? before : after;
      let reflow = false;
      vi.stubGlobal("Node", { TEXT_NODE: 3, ELEMENT_NODE: 1 });
      vi.stubGlobal("getComputedStyle", () => ({ lineHeight: "20.02px" }));
      vi.stubGlobal("document", {
        caretPositionFromPoint: (_x: number, y: number) =>
          y >= 117.67 && y < 133.67
            ? { offsetNode: after, offset: 10 }
            : { offsetNode: snapped, offset: snapped === before ? 25 : 0 },
        createRange: () => {
          let top = 0;
          return {
            setStart(node: Text, offset: number) {
              // Linux 上字形底边 101.66px 刚好越过 100px 探测点，上一段尾行会在缩窄后多偏移一行。
              const word = node === after && offset === 10;
              top = (node === before ? 85.66 : 117.67) + (reflow ? (word ? 120 : 140.375) : 0);
            },
            setEnd() {},
            getBoundingClientRect: () => makeRect(top, 16),
          };
        },
      });
      const anchor = captureReflowReadingAnchor(container);
      expect(anchor?.kind).toBe("text-range");
      reflow = true;
      expect(resolveReflowAnchorDelta(container, anchor!).deltaPx).toBeCloseTo(120);
      expect(anchor).toMatchObject({ textOffset: 10, viewportTop: 117.67 });
    },
  );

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
