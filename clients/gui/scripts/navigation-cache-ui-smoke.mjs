import { evaluateFrames } from "./support/frame-wait.mjs";
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import { checkColdPanels } from "./support/cold-panels.mjs";
import { checkColdSwitch } from "./support/reading-frame-probe.mjs";
import { checkWorkspaceFrames, observePanelLocks } from "./support/workspace-frames.mjs";
import { checkComposerPointer } from "./support/composer-pointer.mjs";
import {
  checkComposerTransitions,
  checkComposerBoundaries,
} from "./support/composer-transitions.mjs";
import assert from "node:assert/strict";
import { measureFocusRing, assertFocusRing } from "./support/ui-geometry.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";
import { makeTempDir } from "./support/temp.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceUX = process.argv.includes("--workspace-ux");
const baseline = process.argv.includes("--baseline");
const evidence = await makeTempDir("areal-navigation-cache-");
const sources = [
  "renderer/src/App.tsx",
  "renderer/src/state/useSessionNavigation.ts",
  "renderer/src/state/useSidebarNavigation.ts",
  "renderer/test-fixtures/navigation-cache.tsx",
  "renderer/test-fixtures/composer-transitions.ts",
  "renderer/test-fixtures/cold-navigation.ts",
  "renderer/test-fixtures/cold-panels.tsx",
  "scripts/support/cold-panels.mjs",
  "scripts/support/reading-frame-probe.mjs",
  "scripts/support/composer-transitions.mjs",
  "scripts/support/composer-pointer.mjs",
  "scripts/support/workspace-frames.mjs",
  "renderer/src/prompt-editor/useComposerFocus.ts",
  "renderer/src/prompt-editor/useSendClickGuard.ts",
  "packages/harness-ui/src/conversation/composer-surface/composer-surface.css",
  "scripts/support/ui-geometry.mjs",
];
const sourceHashes = Object.fromEntries(
  await Promise.all(
    sources.map(async (path) => [
      path,
      createHash("sha256")
        .update(await readFile(join(gui, path)))
        .digest("hex"),
    ]),
  ),
);
const vite = await createRendererSmokeServer({
  entry: "test-fixtures/navigation-cache.tsx",
  server: { watch: null },
  plugins: [
    {
      name: "navigation-cache-measurement",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/state/conversationCatalog.ts")) {
          const catalog = /export function conversationCatalog\([^)]*\) \{/;
          assert.match(source, catalog);
          return source.replace(catalog, "$& window.navigationCounts.catalog++;");
        }
        if (id.endsWith("/state/useSessionNavigation.ts")) {
          // 只在读取隐藏偏好时计数，保留当前项目和待处理项目的完整可见性判断。
          const visibility = "!library.projects?.[p.id]?.hidden";
          assert.equal(source.split(visibility).length, 2);
          return source.replace(visibility, "(window.navigationCounts.projectVisits++, $&)");
        }
        if (id.endsWith("/state/useSidebarNavigation.ts")) {
          assert.ok(source.includes("return compareActivity(a, b);"));
          return source.replace(
            "return compareActivity(a, b);",
            "window.navigationCounts.comparisons++; return compareActivity(a, b);",
          );
        }
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith("/__navigation-cache.html")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__navigation-cache.html",
              '<!doctype html><html><body style="margin:0"><div id="root"></div><script>window.navigationCounts={catalog:0,projectVisits:0,comparisons:0}</script><script type="module" src="/test-fixtures/navigation-cache.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});
let browser;
const errors = [];
const report = {
  baseline,
  passed: false,
  boundary: "real React App in Chrome; fixture PlatformServices; no Core, Electron, or package",
  before: null,
  after: null,
  changes: [],
  errors,
  sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: gui, encoding: "utf8" }).trim(),
  sourceHashes,
  design: {
    interaction: "NAV",
    rules: ["NAV-CONTEXT-01", "NAV-DEFAULT-01", "R-UI-COMMON-005"],
    viewport: workspaceUX ? { width: 1320, height: 850 } : { width: 1280, height: 960 },
    theme: "light",
    locale: "zh-CN",
  },
};
try {
  await vite.listen();
  browser = await launchTestChromium();
  const url = `http://127.0.0.1:${vite.httpServer.address().port}/__navigation-cache.html`;
  if (!workspaceUX) report.switchGeometry = await checkSwitchGeometry(browser, url);
  if (!workspaceUX) report.panels = await checkColdPanels(browser, url, evidence);
  if (!workspaceUX) report.cold = await checkColdSwitch(browser, url, evidence);
  if (workspaceUX) {
    const page = await browser.newPage({
      viewport: { width: 1320, height: 850 },
      reducedMotion: "no-preference",
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url + "?composer=reading");
    report.frameIntervalsMs = await checkWorkspaceFrames(page);
    await page.close();
    report.pointer = await checkComposerPointer(browser, url, evidence);
    assert.deepEqual(errors, []);
  } else await checkNavigation(url);
  report.passed = true;
} finally {
  await browser?.close();
  await vite.close();
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, evidence }));
}

