import {
  checkComposerTransitions,
  checkComposerBoundaries,
} from "./support/composer-transitions.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";
import { makeTempDir } from "./support/temp.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(gui, "app/package.json"));
const { chromium } = require("playwright-core");
const baseline = process.argv.includes("--baseline");
const evidence = await makeTempDir("areal-navigation-cache-");
const sources = [
  "renderer/src/App.tsx",
  "renderer/src/state/useSessionNavigation.ts",
  "renderer/src/state/useSidebarNavigation.ts",
  "renderer/test-fixtures/navigation-cache.tsx",
  "renderer/test-fixtures/composer-transitions.ts",
  "scripts/support/composer-transitions.mjs",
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
  server: { hmr: false, watch: null },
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
          assert.ok(source.includes(".filter((p) => !library.projects?.[p.id]?.hidden)"));
          return source.replace(
            ".filter((p) => !library.projects?.[p.id]?.hidden)",
            ".filter((p) => (window.navigationCounts.projectVisits++, !library.projects?.[p.id]?.hidden))",
          );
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
    viewport: { width: 1280, height: 960 },
    theme: "light",
    locale: "zh-CN",
  },
};
try {
  await vite.listen();
  browser = await chromium.launch({
    executablePath:
      process.env.AREAL_CHROMIUM_BIN ||
      process.env.AREAL_GUI_TEST_BROWSER ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/__navigation-cache.html`);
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
        pressed.evaluate(async (el, count) => {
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
        }, count);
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
    report.boundaries = await checkComposerBoundaries(browser, page.url(), evidence);
    report.composer = await checkComposerTransitions(browser, page.url(), evidence);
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
  report.passed = true;
} finally {
  await browser?.close();
  await vite.close();
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, evidence }));
}
