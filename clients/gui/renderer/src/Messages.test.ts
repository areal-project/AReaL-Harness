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
    const css = readFileSync(new URL("./workspace.layout.css", import.meta.url), "utf8");
    const block = css.match(/\.messages\s*\{[^}]*\}/)?.[0] ?? "";
    expect(block).toContain("overflow-anchor: none;");
  });

  it("de-emphasizes process commentary with subtle foreground token instead of primary text color", () => {
    const css = readFileSync(
      new URL(
        "../../packages/harness-ui/src/conversation/activity-group/progress.css",
        import.meta.url,
      ),
      "utf8",
    );
    const block =
      css.match(
        /\.turn-progress-body\s+\.assistant-message\[data-message-phase="commentary"\]\s*\{[^}]*\}/,
      )?.[0] ?? "";
    expect(block).toContain("color: var(--color-foreground-subtle);");
  });
});