async function checkNavigation(url) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  await page.getByTestId("task-item-thread-0-39").first().waitFor();
  await page.getByRole("button", { name: "收起侧栏", exact: true }).waitFor();
  report.before = await page.evaluate(() => ({ ...window.navigationCounts }));
  assert.ok(
    report.before.catalog > 0 && report.before.projectVisits > 0 && report.before.comparisons > 0,
    "all production derivations were instrumented",
  );
  for (let index = 0; index < 12; index++) {
    await page
      .getByRole("button", { name: index % 2 ? "展开侧栏" : "收起侧栏", exact: true })
      .click();
    await page
      .getByRole("button", { name: index % 2 ? "收起侧栏" : "展开侧栏", exact: true })
      .waitFor();
  }
  report.after = await page.evaluate(() => ({ ...window.navigationCounts }));
  if (baseline) {
    assert.ok(report.after.catalog > report.before.catalog);
    assert.ok(report.after.projectVisits > report.before.projectVisits);
    assert.ok(report.after.comparisons > report.before.comparisons);
  } else
    assert.deepEqual(
      report.after,
      report.before,
      "local visibility changes reuse the directory derivations",
    );
  for (const kind of ["rename", "unread", "running", "order", "snapshot"]) {
    const previous = await page.evaluate(() => window.navigationCounts.catalog);
    await page.evaluate((kind) => window.navigationFixture.publish(kind), kind);
    await page.waitForFunction((previous) => window.navigationCounts.catalog > previous, previous);
    const row = page.getByTestId("task-item-thread-0-39").first();
    if (kind === "rename") await row.getByText("Renamed conversation", { exact: true }).waitFor();
    if (kind === "unread") assert.equal(await row.getAttribute("data-unread"), "true");
    if (kind === "running") assert.equal(await row.getAttribute("data-state"), "working");
    if (kind === "order") {
      const first = await page
        .locator("[data-testid^='task-item-']")
        .first()
        .getAttribute("data-testid");
      assert.ok(first.startsWith("task-item-thread-11-"));
    }
    report.changes.push(kind);
  }
  await page.screenshot({ path: join(evidence, "navigation.png") });
  if (!baseline) {
    await page.evaluate(() => {
      localStorage.setItem("areal.gui.labs.v1", JSON.stringify({ bots: true }));
      window.dispatchEvent(new Event("areal-labs-changed"));
    });
    const shell = page.getByTestId("areal-workbench");
    const sidebar = shell.getByTestId("areal-sidebar");
    const thread = sidebar.getByTestId("task-item-thread-0-39").first();
    const link = (name) => sidebar.getByRole("button", { name, exact: true });
    const toggle = (name) => page.getByRole("button", { name, exact: true });
    const pages = [
      ["定时任务", "tasks", ".task-center"],
      ["插件", "plugins", ".plugin-center-workspace"],
      ["AReaL Bot", "bots", ".bots-workspace-root"],
    ];
    await link("AReaL Bot").waitFor();
    const triggers = await sidebar
      .locator(
        ":is(.sidebar-tools, .sidebar-links, .sidebar-footer) > button[data-kubai-trigger]:visible",
      )
      .evaluateAll((buttons) =>
        buttons
          .filter((button) => button.offsetWidth >= button.parentElement.clientWidth * 0.8)
          .map((button) => button.ariaLabel),
      );
    report.presses = {};
    const press = async (button) => {
      await button.hover();
      // 设置打开后侧栏退出无障碍树，六帧始终测量按下的同一个真实节点。
      const pressed = await button.elementHandle();
      const sample = (count) =>
        evaluateFrames(
          pressed,
          async (el, count) => {
            const frames = [];
            for (let i = 0; i < count; i++) {
              await new Promise(requestAnimationFrame);
              if (!el.isConnected) throw new Error("Pressed sidebar button was replaced");
              const nodes = [
                el,
                el.querySelector("svg"),
                el.querySelector("span"),
                el.closest('[data-testid="areal-sidebar"]'),
              ];
              frames.push({
                active: el.matches(":active"),
                rects: nodes.map((node) => {
                  const { left, width } = node.getBoundingClientRect();
                  return [left, width];
                }),
              });
            }
            return frames;
          },
          count,
        );
      const name = await button.getAttribute("aria-label");
      const frames = await sample(1);
      await page.mouse.down();
      try {
        frames.push(...(await sample(3)));
      } finally {
        await page.mouse.up();
      }
      frames.push(...(await sample(2)));
      assert.deepEqual(
        frames.map((frame) => frame.active),
        [false, true, true, true, false, false],
      );
      report.presses[name] = frames[0].rects.map((pair, i) =>
        pair.map((_, j) => {
          const values = frames.map((frame) => frame.rects[i][j]);
          return Math.max(...values) - Math.min(...values);
        }),
      );
    };
    const show = async (name, view, selector, desktop = false) => {
      if (desktop) await press(link(name));
      else await link(name).click();
      await page.locator(`[data-view="${view}"] ${selector}`).waitFor();
    };
    await thread.click();
    for (const [name, view, selector] of pages) {
      await show(name, view, selector, true);
      if (view === "bots") {
        const title = page.locator(".bots-workspace-root:visible .bot-header-name");
        const left = () => title.evaluate((node) => node.getBoundingClientRect().left);
        report.botTitle = [await left()];
        await page.getByTestId("bots-workspace").waitFor();
        report.botTitle.push(await left());
        await page.evaluate(() => window.navigationFixture.releaseBots());
        await page.getByTestId("bot-active-name").waitFor();
        report.botTitle.push(await left());
      }
      assert.equal(await sidebar.getAttribute("data-collapsed"), "false");
      assert.equal(await link(name).getAttribute("aria-current"), "page");
      assert.equal(await sidebar.locator('.navigation-task-row[aria-current="page"]').count(), 0);
      assert.ok(await thread.isVisible());
      await page.screenshot({ path: join(evidence, view + ".png") });
      await toggle("收起侧栏").click();
      await sidebar.locator(".application-rail").waitFor();
      assert.equal(await link(name).getAttribute("aria-current"), "page");
      await toggle("展开侧栏").click();
      await thread.click();
      await page
        .locator('[data-view="workspace"] .navigation-task-row[aria-current="page"]')
        .waitFor();
      assert.equal(await thread.getAttribute("aria-current"), "page");
    }
    await press(sidebar.getByTestId("task-new-button"));
    await press(link("设置"));
    assert.deepEqual(Object.keys(report.presses).sort(), triggers.sort(), "Unsampled sidebar row");
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.waitFor();
    assert.equal(await shell.evaluate((el) => el.inert), true);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await link("设置").waitFor();
    await page.setViewportSize({ width: 420, height: 800 });
    for (const [name, view, selector] of pages) {
      await toggle("展开侧栏").click();
      await show(name, view, selector);
      assert.equal(await sidebar.isVisible(), false);
      await page.screenshot({ path: join(evidence, view + "-narrow.png") });
      await toggle("展开侧栏").click();
      await sidebar.waitFor();
      assert.equal(await shell.locator(selector).isVisible(), false);
      await sidebar.getByTestId("task-new-button").click();
      await page.locator('[data-view="workspace"][data-thread-id=""] .work-area').waitFor();
    }
  }
  if (!baseline) {
    report.panelMotion = await checkPanelMotion(browser, page.url(), "ready");
    report.loadingPanelMotion = await checkPanelMotion(browser, page.url(), "loading");
    report.blockers = await checkBlockers(browser, page.url(), evidence);
    report.boundaries = await checkComposerBoundaries(browser, page.url(), evidence);
    report.composer = await checkComposerTransitions(browser, page.url(), evidence);
    report.pointer = await checkComposerPointer(browser, page.url(), evidence);
    assert.equal(Object.keys(report.presses).length, 5);
    for (const [name, deltas] of Object.entries(report.presses))
      assert.ok(
        deltas.flat().every((delta) => delta === 0),
        name + " moved on press",
      );
    assert.equal(new Set(report.botTitle).size, 1, "Bot title moved during cold open");
  }
  assert.equal(errors.length, 0);
  assert.equal(
    (await page.evaluate(() => window.navigationFixture.calls)).some((name) =>
      ["send", "create", "steer", "enqueue"].includes(name),
    ),
    false,
  );
}

