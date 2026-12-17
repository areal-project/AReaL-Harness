// 只声明探针实际读取的字段，原生元素通过结构类型满足约束。
interface ProbeElement {
  getBoundingClientRect(): {
    width: number;
    height: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
  };
  getClientRects(): { length: number };
  matches(selector: string): boolean;
  querySelectorAll(selector: "button"): Iterable<ToolbarButton>;
  querySelectorAll(selector: string): Iterable<ProbeElement>;
  ownerDocument: {
    elementFromPoint(x: number, y: number): { outerHTML: string } | null;
    defaultView: null | {
      getComputedStyle(el: ProbeElement): {
        borderTopWidth: string;
        borderBottomWidth: string;
        borderLeftWidth: string;
        borderRightWidth: string;
        clip: string;
        clipPath: string;
        maskImage: string;
        overflowX: string;
        overflowY: string;
        textOverflow: string;
      };
    };
  };
  contains(el: unknown): boolean;
  scrollIntoView(options: { block: "center"; inline: "nearest" }): void;
  dataset: Record<string, string | undefined>;
  tagName: string;
  outerHTML: string;
  offsetHeight: number;
  offsetWidth: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}
interface ToolbarButton extends ProbeElement {
  ariaLabel: string | null;
  className: string;
  disabled: boolean;
}
// 左右两组之间没有共享的按钮父节点，容器本身不相交也可能发生按钮越界。
export function inspectComposerToolbar(toolbar: ProbeElement, requiredSelectors: string[] = []) {
  const bounds = toolbar.getBoundingClientRect();
  const buttons = [...toolbar.querySelectorAll("button")].filter(
    (el) => el.getClientRects().length,
  );
  const violations = [];
  const name = (el: ToolbarButton) => el.dataset.testid || el.ariaLabel || el.className;
  for (const selector of requiredSelectors) {
    if (!buttons.some((button) => button.matches(selector)))
      violations.push({ rule: "composer-missing", selector });
  }
  for (const [index, button] of buttons.entries()) {
    const box = button.getBoundingClientRect();
    if (
      box.width < 24 ||
      box.height < 24 ||
      box.left < bounds.left ||
      box.right > bounds.right ||
      box.top < bounds.top ||
      box.bottom > bounds.bottom
    )
      violations.push({ rule: "composer-bounds", selector: name(button) });
    if (
      button.disabled ||
      !button.contains(
        toolbar.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2),
      )
    )
      violations.push({ rule: "composer-hit", selector: name(button) });
    for (const peer of buttons.slice(index + 1)) {
      const other = peer.getBoundingClientRect();
      if (
        box.left < other.right &&
        other.left < box.right &&
        box.top < other.bottom &&
        other.top < box.bottom
      )
        violations.push({ rule: "composer-overlap", selector: name(button) + " / " + name(peer) });
    }
  }
  return { buttons: buttons.map(name), violations };
}

// 每个探针可单独序列化给 Playwright，不读取模块作用域。
export function inspectTarget(el: ProbeElement) {
  el.scrollIntoView({ block: "center", inline: "nearest" });
  const { width, height, left, top } = el.getBoundingClientRect();
  if (width < 24 || height < 24)
    throw new Error(`small target ${el.outerHTML.slice(0, 130)} ${width}×${height}`);
  const hit = el.ownerDocument.elementFromPoint(left + width / 2, top + height / 2);
  if (!el.contains(hit))
    throw new Error(
      `blocked target ${el.outerHTML.slice(0, 130)} by ${hit?.outerHTML.slice(0, 120)}`,
    );
}

export function inspectScrollbars(el: ProbeElement) {
  const css = el.ownerDocument.defaultView!.getComputedStyle(el);
  const x =
    el.offsetHeight -
    el.clientHeight -
    parseFloat(css.borderTopWidth) -
    parseFloat(css.borderBottomWidth);
  const y =
    el.offsetWidth -
    el.clientWidth -
    parseFloat(css.borderLeftWidth) -
    parseFloat(css.borderRightWidth);
  if (x !== 15 || y !== 15) throw new Error(`scrollbars ${x}×${y}`);
}

// 外框能容纳子节点时，内部的固定高度或隐藏溢出仍可能截断文字。
export function inspectOverflow(scope: ProbeElement) {
  if (scope.scrollWidth > scope.clientWidth)
    throw new Error(
      `horizontal overflow ${scope.dataset.family ?? scope.tagName}: ${scope.scrollWidth} > ${scope.clientWidth}`,
    );
  for (const el of [scope, ...scope.querySelectorAll("*")]) {
    if (
      el.matches(
        '.sr-only,input[aria-hidden="true"],[data-layout-role="clipped-media"],[data-layout-role="clipped-preview"],[data-layout-role="fade-mask"]',
      )
    )
      continue;
    const horizontal = el.scrollWidth > el.clientWidth;
    const vertical = el.scrollHeight > el.clientHeight;
    if (!horizontal && !vertical) continue;
    const css = el.ownerDocument.defaultView!.getComputedStyle(el);
    // cmdk 和 Base UI 的屏幕阅读器标签使用内联裁剪样式，没有 sr-only 类。
    if (
      el.clientWidth === 1 &&
      el.clientHeight === 1 &&
      (css.clip === "rect(0px, 0px, 0px, 0px)" || css.clipPath === "inset(50%)")
    )
      continue;
    if (css.maskImage !== "none") continue;
    const clipped = (value: string) => value === "hidden" || value === "clip";
    if (
      (horizontal && clipped(css.overflowX) && css.textOverflow !== "ellipsis") ||
      (vertical && clipped(css.overflowY))
    )
      throw new Error(
        `unmanaged clipping ${el.outerHTML.slice(0, 130)} ${el.scrollWidth}×${el.scrollHeight} in ${el.clientWidth}×${el.clientHeight}`,
      );
  }
}
