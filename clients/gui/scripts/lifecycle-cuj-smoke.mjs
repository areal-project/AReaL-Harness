// 隔离桌面全生命周期 CUJ 持续回归脚本：
// 覆盖 S1（冷启动加载到就绪）→ S2（打开项目/对话/设置与焦点）→ S3（粘性保存栏与未保存草稿退出守卫）
// → S4（流式任务运行中取消退出、确认停止并排空且无误报告警重叠）→ S5（慢启动提示与加载中直接退出）。
// 全程使用临时目录与本地确定性 SSE 模型，绝不触碰真实安装目录。

import { testBrowserArgs } from "./support/test-browser-args.mts";
import { readHostSnapshot } from "./support/host-observation.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAcceptanceBinary } from "./support/acceptance-binary.mjs";
import { makeTempDir } from "./support/temp.mjs";
import { until } from "./support/desktop-fixture.mjs";
import {
  cleanupSyntheticHostKeychain,
  makeFixtureDirectoriesWritable,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";
import { readCoreThread } from "./support/core-observation.mjs";
import { respondToSessionName } from "./model-fixture.mjs";

const guiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(guiDir, "../..");
const require = createRequire(join(guiDir, "app/package.json"));
const { _electron: electron } = require("playwright-core");

const outFlag = process.argv.indexOf("--out");
const evidenceDir = resolve(
  outFlag > 0 && process.argv[outFlag + 1]
    ? process.argv[outFlag + 1]
    : join(tmpdir(), `areal-lifecycle-cuj-${Date.now()}`),
);
const screensDir = join(evidenceDir, "screens");
await mkdir(screensDir, { recursive: true });

const coreBin = await resolveAcceptanceBinary(repoRoot, process.env.AREAL_CORE_BIN);
const report = {
  startedAt: new Date().toISOString(),
  surface: "desktop-electron-source-build",
  binary: coreBin,
  steps: [],
  nativeDialogs: [],
  focusChecks: [],
  pageErrors: [],
  hostAuthority: {},
  cleanup: [],
};

function classifyLatency(ms) {
  if (ms <= 100) return "instant (<=100ms)";
  if (ms <= 1000) return "flow (100ms-1s)";
  if (ms <= 10000) return "progress-needed (1s-10s)";
  return "attention-loss (>10s)";
}

async function activeFocusInfo(page) {
  return page
    .evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      return {
        tag: el.tagName,
        ariaLabel: el.getAttribute("aria-label"),
        text: (el.textContent || "").trim().slice(0, 60),
      };
    })
    .catch(() => null);
}

async function saveShot(page, id) {
  const path = join(screensDir, `${id}.png`);
  await page.screenshot({ path });
  return path;
}

function recordStep(meta) {
  report.steps.push({
    ...meta,
    latencyBucket: typeof meta.elapsedMs === "number" ? classifyLatency(meta.elapsedMs) : undefined,
  });
  console.log(
    `[STEP ${meta.id}] ${meta.title} — ${meta.status}` +
      (typeof meta.elapsedMs === "number"
        ? ` (${Math.round(meta.elapsedMs)}ms, ${classifyLatency(meta.elapsedMs)})`
        : ""),
  );
}

function buildIsolatedEnv(scratch, binPath, configPath) {
  const user = join(scratch, "user");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: user,
    TMPDIR: "/tmp",
    AREAL_HARNESS_HOME: join(scratch, "harness"),
    AREAL_CORE_BIN: binPath,
    AREAL_CORE_CONFIG: configPath,
    AREAL_GUI_USER_DATA: join(scratch, "electron"),
    AREAL_CORE_HOME: join(scratch, "core"),
    AREAL_CORE_USER_HOME: user,
    AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
    NO_PROXY: [env.NO_PROXY, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
    no_proxy: [env.no_proxy, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
  });
  return { env, user };
}

