import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { dataItems } from "./data-shapes.js";

describe("message shape normalization", () => {
  it("treats malformed question collections as empty", () => {
    expect(dataItems({ id: "not-an-array" })).toEqual([]);
    expect(dataItems(null)).toEqual([]);
  });

  it("preserves valid question collections", () => {
    const questions = [{ id: "q1", title: "确认" }];
    expect(dataItems(questions)).toEqual(questions);
  });
});

describe("messages scroll container ownership", () => {
  it("disables native CSS scroll anchoring on .messages so Messages.tsx is the sole scroll owner", () => {
    const css = readFileSync(new URL("./workbench.css", import.meta.url), "utf8");
    const block = css.match(/\.messages\s*\{[^}]*\}/)?.[0] ?? "";
    expect(block).toContain("overflow-anchor: none;");
  });
});
