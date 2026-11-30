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
    expect(String(defaultProps.className)).toContain(
      "max-w-[min(32rem,calc(100%-var(--spacing-field)*2))]",
    );

    const smProps = extractPopupProps(DialogContent({ size: "sm", children: "body" }));
    expect(String(smProps.className)).toContain(
      "max-w-[min(28rem,calc(100%-var(--spacing-field)*2))]",
    );
  });

  it("allows callers to override width explicitly and keeps bottom sheets full-width", () => {
    const wideProps = extractPopupProps(
      DialogContent({ className: "max-w-2xl", children: "body" }),
    );
    expect(String(wideProps.className)).toContain("max-w-2xl");
    expect(String(wideProps.className)).not.toContain("max-w-[min(32rem");

    const bottomProps = extractPopupProps(DialogContent({ placement: "bottom", children: "body" }));
    expect(String(bottomProps.className)).toContain("inset-x-0 bottom-0");
    expect(String(bottomProps.className)).not.toContain("max-w-[min(32rem");
  });
});
