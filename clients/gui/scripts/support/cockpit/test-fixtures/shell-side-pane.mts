import { withFrameTimeout } from "../../frame-wait.mjs";
import assert from "node:assert/strict";
import type { Page } from "../../../../app/node_modules/playwright-core/index.js";
import { applyDirtyEnvironment, FONT_SIZES, STRESS_LABELS } from "../../dirty-env-fixtures.mjs";
import { emitLayoutEvidence } from "../../contact-sheet.mjs";
import {
  inspectComposerToolbar,
  inspectLayoutPhysics,
  inspectStripPhysics,
} from "../../layout-physics.mjs";
import { oracle } from "../plan.mts";

const ascii = STRESS_LABELS["file:a"];
const cjk = STRESS_LABELS["terminal:b"];
const ids = [
  "browser:a",
  "browser:b",
  "browser:c",
  "files",
  "changes",
  "file:" + ascii,
  "file:" + cjk + ".ts",
];
const permissionSelector = '[data-composer-leading-actions] [aria-label^="更改权限"]';
const requiredActions = [
  permissionSelector,
  '[data-testid="context-meter"]',
  '[data-testid="composer-model-trigger"][aria-label*="Extended Reasoning Model"]',
  '[aria-label^="选择思考强度"]',
  '[data-testid="chat-send-button"]',
];
const tab = "[data-side-pane-tab-id]";
const close = 'button[aria-hidden="true"]';
export const composerViewport = { width: 980, height: 620 };
export const shellViewports = [
  { width: 1280, height: 800 },
  { width: 900, height: 700 },
];

async function populate(page: Page) {
  await page
    .locator('.areal-workbench[data-startup-ready="true"][data-thread-id="thread-0"] .messages')
    .waitFor();
  const sampling = page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await withFrameTimeout(sampling);
  await page.keyboard.press("Control+p");
  await page.getByTestId("workspace-file-tree").waitFor();
  await page.getByRole("button", { name: "打开侧边面板标签页" }).click();
  await page.getByRole("menuitem", { name: /审查/ }).click();
  await page.getByTestId("workspace-review").waitFor();
  await page.locator('[data-side-pane-tab-id="files"] [role=tab]').click();
  const tree = page.getByTestId("workspace-file-tree");
  await tree.getByText(ascii, { exact: true }).click();
  // 单击只打开临时预览，必须明确保留才能同时显示两个文件。
  await page
    .locator(tab + "[data-active]")
    .getByRole("tab")
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "保留标签页" }).click();
  await page.locator('[data-side-pane-tab-id="files"] [role=tab]').click();
  await tree.getByText(cjk + ".ts", { exact: true }).click();
  await page
    .locator(tab)
    .nth(ids.length - 1)
    .waitFor();
  assert.deepEqual(
    await page
      .locator(tab)
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-side-pane-tab-id"))),
    ids,
  );
}

async function fonts(page: Page) {
  const metrics = await page
    .locator(tab + "[data-active] span.truncate")
    .evaluate(async (el, text) => {
      await document.fonts.ready;
      const style = getComputedStyle(el);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = style.fontSize + " " + style.fontFamily;
      return {
        status: document.fonts.status,
        size: style.fontSize,
        cjk: ctx.measureText(text).width,
        latin: ctx.measureText("a".repeat(text.length)).width,
      };
    }, cjk);
  // fonts.check 也会接受回退字体。记录 Chromium 实际用于当前中文标签的字体及字形数。
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: tab + "[data-active] span.truncate",
    });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    return { ...metrics, glyphs: fonts.map((f) => [f.familyName, f.glyphCount]) };
  } finally {
    await session.detach();
  }
}

