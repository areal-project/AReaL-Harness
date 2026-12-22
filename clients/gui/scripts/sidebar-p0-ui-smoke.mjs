import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";

const vite = await createRendererSmokeServer({
  entry: "test-fixtures/sidebar-p0.tsx",
  plugins: [
    {
      name: "sidebar-p0-render-instrumentation",
      enforce: "pre",
      transform(source, id) {
        if (id.endsWith("/views/SidebarTaskRows.tsx")) {
          const anchor = "const actions = useSidebarActions();";
          assert.ok(source.includes(anchor), "Expected SidebarTaskRow hook anchor");
          return source.replace(
            anchor,
            `if (window.sidebarP0Counts) { const k = ownerId + ":" + threadId; window.sidebarP0Counts.outerRow[k] = (window.sidebarP0Counts.outerRow[k] || 0) + 1; }\n  ${anchor}`,
          );
        }
        if (id.endsWith("/src/TaskListItem.tsx")) {
          const anchor = "const { t, locale } = useI18n();";
          assert.ok(source.includes(anchor), "Expected TaskListItem hook anchor");
          return source.replace(
            anchor,
            `if (window.sidebarP0Counts) { const k = (ownerId || "") + ":" + props.id; window.sidebarP0Counts.innerMemo[k] = (window.sidebarP0Counts.innerMemo[k] || 0) + 1; }\n  ${anchor}`,
          );
        }
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__sidebar-p0.html")) return next();
          res.setHeader("Content-Type", "text/html");
          res.end(
            await server.transformIndexHtml(
              "/__sidebar-p0.html",
              '<html><body style="margin:0"><div id="root"></div><script>window.sidebarP0Counts={outerRow:{},innerMemo:{}}</script><script type="module" src="/test-fixtures/sidebar-p0.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});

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
  browser = await launchTestChromium(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (error) => pageErrors.push(String(error)));

  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/__sidebar-p0.html`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector('[data-testid="task-item-t-7"]');

  const sidebar = page.getByTestId("areal-sidebar");
  assert.equal(
    await sidebar.locator(".sidebar-workspace-header strong").innerText(),
    "AReaL Harness",
  );
  assert.equal(
    await sidebar.locator(".sidebar-workspace-header strong button, .application-rail").count(),
    0,
  );
  assert.equal(await sidebar.locator(".sidebar-footer").innerText(), "设置");
  const settings = sidebar.locator(".sidebar-footer button").filter({ hasText: "设置" });
  const buttonBox = await settings.boundingBox();
  const dotBox = await settings.locator('span[role="img"]').boundingBox();
  assert.ok(buttonBox && dotBox);
  assert.ok(Math.abs(dotBox.y + dotBox.height / 2 - (buttonBox.y + buttonBox.height / 2)) < 1);
  const statusBox = await sidebar.getByTestId("task-status-slot").first().boundingBox();
  assert.ok(statusBox);
  assert.ok(Math.abs(dotBox.x + dotBox.width / 2 - (statusBox.x + statusBox.width / 2)) < 1);
  // 按住整行按钮时检查图标位置，松开后再测会错过按压缩放。
  const projectToggle = sidebar.locator('button[aria-controls="project-threads-p-active"]');
  const folder = projectToggle.locator("svg");
  for (const expanded of [false, true]) {
    const before = await folder.boundingBox();
    assert.ok(before);
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    try {
      await projectToggle.evaluate(async (button) => {
        await Promise.all(button.getAnimations().map((animation) => animation.finished));
      });
      assert.deepEqual(await folder.boundingBox(), before, "Project icon moved while pressed");
    } finally {
      await page.mouse.up();
    }
    assert.equal(await projectToggle.getAttribute("aria-expanded"), String(expanded));
  }

  const row = page.getByTestId("task-item-t-2");
  const geometry = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("#project-threads-p-active .navigation-task-row")].map(
        (item) => {
          const { y, height } = item.getBoundingClientRect();
          const { x, width } = item.querySelector(".task-row-title").getBoundingClientRect();
          return { x, y, width, height };
        },
      ),
    );
  const layout = await geometry();
  assert.equal(new Set(layout.map((item) => item.height)).size, 1);
  if (process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR) {
    for (const theme of ["light", "dark"]) {
      await page.evaluate((mode) => {
        const root = document.documentElement;
        root.classList.toggle("dark", mode === "dark");
        root.classList.toggle("theme-areal-light", mode === "light");
        root.classList.toggle("theme-areal-dark", mode === "dark");
        root.style.colorScheme = mode;
      }, theme);
      await sidebar.screenshot({
        animations: "disabled",
        path: join(process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR, `navigation-${theme}.png`),
      });
    }
  }
  await row.locator('[data-status="failed"]').hover();
  const failureHint = page.getByRole("tooltip").filter({ hasText: "回复未完成" });
  await failureHint.waitFor({ timeout: 3000 });
  assert.match(await failureHint.innerText(), /复核发布说明/);
  if (process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR) {
    await sidebar.screenshot({
      animations: "disabled",
      path: join(process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR, "navigation-hover.png"),
    });
  }
  assert.deepEqual(await geometry(), layout);
  await page.mouse.move(600, 200);
  for (const [activity, state] of [
    ["idle", "unread"],
    ["working", "working"],
    ["needsYou", "needsYou"],
    ["failed", "failed"],
  ]) {
    await page.evaluate((value) => window.sidebarP0Fixture.setActivity(value), activity);
    await page.locator(`[data-thread-id="t-2"][data-state="${state}"]`).waitFor({ timeout: 3000 });
    assert.deepEqual(await geometry(), layout);
  }

  await row.hover();
  await row.getByRole("button", { name: /^任务操作 / }).click();
  for (const name of ["重命名", "置顶", "标为已读", "归档"]) {
    await page.getByRole("menuitem", { name, exact: true }).waitFor({ timeout: 3000 });
  }
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  const confirm = page.getByRole("dialog").filter({ hasText: "归档此会话？" });
  await confirm.getByRole("button", { name: "取消", exact: true }).click({ timeout: 3000 });
  await confirm.waitFor({ state: "hidden", timeout: 3000 });
  assert.equal(await row.count(), 1);
  await page.mouse.move(600, 200);
  await page.getByTestId("task-item-t-0").hover();
  await page
    .getByTestId("task-item-t-0")
    .getByRole("button", { name: /^任务操作 / })
    .click();
  assert.equal(await page.getByRole("menuitem", { name: "归档", exact: true }).isDisabled(), true);
  await page.keyboard.press("Escape");
  await page.mouse.move(600, 200);

  // 1. 验证折叠项目保留 aria-controls 目标且挂载 0 个子线程 DOM 节点。
  const collapsedCheck = await page.evaluate(() => {
    const toggle = document.querySelector(
      '[data-sidebar-project="p-collapsed"] button[aria-controls]',
    );
    const controlsId = toggle?.getAttribute("aria-controls") ?? "";
    const target = controlsId ? document.getElementById(controlsId) : null;
    const childRows = target ? target.querySelectorAll("[data-thread-id]").length : -1;
    return {
      controlsId,
      targetExists: Boolean(target),
      targetHidden: Boolean(target?.hasAttribute("hidden")),
      childRows,
      activeMountedRows: document.querySelectorAll("#project-threads-p-active [data-thread-id]")
        .length,
    };
  });
  assert.equal(collapsedCheck.controlsId, "project-threads-p-collapsed");
  assert.equal(collapsedCheck.targetExists, true);
  assert.equal(collapsedCheck.targetHidden, true);
  assert.equal(collapsedCheck.childRows, 0);
  assert.equal(collapsedCheck.activeMountedRows, 8);

  // 2. 验证 50 次流式 delta 下同项目未变兄弟行外层 SidebarTaskRow 与内层 MemoTaskItem 均为 0 次重渲染。
  const countsBefore = await page.evaluate(() => ({
    outerRow: { ...window.sidebarP0Counts.outerRow },
    innerMemo: { ...window.sidebarP0Counts.innerMemo },
  }));
  for (let i = 0; i < 8; i += 1) {
    assert.ok(countsBefore.outerRow[`p-active:t-${i}`] >= 1);
    assert.ok(countsBefore.innerMemo[`p-active:t-${i}`] >= 1);
  }

  for (let step = 1; step <= 50; step += 1) {
    await page.evaluate((s) => window.sidebarP0Fixture.pushStreamDelta(s), step);
  }

  const countsAfter = await page.evaluate(() => ({
    outerRow: { ...window.sidebarP0Counts.outerRow },
    innerMemo: { ...window.sidebarP0Counts.innerMemo },
  }));
  for (let i = 1; i < 8; i += 1) {
    const key = `p-active:t-${i}`;
    assert.equal(
      countsAfter.outerRow[key] - countsBefore.outerRow[key],
      0,
      `Expected 0 outer SidebarTaskRow rerenders for sibling ${key}`,
    );
    assert.equal(
      countsAfter.innerMemo[key] - countsBefore.innerMemo[key],
      0,
      `Expected 0 inner MemoTaskItem rerenders for sibling ${key}`,
    );
  }

  // 3. 真实指针拖拽置顶会话 c-0 到折叠项目 p-collapsed 头部并验证提交 dropSidebar。
  const pinnedSource = page.locator('[data-sidebar-pinned-threads] [data-thread-id="c-0"]');
  const collapsedHeader = page.locator('[data-sidebar-project="p-collapsed"] .project-row');
  const srcBox = await pinnedSource.boundingBox();
  const dstBox = await collapsedHeader.boundingBox();
  assert.ok(srcBox && dstBox, "Expected bounding boxes for pointer drop");
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2 + 12, {
    steps: 4,
  });
  await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2, {
    steps: 10,
  });
  await page.mouse.up();
  await page.waitForTimeout(80);
  const libraryCommands = await page.evaluate(() => window.sidebarP0Fixture.getLibraryCommands());
  const dropCmd = libraryCommands.find((cmd) => cmd.operation === "dropSidebar");
  assert.ok(
    dropCmd,
    `Expected dropSidebar on collapsed project header, got ${JSON.stringify(libraryCommands)}`,
  );
  assert.deepEqual(dropCmd.target, { type: "project", id: "p-collapsed" });
  assert.equal(dropCmd.source.id, "c-0");

  // 4. 验证快捷键焦点安全矩阵（编辑框 Cmd+B / 终端 / 浏览器客体 / Cmd+Shift+[/] vs Cmd+[/] / 单次 Cmd+O）。
  await page.focus('[data-testid="editable-probe"]');
  await page.keyboard.press("Meta+b");
  await page.focus('[data-testid="terminal-probe"]');
  await page.keyboard.press("Meta+b");
  await page.focus('[data-testid="browser-guest-probe"]');
  await page.keyboard.press("Meta+k");
  await page.keyboard.press("Meta+o");
  let shortcutCalls = await page.evaluate(() => window.sidebarP0Fixture.getShortcutCalls());
  assert.equal(shortcutCalls.toggleSidebar, 0);
  assert.equal(shortcutCalls.toggleSearch, 0);
  assert.equal(shortcutCalls.openWorkspace, 0);

  // 回到中性区域验证 Cmd+Shift+[/] 与 Cmd+[/] 分离及 Cmd+O 单次触发。
  await page.evaluate(() => {
    document.activeElement?.blur?.();
  });
  await page.keyboard.press("Meta+Shift+BracketLeft");
  await page.keyboard.press("Meta+BracketLeft");
  await page.keyboard.press("Meta+o");
  shortcutCalls = await page.evaluate(() => window.sidebarP0Fixture.getShortcutCalls());
  assert.equal(shortcutCalls.stepPrev, 1);
  assert.equal(shortcutCalls.back, 1);
  assert.equal(shortcutCalls.openWorkspace, 1);

  // 5. 验证 Cmd+K 弹框本地 query 隔离、自定义项目名搜索与键盘导航，以及弹窗态屏蔽 Cmd+B。
  await page.keyboard.press("Meta+k");
  const searchInput = page.locator('input[role="combobox"]');
  await searchInput.waitFor({ state: "visible" });
  await page.keyboard.press("Meta+b");
  shortcutCalls = await page.evaluate(() => window.sidebarP0Fixture.getShortcutCalls());
  assert.equal(shortcutCalls.toggleSidebar, 0, "SidebarSearch modal must suppress Cmd+B");

  await searchInput.fill("Alpha Workspace");
  assert.equal(
    await page.evaluate(() => window.sidebarP0Fixture.getNavigationQuery()),
    "",
    "Cmd+K local query must not mutate navigationWorkspace.query",
  );
  await page.keyboard.press("ArrowDown");
  const secondActive = await page
    .locator('#sidebar-search-option-1[data-search-active="true"]')
    .count();
  assert.equal(secondActive, 1);
  await page.keyboard.press("Enter");
  await searchInput.waitFor({ state: "hidden" });
  const opened = await page.evaluate(() => window.sidebarP0Fixture.getOpened());
  assert.equal(opened.length, 1);

  // 6. 验证语言无关焦点恢复（zh-CN 与 en）。
  for (const locale of ["zh-CN", "en"]) {
    await page.evaluate((l) => window.sidebarP0Fixture.setLocale(l), locale);
    await page.evaluate(() => {
      document.activeElement?.blur?.();
    });
    await page.keyboard.press("Meta+b");
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-sidebar-toggle") === "true",
      undefined,
      { timeout: 2000 },
    );
    assert.equal(await sidebar.locator(".application-rail").count(), 1);
    assert.equal(await sidebar.locator(".sidebar-links, .sidebar-footer").count(), 0);
    // 展开回原状并验证再次聚焦
    await page.keyboard.press("Meta+b");
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-sidebar-toggle") === "true",
      undefined,
      { timeout: 2000 },
    );
    assert.equal(await sidebar.locator(".sidebar-links").count(), 1);
    assert.equal(await sidebar.locator(".application-rail").count(), 0);
  }

  // 与真实侧栏共用语言、主题和诊断组件。剪贴板仅在本页拦截，不改系统剪贴板。
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.copiedNotice = text;
        },
      },
    });
  });
  const notices = page.getByTestId("notice-matrix");
  const diagnostic = notices.getByTestId("feedback-notice").nth(1);
  for (const locale of ["zh-CN", "en"]) {
    await page.evaluate((l) => window.sidebarP0Fixture.setLocale(l), locale);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((mode) => {
        const root = document.documentElement;
        root.classList.toggle("dark", mode === "dark");
        root.classList.toggle("theme-areal-light", mode === "light");
        root.classList.toggle("theme-areal-dark", mode === "dark");
        root.style.colorScheme = mode;
        window.copiedNotice = null;
      }, theme);
      assert.equal(await notices.getByRole("alert").count(), 4);
      assert.doesNotMatch(
        await notices.innerText(),
        /INVALID_PARAMS|COMMAND_FAILED|LIMIT_EXCEEDED|RESOURCE_UNAVAILABLE|fixture-private/,
      );
      assert.doesNotMatch(await sidebar.innerText(), /等待审批|Waiting for approval|needsYou/);
      const trigger = diagnostic.locator("summary[aria-expanded]");
      await trigger.click();
      const hidden = locale === "en" ? "Sensitive information hidden" : "已隐藏敏感信息";
      await diagnostic.getByText(hidden, { exact: true }).waitFor();
      await diagnostic.locator("button:not([aria-expanded])").click();
      assert.equal(await page.evaluate(() => window.copiedNotice), hidden);
      if (process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR)
        await page.screenshot({
          animations: "disabled",
          path: join(process.env.AREAL_SIDEBAR_P0_SCREENSHOT_DIR, `notices-${locale}-${theme}.png`),
        });
      await trigger.click();
    }
  }
  assert.deepEqual(pageErrors, []);
  console.log(
    JSON.stringify({
      ok: true,
      collapsedCheck,
      siblingRerenders: 0,
      collapsedDropTarget: dropCmd.target,
      shortcutCalls,
      openedCount: opened.length,
    }),
  );
} finally {
  if (browser) await browser.close();
  await vite.close();
}