async function checkNotice(page, notice, layout, label, evidence) {
  assert.equal(await notice.getAttribute("data-layout"), layout);
  const toggle = notice.getByRole("button", { name: "详情", exact: true });
  const measure = () =>
    notice.evaluate((root) => {
      const text = root.querySelector(".feedback-statement");
      return {
        fits: [root, text, ...root.querySelectorAll("button, .feedback-detail")].every(
          (item) =>
            item.scrollWidth <= item.clientWidth &&
            getComputedStyle(item).textOverflow !== "ellipsis",
        ),
        height: root.getBoundingClientRect().height,
        font: getComputedStyle(text).fontSize,
      };
    });
  const before = await measure();
  assert.ok(before.fits, label);
  await toggle.scrollIntoViewIfNeeded();
  await page.keyboard.press("Tab");
  await toggle.focus();
  assertFocusRing(await toggle.evaluate(measureFocusRing));
  await toggle.press("Enter");
  const copy = notice.getByRole("button", { name: "复制诊断" });
  await copy.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  await copy.scrollIntoViewIfNeeded();
  await copy.focus();
  assertFocusRing(await copy.evaluate(measureFocusRing));
  assert.ok((await measure()).fits, label);
  const diagnostic = await notice.locator(".feedback-detail").innerText();
  assert.match(diagnostic, layout === "inline" ? /workspaceMissing/ : /admissionUnknown/);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.copiedDiagnostic = value;
        },
      },
    });
  });
  await copy.press("Enter");
  await notice.getByRole("button", { name: "已复制" }).waitFor();
  assert.equal(await page.evaluate(() => window.copiedDiagnostic), diagnostic);
  await page.keyboard.press("Escape");
  await notice.locator(".feedback-detail").waitFor({ state: "hidden" });
  assert.ok(await toggle.evaluate((el) => el === document.activeElement));
  assert.deepEqual(await measure(), before);
  await toggle.press("Space");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await copy.click();
  await notice.getByText("请手动复制已选文字").waitFor();
  assert.equal(await page.evaluate(() => getSelection().toString()), diagnostic);
  await page.screenshot({
    path: join(evidence, layout + "-" + label + ".png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await notice.locator(".feedback-detail").waitFor({ state: "hidden" });
  assert.ok(await toggle.evaluate((el) => el === document.activeElement));
  assert.deepEqual(await measure(), before);
  return before;
}

async function checkBlockers(browser, url, evidence) {
  const boxes = [];
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url + "?blockers");
  const toast = page.getByTestId("toast");
  try {
    const banner = page.getByTestId("feedback-notice").filter({ hasText: "找不到项目文件夹" });
    await banner.waitFor();
    assert.equal(await banner.getAttribute("data-layout"), "inline");
    assert.equal(await page.getByText("重新连接项目").count(), 0);
    await page.setViewportSize({ width: 980, height: 620 });
    await page.evaluate(() => window.navigationFixture.switchTheme(true));
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    assert.equal(await toast.count(), 0);
    assert.equal(await page.getByTestId("feedback-notice").count(), 1);
    await page.screenshot({ path: join(evidence, "missing-folder.png"), animations: "disabled" });
    const blocker = {
      projectId: "13572468-1111-4111-8111-222222222222",
      projectName: "book-demo",
      workspace: "/isolated/book-demo",
      hidden: true,
      method: "project.ensure",
      blockerRequestId: "12345678-1111-4111-8111-222222222222",
      generation: "generation-old",
      stage: "dispatchStarted",
      reason: "admissionUnknown",
    };
    for (const [width, height] of [
      [980, 620],
      [1440, 900],
    ]) {
      await page.setViewportSize({ width, height });
      for (const dark of [true, false]) {
        for (const font of [14, 18]) {
          await page.evaluate(
            (size) => document.documentElement.style.setProperty("--ui-font-size", size + "px"),
            font,
          );
          const requestId = crypto.randomUUID();
          await page.evaluate(
            ({ dark, requestId, blocker }) => {
              window.navigationFixture.switchTheme(dark);
              window.navigationFixture.update({
                lifecycle: {
                  supported: true,
                  operations: [],
                  kind: "stopHost",
                  phase: "blocked",
                  requestId,
                  error: "admissionUnknown",
                  blocker,
                },
              });
            },
            { dark, requestId, blocker },
          );
          await toast.waitFor();
          await toast.evaluate(async (el) => {
            await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished));
          });
          const first = await toast.boundingBox();
          const second = await banner.boundingBox();
          const label = `${width}x${height}-${dark ? "dark" : "light"}-${font}`;
          await page.screenshot({
            path: join(evidence, `blocker-${label}.png`),
            animations: "disabled",
          });
          assert.equal(
            await page.evaluate(() => document.documentElement.classList.contains("dark")),
            dark,
          );
          const notice = await checkNotice(page, banner, "inline", label, evidence);
          assert.equal(notice.font, font + "px");
          boxes.push({ label, first, second, notice });
          assert.ok(
            first.y >= second.y + second.height ||
              second.y >= first.y + first.height ||
              first.x >= second.x + second.width ||
              second.x >= first.x + first.width,
            `${label} no intersection ${JSON.stringify({ first, second })}`,
          );
          assert.ok(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            `${label} no horizontal overflow`,
          );
          await evaluateFrames(page, () => new Promise(requestAnimationFrame));
          assert.deepEqual(await toast.boundingBox(), first);
          assert.deepEqual(await banner.boundingBox(), second);
          await page.keyboard.press("Tab");
          const details = toast.getByRole("button", { name: "查看详情", exact: true });
          await details.focus();
          assertFocusRing(await details.evaluate(measureFocusRing));
          const retry = banner.getByRole("button", { name: "重试加载对话" });
          await retry.focus();
          assertFocusRing(await retry.evaluate(measureFocusRing));
          assert.match(await toast.innerText(), /book-demo/);
          assert.doesNotMatch(await toast.innerText(), /admissionUnknown|12345678/);
          if (width === 980 || dark || font === 14) {
            await page.evaluate(() => window.navigationFixture.update({ lifecycle: null }));
            await toast.waitFor({ state: "hidden" });
          }
        }
      }
    }
    await toast.getByRole("button", { name: "查看详情", exact: true }).click();
    const status = page.getByTestId("backend-service-status");
    await status.waitFor();
    assert.match(await status.innerText(), /book-demo/);
    assert.doesNotMatch(await status.innerText(), /admissionUnknown|12345678|重试|重新发送/);
    for (const item of boxes) {
      const [size, theme, font] = item.label.split("-");
      const [width, height] = size.split("x").map(Number);
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ({ theme, font }) => {
          window.navigationFixture.switchTheme(theme === "dark");
          document.documentElement.style.setProperty("--ui-font-size", font + "px");
        },
        { theme, font },
      );
      await page.waitForFunction(
        (dark) => document.documentElement.classList.contains("dark") === dark,
        theme === "dark",
      );
      item.diagnostics = await checkNotice(
        page,
        status.getByTestId("feedback-notice"),
        "stacked",
        item.label,
        evidence,
      );
      assert.equal(item.diagnostics.font, font + "px");
    }
    await status.locator("summary").filter({ hasText: "查看工作区" }).click();
    assert.match(await status.innerText(), /此项目已隐藏/);
    assert.match(await status.innerText(), /\/isolated\/book-demo/);
    assert.equal(
      await status.getByTestId("feedback-notice").getAttribute("data-layout"),
      "stacked",
    );
    await status.getByRole("button", { name: "详情", exact: true }).click();
    assert.match(await status.innerText(), /12345678/);
    await status.getByRole("button", { name: "查看操作状态" }).click();
    await page.waitForFunction(() => window.navigationFixture.inspections.length >= 1);
    await page.getByRole("button", { name: "返回应用", exact: true }).click();
    await toast.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "常规", exact: true }).click();
    await page.getByRole("button", { name: "打开高级诊断", exact: true }).click();
    await status.waitFor();
    assert.match(await status.innerText(), /book-demo/);
    assert.doesNotMatch(await status.innerText(), /12345678|admissionUnknown/);
    await page.screenshot({ path: join(evidence, "reopened.png"), animations: "disabled" });
    await page.evaluate(() => {
      const { lifecycle } = window.navigationFixture.current();
      window.navigationFixture.update({
        lifecycle: {
          ...lifecycle,
          error: undefined,
          blocker: {
            ...lifecycle.blocker,
            stage: "preparing",
            reason: "preparing",
          },
        },
      });
    });
    await status.getByRole("button", { name: "重新检查原操作" }).click();
    await page.waitForFunction(() => window.navigationFixture.inspections.length >= 2);
    assert.deepEqual(await page.evaluate(() => window.navigationFixture.inspections), [
      "check",
      "check",
    ]);

    return boxes;
  } finally {
    await page.screenshot({ path: join(evidence, "blocker-final.png") });
    await page.close();
  }
}

