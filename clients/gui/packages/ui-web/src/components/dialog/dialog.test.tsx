import type { ReactElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { DialogContent } from "./dialog.js";

function extractPopupProps(element: ReactElement): Record<string, unknown> {
  const children = (element.props as { children?: unknown }).children;
  const list = Array.isArray(children) ? children : [children];
  const popup = list.find(
    (item): item is ReactElement<{ "data-slot"?: string }> =>
      Boolean(item) &&
      typeof item === "object" &&
      "props" in (item as object) &&
      (item as ReactElement<{ "data-slot"?: string }>).props["data-slot"] === "dialog-content",
  );
  if (!popup) throw new Error("Expected DialogPrimitive.Popup with data-slot=dialog-content");
  return popup.props as Record<string, unknown>;
}

// R-DIALOG-002: 居中模态弹窗默认内置宽度上限与视口留白，避免漏传 size 时撑成全屏横幅；显式 max-w-* 仍可按需覆盖。
describe("DialogContent width contract (R-DIALOG-002)", () => {
  it("bounds centered default and sm dialogs with max-width and viewport inset", () => {
    const defaultProps = extractPopupProps(DialogContent({ children: "body" }));
    expect(String(defaultProps.className)).toContain("aui-dialog-default");

    const smProps = extractPopupProps(DialogContent({ size: "sm", children: "body" }));
    expect(String(smProps.className)).toContain("aui-dialog-sm");
  });

  it("allows callers to override width explicitly and keeps bottom sheets full-width", () => {
    const wideProps = extractPopupProps(
      DialogContent({ className: "max-w-2xl", children: "body" }),
    );
    expect(String(wideProps.className)).toContain("max-w-2xl");
    expect(String(wideProps.className)).not.toContain("aui-dialog-default");

    const bottomProps = extractPopupProps(DialogContent({ placement: "bottom", children: "body" }));
    expect(String(bottomProps.className)).toContain("aui-dialog-bottom");
    expect(String(bottomProps.className)).not.toContain("aui-dialog-default");
  });
});
