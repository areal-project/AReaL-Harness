import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  MAX_SCOPED_TABLE_CONTINUITY,
  MarkdownTable,
  ScopedTableContinuityStore,
} from "./markdown-table.js";
import {
  resolveMarkdownTableVirtualScrollbarMetrics,
  resolveMarkdownTableVirtualScrollMax,
} from "./table-layout.js";

// R-MARKDOWNTABLE-001: 横向滚动属于表格内部，虚拟滑块裁切在轨道内，不撑宽页面。
describe("MarkdownTable virtual scrollbar containment (R-MARKDOWNTABLE-001)", () => {
  it("clamps thumb width and position inside track width when table overflows", () => {
    const scrollMax = resolveMarkdownTableVirtualScrollMax({ tableWidth: 1200, trackWidth: 400 });
    expect(scrollMax).toBe(800);
    const metrics = resolveMarkdownTableVirtualScrollbarMetrics({
      scrollLeft: 9999,
      scrollMax,
      tableWidth: 1200,
      trackWidth: 400,
    });
    expect(metrics.thumbWidth).toBeLessThanOrEqual(400);
    expect(metrics.thumbLeft + metrics.thumbWidth).toBeLessThanOrEqual(400.001);
  });

  it("reports zero overflow and full-track thumb when table fits container", () => {
    expect(resolveMarkdownTableVirtualScrollMax({ tableWidth: 320, trackWidth: 400 })).toBe(0);
    const metrics = resolveMarkdownTableVirtualScrollbarMetrics({
      scrollLeft: 0,
      scrollMax: 0,
      tableWidth: 320,
      trackWidth: 400,
    });
    expect(metrics.thumbLeft).toBe(0);
    expect(metrics.thumbWidth).toBe(400);
  });

  it("bounds string-keyed continuity state to 128 LRU entries and preserves touched entries", () => {
    expect(MAX_SCOPED_TABLE_CONTINUITY).toBe(128);
    const store = new ScopedTableContinuityStore();

    for (let i = 0; i < MAX_SCOPED_TABLE_CONTINUITY; i += 1) {
      store.set(`scope-${i}`, { virtualScrollLeft: i, expandedScrollEnabled: i % 2 === 0 });
    }
    expect(store.size).toBe(128);

    // Touch scope-0 so scope-1 becomes the oldest entry.
    expect(store.get("scope-0")).toEqual({ virtualScrollLeft: 0, expandedScrollEnabled: true });

    store.set("scope-128", { virtualScrollLeft: 240, expandedScrollEnabled: true });
    expect(store.size).toBe(128);
    expect(store.get("scope-1")).toBeUndefined();
    expect(store.get("scope-0")).toEqual({ virtualScrollLeft: 0, expandedScrollEnabled: true });
    expect(store.get("scope-128")).toEqual({ virtualScrollLeft: 240, expandedScrollEnabled: true });

    const html = renderToStaticMarkup(
      createElement(
        MarkdownTable,
        { continuityScope: "main:owner-1:turn-1:item-1" },
        createElement("tbody", null, createElement("tr", null, createElement("td", null, "cell"))),
      ),
    );
    expect(html).toContain('data-streamdown="table"');
  });
});