// 在真实工作台中停住同一批 WAAPI 动画，按进度采样，慢机器也不会漏掉断点。
async function checkPanelMotion(browser, url, phase) {
  const page = await browser.newPage({
    viewport: { width: 1320, height: 850 },
    reducedMotion: "no-preference",
  });
  try {
    // 在退出动画暂停后才放行模块，覆盖首次加载和已经挂载的两种内容。
    if (phase === "loading") {
      const gate = Promise.withResolvers();
      let moduleUrl;
      await page.route("**/WorkspacePanelContent.tsx*", async (route) => {
        moduleUrl = route.request().url();
        await gate.promise;
        await route.continue();
      });
      await page.exposeFunction("resumePanel", () => {
        gate.resolve();
        assert.ok(moduleUrl, "Expected a pending workspace panel module");
        return moduleUrl;
      });
    }
    await page.goto(url + "?composer=history");
    await page.getByTestId("task-item-B").first().click();
    await page.getByText("History B", { exact: true }).first().waitFor();
    await page.keyboard.press("Control+Shift+g");
    const close = page.getByRole("button", { name: "关闭面板", exact: true });
    await close.waitFor();
    if (phase === "loading") await page.locator('.panel-content > [role="status"]').waitFor();
    else await page.getByTestId("workspace-review").waitFor();
    await page.locator(".work-surface:not([data-panel-transition])").waitFor();
    await page.evaluate(observePanelLocks);
    for (const id of ["C", "B"]) {
      await page
        .getByTestId("task-item-" + id)
        .first()
        .click();
      await page
        .getByText("History " + id, { exact: true })
        .first()
        .waitFor();
      await close.waitFor({ state: id === "B" ? "visible" : "hidden" });
      assert.deepEqual(await page.evaluate(() => window.panelLocks), [], id);
    }
    const { frames, focused } = await evaluateFrames(page, async () => {
      const surface = document.querySelector(".work-surface");
      const pane = document.querySelector('.workspace-side-panel[data-open="true"]');
      const content = pane.querySelector(".panel-content").firstElementChild;
      const nav = document.querySelector(".sidebar");
      const rect = (node) => {
        const { x, width } = node.getBoundingClientRect();
        return [x, width];
      };
      const read = () => ({
        nav: rect(nav),
        surface: rect(surface),
        pane: rect(pane),
        columns: [".message-column", ".composer-dock"].map((selector) =>
          rect(surface.querySelector(selector)),
        ),
        opacity: Number(getComputedStyle(pane).opacity),
        clipped: getComputedStyle(surface.parentElement).overflow === "clip",
        disabled: pane.inert && getComputedStyle(pane).pointerEvents === "none",
        retained: !!content && pane.contains(content),
      });
      const frames = [read()];
      const button = pane.querySelector('[aria-label="关闭面板"]');
      button.focus();
      button.click();
      await Promise.resolve();
      const motion = surface.getAnimations()[0];
      if (!motion) throw Error("Missing split panel transition");
      const animations = document
        .getAnimations()
        .filter(
          (a) =>
            a === motion ||
            a.id === "panel-motion" ||
            (a.effect.target.closest(".work-surface") &&
              a.effect.getKeyframes().some((frame) => frame.maxWidth)),
        );
      for (const animation of animations) animation.pause();
      if (window.resumePanel) await import(await window.resumePanel());
      // 加载完成后给 React 留出实际退出时长，避免按帧快进跳过异步提交。
      const start = performance.now();
      const duration = motion.effect.getTiming().duration;
      for (const fraction of [0, 0.1, 0.2, 0.25, 0.3, 0.4, 0.6, 0.8, 0.98]) {
        for (const animation of animations) animation.currentTime = fraction * duration;
        do {
          await new Promise(requestAnimationFrame);
        } while (window.resumePanel && performance.now() - start < fraction * duration);
        frames.push({ ...read(), progress: motion.effect.getComputedTiming().progress });
      }
      for (const animation of animations) animation.finish();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      frames.push(read());
      return {
        frames,
        focused: document.activeElement === document.querySelector('[data-testid="chat-input"]'),
      };
    });
    const first = frames[0],
      last = frames.at(-1);
    assert.ok(first.surface[1] < 820 && last.surface[1] > 820);
    assert.equal(last.pane[1], 0);
    assert.ok(focused, "Closing the review returns focus to the conversation");
    for (const [i, frame] of frames.entries()) {
      assert.deepEqual(frame.nav, first.nav);
      if (i === 0 || i === frames.length - 1) continue;
      assert.ok(
        frame.disabled && frame.retained && frame.clipped,
        JSON.stringify({ phase, i, frame }),
      );
      assert.equal(frame.pane[1], first.pane[1]);
      assert.ok(Math.abs(frame.pane[0] - frame.surface[0] - frame.surface[1]) <= 1);
      assert.ok(Math.abs(frame.opacity - (1 - frame.progress)) <= 0.001);
      frame.columns.forEach((column, j) =>
        column.forEach((value, k) => {
          const from = first.columns[j][k],
            to = last.columns[j][k];
          assert.ok(Math.abs(value - (from + (to - from) * frame.progress)) <= 1);
          assert.ok(value >= frames[i - 1].columns[j][k] - 0.02);
        }),
      );
    }
    if (phase === "loading") {
      await page.keyboard.press("Control+Shift+g");
      await page.getByTestId("workspace-review").waitFor();
    }
    return frames;
  } finally {
    await page.close();
  }
}

