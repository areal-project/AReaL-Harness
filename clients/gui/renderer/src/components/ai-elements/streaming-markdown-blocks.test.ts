import { parseMarkdownIntoBlocks } from "streamdown";
import { describe, expect, it } from "vite-plus/test";
import { createIncrementalMarkdownBlockParser } from "./streaming-markdown-blocks.js";

describe("createIncrementalMarkdownBlockParser", () => {
  it("matches full parseMarkdownIntoBlocks across rich streaming appends and freezes prefix references", () => {
    const parser = createIncrementalMarkdownBlockParser();
    const document = [
      "## Section 1: Overview",
      "",
      "Streaming paragraph with inline `code` and $x_1 = \\alpha + \\beta$.",
      "",
      "- bullet one",
      "- bullet two",
      "",
      "| Metric | Before | After |",
      "| --- | --- | --- |",
      "| Heap MB | 304 | 60 |",
      "",
      "```typescript",
      "export async function fetchValue(): Promise<string> {",
      "  return 'ok';",
      "}",
      "```",
      "",
      "## Section 2: Next Steps",
      "",
      "> Quoted explanation line.",
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "Final paragraph after math block.",
    ].join("\n");

    let prevBlocks: string[] = [];
    let reusedPrefixHits = 0;
    for (let len = 12; len <= document.length; len += 27) {
      const chunk = document.slice(0, len);
      const incremental = parser(chunk);
      const full = parseMarkdownIntoBlocks(chunk);
      expect(incremental).toEqual(full);
      if (prevBlocks.length > 3 && incremental.length >= prevBlocks.length) {
        if (incremental[0] === prevBlocks[0]) reusedPrefixHits += 1;
      }
      prevBlocks = incremental;
    }
    expect(parser(document)).toEqual(parseMarkdownIntoBlocks(document));
    expect(reusedPrefixHits).toBeGreaterThan(0);
  });

  it("falls back to full single-block lexing when footnotes appear and resets cleanly on non-append edits", () => {
    const parser = createIncrementalMarkdownBlockParser();
    const initial = [
      "Paragraph one.",
      "",
      "Paragraph two.",
      "",
      "Paragraph three.",
      "",
      "Paragraph four.",
    ].join("\n");
    expect(parser(initial)).toEqual(parseMarkdownIntoBlocks(initial));

    const withFootnote = `${initial}\n\nNote[^1]\n\n[^1]: Footnote body.`;
    expect(parser(withFootnote)).toEqual(parseMarkdownIntoBlocks(withFootnote));

    const replaced = "# Completely replaced\n\nNew content.";
    expect(parser(replaced)).toEqual(parseMarkdownIntoBlocks(replaced));
  });
});
