import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(gui, "app/package.json"));
const { chromium } = require("playwright-core");

const screenshotDir = process.env.AREAL_SIDEBAR_P2_SCREENSHOT_DIR || "";

const vite = await createRendererSmokeServer({
  entry: "test-fixtures/sidebar-p2.tsx",
  plugins: [
    {
      name: "sidebar-p2-render-instrumentation",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/views/ConversationNavigation.tsx")) {
          const anchor = "const actions = useSidebarActions();";
          assert.ok(source.includes(anchor), "Expected SidebarTaskRow hook anchor");
          return source.replace(
            anchor,
            `if (window.sidebarP2Counts) { const k = ownerId + ":" + threadId; window.sidebarP2Counts.outerRow[k] = (window.sidebarP2Counts.outerRow[k] || 0) + 1; }\n  ${anchor}`,
          );
        }
        if (id.endsWith("/src/TaskListItem.tsx")) {
          const anchor = "const { t, locale } = useI18n();";
          assert.ok(source.includes(anchor), "Expected TaskListItem hook anchor");
          return source.replace(
            anchor,
            `if (window.sidebarP2Counts) { const k = (ownerId || "") + ":" + props.id; window.sidebarP2Counts.innerMemo[k] = (window.sidebarP2Counts.innerMemo[k] || 0) + 1; }\n  ${anchor}`,
          );
        }
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__sidebar-p2.html")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__sidebar-p2.html",
              '<html><body style="margin:0"><div id="root"></div><script>window.sidebarP2Counts={outerRow:{},innerMemo:{}}</script><script type="module" src="/test-fixtures/sidebar-p2.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});

async function pointerDrag(page, sourceLocator, targetLocator, targetRatioY = 0.5) {
  await sourceLocator.scrollIntoViewIfNeeded();
  const srcBox = await sourceLocator.boundingBox();
  assert.ok(srcBox, "Expected source bounding box for pointer drag");
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  // 先越过 6px 指针拖拽激活阈值，等“置顶”拖放区展开后再读取目标实时位置。
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2 + 12, {
    steps: 4,
  });
  await page.waitForTimeout(40);
  const dstBox = await targetLocator.boundingBox();
  assert.ok(dstBox, "Expected target bounding box for pointer drag");
  await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height * targetRatioY, {
    steps: 12,
  });
  await page.waitForTimeout(40);
  await page.mouse.up();
  await page.waitForTimeout(80);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

let browser;
const pageErrors = [];
try {
  await vite.listen();
  const launchOptions = { headless: true };
  if (process.env.AREAL_CHROMIUM_BIN) {
    launchOptions.executablePath = process.env.AREAL_CHROMIUM_BIN;
  } else if (process.platform === "darwin") {
    launchOptions.executablePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  }
  browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (error) => {
    pageErrors.push(String(error));
    console.error("[sidebar-p2 pageerror]", error);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[sidebar-p2 console.error]", msg.text());
  });

  const url = `http://127.0.0.1:${vite.httpServer.address().port}/__sidebar-p2.html`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-sidebar-project="p-1"]');

  // 1. 0-section parity: no custom section nodes and no move-to-section submenu.
  assert.equal(await page.locator("[data-sidebar-section]").count(), 0);

  // 2. Create two sections ("Core Work", "Archive Later") via 项目 ... menu.
  for (const title of ["Core Work", "Archive Later"]) {
    await page.locator('[data-sidebar-projects] button[aria-label="侧栏整理"]').click();
    await page.locator('[data-testid="sidebar-new-section-item"]').click();
    const input = page.locator('input[aria-label="分组名称"]');
    await input.waitFor({ state: "visible" });
    await input.fill(title);
    await page.locator('button[type="submit"]').click();
    await input.waitFor({ state: "hidden" });
  }
  await page.waitForSelector('[data-sidebar-section="sec-1"]');
  await page.waitForSelector('[data-sidebar-section="sec-2"]');

  // 3. Assign p-1 into Core Work via project ... menu "移至分组" (reversible, no confirm dialog).
  await page.locator('[data-sidebar-project="p-1"] .project-row').hover();
  await page.locator('[data-sidebar-project="p-1"] button[aria-label^="项目操作"]').click();
  await page.locator('[data-testid="project-move-section-p-1"]').hover();
  await page.locator('[role="menuitem"]', { hasText: "Core Work" }).click();
  await page.waitForSelector('[data-sidebar-section="sec-1"] [data-sidebar-project="p-1"]');

  // 4. Pointer DnD:
  // 4a. Project p-2 onto empty section header sec-2 (anchor: null, order: [])
  await pointerDrag(
    page,
    page.locator('[data-sidebar-project="p-2"] .project-row'),
    page.locator('[data-sidebar-drop-zone="section:sec-2"]'),
  );
  await page.waitForSelector('[data-sidebar-section="sec-2"] [data-sidebar-project="p-2"]');

  // 4b. Project p-3 onto populated section header sec-1 (anchor: null, order: ["p-1"])
  await pointerDrag(
    page,
    page.locator('[data-sidebar-project="p-3"] .project-row'),
    page.locator('[data-sidebar-drop-zone="section:sec-1"]'),
  );
  await page.waitForSelector('[data-sidebar-section="sec-1"] [data-sidebar-project="p-3"]');

  // 4c. Project p-2 (from sec-2) onto member project p-1 inside sec-1 (edge: "before")
  await pointerDrag(
    page,
    page.locator('[data-sidebar-project="p-2"] .project-row'),
    page.locator('[data-sidebar-project="p-1"] .project-row'),
    0.2,
  );
  await page.waitForSelector('[data-sidebar-section="sec-1"] [data-sidebar-project="p-2"]');

  // 4d. Reorder section sec-2 before sec-1 (strictly omit order & anchor)
  await pointerDrag(
    page,
    page.locator('[data-sidebar-drop-zone="section:sec-2"]'),
    page.locator('[data-sidebar-drop-zone="section:sec-1"]'),
    0.2,
  );
  await page.waitForTimeout(80);

  const cmdsAfterPointer = await page.evaluate(() => window.sidebarP2Fixture.getLibraryCommands());
  const drops = cmdsAfterPointer.filter((c) => c.operation === "dropSidebar");
  assert.equal(drops.length, 4, `Expected 4 pointer drops, got ${JSON.stringify(drops)}`);
  assert.deepEqual(drops[0].target, { type: "section", id: "sec-2" });
  assert.equal(drops[0].anchor, null);
  assert.deepEqual(drops[0].order, []);
  assert.deepEqual(drops[1].target, { type: "section", id: "sec-1" });
  assert.equal(drops[1].anchor, null);
  assert.deepEqual(drops[1].order, ["p-1"]);
  assert.equal(drops[2].source.group, "section:sec-2");
  assert.deepEqual(drops[2].target, { type: "section", id: "sec-1" });
  assert.equal(drops[2].anchor, "p-1");
  assert.equal(drops[2].edge, "before");
  assert.deepEqual(drops[2].order, ["p-1", "p-3"]);
  assert.deepEqual(drops[3].source, { type: "section", id: "sec-2" });
  assert.deepEqual(drops[3].target, { type: "section", id: "sec-1" });
  assert.equal("order" in drops[3], false);
  assert.equal("anchor" in drops[3], false);

  // 5. Capture optional light/dark visual check screenshots with sections active (240px / 260px / 18px font).
  // Also verify collapsed section keeps aria-controls + aggregated rollup cue.
  await page.locator('[data-sidebar-drop-zone="section:sec-1"] button[aria-controls]').click();
  await page.waitForSelector('[data-testid="section-rollup-sec-1"]');
  const secCollapsedCheck = await page.evaluate(() => {
    const region = document.getElementById("section-projects-sec-1");
    return {
      exists: Boolean(region),
      hidden: Boolean(region?.hasAttribute("hidden")),
      childProjects: region ? region.querySelectorAll("[data-sidebar-project]").length : -1,
    };
  });
  assert.deepEqual(secCollapsedCheck, { exists: true, hidden: true, childProjects: 0 });

  const overflowChecks = [];
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }
  for (const dark of [false, true]) {
    await page.evaluate((d) => window.sidebarP2Fixture.setTheme(d), dark);
    for (const cfg of [
      { name: "260-14", width: 260, fontSize: 14 },
      { name: "240-14", width: 240, fontSize: 14 },
      { name: "260-18", width: 260, fontSize: 18 },
    ]) {
      await page.evaluate(async (c) => {
        await window.sidebarP2Fixture.setSidebarWidth(c.width);
        await window.sidebarP2Fixture.setFontSize(c.fontSize);
      }, cfg);
      const overflow = await page.evaluate(() => {
        const scroll = document.querySelector(".sidebar-scroll");
        return scroll ? scroll.scrollWidth - scroll.clientWidth : 0;
      });
      overflowChecks.push({ dark, ...cfg, overflow });
      assert.ok(
        overflow <= 1,
        `Unexpected sidebar horizontal overflow (${overflow}px) in ${dark ? "dark" : "light"} ${cfg.name}`,
      );
      if (screenshotDir) {
        await page.locator('[data-testid="areal-sidebar"]').screenshot({
          path: join(screenshotDir, `sidebar-sections-${dark ? "dark" : "light"}-${cfg.name}.png`),
        });
      }
    }
  }
  await page.evaluate(async () => {
    await window.sidebarP2Fixture.setTheme(false);
    await window.sidebarP2Fixture.setSidebarWidth(260);
    await window.sidebarP2Fixture.setFontSize(14);
  });

  // Expand sec-1 back so its member threads are visible for keyboard DnD test.
  await page.locator('[data-sidebar-drop-zone="section:sec-1"] button[aria-controls]').click();
  await page.waitForSelector('[data-sidebar-project="p-1"] [data-thread-id="t-1a"]');

  // 6. KeyboardSensor DnD via dedicated focusable drag activator + Row Enter/Space preservation!
  const dropCountBeforeRowKeys = (
    await page.evaluate(() => window.sidebarP2Fixture.getLibraryCommands())
  ).filter((c) => c.operation === "dropSidebar").length;
  const row1a = page.locator('[data-sidebar-project="p-1"] li[data-thread-id="t-1a"]');
  await row1a.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  const openedAfterRowKeys = await page.evaluate(() => window.sidebarP2Fixture.getOpened());
  assert.equal(
    openedAfterRowKeys.length,
    2,
    "Row Enter & Space must select conversation, never drag",
  );
  const dropCountAfterRowKeys = (
    await page.evaluate(() => window.sidebarP2Fixture.getLibraryCommands())
  ).filter((c) => c.operation === "dropSidebar").length;
  assert.equal(dropCountAfterRowKeys, dropCountBeforeRowKeys);

  // Focus dedicated drag activator on thread t-1a, start drag with Space, move down, verify preview, commit once.
  const revBeforeKbDrag = await page.evaluate(
    () => window.sidebarP2Fixture.getLibrary().sidebarRevision,
  );
  const handle1a = row1a.locator('[data-sidebar-drag-handle="true"]');
  await handle1a.focus();
  await page.keyboard.press("Space");
  assert.equal(await handle1a.getAttribute("aria-pressed"), "true");
  // 向下移动直至预览命中同项目另一会话行（带 before/after 边缘），验证碰撞/预览/提交三处共享同一边缘。
  let previewAttr = null;
  for (let step = 0; step < 5; step += 1) {
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(30);
    previewAttr = await page.evaluate(() => {
      const el = document.querySelector("[data-sidebar-drop-position]");
      return el
        ? {
            threadId: el.getAttribute("data-thread-id"),
            pos: el.getAttribute("data-sidebar-drop-position"),
          }
        : null;
    });
    if (previewAttr?.threadId && (previewAttr.pos === "before" || previewAttr.pos === "after")) {
      break;
    }
  }
  assert.ok(
    previewAttr?.threadId && (previewAttr.pos === "before" || previewAttr.pos === "after"),
    `Expected keyboard drop preview on a sibling thread row with before/after edge, got ${JSON.stringify(previewAttr)}`,
  );
  await page.keyboard.press("Space");
  await page.waitForTimeout(80);
  const dropsAfterKb = (
    await page.evaluate(() => window.sidebarP2Fixture.getLibraryCommands())
  ).filter((c) => c.operation === "dropSidebar");
  assert.equal(
    dropsAfterKb.length,
    dropCountBeforeRowKeys + 1,
    "Keyboard drag must submit dropSidebar exactly once",
  );
  assert.equal(dropsAfterKb.at(-1).expectedSidebarRevision, revBeforeKbDrag);
  assert.equal(dropsAfterKb.at(-1).anchor, `p-1:${previewAttr.threadId}`);
  assert.equal(dropsAfterKb.at(-1).edge, previewAttr.pos);

  // Revision conflict recovery: reject next drop, confirm clean reset + error surfaced, then succeed on retry.
  await page.evaluate(() => window.sidebarP2Fixture.setRejectNextDrop(true));
  const handle1b = page.locator(
    '[data-sidebar-project="p-1"] li[data-thread-id="t-1b"] [data-sidebar-drag-handle="true"]',
  );
  await handle1b.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(30);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(40);
  const conflictPreview = await page.evaluate(() => {
    const el = document.querySelector("[data-sidebar-drop-position]");
    return el
      ? {
          id: el.getAttribute("data-thread-id"),
          pos: el.getAttribute("data-sidebar-drop-position"),
        }
      : null;
  });
  assert.ok(conflictPreview, "Expected drop preview before conflict commit");
  await page.keyboard.press("Space");
  await page.waitForTimeout(80);
  const errorsAfterConflict = await page.evaluate(() => window.sidebarP2Fixture.getErrors());
  assert.ok(errorsAfterConflict.length >= 1, "Revision conflict must surface error");
  assert.equal(await page.locator('[data-sidebar-dragging="true"]').count(), 0);
  const revAfterConflict = await page.evaluate(
    () => window.sidebarP2Fixture.getLibrary().sidebarRevision,
  );
  // Follow-up keyboard drag succeeds cleanly with the new revision.
  await handle1b.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(30);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(40);
  await page.keyboard.press("Space");
  await page.waitForTimeout(80);
  const dropsAfterRecovery = (
    await page.evaluate(() => window.sidebarP2Fixture.getLibraryCommands())
  ).filter((c) => c.operation === "dropSidebar");
  assert.equal(dropsAfterRecovery.at(-1).expectedSidebarRevision, revAfterConflict);

  // 7. Delete section via ConfirmDialog (explicit "删除分组" / "保留") -> projects return to 项目.
  await page.locator('[data-sidebar-drop-zone="section:sec-1"]').hover();
  await page.locator('[data-sidebar-section="sec-1"] button[aria-label^="分组操作"]').click();
  await page.locator('[role="menuitem"]', { hasText: "删除分组" }).click();
  const confirmDialog = page.locator('[data-slot="confirm-dialog"]');
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog
    .locator('button[data-slot="button"]', { hasText: "保留" })
    .waitFor({ state: "visible" });
  await confirmDialog.locator('button[data-slot="button"]', { hasText: "删除分组" }).click();
  await confirmDialog.waitFor({ state: "hidden" });
  await page.waitForSelector('#sidebar-projects [data-sidebar-project="p-1"]');

  // 8. Pagination persistence: 5 -> 10 across collapse, re-expand, AND reload!
  const paginatedRows = () => page.locator("#project-threads-p-paginated [data-thread-id]").count();
  assert.equal(await paginatedRows(), 5);
  await page
    .locator('[data-sidebar-project="p-paginated"] button', { hasText: "显示更多" })
    .click();
  assert.equal(await paginatedRows(), 10);
  // Collapse & re-expand
  await page.locator('[data-sidebar-project="p-paginated"] button[aria-controls]').click();
  assert.equal(await paginatedRows(), 0);
  await page.locator('[data-sidebar-project="p-paginated"] button[aria-controls]').click();
  assert.equal(await paginatedRows(), 10, "Visible count must NOT reset to 5 on collapse/expand");
  // Reload page and confirm persistence via localStorage["areal-gui:sidebar-visible-counts"]
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#project-threads-p-paginated [data-thread-id]");
  assert.equal(await paginatedRows(), 10, "Visible count must persist across reload");

  // 9. 200-Row Scale Benchmark: 20 expanded folders x 10 threads = 200 mounted DOM rows!
  await page.evaluate(() => window.sidebarP2Fixture.setMode("scale"));
  await page.waitForSelector('[data-sidebar-project="scale-p-19"] [data-thread-id="t-19-9"]');
  const mountedDomRows = await page.evaluate(
    () => document.querySelectorAll("[data-thread-id]").length,
  );
  assert.equal(mountedDomRows, 200, `Expected exactly 200 mounted DOM rows, got ${mountedDomRows}`);

  const scaleCountsBefore = await page.evaluate(() => ({
    outerRow: { ...window.sidebarP2Counts.outerRow },
    innerMemo: { ...window.sidebarP2Counts.innerMemo },
  }));

  // Warmup 5 streaming frames, then measure 60 streaming deltas via React <Profiler> actualDuration!
  for (let w = 1; w <= 5; w += 1) {
    await page.evaluate((s) => window.sidebarP2Fixture.pushScaleStreamDelta(s), w);
  }
  await page.evaluate(() => window.sidebarP2Fixture.resetProfilerSamples());
  const rafSamplesMs = [];
  for (let step = 6; step <= 65; step += 1) {
    const dt = await page.evaluate((s) => window.sidebarP2Fixture.pushScaleStreamDelta(s), step);
    rafSamplesMs.push(dt);
  }
  const pureCommitSamplesMs = await page.evaluate(() =>
    window.sidebarP2Fixture.getProfilerSamples(),
  );
  assert.ok(
    pureCommitSamplesMs.length >= 60,
    `Expected >= 60 React Profiler commit samples, got ${pureCommitSamplesMs.length}`,
  );

  const scaleCountsAfter = await page.evaluate(() => ({
    outerRow: { ...window.sidebarP2Counts.outerRow },
    innerMemo: { ...window.sidebarP2Counts.innerMemo },
  }));
  let untouchedRerenders = 0;
  for (let p = 0; p < 20; p += 1) {
    for (let t = 0; t < 10; t += 1) {
      if (p === 0 && t === 0) continue;
      const key = `scale-p-${p}:t-${p}-${t}`;
      untouchedRerenders +=
        (scaleCountsAfter.outerRow[key] || 0) - (scaleCountsBefore.outerRow[key] || 0);
      untouchedRerenders +=
        (scaleCountsAfter.innerMemo[key] || 0) - (scaleCountsBefore.innerMemo[key] || 0);
    }
  }
  assert.equal(
    untouchedRerenders,
    0,
    `Expected 0 rerenders on 199 untouched rows, got ${untouchedRerenders}`,
  );

  // Measure scroll FPS across 25 frames on the 200-row sidebar scroll container.
  const scrollMetrics = await page.evaluate(async () => {
    const scroller = document.querySelector(".sidebar-scroll");
    const frameIntervals = [];
    let last = performance.now();
    for (let i = 1; i <= 25; i += 1) {
      scroller.scrollTop = i * 60;
      await new Promise((r) => requestAnimationFrame(r));
      const now = performance.now();
      frameIntervals.push(now - last);
      last = now;
    }
    const avgMs = frameIntervals.reduce((a, b) => a + b, 0) / frameIntervals.length;
    return {
      avgFrameMs: Number(avgMs.toFixed(2)),
      fps: Number((1000 / Math.max(avgMs, 0.1)).toFixed(1)),
    };
  });

  const p50Ms = Number(percentile(pureCommitSamplesMs, 50).toFixed(3));
  const p95Ms = Number(percentile(pureCommitSamplesMs, 95).toFixed(3));
  const maxMs = Number(Math.max(...pureCommitSamplesMs).toFixed(3));
  assert.ok(
    p95Ms < 2.0,
    `Strict 200-row scale gate failed: streaming commit p95 ${p95Ms}ms >= 2.0ms (p50=${p50Ms}ms, max=${maxMs}ms)`,
  );

  assert.deepEqual(pageErrors, []);
  console.log(
    JSON.stringify({
      ok: true,
      pointerDropsVerified: 4,
      keyboardDropVerified: true,
      conflictRecoveryVerified: true,
      paginationPersistedCount: 10,
      scaleBenchmark: {
        mountedDomRows,
        untouchedRerenders,
        streamingCommitP50Ms: p50Ms,
        streamingCommitP95Ms: p95Ms,
        streamingCommitMaxMs: maxMs,
        rafEndToEndP50Ms: Number(percentile(rafSamplesMs, 50).toFixed(2)),
        scrollAvgFrameMs: scrollMetrics.avgFrameMs,
        scrollFps: scrollMetrics.fps,
      },
      overflowChecks,
    }),
  );
} finally {
  if (browser) await browser.close();
  await vite.close();
}
