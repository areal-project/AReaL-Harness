import { expect, test } from "vite-plus/test";
import {
  firstTurnBelow,
  lastTurnAbove,
  readingAnchor,
  restoreReadingAnchor,
} from "./conversationReadingDom.js";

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

test("restoreReadingAnchor compensates container anchors while markdown is pending and skips subpixel writes", () => {
  let scrollTop = 400;
  let writes = 0;
  const pendingMarkdown = {};
  const item = {
    dataset: { sideItemId: "answer-1" },
    querySelector: (selector: string) =>
      selector === "[data-reading-pending]" ? pendingMarkdown : null,
    getBoundingClientRect: () => ({
      top: 1500 - scrollTop,
      bottom: 2200 - scrollTop,
      height: 700,
    }),
  };
  const turn = {
    dataset: { turnId: "t1" },
    querySelectorAll: () => [item],
  };
  const container = {
    clientHeight: 800,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      writes++;
      scrollTop = value;
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    querySelectorAll: () => [turn],
  } as unknown as HTMLElement;

  // blockIndex !== null 仍需等待惰性 Markdown 拆段。
  expect(
    restoreReadingAnchor(container, {
      turnId: "t1",
      itemId: "answer-1",
      blockIndex: 2,
      offset: 100,
    }),
  ).toBe("pending");
  expect(writes).toBe(0);

  // blockIndex === null 指向消息容器本身，即使 Markdown 仍在加载也必须立刻补偿前置插页位移。
  expect(
    restoreReadingAnchor(container, {
      turnId: "t1",
      itemId: "answer-1",
      blockIndex: null,
      offset: 100,
    }),
  ).toBe(true);
  expect(scrollTop).toBe(1400);
  expect(writes).toBe(1);

  // 误差在 0.5px 内不再触发无意义 scrollTop 写入。
  expect(
    restoreReadingAnchor(container, {
      turnId: "t1",
      itemId: "answer-1",
      blockIndex: null,
      offset: 100.3,
    }),
  ).toBe(true);
  expect(writes).toBe(1);
});

test("restoring a fractionally visible anchor only clamps after it shrinks out of view", () => {
  let height = 20;
  let scrollTop = 100;
  const writes: number[] = [];
  const item = {
    dataset: { sideItemId: "answer-1" },
    closest: () => turn,
    querySelector: () => null,
    getBoundingClientRect: () => {
      const top = 80.125 - scrollTop;
      return { top, bottom: top + height, height };
    },
  };
  const turn = {
    dataset: { turnId: "t1" },
    querySelectorAll: () => [item],
    getBoundingClientRect: () => ({ top: -20, bottom: 1000 }),
  };
  const container = {
    clientHeight: 800,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      writes.push(value);
      scrollTop = Math.round(value);
    },
    getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
    querySelectorAll: () => [turn],
  } as unknown as HTMLElement;

  const anchor = readingAnchor(container)!;
  expect(anchor.offset).toBe(-19.875);
  expect(restoreReadingAnchor(container, anchor)).toBe(true);
  expect(writes).toEqual([]);

  height = 18;
  expect(restoreReadingAnchor(container, anchor)).toBe(true);
  expect(writes).toEqual([97.125]);
});
