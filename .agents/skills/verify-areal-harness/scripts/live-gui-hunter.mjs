#!/usr/bin/env node
/**
 * 活态探索式 GUI 巡检器（Always-On Oracle + 盲审截图采集）
 *
 * 复用 verify-env.mjs 的隔离真实 Host+Core+Runtime+Web Workbench 与 ux-checks.mjs / core-observation.mjs，
 * 在 P0 路径之外自动巡检高风险活态界面：
 * 1. 每步常驻 Oracle：ux-checks、pageerror/console.error/React warning、HTTP>=400、
 *    活态水平溢出/浮层越界/控件裁切/交互重叠/空标签按钮，以及按视图执行的 axe-core 无障碍扫描。
 * 2. 覆盖配对页、首页、Worktree/模型菜单、设置全部页签（含窄屏）、草稿保护、定时任务与编辑器、
 *    插件中心、审批+双队列（宽/窄屏）、超长无空格文本、Side Chat（含 960px 窄屏可见性与命中测试）、
 *    真实 UI 切换浅色主题，以及 Core 主/侧 Thread 权威对账。
 * 3. 输出结构化 JSON 报告与中性命名截图集（blind-screens/），可直接喂给零上下文失忆盲审子代理。
 *
 * 用法：
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/live-gui-hunter.mjs \
 *     [--name <runId>] [--evidence <dir>] [--session <existing-session.json>] [--strict] [--record-video]
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const VERIFY_ENV = join(dirname(SCRIPT_PATH), "verify-env.mjs");
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../../../..");
const GUI_ROOT = join(REPO_ROOT, "clients/gui");

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function runVerifyEnv(args) {
  return execFileSync(process.execPath, [VERIFY_ENV, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const runId = flags.name ?? `hunt-${Date.now().toString(36)}`;
  const outDir = resolve(flags.evidence ?? flags.out ?? join("/tmp", `areal-gui-hunter-${runId}`));
  const blindDir = join(outDir, "blind-screens");
  const evidencePacksDir = join(outDir, "evidence-packs");
  const strict = Boolean(flags.strict);
  const skipBuildCheck = Boolean(flags["skip-build-check"]);
  await mkdir(blindDir, { recursive: true });
  await mkdir(evidencePacksDir, { recursive: true });

  let ownsSession = false;
  let sessionPath = flags.session ? resolve(flags.session) : null;
  let session = null;
  let doctor = null;

  if (!sessionPath) {
    ownsSession = true;
    session = JSON.parse(
      runVerifyEnv(["launch", "--mode", "web", "--name", runId, "--evidence", outDir]),
    );
    sessionPath = session.sessionFile;
    try {
      doctor = JSON.parse(
        runVerifyEnv([
          "doctor",
          "--session",
          sessionPath,
          ...(skipBuildCheck ? ["--skip-build-check"] : []),
        ]),
      );
    } catch (doctorErr) {
      runVerifyEnv(["cleanup", "--session", sessionPath]);
      throw doctorErr;
    }
    if (!doctor.passed) {
      runVerifyEnv(["cleanup", "--session", sessionPath]);
      throw new Error(`verify-env doctor failed: ${JSON.stringify(doctor.errors)}`);
    }
  } else {
    session = JSON.parse(await readFile(sessionPath, "utf8"));
  }

  const { inspectPage, recordToasts } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/ux-checks.mjs")).href
  );
  const guiRequire = createRequire(join(GUI_ROOT, "package.json"));
  const appRequire = createRequire(join(GUI_ROOT, "app/package.json"));
  const { chromium } = appRequire("playwright-core");
  const { default: AxeBuilder } = guiRequire("@axe-core/playwright");

  const report = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    surface: "web-workbench (headless GuiSourceSession + real Host/Core/Runtime)",
    notVerified: ["desktop-shell", "mobile-remote", "packaged-app", "real-provider"],
    origin: session.origin,
    hostId: session.hostId,
    outDir,
    blindDir,
    evidencePacksDir,
    doctor,
    steps: [],
    findings: [],
    runtimeErrors: {
      pageErrors: [],
      consoleErrors: [],
      reactWarnings: [],
      httpErrors: [],
    },
    axeScans: [],
    coreReconciliations: [],
    modelLogSummary: null,
    blindScreens: [],
    evidencePacks: [],
    cleanup: null,
  };

  let blindIndex = 0;
  let packIndex = 0;
  let beforeSeq = 0;
  let currentStep = "init";
  let currentTheme = "dark";
  const lastRuntimeCounts = {
    pageErrors: 0,
    consoleErrors: 0,
    reactWarnings: 0,
    httpErrors: 0,
  };

  const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;
  const browser = await chromium.launch({
    ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
    headless: true,
    args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
  });

  const recordVideo = flags["record-video"] === true;
  const context = await browser.newContext({
    ...(recordVideo ? { recordVideo: { dir: evidencePacksDir, size: { width: 1440, height: 900 } } } : {}),
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    colorScheme: "dark",
  });
  await context.addInitScript(recordToasts);
  const origin = performance.now();
  const page = await context.newPage();
  const recording = recordVideo ? page.video() : null;
  const beforeTimes = new Map();
  page.setDefaultTimeout(20_000);

  page.on("pageerror", (err) => {
    report.runtimeErrors.pageErrors.push({
      step: currentStep,
      message: err.message,
      stack: err.stack?.slice(0, 400),
    });
  });
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error") {
      report.runtimeErrors.consoleErrors.push({ step: currentStep, text: text.slice(0, 500) });
    } else if (
      msg.type() === "warning" &&
      /(Each child in a list|Warning:|hydration|Cannot update a component|maximum update depth|unmounted component|aria-)/i.test(
        text,
      )
    ) {
      report.runtimeErrors.reactWarnings.push({ step: currentStep, text: text.slice(0, 500) });
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().includes("favicon.ico")) {
      report.runtimeErrors.httpErrors.push({
        step: currentStep,
        status: res.status(),
        url: res.url().replace(session.origin, "<origin>"),
      });
    }
  });

  function addFinding(finding) {
    report.findings.push({
      id: `LIVE-${String(report.findings.length + 1).padStart(3, "0")}`,
      step: currentStep,
      ...finding,
    });
  }

  /** Always-On 活态布局、裁切、越界与控件重叠探针 */
  async function measureLiveLayout(stepName) {
    return await page.evaluate((step) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const docOverflowX = Math.max(0, document.documentElement.scrollWidth - vw);
      const clippedControls = [];
      const offscreenControls = [];
      const overlappingSiblings = [];
      const emptyLabelControls = [];

      const isVisible = (el) => {
        const style = getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity) === 0
        ) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const isClippedByScrollableAncestor = (el) => {
        let p = el.parentElement;
        while (p && p !== document.body) {
          const s = getComputedStyle(p);
          if (/(auto|scroll)/.test(s.overflowX) || /(auto|scroll)/.test(s.overflowY)) {
            const pr = p.getBoundingClientRect();
            const er = el.getBoundingClientRect();
            if (
              er.bottom <= pr.top ||
              er.top >= pr.bottom ||
              er.right <= pr.left ||
              er.left >= pr.right
            ) {
              return true;
            }
          }
          p = p.parentElement;
        }
        return false;
      };

      const selectors =
        'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="radio"], input, select';
      const nodes = [...document.querySelectorAll(selectors)].filter(isVisible);
      for (const el of nodes) {
        if (isClippedByScrollableAncestor(el)) continue;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const text = (el.textContent || "").trim().replace(/\s+/g, " ");
        const ariaLabel =
          el.getAttribute("aria-label") ||
          el.getAttribute("aria-labelledby") ||
          el.getAttribute("title") ||
          "";
        const desc = `${el.tagName.toLowerCase()}[${(ariaLabel || text || el.className || "").toString().slice(0, 40)}]`;

        if (el.tagName === "BUTTON" && !text && !ariaLabel && !el.querySelector("img[alt]")) {
          emptyLabelControls.push({
            desc,
            rect: {
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
            },
          });
        }
        if (r.right > vw + 2 || r.left < -2) {
          offscreenControls.push({
            desc,
            left: Math.round(r.left),
            right: Math.round(r.right),
            viewportWidth: vw,
          });
        }
        const hasEllipsis = style.textOverflow === "ellipsis";
        if (
          text.length > 0 &&
          !hasEllipsis &&
          el.scrollWidth > el.clientWidth + 4 &&
          style.overflowX === "hidden"
        ) {
          clippedControls.push({
            desc,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            text: text.slice(0, 60),
          });
        }
      }

      const clippedPopups = [];
      for (const pop of document.querySelectorAll(
        '[role="dialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]',
      )) {
        if (!isVisible(pop)) continue;
        const r = pop.getBoundingClientRect();
        if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
          clippedPopups.push({
            role: pop.getAttribute("role") || pop.getAttribute("data-slot"),
            label: pop.getAttribute("aria-label") || (pop.textContent || "").trim().slice(0, 40),
            rect: {
              left: Math.round(r.left),
              top: Math.round(r.top),
              right: Math.round(r.right),
              bottom: Math.round(r.bottom),
            },
            viewport: { vw, vh },
          });
        }
      }

      // 忽略显式标记 aria-hidden="true" 的指针辅助浮标（如标签右侧预留 padding 内的关闭图标），
      // 专注捕捉真正互相踩踏的交互控件。
      const parentGroups = new Map();
      for (const el of nodes) {
        if (isClippedByScrollableAncestor(el)) continue;
        if (el.getAttribute("aria-hidden") === "true") continue;
        const p = el.parentElement;
        if (!p) continue;
        if (!parentGroups.has(p)) parentGroups.set(p, []);
        parentGroups.get(p).push(el);
      }
      for (const group of parentGroups.values()) {
        if (group.length < 2 || group.length > 20) continue;
        for (let i = 0; i < group.length; i += 1) {
          const a = group[i].getBoundingClientRect();
          for (let j = i + 1; j < group.length; j += 1) {
            const b = group[j].getBoundingClientRect();
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 4 && oy > 4) {
              overlappingSiblings.push({
                a: (group[i].getAttribute("aria-label") || group[i].textContent || "")
                  .trim()
                  .slice(0, 30),
                b: (group[j].getAttribute("aria-label") || group[j].textContent || "")
                  .trim()
                  .slice(0, 30),
                overlap: { x: Math.round(ox), y: Math.round(oy) },
              });
            }
          }
        }
      }

      return {
        step,
        viewport: { vw, vh },
        docOverflowX,
        clippedControls: clippedControls.slice(0, 10),
        offscreenControls: offscreenControls.slice(0, 10),
        clippedPopups: clippedPopups.slice(0, 10),
        overlappingSiblings: overlappingSiblings.slice(0, 10),
        emptyLabelControls: emptyLabelControls.slice(0, 10),
      };
    }, stepName);
  }

  /** 采集动作前快照，用于构造 Before/After 状态差分证据包 */
  async function snapBefore(slot) {
    beforeSeq += 1;
    const slug = slot.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 32);
    const file = join(evidencePacksDir, `before-${String(beforeSeq).padStart(2, "0")}-${slug}.png`);
    if (recordVideo) beforeTimes.set(file, performance.now());
    await page.screenshot({ path: file });
    return file;
  }

  /** 按视口坐标安全裁剪局部高分辨 ROI（不滚动页面，保留周围遮挡与溢出像素） */
  async function captureRoiCrops(packId, roiSpecs = []) {
    const rois = [];
    const vp = page.viewportSize() ?? { width: 1440, height: 900 };
    for (const spec of roiSpecs) {
      const padding = spec.padding ?? 12;
      const box = await page
        .evaluate((selector) => {
          const candidates = [...document.querySelectorAll(selector)];
          for (const el of candidates) {
            const style = getComputedStyle(el);
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              parseFloat(style.opacity) === 0
            ) {
              continue;
            }
            const r = el.getBoundingClientRect();
            if (r.width >= 20 && r.height >= 20) {
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }
          }
          return null;
        }, spec.selector)
        .catch(() => null);
      if (!box) continue;
      const x = Math.max(0, Math.floor(box.x - padding));
      const y = Math.max(0, Math.floor(box.y - padding));
      const right = Math.min(vp.width, Math.ceil(box.x + box.width + padding));
      const bottom = Math.min(vp.height, Math.ceil(box.y + box.height + padding));
      const width = right - x;
      const height = bottom - y;
      if (width < 24 || height < 24) continue;
      const roiPath = join(evidencePacksDir, `${packId}-roi-${spec.slot}.png`);
      await page.screenshot({ path: roiPath, clip: { x, y, width, height } }).catch(() => {});
      rois.push({
        slot: spec.slot,
        label: spec.label ?? spec.slot,
        file: roiPath,
        clip: { x, y, width, height },
      });
    }
    return rois;
  }

  /** 零 Token 客观 DOM/视口真相摘要（不暴露内部源码路径，供失忆 Oracle 交叉核对） */
  async function collectGroundTruthDigest() {
    return await page.evaluate(() => {
      const isVisible = (el) => {
        const style = getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity) === 0
        ) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const dialogs = [...document.querySelectorAll('[role="dialog"]')]
        .filter(isVisible)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            label: el.getAttribute("aria-label") || "",
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
          };
        });

      const headings = [...document.querySelectorAll('h1, h2, h3, h4, [role="heading"]')]
        .filter(isVisible)
        .map((el) => (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80))
        .filter(Boolean)
        .slice(0, 15);

      const alertsAndStatus = [
        ...document.querySelectorAll('[role="alert"], [role="status"], [aria-live]'),
      ]
        .filter(isVisible)
        .map((el) => (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 100))
        .filter(Boolean)
        .slice(0, 8);

      // 捕获可见滚动容器中存在明显被藏在视口之外的内容，便于交叉判断“内容被挤出”
      const scrollableAreas = [];
      for (const el of document.querySelectorAll("*")) {
        if (!isVisible(el)) continue;
        const style = getComputedStyle(el);
        if (!/(auto|scroll)/.test(style.overflowY)) continue;
        const hiddenPx = Math.round(el.scrollHeight - el.clientHeight);
        if (hiddenPx <= 24) continue;
        const r = el.getBoundingClientRect();
        scrollableAreas.push({
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          label: (el.getAttribute("aria-label") || "").slice(0, 40),
          clientHeight: Math.round(el.clientHeight),
          scrollHeight: Math.round(el.scrollHeight),
          hiddenPx,
          visibleRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        });
        if (scrollableAreas.length >= 8) break;
      }

      const turnNodes = [...document.querySelectorAll("[data-turn-status]")];
      const turnsByStatus = {};
      for (const t of turnNodes) {
        const s = t.getAttribute("data-turn-status") || "unknown";
        turnsByStatus[s] = (turnsByStatus[s] || 0) + 1;
      }

      const workbench = document.querySelector('[data-testid="areal-workbench"]');
      const sidePane = document.querySelector('[data-testid="side-chat-pane"]');
      const rootTheme =
        document.documentElement.getAttribute("data-theme") ||
        (document.documentElement.classList.contains("light") ? "light" : null) ||
        getComputedStyle(document.documentElement).colorScheme ||
        "unknown";

      return {
        rootTheme,
        dialogs,
        headings,
        alertsAndStatus,
        scrollableAreas,
        conversationDom: {
          hasActiveProject: Boolean(workbench?.getAttribute("data-project-id")),
          hasActiveThread: Boolean(workbench?.getAttribute("data-thread-id")),
          hasSidePaneVisible: Boolean(sidePane && isVisible(sidePane)),
          turnsByStatus,
          approvalCardsVisible: [
            ...document.querySelectorAll('.decision-card[data-interaction="approval"]'),
          ].filter(isVisible).length,
          queueRowsVisible: [...document.querySelectorAll(".composer-queue-row")].filter(isVisible)
            .length,
          runningIndicatorsVisible: [
            ...document.querySelectorAll('[role="img"][aria-label="运行中"]'),
          ].filter(isVisible).length,
        },
      };
    });
  }

  async function oracleStep(
    stepName,
    { locale = "zh-CN", axe = false, shot = true, blindGoal = null, pack = null } = {},
  ) {
    currentStep = stepName;
    const t0 = performance.now();
    const ux = await inspectPage(page, stepName, { locale });
    const layout = await measureLiveLayout(stepName);

    let shotFile = null;
    if (shot) {
      shotFile = `${stepName.replace(/[^a-zA-Z0-9_-]+/g, "_")}.png`;
      await page.screenshot({ path: join(outDir, shotFile) });
    }
    if (blindGoal) {
      blindIndex += 1;
      const blindFile = `screen-${String(blindIndex).padStart(2, "0")}.png`;
      const blindPath = join(blindDir, blindFile);
      await page.screenshot({ path: blindPath });
      report.blindScreens.push({
        file: blindPath,
        stepName,
        viewport: layout.viewport,
        blindGoal,
      });
    }

    const runtimeDelta = {
      newPageErrors: report.runtimeErrors.pageErrors.slice(lastRuntimeCounts.pageErrors),
      newConsoleErrors: report.runtimeErrors.consoleErrors.slice(lastRuntimeCounts.consoleErrors),
      newReactWarnings: report.runtimeErrors.reactWarnings.slice(lastRuntimeCounts.reactWarnings),
      newHttpErrors: report.runtimeErrors.httpErrors.slice(lastRuntimeCounts.httpErrors),
    };
    lastRuntimeCounts.pageErrors = report.runtimeErrors.pageErrors.length;
    lastRuntimeCounts.consoleErrors = report.runtimeErrors.consoleErrors.length;
    lastRuntimeCounts.reactWarnings = report.runtimeErrors.reactWarnings.length;
    lastRuntimeCounts.httpErrors = report.runtimeErrors.httpErrors.length;

    let axeSummary = null;
    if (axe) {
      const raw = await new AxeBuilder({ page }).analyze();
      const violations = (raw.violations ?? []).map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodeCount: v.nodes?.length ?? 0,
        samples: (v.nodes ?? []).slice(0, 2).map((n) => ({
          target: n.target?.join(" "),
          html: n.html?.slice(0, 140),
          summary: n.failureSummary?.slice(0, 180),
        })),
      }));
      axeSummary = {
        step: stepName,
        total: violations.length,
        critical: violations.filter((v) => v.impact === "critical").length,
        serious: violations.filter((v) => v.impact === "serious").length,
        moderate: violations.filter((v) => v.impact === "moderate").length,
        violations,
      };
      report.axeScans.push(axeSummary);
    }

    // 构造标准 Action-Delta Evidence Pack（供失忆 Defect Oracle 判案）
    const effectivePack =
      pack ??
      (blindGoal
        ? {
            routeKey: stepName,
            goal: blindGoal,
            performed: `进入视图 ${stepName}`,
          }
        : null);
    const timing = {};
    if (effectivePack) {
      packIndex += 1;
      const packId = `EP-${String(packIndex).padStart(2, "0")}`;
      const afterPath = join(evidencePacksDir, `${packId}-after.png`);
      if (shotFile) {
        await copyFile(join(outDir, shotFile), afterPath);
      } else {
        await page.screenshot({ path: afterPath });
      }
      const rois = await captureRoiCrops(packId, effectivePack.roiSpecs ?? []);
      const digest = await collectGroundTruthDigest();
      report.evidencePacks.push({
        packId,
        routeKey: effectivePack.routeKey ?? stepName,
        stepName,
        viewport: { width: layout.viewport.vw, height: layout.viewport.vh },
        theme: currentTheme,
        action: {
          goal: effectivePack.goal ?? blindGoal ?? stepName,
          performed: effectivePack.performed ?? `执行步骤 ${stepName}`,
        },
        images: {
          before: effectivePack.before ?? null,
          after: afterPath,
          rois,
        },
        groundTruth: {
          digest,
          layout: {
            docOverflowX: layout.docOverflowX,
            clippedPopups: layout.clippedPopups,
            offscreenControls: layout.offscreenControls,
            clippedControls: layout.clippedControls,
            overlappingSiblings: layout.overlappingSiblings,
            emptyLabelControls: layout.emptyLabelControls,
          },
          uxProblems: ux.problems ?? [],
          runtimeDelta,
          axeSeriousOrCritical: axeSummary
            ? axeSummary.violations.filter((v) => v.impact === "critical" || v.impact === "serious")
            : null,
          extraTruth: effectivePack.extraTruth ?? null,
        },
      });
    }

    if (ux.problems?.length) {
      addFinding({
        category: "ux-honesty",
        severity: "P1",
        oracle: "ux-checks.inspectPage",
        detail: ux.problems,
        shot: shotFile,
      });
    }
    if (layout.docOverflowX > 1) {
      addFinding({
        category: "layout-overflow",
        severity: "P1",
        oracle: "live-layout",
        detail: `Document horizontal overflow ${layout.docOverflowX}px at ${layout.viewport.vw}x${layout.viewport.vh}`,
        shot: shotFile,
      });
    }
    if (layout.clippedPopups.length) {
      addFinding({
        category: "popup-clipped",
        severity: "P1",
        oracle: "live-layout",
        detail: layout.clippedPopups,
        shot: shotFile,
      });
    }
    if (layout.offscreenControls.length) {
      addFinding({
        category: "offscreen-controls",
        severity: "P1",
        oracle: "live-layout",
        detail: layout.offscreenControls,
        shot: shotFile,
      });
    }
    if (layout.clippedControls.length) {
      addFinding({
        category: "clipped-controls",
        severity: "P2",
        oracle: "live-layout",
        detail: layout.clippedControls,
        shot: shotFile,
      });
    }
    if (layout.overlappingSiblings.length) {
      addFinding({
        category: "overlapping-siblings",
        severity: "P1",
        oracle: "live-layout",
        detail: layout.overlappingSiblings,
        shot: shotFile,
      });
    }
    if (layout.emptyLabelControls.length) {
      addFinding({
        category: "a11y-unlabeled-button",
        severity: "P2",
        oracle: "live-layout",
        detail: layout.emptyLabelControls,
        shot: shotFile,
      });
    }
    if (axeSummary && (axeSummary.critical > 0 || axeSummary.serious > 0)) {
      addFinding({
        category: "a11y-axe",
        severity: axeSummary.critical > 0 ? "P0" : "P1",
        oracle: "axe-core",
        detail: axeSummary.violations.filter(
          (v) => v.impact === "critical" || v.impact === "serious",
        ),
        shot: shotFile,
      });
    }

    if (recordVideo) {
      timing.stepStartedOffsetSec = ((beforeTimes.get(effectivePack?.before) ?? t0) - origin) / 1000;
      timing.stepEndedOffsetSec = (performance.now() - origin) / 1000;
      if (effectivePack) Object.assign(report.evidencePacks.at(-1), timing);
    }
    report.steps.push({
      ...timing,
      step: stepName,
      durationMs: Math.round(performance.now() - t0),
      uxProblems: ux.problems?.length ?? 0,
      docOverflowX: layout.docOverflowX,
      clippedPopups: layout.clippedPopups.length,
      offscreenControls: layout.offscreenControls.length,
      clippedControls: layout.clippedControls.length,
      overlappingSiblings: layout.overlappingSiblings.length,
      emptyLabelControls: layout.emptyLabelControls.length,
      axeSeriousOrCritical: axeSummary ? axeSummary.critical + axeSummary.serious : null,
      shot: shotFile,
    });
    console.log(
      `[step] ${stepName} | ux=${ux.problems?.length ?? 0} overflow=${layout.docOverflowX} popClip=${layout.clippedPopups.length} offscreen=${layout.offscreenControls.length} overlap=${layout.overlappingSiblings.length} axeCS=${axeSummary ? axeSummary.critical + axeSummary.serious : "-"}`,
    );
  }

  try {
    // 1. 配对页
    currentStep = "01-pairing";
    await page.goto(`${session.origin}/`);
    const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
    await pending.waitFor({ timeout: 30_000 });
    await oracleStep("01-pairing-screen", {
      axe: true,
      blindGoal: "第一次在浏览器打开该应用并完成授权连接",
      pack: {
        routeKey: "pairing-screen",
        goal: "第一次在浏览器打开该应用并完成授权连接",
        performed: "打开应用首页，等待浏览器配对授权指引显示",
      },
    });

    const beforeHome = await snapBefore("pairing-approve");
    const requestId = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
    runVerifyEnv(["approve-web", "--session", sessionPath, requestId]);
    await page.getByText("检查批准状态").click();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(300);
    await oracleStep("02-home-empty-dark-1440", {
      axe: true,
      blindGoal: "刚进入应用主界面，想打开本地代码项目并开始一段 AI 对话",
      pack: {
        routeKey: "home-empty-dark",
        goal: "刚进入应用主界面，想打开本地代码项目并开始一段 AI 对话",
        performed: "完成配对授权并点击「检查批准状态」进入主工作台",
        before: beforeHome,
      },
    });

    // 2. 打开种子项目并创建草稿
    currentStep = "03-open-project";
    const categories = page.locator('button[aria-label="项目分类"]');
    if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
    const createBtn = page.locator('button[aria-label="在项目 demo 中新建对话"]');
    if (!(await createBtn.isVisible().catch(() => false))) {
      await page.locator('button[aria-label="打开项目"]').click();
      const choice = page.getByRole("menuitem").first();
      if (await choice.isVisible().catch(() => false)) await choice.click();
      const folder = page.getByRole("dialog").getByRole("textbox");
      await folder.fill(session.projectDir);
      await folder.press("Enter");
      await createBtn.waitFor({ timeout: 30_000 });
    }
    await page.waitForFunction(
      () => {
        const b = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
        return b instanceof HTMLButtonElement && !b.disabled;
      },
      { timeout: 30_000 },
    );
    await createBtn.click({ force: true });
    await page.getByTestId("areal-workbench").waitFor();
    await page.waitForTimeout(250);

    // 3. Worktree / 模型菜单弹层
    currentStep = "04-composer-popovers";
    const worktreeBtn = page.locator('button[aria-label="新会话工作区"]');
    if (await worktreeBtn.isVisible().catch(() => false)) {
      const beforeWorktree = await snapBefore("worktree-popover");
      await worktreeBtn.click();
      await page.waitForTimeout(250);
      await oracleStep("04a-worktree-popover-dark-1440", {
        axe: true,
        pack: {
          routeKey: "composer-worktree-popover",
          goal: "为新建会话选择本地目录或独立 Git Worktree 工作区",
          performed: "点击输入框下方的「新会话工作区」按钮打开浮层",
          before: beforeWorktree,
          roiSpecs: [
            {
              slot: "popover",
              label: "工作区选择弹层",
              selector: '[data-slot="popover-content"], [role="dialog"], [role="menu"]',
              padding: 16,
            },
          ],
        },
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
    }

    const beforeModelMenu = await snapBefore("model-menu");
    await page.getByRole("button", { name: /^选择模型/ }).click();
    await page.getByRole("radio", { name: "fixture", exact: true }).waitFor();
    await oracleStep("04b-model-menu-dark-1440", {
      axe: true,
      pack: {
        routeKey: "composer-model-menu",
        goal: "在输入框快捷切换本次对话使用的 AI 模型",
        performed: "点击「选择模型」按钮展开模型列表",
        before: beforeModelMenu,
        roiSpecs: [
          {
            slot: "menu",
            label: "模型选择菜单",
            selector: '[role="menu"], [role="listbox"], [data-slot="popover-content"]',
            padding: 16,
          },
        ],
      },
    });
    await page.getByRole("radio", { name: "fixture", exact: true }).click();
    await page.waitForTimeout(150);

    // 4. 草稿保护 + 全设置页签无障碍与布局扫描
    currentStep = "05-settings-and-draft-preservation";
    const input = page.getByTestId("chat-input").first();
    const draftMarker = "DRAFT_KEEP_ME_12345 保持草稿不丢失";
    await input.fill(draftMarker);

    const beforeSettings = await snapBefore("open-settings");
    await page.locator('button[aria-label*="设置"]').first().click();
    const settingsDialog = page.getByRole("dialog", { name: "设置" });
    await settingsDialog.waitFor({ timeout: 10_000 });
    await page.waitForTimeout(250);

    const navItems = settingsDialog.locator(".settings-navigation-item");
    const navCount = await navItems.count();
    for (let i = 0; i < navCount; i += 1) {
      const item = navItems.nth(i);
      const label = (await item.innerText()).trim().replace(/\s+/g, " ");
      const beforeTab = i === 0 ? beforeSettings : await snapBefore(`settings-tab-${i}`);
      await item.click();
      await page.waitForTimeout(250);
      // 确定性下沉探针 1（源自 ORC-001）：验证「使用情况」热力图在设置弹窗内不向右截断 11–12 月
      if (label.includes("使用情况")) {
        await page
          .locator('[role="dialog"] .usage-calendar')
          .waitFor({ timeout: 5000 })
          .catch(() => {});
        const heatmapCheck = await page.evaluate(() => {
          const scroll = document.querySelector('[role="dialog"] .usage-calendar-scroll');
          const calendar = document.querySelector('[role="dialog"] .usage-calendar');
          if (!scroll || !calendar) return { ok: false, reason: "missing-usage-calendar" };
          const sr = scroll.getBoundingClientRect();
          const cr = calendar.getBoundingClientRect();
          const overflowX = Math.round(scroll.scrollWidth - scroll.clientWidth);
          const months = [...calendar.querySelectorAll(".usage-month")]
            .map((el) => ({
              text: (el.textContent || "").trim(),
              right: Math.round(el.getBoundingClientRect().right),
            }))
            .filter((m) => m.text.length > 0);
          const clippedMonths = months.filter((m) => m.right > sr.right + 4);
          return {
            ok: overflowX <= 2 && cr.right <= sr.right + 4 && clippedMonths.length === 0,
            overflowX,
            scrollWidth: Math.round(scroll.scrollWidth),
            clientWidth: Math.round(scroll.clientWidth),
            monthCount: months.length,
            lastMonth: months.at(-1) ?? null,
            clippedMonths,
          };
        });
        if (!heatmapCheck.ok) {
          addFinding({
            category: "usage-heatmap-clipped",
            severity: "P1",
            oracle: "usage-heatmap-bounds",
            detail: heatmapCheck,
            shot: `05-settings-tab-${i}-${label.slice(0, 12)}.png`,
          });
        }
      }
      // 确定性下沉探针 2（源自 ORC-002）：验证「设置 → 插件」真实渲染在前景弹窗内且不切走背景主画布
      if (label === "插件") {
        await page
          .locator('[role="dialog"] .plugin-center-settings')
          .waitFor({ timeout: 5000 })
          .catch(() => {});
        const pluginsHostCheck = await page.evaluate(() => {
          const dialog = document.querySelector('[role="dialog"]');
          const inModal = dialog?.querySelector(".plugin-center-settings");
          const modalText = (dialog?.textContent || "").trim();
          const bgWorkspacePlugins = document.querySelector(".work-area .plugin-center-workspace");
          const inModalVisible = Boolean(
            inModal &&
              !inModal.hasAttribute("hidden") &&
              inModal.getBoundingClientRect().height > 100,
          );
          const bgHidden = !bgWorkspacePlugins || bgWorkspacePlugins.hasAttribute("hidden");
          const hasFallbackSelectTask = modalText.includes("请先选择任务");
          return {
            ok: inModalVisible && bgHidden && !hasFallbackSelectTask,
            inModalVisible,
            bgHidden,
            hasFallbackSelectTask,
          };
        });
        if (!pluginsHostCheck.ok) {
          addFinding({
            category: "settings-plugins-misrouted",
            severity: "P1",
            oracle: "settings-plugins-host",
            detail: pluginsHostCheck,
            shot: `05-settings-tab-${i}-${label.slice(0, 12)}.png`,
          });
        }
      }
      await oracleStep(`05-settings-tab-${i}-${label.slice(0, 12)}`, {
        axe: true,
        blindGoal: label.includes("模型")
          ? "在设置中查看并配置可用的 AI 模型与服务商"
          : label.includes("外观")
            ? "调整应用的主题颜色、字体大小或界面语言"
            : null,
        pack: {
          routeKey: `settings-tab-${i}`,
          goal: label.includes("模型")
            ? "在设置中查看并配置可用的 AI 模型与服务商"
            : label.includes("外观")
              ? "调整应用的主题颜色、字体大小或界面语言"
              : `在设置弹窗中查看与配置「${label}」页面内容`,
          performed: `在设置左侧导航点击「${label}」页签`,
          before: beforeTab,
          roiSpecs: [
            {
              slot: "dialog",
              label: `设置弹窗（${label}）`,
              selector: '[role="dialog"]',
              padding: 8,
            },
          ],
        },
      });
    }

    const beforeSettingsNarrow = await snapBefore("settings-narrow");
    await page.setViewportSize({ width: 900, height: 760 });
    await page.waitForTimeout(250);
    await oracleStep("05-settings-narrow-900x760", {
      axe: true,
      pack: {
        routeKey: "settings-narrow-900",
        goal: "在较窄窗口（900x760）下完整查看并操作设置页面",
        performed: "将窗口尺寸从 1440x900 缩窄至 900x760",
        before: beforeSettingsNarrow,
        roiSpecs: [
          {
            slot: "dialog",
            label: "窄屏设置弹窗",
            selector: '[role="dialog"]',
            padding: 8,
          },
        ],
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    await page.keyboard.press("Escape");
    const closedByEsc = await settingsDialog
      .waitFor({ state: "detached", timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (!closedByEsc) {
      addFinding({
        category: "keyboard-esc",
        severity: "P1",
        oracle: "keyboard-esc",
        detail: "Pressing Escape inside Settings modal did not close the Settings dialog",
      });
      await page.locator('button[aria-label="返回应用"]').click();
      await settingsDialog.waitFor({ state: "detached", timeout: 5000 });
    }
    const draftAfterSettings = await input
      .innerText()
      .catch(async () => await input.inputValue().catch(() => ""));
    if (!draftAfterSettings.includes("DRAFT_KEEP_ME_12345")) {
      addFinding({
        category: "state-drift",
        severity: "P1",
        oracle: "draft-preservation",
        detail: `Composer draft lost after opening/closing Settings. Got '${draftAfterSettings}'`,
      });
    }

    // 5. 定时任务（含编辑器）+ 插件中心
    currentStep = "06-rail-workspaces";
    const schedulesBtn = page.locator('button[aria-label="定时任务"]');
    if (await schedulesBtn.isVisible().catch(() => false)) {
      const beforeSchedules = await snapBefore("open-schedules");
      await schedulesBtn.click();
      await page.waitForTimeout(300);
      await oracleStep("06a-scheduled-tasks-dark-1440", {
        axe: true,
        blindGoal: "想查看已有定时任务或创建一个新的定时自动执行任务",
        pack: {
          routeKey: "scheduled-tasks",
          goal: "想查看已有定时任务或创建一个新的定时自动执行任务",
          performed: "点击左侧导航栏的「定时任务」入口",
          before: beforeSchedules,
        },
      });
      const newSchedBtn = page.locator('button[aria-label="新建定时任务"]').first();
      if (await newSchedBtn.isVisible().catch(() => false)) {
        const beforeSchedEditor = await snapBefore("open-sched-editor");
        await newSchedBtn.click();
        await page.waitForTimeout(300);
        await oracleStep("06a2-scheduled-task-editor-dark-1440", {
          axe: true,
          pack: {
            routeKey: "scheduled-task-editor",
            goal: "填写定时任务名称、执行周期与提示词并保存",
            performed: "点击「新建定时任务」打开任务编辑器",
            before: beforeSchedEditor,
            roiSpecs: [
              {
                slot: "editor",
                label: "定时任务编辑器",
                selector: '[role="dialog"], form',
                padding: 12,
              },
            ],
          },
        });
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
      }
    }

    const pluginsBtn = page.locator('button[aria-label="插件"]');
    if (await pluginsBtn.isVisible().catch(() => false)) {
      const beforePlugins = await snapBefore("open-plugins");
      await pluginsBtn.click();
      await page.waitForTimeout(300);
      await oracleStep("06b-plugins-dark-1440", {
        axe: true,
        blindGoal: "想查看当前已安装的插件/扩展或添加新能力",
        pack: {
          routeKey: "plugins",
          goal: "想查看当前已安装的插件/扩展或添加新能力",
          performed: "点击左侧导航栏的「插件」入口",
          before: beforePlugins,
        },
      });
    }

    // 回到首页新建对话
    await page.locator('button[aria-label="首页"]').first().click();
    await page.waitForTimeout(300);
    if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
    await createBtn.waitFor({ timeout: 20_000 });
    await createBtn.click({ force: true });
    await page.getByTestId("chat-input").first().waitFor();

    // 6. 审批 + 双队列叠加 + 窄屏检查
    currentStep = "07-approval-double-queue";
    await input.fill("给 src/math.ts 加一个 clamp 函数");
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 30_000 });
    await input.press("Enter");

    const approval = page.locator('.decision-card[data-interaction="approval"]');
    await approval.waitFor({ timeout: 45_000 });
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");

    await input.fill("顺便把 README 也更新");
    await input.press("Enter");
    await page.locator(".composer-queue-row").first().waitFor({ timeout: 15_000 });
    await input.fill("[direct] 第三条排队测试消息：验证双队列展示与滚动");
    await input.press("Enter");
    await page.locator(".composer-queue-row").nth(1).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(250);
    await oracleStep("07a-approval-double-queue-dark-1440", {
      axe: true,
      blindGoal:
        "AI 正在请求执行工具权限，同时我刚才又追加了两条排队消息，判断当前系统状态与下一步该点哪里",
      pack: {
        routeKey: "approval-double-queue-wide",
        goal: "AI 正在请求执行工具权限，同时用户追加了两条排队消息，确认审批卡、排队列表与输入框清晰无错位",
        performed: "发送代码修改请求触发工具权限审批卡，随后在等待审批期间连续追加 2 条排队消息",
        roiSpecs: [
          {
            slot: "approval",
            label: "权限审批卡片",
            selector: '.decision-card[data-interaction="approval"]',
            padding: 16,
          },
          {
            slot: "queue",
            label: "底部排队与输入区",
            selector: ".composer-queue",
            padding: 20,
          },
        ],
      },
    });

    const beforeQueueNarrow = await snapBefore("approval-queue-narrow");
    await page.setViewportSize({ width: 860, height: 720 });
    await page.waitForTimeout(250);
    await oracleStep("07b-approval-double-queue-narrow-860", {
      axe: false,
      pack: {
        routeKey: "approval-double-queue-narrow",
        goal: "在 860x720 窄屏下同时展示权限审批卡与 2 条排队消息，无遮挡与溢出",
        performed: "将窗口尺寸缩窄至 860x720",
        before: beforeQueueNarrow,
        roiSpecs: [
          {
            slot: "approval",
            label: "窄屏权限审批卡片",
            selector: '.decision-card[data-interaction="approval"]',
            padding: 12,
          },
          {
            slot: "queue",
            label: "窄屏底部排队区",
            selector: ".composer-queue",
            padding: 16,
          },
        ],
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });

    const beforeResolveQueue = await snapBefore("resolve-approval-queue");
    await approval.getByRole("button", { name: /允许/ }).first().click();
    await page.getByText("已添加 clamp").first().waitFor({ timeout: 45_000 });
    const queuedApproval = page
      .getByTestId("chat-view")
      .locator('.decision-card[data-interaction="approval"]');
    await queuedApproval.waitFor({ timeout: 30_000 });
    await queuedApproval.getByRole("button", { name: /拒绝/ }).first().click();
    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const turns = document.querySelectorAll('[data-turn-status="completed"]');
        return !running && turns.length >= 3;
      },
      { timeout: 60_000 },
    );
    await oracleStep("07c-after-3-turns-settled", {
      axe: false,
      pack: {
        routeKey: "turns-settled-after-queue",
        goal: "批准第 1 轮工具执行、拒绝第 2 轮工具执行后，全部 3 轮对话正常收敛且不再显示运行中或残留排队",
        performed: "点击允许第 1 个审批、拒绝第 2 个审批并等待第 3 条排队消息执行完成",
        before: beforeResolveQueue,
      },
    });

    // 7. 超长无空格文本压力测试
    currentStep = "08-long-unbroken-text-stress";
    await input.fill(`[direct] ${"SuperLongUnbrokenIdentifierWithoutSpaces_".repeat(6)}EndToken`);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await input.press("Enter");
    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const turns = document.querySelectorAll('[data-turn-status="completed"]');
        return !running && turns.length >= 4;
      },
      { timeout: 45_000 },
    );
    await oracleStep("08a-long-unbroken-text-1440", {
      axe: false,
      pack: {
        routeKey: "long-unbroken-text",
        goal: "发送超长无空格标识符后，消息气泡正确折行，不撑破对话列宽或出现横向滚动条",
        performed: "发送包含 240+ 字符连续无空格 token 的消息并等待回复完成",
        roiSpecs: [
          {
            slot: "latest-turn",
            label: "超长文本最新轮次",
            selector: '[data-turn-status="completed"][data-latest-turn="true"]',
            padding: 12,
          },
        ],
      },
    });

    // 8. Side Chat + 960px 窄屏可见性与命中测试（回归防护：P0 单栏面板被 .work-surface 遮死）
    currentStep = "09-side-chat";
    const beforeSideChat = await snapBefore("open-side-chat");
    await input.fill("/side");
    const sideOption = page.getByRole("option", { name: /\/side/ }).first();
    await sideOption.waitFor({ timeout: 10_000 });
    await sideOption.click();
    const sidePane = page.getByTestId("side-chat-pane");
    await sidePane.waitFor({ timeout: 15_000 });
    const sideThreadId = await sidePane.getAttribute("data-thread-id");
    await page.waitForTimeout(250);
    await oracleStep("09a-side-chat-open-dark-1440", {
      axe: true,
      blindGoal: "刚打开了右侧的辅助对话栏（Side Chat），判断主对话与侧边对话的边界以及如何使用它",
      pack: {
        routeKey: "side-chat-open-wide",
        goal: "刚打开右侧的辅助对话栏（Side Chat），主对话与侧边对话边界清晰、可直接输入",
        performed: "在主输入框输入 /side 并选中命令打开 Side Chat 侧栏",
        before: beforeSideChat,
        roiSpecs: [
          {
            slot: "side-pane",
            label: "右侧 Side Chat 面板",
            selector: '[data-testid="side-chat-pane"]',
            padding: 8,
          },
        ],
      },
    });

    await page.getByTestId("side-chat-input").fill("准备一处侧边审查改动");
    await page.getByTestId("side-chat-send").click();
    const sideApproval = sidePane.locator('.decision-card[data-interaction="approval"]');
    if (
      await sideApproval
        .waitFor({ timeout: 15_000 })
        .then(() => true)
        .catch(() => false)
    ) {
      await sideApproval.getByRole("button", { name: /允许/ }).first().click();
    }
    await sidePane
      .locator('[data-turn-status="completed"][data-latest-turn="true"]')
      .filter({ hasText: "准备一处侧边审查改动" })
      .waitFor({ timeout: 45_000 });
    await oracleStep("09b-side-chat-settled-dark-1440", {
      axe: false,
      pack: {
        routeKey: "side-chat-settled-wide",
        goal: "在右侧 Side Chat 完成一次带工具审批的独立对话，不影响主对话内容",
        performed: "在 Side Chat 发送消息、批准工具调用并等待回答完成",
        roiSpecs: [
          {
            slot: "side-pane",
            label: "完成态 Side Chat 面板",
            selector: '[data-testid="side-chat-pane"]',
            padding: 8,
          },
        ],
      },
    });

    // 960px 窄屏单栏面板态：验证 Side Chat 真实可见、未被不透明 .work-surface 遮挡且可命中
    const beforeSideNarrow = await snapBefore("side-chat-narrow-960");
    await page.setViewportSize({ width: 960, height: 760 });
    await page.waitForTimeout(300);
    const narrowVisibility = await page.evaluate(() => {
      const pane = document.querySelector('[data-testid="side-chat-pane"]');
      const surface = document.querySelector(".work-surface");
      const sideInput = document.querySelector('[data-testid="side-chat-input"]');
      if (!pane || !surface || !sideInput) return { ok: false, reason: "missing-elements" };
      const pr = pane.getBoundingClientRect();
      const ir = sideInput.getBoundingClientRect();
      const centerHit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2);
      const inputHit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2);
      const surfaceBg = getComputedStyle(surface).backgroundColor;
      const transparent =
        surfaceBg === "transparent" ||
        surfaceBg === "rgba(0, 0, 0, 0)" ||
        surfaceBg.endsWith(", 0)");
      return {
        ok:
          transparent &&
          Boolean(centerHit && pane.contains(centerHit)) &&
          Boolean(inputHit && pane.contains(inputHit)),
        surfaceBg,
        centerHitInPane: Boolean(centerHit && pane.contains(centerHit)),
        inputHitInPane: Boolean(inputHit && pane.contains(inputHit)),
        centerHitTag: centerHit ? `${centerHit.tagName}.${String(centerHit.className).slice(0, 40)}` : null,
      };
    });
    if (!narrowVisibility.ok) {
      addFinding({
        category: "panel-occluded",
        severity: "P0",
        oracle: "narrow-side-panel-hittest",
        detail: narrowVisibility,
        shot: "09c-side-chat-narrow-960x760.png",
      });
    }
    await oracleStep("09c-side-chat-narrow-960x760", {
      axe: true,
      blindGoal: "在较窄的 960px 窗口里同时查看主对话和右侧 Side Chat，检查布局、可见性与可读性",
      pack: {
        routeKey: "side-chat-narrow-960",
        goal: "在较窄的 960px 窗口里查看 Side Chat，确认面板真实可见、可点击且不被遮罩遮挡",
        performed: "在打开 Side Chat 状态下将窗口缩窄至 960x760",
        before: beforeSideNarrow,
        roiSpecs: [
          {
            slot: "side-pane",
            label: "960px 窄屏 Side Chat 面板",
            selector: '[data-testid="side-chat-pane"]',
            padding: 8,
          },
        ],
        extraTruth: { narrowVisibility },
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });

    // 9. 通过真实 Settings UI 切换浅色主题并巡检
    currentStep = "10-real-light-theme";
    const beforeLightSwitch = await snapBefore("switch-light-theme");
    await page.locator('button[aria-label*="设置"]').first().click();
    await settingsDialog.waitFor({ timeout: 10_000 });
    await settingsDialog.locator(".settings-navigation-item", { hasText: "外观" }).click();
    await page.waitForTimeout(200);
    const lightRadio = settingsDialog.getByRole("radio", { name: /浅色/ }).first();
    if (await lightRadio.isVisible().catch(() => false)) {
      await lightRadio.click();
      currentTheme = "light";
      await page.waitForTimeout(250);
    }
    await page.keyboard.press("Escape");
    await settingsDialog.waitFor({ state: "detached", timeout: 5000 }).catch(async () => {
      await page.locator('button[aria-label="返回应用"]').click();
    });
    await page.waitForTimeout(300);
    // 确定性下沉探针 3（源自 EP-30）：关闭设置弹窗回焦后，左下角「设置」Tooltip 不应滞留可见
    const lingeringTooltip = await page.evaluate(() => {
      const tips = [...document.querySelectorAll('[role="tooltip"]')].filter((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity) > 0 && r.width > 0 && r.height > 0;
      });
      return tips.map((el) => (el.textContent || "").trim());
    });
    if (lingeringTooltip.length > 0) {
      addFinding({
        category: "lingering-tooltip-after-modal-close",
        severity: "P2",
        oracle: "settings-close-tooltip",
        detail: { lingeringTooltip },
        shot: "10-live-workbench-light-1440.png",
      });
    }
    await oracleStep("10-live-workbench-light-1440", {
      axe: true,
      pack: {
        routeKey: "workbench-light-1440",
        goal: "切换到浅色主题后，主对话与右侧 Side Chat 的文字、代码、气泡与边框全部正确适配浅色对比度，无残留暗色块",
        performed: "进入「设置 → 外观」选择「浅色」主题并关闭设置弹窗",
        before: beforeLightSwitch,
        roiSpecs: [
          {
            slot: "side-pane",
            label: "浅色主题 Side Chat",
            selector: '[data-testid="side-chat-pane"]',
            padding: 8,
          },
        ],
      },
    });

    // 10. Core 主/侧 Thread 权威对账
    currentStep = "11-core-reconciliation";
    if (threadId) {
      const coreMain = JSON.parse(
        runVerifyEnv([
          "core-thread",
          "--session",
          sessionPath,
          "--thread",
          threadId,
          "--out",
          join(outDir, "core-main-thread.json"),
        ]),
      );
      const turns = coreMain.thread?.turns ?? coreMain.turns ?? [];
      report.coreReconciliations.push({
        role: "main",
        threadId,
        turnCount: turns.length,
        statuses: turns.map((t) => t.status),
      });
      if (turns.length < 4 || turns.some((t) => t.status !== "completed")) {
        addFinding({
          category: "core-state-mismatch",
          severity: "P0",
          oracle: "core-thread",
          detail: { threadId, turnCount: turns.length, statuses: turns.map((t) => t.status) },
        });
      }
    }
    if (sideThreadId) {
      const coreSide = JSON.parse(
        runVerifyEnv([
          "core-thread",
          "--session",
          sessionPath,
          "--thread",
          sideThreadId,
          "--out",
          join(outDir, "core-side-thread.json"),
        ]),
      );
      const turns = coreSide.thread?.turns ?? coreSide.turns ?? [];
      report.coreReconciliations.push({
        role: "side",
        threadId: sideThreadId,
        turnCount: turns.length,
        statuses: turns.map((t) => t.status),
      });
      if (turns.length < 1 || turns.some((t) => t.status !== "completed")) {
        addFinding({
          category: "core-state-mismatch",
          severity: "P0",
          oracle: "core-thread",
          detail: { sideThreadId, turnCount: turns.length, statuses: turns.map((t) => t.status) },
        });
      }
    }
    try {
      const rawModelLog = JSON.parse(runVerifyEnv(["model-log", "--session", sessionPath]));
      const entries = Array.isArray(rawModelLog)
        ? rawModelLog
        : Array.isArray(rawModelLog.requests)
          ? rawModelLog.requests
          : [];
      report.modelLogSummary = {
        requestCount: entries.length,
        modelsUsed: [...new Set(entries.map((e) => e?.model).filter(Boolean))],
      };
    } catch {
      report.modelLogSummary = null;
    }
  } catch (err) {
    addFinding({
      category: "hunter-crash",
      severity: "P0",
      oracle: "runtime-exception",
      detail: { message: err.message, stack: err.stack?.slice(0, 600) },
    });
    await page.screenshot({ path: join(outDir, "crash-state.png") }).catch(() => {});
  } finally {
    try {
      if (recordVideo) await finalizeRecording(context, recording, report, evidencePacksDir);
    } catch (error) {
      if (recordVideo) {
        report.notVerified.push("video-recording");
        addFinding({ category: "recording", severity: "P1", oracle: "video", detail: error.message });
      }
    }
    await browser.close().catch(() => {});
    if (ownsSession && sessionPath) {
      try {
        report.cleanup = JSON.parse(runVerifyEnv(["cleanup", "--session", sessionPath]));
      } catch (cleanupErr) {
        report.cleanup = { passed: false, error: cleanupErr.message };
      }
    }
    report.finishedAt = new Date().toISOString();
    const p0Count = report.findings.filter((f) => f.severity === "P0").length;
    const p1Count = report.findings.filter((f) => f.severity === "P1").length;
    report.summary = {
      stepsRun: report.steps.length,
      totalFindings: report.findings.length,
      p0: p0Count,
      p1: p1Count,
      pageErrors: report.runtimeErrors.pageErrors.length,
      consoleErrors: report.runtimeErrors.consoleErrors.length,
      reactWarnings: report.runtimeErrors.reactWarnings.length,
      httpErrors: report.runtimeErrors.httpErrors.length,
      passed: p0Count === 0 && p1Count === 0 && report.runtimeErrors.pageErrors.length === 0,
    };
    await writeFile(join(outDir, "hunter-report.json"), JSON.stringify(report, null, 2));
    await writeFile(
      join(blindDir, "blind-review-manifest.json"),
      JSON.stringify(report.blindScreens, null, 2),
    );
    await writeFile(
      join(evidencePacksDir, "manifest.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          runId,
          surface: report.surface,
          notVerified: report.notVerified,
          startedAt: report.startedAt,
          finishedAt: report.finishedAt,
          authoritativeSummary: {
            coreReconciliations: report.coreReconciliations,
            modelLogSummary: report.modelLogSummary,
            deterministicFindingsCount: report.findings.length,
          },
          media: report.media,
          packs: report.evidencePacks,
        },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ ...report.summary, evidencePacks: report.evidencePacks.length }));
    if (strict && !report.summary.passed) {
      process.exitCode = 1;
    }
  }
}

