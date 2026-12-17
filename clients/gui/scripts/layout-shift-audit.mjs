// 真实共享 Web Workbench 布局偏移（Layout Shift / CLS）弱网冷启与交互巡检器：
// 在隔离目录启动真实 Host + Core + 无 Electron GuiSourceSession + 本地假模型（绝不碰 ~/.areal），
// 按 Slow 4G + 禁用缓存 + 移动端 4× CPU 节流，同时覆盖桌面（1440×900）与手机（390×844）宽度，
// 采集首屏冷启与核心交互流（配对、冷刷新、打开项目、对话审批/排队/复制、设置页签、定时任务、插件、Side Chat）
// 的全过程 CLS、挪动元素选择器与坐标、按钮变字宽度抖动，以及可选红框录屏与 before/after 左右对比视频。
//
// 用法：
//   node scripts/layout-shift-audit.mjs [--out <目录>] [--network slow4g|3g|none] [--record-video] [--label before] [--strict]
//   node scripts/layout-shift-audit.mjs --compare <beforeDir> <afterDir> [--out <compareDir>]
import {
  launchTestChromium,
  launchTestChromiumPersistent,
} from "./support/test-browser-launch.mjs";
import { analyzeComparison, analyzeVideo, writeVideoManifest } from "./support/audit-video.mts";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  cleanupSyntheticHostKeychain,
  makeFixtureDirectoriesWritable,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";
import {
  coreBin,
  createScene,
  gui,
  sendReady,
  startModel,
  submitProjectPath,
} from "./support/journey-fixture.mjs";
import {
  DEFAULT_AUDIT_WIDTHS,
  applyNetworkAndCpuThrottle,
  compareLayoutShiftVideos,
  installLayoutShiftObserver,
  readLayoutShifts,
  renderLayoutShiftMarkdown,
  setLayoutShiftPhase,
  slugifyName,
  summarizeShifts,
} from "./support/layout-shift-probe.mjs";

function flagValue(name) {
  const index = process.argv.indexOf(name);
  if (index <= 0) return null;
  const next = process.argv[index + 1];
  return next && !next.startsWith("--") ? next : null;
}

const compareIndex = process.argv.indexOf("--compare");
if (compareIndex > 0) {
  const beforeDir = process.argv[compareIndex + 1];
  const afterDir = process.argv[compareIndex + 2];
  if (!beforeDir || !afterDir) {
    throw new Error(
      "用法：node scripts/layout-shift-audit.mjs --compare <beforeDir> <afterDir> [--out <dir>]",
    );
  }
  const compareOut = resolve(flagValue("--out") ?? join(dirname(resolve(afterDir)), "compare"));
  const videos = compareLayoutShiftVideos(
    join(resolve(beforeDir), "videos"),
    join(resolve(afterDir), "videos"),
    compareOut,
    flagValue("--run-id") ?? undefined,
  );
  await analyzeComparison(compareOut, flagValue);
  console.log(JSON.stringify({ compared: videos.length, outDir: compareOut, videos }));
  process.exit(0);
}

const outArg = flagValue("--out");
const networkPreset = flagValue("--network") ?? "slow4g";
const label = flagValue("--label") ?? "baseline";
const recordVideo =
  process.argv.includes("--record-video") || process.argv.includes("--analyze-video");
const strict = process.argv.includes("--strict");
const requestedWidths = (flagValue("--widths") ?? "desktop,mobile")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const widthEntries = requestedWidths.map((name) => {
  const dims = DEFAULT_AUDIT_WIDTHS[name];
  if (!dims) throw new Error(`未知宽度预设 "${name}"，可选：desktop, mobile`);
  return [name, dims];
});

const outDir = outArg
  ? resolve(outArg)
  : await mkdtemp(join(tmpdir(), `areal-layout-shift-${slugifyName(label)}-`));
await mkdir(outDir, { recursive: true });
const videoDir = join(outDir, "videos");
const videoTmpDir = join(outDir, ".video-tmp");
if (recordVideo) {
  await mkdir(videoDir, { recursive: true });
  await mkdir(videoTmpDir, { recursive: true });
}

const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;

