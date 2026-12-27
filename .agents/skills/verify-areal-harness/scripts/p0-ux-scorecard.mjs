#!/usr/bin/env node
/**
 * P0 对话流与 Composer 体验评估卡（UX Scorecard）执行器。
 *
 * 复用的权威基础设施：
 * - 隔离启动/体检/权威 Core 回查/清理：./verify-env.mjs
 * - 高频 UX 确定性体检（响应反馈、原始错误、混语言、浮层重叠、状态诚实、无故弹窗）：
 *   clients/gui/scripts/ux-checks.mjs
 * - 无障碍扫描：@axe-core/playwright
 *
 * 用法：
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/p0-ux-scorecard.mjs \
 *     [--name <runId>] [--evidence <dir>] [--strict-a11y]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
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

function summarizeAxe(stage, result) {
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 };
  const violations = (result.violations ?? []).map((v) => {
    const impact = v.impact && impactKey(v.impact) ? v.impact : "unknown";
    counts[impact] += 1;
    return {
      id: v.id,
      impact,
      help: v.help,
      nodeCount: v.nodes?.length ?? 0,
      sampleTargets: (v.nodes ?? []).slice(0, 3).map((n) => n.target?.join(" ") ?? ""),
    };
  });
  return { stage, counts, total: violations.length, violations };
}

function impactKey(impact) {
  return ["critical", "serious", "moderate", "minor"].includes(impact);
}

function renderMarkdownScorecard(card) {
  const statusIcon = (s) => (s === "passed" ? "PASS" : s === "warn" ? "WARN" : "FAIL");
  const lines = [
    `# P0 Conversation & Composer UX Scorecard`,
    ``,
    `- **Run ID:** \`${card.runId}\``,
    `- **Overall:** **${statusIcon(card.overallStatus)}**`,
    `- **Surface / Owner:** \`${card.actualSurface}\` / \`${card.ownerMode}\``,
    `- **Unverified:** ${card.unverifiedSurfaces.join(", ") || "none"}`,
    `- **Scope:** ${card.scope}`,
    `- **Evidence Dir:** \`${card.evidenceDir}\``,
    ``,
    `## Dimension Summary`,
    ``,
    `| Dimension | Status | Key Metrics |`,
    `|---|---|---|`,
    `| Functional & Core Authority | ${statusIcon(card.dimensions.functional.status)} | ${card.dimensions.functional.passedFacts}/${card.dimensions.functional.totalFacts} facts passed, ${card.dimensions.functional.coreTurnsVerified} Core turns verified |`,
    `| Responsiveness | ${statusIcon(card.dimensions.responsiveness.status)} | Feedback 0 stalls (${card.dimensions.responsiveness.feedbackChecks.length} checks), Model menu ${card.dimensions.responsiveness.metrics.modelMenuMs ?? "n/a"}ms, Cold send ${card.dimensions.responsiveness.metrics.coldSendProjectedMs ?? "n/a"}ms, Queue ${card.dimensions.responsiveness.metrics.queueProjectedMs ?? "n/a"}ms, Reload ${card.dimensions.responsiveness.metrics.reloadHydrateMs ?? "n/a"}ms |`,
    `| Continuity & Layout | ${statusIcon(card.dimensions.continuity.status)} | Editor reused=${card.dimensions.continuity.editorReusedOnSend}, Overflows=${card.dimensions.continuity.overflowFailures.length} |`,
    `| Honesty & Low Noise | ${statusIcon(card.dimensions.honesty.status)} | ${card.dimensions.honesty.totalProblems} UX problems across ${card.dimensions.honesty.stages.length} stages, ${card.dimensions.honesty.pageErrors.length} page errors |`,
    `| Keyboard & A11y | ${statusIcon(card.dimensions.a11y.status)} | Slash/Esc=${card.dimensions.a11y.keyboardSlashDismiss}, Axe critical=${card.dimensions.a11y.totals.critical}, serious=${card.dimensions.a11y.totals.serious}, moderate=${card.dimensions.a11y.totals.moderate} |`,
    `| Visual Matrix | ${statusIcon(card.dimensions.visualMatrix.status)} | ${card.dimensions.visualMatrix.captures.length} captures (wide/narrow, dark/light) |`,
    `| Cleanup & Evidence | ${statusIcon(card.cleanup.status)} | scratchRemoved=${card.cleanup.scratchRemoved}, evidencePreserved=${card.cleanup.evidencePreserved} |`,
    ``,
  ];

  if (card.dimensions.honesty.totalProblems > 0) {
    lines.push(`## Honesty Findings`, ``);
    for (const s of card.dimensions.honesty.stages) {
      if (s.problems.length) lines.push(`- **${s.step}:** ${s.problems.join("；")}`);
    }
    lines.push(``);
  }

  const seriousOrCritical = card.dimensions.a11y.scans.flatMap((scan) =>
    scan.violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => `- [${scan.stage}] **${v.impact}** \`${v.id}\`: ${v.help} (${v.nodeCount} nodes)`),
  );
  if (seriousOrCritical.length) {
    lines.push(`## Accessibility Findings (Critical / Serious)`, ``, ...seriousOrCritical, ``);
  }

  lines.push(`## Artifacts`, ``);
  for (const cap of card.dimensions.visualMatrix.captures) {
    lines.push(`- \`${cap.file}\` (${cap.viewport}, ${cap.theme}, overflow=${cap.horizontalOverflow})`);
  }
  lines.push(``);
  return lines.join("\n");
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const runId = flags.name ?? `p0-${Date.now().toString(36)}`;
  const evidenceDir = resolve(flags.evidence ?? join("/tmp", `areal-p0-scorecard-${runId}`));
  const strictA11y = Boolean(flags["strict-a11y"]);
  const mode = flags.mode ?? "web";
  const skipBuildCheck = Boolean(flags["skip-build-check"]);
  await mkdir(evidenceDir, { recursive: true });

  const { expectFeedback, inspectPage, recordToasts } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/ux-checks.mjs")).href
  );
  const guiRequire = createRequire(join(GUI_ROOT, "package.json"));
  const appRequire = createRequire(join(GUI_ROOT, "app/package.json"));
  const { chromium } = appRequire("playwright-core");
  const { default: AxeBuilder } = guiRequire("@axe-core/playwright");

  const ownerMode = mode === "desktop" ? "electron-desktop" : "headless-gui-source";
  const unverifiedSurfaces = [
    ...(mode === "desktop" ? [] : ["desktop-shell"]),
    "mobile",
    "packaged-app",
    "real-provider",
  ];
  const scorecard = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    evidenceDir,
    actualSurface: "web",
    ownerMode,
    unverifiedSurfaces,
    scope:
      mode === "desktop"
        ? "Source Electron Desktop+Host+Core+Runtime + Chromium shared Workbench UI; local deterministic SSE model; not packaged .app, real LLM provider, or mobile"
        : "Headless Host V2 native parent (no Electron) + real Host+Core+Runtime + Chromium shared Workbench UI; local deterministic SSE model; not desktop shell, packaged .app, real LLM provider, or mobile",
    overallStatus: "failed",
    doctor: null,
    dimensions: {
      functional: {
        status: "failed",
        facts: {},
        passedFacts: 0,
        totalFacts: 6,
        coreTurnsVerified: 0,
        threadId: null,
        projectId: null,
      },
      responsiveness: {
        status: "failed",
        budgetsMs: {
          immediateDomFeedback: 400,
          modelMenuOpen: 500,
          coldSendProjected: 3000,
          queueProjected: 1500,
          reloadHydrate: 3000,
        },
        feedbackChecks: [],
        metrics: {},
      },
      continuity: {
        status: "failed",
        editorReusedOnSend: false,
        overflowFailures: [],
      },
      honesty: {
        status: "failed",
        stages: [],
        totalProblems: 0,
        pageErrors: [],
      },
      a11y: {
        status: "failed",
        strict: strictA11y,
        keyboardSlashDismiss: false,
        totals: { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 },
        scans: [],
      },
      visualMatrix: {
        status: "failed",
        captures: [],
      },
    },
    cleanup: {
      status: "pending",
      scratchRemoved: false,
      evidencePreserved: false,
    },
    errors: [],
  };

  let session = null;
  let browser = null;

  try {
    // 1. 启动隔离环境 + 体检
    session = JSON.parse(
      runVerifyEnv(["launch", "--mode", mode, "--name", runId, "--evidence", evidenceDir]),
    );
    scorecard.doctor = JSON.parse(
      runVerifyEnv([
        "doctor",
        "--session",
        session.sessionFile,
        ...(skipBuildCheck ? ["--skip-build-check"] : []),
      ]),
    );
    assert.equal(scorecard.doctor.passed, true, "doctor must pass before driving P0 scorecard");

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
    page.setDefaultTimeout(25_000);
    page.on("pageerror", (error) => scorecard.dimensions.honesty.pageErrors.push(error.message));

    const captureVisual = async (name, { viewportLabel, theme, aria = false } = {}) => {
      const file = `${name}.png`;
      await page.screenshot({ path: join(evidenceDir, file) });
      if (aria) {
        await writeFile(join(evidenceDir, `${name}.aria.txt`), await page.locator("body").ariaSnapshot());
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      if (overflow) scorecard.dimensions.continuity.overflowFailures.push(`${name} (${viewportLabel})`);
      scorecard.dimensions.visualMatrix.captures.push({
        name,
        file,
        viewport: viewportLabel,
        theme,
        horizontalOverflow: overflow,
      });
    };

    const runHonesty = async (step) => {
      const res = await inspectPage(page, step, { locale: "zh-CN" });
      scorecard.dimensions.honesty.stages.push(res);
      return res;
    };

    const runAxe = async (stage) => {
      const raw = await new AxeBuilder({ page }).analyze();
      const summary = summarizeAxe(stage, raw);
      scorecard.dimensions.a11y.scans.push(summary);
      for (const k of Object.keys(scorecard.dimensions.a11y.totals)) {
        scorecard.dimensions.a11y.totals[k] += summary.counts[k];
      }
      return summary;
    };

    // 2. 浏览器配对进入工作台
    await page.goto(`${session.origin}/`);
    const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
    await pending.waitFor({ timeout: 30_000 });
    const requestId = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
    runVerifyEnv(["approve-web", "--session", session.sessionFile, requestId]);
    await page.getByText("检查批准状态").click();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 30_000 });

    // 3. 打开种子项目并创建新对话草稿（chat-open-project）
    const categories = page.locator('button[aria-label="项目分类"]');
    if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
    await page.locator('button[aria-label="打开项目"]').click();
    const choice = page.getByRole("menuitem").first();
    if (await choice.isVisible().catch(() => false)) await choice.click();
    const folder = page.getByRole("dialog").getByRole("textbox");
    await folder.fill(session.projectDir);
    await folder.press("Enter");
    const createBtn = page.locator('button[aria-label="在项目 demo 中新建对话"]');
    await createBtn.waitFor({ timeout: 30_000 });
    await page.waitForFunction(
      () => {
        const b = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
        return b instanceof HTMLButtonElement && !b.disabled;
      },
      { timeout: 30_000 },
    );
    await createBtn.click({ force: true });

    const workbench = page.getByTestId("areal-workbench");
    await workbench.waitFor();
    const projectId = await workbench.getAttribute("data-project-id");
    assert.ok(projectId, "projectId must be populated on project draft");
    assert.ok(!(await workbench.getAttribute("data-thread-id")), "draft must not pre-allocate threadId");
    scorecard.dimensions.functional.projectId = projectId;
    scorecard.dimensions.functional.facts["chat-open-project"] = true;

    await runHonesty("draft-ready");
    await runAxe("draft-ready");
    await captureVisual("01-draft-dark-1440x900", {
      viewportLabel: "1440x900",
      theme: "dark",
      aria: true,
    });

    // 4. 模型选择响应计时 + 键盘斜杠命令退出不误发
    const input = page.getByTestId("chat-input").first();
    const tModelStart = performance.now();
    await page.getByRole("button", { name: /^选择模型/ }).click();
    await page.getByRole("radio", { name: "fixture", exact: true }).waitFor();
    scorecard.dimensions.responsiveness.metrics.modelMenuMs = Math.round(performance.now() - tModelStart);
    await page.getByRole("radio", { name: "fixture", exact: true }).click();

    // 5. 首轮发送（chat-send-approve）+ 发送反馈计时 + 审批态体检
    await input.fill("给 src/math.ts 加一个 clamp 函数");
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 30_000 });
    const tSendStart = performance.now();
    const sendFeedback = await expectFeedback(page, "first-send", () => input.press("Enter"), {
      until: page.locator(".messages").getByText("给 src/math.ts 加一个 clamp 函数"),
    });
    scorecard.dimensions.responsiveness.metrics.coldSendProjectedMs = Math.round(
      performance.now() - tSendStart,
    );
    scorecard.dimensions.responsiveness.feedbackChecks.push(sendFeedback);

    const approval = page.locator('.decision-card[data-interaction="approval"]');
    await approval.waitFor({ timeout: 45_000 });
    const threadId = await workbench.getAttribute("data-thread-id");
    assert.ok(threadId, "threadId must be assigned after first send");
    scorecard.dimensions.functional.threadId = threadId;
    assert.equal(await input.isVisible(), true, "Composer must stay visible during approval");
    await runHonesty("awaiting-approval");

    // 6. 审批中排队（chat-queue）+ 排队反馈计时 + 浮层无遮挡 + A11y 扫描
    await input.fill("顺便把 README 也更新");
    const tQueueStart = performance.now();
    const queueFeedback = await expectFeedback(page, "queue-during-approval", () => input.press("Enter"), {
      until: page.locator(".composer-queue"),
    });
    scorecard.dimensions.responsiveness.metrics.queueProjectedMs = Math.round(
      performance.now() - tQueueStart,
    );
    scorecard.dimensions.responsiveness.feedbackChecks.push(queueFeedback);
    await runHonesty("approval-with-queue");
    await runAxe("approval-with-queue");
    await captureVisual("02-approval-queue-dark-1440x900", {
      viewportLabel: "1440x900",
      theme: "dark",
      aria: true,
    });

    // 批准第 1 轮，拒绝队列第 2 轮的网络审批并等待两轮结算
    await approval.getByRole("button", { name: /允许/ }).first().click();
    await page.getByText("已添加 clamp").first().waitFor({ timeout: 45_000 });
    scorecard.dimensions.functional.facts["chat-send-approve"] = true;

    const queuedApproval = page
      .getByTestId("chat-view")
      .locator('.decision-card[data-interaction="approval"]');
    await queuedApproval.getByRole("button", { name: /拒绝/ }).first().click();
    await queuedApproval.waitFor({ state: "detached", timeout: 45_000 });
    await page
      .locator('[data-turn-status="completed"][data-latest-turn="true"]')
      .filter({ hasText: "顺便把 README 也更新" })
      .waitFor({ timeout: 45_000 });
    scorecard.dimensions.functional.facts["chat-queue"] = true;

    // 7. 已有会话中发送：验证编辑器 DOM 节点复用不重建（continuity）+ 切模型（chat-switch-model）
    await page.evaluate(() => {
      window.__p0EditorEl = document.querySelector('[data-testid="chat-input"]');
    });
    await page.getByRole("button", { name: /^选择模型/ }).click();
    await page.getByRole("radio", { name: "fixture-alt", exact: true }).click();
    await input.fill("切换模型后的引导消息");
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 30_000 });
    await input.press("Enter");
    await page
      .locator('[data-turn-status="completed"][data-latest-turn="true"]')
      .filter({ hasText: "已使用新模型回复" })
      .waitFor({ timeout: 45_000 });
    scorecard.dimensions.continuity.editorReusedOnSend = await page.evaluate(
      () =>
        Boolean(window.__p0EditorEl) &&
        window.__p0EditorEl === document.querySelector('[data-testid="chat-input"]'),
    );
    const modelLogAfterSwitch = JSON.parse(runVerifyEnv(["model-log", "--session", session.sessionFile]));
    assert.ok(
      modelLogAfterSwitch.some(
        (entry) => entry.model === "fixture-alt" && entry.userText?.includes("切换模型后的引导消息"),
      ),
      "Outbound request must hit fixture-alt after model switch",
    );
    scorecard.dimensions.functional.facts["chat-switch-model"] = true;

    // 切回 fixture 并验证中断 + 续发（chat-cancel-continue）
    await page.getByRole("button", { name: /^选择模型/ }).click();
    await page.getByRole("radio", { name: "fixture", exact: true }).click();
    await input.fill("触发可取消的长任务");
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 30_000 });
    await input.press("Enter");
    const stopBtn = page.getByRole("button", { name: "暂停执行", exact: true });
    await stopBtn.waitFor({ timeout: 45_000 });
    const cancelFeedback = await expectFeedback(page, "cancel-turn", () => stopBtn.click(), {
      until: page.locator('section[data-turn-status="interrupted"]'),
    });
    scorecard.dimensions.responsiveness.feedbackChecks.push(cancelFeedback);

    await input.fill("取消后的继续消息");
    await page.locator('button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 30_000 });
    await input.press("Enter");
    await page
      .locator('[data-turn-status="completed"][data-latest-turn="true"]')
      .filter({ hasText: "取消后继续完成" })
      .waitFor({ timeout: 45_000 });
    scorecard.dimensions.functional.facts["chat-cancel-continue"] = true;

    // 键盘流：输入 /side 打开菜单后按 Escape 关闭，不误发新消息
    await input.fill("/side");
    const slashOption = page.getByRole("option", { name: /\/side/ }).first();
    await slashOption.waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await slashOption.waitFor({ state: "hidden", timeout: 10_000 });
    await input.fill("");
    scorecard.dimensions.a11y.keyboardSlashDismiss = true;

    await runHonesty("turn-settled");
    await runAxe("turn-settled");
    await captureVisual("03-settled-dark-1440x900", {
      viewportLabel: "1440x900",
      theme: "dark",
      aria: true,
    });

    // 8. 刷新持久性（chat-reload-persistence）+ 刷新水合计时
    const tReloadStart = performance.now();
    await page.reload();
    await page.getByText("已添加 clamp").first().waitFor({ timeout: 30_000 });
    scorecard.dimensions.responsiveness.metrics.reloadHydrateMs = Math.round(
      performance.now() - tReloadStart,
    );
    scorecard.dimensions.functional.facts["chat-reload-persistence"] = true;
    await runHonesty("after-reload");

    // 9. 多形态视觉矩阵：窄屏（900x700）与浅色模式检查溢出
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(300);
    await captureVisual("04-settled-narrow-900x700", { viewportLabel: "900x700", theme: "dark" });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      document.documentElement.classList.remove("dark");
    });
    await page.waitForTimeout(300);
    await captureVisual("05-settled-light-1440x900", { viewportLabel: "1440x900", theme: "light" });

    // 10. 权威 Core 双视图核对（5 轮状态全部匹配）
    const coreThread = JSON.parse(
      runVerifyEnv([
        "core-thread",
        "--session",
        session.sessionFile,
        "--thread",
        threadId,
        "--out",
        join(evidenceDir, "core-thread.json"),
      ]),
    );
    assert.equal(coreThread.id, threadId);
    const expectedStatuses = ["completed", "completed", "completed", "interrupted", "completed"];
    assert.equal(coreThread.turns?.length, expectedStatuses.length, "Core must record all 5 turns");
    expectedStatuses.forEach((expected, index) => {
      assert.equal(
        coreThread.turns[index]?.status,
        expected,
        `Core turn[${index}] must be ${expected}`,
      );
    });
    scorecard.dimensions.functional.coreTurnsVerified = expectedStatuses.length;

    const finalModelLog = JSON.parse(runVerifyEnv(["model-log", "--session", session.sessionFile]));
    await writeFile(join(evidenceDir, "model-log.json"), JSON.stringify(finalModelLog, null, 2) + "\n");

    // 汇总各维度评分状态
    const funcFacts = Object.values(scorecard.dimensions.functional.facts);
    scorecard.dimensions.functional.passedFacts = funcFacts.filter(Boolean).length;
    scorecard.dimensions.functional.status =
      scorecard.dimensions.functional.passedFacts === scorecard.dimensions.functional.totalFacts &&
      scorecard.dimensions.functional.coreTurnsVerified === expectedStatuses.length
        ? "passed"
        : "failed";

    const feedbackProblems = scorecard.dimensions.responsiveness.feedbackChecks.flatMap((c) => c.problems);
    const m = scorecard.dimensions.responsiveness.metrics;
    const b = scorecard.dimensions.responsiveness.budgetsMs;
    const withinBudgets =
      feedbackProblems.length === 0 &&
      (m.modelMenuMs ?? Infinity) <= b.modelMenuOpen &&
      (m.coldSendProjectedMs ?? Infinity) <= b.coldSendProjected &&
      (m.queueProjectedMs ?? Infinity) <= b.queueProjected &&
      (m.reloadHydrateMs ?? Infinity) <= b.reloadHydrate;
    scorecard.dimensions.responsiveness.status = withinBudgets ? "passed" : "failed";

    scorecard.dimensions.continuity.status =
      scorecard.dimensions.continuity.editorReusedOnSend &&
      scorecard.dimensions.continuity.overflowFailures.length === 0
        ? "passed"
        : "failed";

    scorecard.dimensions.honesty.totalProblems = scorecard.dimensions.honesty.stages.reduce(
      (sum, s) => sum + s.problems.length,
      0,
    );
    scorecard.dimensions.honesty.status =
      scorecard.dimensions.honesty.totalProblems === 0 &&
      scorecard.dimensions.honesty.pageErrors.length === 0
        ? "passed"
        : "failed";

    const a11yTotals = scorecard.dimensions.a11y.totals;
    if (!scorecard.dimensions.a11y.keyboardSlashDismiss || a11yTotals.critical > 0) {
      scorecard.dimensions.a11y.status = "failed";
    } else if (a11yTotals.serious > 0) {
      scorecard.dimensions.a11y.status = strictA11y ? "failed" : "warn";
    } else {
      scorecard.dimensions.a11y.status = "passed";
    }

    scorecard.dimensions.visualMatrix.status =
      scorecard.dimensions.visualMatrix.captures.length === 5 &&
      scorecard.dimensions.continuity.overflowFailures.length === 0
        ? "passed"
        : "failed";
  } catch (error) {
    scorecard.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  } finally {
    await browser?.close().catch(() => {});
    if (session) {
      try {
        const clean = JSON.parse(runVerifyEnv(["cleanup", "--session", session.sessionFile]));
        scorecard.cleanup = {
          status: clean.passed ? "passed" : "failed",
          scratchRemoved: Boolean(clean.scratchRemoved),
          evidencePreserved: Boolean(clean.evidencePreserved),
          stopState: clean.stopState,
        };
      } catch (cleanupError) {
        scorecard.cleanup = {
          status: "failed",
          scratchRemoved: false,
          evidencePreserved: await stat(evidenceDir).then(() => true).catch(() => false),
          error: String(cleanupError),
        };
      }
    }
    scorecard.finishedAt = new Date().toISOString();
    const dimStatuses = Object.values(scorecard.dimensions).map((d) => d.status);
    if (scorecard.errors.length > 0 || scorecard.cleanup.status !== "passed" || dimStatuses.includes("failed")) {
      scorecard.overallStatus = "failed";
    } else if (dimStatuses.includes("warn")) {
      scorecard.overallStatus = "warn";
    } else {
      scorecard.overallStatus = "passed";
    }
    await writeFile(join(evidenceDir, "p0-ux-scorecard.json"), JSON.stringify(scorecard, null, 2) + "\n");
    await writeFile(join(evidenceDir, "p0-ux-scorecard.md"), renderMarkdownScorecard(scorecard));
  }

  console.log(renderMarkdownScorecard(scorecard));
  console.log(`JSON scorecard: ${join(evidenceDir, "p0-ux-scorecard.json")}`);
  process.exit(scorecard.overallStatus === "failed" ? 1 : 0);
}

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exit(1);
});