// 外壳按可见分区检查边界。完整视图保留底层对话，不能把两个占同一网格的面板当作同层兄弟。
// 侧栏与浏览器导航检查整棵子树。标签栏的关闭按钮有意覆盖触发器，单独检查命中和文字间距。
// 完整视图额外的会话入口不是可关闭标签，统一高度、可见性和滚动条由专用探针检查。
async function physics(page: Page, count: number, full: boolean) {
  await page.locator(".work-surface:not([data-panel-transition])").waitFor();
  const bar = page.locator(".side-pane-tabbar");
  const browser = await bar.evaluate((el) => el.hasAttribute("data-browser"));
  if (browser) await page.locator(".browser-location input").waitFor();
  const sampling = page.evaluate(
    async ({ full, browser }) => {
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
      const rect = (selector: string) => get(selector).getBoundingClientRect();
      const side = rect(".sidebar"),
        conversation = rect(".work-surface"),
        pane = rect(".workspace-side-panel"),
        bar = rect(".side-pane-tabbar");
      const regions = [
        ".areal-workbench",
        ".sidebar",
        ".work-area",
        ".workspace-side-panel",
        ".side-pane-tabbar",
        ...(browser ? [".browser-nav"] : []),
        ...(full ? [] : [".work-surface"]),
      ];
      const overflow = regions.filter((selector) => {
        const el = get(selector),
          r = rect(selector);
        return (
          !r.width ||
          !r.height ||
          r.left < -1 ||
          r.top < -1 ||
          r.right > innerWidth + 1 ||
          r.bottom > innerHeight + 1 ||
          // 侧栏的拖动热区跨过分隔线，只允许其实际突出量。
          el.scrollWidth >
            el.clientWidth +
              1 +
              (selector === ".sidebar"
                ? Math.min(16, Math.max(0, rect(".sidebar-resize").right - side.right))
                : 0) ||
          el.scrollHeight > el.clientHeight + 1
        );
      });
      const aligned =
        side.right <= (full ? pane : conversation).left + 1 &&
        (full || conversation.right <= pane.left + 1) &&
        bar.left >= pane.left - 1 &&
        bar.right <= pane.right + 1 &&
        (!browser ||
          (bar.bottom <= rect(".browser-nav").top + 1 &&
            rect(".browser-nav").left >= pane.left - 1 &&
            rect(".browser-nav").right <= pane.right + 1));
      const list = get(".side-pane-tabbar [role=tablist]");
      const missingRoles = [
        '.sidebar-resize[data-layout-role="edge-resizer"]',
        '.side-pane-resize[data-layout-role="edge-resizer"]',
        '[data-side-pane-tab-id][data-active] button[data-layout-role="overlay-affordance"]',
      ].filter((selector) => !get(selector));
      return {
        overflow,
        missingRoles,
        aligned,
        gutter: list.offsetHeight - list.clientHeight,
        pane: Math.round(pane.width),
        sidebar: side.width,
        active: get("[data-side-pane-tab-id][data-active]").dataset.sidePaneTabId,
      };
    },
    { full, browser },
  );
  const bounds = await withFrameTimeout(sampling);
  const strip = await bar.evaluate(inspectStripPhysics, {});
  const layout = await bar.evaluate(inspectLayoutPhysics, {
    stripSelectors: [".side-pane-tabbar"],
  });
  const edge = await page.locator(".side-pane-resize").evaluate(inspectLayoutPhysics, {});
  const sidebar = await page.locator(".sidebar").evaluate(inspectLayoutPhysics, {});
  const toolbar = browser
    ? await page.locator(".browser-nav").evaluate(inspectLayoutPhysics, {})
    : null;
  const violations = [
    ...strip.violations,
    ...layout.violations,
    ...sidebar.violations,
    ...edge.violations,
    ...(toolbar?.violations ?? []),
  ];
  oracle(strip.count === count && strip.actions >= 2, "tabCount");
  return { bounds, violations };
}

