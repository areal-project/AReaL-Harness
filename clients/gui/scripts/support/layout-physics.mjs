import assert from "node:assert/strict";

export { LAYOUT_ROLES } from "../../oxlint-plugin-areal/layout-roles.ts";

export function assertLayoutPhysics(report, label = "") {
  assert.deepEqual(report.violations, [], label + " " + JSON.stringify(report.violations));
}

// 两个探针都直接交给 locator.evaluate，不能捕获模块作用域。
export function inspectStripPhysics(
  bar,
  {
    listSelector = '[role="tablist"]',
    itemSelector = "[data-side-pane-tab-id]",
    actionSelector = ":scope > button",
    activeSelector = "[data-active]",
    labelSelector = "span.truncate",
    closeSelector = 'button[aria-hidden="true"]',
    compactMinWidthPx = 320,
    compactMaxItems = 2,
    requireUnclippedStrip = true,
    epsilonPx = 1,
  } = {},
) {
  const list = bar.querySelector(listSelector);
  const actions = [...bar.querySelectorAll(actionSelector)];
  const items = list ? [...list.querySelectorAll(itemSelector)] : [];
  const violations = [];
  const report = { count: items.length, actions: actions.length, violations };
  const rect = (el) => el.getBoundingClientRect();
  const fail = (rule, ...nodes) =>
    violations.push({
      rule,
      layer: 0,
      selector: nodes.map((el) => el.dataset.sidePaneTabId ?? el.localName).join(" / "),
      rects: nodes.map((el) => rect(el).toJSON?.() ?? rect(el)),
      role: null,
    });
  if (!list || !items.length) {
    fail("missing-items", bar);
    return report;
  }
  const center = (el) => rect(el).top + rect(el).height / 2;
  const checkAlignment = (el) => {
    if (Math.abs(center(el) - center(bar)) > epsilonPx) fail("aligned", el, bar);
  };
  for (const action of actions) {
    checkAlignment(action);
    const box = rect(action);
    if (
      getComputedStyle(action).flexShrink !== "0" ||
      box.right > rect(bar).right ||
      box.width !== box.height ||
      !box.width
    )
      fail("fixed", action, bar);
  }
  for (const group of [[list, ...actions], items]) {
    for (let i = 1; i < group.length; i++)
      if (rect(group[i - 1]).right > rect(group[i]).left) fail("separated", group[i - 1], group[i]);
  }
  const active = items.filter((el) => el.matches(activeSelector));
  if (active.length !== 1) fail("visible", list);
  const style = getComputedStyle(list);
  const gutter =
    list.offsetHeight -
    parseFloat(style.borderTopWidth) -
    parseFloat(style.borderBottomWidth) -
    list.clientHeight;
  for (const item of items) {
    const label = item.querySelector(labelSelector);
    const close = item.querySelector(closeSelector);
    const box = rect(item);
    checkAlignment(item);
    if (label) checkAlignment(label);
    if (close) checkAlignment(close);
    if (
      !label ||
      !close ||
      !box.height ||
      Math.abs(box.height - rect(items[0]).height) > epsilonPx ||
      box.height > list.clientHeight + epsilonPx ||
      rect(close).right > box.right ||
      rect(close).left < box.left ||
      (active.includes(item) && rect(label).right > rect(close).left)
    )
      fail("uniform", item, ...[label, close].filter(Boolean));
    if (
      gutter > epsilonPx &&
      box.height > list.clientHeight + epsilonPx &&
      ["auto", "scroll"].includes(style.overflowX)
    )
      fail("scrollbar-height-crowding", item, list);
    if (
      active.includes(item) &&
      (box.left < rect(list).left - epsilonPx || box.right > rect(list).right + epsilonPx)
    )
      fail("visible", item, list);
    if (
      label &&
      label.scrollWidth > label.clientWidth + epsilonPx &&
      getComputedStyle(label).overflowX !== "visible" &&
      getComputedStyle(label).textOverflow !== "ellipsis" &&
      getComputedStyle(label).maskImage === "none"
    ) {
      // 标签栏边缘的渐隐不能代替单个标签的截断处理。
      const mask = label.closest('[data-layout-role="fade-mask"]');
      const tab = label.closest('[role="tab"]') ?? item;
      if (!mask || !item.contains(mask) || !tab.contains(mask)) fail("unmanaged-text-clip", label);
    }
  }
  if (
    rect(bar).width >= compactMinWidthPx &&
    items.length <= compactMaxItems &&
    list.scrollWidth !== list.clientWidth
  )
    fail("compact", list);
  if (requireUnclippedStrip && style.borderRadius !== "0px") fail("unclipped", list);
  return report;
}

