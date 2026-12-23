import assert from "node:assert/strict";

export async function measureFocusRing(shell) {
  // 普通模式用无模糊外阴影，强制色用 outline。等过渡完成后再读实际扩展距离。
  // 强制颜色和其他媒体变化可能取消 CSS 过渡。Animation.finished 中止时仍以最终计算样式为准。
  await Promise.allSettled(
    shell
      .getAnimations()
      .filter((animation) => animation.transitionProperty === "box-shadow")
      .map((animation) => animation.finished),
  );
  const style = getComputedStyle(shell);
  const offset = parseFloat(style.outlineOffset);
  // Chromium 在 outline-style: none 时仍可能返回非零的 outline-width。
  const transparent = (color) => /^(?:transparent|rgba\(.*?, 0\))$|\/ 0\)$/.test(color);
  const width =
    ["none", "hidden"].includes(style.outlineStyle) || transparent(style.outlineColor)
      ? 0
      : parseFloat(style.outlineWidth);
  // 多层阴影可能包含透明占位层、普通投影及焦点环。颜色函数内的逗号不分层。
  let spread = 0;
  for (const layer of style.boxShadow.split(/, (?![^(]*\))/)) {
    const match = layer.match(/^(.+) 0px 0px 0px ([\d.]+)px$/);
    if (match && !transparent(match[1])) spread = Math.max(spread, Number(match[2]));
  }
  if (!width && !spread) throw new Error(`Missing outer focus ring: ${style.boxShadow}`);
  const reach = spread ? Math.max(spread, width ? width + offset : 0) : width + offset;
  const box = shell.getBoundingClientRect();
  const ring = {
    left: box.left - reach,
    top: box.top - reach,
    right: box.right + reach,
    bottom: box.bottom + reach,
  };
  const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (let node = shell.parentElement; node; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    if (overflowX !== "visible") {
      const left = rect.left + node.clientLeft;
      clip.left = Math.max(clip.left, left);
      clip.right = Math.min(clip.right, left + node.clientWidth);
    }
    if (overflowY !== "visible") {
      const top = rect.top + node.clientTop;
      clip.top = Math.max(clip.top, top);
      clip.bottom = Math.min(clip.bottom, top + node.clientHeight);
    }
  }
  return { ring, clip, width, offset, spread, reach };
}

export function assertFocusRing({ ring, clip }) {
  assert.ok(
    ring.left >= clip.left &&
      ring.top >= clip.top &&
      ring.right <= clip.right &&
      ring.bottom <= clip.bottom,
    `Outer focus ring clipped: ${JSON.stringify({ ring, clip })}`,
  );
}

// 通过 locator.evaluate 在页面内执行。任务区内可滚动到的按钮也参与比较。
export function measureTaskActions(root) {
  const visible = (el) =>
    !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 0 &&
    el.getBoundingClientRect().height > 0;
  const overlays = '[role="dialog"], [role="alertdialog"], dialog[open], [popover]:popover-open';
  function measure(region) {
    const overlay = region.closest(overlays);
    const primary = new Map();
    const stretched = [];
    let count = 0;
    for (const button of region.querySelectorAll("button")) {
      if (!visible(button) || button.closest(overlays) !== overlay) continue;
      count++;
      const text = button.innerText.trim();
      const label = button.ariaLabel || text || button.outerHTML.slice(0, 100);
      const { actionEmphasis, variant } = button.dataset;
      if (actionEmphasis ? actionEmphasis === "primary" : variant === "default") {
        const split = button.closest(".approval-split");
        const key =
          split && button.hasAttribute("aria-haspopup") ? split.querySelector("button") : button;
        if (!primary.has(key)) primary.set(key, label);
      }
      if (
        !text ||
        !variant ||
        button.closest('nav, [role="navigation"]') ||
        button.classList.contains("w-full")
      )
        continue;
      const parent = button.parentElement;
      const layout = getComputedStyle(parent);
      if (
        !layout.display.includes("flex") ||
        layout.flexDirection !== "column" ||
        getComputedStyle(button).justifyContent !== "center"
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(button);
      const width = button.getBoundingClientRect().width;
      if (
        width >= parent.getBoundingClientRect().width * 0.8 &&
        width - range.getBoundingClientRect().width > 120
      )
        stretched.push({ label, width });
    }
    return {
      count,
      primary: [...primary.values()],
      stretched,
      coherent: visible(region) && primary.size <= 1 && !stretched.length,
    };
  }
  // 浮层可能通过 portal 挂到 body。独立计数，不能与背后的页面互相抵扣。
  const task = measure(root);
  const foreground = [...document.querySelectorAll(overlays)]
    .filter((el) => visible(el) && !el.contains(root))
    .map(measure);
  return {
    ...task,
    foreground,
    coherent: task.count > 0 && task.coherent && foreground.every((item) => item.coherent),
  };
}
