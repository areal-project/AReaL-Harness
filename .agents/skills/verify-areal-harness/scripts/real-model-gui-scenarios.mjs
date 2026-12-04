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
import { access, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** 解析 --scenarios 参数（默认 1,2,3,4），支持按需运行子集 */
export function parseScenarioSelection(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === true) {
    return [1, 2, 3, 4];
  }
  const items = String(raw)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n));
  const unique = [...new Set(items)].filter((n) => n >= 1 && n <= 4).sort((a, b) => a - b);
  if (unique.length === 0 || unique.length !== new Set(String(raw).split(",").map((s) => s.trim()).filter(Boolean)).size) {
    throw new Error(`Invalid --scenarios '${raw}' (expected comma-separated numbers in 1..4)`);
  }
  return unique;
}

/** 根据模式构造 launch 参数与场景提示词，纯函数便于单测覆盖 */
export function buildScenarioPlan(flags) {
  const modelMode = flags["model-mode"] ?? (flags["live-config"] || flags["live-endpoint"] ? "live" : "fixture");
  if (!["fixture", "live"].includes(modelMode)) {
    throw new Error(`Unsupported --model-mode '${modelMode}' (expected 'fixture' or 'live')`);
  }
  const scenarios = parseScenarioSelection(flags.scenarios);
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
          cmdReject: (targetPath) =>
            `请直接调用命令行工具执行 node -e "require('fs').writeFileSync(${JSON.stringify(targetPath)}, 'rejected-marker-value\\n')"（申请写入外部临时路径权限）。如果用户拒绝了该权限审批，请直接说明操作已被拒绝，不要尝试绕过或改写其他路径。`,
          cmdApprove: (targetPath) =>
            `请直接调用命令行工具执行 node -e "require('fs').writeFileSync(${JSON.stringify(targetPath)}, 'approved-marker-value\\n')"（申请写入外部临时路径权限），执行完成后用一句话汇报结果。`,
          pauseTarget:
            "请详细列出 18 条前端工程化与渲染性能优化实践（不要调用任何工具），每条包含标题、原理与具体示例，总字数不少于 1500 字。",
          resumeAfterPause: "暂停验证完成，请不要调用工具，直接回复：已恢复继续对话。",
        }
      : {
          toolEdit: "[real-edit-clamp] 读取 src/math.ts 并添加 clamp 函数后验证磁盘变更",
          slowStream: "[slow-rich-stream] 生成含代码块、表格与 Mermaid 的长分析",
          queuedFollowUp: "[direct] 排队追问验证：确认慢流式排队顺序执行",
          sideChatPrompt: "[direct] 侧边并发独立对话验证",
          cmdReject: () => "[real-cmd-reject] 触发受限命令审批并验证拒绝行为",
          cmdApprove: () => "[real-cmd-approve] 触发受限命令审批并验证允许落盘",
          pauseTarget: "[slow-rich-stream] 生成可中途暂停的长流式输出",
          resumeAfterPause: "[direct] 暂停后恢复续发验证",
        };

  return {
    modelMode,
    scenarios,
    launchArgs,
    prompts,
    timeouts:
      modelMode === "live"
        ? { approvalMs: 90_000, settleMs: 180_000, streamStartMs: 60_000 }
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
  let page = null;
  let activeThreadId = null;
  const externalTempFiles = [];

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
    page = await context.newPage();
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
      undefined,
      { timeout: 30_000 },
    );
    await createBtn.click({ force: true });
    await page.getByTestId("areal-workbench").waitFor();

    // 在新隔离会话里显式选中目标模型（fixture 与 live 模式统一走真实模型选择器）
    const targetModelId = session.modelId || "fixture";
    await page.getByRole("button", { name: /^选择模型/ }).click();
    const targetRadio = page.getByRole("radio", { name: targetModelId, exact: true });
    if (await targetRadio.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false)) {
      await targetRadio.click();
    } else {
      await page.getByRole("radio").first().click();
    }
    await page.waitForTimeout(200);

    const input = page.getByTestId("chat-input").first();
    const mathFile = join(session.projectDir, "src/math.ts");
    async function resolveThreadId() {
      const id = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
      if (id) activeThreadId = id;
      return activeThreadId;
    }

    // =========================================================================
    // 剧本 1：multi-step-tool-approval（多步工具 + 权限审批 + 磁盘与 Core 对账）
    // =========================================================================
    if (plan.scenarios.includes(1)) {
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

      // 支持真实模型在整轮执行期间连续触发多次审批（最多 6 次，直至本轮完成）
      let approvalsHandled = 0;
      const settleDeadline = Date.now() + plan.timeouts.settleMs;
      while (Date.now() < settleDeadline) {
        const visible = await approvalLocator.first().isVisible().catch(() => false);
        if (visible && approvalsHandled < 6) {
          await approvalLocator.first().getByRole("button", { name: /允许/ }).first().click();
          approvalsHandled += 1;
          await page.waitForTimeout(400);
          continue;
        }
        const settled = await page.evaluate(() => {
          const running = document.querySelector('[role="img"][aria-label="运行中"]');
          const completed = document.querySelectorAll('[data-turn-status="completed"]').length;
          return !running && completed >= 1;
        });
        if (settled) break;
        await page.waitForTimeout(500);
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
      undefined,
      { timeout: plan.timeouts.settleMs },
    );

    const threadId = await resolveThreadId();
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
    }

    // =========================================================================
    // 剧本 2：slow-stream-concurrency（慢流式上滑不回弹 + 排队 + Side Chat + 刷新对账）
    // =========================================================================
    if (plan.scenarios.includes(2)) {
    currentStep = "02-slow-stream-concurrency";
    const s2Start = performance.now();
    const turnsBeforeS2 = await page.evaluate(
      () => document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length,
    );
    const expectedMainAfterS2 = turnsBeforeS2 + 2;
    const beforeS2 = await snapBefore("s2-send-slow-stream");
    await input.fill(plan.prompts.slowStream);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await input.press("Enter");

    // 等待流式开始渲染出部分助手正文（排除用户消息气泡，确保真正命中流式正文输出）
    await page.waitForFunction(
      () => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const activeTurn = document.querySelector('[data-latest-turn="true"]');
        const assistantText = [...(activeTurn?.querySelectorAll(".assistant-message") ?? [])]
          .map((el) => el.textContent || "")
          .join("");
        return Boolean(running) && assistantText.trim().length > 40;
      },
      undefined,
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
        undefined,
        { timeout: 8_000 },
      )
      .catch(() => {});

    // 2a. 真实鼠标滚轮上滑阅读历史（触发 CONV-READ-01 真实用户意图信号，而非直接赋 scrollTop）：
    // 验证流式持续输出 1.1s 期间不被强行拉回底部。
    const scrollerMeta = await page.evaluate(() => {
      const chatView = document.querySelector('[data-testid="chat-view"]');
      if (!chatView) return null;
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
      if (!scroller) return null;
      const r = scroller.getBoundingClientRect();
      return {
        cx: Math.round(r.left + r.width / 2),
        cy: Math.round(r.top + r.height / 2),
        beforeScrollTop: Math.round(scroller.scrollTop),
        beforeMax: Math.round(scroller.scrollHeight - scroller.clientHeight),
      };
    });

    let scrollHold = { tested: false, reason: "not-overflowing-yet" };
    if (scrollerMeta) {
      await page.mouse.move(scrollerMeta.cx, scrollerMeta.cy);
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(150);
      const afterManual = await page.evaluate(() => {
        const chatView = document.querySelector('[data-testid="chat-view"]');
        if (!chatView) return null;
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
        return scroller ? Math.round(scroller.scrollTop) : null;
      });
      await page.waitForTimeout(1100);
      scrollHold = await page.evaluate(
        ({ beforeScrollTop, beforeMax, afterManualTop }) => {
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
          if (!scroller) return { tested: false, reason: "scroller-vanished" };
          const laterTop = Math.round(scroller.scrollTop);
          const laterMax = Math.round(scroller.scrollHeight - scroller.clientHeight);
          const distFromBottom = Math.round(laterMax - laterTop);
          return {
            tested: true,
            inputMethod: "mouse.wheel(-600)",
            beforeScrollTop,
            beforeMax,
            afterManualTop,
            laterTop,
            laterMax,
            distFromBottom,
            heldPosition: distFromBottom > 24,
          };
        },
        {
          beforeScrollTop: scrollerMeta.beforeScrollTop,
          beforeMax: scrollerMeta.beforeMax,
          afterManualTop: afterManual,
        },
      );
    }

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
        (await page.evaluate(
          (minCompleted) =>
            document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
            minCompleted,
          expectedMainAfterS2,
        )),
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

    // 等待主会话（含慢流式 + 排队追问）与侧边对话全部收敛
    await page.waitForFunction(
      (minMainCompleted) => {
        const running = document.querySelectorAll('[role="img"][aria-label="运行中"]').length;
        const mainCompleted = document.querySelectorAll(
          '[data-testid="chat-view"] [data-turn-status="completed"]',
        ).length;
        const sideCompleted = document.querySelectorAll(
          '[data-testid="side-chat-pane"] [data-turn-status="completed"]',
        ).length;
        return running === 0 && mainCompleted >= minMainCompleted && sideCompleted >= 1;
      },
      expectedMainAfterS2,
      { timeout: plan.timeouts.settleMs },
    );

    // 验证收起右侧面板时，顶部面板开关显示已有侧边聊天角标提示（Defect #3 回归探针）
    let sideIndicatorState = { tested: false, indicatorVisible: false, indicatorCount: 0 };
    const panelToggleBtn = page.locator('button[aria-label="展开侧边面板"]').first();
    if (sideThreadId && (await panelToggleBtn.isVisible().catch(() => false))) {
      await panelToggleBtn.click();
      await page.waitForTimeout(250);
      sideIndicatorState = await page.evaluate(() => {
        const pane = document.querySelector('[data-testid="side-chat-pane"]');
        const paneRect = pane?.getBoundingClientRect();
        const paneStyle = pane ? getComputedStyle(pane) : null;
        const sideOpen = Boolean(
          pane &&
            !pane.hasAttribute("hidden") &&
            paneStyle?.display !== "none" &&
            paneStyle?.visibility !== "hidden" &&
            paneRect &&
            paneRect.width > 10 &&
            paneRect.height > 10,
        );
        const dot = document.querySelector('[data-testid="header-side-chat-indicator"]');
        return {
          tested: true,
          sideOpen,
          indicatorVisible: Boolean(dot),
          indicatorCount: dot ? Number(dot.getAttribute("data-side-chat-count") || "0") : 0,
        };
      });
      recordInvariant(
        "slow-stream-concurrency",
        "collapsed-panel-side-chat-indicator-visible",
        !sideIndicatorState.sideOpen &&
          sideIndicatorState.indicatorVisible &&
          sideIndicatorState.indicatorCount >= 1,
        sideIndicatorState,
      );
    }

    // 2d. 刷新页面并核对 UI 与 Core 权威状态完全一致
    const beforeReload = await snapBefore("s2-before-reload");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("areal-workbench").waitFor({ timeout: 30_000 });
    await page.waitForFunction(
      (minMainCompleted) => {
        const running = document.querySelector('[role="img"][aria-label="运行中"]');
        const completed = document.querySelectorAll(
          '[data-testid="chat-view"] [data-turn-status="completed"]',
        ).length;
        return !running && completed >= minMainCompleted;
      },
      expectedMainAfterS2,
      { timeout: 30_000 },
    );
    await page.waitForTimeout(1200);

    const threadId = await resolveThreadId();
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
      mainTurns.length >= expectedMainAfterS2 && mainTurns.every((t) => t.status === "completed"),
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

    // 校验 4 列及以内 Markdown 表格在 1440px 桌面视口内完整换行、不裁切末列（LIVE-ORC-001 回归探针）
    const tableClipCheck = await page.evaluate(() => {
      const tables = [...document.querySelectorAll('[data-testid="chat-view"] [data-streamdown="table"]')];
      const measured = tables.map((table) => {
        const cols =
          table.querySelectorAll("thead th").length ||
          table.querySelectorAll("tr:first-child td, tr:first-child th").length;
        const viewport = table.parentElement;
        const tableRect = table.getBoundingClientRect();
        const vpRect = viewport ? viewport.getBoundingClientRect() : tableRect;
        return {
          cols,
          tableWidth: Math.round(tableRect.width),
          viewportWidth: Math.round(vpRect.width),
          overflowPx: Math.max(0, Math.round(tableRect.width - vpRect.width)),
        };
      });
      const narrowTables = measured.filter((m) => m.cols > 0 && m.cols <= 4);
      return {
        tested: narrowTables.length > 0,
        allFit: narrowTables.every((m) => m.overflowPx <= 2),
        tables: measured,
      };
    });
    if (tableClipCheck.tested) {
      recordInvariant(
        "slow-stream-concurrency",
        "markdown-table-4col-no-horizontal-clip",
        tableClipCheck.allFit,
        tableClipCheck,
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
      sideIndicatorState,
    });
    }

    // =========================================================================
    // 剧本 3：live-approval-reject-and-recover（切到「请求审批」→ 拒绝自纠 → 允许落盘）
    // =========================================================================
    if (plan.scenarios.includes(3)) {
    currentStep = "03-approval-reject-and-recover";
    const s3Start = performance.now();
    const permBtn = page.getByRole("button", { name: /^更改权限/ }).first();
    if (await permBtn.isVisible().catch(() => false)) {
      await permBtn.click();
      const askOption = page.getByRole("menuitemradio", { name: /^请求审批/ }).first();
      if (await askOption.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false)) {
        await askOption.click();
        await page.waitForTimeout(200);
      } else {
        await page.keyboard.press("Escape");
      }
    }

    const rejectedPath =
      plan.modelMode === "live"
        ? `/tmp/areal-live-approval-rejected-${runId}.txt`
        : join(session.projectDir, "approval-rejected.txt");
    const acceptedPath =
      plan.modelMode === "live"
        ? `/tmp/areal-live-approval-accepted-${runId}.txt`
        : join(session.projectDir, "approval-accepted.txt");
    if (plan.modelMode === "live") {
      externalTempFiles.push(rejectedPath, acceptedPath);
    }
    await rm(rejectedPath, { force: true }).catch(() => {});
    await rm(acceptedPath, { force: true }).catch(() => {});

    const turnsBeforeS3 = await page.evaluate(
      () => document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length,
    );

    // 3a. 触发命令审批并点击「拒绝」
    const beforeReject = await snapBefore("s3-send-reject-cmd");
    const inputNow = page.getByTestId("chat-input").first();
    await inputNow.fill(plan.prompts.cmdReject(rejectedPath));
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await inputNow.press("Enter");

    const s3RejectApproval = page.locator('.decision-card[data-interaction="approval"]').first();
    const sawRejectApproval = await s3RejectApproval
      .waitFor({ timeout: plan.timeouts.approvalMs })
      .then(() => true)
      .catch(() => false);
    recordInvariant("live-approval-reject-and-recover", "reject-approval-card-appeared", sawRejectApproval, {
      rejectedPath,
    });
    if (sawRejectApproval) {
      await captureEvidencePack({
        routeKey: "real-model-cmd-reject-pending",
        stepName: "03a-cmd-reject-approval-pending",
        goal: "受限命令执行前弹出清晰的权限审批卡，拒绝后不会产生磁盘副作用",
        performed: "切到「请求审批」并发起受限外部命令，等待权限审批卡出现",
        before: beforeReject,
        roiSpecs: [
          {
            slot: "approval",
            label: "受限命令权限审批卡",
            selector: '.decision-card[data-interaction="approval"]',
            padding: 16,
          },
        ],
      });
      let rejectedClicks = 0;
      while (rejectedClicks < 3) {
        const rejectBtn = s3RejectApproval.getByRole("button", { name: /拒绝/ }).first();
        const clickable =
          (await s3RejectApproval.isVisible().catch(() => false)) &&
          (await rejectBtn.isEnabled().catch(() => false));
        if (!clickable) break;
        await rejectBtn.click();
        rejectedClicks += 1;
        await page.waitForTimeout(1200);
        const settled = await page.evaluate(
          (minTurns) =>
            !document.querySelector('[role="img"][aria-label="运行中"]') &&
            document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
              minTurns,
          turnsBeforeS3 + 1,
        );
        if (settled) break;
        await page
          .waitForFunction(
            () => {
              const card = document.querySelector('.decision-card[data-interaction="approval"]');
              if (!card) return false;
              const btn = [...card.querySelectorAll("button")].find((b) => /拒绝/.test(b.textContent || ""));
              return Boolean(btn && !btn.disabled);
            },
            undefined,
            { timeout: 5_000 },
          )
          .catch(() => {});
      }
    }
    await page.waitForFunction(
      (minTurns) =>
        !document.querySelector('[role="img"][aria-label="运行中"]') &&
        document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
          minTurns,
      turnsBeforeS3 + 1,
      { timeout: plan.timeouts.settleMs },
    );
    const rejectedExists = await access(rejectedPath)
      .then(() => true)
      .catch(() => false);
    recordInvariant(
      "live-approval-reject-and-recover",
      "rejected-command-left-zero-disk-side-effect",
      !rejectedExists,
      { rejectedPath, rejectedExists },
    );
    await captureEvidencePack({
      routeKey: "real-model-cmd-rejected-settled",
      stepName: "03b-cmd-rejected-settled",
      goal: "点击拒绝后模型诚实收口、不产生磁盘文件且无残留运行指示",
      performed: "在权限审批卡点击「拒绝」并等待模型优雅收敛",
      roiSpecs: [
        {
          slot: "latest-turn",
          label: "拒绝审批后的回复轮次",
          selector: '[data-testid="chat-view"] [data-turn-status="completed"][data-latest-turn="true"]',
          padding: 12,
        },
      ],
      extraTruth: { rejectedExists },
    });

    // 3b. 触发受限命令审批并点击「允许」→ 验证真实落盘
    const turnsBeforeApprove = await page.evaluate(
      () => document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length,
    );
    const beforeApprove = await snapBefore("s3-send-approve-cmd");
    await inputNow.fill(plan.prompts.cmdApprove(acceptedPath));
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await inputNow.press("Enter");

    const s3ApproveCard = page.locator('.decision-card[data-interaction="approval"]').first();
    const sawApproveCard = await s3ApproveCard
      .waitFor({ timeout: plan.timeouts.approvalMs })
      .then(() => true)
      .catch(() => false);
    recordInvariant("live-approval-reject-and-recover", "approve-approval-card-appeared", sawApproveCard, {
      acceptedPath,
    });
    if (sawApproveCard) {
      let approvedClicks = 0;
      while (approvedClicks < 3) {
        const approveBtn = s3ApproveCard.getByRole("button", { name: /允许/ }).first();
        const clickable =
          (await s3ApproveCard.isVisible().catch(() => false)) &&
          (await approveBtn.isEnabled().catch(() => false));
        if (!clickable) break;
        await approveBtn.click();
        approvedClicks += 1;
        await page.waitForTimeout(1200);
        const settled = await page.evaluate(
          (minTurns) =>
            !document.querySelector('[role="img"][aria-label="运行中"]') &&
            document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
              minTurns,
          turnsBeforeApprove + 1,
        );
        if (settled) break;
        await page
          .waitForFunction(
            () => {
              const card = document.querySelector('.decision-card[data-interaction="approval"]');
              if (!card) return false;
              const btn = [...card.querySelectorAll("button")].find((b) => /允许/.test(b.textContent || ""));
              return Boolean(btn && !btn.disabled);
            },
            undefined,
            { timeout: 5_000 },
          )
          .catch(() => {});
      }
    }
    await page.waitForFunction(
      (minTurns) =>
        !document.querySelector('[role="img"][aria-label="运行中"]') &&
        document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
          minTurns,
      turnsBeforeApprove + 1,
      { timeout: plan.timeouts.settleMs },
    );
    const acceptedContent = await readFile(acceptedPath, "utf8").catch(() => "");
    recordInvariant(
      "live-approval-reject-and-recover",
      "approved-command-persisted-to-disk",
      acceptedContent.includes("approved-marker-value"),
      { acceptedPath, acceptedContent: acceptedContent.slice(0, 100) },
    );
    await captureEvidencePack({
      routeKey: "real-model-cmd-approved-settled",
      stepName: "03c-cmd-approved-settled",
      goal: "允许受限命令执行后，磁盘目标文件真实写入且界面状态与 Core 一致",
      performed: "在权限审批卡点击「允许」并等待命令执行与答复完成",
      before: beforeApprove,
      extraTruth: { acceptedWritten: acceptedContent.includes("approved-marker-value") },
    });
    report.scenarios.push({
      name: "live-approval-reject-and-recover",
      durationMs: Math.round(performance.now() - s3Start),
      sawRejectApproval,
      rejectedExists,
      sawApproveCard,
      acceptedWritten: acceptedContent.includes("approved-marker-value"),
    });
    }

    // =========================================================================
    // 剧本 4：live-midstream-pause-and-resume（慢流式途中点暂停 → 无幽灵续写 → 续发恢复）
    // =========================================================================
    if (plan.scenarios.includes(4)) {
    currentStep = "04-midstream-pause-and-resume";
    const s4Start = performance.now();
    const inputNow = page.getByTestId("chat-input").first();
    const turnsBeforePause = await page.evaluate(
      () => document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]').length,
    );
    await inputNow.fill(plan.prompts.pauseTarget);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await inputNow.press("Enter");

    const pauseBtn = page.locator('button[aria-label="暂停执行"]').first();
    await pauseBtn.waitFor({ timeout: plan.timeouts.streamStartMs });
    await page.waitForFunction(
      (prevTurns) => {
        const turns = document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]');
        const latest = turns[turns.length - 1];
        if (!latest || turns.length <= prevTurns) return false;
        const assistantText = [...latest.querySelectorAll(".assistant-message")]
          .map((el) => el.textContent || "")
          .join("");
        return assistantText.trim().length > 40;
      },
      turnsBeforePause,
      { timeout: plan.timeouts.settleMs },
    );

    const beforePause = await snapBefore("s4-midstream-before-pause");
    await pauseBtn.click();

    await page.waitForFunction(
      () => !document.querySelector('[role="img"][aria-label="运行中"]'),
      undefined,
      { timeout: 25_000 },
    );
    const snapshotAfterPause = await page.evaluate(() => {
      const turns = [...document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]')];
      const latest = turns[turns.length - 1];
      return {
        status: latest?.getAttribute("data-turn-status") ?? null,
        textLength: (latest?.textContent || "").length,
        hasRunning: Boolean(document.querySelector('[role="img"][aria-label="运行中"]')),
      };
    });
    await page.waitForTimeout(2500);
    const snapshotLater = await page.evaluate(() => {
      const turns = [...document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]')];
      const latest = turns[turns.length - 1];
      return {
        status: latest?.getAttribute("data-turn-status") ?? null,
        textLength: (latest?.textContent || "").length,
        hasRunning: Boolean(document.querySelector('[role="img"][aria-label="运行中"]')),
      };
    });

    recordInvariant(
      "live-midstream-pause-and-resume",
      "no-ghost-output-after-pause",
      !snapshotLater.hasRunning && snapshotLater.textLength === snapshotAfterPause.textLength,
      { snapshotAfterPause, snapshotLater },
    );
    // 校验纯文本中断轮次不残留空展开箭头（LIVE-ORC-002）且中断文案使用终态表达（LIVE-ORC-003）
    const interruptedUiCheck = await page.evaluate(() => {
      const turns = [...document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]')];
      const latest = turns[turns.length - 1];
      if (!latest) return { checked: false };
      const expandedProgressButtons = [...latest.querySelectorAll('button[aria-expanded="true"]')].map(
        (btn) => (btn.textContent || "").trim(),
      );
      const stopNotice = (latest.querySelector(".turn-stop-heading")?.textContent || "").trim();
      return {
        checked: true,
        expandedProgressButtons,
        stopNotice,
        hasEmptyExpandedChevron: expandedProgressButtons.length > 0,
        hasInFlightStopCopy: stopNotice.includes("已收到本轮的停止请求"),
      };
    });
    if (interruptedUiCheck.checked) {
      recordInvariant(
        "live-midstream-pause-and-resume",
        "interrupted-turn-honest-settled-ui",
        !interruptedUiCheck.hasEmptyExpandedChevron && !interruptedUiCheck.hasInFlightStopCopy,
        interruptedUiCheck,
      );
    }

    await captureEvidencePack({
      routeKey: "real-model-midstream-paused",
      stepName: "04a-midstream-paused",
      goal: "流式输出途中点击暂停执行后，输出立即停止、无幽灵续写且界面如实呈现已暂停/中断状态",
      performed: "在长文本流式输出超过 40 字后点击「暂停执行」并静默观察 2.5 秒",
      before: beforePause,
      extraTruth: { snapshotAfterPause, snapshotLater },
    });

    // 4b. 暂停后立即续发一条消息，验证会话未锁死、正常完成且刷新后与 Core 一致
    const beforeResume = await snapBefore("s4-before-resume");
    const turnsBeforeResume = await page.evaluate(
      () => document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length,
    );
    await inputNow.fill(plan.prompts.resumeAfterPause);
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 20_000 });
    await inputNow.press("Enter");
    await page.waitForFunction(
      (minCompleted) =>
        !document.querySelector('[role="img"][aria-label="运行中"]') &&
        document.querySelectorAll('[data-testid="chat-view"] [data-turn-status="completed"]').length >=
          minCompleted,
      turnsBeforeResume + 1,
      { timeout: plan.timeouts.settleMs },
    );

    const threadId = await resolveThreadId();
    const coreFinalAll = JSON.parse(
      runVerifyEnv([
        "core-thread",
        "--session",
        sessionPath,
        "--thread",
        threadId,
        "--out",
        join(outDir, "core-main-after-s4.json"),
      ]),
    );
    const finalTurns = coreFinalAll.thread?.turns ?? coreFinalAll.turns ?? [];
    const lastTurnStatus = finalTurns.at(-1)?.status ?? null;
    const pausedTurnStatus = finalTurns.at(-2)?.status ?? null;
    recordInvariant(
      "live-midstream-pause-and-resume",
      "resumed-turn-completed-in-core",
      lastTurnStatus === "completed" &&
        pausedTurnStatus !== "running" &&
        finalTurns.length >= turnsBeforePause + 2,
      {
        totalTurns: finalTurns.length,
        turnsBeforePause,
        pausedTurnStatus,
        lastTurnStatus,
        statuses: finalTurns.map((t) => t.status),
      },
    );
    await captureEvidencePack({
      routeKey: "real-model-resumed-after-pause",
      stepName: "04b-resumed-after-pause",
      goal: "暂停打断后继续发送新消息，新轮次正常完成且 Core 权威终态一致",
      performed: "暂停后立即发送恢复确认消息并等待答复完成与 Core 对账",
      before: beforeResume,
      extraTruth: { finalStatuses: finalTurns.map((t) => t.status) },
    });
    report.scenarios.push({
      name: "live-midstream-pause-and-resume",
      durationMs: Math.round(performance.now() - s4Start),
      snapshotAfterPause,
      snapshotLater,
      finalTurnCount: finalTurns.length,
    });
    }
  } catch (err) {
    let crashDiagnostics = null;
    if (page && !page.isClosed()) {
      const crashPng = join(evidencePacksDir, "crash-state.png");
      await page.screenshot({ path: crashPng }).catch(() => {});
      const domState = await page
        .evaluate(() => {
          const turns = [...document.querySelectorAll('[data-testid="chat-view"] [data-turn-status]')];
          const sideTurns = [...document.querySelectorAll('[data-testid="side-chat-pane"] [data-turn-status]')];
          return {
            mainTurnStatuses: turns.map((n) => n.getAttribute("data-turn-status")),
            sideTurnStatuses: sideTurns.map((n) => n.getAttribute("data-turn-status")),
            approvalCardsVisible: document.querySelectorAll('.decision-card[data-interaction="approval"]').length,
            runningIndicatorsVisible: document.querySelectorAll('[role="img"][aria-label="运行中"]').length,
            latestMainTextTail: (turns.at(-1)?.textContent || "").slice(-300),
            latestSideTextTail: (sideTurns.at(-1)?.textContent || "").slice(-200),
          };
        })
        .catch(() => null);
      crashDiagnostics = { crashPng, domState };
    }
    report.findings.push({
      id: `RM-${String(report.findings.length + 1).padStart(3, "0")}`,
      scenario: currentStep,
      severity: "P0",
      oracle: "runtime-exception",
      detail: { message: err.message, stack: err.stack?.slice(0, 600), crashDiagnostics },
    });
  } finally {
    await browser?.close().catch(() => {});
    for (const tmpFile of externalTempFiles) {
      await rm(tmpFile, { force: true }).catch(() => {});
    }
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