async function checkSwitchGeometry(browser, url) {
  const page = await browser.newPage({ viewport: { width: 998, height: 625 } });
  try {
    await page.goto(url + "?cold#switch");
    await page.getByText("History home", { exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const samples = [];
    for (const id of ["cold", "home", "cold", "home"]) {
      const frames = await evaluateFrames(
        page.getByTestId("task-item-" + id).first(),
        async (row, id) => {
          row.click();
          const result = [];
          for (let i = 0; i < 30; i++) {
            await new Promise(requestAnimationFrame);
            const pane = document.querySelector('[data-testid="chat-view"]');
            const editor = pane.querySelector('[data-testid="chat-input"]');
            const tail = pane.querySelector('[data-turn-id="turn-' + id + '"]');
            const reader = pane.querySelector(".messages");
            result.push([
              editor?.getBoundingClientRect().top,
              tail?.getBoundingClientRect().bottom,
              reader && reader.scrollHeight - reader.clientHeight - reader.scrollTop,
              document.querySelector(".workspace-header")?.getBoundingClientRect().bottom,
              editor?.getBoundingClientRect().width,
            ]);
            if (id === "cold" && tail && !tail.dataset.probed) {
              tail.dataset.probed = "true";
              // 模拟上一轮附件在首帧之后完成解码，改变尾部上方的内容高度。
              const prior = pane.querySelector('[data-turn-id="prior-turn-79"]');
              if (!prior) throw Error("missing preceding turn");
              prior.style.paddingBottom = "96px";
            }
          }
          return result;
        },
        id,
      );

      const visible = frames.filter((f) => f[1] != null);
      assert.ok(visible.length > 2);
      assert.equal(visible.length, frames.length - frames.indexOf(visible[0]));
      samples.push({ id, frames: visible.length, tail: visible[0][1], editor: frames[0][0] });
      for (const i of [0, 1, 2, 3, 4]) {
        const values = (i === 1 || i === 2 ? visible : frames).map((f) => f[i]);
        assert.ok(values.every(Number.isFinite));
        if (i === 2) assert.ok(values.every((v) => Math.abs(v) <= 1));
        assert.ok(
          Math.max(...values) - Math.min(...values) <= 1,
          JSON.stringify({ id, i, values }),
        );
      }
    }
    return samples;
  } finally {
    await page.close();
  }
}