// context.close 后再读取文件。只用解码器报告的实际 PTS，不能把步骤时钟当作视频帧时间。
export async function finalizeRecording(context, recording, report, dir) {
  await context.close();
  const { runId, evidencePacks: packs } = report;
  const path = await recording.path();
  const sizeBytes = (await stat(path)).size;
  if (!sizeBytes) throw new Error("Empty recording");
  const media = { runId, mediaId: "hunter", kind: "video", role: "implementation", path, sizeBytes };
  report.media = [media];
  const options = { encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024 };
  const probe = JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries",
    "format=duration:frame=best_effort_timestamp_time", "-of", "json", path,
  ], options));
  const durationSeconds = Number(probe.format.duration);
  if (!(durationSeconds > 0)) throw new Error("Missing recording duration");
  media.durationSeconds = durationSeconds;
  const times = probe.frames.map((frame) => Number(frame.best_effort_timestamp_time));
  const selected = new Map();
  for (const pack of packs) {
    const index = times.findIndex((time) => time >= pack.stepStartedOffsetSec);
    if (index < 0 || !(times[index + 1] > times[index] &&
        times[index + 1] <= Math.min(pack.stepEndedOffsetSec, durationSeconds))) continue;
    selected.set(pack, [index, index + 1]);
  }
  const indices = [...new Set([...selected.values()].flat())].sort((a, b) => a - b);
  if (indices.length) {
    const filter = indices.map((i) => `eq(n,${i})`).join("+");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", path, "-vf", `select='${filter}'`,
      "-fps_mode", "passthrough", join(dir, "frame-%06d.png")], options);
  }
  const frames = await Promise.all(indices.map(async (index, i) => {
    const file = join(dir, `frame-${String(i + 1).padStart(6, "0")}.png`);
    if (!(await stat(file)).size) throw new Error("Empty keyframe");
    return { file, timestamp: times[index], index };
  }));
  for (const [pack, pair] of selected) {
    const keyframes = frames.filter(({ index }) => pair.includes(index));
    pack.images.keyframes = keyframes;
    pack.temporalEvidence = {
      runId, packId: pack.packId, mediaId: media.mediaId, durationSeconds,
      actualFrameTimestamps: keyframes.map((frame) => frame.timestamp),
    };
  }
}

if (import.meta.main) await main();