/** 确保移动端或折叠状态下的侧边栏可见，便于点击导航入口。 */
async function ensureNavigationVisible(page, targetLocator) {
  if (await targetLocator.isVisible().catch(() => false)) return true;
  const toggle = page
    .locator(
      'button[aria-label*="侧边栏"], button[aria-label*="导航"], button[aria-label*="打开菜单"], button[aria-label*="展开"]',
    )
    .first();
  if (await toggle.isVisible().catch(() => false)) {
    await toggle.click().catch(() => {});
    await page.waitForTimeout(350);
  }
  return await targetLocator.isVisible().catch(() => false);
}

async function openProjectInWeb(page, projectDir) {
  const categories = page.locator('button[aria-label="项目分类"]');
  await ensureNavigationVisible(page, categories);
  if (await categories.isVisible().catch(() => false)) {
    if ((await categories.getAttribute("aria-expanded")) === "false") {
      await categories.click();
    }
  }
  const openBtn = page.locator('button[aria-label="打开项目"]').first();
  await openBtn.waitFor({ state: "visible", timeout: 30_000 });
  await openBtn.click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  await submitProjectPath(page, projectDir);
  const create = page.locator('button[aria-label="在项目 demo 中新建对话"]');
  await create.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    () => {
      const button = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    { timeout: 60_000 },
  );
  await create.click({ force: true });
}

/** 检测点击某按钮后自身宽度是否跳变（Layout Instability API 容易漏报的原地抖动）。 */
async function measureButtonWidthStability(page, locator, checkName) {
  const visible = await locator.isVisible().catch(() => false);
  if (!visible) return { name: checkName, skipped: true };
  const before = await locator.boundingBox();
  await locator.click().catch(() => {});
  await page.waitForTimeout(180);
  const after = await locator.boundingBox().catch(() => null);
  if (!before || !after) return { name: checkName, skipped: false, before, after, deltaWidthPx: 0 };
  const deltaWidthPx = Number((after.width - before.width).toFixed(1));
  const deltaHeightPx = Number((after.height - before.height).toFixed(1));
  return {
    name: checkName,
    skipped: false,
    beforeWidth: Number(before.width.toFixed(1)),
    afterWidth: Number(after.width.toFixed(1)),
    deltaWidthPx,
    deltaHeightPx,
  };
}

/** 在给定宽度下运行一个独立的冷启动/交互场景，并返回偏移明细与录屏路径。 */
async function runScenario(
  browser,
  { name, origin, widthName, dims, profileDir, settleMs = 1500, steps },
) {
  const [width, height] = dims;
  const isMobile = widthName === "mobile";
  const contextOptions = {
    viewport: { width, height },
    locale: "zh-CN",
    isMobile,
    hasTouch: isMobile,
    ...(recordVideo ? { recordVideo: { dir: videoTmpDir, size: { width, height } } } : {}),
  };
  const context = profileDir
    ? await launchTestChromiumPersistent(profileDir, {
        ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
        args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
        ...contextOptions,
      })
    : await browser.newContext(contextOptions);
  const page = profileDir
    ? (context.pages()[0] ?? (await context.newPage()))
    : await context.newPage();
  page.setDefaultTimeout(45_000);

  const pageErrors = [];
  const interactionChecks = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await installLayoutShiftObserver(page, { outline: recordVideo, initialPhase: "load" });
  await applyNetworkAndCpuThrottle(context, page, {
    network: networkPreset,
    disableCache: true,
    cpuThrottleRate: isMobile ? 4 : 1,
  });

  let error = null;
  try {
    await page.goto(`${origin}/`, { waitUntil: "load", timeout: 120_000 });
    await page.waitForLoadState("networkidle", { timeout: 25_000 }).catch(() => {});
    await page.waitForTimeout(settleMs);
    if (steps) {
      await setLayoutShiftPhase(page, `flow:${name}`);
      await steps(page, { interactionChecks, isMobile });
      await page.waitForTimeout(settleMs);
    }
  } catch (err) {
    error = err instanceof Error ? err.message.split("\n")[0] : String(err);
  }

  const shifts = await readLayoutShifts(page).catch(() => []);
  const overflowX = await page
    .evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    .catch(() => 0);
  const video = recordVideo ? page.video() : null;
  const videoSourcePath = video ? await video.path().catch(() => null) : null;
  await page.close().catch(() => {});
  await context.close().catch(() => {});

  let videoRel = null;
  if (videoSourcePath && existsSync(videoSourcePath)) {
    const file = `${slugifyName(name)}-${widthName}.webm`;
    await copyFile(videoSourcePath, join(videoDir, file));
    videoRel = `videos/${file}`;
  }

  const summary = summarizeShifts(shifts);
  return {
    name,
    width: widthName,
    viewport: { width, height },
    video: videoRel,
    overflowX,
    error,
    pageErrors,
    interactionChecks,
    summary,
    shifts,
  };
}

