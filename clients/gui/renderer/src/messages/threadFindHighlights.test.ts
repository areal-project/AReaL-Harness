import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyThreadFindHighlights,
  clearThreadFindHighlights,
  createDomFallbackTranscriptHandle,
  FIND_ACTIVE_HIGHLIGHT_NAME,
  FIND_HIGHLIGHT_NAME,
  getTranscriptHandle,
  getViewHighlightStats,
  registerTranscriptHandle,
  resetAllThreadFindHighlights,
  resolveFindMatchRange,
} from "./threadFindHighlights.js";
import type { ThreadFindMatch, VirtualTranscriptHandle } from "./transcriptHandle.js";

type FakeTextNode = {
  nodeValue: string;
  isConnected: boolean;
  parentElement: FakeElement | null;
};

type FakeRange = {
  startContainer: FakeTextNode;
  startOffset: number;
  endContainer: FakeTextNode;
  endOffset: number;
  setStart: (node: FakeTextNode, offset: number) => void;
  setEnd: (node: FakeTextNode, offset: number) => void;
};

type FakeElement = {
  tagName: string;
  hidden: boolean;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  textNodes: FakeTextNode[];
  children: FakeElement[];
  parentElement: FakeElement | null;
  ownerDocument: FakeDocument;
  getAttribute: (name: string) => string | null;
  querySelector: (selector: string) => FakeElement | null;
};

type FakeDocument = {
  createTreeWalker: (root: FakeElement) => { nextNode: () => FakeTextNode | null };
  createRange: () => FakeRange;
};

function createFakeDom() {
  const doc: FakeDocument = {
    createTreeWalker(root: FakeElement) {
      const nodes: FakeTextNode[] = [];
      const walk = (el: FakeElement) => {
        for (const text of el.textNodes) nodes.push(text);
        for (const child of el.children) walk(child);
      };
      walk(root);
      let index = 0;
      return {
        nextNode() {
          return index < nodes.length ? nodes[index++]! : null;
        },
      };
    },
    createRange() {
      const range: FakeRange = {
        startContainer: null as unknown as FakeTextNode,
        startOffset: 0,
        endContainer: null as unknown as FakeTextNode,
        endOffset: 0,
        setStart(node, offset) {
          this.startContainer = node;
          this.startOffset = offset;
        },
        setEnd(node, offset) {
          this.endContainer = node;
          this.endOffset = offset;
        },
      };
      return range;
    },
  };

  const makeEl = (
    tagName: string,
    attrs: Record<string, string> = {},
    texts: string[] = [],
  ): FakeElement => {
    const el: FakeElement = {
      tagName,
      hidden: false,
      dataset: {},
      attrs,
      textNodes: [],
      children: [],
      parentElement: null,
      ownerDocument: doc,
      getAttribute(name) {
        return attrs[name] ?? null;
      },
      querySelector(selector) {
        const attrMatches = [...selector.matchAll(/\[([^=\]]+)="([^"]+)"\]/g)];
        const matches = (node: FakeElement) =>
          attrMatches.some(([, attr, value]) => node.attrs[attr!] === value);
        const search = (node: FakeElement): FakeElement | null => {
          for (const child of node.children) {
            if (matches(child)) return child;
            const nested = search(child);
            if (nested) return nested;
          }
          return null;
        };
        return search(el);
      },
    };
    for (const value of texts) {
      el.textNodes.push({ nodeValue: value, isConnected: true, parentElement: el });
    }
    return el;
  };

  const append = (parent: FakeElement, child: FakeElement) => {
    child.parentElement = parent;
    parent.children.push(child);
  };

  return { makeEl, append };
}