export function inspectLayoutPhysics(
  root,
  {
    epsilonPx: eps = 1,
    checkViewport = true,
    checkPortals = true,
    stripSelectors = ['[role="tablist"]', '[role="toolbar"]', ".side-pane-tabbar"],
    interactiveSelector = 'button,[role="button"],[role="tab"],[role="menuitem"],a,input,textarea,select',
  } = {},
) {
  const portal = [
    'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],[role="tooltip"],[popover]:popover-open',
    '[data-slot="dialog-content"]',
    '[data-slot="sheet-content"]',
    '[data-slot="popover-content"]',
    '[data-slot="select-content"]',
    '[data-slot="tooltip-content"]',
    '[data-slot="dropdown-menu-content"]',
    '[data-slot="dropdown-menu-sub-content"]',
    '[data-slot="context-menu-content"]',
    '[data-slot="context-menu-sub-content"]',
  ].join(",");
  const active = '[data-active],[aria-selected="true"],:focus-within';
  const violations = [];
  const cache = new Map();
  function measure(el) {
    if (!cache.has(el)) {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const layer =
        el.matches(portal) || style.position === "fixed"
          ? 3
          : style.position === "sticky"
            ? 2
            : style.position === "absolute"
              ? 1
              : 0;
      cache.set(el, { el, style, box, layer, role: el.dataset.layoutRole ?? null });
    }
    return cache.get(el);
  }
  const interactive = (el) =>
    el.matches(interactiveSelector) || !!el.querySelector(interactiveSelector);
  const visible = ({ el, box, role }) =>
    box.width > 0 &&
    box.height > 0 &&
    !el.closest("[hidden],[inert]") &&
    (!el.closest('[aria-hidden="true"]') || interactive(el) || role !== null) &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  function fail(rule, node, other) {
    const { el, layer, role } = node;
    violations.push({
      rule,
      layer,
      selector: el.id
        ? "#" + el.id
        : el.localName + (el.dataset.slot ? '[data-slot="' + el.dataset.slot + '"]' : ""),
      role,
      rects: (other ? [node.box, other.box] : [node.box]).map((box) => box.toJSON?.() ?? box),
    });
  }
  const overlaps = (a, b) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > eps &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > eps;
  const outsideX = (a, b) => a.left < b.left - eps || a.right > b.right + eps;
  const outsideY = (a, b) => a.top < b.top - eps || a.bottom > b.bottom + eps;
  const scrolls = (value) => value === "auto" || value === "scroll";
  const hasText = (el) => !!el.textContent.trim();
  function checkLabelClearance(overlay, peer) {
    if (peer.role === "fade-mask") return;
    if (!peer.el.childElementCount) {
      if (hasText(peer.el) && overlaps(overlay.box, peer.box))
        fail("affordance-label-overlap", overlay, peer);
      return;
    }
    for (const child of peer.el.children) {
      const node = measure(child);
      if (visible(node)) checkLabelClearance(overlay, node);
    }
  }
  function checkClip(node) {
    const { el, box, layer } = node;
    const control = el.matches(interactiveSelector);
    const media = el.matches("img,svg,canvas");
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const ancestor = measure(parent);
      const { overflowX: x, overflowY: y } = ancestor.style;
      const left = ancestor.box.left + parent.clientLeft;
      const top = ancestor.box.top + parent.clientTop;
      const port = {
        left,
        top,
        right: left + parent.clientWidth,
        bottom: top + parent.clientHeight,
      };
      const relevant = el.matches(active) || !!el.closest('[data-active],[aria-selected="true"]');
      // 只声明 overflow-x: auto 时，浏览器也会把 overflow-y 计算成 auto。
      // 原本就比容器高的内容属于正常纵向滚动。
      if (scrolls(x)) {
        const available =
          parent.offsetHeight -
          parseFloat(ancestor.style.borderTopWidth) -
          parseFloat(ancestor.style.borderBottomWidth);
        if (
          available - parent.clientHeight > eps &&
          box.height <= available + eps &&
          box.height > parent.clientHeight + eps
        )
          fail("scrollbar-height-crowding", node, ancestor);
      }
      if (layer === 2 && (scrolls(x) || scrolls(y))) {
        if (outsideX(box, port)) fail("sticky-overflow", node, ancestor);
        break;
      }
      if (node.role !== "edge-resizer" && (control || media || el.matches(active))) {
        const clipX = x === "hidden" || x === "clip" || (scrolls(x) && relevant);
        const clipY = y === "hidden" || y === "clip" || (scrolls(y) && relevant);
        if (
          ((clipX && outsideX(box, port)) ||
            (clipY && outsideY(box, port) && ancestor.role !== "clipped-preview")) &&
          !(media && ancestor.role === "clipped-media")
        )
          fail("parent-clip", node, ancestor);
      }
      if (ancestor.layer === 3 || parent === root || scrolls(x) || scrolls(y)) break;
    }
  }
  function checkRole(node, flow) {
    const { el, style, box, layer, role } = node;
    const host = measure(layer === 1 ? (el.offsetParent ?? el.parentElement) : el.parentElement);
    const bounds = host.box;
    switch (role) {
      case "overlay-affordance":
        if (layer !== 1 || outsideX(box, bounds) || outsideY(box, bounds))
          fail("affordance-outside-host", node, host);
        if (host.el.matches("[data-active],:hover,:focus-within"))
          for (const peer of flow) checkLabelClearance(node, peer);
        break;
      case "badge-anchor":
        if (
          interactive(el) ||
          box.width > 24 ||
          box.height > 24 ||
          box.left > bounds.right + 4 ||
          box.right < bounds.left - 4 ||
          box.top > bounds.bottom + 4 ||
          box.bottom < bounds.top - 4
        )
          fail("badge-anchor", node, host);
        break;
      case "edge-resizer": {
        const crosses = (start, end, edge) =>
          start <= edge && end >= edge && Math.max(edge - start, end - edge) <= 16;
        const vertical =
          box.bottom > bounds.top &&
          box.top < bounds.bottom &&
          [bounds.left, bounds.right].some((edge) => crosses(box.left, box.right, edge));
        const horizontal =
          box.right > bounds.left &&
          box.left < bounds.right &&
          [bounds.top, bounds.bottom].some((edge) => crosses(box.top, box.bottom, edge));
        if (el.getAttribute("role") !== "separator" || !(vertical || horizontal))
          fail("edge-resizer", node, host);
        break;
      }
      case "bleed-divider":
        if (
          interactive(el) ||
          hasText(el) ||
          box.height > 1 ||
          box.left < bounds.left - eps ||
          box.right > bounds.right + eps
        )
          fail("bleed-divider", node, host);
        break;
      case "fade-mask":
        if (layer === 1 ? style.pointerEvents !== "none" : style.maskImage === "none")
          fail("fade-mask", node);
        break;
      case "clipped-media":
      case "clipped-preview":
      case null:
        break;
      default:
        fail("unknown-layout-role", node);
    }
    if (
      layer === 1 &&
      !["overlay-affordance", "badge-anchor", "edge-resizer", "fade-mask"].includes(role) &&
      interactive(el)
    )
      for (const peer of flow)
        if (overlaps(box, peer.box)) fail("undeclared-absolute-overlap", node, peer);
  }

  function visit(node) {
    const { el, layer, style, box } = node;
    if (layer === 3 && !checkPortals) return;
    if (
      layer === 3 &&
      checkViewport &&
      (box.left < -eps ||
        box.top < -eps ||
        box.right > innerWidth + eps ||
        box.bottom > innerHeight + eps)
    )
      fail("portal-viewport", node);
    if (
      style.overflowX !== "visible" &&
      el.clientWidth &&
      el.scrollWidth > el.clientWidth + eps &&
      Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim()) &&
      style.textOverflow !== "ellipsis" &&
      style.maskImage === "none"
    ) {
      const host = el.closest(interactiveSelector);
      const mask = el.closest('[data-layout-role="fade-mask"]');
      if (host && (!mask || !host.contains(mask))) fail("unmanaged-text-clip", node);
    }
    const children = Array.from(el.children, measure).filter(visible);
    const flow = children.filter((child) => child.layer === 0 && child.role !== "bleed-divider");
    if (["flex", "inline-flex", "grid", "inline-grid", "block"].includes(style.display))
      for (let i = 0; i < flow.length; i++)
        for (let j = 0; j < i; j++)
          if (overlaps(flow[i].box, flow[j].box)) fail("flow-sibling-overlap", flow[i], flow[j]);
    if (stripSelectors.some((selector) => el.matches(selector))) {
      const vertical =
        el.getAttribute("aria-orientation") === "vertical" ||
        style.flexDirection.startsWith("column");
      if (el.dataset.variant === "strip" && style.borderRadius !== "0px") fail("unclipped", node);
      for (const child of flow) {
        const b = child.box;
        if (!vertical && Math.abs(b.top + b.height / 2 - box.top - box.height / 2) > eps)
          fail("aligned", child, node);
        if (
          !vertical &&
          el.matches('[role="tablist"]') &&
          (Math.abs(b.height - flow[0].box.height) > eps || b.height > el.clientHeight + eps)
        )
          fail("uniform", child, node);
        if (
          child.el.matches("button") &&
          !child.el.matches('[role="tab"]') &&
          !hasText(child.el) &&
          (child.style.flexShrink !== "0" || Math.abs(b.height - b.width) > eps)
        )
          fail("fixed", child, node);
      }
    }
    for (const child of children) {
      if (child.layer !== 3) checkClip(child);
      if (child.layer === 1 || child.role) checkRole(child, flow);
      visit(child);
    }
  }
  const rootNode = measure(root);
  if (rootNode.role === "edge-resizer" && visible(rootNode)) checkRole(rootNode, []);
  visit(rootNode);
  return { violations };
}

// 左右两组之间没有共享的按钮父节点，容器本身不相交也可能发生按钮越界。
export function inspectComposerToolbar(toolbar) {
  const bounds = toolbar.getBoundingClientRect();
  const buttons = [...toolbar.querySelectorAll("button")].filter(
    (el) => el.getClientRects().length,
  );
  const violations = [];
  const name = (el) => el.dataset.testid || el.ariaLabel || el.className;
  for (const selector of [
    '[data-composer-leading-actions] [aria-label^="更改权限"]',
    '[data-testid="context-meter"]',
    '[data-testid="composer-model-trigger"][aria-label*="Extended Reasoning Model"]',
    '[aria-label^="选择思考强度"]',
    '[data-testid="chat-send-button"]',
  ]) {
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
      !button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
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
