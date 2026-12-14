// GUI L2/L3 自动化巡检探针：在真实浏览器中对设计系统预览执行多视图亮暗/宽窄/18px 定量扫描、
// 全过程 Layout Shift（load + steady + 元素归因）、Web Animations API 动效与 reduced-motion 采集，
// 可选开启弱网节流（--throttle slow4g|3g）与红框录屏对比（--record-video / --compare），
// 并生成带编号的 Contact Sheet 供视觉审查。
// 先运行 pnpm --dir clients/gui design:build，再运行：
//   pnpm --dir clients/gui audit:ui [-- --out <证据目录> --throttle slow4g --record-video]
import { measureTaskActions } from "./support/ui-geometry.mjs";
import { analyzeComparison, analyzeVideo, writeVideoManifest } from "./support/audit-video.mts";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyNetworkAndCpuThrottle,
  compareLayoutShiftVideos,
  installLayoutShiftObserver,
  readLayoutShifts,
  setLayoutShiftPhase,
  slugifyName,
  summarizeShifts,
} from "./support/layout-shift-probe.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(gui, "dist/design-system");
const require = createRequire(join(gui, "app/package.json"));
const { chromium } = require("playwright-core");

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
      "用法：node scripts/ui-audit-probe.mjs --compare <beforeDir> <afterDir> [--out <dir>]",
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
const throttlePreset = flagValue("--throttle") ?? "none";
const recordVideo =
  process.argv.includes("--record-video") || process.argv.includes("--analyze-video");
const journeyReportPath = process.env.AREAL_JOURNEY_REPORT
  ? resolve(process.env.AREAL_JOURNEY_REPORT)
  : null;
const outDir = journeyReportPath
  ? dirname(journeyReportPath)
  : outArg
    ? resolve(outArg)
    : await mkdtemp(join(tmpdir(), "areal-ui-audit-"));
await mkdir(outDir, { recursive: true });
const videoDir = join(outDir, "videos");
const videoTmpDir = join(outDir, ".video-tmp");
if (recordVideo) {
  await mkdir(videoDir, { recursive: true });
  await mkdir(videoTmpDir, { recursive: true });
}

const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://local").pathname);
    if (pathname === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }
    const filePath = resolve(dist, `.${pathname}`);
    if (!filePath.startsWith(dist + sep)) throw new Error("invalid path");
    res.setHeader(
      "Content-Type",
      {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".woff2": "font/woff2",
      }[extname(filePath)] ?? "application/octet-stream",
    );
    res.end(await readFile(filePath));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.AREAL_GUI_TEST_BROWSER
    ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
    : { channel: "chrome" }),
});