describe("threadFindHighlights", () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalHighlight = (globalThis as { Highlight?: unknown }).Highlight;
  const originalNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;

  afterEach(() => {
    resetAllThreadFindHighlights();
    (globalThis as { CSS?: unknown }).CSS = originalCSS;
    (globalThis as { Highlight?: unknown }).Highlight = originalHighlight;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = originalNodeFilter;
  });

  function installMockCssHighlights() {
    const registry = new Map<string, { ranges: Range[] }>();
    class MockHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    (globalThis as { NodeFilter?: unknown }).NodeFilter = { SHOW_TEXT: 4 };
    (globalThis as { Highlight?: unknown }).Highlight = MockHighlight;
    (globalThis as { CSS?: unknown }).CSS = {
      escape: (v: string) => v,
      highlights: registry,
    };
    return registry;
  }

  it("resolves exact occurrence ranges across split text nodes and question-answer targets without DOM mutation", () => {
    installMockCssHighlights();
    const { makeEl, append } = createFakeDom();

    const container = makeEl("DIV");
    const section = makeEl("SECTION", { "data-turn-id": "t1" });
    const sideItem = makeEl("DIV", { "data-side-item-id": "a1" }, [
      "First alpha, then ",
      "al",
      "pha again.",
    ]);
    const qaItem = makeEl("DIV", { "data-question-answer": "question-answer:q1" }, [
      "Pick alpha option",
    ]);
    append(section, sideItem);
    append(section, qaItem);
    append(container, section);

    const secondMatch: ThreadFindMatch = {
      id: "t1:a1:1",
      turnId: "t1",
      itemId: "a1",
      targetKind: "side-item",
      occurrenceIndex: 1,
      startOffset: 18,
      endOffset: 23,
      matchedText: "alpha",
    };
    const range = resolveFindMatchRange(
      container as unknown as ParentNode,
      secondMatch,
    ) as unknown as FakeRange;
    expect(range).not.toBeNull();
    // 跨文本节点精确起止："al" 偏移 0 -> "pha again." 偏移 3
    expect(range.startContainer.nodeValue).toBe("al");
    expect(range.startOffset).toBe(0);
    expect(range.endContainer.nodeValue).toBe("pha again.");
    expect(range.endOffset).toBe(3);

    const qaMatch: ThreadFindMatch = {
      id: "t1:qa:0",
      turnId: "t1",
      itemId: "question-answer:q1",
      targetKind: "question-answer",
      occurrenceIndex: 0,
      startOffset: 5,
      endOffset: 10,
      matchedText: "alpha",
    };
    const qaRange = resolveFindMatchRange(
      container as unknown as ParentNode,
      qaMatch,
    ) as unknown as FakeRange;
    expect(qaRange).not.toBeNull();
    expect(qaRange.startOffset).toBe(5);
    expect(qaRange.endOffset).toBe(10);
    // 零 DOM 变更：子元素列表完全未变。
    expect(sideItem.children).toHaveLength(0);
    expect(qaItem.children).toHaveLength(0);
  });

  it("isolates concurrent viewId highlights so clearing one view keeps the other painted", () => {
    const registry = installMockCssHighlights();
    const { makeEl, append } = createFakeDom();

    const makeViewDom = (turnId: string, itemId: string, text: string) => {
      const root = makeEl("DIV");
      const sec = makeEl("SECTION", { "data-turn-id": turnId });
      const item = makeEl("DIV", { "data-side-item-id": itemId }, [text]);
      append(sec, item);
      append(root, sec);
      return root as unknown as ParentNode;
    };

    const domA = makeViewDom("tA", "iA", "beta token");
    const domB = makeViewDom("tB", "iB", "beta token");
    const matchA: ThreadFindMatch = {
      id: "tA:iA:0",
      turnId: "tA",
      itemId: "iA",
      targetKind: "side-item",
      occurrenceIndex: 0,
      startOffset: 0,
      endOffset: 4,
      matchedText: "beta",
    };
    const matchB: ThreadFindMatch = {
      id: "tB:iB:0",
      turnId: "tB",
      itemId: "iB",
      targetKind: "side-item",
      occurrenceIndex: 0,
      startOffset: 0,
      endOffset: 4,
      matchedText: "beta",
    };

    applyThreadFindHighlights("view-a", domA, [matchA], matchA);
    applyThreadFindHighlights("view-b", domB, [matchB], matchB);
    expect(registry.get(FIND_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);
    expect(registry.get(FIND_ACTIVE_HIGHLIGHT_NAME)?.ranges).toHaveLength(2);

    clearThreadFindHighlights("view-a");
    expect(getViewHighlightStats("view-a")).toEqual({ allCount: 0, hasActive: false });
    expect(getViewHighlightStats("view-b")).toEqual({ allCount: 1, hasActive: true });
    expect(registry.get(FIND_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);
    expect(registry.get(FIND_ACTIVE_HIGHLIGHT_NAME)?.ranges).toHaveLength(1);

    clearThreadFindHighlights("view-b");
    expect(registry.has(FIND_HIGHLIGHT_NAME)).toBe(false);
    expect(registry.has(FIND_ACTIVE_HIGHLIGHT_NAME)).toBe(false);
  });

  it("registers and resolves cross-pane transcript handles cleanly without clobbering newer owners", () => {
    const handle1 = { viewId: "v1", owner: "o1" } as VirtualTranscriptHandle;
    const handle2 = { viewId: "v2", owner: "o2" } as VirtualTranscriptHandle;
    const unregister1 = registerTranscriptHandle(
      { projectId: "p1", threadId: "t1", scope: "main" },
      handle1,
    );
    expect(getTranscriptHandle({ projectId: "p1", threadId: "t1", scope: "main" })).toBe(handle1);

    const unregister2 = registerTranscriptHandle(
      { projectId: "p1", threadId: "t1", scope: "main" },
      handle2,
    );
    // 旧 owner 清理不会误删新注册的句柄。
    unregister1();
    expect(getTranscriptHandle({ projectId: "p1", threadId: "t1", scope: "main" })).toBe(handle2);
    unregister2();
    expect(getTranscriptHandle({ projectId: "p1", threadId: "t1", scope: "main" })).toBeUndefined();
  });

  it("reports evicted, missing, and cancelled statuses on DOM fallback handle", async () => {
    const requestReveal = vi.fn(() => 1);
    const handle = createDomFallbackTranscriptHandle({
      viewId: "main:p1:t1",
      owner: "owner",
      getContainer: () => null,
      getTurns: () => [{ id: "resident-turn" }],
      isTurnEvicted: (turnId) => turnId === "evicted-turn",
      getRevealStore: () => ({
        subscribe: () => () => {},
        getRevealVersion: () => 0,
        getLatestRevealItemId: () => undefined,
        requestReveal,
        clear: () => {},
      }),
    });

    expect(await handle.scrollToTurn("evicted-turn")).toBe("evicted");
    expect(await handle.scrollToTurn("unknown-turn")).toBe("missing");

    const controller = new AbortController();
    controller.abort();
    expect(await handle.scrollToTurn("resident-turn", { signal: controller.signal })).toBe(
      "cancelled",
    );

    expect(handle.revealItemInTurn("resident-turn", "item-1")).toBe(1);
    expect(requestReveal).toHaveBeenCalledWith("resident-turn", "item-1");
  });
});
