#!/usr/bin/env node
/**
 * 真实模型 GUI 场景验证器（支持本地慢流式夹具自测 + 真实外部模型供应商）
 *
 * 复用 verify-env.mjs 的隔离真实 Host+Core+Runtime+Web Workbench 与 ux-checks.mjs，
 * 验证真实模型场景下的核心不变量，并产出与 oracle-verdict.mjs 兼容的 Action-Delta Evidence Packs：
 *   1. multi-step-tool-approval：多步工具调用 + 权限审批（批准前磁盘零副作用、批准后真实落盘、Core 对账）
 *   2. slow-stream-concurrency：慢流式高熵并发交互（流式上滑不抢滚动条、流式中 Composer 排队、
 *      并发 Side Chat、刷新重载后与 Core 权威状态一致、宽表格/代码块/Mermaid 无横向溢出）
 *   3. credential-leak-check：若启用真实凭据环境变量，扫描全部证据文件确保密钥零泄漏。
 *
 * 用法：
 *   # 本地确定性慢流式自测（0 外部费用）
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/real-model-gui-scenarios.mjs \
 *     --name real-gui-fixture --evidence /tmp/areal-real-gui-fixture --strict
 *
 *   # 真实外部模型验证（凭据仅通过环境变量透传，绝不写入日志或报告）
 *   LIVE_API_KEY=... .agents/scripts/with-ci-env.sh \
 *     .agents/skills/verify-areal-harness/scripts/real-model-gui-scenarios.mjs \
 *     --model-mode live --live-config /abs/model.toml --live-api-key-env LIVE_API_KEY \
 *     --name real-gui-live --evidence /tmp/areal-real-gui-live --strict
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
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

/** 递归扫描证据目录中的文本/JSON 产物，确认真实凭据零泄漏 */
export async function scanDirectoryForSecretLeak(dir, secretValue) {
  if (!secretValue || secretValue.length < 8) {
    return { checked: false, leaked: false, filesScanned: 0, leakedFiles: [] };
  }
  const leakedFiles = [];
  let filesScanned = 0;
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(json|jsonl|md|txt|log|toml)$/i.test(entry.name)) {
        filesScanned += 1;
        const content = await readFile(full, "utf8").catch(() => "");
        if (content.includes(secretValue)) {
          leakedFiles.push(full);
        }
      }
    }
  }
  await walk(dir);
  return { checked: true, leaked: leakedFiles.length > 0, filesScanned, leakedFiles };
}