const modelRequests = [];
const heldStreams = new Set();
const modelServer = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (respondToSessionName(body, res)) return;
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === "user");
    const promptText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : JSON.stringify(lastUser?.content || "");
    modelRequests.push({
      at: new Date().toISOString(),
      model: body.model,
      promptPreview: promptText.slice(0, 120),
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (promptText.includes("[hold-stream]")) {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: "正在持续分析中，请等待或尝试退出观察守卫交互…" },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      heldStreams.add(res);
      res.on("close", () => heldStreams.delete(res));
      return;
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { content: "已收到消息，AReaL 桌面工作台运行正常。" },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (err) {
    res.writeHead(500);
    res.end(String(err));
  }
});

await new Promise((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
const modelPort = modelServer.address().port;
const modelEndpoint = `http://127.0.0.1:${modelPort}/v1/chat/completions`;

async function triggerQuitMenu(app, label = "退出 AReaL Harness") {
  return app.evaluate(({ Menu }, targetLabel) => {
    const appMenu = Menu.getApplicationMenu()?.items?.[0]?.submenu?.items || [];
    const item = appMenu.find((entry) => entry.label === targetLabel || entry.id === targetLabel);
    if (!item) {
      throw new Error(
        `Missing menu item "${targetLabel}"; available: ${appMenu.map((e) => e.label).join(", ")}`,
      );
    }
    item.click();
  }, label);
}

async function runMainLifecycle() {
  const scratch = await makeTempDir("acuj-main-");
  const workspace = join(scratch, "demo");
  await mkdir(workspace, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
  await writeFile(join(workspace, "README.md"), "# Demo Project\n");

  const configPath = join(scratch, "user/.areal/config.toml");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(
    configPath,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nname="Fixture"\nprotocol="chat-completions"\nendpoint="${modelEndpoint}"\nmodels=[{id="fixture",enabled=true}]\n`,
  );

  const { env } = buildIsolatedEnv(scratch, coreBin, configPath);
  const appEntry = join(guiDir, "app");

  let app = null;
  let guiProcess = null;
  let originalHost = null;
  const dialogLogPath = join(scratch, "native-dialogs.jsonl");

  try {
    // S1: 冷启动加载 → 主工作台就绪
    const launchStart = performance.now();
    app = await electron.launch({
      executablePath: require("electron"),
      args: testBrowserArgs([appEntry]),
      env,
      timeout: 60_000,
    });
    guiProcess = app.process();

    await app.evaluate(({ dialog }, logFile) => {
      const fs = process.getBuiltinModule("node:fs");
      globalThis.__cujDialogMode = "cancel";
      dialog.showMessageBox = async (...args) => {
        const opts = args.at(-1) || {};
        let response = opts.cancelId ?? 0;
        if (globalThis.__cujDialogMode === "force-close") {
          response = 1;
        } else if (globalThis.__cujDialogMode === "stop-and-quit") {
          if (opts.type === "warning" && opts.buttons?.length === 2) response = 1;
          else response = opts.cancelId ?? 0;
        } else if (globalThis.__cujDialogMode === "cancel") {
          response = opts.cancelId ?? 0;
        }
        fs.appendFileSync(
          logFile,
          JSON.stringify({
            at: new Date().toISOString(),
            mode: globalThis.__cujDialogMode,
            type: opts.type,
            message: opts.message,
            detail: opts.detail,
            buttons: opts.buttons,
            defaultId: opts.defaultId,
            cancelId: opts.cancelId,
            chosenResponse: response,
            chosenButton: opts.buttons?.[response],
          }) + "\n",
        );
        return { response };
      };
    }, dialogLogPath);

    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    page.on("pageerror", (err) => report.pageErrors.push({ run: "main", message: err.message }));

    const firstWindowMs = performance.now() - launchStart;
    const s1BeforeShot = await saveShot(page, "s1-01-first-paint");
    await page.getByTestId("areal-workbench").waitFor({ timeout: 60_000 });
    await until(
      async () => (await readHostSnapshot(page)).connection?.state === "ready",
      "GUI ready",
      60_000,
    );
    await page.getByTestId("chat-input").first().waitFor({ timeout: 30_000 });
    const readyMs = performance.now() - launchStart;

    originalHost = await readFixtureHost(env);
    assert.ok(originalHost, "Expected isolated Host identity");
    report.hostAuthority.initial = {
      hostId: originalHost.hostId,
      generation: originalHost.generation,
      pid: originalHost.pid,
    };
    const s1ReadyShot = await saveShot(page, "s1-02-workbench-ready");
    recordStep({
      id: "S1",
      title: "冷启动加载到主工作台就绪",
      status: "PASS",
      elapsedMs: readyMs,
      metrics: { firstWindowMs: Math.round(firstWindowMs), readyMs: Math.round(readyMs) },
      beforeShot: s1BeforeShot,
      afterShot: s1ReadyShot,
    });

    // S2: 打开项目、提交对话、验证 Core 权威结果与设置焦点回归
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, workspace);
    const openBtn = page.locator('button[aria-label="打开项目"]').first();
    if (!(await openBtn.isVisible().catch(() => false))) {
      const catBtn = page.locator('button[aria-label="项目分类"]').first();
      if ((await catBtn.getAttribute("aria-expanded").catch(() => null)) === "false") {
        await catBtn.click();
      }
    }
    await openBtn.click();
    const menuItem = page.getByRole("menuitem").first();
    if (await menuItem.isVisible({ timeout: 1500 }).catch(() => false)) {
      await menuItem.click();
    }
    const projectRow = page
      .locator(".project-row")
      .filter({ has: page.getByRole("button", { name: "demo", exact: true }) });
    await projectRow.waitFor({ timeout: 30_000 });
    await projectRow.hover();
    const newThreadBtn = page.getByRole("button", { name: "在项目 demo 中新建对话", exact: true });
    await newThreadBtn.waitFor({ timeout: 30_000 });
    await until(
      async () => !(await newThreadBtn.isDisabled()),
      "New thread button enabled",
      30_000,
    );
    await newThreadBtn.focus();
    await newThreadBtn.press("Enter");
    await page.getByTestId("chat-input").first().waitFor({ timeout: 15_000 });

    const sendStart = performance.now();
    const input = page.getByTestId("chat-input").first();
    await input.click();
    await input.fill("请确认工作台核心对话链路可用。");
    await page.locator('button[aria-label="发送"]').click();
    await page.locator('[data-turn-status="completed"][data-latest-turn="true"]').waitFor({
      timeout: 30_000,
    });
    const turnCompleteMs = performance.now() - sendStart;
    const s2AfterSendShot = await saveShot(page, "s2-02-after-send-completed");

    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    assert.ok(threadId, "Expected active threadId");
    const coreThread = await readCoreThread({
      binary: coreBin,
      env,
      gui: guiDir,
      workspace,
      threadId,
    });
    const turnCount = coreThread?.turns?.length ?? coreThread?.thread?.turns?.length ?? 0;
    assert.ok(turnCount >= 1, "Authoritative Core thread must record completed turn");
    report.hostAuthority.s2Conversation = {
      threadId,
      turnCount,
      modelRequests: modelRequests.length,
    };
    recordStep({
      id: "S2a",
      title: "打开项目 demo、发消息并核对 Core 权威完成态",
      status: "PASS",
      elapsedMs: turnCompleteMs,
      metrics: { turnCompleteMs: Math.round(turnCompleteMs), threadId, turnCount },
      afterShot: s2AfterSendShot,
    });

    const settingsBtn = page.getByRole("button", { name: "设置", exact: true });
    await settingsBtn.focus();
    const settingsStart = performance.now();
    await settingsBtn.click();
    await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor({ timeout: 10_000 });
    const settingsOpenMs = performance.now() - settingsStart;
    await page.keyboard.press("Escape");
    await until(
      async () =>
        !(await page
          .getByRole("heading", { name: "模型设置", exact: true })
          .isVisible()
          .catch(() => false)),
      "Settings closes on Escape",
      5_000,
    );
    const focusAfterEsc = await activeFocusInfo(page);
    assert.equal(
      focusAfterEsc?.ariaLabel,
      "设置",
      "Focus must return to Settings button after Escape",
    );
    report.focusChecks.push({ action: "Settings -> Escape", focusAfterEsc });
    recordStep({
      id: "S2b",
      title: "模型设置打开与 Escape 焦点回归",
      status: "PASS",
      elapsedMs: settingsOpenMs,
      metrics: { settingsOpenMs: Math.round(settingsOpenMs), focusAfterEsc },
    });

    // S3: P1-3（粘性保存按钮视口内立即可见）+ P1-2（未保存草稿退出守卫上下文文案与破坏性样式区分）
    await settingsBtn.click();
    await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor({ timeout: 10_000 });
    await page.locator(".provider-catalog button").filter({ hasText: "Fixture" }).click();
    const nameInput = page.getByRole("textbox", { name: "供应商名称", exact: true });
    await nameInput.waitFor({ timeout: 10_000 });
    await nameInput.fill("Fixture 未保存草稿");

    const saveBtn = page.getByRole("button", { name: "保存", exact: true });
    const saveBar = page.locator('.provider-save-actions[data-dirty="true"]');
    await saveBar.waitFor({ timeout: 5_000 });
    const saveBox = await saveBtn.boundingBox();
    assert.ok(
      saveBox && saveBox.y >= 0 && saveBox.y + saveBox.height <= 800,
      `P1-3: 脏状态下“保存”按钮必须在 1280×800 视口内直接可见，实际位置: ${JSON.stringify(saveBox)}`,
    );
    const moreBtn = page.getByRole("button", { name: "供应商更多操作", exact: true });
    await moreBtn.waitFor({ timeout: 5_000 });
    const s3DirtyShot = await saveShot(page, "s3-01-dirty-provider-sticky-save");
    // 同步核对 960px 窄窗下脏态浮条仍可见、无溢出
    await page.setViewportSize({ width: 960, height: 760 });
    const narrowSaveBox = await saveBtn.boundingBox();
    assert.ok(
      narrowSaveBox && narrowSaveBox.y >= 0 && narrowSaveBox.y + narrowSaveBox.height <= 760,
      `960px 窄窗下脏态“保存”按钮仍必须可见，实际位置: ${JSON.stringify(narrowSaveBox)}`,
    );
    await saveShot(page, "s3-01b-dirty-provider-narrow-960");
    await page.setViewportSize({ width: 1280, height: 800 });

    const guardDialog = page.getByRole("dialog", { name: "供应商有未保存的修改", exact: true });
    const quitGuardStart = performance.now();
    await triggerQuitMenu(app);
    await guardDialog.waitFor({ timeout: 10_000 });
    const quitGuardMs = performance.now() - quitGuardStart;

    // P1-2 回归断言：退出语境文案与按钮分化
    await guardDialog.getByText("退出应用前，是否保存本次修改？", { exact: true }).waitFor();
    const keepBtn = guardDialog.getByRole("button", { name: "继续编辑", exact: true });
    const discardBtn = guardDialog.getByRole("button", { name: "放弃修改并退出", exact: true });
    const saveAndQuitBtn = guardDialog.getByRole("button", { name: "保存并退出", exact: true });
    await keepBtn.waitFor();
    await discardBtn.waitFor();
    await saveAndQuitBtn.waitFor();
    const keepColor = await keepBtn.evaluate((el) => getComputedStyle(el).color);
    const discardColor = await discardBtn.evaluate((el) => getComputedStyle(el).color);
    assert.notEqual(
      keepColor,
      discardColor,
      "P1-2: 破坏性按钮“放弃修改并退出”必须与安全按钮“继续编辑”存在视觉色差",
    );
    const s3GuardShot = await saveShot(page, "s3-02-unsaved-quit-guard");

    await triggerQuitMenu(app);
    await page.waitForTimeout(150);
    assert.equal(await guardDialog.count(), 1, "Repeated quit must reuse pending confirmation");

    await keepBtn.click();
    await guardDialog.waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(await nameInput.inputValue(), "Fixture 未保存草稿");
    assert.equal(guiProcess.exitCode, null);

    await saveBtn.click();
    await until(async () => await saveBtn.isDisabled(), "Provider save completed", 15_000);
    // 走真实外观设置切至浅色主题，复核模型设置脏态浮条在浅色主题下的对比度与可读性
    const appearanceNav = page.locator("nav").getByText("外观", { exact: true }).first();
    if (await appearanceNav.isVisible().catch(() => false)) {
      await appearanceNav.click();
      const lightThemeBtn = page.locator(".appearance-mode-card").nth(1);
      await lightThemeBtn.waitFor({ timeout: 5_000 });
      await lightThemeBtn.click();
      await page.waitForTimeout(250);
      await page.locator("nav").getByText("模型设置", { exact: true }).first().click();
      await page.locator(".provider-catalog button").filter({ hasText: "Fixture" }).click();
      await nameInput.waitFor({ timeout: 10_000 });
      await nameInput.fill("Fixture 浅色草稿");
      await saveBar.waitFor({ timeout: 5_000 });
      await saveShot(page, "s3-01c-dirty-provider-light");
      await saveBtn.click();
      await until(async () => await saveBtn.isDisabled(), "Light-theme save completed", 15_000);
      await appearanceNav.click();
      await page.locator(".appearance-mode-card").nth(2).click();
      await page.waitForTimeout(200);
    }
    const backBtn = page.locator('button[aria-label="返回应用"]').first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    recordStep({
      id: "S3",
      title: "粘性保存栏与未保存草稿退出守卫回归",
      status: "PASS",
      elapsedMs: quitGuardMs,
      metrics: { quitGuardMs: Math.round(quitGuardMs), saveBox, keepColor, discardColor },
      beforeShot: s3DirtyShot,
      afterShot: s3GuardShot,
    });

    // S4: 流式任务退出取消 → 停止任务并退出 → P1-1（排空期间零红/黄误报告警）
    await page.getByTestId("chat-input").first().waitFor({ timeout: 15_000 });
    await page
      .getByTestId("chat-input")
      .first()
      .fill("[hold-stream] 请模拟长耗时任务以测试退出交互");
    await page.locator('button[aria-label="发送"]').click();
    await until(() => heldStreams.size > 0, "Streaming turn actively held", 20_000);
    await page.waitForTimeout(300);

    await app.evaluate(() => {
      globalThis.__cujDialogMode = "cancel";
    });
    const s4CancelStart = performance.now();
    await triggerQuitMenu(app, "host-stop-and-quit");
    await until(
      async () => {
        const raw = await readFile(dialogLogPath, "utf8").catch(() => "");
        return raw.split("\n").filter(Boolean).length >= 1;
      },
      "Native cancel dialog recorded",
      15_000,
    );
    await page.waitForTimeout(400);
    assert.equal(guiProcess.exitCode, null);
    assert.ok(heldStreams.size > 0, "Canceled quit must keep streaming turn alive");
    recordStep({
      id: "S4a",
      title: "流式任务进行中触发退出并选择“取消”恢复",
      status: "PASS",
      elapsedMs: performance.now() - s4CancelStart,
    });

    const s4StopStart = performance.now();
    const observedQuitPhases = [];
    const unexpectedAlarmsDuringQuit = [];
    let progressShot = null;

    await app.evaluate(() => {
      globalThis.__cujDialogMode = "stop-and-quit";
    });

    const phaseWatcher = (async () => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && guiProcess.exitCode === null) {
        try {
          const state = await page.evaluate(() => {
            const dialog = document.querySelector("[data-quit-progress]");
            if (!dialog) return null;
            const toast = document.querySelector('[data-testid="toast"]');
            const retryBtn = Array.from(document.querySelectorAll("button")).find((btn) =>
              /重试加载对话/.test(btn.textContent || ""),
            );
            return {
              phase: dialog.getAttribute("data-quit-progress"),
              hasToast: Boolean(toast),
              toastText: toast?.textContent?.trim() || "",
              hasRetryBanner: Boolean(retryBtn),
            };
          });
          if (state?.phase) {
            if (!observedQuitPhases.includes(state.phase)) {
              observedQuitPhases.push(state.phase);
            }
            if (state.hasToast || state.hasRetryBanner) {
              unexpectedAlarmsDuringQuit.push(state);
            }
            if (!progressShot && (state.phase === "stopping" || state.phase === "finishing")) {
              // 等待 Dialog 180ms 淡入过渡稳定后再拍，避免抓到半透明首帧
              await new Promise((r) => setTimeout(r, 220));
              progressShot = await saveShot(page, `s4-03-quit-progress-${state.phase}`).catch(
                () => null,
              );
            }
          }
        } catch {
          // 页面在退出收口阶段关闭属预期行为
        }
        await new Promise((r) => setTimeout(r, 30));
      }
    })();

    await triggerQuitMenu(app, "host-stop-and-quit");
    await until(() => guiProcess.exitCode !== null, "Electron exits cleanly", 30_000);
    await phaseWatcher;
    const s4ExitMs = performance.now() - s4StopStart;
    const exitCode = guiProcess.exitCode;
    app = null;

    assert.equal(exitCode, 0, "Electron must exit with status 0");
    assert.deepEqual(
      unexpectedAlarmsDuringQuit,
      [],
      `P1-1: 主动退出排空期间不得出现断连重试横幅或未确认 Toast，实见: ${JSON.stringify(unexpectedAlarmsDuringQuit)}`,
    );

    const rawDialogs = await readFile(dialogLogPath, "utf8").catch(() => "");
    report.nativeDialogs.push(
      ...rawDialogs
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );

    await settleFixtureHostAfterQuit(coreBin, env, evidenceDir, { host: originalHost });
    let hostRunningAfterStop = false;
    try {
      const statusOut = execFileSync(coreBin, ["host", "status", "--json"], {
        env,
        encoding: "utf8",
      });
      const parsed = JSON.parse(statusOut);
      hostRunningAfterStop = Boolean(parsed?.running || parsed?.pid);
    } catch {
      hostRunningAfterStop = false;
    }
    assert.equal(hostRunningAfterStop, false, "Isolated Host must have exited after stop-and-quit");
    report.hostAuthority.afterStopAndQuit = {
      exitCode,
      hostRunningAfterStop,
      observedQuitPhases,
      unexpectedAlarmsDuringQuit,
    };
    recordStep({
      id: "S4b",
      title: "流式任务停止退出排空且零误报告警重叠",
      status: "PASS",
      elapsedMs: s4ExitMs,
      metrics: { exitCode, hostRunningAfterStop, observedQuitPhases },
      afterShot: progressShot,
    });
  } finally {
    for (const stream of heldStreams) {
      try {
        stream.end();
      } catch {}
    }
    heldStreams.clear();
    if (app) {
      await app
        .evaluate(() => {
          globalThis.__cujDialogMode = "force-close";
        })
        .catch(() => {});
      await Promise.race([app.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
      if (guiProcess && guiProcess.exitCode === null) {
        try {
          guiProcess.kill("SIGKILL");
        } catch {}
      }
    }
    if (originalHost) {
      await settleFixtureHostAfterQuit(coreBin, env, evidenceDir, { host: originalHost }).catch(
        () => {},
      );
    }
    await cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch).catch(() => {});
    await makeFixtureDirectoriesWritable(scratch).catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    report.cleanup.push({ run: "main", scratchRemoved: true });
  }
}

async function runDelayedStartupAndMidBootQuit() {
  const scratch = await makeTempDir("acuj-boot-");
  const configPath = join(scratch, "user/.areal/config.toml");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(
    configPath,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nname="Fixture"\nprotocol="chat-completions"\nendpoint="${modelEndpoint}"\nmodels=[{id="fixture",enabled=true}]\n`,
  );

  const delayedBin = join(scratch, "areal-delayed");
  await writeFile(delayedBin, `#!/bin/sh\nsleep 5\nexec "${coreBin}" "$@"\n`, { mode: 0o755 });
  await chmod(delayedBin, 0o755);

  const { env } = buildIsolatedEnv(scratch, delayedBin, configPath);
  const appEntry = join(guiDir, "app");

  let app = null;
  let guiProcess = null;
  try {
    app = await electron.launch({
      executablePath: require("electron"),
      args: testBrowserArgs([appEntry]),
      env,
      timeout: 60_000,
    });
    guiProcess = app.process();
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (...args) => {
        const opts = args.at(-1) || {};
        return { response: opts.cancelId ?? 0 };
      };
    });

    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    page.on("pageerror", (err) =>
      report.pageErrors.push({ run: "delayed-boot", message: err.message }),
    );

    await page.getByTestId("startup-loading").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(3300);
    // 校验极简 3s 慢提示：展示品牌名 + 安静入口（打开设置 / 退出应用），无冗长提示与“复制最小摘要”
    await page.getByText("AReaL Harness", { exact: true }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "打开设置", exact: true }).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "退出应用", exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(
      await page.getByText("复制最小摘要").count(),
      0,
      "3s 慢启动页不得出现内部黑话“复制最小摘要”",
    );
    const s5SlowShot = await saveShot(page, "s5-startup-slow-hint-3s");

    const midQuitStart = performance.now();
    await triggerQuitMenu(app);
    await until(
      () => guiProcess.exitCode !== null,
      "Electron exits during startup loading",
      20_000,
    );
    const midQuitMs = performance.now() - midQuitStart;
    const exitCode = guiProcess.exitCode;
    app = null;
    assert.equal(exitCode, 0, "Mid-boot quit must exit cleanly with status 0");

    recordStep({
      id: "S5",
      title: "慢启动加载页与加载途中直接退出",
      status: "PASS",
      elapsedMs: midQuitMs,
      metrics: { midQuitMs: Math.round(midQuitMs), exitCode },
      afterShot: s5SlowShot,
    });
  } finally {
    if (app) {
      await Promise.race([app.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
      if (guiProcess && guiProcess.exitCode === null) {
        try {
          guiProcess.kill("SIGKILL");
        } catch {}
      }
    }
    const delayedHost = await readFixtureHost(env).catch(() => null);
    if (delayedHost) {
      await settleFixtureHostAfterQuit(coreBin, env, evidenceDir, { host: delayedHost }).catch(
        () => {},
      );
    }
    await cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch).catch(() => {});
    await makeFixtureDirectoriesWritable(scratch).catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    report.cleanup.push({ run: "delayed-boot", scratchRemoved: true });
  }
}

try {
  await runMainLifecycle();
  await runDelayedStartupAndMidBootQuit();
  assert.deepEqual(report.pageErrors, [], "No uncaught page errors expected");
} finally {
  modelServer.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(evidenceDir, "cuj-report.json"), JSON.stringify(report, null, 2));
  console.log("Lifecycle CUJ evidence:", join(evidenceDir, "cuj-report.json"));
}