async function openRoute(
  browserInstance,
  route,
  { id = "view", dark = false, width = 1280, height = 800, fontSize = 14, locale = "zh-CN" } = {},
) {
  const isNarrow = width <= 420;
  const pageContext = await browserInstance.newContext({
    viewport: { width, height },
    ...(isNarrow ? { isMobile: true, hasTouch: true } : {}),
    ...(recordVideo ? { recordVideo: { dir: videoTmpDir, size: { width, height } } } : {}),
  });
  const page = await pageContext.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });

  await installLayoutShiftObserver(page, { outline: recordVideo, initialPhase: "load" });
  await page.addInitScript(
    ({ dark, fontSize, locale }) => {
      window.__animEvents = [];
      const rec = (type) => (e) => {
        const el = e.target;
        window.__animEvents.push({
          type,
          name: e.animationName || e.propertyName || "",
          elapsedTime: e.elapsedTime,
          target: el?.tagName
            ? `${el.tagName.toLowerCase()}.${typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : ""}`
            : "unknown",
        });
      };
      for (const ev of ["transitionrun", "transitionend", "animationstart", "animationend"]) {
        document.addEventListener(ev, rec(ev), true);
      }
      try {
        localStorage.setItem(
          "areal:application-preferences",
          JSON.stringify({
            theme: dark ? "dark" : "light",
            fontSize,
            chatFontSize: fontSize,
            locale,
          }),
        );
      } catch {}
    },
    { dark, fontSize, locale },
  );

  if (throttlePreset !== "none") {
    await applyNetworkAndCpuThrottle(pageContext, page, {
      network: throttlePreset,
      disableCache: true,
      cpuThrottleRate: isNarrow ? 4 : 1,
    });
  }

  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.goto(`${origin}/design-system.html${route}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);

  // 首屏加载阶段结束，切换阶段以区分脚本模拟偏好切换与稳态期间的偏移。
  await setLayoutShiftPhase(page, "setup");

  // 通过预览页内置主题/字号下拉控件切换（若存在），确保 React 主题状态真实生效。
  if (dark) {
    const themeSelect = page.locator("select").filter({ hasText: /深色/ }).first();
    if (await themeSelect.count()) {
      await themeSelect.selectOption({ label: "深色" }).catch(() => {});
    }
  }
  if (fontSize !== 14) {
    const fontSelect = page
      .locator("select")
      .filter({ hasText: new RegExp(String(fontSize)) })
      .first();
    if (await fontSelect.count()) {
      await fontSelect.selectOption({ label: String(fontSize) }).catch(() => {});
    }
  }
  await page.waitForTimeout(150);
  await setLayoutShiftPhase(page, "steady");
  await page.waitForTimeout(200);

  const close = async () => {
    const video = recordVideo ? page.video() : null;
    await pageContext.close();
    if (video) {
      const targetFile = `${slugifyName(id)}.webm`;
      await video.saveAs(join(videoDir, targetFile));
      return `videos/${targetFile}`;
    }
    return null;
  };
  return { page, errors, close };
}

async function measureLayout(page, label) {
  const shifts = (await readLayoutShifts(page)).filter((s) => s.phase !== "setup");
  const shiftSummary = summarizeShifts(shifts);
  const steadyShifts = shifts.filter((s) => s.phase === "steady" && !s.afterInput);
  const steadyCls = summarizeShifts(steadyShifts).totalCls;
  const domMetrics = await page.evaluate((label) => {
    const docOverflowX =
      document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const clippedButtons = [];
    for (const btn of document.querySelectorAll("button, [role='tab'], [role='menuitem'], a")) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const cs = getComputedStyle(btn);
      if (cs.visibility === "hidden" || cs.opacity === "0") continue;
      const text = (btn.innerText || "").trim();
      if (!text) continue;
      if (btn.scrollWidth > btn.clientWidth + 2) {
        clippedButtons.push({
          text: text.slice(0, 40),
          overflowPx: Math.round(btn.scrollWidth - btn.clientWidth),
        });
      }
    }
    const stretchedGhostButtons = [];
    for (const btn of document.querySelectorAll(
      'button[data-variant="ghost"], button[data-variant="ghost-subtle"]',
    )) {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const cs = getComputedStyle(btn);
      if (cs.visibility === "hidden" || cs.opacity === "0") continue;
      const parent = btn.parentElement;
      if (!parent) continue;
      const pcs = getComputedStyle(parent);
      const pRect = parent.getBoundingClientRect();
      const isColumnFlex = pcs.display.includes("flex") && pcs.flexDirection === "column";
      const isCentered = cs.justifyContent === "center";
      const text = (btn.innerText || "").trim();
      if (!text || !isColumnFlex || !isCentered) continue;
      const range = document.createRange();
      range.selectNodeContents(btn);
      const textWidth = range.getBoundingClientRect().width;
      if (rect.width >= pRect.width * 0.8 && rect.width - textWidth > 120) {
        stretchedGhostButtons.push({
          text: text.slice(0, 40),
          btnWidth: Math.round(rect.width),
          textWidth: Math.round(textWidth),
        });
      }
    }
    const promptPrimaryBias = [];
    for (const card of document.querySelectorAll('[data-interaction="question"]')) {
      const body = card.querySelector(".decision-card-body");
      if (!body) continue;
      const optionButtons = [...body.querySelectorAll('button[data-slot="button"]')].filter(
        (btn) => {
          const r = btn.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        },
      );
      if (optionButtons.length < 2) continue;
      for (const btn of optionButtons) {
        if (
          btn.getAttribute("data-variant") === "default" &&
          btn.getAttribute("aria-pressed") !== "true"
        ) {
          promptPrimaryBias.push({
            text: (btn.innerText || "").trim().slice(0, 40),
          });
        }
      }
    }
    return {
      label,
      lang: document.documentElement.lang,
      docOverflowX,
      clippedButtonsCount: clippedButtons.length,
      clippedButtons: clippedButtons.slice(0, 8),
      stretchedGhostButtonsCount: stretchedGhostButtons.length,
      stretchedGhostButtons: stretchedGhostButtons.slice(0, 8),
      promptPrimaryBiasCount: promptPrimaryBias.length,
      promptPrimaryBias: promptPrimaryBias.slice(0, 8),
    };
  }, label);
  return {
    ...domMetrics,
    clsTotal: steadyCls,
    loadCls: shiftSummary.loadCls,
    steadyCls,
    interactiveShifts: shiftSummary.interactiveShifts,
    loadShiftCount: shifts.filter((s) => s.phase === "load" && !s.afterInput).length,
    topShiftSources: shiftSummary.topSources.slice(0, 6),
  };
}

/** 将多张截图按 contact-sheet-review 规范合成带编号标签的总览 PNG。 */
export async function buildContactSheet(context, { filename, title, cols = 2, items }) {
  const page = await context.newPage({
    viewport: { width: cols * 660 + 48, height: 1000 },
    deviceScaleFactor: 1,
  });
  const cardsHtml = await Promise.all(
    items.map(async (item, idx) => {
      const b64 = (await readFile(item.path)).toString("base64");
      return `
        <div class="card">
          <div class="meta"><span class="idx">#${String(idx + 1).padStart(2, "0")}</span> ${item.caption}</div>
          <div class="img-wrap"><img src="data:image/png;base64,${b64}" /></div>
        </div>
      `;
    }),
  );
  await page.setContent(`<!doctype html><html><head><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #14161a; color: #e8eaed; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; padding: 20px; }
    h1 { font-size: 18px; font-weight: 600; margin-bottom: 14px; color: #fff; }
    .grid { display: grid; grid-template-columns: repeat(${cols}, 640px); gap: 16px; }
    .card { background: #1e2128; border: 1px solid #303642; border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
    .meta { padding: 8px 12px; font-size: 13px; font-weight: 500; background: #262a34; border-bottom: 1px solid #303642; color: #d6dce6; }
    .idx { display: inline-block; background: #3a83f7; color: #fff; padding: 1px 6px; border-radius: 4px; margin-right: 6px; font-family: ui-monospace, monospace; font-size: 12px; }
    .img-wrap { padding: 8px; background: #0f1115; display: flex; align-items: center; justify-content: center; }
    img { max-width: 100%; max-height: 440px; width: auto; height: auto; display: block; border: 1px solid #2b303a; }
  </style></head><body><h1>${title}</h1><div class="grid">${cardsHtml.join("")}</div></body></html>`);
  await page.waitForTimeout(150);
  const fullHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: cols * 660 + 48, height: Math.min(fullHeight + 20, 4800) });
  const outPath = join(outDir, filename);
  await page.screenshot({ path: outPath, fullPage: true });
  await page.close();
  return outPath;
}

const report = {
  outDir,
  throttle: throttlePreset,
  recordVideo,
  layoutAudit: [],
  motionProbe: [],
  consoleErrors: [],
  sheets: [],
  videos: [],
};
const context = await browser.newContext();

try {
  const views = [
    {
      id: "content-light-wide",
      route: "?content-system",
      dark: false,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Content System | Light 1280 14px",
    },
    {
      id: "content-dark-wide",
      route: "?content-system",
      dark: true,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Content System | Dark 1280 14px",
    },
    {
      id: "settings-light-wide",
      route: "?settings-exercise",
      dark: false,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Settings | Light 1280 14px",
    },
    {
      id: "settings-dark-wide",
      route: "?settings-exercise",
      dark: true,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Settings | Dark 1280 14px",
    },
    {
      id: "settings-light-narrow18",
      route: "?settings-exercise",
      dark: false,
      width: 420,
      height: 800,
      fontSize: 18,
      caption: "Settings | Light 420 18px",
    },
    {
      id: "settings-dark-narrow18",
      route: "?settings-exercise",
      dark: true,
      width: 420,
      height: 800,
      fontSize: 18,
      caption: "Settings | Dark 420 18px",
    },
    {
      id: "settings-en-light-wide",
      route: "?settings-exercise",
      dark: false,
      width: 1280,
      height: 800,
      fontSize: 14,
      locale: "en",
      caption: "Settings (en) | Light 1280 14px",
    },
    {
      id: "settings-en-dark-wide",
      route: "?settings-exercise",
      dark: true,
      width: 1280,
      height: 800,
      fontSize: 14,
      locale: "en",
      caption: "Settings (en) | Dark 1280 14px",
    },
    {
      id: "content-en-light-390",
      route: "?content-system",
      dark: false,
      width: 390,
      height: 844,
      fontSize: 14,
      locale: "en",
      caption: "Content (en) | Light 390px",
    },
    {
      id: "settings-en-dark-390",
      route: "?settings-exercise",
      dark: true,
      width: 390,
      height: 844,
      fontSize: 14,
      locale: "en",
      caption: "Settings (en) | Dark 390px",
    },
    {
      id: "bots-cards-light-wide",
      route: "?bots-cards",
      dark: false,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Bots Cards | Light 1280 14px",
    },
    {
      id: "bots-cards-dark-wide",
      route: "?bots-cards",
      dark: true,
      width: 1280,
      height: 800,
      fontSize: 14,
      caption: "Bots Cards | Dark 1280 14px",
    },
    {
      id: "bots-cards-dark-narrow18",
      route: "?bots-cards",
      dark: true,
      width: 420,
      height: 800,
      fontSize: 18,
      caption: "Bots Cards | Dark 420 18px",
    },
    {
      id: "bots-cards-light-390",
      route: "?bots-cards",
      dark: false,
      width: 390,
      height: 844,
      fontSize: 14,
      caption: "Bots Cards | Light 390px",
    },
  ];

  const captured = [];
  for (const item of views) {
    const { page, errors, close } = await openRoute(browser, item.route, item);
    if (errors.length) report.consoleErrors.push({ id: item.id, errors });
    const metrics = await measureLayout(page, item.id);
    if (item.route === "?content-system") {
      metrics.taskActions = {};
      for (const label of ["审批预览", "提问预览"]) {
        const root = page.locator(`section[aria-label="${label}"]`);
        metrics.taskActions[label] = await root.evaluate(measureTaskActions);
      }
    }
    const path = join(outDir, `${item.id}.png`);
    await page.screenshot({ path });
    const video = await close();
    if (video) {
      metrics.video = video;
      report.videos.push(video);
    }
    report.layoutAudit.push(metrics);
    captured.push({ ...item, path });
  }

  // 动效与 reduced-motion 运行时采样
  for (const reducedMotion of [false, true]) {
    const { page, close } = await openRoute(browser, "?ui-library", {
      id: reducedMotion ? "motion-reduced" : "motion-normal",
      dark: false,
      width: 1280,
      height: 800,
    });
    if (reducedMotion) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(() => {
        document.documentElement.dataset.reducedMotion = "true";
      });
    }
    await page.evaluate(() => {
      window.__animEvents = [];
    });
    const trigger = page.locator("button[aria-haspopup='menu']").first();
    if (await trigger.count()) await trigger.click();
    await page.waitForTimeout(30);
    const anims = await page.evaluate(() =>
      document.getAnimations().map((a) => ({
        name: a.animationName || a.transitionProperty || "web-anim",
        duration: a.effect?.getTiming?.().duration,
      })),
    );
    await page.waitForTimeout(220);
    const events = await page.evaluate(() => window.__animEvents);
    report.motionProbe.push({
      id: reducedMotion ? "menu-reduced" : "menu-normal",
      reducedMotion,
      anims,
      events,
    });
    const video = await close();
    if (video) report.videos.push(video);
  }

  if (recordVideo) {
    const manifest = writeVideoManifest(
      videoDir,
      { recordings: report.videos.map((file) => join(outDir, file)) },
      flagValue("--run-id") ?? undefined,
    );
    await analyzeVideo(manifest, outDir, flagValue);
  }

  const sheetPath = await buildContactSheet(context, {
    filename: "contact-sheet-overview.png",
    title: "UI Audit Overview — Light/Dark · zh-CN/en · Wide(1280)/Narrow(420px 18px, 390px)",
    cols: 2,
    items: captured,
  });
  report.sheets.push(sheetPath);

  await writeFile(join(outDir, "ui-audit-report.json"), JSON.stringify(report, null, 2));
  const maxOverflowX = Math.max(0, ...report.layoutAudit.map((r) => r.docOverflowX));
  const maxCls = Math.max(0, ...report.layoutAudit.map((r) => r.clsTotal));
  const maxLoadCls = Math.max(0, ...report.layoutAudit.map((r) => r.loadCls ?? 0));
  const interactiveShiftTotal = report.layoutAudit.reduce(
    (sum, r) => sum + (r.interactiveShifts || 0),
    0,
  );
  const stretchedGhostTotal = report.layoutAudit.reduce(
    (sum, r) => sum + (r.stretchedGhostButtonsCount || 0),
    0,
  );
  const promptPrimaryBiasTotal = report.layoutAudit.reduce(
    (sum, r) => sum + (r.promptPrimaryBiasCount || 0),
    0,
  );
  const reducedMotionAnims = report.motionProbe.find((m) => m.reducedMotion)?.anims.length ?? 0;
  const overflowFree = maxOverflowX === 0;
  const layoutStable = maxCls === 0;
  const reducedMotionRespected = reducedMotionAnims === 0;
  const ghostButtonsGrounded = stretchedGhostTotal === 0;
  const promptOptionsUnbiased = promptPrimaryBiasTotal === 0;
  const taskActions = report.layoutAudit.flatMap((r) => Object.values(r.taskActions ?? {}));
  const taskActionsCoherent = taskActions.length > 0 && taskActions.every((area) => area.coherent);
  const contactSheetCaptured = report.sheets.length > 0 && report.consoleErrors.length === 0;
  const allPassed =
    overflowFree &&
    layoutStable &&
    reducedMotionRespected &&
    ghostButtonsGrounded &&
    promptOptionsUnbiased &&
    taskActionsCoherent &&
    contactSheetCaptured;
  const businessReport = {
    schemaVersion: 1,
    journeyId: "ui-visual-audit",
    identity: process.env.AREAL_VERIFICATION_IDENTITY
      ? JSON.parse(process.env.AREAL_VERIFICATION_IDENTITY)
      : {},
    status: allPassed ? "passed" : "failed",
    facts: [
      {
        id: "overflowFree",
        status: overflowFree ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "layoutStable",
        status: layoutStable ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "reducedMotionRespected",
        status: reducedMotionRespected ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "ghostButtonsGrounded",
        status: ghostButtonsGrounded ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "promptOptionsUnbiased",
        status: promptOptionsUnbiased ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "taskActionsCoherent",
        status: taskActionsCoherent ? "passed" : "failed",
        evidence: ["ui-audit-report.json"],
      },
      {
        id: "contactSheetCaptured",
        status: contactSheetCaptured ? "passed" : "failed",
        evidence: ["contact-sheet-overview.png", "ui-audit-report.json"],
      },
    ],
    firstFailure: allPassed
      ? null
      : !overflowFree
        ? "overflowFree"
        : !layoutStable
          ? "layoutStable"
          : !reducedMotionRespected
            ? "reducedMotionRespected"
            : !ghostButtonsGrounded
              ? "ghostButtonsGrounded"
              : !promptOptionsUnbiased
                ? "promptOptionsUnbiased"
                : !taskActionsCoherent
                  ? "taskActionsCoherent"
                  : "contactSheetCaptured",
    reached: [
      ...(overflowFree ? ["overflowFree"] : []),
      ...(layoutStable ? ["layoutStable"] : []),
      ...(reducedMotionRespected ? ["reducedMotionRespected"] : []),
      ...(ghostButtonsGrounded ? ["ghostButtonsGrounded"] : []),
      ...(promptOptionsUnbiased ? ["promptOptionsUnbiased"] : []),
      ...(taskActionsCoherent ? ["taskActionsCoherent"] : []),
      ...(contactSheetCaptured ? ["contactSheetCaptured"] : []),
    ],
    unreached: [
      ...(!overflowFree ? ["overflowFree"] : []),
      ...(!layoutStable ? ["layoutStable"] : []),
      ...(!reducedMotionRespected ? ["reducedMotionRespected"] : []),
      ...(!ghostButtonsGrounded ? ["ghostButtonsGrounded"] : []),
      ...(!promptOptionsUnbiased ? ["promptOptionsUnbiased"] : []),
      ...(!taskActionsCoherent ? ["taskActionsCoherent"] : []),
      ...(!contactSheetCaptured ? ["contactSheetCaptured"] : []),
    ],
    cleanup: { status: "passed", evidence: ["ui-audit-report.json"] },
    scope:
      "Design System multi-view browser audit (Light/Dark, zh-CN/en, 1280/420@18px/390, including Bots cards) + stretched ghost & prompt bias + reduced-motion probe; macOS packaged vibrancy and mobile not run",
  };
  await writeFile(
    journeyReportPath ?? join(outDir, "report.json"),
    JSON.stringify(businessReport, null, 2),
  );
  console.log(
    JSON.stringify({
      passed: allPassed,
      outDir,
      views: report.layoutAudit.length,
      maxOverflowX,
      maxCls,
      maxLoadCls,
      interactiveShiftTotal,
      stretchedGhostTotal,
      promptPrimaryBiasTotal,
      taskActions,
      reducedMotionAnims,
      sheets: report.sheets,
      videos: report.videos,
    }),
  );
  if (!allPassed) process.exitCode = 1;
} finally {
  await context.close().catch(() => {});
  await browser.close();
  server.close();
  if (recordVideo) await rm(videoTmpDir, { recursive: true, force: true }).catch(() => {});
}
