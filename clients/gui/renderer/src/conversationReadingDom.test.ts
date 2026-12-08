import { expect, test } from "vite-plus/test";
import { firstTurnBelow, lastTurnAbove, readingAnchor } from "./conversationReadingDom.js";

const turns = (...ranges: [number, number][]) =>
  ranges.map(
    ([top, bottom]) => ({ getBoundingClientRect: () => ({ top, bottom }) }) as HTMLElement,
  );

test("turn lookups bisect vertically ordered sections", () => {
  const sections = turns([0, 100], [120, 300], [320, 900], [920, 1000]);
  expect(firstTurnBelow(sections, -10)).toBe(0);
  expect(firstTurnBelow(sections, 100)).toBe(1);
  expect(firstTurnBelow(sections, 500)).toBe(2);
  expect(firstTurnBelow(sections, 2000)).toBe(4);
  expect(lastTurnAbove(sections, -10)).toBe(-1);
  expect(lastTurnAbove(sections, 120)).toBe(1);
  expect(lastTurnAbove(sections, 500)).toBe(2);
  expect(lastTurnAbove(sections, 2000)).toBe(3);
});

test("readingAnchor anchors to the item container instead of a pending markdown fallback paragraph", () => {
  const fallbackParagraph = {
    tagName: "P",
    children: [],
    getBoundingClientRect: () => ({ top: -600, bottom: 580, height: 1180 }),
  };
  const pendingMarkdown = {
    tagName: "DIV",
    children: [fallbackParagraph],
  };
  const turn = {
    dataset: { turnId: "t1" },
    getBoundingClientRect: () => ({ top: -640, bottom: 600, height: 1240 }),
    querySelectorAll: () => [item],
  };
  const item = {
    dataset: { sideItemId: "answer-1" },
    closest: () => turn,
    querySelector: (selector: string) => {
      if (selector === "[data-reading-pending]") return pendingMarkdown;
      if (selector === ".conversation-markdown") return pendingMarkdown;
      return null;
    },
    getBoundingClientRect: () => ({ top: -600, bottom: 580, height: 1180 }),
  };
  const container = {
    getBoundingClientRect: () => ({ top: 40, bottom: 800, height: 760 }),
    querySelectorAll: (selector: string) => (selector.includes("section") ? [turn] : [item]),
  } as unknown as HTMLElement;

  expect(readingAnchor(container)).toEqual({
    turnId: "t1",
    itemId: "answer-1",
    blockIndex: null,
    offset: -640,
  });
});