async function switchPages(page: Page) {
  const root = page.locator("#root");
  const choose = (id: string) =>
    page.locator(`[data-side-pane-tab-id="browser:${id}"] [role=tab]`).click();
  const ack = async (id: string) => {
    await page.locator(`#root[data-pending="${id}"]`).waitFor({ state: "attached" });
    await root.evaluate((el) => el.dispatchEvent(new Event("ack")));
  };
  const frame = (width: number) => page.locator(`.browser-view canvas[width="${width}"]`).waitFor();
  await frame(101);
  await root.evaluate((el) => {
    el.dataset.hold = "true";
    el.dataset.lifecycle = "";
  });
  await choose("b");
  await page.locator('#root[data-pending="b"]').waitFor({ state: "attached" });
  await page.locator('#root[data-lifecycle*="hide:a"]').waitFor({ state: "attached" });
  oracle((await root.getAttribute("data-lifecycle")) === " hide:a", "prematureShow");
  await choose("a");
  await ack("b");
  await ack("a");
  await frame(101);
  assert.equal(await root.getAttribute("data-lifecycle"), " hide:a ack:b ack:a show:a");
  for (const target of ["a", "c"]) {
    await root.evaluate((el) => {
      el.dataset.lifecycle = "";
    });
    await choose("b");
    await page.locator('#root[data-pending="b"]').waitFor({ state: "attached" });
    await page.locator('[data-side-pane-tab-id="files"] [role=tab]').click();
    await page.getByTestId("workspace-file-tree").waitFor();
    await choose(target);
    await page.locator(`[data-side-pane-tab-id="browser:${target}"][data-active]`).waitFor();
    oracle((await root.getAttribute("data-pending")) === "b", "concurrentSelect");
    oracle((await root.getAttribute("data-lifecycle")) === " hide:a", "prematureReturnShow");
    await ack("b");
    await ack(target);
    await frame(101);
    assert.equal(
      await root.getAttribute("data-lifecycle"),
      ` hide:a ack:b ack:${target} show:${target}`,
    );
  }
  await choose("b");
  await ack("b");
  await frame(101);
  await page.getByRole("button", { name: "刷新页面" }).click();
  await frame(102);
  const input = page.locator(".browser-location input");
  assert.equal(await input.inputValue(), "b.invalid");
  assert.match(await page.locator(tab + "[data-active]").innerText(), /Documentation/);
  await input.fill("next.invalid");
  await input.press("Enter");
  await frame(103);
  assert.equal(await input.inputValue(), "next.invalid");
  await page
    .locator(tab + "[data-active]")
    .getByText(/Next page/)
    .waitFor();
  await choose("a");
  await ack("a");
  await frame(103);
  assert.equal(await input.inputValue(), "a.invalid");
  await root.evaluate((el) => {
    delete el.dataset.hold;
  });
}

