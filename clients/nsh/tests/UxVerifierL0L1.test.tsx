import { expect, open, test, type LayoutFrame, type LayoutTreeNode } from "nsh/test";
import { materialPalette, setTransparentNavigation, sidebarSurfaceFill } from "../ui-kit/material";
import {
  contrastRatio,
  elevationLadder,
  hairlineTokens,
  surfacePalette,
  surfaceShadows,
  tokens,
} from "../ui-kit/desktopTokens";

function flatten(nodes: LayoutTreeNode[]): LayoutTreeNode[] {
  return nodes.flatMap((n) => [n, ...flatten(n.children)]);
}

function overlapArea(a: LayoutFrame, b: LayoutFrame): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return x * y;
}

test("L0/L1 token invariants: 5-step elevation ladder, 0.5pt hairlines, multi-layer shadows, and WCAG >= 4.5:1 vibrancy step-up", () => {
  expect(tokens.cornerCurve).toBe("continuous");
  expect(tokens.border.hairline).toBe(0.5);
  expect(tokens.radius.pill).toBe(999);

  for (const scheme of ["light", "dark"] as const) {
    const ladder = elevationLadder(scheme);
    expect(Object.keys(ladder)).toEqual(["L0", "L1", "L2", "L3", "L4"]);
    const shadows = surfaceShadows(scheme);
    expect(shadows.card.length).toBeGreaterThanOrEqual(2);
    expect(shadows.composer.length).toBeGreaterThanOrEqual(2);
    expect(shadows.popover.length).toBeGreaterThanOrEqual(2);
    expect(shadows.modal.length).toBeGreaterThanOrEqual(2);
    const line = hairlineTokens(scheme);
    expect(line.width).toBe(0.5);

    const palette = surfacePalette(scheme);
    expect(contrastRatio(palette.text, palette.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.muted, palette.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.accentText, palette.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.warningText, palette.warningBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(palette.successText, palette.successBg)).toBeGreaterThanOrEqual(4.5);

    // 验证 50% 毛玻璃激活与失焦回退，以及 faint -> mutedInk 自动对比度抬升。
    setTransparentNavigation(true);
    expect(sidebarSurfaceFill(scheme, true)).toBe(palette.sidebarTintVibrant);
    expect(sidebarSurfaceFill(scheme, true).endsWith("80")).toBe(true);
    expect(sidebarSurfaceFill(scheme, false)).toBe(palette.sidebarTintOpaque);
    const vibrant = materialPalette(scheme, true);
    expect(vibrant.faint).toBe(palette.mutedInk);
    expect(vibrant.muted).toBe(palette.mutedInk);
    expect(contrastRatio(vibrant.faint, palette.sidebarTintOpaque)).toBeGreaterThanOrEqual(4.5);
    const blurred = materialPalette(scheme, false);
    expect(blurred.faint).toBe(palette.faint);
  }
});

test("L0/L1 native layoutTree & viewStyle verifier across 1440x900, 1040x720, and 840x720 in light & dark", async () => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 1040, height: 720 },
    { width: 840, height: 720 },
  ] as const;

  const app = await open("../verification/Demo.tsx", { width: 1440, height: 900 });
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    const expectedPalette = surfacePalette(scheme);
    for (const vp of viewports) {
      await app.setViewport(vp.width, vp.height);
      const tree = app.layoutTree();
      expect(tree.length).toBeGreaterThan(0);
      expect(tree[0].frame.width).toBe(vp.width);
      expect(tree[0].frame.height).toBe(vp.height);

      const all = flatten(tree);
      const sidebar = all.find((n) => n.testID === "sidebar.root");
      const chatList = all.find((n) => n.testID === "chat.list");
      const composerInput = all.find((n) => n.testID === "composer.input");
      const composerSend = all.find((n) => n.testID === "composer.send");

      expect(Boolean(sidebar && chatList && composerInput && composerSend)).toBe(true);
      expect(sidebar!.clipped).toBe(false);
      expect(composerSend!.clipped).toBe(false);
      expect(composerSend!.frame.x + composerSend!.frame.width).toBeLessThanOrEqual(vp.width + 1);
      expect(composerSend!.frame.y + composerSend!.frame.height).toBeLessThanOrEqual(vp.height + 1);
      // 侧栏与主聊天区/发送按钮零重叠。
      expect(overlapArea(sidebar!.frame, chatList!.frame)).toBe(0);
      expect(overlapArea(sidebar!.frame, composerSend!.frame)).toBe(0);

      // 校验原生 viewStyle 令牌着色与圆角完整性。
      const sendStyle = app.viewStyle("id:composer.send");
      expect(sendStyle?.backgroundColor?.slice(0, 7).toLowerCase()).toBe(
        expectedPalette.accent.toLowerCase(),
      );
      expect(sendStyle?.cornerRadii).toEqual([
        tokens.radius.sm,
        tokens.radius.sm,
        tokens.radius.sm,
        tokens.radius.sm,
      ]);
      expect(sendStyle?.boxShadow && sendStyle.boxShadow.length >= 1).toBe(true);
    }
  }
});