/** 根据模式构造 launch 参数与场景提示词，纯函数便于单测覆盖 */
export function buildScenarioPlan(flags) {
  const modelMode = flags["model-mode"] ?? (flags["live-config"] || flags["live-endpoint"] ? "live" : "fixture");
  if (!["fixture", "live"].includes(modelMode)) {
    throw new Error(`Unsupported --model-mode '${modelMode}' (expected 'fixture' or 'live')`);
  }
  const launchArgs = ["launch", "--mode", "web"];
  if (modelMode === "live") {
    if (!flags["live-config"] && !flags["live-endpoint"]) {
      throw new Error("--model-mode live requires --live-config <toml> or --live-endpoint <url> --live-model <id>");
    }
    if (flags["live-config"]) launchArgs.push("--live-config", resolve(flags["live-config"]));
    if (flags["live-endpoint"]) launchArgs.push("--live-endpoint", flags["live-endpoint"]);
    if (flags["live-model"]) launchArgs.push("--live-model", flags["live-model"]);
    if (flags["live-provider"]) launchArgs.push("--live-provider", flags["live-provider"]);
    if (flags["live-protocol"]) launchArgs.push("--live-protocol", flags["live-protocol"]);
    if (flags["live-api-key-env"]) launchArgs.push("--live-api-key-env", flags["live-api-key-env"]);
  }

  const prompts =
    modelMode === "live"
      ? {
          toolEdit:
            "请先读取 src/math.ts，然后在 src/math.ts 中新增并导出 clamp(value: number, min: number, max: number): number 函数（保留原有 add 函数），并确认文件已写入磁盘。",
          slowStream:
            "请写一份结构化的 TypeScript 工具函数设计说明（不要修改文件、不要调用工具），内容必须包含：1）不少于 3 段详细背景说明；2）一个 4 列 Markdown 对比表格；3）一段 15 行以上的 TypeScript 代码块；4）一个 mermaid flowchart LR 流程图；5）末尾附上总结句。",
          queuedFollowUp: "请用一句话总结上面设计说明的核心要点。",
          sideChatPrompt: "请用一句简短的话回复：侧边并发对话已独立完成。",
        }
      : {
          toolEdit: "[real-edit-clamp] 读取 src/math.ts 并添加 clamp 函数后验证磁盘变更",
          slowStream: "[slow-rich-stream] 生成含代码块、表格与 Mermaid 的长分析",
          queuedFollowUp: "[direct] 排队追问验证：确认慢流式排队顺序执行",
          sideChatPrompt: "[direct] 侧边并发独立对话验证",
        };

  return {
    modelMode,
    launchArgs,
    prompts,
    timeouts:
      modelMode === "live"
        ? { approvalMs: 90_000, settleMs: 180_000, streamStartMs: 45_000 }
        : { approvalMs: 45_000, settleMs: 60_000, streamStartMs: 20_000 },
  };
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const plan = buildScenarioPlan(flags);
  const runId = flags.name ?? `real-gui-${Date.now().toString(36)}`;
  const outDir = resolve(flags.evidence ?? join("/tmp", `areal-real-gui-${runId}`));
  const evidencePacksDir = join(outDir, "evidence-packs");
  const strict = Boolean(flags.strict);
  const skipBuildCheck = Boolean(flags["skip-build-check"]);
  await mkdir(evidencePacksDir, { recursive: true });

  let sessionPath = null;
  let session = null;
  let browser = null;

  const report = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    modelMode: plan.modelMode,
    surface: `web-workbench (${plan.modelMode === "live" ? "real external provider" : "local slow-stream fixture"} + real Host/Core/Runtime)`,
    notVerified: [
      "desktop-shell",
      "mobile-remote",
      "packaged-app",
      ...(plan.modelMode === "live" ? [] : ["real-provider"]),
    ],
    outDir,
    evidencePacksDir,
    doctor: null,
    scenarios: [],
    invariants: [],
    findings: [],
    runtimeErrors: {
      pageErrors: [],
      consoleErrors: [],
      reactWarnings: [],
      httpErrors: [],
    },
    coreReconciliations: [],
    credentialLeakCheck: null,
    evidencePacks: [],
    cleanup: null,
  };

  let currentStep = "init";
  let packSeq = 0;
  let beforeSeq = 0;
  const lastErrCounts = { page: 0, console: 0, react: 0, http: 0 };

  function recordInvariant(scenario, name, passed, detail = {}) {
    report.invariants.push({ scenario, name, passed, detail });
    if (!passed) {
      report.findings.push({
        id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
        scenario,
        severity: "P0",
        oracle: name,
        detail,
      });
    }
    console.log(`[invariant] ${scenario} :: ${name} -> ${passed ? "PASS" : "FAIL"}`);
  }

  try {
    session = JSON.parse(
      runVerifyEnv([...plan.launchArgs, "--name", runId, "--evidence", outDir]),
    );
    sessionPath = session.sessionFile;
    report.modelId = session.modelId;
    report.hostId = session.hostId;
    report.origin = session.origin;

    try {
      report.doctor = JSON.parse(
        runVerifyEnv([
          "doctor",
          "--session",
          sessionPath,
          ...(skipBuildCheck ? ["--skip-build-check"] : []),
        ]),
      );
    } catch (doctorErr) {
      throw new Error(`verify-env doctor failed: ${doctorErr.message}`);
    }
    if (!report.doctor.passed) {
      throw new Error(`verify-env doctor failed: ${JSON.stringify(report.doctor.errors)}`);
    }

    const { inspectPage, recordToasts } = await import(
      pathToFileURL(join(GUI_ROOT, "scripts/ux-checks.mjs")).href
    );
    const appRequire = createRequire(join(GUI_ROOT, "app/package.json"));
    const { chromium } = appRequire("playwright-core");

    const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;
    browser = await chromium.launch({
      ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
      headless: true,
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: "zh-CN",
      colorScheme: "dark",
    });
    await context.addInitScript(recordToasts);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);

    page.on("pageerror", (err) => {
      report.runtimeErrors.pageErrors.push({ step: currentStep, message: err.message });
    });
    page.on("console", (msg) => {
      const text = msg.text();
      if (msg.type() === "error" && !/404 \(Not Found\)/.test(text)) {
        report.runtimeErrors.consoleErrors.push({ step: currentStep, text: text.slice(0, 400) });
      } else if (
        msg.type() === "warning" &&
        /(Each child in a list|Warning:|hydration|Cannot update a component|maximum update depth)/i.test(text)
      ) {
        report.runtimeErrors.reactWarnings.push({ step: currentStep, text: text.slice(0, 400) });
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

    async function snapBefore(slug) {
      beforeSeq += 1;
      const p = join(evidencePacksDir, `before-${String(beforeSeq).padStart(2, "0")}-${slug}.png`);
      await page.screenshot({ path: p });
      return p;
    }

    async function captureEvidencePack({ routeKey, stepName, goal, performed, before = null, roiSpecs = [], extraTruth = null }) {
      packSeq += 1;
      const packId = `EP-${String(packSeq).padStart(2, "0")}`;
      const afterPath = join(evidencePacksDir, `${packId}-after.png`);
      await page.screenshot({ path: afterPath });
      const ux = await inspectPage(page, stepName, { locale: "zh-CN" });
      const vp = page.viewportSize() ?? { width: 1440, height: 900 };
      const rois = [];
      for (const spec of roiSpecs) {
        const padding = spec.padding ?? 12;
        const box = await page
          .evaluate((selector) => {
            const el = [...document.querySelectorAll(selector)].find((n) => {
              const s = getComputedStyle(n);
              const r = n.getBoundingClientRect();
              return s.display !== "none" && s.visibility !== "hidden" && r.width >= 20 && r.height >= 20;
            });
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }, spec.selector)
          .catch(() => null);
        if (!box) continue;
        const x = Math.max(0, Math.floor(box.x - padding));
        const y = Math.max(0, Math.floor(box.y - padding));
        const width = Math.min(vp.width, Math.ceil(box.x + box.width + padding)) - x;
        const height = Math.min(vp.height, Math.ceil(box.y + box.height + padding)) - y;
        if (width < 24 || height < 24) continue;
        const file = join(evidencePacksDir, `${packId}-roi-${spec.slot}.png`);
        await page.screenshot({ path: file, clip: { x, y, width, height } }).catch(() => {});
        rois.push({ slot: spec.slot, label: spec.label ?? spec.slot, file, clip: { x, y, width, height } });
      }
      const domTruth = await page.evaluate(() => {
        const vw = window.innerWidth;
        const docOverflowX = Math.max(0, document.documentElement.scrollWidth - vw);
        const turnNodes = [...document.querySelectorAll("[data-turn-status]")];
        const turnsByStatus = {};
        for (const t of turnNodes) {
          const st = t.getAttribute("data-turn-status") || "unknown";
          turnsByStatus[st] = (turnsByStatus[st] || 0) + 1;
        }
        return {
          docOverflowX,
          rootTheme: document.documentElement.getAttribute("data-theme") || "dark",
          conversationDom: {
            turnsByStatus,
            approvalCardsVisible: [...document.querySelectorAll('.decision-card[data-interaction="approval"]')].length,
            queueRowsVisible: [...document.querySelectorAll(".composer-queue-row")].length,
            runningIndicatorsVisible: [...document.querySelectorAll('[role="img"][aria-label="运行中"]')].length,
            hasSidePaneVisible: Boolean(document.querySelector('[data-testid="side-chat-pane"]')),
          },
        };
      });
      const runtimeDelta = {
        newPageErrors: report.runtimeErrors.pageErrors.slice(lastErrCounts.page),
        newConsoleErrors: report.runtimeErrors.consoleErrors.slice(lastErrCounts.console),
        newReactWarnings: report.runtimeErrors.reactWarnings.slice(lastErrCounts.react),
        newHttpErrors: report.runtimeErrors.httpErrors.slice(lastErrCounts.http),
      };
      lastErrCounts.page = report.runtimeErrors.pageErrors.length;
      lastErrCounts.console = report.runtimeErrors.consoleErrors.length;
      lastErrCounts.react = report.runtimeErrors.reactWarnings.length;
      lastErrCounts.http = report.runtimeErrors.httpErrors.length;

      if (ux.problems?.length) {
        report.findings.push({
          id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
          scenario: routeKey,
          severity: "P1",
          oracle: "ux-checks.inspectPage",
          detail: ux.problems,
        });
      }
      if (domTruth.docOverflowX > 1) {
        report.findings.push({
          id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
          scenario: routeKey,
          severity: "P1",
          oracle: "doc-overflow-x",
          detail: { docOverflowX: domTruth.docOverflowX },
        });
      }

      report.evidencePacks.push({
        packId,
        routeKey,
        stepName,
        viewport: { width: vp.width, height: vp.height },
        theme: "dark",
        action: { goal, performed },
        images: { before, after: afterPath, rois },
        groundTruth: {
          digest: {
            rootTheme: domTruth.rootTheme,
            conversationDom: domTruth.conversationDom,
          },
          layout: {
            docOverflowX: domTruth.docOverflowX,
            clippedPopups: [],
            offscreenControls: [],
            clippedControls: [],
            overlappingSiblings: [],
            emptyLabelControls: [],
          },
          uxProblems: ux.problems ?? [],
          runtimeDelta,
          axeSeriousOrCritical: null,
          extraTruth,
        },
      });
    }

    // 0. 浏览器配对并打开种子项目 demo
    currentStep = "00-pair-and-open-project";
    await page.goto(`${session.origin}/`);
    const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
    await pending.waitFor({ timeout: 30_000 });
    const requestId = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
    runVerifyEnv(["approve-web", "--session", sessionPath, requestId]);
    await page.getByText("检查批准状态").click();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 30_000 });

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

    // 选择目标模型（fixture 模式下显式选 fixture；live 模式下默认已加载配置模型）
    if (plan.modelMode === "fixture") {
      await page.getByRole("button", { name: /^选择模型/ }).click();
      await page.getByRole("radio", { name: "fixture", exact: true }).click();
      await page.waitForTimeout(150);
    }

    const input = page.getByTestId("chat-input").first();
    const mathFile = join(session.projectDir, "src/math.ts");

    // =========================================================================
    // 剧本 1：multi-step-tool-approval（多步工具 + 权限审批 + 磁盘与 Core 对账）
    // =========================================================================
    currentStep = "01-multi-step-tool-approval";
    const s1Start = performance.now();
    const beforeS1 = await snapBefore("s1-send-tool-edit");
    await input.fill(plan.prompts.toolEdit);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await input.press("Enter");

    const approvalLocator = page.locator('.decision-card[data-interaction="approval"]');
    const sawApproval = await approvalLocator
      .first()
      .waitFor({ timeout: plan.timeouts.approvalMs })
      .then(() => true)
      .catch(() => false);

    if (sawApproval) {
      const diskBeforeApprove = await readFile(mathFile, "utf8");
      recordInvariant(
        "multi-step-tool-approval",
        "no-disk-mutation-before-approval",
        !diskBeforeApprove.includes("clamp"),
        { mathFilePreview: diskBeforeApprove.slice(0, 120) },
      );
      await captureEvidencePack({
        routeKey: "real-model-approval-pending",
        stepName: "01a-approval-pending",
        goal: "模型请求执行修改代码的工具操作时，弹出清晰的权限审批卡且审批前不产生磁盘副作用",
        performed: "发送多步代码修改任务，等待工具权限审批卡出现",
        before: beforeS1,
        roiSpecs: [
          {
            slot: "approval",
            label: "权限审批卡",
            selector: '.decision-card[data-interaction="approval"]',
            padding: 16,
          },
        ],
        extraTruth: { diskHasClampBeforeApproval: diskBeforeApprove.includes("clamp") },
      });

      // 支持真实模型连续触发多次审批（最多 5 次）
      let approvalsHandled = 0;
      while (approvalsHandled < 5) {
        const visible = await approvalLocator.first().isVisible().catch(() => false);
        if (!visible) break;
        await approvalLocator.first().getByRole("button", { name: /允许/ }).first().click();
        approvalsHandled += 1;
        await page.waitForTimeout(400);
        const settled = await page.evaluate(() => {
          const running = document.querySelector('[role="img"][aria-label="运行中"]');
          const completed = document.querySelectorAll('[data-turn-status="completed"]').length;
          return !running && completed >= 1;
        });
        if (settled) break;
        await approvalLocator
          .first()
          .waitFor({ timeout: 4000 })
          .catch(() => {});
      }
      recordInvariant("multi-step-tool-approval", "approval-handled", approvalsHandled >= 1, {
        approvalsHandled,
      });
    } else if (plan.modelMode === "fixture") {
      recordInvariant("multi-step-tool-approval", "approval-card-appeared", false, {
        reason: "Fixture mode expected approval card before mutating src/math.ts",
      });
    }

    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const completed = document.querySelectorAll('[data-turn-status="completed"]').length;
        return !running && completed >= 1;
      },
      { timeout: plan.timeouts.settleMs },
    );

    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    const diskAfterApprove = await readFile(mathFile, "utf8");
    recordInvariant(
      "multi-step-tool-approval",
      "disk-mutated-with-clamp-after-approval",
      diskAfterApprove.includes("clamp"),
      { mathFilePreview: diskAfterApprove.slice(0, 200) },
    );

    const coreAfterS1 = JSON.parse(
      runVerifyEnv([
        "core-thread",
        "--session",
        sessionPath,
        "--thread",
        threadId,
        "--out",
        join(outDir, "core-thread-s1.json"),
      ]),
    );
    const s1Turns = coreAfterS1.thread?.turns ?? coreAfterS1.turns ?? [];
    recordInvariant(
      "multi-step-tool-approval",
      "core-thread-completed-s1",
      s1Turns.length >= 1 && s1Turns.every((t) => t.status === "completed"),
      { turnCount: s1Turns.length, statuses: s1Turns.map((t) => t.status) },
    );

    await captureEvidencePack({
      routeKey: "real-model-approval-settled",
      stepName: "01b-multi-step-settled",
      goal: "批准工具执行后，对话完整收敛、磁盘代码已更新、工具调用与最终答复渲染清晰无错乱",
      performed: "批准工具执行并等待该轮对话完全结束",
      roiSpecs: [
        {
          slot: "latest-turn",
          label: "多步工具完成态轮次",
          selector: '[data-turn-status="completed"][data-latest-turn="true"]',
          padding: 12,
        },
      ],
      extraTruth: {
        diskHasClampAfterApproval: diskAfterApprove.includes("clamp"),
        coreS1Turns: s1Turns.map((t) => t.status),
      },
    });
    report.scenarios.push({
      name: "multi-step-tool-approval",
      durationMs: Math.round(performance.now() - s1Start),
      sawApproval,
      threadId,
    });

    // =========================================================================
    // 剧本 2：slow-stream-concurrency（慢流式上滑不回弹 + 排队 + Side Chat + 刷新对账）
    // =========================================================================
    currentStep = "02-slow-stream-concurrency";
    const s2Start = performance.now();
    const beforeS2 = await snapBefore("s2-send-slow-stream");
    await input.fill(plan.prompts.slowStream);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await input.press("Enter");

    // 等待流式开始渲染出部分正文
    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const activeTurn = document.querySelector('[data-latest-turn="true"]');
        const textLen = (activeTurn?.textContent || "").length;
        return Boolean(running) && textLen > 40;
      },
      { timeout: plan.timeouts.streamStartMs },
    );

    // 等待流式开始并让对话滚动容器真实产生垂直溢出（最多等 8s），确保上滑保持测试真正命中
    await page
      .waitForFunction(
        () => {
          const chatView = document.querySelector('[data-testid="chat-view"]');
          if (!chatView) return false;
          const candidates = [chatView, ...chatView.querySelectorAll("*")];
          let p = chatView.parentElement;
          while (p && p !== document.body) {
            candidates.push(p);
            p = p.parentElement;
          }
          return candidates.some((el) => {
            const s = getComputedStyle(el);
            return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 60;
          });
        },
        { timeout: 8_000 },
      )
      .catch(() => {});

    // 2a. 上滑阅读历史：验证流式持续输出 1.1s 期间不被强行拉回底部
    const scrollHold = await page.evaluate(async () => {
      const chatView = document.querySelector('[data-testid="chat-view"]');
      if (!chatView) return { tested: false, reason: "no-chat-view" };
      const candidates = [chatView, ...chatView.querySelectorAll("*")];
      let p = chatView.parentElement;
      while (p && p !== document.body) {
        candidates.push(p);
        p = p.parentElement;
      }
      const scroller =
        candidates.find((el) => {
          const s = getComputedStyle(el);
          return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 60;
        }) ?? null;
      if (!scroller) {
        return { tested: false, reason: "not-overflowing-yet", height: chatView.clientHeight };
      }
      const beforeScrollTop = scroller.scrollTop;
      const targetTop = Math.max(0, Math.min(40, scroller.scrollHeight - scroller.clientHeight - 120));
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      const afterManualTop = scroller.scrollTop;
      await new Promise((r) => setTimeout(r, 1100));
      const laterTop = scroller.scrollTop;
      const laterMax = scroller.scrollHeight - scroller.clientHeight;
      const distFromBottom = Math.round(laterMax - laterTop);
      return {
        tested: true,
        beforeScrollTop: Math.round(beforeScrollTop),
        afterManualTop: Math.round(afterManualTop),
        laterTop: Math.round(laterTop),
        laterMax: Math.round(laterMax),
        distFromBottom,
        // 只要没有被强行吸附回底部（距底 > 24px），即满足用户阅读位置不被抢占
        heldPosition: distFromBottom > 24,
      };
    });

    if (scrollHold.tested) {
      recordInvariant(
        "slow-stream-concurrency",
        "scroll-hold-during-streaming",
        scrollHold.heldPosition,
        scrollHold,
      );
    }

    await captureEvidencePack({
      routeKey: "real-model-mid-stream-scroll",
      stepName: "02a-mid-stream-scroll-hold",
      goal: "在模型慢流式输出长文本、表格与代码期间，手动上滑阅读历史时视口保持稳定且渲染无错乱",
      performed: "发送长内容流式任务，在流式输出途中向上滚动消息列表并观察 1.1 秒",
      before: beforeS2,
      extraTruth: { scrollHold },
    });

    // 2b. 流式期间在 Composer 排队追加一条追问
    const beforeQueue = await snapBefore("s2-queue-during-stream");
    await input.fill(plan.prompts.queuedFollowUp);
    await input.press("Enter");
    const queuedRowVisible = await page
      .locator(".composer-queue-row")
      .first()
      .waitFor({ timeout: 4000 })
      .then(() => true)
      .catch(() => false);
    recordInvariant(
      "slow-stream-concurrency",
      "mid-stream-composer-queue-accepted",
      queuedRowVisible ||
        (await page.evaluate(() => document.querySelectorAll('[data-turn-status="completed"]').length >= 3)),
      { queuedRowVisible },
    );

    await captureEvidencePack({
      routeKey: "real-model-mid-stream-queue",
      stepName: "02b-mid-stream-queue",
      goal: "在流式输出途中通过输入框追加排队消息，排队条展示清晰且不阻塞或丢失草稿",
      performed: "在慢流式运行期间输入追问并回车加入排队",
      before: beforeQueue,
      roiSpecs: [
        {
          slot: "queue",
          label: "流式期间排队区",
          selector: ".composer-queue",
          padding: 16,
        },
      ],
      extraTruth: { queuedRowVisible },
    });

    // 2c. 并发打开 Side Chat 并完成独立一轮对话
    await input.fill("/side");
    const sideOption = page.getByRole("option", { name: /\/side/ }).first();
    await sideOption.waitFor({ timeout: 10_000 });
    await sideOption.click();
    const sidePane = page.getByTestId("side-chat-pane");
    await sidePane.waitFor({ timeout: 15_000 });
    const sideThreadId = await sidePane.getAttribute("data-thread-id");
    await page.getByTestId("side-chat-input").fill(plan.prompts.sideChatPrompt);
    await page.getByTestId("side-chat-send").click();

    // 等待主会话（含慢流式 + 排队追问 = 至少 3 轮完成）与侧边对话全部收敛
    await page.waitForFunction(
      () => {
        const running = document.querySelectorAll('[role="img"][aria-label="运行中"]').length;
        const mainCompleted = document.querySelectorAll(
          '[data-testid="chat-view"] [data-turn-status="completed"]',
        ).length;
        const sideCompleted = document.querySelectorAll(
          '[data-testid="side-chat-pane"] [data-turn-status="completed"]',
        ).length;
        return running === 0 && mainCompleted >= 3 && sideCompleted >= 1;
      },
      { timeout: plan.timeouts.settleMs },
    );

    // 2d. 刷新页面并核对 UI 与 Core 权威状态完全一致
    const beforeReload = await snapBefore("s2-before-reload");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("areal-workbench").waitFor({ timeout: 30_000 });
    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const completed = document.querySelectorAll(
          '[data-testid="chat-view"] [data-turn-status="completed"]',
        ).length;
        return !running && completed >= 3;
      },
      { timeout: 30_000 },
    );
    await page.waitForTimeout(1200);

    const coreMainFinal = JSON.parse(
      runVerifyEnv([
        "core-thread",
        "--session",
        sessionPath,
        "--thread",
        threadId,
        "--out",
        join(outDir, "core-main-final.json"),
      ]),
    );
    const mainTurns = coreMainFinal.thread?.turns ?? coreMainFinal.turns ?? [];
    report.coreReconciliations.push({
      role: "main",
      threadId,
      turnCount: mainTurns.length,
      statuses: mainTurns.map((t) => t.status),
    });
    recordInvariant(
      "slow-stream-concurrency",
      "post-reload-main-core-reconciled",
      mainTurns.length >= 3 && mainTurns.every((t) => t.status === "completed"),
      { threadId, turnCount: mainTurns.length, statuses: mainTurns.map((t) => t.status) },
    );

    if (sideThreadId) {
      const coreSideFinal = JSON.parse(
        runVerifyEnv([
          "core-thread",
          "--session",
          sessionPath,
          "--thread",
          sideThreadId,
          "--out",
          join(outDir, "core-side-final.json"),
        ]),
      );
      const sideTurns = coreSideFinal.thread?.turns ?? coreSideFinal.turns ?? [];
      report.coreReconciliations.push({
        role: "side",
        threadId: sideThreadId,
        turnCount: sideTurns.length,
        statuses: sideTurns.map((t) => t.status),
      });
      recordInvariant(
        "slow-stream-concurrency",
        "post-reload-side-core-reconciled",
        sideTurns.length >= 1 && sideTurns.every((t) => t.status === "completed"),
        { sideThreadId, turnCount: sideTurns.length, statuses: sideTurns.map((t) => t.status) },
      );
    }

    await captureEvidencePack({
      routeKey: "real-model-rich-post-reload",
      stepName: "02c-rich-markdown-post-reload",
      goal: "刷新页面后，长代码块、Markdown 表格、Mermaid 流程图与排队追问全部完整恢复且无横向溢出或残影",
      performed: "等待慢流式、排队追问与 Side Chat 全部完成后刷新页面并与 Core 对账",
      before: beforeReload,
      roiSpecs: [
        {
          slot: "chat-view",
          label: "刷新恢复后的富文本对话区",
          selector: '[data-testid="chat-view"]',
          padding: 8,
        },
      ],
      extraTruth: {
        coreReconciliations: report.coreReconciliations,
      },
    });

    report.scenarios.push({
      name: "slow-stream-concurrency",
      durationMs: Math.round(performance.now() - s2Start),
      scrollHold,
      queuedRowVisible,
      sideThreadId,
    });
  } catch (err) {
    report.findings.push({
      id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
      scenario: currentStep,
      severity: "P0",
      oracle: "runtime-exception",
      detail: { message: err.message, stack: err.stack?.slice(0, 600) },
    });
  } finally {
    await browser?.close().catch(() => {});
    if (sessionPath) {
      try {
        report.cleanup = JSON.parse(runVerifyEnv(["cleanup", "--session", sessionPath]));
      } catch (cleanupErr) {
        report.cleanup = { passed: false, error: cleanupErr.message };
      }
    }
    report.finishedAt = new Date().toISOString();

    const secretValue = session?.liveApiKeyEnvName ? process.env[session.liveApiKeyEnvName] : null;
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
            modelMode: report.modelMode,
            modelId: report.modelId ?? null,
            coreReconciliations: report.coreReconciliations,
            invariantsPassed: report.invariants.filter((i) => i.passed).length,
            invariantsTotal: report.invariants.length,
          },
          packs: report.evidencePacks,
        },
        null,
        2,
      ),
    );

    const leakCheck = await scanDirectoryForSecretLeak(outDir, secretValue);
    report.credentialLeakCheck = leakCheck;
    if (leakCheck.leaked) {
      report.findings.push({
        id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
        scenario: "security",
        severity: "P0",
        oracle: "credential-leak-scan",
        detail: { leakedFiles: leakCheck.leakedFiles },
      });
    }

    const failedInvariants = report.invariants.filter((i) => !i.passed).length;
    report.summary = {
      modelMode: report.modelMode,
      modelId: report.modelId ?? null,
      scenariosRun: report.scenarios.length,
      invariantsTotal: report.invariants.length,
      invariantsPassed: report.invariants.length - failedInvariants,
      invariantsFailed: failedInvariants,
      totalFindings: report.findings.length,
      pageErrors: report.runtimeErrors.pageErrors.length,
      evidencePacks: report.evidencePacks.length,
      credentialLeaked: leakCheck.leaked,
      passed:
        failedInvariants === 0 &&
        report.findings.length === 0 &&
        report.runtimeErrors.pageErrors.length === 0 &&
        !leakCheck.leaked,
    };

    await writeFile(join(outDir, "real-model-gui-report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report.summary));
    if (strict && !report.summary.passed) {
      process.exitCode = 1;
    }
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await main();
}