export async function shellSidePaneCase(
  page: Page,
  mutation: boolean,
  out: string,
  observe: (step: string, data: object) => void,
) {
  const bar = page.locator(".side-pane-tabbar");
  const list = bar.getByRole("tablist");
  const active = bar.locator(tab + "[data-active]");
  const reset = (theme: string) =>
    page.locator("#root").evaluate((root, theme) => {
      root.setAttribute("data-theme", theme);
      root.dispatchEvent(new Event("reset-shell"));
    }, theme);
  let first = true;
  for (const theme of ["light", "dark"])
    for (const fontSize of FONT_SIZES)
      for (const viewport of shellViewports) {
        await page.setViewportSize(viewport);
        await applyDirtyEnvironment(page, fontSize);
        if (!first) await reset(theme);
        first = false;
        await populate(page);
        const actual = await page.evaluate(() => ({
          dark: document.documentElement.classList.contains("dark"),
          contentSize: getComputedStyle(document.documentElement)
            .getPropertyValue("--content-font-size")
            .trim(),
          size: getComputedStyle(document.documentElement)
            .getPropertyValue("--ui-font-size")
            .trim(),
        }));
        oracle(
          actual.dark === (theme === "dark") &&
            actual.size === fontSize + "px" &&
            actual.contentSize === actual.size,
          "appearance",
        );
        const font = await fonts(page);
        observe("sample", { theme, fontSize, viewport, font });
        const check = async (step: string, count = ids.length, full = false) => {
          const { bounds, violations } = await physics(page, count, full);
          for (const selector of bounds.missingRoles)
            violations.push({ rule: "missing-layout-role", selector });
          if (!bounds.aligned) violations.push({ rule: "shell-alignment", selector: ".work-area" });
          for (const selector of bounds.overflow)
            violations.push({ rule: "shell-overflow", selector });
          await emitLayoutEvidence(
            page,
            bar,
            [mutation ? "mutation" : "control", theme, fontSize, viewport.width, step].join("-"),
            violations,
            out,
          );
          const rules = [...new Set(violations.map((v) => v.rule))];
          observe(step, {
            ...bounds,
            count,
            rules,
            ...(violations.length ? { first: violations[0] } : {}),
          });
          // 自适应列表会随滚动条增高并偏离中线，定高列表则挤占标签空间。
          if (mutation)
            assert(
              bounds.gutter === 15 &&
                rules.includes("unclipped") &&
                (rules.includes("aligned") || rules.includes("scrollbar-height-crowding")),
            );
          oracle(bounds.aligned && !bounds.overflow.length && !violations.length, "layoutPhysics");
          return bounds;
        };
        if (mutation) {
          // 单独把权限按钮移到上下文环上，原有标签栏反例仍须独立命中。
          await page.getByTestId("chat-input").fill("检查布局");
          const composer = page.locator(".work-surface .composer-toolbar:visible");
          await composer.getByTestId("context-meter").waitFor();
          await composer.evaluate((el, selector) => {
            const permission = el.querySelector<HTMLElement>(selector)!;
            const context = el.querySelector('[data-testid="context-meter"]')!;
            permission.style.translate =
              context.getBoundingClientRect().left - permission.getBoundingClientRect().left + "px";
          }, permissionSelector);
          const result = await composer.evaluate(inspectComposerToolbar, requiredActions);
          observe("composer-mutation", result);
          assert(
            result.violations.some(
              (v) => v.rule === "composer-overlap" && v.selector.includes("context-meter"),
            ),
          );
        }
        const initial = await check("initial");
        if (!mutation && viewport.width === 1280) {
          await page.getByTestId("chat-input").fill("检查布局");
          await page.setViewportSize(composerViewport);
          const composer = page.locator(".work-surface .composer-toolbar:visible");
          await composer.locator('.context-ring-value[stroke-opacity="1"]').waitFor();
          const { bounds } = await physics(page, ids.length, false);
          oracle(bounds.aligned && bounds.sidebar > 0 && bounds.pane > 0, "threePane");
          const result = await composer.evaluate(inspectComposerToolbar, requiredActions);
          observe("composer", { theme, fontSize, viewport: composerViewport, ...result });
          await emitLayoutEvidence(
            page,
            composer,
            `composer-${theme}-${fontSize}-980`,
            result.violations,
            out,
          );
          oracle(!result.violations.length, "layoutPhysics");
          await page.getByTestId("chat-input").fill("");
          await page.setViewportSize(viewport);
          await physics(page, ids.length, false);
        }
        const inactive = bar.locator(tab).nth(ids.length - 2);
        await page.mouse.move(0, 0);
        oracle(
          await inactive
            .locator(close)
            .evaluate((el) => getComputedStyle(el).pointerEvents === "none"),
          "inactiveClose",
        );
        const before = await inactive.boundingBox();
        assert(before);
        await page.mouse.move(before.x + before.width - 14, before.y + before.height / 2);
        const hit = await inactive.evaluate((el, sel) => {
          const button = el.querySelector(sel)!;
          const box = el.getBoundingClientRect(),
            b = button.getBoundingClientRect();
          return {
            width: box.width,
            interactive:
              getComputedStyle(button).pointerEvents !== "none" &&
              b.left >= box.left &&
              b.right <= box.right &&
              b.top >= box.top &&
              b.bottom <= box.bottom &&
              button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) &&
              el.querySelector("span.truncate")!.getBoundingClientRect().right <= b.left,
          };
        }, close);
        oracle(hit.width === before.width && hit.interactive, "hoverClose");
        await check("hover");
        oracle(
          await list.evaluate((el) => {
            el.scrollLeft = el.scrollWidth;
            return (
              el.scrollLeft > 0 &&
              el.firstElementChild!.getBoundingClientRect().right <=
                el.getBoundingClientRect().left + 1
            );
          }),
          "overflowStrip",
        );
        // 在概览中切换，避免 Playwright 点击离屏标签前自动滚动而掩盖 reveal 失效。
        await page.getByRole("button", { name: "打开侧边面板标签页" }).click();
        await page.getByRole("menuitem", { name: /搜索标签页/ }).click();
        const choice = page.locator('[role="option"][data-value="browser:a"]');
        await choice.click();
        // 概览退场后会把焦点归还给菜单按钮，等它卸载再开始下一次键盘操作。
        await choice.waitFor({ state: "detached" });
        await bar.locator('[data-side-pane-tab-id="browser:a"][data-active]').waitFor();
        await page.locator(".browser-location input").waitFor();
        oracle(
          (await page.locator("#root").getAttribute("data-selected")) === "a",
          "browserSelected",
        );
        await check("reveal");
        if (theme === "light" && fontSize === 14 && viewport.width === 1280) {
          await switchPages(page);
          observe("switch-reload-navigate", {
            selected: await page.locator("#root").getAttribute("data-selected"),
          });
        }
        await active.locator(close).click();
        await bar.locator('[data-side-pane-tab-id="browser:a"]').waitFor({ state: "detached" });
        oracle(
          (await page.locator("#root").getAttribute("data-released")) === "a",
          "browserReleased",
        );
        await check("close", ids.length - 1);
        const resizer = page.locator(".side-pane-resize");
        await resizer.press("ArrowRight");
        await page.locator('.side-pane-resize[aria-valuenow="48"]').waitFor();
        const narrow = await check("narrow", ids.length - 1);
        oracle(narrow.pane < initial.pane, "paneResize");
        await page.locator(".sidebar-resize").press("ArrowRight");
        const wider = await check("sidebar", ids.length - 1);
        oracle(wider.sidebar > initial.sidebar, "sidebarResize");
        await page.locator(".sidebar-resize").press("Home");
        oracle((await check("home", ids.length - 1)).sidebar === 240, "sidebarHome");
        await bar.locator('button[aria-pressed="false"]').click();
        await page.locator('.work-area[data-workspace-view="panel"]').waitFor();
        const panel = await check("panel", ids.length - 1, true);
        await bar.locator('button[aria-pressed="true"]').click();
        await page.locator(".work-area:not([data-workspace-view])").waitFor();
        const split = await check("split", ids.length - 1);
        oracle(panel.pane > split.pane && split.pane === narrow.pane, "splitRestore");
        await reset("");
        await page.locator(".areal-workbench").waitFor({ state: "detached" });
      }

  await page.setViewportSize(composerViewport);
  await page.locator("#root").evaluate((el) => {
    el.dataset.noModel = "true";
  });
  await reset("light");
  await populate(page);
  const toolbar = page.locator(".work-surface .composer-toolbar:visible");
  const model = toolbar.getByRole("button", { name: /暂无可用模型/ });
  await model.waitFor();
  await page.getByTestId("chat-input").fill("检查布局");
  const result = await toolbar.evaluate(inspectComposerToolbar, ["[data-composer-model]"]);
  observe("no-model", result);
  await emitLayoutEvidence(page, toolbar, "composer-no-model-980", result.violations, out);
  oracle(!result.violations.length, "emptyModelFit");
  // 隐藏左侧操作后，右侧单独超过工具栏宽度时也必须收起模型文字。
  await toolbar.evaluate((el) => {
    el.querySelector<HTMLElement>("[data-composer-leading-content]")!.style.display = "none";
    const trailing = el.querySelector<HTMLElement>("[data-composer-trailing-actions]")!;
    const model = el.querySelector<HTMLElement>("[data-composer-model]")!;
    el.style.width =
      trailing.getBoundingClientRect().width - model.getBoundingClientRect().width + 48 + "px";
  });
  await model.locator("svg").waitFor();
  const compact = await toolbar.evaluate(inspectComposerToolbar, ["[data-composer-model]"]);
  observe("empty-leading", compact);
  await emitLayoutEvidence(page, toolbar, "composer-empty-leading", compact.violations, out);
  oracle(!compact.violations.length, "emptyLeadingFit");
  oracle((await model.locator("svg").boundingBox())!.width >= 14, "emptyModelIcon");
}
