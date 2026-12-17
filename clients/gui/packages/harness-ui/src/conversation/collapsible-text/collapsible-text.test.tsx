import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { CollapsibleText } from "./collapsible-text.js";

// R-COLLAPSIBLETEXT-002 / R-COLLAPSIBLETEXT-005:
// 保留原始正文节点，未超出预览高度时不出现无效展开按钮，不擅自修改宿主内容。
describe("CollapsibleText contract (R-COLLAPSIBLETEXT-002, R-COLLAPSIBLETEXT-005)", () => {
  it("keeps full content intact without rendering an idle toggle when not expandable", () => {
    const html = renderToStaticMarkup(
      createElement(CollapsibleText, {
        children: createElement("p", null, "Short intact message"),
      }),
    );
    expect(html).toContain("Short intact message");
    expect(html).toContain('data-expanded="false"');
    expect(html).toContain('data-expandable="false"');
    expect(html).not.toContain("collapsible-text-toggle");
  });

  it("keeps the same wrapper depth without activating collapsible styles when active is false", () => {
    const inactiveHtml = renderToStaticMarkup(
      createElement(CollapsibleText, {
        active: false,
        children: createElement("p", null, "Streaming commentary"),
      }),
    );
    expect(inactiveHtml).toContain("Streaming commentary");
    expect(inactiveHtml).not.toContain("collapsible-text");
    expect(inactiveHtml).not.toContain("data-expanded=");
    expect(inactiveHtml).not.toContain("collapsible-text-toggle");
  });

  it("supports optional controlled expanded and defaultExpanded props without breaking uncontrolled defaults", () => {
    const controlledExpanded = renderToStaticMarkup(
      createElement(CollapsibleText, {
        expanded: true,
        children: createElement("p", null, "Controlled expanded message"),
      }),
    );
    expect(controlledExpanded).toContain('data-expanded="true"');

    const defaultExpanded = renderToStaticMarkup(
      createElement(CollapsibleText, {
        defaultExpanded: true,
        children: createElement("p", null, "Default expanded message"),
      }),
    );
    expect(defaultExpanded).toContain('data-expanded="true"');

    const controlledCollapsed = renderToStaticMarkup(
      createElement(CollapsibleText, {
        expanded: false,
        defaultExpanded: true,
        children: createElement("p", null, "Controlled wins over default"),
      }),
    );
    expect(controlledCollapsed).toContain('data-expanded="false"');
  });
});