/**
 * 在隔离持久化 profile 中完成一次浏览器设备配对。
 * Web 端配对密钥以不可导出的 WebCrypto CryptoKey 存于 IndexedDB，
 * 通过持久化 profile 目录复用即可保留认证态，同时每个场景仍用 CDP 关闭 HTTP 缓存测真实冷启动。
 */
async function createApprovedProfile(origin, hostEnv, profileDir) {
  await mkdir(profileDir, { recursive: true });
  const context = await launchTestChromiumPersistent(profileDir, {
    ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
    args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(30_000);
  try {
    await page.goto(`${origin}/`, { waitUntil: "load", timeout: 60_000 });
    const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
    await pending.waitFor({ timeout: 60_000 });
    const device = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
    execFileSync(
      coreBin,
      ["host", "web", "approve", device, "--scope", "observe,submit,approve,manage"],
      { env: hostEnv, stdio: "ignore" },
    );
    await page.getByText("检查批准状态").click();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 60_000 });
  } finally {
    await context.close().catch(() => {});
  }
}

const model = await startModel();
const scene = await createScene("areal-cls-");
let workbenchHost;
let originalHost;
let browser;
const results = [];

try {
  // 直接在隔离目录启动 `areal host run` 并透传 AREAL_WEB_UI_ROOT，
  // 确保 debug 与 release-local 构建产物都能挂载本仓最新的 renderer/dist。
  const preEnv = await scene.environment("cls", model.port, {
    extraModels: ["fixture-alt"],
  });
  for (const dir of [
    preEnv.AREAL_HARNESS_SERVICE_HOME,
    preEnv.AREAL_HARNESS_HOME,
    preEnv.AREAL_GUI_USER_DATA,
    preEnv.AREAL_CORE_HOME,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const hostProc = spawn(coreBin, ["host", "run"], {
    env: {
      ...preEnv,
      AREAL_WEB_UI_ROOT: process.env.AREAL_WEB_UI_ROOT || join(gui, "renderer/dist"),
    },
    detached: true,
    stdio: "ignore",
  });
  hostProc.unref();
  const webBindFile = join(preEnv.AREAL_HARNESS_SERVICE_HOME, "host/web-bind.json");
  const deadline = Date.now() + 20_000;
  while (!existsSync(webBindFile)) {
    if (Date.now() > deadline) {
      throw new Error(`等待隔离 Host 发布 ${webBindFile} 超时`);
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  workbenchHost = await scene.launchWebWorkbench("cls", model.port, {
    extraModels: ["fixture-alt"],
  });
  originalHost = await readFixtureHost(workbenchHost.env);
  const origin = workbenchHost.origin;
  const rootHtml = await fetch(`${origin}/`).then((res) => res.text());
  if (!rootHtml.includes('id="root"')) {
    throw new Error(
      `Host Web UI 未就绪（${origin}/ 未返回 <div id="root">）；若使用非 debug 构建请设置 AREAL_WEB_UI_ROOT=clients/gui/renderer/dist。`,
    );
  }

  browser = await launchTestChromium({
    ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
    args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
  });

  // 场景 1：未配对冷启动（Slow 4G + 禁缓存）
  for (const [widthName, dims] of widthEntries) {
    const r = await runScenario(browser, {
      name: "pairing-cold-load",
      origin,
      widthName,
      dims,
      settleMs: 1800,
    });
    results.push(r);
  }

  // 在隔离 scratch 中创建一次已批准的持久化 profile（保留 IndexedDB 密钥，结束后随现场销毁）。
  const approvedProfileDir = join(scene.scratch, "approved-profile");
  await createApprovedProfile(origin, workbenchHost.env, approvedProfileDir);

  // 场景 2：已配对工作台冷刷新（HTTP 缓存关闭 + Slow 4G）
  for (const [widthName, dims] of widthEntries) {
    const r = await runScenario(browser, {
      name: "workbench-cold-reload",
      origin,
      widthName,
      dims,
      profileDir: approvedProfileDir,
      settleMs: 2200,
    });
    results.push(r);
  }

  // 场景 3：打开项目 → 新建对话 → 模型菜单 → 发送触发工具+审批 → 排队 → 批准完成 → 复制按钮测宽
  for (const [widthName, dims] of widthEntries) {
    const r = await runScenario(browser, {
      name: "conversation-send-approval-copy",
      origin,
      widthName,
      dims,
      profileDir: approvedProfileDir,
      settleMs: 1500,
      steps: async (page, { interactionChecks }) => {
        await page.getByTestId("chat-input").first().waitFor({ timeout: 90_000 });
        const createBtn = page.locator('button[aria-label="在项目 demo 中新建对话"]');
        if (!(await ensureNavigationVisible(page, createBtn))) {
          await openProjectInWeb(page, scene.project);
        } else {
          await createBtn.click({ force: true });
        }
        await page.waitForTimeout(400);

        // 打开再关闭模型菜单，检查浮层与周边布局是否跳动
        const modelBtn = page.locator('button[aria-label^="选择模型"]').first();
        if (await modelBtn.isVisible().catch(() => false)) {
          await modelBtn.click();
          await page.waitForTimeout(400);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(300);
        }

        // 发送消息触发工具读取 + 联网命令审批
        await sendReady(page);
        const input = page.getByTestId("chat-input").first();
        await input.click();
        await input.fill("请帮我在 math.ts 添加 clamp");
        await page.locator('button[aria-label="发送"]').first().click();

        // 等待审批卡出现并趁审批期间排队一条消息
        const approval = page.locator('.decision-card[data-interaction="approval"]').first();
        await approval.waitFor({ state: "visible", timeout: 45_000 });
        await page.waitForTimeout(600);

        await input.click();
        await input.fill("补充：顺便保留边界检查");
        await page.locator('button[aria-label="发送"]').first().click();
        await page.waitForTimeout(600);

        // 点击允许，等待回复完成
        await approval.getByRole("button", { name: "允许" }).click();
        await page
          .locator('[data-turn-status="completed"][data-latest-turn="true"]')
          .first()
          .waitFor({ timeout: 60_000 });
        await page.waitForTimeout(800);

        // 检查消息复制按钮点击前后宽度是否变化
        const copyBtn = page.locator('button[aria-label*="复制"], button:has-text("复制")').first();
        interactionChecks.push(await measureButtonWidthStability(page, copyBtn, "copy-button"));
      },
    });
    results.push(r);
  }

  // 场景 4：设置弹窗（滚动条锁滚 + 懒加载页签）与次级工作区（定时任务、插件）
  for (const [widthName, dims] of widthEntries) {
    const r = await runScenario(browser, {
      name: "settings-and-secondary-views",
      origin,
      widthName,
      dims,
      profileDir: approvedProfileDir,
      settleMs: 1200,
      steps: async (page) => {
        await page.getByTestId("chat-input").first().waitFor({ timeout: 90_000 });

        // 打开设置弹窗并依次切换前 5 个页签
        const settingsTrigger = page.locator('button[aria-label*="设置"]').first();
        if (await ensureNavigationVisible(page, settingsTrigger)) {
          await settingsTrigger.click();
          const dialog = page.getByRole("dialog", { name: "设置" });
          await dialog.waitFor({ state: "visible", timeout: 30_000 });
          await page.waitForTimeout(600);
          const tabs = dialog.locator(".settings-navigation-item");
          const tabCount = Math.min(await tabs.count(), 5);
          for (let i = 0; i < tabCount; i += 1) {
            const tab = tabs.nth(i);
            if (await tab.isVisible().catch(() => false)) {
              await tab.click();
              await page.waitForTimeout(500);
            }
          }
          const closeBtn = page.locator('button[aria-label="返回应用"]').first();
          if (await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click();
          } else {
            await page.keyboard.press("Escape");
          }
          await page.waitForTimeout(500);
        }

        // 切到定时任务并打开新建编辑器
        const schedulesBtn = page.locator('button[aria-label="定时任务"]').first();
        if (await ensureNavigationVisible(page, schedulesBtn)) {
          await schedulesBtn.click();
          await page.waitForTimeout(900);
          const newSchedBtn = page.locator('button[aria-label="新建定时任务"]').first();
          if (await newSchedBtn.isVisible().catch(() => false)) {
            await newSchedBtn.click();
            await page.waitForTimeout(600);
            await page.keyboard.press("Escape");
            await page.waitForTimeout(300);
          }
        }

        // 切到插件中心
        const pluginsBtn = page.locator('button[aria-label="插件"]').first();
        if (await ensureNavigationVisible(page, pluginsBtn)) {
          await pluginsBtn.click();
          await page.waitForTimeout(900);
        }

        // 返回首页并验证 Side Chat 打开
        const homeBtn = page.locator('button[aria-label="首页"]').first();
        if (await ensureNavigationVisible(page, homeBtn)) {
          await homeBtn.click();
          await page.waitForTimeout(600);
        }
        const chatInput = page.getByTestId("chat-input").first();
        if (await chatInput.isVisible().catch(() => false)) {
          await chatInput.click();
          await chatInput.fill("/side");
          const sideOption = page.getByRole("option").filter({ hasText: /side/i }).first();
          if (await sideOption.isVisible({ timeout: 3000 }).catch(() => false)) {
            await sideOption.click();
            await page.waitForTimeout(700);
          }
        }
      },
    });
    results.push(r);
  }

  const maxLoadCls = Math.max(0, ...results.map((r) => r.summary.loadCls));
  const maxFlowCls = Math.max(0, ...results.map((r) => r.summary.flowCls));
  const totalMisTap = results.reduce((sum, r) => sum + r.summary.interactiveShifts, 0);
  const totalUnexpected = results.reduce((sum, r) => sum + r.summary.unexpectedShifts, 0);
  const errorCount = results.filter((r) => r.error || r.pageErrors.length).length;

  const metadata = {
    label,
    network: networkPreset,
    recordVideo,
    widths: widthEntries.map(([name, [w, h]]) => `${name}(${w}x${h})`),
    surface: "Shared Web Workbench (isolated real Host + Core + headless GuiSourceSession)",
    unverified: [
      "desktop-electron-shell",
      "mobile-capacitor-native",
      "packaged-app",
      "real-provider",
    ],
    recordedAt: new Date().toISOString(),
  };

  const jsonReport = {
    schemaVersion: 1,
    metadata,
    totals: {
      scenarios: results.length,
      maxLoadCls,
      maxFlowCls,
      totalUnexpected,
      totalMisTap,
      errorCount,
    },
    results,
  };

  if (recordVideo) {
    const manifest = writeVideoManifest(
      videoDir,
      {
        recordings: results
          .map((item) => item.video)
          .filter(Boolean)
          .map((file) => join(outDir, file)),
      },
      flagValue("--run-id") ?? undefined,
    );
    await analyzeVideo(manifest, outDir, flagValue);
  }

  await writeFile(join(outDir, "report.json"), JSON.stringify(jsonReport, null, 2));
  await writeFile(join(outDir, "report.md"), renderLayoutShiftMarkdown(label, results, metadata));

  console.log(
    JSON.stringify(
      {
        outDir,
        reportMd: join(outDir, "report.md"),
        reportJson: join(outDir, "report.json"),
        totals: jsonReport.totals,
      },
      null,
      2,
    ),
  );

  if (strict && (totalMisTap > 0 || maxLoadCls > 0.05 || maxFlowCls > 0.05 || errorCount > 0)) {
    process.exitCode = 1;
  }
} finally {
  await browser?.close().catch(() => {});
  if (workbenchHost) {
    await workbenchHost.close().catch(() => {});
    await settleFixtureHostAfterQuit(coreBin, workbenchHost.env, outDir, {
      host: originalHost,
    }).catch(() => {});
    await cleanupSyntheticHostKeychain(
      workbenchHost.env.AREAL_HARNESS_SERVICE_HOME,
      scene.scratch,
    ).catch(() => {});
  }
  await makeFixtureDirectoriesWritable(scene.scratch).catch(() => {});
  await rm(scene.scratch, { recursive: true, force: true }).catch(() => {});
  try {
    model.close();
  } catch {}
  if (recordVideo) await rm(videoTmpDir, { recursive: true, force: true }).catch(() => {});
}
